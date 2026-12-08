import {
  readWakePreferences,
  saveWakePreferences,
  subscribeWakePreferences,
  effectiveWakeKeyword,
  recommendWakeThreshold,
  TEST_WAKE_THRESHOLD,
} from '../shared/wake-preferences.mjs'
import { LocalWakeEngine } from './wake-engine.mjs'
import { microphoneConstraints } from './microphone.mjs'
import { identityFetch } from './identity.mjs'

const CAPTURE_WORKLET = `class WakeTestCapture extends AudioWorkletProcessor {
  constructor(){super();this.phase=0;this.sum=0;this.count=0;this.pcm=new Float32Array(1600);this.offset=0;}
  process(inputs){const a=inputs[0]?.[0];if(!a)return true;
    for(const x of a){this.sum+=x;this.count++;this.phase+=16000;
      if(this.phase>=sampleRate){this.phase-=sampleRate;this.pcm[this.offset++]=Math.max(-1,Math.min(1,this.sum/this.count));this.sum=0;this.count=0;
        if(this.offset===1600){this.port.postMessage(this.pcm,[this.pcm.buffer]);this.pcm=new Float32Array(1600);this.offset=0;}}}return true;}}
  registerProcessor('duet-wake-test-capture',WakeTestCapture)`

function formatMB(bytes) {
  return `${(Math.max(0, Number(bytes) || 0) / (1024 * 1024)).toFixed(1)} MB`
}

function readSettingsMediaBridge() {
  try { return globalThis.frameElement?.__DUET_SETTINGS_MEDIA__ || null }
  catch { return null }
}

export function mountWakeSettings(root, options = {}) {
  const {
    fetcher = identityFetch,
    createEngine = engineOptions => new LocalWakeEngine(engineOptions),
    getUserMedia = constraints => navigator.mediaDevices.getUserMedia(constraints),
    pollIntervalMs = 300,
  } = options
  const hasCustomGetUserMedia = Object.hasOwn(options, 'getUserMedia')
  const idleSelect = root.querySelector('[data-wake-idle]')
  const modelPanel = root.querySelector('[data-wake-model-panel]')
  const modelText = root.querySelector('[data-wake-model-text]')
  const modelRetry = root.querySelector('[data-wake-model-retry]')
  const modelCancel = root.querySelector('[data-wake-model-cancel]')
  const progressWrap = root.querySelector('[data-wake-progress-wrap]')
  const progressBar = root.querySelector('[data-wake-progress-bar]')
  const configPanel = root.querySelector('[data-wake-config]')
  const wordDisplay = root.querySelector('[data-wake-word-display]')
  const fallbackWrap = root.querySelector('[data-wake-fallback-wrap]')
  const keywordInput = root.querySelector('[data-wake-keyword]')
  const keywordSave = root.querySelector('[data-wake-keyword-save]')
  const calibration = root.querySelector('[data-wake-calibration]')
  const testButton = root.querySelector('[data-wake-test]')
  const clearHitsButton = root.querySelector('[data-wake-clear-hits]')
  const verifyModeBox = root.querySelector('[data-wake-verify-mode]')
  const testHint = root.querySelector('[data-wake-test-hint]')
  const hitsBox = root.querySelector('[data-wake-hits]')
  const recommendBox = root.querySelector('[data-wake-recommend]')
  const recommendText = root.querySelector('[data-wake-recommend-text]')
  const applyRecommend = root.querySelector('[data-wake-apply-recommend]')
  const thresholdSlider = root.querySelector('[data-wake-threshold]')
  const thresholdValue = root.querySelector('[data-wake-threshold-value]')
  const statusEl = root.querySelector('[data-wake-status]')

  let disposed = false
  let prefs = readWakePreferences()
  let nickname = null
  let modelStatus = { state: 'idle', ready: false, downloaded_bytes: 0, total_bytes: 0, progress: 0, error: null, files: null }
  let pollTimer = null
  let hits = []
  let testing = false
  let testEngine = null
  let testCapture = null
  let testStream = null
  let testContext = null
  let testNode = null
  let testSource = null
  let testMute = null

  const activeWord = () => effectiveWakeKeyword(prefs, nickname)
  const isShortNickname = word => /^[\p{Script=Han}]$/u.test(word) || word.replace(/\s+/g, '').length < 2

  const renderHits = () => {
    hitsBox.replaceChildren()
    for (let i = 0; i < hits.length; i++) {
      const chip = document.createElement('span')
      chip.dataset.wakeHit = String(i + 1)
      chip.textContent = `第 ${i + 1} 次：${hits[i].toFixed(2)}`
      chip.style.cssText = 'padding:4px 10px;border-radius:999px;background:#243e2e;color:#b3e9cb;font-size:12px;font-weight:600'
      hitsBox.append(chip)
    }
    clearHitsButton.hidden = hits.length === 0
    const recommended = recommendWakeThreshold(hits)
    if (!hits.length || recommended === null) {
      recommendBox.hidden = true
      return
    }
    recommendBox.hidden = false
    const maxScore = Math.max(...hits)
    if (maxScore < 0.15) {
      recommendText.textContent = `当前命中分数偏低（最高 ${maxScore.toFixed(2)}），建议检查麦克风或在安静环境重试，推荐阈值：${recommended.toFixed(2)}`
    } else if (hits.length < 3) {
      recommendText.textContent = `参考阈值：${recommended.toFixed(2)}（建议再叫 ${3 - hits.length} 次会更准）`
    } else {
      recommendText.textContent = `已测试 ${hits.length} 次，推荐阈值：${recommended.toFixed(2)}`
    }
    applyRecommend.dataset.value = recommended.toFixed(2)
  }

  const renderModel = () => {
    modelPanel.hidden = !prefs.enabled
    if (!prefs.enabled) {
      calibration.hidden = true
      return
    }
    const ready = modelStatus.ready === true
    const downloading = modelStatus.state === 'downloading'
    const failed = modelStatus.state === 'error'
    if (ready) {
      modelText.textContent = '本地唤醒模型已就绪'
      progressWrap.hidden = true
      modelRetry.hidden = true
      modelCancel.hidden = true
    } else if (downloading) {
      const pct = Math.round((modelStatus.progress || 0) * 100)
      modelText.textContent = `正在下载本地唤醒模型… ${pct}%（${formatMB(modelStatus.downloaded_bytes)} / ${formatMB(modelStatus.total_bytes)}）`
      progressWrap.hidden = false
      progressBar.style.width = `${pct}%`
      modelRetry.hidden = true
      modelCancel.hidden = false
    } else if (failed) {
      modelText.textContent = '本地唤醒模型下载失败，请检查网络后重试。'
      progressWrap.hidden = true
      modelRetry.hidden = false
      modelCancel.hidden = true
    } else {
      modelText.textContent = '开启后将自动下载本地唤醒模型（约 13 MB）。'
      progressWrap.hidden = true
      modelRetry.hidden = false
      modelCancel.hidden = true
    }
    calibration.hidden = !ready
  }

  const render = () => {
    idleSelect.value = prefs.enabled ? String(prefs.idleMs) : 'off'
    configPanel.hidden = !prefs.enabled
    const word = activeWord()
    wordDisplay.textContent = word
    const needsFallback = isShortNickname(nickname || 'duet') || Boolean(prefs.keyword)
    fallbackWrap.hidden = !needsFallback
    if (keywordInput && document.activeElement !== keywordInput) keywordInput.value = prefs.keyword || ''
    thresholdSlider.value = prefs.threshold.toFixed(2)
    thresholdValue.textContent = prefs.threshold.toFixed(2)
    testButton.textContent = testing ? '停止测试' : '测试唤醒词'
    renderModel()
    renderHits()
  }

  const stopPoll = () => {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
  }

  const pollModel = async () => {
    stopPoll()
    if (disposed) return
    try {
      const response = await fetcher('/duplex-control/api/wake/model', { credentials: 'same-origin', cache: 'no-store' })
      if (response.ok) modelStatus = await response.json()
    } catch {}
    if (disposed) return
    renderModel()
    if (modelStatus.state === 'downloading') {
      pollTimer = setTimeout(() => void pollModel(), pollIntervalMs)
    }
  }

  const startDownload = async () => {
    try {
      const response = await fetcher('/duplex-control/api/wake/model/download', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Duplex-Settings': '1' },
        body: '{}',
      })
      if (response.ok) {
        modelStatus = await response.json()
        renderModel()
        if (modelStatus.state === 'downloading') pollTimer = setTimeout(() => void pollModel(), pollIntervalMs)
      }
    } catch {
      modelStatus = { ...modelStatus, state: 'error', ready: false, error: 'wake_download_failed' }
      renderModel()
    }
  }

  const cancelDownload = async () => {
    stopPoll()
    try {
      const response = await fetcher('/duplex-control/api/wake/model/cancel', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Duplex-Settings': '1' },
        body: '{}',
      })
      if (response.ok) modelStatus = await response.json()
    } catch {}
    renderModel()
  }

  const stopTest = () => {
    testing = false
    testCapture?.stop?.(); testCapture = null
    testSource?.disconnect(); testSource = null
    testNode?.disconnect(); testNode = null
    testMute?.disconnect(); testMute = null
    testStream?.getTracks().forEach(t => t.stop()); testStream = null
    const ctx = testContext; testContext = null
    void ctx?.close?.().catch(() => {})
    testEngine?.dispose(); testEngine = null
    if (!disposed) render()
  }

  const startTest = async () => {
    if (testing || disposed) return
    const word = activeWord()
    if (isShortNickname(word)) {
      statusEl.textContent = '当前唤醒词过短，请先修改助手昵称或填写 2 个以上汉字/英文词。'
      return
    }
    const threshold = verifyModeBox.checked ? prefs.threshold : TEST_WAKE_THRESHOLD
    testing = true
    statusEl.textContent = ''
    testButton.textContent = '正在准备麦克风…'
    testButton.disabled = true
    try {
      try {
        testEngine = createEngine({
          continuous: true,
          cooldownMs: 800,
          modelFiles: modelStatus.files,
          onWake: hit => {
            if (!testing || disposed) return
            const score = Number.isFinite(hit?.score) ? hit.score : threshold
            hits.push(score)
            renderHits()
          },
          onError: error => {
            if (disposed) return
            statusEl.textContent = error?.message === 'wake_keyword_too_short'
              ? '当前唤醒词过短，请修改助手昵称或指定更长的唤醒词。'
              : '唤醒测试中断，请重试。'
            stopTest()
          },
        })
        await testEngine.prepare({ keyword: word, threshold, modelFiles: modelStatus.files })
        if (!testing || disposed) { stopTest(); return }
        await testEngine.listen()
      } catch (error) {
        const code = error?.message || 'wake_engine_failed'
        statusEl.textContent = code === 'wake_keyword_too_short'
          ? '当前唤醒词过短，请修改助手昵称或指定更长的唤醒词。'
          : (code === 'wake_keyword_pronunciation_unavailable' || code === 'wake_phonemes_invalid')
            ? '当前唤醒词暂不支持发音解析，请更换常用中英文唤醒词。'
            : `本地唤醒引擎启动失败（${code}），请重试。`
        stopTest()
        return
      }
      try {
        const bridge = hasCustomGetUserMedia ? null : readSettingsMediaBridge()
        if (typeof bridge?.startCapture === 'function') {
          testCapture = await bridge.startCapture(microphoneConstraints(), pcm => {
            if (testing && testEngine) testEngine.process(pcm instanceof Float32Array ? pcm : new Float32Array(pcm))
          })
          if (!testing || disposed) { stopTest(); return }
        } else {
          testStream = await getUserMedia(microphoneConstraints())
          if (!testing || disposed) { stopTest(); return }
          testContext = new AudioContext()
          await testContext.resume()
          const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: 'text/javascript' }))
          try { await testContext.audioWorklet.addModule(url) } finally { URL.revokeObjectURL(url) }
          if (!testing || disposed) { stopTest(); return }
          testSource = testContext.createMediaStreamSource(testStream)
          testNode = new AudioWorkletNode(testContext, 'duet-wake-test-capture')
          testNode.port.onmessage = event => { if (testing && testEngine) testEngine.process(event.data) }
          testMute = testContext.createGain(); testMute.gain.value = 0
          testSource.connect(testNode).connect(testMute).connect(testContext.destination)
        }
        testHint.textContent = verifyModeBox.checked
          ? `正在用当前阈值 ${threshold.toFixed(2)} 验证“${word}”，请试着叫几次…`
          : `正在监听“${word}”（低阈值 ${threshold.toFixed(2)} 测分中），请叫几次名字…`
      } catch {
        statusEl.textContent = '无法启动麦克风测试，请检查麦克风权限后重试。'
        stopTest()
      }
    } finally {
      if (!disposed) {
        testButton.disabled = false
        render()
      }
    }
  }

  const onIdleChange = async () => {
    const value = idleSelect.value
    if (testing) stopTest()
    try {
      if (value === 'off') {
        prefs = saveWakePreferences({ enabled: false })
        statusEl.textContent = '已关闭自动休眠与唤醒。'
      } else {
        prefs = saveWakePreferences({ enabled: true, idleMs: Number(value) })
        statusEl.textContent = ''
        await pollModel()
        if (!modelStatus.ready && modelStatus.state !== 'downloading') void startDownload()
      }
      render()
    } catch {
      statusEl.textContent = '设置未保存，请检查浏览器存储权限后重试。'
      render()
    }
  }

  const onThresholdChange = () => {
    const val = Number(thresholdSlider.value)
    thresholdValue.textContent = val.toFixed(2)
    try {
      prefs = saveWakePreferences({ threshold: val })
      statusEl.textContent = `已保存阈值 ${prefs.threshold.toFixed(2)}。`
      if (testing && verifyModeBox.checked) { stopTest(); void startTest() }
    } catch {
      statusEl.textContent = '阈值保存失败，请重试。'
    }
  }

  const onApplyRecommend = () => {
    const val = Number(applyRecommend.dataset.value)
    if (!Number.isFinite(val)) return
    prefs = saveWakePreferences({ threshold: val })
    statusEl.textContent = `已采用推荐阈值 ${prefs.threshold.toFixed(2)}。`
    render()
  }

  const onKeywordSave = () => {
    try {
      const value = keywordInput.value.trim()
      prefs = saveWakePreferences({ keyword: value })
      hits = []
      statusEl.textContent = value ? `已使用唤醒词“${value}”。` : '已恢复跟随助手昵称。'
      render()
    } catch {
      statusEl.textContent = '唤醒词仅支持中英文，最多 24 个字符。'
    }
  }

  const onTestClick = () => {
    if (testing) stopTest()
    else void startTest()
  }

  const onClearHits = () => { hits = []; renderHits() }
  const onVerifyModeChange = () => { if (testing) { stopTest(); void startTest() } }
  const onNicknameEvent = event => {
    const next = event?.detail?.nickname ?? null
    if (next !== nickname) { nickname = next; hits = []; render() }
  }
  const onVisibility = () => { if (document.hidden && testing) stopTest() }

  idleSelect.disabled = false
  idleSelect.addEventListener('change', onIdleChange)
  thresholdSlider.addEventListener('input', onThresholdChange)
  applyRecommend.addEventListener('click', onApplyRecommend)
  keywordSave.addEventListener('click', onKeywordSave)
  modelRetry.addEventListener('click', () => void startDownload())
  modelCancel.addEventListener('click', () => void cancelDownload())
  testButton.addEventListener('click', onTestClick)
  clearHitsButton.addEventListener('click', onClearHits)
  verifyModeBox.addEventListener('change', onVerifyModeChange)
  window.addEventListener('duet:nickname-changed', onNicknameEvent)
  document.addEventListener('visibilitychange', onVisibility)

  const unsubscribe = subscribeWakePreferences(next => {
    prefs = next
    render()
  })

  render()
  void (async () => {
    try {
      const r = await fetcher('/duplex-control/api/voice/config', { credentials: 'same-origin', cache: 'no-store' })
      if (r.ok && !disposed) {
        const cfg = await r.json()
        nickname = cfg.nickname || null
        render()
      }
    } catch {}
    if (!disposed && prefs.enabled) await pollModel()
  })()

  return () => {
    disposed = true
    stopPoll()
    stopTest()
    unsubscribe()
    idleSelect.removeEventListener('change', onIdleChange)
    thresholdSlider.removeEventListener('input', onThresholdChange)
    applyRecommend.removeEventListener('click', onApplyRecommend)
    keywordSave.removeEventListener('click', onKeywordSave)
    testButton.removeEventListener('click', onTestClick)
    clearHitsButton.removeEventListener('click', onClearHits)
    verifyModeBox.removeEventListener('change', onVerifyModeChange)
    window.removeEventListener('duet:nickname-changed', onNicknameEvent)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
