#!/usr/bin/env python3
"""Create inspection-candidate polygons from a class-3 priority mask.

Input class codes: 1=ABSTAIN/LOW, 2=MONITOR/MEDIUM, 3=INSPECT/HIGH.
This creates geospatial representations of the model's P95 candidates only;
it does not establish agricultural land use or biological condition.
"""
from __future__ import annotations
import argparse
import csv
import json
from pathlib import Path

import numpy as np
import rasterio
from rasterio.features import shapes
from rasterio.warp import transform, transform_geom
from scipy import ndimage


def raster_to_zones(priority_path: Path, score_path: Path, output_dir: Path, min_pixels: int = 9):
    output_dir.mkdir(parents=True, exist_ok=True)
    with rasterio.open(priority_path) as pds, rasterio.open(score_path) as sds:
        if (pds.width, pds.height) != (sds.width, sds.height) or pds.crs != sds.crs:
            raise ValueError("Priority and score rasters must share dimensions and CRS")
        if not np.allclose(tuple(pds.transform), tuple(sds.transform), atol=1e-8):
            raise ValueError("Priority and score rasters must share the exact transform")
        pri, score = pds.read(1), sds.read(1)
        grid_transform, crs = pds.transform, pds.crs
        pixel_area = abs(grid_transform.a * grid_transform.e - grid_transform.b * grid_transform.d)
    high = pri == 3
    labels, count = ndimage.label(high, structure=np.ones((3, 3), dtype=np.uint8))
    components = []
    for label in range(1, count + 1):
        mask = labels == label
        n = int(mask.sum())
        if n < min_pixels:
            continue
        vals = score[mask]
        vals = vals[np.isfinite(vals) & (vals >= 0)]
        if not vals.size:
            continue
        components.append((label, mask, n, float(vals.mean()), float(vals.max())))
    components.sort(key=lambda x: x[3], reverse=True)
    features, rows = [], []
    for rank, (label, mask, n, mean_score, max_score) in enumerate(components, 1):
        zid = f"P95-{rank:04d}"
        pieces = [geom for geom, value in shapes(labels.astype(np.int32), mask=(labels == label), transform=grid_transform) if int(value) == label]
        if not pieces:
            continue
        if len(pieces) == 1:
            geom = pieces[0]
        else:
            # Diagonal 8-connected cells may polygonize into several pieces;
            # retain every piece in one MultiPolygon rather than dropping any.
            geom = {"type": "MultiPolygon", "coordinates": [piece["coordinates"] for piece in pieces]}
        geom = transform_geom(crs, "EPSG:4326", geom)
        ys, xs = np.where(mask)
        cx, cy = grid_transform * (float(xs.mean()) + 0.5, float(ys.mean()) + 0.5)
        lon, lat = transform(crs, "EPSG:4326", [cx], [cy])
        row = {
            "zone_id": zid, "rank": rank, "priority_category": "HIGH PRIORITY",
            "decision": "INSPECT", "pixel_count": n,
            "approx_area_m2": float(n * pixel_area), "mean_risk": mean_score,
            "max_risk": max_score, "centroid_lon": float(lon[0]),
            "centroid_lat": float(lat[0]),
            "threshold_type": "scene-relative P95 spectral-prioritisation threshold",
            "recommendation": "Inspection candidate; the underlying cause is not determined. Field verification required.",
        }
        rows.append(row)
        features.append({"type": "Feature", "id": zid, "geometry": geom, "properties": row})
    (output_dir / "zones.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": features}, indent=2), encoding="utf-8")
    csv_path = output_dir / "zones.csv"
    if rows:
        with csv_path.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
    else:
        csv_path.write_text("zone_id,rank,priority_category,decision,pixel_count,approx_area_m2,mean_risk,max_risk,centroid_lon,centroid_lat\n", encoding="utf-8")
    return {"zones": len(rows), "retained_pixels": int(sum(r["pixel_count"] for r in rows)),
            "geojson": "zones.geojson", "csv": "zones.csv"}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--priority", required=True, type=Path)
    p.add_argument("--score", required=True, type=Path)
    p.add_argument("--output-dir", required=True, type=Path)
    p.add_argument("--minimum-pixels", type=int, default=9)
    a = p.parse_args()
    print(json.dumps(raster_to_zones(a.priority, a.score, a.output_dir, a.minimum_pixels), indent=2))


if __name__ == "__main__":
    main()
