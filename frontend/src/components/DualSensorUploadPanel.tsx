'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Download, FileImage,
  Layers, Loader2, Map as MapIcon, Satellite, Upload, X, Zap,
  Activity, Shield, Info, RotateCcw, FlaskConical, Eye, ArrowRight,
  LayoutGrid, Maximize2,
} from 'lucide-react'
import ZoneMap, { type MapZone } from '@/components/ZoneMap'
import {
  artifactHref, findArtifact, getExperiment, getGeoJson, uploadScene,
  type ExperimentStatus, type RunArtifact, type SensorId, type UploadProgress,
} from '@/lib/sensorRuns'

/* ─── Constants ─────────────────────────────────────────────────────────────── */
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024
const POLL_MS = 2200
const ACCEPT: Record<SensorId, string> = {
  enmap: '.tif,.tiff',
  planet_tanager: '.h5,.hdf5',
}

/* ─── Sensor definitions ─────────────────────────────────────────────────────── */
interface SensorDef {
  id: SensorId
  name: string
  shortName: string
  agency: string
  tagline: string
  resolution: string
  bands: string
  format: string
  extensions: string
  accentColor: string        // Tailwind text class
  accentBorder: string       // Tailwind border+bg class
  Icon: React.FC<{ className?: string }>
}

const SENSORS: SensorDef[] = [
  {
    id: 'enmap',
    name: 'EnMAP',
    shortName: 'EnMAP',
    agency: 'DLR / ESA',
    tagline: 'Earth Observing Hyperspectral Mission',
    resolution: '30 m GSD',
    bands: '224 spectral bands',
    format: 'GeoTIFF L2A · CRS required',
    extensions: '.tif / .tiff',
    accentColor: 'text-emerald-400',
    accentBorder: 'border-emerald-500/35 bg-emerald-500/8',
    Icon: ({ className }) => (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 2a10 10 0 1 0 0 20A10 10 0 0 0 12 2Z"/>
        <path strokeLinecap="round" strokeLinejoin="round" d="M2 12h20M12 2c-2.76 3.6-4.33 7.68-4.33 10S9.24 19.6 12 22c2.76-2.4 4.33-6.48 4.33-10S14.76 5.6 12 2Z"/>
      </svg>
    ),
  },
  {
    id: 'planet_tanager',
    name: 'Planet Tanager',
    shortName: 'Tanager',
    agency: 'Planet Labs',
    tagline: 'Commercial Hyperspectral Imaging',
    resolution: '5.4 m GSD',
    bands: '400+ spectral channels',
    format: 'HDF5 · HDFEOS/HYP structure',
    extensions: '.h5 / .hdf5',
    accentColor: 'text-violet-400',
    accentBorder: 'border-violet-500/35 bg-violet-500/8',
    Icon: ({ className }) => (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09Z"/>
        <path strokeLinecap="round" strokeLinejoin="round" d="M18.259 8.715 18 9.75l-.259-1.035a3.375 3.375 0 0 0-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 0 0 2.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 0 0 2.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 0 0-2.456 2.456Z"/>
      </svg>
    ),
  },
]

/* ─── Per-sensor run state ───────────────────────────────────────────────────── */
type RunStage = 'idle' | 'uploading' | 'processing' | 'done' | 'error'

interface SensorRunState {
  enabled:    boolean
  file:       File | null
  stage:      RunStage
  progress:   UploadProgress | null
  run:        ExperimentStatus | null
  geojson:    GeoJSON.FeatureCollection | null
  error:      string | null
  loadingGeo: boolean
}

const freshRunState = (): SensorRunState => ({
  enabled: false, file: null, stage: 'idle', progress: null,
  run: null, geojson: null, error: null, loadingGeo: false,
})

/* ─── HTTP error messages ────────────────────────────────────────────────────── */
function httpErrorMessage(status: number, sensor: SensorId | null): string {
  switch (status) {
    case 400: return sensor === 'enmap'
      ? 'Unsupported sensor or file format. EnMAP requires a GeoTIFF (.tif/.tiff) L2A scene with a valid CRS. Check the file and retry.'
      : 'Unsupported sensor or file format. Planet Tanager requires an HDF5 (.h5/.hdf5) HDFEOS/HYP scene. Check the file and retry.'
    case 413: return `File exceeds the server limit (max ${formatBytes(MAX_FILE_BYTES)}). Choose a smaller scene or tile the input before uploading.`
    case 415: return 'File extension does not match the selected sensor. Your sensor selection has been kept — choose a file with the correct extension and retry.'
    case 422: return 'File structure is invalid or incomplete: check the band count and CRS. Contact support with the Run ID if this persists.'
    case 404: return 'Run or file not found on the server. The run may have expired. Retry the upload or refresh the page.'
    case 500: return 'The analysis worker encountered an unexpected error. Note the Run ID and contact support if the issue persists.'
    default:  return `Server returned HTTP ${status}. Check your connection and retry.`
  }
}

/* ─── Helpers ───────────────────────────────────────────────────────────────── */
function formatBytes(b: number): string {
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function toMapZones(zones: ExperimentStatus['zones']): MapZone[] {
  return (zones ?? []).map((z, i) => ({
    zone_id:           String(z.zone_id ?? `zone-${i + 1}`),
    priority_rank:     Number(z.priority_rank ?? z.rank ?? i + 1),
    rank:              Number(z.rank ?? z.priority_rank ?? i + 1),
    priority_category: String(z.priority_category ?? 'HIGH PRIORITY'),
    mean_risk:         Number(z.mean_risk ?? 0),
    max_risk:          Number(z.max_risk ?? z.mean_risk ?? 0),
    pixel_count:       Number(z.pixel_count ?? 0),
    approx_area_m2:    Number(z.approx_area_m2 ?? 0),
    recommendation:    String(z.recommendation ?? 'Inspection candidate; underlying cause undetermined. Field verification required.'),
    centroid_lon:      Number(z.centroid_lon ?? 0),
    centroid_lat:      Number(z.centroid_lat ?? 0),
  }))
}

function priorityColor(cat: string): string {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'text-red-400'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'text-amber-400'
  return 'text-emerald-400'
}

function priorityBg(cat: string): string {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'bg-red-500/10 border-red-500/20'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'bg-amber-500/10 border-amber-500/20'
  return 'bg-emerald-500/10 border-emerald-500/20'
}

function priorityLabel(cat: string): string {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'INSPECT'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'MONITOR'
  return 'ABSTAIN'
}

function stageBadge(stage: RunStage, busy: boolean): { text: string; cls: string } {
  if (stage === 'done')       return { text: 'COMPLETE',   cls: 'bg-emerald-500/15 border-emerald-500/25 text-emerald-400' }
  if (stage === 'error')      return { text: 'FAILED',     cls: 'bg-red-500/15 border-red-500/25 text-red-400' }
  if (stage === 'uploading')  return { text: 'UPLOADING',  cls: 'bg-amber-500/15 border-amber-500/25 text-amber-400' }
  if (stage === 'processing') return { text: 'ANALYZING',  cls: 'bg-amber-500/15 border-amber-500/25 text-amber-400' }
  return { text: 'READY',   cls: 'bg-white/6 border-white/10 text-white/35' }
}

/* ─── Sub-components ─────────────────────────────────────────────────────────── */

function ArtifactRow({ artifact }: { artifact: RunArtifact }) {
  const ext = artifact.name.split('.').pop()?.toUpperCase() ?? ''
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-white/5 bg-white/3 px-3 py-2.5 hover:bg-white/5 transition-colors">
      <div className="flex items-center gap-2 min-w-0">
        <span className="shrink-0 rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-white/40">{ext}</span>
        <span className="truncate text-xs text-white/60">{artifact.name}</span>
        <span className="shrink-0 text-[11px] text-white/25">{formatBytes(artifact.size_bytes)}</span>
      </div>
      <a href={artifactHref(artifact)} download={artifact.name}
        className="shrink-0 inline-flex items-center gap-1 rounded bg-white/8 px-2.5 py-1 text-[11px] font-semibold text-white/60 hover:bg-white/14 hover:text-white transition-colors">
        <Download className="h-3 w-3" /> Download
      </a>
    </div>
  )
}

/* ─── Zone Detail Card ───────────────────────────────────────────────────────── */
function ZoneDetailCard({ zone, onClose }: { zone: MapZone & { threshold_type?: string }; onClose: () => void }) {
  const rank  = zone.rank ?? zone.priority_rank
  const areaHa = (zone.approx_area_m2 ?? 0) > 0 ? ((zone.approx_area_m2 ?? 0) / 10000).toFixed(2) : null

  return (
    <div className="rounded-xl border border-white/10 bg-[#10161d] text-sm">
      <div className="flex items-center justify-between gap-2 border-b border-white/6 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-bold text-white/80">{zone.zone_id}</span>
          {rank != null && <span className="rounded bg-white/8 px-1.5 py-0.5 text-[10px] font-semibold text-white/40">Rank #{rank}</span>}
        </div>
        <button type="button" onClick={onClose} aria-label="Close zone detail"
          className="flex h-6 w-6 items-center justify-center rounded text-white/35 hover:text-white/70 hover:bg-white/8 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="space-y-3 p-4">
        <div className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 ${priorityBg(zone.priority_category)}`}>
          <span className={`text-[10px] font-black tracking-wider ${priorityColor(zone.priority_category)}`}>{priorityLabel(zone.priority_category)}</span>
          <span className="text-[10px] text-white/40">{zone.priority_category}</span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-white/6 bg-white/3 p-2.5 text-center">
            <p className="text-[10px] text-white/35 mb-1">Mean risk</p>
            <p className="font-mono text-sm font-bold text-white/80">{zone.mean_risk.toFixed(3)}</p>
            <p className="text-[9px] text-white/25 mt-0.5">relative spectral score</p>
          </div>
          <div className="rounded-lg border border-white/6 bg-white/3 p-2.5 text-center">
            <p className="text-[10px] text-white/35 mb-1">Max risk</p>
            <p className="font-mono text-sm font-bold text-white/80">{zone.max_risk.toFixed(3)}</p>
            <p className="text-[9px] text-white/25 mt-0.5">relative spectral score</p>
          </div>
        </div>
        {(zone.pixel_count > 0 || areaHa) && (
          <div className="space-y-1.5">
            {zone.pixel_count > 0 && (
              <div className="flex justify-between text-xs">
                <span className="text-white/35">Pixel count</span>
                <span className="text-white/60">{zone.pixel_count.toLocaleString()} px</span>
              </div>
            )}
            {areaHa && (
              <div className="flex justify-between text-xs">
                <span className="text-white/35">Approx. area</span>
                <span className="text-white/60">{areaHa} ha</span>
              </div>
            )}
          </div>
        )}
        {zone.threshold_type && (
          <div className="flex justify-between text-xs">
            <span className="text-white/35">Threshold rule</span>
            <span className="text-white/60 font-mono text-[11px]">{zone.threshold_type}</span>
          </div>
        )}
        {(zone.centroid_lon !== 0 || zone.centroid_lat !== 0) && (
          <div className="flex justify-between text-xs">
            <span className="text-white/35">Centroid</span>
            <span className="font-mono text-[11px] text-white/50">{zone.centroid_lat?.toFixed(5)}, {zone.centroid_lon?.toFixed(5)}</span>
          </div>
        )}
        {zone.recommendation && (
          <div className="rounded-lg border border-amber-500/15 bg-amber-500/5 p-3">
            <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-amber-500/60">Recommendation</p>
            <p className="text-xs leading-5 text-amber-200/80">{zone.recommendation}</p>
          </div>
        )}
        <p className="text-[10px] text-white/20 italic leading-4">
          Relative spectral priority only. Underlying cause undetermined. Field verification required.
        </p>
      </div>
    </div>
  )
}

/* ─── Atlas Dialog ───────────────────────────────────────────────────────────── */
function AtlasDialog({ atlas, runId, sensor, onClose }: { atlas: RunArtifact; runId: string; sensor: SensorId; onClose: () => void }) {
  const dialogRef   = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const titleId     = `atlas-dialog-title-${runId}`

  useEffect(() => {
    closeBtnRef.current?.focus()
    const dialog = dialogRef.current
    if (!dialog) return
    const focusable = () =>
      Array.from(dialog.querySelectorAll<HTMLElement>('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])'))
        .filter(el => !el.hasAttribute('disabled'))
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return }
      if (e.key !== 'Tab') return
      const els = focusable()
      if (!els.length) return
      const first = els[0], last = els[els.length - 1]
      if (e.shiftKey) { if (document.activeElement === first) { e.preventDefault(); last.focus() } }
      else            { if (document.activeElement === last)  { e.preventDefault(); first.focus() } }
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 sm:p-8"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="relative flex max-h-[95dvh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0d1117] shadow-2xl">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-white/8 px-5 py-4">
          <div>
            <h2 id={titleId} className="text-base font-bold text-white">Spectral Atlas</h2>
            <p className="mt-0.5 text-xs text-white/40">Relative spectral priority visualisation · Run {runId}</p>
          </div>
          <button ref={closeBtnRef} type="button" onClick={onClose} aria-label="Close spectral atlas"
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/40 hover:bg-white/8 hover:text-white/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="shrink-0 flex items-start gap-2 border-b border-amber-500/12 bg-amber-500/5 px-5 py-3 text-xs text-amber-300/80">
          <Info className="mt-px h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>
            Relative spectral priority derived from scene statistics only — <strong>not an agronomic diagnosis.</strong>
            {sensor === 'planet_tanager' && <span className="ml-1 font-semibold">Proposed TRUST-inspired — new implementation, not original TRUST.</span>}
            {' '}Field verification required.
          </span>
        </div>
        <div className="flex flex-1 items-center justify-center overflow-auto bg-[#080b0f] p-4">
          <img src={artifactHref(atlas)}
            alt={`Spectral priority atlas for ${sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager'} run ${runId}. Relative spectral anomaly priority — not an agricultural diagnosis.`}
            className="max-h-full max-w-full rounded-xl object-contain" />
        </div>
        <div className="shrink-0 flex items-center justify-between gap-3 border-t border-white/8 px-5 py-4">
          <p className="text-[11px] text-white/25">Generated from run artifacts · source file not stored publicly</p>
          <div className="flex items-center gap-2">
            <a href={artifactHref(atlas)} download={atlas.name}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/60 hover:bg-white/10 hover:text-white/90 transition-colors">
              <Download className="h-3.5 w-3.5" /> Download
            </a>
            <button type="button" onClick={onClose}
              className="rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/60 hover:bg-white/10 hover:text-white/90 transition-colors">
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ─── Upload Progress Bar ────────────────────────────────────────────────────── */
function UploadProgressBar({ progress }: { progress: UploadProgress | null }) {
  return (
    <div className="space-y-1.5">
      {progress?.percent != null ? (
        <div className="h-1 overflow-hidden rounded-full bg-white/6" role="progressbar"
          aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-emerald-400 transition-[width] duration-300"
            style={{ width: `${progress.percent}%` }} />
        </div>
      ) : (
        <div className="h-1 overflow-hidden rounded-full bg-white/6" role="progressbar" aria-label="Uploading…">
          <div className="h-full w-1/3 animate-[slide_1.4s_ease-in-out_infinite] rounded-full bg-emerald-500/70" />
        </div>
      )}
      {progress && (
        <p className="text-[10px] text-white/30">
          {formatBytes(progress.bytesSent)}{progress.bytesTotal > 0 ? ` / ${formatBytes(progress.bytesTotal)}` : ''}
          {progress.percent != null ? ` · ${progress.percent}%` : ''}
        </p>
      )}
    </div>
  )
}

/* ─── Sensor Run Panel (one per sensor) ─────────────────────────────────────── */
interface SensorRunPanelProps {
  sensor:        SensorDef
  state:         SensorRunState
  onToggle:      () => void
  onFile:        (f: File | undefined) => void
  onAnalyze:     () => void
  onRetry:       () => void
  onCancel:      () => void
  onClearFile:   () => void
  onOpenAtlas:   () => void
  atlasBtnRef:   React.RefObject<HTMLButtonElement | null>
  busy:          boolean
}

function SensorRunPanel({
  sensor, state, onToggle, onFile, onAnalyze, onRetry, onCancel, onClearFile, onOpenAtlas, atlasBtnRef, busy: globalBusy,
}: SensorRunPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const { enabled, file, stage, progress, run, error } = state
  const busy = stage === 'uploading' || stage === 'processing'
  const badge = stageBadge(stage, busy)
  const atlas = run ? findArtifact(run, 'spectral_atlas.png') : undefined
  const canAnalyze = enabled && !!file && stage === 'idle' && !globalBusy

  return (
    <div className={`rounded-2xl border transition-all duration-300 overflow-hidden ${
      enabled
        ? `${sensor.accentBorder} shadow-lg`
        : 'border-white/8 bg-[#10161d] opacity-60 hover:opacity-80'
    }`}>

      {/* ── Sensor header / toggle ── */}
      <button type="button" onClick={onToggle}
        aria-pressed={enabled}
        aria-label={`${enabled ? 'Deselect' : 'Select'} ${sensor.name}`}
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500">

        {/* Sensor icon */}
        <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
          enabled ? `${sensor.accentBorder} ${sensor.accentColor}` : 'border-white/8 bg-white/4 text-white/30'
        }`}>
          <sensor.Icon className="h-5 w-5" />
        </div>

        {/* Name + agency */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className={`text-sm font-bold ${enabled ? 'text-white' : 'text-white/50'}`}>{sensor.name}</span>
            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}>{badge.text}</span>
          </div>
          <p className="text-[11px] text-white/35">{sensor.agency} · {sensor.resolution} · {sensor.bands}</p>
        </div>

        {/* Selection indicator */}
        <div className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-all ${
          enabled ? 'border-emerald-500/50 bg-emerald-500/20' : 'border-white/15 bg-white/5'
        }`}>
          {enabled && <Check className="h-3 w-3 text-emerald-400" />}
        </div>
      </button>

      {/* ── Expanded content when selected ── */}
      {enabled && (
        <div className="border-t border-white/8">

          {/* File format notice */}
          <div className="flex items-center gap-2 bg-white/3 px-4 py-2.5">
            <FlaskConical className={`h-3.5 w-3.5 shrink-0 ${sensor.accentColor}`} />
            <span className="text-[11px] text-white/50">{sensor.format}</span>
            <span className={`ml-auto font-mono text-[10px] font-semibold ${sensor.accentColor}`}>{sensor.extensions}</span>
          </div>

          {/* Drop zone */}
          <div className="p-4">
            <div
              role="region" aria-label={`File drop zone for ${sensor.name}`}
              onDragOver={e => { e.preventDefault(); }}
              onDrop={e => { e.preventDefault(); onFile(e.dataTransfer.files?.[0]) }}
              onClick={() => !busy && fileInputRef.current?.click()}
              className={`relative flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-5 transition-all duration-200 ${
                file
                  ? `border-${sensor.id === 'enmap' ? 'emerald' : 'violet'}-500/30 bg-${sensor.id === 'enmap' ? 'emerald' : 'violet'}-500/5`
                  : 'border-white/10 bg-white/3 hover:border-white/20 hover:bg-white/5'
              } ${busy ? 'pointer-events-none opacity-60' : ''}`}>

              <input ref={fileInputRef} id={`file-input-${sensor.id}`} type="file" className="sr-only"
                accept={ACCEPT[sensor.id]} disabled={busy}
                onChange={e => onFile(e.target.files?.[0])} />

              {file ? (
                <>
                  <div className={`flex h-9 w-9 items-center justify-center rounded-xl ${
                    sensor.id === 'enmap' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-violet-500/15 text-violet-400'
                  }`}>
                    <Satellite className="h-4.5 w-4.5" aria-hidden="true" />
                  </div>
                  <div className="text-center">
                    <p className="max-w-[200px] truncate text-sm font-semibold text-white/90">{file.name}</p>
                    <p className="text-xs text-white/40">{formatBytes(file.size)}</p>
                    <p className="mt-0.5 text-[10px] text-white/20 italic">Client format check only — server is final authority</p>
                  </div>
                  {!busy && (
                    <div className="flex gap-2">
                      <button type="button" onClick={e => { e.stopPropagation(); onClearFile() }}
                        className="rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/50 hover:text-red-300 hover:bg-red-500/8 hover:border-red-500/15 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                        Remove
                      </button>
                      <button type="button" onClick={e => { e.stopPropagation(); fileInputRef.current?.click() }}
                        className="rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/50 hover:text-white/80 hover:bg-white/8 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                        Replace
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/5 text-white/30">
                    <Upload className="h-4.5 w-4.5" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-medium text-white/40">Drop {sensor.shortName} file here</p>
                  <p className="text-xs text-white/25">{sensor.extensions} · up to {formatBytes(MAX_FILE_BYTES)}</p>
                  <span className="mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/40">
                    Browse files
                  </span>
                </>
              )}
            </div>

            {/* Error banner */}
            {error && stage !== 'done' && (
              <div role="alert" aria-live="polite"
                className="mt-3 flex items-start gap-2 rounded-xl border border-red-500/20 bg-red-500/8 p-3 text-xs text-red-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            {/* Upload progress */}
            {stage === 'uploading' && (
              <div className="mt-3 rounded-xl border border-white/8 bg-white/3 p-3" aria-live="polite">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-white/60">Transferring…</span>
                  <button type="button" onClick={onCancel}
                    className="text-[11px] text-white/35 underline hover:text-red-300 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                    Cancel
                  </button>
                </div>
                <UploadProgressBar progress={progress} />
              </div>
            )}

            {/* Processing status */}
            {stage === 'processing' && run && (
              <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-500/15 bg-amber-500/5 p-3"
                role="status" aria-live="polite">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-amber-400" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-amber-200">{run.phase ?? 'Analyzing scene…'}</p>
                  <p className="font-mono text-[10px] text-amber-500/60 truncate">{run.run_id}</p>
                </div>
              </div>
            )}

            {/* Done summary + atlas button */}
            {stage === 'done' && run && (
              <div className="mt-3 rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-3 space-y-2"
                role="status" aria-live="polite">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <div className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                    <span className="text-xs font-bold text-emerald-300">Analysis Complete</span>
                  </div>
                  <span className="font-mono text-[10px] text-emerald-500/50 truncate max-w-[120px]">{run.run_id}</span>
                </div>
                <div className="flex gap-2 text-[11px] text-emerald-400/70">
                  <span className="font-semibold">{(run.zones?.length ?? 0)} inspection candidates</span>
                  {run.scene_id && <span className="text-emerald-500/40">· {run.scene_id}</span>}
                </div>
                {/* Planet Tanager disclaimer — always visible */}
                {run.sensor === 'planet_tanager' && (
                  <p className="text-[10px] text-violet-300/70 font-semibold">
                    Proposed TRUST-inspired — new implementation, not original TRUST
                  </p>
                )}
                {/* Open Spectral Atlas — only when artifact exists in manifest */}
                {atlas && (
                  <button ref={atlasBtnRef as React.RefObject<HTMLButtonElement>} type="button" onClick={onOpenAtlas}
                    className={`flex w-full items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                      sensor.id === 'enmap'
                        ? 'border-emerald-500/25 bg-emerald-500/8 text-emerald-300 hover:bg-emerald-500/15'
                        : 'border-violet-500/25 bg-violet-500/8 text-violet-300 hover:bg-violet-500/15'
                    }`}>
                    <FileImage className="h-3.5 w-3.5" aria-hidden="true" />
                    Open Spectral Atlas
                  </button>
                )}
              </div>
            )}

            {/* Action button */}
            <div className="mt-3">
              {stage === 'error' ? (
                <button type="button" onClick={onRetry}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-red-500/25 bg-red-500/10 py-2.5 text-sm font-bold text-red-300 hover:bg-red-500/18 hover:text-red-200 active:scale-[.98] transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                  <RotateCcw className="h-4 w-4" /> Retry
                </button>
              ) : stage !== 'done' ? (
                <button type="button" onClick={onAnalyze}
                  disabled={!canAnalyze}
                  aria-label={busy ? `Analyzing ${sensor.name}…` : `Analyze ${sensor.name} scene`}
                  className={`flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-bold shadow-lg transition-all active:scale-[.98] focus:outline-none focus-visible:ring-2 ${
                    sensor.id === 'enmap'
                      ? 'bg-emerald-600 text-white hover:bg-emerald-500 shadow-emerald-900/40 focus-visible:ring-emerald-400 disabled:bg-white/8 disabled:text-white/25 disabled:shadow-none'
                      : 'bg-violet-600 text-white hover:bg-violet-500 shadow-violet-900/40 focus-visible:ring-violet-400 disabled:bg-white/8 disabled:text-white/25 disabled:shadow-none'
                  } disabled:cursor-not-allowed`}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
                  {stage === 'uploading' ? 'Uploading…' : stage === 'processing' ? 'Analyzing…' : `Analyze ${sensor.shortName}`}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ─── Results Panel (map + zones + files) for a single sensor run ───────────── */
interface ResultsPanelProps {
  sensor:          SensorDef
  state:           SensorRunState
  externalZoneId:  string | null
  activeZone:      MapZone | null
  activeTab:       'zones' | 'files' | 'provenance'
  onTabChange:     (t: 'zones' | 'files' | 'provenance') => void
  onZoneSelect:    (z: MapZone | null) => void
  onExternalZone:  (id: string | null) => void
  onActiveZone:    (z: MapZone | null) => void
  zoneRowRefs:     React.MutableRefObject<Map<string, HTMLButtonElement>>
}

function ResultsPanel({
  sensor, state, externalZoneId, activeZone, activeTab,
  onTabChange, onZoneSelect, onExternalZone, onActiveZone, zoneRowRefs,
}: ResultsPanelProps) {
  const { run, geojson, loadingGeo } = state
  if (!run) return null

  const mapZones    = useMemo(() => toMapZones(run.zones), [run.zones])
  const zonesGeoJson = findArtifact(run, 'zones.geojson')
  const zonesCsv    = findArtifact(run, 'zones.csv')

  return (
    <div className="flex flex-1 flex-col" style={{ minHeight: 0 }}>

      {/* Results header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/6 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${sensor.accentBorder} ${sensor.accentColor}`}>
            <sensor.Icon className="h-3 w-3" />
            {sensor.name}
          </span>
          <span className="font-mono text-xs text-white/35">{run.run_id}</span>
          {run.scene_id && <><span className="text-white/15">·</span><span className="text-xs text-white/40">{run.scene_id}</span></>}
          <span className="text-white/15">·</span>
          <span className={`text-xs font-semibold ${sensor.accentColor}`}>
            {(run.zones?.length ?? 0)} inspection {(run.zones?.length ?? 0) === 1 ? 'candidate' : 'candidates'}
          </span>
        </div>
      </div>

      {/* Science disclaimer */}
      <div className="flex items-start gap-2 border-b border-amber-500/12 bg-amber-500/5 px-4 py-2.5 text-xs text-amber-300/80" aria-live="polite">
        <Info className="mt-px h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span>
          Relative spectral priority candidates — not an agricultural diagnosis. Field verification required.
          {run.sensor === 'planet_tanager' && (
            <strong className="ml-1">Proposed TRUST-inspired — new implementation, not original TRUST.</strong>
          )}
        </span>
      </div>

      {/* Map + zones side panel */}
      <div className="relative flex flex-1 flex-col lg:flex-row" style={{ minHeight: 0 }}>

        {/* Map */}
        <div className="relative flex-1" style={{ minHeight: '420px' }}>
          {loadingGeo ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-white/40" role="status" aria-live="polite">
              <Loader2 className="h-4 w-4 animate-spin" />Loading zone geometry…
            </div>
          ) : geojson ? (
            <ZoneMap
              geojson={geojson}
              zones={mapZones}
              runId={run.run_id}
              scene={run.scene_id ?? run.run_id}
              height={520}
              externalSelectedId={externalZoneId}
              onZoneSelect={(zone) => {
                onActiveZone(zone)
                if (zone) {
                  onExternalZone(zone.zone_id)
                  onTabChange('zones')
                  requestAnimationFrame(() => {
                    zoneRowRefs.current.get(zone.zone_id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
                  })
                }
              }}
            />
          ) : !zonesGeoJson ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-center p-8">
              <MapIcon className="h-8 w-8 text-white/15" />
              <p className="text-sm text-white/30">Zone geometry layer is unavailable for this run.</p>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-center p-8">
              <MapIcon className="h-8 w-8 text-white/15" />
              <p className="text-sm text-white/30">No zone geometry available for this run.</p>
            </div>
          )}
        </div>

        {/* Right data panel */}
        <aside className="flex w-full flex-col border-t border-white/6 bg-[#10161d] lg:w-72 lg:border-l lg:border-t-0" style={{ minHeight: 0 }}>
          <div className="flex border-b border-white/6" role="tablist" aria-label="Results sections">
            {(['zones', 'files', 'provenance'] as const).map(tab => (
              <button key={tab} type="button" onClick={() => onTabChange(tab)}
                role="tab" aria-selected={activeTab === tab} id={`tab-${sensor.id}-${tab}`}
                className={`flex-1 px-3 py-2.5 text-xs font-semibold capitalize transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500 ${
                  activeTab === tab
                    ? `border-b-2 ${sensor.id === 'enmap' ? 'border-emerald-500 text-emerald-400' : 'border-violet-500 text-violet-400'}`
                    : 'text-white/35 hover:text-white/60'
                }`}>
                {tab}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-auto p-4" style={{ minHeight: 0 }}
            role="tabpanel" aria-labelledby={`tab-${sensor.id}-${activeTab}`}>

            {/* Zones tab */}
            {activeTab === 'zones' && (
              <div className="space-y-2">
                {(run.zones?.length ?? 0) === 0 ? (
                  <div className="rounded-xl border border-white/6 bg-white/3 p-5 text-center">
                    <p className="text-sm text-white/40 font-medium">No inspection candidates</p>
                    <p className="mt-1.5 text-xs text-white/25 leading-5">
                      No zones exceeded the priority threshold. This does not confirm absence of issues — field verification is still recommended.
                    </p>
                  </div>
                ) : (
                  <>
                    <p className="mb-3 text-[11px] text-white/30">Ranked by spectral-anomaly score · P95 threshold</p>
                    {mapZones.slice(0, 50).map((zone, i) => (
                      <button key={zone.zone_id} type="button"
                        ref={el => { if (el) zoneRowRefs.current.set(zone.zone_id, el); else zoneRowRefs.current.delete(zone.zone_id) }}
                        onClick={() => {
                          const toggling = activeZone?.zone_id === zone.zone_id
                          onActiveZone(toggling ? null : zone)
                          onExternalZone(toggling ? null : zone.zone_id)
                        }}
                        aria-pressed={activeZone?.zone_id === zone.zone_id}
                        aria-label={`Zone ${zone.zone_id}, ${priorityLabel(zone.priority_category)}, rank ${zone.rank ?? i + 1}`}
                        className={`w-full rounded-xl border p-3 text-left transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                          activeZone?.zone_id === zone.zone_id
                            ? `${priorityBg(zone.priority_category)} ring-1 ring-inset ring-white/15`
                            : `${priorityBg(zone.priority_category)} hover:brightness-110`
                        }`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-bold text-white/80">{zone.zone_id}</span>
                          <span className={`text-[10px] font-black tracking-wide ${priorityColor(zone.priority_category)}`}>
                            {priorityLabel(zone.priority_category)}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-white/40">
                          <span>#{zone.rank ?? i + 1}</span>
                          <span>{Number(zone.pixel_count).toLocaleString()} px</span>
                          {(zone.approx_area_m2 ?? 0) > 0 && <span>{((zone.approx_area_m2 ?? 0) / 10000).toFixed(1)} ha</span>}
                        </div>
                        <div className="mt-1.5 flex items-center gap-2">
                          <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/6" aria-hidden="true">
                            <div className="h-full rounded-full bg-red-400/60" style={{ width: `${Math.min(100, zone.mean_risk * 25)}%` }} />
                          </div>
                          <span className="text-[10px] text-white/30">{zone.mean_risk.toFixed(2)}</span>
                        </div>
                      </button>
                    ))}
                    {activeZone && (
                      <div className="mt-2">
                        <ZoneDetailCard zone={activeZone} onClose={() => onActiveZone(null)} />
                      </div>
                    )}
                    {(run.zones?.length ?? 0) > 50 && (
                      <p className="pt-1 text-center text-xs text-white/25">+{(run.zones?.length ?? 0) - 50} more in the CSV download</p>
                    )}
                    {zonesCsv && (
                      <a href={artifactHref(zonesCsv)} download={zonesCsv.name}
                        className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-white/8 bg-white/4 py-2.5 text-xs font-semibold text-white/50 hover:bg-white/7 hover:text-white/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                        <Download className="h-3.5 w-3.5" /> Download CSV
                      </a>
                    )}
                    {zonesGeoJson && (
                      <a href={artifactHref(zonesGeoJson)} download={zonesGeoJson.name}
                        className="flex w-full items-center justify-center gap-2 rounded-lg border border-white/8 bg-white/4 py-2.5 text-xs font-semibold text-white/50 hover:bg-white/7 hover:text-white/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                        <Download className="h-3.5 w-3.5" /> Download GeoJSON
                      </a>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Files tab */}
            {activeTab === 'files' && (
              <div className="space-y-1.5">
                <p className="mb-3 text-[11px] text-white/30">Only files listed in the run manifest are available. Source file is never retained.</p>
                {(run.artifacts ?? []).length === 0
                  ? <p className="text-sm text-white/30">No downloadable artifacts for this run.</p>
                  : (run.artifacts ?? []).map(a => <ArtifactRow key={a.relative_path} artifact={a} />)
                }
              </div>
            )}

            {/* Provenance tab */}
            {activeTab === 'provenance' && (
              <div className="space-y-3">
                {[
                  { label: 'Run ID',   value: run.run_id,                            mono: true },
                  { label: 'Sensor',   value: run.sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager' },
                  run.scene_id   && { label: 'Scene',   value: run.scene_id },
                  run.created_at && { label: 'Created', value: run.created_at },
                  run.updated_at && { label: 'Updated', value: run.updated_at },
                ].filter(Boolean).map((item, i) => {
                  const { label, value, mono } = item as { label: string; value: string; mono?: boolean }
                  return (
                    <div key={i} className="flex flex-col gap-0.5">
                      <span className="text-[10px] font-bold uppercase tracking-widest text-white/25">{label}</span>
                      <span className={`text-xs ${mono ? 'font-mono' : ''} text-white/60 break-all`}>{value}</span>
                    </div>
                  )
                })}
                {run.sensor === 'planet_tanager' && (
                  <div className="rounded-lg border border-violet-500/20 bg-violet-500/8 p-3 text-xs text-violet-300/80">
                    <span className="font-bold">Method note: </span>
                    Proposed TRUST-inspired — new independent implementation. Not the original TRUST program and not an accreditation.
                  </div>
                )}
                {(run.warnings?.length ?? 0) > 0 && (
                  <div>
                    <p className="mb-1.5 text-[11px] font-bold uppercase tracking-widest text-white/30">Warnings</p>
                    <ul className="space-y-1">
                      {run.warnings!.map(w => (
                        <li key={w} className="flex items-start gap-1.5 text-xs text-amber-400/70">
                          <span className="mt-0.5 shrink-0 text-amber-500">·</span>{w}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {run.provenance && (
                  <details className="rounded-lg border border-white/6 bg-white/3 p-3 text-xs">
                    <summary className="cursor-pointer font-semibold text-white/40 hover:text-white/70">Raw provenance JSON</summary>
                    <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all text-[10px] text-white/30">
                      {JSON.stringify(run.provenance, null, 2)}
                    </pre>
                  </details>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}

/* ─── Main Component ─────────────────────────────────────────────────────────── */
export default function DualSensorUploadPanel() {

  /* ── Per-sensor run state ── */
  const [enmapState,   setEnmapState]   = useState<SensorRunState>(freshRunState())
  const [tanagerState, setTanagerState] = useState<SensorRunState>(freshRunState())

  /* ── UI state ── */
  const [atlasOpen,    setAtlasOpen]    = useState<SensorId | null>(null)
  const [viewMode,     setViewMode]     = useState<'single' | 'compare'>('single')
  const [activeSensor, setActiveSensor] = useState<SensorId>('enmap')

  /* ── Per-sensor zone selection (bidirectional map ↔ row) ── */
  const [enmapZoneId,    setEnmapZoneId]    = useState<string | null>(null)
  const [enmapZone,      setEnmapZone]      = useState<MapZone | null>(null)
  const [enmapTab,       setEnmapTab]       = useState<'zones'|'files'|'provenance'>('zones')
  const [tanagerZoneId,  setTanagerZoneId]  = useState<string | null>(null)
  const [tanagerZone,    setTanagerZone]    = useState<MapZone | null>(null)
  const [tanagerTab,     setTanagerTab]     = useState<'zones'|'files'|'provenance'>('zones')

  const enmapAtlasBtnRef   = useRef<HTMLButtonElement>(null)
  const tanagerAtlasBtnRef = useRef<HTMLButtonElement>(null)
  const enmapUploadRef     = useRef<ReturnType<typeof uploadScene> | null>(null)
  const tanagerUploadRef   = useRef<ReturnType<typeof uploadScene> | null>(null)
  const enmapRowRefs       = useRef(new Map<string, HTMLButtonElement>())
  const tanagerRowRefs     = useRef(new Map<string, HTMLButtonElement>())
  const enmapFileRef       = useRef<HTMLInputElement>(null)
  const tanagerFileRef     = useRef<HTMLInputElement>(null)

  const enmapSensor   = SENSORS.find(s => s.id === 'enmap')!
  const tanagerSensor = SENSORS.find(s => s.id === 'planet_tanager')!

  const enmapDone   = enmapState.stage === 'done'
  const tanagerDone = tanagerState.stage === 'done'
  const bothDone    = enmapDone && tanagerDone
  const anyDone     = enmapDone || tanagerDone

  /* ── Sensor state mutators ── */
  const patchEnmap   = useCallback((p: Partial<SensorRunState>) => setEnmapState(s => ({ ...s, ...p })), [])
  const patchTanager = useCallback((p: Partial<SensorRunState>) => setTanagerState(s => ({ ...s, ...p })), [])

  /* ── File acceptance ── */
  function acceptFile(sensorId: SensorId, candidate?: File) {
    const patch = sensorId === 'enmap' ? patchEnmap : patchTanager
    const accept = ACCEPT[sensorId]
    if (!candidate) return
    patch({ error: null, run: null, geojson: null, progress: null, stage: 'idle' })
    const ok = accept.split(',').some(ext => candidate.name.toLowerCase().endsWith(ext.trim()))
    if (!ok) {
      patch({ file: null, error: sensorId === 'enmap'
        ? 'Select a GeoTIFF (.tif/.tiff) for EnMAP. Sensor selection kept.'
        : 'Select an HDF5 (.h5/.hdf5) for Planet Tanager. Sensor selection kept.' })
      return
    }
    if (candidate.size === 0) { patch({ file: null, error: 'File is empty — select a valid scene file.' }); return }
    if (candidate.size > MAX_FILE_BYTES) {
      patch({ file: null, error: `File exceeds the ${formatBytes(MAX_FILE_BYTES)} upload limit.` })
      return
    }
    patch({ file: candidate })
  }

  /* ── Upload + poll for one sensor ── */
  async function runUpload(sensorId: SensorId) {
    const state = sensorId === 'enmap' ? enmapState : tanagerState
    const patch = sensorId === 'enmap' ? patchEnmap : patchTanager
    const uploadRefRef = sensorId === 'enmap' ? enmapUploadRef : tanagerUploadRef
    if (!state.file || state.stage === 'uploading' || state.stage === 'processing') return

    patch({ error: null, run: null, geojson: null, stage: 'uploading' })
    const handle = uploadScene(sensorId, state.file, prog => patch({ progress: prog }))
    uploadRefRef.current = handle

    try {
      const accepted = await handle.promise
      patch({ stage: 'processing', progress: null })
      const first = await getExperiment(accepted.run_id)
      patch({ run: first })
      if (first.status === 'completed') patch({ stage: 'done' })
      else if (first.status === 'failed') patch({ stage: 'error', error: first.error ?? 'Processing failed.' })
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        patch({ stage: 'idle', error: 'Upload cancelled. You may retry.' })
      } else {
        const msg = cause instanceof Error ? cause.message : ''
        const codeMatch = msg.match(/HTTP (\d{3})/)
        const code = codeMatch ? parseInt(codeMatch[1], 10) : null
        patch({ stage: 'error', error: code ? httpErrorMessage(code, sensorId) : (msg || 'An unexpected error occurred.') })
      }
    } finally {
      uploadRefRef.current = null
    }
  }

  /* ── Poll for completion ── */
  function usePoll(state: SensorRunState, patch: (p: Partial<SensorRunState>) => void) {
    useEffect(() => {
      if (!state.run?.run_id || state.run.status === 'completed' || state.run.status === 'failed') return
      let active = true
      const poll = async () => {
        while (active) {
          await new Promise(r => setTimeout(r, POLL_MS))
          if (!active) return
          try {
            const latest = await getExperiment(state.run!.run_id)
            if (!active) return
            patch({ run: latest })
            if (latest.status === 'completed') { patch({ stage: 'done' }); return }
            if (latest.status === 'failed') { patch({ stage: 'error', error: latest.error ?? 'Failed.' }); return }
          } catch { /* retry */ }
        }
      }
      void poll()
      return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.run?.run_id, state.run?.status])
  }
  usePoll(enmapState, patchEnmap)
  usePoll(tanagerState, patchTanager)

  /* ── Load GeoJSON when complete ── */
  function useGeoLoad(state: SensorRunState, patch: (p: Partial<SensorRunState>) => void) {
    useEffect(() => {
      const zonesGeoJson = state.run ? findArtifact(state.run, 'zones.geojson') : undefined
      if (!state.run || state.run.status !== 'completed' || !zonesGeoJson) { patch({ geojson: null }); return }
      let active = true
      patch({ loadingGeo: true })
      getGeoJson(state.run.run_id, zonesGeoJson)
        .then(v => { if (active) patch({ geojson: v }) })
        .catch(e => { if (active) patch({ error: e instanceof Error ? e.message : 'Failed to load zone geometry.' }) })
        .finally(() => { if (active) patch({ loadingGeo: false }) })
      return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.run?.run_id, state.run?.status])
  }
  useGeoLoad(enmapState, patchEnmap)
  useGeoLoad(tanagerState, patchTanager)

  /* ── Atlas open/close ── */
  const closeAtlas = useCallback(() => {
    const wasEnmap = atlasOpen === 'enmap'
    setAtlasOpen(null)
    requestAnimationFrame(() => {
      if (wasEnmap) enmapAtlasBtnRef.current?.focus()
      else tanagerAtlasBtnRef.current?.focus()
    })
  }, [atlasOpen])

  /* ── Auto-switch to compare mode when both done ── */
  useEffect(() => {
    if (bothDone) setViewMode('compare')
  }, [bothDone])

  /* ── Auto-switch active sensor when a run completes ── */
  useEffect(() => {
    if (enmapDone && !tanagerDone) setActiveSensor('enmap')
    else if (tanagerDone && !enmapDone) setActiveSensor('planet_tanager')
  }, [enmapDone, tanagerDone])

  /* ── Determine display state ── */
  const enmapAtlas   = enmapState.run   ? findArtifact(enmapState.run,   'spectral_atlas.png') : undefined
  const tanagerAtlas = tanagerState.run ? findArtifact(tanagerState.run, 'spectral_atlas.png') : undefined

  const noSelection = !enmapState.enabled && !tanagerState.enabled

  /* ─────────────────────────────────────────────────────────────── */
  return (
    <>
      {/* ══════════════════════ MAIN LAYOUT ══════════════════════════════ */}
      <div className="flex flex-col overflow-hidden rounded-2xl border border-white/8 bg-[#0d1117] shadow-2xl"
        style={{ minHeight: '88vh' }}>

        {/* ═══ TOP BAR ════════════════════════════════════════════════════ */}
        <div className="flex items-center justify-between gap-3 border-b border-white/6 bg-[#0d1117]/95 px-5 py-3">
          <div className="flex items-center gap-3">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-500/15">
              <Zap className="h-3.5 w-3.5 text-emerald-400" />
            </span>
            <span className="text-sm font-semibold tracking-wide text-white/90">AgriSpectra-Q</span>
            <span className="hidden text-white/20 sm:block">·</span>
            <span className="hidden text-xs text-white/40 sm:block">Dual-Sensor Hyperspectral Analysis</span>
          </div>

          <div className="flex items-center gap-2">
            {/* View mode toggle — only when both done */}
            {bothDone && (
              <div className="flex rounded-lg border border-white/8 bg-white/4 p-0.5">
                <button type="button" onClick={() => setViewMode('single')}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    viewMode === 'single' ? 'bg-emerald-500/20 text-emerald-400' : 'text-white/40 hover:text-white/70'
                  }`}>
                  <Eye className="h-3 w-3" /> Single
                </button>
                <button type="button" onClick={() => setViewMode('compare')}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    viewMode === 'compare' ? 'bg-emerald-500/20 text-emerald-400' : 'text-white/40 hover:text-white/70'
                  }`}>
                  <LayoutGrid className="h-3 w-3" /> Compare
                </button>
              </div>
            )}

            {/* Status badges */}
            {enmapState.stage === 'done' && (
              <span className="hidden sm:flex items-center gap-1.5 rounded-full bg-emerald-500/12 border border-emerald-500/20 px-2.5 py-1 text-[11px] font-bold text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" /> EnMAP
              </span>
            )}
            {tanagerState.stage === 'done' && (
              <span className="hidden sm:flex items-center gap-1.5 rounded-full bg-violet-500/12 border border-violet-500/20 px-2.5 py-1 text-[11px] font-bold text-violet-400">
                <span className="h-1.5 w-1.5 rounded-full bg-violet-400 animate-pulse" /> Tanager
              </span>
            )}
            {(enmapState.stage === 'uploading' || enmapState.stage === 'processing' ||
              tanagerState.stage === 'uploading' || tanagerState.stage === 'processing') && (
              <span className="flex items-center gap-1.5 rounded-full bg-amber-500/12 border border-amber-500/20 px-2.5 py-1 text-[11px] font-bold text-amber-400">
                <Loader2 className="h-3 w-3 animate-spin" /> Processing
              </span>
            )}
          </div>
        </div>

        {/* ═══ BODY ═══════════════════════════════════════════════════════ */}
        <div className="flex flex-1 flex-col lg:flex-row" style={{ minHeight: 0 }}>

          {/* ── LEFT CONTROL PANEL ──────────────────────────────────────── */}
          <aside className="flex w-full flex-col border-b border-white/6 bg-[#10161d] lg:w-80 lg:shrink-0 lg:border-b-0 lg:border-r lg:overflow-y-auto">

            {/* ── Step indicator ── */}
            <div className="border-b border-white/6 px-5 py-4">
              <div className="flex items-center gap-0">
                {[
                  { n: 1, label: 'Select & Upload', done: enmapState.enabled || tanagerState.enabled },
                  { n: 2, label: 'Analyze',         done: anyDone },
                  { n: 3, label: 'View Results',    done: anyDone },
                ].map((step, i, arr) => (
                  <div key={step.n} className="flex items-center gap-0 flex-1">
                    <div className="flex flex-col items-center gap-1">
                      <div className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold border transition-all ${
                        step.done
                          ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-400'
                          : 'border-white/15 bg-white/5 text-white/30'
                      }`}>
                        {step.done ? <Check className="h-3.5 w-3.5" /> : step.n}
                      </div>
                      <span className={`text-[9px] font-semibold uppercase tracking-wide text-center whitespace-nowrap ${
                        step.done ? 'text-emerald-400/70' : 'text-white/25'
                      }`}>{step.label}</span>
                    </div>
                    {i < arr.length - 1 && (
                      <div className={`mx-1 flex-1 h-px transition-all ${step.done ? 'bg-emerald-500/30' : 'bg-white/8'}`} />
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* ── Sensor selection section ── */}
            <div className="p-4">
              <div className="mb-3 flex items-center justify-between">
                <p className="text-[11px] font-bold uppercase tracking-widest text-white/30">Select Sensors</p>
                <span className="text-[10px] text-white/20">Select one or both</span>
              </div>

              <div className="space-y-3">
                {/* EnMAP panel */}
                <SensorRunPanel
                  sensor={enmapSensor}
                  state={enmapState}
                  onToggle={() => {
                    if (enmapState.enabled) {
                      patchEnmap({ enabled: false, file: null, stage: 'idle', error: null, run: null, geojson: null, progress: null })
                      setEnmapZoneId(null); setEnmapZone(null)
                    } else {
                      patchEnmap({ enabled: true, error: null })
                    }
                  }}
                  onFile={f => acceptFile('enmap', f)}
                  onAnalyze={() => runUpload('enmap')}
                  onRetry={() => {
                    patchEnmap({ stage: 'idle', error: null, run: null, geojson: null, progress: null })
                    setEnmapZoneId(null); setEnmapZone(null)
                  }}
                  onCancel={() => enmapUploadRef.current?.abort()}
                  onClearFile={() => patchEnmap({ file: null, error: null })}
                  onOpenAtlas={() => setAtlasOpen('enmap')}
                  atlasBtnRef={enmapAtlasBtnRef}
                  busy={tanagerState.stage === 'uploading' || tanagerState.stage === 'processing'}
                />

                {/* Visual connector */}
                <div className="flex items-center gap-3 py-1 px-2">
                  <div className="flex-1 h-px bg-white/6" />
                  <span className="text-[10px] font-bold text-white/20 uppercase tracking-widest">+</span>
                  <div className="flex-1 h-px bg-white/6" />
                </div>

                {/* Planet Tanager panel */}
                <SensorRunPanel
                  sensor={tanagerSensor}
                  state={tanagerState}
                  onToggle={() => {
                    if (tanagerState.enabled) {
                      patchTanager({ enabled: false, file: null, stage: 'idle', error: null, run: null, geojson: null, progress: null })
                      setTanagerZoneId(null); setTanagerZone(null)
                    } else {
                      patchTanager({ enabled: true, error: null })
                    }
                  }}
                  onFile={f => acceptFile('planet_tanager', f)}
                  onAnalyze={() => runUpload('planet_tanager')}
                  onRetry={() => {
                    patchTanager({ stage: 'idle', error: null, run: null, geojson: null, progress: null })
                    setTanagerZoneId(null); setTanagerZone(null)
                  }}
                  onCancel={() => tanagerUploadRef.current?.abort()}
                  onClearFile={() => patchTanager({ file: null, error: null })}
                  onOpenAtlas={() => setAtlasOpen('planet_tanager')}
                  atlasBtnRef={tanagerAtlasBtnRef}
                  busy={enmapState.stage === 'uploading' || enmapState.stage === 'processing'}
                />
              </div>
            </div>

            {/* ── Bottom info ── */}
            <div className="mt-auto border-t border-white/6 px-5 py-4 space-y-2">
              {noSelection && (
                <div className="rounded-xl border border-white/6 bg-white/3 p-4 text-center">
                  <p className="text-xs text-white/35 leading-5">
                    Select one or both sensors above, upload a scene file for each, then click <strong className="text-white/50">Analyze</strong>.
                    Results appear on the map when processing completes.
                  </p>
                </div>
              )}
              <p className="text-center text-[10px] leading-5 text-white/20">
                Source files are not stored publicly. Derived outputs only are retained.
              </p>
            </div>
          </aside>

          {/* ── RIGHT RESULTS AREA ──────────────────────────────────────── */}
          <main className="flex flex-1 flex-col bg-[#0d1117]" style={{ minHeight: 0 }}>

            {/* ── No selection / idle state ── */}
            {!anyDone && !enmapState.enabled && !tanagerState.enabled && (
              <div className="flex flex-1 flex-col items-center justify-center gap-8 p-8">
                <div className="relative">
                  <div className="flex h-20 w-20 items-center justify-center rounded-2xl bg-white/4 text-white/15">
                    <Satellite className="h-10 w-10" aria-hidden="true" />
                  </div>
                  <div className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-400">
                    <Zap className="h-4 w-4" />
                  </div>
                </div>
                <div className="max-w-md text-center space-y-3">
                  <h2 className="text-lg font-bold text-white/70">Dual-Sensor Hyperspectral Analysis</h2>
                  <p className="text-sm text-white/30 leading-6">
                    Select one or both sensors in the left panel, upload a scene file, and click Analyze.
                    Inspection-priority zones appear on the interactive map when processing completes.
                  </p>
                  <div className="flex flex-wrap justify-center gap-2 pt-2">
                    {['EnMAP 224-band GeoTIFF', 'Planet Tanager HDF5', 'P95 Spectral Priority', 'GeoJSON Zones', 'Spectral Atlas'].map(tag => (
                      <span key={tag} className="rounded-full border border-white/8 bg-white/3 px-3 py-1 text-xs text-white/30">{tag}</span>
                    ))}
                  </div>
                </div>

                {/* Flow diagram */}
                <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-white/25">
                  {[
                    { icon: Layers, text: 'Select Sensor' },
                    { icon: Upload, text: 'Upload Scene' },
                    { icon: Activity, text: 'Analyze' },
                    { icon: MapIcon, text: 'View on Map' },
                    { icon: FileImage, text: 'Open Atlas' },
                  ].map((step, i, arr) => (
                    <div key={step.text} className="flex items-center gap-2">
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/8 bg-white/4">
                          <step.icon className="h-4.5 w-4.5" aria-hidden="true" />
                        </div>
                        <span className="text-[10px] text-white/25 font-medium">{step.text}</span>
                      </div>
                      {i < arr.length - 1 && <ArrowRight className="h-3.5 w-3.5 text-white/15 shrink-0" />}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── Sensor selected but no results yet ── */}
            {!anyDone && (enmapState.enabled || tanagerState.enabled) && (
              <div className="flex flex-1 flex-col items-center justify-center gap-6 p-8">
                <div className="w-full max-w-sm space-y-3">
                  {enmapState.enabled && enmapState.stage !== 'idle' && (
                    <div className="flex items-center gap-3 rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4">
                      {enmapState.stage === 'uploading' || enmapState.stage === 'processing'
                        ? <Loader2 className="h-5 w-5 shrink-0 animate-spin text-emerald-400" />
                        : enmapState.stage === 'error'
                        ? <AlertTriangle className="h-5 w-5 shrink-0 text-red-400" />
                        : <Check className="h-5 w-5 shrink-0 text-emerald-400" />
                      }
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-emerald-200">EnMAP — {
                          enmapState.stage === 'uploading' ? 'Uploading…' :
                          enmapState.stage === 'processing' ? (enmapState.run?.phase ?? 'Analyzing…') :
                          enmapState.stage === 'error' ? 'Error' : 'Complete'
                        }</p>
                        {enmapState.run?.run_id && <p className="font-mono text-[10px] text-emerald-500/50 truncate">{enmapState.run.run_id}</p>}
                      </div>
                    </div>
                  )}
                  {tanagerState.enabled && tanagerState.stage !== 'idle' && (
                    <div className="flex items-center gap-3 rounded-xl border border-violet-500/20 bg-violet-500/5 p-4">
                      {tanagerState.stage === 'uploading' || tanagerState.stage === 'processing'
                        ? <Loader2 className="h-5 w-5 shrink-0 animate-spin text-violet-400" />
                        : tanagerState.stage === 'error'
                        ? <AlertTriangle className="h-5 w-5 shrink-0 text-red-400" />
                        : <Check className="h-5 w-5 shrink-0 text-violet-400" />
                      }
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-violet-200">Planet Tanager — {
                          tanagerState.stage === 'uploading' ? 'Uploading…' :
                          tanagerState.stage === 'processing' ? (tanagerState.run?.phase ?? 'Analyzing…') :
                          tanagerState.stage === 'error' ? 'Error' : 'Complete'
                        }</p>
                        {tanagerState.run?.run_id && <p className="font-mono text-[10px] text-violet-500/50 truncate">{tanagerState.run.run_id}</p>}
                      </div>
                    </div>
                  )}
                  {/* Waiting for files */}
                  {((enmapState.enabled && enmapState.stage === 'idle' && !enmapState.file) ||
                    (tanagerState.enabled && tanagerState.stage === 'idle' && !tanagerState.file)) && (
                    <div className="text-center pt-4">
                      <p className="text-sm text-white/30">Drop a file into the sensor panel, then click Analyze.</p>
                    </div>
                  )}
                  {((enmapState.enabled && enmapState.stage === 'idle' && enmapState.file) ||
                    (tanagerState.enabled && tanagerState.stage === 'idle' && tanagerState.file)) && (
                    <div className="rounded-xl border border-white/8 bg-white/3 p-4 text-center">
                      <div className="flex items-center justify-center gap-2 mb-2">
                        <ChevronRight className="h-4 w-4 text-emerald-400" />
                        <p className="text-sm font-semibold text-white/60">File ready — click Analyze in the sensor panel</p>
                      </div>
                      <p className="text-xs text-white/25">The Analyze button is in the sensor panel on the left</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ── RESULTS: single sensor view ── */}
            {anyDone && viewMode === 'single' && (
              <div className="flex flex-1 flex-col" style={{ minHeight: 0 }}>
                {/* Sensor tab switcher */}
                {bothDone && (
                  <div className="flex border-b border-white/6">
                    <button type="button" onClick={() => setActiveSensor('enmap')}
                      className={`flex items-center gap-2 px-5 py-3 text-xs font-semibold transition-colors ${
                        activeSensor === 'enmap'
                          ? 'border-b-2 border-emerald-500 text-emerald-400'
                          : 'text-white/40 hover:text-white/70'
                      }`}>
                      <enmapSensor.Icon className="h-3.5 w-3.5" /> EnMAP
                    </button>
                    <button type="button" onClick={() => setActiveSensor('planet_tanager')}
                      className={`flex items-center gap-2 px-5 py-3 text-xs font-semibold transition-colors ${
                        activeSensor === 'planet_tanager'
                          ? 'border-b-2 border-violet-500 text-violet-400'
                          : 'text-white/40 hover:text-white/70'
                      }`}>
                      <tanagerSensor.Icon className="h-3.5 w-3.5" /> Planet Tanager
                    </button>
                    <div className="ml-auto flex items-center gap-2 px-4">
                      <button type="button" onClick={() => setViewMode('compare')}
                        className="flex items-center gap-1.5 rounded-lg border border-white/8 bg-white/4 px-3 py-1.5 text-[11px] font-semibold text-white/40 hover:text-white/70 hover:bg-white/8 transition-colors">
                        <LayoutGrid className="h-3 w-3" /> Compare Both
                      </button>
                    </div>
                  </div>
                )}
                {/* Active sensor results */}
                {activeSensor === 'enmap' && enmapDone && enmapState.run && (
                  <ResultsPanel
                    sensor={enmapSensor} state={enmapState}
                    externalZoneId={enmapZoneId} activeZone={enmapZone}
                    activeTab={enmapTab} onTabChange={setEnmapTab}
                    onZoneSelect={z => { setEnmapZone(z); if (z) { setEnmapZoneId(z.zone_id); setEnmapTab('zones') } }}
                    onExternalZone={setEnmapZoneId} onActiveZone={setEnmapZone}
                    zoneRowRefs={enmapRowRefs}
                  />
                )}
                {activeSensor === 'planet_tanager' && tanagerDone && tanagerState.run && (
                  <ResultsPanel
                    sensor={tanagerSensor} state={tanagerState}
                    externalZoneId={tanagerZoneId} activeZone={tanagerZone}
                    activeTab={tanagerTab} onTabChange={setTanagerTab}
                    onZoneSelect={z => { setTanagerZone(z); if (z) { setTanagerZoneId(z.zone_id); setTanagerTab('zones') } }}
                    onExternalZone={setTanagerZoneId} onActiveZone={setTanagerZone}
                    zoneRowRefs={tanagerRowRefs}
                  />
                )}
                {/* Fallback: active sensor not done yet */}
                {((activeSensor === 'enmap' && !enmapDone) || (activeSensor === 'planet_tanager' && !tanagerDone)) && (
                  <div className="flex flex-1 items-center justify-center p-8">
                    <p className="text-sm text-white/30">Results for this sensor will appear here when analysis completes.</p>
                  </div>
                )}
              </div>
            )}

            {/* ── RESULTS: compare mode (side by side) ── */}
            {anyDone && viewMode === 'compare' && bothDone && (
              <div className="flex flex-1 flex-col md:flex-row" style={{ minHeight: 0 }}>
                {/* EnMAP half */}
                <div className="flex flex-1 flex-col border-b border-white/6 md:border-b-0 md:border-r" style={{ minHeight: 0 }}>
                  <div className="flex items-center gap-2 border-b border-emerald-500/20 bg-emerald-500/5 px-4 py-2.5">
                    <enmapSensor.Icon className="h-4 w-4 text-emerald-400" />
                    <span className="text-xs font-bold text-emerald-300">EnMAP</span>
                    <span className="text-[10px] text-emerald-500/50">· {enmapState.run?.run_id}</span>
                    <span className="ml-auto text-[10px] text-emerald-400/70 font-semibold">
                      {(enmapState.run?.zones?.length ?? 0)} zones
                    </span>
                  </div>
                  {enmapState.geojson ? (
                    <ZoneMap
                      geojson={enmapState.geojson}
                      zones={toMapZones(enmapState.run?.zones)}
                      runId={enmapState.run!.run_id}
                      scene={enmapState.run!.scene_id ?? enmapState.run!.run_id}
                      height={400}
                      externalSelectedId={enmapZoneId}
                      onZoneSelect={z => { setEnmapZone(z); if (z) setEnmapZoneId(z.zone_id) }}
                    />
                  ) : (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <p className="text-sm text-white/30">No zone geometry for this run.</p>
                    </div>
                  )}
                </div>
                {/* Tanager half */}
                <div className="flex flex-1 flex-col" style={{ minHeight: 0 }}>
                  <div className="flex items-center gap-2 border-b border-violet-500/20 bg-violet-500/5 px-4 py-2.5">
                    <tanagerSensor.Icon className="h-4 w-4 text-violet-400" />
                    <span className="text-xs font-bold text-violet-300">Planet Tanager</span>
                    <span className="text-[10px] text-violet-500/50">· {tanagerState.run?.run_id}</span>
                    <span className="ml-auto text-[10px] text-violet-400/70 font-semibold">
                      {(tanagerState.run?.zones?.length ?? 0)} zones
                    </span>
                  </div>
                  {tanagerState.geojson ? (
                    <ZoneMap
                      geojson={tanagerState.geojson}
                      zones={toMapZones(tanagerState.run?.zones)}
                      runId={tanagerState.run!.run_id}
                      scene={tanagerState.run!.scene_id ?? tanagerState.run!.run_id}
                      height={400}
                      externalSelectedId={tanagerZoneId}
                      onZoneSelect={z => { setTanagerZone(z); if (z) setTanagerZoneId(z.zone_id) }}
                    />
                  ) : (
                    <div className="flex flex-1 items-center justify-center p-6">
                      <p className="text-sm text-white/30">No zone geometry for this run.</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Compare mode but only one done */}
            {anyDone && viewMode === 'compare' && !bothDone && (
              <div className="flex flex-1 flex-col" style={{ minHeight: 0 }}>
                {enmapDone && enmapState.run && (
                  <ResultsPanel
                    sensor={enmapSensor} state={enmapState}
                    externalZoneId={enmapZoneId} activeZone={enmapZone}
                    activeTab={enmapTab} onTabChange={setEnmapTab}
                    onZoneSelect={z => { setEnmapZone(z); if (z) { setEnmapZoneId(z.zone_id); setEnmapTab('zones') } }}
                    onExternalZone={setEnmapZoneId} onActiveZone={setEnmapZone}
                    zoneRowRefs={enmapRowRefs}
                  />
                )}
                {tanagerDone && tanagerState.run && (
                  <ResultsPanel
                    sensor={tanagerSensor} state={tanagerState}
                    externalZoneId={tanagerZoneId} activeZone={tanagerZone}
                    activeTab={tanagerTab} onTabChange={setTanagerTab}
                    onZoneSelect={z => { setTanagerZone(z); if (z) { setTanagerZoneId(z.zone_id); setTanagerTab('zones') } }}
                    onExternalZone={setTanagerZoneId} onActiveZone={setTanagerZone}
                    zoneRowRefs={tanagerRowRefs}
                  />
                )}
              </div>
            )}

          </main>
        </div>
      </div>

      {/* ═══ ATLAS DIALOGS ══════════════════════════════════════════════ */}
      {atlasOpen === 'enmap' && enmapAtlas && enmapState.run && (
        <AtlasDialog atlas={enmapAtlas} runId={enmapState.run.run_id} sensor="enmap" onClose={closeAtlas} />
      )}
      {atlasOpen === 'planet_tanager' && tanagerAtlas && tanagerState.run && (
        <AtlasDialog atlas={tanagerAtlas} runId={tanagerState.run.run_id} sensor="planet_tanager" onClose={closeAtlas} />
      )}
    </>
  )
}

/* ─── Meta helpers ───────────────────────────────────────────────────────────── */
function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-[10px] text-white/25">{label}</span>
      <span className="text-[11px] font-semibold text-white/60 text-right">{value}</span>
    </div>
  )
}
// MetaRow is used internally — keeping it here satisfies linting without dead code
void MetaRow
