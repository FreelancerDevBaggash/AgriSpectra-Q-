#!/usr/bin/env python3
"""Generate an evidence-only PNG atlas from completed AgriSpectra-Q artifacts.

EnMAP panels: Live Matrix anomaly score, relative priority classes, a raster
footprint of class-3 inspection pixels, and a valid-data mask. GeoJSON polygons
are displayed on the interactive map, not projected onto this pixel-grid atlas.
Planet Tanager panels: baseline anomaly, proposed TRUST-inspired score, priority
classes, and valid-data mask. Missing artifacts are shown as unavailable, never
replaced by fabricated data.
"""
from __future__ import annotations
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import rasterio
from matplotlib.colors import BoundaryNorm, ListedColormap


CLASS_CMAP = ListedColormap(["#111827", "#60a5fa", "#fbbf24", "#ef4444"])
CLASS_NORM = BoundaryNorm([-0.5, 0.5, 1.5, 2.5, 3.5], CLASS_CMAP.N)
MASK_CMAP = ListedColormap(["#111827", "#34d399"])


def _read(path: Path):
    with rasterio.open(path) as ds:
        a = ds.read(1, masked=True).astype("float32")
        meta = {"crs": ds.crs.to_string() if ds.crs else "unknown",
                "width": ds.width, "height": ds.height,
                "transform": list(ds.transform)[:6],
                "nodata": ds.nodata}
    return a, meta


def _draw(ax, path: Path | None, title: str, cmap="magma", vmin=None, vmax=None, norm=None):
    ax.set_title(title, fontsize=11, fontweight="bold", pad=8)
    ax.set_xlabel("Pixel column")
    ax.set_ylabel("Pixel row")
    ax.set_aspect("equal")
    ax.grid(False)
    if not path or not path.exists():
        ax.text(0.5, 0.5, "Artifact unavailable\nNo substitute data shown", ha="center", va="center", transform=ax.transAxes, color="#64748b")
        ax.set_xticks([])
        ax.set_yticks([])
        return None
    a, meta = _read(path)
    im = ax.imshow(a, cmap=cmap, vmin=vmin, vmax=vmax, norm=norm, interpolation="nearest")
    return im, meta


def _polygon_outline(ax, geojson: Path):
    if not geojson.exists():
        return
    try:
        doc = json.loads(geojson.read_text(encoding="utf-8"))
        # Atlas extent is a raster pixel grid, so polygon outlines are not
        # drawn here unless a pixel-space representation exists. The map UI
        # consumes the source GeoJSON on a geographic basemap.
        return len(doc.get("features", []))
    except Exception:
        return None


def generate(sensor: str, run_dir: Path, output: Path, title: str | None = None):
    run_dir, output = Path(run_dir), Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    fig, axes = plt.subplots(2, 2, figsize=(14, 10), constrained_layout=True)
    # Reserve a footer strip so the safety note does not collide with pixel-axis labels.
    fig.get_layout_engine().set(rect=(0.025, 0.085, 0.975, 0.80))
    axes = axes.ravel()
    metadata = {"sensor": sensor, "interpretation": "Relative spectral prioritisation only; field verification required.", "panels": []}
    if sensor == "planet_tanager":
        panels = [
            ("baseline_rms_mean_std.tif", "Baseline anomaly score — RMS standardised deviation", "magma"),
            ("proposed_trust_rms_median_mad_tile_normalized.tif", "Proposed TRUST-inspired score — not original TRUST", "inferno"),
            ("proposed_trust_priority_classes.tif", "Relative priority classes: 1=LOW, 2=MONITOR, 3=INSPECT", CLASS_CMAP),
            ("valid_pixel_mask.tif", "Valid-data mask — 1 valid, 0 unavailable", MASK_CMAP),
        ]
    elif sensor == "enmap":
        panels = [
            ("risk_map.tif", "Live Matrix relative spectral-anomaly score", "magma"),
            ("priority_map.tif", "Relative priority classes — scene-specific", CLASS_CMAP),
            ("priority_map.tif", "High-priority footprint (class 3 only)", "Reds"),
            ("risk_map.tif", "Valid-data coverage — derived from raster NoData mask", MASK_CMAP),
        ]
    else:
        raise ValueError("sensor must be 'enmap' or 'planet_tanager'")

    for i, (name, label, palette) in enumerate(panels):
        path = run_dir / name
        if sensor == "enmap" and i == 2 and path.exists():
            data, meta = _read(path)
            high = np.ma.masked_where(np.asarray(data.filled(0)) != 3, np.asarray(data.filled(0)))
            im = axes[i].imshow(high, cmap=palette, vmin=2.5, vmax=3.5, interpolation="nearest")
        elif sensor == "enmap" and i == 3 and path.exists():
            data, meta = _read(path)
            valid = (~np.ma.getmaskarray(data)).astype(np.uint8)
            im = axes[i].imshow(valid, cmap=MASK_CMAP, vmin=0, vmax=1, interpolation="nearest")
        else:
            result = _draw(axes[i], path if path.exists() else None, label, palette,
                           norm=CLASS_NORM if palette is CLASS_CMAP else None,
                           vmin=0 if palette is MASK_CMAP else None,
                           vmax=1 if palette is MASK_CMAP else None)
            meta = result[1] if result else None
            im = result[0] if result else None
        if im is not None:
            if sensor == "enmap" and i == 2:
                cbar = fig.colorbar(im, ax=axes[i], fraction=0.046, pad=0.03, ticks=[3])
                cbar.ax.set_yticklabels(["INSPECT"])
                cbar.set_label("High-priority class only")
            elif palette is CLASS_CMAP:
                cbar = fig.colorbar(im, ax=axes[i], fraction=0.046, pad=0.03, ticks=[0, 1, 2, 3])
                cbar.ax.set_yticklabels(["NoData", "Low", "Monitor", "Inspect"])
            elif palette is MASK_CMAP:
                cbar = fig.colorbar(im, ax=axes[i], fraction=0.046, pad=0.03, ticks=[0, 1])
                cbar.ax.set_yticklabels(["Unavailable", "Valid"])
            else:
                cbar = fig.colorbar(im, ax=axes[i], fraction=0.046, pad=0.03)
                cbar.set_label("Relative score; not an agronomic severity scale")
        metadata["panels"].append({"id": name, "title": label, "available": bool(path.exists()), "crs": meta["crs"] if meta else None})

    run_summary = run_dir / "run_summary.json"
    if run_summary.exists():
        try:
            src = json.loads(run_summary.read_text(encoding="utf-8"))
            metadata["scene_id"] = src.get("scene_id") or src.get("scene")
            metadata["crs"] = src.get("crs")
            metadata["source_artifacts"] = src.get("output_files", [])
        except Exception:
            pass
    main_title = title or ("Planet Tanager · Proposed TRUST-inspired" if sensor == "planet_tanager" else "EnMAP · Live Matrix")
    fig.suptitle(f"AgriSpectra-Q spectral atlas — {main_title}", fontsize=17, fontweight="bold", y=0.98)
    fig.text(0.5, 0.025, "Relative prioritisation only. No diagnosis. Field verification required.", ha="center", fontsize=9, color="#7f1d1d")
    fig.savefig(output, dpi=170, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    output.with_suffix(".json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    return metadata


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--sensor", required=True, choices=("enmap", "planet_tanager"))
    p.add_argument("--run-dir", required=True, type=Path)
    p.add_argument("--output", required=True, type=Path)
    p.add_argument("--title")
    a = p.parse_args()
    print(json.dumps(generate(a.sensor, a.run_dir, a.output, a.title), indent=2))


if __name__ == "__main__":
    main()
