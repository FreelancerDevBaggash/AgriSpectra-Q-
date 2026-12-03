'use client'

import DualSensorUploadPanel from '@/components/DualSensorUploadPanel'

export default function SensorUploadPage() {
  return (
    <div className="min-h-screen bg-surface-50" style={{ paddingTop: 'var(--nav-height)' }}>

      {/* ── Page header ─────────────────────────────────────────────── */}
      <div className="border-b border-surface-200 bg-white">
        <div className="mx-auto max-w-screen-xl px-4 py-6 sm:px-6 lg:px-8">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="section-label mb-1">AgriSpectra-Q · Live Scene Analysis</p>
              <h1 className="text-2xl font-bold tracking-tight text-surface-900 sm:text-3xl">
                Hyperspectral Scene Upload
              </h1>
              <p className="mt-1 text-sm text-surface-500">
                EnMAP GeoTIFF · 224 bands · 30 m&ensp;—&ensp;Planet Tanager HDF5 · HDFEOS/HYP · 5.4 m
              </p>
            </div>
            <div className="mt-3 flex flex-wrap gap-2 sm:mt-0">
              {[
                { label: 'P95 Priority',  cls: 'badge bg-gold-400/10 text-gold-700 border border-gold-400/20'    },
                { label: 'P80 Monitor',   cls: 'badge badge-teal'                                                },
                { label: 'Live Engine',   cls: 'badge badge-live'                                                },
              ].map(tag => (
                <span key={tag.label} className={tag.cls}>{tag.label}</span>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ── Main workspace ──────────────────────────────────────────── */}
      <div className="mx-auto max-w-screen-xl px-4 py-6 sm:px-6 lg:px-8">
        <DualSensorUploadPanel />
      </div>

      {/* ── Footer note ─────────────────────────────────────────────── */}
      <footer className="border-t border-surface-200 bg-white px-4 py-4 text-center text-xs text-surface-400">
        Spectral-priority candidates only — not an agronomic diagnosis. Field verification required.
        &ensp;·&ensp;AgriSpectra-Q © 2026
      </footer>
    </div>
  )
}
