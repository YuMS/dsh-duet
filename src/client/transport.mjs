/** Use the same physical WebSocket base as DSH's own API gateway. */
export function voiceSocketUrl(params, globals = globalThis, path = 'duplex-control/voice/ws') {
  const base = globals.__DSH_TRANSPORT__?.streamBaseUrl ?? globals.document.baseURI
  const url = new URL(path, base)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw Error('voice_transport_unavailable')
  }
  url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:'
  url.search = new URLSearchParams(params).toString()
  url.hash = ''
  return url.href
}

export const SETTINGS_MEDIA_BRIDGE = '__DUET_SETTINGS_MEDIA__'

const WAKE_TEST_CAPTURE_WORKLET = `class WakeTestCapture extends AudioWorkletProcessor {
  constructor(){super();this.phase=0;this.sum=0;this.count=0;this.pcm=new Float32Array(1600);this.offset=0;}
  process(inputs){const a=inputs[0]?.[0];if(!a)return true;
    for(const x of a){this.sum+=x;this.count++;this.phase+=16000;
      if(this.phase>=sampleRate){this.phase-=sampleRate;this.pcm[this.offset++]=Math.max(-1,Math.min(1,this.sum/this.count));this.sum=0;this.count=0;
        if(this.offset===1600){this.port.postMessage(this.pcm,[this.pcm.buffer]);this.pcm=new Float32Array(1600);this.offset=0;}}}return true;}}
  registerProcessor('duet-wake-test-capture',WakeTestCapture)`

export async function startWakeTestCapture({ constraints, onPcm, globals = globalThis }) {
  let stream = null, context = null, source = null, node = null, mute = null, stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try { source?.disconnect() } catch {}
    try { node?.disconnect() } catch {}
    try { mute?.disconnect() } catch {}
    source = null; node = null; mute = null
    try { stream?.getTracks?.().forEach(t => t.stop()) } catch {}
    stream = null
    const ctx = context; context = null
    try { void ctx?.close?.().catch?.(() => {}) } catch {}
  }
  try {
    stream = await globals.navigator.mediaDevices.getUserMedia(constraints)
    if (stopped) { stop(); return { stop } }
    context = new globals.AudioContext()
    await context.resume()
    if (stopped) { stop(); return { stop } }
    const url = globals.URL.createObjectURL(new globals.Blob([WAKE_TEST_CAPTURE_WORKLET], { type: 'text/javascript' }))
    try { await context.audioWorklet.addModule(url) } finally { globals.URL.revokeObjectURL(url) }
    if (stopped) { stop(); return { stop } }
    source = context.createMediaStreamSource(stream)
    node = new globals.AudioWorkletNode(context, 'duet-wake-test-capture')
    node.port.onmessage = event => { if (!stopped) onPcm?.(event.data) }
    mute = context.createGain(); mute.gain.value = 0
    source.connect(node).connect(mute).connect(context.destination)
    return { stop }
  } catch (error) {
    stop()
    throw error
  }
}

const SETTINGS_DIALOG_CSS = `
dialog[data-duet-settings-dialog]{padding:0;border:1px solid #2c3c32;border-radius:20px;background:#101614;color:#e5eee8;color-scheme:dark;width:min(1040px,calc(100vw - 48px));height:min(860px,calc(100vh - 56px));max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);min-height:min(240px,calc(100vh - 16px));overflow:hidden;box-shadow:0 28px 80px rgba(0,0,0,.58),0 0 0 1px rgba(179,233,203,.06);font-family:Inter,"PingFang SC",system-ui,sans-serif}
dialog[data-duet-settings-dialog][open]{display:flex;flex-direction:column;animation:duet-settings-in .16s ease-out}
dialog[data-duet-settings-dialog]::backdrop{background:rgba(6,10,8,.62);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
@keyframes duet-settings-in{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){dialog[data-duet-settings-dialog][open]{animation:none}}
[data-duet-settings-bar]{position:relative;z-index:1;display:flex;align-items:center;justify-content:space-between;flex:0 0 auto;min-height:46px;padding:0 14px 0 18px;background:#131b17;border-bottom:1px solid #24332a;user-select:none}
[data-duet-settings-brand]{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:700;letter-spacing:-.5px;color:#e5eee8}
[data-duet-settings-dot]{color:#ed9b35}
[data-duet-settings-sub]{font-size:12px;font-weight:500;letter-spacing:0;color:#8fa497;padding-left:8px;border-left:1px solid #29392f}
[data-duet-settings-close]{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border:1px solid #2f4237;border-radius:9px;background:#1b2821;color:#cfe0d5;font:500 12px/1 Inter,"PingFang SC",system-ui,sans-serif;cursor:pointer;transition:background .14s,border-color .14s,color .14s}
[data-duet-settings-close]:hover{background:#24362c;border-color:#446050;color:#f1f7f3}
[data-duet-settings-close]:focus-visible{outline:2px solid #b3e9cb;outline-offset:2px}
[data-duet-settings-close] svg{width:14px;height:14px;flex:0 0 auto}
[data-duet-settings-frame]{display:block;flex:1 1 auto;min-height:0;width:100%;height:100%;border:0;background:#101614}
`

function ensureSettingsDialogStyle(doc) {
  if (doc.querySelector('style[data-duet-settings-style]')) return
  const style = doc.createElement('style')
  style.dataset.duetSettingsStyle = ''
  style.textContent = SETTINGS_DIALOG_CSS
  ;(doc.head || doc.documentElement).append(style)
}

/** Desktop refuses custom-protocol popups; keep settings in the owned window. */
export function bindSettingsLink(link, globals = globalThis, {embedded=false} = {}) {
  if (!embedded && globals.location.protocol !== 'dsh-app:') return () => {}
  let dialog, frame, activeCapture = null
  const stopCapture = () => { activeCapture?.stop?.(); activeCapture = null }
  const close = () => {
    stopCapture()
    if (frame) { try { delete frame[SETTINGS_MEDIA_BRIDGE] } catch {} frame = null }
    dialog?.close(); dialog?.remove(); dialog = null
  }
  const open = event => {
    event.preventDefault()
    if (dialog) return
    const doc = link.ownerDocument
    ensureSettingsDialogStyle(doc)
    dialog = doc.createElement('dialog')
    dialog.dataset.duetSettingsDialog = ''
    dialog.setAttribute('aria-label', 'duet 设置')
    const bar = doc.createElement('div')
    bar.dataset.duetSettingsBar = ''
    const brand = doc.createElement('div')
    brand.dataset.duetSettingsBrand = ''
    const wordmark = doc.createElement('span')
    wordmark.append('duet')
    const dot = doc.createElement('span')
    dot.dataset.duetSettingsDot = ''
    dot.textContent = '.'
    wordmark.append(dot)
    const sub = doc.createElement('span')
    sub.dataset.duetSettingsSub = ''
    sub.textContent = '设置'
    brand.append(wordmark, sub)
    const button = doc.createElement('button')
    button.type = 'button'
    button.dataset.duetSettingsClose = ''
    button.setAttribute('aria-label', '关闭设置')
    button.title = '关闭设置 (Esc)'
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg><span>关闭设置</span>'
    button.onclick = close
    bar.append(brand, button)
    frame = doc.createElement('iframe')
    frame.dataset.duetSettingsFrame = ''
    frame.title = 'duet 设置'; frame.allow = 'microphone'; frame.src = link.href
    frame[SETTINGS_MEDIA_BRIDGE] = {
      mediaDevices: globals.navigator?.mediaDevices || null,
      async startCapture(constraints, onPcm) {
        stopCapture()
        const capture = await startWakeTestCapture({ constraints, onPcm, globals })
        if (!dialog) { capture.stop(); return { stop() {} } }
        activeCapture = capture
        return {
          stop() {
            capture.stop()
            if (activeCapture === capture) activeCapture = null
          },
        }
      },
    }
    dialog.append(bar, frame)
    dialog.addEventListener('cancel', event => { event.preventDefault(); close() })
    dialog.addEventListener('click', event => { if (event.target === dialog) close() })
    doc.body.append(dialog); dialog.showModal()
  }
  link.addEventListener('click', open)
  return () => { link.removeEventListener('click', open); close() }
}
