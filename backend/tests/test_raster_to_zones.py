from pathlib import Path

import numpy as np
import rasterio
from affine import Affine

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend" / "tools"))
from raster_to_zones import raster_to_zones


def _write(path: Path, data: np.ndarray, dtype: str, nodata):
    profile = {
        "driver": "GTiff", "height": data.shape[0], "width": data.shape[1],
        "count": 1, "dtype": dtype, "crs": "EPSG:32636",
        "transform": Affine(30, 0, 100000, 0, -30, 200000), "nodata": nodata,
    }
    with rasterio.open(path, "w", **profile) as dst:
        dst.write(data.astype(dtype), 1)


def test_vectorizes_only_connected_class_three(tmp_path):
    priority = np.zeros((8, 8), dtype=np.uint8)
    priority[1:4, 1:4] = 3
    priority[6, 6] = 3  # removed by the minimum-size rule
    priority[0, 0] = 2  # must not become an inspection polygon
    score = np.where(priority == 3, 5.0, -9999.0).astype(np.float32)
    p, s = tmp_path / "priority.tif", tmp_path / "score.tif"
    _write(p, priority, "uint8", 0)
    _write(s, score, "float32", -9999.0)
    result = raster_to_zones(p, s, tmp_path, min_pixels=9)
    assert result["zones"] == 1
    assert result["retained_pixels"] == 9
    doc = (tmp_path / "zones.geojson").read_text()
    assert '"decision": "INSPECT"' in doc
    assert "diagnosis" not in doc.lower()
