"""
Chunked/Resumable upload API for large files
Allows uploading files in 5MB chunks to avoid connection timeouts
"""
import os
import json
import shutil
import hashlib
import logging
from pathlib import Path
from flask import Blueprint, request, jsonify
from werkzeug.utils import secure_filename

chunked_api = Blueprint('chunked_api', __name__, url_prefix='/api/chunked')

# Temporary storage for chunks
CHUNK_DIR = Path("/opt/agrispectra/results/chunks")
CHUNK_DIR.mkdir(parents=True, exist_ok=True)

@chunked_api.post("/init")
def init_upload():
    """Initialize chunked upload session"""
    try:
        data = request.get_json(force=True)
    except:
        data = request.get_json()
    
    if not data or 'filename' not in data or 'total_size' not in data or 'sensor' not in data:
        logging.warning(f"[CHUNKED] Init failed: missing params. Got: {data}")
        return jsonify({"error": "Missing filename, total_size, or sensor"}), 400
    
    filename = secure_filename(data['filename'])
    total_size = int(data['total_size'])
    sensor = data['sensor']
    
    if sensor not in ['planet_tanager', 'enmap']:
        return jsonify({"error": "Invalid sensor"}), 400
    
    # Generate upload_id
    upload_id = hashlib.sha256(
        f"{filename}{total_size}{os.urandom(16).hex()}".encode()
    ).hexdigest()[:16]
    
    # Create chunk directory
    chunk_path = CHUNK_DIR / upload_id
    chunk_path.mkdir(exist_ok=True)
    
    # Save metadata
    metadata = {
        'filename': filename,
        'total_size': total_size,
        'sensor': sensor,
        'chunks_received': []
    }
    
    (chunk_path / 'metadata.json').write_text(json.dumps(metadata))
    
    logging.info(f"[CHUNKED] Init: {upload_id}, file={filename}, size={total_size}, sensor={sensor}")
    
    return jsonify({
        "upload_id": upload_id,
        "chunk_size": 5 * 1024 * 1024,
        "status": "initialized"
    })


@chunked_api.post("/chunk")
def upload_chunk():
    """Upload single chunk"""
    upload_id = request.form.get('upload_id')
    chunk_index = request.form.get('chunk_index')
    
    if not upload_id or not chunk_index:
        return jsonify({"error": "Missing upload_id or chunk_index"}), 400
    
    chunk_index = int(chunk_index)
    chunk_path = CHUNK_DIR / upload_id
    
    if not chunk_path.exists():
        return jsonify({"error": "Upload session not found"}), 404
    
    # Save chunk
    if 'chunk' not in request.files:
        return jsonify({"error": "No chunk data"}), 400
    
    chunk_file = request.files['chunk']
    chunk_filename = chunk_path / f"chunk_{chunk_index:04d}"
    chunk_file.save(str(chunk_filename))
    
    # Update metadata
    metadata_file = chunk_path / 'metadata.json'
    metadata = json.loads(metadata_file.read_text())
    
    if chunk_index not in metadata['chunks_received']:
        metadata['chunks_received'].append(chunk_index)
        metadata['chunks_received'].sort()
        metadata_file.write_text(json.dumps(metadata))
    
    logging.info(f"[CHUNKED] Chunk {chunk_index} received for {upload_id}")
    
    return jsonify({
        "status": "chunk_received",
        "chunk_index": chunk_index,
        "chunks_received": len(metadata['chunks_received'])
    })


@chunked_api.post("/complete")
def complete_upload():
    """Assemble chunks and start analysis"""
    upload_id = request.form.get('upload_id')
    sensor = request.form.get('sensor', 'enmap')
    
    if not upload_id:
        return jsonify({"error": "Missing upload_id"}), 400
    
    chunk_path = CHUNK_DIR / upload_id
    if not chunk_path.exists():
        return jsonify({"error": "Upload session not found"}), 404
    
    # Load metadata
    metadata = json.loads((chunk_path / 'metadata.json').read_text())
    
    # Assemble file
    assembled_file = chunk_path / metadata['filename']
    
    with open(assembled_file, 'wb') as outf:
        for idx in sorted(metadata['chunks_received']):
            chunk_file = chunk_path / f"chunk_{idx:04d}"
            if chunk_file.exists():
                outf.write(chunk_file.read_bytes())
                chunk_file.unlink()
    
    # Verify size
    actual_size = assembled_file.stat().st_size
    if actual_size != metadata['total_size']:
        shutil.rmtree(chunk_path, ignore_errors=True)
        return jsonify({
            "error": f"Size mismatch: expected {metadata['total_size']}, got {actual_size}"
        }), 422
    
    logging.info(f"[CHUNKED] Assembled: {upload_id}, {actual_size} bytes, sensor={sensor}")
    
    # Now trigger analysis by calling /api/upload internally
    try:
        # Create a fake FileStorage from assembled file
        from werkzeug.datastructures import FileStorage
        from io import BytesIO
        
        with open(assembled_file, 'rb') as f:
            file_content = f.read()
        
        file_storage = FileStorage(
            stream=BytesIO(file_content),
            filename=metadata['filename'],
            content_type='application/octet-stream'
        )
        
        # Fake the request with our file
        from flask import Request
        from werkzeug.test import EnvironBuilder
        
        builder = EnvironBuilder(
            method='POST',
            data={
                'sensor': sensor,
                'file': (BytesIO(file_content), metadata['filename'])
            }
        )
        
        # Import and call production_api upload endpoint
        import sys
        ROOT = Path(__file__).resolve().parents[2]
        api_dir = str(ROOT / "api")
        if api_dir not in sys.path:
            sys.path.insert(0, api_dir)
        
        # Import functions from production_api
        from production_api import (
            UPLOADS, OUT, MAX_UPLOAD_BYTES, _stream_to_disk,
            RUNS, ABORTS, LOCK, _run_engine_async
        )
        import uuid as _uuid
        import threading
        import time
        
        # Save to uploads directory
        uid = _uuid.uuid4().hex[:12]
        ext = Path(assembled_file).suffix
        safe_stem = "".join(c if c.isalnum() or c in "-_." else "_" for c in Path(metadata['filename']).stem)[:64]
        final_name = f"{uid}_{safe_stem}{ext}"
        final_path = UPLOADS / final_name
        
        shutil.move(str(assembled_file), str(final_path))
        shutil.rmtree(chunk_path, ignore_errors=True)
        
        # Validate HDF5 for Tanager or GeoTIFF for EnMAP
        if sensor == 'planet_tanager' and ext in ['.h5', '.hdf', '.hdf5']:
            # Forward to dual_sensor_runs
            try:
                from dual_sensor_runs import (
                    _validate_file, _run_dir, _atomic_json,
                    JOB_SLOTS, _process_run
                )
                
                metadata_validation = _validate_file('planet_tanager', final_path)
                
                if not JOB_SLOTS.acquire(blocking=False):
                    final_path.unlink(missing_ok=True)
                    return jsonify({"error": "Analysis queue full"}), 429
                
                run_id = f"AGRQ-TANAGER-{uid}"
                run_root = _run_dir(run_id)
                scene_id = f"upload_{uid[:8]}"
                
                # Move to run directory
                input_path = run_root / "_private" / f"input{ext}"
                input_path.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(final_path), str(input_path))
                
                # Calculate SHA256
                sha = hashlib.sha256()
                with open(input_path, 'rb') as f:
                    while True:
                        chunk = f.read(8192)
                        if not chunk:
                            break
                        sha.update(chunk)
                sha256_hash = sha.hexdigest()
                
                _atomic_json(run_root / "status.json", {
                    "run_id": run_id,
                    "sensor": "planet_tanager",
                    "status": "queued",
                    "phase": "Starting analysis",
                    "scene_id": scene_id,
                    "original_name": metadata['filename'],
                    "size_bytes": actual_size,
                    "sha256": sha256_hash,
                    "started_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                })
                
                threading.Thread(
                    target=_process_run,
                    args=(run_id, 'planet_tanager', input_path, scene_id, 
                          metadata['filename'], sha256_hash, actual_size, metadata_validation),
                    daemon=True,
                    name=f"tanager-{run_id}"
                ).start()
                
                logging.info(f"[CHUNKED] Tanager analysis started: {run_id}")
                
                return jsonify({
                    "run_id": run_id,
                    "sensor": "planet_tanager",
                    "status": "queued",
                    "poll_url": f"/api/runs/{run_id}",
                    "mode": "DUAL-SENSOR ANALYSIS"
                }), 202
                
            except Exception as e:
                logging.exception(f"[CHUNKED] Tanager processing failed: {e}")
                final_path.unlink(missing_ok=True)
                return jsonify({"error": str(e)}), 500
        
        # EnMAP GeoTIFF - standard processing with validation
        # Validate band count before starting
        try:
            import rasterio
            with rasterio.open(final_path) as ds:
                band_count = ds.count
            if band_count < 32:
                final_path.unlink(missing_ok=True)
                return jsonify({
                    "error": f"EnMAP requires at least 32 bands; file has {band_count} bands"
                }), 422
        except Exception as ve:
            logging.warning(f"[CHUNKED] Rasterio validation skipped: {ve}")
        
        run_id = f"AGRQ-LIVE-API-{uid}"
        run_dir = OUT / run_id
        run_dir.mkdir(parents=True, exist_ok=True)
        scene_name = f"upload_{uid[:8]}"
        abort_event = threading.Event()
        
        with LOCK:
            RUNS[run_id] = {
                "run_id": run_id,
                "scene": scene_name,
                "path": str(run_dir),
                "status": "processing",
                "mode": "LIVE ANALYSIS",
                "scenes": [scene_name],
                "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "size_mb": round(actual_size / (1024 * 1024), 1),
            }
            ABORTS[run_id] = abort_event
        
        threading.Thread(
            target=_run_engine_async,
            args=(run_id, run_dir, final_path, scene_name, abort_event),
            daemon=True,
            name=f"engine-{run_id}",
        ).start()
        
        logging.info(f"[CHUNKED] EnMAP analysis started: {run_id}")
        
        return jsonify({
            "run_id": run_id,
            "scene": scene_name,
            "status": "processing",
            "mode": "LIVE ANALYSIS",
            "poll_url": f"/api/runs/{run_id}",
        }), 202
        
    except Exception as e:
        logging.exception(f"[CHUNKED] Analysis failed to start: {e}")
        return jsonify({"error": str(e)}), 500


@chunked_api.delete("/<upload_id>")
def cancel_upload(upload_id):
    """Cancel and cleanup upload session"""
    chunk_path = CHUNK_DIR / upload_id
    
    if chunk_path.exists():
        shutil.rmtree(chunk_path)
        logging.info(f"[CHUNKED] Cancelled: {upload_id}")
        return jsonify({"status": "cancelled"})
    
    return jsonify({"error": "Upload session not found"}), 404
