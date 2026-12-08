/** Bilingual (Chinese ppinyin + English ARPAbet) keyword-to-token resolver for zh-en KWS. */

const LETTER_PHONES = Object.freeze({
  A: ['EY1'], B: ['B', 'IY1'], C: ['S', 'IY1'], D: ['D', 'IY1'], E: ['IY1'],
  F: ['EH1', 'F'], G: ['JH', 'IY1'], H: ['EY1', 'CH'], I: ['AY1'], J: ['JH', 'EY1'],
  K: ['K', 'EY1'], L: ['EH1', 'L'], M: ['EH1', 'M'], N: ['EH1', 'N'], O: ['OW1'],
  P: ['P', 'IY1'], Q: ['K', 'Y', 'UW1'], R: ['AA1', 'R'], S: ['EH1', 'S'], T: ['T', 'IY1'],
  U: ['Y', 'UW1'], V: ['V', 'IY1'], W: ['D', 'AH1', 'B', 'AH0', 'L', 'Y', 'UW0'],
  X: ['EH1', 'K', 'S'], Y: ['W', 'AY1'], Z: ['Z', 'IY1'],
})

const DIGRAPH_PHONES = Object.freeze({
  SH: ['SH'], CH: ['CH'], TH: ['TH'], PH: ['F'], WH: ['W'], CK: ['K'], NG: ['NG'],
  QU: ['K', 'W'], EE: ['IY1'], EA: ['IY1'], OO: ['UW1'], AI: ['EY1'], AY: ['EY1'],
  OU: ['AW1'], OW: ['OW1'], OI: ['OY1'], OY: ['OY1'], ER: ['ER0'], AR: ['AA1', 'R'],
  OR: ['AO1', 'R'], IR: ['ER1'], UR: ['ER1'],
})

const CHAR_PHONES = Object.freeze({
  A: ['AE1'], B: ['B'], C: ['K'], D: ['D'], E: ['EH1'], F: ['F'], G: ['G'],
  H: ['HH'], I: ['IH1'], J: ['JH'], K: ['K'], L: ['L'], M: ['M'], N: ['N'],
  O: ['AO1'], P: ['P'], Q: ['K'], R: ['R'], S: ['S'], T: ['T'], U: ['UW1'],
  V: ['V'], W: ['W'], X: ['K', 'S'], Y: ['Y'], Z: ['Z'],
})

export const WAKE_KEYWORD_RE = /^[\p{Script=Han}A-Za-z](?:[\p{Script=Han}A-Za-z '-]{0,22}[\p{Script=Han}A-Za-z])?$/u

export function normalizeWakeKeywordText(value) {
  if (typeof value === 'string' && /[\r\n\t\u0000-\u001f]/.test(value)) throw Error('wake_keyword_invalid')
  const keyword = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').normalize('NFC') : ''
  if (!keyword || keyword.length > 24 || !WAKE_KEYWORD_RE.test(keyword)) throw Error('wake_keyword_invalid')
  return keyword
}

export function safeSherpaTag(keyword) {
  return String(keyword).trim().replace(/\s+/g, '_')
}

function fallbackEnglishWord(upper) {
  const clean = upper.replace(/[^A-Z]/g, '')
  if (!clean) return []
  // Short acronyms or vowelless abbreviations (e.g. AI, DSH, GPT) are spoken letter-by-letter.
  if (clean.length <= 3 && (!/[AEIOUY]/.test(clean) || clean === 'AI' || clean === 'OK')) {
    const out = []
    for (const ch of clean) if (LETTER_PHONES[ch]) out.push(...LETTER_PHONES[ch])
    return out
  }
  const out = []
  for (let i = 0; i < clean.length;) {
    const pair = clean.slice(i, i + 2)
    if (pair.length === 2 && DIGRAPH_PHONES[pair]) {
      out.push(...DIGRAPH_PHONES[pair])
      i += 2
      continue
    }
    const ch = clean[i]
    if (ch === 'E' && i === clean.length - 1 && out.length >= 2) { i++; continue }
    if (ch === clean[i - 1]) { i++; continue }
    if (CHAR_PHONES[ch]) out.push(...CHAR_PHONES[ch])
    i++
  }
  return out
}

function resolveEnglishWord(word, dictionary) {
  const upper = word.toUpperCase()
  const table = dictionary?.english || {}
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
      for (const part of parts) combined.push(...resolveEnglishWord(part, dictionary))
      if (combined.length) return combined
    }
  }
  return fallbackEnglishWord(upper)
}

function resolveHanSegment(segment, dictionary) {
  const parts = []
  const phrases = dictionary?.phrases || {}
  const chars = dictionary?.chars || {}
  for (let i = 0; i < segment.length;) {
    let matched = false
    for (let size = Math.min(12, segment.length - i); size >= 2; size--) {
      const phrase = phrases[segment.slice(i, i + size)]
      if (phrase) { parts.push(...phrase); i += size; matched = true; break }
    }
    if (!matched) {
      const readings = chars[segment[i]]
      if (!readings || !readings.length) throw Error('wake_keyword_pronunciation_unavailable')
      parts.push(...readings[0])
      i++
    }
  }
  return parts
}

export function resolveWakeKeyword(text, dictionary, override = '') {
  const keyword = normalizeWakeKeywordText(text)
  const allowed = dictionary?.allowed instanceof Set ? dictionary.allowed : new Set(dictionary?.tokens || [])
  let parts = []
  if (typeof override === 'string' && override.trim()) {
    parts = override.normalize('NFC').trim().split(/\s+/u)
  } else {
    const tokens = keyword.match(/[\p{Script=Han}]+|[A-Za-z]+(?:['-][A-Za-z]+)*/gu) || []
    if (!tokens.length) throw Error('wake_keyword_invalid')
    for (const token of tokens) {
      if (/^[\p{Script=Han}]+$/u.test(token)) parts.push(...resolveHanSegment(token, dictionary))
      else parts.push(...resolveEnglishWord(token, dictionary))
    }
  }
  if (!parts.length || parts.length > 48 || (allowed.size > 0 && parts.some(part => !allowed.has(part)))) {
    throw Error('wake_phonemes_invalid')
  }
  const singleHan = /^[\p{Script=Han}]$/u.test(keyword)
  if (singleHan || parts.length < 3) throw Error('wake_keyword_too_short')
  return { keyword, tag: safeSherpaTag(keyword), phonemes: parts.join(' '), tokenCount: parts.length }
}

export function isWakeKeywordTooShort(text, dictionary) {
  try {
    resolveWakeKeyword(text, dictionary)
    return false
  } catch (error) {
    return error?.message === 'wake_keyword_too_short'
  }
}
