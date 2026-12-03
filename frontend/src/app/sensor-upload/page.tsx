'use client'

import DualSensorUploadPanel from '@/components/DualSensorUploadPanel'

export default function SensorUploadPage() {
  return (
    <div
      className="flex min-h-screen flex-col bg-[#080b0f]"
      style={{ paddingTop: 'var(--nav-height)' }}
    >
      {/* ── Page header ─────────────────────────────────────────────────────── */}
      <div className="border-b border-white/6 bg-[#0d1117] px-5 py-5 sm:px-8">
        <div className="mx-auto max-w-screen-2xl">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-widest text-emerald-500/70">
                AgriSpectra-Q · Live Scene Analysis
              </p>
              <h1 className="mt-1.5 text-2xl font-bold tracking-tight text-white sm:text-3xl">
                Hyperspectral Scene Upload
              </h1>
              <p className="mt-1 text-sm text-white/35">
                EnMAP GeoTIFF · 224 bands · 30 m&ensp;—&ensp;Planet Tanager HDF5 · HDFEOS/HYP · 5.4 m
              </p>
            </div>
            <div className="mt-3 flex flex-wrap gap-2 sm:mt-0">
              {[
                { label: 'P95 Priority', color: 'text-red-400 bg-red-500/10 border-red-500/15' },
                { label: 'P80 Monitor',  color: 'text-amber-400 bg-amber-500/10 border-amber-500/15' },
                { label: 'Live Engine',  color: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/15' },
              ].map(tag => (
                <span key={tag.label}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold ${tag.color}`}>
                  {tag.label}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ── Main workspace ──────────────────────────────────────────────────── */}
      <div className="flex flex-1 flex-col px-4 py-5 sm:px-6 sm:py-6">
        <div className="mx-auto w-full max-w-screen-2xl flex-1">
          <DualSensorUploadPanel />
        </div>
      </div>

      {/* ── Footer note ─────────────────────────────────────────────────────── */}
      <footer className="border-t border-white/5 px-5 py-4 text-center text-xs text-white/20">
        Spectral-priority candidates only — not an agronomic diagnosis. Field verification required.
        &ensp;·&ensp;AgriSpectra-Q © 2026
      </footer>
    </div>
  )
}
