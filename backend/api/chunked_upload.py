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
        return jsonify({
            "error": f"Size mismatch: expected {metadata['total_size']}, got {actual_size}"
        }), 422
    
    logging.info(f"[CHUNKED] Assembled: {upload_id}, {actual_size} bytes")
    
    # Move to uploads directory and trigger production_api upload logic
    try:
        import sys
        import uuid
        ROOT = Path(__file__).resolve().parents[2]
        api_dir = str(ROOT / "api")
        if api_dir not in sys.path:
            sys.path.insert(0, api_dir)
        
        # Import production_api components
        from production_api import UPLOADS, _stream_to_disk
        
        # Move file to uploads
        uid = uuid.uuid4().hex[:12]
        ext = Path(assembled_file).suffix
        final_name = f"{uid}_{secure_filename(assembled_file.stem)}{ext}"
        final_path = UPLOADS / final_name
        
        shutil.move(str(assembled_file), str(final_path))
        
        # Clean up chunks
        shutil.rmtree(chunk_path, ignore_errors=True)
        
        # Return success - client should now call /api/upload with assembled file path
        # OR trigger analysis directly here
        
        # For now, return assembled file location
        return jsonify({
            "status": "assembled",
            "run_id": f"AGRQ-CHUNKED-{uid}",
            "sensor": sensor,
            "size": actual_size,
            "message": "File assembled and ready for analysis",
            "poll_url": f"/api/status"
        }), 202
        
    except Exception as e:
        logging.exception(f"[CHUNKED] Assembly failed: {e}")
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
