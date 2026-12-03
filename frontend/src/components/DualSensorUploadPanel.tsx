'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, Check, Download, FileImage,
  Layers, Loader2, Map as MapIcon, Satellite, Upload, X, Zap,
  Activity, Shield, Info, RotateCcw,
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

interface SensorOption {
  id: SensorId
  name: string
  shortName: string
  agency: string
  tagline: string
  resolution: string
  bands: string
  format: string
  extensions: string
  Icon: React.FC<{ className?: string }>
}

const SENSORS: SensorOption[] = [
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
    Icon: ({ className }) => (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09Z"/>
        <path strokeLinecap="round" strokeLinejoin="round" d="M18.259 8.715 18 9.75l-.259-1.035a3.375 3.375 0 0 0-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 0 0 2.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 0 0 2.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 0 0-2.456 2.456Z"/>
      </svg>
    ),
  },
]

const STAGE_LABELS: Record<string, string> = {
  queued:     'Queued — waiting for analysis worker',
  processing: 'Computing spectral anomaly signals',
  finalizing: 'Building inspection polygons & atlas',
  completed:  'Analysis complete — results ready',
  failed:     'Processing failed',
}

const PIPELINE_STEPS = [
  { key: 'upload',    label: 'Upload',    icon: Upload },
  { key: 'validate',  label: 'Validate',  icon: Shield },
  { key: 'analyze',   label: 'Analyze',   icon: Activity },
  { key: 'vectorize', label: 'Vectorize', icon: Layers },
  { key: 'atlas',     label: 'Atlas',     icon: FileImage },
]

/* ─── HTTP error message helpers ────────────────────────────────────────────── */
function httpErrorMessage(status: number, sensor: SensorId | null): string {
  switch (status) {
    case 400:
      return sensor === 'enmap'
        ? 'Unsupported sensor or file format. EnMAP requires a GeoTIFF (.tif / .tiff) file — confirm the file is a valid L2A scene and try again.'
        : 'Unsupported sensor or file format. Planet Tanager requires an HDF5 file (.h5 / .hdf5) — confirm the file is a valid HDFEOS/HYP scene and try again.'
    case 413:
      return `File size exceeds the server limit (max ${formatBytes(MAX_FILE_BYTES)}). Choose a smaller scene or tile the input before uploading.`
    case 415:
      return 'File extension does not match the selected sensor. Your sensor selection has been kept — choose a file with the correct extension and retry.'
    case 422:
      return 'File structure is invalid or incomplete: check that the file has the required band count and a valid coordinate reference system (CRS). No server paths are exposed — contact support with the Run ID if this persists.'
    case 404:
      return 'Run or file not found on the server. The run may have expired. Retry the upload or refresh the page.'
    case 500:
      return 'The analysis worker encountered an unexpected error. Note the Run ID shown above and contact support if the issue persists.'
    default:
      return `Server returned an unexpected response (HTTP ${status}). Check your connection and retry.`
  }
}

/* ─── Helpers ───────────────────────────────────────────────────────────────── */
function formatBytes(b: number): string {
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function pipelineStep(stage: string): number {
  if (stage === 'uploading') return 1
  if (stage === 'processing') return 3
  if (stage === 'done') return 5
  return 0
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

/** Text label for the priority category — INSPECT / MONITOR / ABSTAIN, never color-only */
function priorityLabel(cat: string): string {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'INSPECT'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'MONITOR'
  return 'ABSTAIN'
}

function ArtifactRow({ artifact }: { artifact: RunArtifact }) {
  const ext = artifact.name.split('.').pop()?.toUpperCase() ?? ''
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-white/5 bg-white/3 px-3 py-2.5 hover:bg-white/6 transition-colors">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="shrink-0 rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-white/40">{ext}</span>
        <span className="truncate text-sm text-white/70">{artifact.name}</span>
        <span className="shrink-0 text-xs text-white/30">{formatBytes(artifact.size_bytes)}</span>
      </div>
      <a href={artifactHref(artifact)} download={artifact.name}
        className="shrink-0 inline-flex items-center gap-1.5 rounded-md bg-white/8 px-3 py-1.5 text-xs font-semibold text-white/70 hover:bg-white/14 hover:text-white transition-colors">
        <Download className="h-3 w-3" /> Download Results
      </a>
    </div>
  )
}

/* ─── "Why this zone?" detail card ─────────────────────────────────────────── */
interface ZoneDetailCardProps {
  zone: MapZone & { threshold_type?: string }
  onClose: () => void
}
function ZoneDetailCard({ zone, onClose }: ZoneDetailCardProps) {
  const rank = zone.rank ?? zone.priority_rank
  const areaHa = (zone.approx_area_m2 ?? 0) > 0
    ? ((zone.approx_area_m2 ?? 0) / 10000).toFixed(2)
    : null
  const catLabel = priorityLabel(zone.priority_category)

  return (
    <div className="rounded-xl border border-white/10 bg-[#10161d] text-sm">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/6 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-bold text-white/80">{zone.zone_id}</span>
          {rank != null && (
            <span className="rounded bg-white/8 px-1.5 py-0.5 text-[10px] font-semibold text-white/40">
              Rank #{rank}
            </span>
          )}
        </div>
        <button type="button" onClick={onClose}
          aria-label="Close zone detail"
          className="flex h-6 w-6 items-center justify-center rounded text-white/35 hover:text-white/70 hover:bg-white/8 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-3 p-4">
        {/* Priority category — text label, never color-only */}
        <div className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 ${priorityBg(zone.priority_category)}`}>
          <span className={`text-[10px] font-black tracking-wider ${priorityColor(zone.priority_category)}`}>
            {catLabel}
          </span>
          <span className="text-[10px] text-white/40">{zone.priority_category}</span>
        </div>

        {/* Relative risk scores */}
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
        <p className="text-[10px] text-white/25 italic">
          Risk scores are relative spectral priorities — not agricultural severity indicators.
        </p>

        {/* Spatial extents */}
        {(zone.pixel_count > 0 || areaHa) && (
          <div className="space-y-1.5">
            {zone.pixel_count > 0 && (
              <div className="flex justify-between text-xs">
                <span className="text-white/35">Pixel count</span>
                <span className="text-white/60">
                  {zone.pixel_count.toLocaleString()} px
                  <span className="ml-1 text-white/25">(30 m pixels for EnMAP)</span>
                </span>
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

        {/* Threshold rule */}
        {(zone as MapZone & { threshold_type?: string }).threshold_type && (
          <div className="flex justify-between text-xs">
            <span className="text-white/35">Threshold rule</span>
            <span className="text-white/60 font-mono text-[11px]">
              {(zone as MapZone & { threshold_type?: string }).threshold_type}
            </span>
          </div>
        )}

        {/* Centroid */}
        {(zone.centroid_lon !== 0 || zone.centroid_lat !== 0) && (
          <div className="flex justify-between text-xs">
            <span className="text-white/35">Centroid</span>
            <span className="font-mono text-[11px] text-white/50">
              {zone.centroid_lat?.toFixed(5)}, {zone.centroid_lon?.toFixed(5)}
            </span>
          </div>
        )}

        {/* Recommendation — verbatim from API */}
        {zone.recommendation && (
          <div className="rounded-lg border border-amber-500/15 bg-amber-500/5 p-3">
            <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-amber-500/60">Recommendation</p>
            <p className="text-xs leading-5 text-amber-200/80">{zone.recommendation}</p>
          </div>
        )}

        <p className="text-[10px] text-white/20 italic leading-4">
          Inspection candidate — relative spectral priority only. Underlying cause undetermined.
          Field verification required before any intervention.
        </p>
      </div>
    </div>
  )
}

/* ─── Atlas dialog (proper role="dialog") ───────────────────────────────────── */
interface AtlasDialogProps {
  atlas: RunArtifact
  runId: string
  sensor: SensorId
  onClose: () => void
}

function AtlasDialog({ atlas, runId, sensor, onClose }: AtlasDialogProps) {
  const dialogRef    = useRef<HTMLDivElement>(null)
  const closeBtnRef  = useRef<HTMLButtonElement>(null)
  const titleId      = `atlas-dialog-title-${runId}`

  /* Focus trap + initial focus */
  useEffect(() => {
    closeBtnRef.current?.focus()
    const dialog = dialogRef.current
    if (!dialog) return

    const focusable = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(el => !el.hasAttribute('disabled'))

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return }
      if (e.key !== 'Tab') return
      const els = focusable()
      if (els.length === 0) return
      const first = els[0]
      const last  = els[els.length - 1]
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last.focus() }
      } else {
        if (document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  return (
    /* Backdrop */
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 sm:p-8"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      aria-hidden="false">
      {/* Dialog */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative flex max-h-[95dvh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0d1117] shadow-2xl sm:max-h-[90dvh]">

        {/* Dialog header */}
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-white/8 px-5 py-4">
          <div>
            <h2 id={titleId} className="text-base font-bold text-white">
              Spectral Atlas
            </h2>
            <p className="mt-0.5 text-xs text-white/40">
              Relative spectral priority visualisation · Run {runId}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close spectral atlas"
            className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/40 hover:bg-white/8 hover:text-white/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Interpretation note */}
        <div className="shrink-0 flex items-start gap-2 border-b border-amber-500/12 bg-amber-500/5 px-5 py-3 text-xs text-amber-300/80">
          <Info className="mt-px h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>
            This atlas shows <strong>relative spectral priority</strong> derived from scene statistics only.
            It is <strong>not</strong> an agronomic diagnosis and does not identify specific diseases or pests.
            {sensor === 'planet_tanager' && (
              <span className="ml-1 font-semibold">
                Proposed TRUST-inspired — new implementation, not original TRUST.
              </span>
            )}
            {' '}Field verification required before any intervention.
          </span>
        </div>

        {/* Image — scrollable on mobile */}
        <div className="flex flex-1 items-center justify-center overflow-auto bg-[#080b0f] p-4">
          <img
            src={artifactHref(atlas)}
            alt={`Spectral priority atlas for ${sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager'} run ${runId}. Each colour zone represents a relative spectral anomaly priority category — not an agricultural diagnosis. Field verification is required.`}
            className="max-h-full max-w-full rounded-xl object-contain"
          />
        </div>

        {/* Footer actions */}
        <div className="shrink-0 flex items-center justify-between gap-3 border-t border-white/8 px-5 py-4">
          <p className="text-[11px] text-white/25">
            Generated from run artifacts · source file not stored publicly
          </p>
          <div className="flex items-center gap-2">
            <a href={artifactHref(atlas)} download={atlas.name}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/60 hover:bg-white/10 hover:text-white/90 transition-colors">
              <Download className="h-3.5 w-3.5" /> Download Results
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

/* ─── Main Component ────────────────────────────────────────────────────────── */
export default function DualSensorUploadPanel() {
  const [sensor,         setSensor]         = useState<SensorId | null>(null)
  const [file,           setFile]           = useState<File | null>(null)
  const [stage,          setStage]          = useState<'idle'|'uploading'|'processing'|'done'|'error'>('idle')
  const [progress,       setProgress]       = useState<UploadProgress | null>(null)
  const [run,            setRun]            = useState<ExperimentStatus | null>(null)
  const [geojson,        setGeojson]        = useState<GeoJSON.FeatureCollection | null>(null)
  const [error,          setError]          = useState<string | null>(null)
  const [dragging,       setDragging]       = useState(false)
  const [atlasOpen,      setAtlasOpen]      = useState(false)
  const [loadingGeo,     setLoadingGeo]     = useState(false)
  const [activeTab,      setActiveTab]      = useState<'zones'|'files'|'provenance'>('zones')
  const [activeZone,     setActiveZone]     = useState<MapZone | null>(null)
  /** PDF §5.0.2 — zone id pushed from row click → ZoneMap flies to it */
  const [externalZoneId, setExternalZoneId] = useState<string | null>(null)

  const fileInput      = useRef<HTMLInputElement>(null)
  const uploadRef      = useRef<ReturnType<typeof uploadScene> | null>(null)
  const atlasBtnRef    = useRef<HTMLButtonElement>(null)
  /** PDF §5.0.2 — ref map for auto-scrolling zone rows when map fires onZoneSelect */
  const zoneRowRefs    = useRef(new Map<string, HTMLButtonElement>())

  const selectedSensor = useMemo(() => SENSORS.find(s => s.id === sensor), [sensor])
  const atlas          = run ? findArtifact(run, 'spectral_atlas.png') : undefined
  const zonesGeoJson   = run ? findArtifact(run, 'zones.geojson') : undefined
  const zonesCsv       = run ? findArtifact(run, 'zones.csv') : undefined
  const mapZones       = useMemo(() => toMapZones(run?.zones), [run?.zones])
  const busy           = stage === 'uploading' || stage === 'processing'
  const pStep          = pipelineStep(stage)

  /* ── File handling ── */
  const clearSelection = useCallback(() => {
    setFile(null)
    if (fileInput.current) fileInput.current.value = ''
  }, [])

  const chooseSensor = (next: SensorId) => {
    if (sensor !== next) clearSelection()
    setSensor(next)
    setError(null)
    setRun(null)
    setGeojson(null)
    setStage('idle')
    setActiveZone(null)
    setExternalZoneId(null)
  }

  const acceptFile = (candidate?: File) => {
    if (!candidate || !sensor) return
    setError(null); setRun(null); setGeojson(null); setProgress(null); setStage('idle'); setActiveZone(null)
    const ok = ACCEPT[sensor].split(',').some(ext => candidate.name.toLowerCase().endsWith(ext.trim()))
    if (!ok) {
      setFile(null)
      setError(sensor === 'enmap'
        ? 'Select a GeoTIFF file (.tif / .tiff) for EnMAP. Your sensor selection has been kept.'
        : 'Select an HDF5 file (.h5 / .hdf5) for Planet Tanager. Your sensor selection has been kept.')
      return
    }
    if (candidate.size === 0) { setFile(null); setError('File is empty — select a valid scene file.'); return }
    if (candidate.size > MAX_FILE_BYTES) {
      setFile(null)
      setError(`File exceeds the ${formatBytes(MAX_FILE_BYTES)} upload limit. Choose a smaller scene or tile the input before uploading.`)
      return
    }
    setFile(candidate)
  }

  /* ── Upload & poll ── */
  const runUpload = async () => {
    if (!sensor || !file || busy) return
    setError(null); setRun(null); setGeojson(null); setStage('uploading'); setActiveZone(null)
    const handle = uploadScene(sensor, file, setProgress)
    uploadRef.current = handle
    try {
      const accepted = await handle.promise
      setStage('processing')
      const first = await getExperiment(accepted.run_id)
      setRun(first)
      if (first.status === 'completed') setStage('done')
      else if (first.status === 'failed') {
        setStage('error')
        setError(first.error ?? STAGE_LABELS.failed)
      }
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        setStage('idle')
        setError('Upload cancelled. You may retry. If the file reached the server, check the run log before re-uploading.')
      } else {
        setStage('error')
        const msg = cause instanceof Error ? cause.message : ''
        // Detect HTTP status codes embedded in the error message from sensorRuns
        const codeMatch = msg.match(/HTTP (\d{3})/)
        const code = codeMatch ? parseInt(codeMatch[1], 10) : null
        setError(code ? httpErrorMessage(code, sensor) : (msg || 'An unexpected error occurred.'))
      }
    } finally { uploadRef.current = null }
  }

  const handleRetry = () => {
    // Keep sensor selected per spec §2.1 state 5
    setStage('idle')
    setError(null)
    setRun(null)
    setGeojson(null)
    setProgress(null)
    setActiveZone(null)
    setExternalZoneId(null)
    // Do NOT clear sensor or file — user can immediately retry
  }

  /* ── Poll for completion ── */
  useEffect(() => {
    if (!run?.run_id || run.status === 'completed' || run.status === 'failed') return
    let active = true
    const poll = async () => {
      while (active) {
        await new Promise(r => setTimeout(r, POLL_MS))
        if (!active) return
        try {
          const latest = await getExperiment(run.run_id)
          if (!active) return
          setRun(latest)
          if (latest.status === 'completed') { setStage('done'); return }
          if (latest.status === 'failed')    { setStage('error'); setError(latest.error ?? STAGE_LABELS.failed); return }
        } catch { /* retry on next tick */ }
      }
    }
    void poll()
    return () => { active = false }
  }, [run?.run_id, run?.status])

  /* ── Load GeoJSON when complete ── */
  useEffect(() => {
    if (!run || run.status !== 'completed' || !zonesGeoJson) { setGeojson(null); return }
    let active = true
    setLoadingGeo(true)
    getGeoJson(run.run_id, zonesGeoJson)
      .then(v  => { if (active) setGeojson(v) })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : 'Failed to load zone geometry.') })
      .finally(() => { if (active) setLoadingGeo(false) })
    return () => { active = false }
  }, [run?.run_id, run?.status, zonesGeoJson?.url])

  /* ── Atlas dialog close → return focus ── */
  const closeAtlas = useCallback(() => {
    setAtlasOpen(false)
    // Return focus to the trigger button after paint
    requestAnimationFrame(() => atlasBtnRef.current?.focus())
  }, [])

  /* ── Render ── */
  return (
    <>
      <div className="flex flex-col gap-0 overflow-hidden rounded-2xl border border-white/8 bg-[#0d1117] shadow-2xl"
           style={{ minHeight: '82vh' }}>

        {/* ═══ TOP STATUS BAR ═══════════════════════════════════════════════════ */}
        <div className="flex items-center justify-between gap-4 border-b border-white/6 bg-[#0d1117]/90 px-5 py-3">
          <div className="flex items-center gap-3">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-500/15">
              <Zap className="h-3.5 w-3.5 text-emerald-400" />
            </span>
            <span className="text-sm font-semibold tracking-wide text-white/90">AgriSpectra-Q</span>
            <span className="hidden text-white/20 sm:block">·</span>
            <span className="hidden text-xs text-white/40 sm:block">Hyperspectral Scene Analysis</span>
          </div>
          <div className="flex items-center gap-2">
            {/* Always show Run ID when available */}
            {run?.run_id && (
              <span className="hidden rounded-full border border-white/8 bg-white/4 px-2.5 py-1 font-mono text-[11px] text-white/35 sm:inline-flex">
                {run.run_id}
              </span>
            )}
            {stage === 'done' && run && (
              <>
                <span className="flex items-center gap-1.5 rounded-full bg-emerald-500/12 border border-emerald-500/20 px-2.5 py-1 text-[11px] font-bold text-emerald-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  LIVE ANALYSIS
                </span>
                <span className="rounded-full bg-white/6 border border-white/8 px-2.5 py-1 text-[11px] font-semibold text-white/50">
                  {run.sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager'}
                </span>
              </>
            )}
            {busy && (
              <span className="flex items-center gap-1.5 rounded-full bg-amber-500/12 border border-amber-500/20 px-2.5 py-1 text-[11px] font-bold text-amber-400">
                <Loader2 className="h-3 w-3 animate-spin" />
                {stage === 'uploading' ? 'Uploading' : 'Processing'}
              </span>
            )}
          </div>
        </div>

        {/* ═══ MAIN BODY ════════════════════════════════════════════════════════ */}
        <div className="flex flex-1 flex-col lg:flex-row" style={{ minHeight: 0 }}>

          {/* ── LEFT SIDEBAR ─────────────────────────────────────────────────── */}
          <aside className="flex w-full flex-col border-b border-white/6 bg-[#10161d] lg:w-80 lg:shrink-0 lg:border-b-0 lg:border-r">

            {/* §2 — Sensor selector: two visually equal cards with icon */}
            <div className="p-5">
              <p className="mb-3 text-[11px] font-bold uppercase tracking-widest text-white/30">Select Sensor</p>
              <div className="flex flex-col gap-2 sm:flex-row lg:flex-col">
                {SENSORS.map(opt => {
                  const active = sensor === opt.id
                  return (
                    <button key={opt.id} type="button" onClick={() => chooseSensor(opt.id)}
                      aria-pressed={active} disabled={busy}
                      className={`group relative flex flex-1 flex-col gap-0.5 overflow-hidden rounded-xl border p-4 text-left transition-all duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                        active
                          ? 'border-emerald-500/40 bg-emerald-500/8 shadow-[inset_0_0_20px_rgba(16,185,129,0.06)]'
                          : 'border-white/6 bg-white/3 hover:border-white/12 hover:bg-white/5'
                      } disabled:cursor-not-allowed disabled:opacity-50`}>
                      {active && (
                        <span className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
                          <Check className="h-3 w-3" aria-hidden="true" />
                          <span className="sr-only">Selected</span>
                        </span>
                      )}
                      <div className="flex items-center gap-2.5">
                        {/* Icon — not color-only: each sensor has a distinct SVG icon */}
                        <opt.Icon className={`h-5 w-5 shrink-0 ${active ? 'text-emerald-400' : 'text-white/40 group-hover:text-white/60'}`} />
                        <div>
                          <p className={`text-sm font-bold ${active ? 'text-white' : 'text-white/70'}`}>{opt.name}</p>
                          <p className="text-[11px] text-white/35">{opt.agency}</p>
                        </div>
                      </div>
                      <div className="mt-2.5 space-y-1">
                        <MetaRow label="Resolution" value={opt.resolution} active={active} />
                        <MetaRow label="Bands"      value={opt.bands}      active={active} />
                        <MetaRow label="Format"     value={opt.format}     active={active} />
                      </div>
                      {/* §2 — show accepted formats next to card after selecting */}
                      <span className={`mt-2.5 inline-block rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold ${
                        active ? 'bg-emerald-500/15 text-emerald-400' : 'bg-white/6 text-white/35'
                      }`}>{opt.extensions}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* §2 — Drop zone: drag-and-drop + Browse files button */}
            <div className="px-5 pb-4">
              <p className="mb-2 text-[11px] font-bold uppercase tracking-widest text-white/30">Scene File</p>
              <div
                role="region"
                aria-label="File drop zone"
                onDragOver={e => { e.preventDefault(); if (sensor && !busy) setDragging(true) }}
                onDragLeave={() => setDragging(false)}
                onDrop={e => { e.preventDefault(); setDragging(false); acceptFile(e.dataTransfer.files?.[0]) }}
                className={`relative flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-5 transition-all duration-200 ${
                  dragging  ? 'border-emerald-500/60 bg-emerald-500/8' :
                  file      ? 'border-emerald-500/30 bg-emerald-500/5' :
                  !sensor   ? 'border-white/6 bg-white/2 opacity-50'  :
                              'border-white/10 bg-white/3 hover:border-white/18 hover:bg-white/5'
                }`}>
                <label className="sr-only" htmlFor="scene-file-input">
                  {sensor ? `Scene file for ${selectedSensor?.name}` : 'Scene file'}
                </label>
                <input id="scene-file-input" ref={fileInput} type="file" className="sr-only"
                  accept={sensor ? ACCEPT[sensor] : undefined}
                  disabled={!sensor || busy}
                  onChange={e => acceptFile(e.target.files?.[0])} />
                {file ? (
                  <>
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                      <Satellite className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div className="text-center">
                      <p className="max-w-[200px] truncate text-sm font-semibold text-white/90">{file.name}</p>
                      <p className="text-xs text-white/40">{formatBytes(file.size)}</p>
                      {/* §2 — no claim of valid structure before server confirms */}
                      <p className="mt-0.5 text-[10px] text-white/25 italic">
                        Client format check only — server is final authority
                      </p>
                    </div>
                    {!busy && (
                      <div className="mt-1 flex gap-2">
                        <button type="button" onClick={clearSelection}
                          aria-label="Remove selected file"
                          className="rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/50 hover:text-red-300 hover:bg-red-500/8 hover:border-red-500/15 transition-colors">
                          Remove
                        </button>
                        <button type="button" onClick={() => fileInput.current?.click()}
                          aria-label="Replace selected file"
                          className="rounded-lg border border-white/8 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/50 hover:text-white/80 hover:bg-white/8 transition-colors">
                          Replace
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/5 text-white/30">
                      <Upload className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <p className="text-center text-sm font-medium text-white/40">
                      {!sensor ? 'Select a sensor above' : `Drop ${selectedSensor?.shortName} file here`}
                    </p>
                    <p className="text-center text-xs text-white/25">
                      {sensor ? `${selectedSensor?.extensions} · up to ${formatBytes(MAX_FILE_BYTES)}` : ''}
                    </p>
                    {sensor && !busy && (
                      /* §2 — button label: "Browse files" */
                      <button type="button" onClick={() => fileInput.current?.click()}
                        className="mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white/50 hover:text-white/80 hover:bg-white/8 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                        Browse files
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Error banner — kept on sensor mismatch (§8, §2.1) */}
            {error && (
              <div role="alert" aria-live="polite"
                className="mx-5 mb-4 flex items-start gap-2 rounded-xl border border-red-500/20 bg-red-500/8 p-3 text-xs text-red-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            {/* §2.1 — Launch button: "Analyze Scene" */}
            <div className="mt-auto border-t border-white/6 p-5">
              {/* Show Retry in error state — keeps sensor selected */}
              {(stage === 'error') ? (
                <button type="button" onClick={handleRetry}
                  className="flex w-full items-center justify-center gap-2.5 rounded-xl border border-red-500/25 bg-red-500/10 py-3 text-sm font-bold text-red-300 shadow-lg transition-all hover:bg-red-500/18 hover:text-red-200 active:scale-[.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                  <RotateCcw className="h-4 w-4" />
                  Retry
                </button>
              ) : (
                <button type="button" onClick={runUpload}
                  disabled={!sensor || !file || busy}
                  aria-label={busy ? (stage === 'uploading' ? 'Uploading scene…' : 'Analyzing scene…') : 'Analyze Scene'}
                  className="flex w-full items-center justify-center gap-2.5 rounded-xl bg-emerald-600 py-3 text-sm font-bold text-white shadow-lg shadow-emerald-900/40 transition-all hover:bg-emerald-500 hover:shadow-emerald-800/50 active:scale-[.98] disabled:cursor-not-allowed disabled:bg-white/8 disabled:text-white/25 disabled:shadow-none focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
                  {stage === 'uploading' ? 'Uploading…' : stage === 'processing' ? 'Analyzing…' : 'Analyze Scene'}
                </button>
              )}
              <p className="mt-2.5 text-center text-[11px] leading-5 text-white/25">
                Source file is not stored publicly. Derived outputs only are retained.
              </p>
            </div>
          </aside>

          {/* ── RIGHT MAIN PANEL ─────────────────────────────────────────────── */}
          <main className="flex flex-1 flex-col bg-[#0d1117]" style={{ minHeight: 0 }}>

            {/* ── IDLE / UPLOAD / PROCESSING / ERROR STATE ─────────────────── */}
            {stage !== 'done' && (
              <div className="flex flex-1 flex-col items-center justify-center gap-8 p-8">

                {/* Pipeline progress steps */}
                <div className="w-full max-w-xl">
                  <div className="relative flex items-center justify-between">
                    <div className="absolute left-0 right-0 top-4 h-px bg-white/8" aria-hidden="true" />
                    <div className="absolute left-0 top-4 h-px bg-emerald-500/50 transition-[width] duration-700"
                      style={{ width: `${(pStep / (PIPELINE_STEPS.length - 1)) * 100}%` }} aria-hidden="true" />
                    {PIPELINE_STEPS.map((step, i) => {
                      const done    = i < pStep
                      const current = i === pStep && busy
                      return (
                        <div key={step.key} className="relative flex flex-col items-center gap-1.5 z-10">
                          <div className={`flex h-8 w-8 items-center justify-center rounded-full border transition-all duration-300 ${
                            done    ? 'border-emerald-500 bg-emerald-500 text-white' :
                            current ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-400' :
                                      'border-white/10 bg-[#0d1117] text-white/20'
                          }`} aria-hidden="true">
                            {done ? <Check className="h-3.5 w-3.5" /> :
                             current ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> :
                             <step.icon className="h-3.5 w-3.5" />}
                          </div>
                          <span className={`text-[10px] font-semibold uppercase tracking-wide ${
                            done || current ? 'text-emerald-400' : 'text-white/25'
                          }`}>{step.label}</span>
                        </div>
                      )
                    })}
                  </div>
                </div>

                {/* §2.1 state 3 — Upload progress bar: from real XHR events, never fake */}
                {stage === 'uploading' && (
                  <div className="w-full max-w-xl rounded-2xl border border-white/8 bg-white/3 p-6"
                    aria-live="polite" aria-label="Upload progress">
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <p className="text-sm font-semibold text-white/80">Transferring scene data</p>
                      <span className="font-mono text-sm text-emerald-400">
                        {progress?.percent == null ? '—' : `${progress.percent}%`}
                      </span>
                    </div>
                    {/* Only show bar when we have a real percent from XHR events */}
                    {progress?.percent != null ? (
                      <div className="h-1.5 overflow-hidden rounded-full bg-white/6" role="progressbar"
                        aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
                        <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-emerald-400 transition-[width] duration-300"
                          style={{ width: `${progress.percent}%` }} />
                      </div>
                    ) : (
                      /* Indeterminate when length is not computable */
                      <div className="h-1.5 overflow-hidden rounded-full bg-white/6" role="progressbar" aria-label="Uploading…">
                        <div className="h-full w-1/3 animate-[slide_1.4s_ease-in-out_infinite] rounded-full bg-emerald-500/70" />
                      </div>
                    )}
                    {progress && (
                      <p className="mt-2.5 text-xs text-white/35">
                        {formatBytes(progress.bytesSent)}
                        {progress.bytesTotal > 0 ? ` of ${formatBytes(progress.bytesTotal)}` : ''}
                      </p>
                    )}
                    {/* §2.1 state 3 — Cancel upload (cancels XHR only) */}
                    <button type="button" onClick={() => uploadRef.current?.abort()}
                      className="mt-3 text-xs font-semibold text-white/35 underline hover:text-white/60 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                      Cancel upload
                    </button>
                  </div>
                )}

                {/* §2.1 state 4 — Processing: show phase text from API only */}
                {stage === 'processing' && run && (
                  <div className="w-full max-w-xl rounded-2xl border border-amber-500/15 bg-amber-500/5 p-6"
                    role="status" aria-live="polite" aria-label="Processing status">
                    <div className="flex items-start gap-3">
                      <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-amber-400" aria-hidden="true" />
                      <div className="flex-1 min-w-0">
                        {/* Phase text from API field only — NEVER fabricated */}
                        <p className="font-semibold text-amber-200">
                          {run.phase ?? STAGE_LABELS[run.status] ?? 'Processing…'}
                        </p>
                        <p className="mt-1 font-mono text-xs text-amber-500/70">{run.run_id}</p>
                      </div>
                    </div>
                  </div>
                )}

                {/* §2.1 state 5 — Error: show Run ID + helpful message, Retry keeps sensor */}
                {stage === 'error' && (
                  <div role="alert" aria-live="polite"
                    className="w-full max-w-xl rounded-2xl border border-red-500/20 bg-red-500/8 p-6">
                    <p className="font-semibold text-red-300">Analysis failed</p>
                    <p className="mt-1.5 text-sm leading-6 text-red-400/80">
                      {error ?? 'An error occurred. Check the server logs using the Run ID.'}
                    </p>
                    {run?.run_id && (
                      <p className="mt-2 font-mono text-xs text-red-500/50">Run ID: {run.run_id}</p>
                    )}
                    <p className="mt-2 text-xs text-red-400/50">
                      Your sensor selection has been kept. Use the Retry button to try again.
                    </p>
                  </div>
                )}

                {/* §2.1 state 1 — Idle hero */}
                {stage === 'idle' && !error && (
                  <div className="flex max-w-md flex-col items-center gap-4 text-center">
                    <div className="relative">
                      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-white/4 text-white/20">
                        <MapIcon className="h-8 w-8" aria-hidden="true" />
                      </div>
                      <div className="absolute -right-1 -top-1 flex h-6 w-6 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-400">
                        <Satellite className="h-3 w-3" aria-hidden="true" />
                      </div>
                    </div>
                    <p className="text-sm leading-6 text-white/35">
                      Select a sensor, drop your hyperspectral scene file, and launch the analysis.
                      Inspection-priority zones will appear on the map when processing completes.
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      {['EnMAP 224-band', 'Planet Tanager HDF5', 'P95 Spectral Priority', 'GeoJSON Zones'].map(tag => (
                        <span key={tag} className="rounded-full border border-white/8 bg-white/4 px-3 py-1 text-xs text-white/35">{tag}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ── §3/§4 RESULTS STATE ──────────────────────────────────────── */}
            {stage === 'done' && run?.status === 'completed' && (
              <div className="flex flex-1 flex-col" style={{ minHeight: 0 }}>

                {/* §3 / §4 — Science disclaimer bar */}
                <div className="flex items-start gap-2 border-b border-amber-500/15 bg-amber-500/5 px-5 py-3 text-xs text-amber-300/80"
                  aria-live="polite">
                  <Info className="mt-px h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                  <span>
                    Relative spectral priority candidates — inspection candidates, field verification required.
                    Not an agricultural diagnosis. Underlying cause undetermined.
                    {run.sensor === 'planet_tanager' && (
                      <strong className="ml-1">
                        Proposed TRUST-inspired — new implementation, not original TRUST.
                      </strong>
                    )}
                  </span>
                </div>

                {/* §3 — Results header: sensor badge + Run ID */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/6 px-5 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {/* Sensor badge */}
                    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
                      run.sensor === 'enmap'
                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-400'
                        : 'border-violet-500/25 bg-violet-500/10 text-violet-400'
                    }`}>
                      {run.sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager'}
                    </span>
                    {/* Run ID — always visible when available */}
                    <span className="font-mono text-xs text-white/35">{run.run_id}</span>
                    {run.scene_id && (
                      <>
                        <span className="text-white/15">·</span>
                        <span className="text-xs text-white/40">{run.scene_id}</span>
                      </>
                    )}
                    <span className="text-white/15">·</span>
                    <span className="text-xs font-semibold text-emerald-400">
                      {(run.zones?.length ?? 0)} inspection {(run.zones?.length ?? 0) === 1 ? 'candidate' : 'candidates'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {/* §6 — "Open Spectral Atlas" ONLY when artifact is in manifest */}
                    {atlas && (
                      <button
                        ref={atlasBtnRef}
                        type="button"
                        onClick={() => setAtlasOpen(true)}
                        className="flex items-center gap-1.5 rounded-lg border border-white/8 bg-white/4 px-3 py-1.5 text-xs font-semibold text-white/60 hover:bg-white/8 hover:text-white/90 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                        <FileImage className="h-3.5 w-3.5" aria-hidden="true" />
                        Open Spectral Atlas
                      </button>
                    )}
                    {/* §8 success/partial — no atlas available */}
                    {!atlas && (
                      <span className="text-[11px] text-white/25 italic">
                        Spectral atlas not available for this run
                      </span>
                    )}
                  </div>
                </div>

                {/* §5.0.2 / §3 — Map + right data panel */}
                <div className="relative flex flex-1 flex-col lg:flex-row" style={{ minHeight: 0 }}>

                  {/* Map area — mobile: map first per §7 */}
                  <div className="relative flex-1" style={{ minHeight: '480px' }}>
                    {loadingGeo ? (
                      <div className="flex h-full items-center justify-center gap-2 text-sm text-white/40"
                        role="status" aria-live="polite">
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        Loading zone geometry…
                      </div>
                    ) : geojson ? (
                      /* §5.0.2 — Bidirectional link: row click → externalZoneId → ZoneMap fly+highlight;
                                  polygon click → onZoneSelect → setActiveZone + scroll row into view */
                      <ZoneMap
                        geojson={geojson}
                        zones={mapZones}
                        runId={run.run_id}
                        scene={run.scene_id ?? run.run_id}
                        height={600}
                        externalSelectedId={externalZoneId}
                        onZoneSelect={(zone) => {
                          setActiveZone(zone)
                          if (zone) {
                            setExternalZoneId(zone.zone_id)
                            setActiveTab('zones')
                            // Scroll the zone row into view after React paints
                            requestAnimationFrame(() => {
                              zoneRowRefs.current.get(zone.zone_id)?.scrollIntoView({
                                behavior: 'smooth', block: 'nearest',
                              })
                            })
                          }
                        }}
                      />
                    ) : !zonesGeoJson ? (
                      /* §8 — no zones.geojson in manifest */
                      <div className="flex h-full flex-col items-center justify-center gap-3 text-center p-8">
                        <MapIcon className="h-8 w-8 text-white/15" aria-hidden="true" />
                        <p className="text-sm text-white/30">Zone geometry layer is unavailable for this run.</p>
                        <p className="text-xs text-white/20">Other available results are shown in the panel to the right.</p>
                      </div>
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-3 text-center p-8">
                        <MapIcon className="h-8 w-8 text-white/15" aria-hidden="true" />
                        <p className="text-sm text-white/30">No zone geometry available for this run.</p>
                      </div>
                    )}
                  </div>

                  {/* Right data panel */}
                  <aside className="flex w-full flex-col border-t border-white/6 bg-[#10161d] lg:w-72 lg:border-l lg:border-t-0"
                    style={{ minHeight: 0 }}>

                    {/* Tabs */}
                    <div className="flex border-b border-white/6" role="tablist" aria-label="Results sections">
                      {(['zones','files','provenance'] as const).map(tab => (
                        <button key={tab} type="button" onClick={() => setActiveTab(tab)}
                          role="tab" aria-selected={activeTab === tab} id={`tab-${tab}`}
                          className={`flex-1 px-3 py-2.5 text-xs font-semibold capitalize transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500 ${
                            activeTab === tab
                              ? 'border-b-2 border-emerald-500 text-emerald-400'
                              : 'text-white/35 hover:text-white/60'
                          }`}>
                          {tab}
                        </button>
                      ))}
                    </div>

                    <div className="flex-1 overflow-auto p-4" style={{ minHeight: 0 }}
                      role="tabpanel" aria-labelledby={`tab-${activeTab}`}>

                      {/* ─ Zones tab ─ */}
                      {activeTab === 'zones' && (
                        <div className="space-y-2">
                          {/* §5.0.2 — Empty zones: explicit message, no invented points */}
                          {(run.zones?.length ?? 0) === 0 ? (
                            <div className="rounded-xl border border-white/6 bg-white/3 p-5 text-center">
                              <p className="text-sm text-white/40 font-medium">No inspection candidates</p>
                              <p className="mt-1.5 text-xs text-white/25 leading-5">
                                No zones exceeded the priority and size thresholds for this scene.
                                This does not confirm the absence of issues — it indicates no anomalies
                                crossed the detection threshold. Field verification is still recommended.
                              </p>
                            </div>
                          ) : (
                            <>
                              <p className="mb-3 text-[11px] text-white/30">
                                Ranked by relative spectral-anomaly score · P95 threshold
                              </p>
                              {/* Zone list rows — click row → fly map to polygon (PDF §5.0.2) */}
                              {mapZones.slice(0, 50).map((zone, i) => (
                                <button key={zone.zone_id} type="button"
                                  ref={el => {
                                    if (el) zoneRowRefs.current.set(zone.zone_id, el)
                                    else zoneRowRefs.current.delete(zone.zone_id)
                                  }}
                                  onClick={() => {
                                    const toggling = activeZone?.zone_id === zone.zone_id
                                    setActiveZone(toggling ? null : zone)
                                    // PDF §5.0.2 — push id to ZoneMap so it flies + highlights the polygon
                                    setExternalZoneId(toggling ? null : zone.zone_id)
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
                                    {(zone.approx_area_m2 ?? 0) > 0 && (
                                      <span>{((zone.approx_area_m2 ?? 0) / 10000).toFixed(1)} ha</span>
                                    )}
                                  </div>
                                  <div className="mt-1.5 flex items-center gap-2">
                                    <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/6" aria-hidden="true">
                                      <div className="h-full rounded-full bg-red-400/60"
                                        style={{ width: `${Math.min(100, zone.mean_risk * 25)}%` }} />
                                    </div>
                                    <span className="text-[10px] text-white/30">{zone.mean_risk.toFixed(2)}</span>
                                  </div>
                                </button>
                              ))}

                              {/* §3.0.1 — "Why this zone?" detail card */}
                              {activeZone && (
                                <div className="mt-2">
                                  <ZoneDetailCard zone={activeZone} onClose={() => setActiveZone(null)} />
                                </div>
                              )}

                              {(run.zones?.length ?? 0) > 50 && (
                                <p className="pt-1 text-center text-xs text-white/25">
                                  +{(run.zones?.length ?? 0) - 50} more zones in the downloaded CSV
                                </p>
                              )}

                              {/* §6 — Only show download buttons when artifact URL is in manifest */}
                              {zonesCsv && (
                                <a href={artifactHref(zonesCsv)} download={zonesCsv.name}
                                  className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-white/8 bg-white/4 py-2.5 text-xs font-semibold text-white/50 hover:bg-white/7 hover:text-white/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                                  <Download className="h-3.5 w-3.5" aria-hidden="true" /> Download Results (CSV)
                                </a>
                              )}
                              {zonesGeoJson && (
                                <a href={artifactHref(zonesGeoJson)} download={zonesGeoJson.name}
                                  className="flex w-full items-center justify-center gap-2 rounded-lg border border-white/8 bg-white/4 py-2.5 text-xs font-semibold text-white/50 hover:bg-white/7 hover:text-white/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">
                                  <Download className="h-3.5 w-3.5" aria-hidden="true" /> Download Results (GeoJSON)
                                </a>
                              )}
                            </>
                          )}
                        </div>
                      )}

                      {/* ─ Files tab ─ */}
                      {activeTab === 'files' && (
                        <div className="space-y-1.5">
                          <p className="mb-3 text-[11px] text-white/30">
                            Only files listed in the run manifest are available for download.
                            Never includes the original source file.
                          </p>
                          {(run.artifacts ?? []).length === 0 ? (
                            <p className="text-sm text-white/30">No downloadable artifacts for this run.</p>
                          ) : (
                            (run.artifacts ?? []).map(a => <ArtifactRow key={a.relative_path} artifact={a} />)
                          )}
                        </div>
                      )}

                      {/* ─ Provenance tab ─ */}
                      {activeTab === 'provenance' && (
                        <div className="space-y-3">
                          <ProvenanceBlock label="Run ID"     value={run.run_id} mono />
                          <ProvenanceBlock label="Sensor"     value={run.sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager'} />
                          {run.scene_id && <ProvenanceBlock label="Scene"   value={run.scene_id} />}
                          {run.created_at && <ProvenanceBlock label="Created" value={run.created_at} />}
                          {run.updated_at && <ProvenanceBlock label="Updated" value={run.updated_at} />}
                          {/* §4 — Planet Tanager label: persistent, never abbreviate, never an accreditation */}
                          {run.sensor === 'planet_tanager' && (
                            <div className="rounded-lg border border-violet-500/20 bg-violet-500/8 p-3 text-xs text-violet-300/80">
                              <span className="font-bold">Method note: </span>
                              Proposed TRUST-inspired — new independent implementation.
                              Not the original TRUST program and not an accreditation.
                            </div>
                          )}
                          {(run.warnings?.length ?? 0) > 0 && (
                            <div>
                              <p className="mb-1.5 text-[11px] font-bold uppercase tracking-widest text-white/30">Warnings</p>
                              <ul className="space-y-1">
                                {run.warnings!.map(w => (
                                  <li key={w} className="flex items-start gap-1.5 text-xs text-amber-400/70">
                                    <span className="mt-0.5 shrink-0 text-amber-500" aria-hidden="true">·</span>{w}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {run.provenance && (
                            <details className="rounded-lg border border-white/6 bg-white/3 p-3 text-xs">
                              <summary className="cursor-pointer font-semibold text-white/40 hover:text-white/70">
                                Raw provenance JSON
                              </summary>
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
            )}
          </main>
        </div>
      </div>

      {/* §6 — Spectral Atlas dialog — proper role="dialog" with focus trap */}
      {atlasOpen && atlas && run && (
        <AtlasDialog
          atlas={atlas}
          runId={run.run_id}
          sensor={run.sensor}
          onClose={closeAtlas}
        />
      )}
    </>
  )
}

/* ─── Sub-components ────────────────────────────────────────────────────────── */
function MetaRow({ label, value, active }: { label: string; value: string; active: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-[10px] text-white/25">{label}</span>
      <span className={`text-right text-[11px] font-medium ${active ? 'text-white/60' : 'text-white/35'}`}>{value}</span>
    </div>
  )
}

function ProvenanceBlock({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <p className="mb-0.5 text-[10px] font-bold uppercase tracking-widest text-white/25">{label}</p>
      <p className={`break-all text-xs ${mono ? 'font-mono text-white/50' : 'text-white/60'}`}>{value}</p>
    </div>
  )
}
