/* Classic Worker: model, pronunciation and PCM stay in this browser. */
let engine, stream, dictionary, activeKeywordsLine = '', activeDisplayKeyword = '', activeSafeTag = ''
let samples = 0, initialized = false, initializing
let files, base, modelBase, modelFiles
var Module

const LETTER_PHONES = {
  A: ['EY1'], B: ['B', 'IY1'], C: ['S', 'IY1'], D: ['D', 'IY1'], E: ['IY1'],
  F: ['EH1', 'F'], G: ['JH', 'IY1'], H: ['EY1', 'CH'], I: ['AY1'], J: ['JH', 'EY1'],
  K: ['K', 'EY1'], L: ['EH1', 'L'], M: ['EH1', 'M'], N: ['EH1', 'N'], O: ['OW1'],
  P: ['P', 'IY1'], Q: ['K', 'Y', 'UW1'], R: ['AA1', 'R'], S: ['EH1', 'S'], T: ['T', 'IY1'],
  U: ['Y', 'UW1'], V: ['V', 'IY1'], W: ['D', 'AH1', 'B', 'AH0', 'L', 'Y', 'UW0'],
  X: ['EH1', 'K', 'S'], Y: ['W', 'AY1'], Z: ['Z', 'IY1'],
}
const DIGRAPH_PHONES = {
  SH: ['SH'], CH: ['CH'], TH: ['TH'], PH: ['F'], WH: ['W'], CK: ['K'], NG: ['NG'],
  QU: ['K', 'W'], EE: ['IY1'], EA: ['IY1'], OO: ['UW1'], AI: ['EY1'], AY: ['EY1'],
  OU: ['AW1'], OW: ['OW1'], OI: ['OY1'], OY: ['OY1'], ER: ['ER0'], AR: ['AA1', 'R'],
  OR: ['AO1', 'R'], IR: ['ER1'], UR: ['ER1'],
}
const CHAR_PHONES = {
  A: ['AE1'], B: ['B'], C: ['K'], D: ['D'], E: ['EH1'], F: ['F'], G: ['G'],
  H: ['HH'], I: ['IH1'], J: ['JH'], K: ['K'], L: ['L'], M: ['M'], N: ['N'],
  O: ['AO1'], P: ['P'], Q: ['K'], R: ['R'], S: ['S'], T: ['T'], U: ['UW1'],
  V: ['V'], W: ['W'], X: ['K', 'S'], Y: ['Y'], Z: ['Z'],
}
const KEYWORD_RE = /^[\p{Script=Han}A-Za-z](?:[\p{Script=Han}A-Za-z '-]{0,22}[\p{Script=Han}A-Za-z])?$/u

const resource = name => {
  if (!files?.[name] || !/^[a-f0-9]{64}$/.test(files[name])) throw Error('wake_manifest_invalid')
  const url = new URL(name, base)
  url.searchParams.set('v', files[name])
  return url.href
}

const modelResource = name => {
  if (!modelFiles?.[name] || !/^[a-f0-9]{64}$/.test(modelFiles[name])) throw Error('wake_model_manifest_invalid')
  const url = new URL(name, modelBase)
  url.searchParams.set('v', modelFiles[name])
  return url.href
}

async function init(message) {
  if (initializing) return initializing
  const expectedOrigin = (() => {
    if (location.origin && location.origin !== 'null') return location.origin
    if (location.protocol === 'blob:') {
      try { return new URL(location.href.slice(5)).origin } catch { return null }
    }
    return null
  })()
  base = new URL(message.assetBase)
  if (!expectedOrigin || base.origin !== expectedOrigin || !base.pathname.endsWith('/duet/wake/')) throw Error('wake_asset_origin_invalid')
  modelBase = new URL(message.modelBase || new URL('model/', base))
  if (modelBase.origin !== expectedOrigin || !modelBase.pathname.endsWith('/duet/wake/model/')) throw Error('wake_asset_origin_invalid')
  modelFiles = message.modelFiles || null
  initializing = (async () => {
    const manifest = await fetch(new URL('manifest.json', base), { cache: 'no-store' })
    if (!manifest.ok) throw Error('wake_manifest_unavailable')
    const manifestJson = await manifest.json()
    files = manifestJson.files
    if (!modelFiles && manifestJson.model?.files) {
      modelFiles = Object.fromEntries(Object.entries(manifestJson.model.files).map(([k, v]) => [k, v.sha256]))
    }
    const response = await fetch(resource('pronunciations.json'))
    if (!response.ok) throw Error('wake_pronunciations_unavailable')
    dictionary = await response.json()
    dictionary.allowed = new Set(dictionary.tokens)
    const requiredModelFiles = ['encoder.onnx', 'decoder.onnx', 'joiner.onnx', 'tokens.txt']
    const fetchedModels = await Promise.all(requiredModelFiles.map(async name => {
      const r = await fetch(modelResource(name))
      if (!r.ok) throw Error('wake_model_unavailable')
      return [name, new Uint8Array(await r.arrayBuffer())]
    }))
    await new Promise((resolve, reject) => {
      Module = {
        locateFile: name => resource('vendor/' + name),
        onRuntimeInitialized() { resolve() },
        print() {}, printErr() {},
        onAbort(what) {
          const text = typeof what === 'string' ? what : String(what || '')
          const code = /out of memory|oom|cannot enlarge memory|memory/i.test(text)
            ? 'wake_wasm_oom'
            : /stack/i.test(text)
              ? 'wake_wasm_stack_overflow'
              : 'wake_wasm_failed'
          const err = Error(code)
          err.name = 'WasmAbort'
          reject(err)
          postMessage({ type: 'fatal', error: code, errorName: 'WasmAbort', phase: 'wake_worker' })
        },
      }
      try { importScripts(resource('vendor/sherpa-onnx-kws.js'), resource('vendor/sherpa-onnx-wasm-kws-main.js')) }
      catch (error) { reject(error) }
    })
    for (const [name, bytes] of fetchedModels) {
      Module.FS.writeFile('./' + name, bytes)
    }
    const initKw = 'D UW0 EH1 T #1.10 @__init__\n'
    engine = createKws(Module, {
      featConfig: { samplingRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: './encoder.onnx', decoder: './decoder.onnx', joiner: './joiner.onnx' },
        tokens: './tokens.txt', provider: 'cpu', modelType: '', numThreads: 1,
        debug: 0, modelingUnit: '', bpeVocab: '',
      },
      maxActivePaths: 4, numTrailingBlanks: 1, keywordsScore: 1,
      keywordsThreshold: 0.25, keywords: '', keywordsBuf: initKw,
      keywordsBufSize: new TextEncoder().encode(initKw).length,
    })
    if (!engine?.handle) throw Error('wake_model_initialization_failed')
    initialized = true
  })()
  return initializing
}

function fallbackEnglishWord(upper) {
  const clean = upper.replace(/[^A-Z]/g, '')
  if (!clean) return []
  if (clean.length <= 3 && (!/[AEIOUY]/.test(clean) || clean === 'AI' || clean === 'OK')) {
    const out = []
    for (const ch of clean) if (LETTER_PHONES[ch]) out.push(...LETTER_PHONES[ch])
    return out
  }
  const out = []
  for (let i = 0; i < clean.length;) {
    const pair = clean.slice(i, i + 2)
    if (pair.length === 2 && DIGRAPH_PHONES[pair]) { out.push(...DIGRAPH_PHONES[pair]); i += 2; continue }
    const ch = clean[i]
    if (ch === 'E' && i === clean.length - 1 && out.length >= 2) { i++; continue }
    if (ch === clean[i - 1]) { i++; continue }
    if (CHAR_PHONES[ch]) out.push(...CHAR_PHONES[ch])
    i++
  }
  return out
}

function resolveEnglishWord(word) {
  const upper = word.toUpperCase()
  const table = dictionary.english || {}
  const direct = table[upper]
  if (typeof direct === 'string' && direct) return direct.split(' ')
  if (Array.isArray(direct) && direct.length) return direct
  const stripped = upper.replace(/['-]/g, '')
  if (stripped !== upper && table[stripped]) {
    const entry = table[stripped]
    return typeof entry === 'string' ? entry.split(' ') : entry
  }
  if (upper.includes('-') || upper.includes("'")) {
    const parts = upper.split(/['-]+/).filter(Boolean)
    if (parts.length > 1) {
      const combined = []
      for (const part of parts) combined.push(...resolveEnglishWord(part))
      if (combined.length) return combined
    }
  }
  return fallbackEnglishWord(upper)
}

function resolveHanSegment(segment) {
  const parts = []
  for (let i = 0; i < segment.length;) {
    let matched = false
    for (let size = Math.min(12, segment.length - i); size >= 2; size--) {
      const phrase = dictionary.phrases[segment.slice(i, i + size)]
      if (phrase) { parts.push(...phrase); i += size; matched = true; break }
    }
    if (!matched) {
      const readings = dictionary.chars[segment[i]]
      if (!readings) throw Error('wake_keyword_pronunciation_unavailable')
      parts.push(...readings[0]); i++
    }
  }
  return parts
}

function resolveKeyword(text, override = '') {
  if (typeof text === 'string' && /[\r\n\t\u0000-\u001f]/.test(text)) throw Error('wake_keyword_invalid')
  const keyword = String(text || '').trim().replace(/\s+/g, ' ').normalize('NFC')
  if (!keyword || keyword.length > 24 || !KEYWORD_RE.test(keyword)) throw Error('wake_keyword_invalid')
  let parts = []
  if (typeof override === 'string' && override.trim()) {
    parts = override.normalize('NFC').trim().split(/\s+/u)
  } else {
    const segments = keyword.match(/[\p{Script=Han}]+|[A-Za-z]+(?:['-][A-Za-z]+)*/gu) || []
    if (!segments.length) throw Error('wake_keyword_invalid')
    for (const seg of segments) {
      if (/^[\p{Script=Han}]+$/u.test(seg)) parts.push(...resolveHanSegment(seg))
      else parts.push(...resolveEnglishWord(seg))
    }
  }
  if (!parts.length || parts.length > 48 || parts.some(part => !dictionary.allowed.has(part))) throw Error('wake_phonemes_invalid')
  if (/^[\p{Script=Han}]$/u.test(keyword) || parts.length < 3) throw Error('wake_keyword_too_short')
  return { keyword, tag: keyword.replace(/\s+/g, '_'), phonemes: parts.join(' ') }
}

function reset() {
  stream?.free(); stream = null
  if (engine && activeKeywordsLine) {
    stream = engine.createStream(activeKeywordsLine)
    if (!stream?.handle) throw Error('wake_stream_initialization_failed')
  }
  samples = 0
}

function configure(message) {
  if (!Number.isFinite(message.threshold) || message.threshold <= 0 || message.threshold > 1) throw Error('wake_threshold_invalid')
  const { keyword, tag, phonemes } = resolveKeyword(message.keyword, message.phonemes)
  activeDisplayKeyword = keyword
  activeSafeTag = tag
  activeKeywordsLine = `${phonemes} #${Number(message.threshold).toFixed(2)} @${tag}`
  reset()
  return { keyword, phonemes, threshold: Number(message.threshold) }
}

function feed(input) {
  if (!stream) throw Error('wake_engine_not_ready')
  if (!(input instanceof Float32Array) || input.length > 32000 || !input.every(Number.isFinite)) throw Error('wake_audio_format_invalid')
  const results = []
  for (let offset = 0; offset < input.length; offset += 1600) {
    const frame = input.subarray(offset, offset + 1600)
    stream.acceptWaveform(16000, frame); samples += frame.length
    while (engine.isReady(stream)) {
      engine.decode(stream)
      const result = engine.getResult(stream)
      if (result.keyword && result.keyword !== '__init__') {
        const display = result.keyword === activeSafeTag ? activeDisplayKeyword : result.keyword
        results.push({
          ...result,
          keyword: display,
          score: Number.isFinite(result.score) ? Number(result.score) : 0,
          detectedAt: samples / 16000,
          detectedSamples: samples,
        })
        engine.reset(stream)
      }
    }
  }
  return { results, samples }
}

onmessage = async ({ data: message }) => {
  try {
    let result = {}
    if (message.type === 'init') await init(message)
    else if (!initialized) throw Error('wake_engine_not_ready')
    else if (message.type === 'configure') result = configure(message)
    else if (message.type === 'reset') reset()
    else if (message.type === 'samples') result = feed(message.samples)
    else throw Error('wake_request_invalid')
    postMessage({ id: message.id, ...result })
  } catch (error) {
    postMessage({
      id: message.id,
      error: error?.message || 'wake_engine_failed',
      ...(error?.name ? { errorName: error.name } : {}),
      ...(typeof message?.type === 'string' ? { phase: message.type === 'init' ? 'wake_init' : 'wake_listen' } : {}),
    })
  }
}
