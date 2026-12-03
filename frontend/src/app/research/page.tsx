import Link from 'next/link'

// ── Research & Validation page — spec §15
// Exposes the scientific protocol, evidence, and current limitations.
// All values are frozen benchmark results — FROZEN SCIENTIFIC BENCHMARK label mandatory.

const EVIDENCE_ITEMS = [
  {
    label: '3 EnMAP scenes',
    sub: 'Sudan, China and Russia — real EO data, no simulation',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-surface-400" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>,
  },
  {
    label: '224 spectral bands',
    sub: 'Full hyperspectral L2A sensor output per scene',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-surface-400" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>,
  },
  {
    label: '5 random seeds',
    sub: 'Seeds 11, 22, 33, 44, 55 — statistical stability',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-surface-400" aria-hidden="true"><path d="M12 22C6.477 22 2 17.523 2 12S6.477 2 12 2s10 4.477 10 10-4.477 10-10 10z"/><path d="M12 6v6l4 2"/></svg>,
  },
  {
    label: 'Spatially separated',
    sub: 'Train/validation/test splits prevent leakage',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-surface-400" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>,
  },
  {
    label: '90 total runs',
    sub: '6 models × 3 scenes × 5 seeds',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-surface-400" aria-hidden="true"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>,
  },
  {
    label: '10,000 bootstrap reps',
    sub: 'Paired bootstrap for significance testing',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-surface-400" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>,
  },
]

const BENCHMARK_METRICS = [
  { metric: 'Mean F1',           value: '96.40%', note: 'Highest among six evaluated systems' },
  { metric: 'PR-AUC',            value: '99.47%', note: 'Precision-recall area under curve' },
  { metric: 'ROC-AUC',           value: '99.87%', note: 'Discrimination performance' },
  { metric: 'Calibrated ECE',    value: '0.73%',  note: 'After post-hoc scaling — well-calibrated' },
  { metric: 'Inspection recall', value: '~49%',   note: 'At 10% budget — ~5× better than random' },
  { metric: 'Bootstrap CI vs HSI-RF', value: '[−0.0012, +0.0027]', note: 'Crosses zero — superiority not established' },
]

const LIMITATIONS = [
  'No field validation — no field-labelled disease or pest target exists.',
  'No blind fourth EnMAP scene — all scenes were used during development.',
  'No complete six-model LOSO evaluation — leave-one-scene-out not yet verified.',
  'Benchmark target is a Spectral Anomaly Proxy — not an independently labelled biological outcome.',
  'No proven quantum advantage — the quantum-inspired layer provides measurable contribution but no quantum hardware was used.',
  'No measured financial ROI — inspection cost savings are not verified against operational baselines.',
  'Wavelength metadata unavailable in GeoTIFF — band indices reported, physical wavelengths not verified.',
  'Priority thresholds are scene-relative percentiles — not absolute disease severity levels.',
  'Processing time varies per scene — not suitable for real-time operational use without further optimisation.',
]

const PROTOCOL_STEPS = [
  { step: '1', title: 'Scene preparation',         desc: 'Three real EnMAP L2A GeoTIFF scenes. Windowed streaming with constant memory footprint. NoData masking.' },
  { step: '2', title: 'Spectral anomaly proxy',     desc: 'RMS standardised deviation over 32 evenly-spaced bands. Scene-relative percentile thresholds (P50/P80/P95). Unsupervised — no disease labels.' },
  { step: '3', title: 'Spatial evaluation splits',  desc: 'Spatially separated train/validation/test split per scene. No pixel-level leakage between splits.' },
  { step: '4', title: 'Five random seeds',          desc: 'Seeds 11, 22, 33, 44, 55 per model per scene. 90 total evaluation runs. Mean and std computed per metric.' },
  { step: '5', title: 'Frozen test predictions',    desc: 'Test-set predictions locked before analysis. No post-hoc adjustment of thresholds or model parameters.' },
  { step: '6', title: 'Paired bootstrap',           desc: 'n = 10,000 replicates. 95% confidence interval for pairwise difference vs HSI-RF. CI reported verbatim.' },
  { step: '7', title: 'Calibration',                desc: 'Post-hoc isotonic regression calibration. Expected Calibration Error (ECE) reported before and after calibration.' },
  { step: '8', title: 'Ablation study',             desc: 'Quantum-inspired component isolated. Measurable contribution confirmed on Scene 01. Not a quantum hardware claim.' },
]

export default function ResearchPage() {
  return (
    <div className="min-h-screen bg-surface-50">

      {/* Header */}
      <div className="bg-white border-b border-surface-200">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
          <nav className="flex items-center gap-1 text-xs text-surface-400 mb-4" aria-label="Breadcrumb">
            <Link href="/" className="hover:text-surface-700 transition-colors">Home</Link>
            <span aria-hidden="true">›</span>
            <span className="text-surface-400">Science</span>
            <span aria-hidden="true">›</span>
            <span className="text-surface-600 font-medium">Research &amp; Evidence</span>
          </nav>
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <span className="badge badge-frozen">FROZEN SCIENTIFIC BENCHMARK</span>
          </div>
          <h1 className="text-3xl font-bold text-surface-900 mb-2">Research &amp; Evidence</h1>
          <p className="text-surface-500 max-w-2xl text-sm leading-relaxed">
            Scientific protocol, validation evidence, and current limitations of the AgriSpectra-Q industrial PoC.
            All results are frozen — no live run affects these figures.
          </p>
        </div>
      </div>

      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-12">

        {/* Evidence summary */}
        <section>
          <p className="section-label mb-2">DATASET &amp; EVALUATION EVIDENCE</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-5">What Evidence Exists</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
            {EVIDENCE_ITEMS.map(({ label, sub, icon }) => (
              <div key={label} className="bg-white border border-surface-200 rounded-lg px-5 py-4">
                <div className="mb-3">{icon}</div>
                <div className="text-sm font-bold text-surface-900 mb-1">{label}</div>
                <div className="text-xs text-surface-500 leading-relaxed">{sub}</div>
              </div>
            ))}
          </div>
        </section>

        {/* Benchmark metrics */}
        <section>
          <p className="section-label mb-2">BENCHMARK METRICS</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-4">Key Numerical Results</h2>
          <div className="bg-white rounded-lg border border-surface-200 overflow-hidden divide-y divide-surface-100">
            {BENCHMARK_METRICS.map(({ metric, value, note }) => (
              <div key={metric} className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-4 px-4 sm:px-5 py-3.5">
                <span className="text-sm font-semibold text-surface-800 sm:w-48 flex-shrink-0">{metric}</span>
                <span className="text-sm font-bold text-primary-700 tabular-nums sm:w-36">{value}</span>
                <span className="text-xs text-surface-500 leading-relaxed">{note}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Validation protocol */}
        <section>
          <p className="section-label mb-2">VALIDATION PROTOCOL</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-5">Eight-Step Scientific Protocol</h2>
          <div className="space-y-0 divide-y divide-surface-100 border-t border-b border-surface-100">
            {PROTOCOL_STEPS.map(({ step, title, desc }) => (
              <div key={step} className="flex gap-5 py-4">
                <span className="text-xs font-bold text-surface-300 font-mono mt-0.5 w-5 flex-shrink-0">{step}</span>
                <div>
                  <h3 className="text-sm font-semibold text-surface-900 mb-0.5">{title}</h3>
                  <p className="text-sm text-surface-500 leading-relaxed">{desc}</p>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Limitations — must appear prominently per spec §15 */}
        <section>
          <p className="section-label mb-2">CURRENT LIMITATIONS</p>
          <h2 className="text-lg font-semibold text-surface-900 mb-4">What This PoC Does Not Provide</h2>
          <div className="bg-white rounded-lg border border-surface-200 divide-y divide-surface-100">
            {LIMITATIONS.map((l, i) => (
              <div key={i} className="flex items-start gap-3 px-5 py-3.5">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
                  className="text-gold-500 flex-shrink-0 mt-0.5" aria-hidden="true">
                  <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
                </svg>
                <p className="text-sm text-surface-600 leading-relaxed">{l}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Scientific boundary — spec §15 mandatory wording */}
        <div className="flex items-start gap-3 bg-gold-50 border border-gold-200 rounded-lg p-4">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
            className="text-gold-600 flex-shrink-0 mt-0.5">
            <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
          <p className="text-sm text-surface-600 leading-relaxed">
            <strong className="text-surface-900">The current PoC has no field validation, no field-labelled disease or pest target,
            no blind fourth scene, no complete six-model LOSO evaluation, no proven quantum advantage,
            and no measured financial ROI.</strong>{' '}
            All priority zones require independent field verification.
          </p>
        </div>

        {/* ── Planet Tanager Experiment — independent track ── */}
        <section>
          <div className="flex flex-wrap items-center gap-3 mb-5">
            <p className="section-label">PLANET TANAGER</p>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-purple-100 border border-purple-300 text-xs font-bold text-purple-800 tracking-wide">
              PLANET TANAGER — SCIENTIFIC EXPERIMENT
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-700">
              5 Independent Experiments · Nov 28 2026
            </span>
          </div>
          <h2 className="text-lg font-semibold text-surface-900 mb-3">Separate Scientific Experiment Track</h2>

          {/* Mandatory TRUST label */}
          <div className="mb-5 inline-flex items-start gap-2 rounded-lg bg-purple-50 border border-purple-200 px-4 py-3 text-xs text-purple-800 max-w-2xl">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="flex-shrink-0 mt-0.5 text-purple-600" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
            <span>
              <strong>Proposed TRUST-inspired</strong> — new independent implementation, not the original TRUST program.
              Agreement metrics measure ranking concordance between two unsupervised methods — not agricultural accuracy.
            </span>
          </div>

          {/* Tanager validation status — MUST NOT be hidden */}
          <div className="grid sm:grid-cols-3 gap-3 mb-5">
            {[
              { label: 'Geospatial integrity',         status: 'PASS',    color: 'bg-green-50 border-green-300 text-green-800' },
              { label: 'Independent scene validation', status: 'BLOCKED', color: 'bg-gold-50 border-gold-300 text-gold-800' },
              { label: 'Cross-sensor consistency',     status: 'BLOCKED', color: 'bg-gold-50 border-gold-300 text-gold-800' },
            ].map(({ label, status, color }) => (
              <div key={label} className={`border rounded-lg p-4 ${color}`}>
                <div className="text-xs font-bold tracking-widest mb-1">{status}</div>
                <div className="text-xs font-medium">{label}</div>
              </div>
            ))}
          </div>

          {/* Key numbers from independent validation */}
          <div className="bg-white border border-surface-200 rounded-lg p-5 mb-5">
            <p className="text-xs font-semibold text-surface-500 uppercase tracking-wide mb-4">
              Key numbers — 5-experiment independent validation (Nov 28 2026)
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
              {[
                { label: 'Scene A valid cells',     value: '418,485', note: 'corrected from prior 209,243' },
                { label: 'Scene B valid cells',     value: '422,519', note: 'EPSG:32721 · 71.67% valid' },
                { label: 'P95 IoU Scene A',         value: '13.30%',  note: 'Proposed TRUST vs Live Matrix' },
                { label: 'P95 IoU Scene B',         value: '33.70%',  note: 'Proposed TRUST vs Live Matrix' },
                { label: 'Live Matrix zones (B)',   value: '124',     note: 'retained after ≥9 px filter' },
                { label: 'Tile normalisation IoU',  value: '0.123',   note: 'vs baseline when disabled — most sensitive factor' },
                { label: 'Seed stability IoU',      value: '≥0.998',  note: 'very stable across seeds' },
                { label: 'Tile-256 IoU',            value: '0.354',   note: 'vs tile-128 baseline (Scene A)' },
              ].map(({ label, value, note }) => (
                <div key={label}>
                  <div className="text-xl font-bold text-surface-900 tabular-nums">{value}</div>
                  <div className="text-xs text-surface-500 mt-0.5">{label}</div>
                  <div className="text-[10px] text-surface-400 mt-0.5 italic">{note}</div>
                </div>
              ))}
            </div>
            <p className="text-xs text-surface-400 italic leading-relaxed">
              IoU/Jaccard measures agreement between two relative anomaly rankings.
              Neither algorithm has ground-truth labels — these are not agricultural accuracy figures.
            </p>
          </div>

          {/* Scene provenance — both scenes */}
          <div className="grid sm:grid-cols-2 gap-4 mb-5">
            {[
              { title: 'Scene B (primary)', id: '20250501_143138_87_4001', crs: 'EPSG:32721', bands: '352 / 426', pixels: '422,519 (71.67%)', product: 'Surface reflectance', border: 'border-purple-200 bg-purple-50/30' },
              { title: 'Scene A (comparison)', id: '20250504_030711_32_4001', crs: 'EPSG:32650', bands: '354 / 426', pixels: '418,485 (79.57%)', product: 'TOA radiance', border: 'border-surface-200 bg-white' },
            ].map(({ title, id, crs, bands, pixels, product, border }) => (
              <div key={id} className={`border rounded-lg p-4 ${border}`}>
                <p className="text-xs font-bold text-surface-500 uppercase tracking-wide mb-2">{title}</p>
                {[['Scene ID', id], ['CRS', crs], ['Valid bands', bands], ['Valid pixels', pixels], ['Product', product]].map(([k, v]) => (
                  <div key={k} className="flex items-baseline justify-between gap-1 text-xs py-0.5">
                    <span className="text-surface-400">{k}</span>
                    <code className="font-mono text-surface-700 text-right">{v}</code>
                  </div>
                ))}
              </div>
            ))}
          </div>

          <div className="flex items-start gap-3 bg-gold-50 border border-gold-200 rounded-lg p-4 mb-4">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-gold-600 flex-shrink-0 mt-0.5" aria-hidden="true">
              <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
              <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
            </svg>
            <p className="text-xs text-surface-600 leading-relaxed">
              No field observations, disease labels, or crop-type ground truth exist for either scene.
              All zones are relative spectral-anomaly candidates for inspection prioritisation only.
              Independent-scene and cross-sensor validations remain blocked.
            </p>
          </div>

          <div className="mt-4">
            <Link href="/tanager" className="btn-outline inline-flex items-center gap-2 text-sm">
              View full Tanager experiment (all 5 validation tables)
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
            </Link>
          </div>
        </section>

        {/* CTAs */}
        <div className="flex flex-col sm:flex-row gap-3 pt-2">
          <Link href="/model-comparison" className="btn-outline inline-flex items-center gap-2 text-sm">
            Model Comparison
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </Link>
          <Link href="/results" className="btn-outline inline-flex items-center gap-2 text-sm">
            Benchmark Results
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </Link>
          <Link href="/tanager" className="btn-outline inline-flex items-center gap-2 text-sm">
            Tanager Experiment
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </Link>
          <Link href="/intelligence" className="btn-primary inline-flex items-center gap-2">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            Run Live Analysis
          </Link>
        </div>

      </div>
    </div>
  )
}
