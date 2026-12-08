/**
 * sensorRuns.ts — API client for the dual-sensor upload panel.
 *
 * ROUTING DECISION (confirmed from live server inspection):
 *
 *   api.agrispectra-q.cloud  →  Demo API  — 3 pre-loaded EnMAP scenes only.
 *                                           Does NOT have /api/experiments/* endpoints.
 *                                           Sending a file there → 404.
 *
 *   prod.agrispectra-q.cloud →  Production upload API — accepts user GeoTIFF.
 *                                Endpoints:
 *                                  POST   /api/upload
 *                                  GET    /api/runs/<run_id>
 *                                  GET    /api/runs/<run_id>/zones
 *                                  GET    /api/runs/<run_id>/files/<scene>/<filename>
 *
 * This module uses PROD_API_BASE for all file-upload and status operations.
 * The sensor field is accepted in the form but ignored by the prod server
 * (EnMAP GeoTIFF only); it is kept for forward-compatibility with the
 * dual_sensor Blueprint when that is deployed.
 */

import { PROD_API_BASE } from '@/lib/config'

export type SensorId = 'enmap' | 'planet_tanager'
export type ExperimentState = 'queued' | 'processing' | 'finalizing' | 'completed' | 'failed'

export interface UploadProgress {
  percent:    number | null
  bytesSent:  number
  bytesTotal: number
}

export interface UploadedRun {
  run_id:     string
  sensor:     SensorId
  status:     ExperimentState
  status_url: string
}

export interface RunArtifact {
  name:          string
  relative_path: string
  size_bytes:    number
  url:           string
}

export interface ExperimentZone {
  zone_id:           string
  rank?:             number
  priority_rank?:    number
  priority_category: string
  decision?:         string
  mean_risk:         number
  max_risk:          number
  pixel_count:       number
  approx_area_m2?:   number
  recommendation?:   string
  centroid_lon?:     number
  centroid_lat?:     number
  threshold_type?:   string
  [key: string]: string | number | undefined
}

export interface ExperimentStatus {
  run_id:      string
  sensor:      SensorId
  status:      ExperimentState
  phase?:      string
  scene_id?:   string
  scenes?:     string[]
  created_at?: string
  updated_at?: string
  error?:      string
  provenance?: Record<string, unknown>
  summary?:    Record<string, unknown>
  zones?:      ExperimentZone[]
  artifacts?:  RunArtifact[]
  warnings?:   string[]
}

/* ── URL helpers ──────────────────────────────────────────────────────────────── */

function prodUrl(path: string): string {
  // Avoid double-slash if PROD_API_BASE already ends with /
  return `${PROD_API_BASE.replace(/\/$/, '')}${path}`
}

/* ── Response shape adapters ─────────────────────────────────────────────────── */
/**
 * The prod server's POST /api/upload response and GET /api/runs/<id> shape
 * differs from ExperimentStatus. This adapter normalises both into the
 * single shape the panel consumes.
 *
 * Prod upload response:
 *   { run_id, scene, status: "completed"|"processing", mode, scenes, ... }
 *
 * Prod run_summary.json (GET /api/runs/<id>):
 *   { run_id, live, mode, source, filename, timestamp, scenes, scene_stats,
 *     limitations, status }
 */
function adaptProdRun(raw: Record<string, unknown>, sensor: SensorId): ExperimentStatus {
  const runId   = String(raw.run_id ?? '')
  const rawStat = String(raw.status ?? 'completed').toLowerCase()
  const status: ExperimentState =
    rawStat === 'completed'  ? 'completed'  :
    rawStat === 'failed'     ? 'failed'     :
    rawStat === 'processing' ? 'processing' :
    rawStat === 'queued'     ? 'queued'     :
    'completed'

  // Production runs may return scenes as either string IDs or scene metadata objects.
  const scenes = extractSceneIds(raw)
  const summary = raw.summary && typeof raw.summary === 'object'
    ? raw.summary as Record<string, unknown>
    : {}
  const sceneId = String(raw.scene_id ?? raw.scene ?? scenes[0] ?? summary.scene_id ?? runId)

  // artifacts — build from scene_stats file lists when available
  const artifacts: RunArtifact[] = buildArtifacts(runId, raw)

  // zones — prod run_summary may embed scene_stats with zone data
  const zones: ExperimentZone[] = extractZones(raw)

  const warnings: string[] = []
  if (Array.isArray(raw.limitations)) {
    for (const l of raw.limitations as string[]) warnings.push(String(l))
  }

  return {
    run_id:    runId,
    sensor,
    status,
    phase:     status === 'processing' ? 'Analyzing scene…' : undefined,
    scene_id:  sceneId,
    created_at: String(raw.timestamp ?? raw.created_at ?? raw.started_utc ?? summary.created_at ?? ''),
    updated_at: String(raw.timestamp ?? raw.updated_at ?? summary.created_at ?? ''),
    error:     status === 'failed' ? String(raw.error ?? 'Processing failed.') : undefined,
    artifacts,
    zones,
    warnings,
    provenance: raw as Record<string, unknown>,
  }
}

/**
 * Build a RunArtifact[] list from the prod server's known file structure.
 * GET /api/runs/<run_id>/files/<scene>/<filename>
 */
function extractSceneIds(raw: Record<string, unknown>): string[] {
  if (!Array.isArray(raw.scenes)) return []
  return raw.scenes.flatMap(scene => {
    if (typeof scene === 'string' && scene.trim()) return [scene]
    if (scene && typeof scene === 'object' && 'scene' in scene) {
      const id = (scene as { scene?: unknown }).scene
      if (typeof id === 'string' && id.trim()) return [id]
    }
    return []
  })
}

function buildArtifacts(runId: string, raw: Record<string, unknown>): RunArtifact[] {
  const artifacts: RunArtifact[] = []
  const scenes = extractSceneIds(raw)
  const fallbackScene = raw.scene_id ?? raw.scene
  if (!scenes.length && typeof fallbackScene === 'string' && fallbackScene.trim()) {
    scenes.push(fallbackScene)
  }
  if (!scenes.length) return artifacts

  const knownFiles: Array<{ name: string; sizeBytes: number }> = [
    { name: 'zones.geojson',          sizeBytes: 0 },
    { name: 'zones.csv',              sizeBytes: 0 },
    { name: 'spectral_evidence.csv',  sizeBytes: 0 },
    { name: 'inspection_budget.csv',  sizeBytes: 0 },
    { name: 'risk_map.tif',           sizeBytes: 0 },
    { name: 'priority_map.tif',       sizeBytes: 0 },
    { name: 'spectral_atlas.png',     sizeBytes: 0 },
    { name: 'scene_statistics.json',  sizeBytes: 0 },
    { name: 'metrics.json',           sizeBytes: 0 },
  ]

  for (const scene of scenes) {
    for (const f of knownFiles) {
      const relPath = `${scene}/${f.name}`
      artifacts.push({
        name:          f.name,
        relative_path: relPath,
        size_bytes:    f.sizeBytes,
        url:           `/api/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(scene)}/${encodeURIComponent(f.name)}`,
      })
    }
  }
  return artifacts
}

/**
 * Extract zones from prod run_summary / scene_stats if embedded.
 * Falls back to empty array — zones will be loaded from zones.geojson separately.
 */
function extractZones(raw: Record<string, unknown>): ExperimentZone[] {
  // If the run already embedded zone rows directly
  if (Array.isArray(raw.zones)) {
    return (raw.zones as Record<string, unknown>[]).map((z, i) => ({
      zone_id:           String(z.zone_id ?? z.id ?? `zone-${i + 1}`),
      rank:              Number(z.rank ?? z.priority_rank ?? i + 1),
      priority_rank:     Number(z.priority_rank ?? z.rank ?? i + 1),
      priority_category: String(z.priority_category ?? 'HIGH PRIORITY'),
      mean_risk:         Number(z.mean_risk ?? 0),
      max_risk:          Number(z.max_risk ?? z.mean_risk ?? 0),
      pixel_count:       Number(z.pixel_count ?? 0),
      approx_area_m2:    Number(z.approx_area_m2 ?? 0),
      recommendation:    String(z.recommendation ?? ''),
      centroid_lon:      Number(z.centroid_lon ?? 0),
      centroid_lat:      Number(z.centroid_lat ?? 0),
    }))
  }
  return []
}

/* ── Upload ──────────────────────────────────────────────────────────────────── */

export function uploadScene(
  sensor: SensorId,
  file: File,
  onProgress?: (progress: UploadProgress) => void,
): { promise: Promise<UploadedRun>; abort: () => void } {
  const xhr  = new XMLHttpRequest()
  const form = new FormData()
  // Use the working /api/upload endpoint for BOTH sensors
  // The server now accepts an optional 'sensor' parameter
  form.append('sensor', sensor)
  form.append('file', file, file.name)

  const promise = new Promise<UploadedRun>((resolve, reject) => {
    // Use the SAME endpoint for both - /api/upload works reliably
    xhr.open('POST', prodUrl('/api/upload'))
    xhr.timeout = 0   // no client-side timeout — large files need time

    xhr.upload.onprogress = event => {
      onProgress?.({
        percent:    event.lengthComputable ? Math.round((event.loaded / event.total) * 100) : null,
        bytesSent:  event.loaded,
        bytesTotal: event.lengthComputable ? event.total : 0,
      })
    }

    xhr.onerror = () => {
      // Network error or connection lost
      const bytesUploaded = xhr.upload ? Math.round((xhr as any)._lastProgress?.loaded / (1024 * 1024)) : 0
      reject(new Error(
        `Network error: Connection lost during upload` +
        (bytesUploaded > 0 ? ` after ${bytesUploaded} MB. ` : '. ') +
        `Check your connection and retry.`
      ))
    }

    xhr.ontimeout = () =>
      reject(new Error('Upload timeout: Server did not respond. The file may be too large or the connection too slow.'))

    xhr.onabort = () =>
      reject(new DOMException('Upload was cancelled.', 'AbortError'))

    xhr.onload = () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(xhr.responseText || '{}') as Record<string, unknown> } catch { /* handled below */ }

      if (xhr.status < 200 || xhr.status >= 300) {
        const msg =
          typeof body.error === 'string' ? body.error :
          xhr.status === 413 ? 'File too large (exceeds server limit of 2 GB)' :
          xhr.status === 408 ? 'Request timeout (server did not receive complete upload)' :
          xhr.status === 502 || xhr.status === 504 ? 'Gateway timeout (upload too slow or file too large)' :
          xhr.status === 0 ? 'Network error or CORS blocked' :
          `Upload failed (HTTP ${xhr.status}).`
        reject(new Error(`HTTP ${xhr.status}: ${msg}`))
        return
      }

      // Prod server returns {run_id, status, ...} directly on success.
      // Map into UploadedRun so the panel can begin polling.
      const runId  = String(body.run_id ?? '')
      const status = String(body.status ?? 'queued') as ExperimentState
      resolve({
        run_id:     runId,
        sensor,
        status:     (status === 'completed' || status === 'failed' ? status : 'queued') as UploadedRun['status'],
        status_url: `/api/runs/${runId}`,
      })
    }

    xhr.send(form)
  })

  return { promise, abort: () => xhr.abort() }
}

/* ── Polling — GET run status ────────────────────────────────────────────────── */

export async function getExperiment(
  runId: string,
  signal?: AbortSignal,
  sensor: SensorId = 'enmap',
): Promise<ExperimentStatus> {
  // Prod: GET /api/runs/<run_id>
  const response = await fetch(prodUrl(`/api/runs/${encodeURIComponent(runId)}`), {
    method: 'GET', cache: 'no-store', signal,
  })
  const body = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    const msg = typeof body.error === 'string' ? body.error : `HTTP ${response.status}`
    throw new Error(msg)
  }
  return adaptProdRun(body, sensor)
}

/* ── GeoJSON loader ──────────────────────────────────────────────────────────── */

export async function getGeoJson(
  _runId: string,
  artifact: RunArtifact,
): Promise<GeoJSON.FeatureCollection> {
  const url = artifact.url.startsWith('http') ? artifact.url : prodUrl(artifact.url)
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Failed to load zone geometry (${response.status}).`)
  return await response.json() as GeoJSON.FeatureCollection
}

/* ── Artifact URL helper ─────────────────────────────────────────────────────── */

export function artifactHref(artifact: RunArtifact): string {
  return artifact.url.startsWith('http') ? artifact.url : prodUrl(artifact.url)
}

/* ── Manifest search helper ──────────────────────────────────────────────────── */

export function findArtifact(run: ExperimentStatus, fileName: string): RunArtifact | undefined {
  return run.artifacts?.find(a => a.name === fileName)
}
