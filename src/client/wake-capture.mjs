/** One microphone, with a bounded 30s local wake ring and watermark-chunked handoff. */
export class WakeCapture {
  constructor({engine, onWake = () => {}, onError = () => {}, playing = () => false, now = () => performance.now(),
    preRollSeconds = 30, maxBufferedSeconds = 40}) {
    if (!Number.isFinite(preRollSeconds) || !Number.isFinite(maxBufferedSeconds) ||
        preRollSeconds < 0 || maxBufferedSeconds <= 0 || maxBufferedSeconds > 120 ||
        preRollSeconds > maxBufferedSeconds) throw Error('wake_buffer_configuration_invalid')
    Object.assign(this, {engine, onWake, onError, playing, now})
    this.ringLimit = Math.round(preRollSeconds * 16000) * 2
    this.queueLimit = Math.round(maxBufferedSeconds * 16000) * 2
    this.phase = 'off'; this.ring = []; this.ringBytes = 0
    this.queue = []; this.queueBytes = 0; this.sink = null
    this.revision = 0; this.armed = false; this.echoUntil = 0
    this.fedSamples = 0
    this.sleepStartedAt = null
    this.arming = null; this.disposed = false; this.flushing = false
    this.flushTimer = null
    engine.onWake = hit => this.detected(hit)
    engine.onError = error => this.failed(error)
  }

  clearFlushTimer() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
  }

  async prepare(preferences) { return this.engine.prepare(preferences) }

  takeChunk(maxBytes) {
    if (!this.queue.length) return null
    if (this.queue[0].byteLength >= maxBytes) {
      const pcm = this.queue.shift()
      this.queueBytes -= pcm.byteLength
      return pcm
    }
    let total = 0
    const parts = []
    while (this.queue.length && total + this.queue[0].byteLength <= maxBytes) {
      const next = this.queue.shift()
      parts.push(new Uint8Array(next))
      total += next.byteLength
    }
    this.queueBytes -= total
    if (parts.length === 1) return parts[0].buffer
    const merged = new Uint8Array(total)
    let offset = 0
    for (const part of parts) { merged.set(part, offset); offset += part.byteLength }
    return merged.buffer
  }

  active(sink, { bufferedAmount = () => 0, highWaterBytes = 512 * 1024, chunkBytes = 32 * 1024, delayMs = 20 } = {}) {
    if (this.disposed) return
    if (typeof sink !== 'function') throw Error('wake_audio_sink_invalid')
    this.clearFlushTimer()
    this.revision++; this.armed = false; this.engine.stop()
    this.arming = null
    this.phase = 'active'; this.sink = sink; this.ring = []; this.ringBytes = 0; this.fedSamples = 0
    this.sleepStartedAt = null
    const revision = this.revision
    if (!this.queue.length) { this.flushing = false; return }
    this.flushing = true
    const drain = () => {
      this.flushTimer = null
      if (this.disposed || this.phase !== 'active' || revision !== this.revision) return
      try {
        while (this.queue.length && this.phase === 'active' && revision === this.revision) {
          if (bufferedAmount() >= highWaterBytes) {
            this.flushTimer = setTimeout(drain, delayMs)
            this.flushTimer.unref?.()
            return
          }
          const chunk = this.takeChunk(chunkBytes)
          if (!chunk) break
          this.sink(chunk)
        }
        if (revision === this.revision) this.flushing = false
      } catch (error) {
        if (revision === this.revision) { this.flushing = false; this.failed(error) }
      }
    }
    drain()
  }

  async arm() {
    if (this.disposed || this.phase !== 'sleeping' || this.armed) return false
    if (this.arming) return this.arming
    const revision = this.revision
    const arming = Promise.resolve().then(() => {
      if (revision !== this.revision || this.phase !== 'sleeping') return false
      return this.engine.listen()
    }).then(listening => {
      if (revision !== this.revision || this.phase !== 'sleeping') return false
      if (listening === false) throw Error('wake_engine_cancelled')
      this.armed = true
      return true
    }).catch(error => {
      if (revision === this.revision) this.failed(error)
      return false
    }).finally(() => { if (this.arming === arming) this.arming = null })
    this.arming = arming
    return arming
  }

  guardEcho() {
    this.echoUntil = this.now() + 500
    this.ring = []; this.ringBytes = 0; this.fedSamples = 0
    if (this.armed || this.arming) {
      this.revision++; this.armed = false; this.arming = null
      this.engine.stop()
    }
  }

  async sleep() {
    if (this.disposed) return false
    this.clearFlushTimer()
    ++this.revision; this.engine.stop(); this.arming = null
    this.phase = 'sleeping'; this.sink = null; this.armed = false
    this.flushing = false
    this.queue = []; this.queueBytes = 0; this.ring = []; this.ringBytes = 0; this.fedSamples = 0
    this.sleepStartedAt = this.now()
    this.echoUntil = this.now() + 500
    return this.arm()
  }

  cancelWake() {
    if (this.disposed || this.phase !== 'connecting') return Promise.resolve(false)
    return this.sleep()
  }

  buildWakeContext(hit, preRollBytes) {
    const preRollSamples = Math.floor(preRollBytes / 2)
    const detectedAt = Number.isFinite(hit?.detectedAt) ? hit.detectedAt : 0
    const timestamps = Array.isArray(hit?.timestamps) ? hit.timestamps.filter(Number.isFinite) : []
    const lastTs = timestamps.length ? timestamps[timestamps.length - 1] : null
    const firstTs = timestamps.length ? timestamps[0] : null
    const hitSamples = Number.isFinite(hit?.detectedSamples) ? hit.detectedSamples
      : Number.isFinite(hit?.samples) ? hit.samples : null
    const inFlightSamples = (hitSamples !== null && this.fedSamples > 0)
      ? Math.max(0, Math.min(preRollSamples, this.fedSamples - hitSamples))
      : 0
    // sherpa-onnx Zipformer KWS timestamps drift far behind stream wall-clock over long
    // sleep streams (e.g., 0.52s reported at 17.44s). Only trust (detectedAt - lastTs)
    // when it is within a sane streaming emission lag (<= 0.25s); otherwise anchor at
    // the exact detection sample so stale sleeping audio is never fed to the duplex model.
    const rawEndAgo = lastTs !== null ? detectedAt - lastTs : null
    const wakeEndAgo = (rawEndAgo !== null && rawEndAgo >= 0 && rawEndAgo <= 0.25) ? rawEndAgo : 0
    const kwDuration = (firstTs !== null && lastTs !== null && lastTs >= firstTs)
      ? Math.min(2.5, lastTs - firstTs) : 0
    const wakeEndSample = Math.max(0, Math.min(preRollSamples,
      preRollSamples - inFlightSamples - Math.round(wakeEndAgo * 16000)))
    const wakeStartSample = Math.max(0, Math.min(wakeEndSample,
      wakeEndSample - Math.round(kwDuration * 16000)))
    return {
      sample_rate: 16000,
      pre_roll_samples: preRollSamples,
      wake_start_sample: wakeStartSample,
      wake_end_sample: wakeEndSample,
      ...(typeof hit?.keyword === 'string' && hit.keyword ? { keyword: hit.keyword } : {}),
      ...(Number.isFinite(hit?.score) ? { score: hit.score } : {}),
      ...(Number.isFinite(this.engine?.config?.threshold) ? { threshold: this.engine.config.threshold } : {}),
    }
  }

  detected(hit = {}) {
    if (this.disposed || this.phase !== 'sleeping' || !this.armed) return
    if (this.playing() || this.now() < this.echoUntil) { this.guardEcho(); return }
    const revision = ++this.revision
    this.phase = 'connecting'; this.armed = false; this.engine.stop(); this.arming = null
    const preRollBytes = this.ringBytes
    this.queue = this.ring; this.queueBytes = this.ringBytes
    this.ring = []; this.ringBytes = 0
    const wakeContext = this.buildWakeContext(hit, preRollBytes)
    try {
      Promise.resolve(this.onWake({ ...hit, wakeContext })).catch(error => {
        if (revision === this.revision && this.phase === 'connecting') this.failed(error)
      })
    } catch (error) { this.failed(error) }
  }

  manualWake() {
    if (this.disposed || this.phase !== 'sleeping') return
    // A click does not upload the preceding ambient conversation.
    this.clearFlushTimer()
    this.revision++; this.phase = 'connecting'; this.armed = false; this.engine.stop(); this.arming = null
    this.ring = []; this.ringBytes = 0; this.queue = []; this.queueBytes = 0; this.fedSamples = 0
  }

  feed(buffer) {
    if (this.disposed) return
    if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength % 2) return
    if (this.phase === 'active' && !this.flushing) {
      try { this.sink?.(buffer) } catch (error) { this.failed(error) }
      return
    }
    if (this.phase === 'connecting' || (this.phase === 'active' && this.flushing)) {
      if (this.queueBytes + buffer.byteLength > this.queueLimit) {
        this.failed(Error('wake_audio_buffer_full')); return
      }
      this.queue.push(buffer.slice(0)); this.queueBytes += buffer.byteLength; return
    }
    if (this.phase !== 'sleeping') return
    // Echo cancellation helps, but do not let a result reading its own wake word
    // reopen the cloud microphone. This guard uses playback, never VAD/energy.
    if (this.playing()) {
      this.guardEcho()
      return
    }
    if (!this.armed) { void this.arm(); return }
    if (this.now() < this.echoUntil) return
    this.ring.push(buffer.slice(0)); this.ringBytes += buffer.byteLength
    while (this.ringBytes > this.ringLimit) {
      const remove = Math.min(this.ringBytes - this.ringLimit, this.ring[0].byteLength)
      if (remove === this.ring[0].byteLength) this.ring.shift()
      else this.ring[0] = this.ring[0].slice(remove)
      this.ringBytes -= remove
    }
    const pcm = new Int16Array(buffer), samples = new Float32Array(pcm.length)
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768
    this.fedSamples += pcm.length
    try { this.engine.process(samples) } catch (error) { this.failed(error) }
  }

  diagnosticSnapshot() {
    const engineSnap = this.engine?.diagnosticSnapshot?.() || {}
    const phase = ['sleeping', 'connecting', 'active'].includes(this.phase) ? `wake_${this.phase}` : undefined
    const sleepMs = Number.isFinite(this.sleepStartedAt) ? Math.max(0, Math.round(this.now() - this.sleepStartedAt)) : undefined
    return {
      ...engineSnap,
      ...(phase ? { phase } : {}),
      ...(sleepMs !== undefined ? { sleep_ms: sleepMs } : {}),
      buffered_bytes: this.ringBytes + this.queueBytes,
    }
  }

  failed(error) {
    if (this.disposed || this.phase === 'off') return
    if (error && typeof error === 'object') {
      error.wakeDetails = { ...this.diagnosticSnapshot(), ...(error.wakeDetails || {}) }
    }
    this.stop()
    this.onError(error)
  }

  stop() {
    this.clearFlushTimer()
    this.revision++; this.phase = 'off'; this.armed = false; this.sink = null
    this.arming = null; this.flushing = false; this.sleepStartedAt = null
    this.ring = []; this.ringBytes = 0; this.queue = []; this.queueBytes = 0; this.fedSamples = 0
    this.engine.stop()
  }

  dispose() {
    if (this.disposed) return
    this.stop(); this.disposed = true
    this.engine.onWake = () => {}; this.engine.onError = () => {}
    this.engine.dispose()
  }
}
