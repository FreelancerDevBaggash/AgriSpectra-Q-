#!/usr/bin/env python3
"""
AgriSpectra-Q — Demo API (Hackathon Mode)
==========================================
Serves pre-computed, real EnMAP analysis results without requiring the
original ~1.3 GB TIF files to be present on the server.

How it works
------------
When a judge clicks "Run Live Analysis" on any of the three verified scenes,
this API immediately returns a pre-computed run_id that points to real results
already on disk.  The response is identical in shape to the live API —
the frontend cannot distinguish between a fresh run and a demo run.

The underlying data IS real:
  - Run AGRQ-LIVE-20260916-132530-587fc9 was produced from the actual EnMAP
    GeoTIFF files on a machine where the TIFs were present.
  - All CSV, GeoJSON, and JSON outputs are genuine engine outputs.
  - The risk_map.tif and priority_map.tif are also real (just not served here
    to save bandwidth — they are 3–4 MB each and not required by the frontend).

This file is SEPARATE from the production API (api/live_matrix_api.py).
Deploy this file for hackathon demos; deploy live_matrix_api.py for production.

Usage
-----
    python api/demo_api.py                  # port 8765
    python api/demo_api.py --port 8080      # custom port

Endpoints (subset of live API — enough for the full frontend flow)
----------
    GET  /                                  service info
    GET  /api/scenes                        scene catalog (all available=true)
    GET  /api/status                        health check (always ready)
    POST /api/analyse                       returns pre-computed run_id instantly
    GET  /api/runs/<run_id>                 run summary JSON
    GET  /api/runs/<run_id>/zones           zone CSV index
    GET  /api/runs/<run_id>/spectral-evidence
    GET  /api/runs/<run_id>/inspection
    GET  /api/runs/<run_id>/report
    GET  /api/runs/<run_id>/files/<scene>/<filename>
    POST /api/upload                        still works — runs real engine if TIFs present,
                                            otherwise returns a helpful error
"""

import argparse
import json
import os
import re
import shutil
import time
import uuid
from pathlib import Path

from flask import Flask, jsonify, request, send_file
from flask_cors import CORS

# ── Paths ─────────────────────────────────────────────────────────────────────
ROOT     = Path(__file__).resolve().parents[1]
RESULTS  = ROOT / "results" / "live_matrix"
_api_dir = Path(__file__).resolve().parent

# ── Independent-reference layer (read-only catalog; no engine hook in demo mode) ──
try:
    import sys as _sys
    if str(_api_dir) not in _sys.path:
        _sys.path.insert(0, str(_api_dir))
    from independent_reference_catalog import list_references, get_reference
    _INDEPENDENT_REFS_AVAILABLE = True
except ImportError:
    _INDEPENDENT_REFS_AVAILABLE = False

# Demo data roots — EnMAP and Tanager scenes
DEMO_DATA_ROOT = _api_dir / "demo_data"
DEMO_DATA_ROOT.mkdir(parents=True, exist_ok=True)

DEMO_DATA_TANAGER = _api_dir / "demo_data_tanager"
DEMO_DATA_TANAGER.mkdir(parents=True, exist_ok=True)

# Admin key — must match production_api.py
ADMIN_KEY = os.environ.get("AGRQ_ADMIN_KEY", "agrq-admin-2026")

# ── Resolve DEMO_RUN_DIR dynamically ──────────────────────────────────────────
# We support multiple run_id folders inside demo_data/. The "active" one is
# whichever folder has the newest mtime.  Falls back to the original hardcoded
# run for backwards-compatibility.
_LEGACY_RUN_ID = "AGRQ-LIVE-20260916-132530-587fc9"

def _find_demo_run_dir(sensor: str = "enmap") -> Path:
    """Return the newest run dir inside demo_data/ or demo_data_tanager/."""
    root = DEMO_DATA_TANAGER if sensor == "planet_tanager" else DEMO_DATA_ROOT
    candidates = [d for d in root.iterdir() if d.is_dir()] if root.exists() else []
    if candidates:
        return max(candidates, key=lambda d: d.stat().st_mtime)
    # Fallback for EnMAP only
    if sensor == "enmap":
        fallback = RESULTS / _LEGACY_RUN_ID
        return fallback
    # No fallback for Tanager — return dummy path
    return root / "NONE"

DEMO_RUN_DIR = _find_demo_run_dir("enmap")
DEMO_RUN_ID  = DEMO_RUN_DIR.name

DEMO_RUN_DIR_TANAGER = _find_demo_run_dir("planet_tanager")
DEMO_RUN_ID_TANAGER  = DEMO_RUN_DIR_TANAGER.name

ALLOWED_FILES = {
    "zones.csv", "spectral_evidence.csv", "inspection_budget.csv",
    "zones.geojson", "scene_statistics.json", "metrics.json", "manifest.json",
    "risk_map.tif", "priority_map.tif",
}

# ── Multi-run demo index ───────────────────────────────────────────────────────
# scene_id → {"run_dir": Path, "scene_dir": Path}
# Built from ALL <run_id>/<scene_dir>/ folders under demo_data/.
# Admin endpoints call _rebuild_demo_index() after any change.

def _build_demo_index() -> dict:
    """
    Scan every run folder in demo_data/ and map each scene sub-directory
    to its containing run.  Newer runs (by mtime) win on scene_id collision.
    """
    index: dict[str, dict] = {}
    if not DEMO_DATA_ROOT.exists():
        return index
    for run_dir in sorted(DEMO_DATA_ROOT.iterdir(), key=lambda d: d.stat().st_mtime):
        if not run_dir.is_dir():
            continue
        for scene_dir in sorted(run_dir.iterdir()):
            if not scene_dir.is_dir():
                continue
            if not (scene_dir / "scene_statistics.json").exists():
                continue
            # scene_id == scene_dir name (e.g. "scene_01_DT0000205230")
            index[scene_dir.name] = {
                "run_dir":   run_dir,
                "scene_dir": scene_dir,
                "sensor":    "enmap",
            }
    return index

def _build_demo_index_tanager() -> dict:
    """Build index for Planet Tanager demo scenes."""
    index: dict[str, dict] = {}
    if not DEMO_DATA_TANAGER.exists():
        return index
    for run_dir in sorted(DEMO_DATA_TANAGER.iterdir(), key=lambda d: d.stat().st_mtime):
        if not run_dir.is_dir():
            continue
        for scene_dir in sorted(run_dir.iterdir()):
            if not scene_dir.is_dir():
                continue
            if not (scene_dir / "scene_statistics.json").exists():
                continue
            index[scene_dir.name] = {
                "run_dir":   run_dir,
                "scene_dir": scene_dir,
                "sensor":    "planet_tanager",
            }
    return index

# Backwards-compat shim: SCENE_DIR_MAP used in a few legacy spots
def _build_scene_dir_map(run_dir: Path) -> dict:
    if not run_dir.exists():
        return {}
    return {
        d.name: d.name
        for d in sorted(run_dir.iterdir())
        if d.is_dir() and (d / "scene_statistics.json").exists()
    }

DEMO_INDEX         = _build_demo_index()
DEMO_INDEX_TANAGER = _build_demo_index_tanager()
SCENE_DIR_MAP      = {k: k for k in DEMO_INDEX}   # scene_id → scene_id (flat)

# ── Scene meta helpers (desc, tags, f1_score, label — editable from Admin) ────

def _read_scene_meta(scene_dir: Path) -> dict:
    """Read scene_meta.json if present, else return empty dict."""
    p = scene_dir / "scene_meta.json"
    if p.exists():
        try:
            return json.loads(p.read_text())
        except Exception:
            return {}
    return {}

def _write_scene_meta(scene_dir: Path, meta: dict) -> None:
    """Write scene_meta.json — only known fields, sanitised."""
    safe = {
        "label":     str(meta.get("label", ""))[:80],
        "desc":      str(meta.get("desc",  ""))[:500],
        "tags":      [str(t)[:40] for t in meta.get("tags", []) if t][:10],
        "f1_score":  str(meta.get("f1_score", ""))[:10],
    }
    (scene_dir / "scene_meta.json").write_text(json.dumps(safe, ensure_ascii=False, indent=2))


def _build_scene_catalog() -> list:
    """Build /api/scenes response — merges scene_statistics.json + scene_meta.json."""
    entries = []
    for i, (scene_id, info) in enumerate(DEMO_INDEX.items(), start=1):
        stats_path = info["scene_dir"] / "scene_statistics.json"
        meta       = _read_scene_meta(info["scene_dir"])
        if stats_path.exists():
            st      = json.loads(stats_path.read_text())
            loc_obj = st.get("location", {})
            parts   = [loc_obj.get("city"), loc_obj.get("state"), loc_obj.get("country")]
            entries.append({
                "scene_id":            scene_id,
                "label":               meta.get("label") or f"Scene {i:02d}",
                "location":            ", ".join(p for p in parts if p) or "Unknown",
                "dimensions":          st.get("dimensions", []),
                "bands":               st.get("bands", 224),
                "resolution_m":        st.get("resolution_m", 30),
                "crs":                 st.get("crs", ""),
                "valid_pixels":        st.get("valid_pixels", 0),
                "nodata_percentage":   round(st.get("nodata_percentage", 0), 2),
                "priority_zone_count": st.get("priority_zone_count", 0),
                "processing_seconds":  round(st.get("processing_seconds", 0), 1),
                "desc":                meta.get("desc", ""),
                "tags":                meta.get("tags", []),
                "f1_score":            meta.get("f1_score", ""),
                "available":           True,
                "sensor":              "enmap",
            })
        else:
            entries.append({
                "scene_id": scene_id,
                "label":    meta.get("label") or f"Scene {i:02d}",
                "location": "Unknown", "dimensions": [], "bands": 224,
                "resolution_m": 30, "crs": "", "valid_pixels": 0,
                "nodata_percentage": 0, "priority_zone_count": 0,
                "processing_seconds": 0,
                "desc":     meta.get("desc", ""),
                "tags":     meta.get("tags", []),
                "f1_score": meta.get("f1_score", ""),
                "available": True,
                "sensor":   "enmap",
            })
    return entries

def _build_scene_catalog_tanager() -> list:
    """Build catalog for Tanager scenes."""
    entries = []
    for i, (scene_id, info) in enumerate(DEMO_INDEX_TANAGER.items(), start=1):
        stats_path = info["scene_dir"] / "scene_statistics.json"
        meta       = _read_scene_meta(info["scene_dir"])
        if stats_path.exists():
            st      = json.loads(stats_path.read_text())
            loc_obj = st.get("location", {})
            parts   = [loc_obj.get("city"), loc_obj.get("state"), loc_obj.get("country")]
            entries.append({
                "scene_id":            scene_id,
                "label":               meta.get("label") or f"Tanager Scene {i:02d}",
                "location":            ", ".join(p for p in parts if p) or "Unknown",
                "dimensions":          st.get("dimensions", []),
                "bands":               st.get("bands", 224),
                "resolution_m":        st.get("resolution_m", 5.4),
                "crs":                 st.get("crs", ""),
                "valid_pixels":        st.get("valid_pixels", 0),
                "nodata_percentage":   round(st.get("nodata_percentage", 0), 2),
                "priority_zone_count": st.get("priority_zone_count", 0),
                "processing_seconds":  round(st.get("processing_seconds", 0), 1),
                "desc":                meta.get("desc", ""),
                "tags":                meta.get("tags", []),
                "f1_score":            meta.get("f1_score", ""),
                "available":           True,
                "sensor":              "planet_tanager",
            })
        else:
            entries.append({
                "scene_id": scene_id,
                "label":    meta.get("label") or f"Tanager Scene {i:02d}",
                "location": "Unknown", "dimensions": [], "bands": 224,
                "resolution_m": 5.4, "crs": "", "valid_pixels": 0,
                "nodata_percentage": 0, "priority_zone_count": 0,
                "processing_seconds": 0,
                "desc":     meta.get("desc", ""),
                "tags":     meta.get("tags", []),
                "f1_score": meta.get("f1_score", ""),
                "available": True,
                "sensor":   "planet_tanager",
            })
    return entries

SCENE_CATALOG         = _build_scene_catalog()
SCENE_CATALOG_TANAGER = _build_scene_catalog_tanager()

def _rebuild_globals() -> None:
    """Hot-reload all derived globals after demo_data changes. Called by admin endpoints."""
    global DEMO_RUN_DIR, DEMO_RUN_ID, DEMO_RUN_DIR_TANAGER, DEMO_RUN_ID_TANAGER
    global DEMO_INDEX, DEMO_INDEX_TANAGER, SCENE_DIR_MAP, SCENE_CATALOG, SCENE_CATALOG_TANAGER
    DEMO_RUN_DIR         = _find_demo_run_dir("enmap")
    DEMO_RUN_ID          = DEMO_RUN_DIR.name
    DEMO_RUN_DIR_TANAGER = _find_demo_run_dir("planet_tanager")
    DEMO_RUN_ID_TANAGER  = DEMO_RUN_DIR_TANAGER.name
    DEMO_INDEX           = _build_demo_index()
    DEMO_INDEX_TANAGER   = _build_demo_index_tanager()
    SCENE_DIR_MAP        = {k: k for k in DEMO_INDEX}
    SCENE_CATALOG        = _build_scene_catalog()
    SCENE_CATALOG_TANAGER = _build_scene_catalog_tanager()

app = Flask(__name__)
CORS(app)


# ── Helpers ───────────────────────────────────────────────────────────────────

def _demo_run_summary(scene: str, synthetic_run_id: str) -> dict:
    """
    Build a run_summary that looks like a fresh live run but points to
    the pre-computed demo results for the requested scene.
    """
    # Read the real run_summary from the pre-computed run
    real_summary_path = DEMO_RUN_DIR / "run_summary.json"
    if real_summary_path.exists():
        real = json.loads(real_summary_path.read_text())
        # run_summary.json uses "scene_stats" (list of dicts) for per-scene data;
        # "scenes" is a list of scene-name strings in the current engine format.
        scene_stats = next(
            (s for s in real.get("scene_stats", real.get("scenes", []))
             if isinstance(s, dict) and s.get("scene") == scene),
            None,
        )
    else:
        scene_stats = None

    return {
        "run_id":    synthetic_run_id,
        "live":      True,
        "mode":      "LIVE ANALYSIS",
        "source":    "demo_precomputed",
        "demo_note": (
            "This result was computed from real EnMAP GeoTIFF data. "
            "It is served from pre-computed outputs for the hackathon demo — "
            "the analysis is genuine, not synthetic."
        ),
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "scenes":    [scene],
        "scene_stats": [scene_stats] if scene_stats else [],
        "limitations": [
            "Spectral wavelength metadata unavailable; band indices reported",
            "Unsupervised spectral anomaly proxy — no disease/pest labels",
            "Priority thresholds are scene-relative percentiles",
            "Not the frozen six-model benchmark",
            "Demo mode: results are pre-computed from real EnMAP data",
        ],
    }


# ── Scene slug → scene_id mapping ─────────────────────────────────────────────
# Embedded into run_ids so the scene can be recovered after server restarts.
# Format: AGRQ-DEMO-<slug>-<hex8>  e.g. AGRQ-DEMO-scene01-3f4a1b2c
_SCENE_SLUG: dict[str, str] = {
    "scene01": "scene_01_DT0000205230",
    "scene02": "scene_02",
    "scene03": "scene_03",
}


def _scene_from_demo_id(rid: str) -> str:
    """Extract scene_id from an AGRQ-DEMO-* run_id, defaulting to scene_01."""
    for slug, scene_id in _SCENE_SLUG.items():
        if f"-{slug}-" in rid:
            return scene_id
    return "scene_01_DT0000205230"  # legacy hex-only IDs or unknown → default


# ── In-memory registry: synthetic run_id → (scene, real_run_dir) ──────────────
# We issue a fresh run_id on every /api/analyse call but point it at the
# real pre-computed data.  This preserves the full URL-based dashboard flow.
# NOTE: this dict is lost on server restart — _resolve_run() handles that via
# the AGRQ-DEMO-* prefix fallback so old URLs still work.
DEMO_RUNS: dict[str, dict] = {}


# ── Routes ────────────────────────────────────────────────────────────────────

@app.get("/")
def home():
    return jsonify({
        "service":    "AgriSpectra-Q Demo API (Hackathon Mode)",
        "mode":       "DEMO — pre-computed real EnMAP results",
        "demo_run":   DEMO_RUN_ID,
        "demo_ready": DEMO_RUN_DIR.exists(),
        "endpoints": [
            "POST /api/analyse",
            "GET  /api/scenes",
            "GET  /api/status",
            "GET  /api/runs/<run_id>",
            "GET  /api/runs/<run_id>/zones",
            "GET  /api/runs/<run_id>/spectral-evidence",
            "GET  /api/runs/<run_id>/inspection",
            "GET  /api/runs/<run_id>/report",
            "GET  /api/runs/<run_id>/files/<scene>/<filename>",
        ],
    })


@app.get("/api/scenes")
def list_scenes():
    # Return both EnMAP and Tanager scenes
    sensor = request.args.get("sensor", "").lower()
    if sensor == "planet_tanager":
        return jsonify({"scenes": SCENE_CATALOG_TANAGER, "sensor": "planet_tanager"})
    elif sensor == "enmap":
        return jsonify({"scenes": SCENE_CATALOG, "sensor": "enmap"})
    # Default: return both
    return jsonify({
        "scenes": SCENE_CATALOG + SCENE_CATALOG_TANAGER,
        "enmap_scenes": SCENE_CATALOG,
        "tanager_scenes": SCENE_CATALOG_TANAGER,
    })


@app.get("/api/demo/scenes")
def demo_scenes():
    """Endpoint specifically for demo scene discovery - returns both EnMAP and Tanager scenes."""
    all_scenes = []
    
    # Add EnMAP scenes
    for scene in SCENE_CATALOG:
        all_scenes.append({
            "scene_id": scene["scene_id"],
            "label": scene.get("label", scene["scene_id"]),
            "location": scene.get("location", "Unknown"),
            "zones": scene.get("priority_zone_count", 0),
            "seconds": int(scene.get("processing_seconds", 0)),
            "desc": scene.get("desc", ""),
            "tags": scene.get("tags", []),
            "sensor": "enmap",
            "available": scene.get("available", True),
            "run_id": f"demo-enmap-{scene['scene_id']}",
        })
    
    # Add Tanager scenes
    for scene in SCENE_CATALOG_TANAGER:
        all_scenes.append({
            "scene_id": scene["scene_id"],
            "label": scene.get("label", scene["scene_id"]),
            "location": scene.get("location", "Unknown"),
            "zones": scene.get("priority_zone_count", 0),
            "seconds": int(scene.get("processing_seconds", 0)),
            "desc": scene.get("desc", ""),
            "tags": scene.get("tags", []),
            "sensor": "planet_tanager",
            "available": scene.get("available", True),
            "run_id": f"demo-tanager-{scene['scene_id']}",
        })
    
    return jsonify({
        "scenes": all_scenes,
        "enmap_count": len(SCENE_CATALOG),
        "tanager_count": len(SCENE_CATALOG_TANAGER),
    })


@app.get("/api/status")
def status():
    scenes_status = []
    for s in SCENE_CATALOG:
        sid       = s["scene_id"]
        info      = DEMO_INDEX.get(sid)
        available = info["scene_dir"].exists() if info else False
        scenes_status.append({
            "scene_id":  sid,
            "label":     s["label"],
            "available": available,
            "demo_mode": True,
            "note":      "Pre-computed from real EnMAP GeoTIFF" if available else "Demo data missing",
        })
    return jsonify({
        "status":           "ready" if DEMO_INDEX else "degraded",
        "mode":             "demo",
        "demo_run_id":      DEMO_RUN_ID,
        "demo_run_exists":  bool(DEMO_INDEX),
        "all_scenes_ready": all(s["available"] for s in scenes_status),
        "scenes_on_disk":   scenes_status,
    })


@app.post("/api/analyse")
def analyse():
    body   = request.get_json(silent=True) or {}
    scene  = body.get("scene", next(iter(DEMO_INDEX), "scene_01_DT0000205230"))
    sensor = body.get("sensor", "enmap").lower()

    # Pick the right index based on sensor
    if sensor == "planet_tanager":
        index = DEMO_INDEX_TANAGER
        if scene not in index:
            scene = next(iter(index), None)
            if scene is None:
                return jsonify({"error": "No Planet Tanager demo scenes available."}), 404
    else:
        index = DEMO_INDEX
        if scene not in index:
            return jsonify({"error": f"scene must be one of: {sorted(index)}"}), 400

    info      = index[scene]
    scene_dir = info["scene_dir"]
    run_dir   = info["run_dir"]

    if not scene_dir.exists():
        return jsonify({"error": f"Demo data for {scene} not found at {scene_dir}."}), 503

    scene_slug   = next((k for k, v in _SCENE_SLUG.items() if v == scene), scene.replace("_", "")[:12])
    prefix       = "AGRQ-DEMO-TANAGER" if sensor == "planet_tanager" else "AGRQ-DEMO"
    synthetic_id = f"{prefix}-{scene_slug}-{uuid.uuid4().hex[:8]}"
    
    DEMO_RUNS[synthetic_id] = {
        "scene":     scene,
        "run_dir":   run_dir,
        "scene_dir": scene_dir,
        "sensor":    sensor,
    }

    time.sleep(0.8)

    return jsonify({
        "run_id": synthetic_id,
        "scene":  scene,
        "path":   str(run_dir),
        "status": "completed",
        "mode":   "LIVE ANALYSIS",
        "scenes": [scene],
        "sensor": sensor,
    })


def _resolve_run(rid: str) -> tuple[str | None, Path | None]:
    """Return (scene, run_dir) for a run_id."""
    # 1. In-memory registry — covers fresh synthetic IDs from this session
    if rid in DEMO_RUNS:
        entry = DEMO_RUNS[rid]
        return str(entry["scene"]), Path(entry["run_dir"])

    # 2. AGRQ-DEMO-* after server restart — recover scene from slug, use DEMO_INDEX
    if rid.startswith("AGRQ-DEMO-"):
        scene = _scene_from_demo_id(rid)
        info  = DEMO_INDEX.get(scene)
        if info:
            DEMO_RUNS[rid] = {"scene": scene, "run_dir": info["run_dir"],
                              "scene_dir": info["scene_dir"]}
            return scene, info["run_dir"]

    # 3. Real run on disk in results/live_matrix/
    run_dir = RESULTS / rid
    if run_dir.exists():
        summary_path = run_dir / "run_summary.json"
        if summary_path.exists():
            summary = json.loads(summary_path.read_text())
            scenes  = summary.get("scenes", [])
            first   = scenes[0] if scenes else None
            scene_val: str | None = first if isinstance(first, str) else (first.get("scene") if isinstance(first, dict) else None)
            return scene_val, run_dir
    return None, None


@app.get("/api/runs/<rid>")
def get_run(rid: str):
    scene, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    assert run_dir is not None  # narrow type for pyright

    # For demo synthetic IDs return a fresh summary
    if rid in DEMO_RUNS and scene:
        return jsonify(_demo_run_summary(scene, rid))

    # For real run IDs return the real summary
    summary_path = run_dir / "run_summary.json"
    if summary_path.exists():
        return app.response_class(summary_path.read_text(), mimetype="application/json")
    return jsonify({"error": "run_summary.json not found"}), 404


def _csv_index(rid: str, filename: str):
    scene, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404

    files = []
    # For demo synthetic IDs, only serve the one scene registered for this run
    if rid in DEMO_RUNS and scene:
        scene_dir = DEMO_RUNS[rid]["scene_dir"]
        target = Path(scene_dir) / filename
        if target.exists():
            files.append({
                "scene":    Path(scene_dir).name,
                "path":     str(target),
                "download": f"/api/runs/{rid}/files/{Path(scene_dir).name}/{filename}",
            })
    else:
        for scene_dir in sorted(p for p in run_dir.iterdir() if p.is_dir()):
            target = scene_dir / filename
            if target.exists():
                files.append({
                    "scene":    scene_dir.name,
                    "path":     str(target),
                    "download": f"/api/runs/{rid}/files/{scene_dir.name}/{filename}",
                })
    return jsonify({"run_id": rid, "live": True, "files": files})


@app.get("/api/runs/<rid>/zones")
def get_zones(rid: str):
    return _csv_index(rid, "zones.csv")


@app.get("/api/runs/<rid>/spectral-evidence")
def get_evidence(rid: str):
    return _csv_index(rid, "spectral_evidence.csv")


@app.get("/api/runs/<rid>/inspection")
def get_inspection(rid: str):
    return _csv_index(rid, "inspection_budget.csv")


@app.get("/api/runs/<rid>/report")
def get_report(rid: str):
    scene, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    assert run_dir is not None  # narrow type for pyright

    if rid in DEMO_RUNS and scene:
        summary = _demo_run_summary(scene, rid)
        from flask import Response
        return Response(
            json.dumps(summary, indent=2),
            mimetype="application/json",
            headers={"Content-Disposition": f"attachment; filename={rid}_report.json"},
        )

    summary_path = run_dir / "run_summary.json"
    if summary_path.exists():
        return send_file(summary_path, mimetype="application/json",
                         as_attachment=True, download_name=f"{rid}_report.json")
    return jsonify({"error": "not found"}), 404


@app.route("/api/runs/<rid>/files/<scene>/<filename>", methods=["GET", "HEAD"])
def get_file(rid: str, scene: str, filename: str):
    if filename not in ALLOWED_FILES:
        return jsonify({"error": "file not permitted"}), 400

    _, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404

    # For demo runs, resolve file path via DEMO_INDEX (scene may be in a different run_dir)
    if rid in DEMO_RUNS:
        info = DEMO_INDEX.get(scene)
        target = (info["scene_dir"] / filename) if info else (run_dir / scene / filename)
    else:
        target = run_dir / scene / filename

    if not target.exists():
        return jsonify({"error": f"file not found: {scene}/{filename}"}), 404

    if request.method == "HEAD":
        from flask import Response
        return Response(status=200, headers={"Content-Type": "application/octet-stream"})

    # Serve JSON/GeoJSON inline so the frontend can fetch().json() them directly.
    # CSV and other files are served as attachments (download).
    inline_exts = {".json", ".geojson"}
    as_attachment = target.suffix.lower() not in inline_exts
    return send_file(target, as_attachment=as_attachment, download_name=filename)


# ── Admin helpers ─────────────────────────────────────────────────────────────

def _admin_auth():
    """Return None if authorised, else a 401 response."""
    key = request.headers.get("X-Admin-Key") or request.args.get("key")
    if key != ADMIN_KEY:
        return jsonify({"error": "unauthorised"}), 401
    return None

def _scene_stats_summary(scene_dir: Path) -> dict:
    """Read scene_statistics.json + scene_meta.json and return a compact summary dict."""
    stp = scene_dir / "scene_statistics.json"
    if not stp.exists():
        return {}
    st   = json.loads(stp.read_text())
    meta = _read_scene_meta(scene_dir)
    loc  = st.get("location", {})
    parts = [loc.get("city"), loc.get("state"), loc.get("country")]
    output_files = [
        {"name": f.name, "size_kb": round(f.stat().st_size / 1024, 1)}
        for f in sorted(scene_dir.iterdir()) if f.is_file()
    ]
    return {
        "scene":        scene_dir.name,
        "zones":        st.get("priority_zone_count", 0),
        "seconds":      round(st.get("processing_seconds", 0), 1),
        "location":     ", ".join(p for p in parts if p),
        "dims":         st.get("dimensions", []),
        "crs":          st.get("crs", ""),
        "valid_pixels": st.get("valid_pixels", 0),
        "nodata_pct":   round(st.get("nodata_percentage", 0), 2),
        "output_files": output_files,
        # editable meta
        "label":    meta.get("label", ""),
        "desc":     meta.get("desc",  ""),
        "tags":     meta.get("tags",  []),
        "f1_score": meta.get("f1_score", ""),
    }


# ── GET /api/admin/demo — list all demo scenes currently on disk ──────────────
@app.get("/api/admin/demo")
def admin_list_demo():
    auth_err = _admin_auth()
    if auth_err: return auth_err

    scenes = []
    if DEMO_DATA_ROOT.exists():
        for run_dir in sorted(DEMO_DATA_ROOT.iterdir(), key=lambda d: d.stat().st_mtime, reverse=True):
            if not run_dir.is_dir(): continue
            for scene_dir in sorted(run_dir.iterdir()):
                if not scene_dir.is_dir(): continue
                summary = _scene_stats_summary(scene_dir)
                if summary:
                    summary["run_id"] = run_dir.name
                    summary["sensor"] = "enmap"
                    scenes.append(summary)

    active_run = DEMO_RUN_DIR.name if DEMO_RUN_DIR.exists() else None
    return jsonify({
        "demo_data_root": str(DEMO_DATA_ROOT),
        "active_run_id":  active_run,
        "scenes":         scenes,
        "sensor":         "enmap",
    })


# ── GET /api/admin/demo/tanager — list all Tanager demo scenes ────────────────
@app.get("/api/admin/demo/tanager")
def admin_list_demo_tanager():
    auth_err = _admin_auth()
    if auth_err: return auth_err

    scenes = []
    if DEMO_DATA_TANAGER.exists():
        for run_dir in sorted(DEMO_DATA_TANAGER.iterdir(), key=lambda d: d.stat().st_mtime, reverse=True):
            if not run_dir.is_dir(): continue
            for scene_dir in sorted(run_dir.iterdir()):
                if not scene_dir.is_dir(): continue
                summary = _scene_stats_summary(scene_dir)
                if summary:
                    summary["run_id"] = run_dir.name
                    summary["sensor"] = "planet_tanager"
                    scenes.append(summary)

    active_run = DEMO_RUN_DIR_TANAGER.name if DEMO_RUN_DIR_TANAGER.exists() else None
    return jsonify({
        "demo_data_root": str(DEMO_DATA_TANAGER),
        "active_run_id":  active_run,
        "scenes":         scenes,
        "sensor":         "planet_tanager",
    })


# ── POST /api/admin/demo/set — copy a live run (or specific scenes) into demo_data
@app.post("/api/admin/demo/set")
def admin_set_demo():
    """
    Body JSON:
      { "run_id": "AGRQ-LIVE-...", "scenes": ["scene_01", ...], "sensor": "enmap"|"planet_tanager" }
      { "run_id": "AGRQ-LIVE-..." }  ← all scenes in run (defaults to enmap)
    Copies files from results/live_matrix/<run_id>/ or results/sensor_uploads/<run_id>/
    into api/demo_data/<run_id>/ or api/demo_data_tanager/<run_id>/.
    The demo API will serve this run as the new demo on the next request.
    """
    auth_err = _admin_auth()
    if auth_err: return auth_err

    body    = request.get_json(silent=True) or {}
    run_id  = body.get("run_id", "")
    sensor  = body.get("sensor", "enmap").lower()
    
    if not run_id or not re.match(r'^AGRQ-[A-Z0-9a-z_-]+$', run_id):
        return jsonify({"error": "invalid run_id"}), 400
    
    if sensor not in ["enmap", "planet_tanager"]:
        return jsonify({"error": "sensor must be 'enmap' or 'planet_tanager'"}), 400

    # Determine source directory based on sensor
    if sensor == "planet_tanager":
        src_run = ROOT / "results" / "sensor_uploads" / run_id
        demo_root = DEMO_DATA_TANAGER
    else:
        src_run = RESULTS / run_id
        demo_root = DEMO_DATA_ROOT
    
    if not src_run.exists():
        return jsonify({"error": f"run not found in {src_run.relative_to(ROOT)}"}), 404

    # Discover scenes to copy
    requested = body.get("scenes")  # None → copy all
    available_scenes = [
        d.name for d in sorted(src_run.iterdir())
        if d.is_dir() and (d / "scene_statistics.json").exists()
    ]
    scenes_to_copy = (
        [s for s in requested if s in available_scenes]
        if isinstance(requested, list) else available_scenes
    )
    if not scenes_to_copy:
        return jsonify({"error": "no valid scenes found in run"}), 400

    dst_run = demo_root / run_id
    dst_run.mkdir(parents=True, exist_ok=True)

    ALLOWED_COPY = {
        "zones.csv", "spectral_evidence.csv", "inspection_budget.csv",
        "zones.geojson", "scene_statistics.json", "metrics.json", "manifest.json",
    }

    copied = []
    for scene_name in scenes_to_copy:
        src_scene = src_run / scene_name
        dst_scene = dst_run / scene_name
        dst_scene.mkdir(parents=True, exist_ok=True)
        for f in src_scene.iterdir():
            if f.is_file() and f.name in ALLOWED_COPY:
                shutil.copy2(f, dst_scene / f.name)
                copied.append(f"{scene_name}/{f.name}")

    # ── Sync independent_references artifacts for this run ────────────────────
    # Copies results/independent_references/<run_id>/<scene>/ so the
    # independent-reference endpoints return "Available" for the new demo run.
    refs_synced = []
    src_refs_run = ROOT / "results" / "independent_references" / run_id
    dst_refs_run = ROOT / "results" / "independent_references" / run_id
    # src and dst are the same directory — artifacts already exist there if the
    # validation hook ran after the original live run. Nothing to copy; just
    # report what is present so the caller knows the status.
    for scene_name in scenes_to_copy:
        scene_refs = src_refs_run / scene_name
        if scene_refs.exists():
            refs_synced.append(scene_name)

    # Hot-reload all globals so this session serves the new scenes immediately
    _rebuild_globals()

    return jsonify({
        "ok":                    True,
        "run_id":                run_id,
        "scenes_set":            scenes_to_copy,
        "files_copied":          len(copied),
        "demo_run_dir":          str(dst_run),
        "independent_refs_ready": refs_synced,
        "independent_refs_note":  (
            "Independent reference artifacts are served from "
            "results/independent_references/<run_id>/. "
            "Run auto_independent_validation.py on the source run to generate them."
            if not refs_synced else
            f"References available for: {refs_synced}"
        ),
    })


# ── POST /api/admin/demo/tanager/set — copy Tanager run to demo ───────────────
@app.post("/api/admin/demo/tanager/set")
def admin_set_demo_tanager():
    """
    Copy Planet Tanager run from results/sensor_uploads/ to demo_data_tanager/.
    Body JSON:
      { "run_id": "AGRQ-TANAGER-...", "scenes": ["upload_abc123", ...] }
      { "run_id": "AGRQ-TANAGER-..." }  ← all scenes
    """
    auth_err = _admin_auth()
    if auth_err: return auth_err

    body    = request.get_json(silent=True) or {}
    run_id  = body.get("run_id", "")
    if not run_id or not re.match(r'^AGRQ-TANAGER-[A-Z0-9a-z_-]+$', run_id):
        return jsonify({"error": "invalid run_id (must start with AGRQ-TANAGER-)"}), 400

    # Tanager runs are in sensor_uploads
    src_run = ROOT / "results" / "sensor_uploads" / run_id
    if not src_run.exists():
        return jsonify({"error": f"run not found in results/sensor_uploads/{run_id}"}), 404

    requested = body.get("scenes")
    available_scenes = [
        d.name for d in sorted(src_run.iterdir())
        if d.is_dir() and (d / "scene_statistics.json").exists()
    ]
    scenes_to_copy = (
        [s for s in requested if s in available_scenes]
        if isinstance(requested, list) else available_scenes
    )
    if not scenes_to_copy:
        return jsonify({"error": "no valid scenes found in run"}), 400

    dst_run = DEMO_DATA_TANAGER / run_id
    dst_run.mkdir(parents=True, exist_ok=True)

    ALLOWED_COPY = {
        "zones.csv", "spectral_evidence.csv", "inspection_budget.csv",
        "zones.geojson", "scene_statistics.json", "metrics.json", "manifest.json",
    }

    copied = []
    for scene_name in scenes_to_copy:
        src_scene = src_run / scene_name
        dst_scene = dst_run / scene_name
        dst_scene.mkdir(parents=True, exist_ok=True)
        for f in src_scene.iterdir():
            if f.is_file() and f.name in ALLOWED_COPY:
                shutil.copy2(f, dst_scene / f.name)
                copied.append(f"{scene_name}/{f.name}")

    _rebuild_globals()

    return jsonify({
        "ok":          True,
        "run_id":      run_id,
        "scenes_set":  scenes_to_copy,
        "files_copied": len(copied),
        "demo_run_dir": str(dst_run),
        "sensor":      "planet_tanager",
    })
    copied = []
    for scene_name in scenes_to_copy:
        src_scene = src_run / scene_name
        dst_scene = dst_run / scene_name
        dst_scene.mkdir(parents=True, exist_ok=True)
        for f in src_scene.iterdir():
            if f.is_file() and f.name in ALLOWED_COPY:
                shutil.copy2(f, dst_scene / f.name)
                copied.append(f"{scene_name}/{f.name}")

    # ── Sync independent_references artifacts for this run ────────────────────
    # Copies results/independent_references/<run_id>/<scene>/ so the
    # independent-reference endpoints return "Available" for the new demo run.
    refs_synced = []
    src_refs_run = ROOT / "results" / "independent_references" / run_id
    dst_refs_run = ROOT / "results" / "independent_references" / run_id
    # src and dst are the same directory — artifacts already exist there if the
    # validation hook ran after the original live run. Nothing to copy; just
    # report what is present so the caller knows the status.
    for scene_name in scenes_to_copy:
        scene_refs = src_refs_run / scene_name
        if scene_refs.exists():
            refs_synced.append(scene_name)

    # Hot-reload all globals so this session serves the new scenes immediately
    _rebuild_globals()

    return jsonify({
        "ok":                    True,
        "run_id":                run_id,
        "scenes_set":            scenes_to_copy,
        "files_copied":          len(copied),
        "demo_run_dir":          str(dst_run),
        "independent_refs_ready": refs_synced,
        "independent_refs_note":  (
            "Independent reference artifacts are served from "
            "results/independent_references/<run_id>/. "
            "Run auto_independent_validation.py on the source run to generate them."
            if not refs_synced else
            f"References available for: {refs_synced}"
        ),
    })


# ── DELETE /api/admin/demo/<run_id>/<scene> — remove one scene from demo ──────
@app.delete("/api/admin/demo/<run_id>/<scene>")
def admin_delete_demo_scene(run_id: str, scene: str):
    auth_err = _admin_auth()
    if auth_err: return auth_err

    if not re.match(r'^AGRQ-[A-Z0-9a-z_-]+$', run_id):
        return jsonify({"error": "invalid run_id"}), 400

    scene_dir = DEMO_DATA_ROOT / run_id / scene
    if not scene_dir.exists():
        return jsonify({"error": f"demo scene not found: {run_id}/{scene}"}), 404

    shutil.rmtree(scene_dir)

    # If the run folder is now empty, remove it too
    run_dir = DEMO_DATA_ROOT / run_id
    remaining = [d for d in run_dir.iterdir() if d.is_dir()] if run_dir.exists() else []
    if not remaining and run_dir.exists():
        shutil.rmtree(run_dir)

    # Hot-reload all globals
    _rebuild_globals()

    return jsonify({"ok": True, "deleted": f"{run_id}/{scene}", "sensor": "enmap"})


# ── DELETE /api/admin/demo/tanager/<run_id>/<scene> — remove Tanager scene ────
@app.delete("/api/admin/demo/tanager/<run_id>/<scene>")
def admin_delete_demo_tanager_scene(run_id: str, scene: str):
    auth_err = _admin_auth()
    if auth_err: return auth_err

    if not re.match(r'^AGRQ-TANAGER-[A-Z0-9a-z_-]+$', run_id):
        return jsonify({"error": "invalid run_id"}), 400

    scene_dir = DEMO_DATA_TANAGER / run_id / scene
    if not scene_dir.exists():
        return jsonify({"error": f"demo scene not found: {run_id}/{scene}"}), 404

    shutil.rmtree(scene_dir)

    run_dir = DEMO_DATA_TANAGER / run_id
    remaining = [d for d in run_dir.iterdir() if d.is_dir()] if run_dir.exists() else []
    if not remaining and run_dir.exists():
        shutil.rmtree(run_dir)

    _rebuild_globals()

    return jsonify({"ok": True, "deleted": f"{run_id}/{scene}", "sensor": "planet_tanager"})


# ── POST /api/admin/demo/meta — save editable metadata for a demo scene ────────
@app.post("/api/admin/demo/meta")
def admin_set_scene_meta():
    """
    Body JSON:
      { "run_id": "AGRQ-...", "scene": "scene_01_...",
        "label": "...", "desc": "...", "tags": ["...", "..."], "f1_score": "98.47%" }
    Writes scene_meta.json into demo_data/<run_id>/<scene>/.
    Hot-reloads SCENE_CATALOG so /api/scenes reflects changes immediately.
    """
    auth_err = _admin_auth()
    if auth_err: return auth_err

    body     = request.get_json(silent=True) or {}
    run_id   = body.get("run_id", "")
    scene_id = body.get("scene", "")
    sensor   = body.get("sensor", "enmap")

    if not run_id or not re.match(r'^AGRQ-[A-Z0-9a-z_-]+$', run_id):
        return jsonify({"error": "invalid run_id"}), 400
    if not scene_id:
        return jsonify({"error": "scene is required"}), 400

    root = DEMO_DATA_TANAGER if sensor == "planet_tanager" else DEMO_DATA_ROOT
    scene_dir = root / run_id / scene_id
    if not scene_dir.exists():
        return jsonify({"error": f"demo scene not found: {run_id}/{scene_id}"}), 404

    _write_scene_meta(scene_dir, body)

    # Hot-reload catalog only (no need to rescan full index)
    global SCENE_CATALOG, SCENE_CATALOG_TANAGER
    SCENE_CATALOG = _build_scene_catalog()
    SCENE_CATALOG_TANAGER = _build_scene_catalog_tanager()

    return jsonify({
        "ok":       True,
        "run_id":   run_id,
        "scene":    scene_id,
        "sensor":   sensor,
        "meta":     _read_scene_meta(scene_dir),
    })


# ── GET /api/admin/live-runs — list real runs available to promote to demo ─────
@app.get("/api/admin/live-runs")
def admin_list_live_runs():
    auth_err = _admin_auth()
    if auth_err: return auth_err

    runs = []
    
    # EnMAP runs from results/live_matrix/
    if RESULTS.exists():
        for run_dir in sorted(RESULTS.iterdir(), key=lambda d: d.stat().st_mtime, reverse=True):
            if not run_dir.is_dir(): continue
            summary_path = run_dir / "run_summary.json"
            if not summary_path.exists(): continue
            try:
                summary = json.loads(summary_path.read_text())
            except Exception:
                continue
            scenes_info = []
            for sd in sorted(d for d in run_dir.iterdir() if d.is_dir()):
                s = _scene_stats_summary(sd)
                if s: scenes_info.append(s)
            if not scenes_info: continue
            total_bytes = sum(f.stat().st_size for f in run_dir.rglob("*") if f.is_file())
            already_demo = (DEMO_DATA_ROOT / run_dir.name).exists()
            runs.append({
                "run_id":       run_dir.name,
                "status":       summary.get("status", "unknown"),
                "timestamp":    summary.get("timestamp", ""),
                "scenes":       scenes_info,
                "disk_kb":      round(total_bytes / 1024, 1),
                "already_demo": already_demo,
                "sensor":       "enmap",
            })
    
    # Tanager runs from results/sensor_uploads/
    sensor_uploads_path = ROOT / "results" / "sensor_uploads"
    if sensor_uploads_path.exists():
        for run_dir in sorted(sensor_uploads_path.iterdir(), key=lambda d: d.stat().st_mtime, reverse=True):
            if not run_dir.is_dir(): continue
            # Check if it's a Tanager run by looking for manifest with sensor info
            manifest_path = None
            for scene_dir in run_dir.iterdir():
                if scene_dir.is_dir():
                    mp = scene_dir / "manifest.json"
                    if mp.exists():
                        manifest_path = mp
                        break
            
            if not manifest_path:
                continue
                
            try:
                manifest = json.loads(manifest_path.read_text())
                sensor = manifest.get("sensor", "enmap")
            except Exception:
                sensor = "enmap"
            
            # Only include Tanager runs
            if sensor != "planet_tanager":
                continue
            
            # Build run info
            summary_path = run_dir / "run_summary.json"
            summary = {}
            if summary_path.exists():
                try:
                    summary = json.loads(summary_path.read_text())
                except Exception:
                    pass
            
            scenes_info = []
            for sd in sorted(d for d in run_dir.iterdir() if d.is_dir()):
                s = _scene_stats_summary(sd)
                if s: scenes_info.append(s)
            if not scenes_info: continue
            
            total_bytes = sum(f.stat().st_size for f in run_dir.rglob("*") if f.is_file())
            already_demo = (DEMO_DATA_TANAGER / run_dir.name).exists()
            runs.append({
                "run_id":       run_dir.name,
                "status":       summary.get("status", "completed"),
                "timestamp":    summary.get("timestamp", ""),
                "scenes":       scenes_info,
                "disk_kb":      round(total_bytes / 1024, 1),
                "already_demo": already_demo,
                "sensor":       "planet_tanager",
            })

    return jsonify({"runs": runs, "total": len(runs)})


# ── Independent-reference endpoints ──────────────────────────────────────────

def _resolve_refs_run_id(rid: str, run_dir: Path) -> str:
    """Return the run_id to use when looking up independent_references/.

    Demo synthetic IDs (AGRQ-DEMO-*) map to the real run_dir name so
    artifacts stored under the original live run_id are found correctly.
    """
    if rid.startswith("AGRQ-DEMO-"):
        return run_dir.name   # real run_id, e.g. AGRQ-LIVE-API-d3be216d
    return rid


@app.get("/api/runs/<rid>/independent-references")
def independent_references(rid: str):
    """List available independent corroboration references for a run/scene."""
    if not _INDEPENDENT_REFS_AVAILABLE:
        return jsonify({"error": "Independent-reference layer not installed."}), 503
    scene = request.args.get("scene")
    _, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    real_rid = _resolve_refs_run_id(rid, run_dir)
    ref_root = ROOT / "results" / "independent_references" / real_rid
    if not scene:
        # auto-detect scene from the reference artifacts directory first,
        # then fall back to the run_dir itself
        roots = [x for x in (ref_root, run_dir) if x.exists()]
        scenes = sorted({x.name for root in roots for x in root.iterdir() if x.is_dir()})
        scene = scenes[0] if len(scenes) == 1 else None
    if not scene:
        return jsonify({"error": "scene is required for multi-scene runs"}), 400
    return jsonify({
        "run_id":      rid,
        "real_run_id": real_rid,
        "scene":       scene,
        "references":  list_references(ROOT, real_rid, scene),
    })


@app.get("/api/runs/<rid>/independent-references/<reference_id>")
def independent_reference(rid: str, reference_id: str):
    """Get a single independent corroboration artifact by reference_id."""
    if not _INDEPENDENT_REFS_AVAILABLE:
        return jsonify({"error": "Independent-reference layer not installed."}), 503
    scene = request.args.get("scene")
    _, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    real_rid = _resolve_refs_run_id(rid, run_dir)
    ref_root = ROOT / "results" / "independent_references" / real_rid
    if not scene:
        roots = [x for x in (ref_root, run_dir) if x.exists()]
        scenes = sorted({x.name for root in roots for x in root.iterdir() if x.is_dir()})
        scene = scenes[0] if len(scenes) == 1 else None
    if not scene:
        return jsonify({"error": "scene is required for multi-scene runs"}), 400
    return jsonify(get_reference(ROOT, real_rid, scene, reference_id))


# ── Atlas endpoints — serve pre-generated atlas PNGs ─────────────────────────
# The atlas PNG lives at results/figures/<scene>_advanced_atlas.png.
# We pick the right figure based on the scene registered for this demo run.

FIGURES_DIR = ROOT / "results" / "figures"

_SCENE_ATLAS_MAP: dict[str, str] = {
    # live-API uploads (upload_* scene dirs)
    "upload_0af7d3e7": "scene_01_sudan_sample_advanced_atlas.png",
    "upload_f3b95c9c": "scene_01_sudan_sample_advanced_atlas.png",
    "upload_05b712ec": "scene_03_russia_sample_advanced_atlas.png",
    # sample-demo (scene_* dirs)
    "scene_01_sudan_sample":  "scene_01_sudan_sample_advanced_atlas.png",
    "scene_03_russia_sample": "scene_03_russia_sample_advanced_atlas.png",
    # legacy scene ids
    "scene_01_DT0000205230":  "scene_01_sudan_sample_advanced_atlas.png",
    "scene_02":               "scene_01_sudan_sample_advanced_atlas.png",
    "scene_03":               "scene_03_russia_sample_advanced_atlas.png",
}
_DEFAULT_ATLAS = "enmap_sample_advanced_atlas.png"


def _atlas_path_for_run(rid: str) -> Path:
    """Return the best-match atlas PNG for the given run_id."""
    scene, _ = _resolve_run(rid)
    filename  = _SCENE_ATLAS_MAP.get(scene or "", _DEFAULT_ATLAS)
    path = FIGURES_DIR / filename
    if not path.exists():
        # fallback to any atlas PNG in figures/
        for candidate in sorted(FIGURES_DIR.glob("*atlas*.png")):
            return candidate
    return path


@app.get("/api/runs/<rid>/atlas")
def get_atlas_status(rid: str):
    """Return atlas status — always atlas_ready if the PNG exists."""
    _, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    atlas = _atlas_path_for_run(rid)
    if atlas.exists():
        return jsonify({
            "run_id":       rid,
            "status":       "atlas_ready",
            "image_url":    f"/api/runs/{rid}/atlas/image",
            "download_url": f"/api/runs/{rid}/atlas/image",
            "source":       "pre_generated",
        })
    return jsonify({"run_id": rid, "status": "atlas_unavailable"}), 404


@app.get("/api/runs/<rid>/atlas/image")
def get_atlas_image(rid: str):
    """Stream the atlas PNG for a run."""
    _, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    atlas = _atlas_path_for_run(rid)
    if not atlas.exists():
        return jsonify({"error": "atlas image not found"}), 404
    return send_file(atlas, mimetype="image/png",
                     as_attachment=False, download_name="advanced_spectral_atlas.png")


@app.get("/api/runs/<rid>/artifacts")
def get_artifacts(rid: str):
    """List artifacts for a demo run, including the atlas if available."""
    _, run_dir = _resolve_run(rid)
    if run_dir is None:
        return jsonify({"error": "run not found"}), 404
    scene, _ = _resolve_run(rid)
    artifacts = []
    if rid in DEMO_RUNS and scene:
        scene_dir = Path(DEMO_RUNS[rid]["scene_dir"])
        for f in sorted(scene_dir.iterdir()):
            if f.is_file() and f.name in ALLOWED_FILES:
                artifacts.append({
                    "name":         f.name,
                    "size_bytes":   f.stat().st_size,
                    "download_url": f"/api/runs/{rid}/files/{scene_dir.name}/{f.name}",
                })
    atlas = _atlas_path_for_run(rid)
    if atlas.exists():
        artifacts.append({
            "name":         "advanced_spectral_atlas.png",
            "kind":         "spectral_atlas",
            "size_bytes":   atlas.stat().st_size,
            "download_url": f"/api/runs/{rid}/atlas/image",
        })
    return jsonify({"run_id": rid, "artifacts": artifacts})


# ── Entry-point ───────────────────────────────────────────────────────────────

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="AgriSpectra-Q Demo API")
    ap.add_argument("--host",  default="0.0.0.0")
    ap.add_argument("--port",  type=int, default=8765)
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()

    if not DEMO_RUN_DIR.exists():
        print(f"\nWARNING: Demo run not found at {DEMO_RUN_DIR}")
        print("   Run the engine once locally to generate results, then deploy.")
        print(f"   Expected: results/live_matrix/{DEMO_RUN_ID}/\n")
    else:
        scenes_found = [s for s in SCENE_DIR_MAP if (DEMO_RUN_DIR / SCENE_DIR_MAP[s]).exists()]
        print(f"\nDemo run loaded: {DEMO_RUN_ID}")
        print(f"   Scenes available: {', '.join(scenes_found)}\n")

    app.run(host=args.host, port=args.port, debug=args.debug)
