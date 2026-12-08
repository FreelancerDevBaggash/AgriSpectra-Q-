#!/usr/bin/env python3
"""
AgriSpectra-Q — Production API (Upload-Only Mode)
==================================================
Accepts user-uploaded GeoTIFF files and runs the live spectral-anomaly engine.
Does NOT require the three pre-loaded EnMAP scenes to be present on the server.

This is the deploy target for free-tier or low-storage hosting (Railway, Render,
Fly.io, etc.) where the ~1.3 GB EnMAP TIF files cannot be stored.

Differences from api/live_matrix_api.py
---------------------------------------
- /api/analyse is REMOVED  (no pre-loaded scenes to analyse)
- /api/scenes  returns an empty list (no pre-loaded scenes)
- /api/status  reports "upload_only" mode
- /api/upload  is the primary entry-point — accepts any multi-band GeoTIFF
- All run result endpoints (/api/runs/*) are present and identical

Storage requirements
--------------------
  Docker image (python + GDAL):  ~550 MB
  Uploaded GeoTIFF (temp):        up to 2 GB (user-provided, deleted after run)
  Run outputs (per run):          ~1–5 MB (CSV + GeoJSON + JSON, no raster TIFs)
  Total with 5 recent runs:       ~575 MB   ← fits in 1 GB free tier

  Note: risk_map.tif and priority_map.tif outputs (~3.5 MB each) are disabled
  in this mode to preserve disk space.  All other outputs are produced normally.

Usage
-----
    python api/production_api.py            # port 8765
    python api/production_api.py --port $PORT
"""

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

from flask import Flask, jsonify, request, send_file
from flask_cors import CORS

# ── Independent-reference layer (non-blocking; does not touch model outputs) ──
try:
    import sys as _sys
    _api_dir = str(Path(__file__).resolve().parent)
    if _api_dir not in _sys.path:
        _sys.path.insert(0, _api_dir)
    from independent_reference_catalog import list_references, get_reference
    from independent_validation_hook import start_after_analysis
    _INDEPENDENT_REFS_AVAILABLE = True
except ImportError:
    _INDEPENDENT_REFS_AVAILABLE = False

# ── Paths ─────────────────────────────────────────────────────────────────────
ROOT    = Path(__file__).resolve().parents[1]
ENGINE  = ROOT / "backend" / "engine" / "live_matrix_engine.py"
OUT     = ROOT / "results" / "live_matrix"
DUAL_SENSOR_DIR = ROOT / "results" / "sensor_uploads"
UPLOADS = ROOT / "results" / "uploads"
UPLOADS.mkdir(parents=True, exist_ok=True)
OUT.mkdir(parents=True, exist_ok=True)
DUAL_SENSOR_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_GEOTIFF_EXTS = {".tif", ".tiff", ".geotiff", ".h5", ".hdf", ".hdf5"}
MAX_UPLOAD_BYTES     = 2 * 1024 * 1024 * 1024   # 2 GB
STREAM_CHUNK         = 1 * 1024 * 1024           # 1 MB

ALLOWED_FILES = {
    "zones.csv", "spectral_evidence.csv", "inspection_budget.csv",
    "zones.geojson", "scene_statistics.json", "metrics.json", "manifest.json",
    "spectral_atlas.json", "spectral_atlas.png",
    # raster TIFs intentionally omitted in production to save disk
}

# ── In-memory run registry ────────────────────────────────────────────────────
RUNS:   dict[str, dict]            = {}
ABORTS: dict[str, threading.Event] = {}
LOCK = threading.Lock()


def _find_run_dir(run_id: str) -> tuple[Path | None, str]:
    """
    Find run directory in either EnMAP (live_matrix) or Tanager (sensor_uploads).
    Returns: (path, sensor_type) or (None, '')
    """
    # Check EnMAP first
    enmap_path = OUT / run_id
    if enmap_path.exists():
        return enmap_path, "enmap"
    
    # Check Tanager
    tanager_path = DUAL_SENSOR_DIR / run_id
    if tanager_path.exists():
        return tanager_path, "planet_tanager"
    
    return None, ""

# ── Admin key (set via env var AGRQ_ADMIN_KEY) ────────────────────────────────
import os as _os
ADMIN_KEY = _os.environ.get("AGRQ_ADMIN_KEY", "agrq-admin-2026")

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES
app.config["THREADED"] = True
CORS(app)


# ── Helpers ───────────────────────────────────────────────────────────────────

def _stream_to_disk(file_storage, dest: Path) -> int:
    written = 0
    with dest.open("wb") as fh:
        while True:
            chunk = file_storage.stream.read(STREAM_CHUNK)
            if not chunk:
                break
            written += len(chunk)
            if written > MAX_UPLOAD_BYTES:
                fh.close()
                dest.unlink(missing_ok=True)
                raise ValueError(f"File exceeds {MAX_UPLOAD_BYTES // (1024**3)} GB limit.")
            fh.write(chunk)
    return written


def _run_engine_async(run_id: str, run_dir: Path, tif_path: Path,
                      scene_name: str, abort_event: threading.Event) -> None:
    """
    Background thread: run the engine, update RUNS[run_id], clean up.
    Never raises — all errors are captured into RUNS[run_id]['error'].
    """
    import importlib.util

    def _fail(msg: str) -> None:
        with LOCK:
            RUNS[run_id] = {**RUNS.get(run_id, {}), "status": "failed", "error": msg[-2000:]}
        summary = run_dir / "run_summary.json"
        summary.parent.mkdir(parents=True, exist_ok=True)
        if not summary.exists():
            summary.write_text(json.dumps(
                {"run_id": run_id, "status": "failed", "error": msg[-2000:]}, indent=2))
        shutil.rmtree(run_dir, ignore_errors=True)
        tif_path.unlink(missing_ok=True)

    try:
        if abort_event.is_set():
            _fail("Aborted before engine started."); return

        spec = importlib.util.spec_from_file_location("live_matrix_engine", str(ENGINE))
        mod  = importlib.util.module_from_spec(spec)          # type: ignore[arg-type]
        spec.loader.exec_module(mod)                          # type: ignore[union-attr]

        if abort_event.is_set():
            _fail("Aborted."); return

        scene_stats = mod.process(scene_name, tif_path, run_dir)

        if abort_event.is_set():
            _fail("Aborted after engine finished."); return

        # Launch independent validation BEFORE deleting rasters —
        # auto_independent_validation.py needs risk_map.tif or priority_map.tif
        # to derive CRS and bbox. The subprocess runs non-blocking.
        validation_status: str = "Not Available"
        if _INDEPENDENT_REFS_AVAILABLE:
            try:
                val = start_after_analysis(ROOT, run_dir)
                validation_status = val.get("status", "Pending")
            except Exception:
                pass

        # Delete large rasters AFTER the hook is launched
        for large_file in ["risk_map.tif", "priority_map.tif"]:
            p = run_dir / scene_name / large_file
            if p.exists(): p.unlink()

        tif_path.unlink(missing_ok=True)

        (run_dir / "run_summary.json").write_text(json.dumps({
            "run_id":      run_id,
            "status":      "completed",          # ← required by frontend polling loop
            "live":        True,
            "mode":        "LIVE ANALYSIS",
            "source":      "user_upload",
            "timestamp":   time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "scenes":      [scene_name],
            "scene_stats": [scene_stats],
            "limitations": [
                "Spectral wavelength metadata unavailable; band indices reported",
                "Unsupervised spectral anomaly proxy — no disease/pest labels",
                "Priority thresholds are scene-relative percentiles",
                "Not the frozen six-model benchmark",
            ],
        }, indent=2, default=float))

        with LOCK:
            RUNS[run_id] = {
                "run_id":                        run_id,
                "scene":                         scene_name,
                "path":                          str(run_dir),
                "status":                        "completed",
                "mode":                          "LIVE ANALYSIS",
                "scenes":                        [scene_name],
                "independent_validation_status": validation_status,
            }

    except Exception as exc:
        _fail(str(exc))


def csv_index(run_id: str, filename: str):
    run_path, sensor = _find_run_dir(run_id)
    if not run_path:
        return jsonify({"error": "run not found"}), 404
    files = []
    
    # For Tanager: single artifacts directory, no scenes
    if sensor == "planet_tanager":
        target = run_path / "artifacts" / filename
        if target.exists():
            # Read manifest to get scene_id
            manifest = run_path / "manifest.json"
            scene_id = "artifacts"  # default
            if manifest.exists():
                import json
                try:
                    manifest_data = json.loads(manifest.read_text())
                    scene_id = manifest_data.get("scene_id", "artifacts")
                except:
                    pass
            
            files.append({
                "scene":    scene_id,
                "path":     str(target),
                "download": f"/api/runs/{run_id}/files/{scene_id}/{filename}",
            })
    else:
        # For EnMAP: multiple scene directories
        for scene_dir in sorted(p for p in run_path.iterdir() if p.is_dir() and not p.name.startswith("_")):
            target = scene_dir / filename
            if target.exists():
                files.append({
                    "scene":    scene_dir.name,
                    "path":     str(target),
                    "download": f"/api/runs/{run_id}/files/{scene_dir.name}/{filename}",
                })
    
    return jsonify({"run_id": run_id, "live": True, "files": files})


# ── Routes ────────────────────────────────────────────────────────────────────

@app.get("/")
def home():
    return jsonify({
        "service": "AgriSpectra-Q Production API (Upload-Only)",
        "mode":    "UPLOAD ONLY — no pre-loaded EnMAP scenes",
        "note":    "Upload your own GeoTIFF via POST /api/upload",
        "endpoints": [
            "POST /api/upload",
            "GET  /api/status",
            "GET  /api/runs/<run_id>",
            "GET  /api/runs/<run_id>/zones",
            "GET  /api/runs/<run_id>/spectral-evidence",
            "GET  /api/runs/<run_id>/inspection",
            "GET  /api/runs/<run_id>/report",
            "GET  /api/runs/<run_id>/files/<scene>/<filename>",
            "GET  /api/runs/<run_id>/independent-references",
            "GET  /api/runs/<run_id>/independent-references/<reference_id>",
        ],
    })


@app.get("/api/scenes")
def list_scenes():
    """No pre-loaded scenes in production mode."""
    return jsonify({
        "scenes": [],
        "note": "This server runs in upload-only mode. No pre-loaded EnMAP scenes are available. Use POST /api/upload to analyse your own GeoTIFF.",
    })


@app.get("/api/status")
def status():
    return jsonify({
        "status":      "ready",
        "mode":        "upload_only",
        "engine_ok":   ENGINE.exists(),
        "uploads_dir": str(UPLOADS),
        "results_dir": str(OUT),
        "note":        "No pre-loaded EnMAP scenes. Upload your own GeoTIFF to run an analysis.",
    })


@app.post("/api/analyse")
def analyse():
    """Disabled in production upload-only mode."""
    return jsonify({
        "error": (
            "Pre-loaded scene analysis is not available on this server. "
            "This server runs in upload-only mode. "
            "Upload your own GeoTIFF via POST /api/upload."
        ),
        "upload_endpoint": "/api/upload",
    }), 503


@app.post("/api/upload")
def upload():
    """
    ASYNC upload endpoint - supports both EnMAP and Tanager
    1. Validate extension.
    2. Stream file to disk (1 MB chunks — no RAM buffer).
    3. Register run_id as 'processing'.
    4. Start engine in background thread.
    5. Return {run_id, status:'processing'} with HTTP 202 immediately.
    6. Client polls GET /api/runs/<run_id> until status in {completed, failed}.
    """
    if "file" not in request.files:
        return jsonify({"error": "No file part. Use multipart/form-data with field name 'file'."}), 400

    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "Empty filename."}), 400

    # Check for sensor parameter (optional, for Tanager support)
    sensor = request.form.get('sensor', 'enmap').lower()
    
    ext = Path(f.filename).suffix.lower()
    if ext not in ALLOWED_GEOTIFF_EXTS:
        return jsonify({"error": f"Unsupported file type '{ext}'. Please upload a GeoTIFF (.tif/.tiff) or HDF5 (.h5/.hdf5)."}), 400

    uid       = uuid.uuid4().hex[:12]
    safe_stem = "".join(c if c.isalnum() or c in "-_." else "_" for c in Path(f.filename).stem)[:64]
    save_name = f"{uid}_{safe_stem}{ext}"
    save_path = UPLOADS / save_name

    try:
        bytes_written = _stream_to_disk(f, save_path)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 413
    except Exception as exc:
        save_path.unlink(missing_ok=True)
        return jsonify({"error": f"Failed to save file: {exc}"}), 500

    if bytes_written == 0:
        save_path.unlink(missing_ok=True)
        return jsonify({"error": "Uploaded file is empty."}), 400

    # ── Validate band count before queuing engine ─────────────────────────────
    # Accept any multispectral/hyperspectral GeoTIFF with at least 32 bands
    # The engine will adaptively select 32 evenly-spaced bands from whatever is available
    # For HDF5 (Tanager), skip rasterio validation and let dual_sensor_runs handle it
    if ext not in ['.h5', '.hdf', '.hdf5']:
        try:
            import rasterio  # type: ignore
            with rasterio.open(save_path) as _ds:
                _band_count = _ds.count
            if _band_count < 32:
                save_path.unlink(missing_ok=True)
                return jsonify({
                    "error": (
                        f"The spectral engine requires at least 32 bands for analysis; "
                        f"uploaded file has {_band_count} band{'s' if _band_count != 1 else ''}. "
                        "Please upload a hyperspectral or multispectral GeoTIFF with sufficient spectral coverage."
                    )
                }), 422
        except Exception as _ve:
            # rasterio not installed or unreadable file — let the engine report the error
            err_str = str(_ve)
            if "band" in err_str.lower() or "count" in err_str.lower() or "range" in err_str.lower():
                save_path.unlink(missing_ok=True)
                return jsonify({"error": f"File validation failed: {err_str}"}), 422

    # For Tanager HDF5, forward to dual_sensor_runs for proper handling
    if sensor == 'planet_tanager' and ext in ['.h5', '.hdf', '.hdf5']:
        try:
            import sys
            import shutil
            _backend_api_dir = str(ROOT / "backend" / "api")
            if _backend_api_dir not in sys.path:
                sys.path.insert(0, _backend_api_dir)
            from dual_sensor_runs import (
                _validate_file, _run_dir, _atomic_json, 
                JOB_SLOTS, EXTENSIONS
            )
            
            # Validate HDF5 structure
            try:
                metadata = _validate_file('planet_tanager', save_path)
            except Exception as exc:
                save_path.unlink(missing_ok=True)
                return jsonify({"error": str(exc)}), 422
            
            # Acquire job slot
            if not JOB_SLOTS.acquire(blocking=False):
                save_path.unlink(missing_ok=True)
                return jsonify({"error": "Analysis queue is full. Please retry after another run completes."}), 429
            
            # Create run directory
            import uuid as _uuid
            run_id = f"AGRQ-TANAGER-{_uuid.uuid4().hex[:12]}"
            run_root = _run_dir(run_id)
            scene_id = f"upload_{uid[:8]}"
            
            # Move file to run directory
            final_path = run_root / "_private" / f"input{ext}"
            final_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(save_path), str(final_path))
            
            # Create status file
            _atomic_json(run_root / "status.json", {
                "run_id": run_id,
                "sensor": "planet_tanager", 
                "status": "queued",
                "phase": "Upload accepted; waiting for worker",
                "scene_id": scene_id,
                "original_name": f.filename,
                "size_bytes": bytes_written,
                "started_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            })
            
            # Start processing in background
            import threading
            import sys
            sys.path.insert(0, str(ROOT / "backend" / "api"))
            from dual_sensor_runs import _process_run, JOB_SLOTS
            
            # Acquire slot before submitting
            if not JOB_SLOTS.acquire(blocking=False):
                final_path.unlink(missing_ok=True)
                run_root.rmdir()
                return jsonify({"error": "Job queue full; try again later"}), 429
                
            # Read metadata for processing
            input_metadata = {"format": "HDF5", "size_bytes": bytes_written}
            try:
                import h5py
                with h5py.File(final_path, "r") as h5:
                    grid = h5.get("HDFEOS/GRIDS/HYP")
                    fields = h5.get("HDFEOS/GRIDS/HYP/Data Fields")
                    if grid and fields:
                        # Get cube dimensions
                        cube = None
                        for name in ("surface_reflectance", "toa_radiance"):
                            if name in fields:
                                cube = fields[name]
                                break
                        if cube is None:
                            for name, obj in fields.items():
                                if hasattr(obj, 'shape') and len(obj.shape) == 3:
                                    cube = obj
                                    break
                        if cube is not None:
                            bands, height, width = cube.shape
                            input_metadata.update({
                                "bands": int(bands),
                                "height": int(height),
                                "width": int(width),
                                "crs": f"EPSG:{int(grid.attrs.get('epsg_code', 0))}"
                            })
            except Exception:
                pass
            
            threading.Thread(
                target=_process_run,
                args=(run_id, 'planet_tanager', final_path, scene_id, f.filename, hashlib.sha256(final_path.read_bytes()).hexdigest(), bytes_written, input_metadata),
                daemon=True,
                name=f"tanager-{run_id}"
            ).start()
            
            return jsonify({
                "run_id": run_id,
                "sensor": "planet_tanager",
                "status": "queued",
                "poll_url": f"/api/runs/{run_id}",
                "mode": "DUAL-SENSOR ANALYSIS"
            }), 202
            
        except ImportError as e:
            # Fallback: dual_sensor_runs not available
            save_path.unlink(missing_ok=True)
            return jsonify({"error": f"Tanager analysis not available: {e}"}), 503

    run_id      = f"AGRQ-LIVE-API-{uuid.uuid4().hex[:8]}"
    run_dir     = OUT / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    scene_name  = f"upload_{uid[:8]}"
    abort_event = threading.Event()

    with LOCK:
        RUNS[run_id]   = {
            "run_id":  run_id, "scene": scene_name,
            "path":    str(run_dir), "status": "processing",
            "mode":    "LIVE ANALYSIS", "scenes": [scene_name],
            "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "size_mb": round(bytes_written / (1024 * 1024), 1),
        }
        ABORTS[run_id] = abort_event

    threading.Thread(
        target=_run_engine_async,
        args=(run_id, run_dir, save_path, scene_name, abort_event),
        daemon=True,
        name=f"engine-{run_id}",
    ).start()

    return jsonify({
        "run_id":   run_id,
        "scene":    scene_name,
        "status":   "processing",
        "mode":     "LIVE ANALYSIS",
        "poll_url": f"/api/runs/{run_id}",
    }), 202


@app.post("/api/upload/abort/<run_id>")
def abort_run(run_id: str):
    with LOCK:
        event = ABORTS.get(run_id)
    if event is None:
        return jsonify({"error": "run not found or already finished"}), 404
    event.set()
    return jsonify({"run_id": run_id, "aborted": True})


@app.get("/api/runs/<rid>")
def get_run(rid: str):
    # In-memory first — covers 'processing' state before summary is written
    with LOCK:
        mem = RUNS.get(rid)
    if mem and mem.get("status") == "processing":
        return jsonify(mem)
    
    # Check EnMAP runs (live_matrix)
    summary = OUT / rid / "run_summary.json"
    if summary.exists():
        return app.response_class(summary.read_text(), mimetype="application/json")
    
    # Check Tanager runs (sensor_uploads) - use status.json and transform to match frontend
    dual_sensor_dir = ROOT / "results" / "sensor_uploads" / rid
    status_json = dual_sensor_dir / "status.json"
    if status_json.exists():
        import json
        import csv
        status = json.loads(status_json.read_text())
        
        # Transform to match frontend expectations
        scene_id = status.get("scene_id", "upload")
        analysis = status.get("provenance", {}).get("analysis_summary", {})
        zone_stats = analysis.get("zones", {})
        
        # Read actual zones from zones.csv
        zones_data = []
        zones_csv = dual_sensor_dir / "artifacts" / "zones.csv"
        if zones_csv.exists():
            try:
                with open(zones_csv, 'r', encoding='utf-8') as f:
                    reader = csv.DictReader(f)
                    for row in reader:
                        zones_data.append({
                            "zone_id": row.get("zone_id", ""),
                            "rank": int(row.get("rank", 0)) if row.get("rank", "").isdigit() else 0,
                            "priority_category": row.get("priority_category", ""),
                            "approx_area_m2": float(row.get("approx_area_m2", 0)) if row.get("approx_area_m2") else 0,
                            "pixel_count": int(row.get("pixel_count", 0)) if row.get("pixel_count", "").isdigit() else 0,
                            "mean_risk": float(row.get("mean_risk", 0)) if row.get("mean_risk") else 0,
                            "scene": scene_id,
                        })
            except Exception as e:
                import logging
                logging.warning(f"Failed to read zones.csv for {rid}: {e}")
        
        # Build scenes array for frontend
        high_priority_count = analysis.get("high_priority_pixels", 0)
        if high_priority_count == 0:
            # Try to count from zones with priority_category == "inspect"
            high_priority_count = sum(z.get("pixel_count", 0) for z in zones_data if z.get("priority_category") == "inspect")
        
        scenes_data = [{
            "scene": scene_id,
            "zones": zone_stats.get("retained_components", len(zones_data)),
            "high_priority_pixels": high_priority_count,
        }]
        
        # Add frontend-compatible fields
        status["scenes"] = scenes_data
        status["zones"] = zones_data  # Now contains actual zone records
        status["run_id"] = rid
        status["live"] = True
        
        return jsonify(status)
    
    return jsonify({"error": "run not found"}), 404


@app.get("/api/runs/<rid>/zones")
def get_zones(rid: str):
    return csv_index(rid, "zones.csv")


@app.get("/api/runs/<rid>/spectral-evidence")
def get_evidence(rid: str):
    return csv_index(rid, "spectral_evidence.csv")


@app.get("/api/runs/<rid>/inspection")
def get_inspection(rid: str):
    return csv_index(rid, "inspection_budget.csv")


@app.get("/api/runs/<rid>/report")
def get_report(rid: str):
    run_path, sensor = _find_run_dir(rid)
    if not run_path:
        return jsonify({"error": "run not found"}), 404
    
    # For EnMAP: run_summary.json
    summary = run_path / "run_summary.json"
    if summary.exists():
        return send_file(summary, mimetype="application/json",
                         as_attachment=True, download_name=f"{rid}_report.json")
    
    # For Tanager: status.json
    status = run_path / "status.json"
    if status.exists():
        return send_file(status, mimetype="application/json",
                         as_attachment=True, download_name=f"{rid}_status.json")
    
    return jsonify({"error": "report not found"}), 404


@app.route("/api/runs/<rid>/files/<scene>/<filename>", methods=["GET", "HEAD"])
def get_file(rid: str, scene: str, filename: str):
    if filename not in ALLOWED_FILES:
        return jsonify({"error": "file not permitted"}), 400
    
    run_path, sensor = _find_run_dir(rid)
    if not run_path:
        return jsonify({"error": "run not found"}), 404
    
    # For EnMAP: scene_xx/filename
    target = run_path / scene / filename
    if not target.exists():
        # For Tanager: artifacts/filename (no scene subdirectory)
        target = run_path / "artifacts" / filename
    
    if not target.exists():
        return jsonify({"error": "file not found"}), 404
    if request.method == "HEAD":
        from flask import Response
        return Response(status=200, headers={"Content-Type": "application/octet-stream"})
    inline_exts = {".json", ".geojson"}
    as_attachment = target.suffix.lower() not in inline_exts
    return send_file(target, as_attachment=as_attachment, download_name=filename)


@app.get("/api/upload/info")
def upload_info():
    return jsonify({
        "max_bytes":          MAX_UPLOAD_BYTES,
        "max_mb":             MAX_UPLOAD_BYTES // (1024 * 1024),
        "allowed_extensions": sorted(ALLOWED_GEOTIFF_EXTS),
        "mode":               "upload_only",
        "raster_outputs":     False,
        "note":               "risk_map.tif and priority_map.tif are not produced in upload-only mode to save disk space.",
    })


# ── Admin API ─────────────────────────────────────────────────────────────────

def _admin_auth():
    """Return None if authorised, else a 401 response."""
    key = request.headers.get("X-Admin-Key") or request.args.get("key")
    if key != ADMIN_KEY:
        return jsonify({"error": "unauthorised"}), 401
    return None

def _run_info(run_dir: Path) -> dict | None:
    """Build a summary dict for one run directory."""
    sp = run_dir / "run_summary.json"
    if not sp.exists():
        return None
    data = json.loads(sp.read_text())
    scenes_info = []
    for sd in sorted(d for d in run_dir.iterdir() if d.is_dir()):
        stp = sd / "scene_statistics.json"
        if stp.exists():
            st = json.loads(stp.read_text())
            src = st.get("source", "")
            # list output files with sizes
            output_files = []
            for f in sorted(sd.iterdir()):
                if f.is_file():
                    output_files.append({
                        "name":     f.name,
                        "size_kb":  round(f.stat().st_size / 1024, 1),
                        "download": f"/api/runs/{run_dir.name}/files/{sd.name}/{f.name}",
                    })
            loc = st.get("location", {})
            city    = loc.get("city", "")
            state   = loc.get("state", "")
            country = loc.get("country", "")
            location_str = ", ".join(filter(None, [city, state, country]))
            scenes_info.append({
                "scene":        sd.name,
                "zones":        st.get("priority_zone_count", 0),
                "seconds":      round(st.get("processing_seconds", 0), 1),
                "source_file":  Path(src).name if src else "",
                "dims":         st.get("dimensions", []),
                "crs":          st.get("crs", ""),
                "location":     location_str,
                "output_files": output_files,
            })
    # disk usage (bytes)
    total_bytes = sum(f.stat().st_size for f in run_dir.rglob("*") if f.is_file())
    is_upload = any(sc["scene"].startswith("upload_") for sc in scenes_info)
    return {
        "run_id":      run_dir.name,
        "status":      data.get("status", "unknown"),
        "timestamp":   data.get("timestamp", ""),
        "source":      data.get("source", ""),
        "is_upload":   is_upload,
        "scenes":      scenes_info,
        "disk_kb":     round(total_bytes / 1024, 1),
        "dashboard_url": f"/dashboard?run_id={run_dir.name}"
                         + (f"&scene={scenes_info[0]['scene']}" if scenes_info else ""),
    }


@app.get("/api/admin/runs")
def admin_list_runs():
    """List all runs with metadata. Requires X-Admin-Key header."""
    auth_err = _admin_auth()
    if auth_err:
        return auth_err
    runs = []
    
    # Include both EnMAP and Tanager runs
    for directory in [OUT, DUAL_SENSOR_DIR]:
        if not directory.exists():
            continue
        for d in sorted(directory.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if not d.is_dir():
                continue
            info = _run_info(d)
            if info:
                runs.append(info)
    
    # Sort all runs by modified time
    runs.sort(key=lambda r: r.get("modified", ""), reverse=True)
    
    total_kb = sum(r["disk_kb"] for r in runs)
    return jsonify({"runs": runs, "total_runs": len(runs), "total_disk_kb": round(total_kb, 1)})


@app.delete("/api/admin/runs/<run_id>")
def admin_delete_run(run_id: str):
    """Delete a run directory permanently. Requires X-Admin-Key header."""
    auth_err = _admin_auth()
    if auth_err:
        return auth_err
    import re
    if not re.match(r'^AGRQ-[A-Za-z0-9_-]+$', run_id):
        return jsonify({"error": "invalid run_id"}), 400
    
    run_path, sensor = _find_run_dir(run_id)
    if not run_path:
        return jsonify({"error": "run not found"}), 404
    
    shutil.rmtree(run_path)
    with LOCK:
        RUNS.pop(run_id, None)
        ABORTS.pop(run_id, None)
    return jsonify({"deleted": run_id})


@app.get("/api/admin/live-runs")
def admin_list_live_runs():
    """
    List all completed runs in results/live_matrix/ AND results/sensor_uploads/ with scene metadata.
    Used by the Admin panel to browse available runs for promotion to demo.
    Requires X-Admin-Key header.
    """
    auth_err = _admin_auth()
    if auth_err:
        return auth_err

    def _scene_summary(scene_dir: Path) -> dict | None:
        stp = scene_dir / "scene_statistics.json"
        if not stp.exists():
            return None
        st  = json.loads(stp.read_text())
        loc = st.get("location", {})
        parts = [loc.get("city"), loc.get("state"), loc.get("country")]
        return {
            "scene":        scene_dir.name,
            "zones":        st.get("priority_zone_count", 0),
            "seconds":      round(st.get("processing_seconds", 0), 1),
            "location":     ", ".join(p for p in parts if p),
            "dims":         st.get("dimensions", []),
            "crs":          st.get("crs", ""),
            "valid_pixels": st.get("valid_pixels", 0),
        }

    runs = []
    
    # Check both EnMAP and Tanager directories
    for base_dir in [OUT, DUAL_SENSOR_DIR]:
        if not base_dir.exists():
            continue
            
        for run_dir in sorted(base_dir.iterdir(), key=lambda d: d.stat().st_mtime, reverse=True):
            if not run_dir.is_dir():
                continue
                
            # Try EnMAP format (run_summary.json)
            summary_path = run_dir / "run_summary.json"
            if summary_path.exists():
                try:
                    summary = json.loads(summary_path.read_text())
                except Exception:
                    continue
            # Try Tanager format (status.json)
            else:
                status_path = run_dir / "status.json"
                if not status_path.exists():
                    continue
                try:
                    summary = json.loads(status_path.read_text())
                except Exception:
                    continue
            
            scenes_info = [
                s for s in (
                    _scene_summary(d) for d in sorted(run_dir.iterdir()) if d.is_dir() and not d.name.startswith("_")
                ) if s
            ]
            if not scenes_info:
                continue
            total_bytes = sum(f.stat().st_size for f in run_dir.rglob("*") if f.is_file())
            runs.append({
                "run_id":    run_dir.name,
                "sensor":    summary.get("sensor", "enmap"),
                "status":    summary.get("status", "unknown"),
                "timestamp": summary.get("timestamp", summary.get("started_utc", "")),
                "scenes":    scenes_info,
                "disk_kb":   round(total_bytes / 1024, 1),
            })

    return jsonify({"runs": runs, "total": len(runs)})


# ── Independent-reference endpoints ──────────────────────────────────────────

@app.get("/api/runs/<rid>/independent-references")
def independent_references(rid: str):
    """List available independent corroboration references for a run/scene."""
    if not _INDEPENDENT_REFS_AVAILABLE:
        return jsonify({"error": "Independent-reference layer not installed."}), 503
    scene = request.args.get("scene")
    ref_root = ROOT / "results" / "independent_references" / rid
    
    run_path, sensor = _find_run_dir(rid)
    if not run_path:
        return jsonify({"error": "run not found"}), 404
    
    if not scene:
        roots = [x for x in (ref_root, run_path) if x.exists()]
        scenes = sorted({x.name for root in roots for x in root.iterdir() if x.is_dir() and not x.name.startswith("_")})
        scene = scenes[0] if len(scenes) == 1 else None
    if not scene:
        return jsonify({"error": "scene is required for multi-scene runs"}), 400
    return jsonify({
        "run_id":     rid,
        "scene":      scene,
        "references": list_references(ROOT, rid, scene),
    })


@app.get("/api/runs/<rid>/independent-references/<reference_id>")
def independent_reference(rid: str, reference_id: str):
    """Get a single independent corroboration artifact by reference_id."""
    if not _INDEPENDENT_REFS_AVAILABLE:
        return jsonify({"error": "Independent-reference layer not installed."}), 503
    scene = request.args.get("scene")
    ref_root = ROOT / "results" / "independent_references" / rid
    
    run_path, sensor = _find_run_dir(rid)
    if not run_path:
        return jsonify({"error": "run not found"}), 404
    
    if not scene:
        roots = [x for x in (ref_root, run_path) if x.exists()]
        scenes = sorted({x.name for root in roots for x in root.iterdir() if x.is_dir() and not x.name.startswith("_")})
        scene = scenes[0] if len(scenes) == 1 else None
    if not scene:
        return jsonify({"error": "scene is required for multi-scene runs"}), 400
    return jsonify(get_reference(ROOT, rid, scene, reference_id))


# ── Register dual-sensor blueprint for Tanager + EnMAP uploads ───────────────
try:
    import sys as _bp_sys
    _backend_api_dir = str(ROOT / "backend" / "api")
    if _backend_api_dir not in _bp_sys.path:
        _bp_sys.path.insert(0, _backend_api_dir)
    from dual_sensor_runs import dual_sensor_api
    app.register_blueprint(dual_sensor_api)
    print("✅ Dual-sensor API (Tanager + EnMAP) registered at /api/experiments/*")
except ImportError as e:
    print(f"⚠️  Dual-sensor API not available: {e}")

# Register chunked upload API
try:
    import sys as _chunk_sys
    _backend_api_dir = str(ROOT / "backend" / "api")
    if _backend_api_dir not in _chunk_sys.path:
        _chunk_sys.path.insert(0, _backend_api_dir)
    from chunked_upload import chunked_api
    app.register_blueprint(chunked_api)
    print("✅ Chunked upload API registered at /api/chunked/*")
except ImportError as e:
    print(f"⚠️  Chunked upload API not available: {e}")


# ── Entry-point ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="AgriSpectra-Q Production API (Upload-Only)")
    ap.add_argument("--host",  default="0.0.0.0")
    ap.add_argument("--port",  type=int, default=8765)
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()

    print("\nAgriSpectra-Q Production API (Upload-Only)")
    print("   Mode:    upload-only (no pre-loaded EnMAP scenes)")
    print("   Upload:  async — engine in background thread, 202 returned immediately")
    engine_status = "found" if ENGINE.exists() else "NOT FOUND - check backend/engine/live_matrix_engine.py"
    print(f"   Engine:  {engine_status}")
    print(f"   Uploads: {UPLOADS}")
    print(f"   Results: {OUT}\n")

    app.run(host=args.host, port=args.port, debug=args.debug, threaded=True)
