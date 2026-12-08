'use client'

import { useEffect, useState, useCallback, Suspense } from 'react'
import { useSearchParams, useRouter } from 'next/navigation'
import { API_BASE, PROD_API_BASE } from '@/lib/config'
import {
  MapPin, AlertTriangle, Download, RefreshCw,
  BarChart3, List, ArrowLeft, ExternalLink,
} from 'lucide-react'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell
} from 'recharts'
import { parseCSV } from '@/lib/utils'
import ZoneMap from '@/components/ZoneMap'
import IndependentReferencePanel from '@/components/IndependentReferencePanel'

// ── Types ────────────────────────────────────────────────────────────────────

interface Zone {
  zone_id: string
  rank?: number             // display alias — may not exist in CSV
  priority_rank?: number    // actual CSV column name from engine
  priority_category: string
  mean_risk: number
  max_risk: number
  pixel_count: number
  recommendation: string
  threshold_type?: string
  high_priority_pct?: number
  area_m2?: number          // frontend alias
  approx_area_m2?: number   // actual CSV column name from engine
}

interface InspectionBudget {
  budget_fraction: number
  selected_pixels: number
  positive_recall: number
  coverage_percentage?: number
}

interface RunSummary {
  run_id: string
  mode: string
  scenes: string[]
  timestamp?: string
  limitations?: string[]
}

interface Location {
  country:      string
  country_code: string
  state:        string
  county:       string
  city:         string
  display_name: string
}

interface SceneStatistics {
  scene: string
  dimensions: [number, number]
  bands: number
  resolution_m: number
  valid_pixels: number
  total_pixels: number
  nodata_percentage: number
  crs: string
  processing_seconds: number
  priority_zone_count: number
  location?: Location
  thresholds: {
    low_medium_q50: number
    medium_high_q80: number
    high_priority_q95: number
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// API_BASE imported from @/lib/config — single source of truth

function priorityColor(cat: string) {
  if (!cat) return 'bg-surface-100 text-surface-700'
  const c = cat.toLowerCase()
  if (c.includes('high')) return 'bg-gold-100 text-gold-700'
  if (c.includes('medium')) return 'bg-teal-100 text-teal-700'
  if (c.includes('low')) return 'bg-primary-100 text-primary-700'
  return 'bg-teal-50 text-teal-700'
}

function priorityBorder(cat: string) {
  const c = (cat || '').toLowerCase()
  if (c.includes('high')) return 'border-l-gold-500'
  if (c.includes('medium')) return 'border-l-teal-500'
  if (c.includes('low')) return 'border-l-primary-500'
  return 'border-l-teal-400'
}

function riskBarColor(val: number) {
  if (val >= 2) return '#F5B52E'   // gold — high
  if (val >= 1.5) return '#008F83' // teal — medium-high
  if (val >= 1) return '#168A45'   // green — medium
  return '#63C72B'                 // accent lime — low
}

// ── Main Component ────────────────────────────────────────────────────────────

/** Pick the right backend based on run_id prefix:
 *  AGRQ-LIVE-API-*  → uploaded via prod API → prod.agrispectra-q.cloud
 *  everything else  → demo pre-loaded scenes → api.agrispectra-q.cloud
 */
function apiBase(runId: string): string {
  return runId.startsWith('AGRQ-LIVE-API-') ? PROD_API_BASE : API_BASE
}

function DashboardContent() {
  const searchParams = useSearchParams()
  const router = useRouter()

  const runId = searchParams.get('run_id') ?? ''
  // scene from URL is a hint only — uploaded runs use dynamic scene names
  // (e.g. 'upload_ce3a2cf2'). We fall back to the first scene in the API response.
  const sceneHint = searchParams.get('scene') ?? ''

  // Derived — recalculated whenever runId changes
  const BASE = apiBase(runId)

  const [summary, setSummary] = useState<RunSummary | null>(null)
  const [zones, setZones] = useState<Zone[]>([])
  const [budget, setBudget] = useState<InspectionBudget[]>([])
  const [sceneStats, setSceneStats] = useState<SceneStatistics | null>(null)
  // resolved scene name — set after API call (handles dynamic names like 'upload_abc123')
  const [scene, setScene] = useState<string>(sceneHint || 'scene_01_DT0000205230')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [geojson, setGeojson] = useState<any | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'zones' | 'budget' | 'chart'>('zones')
  const [techOpen, setTechOpen] = useState(false)
  const [zoneSearch, setZoneSearch] = useState('')
  const [zoneFilter, setZoneFilter] = useState<'all' | 'high' | 'medium' | 'low'>('all')
  // frozen: true means the backend was unreachable — we are showing a frozen demo fallback (spec §23.6)
  const [frozen, setFrozen] = useState(false)

  const load = useCallback(async () => {
    if (!runId) { setError('No run ID provided. Run an analysis first.'); setLoading(false); return }
    setLoading(true); setError(null); setFrozen(false)
    try {
      const [summaryRes, zonesRes, budgetRes] = await Promise.all([
        fetch(`${BASE}/api/runs/${runId}`),
        fetch(`${BASE}/api/runs/${runId}/zones`),
        fetch(`${BASE}/api/runs/${runId}/inspection`),
      ])

      if (!summaryRes.ok) throw new Error('Run not found. The backend may be offline.')
      const rawSummary = await summaryRes.json()
      setSummary({
        ...rawSummary,
        mode: rawSummary.mode ?? rawSummary.benchmark_note ?? 'LIVE ANALYSIS',
        timestamp: rawSummary.timestamp ?? rawSummary.created_at ?? undefined,
      })

      if (zonesRes.ok) {
        const zonesData = await zonesRes.json()
        // Prefer the hinted scene from URL; fall back to first available scene
        // This is critical for uploaded runs whose scene name is dynamic (e.g. 'upload_*')
        const files: { scene: string; download: string }[] = zonesData.files ?? []
        const sceneFile = files.find(f => f.scene === sceneHint) ?? files[0]
        const resolvedScene = sceneFile?.scene ?? sceneHint
        setScene(resolvedScene)
        if (sceneFile) {
          const csvRes = await fetch(`${BASE}${sceneFile.download}`)
          if (csvRes.ok) setZones(parseCSV<Zone>(await csvRes.text()))

          // Fetch scene_statistics.json
          const statsRes = await fetch(`${BASE}/api/runs/${runId}/files/${resolvedScene}/scene_statistics.json`)
          if (statsRes.ok) setSceneStats(await statsRes.json())

          // Fetch zones.geojson — engine outputs WGS-84 directly (EPSG:4326)
          const geoRes = await fetch(`${BASE}/api/runs/${runId}/files/${resolvedScene}/zones.geojson`)
          if (geoRes.ok) setGeojson(await geoRes.json())
        }
      }

      if (budgetRes.ok) {
        const budgetData = await budgetRes.json()
        const bfiles: { scene: string; download: string }[] = budgetData.files ?? []
        const sceneFile = bfiles.find(f => f.scene === sceneHint) ?? bfiles[0]
        if (sceneFile) {
          const csvRes = await fetch(`${BASE}${sceneFile.download}`)
          if (csvRes.ok) {
            // ── Backward compat shim: old CSV uses `budget` / `proxy_positive_coverage`
            // New engine writes: `budget_fraction` / `positive_recall` / `coverage_percentage`
            const raw = parseCSV<Record<string, number>>(await csvRes.text())
            const normalised: InspectionBudget[] = raw.map(row => ({
              budget_fraction:    row.budget_fraction   ?? row.budget,
              selected_pixels:    row.selected_pixels,
              positive_recall:    row.positive_recall   ?? row.proxy_positive_coverage,
              coverage_percentage: row.coverage_percentage,
            }))
            setBudget(normalised)
          }
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unknown error occurred'
      // Detect network / CORS / fetch failures — backend unreachable → frozen fallback (spec §23.5–23.6)
      const isNetworkError = e instanceof TypeError || msg.toLowerCase().includes('offline') || msg.toLowerCase().includes('fetch')
      if (isNetworkError) {
        setFrozen(true)
        setError(null)
      } else {
        setError(msg)
      }
    } finally {
      setLoading(false)
    }
  }, [runId, sceneHint])

  useEffect(() => { load() }, [load])

  const highCount = zones.filter(z => z.priority_category?.toLowerCase().includes('high')).length
  const medCount = zones.filter(z => z.priority_category?.toLowerCase().includes('medium')).length
  const avgRisk = zones.length ? (zones.reduce((a, z) => a + (z.mean_risk || 0), 0) / zones.length).toFixed(2) : '—'

  const filteredZones = zones.filter(z => {
    const matchesSearch = !zoneSearch.trim() ||
      z.zone_id.toLowerCase().includes(zoneSearch.toLowerCase()) ||
      (z.recommendation || '').toLowerCase().includes(zoneSearch.toLowerCase())
    const matchesFilter =
      zoneFilter === 'all' ||
      (zoneFilter === 'high'   && z.priority_category?.toLowerCase().includes('high')) ||
      (zoneFilter === 'medium' && z.priority_category?.toLowerCase().includes('medium')) ||
      (zoneFilter === 'low'    && z.priority_category?.toLowerCase().includes('low'))
    return matchesSearch && matchesFilter
  })

  // ── Frozen Fallback State — spec §23.5 + §23.6 ──
  if (frozen) return (
    <div className="min-h-screen bg-surface-50 flex items-center justify-center p-8">
      <div className="max-w-md w-full bg-white rounded-lg border border-surface-200 p-8 text-center">
        <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-surface-100 border border-surface-300 text-xs font-semibold text-surface-600 mb-5">
          <span className="w-2 h-2 rounded-full bg-surface-400" aria-hidden="true" />
          FROZEN DEMONSTRATION RESULT
        </div>
        <h2 className="text-lg font-semibold text-surface-900 mb-2">Live Analysis Unavailable</h2>
        <p className="text-surface-500 text-sm mb-1">
          The backend is not reachable. No new computation was executed.
        </p>
        <p className="text-surface-400 text-xs mb-6">
          This view displays a previously generated result for demonstration only. It is not a new live analysis.
        </p>
        <div className="flex gap-3 justify-center">
          <button onClick={() => router.push('/intelligence')} className="btn-outline inline-flex items-center gap-2">
            <ArrowLeft className="w-4 h-4" aria-hidden="true" /> New Analysis
          </button>
          <button onClick={load} className="btn-primary inline-flex items-center gap-2">
            <RefreshCw className="w-4 h-4" aria-hidden="true" /> Retry
          </button>
        </div>
      </div>
    </div>
  )

  // ── Error State ──
  if (error) return (
    <div className="min-h-screen bg-surface-50 flex items-center justify-center p-8">
      <div className="max-w-md w-full bg-white rounded-lg shadow-sm border border-red-200 p-8 text-center">
        <AlertTriangle className="w-12 h-12 text-red-500 mx-auto mb-4" aria-hidden="true" />
        <h2 className="text-xl font-semibold text-surface-900 mb-2">Dashboard Error</h2>
        <p className="text-surface-600 mb-6">{error}</p>
        <div className="flex gap-3 justify-center">
          <button onClick={() => router.push('/intelligence')} className="btn-outline inline-flex items-center gap-2">
            <ArrowLeft className="w-4 h-4" aria-hidden="true" /> New Analysis
          </button>
          <button onClick={load} className="btn-primary inline-flex items-center gap-2">
            <RefreshCw className="w-4 h-4" aria-hidden="true" /> Retry
          </button>
        </div>
      </div>
    </div>
  )

  // ── Loading State ──
  if (loading) return (
    <div className="min-h-screen bg-surface-50 flex items-center justify-center">
      <div className="text-center" role="status" aria-label="Loading analysis results">
        <div className="w-12 h-12 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin mx-auto mb-4" aria-hidden="true" />
        <p className="text-surface-600 font-medium">Loading analysis results…</p>
        <p className="text-surface-400 text-sm mt-1">Fetching zones and inspection data</p>
      </div>
    </div>
  )

  // Highest-ranked zone is the inspection decision. CSV order is usually ranked;
  // sort so a missing or shuffled file still answers "inspect first".
  const topZone = zones.length
    ? [...zones].sort((a, b) =>
        (a.priority_rank ?? a.rank ?? Number.MAX_SAFE_INTEGER) -
        (b.priority_rank ?? b.rank ?? Number.MAX_SAFE_INTEGER)
      )[0]
    : null
  const topAreaHa = topZone
    ? (() => {
        const m2 = topZone.approx_area_m2 ?? topZone.area_m2
        return m2 != null && Number.isFinite(m2) ? (m2 / 10000).toFixed(2) : null
      })()
    : null
  const topIsInspect = (topZone?.priority_category || '').toLowerCase().includes('high')

  return (
    <div className="min-h-screen bg-white">

      {/* ── Page Header — sticky below fixed nav ── */}
      <div className="bg-white border-b border-surface-200 sticky top-[var(--nav-height)] z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          {/* Breadcrumb */}
          <nav className="flex items-center gap-1 text-xs text-surface-400 mb-2" aria-label="Breadcrumb">
            <a href="/intelligence" className="hover:text-surface-700 transition-colors">Intelligence</a>
            <span aria-hidden="true">›</span>
            <span className="text-surface-600 font-medium">Dashboard</span>
          </nav>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <button
                onClick={() => router.push('/intelligence')}
                className="p-2 rounded-lg text-surface-500 hover:bg-surface-100 transition-colors flex-shrink-0"
                aria-label="Back to Intelligence — select a new scene"
              >
                <ArrowLeft className="w-5 h-5" aria-hidden="true" />
              </button>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-bold text-surface-900">Decision Dashboard</h1>
                  <span className="badge badge-live text-xs inline-flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-primary-500 animate-pulse" aria-hidden="true" /> LIVE ANALYSIS
                  </span>
                </div>
                <p className="text-xs text-surface-500 font-mono truncate">Run: {runId} · Scene: {scene}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
              {/* Quick-jump links — hidden on small screens */}
              <div className="hidden md:flex items-center gap-1 mr-2">
                <a
                  href="#tech-details"
                  className="text-xs text-surface-500 hover:text-surface-800 px-2.5 py-1.5 rounded hover:bg-surface-100 transition-colors"
                >
                  Tech Details
                </a>
                <a
                  href="#indref-section"
                  className="text-xs text-surface-500 hover:text-surface-800 px-2.5 py-1.5 rounded hover:bg-surface-100 transition-colors"
                >
                  References
                </a>
              </div>
              <button onClick={load} className="btn-outline py-2 px-3 sm:px-4 text-sm inline-flex items-center gap-1.5" aria-label="Refresh dashboard data">
                <RefreshCw className="w-4 h-4" aria-hidden="true" /> <span className="hidden sm:inline">Refresh</span>
              </button>
              <a
                href={`/export?run_id=${runId}&scene=${scene}`}
                className="btn-primary py-2 px-3 sm:px-4 text-sm inline-flex items-center gap-1.5"
                aria-label="Export all run artifacts"
              >
                <Download className="w-4 h-4" aria-hidden="true" /> <span className="hidden sm:inline">Export All</span>
              </a>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">

        {/* ── 1. DECISION — one zone, why, area, next action, then the map ── */}
        <section>
          <p className="section-label mb-4">WHERE SHOULD I INSPECT FIRST?</p>
          {zones.length === 0 || !topZone ? (
            <p className="text-sm text-surface-500">
              No high-priority spectral zones were generated for this run.
              This does not indicate biological health. It means that no connected region crossed
              the configured relative threshold.
            </p>
          ) : (
            <div className="grid lg:grid-cols-5 gap-4 items-stretch">
              <div className={`lg:col-span-2 bg-white rounded-lg p-5 flex flex-col border-y border-r border-surface-200 border-l-4 ${topIsInspect ? 'border-l-gold-500' : 'border-l-teal-500'}`}>
                <p className="text-xs font-bold tracking-widest text-gold-700 mb-3">
                  {topIsInspect ? 'INSPECT THIS ZONE FIRST' : 'HIGHEST-RANKED ZONE'}
                </p>
                <div className="flex items-center gap-2 mb-2">
                  <span
                    className="w-8 h-8 rounded-full bg-surface-100 flex items-center justify-center text-sm font-bold text-surface-700 flex-shrink-0"
                    aria-label={`Rank ${topZone.priority_rank ?? topZone.rank ?? 1}`}
                  >
                    <span aria-hidden="true">{topZone.priority_rank ?? topZone.rank ?? 1}</span>
                  </span>
                  <span className="font-mono font-semibold text-surface-900 text-sm truncate">{topZone.zone_id}</span>
                  <span className={`text-xs px-1.5 py-0.5 rounded font-medium flex-shrink-0 ${priorityColor(topZone.priority_category)}`}>
                    {topZone.priority_category || 'Unknown'}
                  </span>
                </div>
                <p className="text-sm text-surface-700 leading-relaxed mb-4">
                  {topZone.recommendation || 'Highest spectral anomaly relative to this scene’s baseline. Field verification required before any intervention.'}
                </p>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs mb-5">
                  <div>
                    <dt className="text-surface-400">Area</dt>
                    <dd className="font-semibold text-surface-900 tabular-nums">{topAreaHa ? `${topAreaHa} ha` : '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-surface-400">Mean anomaly</dt>
                    <dd className="font-semibold text-surface-900 tabular-nums">
                      {typeof topZone.mean_risk === 'number' ? `${topZone.mean_risk.toFixed(2)} σ` : '—'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-surface-400">Pixels</dt>
                    <dd className="font-semibold text-surface-900 tabular-nums">{topZone.pixel_count ?? '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-surface-400">Other high-priority zones</dt>
                    <dd className="font-semibold text-surface-900 tabular-nums">{Math.max(0, highCount - (topIsInspect ? 1 : 0))}</dd>
                  </div>
                </dl>
                <a
                  href={`/spectral-evidence?run_id=${runId}&scene=${scene}&zone_id=${encodeURIComponent(topZone.zone_id)}`}
                  className="btn-primary mt-auto justify-center text-sm"
                  aria-label={`Open spectral evidence for zone ${topZone.zone_id}`}
                >
                  Open spectral evidence
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                </a>
              </div>
              <div className="lg:col-span-3 min-h-[320px]">
                <ZoneMap
                  key={runId}
                  geojson={geojson}
                  zones={zones}
                  runId={runId}
                  scene={scene}
                  height={420}
                  externalSelectedId={topZone.zone_id}
                />
              </div>
            </div>
          )}
        </section>

        {/* Scene context — operational counts, not the inspection decision */}
        {zones.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 pb-6 border-b border-surface-100">
            {[
              { label: 'High-priority zones', value: String(highCount) },
              { label: 'Total spectral zones', value: String(zones.length) },
              { label: 'Avg anomaly score', value: `${avgRisk} σ` },
              { label: 'Scene coverage', value: sceneStats ? `${sceneStats.valid_pixels.toLocaleString()} px` : '—' },
              { label: 'Processing time', value: sceneStats ? `${sceneStats.processing_seconds.toFixed(1)} s` : '—' },
            ].map(({ label, value }) => (
              <div key={label} className="min-w-0">
                <div className="text-sm font-semibold text-surface-800 tabular-nums truncate" title={value}>{value}</div>
                <div className="text-xs text-surface-400 mt-0.5">{label}</div>
              </div>
            ))}
          </div>
        )}

        {/* Run metadata — compact inline, below decision */}
        {summary && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-surface-500 -mt-4 pb-4 border-b border-surface-100">
            <span>Run mode: <strong className="text-surface-700">{summary.mode}</strong></span>
            <span className="text-surface-200">|</span>
            <span>Scenes: <strong className="text-surface-700">{summary.scenes?.map((s: unknown) => typeof s === 'string' ? s : (s as Record<string, unknown>)?.scene ?? '').join(', ')}</strong></span>
            {summary.timestamp && (
              <>
                <span className="text-surface-200">|</span>
                <span>Time: <strong className="text-surface-700">{new Date(summary.timestamp).toLocaleString()}</strong></span>
              </>
            )}
            {/* Location from reverse geocoding */}
            {sceneStats?.location?.country && (
              <>
                <span className="text-surface-200">|</span>
                <span className="inline-flex items-center gap-1">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                  <strong className="text-surface-700">
                    {[sceneStats.location.city, sceneStats.location.state, sceneStats.location.country]
                      .filter(Boolean).join('، ')}
                  </strong>
                </span>
              </>
            )}
          </div>
        )}

        {/* ── 2. RANKED ZONES ── */}
        <section>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2">
              <p className="section-label">RANKED SPECTRAL-PRIORITY ZONES</p>
              {zones.length > 0 && (
                <span className="text-xs text-surface-400 font-normal tabular-nums">
                  {filteredZones.length < zones.length
                    ? `${filteredZones.length} / ${zones.length}`
                    : zones.length}
                </span>
              )}
            </div>
            <div className="flex gap-1 bg-surface-50 border border-surface-200 rounded-lg p-0.5 self-start sm:self-auto overflow-x-auto">
              {([
                { id: 'zones',  label: 'Zones',   icon: MapPin    },
                { id: 'chart',  label: 'Chart',   icon: BarChart3 },
                { id: 'budget', label: 'Budget',  icon: List      },
              ] as const).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => setActiveTab(id)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                    activeTab === id
                      ? 'bg-white border border-surface-200 text-surface-900 shadow-sm'
                      : 'text-surface-500 hover:text-surface-700'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" /> {label}
                </button>
              ))}
            </div>
          </div>

          {/* ── Search + filter toolbar — shown only on Zones tab ── */}
          {activeTab === 'zones' && zones.length > 0 && (
            <div className="flex flex-col sm:flex-row gap-2 mb-3">
              {/* Search input */}
              <div className="relative flex-1 min-w-0">
                <svg
                  width="14" height="14" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-surface-400 pointer-events-none"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
                </svg>
                <input
                  type="search"
                  placeholder="Search zones by ID or recommendation…"
                  value={zoneSearch}
                  onChange={e => setZoneSearch(e.target.value)}
                  className="input pl-8 text-sm w-full"
                  aria-label="Search zones"
                />
              </div>
              {/* Priority filter pills */}
              <div className="flex gap-1 flex-shrink-0">
                {([
                  { id: 'all',    label: 'All'    },
                  { id: 'high',   label: 'High'   },
                  { id: 'medium', label: 'Medium' },
                  { id: 'low',    label: 'Low'    },
                ] as const).map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setZoneFilter(id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                      zoneFilter === id
                        ? 'bg-surface-800 text-white border-surface-800'
                        : 'bg-white text-surface-600 border-surface-200 hover:border-surface-400'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Zones tab */}
          {activeTab === 'zones' && (
            <div>
              {zones.length === 0 ? (
                <div className="border border-surface-200 rounded-lg p-10 text-center text-surface-400 text-sm">
                  No spectral-priority zones found for this scene.
                </div>
              ) : filteredZones.length === 0 ? (
                <div className="border border-surface-200 rounded-lg p-8 text-center text-surface-400 text-sm">
                  No zones match your search or filter.{' '}
                  <button
                    type="button"
                    onClick={() => { setZoneSearch(''); setZoneFilter('all') }}
                    className="text-primary-600 hover:underline"
                  >
                    Clear filters
                  </button>
                </div>
              ) : (
                /* Scrollable container — caps height at ~520px (~8 zones) so sections below are reachable */
                <div
                  className="space-y-2 overflow-y-auto pr-1"
                  style={{ maxHeight: '520px' }}
                  role="list"
                  aria-label={`${filteredZones.length} spectral-priority zones`}
                >
                  {filteredZones.map((zone, idx) => (
                    <div
                      key={zone.zone_id || idx}
                      role="listitem"
                      className={`border-l-4 border border-surface-200 ${priorityBorder(zone.priority_category)} rounded-lg p-4 flex flex-col sm:flex-row sm:items-center gap-3 bg-white`}
                    >
                      <div
                        className="w-8 h-8 rounded-full bg-surface-100 flex items-center justify-center text-sm font-bold text-surface-600 flex-shrink-0"
                        aria-label={`Rank ${zone.priority_rank ?? zone.rank ?? idx + 1}`}
                      >
                        <span aria-hidden="true">{zone.priority_rank ?? zone.rank ?? idx + 1}</span>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 mb-1">
                          <span className="font-semibold text-surface-900 text-sm font-mono">{zone.zone_id}</span>
                          <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${priorityColor(zone.priority_category)}`}>
                            {zone.priority_category || 'Unknown'}
                          </span>
                          {(zone.priority_category || '').toLowerCase().includes('high') && (
                            <span className="text-xs text-gold-600 font-medium">INSPECT FIRST</span>
                          )}
                        </div>
                        <p className="text-xs text-surface-600 leading-relaxed">{zone.recommendation || 'Spectral anomaly relative to scene baseline. Field verification required.'}</p>
                        <div className="flex flex-wrap gap-3 text-xs text-surface-500 mt-1.5">
                          <span>Mean risk <strong className="text-surface-800">{typeof zone.mean_risk === 'number' ? zone.mean_risk.toFixed(3) : '—'}</strong></span>
                          <span>Max risk <strong className="text-surface-800">{typeof zone.max_risk === 'number' ? zone.max_risk.toFixed(3) : '—'}</strong></span>
                          <span>Pixels <strong className="text-surface-800">{zone.pixel_count ?? '—'}</strong></span>
                          {(zone.approx_area_m2 ?? zone.area_m2) != null && (
                            <span>Area <strong className="text-surface-800">{((zone.approx_area_m2 ?? zone.area_m2)! / 10000).toFixed(2)} ha</strong></span>
                          )}
                        </div>
                      </div>
                      <a
                        href={`/spectral-evidence?run_id=${runId}&scene=${scene}&zone_id=${encodeURIComponent(zone.zone_id)}`}
                        className="text-xs text-primary-600 hover:underline inline-flex items-center gap-1 flex-shrink-0"
                        aria-label={`View spectral evidence for zone ${zone.zone_id}`}
                      >
                        Evidence <ExternalLink className="w-3 h-3" aria-hidden="true" />
                      </a>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Chart tab */}
          {activeTab === 'chart' && (
            <div className="border border-surface-200 rounded-lg p-5 bg-white">
              {zones.length === 0 ? (
                <div className="text-center text-surface-400 py-16 text-sm">No data available</div>
              ) : (
                <figure>
                  <figcaption className="text-xs text-surface-500 mb-4">
                    Mean spectral-anomaly score — top 20 ranked zones (σ units above scene baseline).
                    Higher bars indicate stronger spectral deviation from the scene reference.
                  </figcaption>
                  {/* Screen-reader summary of top 3 zones */}
                  <p className="sr-only">
                    {`Bar chart showing mean risk scores. Top zone: ${zones[0]?.zone_id} with score ${zones[0]?.mean_risk?.toFixed(4) ?? '—'}. `
                     + (zones[1] ? `Second: ${zones[1].zone_id} score ${zones[1].mean_risk?.toFixed(4)}.` : '')
                     + (zones[2] ? ` Third: ${zones[2].zone_id} score ${zones[2].mean_risk?.toFixed(4)}.` : '')
                     + ` ${zones.length} zones total.`}
                  </p>
                  <ResponsiveContainer width="100%" height={300}>
                    <BarChart data={zones.slice(0, 20)} margin={{ top: 8, right: 16, left: 0, bottom: 56 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                      <XAxis dataKey="zone_id" tick={{ fontSize: 10 }} angle={-40} textAnchor="end" interval={0} />
                      <YAxis tick={{ fontSize: 11 }} />
                      <Tooltip formatter={(v: unknown) => [typeof v === 'number' ? v.toFixed(4) : String(v ?? ''), 'Mean risk'] as [string, string]} labelClassName="font-mono text-xs" />
                      <Bar dataKey="mean_risk" radius={[3, 3, 0, 0]}>
                        {zones.slice(0, 20).map((z, i) => (
                          <Cell key={i} fill={riskBarColor(z.mean_risk)} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </figure>
              )}
            </div>
          )}

          {/* Budget tab */}
          {activeTab === 'budget' && (
            <div className="border border-surface-200 rounded-lg p-5 bg-white">
              <h3 className="text-sm font-semibold text-surface-800 mb-1">Pixel-Level Proxy Inspection Coverage</h3>
              <p className="text-xs text-surface-500 mb-4">
                At a given inspection budget fraction, what share of high-anomaly pixels are captured?
                This is a proxy recall metric — not disease recall or field inspection accuracy.
              </p>
              {budget.length === 0 ? (
                <div className="text-center text-surface-400 py-10 text-sm">
                  Inspection budget data unavailable for this run.
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto mb-5">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-surface-100">
                          {['Budget', 'Selected pixels', 'Proxy recall', 'Coverage'].map(h => (
                            <th key={h} className="text-left py-2 px-3 text-xs font-medium text-surface-500 uppercase tracking-wide">{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-surface-50">
                        {budget.map((row, i) => (
                          <tr key={i} className="hover:bg-surface-50 transition-colors">
                            <td className="py-2 px-3 font-medium text-surface-900">{typeof row.budget_fraction === 'number' ? `${(row.budget_fraction * 100).toFixed(0)}%` : '—'}</td>
                            <td className="py-2 px-3 text-surface-600">{row.selected_pixels ?? '—'}</td>
                            <td className="py-2 px-3">
                              <div className="flex items-center gap-2">
                                <div className="flex-1 h-1.5 rounded-full bg-surface-100">
                                  <div className="h-full rounded-full bg-primary-500" style={{ width: `${Math.min(100, (row.positive_recall ?? 0) * 100)}%` }} />
                                </div>
                                <span className="text-surface-700 text-xs w-10 text-right">
                                  {typeof row.positive_recall === 'number' ? `${(row.positive_recall * 100).toFixed(1)}%` : '—'}
                                </span>
                              </div>
                            </td>
                            <td className="py-2 px-3 text-surface-600">
                              {typeof row.coverage_percentage === 'number' ? `${row.coverage_percentage.toFixed(1)}%` : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <figure>
                    <figcaption className="sr-only">
                      Bar chart showing pixel-level proxy recall at each inspection budget fraction.
                      This is a proxy metric — not disease recall or field inspection accuracy.
                    </figcaption>
                    <ResponsiveContainer width="100%" height={180}>
                      <BarChart data={budget} margin={{ top: 5, right: 16, left: 0, bottom: 5 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                        <XAxis dataKey="budget_fraction" tickFormatter={v => `${(v * 100).toFixed(0)}%`} tick={{ fontSize: 11 }} />
                        <YAxis tick={{ fontSize: 11 }} tickFormatter={v => `${(v * 100).toFixed(0)}%`} />
                        <Tooltip formatter={(v: unknown) => [typeof v === 'number' ? `${(v * 100).toFixed(1)}%` : String(v ?? ''), 'Proxy recall'] as [string, string]} />
                        <Bar dataKey="positive_recall" fill="#3b82f6" radius={[3, 3, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </figure>
                </>
              )}
            </div>
          )}

        </section>

        {/* ── 3. GEOSPATIAL OUTPUTS — after the decision, not before it ── */}
        <section>
          <p className="section-label mb-4">GEOSPATIAL OUTPUTS</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {[
              {
                label:    'Zone Boundaries',
                sub:      'GeoJSON · georeferenced polygons',
                url:      `${BASE}/api/runs/${runId}/files/${scene}/zones.geojson`,
                filename: `${runId}_zones.geojson`,
                icon: (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                ),
              },
              {
                label:    'Inspection Budget',
                sub:      'CSV · recall vs budget fraction',
                url:      `${BASE}/api/runs/${runId}/files/${scene}/inspection_budget.csv`,
                filename: `${runId}_inspection_budget.csv`,
                icon: (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
                ),
              },
              {
                label:    'Full Run Report',
                sub:      'JSON · run summary & metadata',
                url:      `${BASE}/api/runs/${runId}/report`,
                filename: `${runId}_report.json`,
                icon: (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                ),
              },
            ].map(({ label, sub, url, filename, icon }) => (
              <button
                key={label}
                type="button"
                onClick={async () => {
                  try {
                    const res = await fetch(url)
                    if (!res.ok) throw new Error(`HTTP ${res.status}`)
                    const blob = await res.blob()
                    const a = document.createElement('a')
                    a.href = URL.createObjectURL(blob)
                    a.download = filename
                    a.click()
                    URL.revokeObjectURL(a.href)
                  } catch (err) {
                    alert(`Download failed: ${err instanceof Error ? err.message : err}`)
                  }
                }}
                className="flex items-center gap-3 px-4 py-3 bg-white border border-surface-200 rounded-lg hover:border-primary-300 hover:bg-primary-50/30 transition-colors group w-full text-left cursor-pointer"
              >
                <span className="text-surface-400 group-hover:text-primary-600 transition-colors flex-shrink-0">{icon}</span>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-surface-800 group-hover:text-primary-700 transition-colors">{label}</div>
                  <div className="text-xs text-surface-400">{sub}</div>
                </div>
                <Download className="w-3.5 h-3.5 text-surface-300 group-hover:text-primary-500 transition-colors ml-auto flex-shrink-0" aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>

        {/* ── 4. TECHNICAL DETAILS DRAWER — spec §21 ── */}
        <section id="tech-details">
          <button
            type="button"
            onClick={() => setTechOpen(o => !o)}
            className="flex items-center gap-2 text-xs font-semibold text-surface-500 hover:text-surface-800 transition-colors py-2"
            aria-expanded={techOpen}
            aria-controls="tech-drawer"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
              className={`transition-transform duration-200 ${techOpen ? 'rotate-90' : ''}`} aria-hidden="true">
              <polyline points="9 18 15 12 9 6"/>
            </svg>
            TECHNICAL DETAILS
          </button>

          {techOpen && (
            <div
              id="tech-drawer"
              className="border border-surface-200 rounded-lg bg-white p-5 mt-1 animate-fade-up-sm"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-10 gap-y-4 text-xs">

                {/* Run identity */}
                <div>
                  <p className="font-bold text-surface-400 uppercase tracking-widest mb-2">Run</p>
                  <div className="space-y-1">
                    <div><span className="text-surface-400">Run ID </span><code className="code">{runId}</code></div>
                    <div><span className="text-surface-400">Scene </span><code className="code">{scene}</code></div>
                    <div><span className="text-surface-400">Mode </span><strong className="text-surface-700">{summary?.mode ?? '—'}</strong></div>
                    {summary?.timestamp && (
                      <div><span className="text-surface-400">Timestamp </span><strong className="text-surface-700">{new Date(summary.timestamp).toLocaleString()}</strong></div>
                    )}
                  </div>
                </div>

                {/* Scene metadata */}
                {sceneStats && (
                  <div>
                    <p className="font-bold text-surface-400 uppercase tracking-widest mb-2">Scene</p>
                    <div className="space-y-1">
                      <div><span className="text-surface-400">Dimensions </span><strong className="text-surface-700">{sceneStats.dimensions?.[0]} × {sceneStats.dimensions?.[1]} px</strong></div>
                      <div><span className="text-surface-400">Bands </span><strong className="text-surface-700">{sceneStats.bands}</strong></div>
                      <div><span className="text-surface-400">Resolution </span><strong className="text-surface-700">{sceneStats.resolution_m} m/px</strong></div>
                      <div><span className="text-surface-400">CRS </span><code className="code">{sceneStats.crs}</code></div>
                      <div><span className="text-surface-400">Valid pixels </span><strong className="text-surface-700">{sceneStats.valid_pixels?.toLocaleString()}</strong></div>
                      <div><span className="text-surface-400">NoData </span><strong className="text-surface-700">{sceneStats.nodata_percentage?.toFixed(2)}%</strong></div>
                      <div><span className="text-surface-400">Proc. time </span><strong className="text-surface-700">{sceneStats.processing_seconds?.toFixed(2)} s</strong></div>
                    </div>
                  </div>
                )}

                {/* Thresholds */}
                {sceneStats?.thresholds && (
                  <div>
                    <p className="font-bold text-surface-400 uppercase tracking-widest mb-2">Thresholds</p>
                    <div className="space-y-1">
                      <div><span className="text-surface-400">P50 (low/medium) </span><strong className="text-surface-700">{sceneStats.thresholds.low_medium_q50?.toFixed(4)}</strong></div>
                      <div><span className="text-surface-400">P80 (medium/high) </span><strong className="text-surface-700">{sceneStats.thresholds.medium_high_q80?.toFixed(4)}</strong></div>
                      <div><span className="text-surface-400">P95 (high priority) </span><strong className="text-surface-700">{sceneStats.thresholds.high_priority_q95?.toFixed(4)}</strong></div>
                    </div>
                    <p className="text-surface-400 mt-2 leading-relaxed">
                      Scene-relative percentile thresholds — not absolute disease severity levels.
                    </p>
                  </div>
                )}

                {/* Engine */}
                <div>
                  <p className="font-bold text-surface-400 uppercase tracking-widest mb-2">Engine</p>
                  <div className="space-y-1">
                    <div><span className="text-surface-400">Name </span><strong className="text-surface-700">Windowed Spectral Anomaly Matrix</strong></div>
                    <div><span className="text-surface-400">Bands used </span><strong className="text-surface-700">32 of 224 (evenly spaced)</strong></div>
                    <div><span className="text-surface-400">Risk metric </span><strong className="text-surface-700">RMS standardised deviation (σ)</strong></div>
                  </div>
                </div>

                {/* Limitations */}
                {summary?.limitations && summary.limitations.length > 0 && (
                  <div className="sm:col-span-2">
                    <p className="font-bold text-surface-400 uppercase tracking-widest mb-2">Limitations</p>
                    <ul className="space-y-0.5">
                      {summary.limitations.map((l, i) => (
                        <li key={i} className="flex items-start gap-2 text-surface-500">
                          <span className="text-surface-300 flex-shrink-0 mt-0.5">—</span>
                          {l}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        {/* ── 5. ADVANCED SPECTRAL ATLAS — spec §5, Atlas integration contract ── */}
        {/* Atlas is shown only when the run has completed analysis.
            The image is linked to run_id and scene — never from a different run.
            Disclaimer is mandatory and must appear with the image. */}
        <section id="advanced-atlas">
          <p className="section-label mb-3">ADVANCED SPECTRAL ATLAS</p>
          <div className="bg-white border border-surface-200 rounded-lg p-5">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 mb-4">
              <div>
                <h3 className="text-sm font-semibold text-surface-900 mb-1">Advanced Spectral Atlas</h3>
                <p className="text-xs text-surface-500 leading-relaxed max-w-lg">
                  Four synchronized views of relative spectral evidence and inspection priority.
                </p>
              </div>
              <div className="flex gap-2 flex-shrink-0">
                {/* Atlas download — uses correct /atlas/image endpoint from ATLAS API contract */}
                  <a
                    href={`${BASE}/api/runs/${runId}/atlas/image`}
                    download={`${runId}_advanced_spectral_atlas.png`}
                    className="btn-outline py-1.5 px-3 text-xs inline-flex items-center gap-1.5"
                    aria-label="Download Advanced Spectral Atlas PNG"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download Atlas
                  </a>
              </div>
            </div>

            {/* Panel legend — always shown regardless of atlas availability */}
            <div className="grid grid-cols-2 gap-2 mb-4">
              {[
                { n: 1, title: 'Spectral anomaly score',           sub: 'RMS standardized deviation' },
                { n: 2, title: 'Relative spectral-priority classes', sub: 'P50 / P80 / P95 thresholds' },
                { n: 3, title: 'Threshold ambiguity proxy',         sub: 'Not measurement uncertainty' },
                { n: 4, title: 'P95 high-priority footprint',       sub: 'Inspection candidate areas' },
              ].map(({ n, title, sub }) => (
                <div key={n} className="flex items-start gap-2 text-xs">
                  <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-primary-100 text-primary-700 font-bold flex-shrink-0 mt-0.5">{n}</span>
                  <div>
                    <span className="font-medium text-surface-800 block leading-tight">{title}</span>
                    <span className="text-surface-400">{sub}</span>
                  </div>
                </div>
              ))}
            </div>

            {/* Atlas metadata */}
            <div className="flex flex-wrap gap-3 text-xs text-surface-500 mb-4 pb-4 border-b border-surface-100">
              <span>Scene <code className="code font-mono">{scene}</code></span>
              <span className="text-surface-200">|</span>
              <span>Run <code className="code font-mono">{runId}</code></span>
              {sceneStats?.crs && (
                <>
                  <span className="text-surface-200">|</span>
                  <span>CRS <code className="code font-mono">{sceneStats.crs}</code></span>
                </>
              )}
            </div>

            {/* Generate atlas command for reproducibility */}
            <details className="text-xs">
              <summary className="cursor-pointer text-surface-500 hover:text-surface-800 font-medium mb-2">
                Regenerate from source (command line)
              </summary>
              <div className="bg-surface-800 rounded-lg p-3 mt-2">
                <pre className="text-green-400 font-mono leading-relaxed text-xs whitespace-pre-wrap break-all">{`python deliverables/agrispectraq_integration_package/tools/generate_spectral_atlas.py \\
  results/sample_demo/AGRQ-SAMPLE-20261004-170459-de4b6c/${scene} \\
  --output results/figures/${scene}_advanced_atlas.png \\
  --title "${scene}"`}</pre>
              </div>
            </details>

            {/* Mandatory atlas caveat */}
            <div className="mt-4 flex items-start gap-2 text-xs text-surface-500 border-t border-surface-100 pt-4">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-surface-400 flex-shrink-0 mt-0.5">
                <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
              </svg>
              <span className="font-medium text-surface-600">
                Relative prioritisation only; field verification required.
              </span>
            </div>
          </div>
        </section>

        {/* ── 6. INDEPENDENT REFERENCES — corroborating evidence, not ground truth ── */}
        <div id="indref-section">
          <IndependentReferencePanel
            runId={runId}
            scene={scene}
            apiBase={BASE}
          />
        </div>

        {/* ── 7. SCIENTIFIC CAVEAT — always visible — approved global disclaimer ── */}
        <div className="flex items-start gap-3 bg-gold-50 border border-gold-200 rounded-lg p-4 text-sm">
          <AlertTriangle className="w-4 h-4 text-gold-600 flex-shrink-0 mt-0.5" />
          <p className="text-gold-800 text-xs leading-relaxed">
            <strong>AgriSpectra-Q produces relative hyperspectral evidence for agricultural inspection prioritization.</strong>{' '}
            Its outputs are not confirmed crop diagnoses.
            Independent field observations and agronomic review are required before intervention.
          </p>
        </div>

      </div>
    </div>
  )
}

export default function DashboardPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-surface-50 flex items-center justify-center">
        <div className="w-10 h-10 border-4 border-primary-200 border-t-primary-600 rounded-full animate-spin" />
      </div>
    }>
      <DashboardContent />
    </Suspense>
  )
}
