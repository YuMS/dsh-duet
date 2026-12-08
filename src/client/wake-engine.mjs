/** Browser-local detection only. The voice transport owns the microphone. */
export const DEFAULT_WAKE_KEYWORD = 'duet'
export const WAKE_SAMPLE_RATE = 16000

export class LocalWakeEngine {
  constructor({onWake = () => {}, onError = () => {},
    workerURL = new URL('./wake-worker.js', import.meta.url),
    assetBase = new URL('../../wake/', import.meta.url),
    modelBase = new URL('../../wake/model/', import.meta.url),
    modelFiles = null,
    fetchModelStatus = null,
    continuous = false,
    cooldownMs = 800,
    now = () => performance.now(),
    createWorker = url => new Worker(url), loadTimeout = 60000} = {}) {
    Object.assign(this, {onWake, onError, workerURL, assetBase, modelBase, modelFiles, fetchModelStatus, continuous, cooldownMs, now, createWorker, loadTimeout})
    this.worker = null
    this.loading = null
    this.pending = new Map()
    this.serial = 0
    this.epoch = 0
    this.listening = false
    this.disposed = false
    this.queuedSamples = 0
    this.config = null
    this.lastHitAt = -Infinity
  }

  request(type, details = {}, transfer = [], timeout = 10000) {
    if (!this.worker || this.disposed) return Promise.reject(Error('wake_engine_closed'))
    const id = ++this.serial
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error(type === 'init' ? 'wake_model_load_timeout' : 'wake_engine_timeout'))
      }, timeout)
      this.pending.set(id, {resolve, reject, timer})
      try { this.worker.postMessage({id, type, ...details}, transfer) }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error) }
    })
  }

  async resolveModelFiles() {
    if (this.modelFiles) return this.modelFiles
    const fetcher = this.fetchModelStatus || (async () => {
      const response = await fetch('/duplex-control/api/wake/model', { credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok) throw Error('wake_model_unavailable')
      return response.json()
    })
    const status = await fetcher()
    if (!status?.ready || !status.files) throw Error('wake_model_not_downloaded')
    this.modelFiles = status.files
    return this.modelFiles
  }

  async load() {
    if (this.disposed) throw Error('wake_engine_closed')
    if (this.loading) return this.loading
    const files = await this.resolveModelFiles()
    if (this.disposed) throw Error('wake_engine_closed')
    this.worker = this.createWorker(this.workerURL)
    this.worker.onmessage = ({data}) => {
      if (data.type === 'fatal') { this.fatal(Error(data.error || 'wake_engine_failed')); return }
      const pending = this.pending.get(data.id)
      if (!pending) return
      this.pending.delete(data.id); clearTimeout(pending.timer)
      if (data.error) pending.reject(Error(data.error))
      else pending.resolve(data)
    }
    this.worker.onerror = () => this.fatal(Error('wake_engine_failed'))
    this.loading = this.request('init', {
      assetBase: String(this.assetBase),
      modelBase: String(this.modelBase),
      modelFiles: files,
    }, [], this.loadTimeout)
    try { return await this.loading }
    catch (error) { this.terminate(error); throw error }
  }

  async prepare({keyword = DEFAULT_WAKE_KEYWORD, threshold = 0.25, phonemes = '', modelFiles = null} = {}) {
    if (modelFiles) this.modelFiles = modelFiles
    const epoch = ++this.epoch
    this.listening = false
    await this.load()
    if (epoch !== this.epoch || this.disposed) throw Error('wake_engine_cancelled')
    const result = await this.request('configure', {keyword, threshold, phonemes})
    if (epoch !== this.epoch || this.disposed) throw Error('wake_engine_cancelled')
    this.config = {keyword: result.keyword, threshold: result.threshold ?? threshold, phonemes: result.phonemes}
    return {...this.config}
  }

  async listen() {
    if (!this.config || this.disposed) throw Error('wake_engine_not_ready')
    const epoch = ++this.epoch
    this.listening = false
    this.lastHitAt = -Infinity
    await this.request('reset')
    if (epoch !== this.epoch || this.disposed) return false
    this.queuedSamples = 0
    this.listening = true
    return true
  }

  async start(options) { await this.prepare(options); return this.listen() }

  process(samples, sampleRate = WAKE_SAMPLE_RATE) {
    if (!this.listening || this.disposed) return false
    const isFloat32 = samples instanceof Float32Array ||
      (ArrayBuffer.isView(samples) && Object.prototype.toString.call(samples) === '[object Float32Array]')
    if (!isFloat32 || sampleRate !== WAKE_SAMPLE_RATE ||
        samples.length > WAKE_SAMPLE_RATE * 2 || !samples.every(Number.isFinite)) {
      this.fatal(Error('wake_audio_format_invalid')); return false
    }
    if (!samples.length) return true
    if (this.queuedSamples + samples.length > WAKE_SAMPLE_RATE * 2) {
      // Do not quietly lose frames and then claim to keep listening.
      this.fatal(Error('wake_audio_backlog')); return false
    }
    const epoch = this.epoch, copy = samples instanceof Float32Array ? samples.slice() : new Float32Array(samples), length = copy.length
    this.queuedSamples += length
    this.request('samples', {samples: copy}, [copy.buffer]).then(result => {
      if (epoch !== this.epoch || !this.listening || this.disposed) return
      const hit = result.results?.[0]
      if (hit) {
        const now = this.now()
        if (this.continuous) {
          if (now - this.lastHitAt < this.cooldownMs) return
          this.lastHitAt = now
        } else {
          this.listening = false // One wake attempt per sleep cycle until re-armed.
          ++this.epoch
          this.queuedSamples = 0
        }
        this.onWake({
          keyword: hit.keyword,
          score: Number.isFinite(hit.score) ? hit.score : 0,
          detectedAt: hit.detectedAt,
          detectedSamples: Number.isFinite(hit.detectedSamples) ? hit.detectedSamples : result.samples,
          samples: result.samples,
          timestamps: hit.timestamps || [],
        })
      }
    }).catch(error => {
      if (epoch === this.epoch && !this.disposed) this.fatal(error)
    }).finally(() => {
      if (epoch === this.epoch) this.queuedSamples = Math.max(0, this.queuedSamples - length)
    })
    return true
  }

  feed(samples, sampleRate) { return this.process(samples, sampleRate) }

  stop() { this.listening = false; ++this.epoch; this.queuedSamples = 0 }

  terminate(error) {
    this.stop()
    this.worker?.terminate(); this.worker = null; this.loading = null; this.config = null
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
  }

  fatal(error) { this.terminate(error); this.onError(error) }
  dispose() { this.disposed = true; this.terminate(Error('wake_engine_closed')) }
}
