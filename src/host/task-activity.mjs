/** Live single-line worker progress tracker for local UI task cards (never sent upstream). */
import { nativeWorkerId } from '../shared/work-mode.mjs'

const MAX_WIDTH = 44
const MAX_BUF_CHARS = 400
const WIDE_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/

function charWidth(ch) {
  const cp = ch.codePointAt(0)
  return cp > 0xffff || WIDE_RE.test(ch) ? 2 : 1
}

function displayWidth(text) {
  let width = 0
  for (const ch of Array.from(text)) width += charWidth(ch)
  return width
}

function firstLine(text) {
  if (typeof text !== 'string' || !text) return ''
  for (const raw of text.split(/\r?\n/)) {
    const cleaned = raw.replace(/\s+/g, ' ').trim()
    if (cleaned) return cleaned
  }
  return ''
}

function basename(value) {
  if (typeof value !== 'string') return ''
  const parts = value.trim().split(/[/\\]+/).filter(Boolean)
  return parts.at(-1) || ''
}

function parseArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* ignore partial or malformed JSON */ }
  }
  return {}
}

export function clipProgressLine(text, maxWidth = MAX_WIDTH) {
  const line = firstLine(text)
  if (!line) return ''
  const chars = Array.from(line)
  let total = 0
  for (const ch of chars) total += charWidth(ch)
  if (total <= maxWidth) return line
  const budget = Math.max(2, maxWidth - 1)
  let width = 0
  let cut = 0
  let lastSpaceCut = -1
  let lastSpaceWidth = 0
  for (let i = 0; i < chars.length; i++) {
    const cw = charWidth(chars[i])
    if (width + cw > budget) break
    width += cw
    cut = i + 1
    if (chars[i] === ' ') {
      lastSpaceCut = i
      lastSpaceWidth = width
    }
  }
  let kept = chars.slice(0, cut).join('')
  const nextChar = chars[cut] || ''
  if (/^[A-Za-z0-9]$/.test(nextChar) && lastSpaceCut > 0 && lastSpaceWidth > maxWidth / 2) {
    kept = chars.slice(0, lastSpaceCut).join('')
  }
  kept = kept.replace(/[,;:\-\s]+$/u, '') || chars.slice(0, cut).join('').trimEnd()
  return `${kept}…`
}

export function formatToolActivity(name, rawArgs) {
  const toolName = String(name || '').trim()
  if (!toolName || toolName.startsWith('orchestrator_')) return ''
  const args = parseArgs(rawArgs)
  let label = ''
  let detail = ''
  switch (toolName) {
    case 'pwsh':
      label = 'Pwsh'
      detail = firstLine(args.description) || firstLine(args.command)
      break
    case 'bash':
      label = 'Bash'
      detail = firstLine(args.description) || firstLine(args.command)
      break
    case 'read_image':
      label = 'Read image'
      detail = basename(args.path || args.file_path)
      break
    case 'read':
      label = 'Read'
      detail = basename(args.path || args.file_path)
      break
    case 'edit':
      label = 'Edit'
      detail = basename(args.path || args.file_path)
      break
    case 'write':
      label = 'Write'
      detail = basename(args.path || args.file_path)
      break
    case 'glob':
      label = 'Glob'
      detail = firstLine(args.pattern) || basename(args.path)
      break
    case 'grep':
      label = 'Grep'
      detail = firstLine(args.pattern) || firstLine(args.query)
      break
    case 'web_search':
      label = 'Web search'
      detail = firstLine(args.query)
      break
    case 'web_fetch':
      label = 'Web fetch'
      detail = firstLine(args.url)
      break
    case 'subagent':
      label = 'Subagent'
      detail = firstLine(args.description) || firstLine(args.prompt)
      break
    case 'todo_write': {
      label = 'Todo'
      const todos = Array.isArray(args.todos) ? args.todos : []
      const active = todos.find(t => t?.status === 'in_progress')?.content || todos[0]?.content
      detail = firstLine(active) || 'Update todo list'
      break
    }
    case 'skill':
      label = 'Skill'
      detail = firstLine(args.name) || firstLine(args.skill)
      break
    case 'job_output':
      label = 'Job output'
      detail = firstLine(args.job_id)
      break
    case 'job_list':
      label = 'Job list'
      detail = ''
      break
    case 'job_kill':
      label = 'Job kill'
      detail = firstLine(args.job_id)
      break
    default: {
      const pretty = toolName.replace(/[_-]+/g, ' ').trim()
      label = pretty ? pretty[0].toUpperCase() + pretty.slice(1) : toolName
      detail = firstLine(args.description) || firstLine(args.query) || basename(args.path || args.file_path) || firstLine(args.command)
      break
    }
  }
  return clipProgressLine(detail ? `${label} - ${detail}` : label, MAX_WIDTH)
}

export function formatThinkingActivity(text) {
  const line = firstLine(text)
  if (!line) return ''
  return clipProgressLine(`Think - ${line}`, MAX_WIDTH)
}

function isTrackedSession(sessionId, header) {
  if (!nativeWorkerId(sessionId)) return false
  if (header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) return false
  return true
}

export class TaskActivityTracker {
  constructor(ctx, { throttleMs = 300, maxSessions = 128 } = {}) {
    this.throttleMs = throttleMs
    this.maxSessions = maxSessions
    this.entries = new Map()
    this.listeners = new Set()
    this.timer = null
    this.disposers = []
    this.disposed = false
    if (typeof ctx?.on === 'function') {
      const offStream = ctx.on('agent/assistant-stream', payload => this.onAssistantStream(payload))
      if (typeof offStream === 'function') this.disposers.push(offStream)
      const offEvent = ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
      if (typeof offEvent === 'function') this.disposers.push(offEvent)
    }
  }

  ensureEntry(sessionId) {
    let entry = this.entries.get(sessionId)
    if (!entry) {
      entry = {
        text: '',
        updatedAt: 0,
        attemptId: null,
        reasoningBuf: '',
        reasoningLocked: false,
        textBuf: '',
        textLocked: false,
        sawReasoning: false,
        streamedInStep: false,
        streamingToolName: null,
      }
      this.entries.set(sessionId, entry)
      while (this.entries.size > this.maxSessions) {
        this.entries.delete(this.entries.keys().next().value)
      }
    }
    return entry
  }

  emit() {
    if (this.disposed) return
    for (const fn of this.listeners) {
      try { fn() } catch { /* Optional local view listener. */ }
    }
  }

  notify(immediate = false) {
    if (this.disposed || !this.listeners.size) return
    if (immediate || this.throttleMs <= 0) {
      if (this.timer) { clearTimeout(this.timer); this.timer = null }
      this.emit()
      return
    }
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.emit()
    }, this.throttleMs)
    this.timer.unref?.()
  }

  setText(entry, text, immediate = false) {
    if (!text || entry.text === text) return
    entry.text = text
    entry.updatedAt = Date.now()
    this.notify(immediate)
  }

  onAssistantStream(payload) {
    if (this.disposed || !payload) return
    const { agent, frame } = payload
    const sessionId = String(agent?.id || '')
    if (!isTrackedSession(sessionId, agent?.session?.header)) return
    if (!frame || typeof frame !== 'object') return
    const entry = this.ensureEntry(sessionId)
    if (frame.type === 'start') {
      entry.attemptId = frame.attemptId ?? null
      entry.reasoningBuf = ''
      entry.reasoningLocked = false
      entry.textBuf = ''
      entry.textLocked = false
      entry.sawReasoning = false
      entry.streamedInStep = false
      entry.streamingToolName = null
      return
    }
    if (frame.type !== 'chunk' || !frame.chunk) return
    const chunk = frame.chunk
    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'reasoning') {
        entry.reasoningBuf = ''
        entry.reasoningLocked = false
        entry.sawReasoning = true
      }
      return
    }
    if (chunk.type === 'reasoning-delta') {
      entry.sawReasoning = true
      if (entry.reasoningLocked || typeof chunk.text !== 'string' || !chunk.text) return
      entry.reasoningBuf = (entry.reasoningBuf + chunk.text).slice(0, MAX_BUF_CHARS)
      const line = firstLine(entry.reasoningBuf)
      if (!line) return
      entry.streamedInStep = true
      this.setText(entry, formatThinkingActivity(line), false)
      if (/\S[^\r\n]*\r?\n/.test(entry.reasoningBuf) || displayWidth(`Think - ${line}`) >= MAX_WIDTH) {
        entry.reasoningLocked = true
      }
      return
    }
    if (chunk.type === 'text-delta') {
      if (entry.sawReasoning || entry.textLocked || typeof chunk.text !== 'string' || !chunk.text) return
      entry.textBuf = (entry.textBuf + chunk.text).slice(0, MAX_BUF_CHARS)
      const line = firstLine(entry.textBuf)
      if (!line) return
      entry.streamedInStep = true
      this.setText(entry, clipProgressLine(line, MAX_WIDTH), false)
      if (/\S[^\r\n]*\r?\n/.test(entry.textBuf) || displayWidth(line) >= MAX_WIDTH) {
        entry.textLocked = true
      }
      return
    }
    if (chunk.type === 'tool-call-delta') {
      const name = typeof chunk.name === 'string' ? chunk.name.trim() : ''
      if (!name || name.startsWith('orchestrator_') || entry.streamingToolName === name) return
      entry.streamingToolName = name
      const base = formatToolActivity(name, {})
      if (base) this.setText(entry, base.endsWith('…') ? base : `${base}…`, false)
      return
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      entry.streamingToolName = null
      const formatted = formatToolActivity(chunk.block.name, chunk.block.arguments)
      if (formatted) this.setText(entry, formatted, true)
    }
  }

  onSessionEvent(session, event) {
    if (this.disposed || !session || !event) return
    const sessionId = String(session.id || '')
    if (!isTrackedSession(sessionId, session.header)) return
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      if (this.entries.delete(sessionId)) this.notify(true)
      return
    }
    if (event.type === 'tool/call') {
      const formatted = formatToolActivity(event.data?.name, event.data?.arguments)
      if (!formatted) return
      const entry = this.ensureEntry(sessionId)
      entry.streamedInStep = false
      entry.streamingToolName = null
      this.setText(entry, formatted, true)
      return
    }
    if (event.type === 'assistant/message') {
      const entry = this.ensureEntry(sessionId)
      if (entry.streamedInStep && entry.text) return
      const content = event.data?.message?.content
      if (!Array.isArray(content)) return
      const reasoning = content.find(block => block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim())
      if (reasoning) {
        const formatted = formatThinkingActivity(reasoning.text)
        if (formatted) { this.setText(entry, formatted, true); return }
      }
      const textBlock = content.find(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
      if (textBlock) {
        const formatted = clipProgressLine(textBlock.text, MAX_WIDTH)
        if (formatted) this.setText(entry, formatted, true)
      }
    }
  }

  get(sessionId) {
    const entry = this.entries.get(sessionId)
    if (!entry?.text) return null
    return { text: entry.text, updatedAt: entry.updatedAt }
  }

  subscribe(fn) {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    for (const off of this.disposers.splice(0)) {
      try { off() } catch { /* ignore */ }
    }
    this.listeners.clear()
    this.entries.clear()
  }
}
