import { API_BASE } from '@/lib/config'

export type SensorId = 'enmap' | 'planet_tanager'
export type ExperimentState = 'queued' | 'processing' | 'finalizing' | 'completed' | 'failed'

export interface UploadProgress {
  percent: number | null
  bytesSent: number
  bytesTotal: number
}

export interface UploadedRun {
  run_id: string
  sensor: SensorId
  status: 'queued'
  status_url: string
}

export interface RunArtifact {
  name: string
  relative_path: string
  size_bytes: number
  url: string
}

export interface ExperimentZone {
  zone_id: string
  rank?: number
  priority_rank?: number
  priority_category: string
  decision?: string
  mean_risk: number
  max_risk: number
  pixel_count: number
  approx_area_m2?: number
  recommendation?: string
  centroid_lon?: number
  centroid_lat?: number
  [key: string]: string | number | undefined
}

export interface ExperimentStatus {
  run_id: string
  sensor: SensorId
  status: ExperimentState
  phase?: string
  scene_id?: string
  created_at?: string
  updated_at?: string
  error?: string
  provenance?: Record<string, unknown>
  summary?: Record<string, unknown>
  zones?: ExperimentZone[]
  artifacts?: RunArtifact[]
  warnings?: string[]
}

function apiUrl(path: string): string {
  return `${API_BASE}${path}`
}

export function uploadScene(
  sensor: SensorId,
  file: File,
  onProgress?: (progress: UploadProgress) => void,
): { promise: Promise<UploadedRun>; abort: () => void } {
  const xhr = new XMLHttpRequest()
  const form = new FormData()
  form.append('sensor', sensor)
  form.append('file', file, file.name)

  const promise = new Promise<UploadedRun>((resolve, reject) => {
    xhr.open('POST', apiUrl('/api/experiments/upload'))
    xhr.timeout = 0
    xhr.upload.onprogress = event => {
      onProgress?.({
        percent: event.lengthComputable ? Math.round((event.loaded / event.total) * 100) : null,
        bytesSent: event.loaded,
        bytesTotal: event.lengthComputable ? event.total : 0,
      })
    }
    xhr.onerror = () => reject(new Error('تعذر الاتصال بخادم التحليل. تحقق من الاتصال ثم أعد المحاولة.'))
    xhr.onabort = () => reject(new DOMException('تم إيقاف رفع الملف.', 'AbortError'))
    xhr.onload = () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(xhr.responseText || '{}') as Record<string, unknown> } catch { /* handled below */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(typeof body.error === 'string' ? body.error : `فشل الرفع (HTTP ${xhr.status}).`))
        return
      }
      resolve(body as unknown as UploadedRun)
    }
    xhr.send(form)
  })

  return { promise, abort: () => xhr.abort() }
}

export async function getExperiment(runId: string, signal?: AbortSignal): Promise<ExperimentStatus> {
  const response = await fetch(apiUrl(`/api/experiments/${encodeURIComponent(runId)}`), {
    method: 'GET', cache: 'no-store', signal,
  })
  const body = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `تعذر قراءة حالة التشغيل (HTTP ${response.status}).`)
  return body as unknown as ExperimentStatus
}

export async function getGeoJson(runId: string, artifact: RunArtifact): Promise<GeoJSON.FeatureCollection> {
  const response = await fetch(apiUrl(artifact.url), { cache: 'no-store' })
  if (!response.ok) throw new Error(`تعذر تحميل ملف المناطق (${response.status}).`)
  return await response.json() as GeoJSON.FeatureCollection
}

export function artifactHref(artifact: RunArtifact): string {
  return apiUrl(artifact.url)
}

export function findArtifact(run: ExperimentStatus, fileName: string): RunArtifact | undefined {
  return run.artifacts?.find(file => file.name === fileName)
}
