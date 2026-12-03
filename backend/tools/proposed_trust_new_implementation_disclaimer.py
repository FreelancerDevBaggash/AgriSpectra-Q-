#!/usr/bin/env python3
"""Reproducible, independently specified Tanager anomaly-prioritisation runner.

IMPORTANT: This is NOT the unavailable original AgriSpectra-Q TRUST implementation.
It is a new, explicit, deterministic implementation based on the public integration
package's high-level descriptions (good-band filtering, tile processing, bounded
reservoir for median/MAD, scene-relative thresholds, and connected priority zones).
Its output must be called "proposed TRUST-inspired" and not represented as original
TRUST output or as an agricultural diagnosis.

Dependencies: h5py, numpy, rasterio, scipy.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import math
import os
import re
import resource
import time
from pathlib import Path

import h5py
import numpy as np
import rasterio
from affine import Affine
from rasterio.crs import CRS
from rasterio.windows import Window
from scipy import ndimage

METHOD = "proposed_reproducible_TRUST_inspired_v1_not_original"
WATER_WINDOWS_NM = ((1340.0, 1445.0), (1790.0, 1970.0))
FILL_DEFAULT = -9999.0


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def _text(value) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    if isinstance(value, np.ndarray) and value.shape == ():
        return _text(value.item())
    return str(value)


def _read_struct_metadata(h5: h5py.File) -> str:
    obj = h5.get("HDFEOS INFORMATION/StructMetadata.0")
    if obj is None:
        raise ValueError("Missing HDFEOS INFORMATION/StructMetadata.0")
    return _text(obj[()])


def _grid_definition(h5: h5py.File, height: int, width: int):
    g = h5.get("HDFEOS/GRIDS/HYP")
    if g is None:
        raise ValueError("Missing HDFEOS/GRIDS/HYP")
    epsg = int(g.attrs.get("epsg_code", 0))
    if epsg <= 0:
        raise ValueError(f"Invalid or missing EPSG code: {epsg}")
    sm = _read_struct_metadata(h5)
    m_ul = re.search(r"UpperLeftPointMtrs=\(([-+0-9.eE]+),\s*([-+0-9.eE]+)\)", sm)
    m_lr = re.search(r"LowerRightMtrs=\(([-+0-9.eE]+),\s*([-+0-9.eE]+)\)", sm)
    if not (m_ul and m_lr):
        raise ValueError("Cannot parse upper-left/lower-right coordinates from StructMetadata")
    ulx, uly = map(float, m_ul.groups())
    lrx, lry = map(float, m_lr.groups())
    dx, dy = (lrx - ulx) / width, (uly - lry) / height
    if dx <= 0 or dy <= 0:
        raise ValueError(f"Invalid pixel spacing inferred from metadata: {dx}, {dy}")
    tr = Affine(dx, 0.0, ulx, 0.0, -dy, uly)
    return g, tr, CRS.from_epsg(epsg), dx, dy


def _choose_cube(fields: h5py.Group):
    # Explicit preference: surface reflectance when supplied; otherwise TOA radiance.
    for name in ("surface_reflectance", "toa_radiance"):
        obj = fields.get(name)
        if isinstance(obj, h5py.Dataset) and obj.ndim == 3:
            return name, obj
    candidates = [(n, d) for n, d in fields.items()
                  if isinstance(d, h5py.Dataset) and d.ndim == 3 and "uncertainty" not in n.lower()]
    if len(candidates) != 1:
        raise ValueError("No unambiguous 3-D spectral cube found in HYP/Data Fields")
    return candidates[0]


def _band_selection(ds: h5py.Dataset):
    if "wavelengths" not in ds.attrs:
        raise ValueError(f"{ds.name} has no wavelength metadata; refusing undocumented band filtering")
    w = np.asarray(ds.attrs["wavelengths"], dtype=np.float64).reshape(-1)
    if w.size != ds.shape[0]:
        raise ValueError("Wavelength count does not match spectral cube band count")
    keep = np.isfinite(w) & (w >= 400.0) & (w <= 2450.0)
    for lo, hi in WATER_WINDOWS_NM:
        keep &= ~((w >= lo) & (w <= hi))
    if "good_wavelengths" in ds.attrs:
        flags = np.asarray(ds.attrs["good_wavelengths"]).reshape(-1)
        if flags.size != w.size:
            raise ValueError("good_wavelengths flag count differs from cube band count")
        keep &= flags.astype(bool)
    idx = np.flatnonzero(keep)
    if idx.size < 20:
        raise ValueError(f"Only {idx.size} usable wavelengths; refusing unreliable analysis")
    return idx, w[idx]


def _flagged(mask_ds, r0, r1, c0, c1):
    if mask_ds is None:
        return np.zeros((r1-r0, c1-c0), dtype=bool)
    a = np.asarray(mask_ds[r0:r1, c0:c1])
    return (a == 1) | (a == 255)


def _clean_cube(raw: np.ndarray, ds: h5py.Dataset, band_idx: np.ndarray):
    x = np.asarray(raw[band_idx], dtype=np.float32)
    fill = float(np.asarray(ds.attrs.get("_FillValue", FILL_DEFAULT)).reshape(-1)[0])
    # Convert invalid fill and non-finite values to NaN before any statistics.
    x[(x == fill) | ~np.isfinite(x)] = np.nan
    scale = float(ds.attrs.get("scale_factor", 1.0))
    if scale != 1.0:
        x *= scale
    return x


def _tile_bounds(height, width, tile):
    for r0 in range(0, height, tile):
        r1 = min(height, r0 + tile)
        for c0 in range(0, width, tile):
            yield r0, r1, c0, min(width, c0 + tile)


def _valid_pixels(x, fields, r0, r1, c0, c1):
    valid = np.ones(x.shape[1:], dtype=bool)
    for name in ("nodata_pixels", "beta_cloud_mask", "beta_cirrus_mask"):
        valid &= ~_flagged(fields.get(name), r0, r1, c0, c1)
    # Require a complete spectrum across the selected good bands; partial spectra
    # are not silently scored with a varying denominator.
    valid &= np.all(np.isfinite(x), axis=0)
    return valid


def _welford_batch(count, mean, m2, a):
    # a: n_samples x bands; float64 accumulation for stable population moments.
    n = int(a.shape[0])
    if n == 0:
        return count, mean, m2
    bmean = np.mean(a, axis=0, dtype=np.float64)
    centered = a.astype(np.float64, copy=False) - bmean
    bm2 = np.einsum("ij,ij->j", centered, centered, optimize=True)
    if count == 0:
        return n, bmean, bm2
    total = count + n
    delta = bmean - mean
    new_mean = mean + delta * (n / total)
    new_m2 = m2 + bm2 + delta * delta * (count * n / total)
    return total, new_mean, new_m2


def _reservoir_add(reservoir, seen, samples, rng, capacity):
    # Algorithm R over spectra (uniform sample without replacement).
    for row in samples:
        seen += 1
        if seen <= capacity:
            reservoir.append(row.copy())
        else:
            j = int(rng.integers(0, seen))
            if j < capacity:
                reservoir[j] = row.copy()
    return seen


def _safe_scales(scale, fallback):
    out = np.asarray(scale, dtype=np.float64).copy()
    fb = np.asarray(fallback, dtype=np.float64)
    bad = ~np.isfinite(out) | (out <= 1e-12)
    out[bad] = fb[bad]
    bad = ~np.isfinite(out) | (out <= 1e-12)
    out[bad] = 1.0
    return out


def _score_cube(x, valid, mean, std, med, robust_scale):
    # Return per-pixel global-standardised RMS baseline and robust median/MAD RMS.
    yy, xx = np.where(valid)
    if yy.size == 0:
        return yy, xx, np.empty(0, np.float32), np.empty(0, np.float32)
    spectra = x[:, yy, xx].T.astype(np.float32, copy=False)
    z0 = np.clip((spectra - mean.astype(np.float32)) / std.astype(np.float32), -8.0, 8.0)
    z1 = np.clip((spectra - med.astype(np.float32)) / robust_scale.astype(np.float32), -8.0, 8.0)
    base = np.sqrt(np.mean(z0*z0, axis=1, dtype=np.float32)).astype(np.float32)
    raw_trust = np.sqrt(np.mean(z1*z1, axis=1, dtype=np.float32)).astype(np.float32)
    return yy, xx, base, raw_trust


def _component_summary(priority_mask, px_area_m2, minimum_pixels):
    # 8-connected components; discard < minimum_pixels. 2-D mask only is in RAM.
    lab, n = ndimage.label(priority_mask, structure=np.ones((3, 3), dtype=np.uint8))
    if n == 0:
        return {"all_components": 0, "retained_components": 0, "retained_pixels": 0,
                "retained_area_ha": 0.0, "minimum_pixels": int(minimum_pixels)}
    counts = np.bincount(lab.ravel(), minlength=n+1)
    keep_ids = np.flatnonzero(counts >= minimum_pixels)
    keep_ids = keep_ids[keep_ids != 0]
    retained_pixels = int(counts[keep_ids].sum()) if keep_ids.size else 0
    return {"all_components": int(n), "retained_components": int(keep_ids.size),
            "retained_pixels": retained_pixels,
            "retained_area_ha": float(retained_pixels * px_area_m2 / 10000.0),
            "minimum_pixels": int(minimum_pixels)}


def _quantiles(score_path: Path, mask_path: Path):
    with rasterio.open(score_path) as s, rasterio.open(mask_path) as m:
        scores = s.read(1, masked=False)
        valid = m.read(1) == 1
    vals = scores[valid].astype(np.float64)
    if vals.size == 0:
        raise ValueError("No valid scored pixels")
    q = np.percentile(vals, [50, 80, 95], method="linear")
    return vals, {"p50": float(q[0]), "p80": float(q[1]), "p95": float(q[2])}


def _write_json(path: Path, obj):
    path.write_text(json.dumps(obj, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")


def process_scene(src: Path, out_dir: Path, scene_id: str, tile: int, stride: int,
                  reservoir_size: int, seed: int, min_zone_pixels: int, lm_priority: Path | None):
    started = time.perf_counter()
    out_dir.mkdir(parents=True, exist_ok=True)
    with h5py.File(src, "r") as h5:
        fields = h5.get("HDFEOS/GRIDS/HYP/Data Fields")
        if fields is None:
            raise ValueError("Missing HDFEOS/GRIDS/HYP/Data Fields")
        cube_name, ds = _choose_cube(fields)
        bands, wavelengths = _band_selection(ds)
        nb, height, width = ds.shape
        grid, transform, crs, dx, dy = _grid_definition(h5, height, width)
        nodata = fields.get("nodata_pixels")
        # Pass 1: stream mean/std over stride lattice; exact Algorithm-R spectral reservoir.
        mean = np.zeros(len(bands), dtype=np.float64)
        m2 = np.zeros(len(bands), dtype=np.float64)
        count = 0
        reservoir = []
        seen = 0
        rng = np.random.default_rng(seed)
        for r0, r1, c0, c1 in _tile_bounds(height, width, tile):
            raw = ds[:, r0:r1, c0:c1]
            x = _clean_cube(raw, ds, bands)
            vm = _valid_pixels(x, fields, r0, r1, c0, c1)
            ro = (-r0) % stride
            co = (-c0) % stride
            xs = x[:, ro::stride, co::stride]
            vs = vm[ro::stride, co::stride]
            samples = xs[:, vs].T
            if samples.size:
                samples = samples[np.all(np.isfinite(samples), axis=1)]
                count, mean, m2 = _welford_batch(count, mean, m2, samples)
                seen = _reservoir_add(reservoir, seen, samples, rng, reservoir_size)
        if count < max(100, len(bands)) or not reservoir:
            raise ValueError(f"Insufficient valid statistical samples: {count}")
        std = np.sqrt(np.maximum(m2 / max(count-1, 1), 0.0))
        std = _safe_scales(std, np.ones_like(std))
        rs = np.asarray(reservoir, dtype=np.float32)
        med = np.median(rs, axis=0).astype(np.float64)
        mad = np.median(np.abs(rs.astype(np.float64) - med), axis=0)
        robust = _safe_scales(1.4826 * mad, std)
        # Pass 2A: create tiled baseline and proposed TRUST score surfaces.
        profile = {"driver": "GTiff", "height": height, "width": width, "count": 1,
                   "dtype": "float32", "crs": crs, "transform": transform,
                   "nodata": -9999.0, "compress": "deflate", "predictor": 3,
                   "tiled": True, "blockxsize": min(256, max(16, (width//16)*16)),
                   "blockysize": 128}
        # GeoTIFF block sizes need multiples of 16; capped below scene dimensions if tiny.
        profile["blockxsize"] = min(256, max(16, (min(width, 256)//16)*16))
        profile["blockysize"] = min(256, max(16, (min(height, 128)//16)*16))
        bpath = out_dir / "baseline_rms_mean_std.tif"
        tpath = out_dir / "proposed_trust_rms_median_mad_tile_normalized.tif"
        vpath = out_dir / "valid_pixel_mask.tif"
        p8 = dict(profile, dtype="uint8", nodata=0, predictor=2)
        global_raw_scores = []
        with rasterio.open(bpath, "w", **profile) as bout, \
             rasterio.open(tpath, "w", **profile) as tout, \
             rasterio.open(vpath, "w", **p8) as vout:
            for r0, r1, c0, c1 in _tile_bounds(height, width, tile):
                raw = ds[:, r0:r1, c0:c1]
                x = _clean_cube(raw, ds, bands)
                vm = _valid_pixels(x, fields, r0, r1, c0, c1)
                yy, xx, base, rawtrust = _score_cube(x, vm, mean, std, med, robust)
                blockbase = np.full(vm.shape, -9999.0, dtype=np.float32)
                blocktrust = np.full(vm.shape, -9999.0, dtype=np.float32)
                blockbase[yy, xx] = base
                # Tile-by-tile robust score normalization, explicitly a proposed rule.
                if rawtrust.size:
                    center = float(np.median(rawtrust))
                    scale = float(1.4826 * np.median(np.abs(rawtrust - center)))
                    if not np.isfinite(scale) or scale <= 1e-8:
                        scale = float(np.std(rawtrust, dtype=np.float64))
                    if not np.isfinite(scale) or scale <= 1e-8:
                        scale = 1.0
                    trust = np.clip(np.maximum(0.0, (rawtrust - center) / scale), 0.0, 20.0)
                    blocktrust[yy, xx] = trust.astype(np.float32)
                    global_raw_scores.append(trust.astype(np.float32, copy=False))
                win = Window(c0, r0, c1-c0, r1-r0)
                bout.write(blockbase, 1, window=win)
                tout.write(blocktrust, 1, window=win)
                vout.write(vm.astype(np.uint8), 1, window=win)
        # Scene-wide empirical percentiles from the exact written rasters.
        baseline_vals, baseline_thresholds = _quantiles(bpath, vpath)
        vals, thresholds = _quantiles(tpath, vpath)
        # Pass 2B: priority classes; P95 is the high-priority footprint, P80–P95 monitor.
        ppath = out_dir / "proposed_trust_priority_classes.tif"
        class_profile = dict(p8, nodata=0)
        with rasterio.open(tpath) as ts, rasterio.open(vpath) as vs, rasterio.open(ppath, "w", **class_profile) as po:
            for r0, r1, c0, c1 in _tile_bounds(height, width, tile):
                win = Window(c0, r0, c1-c0, r1-r0)
                a = ts.read(1, window=win)
                valid = vs.read(1, window=win) == 1
                cl = np.zeros(a.shape, dtype=np.uint8)
                cl[valid & (a < thresholds["p80"])] = 1  # ABSTAIN: below inspection rules
                cl[valid & (a >= thresholds["p80"]) & (a < thresholds["p95"])] = 2  # MONITOR
                cl[valid & (a >= thresholds["p95"])] = 3  # INSPECT
                po.write(cl, 1, window=win)
        with rasterio.open(tpath) as ts, rasterio.open(vpath) as vs:
            a = ts.read(1)
            vm = vs.read(1) == 1
        high = vm & (a >= thresholds["p95"])
        zones = _component_summary(high, abs(dx*dy), min_zone_pixels)
        # Optional same-grid overlap with an existing priority map (never resampled silently).
        overlap = None
        if lm_priority is not None:
            with rasterio.open(lm_priority) as lm:
                if lm.shape != (height, width) or lm.crs != crs or not np.allclose(tuple(lm.transform), tuple(transform), atol=1e-6):
                    raise ValueError("Live Matrix raster grid/CRS/transform does not exactly match this HDF5 scene")
                lv = lm.read(1)
                lm_high = lv == 3
            both = vm & (lv != lm.nodata if lm.nodata is not None else np.ones_like(vm))
            truth = high & both
            pred = lm_high & both
            inter = int(np.count_nonzero(truth & pred))
            union = int(np.count_nonzero(truth | pred))
            nt, npred = int(truth.sum()), int(pred.sum())
            overlap = {"comparison": "proposed TRUST-inspired P95 vs Live Matrix class 3, valid intersection only",
                       "common_valid_pixels": int(both.sum()), "trust_p95_pixels_in_common": nt,
                       "live_matrix_high_pixels_in_common": npred, "intersection_pixels": inter,
                       "union_pixels": union,
                       "iou": (inter/union if union else None),
                       "precision_live_matrix_vs_trust": (inter/npred if npred else None),
                       "recall_trust_vs_live_matrix": (inter/nt if nt else None)}
        # Record enough provenance to reproduce input selection and statistical estimation.
        report = {
            "method": METHOD,
            "is_original_trust": False,
            "caveat": "New independently specified method; not recovered or verified original TRUST.",
            "scene_id": scene_id,
            "input_file": str(src.resolve()),
            "input_sha256": sha256_file(src),
            "input_bytes": src.stat().st_size,
            "cube_dataset": cube_name,
            "product_units": _text(ds.attrs.get("Unit", "unknown")),
            "bands_source": int(nb), "bands_selected": int(len(bands)),
            "selected_wavelength_nm_min": float(wavelengths.min()),
            "selected_wavelength_nm_max": float(wavelengths.max()),
            "wavelength_filter_nm": {"lower_inclusive": 400, "upper_inclusive": 2450,
                                      "excluded_water_windows_nm": [list(x) for x in WATER_WINDOWS_NM],
                                      "honor_file_good_wavelengths": "good_wavelengths" in ds.attrs},
            "dimensions": {"rows": int(height), "cols": int(width)},
            "crs": crs.to_string(), "pixel_size_m": [float(dx), float(dy)],
            "mask_rule": "exclude nodata_pixels, beta_cloud_mask, beta_cirrus_mask values 1/255 and require all selected bands finite/non-fill",
            "valid_pixels": int(vm.sum()), "valid_fraction": float(vm.mean()),
            "tile_size_px": int(tile), "statistics_stride_px": int(stride),
            "statistics_candidates_seen": int(seen), "reservoir_size": int(len(rs)),
            "reservoir_sampling": "Algorithm R uniform reservoir over valid spectra at global row/column stride lattice",
            "random_seed": int(seed),
            "baseline_method": "RMS of per-band z-scores using stride-sample mean/std; z clipped to [-8,8]",
            "proposed_trust_method": "RMS of per-band robust z-scores using reservoir median/(1.4826*MAD), z clipped [-8,8], then each spatial tile score centered/scaled by that tile's median/(1.4826*MAD), clipped [0,20]",
            "priority_rule": {"inspect": "score >= scene P95", "monitor": "P80 <= score < P95", "abstain": "score < P80", "thresholds": thresholds},
            "baseline_percentiles": baseline_thresholds,
            "trust_percentiles": {"p50": float(np.percentile(vals,50)), "p80": thresholds["p80"], "p95": thresholds["p95"]},
            "high_priority_pixels": int(high.sum()),
            "high_priority_fraction_of_valid": float(high.sum()/max(1,int(vm.sum()))),
            "zone_rule": "8-connected P95 components, retain >= minimum pixels",
            "zones": zones, "live_matrix_overlap": overlap,
            "output_files": [bpath.name, tpath.name, vpath.name, ppath.name],
            "runtime_seconds": float(time.perf_counter()-started),
            "process_peak_rss_gib_at_end": float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024**2)),
        }
        _write_json(out_dir / "run_summary.json", report)
        return report


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", required=True, type=Path, help="Planet Tanager HDF5 input")
    ap.add_argument("--scene-id", required=True, help="Documented scene identifier")
    ap.add_argument("--output", required=True, type=Path, help="Run output directory")
    ap.add_argument("--tile-size", type=int, default=128)
    ap.add_argument("--statistics-stride", type=int, default=2)
    ap.add_argument("--reservoir-size", type=int, default=100000)
    ap.add_argument("--seed", type=int, default=2026)
    ap.add_argument("--minimum-zone-pixels", type=int, default=9)
    ap.add_argument("--live-matrix-priority", type=Path, default=None,
                    help="Optional one-band class raster on exactly the same grid; high class is value 3")
    args = ap.parse_args()
    if args.tile_size < 16 or args.tile_size % 16:
        ap.error("--tile-size must be an integer multiple of 16 and at least 16")
    if args.statistics_stride < 1 or args.reservoir_size < 100 or args.minimum_zone_pixels < 1:
        ap.error("stride, reservoir size, and minimum zone pixels must be positive (reservoir >=100)")
    report = process_scene(args.input, args.output, args.scene_id, args.tile_size,
                           args.statistics_stride, args.reservoir_size, args.seed,
                           args.minimum_zone_pixels, args.live_matrix_priority)
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
