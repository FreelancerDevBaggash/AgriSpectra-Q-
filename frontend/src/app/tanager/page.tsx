'use client'

import Image from 'next/image'
import Link from 'next/link'
import { useState } from 'react'

// ── Planet Tanager page — sources:
//   docs/integration-package/TANAGER_FRONTEND_INTEGRATION_CONTRACT.md
//   integrations/AgriSpectra-Q_advanced_validation_2026-11-28/reports/AgriSpectra-Q_Independent_Scene_Testing_Report_AR.md
//   integrations/AgriSpectra-Q_Dual_Sensor_Integration_AR_2026-11-28/previous_experiments_AR.md
//
// IMPORTANT: This page is NOT EnMAP Live Matrix. Do NOT merge with EnMAP data.
// Numbers updated 2026-12-03 from independent 5-experiment validation report.

// ── Frozen provenance (Scene B = primary, Scene A = secondary comparison)
const SCENE_B = {
  scene_id:        '20250501_143138_87_4001',
  dimensions:      '426 × 752 × 784',
  crs:             'EPSG:32721',
  source_bands:    426,
  valid_bands:     352,
  valid_pixels:    '422,519',
  valid_pct:       '71.67%',
  product_type:    'Surface reflectance',
}
const SCENE_A = {
  scene_id:        '20250504_030711_32_4001',
  dimensions:      '426 × 585 × 899',
  crs:             'EPSG:32650',
  source_bands:    426,
  valid_bands:     354,
  valid_pixels:    '418,485',
  valid_pct:       '79.57%',
  product_type:    'TOA radiance',
}

// ── Validation states — MUST be shown, never hidden
const VALIDATION_STATUS = [
  { label: 'Geospatial integrity',         status: 'PASS',    desc: 'Raster-to-vector representation verified for all zones (IoU = 1.0 on corrected GeoJSON).' },
  { label: 'Independent scene validation', status: 'BLOCKED', desc: 'No distinct documented scene available. Required before generalisation claims.' },
  { label: 'Cross-sensor consistency',     status: 'BLOCKED', desc: 'No compatible cross-sensor reference supplied. Required before sensor-independence claims.' },
]

// ── Independent validation summary (5 experiments, Nov 28 2026)
const AGREEMENT_TABLE = [
  { scene: 'A',  pct: 'P50', cells: '165,091 / 253,393', iou: '65.15%', f1: '78.90%' },
  { scene: 'A',  pct: 'P80', cells: '40,801 / 126,593',  iou: '32.23%', f1: '48.75%' },
  { scene: 'A',  pct: 'P95', cells: '4,913 / 36,935',    iou: '13.30%', f1: '23.48%' },
  { scene: 'B',  pct: 'P50', cells: '148,091 / 274,429', iou: '53.96%', f1: '70.10%' },
  { scene: 'B',  pct: 'P80', cells: '46,343 / 122,665',  iou: '37.78%', f1: '54.84%' },
  { scene: 'B',  pct: 'P95', cells: '10,649 / 31,603',   iou: '33.70%', f1: '50.41%' },
]

const ABLATION_TABLE = [
  { variant: 'Proposed TRUST baseline',                    iou: '1.000', note: 'Reference; 20,924 cells selected' },
  { variant: 'Tile normalisation disabled',                iou: '0.123', note: 'Spatial ranking is very sensitive to this factor' },
  { variant: 'Mean/std instead of median/MAD',             iou: '0.580', note: 'Changing centre/spread estimator shifts ~42% of P95 selections' },
  { variant: '32 evenly-spaced bands (same mask)',         iou: '0.785', note: 'Moderate difference vs 354-band setup' },
  { variant: 'No negative-score clipping',                 iou: '1.000', note: 'P95 set unchanged in this run' },
]

const ROBUSTNESS_TABLE = [
  { change: 'Seed 42',         sceneA: '0.998', sceneB: '0.999', note: 'Very stable' },
  { change: 'Seed 314159',     sceneA: '0.999', sceneB: '0.998', note: 'Very stable' },
  { change: 'Capacity 25 k',   sceneA: '0.994', sceneB: '0.982', note: 'Strong convergence' },
  { change: 'Capacity 50 k',   sceneA: '0.997', sceneB: '0.992', note: 'Strong convergence' },
  { change: 'Tile 256 → 128',  sceneA: '0.354', sceneB: '0.669', note: 'Significant — tile size affects local normalisation context' },
]

const LIVE_MATRIX_SCENE_B = [
  { label: 'Valid cells',                      value: '422,519' },
  { label: 'P95 cells in priority raster',     value: '21,126'  },
  { label: 'Retained zones (≥9 px)',           value: '124'     },
  { label: 'Pixels in retained zones',         value: '20,183'  },
  { label: 'Engine runtime',                   value: '2.88 s'  },
  { label: 'Full runtime (incl. conversion)',  value: '9.99 s'  },
  { label: 'Peak resident memory',             value: '~0.34 GiB' },
]

// ── Analysis tracks
const ANALYSIS_TRACKS = [
  {
    id: 'baseline_anomaly', label: 'Baseline anomaly',
    artifact: 'baseline_rms_mean_std.tif',
    method:   'RMS standardised deviation over valid bands — scene-relative baseline.',
    limits:   'Relative to this scene only. Not comparable across sensors or scenes without recalibration.',
  },
  {
    id: 'proposed_trust', label: 'Proposed TRUST-inspired',
    artifact: 'proposed_trust_rms_median_mad_tile_normalized.tif',
    method:   'Proposed TRUST-inspired score: median/MAD estimators + tile-by-tile normalisation. NEW implementation — not original TRUST.',
    limits:   'Relative prioritisation only. Not original TRUST program. Not a confirmed spectral disease signature.',
  },
  {
    id: 'priority_classes', label: 'Priority classes',
    artifact: 'proposed_trust_priority_classes.tif',
    method:   'Scene-relative percentile classification: INSPECT (P95+), MONITOR (P80–P95), LOW (below P80).',
    limits:   'Scene-relative thresholds. Not absolute severity levels. Not a disease classification.',
  },
  {
    id: 'valid_mask', label: 'Valid-data mask',
    artifact: 'valid_pixel_mask.tif',
    method:   'Binary mask: 1 = valid pixel (finite, non-cloud, non-fill), 0 = unavailable.',
    limits:   'Derived from HDF5 band quality and fill flags.',
  },
]

// ── Atlas panels
const ATLAS_PANELS = [
  { title: 'Baseline anomaly score',              sub: 'RMS standardised deviation',      note: 'Continuous anomaly signal — higher = more spectral deviation from scene mean.' },
  { title: 'Proposed TRUST-inspired score',       sub: 'Median/MAD + tile normalisation', note: 'New implementation — not original TRUST. Relative prioritisation only.' },
  { title: 'Relative priority classes',           sub: '1=LOW · 2=MONITOR · 3=INSPECT',  note: 'Scene-relative classification. Not biological severity.' },
  { title: 'Valid-data mask',                     sub: '1 valid · 0 unavailable',          note: 'Derived from HDF5 quality flags. Defines the analysis domain.' },
]

export default function TanagerPage() {
  const [activeTrack, setActiveTrack] = useState('baseline_anomaly')
  const selectedTrack = ANALYSIS_TRACKS.find(t => t.id === activeTrack)!

  return (
    <div className="min-h-screen bg-surface-50">

      {/* ── Page header ──────────────────────────────────────────────────── */}
      <div className="bg-white border-b border-surface-200">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
          <nav className="flex items-center gap-1 text-xs text-surface-400 mb-4" aria-label="Breadcrumb">
            <Link href="/" className="hover:text-surface-700 transition-colors">Home</Link>
            <span aria-hidden="true">›</span>
            <Link href="/research" className="hover:text-surface-700 transition-colors">Research</Link>
            <span aria-hidden="true">›</span>
            <span className="text-surface-600 font-medium">Tanager Experiment</span>
          </nav>
          <div className="flex flex-wrap items-center gap-2.5 mb-4">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-purple-100 border border-purple-300 text-xs font-bold text-purple-800 tracking-wider">
              PLANET TANAGER — SCIENTIFIC EXPERIMENT
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-surface-100 border border-surface-200 text-xs text-surface-500">
              Separate from EnMAP Live Matrix
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-300 text-xs font-semibold text-amber-800">
              5 Independent Validation Experiments · Nov 28 2026
            </span>
          </div>
          <h1 className="text-3xl font-bold text-surface-900 mb-3">
            Planet Tanager — Hyperspectral Analysis &amp; Independent Validation
          </h1>
          <p className="text-surface-500 max-w-2xl text-sm leading-relaxed">
            Two real Planet Tanager hyperspectral HDF5 scenes analysed across five independent experiments:
            algorithm agreement, ablation, robustness, Live Matrix on Scene B, and agricultural validation readiness.
            All outputs are relative spectral-priority candidates — not agricultural diagnoses.
          </p>
          {/* Mandatory label */}
          <div className="mt-4 inline-flex items-start gap-2 rounded-lg bg-purple-50 border border-purple-200 px-4 py-3 text-xs text-purple-800 max-w-2xl">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="flex-shrink-0 mt-0.5 text-purple-600" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            <span>
              <strong>Proposed TRUST-inspired</strong> — new independent implementation created for this project,
              inspired by the method description. This is <strong>not the original TRUST program</strong>, not a retrieval of it,
              and not verified against it. Never abbreviated to "TRUST" alone.
            </span>
          </div>
        </div>
      </div>

      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-14">

        {/* ── 1. Validation status ─────────────────────────────────────────── */}
        <section>
          <p className="section-label mb-2">VALIDATION STATUS</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-4">Current Experiment Validation State</h2>
          <div className="grid sm:grid-cols-3 gap-3 mb-3">
            {VALIDATION_STATUS.map(({ label, status, desc }) => {
              const isPass = status === 'PASS'
              return (
                <div key={label} className={`border rounded-lg p-4 ${isPass ? 'bg-green-50 border-green-300' : 'bg-gold-50 border-gold-300'}`}>
                  <div className={`text-sm font-bold tracking-widest mb-1 ${isPass ? 'text-green-800' : 'text-gold-800'}`}>{status}</div>
                  <div className={`text-xs font-semibold mb-1 ${isPass ? 'text-green-800' : 'text-gold-800'}`}>{label}</div>
                  <div className="text-xs text-surface-500 leading-relaxed">{desc}</div>
                </div>
              )
            })}
          </div>
          <p className="text-xs text-surface-400 leading-relaxed">
            Blocked validation states are retained — not hidden. They represent required validations that
            cannot be completed without distinct documented external data.
          </p>
        </section>

        {/* ── 2. Scene provenance ───────────────────────────────────────────── */}
        <section>
          <p className="section-label mb-2">SOURCE PROVENANCE</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-4">Two HDF5 Scenes Analysed</h2>
          <div className="grid sm:grid-cols-2 gap-4">
            {[{ label: 'Scene B (primary)', s: SCENE_B, border: 'border-purple-200 bg-purple-50/30' },
              { label: 'Scene A (comparison)', s: SCENE_A, border: 'border-surface-200 bg-white' }].map(({ label, s, border }) => (
              <div key={s.scene_id} className={`border rounded-lg p-5 ${border}`}>
                <p className="text-xs font-bold text-surface-500 uppercase tracking-wide mb-3">{label}</p>
                <div className="space-y-2">
                  {[
                    { k: 'Scene ID',       v: s.scene_id },
                    { k: 'Dimensions',     v: s.dimensions },
                    { k: 'CRS',            v: s.crs },
                    { k: 'Valid bands',    v: `${s.valid_bands} / ${s.source_bands}` },
                    { k: 'Valid pixels',   v: `${s.valid_pixels} (${s.valid_pct})` },
                    { k: 'Product',        v: s.product_type },
                  ].map(({ k, v }) => (
                    <div key={k} className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="text-surface-400 flex-shrink-0">{k}</span>
                      <code className="font-mono text-surface-700 font-semibold text-right">{v}</code>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-surface-400 leading-relaxed">
            Raw HDF5 source files are NOT stored in the repository. Only derived outputs are committed.
            Valid-pixel masks rebuilt from HDF5 quality flags — not from raster NoData interpretation.
          </p>
        </section>

        {/* ── 3. Algorithm agreement (Experiment 1) ─────────────────────────── */}
        <section>
          <p className="section-label mb-2">INDEPENDENT VALIDATION — EXPERIMENT 1</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-2">
            Algorithm Agreement: Proposed TRUST vs Live Matrix
          </h2>
          <p className="text-sm text-surface-500 mb-4 leading-relaxed max-w-2xl">
            Both methods re-thresholded on a shared valid-pixel mask. IoU/Jaccard measures agreement
            between the two <em>relative</em> anomaly rankings — not agricultural detection accuracy.
            Neither algorithm has a ground-truth label; neither can be declared "more correct."
          </p>
          <div className="bg-white border border-surface-200 rounded-lg overflow-hidden mb-4">
            <table className="w-full text-xs">
              <thead className="bg-surface-50 border-b border-surface-200">
                <tr>
                  {['Scene', 'Threshold', 'Intersection / Union (cells)', 'IoU / Jaccard', 'Precision = Recall = F1'].map(h => (
                    <th key={h} className="text-left px-4 py-2.5 text-surface-400 font-bold uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {AGREEMENT_TABLE.map((row, i) => (
                  <tr key={i} className={`border-b border-surface-100 ${row.pct === 'P95' ? 'bg-amber-50/60' : ''}`}>
                    <td className="px-4 py-2.5 font-mono font-semibold text-surface-700">{row.scene}</td>
                    <td className="px-4 py-2.5">
                      <span className={`inline-flex px-2 py-0.5 rounded font-bold text-[10px] ${row.pct === 'P95' ? 'bg-red-100 text-red-700' : row.pct === 'P80' ? 'bg-amber-100 text-amber-700' : 'bg-surface-100 text-surface-600'}`}>
                        {row.pct}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-surface-600">{row.cells}</td>
                    <td className="px-4 py-2.5 font-mono font-bold text-surface-800">{row.iou}</td>
                    <td className="px-4 py-2.5 font-mono text-surface-600">{row.f1}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-start gap-2 text-xs text-surface-500 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="flex-shrink-0 mt-0.5 text-amber-500" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/></svg>
            <span>
              Historical Scene A figure was 209,243 cells (misread: priority raster zeros are low-priority class, not NoData).
              Corrected valid-pixel count: <strong>418,485 cells</strong>. Historical P95 IoU 13.34% ≈ corrected 13.30%
              (consistent intersection count, different mask definition). The corrected figures supersede the historical ones.
            </span>
          </div>
        </section>

        {/* ── 4. Ablation (Experiment 2) ────────────────────────────────────── */}
        <section>
          <p className="section-label mb-2">INDEPENDENT VALIDATION — EXPERIMENT 2</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-2">Ablation Analysis — Proposed TRUST Factors</h2>
          <p className="text-sm text-surface-500 mb-4 leading-relaxed max-w-2xl">
            Factor ablation on Scene A, measuring IoU of P95 mask against the full Proposed TRUST baseline.
            Tile normalisation is the most influential single factor.
          </p>
          <div className="bg-white border border-surface-200 rounded-lg overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-surface-50 border-b border-surface-200">
                <tr>
                  {['Variant', 'IoU vs Baseline', 'Key Finding'].map(h => (
                    <th key={h} className="text-left px-4 py-2.5 text-surface-400 font-bold uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ABLATION_TABLE.map((row, i) => (
                  <tr key={i} className="border-b border-surface-100">
                    <td className="px-4 py-2.5 text-surface-700">{row.variant}</td>
                    <td className={`px-4 py-2.5 font-mono font-bold ${
                      parseFloat(row.iou) === 1 ? 'text-green-700' :
                      parseFloat(row.iou) < 0.3 ? 'text-red-600' : 'text-amber-700'
                    }`}>{row.iou}</td>
                    <td className="px-4 py-2.5 text-surface-500">{row.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* ── 5. Robustness (Experiment 3) ──────────────────────────────────── */}
        <section>
          <p className="section-label mb-2">INDEPENDENT VALIDATION — EXPERIMENT 3</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-2">Robustness &amp; Sensitivity Testing</h2>
          <p className="text-sm text-surface-500 mb-4 leading-relaxed max-w-2xl">
            10 runs varying seed, reservoir capacity, and tile size. Results are stable for seeds and capacities,
            but tile size materially affects local normalisation context.
          </p>
          <div className="bg-white border border-surface-200 rounded-lg overflow-hidden mb-3">
            <table className="w-full text-xs">
              <thead className="bg-surface-50 border-b border-surface-200">
                <tr>
                  {['Change', 'Scene A IoU', 'Scene B IoU', 'Reading'].map(h => (
                    <th key={h} className="text-left px-4 py-2.5 text-surface-400 font-bold uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROBUSTNESS_TABLE.map((row, i) => (
                  <tr key={i} className={`border-b border-surface-100 ${row.change.startsWith('Tile') ? 'bg-red-50/40' : ''}`}>
                    <td className="px-4 py-2.5 font-mono text-surface-700">{row.change}</td>
                    <td className={`px-4 py-2.5 font-mono font-bold ${parseFloat(row.sceneA) > 0.98 ? 'text-green-700' : parseFloat(row.sceneA) < 0.5 ? 'text-red-600' : 'text-amber-700'}`}>{row.sceneA}</td>
                    <td className={`px-4 py-2.5 font-mono font-bold ${parseFloat(row.sceneB) > 0.98 ? 'text-green-700' : parseFloat(row.sceneB) < 0.7 ? 'text-amber-700' : 'text-green-700'}`}>{row.sceneB}</td>
                    <td className="px-4 py-2.5 text-surface-500">{row.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-surface-400 leading-relaxed">
            Recommended reproducible baseline: seed=2026, reservoir=100,000, tile=128, 8-connectivity, min-zone=9 px.
            Tile-128 is a reproducibility baseline, not a scientifically optimised choice.
          </p>
        </section>

        {/* ── 6. Live Matrix on Scene B (Experiment 4) ──────────────────────── */}
        <section>
          <p className="section-label mb-2">INDEPENDENT VALIDATION — EXPERIMENT 4</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-2">Live Matrix Engine on Scene B</h2>
          <p className="text-sm text-surface-500 mb-5 leading-relaxed max-w-2xl">
            Live Matrix engine run on Scene B using 32 evenly-spaced bands (HDF5 → GeoTIFF adapter; engine core unmodified).
            GeoJSON rebuilt from pixel mask for exact geometric coverage.
          </p>
          <div className="bg-white border border-surface-200 rounded-lg overflow-hidden mb-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 divide-x divide-y divide-surface-100">
              {LIVE_MATRIX_SCENE_B.map(({ label, value }) => (
                <div key={label} className="px-5 py-4">
                  <div className="text-xl font-bold text-surface-900 tabular-nums mb-1">{value}</div>
                  <div className="text-xs text-surface-500">{label}</div>
                </div>
              ))}
            </div>
          </div>
          <div className="flex items-start gap-2 text-xs text-surface-500 rounded-lg border border-surface-200 bg-surface-50 px-4 py-3">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="flex-shrink-0 mt-0.5" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            <span>
              GeoJSON from engine covered 16,299 / 20,183 retained pixels (IoU=0.808). Rebuilt version from pixel mask:
              20,183 / 20,183 (IoU=1.0). Both versions preserved. This is a geometric-coverage audit only —
              not a correction to the Live Matrix algorithm.
            </span>
          </div>
        </section>

        {/* ── 7. Agricultural validation readiness (Experiment 5) ───────────── */}
        <section>
          <p className="section-label mb-2">INDEPENDENT VALIDATION — EXPERIMENT 5</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-2">Agricultural Validation Readiness</h2>
          <div className="grid sm:grid-cols-2 gap-4">
            <div className="rounded-lg border border-red-200 bg-red-50 p-4">
              <p className="text-xs font-bold text-red-800 uppercase tracking-wide mb-2">Not available — cannot be computed</p>
              <ul className="space-y-1.5 text-xs text-red-700 leading-relaxed">
                <li>• No field observations, disease labels, or crop-type ground truth</li>
                <li>• No crop mask applied — raster may include non-agricultural pixels</li>
                <li>• No agricultural accuracy, sensitivity, or precision metric</li>
                <li>• No confirmed "infected area" — zones are spectral candidates only</li>
              </ul>
            </div>
            <div className="rounded-lg border border-surface-200 bg-white p-4">
              <p className="text-xs font-bold text-surface-500 uppercase tracking-wide mb-2">Reference data availability</p>
              <ul className="space-y-1.5 text-xs text-surface-600 leading-relaxed">
                <li>• Scene B: Sentinel-2C L2A available 2025-05-02 (1 day offset), low tile cloud %</li>
                <li>• Scene A: No close cloud-free Sentinel-2 within assessment window</li>
                <li>• MapBiomas Brazil 2024 applicable for Scene B region context</li>
                <li>• All sources pending download and SCL/AOI validation</li>
              </ul>
            </div>
          </div>
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800 leading-relaxed">
            <strong>P95 union area (spectral candidates, NOT confirmed agricultural area):</strong>{' '}
            Scene A — 36,935 px (~3,324 ha geometric); Scene B — 31,603 px (~2,844 ha geometric).
            These are pixel-count areas based on spectral anomaly ranking. No crop mask was applied.
          </div>
        </section>

        {/* ── 8. Actual atlas images ─────────────────────────────────────────── */}
        <section>
          <p className="section-label mb-2">SPECTRAL ATLAS</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-2">Actual Analysis Outputs</h2>
          <p className="text-xs text-surface-400 mb-5 leading-relaxed">
            Images below are derived from actual run artifacts — not conceptual mockups.
            Colours represent relative spectral priority within the scene only.
            Field verification required before any intervention.
          </p>

          <div className="grid sm:grid-cols-2 gap-5">

            {/* EnMAP sample atlas */}
            <div className="rounded-xl border border-surface-200 bg-white overflow-hidden">
              <div className="relative w-full" style={{ aspectRatio: '4/3' }}>
                <Image
                  src="/samples/enmap_sample_atlas.png"
                  alt="EnMAP 256×256 sample spectral atlas showing relative anomaly score map, priority classes, high-priority footprint, and valid-data coverage. Relative prioritisation only — not an agricultural diagnosis."
                  fill
                  className="object-contain p-3"
                  sizes="(max-width: 640px) 100vw, 50vw"
                />
              </div>
              <div className="border-t border-surface-100 px-4 py-3">
                <p className="text-xs font-semibold text-surface-700">EnMAP 256×256 Sample Atlas</p>
                <p className="text-[11px] text-surface-400 mt-0.5">224-band GeoTIFF · EPSG:32636 · verification sample only, not a full scene</p>
              </div>
            </div>

            {/* Planet Tanager atlas */}
            <div className="rounded-xl border border-purple-200 bg-white overflow-hidden">
              <div className="relative w-full" style={{ aspectRatio: '4/3' }}>
                <Image
                  src="/samples/planet_tanager_proposed_trust_atlas.png"
                  alt="Planet Tanager Scene B Proposed TRUST-inspired spectral atlas showing baseline anomaly score, Proposed TRUST score, priority classes (1=LOW 2=MONITOR 3=INSPECT), and valid-data mask. Proposed TRUST-inspired: new implementation, not original TRUST. Relative prioritisation only — not an agricultural diagnosis."
                  fill
                  className="object-contain p-3"
                  sizes="(max-width: 640px) 100vw, 50vw"
                />
              </div>
              <div className="border-t border-purple-100 px-4 py-3">
                <p className="text-xs font-semibold text-surface-700">Planet Tanager Scene B — Proposed TRUST-inspired Atlas</p>
                <p className="text-[11px] text-purple-600 font-semibold mt-0.5">New implementation · Not original TRUST</p>
                <p className="text-[11px] text-surface-400 mt-0.5">426 bands · EPSG:32721 · 422,519 valid pixels · 352 valid bands used</p>
              </div>
            </div>
          </div>

          {/* Atlas panels description */}
          <div className="mt-5 grid sm:grid-cols-2 gap-3">
            {ATLAS_PANELS.map(({ title, sub, note }, i) => (
              <div key={title} className="bg-white border border-surface-200 rounded-lg px-4 py-3">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-primary-50 border border-primary-200 text-[10px] font-bold text-primary-700">{i + 1}</span>
                  <h3 className="text-sm font-semibold text-surface-900">{title}</h3>
                </div>
                <p className="text-xs text-primary-600 font-medium mb-1">{sub}</p>
                <p className="text-xs text-surface-500 leading-relaxed">{note}</p>
              </div>
            ))}
          </div>
        </section>

        {/* ── 9. Analysis tracks ────────────────────────────────────────────── */}
        <section>
          <p className="section-label mb-2">ANALYSIS TRACKS</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-4">Four Output Layers</h2>
          <div className="flex flex-wrap gap-1 mb-4">
            {ANALYSIS_TRACKS.map(({ id, label }) => (
              <button key={id} type="button" onClick={() => setActiveTrack(id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                  activeTrack === id ? 'bg-surface-800 text-white border-surface-800' : 'bg-white text-surface-600 border-surface-200 hover:border-surface-400'
                }`}>
                {label}
              </button>
            ))}
          </div>
          <div className="bg-white border border-surface-200 rounded-lg p-5">
            <div className="flex flex-wrap items-center gap-3 mb-4">
              <h3 className="text-base font-semibold text-surface-900">{selectedTrack.label}</h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-purple-50 border border-purple-200 rounded text-xs text-purple-700 font-mono">
                {selectedTrack.artifact}
              </span>
            </div>
            <div className="space-y-3">
              <div>
                <p className="text-xs font-semibold text-surface-500 uppercase tracking-wide mb-1">Method</p>
                <p className="text-sm text-surface-600 leading-relaxed">{selectedTrack.method}</p>
              </div>
              <div>
                <p className="text-xs font-semibold text-surface-500 uppercase tracking-wide mb-1">Limitations</p>
                <p className="text-sm text-surface-500 leading-relaxed italic">{selectedTrack.limits}</p>
              </div>
            </div>
          </div>
        </section>

        {/* ── 10. Mandatory disclaimer ──────────────────────────────────────── */}
        <div className="flex items-start gap-3 bg-gold-50 border border-gold-200 rounded-lg p-5">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-gold-600 flex-shrink-0 mt-0.5">
            <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
          <div>
            <p className="text-sm font-semibold text-surface-900 mb-1">Scientific boundary — mandatory</p>
            <p className="text-sm text-surface-600 leading-relaxed">
              All priority zones are relative spectral-anomaly candidates for <em>inspection prioritisation</em> only.
              No field observations, disease labels, crop-type ground truth, or agronomic ground truth exist.
              Agreement metrics measure ranking concordance between two unsupervised methods — neither is confirmed correct.
              Independent field observations and agronomic review are required before any intervention.
            </p>
          </div>
        </div>

        {/* CTAs */}
        <div className="flex flex-col sm:flex-row gap-3 pt-2">
          <Link href="/research" className="btn-outline inline-flex items-center gap-2 text-sm">
            Research &amp; Evidence
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          </Link>
          <Link href="/sensor-upload" className="btn-outline inline-flex items-center gap-2 text-sm">
            Upload a Scene
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          </Link>
          <Link href="/intelligence" className="btn-primary inline-flex items-center gap-2">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            Run EnMAP Live Analysis
          </Link>
        </div>

      </div>
    </div>
  )
}
