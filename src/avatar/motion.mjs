import { expressionFor } from '../shared/avatar.mjs'

const WORDS = /哈哈|呵呵|笑死|好笑|开心|嘿嘿|搞定|交给我|眨眼|小意思|哇|竟然|居然|天呐|天哪|真的吗|太意外|惊讶|让我想想|思考一下|分析一下|稍等|我想想|为什么|怎么回事|好奇|什么意思|怎么会|过奖|夸奖|害羞|谢谢夸奖|哪里哪里|抱歉|对不起|不好意思|出错了|你好|早安|早上好|晚安|欢迎|再见|拜拜|太棒了|太好了|成功了|完美|厉害了|当然|轻松|小菜一碟|不在话下|没压力|哼|讨厌|别闹|委屈|不可以|不行|不是|不能|不要|不对|没有|拒绝|好的|好嘞|收到|可以|明白|没问题|对的|是的|完成了/gu
const RANDOM = ['glance_left', 'glance_right', 'tilt']
const PREFIXES = new Set(WORDS.source.split('|').flatMap(word=>
  Array.from({length:word.length-1},(_,i)=>word.slice(0,i+1))))
export const MOTION_DURATION_MS = 1800
export const MOTION_REPEAT_GAP_MS = 5000

// The explicitly enabled character owns its motion policy, independently of
// the operating system's reduced-motion preference. Keep all angles gently
// front-facing so the portrait never exposes awkward side-profile extremes.
export function gesturePose(action) {
  const {kind, elapsed, envelope} = action
  if (!kind || !envelope) return {nod: 0, yaw: 0, roll: 0}
  const e = envelope
  const wave = Math.sin(elapsed * (kind === 'nod' ? 8 : 9)) * e
  switch (kind) {
    case 'nod': return {nod: 0.16 * wave, yaw: 0, roll: 0}
    case 'shake': return {nod: 0, yaw: 0.16 * wave, roll: 0}
    case 'glance_left': return {nod: 0, yaw: 0.075 * e, roll: 0}
    case 'glance_right': return {nod: 0, yaw: -0.075 * e, roll: 0}
    case 'tilt': return {nod: 0, yaw: 0, roll: 0.095 * e}
    case 'laugh': return {nod: (-0.03 + 0.03 * Math.sin(elapsed * 10)) * e, yaw: 0, roll: 0.05 * e}
    case 'wink': return {nod: 0.03 * e, yaw: -0.04 * e, roll: 0.08 * e}
    case 'surprised': return {nod: -0.05 * e, yaw: 0, roll: -0.03 * e}
    case 'thinking': return {nod: -0.04 * e, yaw: -0.05 * e, roll: -0.09 * e}
    case 'curious': return {nod: 0.04 * e, yaw: 0.04 * e, roll: 0.10 * e}
    case 'shy': return {nod: 0.09 * e, yaw: -0.04 * e, roll: 0.06 * e}
    case 'apologize': return {nod: 0.13 * e, yaw: 0, roll: -0.05 * e}
    case 'greet_bow': return {nod: 0.15 * e, yaw: 0, roll: 0}
    case 'excited': return {nod: -0.04 * e, yaw: 0, roll: 0.07 * Math.sin(elapsed * 8) * e}
    case 'proud': return {nod: -0.05 * e, yaw: 0, roll: -0.06 * e}
    case 'pout': return {nod: 0.03 * e, yaw: 0.05 * e, roll: -0.07 * e}
    default: return {nod: 0, yaw: 0, roll: 0}
  }
}

export function gestureExpression(action) {
  const {kind, elapsed, envelope} = action
  const zero = {
    eyeHappyL: 0, eyeHappyR: 0, eyeWide: 0, blinkL: 0, blinkR: 0, softer: 0,
    gazeRight: 0, gazeLeft: 0, gazeUp: 0, gazeDown: 0,
    browUpL: 0, browUpR: 0, browDownL: 0, browDownR: 0, browWorried: 0, browArchL: 0, browArchR: 0,
    smile: 0, mouthHappyOpen: 0, mouthSurprisedO: 0, pout: 0, bob: 0,
  }
  if (!kind || !envelope) return zero
  const e = envelope
  switch (kind) {
    case 'nod': return {...zero, browUpL: 0.25 * e, browUpR: 0.25 * e, smile: 0.35 * e}
    case 'shake': return {...zero, browDownL: 0.45 * e, browDownR: 0.45 * e, pout: 0.25 * e}
    case 'laugh': return {...zero, eyeHappyL: 0.90 * e, eyeHappyR: 0.90 * e, browUpL: 0.45 * e, browUpR: 0.45 * e, smile: 0.65 * e, mouthHappyOpen: 0.85 * e, bob: 0.025 * Math.abs(Math.sin(elapsed * 8)) * e}
    case 'wink': {
      const w = elapsed > 0.42 && elapsed < 0.68 ? Math.sin(Math.PI * (elapsed - 0.42) / 0.26) : 0
      return {...zero, eyeHappyR: 0.95 * w, eyeWide: 0.16 * e, browArchL: 0.65 * e, browUpR: 0.28 * w, smile: 0.65 * e}
    }
    case 'surprised': return {...zero, eyeWide: 0.95 * e, browUpL: 0.95 * e, browUpR: 0.95 * e, mouthSurprisedO: 0.78 * e, bob: 0.03 * e}
    case 'thinking': return {...zero, gazeUp: 0.85 * e, gazeRight: 0.55 * e, browDownL: 0.50 * e, browArchR: 0.35 * e, pout: 0.35 * e}
    case 'curious': return {...zero, eyeWide: 0.50 * e, browArchR: 0.80 * e, browUpL: 0.30 * e, smile: 0.25 * e}
    case 'shy': return {...zero, gazeDown: 0.65 * e, gazeLeft: 0.35 * e, browWorried: 0.70 * e, softer: 0.30 * e, smile: 0.40 * e}
    case 'apologize': return {...zero, browWorried: 0.95 * e, softer: 0.35 * e, pout: 0.30 * e}
    case 'greet_bow': return {...zero, eyeHappyL: 0.75 * e, eyeHappyR: 0.75 * e, browUpL: 0.30 * e, browUpR: 0.30 * e, smile: 0.75 * e}
    case 'excited': return {...zero, eyeHappyL: 0.85 * e, eyeHappyR: 0.85 * e, browUpL: 0.80 * e, browUpR: 0.80 * e, mouthHappyOpen: 0.75 * e, bob: 0.045 * Math.abs(Math.sin(elapsed * 9)) * e}
    case 'proud': return {...zero, eyeHappyL: 0.25 * e, eyeHappyR: 0.25 * e, softer: 0.20 * e, browArchL: 0.65 * e, browArchR: 0.65 * e, smile: 0.55 * e}
    case 'pout': return {...zero, gazeLeft: 0.65 * e, browDownL: 0.55 * e, browDownR: 0.55 * e, pout: 0.95 * e}
    case 'glance_left': return {...zero, gazeLeft: 0.85 * e, browUpL: 0.20 * e, browUpR: 0.20 * e, smile: 0.15 * e}
    case 'glance_right': return {...zero, gazeRight: 0.85 * e, browUpL: 0.20 * e, browUpR: 0.20 * e, smile: 0.15 * e}
    case 'tilt': return {...zero, browArchR: 0.40 * e, smile: 0.28 * e}
    default: return zero
  }
}

/** Uses already-played captions, never speculative model text. One motion owns
 * the rig until completion; repetition cooldown is measured from completion. */
export class MotionDirector {
  constructor(random = Math.random) {
    this.random = random
    this.active = null
    this.pending = null
    this.lastEnd = new Map()
    this.lastFinished = -Infinity
    this.text = ''; this.utterance = ''; this.changedAt = 0; this.sequence = 0
    this.nextRandomAt = null
  }
  scheduleRandom(now) { this.nextRandomAt = now + 4000 + this.random()*4000 }
  eligible(kind, now) {
    return this.active?.kind !== kind && now - (this.lastEnd.get(kind) ?? -Infinity) >= MOTION_REPEAT_GAP_MS
  }
  captions(input, now) {
    if (input.utterance && input.utterance !== this.utterance) {
      this.utterance = input.utterance; this.text = ''; this.pending = null
    }
    const text = input.text || ''
    if (!text || text === this.text) return
    // Captions are bounded sliding prefixes. Retain only the overlap, so an
    // earlier keyword cannot retrigger whenever the next character appears.
    let overlap = Math.min(this.text.length, text.length)
    while (overlap && !text.startsWith(this.text.slice(-overlap))) overlap--
    this.text = text; this.changedAt = now
    const waitingSingle = this.pending?.single ? this.pending : null
    if (waitingSingle) this.pending = null
    let candidate
    for (const match of text.matchAll(WORDS)) {
      if (match.index + match[0].length > overlap) candidate = {kind:expressionFor(match[0]), single:false}
    }
    if (!candidate && /(?:^|[，。！？!?\s])([好不])[，。！？!?\s]*$/u.test(text)) {
      const match = text.match(/([好不])[，。！？!?\s]*$/u)
      const kind = expressionFor(match[1])
      if (match.index + 1 > overlap || waitingSingle?.kind === kind) candidate = {kind, single:true}
    }
    if (candidate && this.eligible(candidate.kind, now)) {
      this.pending = candidate.single && waitingSingle?.kind === candidate.kind ? waitingSingle
        : {...candidate, at:now, after:now+(candidate.single?250:0)}
    }
  }
  sample(input, now) {
    if (this.nextRandomAt === null) this.scheduleRandom(now)
    if (this.active && now >= this.active.at + MOTION_DURATION_MS) {
      const end = this.active.at + MOTION_DURATION_MS
      this.lastEnd.set(this.active.kind, end); this.lastFinished = end; this.active = null
      this.scheduleRandom(end)
    }
    this.captions(input, now)
    if (this.pending && (now-this.pending.at > 3000 || !this.eligible(this.pending.kind, now))) this.pending = null
    if (!this.active && this.pending && now >= this.pending.after) {
      this.active = {kind:this.pending.kind, at:now}; this.pending = null; this.sequence++
    }
    // No speech is required. Semantic cues take priority when both are due;
    // an already-running motion always finishes before the next one starts.
    const partial = PREFIXES.has((input.text || '').trim()) && now-this.changedAt < 350
    if (!this.active && !this.pending && !partial && now >= this.nextRandomAt) {
      const choices = RANDOM.filter(kind=>this.eligible(kind,now))
      if (choices.length) {
        this.active = {kind:choices[Math.min(choices.length-1,Math.floor(this.random()*choices.length))], at:now}
        this.sequence++
      }
      else this.scheduleRandom(now)
    }
    const elapsed = this.active ? (now-this.active.at)/1000 : 0
    const envelope = this.active ? Math.sin(Math.PI*(now-this.active.at)/MOTION_DURATION_MS)**2 : 0
    return {kind:this.active?.kind || '', elapsed, envelope, sequence:this.sequence}
  }
}
