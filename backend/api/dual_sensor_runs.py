"""Add-on Flask API for one-file EnMAP / Planet Tanager uploads.

Copy to backend/api/dual_sensor_runs.py and register the blueprint using the
snippet in register_blueprint_snippet.py. Existing /api/upload is untouched.

Prototype note: this uses a local ThreadPoolExecutor and a shared disk run store.
For multi-host production use a durable queue and private object storage.
"""
from __future__ import annotations

import csv
import hashlib
import importlib.util
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

from flask import Blueprint, current_app, jsonify, request, send_file
from werkzeug.utils import safe_join, secure_filename


dual_sensor_api = Blueprint("dual_sensor_experiments", __name__, url_prefix="/api/experiments")
BACKEND_DIR = Path(__file__).resolve().parents[1]
PROJECT_DIR = BACKEND_DIR.parent
RUNS_DIR = Path(os.environ.get("AGRISPECTRA_RUNS_DIR", PROJECT_DIR / "results" / "sensor_uploads")).resolve()
MAX_UPLOAD_BYTES = int(os.environ.get("AGRISPECTRA_MAX_UPLOAD_BYTES", str(2 * 1024**3)))
MAX_WORKERS = max(1, int(os.environ.get("AGRISPECTRA_MAX_WORKERS", "1")))
MAX_QUEUE_WAITING = max(0, int(os.environ.get("AGRISPECTRA_MAX_QUEUE_WAITING", "1")))
MAX_SCENE_PIXELS = max(1, int(os.environ.get("AGRISPECTRA_MAX_SCENE_PIXELS", "25000000")))
STREAM_CHUNK_BYTES = 8 * 1024 * 1024
JOB_TIMEOUT_SECONDS = int(os.environ.get("AGRISPECTRA_JOB_TIMEOUT_SECONDS", str(4 * 60 * 60)))
RUN_RE = re.compile(r"^AGRQ-(?:ENMAP|TANAGER)-[a-f0-9]{12}$")
EXTENSIONS = {"enmap": {".tif", ".tiff"}, "planet_tanager": {".h5", ".hdf5"}}
ALLOWED_OUTPUT_SUFFIXES = {".csv", ".geojson", ".json", ".md", ".png", ".tif", ".tiff"}
EXECUTOR = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="agrq-analysis")
JOB_SLOTS = threading.BoundedSemaphore(MAX_WORKERS + MAX_QUEUE_WAITING)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _run_dir(run_id: str) -> Path:
    if not RUN_RE.fullmatch(run_id):
        raise ValueError("Invalid run identifier")
    return RUNS_DIR / run_id


def _atomic_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    os.replace(tmp, path)


def _write_state(run_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    root = _run_dir(run_id)
    path = root / "status.json"
    current = {}
    if path.exists():
        try:
            current = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            current = {}
    current.update(patch)
    current["updated_at"] = _utc_now()
    _atomic_json(path, current)
    return current


def _safe_user_file_name(name: str) -> str:
    cleaned = secure_filename(Path(name or "").name)
    if not cleaned:
        return "uploaded-scene"
    return cleaned[:160]


def _save_stream(storage, target: Path) -> tuple[int, str]:
    target.parent.mkdir(parents=True, exist_ok=True)
    total = 0
    digest = hashlib.sha256()
    try:
        with target.open("wb") as out:
            while True:
                chunk = storage.stream.read(STREAM_CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise OverflowError(f"الملف يتجاوز حد الرفع المسموح ({MAX_UPLOAD_BYTES // (1024 * 1024)} MiB).")
                digest.update(chunk)
                out.write(chunk)
        if total == 0:
            raise ValueError("الملف المرفوع فارغ.")
        return total, digest.hexdigest()
    except Exception:
        target.unlink(missing_ok=True)
        raise


def _validate_file(sensor: str, path: Path) -> dict[str, Any]:
    suffix = path.suffix.lower()
    if suffix not in EXTENSIONS[sensor]:
        allowed = ", ".join(sorted(EXTENSIONS[sensor]))
        raise ValueError(f"صيغة الملف لا تطابق المستشعر المحدد. الصيغ المدعومة: {allowed}.")
    if sensor == "planet_tanager":
        import h5py
        if not h5py.is_hdf5(path):
            raise ValueError("الملف ليس HDF5 صالحًا. اختر منتج Planet Tanager بصيغة HDF5.")
        with h5py.File(path, "r") as h5:
            grid = h5.get("HDFEOS/GRIDS/HYP")
            fields = h5.get("HDFEOS/GRIDS/HYP/Data Fields")
            metadata = h5.get("HDFEOS INFORMATION/StructMetadata.0")
            if grid is None or fields is None or metadata is None:
                raise ValueError("ملف Tanager يحتاج HDFEOS/GRIDS/HYP/Data Fields وHDFEOS INFORMATION/StructMetadata.0.")
            if int(grid.attrs.get("epsg_code", 0)) <= 0:
                raise ValueError("بيانات Tanager المكانية لا تتضمن epsg_code صالحًا.")
            cube = None
            for preferred in ("surface_reflectance", "toa_radiance"):
                candidate = fields.get(preferred)
                if isinstance(candidate, h5py.Dataset) and candidate.ndim == 3:
                    cube = candidate
                    break
            if cube is None:
                cubes = [(name, obj) for name, obj in fields.items()
                         if isinstance(obj, h5py.Dataset) and obj.ndim == 3 and "uncertainty" not in name.lower()]
                if len(cubes) != 1:
                    raise ValueError("لم يُعثر على مكعب طيفي ثلاثي الأبعاد غير ملتبس في HYP/Data Fields.")
                cube = cubes[0][1]
            bands, height, width = map(int, cube.shape)
            wavelengths = cube.attrs.get("wavelengths")
            if wavelengths is None or len(wavelengths) != bands:
                raise ValueError("مصفوفة Tanager تحتاج wavelength metadata بعدد يطابق الحزم.")
            if bands < 20 or height * width > MAX_SCENE_PIXELS:
                raise ValueError(f"أبعاد Tanager غير مدعومة أو تتجاوز حد {MAX_SCENE_PIXELS:,} بكسل.")
        return {"format": "HDF5", "bands": bands, "width": width, "height": height,
                "size_bytes": path.stat().st_size}
    import rasterio
    try:
        with rasterio.open(path) as ds:
            if ds.crs is None:
                raise ValueError("لا يحتوي GeoTIFF على CRS/إسناد جغرافي.")
            if not ds.crs.is_projected:
                raise ValueError("محرك EnMAP الحالي يحتاج CRS مسقطًا كي تكون المساحات بالمتر المربع.")
            coeffs = tuple(ds.transform)[:6]
            if not all(math.isfinite(float(value)) for value in coeffs) or ds.transform.a == 0 or ds.transform.e == 0:
                raise ValueError("Affine transform في GeoTIFF غير صالح أو غير محدود.")
            if abs(ds.transform.b) > 1e-12 or abs(ds.transform.d) > 1e-12:
                raise ValueError("محرك EnMAP الحالي لا يدعم GeoTIFF ذا دوران/محاور مائلة.")
            if ds.count < 32:
                raise ValueError(f"المحرك الطيفي يتطلب 32 حزمة على الأقل؛ الملف يحوي {ds.count} حزمة فقط.")
            if ds.width < 1 or ds.height < 1:
                raise ValueError("أبعاد GeoTIFF غير صالحة.")
            if ds.width * ds.height > MAX_SCENE_PIXELS:
                raise ValueError(f"أبعاد EnMAP تتجاوز حد {MAX_SCENE_PIXELS:,} بكسل في التشغيل الحالي.")
            return {"format": "GeoTIFF", "width": ds.width, "height": ds.height,
                    "bands": ds.count, "crs": ds.crs.to_string(),
                    "resolution": [float(abs(ds.transform.a)), float(abs(ds.transform.e))]}
    except rasterio.errors.RasterioError as exc:
        raise ValueError("تعذر فتح GeoTIFF؛ تحقق من سلامة الملف.") from exc


def _load_engine():
    engine_path = BACKEND_DIR / "engine" / "live_matrix_engine.py"
    if not engine_path.exists():
        raise RuntimeError("Live Matrix engine was not found at backend/engine/live_matrix_engine.py")
    spec = importlib.util.spec_from_file_location("agrq_live_matrix_engine_upload", str(engine_path))
    if spec is None or spec.loader is None:
        raise RuntimeError("Could not load the Live Matrix engine")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run_command(argv: list[str], timeout: int = JOB_TIMEOUT_SECONDS) -> str:
    env = os.environ.copy()
    env.setdefault("MPLBACKEND", "Agg")
    env.setdefault("OMP_NUM_THREADS", "1")
    completed = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, env=env)
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "command failed")[-2000:]
        raise RuntimeError(detail)
    return completed.stdout[-4000:]


def _file_inventory(run_id: str, artifact_root: Path, artifact_subdir: Path) -> list[dict[str, Any]]:
    run_root = _run_dir(run_id)
    files = []
    for path in sorted(artifact_subdir.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in ALLOWED_OUTPUT_SUFFIXES:
            continue
        if path.name.startswith(".") or "_private" in path.parts:
            continue
        relative = path.relative_to(run_root).as_posix()
        files.append({"name": path.name, "relative_path": relative,
                      "size_bytes": path.stat().st_size})
    return files


def _public_metadata(sensor: str, metadata: dict[str, Any]) -> dict[str, Any]:
    """Return an explicit allowlist; never expose server filesystem paths."""
    if sensor == "enmap":
        keys = {"format", "width", "height", "bands", "crs", "resolution"}
        return {key: metadata[key] for key in keys if key in metadata}
    report = metadata.get("analysis_summary")
    if not isinstance(report, dict):
        return {key: metadata[key] for key in ("format", "width", "height", "bands", "crs") if key in metadata}
    safe_keys = {"method", "is_original_trust", "scene_id", "bands_source", "bands_selected",
                 "dimensions", "crs", "pixel_size_m", "valid_pixels", "valid_fraction",
                 "tile_size_px", "statistics_stride_px", "reservoir_size", "random_seed",
                 "priority_rule", "high_priority_pixels", "zones", "runtime_seconds"}
    safe = {key: report[key] for key in safe_keys if key in report}
    return {"format": "HDF5", "dimensions": report.get("dimensions"),
            "bands": report.get("bands_source"), "crs": report.get("crs"),
            "valid_pixels": report.get("valid_pixels"), "valid_fraction": report.get("valid_fraction"),
            "analysis_summary": safe}


def _sanitize_artifact_json(artifact_dir: Path) -> None:
    """Redact absolute source and run paths from JSON artifacts served to the client."""
    for path in artifact_dir.rglob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        def walk(value):
            if isinstance(value, dict):
                for key, item in list(value.items()):
                    if isinstance(item, str) and key.lower() in {"input_file", "source_file", "source_path", "run_dir", "output_dir", "path", "source", "file"}:
                        if Path(item).is_absolute() or "/_private/" in item or "\\_private\\" in item:
                            value[key] = Path(item).name
                    else:
                        walk(item)
            elif isinstance(value, list):
                for item in value:
                    walk(item)
        walk(data)
        path.write_text(json.dumps(data, indent=2, ensure_ascii=False, default=str), encoding="utf-8")


def _read_zone_rows(path: Path, limit: int = 150) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows = []
    with path.open(newline="", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            item: dict[str, Any] = {}
            for key, value in row.items():
                if value is None:
                    continue
                try:
                    item[key] = float(value) if any(c in value for c in ".eE") else int(value)
                except (ValueError, TypeError):
                    item[key] = value
            item.setdefault("rank", item.get("priority_rank", len(rows) + 1))
            item.setdefault("priority_rank", item.get("rank", len(rows) + 1))
            item.setdefault("priority_category", "HIGH PRIORITY")
            item.setdefault("mean_risk", 0.0)
            item.setdefault("max_risk", item.get("mean_risk", 0.0))
            item.setdefault("pixel_count", 0)
            rows.append(item)
            if len(rows) >= limit:
                break
    return rows


def _process_run(run_id: str, sensor: str, input_path: Path, scene_id: str,
                 original_name: str, sha256: str, input_bytes: int, input_metadata: dict[str, Any]) -> None:
    run_root = _run_dir(run_id)
    artifacts_root = run_root / "artifacts"
    artifact_subdir = artifacts_root
    try:
        artifacts_root.mkdir(parents=True, exist_ok=True)
        _write_state(run_id, {"status": "processing", "phase": "Running spectral prioritisation"})
        if sensor == "enmap":
            engine = _load_engine()
            engine.process(scene_id, input_path, artifacts_root)
            artifact_subdir = artifacts_root / scene_id
            scene_stats_path = artifact_subdir / "scene_statistics.json"
            if scene_stats_path.exists():
                try:
                    input_metadata["engine_scene_statistics"] = json.loads(scene_stats_path.read_text(encoding="utf-8"))
                except Exception:
                    pass
        else:
            trust_script = Path(os.environ.get(
                "AGRISPECTRA_PROPOSED_TRUST_SCRIPT",
                str(BACKEND_DIR / "tools" / "proposed_trust_inspired_reproducible.py"),
            )).resolve()
            if not trust_script.is_file():
                raise RuntimeError("Proposed TRUST-inspired processing script is missing")
            _run_command([
                sys.executable, str(trust_script), "--input", str(input_path),
                "--scene-id", scene_id, "--output", str(artifact_subdir),
            ])
            _write_state(run_id, {"status": "finalizing", "phase": "Building geospatial inspection zones"})
            _run_command([
                sys.executable, str(BACKEND_DIR / "tools" / "raster_to_zones.py"),
                "--priority", str(artifact_subdir / "proposed_trust_priority_classes.tif"),
                "--score", str(artifact_subdir / "proposed_trust_rms_median_mad_tile_normalized.tif"),
                "--output-dir", str(artifact_subdir), "--minimum-pixels", "9",
            ])
        _write_state(run_id, {"status": "finalizing", "phase": "Creating spectral atlas"})
        atlas_script = BACKEND_DIR / "tools" / "generate_spectral_atlas.py"
        atlas_sensor = "planet_tanager" if sensor == "planet_tanager" else "enmap"
        _run_command([
            sys.executable, str(atlas_script), "--sensor", atlas_sensor,
            "--run-dir", str(artifact_subdir),
            "--output", str(artifact_subdir / "spectral_atlas.png"),
            "--title", f"{sensor} · {scene_id}",
        ])

        if sensor == "planet_tanager":
            trust_summary_path = artifact_subdir / "run_summary.json"
            if trust_summary_path.exists():
                try:
                    input_metadata["analysis_summary"] = json.loads(trust_summary_path.read_text(encoding="utf-8"))
                except Exception:
                    pass
            input_metadata["method_label"] = "Proposed TRUST-inspired — new implementation, not original TRUST"
            input_metadata["is_original_trust"] = False
        _sanitize_artifact_json(artifact_subdir)
        public_metadata = _public_metadata(sensor, input_metadata)
        summary = {
            "run_id": run_id, "sensor": sensor, "scene_id": scene_id,
            "mode": "LIVE ANALYSIS", "created_at": _utc_now(),
            "source": "user_upload", "filename": original_name,
            "source_sha256": sha256, "source_bytes": input_bytes,
            "input_metadata": public_metadata,
            "scientific_boundary": "Relative spectral-anomaly inspection prioritisation only; not an agricultural diagnosis. Field verification required.",
        }
        _atomic_json(run_root / "run_summary.json", summary)
        files = _file_inventory(run_id, artifacts_root, artifact_subdir)
        manifest = {
            "run_id": run_id, "sensor": sensor, "scene_id": scene_id,
            "generated_at": _utc_now(), "artifact_directory": artifact_subdir.relative_to(run_root).as_posix(),
            "files": files, "source_sha256": sha256,
            "interpretation": "Relative spectral prioritisation only; field verification required.",
        }
        _atomic_json(run_root / "manifest.json", manifest)
        _write_state(run_id, {
            "status": "completed", "phase": "Results ready", "scene_id": scene_id,
            "artifact_directory": manifest["artifact_directory"],
            "provenance": {"filename": original_name, "sha256": sha256,
                           "file_size_bytes": input_bytes, **public_metadata},
            "summary": summary, "warnings": [
                "Spectral-anomaly prioritisation is not a crop diagnosis.",
                "Field verification is required before intervention.",
            ] + (["This is a new Proposed TRUST-inspired implementation, not the original TRUST program."] if sensor == "planet_tanager" else []),
        })
    except Exception as exc:
        logging.exception("AgriSpectra-Q upload run %s failed", run_id)
        public_error = str(exc)[:500] if isinstance(exc, (ValueError, OverflowError)) else "المعالجة لم تكتمل. راجع سجلات الخادم باستخدام معرّف التشغيل."
        _write_state(run_id, {"status": "failed", "phase": "Processing failed", "error": public_error})
    finally:
        # Remove original uploaded content after processing. Keep only derived outputs and provenance.
        try:
            shutil.rmtree(run_root / "_private", ignore_errors=True)
        except Exception:
            logging.exception("Could not remove private upload for %s", run_id)
        JOB_SLOTS.release()


@dual_sensor_api.post("/upload")
def upload_experiment():
    # Log upload attempt
    logging.info(f"[UPLOAD] New upload attempt - IP: {request.remote_addr}, Files: {list(request.files.keys())}, Form: {list(request.form.keys())}")
    
    if set(request.files.keys()) != {"file"} or len(request.files.getlist("file")) != 1:
        logging.warning(f"[UPLOAD] Invalid files field - got: {list(request.files.keys())}")
        return jsonify({"error": "أرفق ملفًا واحدًا فقط في الحقل file."}), 400
    if set(request.form.keys()) != {"sensor"}:
        logging.warning(f"[UPLOAD] Invalid form fields - got: {list(request.form.keys())}")
        return jsonify({"error": "يجب إرسال حقل sensor فقط مع الملف."}), 400
    if not JOB_SLOTS.acquire(blocking=False):
        logging.warning(f"[UPLOAD] Job queue full")
        return jsonify({"error": "طابور التحليل ممتلئ حاليًا؛ أعد المحاولة بعد اكتمال تشغيل آخر."}), 429
    sensor = (request.form.get("sensor") or "").strip().lower()
    logging.info(f"[UPLOAD] Sensor: {sensor}")
    
    if sensor not in EXTENSIONS:
        JOB_SLOTS.release()
        logging.error(f"[UPLOAD] Invalid sensor: {sensor}")
        return jsonify({"error": "اختر نوع المستشعر: enmap أو planet_tanager."}), 400
    storage = request.files["file"]
    if not storage.filename:
        JOB_SLOTS.release()
        logging.error(f"[UPLOAD] Empty filename")
        return jsonify({"error": "اسم الملف فارغ."}), 400
    original_name = _safe_user_file_name(storage.filename)
    ext = Path(original_name).suffix.lower()
    logging.info(f"[UPLOAD] File: {original_name} ({ext}), Sensor: {sensor}")
    
    if ext not in EXTENSIONS[sensor]:
        JOB_SLOTS.release()
        logging.error(f"[UPLOAD] Extension mismatch - got {ext}, expected one of {EXTENSIONS[sensor]}")
        return jsonify({"error": f"امتداد الملف لا يطابق {sensor}; الصيغ المقبولة: {', '.join(sorted(EXTENSIONS[sensor]))}."}), 415

    run_id = f"AGRQ-{'ENMAP' if sensor == 'enmap' else 'TANAGER'}-{uuid.uuid4().hex[:12]}"
    logging.info(f"[UPLOAD] Created run_id: {run_id}")
    run_root = _run_dir(run_id)
    input_path = run_root / "_private" / f"input{ext}"
    try:
        logging.info(f"[UPLOAD] Starting file save to {input_path}")
        size, sha256 = _save_stream(storage, input_path)
        logging.info(f"[UPLOAD] File saved: {size} bytes, SHA256: {sha256[:16]}...")
        input_metadata = _validate_file(sensor, input_path)
        logging.info(f"[UPLOAD] Validation passed: {input_metadata}")
    except OverflowError as exc:
        logging.error(f"[UPLOAD] File too large: {exc}")
        shutil.rmtree(run_root, ignore_errors=True)
        JOB_SLOTS.release()
        return jsonify({"error": str(exc)}), 413
    except ValueError as exc:
        logging.error(f"[UPLOAD] Validation error: {exc}")
        shutil.rmtree(run_root, ignore_errors=True)
        JOB_SLOTS.release()
        return jsonify({"error": str(exc)}), 422
    except Exception as exc:
        shutil.rmtree(run_root, ignore_errors=True)
        JOB_SLOTS.release()
        logging.exception("[UPLOAD] Upload validation failed")
        return jsonify({"error": "تعذر التحقق من الملف. تحقق من سلامته ونوعه."}), 422

    scene_id = f"upload_{uuid.uuid4().hex[:8]}"
    if sensor == "planet_tanager":
        run_id = f"AGRQ-TANAGER-{run_id.rsplit('-', 1)[-1]}"
    logging.info(f"[UPLOAD] Scene ID: {scene_id}, Final run_id: {run_id}")
    try:
        _atomic_json(run_root / "status.json", {
            "run_id": run_id, "sensor": sensor, "status": "queued",
            "phase": "Upload accepted; waiting for a worker", "scene_id": scene_id,
            "created_at": _utc_now(), "updated_at": _utc_now(),
        })
        EXECUTOR.submit(_process_run, run_id, sensor, input_path, scene_id,
                        original_name, sha256, size, input_metadata)
    except Exception:
        JOB_SLOTS.release()
        shutil.rmtree(run_root, ignore_errors=True)
        logging.exception("Could not submit upload run")
        return jsonify({"error": "تعذر وضع التشغيل في طابور المعالجة."}), 503
    return jsonify({"run_id": run_id, "sensor": sensor, "status": "queued",
                    "status_url": f"/api/experiments/{run_id}"}), 202


@dual_sensor_api.get("/<run_id>")
def get_experiment(run_id: str):
    if not RUN_RE.fullmatch(run_id):
        return jsonify({"error": "Invalid run identifier"}), 400
    status_path = _run_dir(run_id) / "status.json"
    if not status_path.exists():
        return jsonify({"error": "run not found"}), 404
    try:
        status = json.loads(status_path.read_text(encoding="utf-8"))
    except Exception:
        return jsonify({"error": "run status is unavailable"}), 500
    
    # Build response with proper structure
    response = {
        "run_id": status.get("run_id", run_id),
        "sensor": status.get("sensor", "unknown"),
        "status": status.get("status", "unknown"),
        "phase": status.get("phase", ""),
        "created_at": status.get("created_at"),
        "updated_at": status.get("updated_at"),
    }
    
    # Add scene info
    scene_id = status.get("scene_id")
    if scene_id:
        response["scene_id"] = scene_id
        response["scenes"] = [scene_id]  # Frontend expects this array
    
    # Add optional fields
    for key in ["error", "warnings", "provenance", "summary"]:
        if key in status:
            response[key] = status[key]
    
    if status.get("status") == "completed":
        root = _run_dir(run_id)
        manifest_path = root / "manifest.json"
        if manifest_path.exists():
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            safe_artifacts = []
            for item in manifest.get("files", []):
                rel = str(item.get("relative_path", ""))
                resolved = Path(safe_join(str(root), rel) or "").resolve()
                if not rel or Path(rel).is_absolute() or ".." in Path(rel).parts or not resolved.is_relative_to(root.resolve()) or not resolved.is_file():
                    continue
                encoded = "/".join(quote(part, safe="") for part in rel.split("/"))
                safe_artifacts.append({**item, "url": f"/api/experiments/{run_id}/files/{encoded}"})
            response["artifacts"] = safe_artifacts
            artifact_rel = str(manifest.get("artifact_directory", ""))
            artifact_dir_value = safe_join(str(root), artifact_rel) if artifact_rel and not Path(artifact_rel).is_absolute() and ".." not in Path(artifact_rel).parts else None
            if not artifact_dir_value:
                return jsonify({"error": "artifact directory is invalid"}), 500
            artifact_dir = Path(artifact_dir_value).resolve()
            if not artifact_dir.is_relative_to(root.resolve()):
                return jsonify({"error": "artifact directory is invalid"}), 500
            zones_path = artifact_dir / "zones.csv"
            response["zones"] = _read_zone_rows(zones_path) if zones_path.resolve().is_relative_to(root.resolve()) and zones_path.is_file() else []
    return jsonify(response)


@dual_sensor_api.get("/<run_id>/files/<path:relative_path>")
def get_experiment_file(run_id: str, relative_path: str):
    if not RUN_RE.fullmatch(run_id):
        return jsonify({"error": "Invalid run identifier"}), 400
    root = _run_dir(run_id)
    manifest_path = root / "manifest.json"
    if not manifest_path.exists():
        return jsonify({"error": "run not found or artifacts are not ready"}), 404
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        allowed = {item["relative_path"] for item in manifest.get("files", [])}
    except Exception:
        return jsonify({"error": "artifact manifest is unavailable"}), 500
    candidate = relative_path.replace("\\", "/")
    if candidate not in allowed:
        return jsonify({"error": "file is not listed in the run manifest"}), 404
    target = safe_join(str(root), candidate)
    if not target:
        return jsonify({"error": "file not found"}), 404
    resolved = Path(target).resolve()
    if not resolved.is_relative_to(root.resolve()) or not resolved.is_file():
        return jsonify({"error": "file not found"}), 404
    return send_file(resolved, as_attachment=True, download_name=resolved.name)


def register_dual_sensor_api(app) -> None:
    """Register once on the existing Flask application."""
    if dual_sensor_api.name not in app.blueprints:
        app.register_blueprint(dual_sensor_api)
    current_limit = app.config.get("MAX_CONTENT_LENGTH")
    request_limit = MAX_UPLOAD_BYTES + 2 * 1024 * 1024  # allow bounded multipart framing overhead
    app.config["MAX_CONTENT_LENGTH"] = min(current_limit, request_limit) if current_limit and current_limit < MAX_UPLOAD_BYTES else request_limit
    app.config.setdefault("MAX_FORM_PARTS", 4)
    app.config.setdefault("MAX_FORM_MEMORY_SIZE", 64 * 1024)
