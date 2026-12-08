'use client'

import { Suspense } from 'react'
import { useSearchParams } from 'next/navigation'
import DualSensorUploadPanel from '@/components/DualSensorUploadPanel'

function SensorUploadContent() {
  const searchParams = useSearchParams()
  const runId = searchParams.get('run_id')
  const sensor = searchParams.get('sensor') as 'enmap' | 'planet_tanager' | null

  return (
    <div className="min-h-screen bg-surface-50" style={{ paddingTop: 'var(--nav-height)' }}>

      {/* ── Page header ─────────────────────────────────────────────── */}
      <div className="border-b border-surface-200 bg-white">
        <div className="mx-auto max-w-screen-xl px-4 py-6 sm:px-6 lg:px-8">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="section-label mb-1">AgriSpectra-Q · Live Scene Analysis</p>
              <h1 className="text-2xl font-bold tracking-tight text-surface-900 sm:text-3xl">
                {runId ? 'Analysis Results' : 'Hyperspectral Scene Upload'}
              </h1>
              <p className="mt-1 text-sm text-surface-500">
                {runId ? (
                  <span className="font-mono text-primary-600">{runId}</span>
                ) : (
                  'EnMAP GeoTIFF · 224 bands · 30 m—Planet Tanager HDF5 · HDFEOS/HYP · 5.4 m'
                )}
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
        <DualSensorUploadPanel initialRunId={runId} initialSensor={sensor} />
      </div>

      {/* ── Footer note ─────────────────────────────────────────────── */}
      <footer className="border-t border-surface-200 bg-white px-4 py-4 text-center text-xs text-surface-400">
        Spectral-priority candidates only — not an agronomic diagnosis. Field verification required.
        &ensp;·&ensp;AgriSpectra-Q © 2026
      </footer>
    </div>
  )
}

export default function SensorUploadPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-surface-50 flex items-center justify-center">
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin mx-auto mb-4" />
          <p className="text-surface-600 font-medium">Loading…</p>
        </div>
      </div>
    }>
      <SensorUploadContent />
    </Suspense>
  )
}
