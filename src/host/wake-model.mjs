/** On-demand verified wake model cache (ModelScope primary, GitHub Release fallback). */
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, readFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, rename, rm, stat, unlink, copyFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { duetHome } from './storage-paths.mjs'
import { duetEnv } from './environment.mjs'

const execFileAsync = promisify(execFile)
const MANIFEST_URL = new URL('../../assets/wake/manifest.json', import.meta.url)

function readManifestModel() {
  const manifest = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'))
  return manifest.model
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  const { createReadStream } = await import('node:fs')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', resolve)
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

async function verifyPinnedFile(filePath, spec) {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size !== spec.bytes) return false
    return (await sha256File(filePath)) === spec.sha256
  } catch { return false }
}

export class WakeModelManager {
  constructor({ model = readManifestModel(), dir = null, fetcher = fetch, extractTar = null } = {}) {
    this.model = model
    this.dir = dir || duetEnv('WAKE_MODEL_DIR') || join(duetHome(), 'cache', 'wake', model.id)
    this.fetcher = fetcher
    this.extractTar = extractTar
    this.state = 'idle'
    this.source = null
    this.error = null
    this.downloadedBytes = 0
    this.totalBytes = Object.values(model.files).reduce((sum, f) => sum + f.bytes, 0)
    this.inflight = null
    this.controller = null
    this.verified = false
  }

  filePath(name) {
    if (!Object.hasOwn(this.model.files, name)) return null
    return join(this.dir, name)
  }

  async checkReady() {
    if (this.verified) {
      try {
        for (const name of Object.keys(this.model.files)) await access(join(this.dir, name))
        return true
      } catch { this.verified = false }
    }
    for (const [name, spec] of Object.entries(this.model.files)) {
      if (!await verifyPinnedFile(join(this.dir, name), spec)) return false
    }
    this.verified = true
    this.state = 'ready'
    this.error = null
    this.downloadedBytes = this.totalBytes
    return true
  }

  snapshot() {
    const ready = this.verified && this.state === 'ready'
    const progress = this.totalBytes > 0 ? Math.min(1, Math.max(0, this.downloadedBytes / this.totalBytes)) : 0
    return {
      state: ready ? 'ready' : this.state,
      ready,
      model_id: this.model.id,
      license: this.model.license,
      downloaded_bytes: ready ? this.totalBytes : this.downloadedBytes,
      total_bytes: this.totalBytes,
      progress: ready ? 1 : Math.round(progress * 1000) / 1000,
      source: this.source,
      error: this.error,
      files: ready ? Object.fromEntries(Object.entries(this.model.files).map(([k, v]) => [k, v.sha256])) : null,
    }
  }

  async status() {
    if (this.state !== 'downloading') {
      const ready = await this.checkReady()
      if (!ready && this.state === 'ready') this.state = 'idle'
    }
    return this.snapshot()
  }

  async downloadFile(url, destPath, spec, onBytes, signal) {
    const response = await this.fetcher(url, { signal, redirect: 'follow' })
    if (!response.ok || !response.body) throw Error(`wake_download_http_${response.status}`)
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 })
    const temp = `${destPath}.${randomUUID()}.tmp`
    const hash = createHash('sha256')
    let written = 0
    try {
      const out = createWriteStream(temp, { mode: 0o600, flags: 'wx' })
      const reader = response.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          written += value.byteLength
          if (written > spec.bytes + 1024) throw Error('wake_download_size_exceeded')
          hash.update(value)
          if (!out.write(value)) await new Promise(resolve => out.once('drain', resolve))
          onBytes(value.byteLength)
        }
      } finally {
        reader.releaseLock?.()
        await new Promise((resolve, reject) => { out.on('error', reject); out.end(resolve) })
      }
      const digest = hash.digest('hex')
      if (written !== spec.bytes || digest !== spec.sha256) throw Error('wake_download_checksum_mismatch')
      await rename(temp, destPath)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }

  async downloadFromModelScope(signal) {
    this.source = 'modelscope'
    const base = this.model.mirrors.modelscope
    let completedBefore = 0
    for (const [name, spec] of Object.entries(this.model.files)) {
      const target = join(this.dir, name)
      if (await verifyPinnedFile(target, spec)) {
        completedBefore += spec.bytes
        this.downloadedBytes = completedBefore
        continue
      }
      let fileBytes = 0
      await this.downloadFile(new URL(spec.modelscopePath, base).href, target, spec, delta => {
        fileBytes += delta
        this.downloadedBytes = Math.min(this.totalBytes, completedBefore + fileBytes)
      }, signal)
      completedBefore += spec.bytes
      this.downloadedBytes = completedBefore
    }
  }

  async downloadFromGithubArchive(signal) {
    this.source = 'github'
    const archiveUrl = this.model.mirrors.githubArchive
    const response = await this.fetcher(archiveUrl, { signal, redirect: 'follow' })
    if (!response.ok || !response.body) throw Error(`wake_download_http_${response.status}`)
    const work = await mkdtemp(join(tmpdir(), 'dsh-duet-wake-'))
    const archivePath = join(work, 'model.tar.bz2')
    const contentLength = Number(response.headers.get('content-length')) || 0
    try {
      const out = createWriteStream(archivePath, { mode: 0o600, flags: 'wx' })
      const reader = response.body.getReader()
      let fetched = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          fetched += value.byteLength
          if (fetched > 80 * 1024 * 1024) throw Error('wake_download_size_exceeded')
          if (!out.write(value)) await new Promise(resolve => out.once('drain', resolve))
          if (contentLength > 0) {
            this.downloadedBytes = Math.min(this.totalBytes, Math.round((fetched / contentLength) * this.totalBytes))
          }
        }
      } finally {
        reader.releaseLock?.()
        await new Promise((resolve, reject) => { out.on('error', reject); out.end(resolve) })
      }
      if (this.extractTar) await this.extractTar(archivePath, work)
      else await execFileAsync('tar', ['-xjf', archivePath, '-C', work], { signal })
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      for (const [name, spec] of Object.entries(this.model.files)) {
        const extracted = join(work, spec.githubPath)
        if (!await verifyPinnedFile(extracted, spec)) throw Error('wake_download_checksum_mismatch')
        const target = join(this.dir, name)
        const temp = `${target}.${randomUUID()}.tmp`
        await copyFile(extracted, temp)
        await rename(temp, target)
      }
      this.downloadedBytes = this.totalBytes
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {})
    }
  }

  async download() {
    if (await this.checkReady()) return this.snapshot()
    if (this.inflight) return this.snapshot()
    this.state = 'downloading'
    this.error = null
    this.downloadedBytes = 0
    const controller = new AbortController()
    this.controller = controller
    this.inflight = (async () => {
      try {
        await mkdir(this.dir, { recursive: true, mode: 0o700 })
        let lastError
        for (const attempt of [() => this.downloadFromModelScope(controller.signal), () => this.downloadFromGithubArchive(controller.signal)]) {
          if (controller.signal.aborted) throw Error('wake_download_cancelled')
          try {
            await attempt()
            if (await this.checkReady()) return
            throw Error('wake_download_checksum_mismatch')
          } catch (error) {
            if (controller.signal.aborted) throw Error('wake_download_cancelled')
            lastError = error
            this.downloadedBytes = 0
          }
        }
        throw lastError || Error('wake_download_failed')
      } catch (error) {
        if (controller.signal.aborted || error?.message === 'wake_download_cancelled') {
          this.state = 'idle'
          this.error = null
        } else {
          this.state = 'error'
          this.error = /^[a-z0-9_]+$/.test(error?.message || '') ? error.message : 'wake_download_failed'
        }
      } finally {
        if (this.controller === controller) this.controller = null
        this.inflight = null
      }
    })()
    return this.snapshot()
  }

  cancel() {
    this.controller?.abort()
    if (this.state === 'downloading') {
      this.state = 'idle'
      this.error = null
      this.downloadedBytes = 0
    }
    return this.snapshot()
  }

  async resolveModelFile(name, search = '') {
    if (!Object.hasOwn(this.model.files, name)) return null
    if (!await this.checkReady()) return null
    const spec = this.model.files[name]
    const versioned = new URLSearchParams(search).get('v') === spec.sha256
    return {
      path: join(this.dir, name),
      contentType: name.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'application/octet-stream',
      cacheControl: versioned ? 'private, max-age=31536000, immutable' : 'no-store',
    }
  }

  close() {
    this.controller?.abort()
  }
}
