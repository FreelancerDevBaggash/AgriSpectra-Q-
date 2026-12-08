'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, ArrowRight, Check, ChevronRight, Download, FileImage,
  Info, Layers, LayoutGrid, Loader2, RefreshCw, RotateCcw, Satellite, Upload, X, Zap, Sparkles,
  MapPin, BarChart3, Search, Filter, ChevronDown, ChevronUp, PanelLeftClose, PanelLeftOpen,
  ZoomIn, ZoomOut, ExternalLink,
} from 'lucide-react'
import ZoneMap, { type MapZone } from '@/components/ZoneMap'
import {
  artifactHref, findArtifact, getExperiment, getGeoJson, uploadScene,
  type ExperimentStatus, type RunArtifact, type SensorId, type UploadProgress,
} from '@/lib/sensorRuns'
import { uploadChunked, type ChunkedUploadProgress } from '@/lib/chunkedUpload'
import { API_BASE } from '@/lib/config'

/* ─── Constants ─────────────────────────────────────────────────────────────── */
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024
const POLL_MS        = 2200
const ACCEPT: Record<SensorId, string> = {
  enmap:          '.tif,.tiff',
  planet_tanager: '.h5,.hdf5',
}

/* ─── Sensor definitions ─────────────────────────────────────────────────────── */
interface SensorDef {
  id:          SensorId
  name:        string
  shortName:   string
  agency:      string
  resolution:  string
  bands:       string
  format:      string
  extensions:  string
  /* brand-token classes */
  accentText:   string   // e.g. text-primary-700
  accentBg:     string   // e.g. bg-primary-50
  accentBorder: string   // e.g. border-primary-200
  accentBtn:    string   // button class
  Icon: React.FC<{ className?: string }>
}

const SENSORS: SensorDef[] = [
  {
    id: 'enmap',
    name: 'EnMAP',
    shortName: 'EnMAP',
    agency: 'DLR / ESA',
    resolution: '30 m GSD',
    bands: '224 spectral bands',
    format: 'GeoTIFF L2A · CRS required',
    extensions: '.tif / .tiff',
    accentText:   'text-primary-700',
    accentBg:     'bg-primary-50',
    accentBorder: 'border-primary-200',
    accentBtn:    'bg-primary-600 hover:bg-primary-500 text-white shadow-sm hover:shadow-glow-primary focus-visible:ring-primary-500',
    Icon: ({ className }) => (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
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
    resolution: '5.4 m GSD',
    bands: '400+ spectral channels',
    format: 'HDF5 · HDFEOS/HYP structure',
    extensions: '.h5 / .hdf5',
    accentText:   'text-teal-700',
    accentBg:     'bg-teal-50',
    accentBorder: 'border-teal-200',
    accentBtn:    'bg-teal-500 hover:bg-teal-400 text-white shadow-sm hover:shadow-glow-teal focus-visible:ring-teal-500',
    Icon: ({ className }) => (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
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

/* ─── Helpers ───────────────────────────────────────────────────────────────── */
function formatBytes(b: number): string {
  if (b < 1024 * 1024)           return `${(b / 1024).toFixed(0)} KB`
  if (b < 1024 * 1024 * 1024)   return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function httpErrorMessage(status: number, sensor: SensorId | null): string {
  switch (status) {
    case 400: return sensor === 'enmap'
      ? 'EnMAP requires a GeoTIFF (.tif/.tiff) L2A scene with a valid CRS. Check the file and retry.'
      : 'Planet Tanager requires an HDF5 (.h5/.hdf5) HDFEOS/HYP scene. Check the file and retry.'
    case 413: return `File exceeds the server limit (max ${formatBytes(MAX_FILE_BYTES)}). Choose a smaller scene.`
    case 415: return 'File extension does not match the selected sensor. Sensor selection kept — choose a file with the correct extension.'
    case 422: return sensor === 'planet_tanager'
      ? 'File structure invalid: Planet Tanager requires an HDF5 file with HDFEOS/GRIDS/HYP structure, valid band data, and epsg_code. Check the file and retry.'
      : 'File structure invalid: the spectral engine requires at least 32 bands. Check the file is not truncated and retry.'
    case 404: return 'Run not found on the server. It may have expired — retry the upload.'
    case 429: return 'The analysis queue is currently full. Wait a moment for the previous run to complete, then retry.'
    case 500: return 'The analysis worker encountered an error. Note the Run ID and contact support if it persists.'
    case 503: return 'The analysis worker could not be started. The server may be overloaded — retry in a few seconds.'
    default:  return `Server returned HTTP ${status}. Check your connection and retry.`
  }
}

function toMapZones(zones: ExperimentStatus['zones']): MapZone[] {
  const uniqueZones = new Map<string, MapZone>()
  for (const [i, z] of (zones ?? []).entries()) {
    const zone: MapZone = {
      zone_id:           String(z.zone_id ?? `zone-${i + 1}`),
      priority_rank:     Number(z.priority_rank ?? z.rank ?? i + 1),
      rank:              Number(z.rank ?? z.priority_rank ?? i + 1),
      priority_category: String(z.priority_category ?? 'HIGH PRIORITY'),
      mean_risk:         Number(z.mean_risk ?? 0),
      max_risk:          Number(z.max_risk ?? z.mean_risk ?? 0),
      pixel_count:       Number(z.pixel_count ?? 0),
      approx_area_m2:    Number(z.approx_area_m2 ?? 0),
      recommendation:    String(z.recommendation ?? 'Inspection candidate. Field verification required.'),
      centroid_lon:      Number(z.centroid_lon ?? 0),
      centroid_lat:      Number(z.centroid_lat ?? 0),
    }
    if (!uniqueZones.has(zone.zone_id)) uniqueZones.set(zone.zone_id, zone)
  }
  return [...uniqueZones.values()]
}

function priorityColor(cat: string) {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'text-gold-700 bg-gold-50 border-gold-200'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'text-teal-700 bg-teal-50 border-teal-200'
  return 'text-surface-600 bg-surface-100 border-surface-200'
}

function priorityDot(cat: string) {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'bg-gold-500'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'bg-teal-500'
  return 'bg-surface-400'
}

function priorityLabel(cat: string) {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'VERY HIGH'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'MONITOR'
  return 'LOW'
}

function priorityLabelFull(cat: string) {
  const c = cat.toUpperCase()
  if (c.includes('HIGH') || c.includes('INSPECT')) return 'Inspection Priority: Very High (P95)'
  if (c.includes('MED')  || c.includes('MONITOR')) return 'Inspection Priority: Medium (P80)'
  return 'Inspection Priority: Low'
}

function stageBadge(stage: RunStage): { text: string; cls: string } {
  if (stage === 'done')       return { text: 'Complete',  cls: 'badge badge-live' }
  if (stage === 'error')      return { text: 'Failed',    cls: 'badge bg-red-50 text-red-700 border border-red-200' }
  if (stage === 'uploading')  return { text: 'Uploading', cls: 'badge bg-gold-50 text-gold-700 border border-gold-200' }
  if (stage === 'processing') return { text: 'Analyzing', cls: 'badge bg-gold-50 text-gold-700 border border-gold-200' }
  return { text: 'Ready', cls: 'badge bg-surface-100 text-surface-500 border border-surface-200' }
}

/* ─── Zone Tooltip (Compact) ─────────────────────────────────────────────────── */
function ZoneDetailCard({ zone, onClose }: { zone: MapZone & { threshold_type?: string }; onClose: () => void }) {
  const rank = zone.rank ?? zone.priority_rank
  const pCls = priorityColor(zone.priority_category)

  return (
    <div className="inline-flex items-center gap-2 rounded-lg border border-surface-200 bg-white/95 backdrop-blur-sm shadow-lg px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="font-mono text-xs font-bold text-surface-800">{zone.zone_id}</span>
        {rank != null && (
          <span className="text-[10px] text-surface-500">#{rank}</span>
        )}
        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${pCls}`}>
          <span className={`h-1 w-1 rounded-full ${priorityDot(zone.priority_category)}`} />
          {zone.priority_category}
        </span>
      </div>
      <button 
        type="button" 
        onClick={onClose} 
        aria-label="Close zone tooltip"
        className="btn-ghost p-1 h-5 w-5 rounded hover:bg-surface-100"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}

/* ─── Atlas Dialog ───────────────────────────────────────────────────────────── */
function AtlasDialog({ atlas, runId, sensor, onClose }: {
  atlas: RunArtifact; runId: string; sensor: SensorId; onClose: () => void
}) {
  const dialogRef   = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const titleId     = `atlas-title-${runId}`
  const [imageLoaded, setImageLoaded] = useState(false)
  const [imageError, setImageError] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number } | null>(null)

  useEffect(() => {
    closeBtnRef.current?.focus()
    const dialog = dialogRef.current
    if (!dialog) return
    const focusable = () =>
      Array.from(dialog.querySelectorAll<HTMLElement>('button,[href],input,[tabindex]:not([tabindex="-1"])'))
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

  const sensorDef = SENSORS.find(s => s.id === sensor)
  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    setDownloadError(false)
    try {
      const res = await fetch(artifactHref(atlas))
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = atlas.name
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch {
      setDownloadError(true)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-900/70 p-2 sm:p-4 backdrop-blur-sm animate-fadeIn"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="flex h-[92dvh] max-h-[96dvh] w-[96vw] max-w-screen-2xl flex-col overflow-hidden rounded-xl sm:rounded-2xl bg-white shadow-2xl border border-surface-300 animate-slideUp">

        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-2 sm:gap-4 border-b border-surface-200 bg-gradient-to-r from-surface-50 to-white px-3 sm:px-6 py-3 sm:py-4">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            {sensorDef && (
              <div className={`flex h-8 w-8 sm:h-10 sm:w-10 items-center justify-center rounded-lg sm:rounded-xl ${sensorDef.accentBg} ${sensorDef.accentBorder} border`}>
                <sensorDef.Icon className={`h-4 w-4 sm:h-5 sm:w-5 ${sensorDef.accentText}`} />
              </div>
            )}
            <div className="min-w-0">
              <h2 id={titleId} className="text-base sm:text-lg font-bold text-surface-900 flex items-center gap-2">
                <FileImage className="h-4 w-4 sm:h-5 sm:w-5 text-surface-500 shrink-0" />
                <span className="truncate">Spectral Atlas</span>
              </h2>
              <p className="mt-0.5 text-xs text-surface-500 truncate">
                {sensorDef?.name} · <span className="font-mono">{runId}</span>
              </p>
            </div>
          </div>
          <button ref={closeBtnRef} type="button" onClick={onClose} aria-label="Close spectral atlas"
            className="btn-ghost mt-0.5 h-8 w-8 sm:h-9 sm:w-9 rounded-lg p-0 flex items-center justify-center hover:bg-surface-100 transition-colors shrink-0">
            <X className="h-4 w-4 sm:h-5 sm:w-5" />
          </button>
        </div>

        {/* Science notice */}
        <div className="shrink-0 flex items-start gap-2 border-b border-gold-200 bg-gold-50 px-3 sm:px-6 py-2 sm:py-3 text-xs text-surface-700">
          <Info className="mt-px h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0 text-gold-600" />
          <span className="leading-5 text-xs sm:text-sm">
            <strong>Relative spectral priority</strong> derived from scene statistics only —{' '}
            <strong className="text-gold-800">not an agronomic diagnosis.</strong>
            {sensor === 'planet_tanager' && (
              <span className="ml-1 font-semibold text-teal-700">
                Proposed TRUST-inspired implementation.
              </span>
            )}
            {' '}Field verification required.
          </span>
        </div>

        {/* Atlas preview */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-900">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-surface-900/95 px-3 py-2 sm:px-5">
            <div className="min-w-0 text-[11px] text-white/60">
              <span className="font-medium text-white/85">Full-resolution preview</span>
              {imageDimensions && <span className="ml-2 font-mono">{imageDimensions.width.toLocaleString()} × {imageDimensions.height.toLocaleString()} px</span>}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button type="button" onClick={() => setZoom(value => Math.max(0.75, +(value - 0.25).toFixed(2)))} disabled={zoom <= 0.75 || imageError}
                aria-label="Zoom out" title="Zoom out" className="flex h-8 w-8 items-center justify-center rounded-md border border-white/15 text-white/80 transition hover:bg-white/10 disabled:opacity-35">
                <ZoomOut className="h-4 w-4" />
              </button>
              <button type="button" onClick={() => setZoom(1)} disabled={zoom === 1 || imageError}
                aria-label={`Reset zoom, currently ${Math.round(zoom * 100)} percent`} className="min-w-14 rounded-md px-2 py-1.5 font-mono text-[11px] text-white/70 transition hover:bg-white/10 disabled:cursor-default">
                {Math.round(zoom * 100)}%
              </button>
              <button type="button" onClick={() => setZoom(value => Math.min(2.5, +(value + 0.25).toFixed(2)))} disabled={zoom >= 2.5 || imageError}
                aria-label="Zoom in" title="Zoom in" className="flex h-8 w-8 items-center justify-center rounded-md border border-white/15 text-white/80 transition hover:bg-white/10 disabled:opacity-35">
                <ZoomIn className="h-4 w-4" />
              </button>
              <a href={artifactHref(atlas)} target="_blank" rel="noreferrer" aria-label="Open original atlas in a new tab" title="Open original"
                className="ml-1 flex h-8 w-8 items-center justify-center rounded-md border border-white/15 text-white/80 transition hover:bg-white/10">
                <ExternalLink className="h-4 w-4" />
              </a>
            </div>
          </div>

          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3 sm:p-6">
            <div className="relative flex min-h-full min-w-full items-center justify-center">
              {!imageLoaded && !imageError && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <Loader2 className="h-7 w-7 animate-spin text-primary-400" aria-label="Loading atlas preview" />
                </div>
              )}
              {imageError ? (
                <div className="flex max-w-md flex-col items-center gap-4 rounded-xl border border-white/15 bg-surface-800 p-7 text-center sm:p-10">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-gold-400/10 text-gold-400">
                    <AlertTriangle className="h-6 w-6" />
                  </div>
                  <div className="space-y-1.5">
                    <p className="text-sm font-semibold text-white">Atlas preview unavailable</p>
                    <p className="text-xs leading-relaxed text-white/60">The original image may still be downloadable, or you can retry loading the preview.</p>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    <button type="button" onClick={() => { setImageError(false); setImageLoaded(false) }} className="btn-outline gap-1.5 px-4 py-2 text-sm">
                      <RotateCcw className="h-3.5 w-3.5" /> Retry preview
                    </button>
                    <button type="button" onClick={handleDownload} disabled={downloading} className="btn-outline gap-1.5 px-4 py-2 text-sm">
                      <Download className="h-3.5 w-3.5" /> Download image
                    </button>
                  </div>
                </div>
              ) : (
                <img
                  src={artifactHref(atlas)}
                  alt={`Spectral priority atlas for ${sensorDef?.name} run ${runId}. Relative spectral anomaly visualization — not an agricultural diagnosis.`}
                  className={`rounded-lg border border-white/10 object-contain shadow-2xl transition-opacity duration-300 ${imageLoaded ? 'opacity-100' : 'opacity-0'}`}
                  style={{ width: zoom === 1 ? 'auto' : `${zoom * 100}%`, maxWidth: zoom === 1 ? '100%' : 'none', maxHeight: zoom === 1 ? '100%' : 'none' }}
                  onLoad={event => {
                    setImageLoaded(true)
                    setImageDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
                  }}
                  onError={() => setImageError(true)}
                />
              )}
            </div>
          </div>
        </div>

        {/* Footer - Mobile optimized */}
        <div className="shrink-0 border-t border-surface-200 bg-white">
          {/* Info row - Collapsible on mobile */}
          <div className="flex flex-wrap items-center gap-x-3 sm:gap-x-4 gap-y-1 sm:gap-y-2 px-3 sm:px-6 py-2 sm:py-3 text-xs text-surface-500 border-b border-surface-100">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-semibold text-surface-700 shrink-0">File:</span>
              <code className="font-mono text-surface-600 truncate text-xs">{atlas.name}</code>
            </div>
            {atlas.size_bytes > 0 && (
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-surface-700">Size:</span>
                <span className="tabular-nums">{formatBytes(atlas.size_bytes)}</span>
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <span className="font-semibold text-surface-700">Format:</span>
              <span className="hidden sm:inline">PNG · High-resolution</span>
              <span className="sm:hidden">PNG</span>
            </div>
          </div>

          {downloadError && (
            <p role="alert" className="px-3 pt-2 text-xs text-red-700 sm:px-6">Download failed. Check your connection and try again.</p>
          )}
          {/* Action buttons - Stack on mobile */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 px-3 sm:px-6 py-3 sm:py-4">
            <p className="text-[11px] text-surface-400 leading-relaxed max-w-md hidden sm:block">
              This atlas shows spectral priority zones overlaid on the scene. Warmer colors indicate higher relative anomaly scores.
            </p>
            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto">
              <button type="button" onClick={onClose}
                className="btn-ghost text-sm px-4 py-2.5 sm:py-2 rounded-lg hover:bg-surface-100 transition-colors order-2 sm:order-1">
                Close
              </button>
              <button 
                type="button" 
                onClick={handleDownload}
                disabled={downloading}
                className={`btn ${sensorDef?.accentBtn || 'btn-primary'} text-sm px-4 py-2.5 sm:py-2 gap-2 shadow-md hover:shadow-lg transition-all order-1 sm:order-2 ${
                  downloading ? 'opacity-60 cursor-wait' : ''
                }`}>
                {downloading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Downloading…
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4" />
                    Download PNG
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ─── Progress bar ───────────────────────────────────────────────────────────── */
function ProgressBar({ progress }: { progress: UploadProgress | null }) {
  const [speed, setSpeed] = useState<number>(0)
  const [eta, setEta] = useState<number>(0)
  const lastUpdate = useRef({ bytes: 0, time: Date.now() })

  useEffect(() => {
    if (!progress) return
    const now = Date.now()
    const timeDiff = (now - lastUpdate.current.time) / 1000 // seconds
    const bytesDiff = progress.bytesSent - lastUpdate.current.bytes
    
    if (timeDiff > 0.5) { // Update every 0.5s
      const currentSpeed = bytesDiff / timeDiff // bytes per second
      setSpeed(currentSpeed)
      
      if (progress.bytesTotal > 0 && currentSpeed > 0) {
        const remaining = progress.bytesTotal - progress.bytesSent
        setEta(remaining / currentSpeed)
      }
      
      lastUpdate.current = { bytes: progress.bytesSent, time: now }
    }
  }, [progress])

  const formatSpeed = (bytesPerSec: number) => {
    if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
    if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`
    return `${bytesPerSec.toFixed(0)} B/s`
  }

  const formatEta = (seconds: number) => {
    if (seconds < 60) return `${Math.ceil(seconds)}s`
    if (seconds < 3600) return `${Math.ceil(seconds / 60)}m`
    return `${Math.ceil(seconds / 3600)}h`
  }

  return (
    <div className="space-y-1.5">
      {progress?.percent != null ? (
        <div className="progress-track" role="progressbar" aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
          <div className="progress-fill bg-primary-500 transition-all duration-300" style={{ width: `${progress.percent}%` }} />
        </div>
      ) : (
        <div className="progress-track" role="progressbar" aria-label="Uploading…">
          <div className="progress-fill w-1/3 animate-progress-bar bg-primary-400" />
        </div>
      )}
      {progress && (
        <div className="flex items-center justify-between text-[11px] text-surface-500">
          <div className="flex items-center gap-2 tabular-nums">
            <span className="font-semibold text-surface-700">
              {formatBytes(progress.bytesSent)}
              {progress.bytesTotal > 0 ? ` / ${formatBytes(progress.bytesTotal)}` : ''}
            </span>
            {progress.percent != null && (
              <span className="text-primary-600 font-bold">· {progress.percent}%</span>
            )}
          </div>
          <div className="flex items-center gap-2 tabular-nums">
            {speed > 0 && <span className="text-teal-600">{formatSpeed(speed)}</span>}
            {eta > 0 && eta < 7200 && <span className="text-gold-600">ETA {formatEta(eta)}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

/* ─── Scene Summary Card (Collapsible) - Replaces upload panel after results ─── */
function SceneSummaryCard({ sensor, state, collapsed, onToggle }: {
  sensor: SensorDef
  state: SensorRunState
  collapsed: boolean
  onToggle: () => void
}) {
  if (!state.run || !state.enabled) return null
  
  const { run, file } = state
  const sceneId = run.scene_id ?? run.scenes?.[0] ?? 'Unknown'
  const created = run.created_at ? new Date(run.created_at).toLocaleString() : null
  
  return (
    <div className={`rounded-xl border-2 ${sensor.accentBorder} ${sensor.accentBg} overflow-hidden`}>
      {/* Header - always visible */}
      <button
        type="button"
        onClick={onToggle}
        className="w-full flex items-center justify-between gap-2 px-4 py-3 hover:bg-opacity-80 transition-colors">
        <div className="flex items-center gap-2 min-w-0">
          <sensor.Icon className={`h-4 w-4 ${sensor.accentText} shrink-0`} />
          <div className="min-w-0 text-left">
            <p className="text-sm font-bold text-surface-900 truncate">{sensor.name} Result</p>
            <p className="text-[10px] text-surface-500 truncate font-mono">{run.run_id}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="badge badge-live text-[10px]">Complete</span>
          {collapsed ? <ChevronDown className="h-4 w-4 text-surface-400" /> : <ChevronUp className="h-4 w-4 text-surface-400" />}
        </div>
      </button>
      
      {/* Expandable content */}
      {!collapsed && (
        <div className="border-t border-surface-200 bg-white p-4 space-y-3">
          <div className="space-y-2 text-xs">
            <div>
              <span className="font-semibold text-surface-500">Scene:</span>
              <span className="ml-2 text-surface-700">{sceneId}</span>
            </div>
            
            {file && (
              <div>
                <span className="font-semibold text-surface-500">Original File:</span>
                <span className="ml-2 text-surface-700 font-mono text-[11px]">{file.name}</span>
                <p className="ml-2 mt-0.5 text-[10px] text-surface-400 italic">
                  ({formatBytes(file.size)}) — File not stored after analysis (privacy)
                </p>
              </div>
            )}
            
            {!file && (
              <div>
                <span className="font-semibold text-surface-500">Original File:</span>
                <span className="ml-2 text-surface-400 italic text-[11px]">Not retained (privacy policy)</span>
              </div>
            )}
            
            {created && (
              <div>
                <span className="font-semibold text-surface-500">Analysis Date:</span>
                <span className="ml-2 text-surface-700">{created}</span>
              </div>
            )}
            
            <div>
              <span className="font-semibold text-surface-500">Zones Detected:</span>
              <span className="ml-2 text-surface-700 font-bold">{run.zones?.length ?? 0}</span>
            </div>
            
            {run.status && (
              <div>
                <span className="font-semibold text-surface-500">Status:</span>
                <span className={`ml-2 ${run.status === 'completed' ? 'text-primary-600' : 'text-gold-600'}`}>
                  {run.status.charAt(0).toUpperCase() + run.status.slice(1)}
                </span>
              </div>
            )}
          </div>
          
          <div className="pt-2 border-t border-surface-100">
            <p className="text-[10px] text-surface-400 leading-relaxed">
              Demo scenes use pre-computed results for instant playback. For fresh analysis, use the sensor panels below.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

/* ─── Sensor Run Panel ───────────────────────────────────────────────────────── */
function SensorRunPanel({ sensor, state, onToggle, onFile, onAnalyze, onRetry, onCancel, onClearFile, onOpenAtlas, atlasBtnRef, globalBusy }: {
  sensor:       SensorDef
  state:        SensorRunState
  onToggle:     () => void
  onFile:       (f: File | undefined) => void
  onAnalyze:    () => void
  onRetry:      () => void
  onCancel:     () => void
  onClearFile:  () => void
  onOpenAtlas:  () => void
  atlasBtnRef:  React.RefObject<HTMLButtonElement | null>
  globalBusy:   boolean
}) {
  const fileRef  = useRef<HTMLInputElement>(null)
  const { enabled, file, stage, progress, run, error } = state
  const busy       = stage === 'uploading' || stage === 'processing'
  const badge      = stageBadge(stage)
  const atlas      = run ? findArtifact(run, 'spectral_atlas.png') : undefined
  const canAnalyze = enabled && !!file && stage === 'idle' && !globalBusy

  return (
    <div className={`rounded-xl border transition-all duration-200 overflow-hidden ${
      enabled
        ? `${sensor.accentBorder} ${sensor.accentBg}`
        : 'border-surface-200 bg-white opacity-70 hover:opacity-100'
    }`}>

      {/* Header toggle */}
      <button type="button" onClick={onToggle} aria-pressed={enabled}
        aria-label={`${enabled ? 'Deselect' : 'Select'} ${sensor.name}`}
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500">

        <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
          enabled ? `${sensor.accentBorder} ${sensor.accentText}` : 'border-surface-200 bg-surface-100 text-surface-400'
        }`}>
          <sensor.Icon className="h-5 w-5" />
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className={`text-sm font-bold ${enabled ? 'text-surface-900' : 'text-surface-500'}`}>{sensor.name}</span>
            <span className={badge.cls}>{badge.text}</span>
          </div>
          <p className="text-[11px] text-surface-500">{sensor.agency} · {sensor.resolution} · {sensor.bands}</p>
        </div>

        <div className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-all ${
          enabled ? 'border-primary-400 bg-primary-500' : 'border-surface-300 bg-white'
        }`}>
          {enabled && <Check className="h-3 w-3 text-white" />}
        </div>
      </button>

      {/* Expanded body */}
      {enabled && (
        <div className="border-t border-surface-200">
          {/* Format info strip */}
          <div className="flex items-center gap-2 bg-white px-4 py-2 border-b border-surface-100">
            <Layers className={`h-3.5 w-3.5 shrink-0 ${sensor.accentText}`} />
            <span className="text-[11px] text-surface-500">{sensor.format}</span>
            <code className={`ml-auto text-[10px] font-mono font-bold ${sensor.accentText}`}>{sensor.extensions}</code>
          </div>

          <div className="p-4 space-y-3">
            {/* Drop zone */}
            <div
              role="region" aria-label={`File drop zone for ${sensor.name}`}
              onDragOver={e => e.preventDefault()}
              onDrop={e => { e.preventDefault(); onFile(e.dataTransfer.files?.[0]) }}
              onClick={() => !busy && fileRef.current?.click()}
              className={`relative flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border-2 border-dashed p-5 transition-all duration-200 ${
                file
                  ? `${sensor.accentBorder} ${sensor.accentBg}`
                  : 'border-surface-300 bg-surface-50 hover:border-primary-300 hover:bg-primary-50/40'
              } ${busy ? 'pointer-events-none opacity-60' : ''}`}>

              <input ref={fileRef} id={`file-input-${sensor.id}`} type="file" className="sr-only"
                accept={ACCEPT[sensor.id]} disabled={busy}
                onChange={e => onFile(e.target.files?.[0])} />

              {file ? (
                <>
                  <div className={`flex h-10 w-10 items-center justify-center rounded-xl ${sensor.accentBg} ${sensor.accentText}`}>
                    <Satellite className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div className="text-center">
                    <p className="max-w-[200px] truncate text-sm font-semibold text-surface-900">{file.name}</p>
                    <p className="text-xs text-surface-400">{formatBytes(file.size)}</p>
                    <p className="mt-0.5 text-[10px] text-surface-400 italic">Client format check only — server is final authority</p>
                  </div>
                  {!busy && (
                    <div className="flex gap-2">
                      <button type="button" onClick={e => { e.stopPropagation(); onClearFile() }}
                        className="btn-ghost text-xs px-3 py-1.5 rounded-lg text-red-600 hover:bg-red-50 hover:text-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                        Remove
                      </button>
                      <button type="button" onClick={e => { e.stopPropagation(); fileRef.current?.click() }}
                        className="btn-outline text-xs px-3 py-1.5">
                        Replace
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-surface-100 text-surface-400">
                    <Upload className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-medium text-surface-500">Drop {sensor.shortName} file here</p>
                  <p className="text-xs text-surface-400">{sensor.extensions} · up to {formatBytes(MAX_FILE_BYTES)}</p>
                  <span className="btn-outline text-xs px-3 py-1.5 pointer-events-none">Browse files</span>
                </>
              )}
            </div>

            {/* Error */}
            {error && stage !== 'done' && (
              <div role="alert" aria-live="polite"
                className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-500" />
                <span>{error}</span>
              </div>
            )}

            {/* Upload progress */}
            {stage === 'uploading' && (
              <div className="rounded-xl border border-surface-200 bg-white p-3" aria-live="polite">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold text-surface-700">Transferring…</span>
                  <button type="button" onClick={onCancel}
                    className="text-[11px] text-surface-400 underline hover:text-red-600 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400">
                    Cancel
                  </button>
                </div>
                <ProgressBar progress={progress} />
              </div>
            )}

            {/* Processing */}
            {stage === 'processing' && run && (
              <div className="flex items-center gap-2 rounded-xl border border-gold-200 bg-gold-50 p-3"
                role="status" aria-live="polite">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-gold-600" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-surface-700">{run.phase ?? 'Analyzing scene…'}</p>
                  <p className="font-mono text-[10px] text-surface-400 truncate">{run.run_id}</p>
                </div>
              </div>
            )}

            {/* Done summary */}
            {stage === 'done' && run && (
              <div className="rounded-xl border border-primary-200 bg-primary-50 p-3 space-y-2"
                role="status" aria-live="polite">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="dot-live" />
                    <span className="text-xs font-bold text-primary-700">Analysis Complete</span>
                  </div>
                  <span className="font-mono text-[10px] text-primary-400 truncate max-w-[130px]">{run.run_id}</span>
                </div>
                <p className="text-[11px] text-primary-700">
                  <strong>{run.zones?.length ?? 0}</strong> inspection candidate{(run.zones?.length ?? 0) !== 1 ? 's' : ''}
                  {run.scene_id && <span className="text-primary-400 font-normal ml-1">· {run.scene_id}</span>}
                </p>
                {run.sensor === 'planet_tanager' && (
                  <p className="text-[10px] text-teal-700 font-semibold">
                    Proposed TRUST-inspired — new implementation, not original TRUST
                  </p>
                )}
                {atlas && (
                  <button ref={atlasBtnRef as React.RefObject<HTMLButtonElement>} type="button" onClick={onOpenAtlas}
                    className="btn btn-teal w-full text-xs py-2 gap-1.5 justify-center">
                    <FileImage className="h-3.5 w-3.5" /> Open Spectral Atlas
                  </button>
                )}
              </div>
            )}

            {/* Action button */}
            {stage === 'error' && (
              <button type="button" onClick={onRetry}
                className="btn btn-outline w-full text-sm py-2.5 text-red-600 border-red-200 hover:bg-red-50 hover:border-red-300 hover:text-red-700">
                <RotateCcw className="h-4 w-4" /> Retry
              </button>
            )}
            {stage !== 'done' && stage !== 'error' && (
              <button type="button" onClick={onAnalyze} disabled={!canAnalyze}
                aria-label={busy ? `Analyzing ${sensor.name}…` : `Analyze ${sensor.name} scene`}
                className={`btn w-full text-sm py-2.5 justify-center transition-all active:scale-[.98] focus:outline-none focus-visible:ring-2 ${sensor.accentBtn} disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none`}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
                {stage === 'uploading' ? 'Uploading…' : stage === 'processing' ? 'Analyzing…' : `Analyze ${sensor.shortName}`}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/* ─── Artifact row with image preview support ─────────────────────────────────── */
function ArtifactRow({ artifact }: { artifact: RunArtifact }) {
  const ext = artifact.name.split('.').pop()?.toUpperCase() ?? ''
  const isImage = ext === 'PNG' || ext === 'JPG' || ext === 'JPEG'
  const [showPreview, setShowPreview] = useState(false)
  
  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-surface-200 bg-surface-50 px-3 py-2.5 hover:bg-white transition-colors">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="chip shrink-0">{ext}</span>
          <span className="truncate text-xs text-surface-700">{artifact.name}</span>
          {/* Only show size when known — prod server doesn't return file sizes in the manifest */}
          {artifact.size_bytes > 0 && (
            <span className="shrink-0 text-[11px] text-surface-400">{formatBytes(artifact.size_bytes)}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isImage && (
            <button
              type="button"
              onClick={() => setShowPreview(true)}
              className="btn-outline text-xs px-2.5 py-1 gap-1"
              title="Preview image"
            >
              <FileImage className="h-3 w-3" /> Preview
            </button>
          )}
          <a 
            href={artifactHref(artifact)} 
            download={artifact.name} 
            className="btn-outline text-xs px-2.5 py-1 gap-1"
            title="Download file"
          >
            <Download className="h-3 w-3" /> Download
          </a>
        </div>
      </div>
      
      {/* Image Preview Modal */}
      {showPreview && isImage && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setShowPreview(false)}
        >
          <div 
            className="relative max-w-6xl max-h-[90vh] bg-white rounded-lg shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-surface-200 bg-surface-50">
              <div className="flex items-center gap-2">
                <FileImage className="h-4 w-4 text-primary-600" />
                <span className="text-sm font-semibold text-surface-900">{artifact.name}</span>
              </div>
              <div className="flex items-center gap-2">
                <a 
                  href={artifactHref(artifact)} 
                  download={artifact.name} 
                  className="btn-outline text-xs px-3 py-1.5 gap-1.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <Download className="h-3.5 w-3.5" /> Download
                </a>
                <button
                  type="button"
                  onClick={() => setShowPreview(false)}
                  className="btn-ghost p-1.5 rounded hover:bg-surface-100"
                  aria-label="Close preview"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            
            {/* Image */}
            <div className="overflow-auto max-h-[calc(90vh-60px)] bg-surface-100 p-4">
              <img 
                src={artifactHref(artifact)} 
                alt={artifact.name}
                className="max-w-full h-auto mx-auto rounded shadow-lg"
                style={{ maxHeight: 'calc(90vh - 100px)' }}
              />
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/* ─── Results Panel ──────────────────────────────────────────────────────────── */
function ResultsPanel({ sensor, state, externalZoneId, activeZone, activeTab, onTabChange, onExternalZone, onActiveZone, zoneRowRefs, onOpenAtlas }: {
  sensor:         SensorDef
  state:          SensorRunState
  externalZoneId: string | null
  activeZone:     MapZone | null
  activeTab:      'zones' | 'files' | 'provenance' | 'stats'
  onTabChange:    (t: 'zones' | 'files' | 'provenance' | 'stats') => void
  onExternalZone: (id: string | null) => void
  onActiveZone:   (z: MapZone | null) => void
  zoneRowRefs:    React.MutableRefObject<Map<string, HTMLButtonElement>>
  onOpenAtlas:    () => void
}) {
  const { run, geojson, loadingGeo } = state
  const [linkCopied, setLinkCopied] = useState(false)
  const [sceneStats, setSceneStats] = useState<any | null>(null)
  const [zoneSearch, setZoneSearch] = useState('')
  const [zoneFilter, setZoneFilter] = useState<'all' | 'high' | 'medium' | 'low'>('all')
  
  if (!run) return null
  const mapZones    = useMemo(() => toMapZones(run.zones), [run.zones])
  const zonesGeoJson = findArtifact(run, 'zones.geojson')
  const zonesCsv    = findArtifact(run, 'zones.csv')
  const atlas       = findArtifact(run, 'spectral_atlas.png')
  
  // Filter actual available files only - P0 fix for broken download links
  const availableFiles = useMemo(() => {
    if (!run.artifacts) return []
    // Only show files that actually exist and are downloadable
    const allowedExtensions = ['.csv', '.geojson', '.json', '.png']
    return run.artifacts.filter(art => {
      const ext = art.name.split('.').pop()?.toLowerCase()
      return ext && allowedExtensions.includes(`.${ext}`)
    })
  }, [run.artifacts])
  
  // Filter zones based on search and category
  const filteredZones = useMemo(() => {
    return mapZones.filter(z => {
      // Search filter
      const matchesSearch = !zoneSearch.trim() ||
        z.zone_id.toLowerCase().includes(zoneSearch.toLowerCase())
      
      // Category filter
      const matchesFilter =
        zoneFilter === 'all' ||
        (zoneFilter === 'high'   && (z.priority_category?.toLowerCase().includes('high') || z.priority_category?.toLowerCase().includes('inspect'))) ||
        (zoneFilter === 'medium' && (z.priority_category?.toLowerCase().includes('medium') || z.priority_category?.toLowerCase().includes('monitor'))) ||
        (zoneFilter === 'low'    && (!z.priority_category?.toLowerCase().includes('high') && !z.priority_category?.toLowerCase().includes('medium') && !z.priority_category?.toLowerCase().includes('inspect') && !z.priority_category?.toLowerCase().includes('monitor')))
      
      return matchesSearch && matchesFilter
    })
  }, [mapZones, zoneSearch, zoneFilter])
  
  // Load scene statistics
  useEffect(() => {
    if (!run || !run.run_id) return
    const sceneId = run.scene_id ?? run.scenes?.[0] ?? 'scene_01'
    const artifact = findArtifact(run, 'scene_statistics.json')
    if (!artifact) return // No artifact, skip loading
    
    fetch(artifactHref(artifact))
      .then(res => res.ok ? res.json() : null)
      .then(data => setSceneStats(data))
      .catch(() => setSceneStats(null))
  }, [run])

  const copyShareLink = useCallback(() => {
    if (!run) return
    const url = new URL(window.location.origin + '/sensor-upload')
    url.searchParams.set('run_id', run.run_id)
    url.searchParams.set('sensor', run.sensor)
    
    // Modern clipboard API with fallback
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url.toString())
        .then(() => {
          setLinkCopied(true)
          setTimeout(() => setLinkCopied(false), 2500)
        })
        .catch(() => {
          // Fallback to old method
          fallbackCopyToClipboard(url.toString())
        })
    } else {
      // Old browser fallback
      fallbackCopyToClipboard(url.toString())
    }
  }, [run])
  
  const fallbackCopyToClipboard = (text: string) => {
    const textArea = document.createElement('textarea')
    textArea.value = text
    textArea.style.position = 'fixed'
    textArea.style.left = '-999999px'
    textArea.style.top = '-999999px'
    document.body.appendChild(textArea)
    textArea.focus()
    textArea.select()
    
    try {
      const successful = document.execCommand('copy')
      if (successful) {
        setLinkCopied(true)
        setTimeout(() => setLinkCopied(false), 2500)
      } else {
        // Show manual copy dialog
        prompt('Copy this link manually (Ctrl+C):', text)
      }
    } catch (err) {
      prompt('Copy this link manually (Ctrl+C):', text)
    } finally {
      document.body.removeChild(textArea)
    }
  }

  // Calculate statistics
  const highCount = mapZones.filter(z => z.priority_category?.toLowerCase().includes('high') || z.priority_category?.toLowerCase().includes('inspect')).length
  const medCount = mapZones.filter(z => z.priority_category?.toLowerCase().includes('medium') || z.priority_category?.toLowerCase().includes('monitor')).length
  const avgRisk = mapZones.length ? (mapZones.reduce((a, z) => a + (z.mean_risk || 0), 0) / mapZones.length).toFixed(2) : '—'
  const totalPixels = mapZones.reduce((a, z) => a + (z.pixel_count || 0), 0)
  const totalArea = mapZones.reduce((a, z) => a + (z.approx_area_m2 || 0), 0)

  return (
    <div className="flex flex-1 flex-col overflow-hidden" style={{ minHeight: 0 }}>

      {/* Results header with key statistics */}
      <div className="border-b border-surface-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-bold ${sensor.accentBorder} ${sensor.accentBg} ${sensor.accentText}`}>
              <sensor.Icon className="h-3.5 w-3.5" />{sensor.name}
            </span>
            <span className="font-mono text-xs text-surface-400">{run.run_id}</span>
            {run.scene_id && <span className="text-xs text-surface-500">{run.scene_id}</span>}
            <span className={`text-xs font-semibold ${sensor.accentText}`}>
              {run.zones?.length ?? 0} inspection {(run.zones?.length ?? 0) === 1 ? 'candidate' : 'candidates'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {atlas && (
              <button
                type="button"
                onClick={onOpenAtlas}
                className="btn-outline text-xs px-3 py-1.5 gap-1.5 hover:border-teal-400 hover:bg-teal-50 transition-all">
                <FileImage className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Atlas</span>
              </button>
            )}
            <button
              type="button"
              onClick={copyShareLink}
              className="btn-outline text-xs px-3 py-1.5 gap-1.5 group hover:border-primary-400 hover:bg-primary-50 transition-all"
              title="Copy shareable link">
              {linkCopied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-primary-600" />
                  <span className="text-primary-600">Copied!</span>
                </>
              ) : (
                <>
                  <svg className="h-3.5 w-3.5 group-hover:text-primary-600 transition-colors" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
                  </svg>
                  <span className="hidden sm:inline">Share</span>
                </>
              )}
            </button>
          </div>
        </div>
        
        {/* Key stats summary bar with definitions */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 px-4 py-3 bg-gradient-to-br from-surface-50 to-white border-t border-surface-100">
          <div className="text-center group relative">
            <div className="text-lg font-bold text-gold-600">{highCount}</div>
            <div className="text-[10px] text-surface-500 uppercase tracking-wide">High Priority</div>
            <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-10 w-48 p-2 bg-surface-900 text-white text-[10px] rounded shadow-lg">
              Zones exceeding P95 threshold — top spectral anomaly candidates
            </div>
          </div>
          <div className="text-center group relative">
            <div className="text-lg font-bold text-surface-700">{totalPixels.toLocaleString()}</div>
            <div className="text-[10px] text-surface-500 uppercase tracking-wide">Total Pixels</div>
            <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-10 w-48 p-2 bg-surface-900 text-white text-[10px] rounded shadow-lg">
              Cumulative pixel count across all retained zones after filtering
            </div>
          </div>
          <div className="text-center group relative">
            <div className="text-lg font-bold text-surface-700">{(totalArea / 10000).toFixed(1)} ha</div>
            <div className="text-[10px] text-surface-500 uppercase tracking-wide">Total Area</div>
            <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-10 w-48 p-2 bg-surface-900 text-white text-[10px] rounded shadow-lg">
              Approximate area of all zones combined (hectares)
            </div>
          </div>
          <div className="text-center group relative">
            <div className="text-lg font-bold text-surface-700">{avgRisk}</div>
            <div className="text-[10px] text-surface-500 uppercase tracking-wide">Avg Spectral Score</div>
            <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-10 w-48 p-2 bg-surface-900 text-white text-[10px] rounded shadow-lg">
              Mean anomaly index — relative to scene statistics, not calibrated severity
            </div>
          </div>
        </div>
      </div>

      {/* Professional disclaimer - single persistent notice */}
      <div className="flex items-start gap-2 border-b border-gold-200 bg-gold-50 px-4 py-2.5 text-xs text-surface-700" aria-live="polite">
        <Info className="mt-px h-3.5 w-3.5 shrink-0 text-gold-600" />
        <span>
          <strong>Spectral priority ranking</strong> — relative anomaly detection within this scene. Not an agricultural diagnosis or disease confidence indicator. Field verification required before intervention.
          {run.sensor === 'planet_tanager' && (
            <span className="ml-1 text-teal-700 font-semibold">Proposed TRUST-inspired implementation.</span>
          )}
        </span>
      </div>

      {/* Map + side panel */}
      <div className="flex flex-1 flex-col lg:flex-row overflow-hidden" style={{ minHeight: 0 }}>

        {/* Map */}
        <div className="relative h-[360px] shrink-0 lg:h-auto lg:min-h-0 lg:flex-1" style={{ minWidth: 0 }}>
          {loadingGeo ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-surface-500" role="status" aria-live="polite">
              <Loader2 className="h-4 w-4 animate-spin text-primary-500" /> Loading zone geometry…
            </div>
          ) : geojson ? (
            <ZoneMap
              geojson={geojson} zones={mapZones}
              runId={run.run_id} scene={run.scene_id ?? run.run_id}
              height="100%"
              externalSelectedId={externalZoneId}
              onZoneSelect={zone => {
                onActiveZone(zone)
                onExternalZone(zone?.zone_id ?? null)
                if (zone) {
                  onTabChange('zones')
                  requestAnimationFrame(() => {
                    zoneRowRefs.current.get(zone.zone_id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
                  })
                }
              }}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 bg-surface-50">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-200 text-surface-400">
                <Layers className="h-7 w-7" />
              </div>
              <p className="text-sm text-surface-500">Zone geometry unavailable for this run.</p>
            </div>
          )}
        </div>

        {/* Right panel - with Stats tab */}
        <aside className="flex h-[28rem] w-full shrink-0 flex-col border-t border-surface-200 bg-white overflow-hidden lg:h-auto lg:w-72 xl:w-80 lg:shrink-0 lg:border-l lg:border-t-0" style={{ minHeight: 0 }}>
          <div className="flex border-b border-surface-200" role="tablist" aria-label="Results sections">
            {(['zones', 'stats', 'files', 'provenance'] as const).map(tab => (
              <button key={tab} type="button" onClick={() => onTabChange(tab)}
                role="tab" aria-selected={activeTab === tab}
                className={`flex-1 px-2 sm:px-3 py-2.5 text-[11px] sm:text-xs font-semibold capitalize transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500 ${
                  activeTab === tab
                    ? `border-b-2 ${sensor.id === 'enmap' ? 'border-primary-500 text-primary-700' : 'border-teal-500 text-teal-700'} bg-surface-50`
                    : 'text-surface-500 hover:text-surface-800 hover:bg-surface-50'
                }`}>
                {tab}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-2 scroll-smooth" style={{ minHeight: 0 }}>

            {/* Zones - Now with search, filter, and full list */}
            {activeTab === 'zones' && (
              <>
                {(run.zones?.length ?? 0) === 0 ? (
                  <div className="card p-5 text-center">
                    <p className="text-sm font-medium text-surface-600">No inspection candidates</p>
                    <p className="mt-1.5 text-xs text-surface-400 leading-5">
                      No zones exceeded the priority threshold. Field verification is still recommended.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Search and Filter Controls */}
                    <div className="space-y-2 pb-2 border-b border-surface-200">
                      {/* Search input */}
                      <div className="relative">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-surface-400" />
                        <input
                          type="text"
                          value={zoneSearch}
                          onChange={(e) => setZoneSearch(e.target.value)}
                          placeholder="Search by zone ID..."
                          className="w-full pl-9 pr-3 py-2 text-xs border border-surface-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-transparent"
                        />
                        {zoneSearch && (
                          <button
                            type="button"
                            onClick={() => setZoneSearch('')}
                            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 hover:bg-surface-100 rounded"
                            aria-label="Clear search">
                            <X className="h-3 w-3 text-surface-400" />
                          </button>
                        )}
                      </div>
                      
                      {/* Filter buttons */}
                      <div className="flex gap-1.5">
                        <span className="text-[10px] text-surface-400 self-center mr-1">
                          <Filter className="h-3 w-3 inline mr-1" />
                          Filter:
                        </span>
                        {(['all', 'high', 'medium', 'low'] as const).map(f => (
                          <button
                            key={f}
                            type="button"
                            onClick={() => setZoneFilter(f)}
                            className={`px-2 py-1 text-[10px] font-semibold rounded capitalize transition-colors ${
                              zoneFilter === f
                                ? 'bg-primary-100 text-primary-700 border border-primary-200'
                                : 'bg-surface-50 text-surface-500 border border-surface-200 hover:bg-surface-100'
                            }`}>
                            {f}
                          </button>
                        ))}
                      </div>
                      
                      {/* Results count */}
                      <p className="text-[11px] text-surface-400">
                        Showing {filteredZones.length} of {mapZones.length} zones · Ranked by spectral anomaly score (P95 threshold)
                      </p>
                    </div>
                    
                    {/* Zone list - all zones, no 50 limit */}
                    <div className="space-y-2 mt-2">
                      {filteredZones.length === 0 ? (
                        <div className="text-center py-8">
                          <p className="text-sm text-surface-500">No zones match your filters</p>
                          <button
                            type="button"
                            onClick={() => { setZoneSearch(''); setZoneFilter('all') }}
                            className="mt-2 text-xs text-primary-600 hover:text-primary-700 underline">
                            Clear all filters
                          </button>
                        </div>
                      ) : (
                        filteredZones.map((zone, i) => {
                          const pCls = priorityColor(zone.priority_category)
                          const isActive = activeZone?.zone_id === zone.zone_id
                          return (
                            <button key={zone.zone_id} type="button"
                              ref={el => { if (el) zoneRowRefs.current.set(zone.zone_id, el); else zoneRowRefs.current.delete(zone.zone_id) }}
                              onClick={() => {
                                const toggling = isActive
                                onActiveZone(toggling ? null : zone)
                                onExternalZone(toggling ? null : zone.zone_id)
                              }}
                              aria-pressed={isActive}
                              aria-label={`Zone ${zone.zone_id}, ${priorityLabel(zone.priority_category)}, rank ${zone.rank ?? i + 1}`}
                              className={`w-full rounded-xl border p-3 text-left transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${
                                isActive ? `${pCls} ring-2 ring-primary-300 shadow-md` : `border-surface-200 bg-white hover:border-surface-300 hover:bg-surface-50 hover:shadow-sm`
                              }`}>
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-xs font-bold text-surface-800">{zone.zone_id}</span>
                                <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold ${pCls}`}>
                                  <span className={`h-1.5 w-1.5 rounded-full ${priorityDot(zone.priority_category)}`} />
                                  {priorityLabel(zone.priority_category)}
                                </span>
                              </div>
                              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-surface-400">
                                <span>Rank #{zone.rank ?? i + 1}</span>
                                <span>{Number(zone.pixel_count).toLocaleString()} px</span>
                                {(zone.approx_area_m2 ?? 0) > 0 && <span>{((zone.approx_area_m2 ?? 0) / 10000).toFixed(1)} ha</span>}
                              </div>
                              <div className="mt-2 flex items-center gap-2">
                                <div className="progress-track h-1.5 flex-1" aria-hidden="true">
                                  <div className="progress-fill bg-gold-400" style={{ width: `${Math.min(100, zone.mean_risk * 25)}%` }} />
                                </div>
                                <span className="text-[10px] text-surface-400">{zone.mean_risk.toFixed(2)}</span>
                              </div>
                            </button>
                          )
                        })
                      )}
                    </div>
                    {activeZone && (
                      <div className="absolute top-2 left-2 right-2 z-10 pointer-events-auto">
                        <ZoneDetailCard zone={activeZone} onClose={() => onActiveZone(null)} />
                      </div>
                    )}
                    {zonesCsv && (
                      <a href={artifactHref(zonesCsv)} download={zonesCsv.name}
                        className="btn btn-outline w-full text-xs py-2 gap-1.5 justify-center mt-3">
                        <Download className="h-3.5 w-3.5" /> Download Complete CSV ({mapZones.length} zones)
                      </a>
                    )}
                    {zonesGeoJson && (
                      <a href={artifactHref(zonesGeoJson)} download={zonesGeoJson.name}
                        className="btn btn-outline w-full text-xs py-2 gap-1.5 justify-center">
                        <Download className="h-3.5 w-3.5" /> Download GeoJSON
                      </a>
                    )}
                  </>
                )}
              </>
            )}
            
            {/* Stats Tab - New comprehensive statistics */}
            {activeTab === 'stats' && (
              <div className="space-y-3">
                <div className="card p-4 space-y-3">
                  <h3 className="text-sm font-bold text-surface-900 flex items-center gap-2">
                    <BarChart3 className="h-4 w-4 text-primary-500" />
                    Analysis Summary
                  </h3>
                  
                  <div className="space-y-2">
                    <div className="flex justify-between items-center py-2 border-b border-surface-100">
                      <span className="text-xs text-surface-500">Total Zones</span>
                      <span className="text-sm font-bold text-surface-900">{mapZones.length}</span>
                    </div>
                    <div className="flex justify-between items-center py-2 border-b border-surface-100">
                      <span className="text-xs text-surface-500">High Priority</span>
                      <span className="text-sm font-bold text-gold-600">{highCount}</span>
                    </div>
                    <div className="flex justify-between items-center py-2 border-b border-surface-100">
                      <span className="text-xs text-surface-500">Medium Priority</span>
                      <span className="text-sm font-bold text-teal-600">{medCount}</span>
                    </div>
                    <div className="flex justify-between items-center py-2 border-b border-surface-100">
                      <span className="text-xs text-surface-500">Total Coverage</span>
                      <span className="text-sm font-bold text-surface-900">{totalPixels.toLocaleString()} px</span>
                    </div>
                    <div className="flex justify-between items-center py-2 border-b border-surface-100">
                      <span className="text-xs text-surface-500">Total Area</span>
                      <span className="text-sm font-bold text-surface-900">{(totalArea / 10000).toFixed(2)} ha</span>
                    </div>
                    <div className="flex justify-between items-center py-2">
                      <span className="text-xs text-surface-500">Avg Risk Score</span>
                      <span className="text-sm font-bold text-surface-900">{avgRisk} σ</span>
                    </div>
                  </div>
                </div>
                
                {sceneStats && (
                  <div className="card p-4 space-y-3">
                    <h3 className="text-sm font-bold text-surface-900 flex items-center gap-2">
                      <Satellite className="h-4 w-4 text-teal-500" />
                      Scene Information
                    </h3>
                    
                    <div className="space-y-2">
                      {sceneStats.dimensions && (
                        <div className="flex justify-between items-center py-2 border-b border-surface-100">
                          <span className="text-xs text-surface-500">Dimensions</span>
                          <span className="text-xs font-mono text-surface-700">
                            {sceneStats.dimensions[0]} × {sceneStats.dimensions[1]}
                          </span>
                        </div>
                      )}
                      {sceneStats.bands && (
                        <div className="flex justify-between items-center py-2 border-b border-surface-100">
                          <span className="text-xs text-surface-500">Spectral Bands</span>
                          <span className="text-sm font-bold text-surface-900">{sceneStats.bands}</span>
                        </div>
                      )}
                      {sceneStats.resolution_m && (
                        <div className="flex justify-between items-center py-2 border-b border-surface-100">
                          <span className="text-xs text-surface-500">Resolution</span>
                          <span className="text-sm font-bold text-surface-900">{sceneStats.resolution_m} m</span>
                        </div>
                      )}
                      {sceneStats.crs && (
                        <div className="flex justify-between items-center py-2 border-b border-surface-100">
                          <span className="text-xs text-surface-500">CRS</span>
                          <span className="text-xs font-mono text-surface-700">{sceneStats.crs}</span>
                        </div>
                      )}
                      {sceneStats.processing_seconds !== undefined && (
                        <div className="flex justify-between items-center py-2">
                          <span className="text-xs text-surface-500">Processing Time</span>
                          <span className="text-sm font-bold text-surface-900">{sceneStats.processing_seconds.toFixed(1)} s</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}
                
                {sceneStats?.location && (
                  <div className="card p-4 space-y-2">
                    <h3 className="text-sm font-bold text-surface-900 flex items-center gap-2">
                      <MapPin className="h-4 w-4 text-primary-500" />
                      Location
                    </h3>
                    <div className="text-xs text-surface-600 space-y-1">
                      {sceneStats.location.city && <p><strong>City:</strong> {sceneStats.location.city}</p>}
                      {sceneStats.location.state && <p><strong>State:</strong> {sceneStats.location.state}</p>}
                      {sceneStats.location.country && <p><strong>Country:</strong> {sceneStats.location.country}</p>}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Files - Only show available files with status */}
            {activeTab === 'files' && (
              <div className="space-y-3">
                <p className="text-[11px] text-surface-400 pb-1">
                  Downloadable artifacts from this analysis. Original scene file not retained for privacy.
                </p>
                
                {availableFiles.length === 0 ? (
                  <div className="card p-6 text-center space-y-3">
                    <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-surface-100 mx-auto">
                      <svg className="h-6 w-6 text-surface-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/>
                        <polyline points="13 2 13 9 20 9"/>
                      </svg>
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-surface-700 mb-1">No Artifacts Available</p>
                      <p className="text-xs text-surface-500 leading-relaxed">
                        No downloadable files are available for this run yet. 
                        {run.status === 'processing' && ' Processing is still in progress.'}
                        {run.status === 'failed' && ' The analysis failed before generating outputs.'}
                        {run.status === 'completed' && ' The run completed but did not generate file artifacts.'}
                      </p>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Highlight Spectral Atlas if available */}
                    {atlas && (
                      <div className="card p-4 space-y-3 bg-primary-50 border-primary-200">
                        <div className="flex items-center justify-between">
                          <h3 className="text-sm font-bold text-surface-900 flex items-center gap-2">
                            <Sparkles className="h-4 w-4 text-primary-600" />
                            Spectral Atlas
                          </h3>
                          <span className="chip bg-primary-100 text-primary-700 border-primary-300">Featured</span>
                        </div>
                        <p className="text-xs text-surface-600 leading-relaxed">
                          High-resolution visualization of the top inspection zones with their spectral signatures.
                        </p>
                        <ArtifactRow artifact={atlas} />
                      </div>
                    )}
                    
                    {/* Other files */}
                    <div className="space-y-1.5">
                      {availableFiles
                        .filter(a => a.name !== 'spectral_atlas.png')
                        .map(a => <ArtifactRow key={a.relative_path} artifact={a} />)
                      }
                    </div>
                    
                    <div className="mt-3 pt-3 border-t border-surface-100">
                      <p className="text-[10px] text-surface-400 leading-relaxed">
                        <strong>Note:</strong> Downloaded files are analysis outputs only. Original uploaded scenes are not stored and cannot be re-downloaded for privacy and storage reasons.
                      </p>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Provenance - Methodology summary first, then raw JSON */}
            {activeTab === 'provenance' && (
              <div className="space-y-3">
                {/* Methodology & Quality Summary Card */}
                {sceneStats && (
                  <div className="card p-4 space-y-3 bg-primary-50 border-primary-200">
                    <h3 className="text-sm font-bold text-surface-900 flex items-center gap-2">
                      <Info className="h-4 w-4 text-primary-500" />
                      Methodology & Quality
                    </h3>
                    
                    <div className="space-y-2 text-xs">
                      {run.created_at && (
                        <div>
                          <span className="font-semibold text-surface-700">Analysis Time:</span>
                          <span className="ml-2 text-surface-600">
                            {new Date(run.created_at).toLocaleString()} 
                            <span className="text-surface-400 ml-1">
                              ({new Date(run.created_at).toISOString()})
                            </span>
                          </span>
                        </div>
                      )}
                      
                      {sceneStats.crs && (
                        <div>
                          <span className="font-semibold text-surface-700">Coordinate System:</span>
                          <span className="ml-2 font-mono text-surface-600">{sceneStats.crs}</span>
                        </div>
                      )}
                      
                      {sceneStats.resolution_m && (
                        <div>
                          <span className="font-semibold text-surface-700">Spatial Resolution:</span>
                          <span className="ml-2 text-surface-600">{sceneStats.resolution_m} meters/pixel</span>
                        </div>
                      )}
                      
                      {sceneStats.valid_pixels && sceneStats.total_pixels && (
                        <div>
                          <span className="font-semibold text-surface-700">Data Quality:</span>
                          <span className="ml-2 text-surface-600">
                            {sceneStats.valid_pixels.toLocaleString()} / {sceneStats.total_pixels.toLocaleString()} pixels valid
                            ({((sceneStats.valid_pixels / sceneStats.total_pixels) * 100).toFixed(1)}%)
                          </span>
                        </div>
                      )}
                      
                      {sceneStats.thresholds && (
                        <div>
                          <span className="font-semibold text-surface-700">Threshold Method:</span>
                          <span className="ml-2 text-surface-600">
                            Percentile-based: P95 = {sceneStats.thresholds.high_priority_q95?.toFixed(3) || 'N/A'}
                          </span>
                        </div>
                      )}
                      
                      <div>
                        <span className="font-semibold text-surface-700">Analysis Method:</span>
                        <span className="ml-2 text-surface-600">
                          Spectral anomaly detection with scene-relative normalization
                        </span>
                      </div>
                    </div>
                  </div>
                )}
                
                {/* Basic metadata */}
                {([
                  { label: 'Run ID',   value: run.run_id,            mono: true  },
                  { label: 'Sensor',   value: run.sensor === 'enmap' ? 'EnMAP' : 'Planet Tanager', mono: false },
                  run.scene_id   ? { label: 'Scene',   value: run.scene_id,   mono: false } : null,
                  run.created_at ? { label: 'Created', value: run.created_at, mono: false } : null,
                  run.updated_at ? { label: 'Updated', value: run.updated_at, mono: false } : null,
                ] as Array<{ label: string; value: string; mono: boolean } | null>)
                  .filter((item): item is { label: string; value: string; mono: boolean } => item !== null)
                  .map((item, i) => {
                  const { label, value, mono } = item
                  return (
                    <div key={i}>
                      <p className="text-[10px] font-bold uppercase tracking-widest text-surface-400">{label}</p>
                      <p className={`text-xs ${mono ? 'font-mono' : ''} text-surface-700 break-all mt-0.5`}>{value}</p>
                    </div>
                  )
                })}
                {run.sensor === 'planet_tanager' && (
                  <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-800">
                    <strong>Method note: </strong>Proposed TRUST-inspired implementation — independent development, not the original TRUST program.
                  </div>
                )}
                {(run.warnings?.length ?? 0) > 0 && (
                  <div>
                    <p className="mb-1 text-[11px] font-bold uppercase tracking-widest text-surface-400">Warnings</p>
                    <ul className="space-y-1">
                      {run.warnings!.map(w => (
                        <li key={w} className="flex items-start gap-1.5 text-xs text-gold-700">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gold-500" />{w}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {run.provenance && (
                  <details className="card p-3 text-xs">
                    <summary className="cursor-pointer font-semibold text-surface-500 hover:text-surface-800">
                      Technical Review — Raw Provenance JSON
                    </summary>
                    <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all text-[10px] text-surface-500">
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
export default function DualSensorUploadPanel({ 
  initialRunId, 
  initialSensor 
}: { 
  initialRunId?: string | null
  initialSensor?: 'enmap' | 'planet_tanager' | null
} = {}) {
  /* Per-sensor state */
  const [enmapState,   setEnmapState]   = useState<SensorRunState>(freshRunState())
  const [tanagerState, setTanagerState] = useState<SensorRunState>(freshRunState())
  const [loadingInitial, setLoadingInitial] = useState(!!initialRunId)

  /* UI state */
  const [atlasOpen,    setAtlasOpen]    = useState<SensorId | null>(null)
  const [viewMode,     setViewMode]     = useState<'single' | 'compare'>('single')
  const [activeSensor, setActiveSensor] = useState<SensorId>('enmap')
  const [sceneSummaryCollapsed, setSceneSummaryCollapsed] = useState(false)
  const [uploadPanelCollapsed, setUploadPanelCollapsed] = useState(false)

  /* Bidirectional zone selection (PDF §5.0.2) */
  const [enmapZoneId,   setEnmapZoneId]   = useState<string | null>(null)
  const [enmapZone,     setEnmapZone]     = useState<MapZone | null>(null)
  const [enmapTab,      setEnmapTab]      = useState<'zones'|'files'|'provenance'|'stats'>('zones')
  const [tanagerZoneId, setTanagerZoneId] = useState<string | null>(null)
  const [tanagerZone,   setTanagerZone]   = useState<MapZone | null>(null)
  const [tanagerTab,    setTanagerTab]    = useState<'zones'|'files'|'provenance'|'stats'>('zones')

  const enmapAtlasBtnRef   = useRef<HTMLButtonElement>(null)
  const tanagerAtlasBtnRef = useRef<HTMLButtonElement>(null)
  const enmapUploadRef     = useRef<ReturnType<typeof uploadScene> | null>(null)
  const tanagerUploadRef   = useRef<ReturnType<typeof uploadScene> | null>(null)
  const enmapRowRefs       = useRef(new Map<string, HTMLButtonElement>())
  const tanagerRowRefs     = useRef(new Map<string, HTMLButtonElement>())

  const patchEnmap   = useCallback((p: Partial<SensorRunState>) => setEnmapState(s => ({ ...s, ...p })), [])
  const patchTanager = useCallback((p: Partial<SensorRunState>) => setTanagerState(s => ({ ...s, ...p })), [])

  const enmapSensor   = SENSORS[0]!
  const tanagerSensor = SENSORS[1]!

  const enmapDone   = enmapState.stage === 'done'
  const tanagerDone = tanagerState.stage === 'done'
  const bothDone    = enmapDone && tanagerDone
  const anyDone     = enmapDone || tanagerDone

  useEffect(() => {
    setUploadPanelCollapsed(anyDone)
  }, [anyDone])

  /* ── Load initial run from URL ─────────────────────────────────────────────── */
  useEffect(() => {
    if (!initialRunId || !loadingInitial) return
    
    // Validate run_id format
    if (!initialRunId.trim() || initialRunId.length < 10) {
      const patch = initialSensor === 'planet_tanager' ? patchTanager : patchEnmap
      patch({ 
        enabled: true, 
        stage: 'error', 
        error: `Invalid run_id format: "${initialRunId}". Expected format: AGRQ-LIVE-API-YYYYMMDD-xxxxxx` 
      })
      setLoadingInitial(false)
      return
    }
    
    const loadRun = async () => {
      try {
        const sensorId = initialSensor || 'enmap' // Default to enmap if not specified
        const patch = sensorId === 'enmap' ? patchEnmap : patchTanager
        
        // Enable the sensor
        patch({ enabled: true, stage: 'processing' })
        
        // Fetch the run
        const run = await getExperiment(initialRunId, undefined, sensorId)
        
        patch({ run, stage: run.status === 'completed' ? 'done' : run.status === 'failed' ? 'error' : 'processing' })
        
        if (run.status === 'failed') {
          patch({ error: run.error ?? 'Processing failed.' })
        }
        
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Failed to load run'
        const patch = initialSensor === 'planet_tanager' ? patchTanager : patchEnmap
        
        // Better error messages
        const errorMsg = msg.includes('404') || msg.includes('not found')
          ? `Run "${initialRunId}" not found. It may have expired or the ID is incorrect.`
          : msg.includes('timeout') || msg.includes('Timeout')
          ? 'Request timed out. The server may be busy. Please try again.'
          : msg.includes('Network') || msg.includes('fetch')
          ? 'Network error. Check your connection and try again.'
          : `Failed to load run: ${msg}`
        
        patch({ stage: 'error', error: errorMsg, enabled: true })
      } finally {
        setLoadingInitial(false)
      }
    }
    
    loadRun()
  }, [initialRunId, initialSensor, loadingInitial, patchEnmap, patchTanager])

  /* File acceptance */
  function acceptFile(sensorId: SensorId, candidate?: File) {
    const patch = sensorId === 'enmap' ? patchEnmap : patchTanager
    if (!candidate) return
    patch({ error: null, run: null, geojson: null, progress: null, stage: 'idle' })
    const exts = ACCEPT[sensorId].split(',')
    if (!exts.some(ext => candidate.name.toLowerCase().endsWith(ext.trim()))) {
      patch({ file: null, error: sensorId === 'enmap'
        ? 'Select a GeoTIFF (.tif/.tiff) for EnMAP. Sensor selection kept.'
        : 'Select an HDF5 (.h5/.hdf5) for Planet Tanager. Sensor selection kept.' })
      return
    }
    if (candidate.size === 0) { patch({ file: null, error: 'File is empty.' }); return }
    if (candidate.size > MAX_FILE_BYTES) { patch({ file: null, error: `File exceeds ${formatBytes(MAX_FILE_BYTES)}.` }); return }
    patch({ file: candidate })
  }

  /* Upload + run
   *
   * Uses chunked upload for large files (>100MB) to avoid SSL timeout
   * Falls back to regular upload for smaller files
   */
  async function runUpload(sensorId: SensorId) {
    const state        = sensorId === 'enmap' ? enmapState : tanagerState
    const patch        = sensorId === 'enmap' ? patchEnmap : patchTanager
    const uploadRefRef = sensorId === 'enmap' ? enmapUploadRef : tanagerUploadRef
    if (!state.file || state.stage === 'uploading' || state.stage === 'processing') return

    patch({ error: null, run: null, geojson: null, stage: 'uploading', progress: null })
    
    // Use chunked upload for files > 100 MB to avoid SSL timeout
    const USE_CHUNKED = state.file.size > 100 * 1024 * 1024
    
    if (USE_CHUNKED) {
      // Chunked upload for large files
      const handle = uploadChunked(sensorId, state.file, (chunkProgress: ChunkedUploadProgress) => {
        // Convert chunked progress to standard UploadProgress
        patch({
          progress: {
            percent: chunkProgress.percent,
            bytesSent: chunkProgress.bytesUploaded,
            bytesTotal: chunkProgress.totalBytes
          }
        })
      })
      uploadRefRef.current = handle as any

      try {
        const accepted = await handle.promise
        
        // Continue with processing
        patch({ stage: 'processing', progress: null })
        const full = await getExperiment(accepted.run_id, undefined, sensorId)
        patch({ run: full })
        
        if (full.status === 'failed') {
          patch({ stage: 'error', error: full.error ?? 'Processing failed.' })
        } else if (full.status === 'completed') {
          patch({ stage: 'done' })
        }
        // Otherwise usePoll will take over
        
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === 'AbortError') {
          patch({ stage: 'idle', error: 'Upload cancelled. You may retry with the same file.' })
        } else {
          const errMsg = cause instanceof Error ? cause.message : 'Upload failed'
          
          // Better error messages for chunked upload
          let userMsg = errMsg
          if (errMsg.includes('Init failed') || errMsg.includes('upload_id')) {
            userMsg = 'Failed to initialize chunked upload. The server may be busy. Please try again.'
          } else if (errMsg.includes('Chunk') && errMsg.includes('failed')) {
            const chunkMatch = errMsg.match(/Chunk (\d+)/)
            const chunkNum = chunkMatch ? chunkMatch[1] : 'unknown'
            userMsg = `Upload failed at chunk ${chunkNum}. This may be due to network issues. Retry to resume from last successful chunk.`
          } else if (errMsg.includes('Complete failed')) {
            userMsg = 'Upload completed but server failed to finalize. Contact support with your upload_id.'
          } else if (errMsg.includes('timeout') || errMsg.includes('Timeout')) {
            userMsg = 'Upload timed out. The file may be too large or connection too slow. Try splitting into smaller files or use a faster connection.'
          } else if (errMsg.includes('Network') || errMsg.includes('fetch')) {
            userMsg = 'Network error during upload. Check your connection and retry.'
          }
          
          patch({ stage: 'error', error: userMsg })
        }
      } finally {
        uploadRefRef.current = null
      }
      
    } else {
      // Regular upload for smaller files
      const handle = uploadScene(sensorId, state.file, prog => patch({ progress: prog }))
      uploadRefRef.current = handle

      try {
        const accepted = await handle.promise

        // Prod returns completed immediately — no polling needed in that case
        if (accepted.status === 'completed' || accepted.status === 'failed') {
          patch({ stage: 'processing', progress: null })
          // Fetch the full run summary to populate zones + artifacts
          const full = await getExperiment(accepted.run_id, undefined, sensorId)
          patch({ run: full })
          if (accepted.status === 'failed' || full.status === 'failed') {
            patch({ stage: 'error', error: full.error ?? 'Processing failed.' })
          } else {
            patch({ stage: 'done' })
          }
          return
        }

        // Async path (dual_sensor Blueprint): status is "queued"
        patch({ stage: 'processing', progress: null })
        const first = await getExperiment(accepted.run_id, undefined, sensorId)
        patch({ run: first })
        if (first.status === 'completed') patch({ stage: 'done' })
        else if (first.status === 'failed') patch({ stage: 'error', error: first.error ?? 'Processing failed.' })
        // Otherwise usePoll will take over
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === 'AbortError') {
          patch({ stage: 'idle', error: 'Upload cancelled. You may retry.' })
        } else {
          const msg       = cause instanceof Error ? cause.message : ''
          const codeMatch = msg.match(/HTTP (\d{3})/)
          const code      = codeMatch ? parseInt(codeMatch[1], 10) : null
          patch({ stage: 'error', error: code ? httpErrorMessage(code, sensorId) : (msg || 'An unexpected error occurred.') })
        }
      } finally {
        uploadRefRef.current = null
      }
    }
  }

  /* Poll for completion (async path only — prod is sync so this usually no-ops) */
  function usePoll(state: SensorRunState, patch: (p: Partial<SensorRunState>) => void) {
    useEffect(() => {
      if (!state.run?.run_id || state.run.status === 'completed' || state.run.status === 'failed') return
      const sensorId = state.run.sensor
      let active = true
      const poll = async () => {
        while (active) {
          await new Promise(r => setTimeout(r, POLL_MS))
          if (!active) return
          try {
            const latest = await getExperiment(state.run!.run_id, undefined, sensorId)
            if (!active) return
            patch({ run: latest })
            if (latest.status === 'completed') { patch({ stage: 'done' }); return }
            if (latest.status === 'failed')    { patch({ stage: 'error', error: latest.error ?? 'Failed.' }); return }
          } catch { /* network hiccup — retry next tick */ }
        }
      }
      void poll()
      return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.run?.run_id, state.run?.status])
  }
  usePoll(enmapState, patchEnmap)
  usePoll(tanagerState, patchTanager)

  /* Load GeoJSON — also extracts zone rows from feature properties so the sidebar list is populated */
  function useGeoLoad(state: SensorRunState, patch: (p: Partial<SensorRunState>) => void) {
    useEffect(() => {
      const geoArt = state.run ? findArtifact(state.run, 'zones.geojson') : undefined
      if (!state.run || state.run.status !== 'completed' || !geoArt) { patch({ geojson: null }); return }
      let active = true
      patch({ loadingGeo: true })
      getGeoJson(state.run.run_id, geoArt)
        .then(fc => {
          if (!active) return
          patch({ geojson: fc })
          // If the run has no zones yet, extract them from GeoJSON feature properties.
          // The engine writes the full zone dict as each feature's properties.
          if (!state.run?.zones?.length && fc.features.length) {
            const zonesFromGeo = [...new Map(fc.features
              .filter(f => f.properties && f.properties.zone_id)
              .map((f, i) => {
                const p = f.properties as Record<string, unknown>
                return {
                  zone_id:           String(p.zone_id ?? `zone-${i + 1}`),
                  rank:              Number(p.priority_rank ?? p.rank ?? i + 1),
                  priority_rank:     Number(p.priority_rank ?? p.rank ?? i + 1),
                  priority_category: String(p.priority_category ?? 'HIGH PRIORITY'),
                  mean_risk:         Number(p.mean_risk ?? 0),
                  max_risk:          Number(p.max_risk ?? p.mean_risk ?? 0),
                  pixel_count:       Number(p.pixel_count ?? 0),
                  approx_area_m2:    Number(p.approx_area_m2 ?? 0),
                  recommendation:    String(p.recommendation ?? ''),
                  centroid_lon:      Number(p.centroid_lon ?? 0),
                  centroid_lat:      Number(p.centroid_lat ?? 0),
                  threshold_type:    p.threshold_type ? String(p.threshold_type) : undefined,
                }
              })
              .map(zone => [zone.zone_id, zone] as const))].map(([, zone]) => zone)
            // Sort by priority_rank ascending (rank 1 = highest priority first)
            zonesFromGeo.sort((a, b) => a.priority_rank - b.priority_rank)
            patch({ run: { ...state.run!, zones: zonesFromGeo } })
          }
        })
        .catch(e => { if (active) patch({ error: e instanceof Error ? e.message : 'Failed to load zone geometry.' }) })
        .finally(() => { if (active) patch({ loadingGeo: false }) })
      return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.run?.run_id, state.run?.status])
  }
  useGeoLoad(enmapState, patchEnmap)
  useGeoLoad(tanagerState, patchTanager)

  /* Atlas */
  const closeAtlas = useCallback(() => {
    const wasEnmap = atlasOpen === 'enmap'
    setAtlasOpen(null)
    requestAnimationFrame(() => {
      if (wasEnmap) enmapAtlasBtnRef.current?.focus()
      else tanagerAtlasBtnRef.current?.focus()
    })
  }, [atlasOpen])

  /* Auto-compare when both done */
  useEffect(() => { if (bothDone) setViewMode('compare') }, [bothDone])
  useEffect(() => {
    if (enmapDone && !tanagerDone) setActiveSensor('enmap')
    else if (tanagerDone && !enmapDone) setActiveSensor('planet_tanager')
  }, [enmapDone, tanagerDone])

  const enmapAtlas   = enmapState.run   ? findArtifact(enmapState.run,   'spectral_atlas.png') : undefined
  const tanagerAtlas = tanagerState.run ? findArtifact(tanagerState.run, 'spectral_atlas.png') : undefined
  const noSelection  = !enmapState.enabled && !tanagerState.enabled

  /* ── Render ─────────────────────────────────────────────────────────────────── */
  
  // Loading initial run from URL
  if (loadingInitial) {
    return (
      <div className="flex flex-col overflow-hidden rounded-2xl border border-surface-200 bg-white shadow-panel"
        style={{ minHeight: '82vh' }}>
        <div className="flex flex-1 items-center justify-center p-8">
          <div className="text-center space-y-4">
            <div className="relative mx-auto">
              <div className="w-16 h-16 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin mx-auto" />
              <div className="absolute inset-0 flex items-center justify-center">
                <Satellite className="h-6 w-6 text-primary-400" />
              </div>
            </div>
            <div>
              <p className="text-base font-semibold text-surface-900 mb-1">Loading Analysis Results</p>
              <p className="text-sm text-surface-500">Fetching run data from server…</p>
              {initialRunId && (
                <p className="text-xs text-surface-400 font-mono mt-2">{initialRunId}</p>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }
  
  return (
    <>
      <div className={`flex flex-col overflow-hidden rounded-2xl border border-surface-200 bg-white shadow-panel ${anyDone ? 'lg:h-[82vh]' : ''}`}
        style={{ minHeight: '82vh' }}>

        {/* Top bar */}
        <div className="flex items-center justify-between gap-3 border-b border-surface-200 bg-surface-50 px-5 py-3">
          <div className="flex items-center gap-3">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary-100">
              <Zap className="h-3.5 w-3.5 text-primary-600" />
            </span>
            <span className="text-sm font-semibold text-surface-800">Dual-Sensor Analysis</span>
            <span className="hidden text-surface-300 sm:block">·</span>
            <span className="hidden text-xs text-surface-500 sm:block">Select one or both sensors, upload a scene, then click Analyze</span>
          </div>

          <div className="flex items-center gap-2">
            {anyDone && (
              <button
                type="button"
                onClick={() => setUploadPanelCollapsed(collapsed => !collapsed)}
                aria-label={uploadPanelCollapsed ? 'Show upload panel' : 'Hide upload panel'}
                aria-expanded={!uploadPanelCollapsed}
                aria-controls="analysis-upload-panel"
                className="btn-outline gap-1.5 px-2.5 py-1.5 text-[11px]"
              >
                {uploadPanelCollapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
                <span className="hidden sm:inline">{uploadPanelCollapsed ? 'Show upload panel' : 'Hide upload panel'}</span>
              </button>
            )}
            {/* Compare toggle */}
            {bothDone && (
              <div className="flex rounded-lg border border-surface-200 bg-white p-0.5">
                {(['single', 'compare'] as const).map(m => (
                  <button key={m} type="button" onClick={() => setViewMode(m)}
                    className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-semibold capitalize transition-colors ${
                      viewMode === m ? 'bg-primary-100 text-primary-700' : 'text-surface-500 hover:text-surface-800'
                    }`}>
                    {m === 'compare' ? <LayoutGrid className="h-3 w-3" /> : null}
                    {m}
                  </button>
                ))}
              </div>
            )}
            {/* Status chips */}
            {enmapDone && (
              <span className="hidden sm:flex items-center gap-1.5 badge badge-live">
                <span className="dot-live scale-75" /> EnMAP
              </span>
            )}
            {tanagerDone && (
              <span className="hidden sm:flex items-center gap-1.5 badge badge-teal">
                <span className="dot-teal scale-75" /> Tanager
              </span>
            )}
            {(enmapState.stage === 'uploading' || enmapState.stage === 'processing' ||
              tanagerState.stage === 'uploading' || tanagerState.stage === 'processing') && (
              <span className="badge bg-gold-50 text-gold-700 border border-gold-200">
                <Loader2 className="h-3 w-3 animate-spin" /> Processing
              </span>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="flex flex-1 flex-col lg:flex-row overflow-hidden" style={{ minHeight: 0 }}>

          {/* ── LEFT: control panel ── */}
          <aside
            id="analysis-upload-panel"
            className={`${uploadPanelCollapsed ? 'hidden' : 'flex'} w-full shrink-0 flex-col border-b border-surface-200 bg-surface-50 lg:w-80 lg:border-b-0 lg:border-r lg:overflow-y-auto`}
          >

            {/* Step indicator */}
            <div className="border-b border-surface-200 bg-white px-5 py-4">
              <div className="flex items-center gap-0">
                {[
                  { n: 1, label: 'Select & Upload', done: enmapState.enabled || tanagerState.enabled },
                  { n: 2, label: 'Analyze',         done: anyDone },
                  { n: 3, label: 'View Results',    done: anyDone },
                ].map((step, i, arr) => (
                  <div key={step.n} className="flex items-center flex-1 gap-0">
                    <div className="flex flex-col items-center gap-1">
                      <div className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold border-2 transition-all ${
                        step.done
                          ? 'border-primary-500 bg-primary-500 text-white'
                          : 'border-surface-300 bg-white text-surface-400'
                      }`}>
                        {step.done ? <Check className="h-3.5 w-3.5" /> : step.n}
                      </div>
                      <span className={`text-[9px] font-bold uppercase tracking-wide text-center whitespace-nowrap ${
                        step.done ? 'text-primary-600' : 'text-surface-400'
                      }`}>{step.label}</span>
                    </div>
                    {i < arr.length - 1 && (
                      <div className={`mx-1 flex-1 h-0.5 mb-4 transition-all ${step.done ? 'bg-primary-300' : 'bg-surface-200'}`} />
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Sensors - Replace with Scene Summary when results complete */}
            <div className="p-4">
              {/* Scene Summary Cards - shown when analysis complete */}
              {anyDone && (
                <div className="space-y-3 mb-6">
                  <div className="flex items-center gap-2 mb-3">
                    <Info className="h-4 w-4 text-primary-600" />
                    <p className="section-label">Analysis Results Summary</p>
                  </div>
                  
                  {enmapDone && (
                    <SceneSummaryCard
                      sensor={enmapSensor}
                      state={enmapState}
                      collapsed={sceneSummaryCollapsed}
                      onToggle={() => setSceneSummaryCollapsed(!sceneSummaryCollapsed)}
                    />
                  )}
                  
                  {tanagerDone && (
                    <SceneSummaryCard
                      sensor={tanagerSensor}
                      state={tanagerState}
                      collapsed={sceneSummaryCollapsed}
                      onToggle={() => setSceneSummaryCollapsed(!sceneSummaryCollapsed)}
                    />
                  )}
                  
                  {/* Start New Analysis Button */}
                  <div className="pt-3 border-t border-surface-200">
                    <button
                      type="button"
                      onClick={() => {
                        // Reset both sensors to idle state
                        patchEnmap({ enabled: false, file: null, stage: 'idle', error: null, run: null, geojson: null, progress: null })
                        patchTanager({ enabled: false, file: null, stage: 'idle', error: null, run: null, geojson: null, progress: null })
                        setEnmapZoneId(null)
                        setEnmapZone(null)
                        setTanagerZoneId(null)
                        setTanagerZone(null)
                      }}
                      className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold transition-colors shadow-sm"
                    >
                      <RefreshCw className="h-4 w-4" />
                      Start New Analysis
                    </button>
                    <p className="text-[10px] text-surface-400 text-center mt-2">
                      Upload a new scene or try a demo below
                    </p>
                  </div>
                </div>
              )}
              
              {/* Select Sensors section - hidden when results are displayed */}
              {!anyDone && (
                <>
                  <div className="mb-3 flex items-center justify-between">
                    <p className="section-label">Select Sensors</p>
                    <span className="text-[10px] text-surface-400">One or both</span>
                  </div>
                  <div className="space-y-3">

                    {/* EnMAP */}
                    <SensorRunPanel
                      sensor={enmapSensor} state={enmapState}
                      onToggle={() => {
                        if (enmapState.enabled) {
                          patchEnmap({ enabled: false, file: null, stage: 'idle', error: null, run: null, geojson: null, progress: null })
                          setEnmapZoneId(null); setEnmapZone(null)
                        } else patchEnmap({ enabled: true, error: null })
                      }}
                      onFile={f => acceptFile('enmap', f)}
                      onAnalyze={() => runUpload('enmap')}
                      onRetry={() => { patchEnmap({ stage: 'idle', error: null, run: null, geojson: null, progress: null }); setEnmapZoneId(null); setEnmapZone(null) }}
                      onCancel={() => enmapUploadRef.current?.abort()}
                      onClearFile={() => patchEnmap({ file: null, error: null })}
                      onOpenAtlas={() => setAtlasOpen('enmap')}
                      atlasBtnRef={enmapAtlasBtnRef}
                      globalBusy={tanagerState.stage === 'uploading' || tanagerState.stage === 'processing'}
                    />

                    {/* Divider */}
                    <div className="flex items-center gap-3 py-0.5">
                      <div className="flex-1 h-px bg-surface-200" />
                      <span className="text-[10px] font-bold text-surface-400 uppercase tracking-widest">+</span>
                      <div className="flex-1 h-px bg-surface-200" />
                    </div>

                    {/* Planet Tanager */}
                    <SensorRunPanel
                      sensor={tanagerSensor} state={tanagerState}
                      onToggle={() => {
                        if (tanagerState.enabled) {
                          patchTanager({ enabled: false, file: null, stage: 'idle', error: null, run: null, geojson: null, progress: null })
                          setTanagerZoneId(null); setTanagerZone(null)
                        } else patchTanager({ enabled: true, error: null })
                      }}
                      onFile={f => acceptFile('planet_tanager', f)}
                      onAnalyze={() => runUpload('planet_tanager')}
                      onRetry={() => { patchTanager({ stage: 'idle', error: null, run: null, geojson: null, progress: null }); setTanagerZoneId(null); setTanagerZone(null) }}
                      onCancel={() => tanagerUploadRef.current?.abort()}
                      onClearFile={() => patchTanager({ file: null, error: null })}
                      onOpenAtlas={() => setAtlasOpen('planet_tanager')}
                      atlasBtnRef={tanagerAtlasBtnRef}
                      globalBusy={enmapState.stage === 'uploading' || enmapState.stage === 'processing'}
                    />
                  </div>
                </>
              )}
            </div>

            {/* Help text */}
            {noSelection && (
              <div className="mt-auto p-4">
                <div className="card-brand p-4 text-center">
                  <p className="text-xs text-surface-600 leading-5">
                    Click a sensor card above to expand it, upload a scene file, then click <strong>Analyze</strong>. Results appear on the map when processing completes.
                  </p>
                </div>
              </div>
            )}
          </aside>

          {/* ── RIGHT: results ── */}
          <main className="flex flex-1 flex-col bg-surface-50 overflow-hidden" style={{ minHeight: 0 }}>

            {/* Empty state */}
            {!anyDone && !enmapState.enabled && !tanagerState.enabled && (
              <div className="flex flex-1 flex-col items-center justify-center gap-8 p-8">
                <div className="relative">
                  <div className="flex h-20 w-20 items-center justify-center rounded-2xl border border-surface-200 bg-white text-surface-300 shadow-card">
                    <Satellite className="h-10 w-10" />
                  </div>
                  <div className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-xl bg-primary-100">
                    <Zap className="h-4 w-4 text-primary-600" />
                  </div>
                </div>
                <div className="max-w-md text-center space-y-3">
                  <h2 className="text-lg font-bold text-surface-900">Dual-Sensor Scene Analysis</h2>
                  <p className="text-sm text-surface-500 leading-6">
                    Select one or both sensors, upload a scene file, and click Analyze. Inspection-priority zones appear on the interactive map when processing completes.
                  </p>
                  <div className="flex flex-wrap justify-center gap-2 pt-2">
                    {['EnMAP 224-band GeoTIFF', 'Planet Tanager HDF5', 'P95 Spectral Priority', 'GeoJSON Zones', 'Spectral Atlas'].map(tag => (
                      <span key={tag} className="chip">{tag}</span>
                    ))}
                  </div>
                </div>
                {/* Flow */}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {[
                    { icon: Layers,    text: 'Select Sensor' },
                    { icon: Upload,    text: 'Upload Scene'  },
                    { icon: Zap,       text: 'Analyze'       },
                    { icon: Satellite, text: 'View on Map'   },
                    { icon: FileImage, text: 'Open Atlas'    },
                  ].map((step, i, arr) => (
                    <div key={step.text} className="flex items-center gap-2">
                      <div className="flex flex-col items-center gap-1">
                        <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-surface-200 bg-white text-surface-400 shadow-card">
                          <step.icon className="h-5 w-5" />
                        </div>
                        <span className="text-[10px] font-medium text-surface-400">{step.text}</span>
                      </div>
                      {i < arr.length - 1 && <ArrowRight className="h-3.5 w-3.5 text-surface-300 shrink-0 mb-4" />}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Waiting / in-progress state */}
            {!anyDone && (enmapState.enabled || tanagerState.enabled) && (
              <div className="flex flex-1 flex-col items-center justify-center gap-5 p-8">
                <div className="w-full max-w-sm space-y-3">
                  {enmapState.enabled && enmapState.stage !== 'idle' && (
                    <div className={`flex items-center gap-3 rounded-xl border p-4 ${
                      enmapState.stage === 'error' ? 'border-red-200 bg-red-50' : 'border-primary-200 bg-primary-50'
                    }`}>
                      {enmapState.stage === 'uploading' || enmapState.stage === 'processing'
                        ? <Loader2 className="h-5 w-5 shrink-0 animate-spin text-primary-500" />
                        : enmapState.stage === 'error'
                        ? <AlertTriangle className="h-5 w-5 shrink-0 text-red-500" />
                        : <Check className="h-5 w-5 shrink-0 text-primary-500" />
                      }
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-surface-800">EnMAP — {
                          enmapState.stage === 'uploading' ? 'Uploading…' :
                          enmapState.stage === 'processing' ? (enmapState.run?.phase ?? 'Analyzing…') :
                          enmapState.stage === 'error' ? 'Error' : 'Complete'
                        }</p>
                        {enmapState.run?.run_id && <p className="font-mono text-[10px] text-surface-400 truncate">{enmapState.run.run_id}</p>}
                      </div>
                    </div>
                  )}
                  {tanagerState.enabled && tanagerState.stage !== 'idle' && (
                    <div className={`flex items-center gap-3 rounded-xl border p-4 ${
                      tanagerState.stage === 'error' ? 'border-red-200 bg-red-50' : 'border-teal-200 bg-teal-50'
                    }`}>
                      {tanagerState.stage === 'uploading' || tanagerState.stage === 'processing'
                        ? <Loader2 className="h-5 w-5 shrink-0 animate-spin text-teal-500" />
                        : tanagerState.stage === 'error'
                        ? <AlertTriangle className="h-5 w-5 shrink-0 text-red-500" />
                        : <Check className="h-5 w-5 shrink-0 text-teal-500" />
                      }
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-surface-800">Planet Tanager — {
                          tanagerState.stage === 'uploading' ? 'Uploading…' :
                          tanagerState.stage === 'processing' ? (tanagerState.run?.phase ?? 'Analyzing…') :
                          tanagerState.stage === 'error' ? 'Error' : 'Complete'
                        }</p>
                        {tanagerState.run?.run_id && <p className="font-mono text-[10px] text-surface-400 truncate">{tanagerState.run.run_id}</p>}
                      </div>
                    </div>
                  )}
                  {/* File ready nudge */}
                  {((enmapState.enabled && enmapState.stage === 'idle' && enmapState.file) ||
                    (tanagerState.enabled && tanagerState.stage === 'idle' && tanagerState.file)) && (
                    <div className="card p-4 text-center">
                      <div className="flex items-center justify-center gap-2 mb-1">
                        <ChevronRight className="h-4 w-4 text-primary-500" />
                        <p className="text-sm font-semibold text-surface-700">File ready — click Analyze in the sensor panel</p>
                      </div>
                      <p className="text-xs text-surface-400">The Analyze button is in the left panel</p>
                    </div>
                  )}
                  {((enmapState.enabled && enmapState.stage === 'idle' && !enmapState.file) ||
                    (tanagerState.enabled && tanagerState.stage === 'idle' && !tanagerState.file)) && (
                    <div className="card-brand p-4 text-center">
                      <p className="text-sm text-surface-600">Drop a file into the sensor card, then click Analyze.</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Single sensor results */}
            {anyDone && viewMode === 'single' && (
              <div className="flex flex-1 flex-col overflow-hidden" style={{ minHeight: 0 }}>
                {bothDone && (
                  <div className="flex border-b border-surface-200 bg-white">
                    {([['enmap', enmapSensor], ['planet_tanager', tanagerSensor]] as const).map(([id, s]) => (
                      <button key={id} type="button" onClick={() => setActiveSensor(id)}
                        className={`flex items-center gap-2 px-5 py-3 text-xs font-semibold transition-colors ${
                          activeSensor === id
                            ? `border-b-2 ${id === 'enmap' ? 'border-primary-500 text-primary-700' : 'border-teal-500 text-teal-700'} bg-surface-50`
                            : 'text-surface-500 hover:text-surface-800 hover:bg-surface-50'
                        }`}>
                        <s.Icon className="h-3.5 w-3.5" /> {s.name}
                      </button>
                    ))}
                    <div className="ml-auto flex items-center px-4">
                      <button type="button" onClick={() => setViewMode('compare')}
                        className="btn-outline text-xs px-3 py-1.5 gap-1.5">
                        <LayoutGrid className="h-3 w-3" /> Compare Both
                      </button>
                    </div>
                  </div>
                )}
                {activeSensor === 'enmap' && enmapDone && enmapState.run ? (
                  <ResultsPanel
                    sensor={enmapSensor} state={enmapState}
                    externalZoneId={enmapZoneId} activeZone={enmapZone}
                    activeTab={enmapTab} onTabChange={setEnmapTab}
                    onExternalZone={setEnmapZoneId} onActiveZone={setEnmapZone}
                    zoneRowRefs={enmapRowRefs}
                    onOpenAtlas={() => setAtlasOpen('enmap')}
                  />
                ) : activeSensor === 'planet_tanager' && tanagerDone && tanagerState.run ? (
                  <ResultsPanel
                    sensor={tanagerSensor} state={tanagerState}
                    externalZoneId={tanagerZoneId} activeZone={tanagerZone}
                    activeTab={tanagerTab} onTabChange={setTanagerTab}
                    onExternalZone={setTanagerZoneId} onActiveZone={setTanagerZone}
                    zoneRowRefs={tanagerRowRefs}
                    onOpenAtlas={() => setAtlasOpen('planet_tanager')}
                  />
                ) : (
                  <div className="flex flex-1 items-center justify-center p-8">
                    <p className="text-sm text-surface-400">Results for this sensor will appear when analysis completes.</p>
                  </div>
                )}
              </div>
            )}

            {/* Compare mode */}
            {anyDone && viewMode === 'compare' && bothDone && (
              <div className="flex flex-1 flex-col md:flex-row overflow-hidden" style={{ minHeight: 0 }}>
                {/* EnMAP half */}
                <div className="flex flex-1 flex-col border-b border-surface-200 md:border-b-0 md:border-r overflow-hidden" style={{ minHeight: 0 }}>
                  <div className="flex items-center gap-2 border-b border-primary-100 bg-primary-50 px-4 py-2.5">
                    <enmapSensor.Icon className="h-4 w-4 text-primary-600" />
                    <span className="text-xs font-bold text-primary-700">EnMAP</span>
                    <span className="font-mono text-[10px] text-primary-400 truncate">· {enmapState.run?.run_id}</span>
                    <span className="ml-auto text-xs font-semibold text-primary-600">{enmapState.run?.zones?.length ?? 0} zones</span>
                  </div>
                  {enmapState.geojson && enmapState.run ? (
                    <ZoneMap
                      geojson={enmapState.geojson} zones={toMapZones(enmapState.run.zones)}
                      runId={enmapState.run.run_id} scene={enmapState.run.scene_id ?? enmapState.run.run_id}
                      height={400} externalSelectedId={enmapZoneId}
                      onZoneSelect={z => { setEnmapZone(z); if (z) setEnmapZoneId(z.zone_id) }}
                    />
                  ) : (
                    <div className="flex flex-1 items-center justify-center p-6 bg-surface-50">
                      <p className="text-sm text-surface-400">No zone geometry for this run.</p>
                    </div>
                  )}
                </div>
                {/* Tanager half */}
                <div className="flex flex-1 flex-col overflow-hidden" style={{ minHeight: 0 }}>
                  <div className="flex items-center gap-2 border-b border-teal-100 bg-teal-50 px-4 py-2.5">
                    <tanagerSensor.Icon className="h-4 w-4 text-teal-600" />
                    <span className="text-xs font-bold text-teal-700">Planet Tanager</span>
                    <span className="font-mono text-[10px] text-teal-400 truncate">· {tanagerState.run?.run_id}</span>
                    <span className="ml-auto text-xs font-semibold text-teal-600">{tanagerState.run?.zones?.length ?? 0} zones</span>
                  </div>
                  {tanagerState.geojson && tanagerState.run ? (
                    <ZoneMap
                      geojson={tanagerState.geojson} zones={toMapZones(tanagerState.run.zones)}
                      runId={tanagerState.run.run_id} scene={tanagerState.run.scene_id ?? tanagerState.run.run_id}
                      height={400} externalSelectedId={tanagerZoneId}
                      onZoneSelect={z => { setTanagerZone(z); if (z) setTanagerZoneId(z.zone_id) }}
                    />
                  ) : (
                    <div className="flex flex-1 items-center justify-center p-6 bg-surface-50">
                      <p className="text-sm text-surface-400">No zone geometry for this run.</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Compare mode — only one done */}
            {anyDone && viewMode === 'compare' && !bothDone && (
              <div className="flex flex-1 flex-col overflow-hidden" style={{ minHeight: 0 }}>
                {enmapDone && enmapState.run && (
                  <ResultsPanel
                    sensor={enmapSensor} state={enmapState}
                    externalZoneId={enmapZoneId} activeZone={enmapZone}
                    activeTab={enmapTab} onTabChange={setEnmapTab}
                    onExternalZone={setEnmapZoneId} onActiveZone={setEnmapZone}
                    zoneRowRefs={enmapRowRefs}
                    onOpenAtlas={() => setAtlasOpen('enmap')}
                  />
                )}
                {tanagerDone && tanagerState.run && (
                  <ResultsPanel
                    sensor={tanagerSensor} state={tanagerState}
                    externalZoneId={tanagerZoneId} activeZone={tanagerZone}
                    activeTab={tanagerTab} onTabChange={setTanagerTab}
                    onExternalZone={setTanagerZoneId} onActiveZone={setTanagerZone}
                    zoneRowRefs={tanagerRowRefs}
                    onOpenAtlas={() => setAtlasOpen('planet_tanager')}
                  />
                )}
              </div>
            )}
          </main>
        </div>
      </div>

      {/* Atlas dialogs */}
      {atlasOpen === 'enmap' && enmapAtlas && enmapState.run && (
        <AtlasDialog atlas={enmapAtlas} runId={enmapState.run.run_id} sensor="enmap" onClose={closeAtlas} />
      )}
      {atlasOpen === 'planet_tanager' && tanagerAtlas && tanagerState.run && (
        <AtlasDialog atlas={tanagerAtlas} runId={tanagerState.run.run_id} sensor="planet_tanager" onClose={closeAtlas} />
      )}
    </>
  )
}
