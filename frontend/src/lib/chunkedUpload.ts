/**
 * Chunked/Resumable upload for large files
 * Splits file into 5MB chunks and uploads sequentially
 * Can resume from last successful chunk on network failure
 */

import type { SensorId } from './sensorRuns'

const CHUNK_SIZE = 5 * 1024 * 1024 // 5 MB per chunk
const MAX_RETRIES = 3

export interface ChunkedUploadProgress {
  percent: number
  bytesUploaded: number
  totalBytes: number
  chunksCompleted: number
  totalChunks: number
  currentChunk: number
  speed: number // bytes per second
  eta: number // seconds remaining
}

export interface ChunkedUploadResult {
  run_id: string
  status: string
  sensor: string
}

function prodUrl(path: string): string {
  return `https://prod.agrispectra-q.cloud${path}`
}

export class ChunkedUploader {
  private file: File
  private sensor: SensorId
  private uploadId: string | null = null
  private aborted = false
  private onProgress?: (progress: ChunkedUploadProgress) => void
  
  private startTime = Date.now()
  private lastUpdateTime = Date.now()
  private lastUpdateBytes = 0

  constructor(
    file: File,
    sensor: SensorId,
    onProgress?: (progress: ChunkedUploadProgress) => void
  ) {
    this.file = file
    this.sensor = sensor
    this.onProgress = onProgress
  }

  abort() {
    this.aborted = true
  }

  async upload(): Promise<ChunkedUploadResult> {
    // Step 1: Initialize upload session
    this.uploadId = await this.initUpload()
    
    // Step 2: Upload chunks
    const totalChunks = Math.ceil(this.file.size / CHUNK_SIZE)
    
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      if (this.aborted) {
        throw new Error('Upload cancelled')
      }
      
      const start = chunkIndex * CHUNK_SIZE
      const end = Math.min(start + CHUNK_SIZE, this.file.size)
      const chunk = this.file.slice(start, end)
      
      await this.uploadChunk(chunkIndex, chunk, totalChunks)
    }
    
    // Step 3: Complete upload and trigger analysis
    return await this.completeUpload()
  }

  private async initUpload(): Promise<string> {
    const response = await fetch(prodUrl('/api/chunked/init'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: this.file.name,
        total_size: this.file.size,
        sensor: this.sensor
      })
    })

    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw new Error(error.error || `Init failed: ${response.status}`)
    }

    const data = await response.json()
    return data.upload_id
  }

  private async uploadChunk(
    chunkIndex: number,
    chunk: Blob,
    totalChunks: number,
    retryCount = 0
  ): Promise<void> {
    try {
      const form = new FormData()
      form.append('upload_id', this.uploadId!)
      form.append('chunk_index', chunkIndex.toString())
      form.append('chunk', chunk)

      const response = await fetch(prodUrl('/api/chunked/chunk'), {
        method: 'POST',
        body: form
      })

      if (!response.ok) {
        throw new Error(`Chunk ${chunkIndex} failed: ${response.status}`)
      }

      // Update progress
      const bytesUploaded = (chunkIndex + 1) * CHUNK_SIZE
      const now = Date.now()
      const timeDiff = (now - this.lastUpdateTime) / 1000
      const bytesDiff = bytesUploaded - this.lastUpdateBytes
      
      let speed = 0
      let eta = 0
      
      if (timeDiff > 0) {
        speed = bytesDiff / timeDiff
        const remaining = this.file.size - bytesUploaded
        eta = speed > 0 ? remaining / speed : 0
      }
      
      this.lastUpdateTime = now
      this.lastUpdateBytes = bytesUploaded

      this.onProgress?.({
        percent: Math.round((bytesUploaded / this.file.size) * 100),
        bytesUploaded: Math.min(bytesUploaded, this.file.size),
        totalBytes: this.file.size,
        chunksCompleted: chunkIndex + 1,
        totalChunks,
        currentChunk: chunkIndex + 1,
        speed,
        eta
      })
      
    } catch (error) {
      // Retry on failure
      if (retryCount < MAX_RETRIES && !this.aborted) {
        console.warn(`Chunk ${chunkIndex} failed, retry ${retryCount + 1}/${MAX_RETRIES}`)
        await new Promise(resolve => setTimeout(resolve, 1000 * (retryCount + 1)))
        return this.uploadChunk(chunkIndex, chunk, totalChunks, retryCount + 1)
      }
      throw error
    }
  }

  private async completeUpload(): Promise<ChunkedUploadResult> {
    const form = new FormData()
    form.append('upload_id', this.uploadId!)
    form.append('sensor', this.sensor)

    const response = await fetch(prodUrl('/api/chunked/complete'), {
      method: 'POST',
      body: form
    })

    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      throw new Error(error.error || `Complete failed: ${response.status}`)
    }

    return await response.json()
  }
}

export function uploadChunked(
  sensor: SensorId,
  file: File,
  onProgress?: (progress: ChunkedUploadProgress) => void
): { promise: Promise<ChunkedUploadResult>; abort: () => void } {
  const uploader = new ChunkedUploader(file, sensor, onProgress)
  
  return {
    promise: uploader.upload(),
    abort: () => uploader.abort()
  }
}
