import vm from 'node:vm'
import { previewText, sha256Text, stableStringify } from './util.js'

export const TIMELINE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'turn/start',
  'turn/end',
  'todo/write',
  'compaction/start',
  'compaction/end',
  'compaction/summary',
  'goal/change',
  'deliverables/presented',
  'session/end-seed',
])

export const TYPE_SHORTHANDS = {
  message: ['user/message', 'assistant/message', 'system/message', 'developer/message'],
  tool: ['tool/call', 'tool/result'],
  turn: ['turn/start', 'turn/end', 'step/start', 'step/end'],
  user: ['user/message'],
  assistant: ['assistant/message'],
}

/**
 * Tools known to be read-only with respect to the workspace. Unknown tools and
 * MCP servers are deliberately treated as mutating: a false positive costs an
 * extra snapshot, a false negative would produce an unrecoverable gap.
 */
export const DEFAULT_READ_ONLY_TOOLS = new Set([
  'read',
  'read_file',
  'glob',
  'grep',
  'list_directory',
  'web_search',
  'web_fetch',
  'skill',
  'job_list',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'team_task_list',
  'team_task_get',
  'schedule_list',
  'schedule_view',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'load_workspace_dependencies',
  'session_query',
  'session_list',
  'session_events',
  'session_event_read',
  'session_surface_read',
  'session_search',
  'session_trace',
  'session_trace_event',
])

function wildcardMatches(name, pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return false
  if (!pattern.includes('*')) return pattern === name
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  try {
    return new RegExp(`^${escaped}$`).test(name)
  } catch {
    return false
  }
}

export function isReadOnlyTool(name, extraReadOnly = []) {
  if (DEFAULT_READ_ONLY_TOOLS.has(name)) return true
  if (!Array.isArray(extraReadOnly)) return false
  return extraReadOnly.some((pattern) => wildcardMatches(name, pattern))
}

export function isPluginHistoryTool(name) {
  return name === 'context_history_outline'
    || name === 'context_history_extract'
    || name === 'context_history_search'
    || name === 'context_rewind_prepare'
    || name === 'context_rewind_commit'
    || name === 'context_rewind'
}

export function toolArgsPreview(args, max = 200) {
  return previewText(args, max)
}

function isDerivedEvent(event) {
  if (!event || typeof event !== 'object') return false
  if (event.surfaceOp && event.surfaceOp !== 'append') return true
  if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.length > 0) return true
  if (event.type === 'user/message' && event.data && (event.data.synthetic === true || event.data.derived === true)) return true
  return false
}

function describeBlock(block) {
  if (block == null) return ''
  if (typeof block === 'string') return block
  if (typeof block !== 'object') return String(block)
  const type = block.type ?? block.kind
  if (type === 'text' || type === 'input_text' || type === 'output_text') return String(block.text ?? block.content ?? '')
  if (type === 'reasoning' || type === 'thinking' || type === 'redacted_thinking') return null
  if (type === 'tool-call' || type === 'tool_call' || type === 'toolCall') {
    const name = block.name ?? block.toolName ?? 'unknown'
    const args = block.arguments ?? block.input ?? block.args ?? ''
    const rendered = typeof args === 'string' ? args : stableStringify(args)
    const callId = block.callId ?? block.id ?? block.toolCallId
    return `[tool-call${callId ? ` ${callId}` : ''} ${name}${rendered ? ` ${rendered}` : ''}]`
  }
  if (type === 'tool-result' || type === 'tool_result') {
    const callId = block.toolCallId ?? block.callId ?? block.tool_call_id ?? ''
    const isError = block.isError === true || block.is_error === true ? ' error' : ''
    return `[tool-result${callId ? ` ${callId}` : ''}${isError}] ${contentToText(block.content)}`
  }
  if (type === 'image' || type === 'image_url' || type === 'input_image') return '[image]'
  if (type === 'audio' || type === 'input_audio') return '[audio]'
  if (type === 'video' || type === 'input_video') return '[video]'
  if (type === 'file' || type === 'input_file') {
    const name = block.name ?? block.filename ?? block.mimeType ?? block.mime_type ?? 'file'
    return `[file: ${name}]`
  }
  return `[${type ?? 'unknown'} block]`
}

/**
 * Convert message content (string or block array) to text. Reasoning/thinking
 * blocks are intentionally omitted from defaults; binary payloads (base64 image
 * data and similar fields) are never dumped.
 */
export function contentToText(content, options = {}) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => describeBlock(block))
      .filter((part) => part !== null && part !== '')
      .join('\n')
  }
  if (typeof content === 'object') {
    if (Array.isArray(content.content)) return contentToText(content.content, options)
    if (typeof content.text === 'string' && (content.type === 'text' || content.type == null)) return content.text
    return describeBlock(content)
  }
  return String(content)
}

function formatError(error) {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const parts = [error.name, error.code, error.reason].filter(Boolean)
    return parts.length > 0 ? parts.join(': ') : stableStringify(error)
  }
  return String(error)
}

function renderDataFallback(data) {
  if (data == null) return ''
  if (typeof data === 'string') return data
  if (typeof data === 'object') {
    if (typeof data.text === 'string') return data.text
    if (data.message != null) {
      const message = data.message
      if (typeof message === 'string') return message
      if (message.content != null) return contentToText(message.content)
    }
    try {
      return JSON.stringify(data, null, 2)
    } catch {
      return String(data)
    }
  }
  return String(data)
}

/**
 * Render one persisted event as verbatim, readable text plus a small amount of
 * structural metadata. Non-text/binary content is represented by markers.
 */
export function extractEventText(event) {
  const type = event?.type ?? 'unknown'
  const data = event?.data ?? {}
  let text
  let omittedReasoning = false
  if (type === 'user/message') {
    const content = data.content ?? data.message?.content ?? data.message ?? data.text
    if (Array.isArray(content) && content.some((block) => ['reasoning', 'thinking', 'redacted_thinking'].includes(block?.type ?? block?.kind))) {
      omittedReasoning = true
    }
    text = contentToText(content)
    if (data.synthetic === true || data.derived === true || isDerivedEvent(event)) {
      text = `[derived/replaced message; original seqs: ${event.sourceEventSeqs?.join(', ') ?? 'n/a'}]\n${text}`
    }
  } else if (type === 'assistant/message') {
    const message = data.message ?? {}
    const content = message.content ?? data.content
    if (Array.isArray(content) && content.some((block) => ['reasoning', 'thinking', 'redacted_thinking'].includes(block?.type ?? block?.kind))) {
      omittedReasoning = true
    }
    text = contentToText(content)
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
      const extra = message.toolCalls.map((call) => describeBlock({ ...call, type: 'tool-call' })).join('\n')
      text = text ? `${text}\n${extra}` : extra
    }
    if (data.interrupted === true) text = `${text}\n[assistant response interrupted]`
  } else if (type === 'assistant/attempt') {
    text = contentToText(data.stream ?? [])
    if (!text) text = renderDataFallback(data)
    omittedReasoning = true
  } else if (type === 'tool/call') {
    const name = data.name ?? 'unknown'
    const rawArgs = data.arguments ?? ''
    let argsText
    if (typeof rawArgs === 'string') {
      argsText = rawArgs
    } else {
      try {
        argsText = JSON.stringify(rawArgs)
      } catch {
        argsText = String(rawArgs)
      }
    }
    text = `tool ${name}${data.callId ? ` (${data.callId})` : ''}\narguments:\n${argsText}`
  } else if (type === 'tool/result') {
    const message = data.message ?? {}
    const body = contentToText(message.content ?? data.content ?? data)
    const errorText = formatError(data.error)
    const flags = []
    if (message.isError === true) flags.push('isError')
    if (data.error) flags.push(errorText ? `error: ${errorText}` : 'error')
    text = body
    if (flags.length > 0) text = `${text}${text ? '\n' : ''}[${flags.join('; ')}]`
  } else if (type === 'turn/start') {
    text = `[turn ${data.turn ?? '?'} start]`
    if (data.goal) text += `\n${contentToText(data.goal)}`
  } else if (type === 'turn/end') {
    text = `[turn ${data.turn ?? '?'} end${data.reason ? `: ${formatError(data.reason)}` : ''}]`
  } else if (type === 'step/start') {
    text = `[turn ${data.turn ?? '?'} step ${data.step ?? '?'} start]`
  } else if (type === 'step/end') {
    text = `[turn ${data.turn ?? '?'} step ${data.step ?? '?'} end]`
  } else if (type === 'compaction/summary') {
    text = data.summary ?? data.text ?? renderDataFallback(data)
  } else if (type === 'goal/change') {
    text = data.text ?? data.goal ?? data.objective ?? renderDataFallback(data)
  } else if (type === 'plan/mode') {
    text = renderDataFallback(data)
  } else if (type === 'session/title') {
    text = data.title ?? renderDataFallback(data)
  } else {
    text = renderDataFallback(data)
  }
  return { text: String(text ?? ''), omittedReasoning }
}

export function eventPreview(event, analysis) {
  const type = event?.type ?? 'unknown'
  const data = event?.data ?? {}
  let preview
  let toolName
  if (type === 'user/message') {
    preview = previewText(extractEventText(event).text, 180)
    if (isDerivedEvent(event)) preview = `[derived] ${preview}`
  } else if (type === 'assistant/message') {
    const { text, omittedReasoning } = extractEventText(event)
    preview = previewText(text, 180)
    if (omittedReasoning) preview += ' [reasoning omitted]'
  } else if (type === 'tool/call') {
    toolName = data.name
    preview = `${data.name ?? 'unknown'} ${previewText(data.arguments ?? '', 160)}`
  } else if (type === 'tool/result') {
    const message = data.message ?? {}
    const flags = []
    if (message.isError === true) flags.push('error')
    preview = previewText(extractEventText(event).text, 160)
    if (flags.length > 0) preview = `[${flags.join(', ')}] ${preview}`
  } else if (type === 'turn/start' || type === 'turn/end') {
    preview = extractEventText(event).text
  } else {
    preview = previewText(extractEventText(event).text, 180)
  }
  const boundary = analysis?.boundaryBySeq?.get(event.seq)
  return {
    seq: event.seq,
    time: event.time ?? null,
    type,
    ...(toolName ? { toolName } : {}),
    derived: isDerivedEvent(event),
    preview,
    ...(boundary ? { boundary } : {}),
  }
}

function callIdOfToolResult(data) {
  return data?.message?.toolCallId
    ?? data?.message?.callId
    ?? data?.message?.tool_call_id
    ?? data?.callId
    ?? data?.toolCallId
    ?? data?.tool_call_id
    ?? null
}

function boundaryRecord(seq, kind, label, extra = {}) {
  return { seq, kind, label, stable: true, ...extra }
}

/**
 * Single pass over the persisted event log:
 * - pairs tool/call and tool/result (including unmatched calls),
 * - computes real and derived user messages,
 * - identifies stable rewind boundaries. A boundary is stable only if no tool
 *   call is pending, and the event is one of the explicitly supported kinds.
 */
export function analyzeSession(events, options = {}) {
  const sorted = [...(events ?? [])].sort((a, b) => (a?.seq ?? -1) - (b?.seq ?? -1))
  const checkpointAnchors = new Set(options.checkpointAnchors ?? [])
  const pending = new Map()
  const calls = []
  const callByCallId = new Map()
  const userMessages = []
  const boundaries = []

  for (const event of sorted) {
    const type = event?.type
    const data = event?.data ?? {}
    const seq = event?.seq
    if (type === 'tool/call') {
      const callId = data.callId ?? data.toolCallId ?? data.call_id ?? `seq-${seq}`
      const record = {
        callId,
        name: data.name ?? 'unknown',
        arguments: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? ''),
        callSeq: seq,
        resultSeq: null,
        isError: null,
        resolved: false,
      }
      pending.set(callId, record)
      calls.push(record)
      callByCallId.set(callId, record)
      continue
    }
    if (type === 'tool/result') {
      const callId = callIdOfToolResult(data)
      let record = callId != null ? pending.get(callId) : undefined
      if (!record && callId == null && pending.size === 1) record = pending.values().next().value
      if (!record && callId != null) record = callByCallId.get(callId)
      if (record) {
        record.resultSeq = seq
        record.isError = data?.message?.isError === true || Boolean(data?.error)
        record.resolved = true
        pending.delete(record.callId)
      }
      if (record && pending.size === 0) {
        boundaries.push(boundaryRecord(seq, 'after-tool-result', `after tool result (${record.name})`, { callId: record.callId, toolName: record.name, resolved: true }))
      }
      continue
    }
    if (type === 'user/message') {
      const derived = isDerivedEvent(event)
      userMessages.push({ seq, time: event.time ?? null, derived })
      if (!derived && pending.size === 0) {
        boundaries.push(boundaryRecord(seq, 'before-user', 'before user message (rewind to just before this message)', { userSeq: seq }))
      }
      continue
    }
    if (type === 'turn/end') {
      if (pending.size === 0) {
        boundaries.push(boundaryRecord(seq, 'turn-end', `after turn ${data.turn ?? '?'} end`, { turn: data.turn ?? null, reason: data.reason ?? null }))
      }
      if (checkpointAnchors.has(seq)) {
        // A successful checkpoint taken at this exact cursor can be selected directly.
        boundaries.push(boundaryRecord(seq, 'turn-end-checkpoint', `after turn ${data.turn ?? '?'} end (checkpointed)`, { turn: data.turn ?? null, checkpointed: true }))
      }
      continue
    }
    if ((type === 'assistant/message' || type === 'step/end') && checkpointAnchors.has(seq) && pending.size === 0) {
      boundaries.push(boundaryRecord(seq, type === 'assistant/message' ? 'assistant-checkpoint' : 'step-end-checkpoint', `${type} with checkpoint`, { checkpointed: true }))
      continue
    }
  }

  const boundaryBySeq = new Map()
  for (const boundary of boundaries) boundaryBySeq.set(boundary.seq, boundary)
  const stableSeqs = [...boundaryBySeq.keys()].sort((a, b) => a - b)
  const lastSeq = sorted.length > 0 ? sorted[sorted.length - 1].seq : -1
  return {
    events: sorted,
    lastSeq,
    calls,
    pendingCalls: [...pending.values()],
    userMessages,
    boundaries: [...boundaryBySeq.values()].sort((a, b) => a.seq - b.seq),
    boundaryBySeq,
    stableSeqs,
  }
}

export function nearestStableBoundaries(analysis, targetSeq) {
  if (!analysis.stableSeqs.length) return { previous: null, next: null, current: null }
  let previous = null
  let next = null
  for (const seq of analysis.stableSeqs) {
    if (seq <= targetSeq) previous = analysis.boundaryBySeq.get(seq)
    if (seq >= targetSeq && next == null) next = analysis.boundaryBySeq.get(seq)
  }
  return {
    previous,
    next,
    current: analysis.boundaryBySeq.get(targetSeq) ?? null,
  }
}

export function expandTypes(types) {
  if (!Array.isArray(types) || types.length === 0) return null
  const set = new Set()
  for (const raw of types) {
    const type = String(raw)
    if (TYPE_SHORTHANDS[type]) {
      for (const expanded of TYPE_SHORTHANDS[type]) set.add(expanded)
    } else {
      set.add(type)
    }
  }
  return set
}

export function buildOutline(events, options = {}, analysis = null) {
  const control = analysis ?? analyzeSession(events)
  const limit = Math.max(1, Math.min(Number(options.limit) || 80, 500))
  const typeSet = expandTypes(options.types)
  const includeTypes = typeSet ?? TIMELINE_EVENT_TYPES
  const allSignificant = control.events.filter((event) => includeTypes.has(event.type))
  let startIndex = 0
  let endIndex = allSignificant.length
  if (options.aroundSeq != null && Number.isFinite(Number(options.aroundSeq))) {
    const aroundSeq = Number(options.aroundSeq)
    let nearest = 0
    for (let i = 0; i < allSignificant.length; i += 1) {
      if (allSignificant[i].seq <= aroundSeq) nearest = i
      else break
    }
    const half = Math.floor(limit / 2)
    startIndex = Math.max(0, nearest - half)
    endIndex = Math.min(allSignificant.length, startIndex + limit)
    startIndex = Math.max(0, endIndex - limit)
  } else if (allSignificant.length > limit) {
    startIndex = allSignificant.length - limit
  }
  const selected = allSignificant.slice(startIndex, endIndex)
  const records = selected.map((event) => eventPreview(event, control))
  return {
    totalEvents: control.events.length,
    firstSeq: control.events[0]?.seq ?? null,
    lastSeq: control.lastSeq,
    pendingToolCalls: control.pendingCalls.map((call) => ({ callId: call.callId, name: call.name, callSeq: call.callSeq })),
    stableBoundaryCount: control.stableSeqs.length,
    window: {
      fromSeq: selected[0]?.seq ?? null,
      toSeq: selected[selected.length - 1]?.seq ?? null,
      totalSignificantEvents: allSignificant.length,
      truncatedOlder: startIndex > 0,
      truncatedNewer: endIndex < allSignificant.length,
      limit,
      aroundSeq: options.aroundSeq ?? null,
    },
    records,
    hint: 'Use context_history_extract with seq or fromSeq/toSeq to read exact raw text. seq values are session-scoped references.',
  }
}

export function validateTargetSeq(events, seq) {
  return events.some((event) => event.seq === seq)
}

export function selectExtractEvents(events, args) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  const typeSet = expandTypes(args.types)
  let scope
  let mode
  let selectionNote
  if (args.seq != null) {
    if (args.fromSeq != null || args.toSeq != null) {
      return { error: 'INVALID_ARGUMENT', message: 'Use either seq or fromSeq/toSeq, not both.' }
    }
    const seq = Number(args.seq)
    const event = sorted.find((item) => item.seq === seq)
    if (!event) {
      return { error: 'SEQ_NOT_FOUND', message: `No event exists at seq ${seq}.`, details: { lastSeq: sorted.at(-1)?.seq ?? null } }
    }
    if (typeSet && !typeSet.has(event.type)) {
      return { error: 'TYPE_MISMATCH', message: `Event ${seq} has type ${event.type}, which does not match the requested types.` }
    }
    scope = [event]
    mode = 'single'
    selectionNote = 'single event'
  } else if (args.fromSeq != null || args.toSeq != null) {
    const fromSeq = args.fromSeq != null ? Number(args.fromSeq) : 0
    const toSeq = args.toSeq != null ? Number(args.toSeq) : (args.fromSeq != null ? fromSeq : sorted.at(-1)?.seq ?? 0)
    if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq > toSeq) {
      return { error: 'INVALID_ARGUMENT', message: 'fromSeq and toSeq must be integers with fromSeq <= toSeq.' }
    }
    scope = sorted.filter((event) => event.seq >= fromSeq && event.seq <= toSeq)
    scope = scope.filter((event) => !typeSet || typeSet.has(event.type))
    mode = 'range'
    selectionNote = `seq ${fromSeq}..${toSeq}${typeSet ? ' filtered by types' : ''}`
  } else {
    const recent = sorted.slice(-20)
    scope = recent.filter((event) => !typeSet || typeSet.has(event.type))
    mode = 'recent'
    selectionNote = 'no range given; most recent 20 events'
  }
  if (scope.length === 0) {
    return { error: 'NO_EVENTS', message: 'No events match the requested range/type filter.', details: { selectionNote } }
  }
  return { scope, mode, selectionNote }
}

/**
 * Build extracted items with a character budget. A single oversized event can
 * be read in contiguous charOffset slices; multi-event ranges that exceed the
 * budget return OUTPUT_TOO_LARGE with a per-event index instead of truncating
 * silently.
 */
export function buildExtractResult(sessionId, scope, args, options = {}) {
  const maxCharsCap = options.maxExtractChars ?? 60_000
  const requested = args.maxChars == null ? maxCharsCap : Number(args.maxChars)
  if (!Number.isFinite(requested) || requested <= 0) {
    return { error: 'INVALID_ARGUMENT', message: 'maxChars must be a positive number.' }
  }
  const maxChars = Math.max(1, Math.min(Math.floor(requested), maxCharsCap))
  const rendered = scope.map((event) => {
    const { text, omittedReasoning } = extractEventText(event)
    return { event, text, omittedReasoning }
  })
  const totalChars = rendered.reduce((sum, item) => sum + item.text.length, 0)
  const charOffsetGiven = args.charOffset != null
  if (charOffsetGiven) {
    if (scope.length !== 1) {
      return { error: 'INVALID_ARGUMENT', message: 'charOffset is only valid when reading one event (seq).' }
    }
    const offset = Number(args.charOffset)
    if (!Number.isInteger(offset) || offset < 0) {
      return { error: 'INVALID_ARGUMENT', message: 'charOffset must be a non-negative integer.' }
    }
  }

  if (scope.length === 1 && (totalChars > maxChars || charOffsetGiven)) {
    const item = rendered[0]
    const offset = charOffsetGiven ? Number(args.charOffset) : 0
    const end = Math.min(item.text.length, offset + maxChars)
    const truncated = end < item.text.length || offset > 0
    const nextCharOffset = end < item.text.length ? end : null
    return {
      ok: true,
      sessionId,
      mode: 'single',
      maxChars,
      totalChars,
      truncated,
      items: [{
        ref: `${sessionId}@${item.event.seq}`,
        seq: item.event.seq,
        time: item.event.time ?? null,
        type: item.event.type,
        text: item.text.slice(offset, end),
        charOffset: offset,
        originalCharCount: item.text.length,
        truncated,
        nextCharOffset,
        ...(item.omittedReasoning ? { omittedReasoning: true } : {}),
      }],
      hint: nextCharOffset != null
        ? `Call again with seq=${item.event.seq} and charOffset=${nextCharOffset} for the next slice.`
        : 'Complete event returned.',
    }
  }

  if (totalChars > maxChars) {
    return {
      error: 'OUTPUT_TOO_LARGE',
      message: `The selected events need ${totalChars} characters, above maxChars=${maxChars}. Read a narrower range, filter by types, or read one event with seq (it can be returned in charOffset slices). No content was truncated or returned.`,
      details: {
        maxChars,
        totalChars,
        events: rendered.map(({ event, text }) => ({ seq: event.seq, type: event.type, chars: text.length })),
      },
    }
  }

  const items = rendered.map((item) => ({
    ref: `${sessionId}@${item.event.seq}`,
    seq: item.event.seq,
    time: item.event.time ?? null,
    type: item.event.type,
    text: item.text,
    charCount: item.text.length,
    ...(item.omittedReasoning ? { omittedReasoning: true } : {}),
  }))
  return {
    ok: true,
    sessionId,
    mode: scope.length === 1 ? 'single' : 'range',
    maxChars,
    totalChars,
    truncated: false,
    items,
    hint: 'Cite items by ref (sessionId@seq). Reasoning/thinking blocks are not included in text extraction.',
  }
}

/** Stable identity for content that should not be confused by seq alone. */
export function eventFingerprint(event) {
  return sha256Text(stableStringify({ seq: event.seq, type: event.type, time: event.time ?? null, data: event.data ?? null })).slice(0, 16)
}

export function userTextOfEvent(event) {
  return extractEventText(event).text
}

/**
 * Smaller outline output for quick scanning. Consecutive non-message control
 * events of the same type collapse into a single range record.
 */
export function compactOutlineRecords(records, options = {}) {
  const previewLimit = Number(options.previewLimit) > 0 ? Number(options.previewLimit) : 140
  const kept = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result'])
  const out = []
  let run = null
  const flush = () => {
    if (!run) return
    out.push({ ...run, preview: previewText(run.preview, 80) })
    run = null
  }
  for (const rec of records ?? []) {
    if (!rec || typeof rec !== 'object') continue
    const type = rec.type ?? 'unknown'
    if (kept.has(type)) {
      flush()
      const isMessage = type === 'user/message' || type === 'assistant/message'
      out.push({
        ...rec,
        preview: previewText(rec.preview ?? '', isMessage ? previewLimit : 100),
      })
      continue
    }
    const groupable = rec.boundary === undefined && rec.derived !== true
    if (groupable) {
      if (run && run.type === type && run.boundary === undefined) {
        run.count += 1
        run.toSeq = rec.seq
        if (rec.time !== undefined) run.time = rec.time
        continue
      }
      flush()
      run = {
        kind: 'run',
        type,
        count: 1,
        fromSeq: rec.seq,
        toSeq: rec.seq,
        ...(rec.time !== undefined ? { time: rec.time } : {}),
        preview: rec.preview ?? '',
      }
      continue
    }
    flush()
    out.push({ ...rec, preview: previewText(rec.preview ?? '', 80) })
  }
  flush()
  return out
}

function snippetAround(text, index, length, radius = 120) {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

/**
 * Reject regular expressions that are known to cause exponential backtracking
 * even before they run: backreferences, nested quantifiers, and very large
 * repetition bounds. Runtime execution is still guarded by a hard time budget.
 */
export function validateRegexPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, code: 'INVALID_REGEX', message: 'regex pattern must be a non-empty string.' }
  }
  if (pattern.length > 200) {
    return { ok: false, code: 'INVALID_REGEX', message: 'regex queries are limited to 200 characters.' }
  }
  let inClass = false
  let escaped = false
  const frames = [{ hasQuantifier: false }]
  let lastAtom = null
  let index = 0
  while (index < pattern.length) {
    const ch = pattern[index]
    if (escaped) {
      escaped = false
      if (!inClass && /[1-9]/.test(ch)) {
        return { ok: false, code: 'UNSAFE_REGEX', message: 'Backreferences are not allowed in search regexes; use a literal query or a simpler expression.' }
      }
      if (!inClass && ch === 'k' && pattern[index + 1] === '<') {
        return { ok: false, code: 'UNSAFE_REGEX', message: 'Named backreferences are not allowed in search regexes.' }
      }
      lastAtom = { kind: 'char' }
      index += 1
      continue
    }
    if (ch === '\\') {
      escaped = true
      index += 1
      continue
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false
        lastAtom = { kind: 'class' }
      }
      index += 1
      continue
    }
    if (ch === '[') {
      inClass = true
      index += 1
      continue
    }
    if (ch === '(') {
      let next = index + 1
      if (pattern[next] === '?') {
        if (pattern[next + 1] === '<') {
          if (pattern[next + 2] === '=' || pattern[next + 2] === '!') {
            next += 3
          } else {
            const close = pattern.indexOf('>', next + 2)
            next = close === -1 ? next + 2 : close + 1
          }
        } else {
          next += 2
        }
      }
      frames.push({ hasQuantifier: false })
      lastAtom = null
      index = next
      continue
    }
    if (ch === ')') {
      if (frames.length > 1) {
        const frame = frames.pop()
        if (frame.hasQuantifier) frames[frames.length - 1].hasQuantifier = true
        lastAtom = { kind: 'group', hasQuantifier: frame.hasQuantifier }
      } else {
        lastAtom = { kind: 'char' }
      }
      index += 1
      continue
    }
    if (ch === '|') {
      lastAtom = null
      index += 1
      continue
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      let min = null
      let max = null
      let end = index
      let isQuantifier = false
      if (ch === '{') {
        const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index))
        if (match) {
          isQuantifier = true
          min = Number(match[1])
          max = match[2] === undefined ? min : (match[2] === '' ? Infinity : Number(match[2]))
          end = index + match[0].length
        }
      } else {
        isQuantifier = true
        end = index + 1
      }
      if (!isQuantifier) {
        lastAtom = { kind: 'char' }
        index += 1
        continue
      }
      if (lastAtom?.kind === 'group' && lastAtom.hasQuantifier) {
        return { ok: false, code: 'UNSAFE_REGEX', message: 'Nested quantifiers are not allowed in search regexes; simplify the expression.' }
      }
      if (min !== null && (min > 1000 || (Number.isFinite(max) && max > 1000))) {
        return { ok: false, code: 'UNSAFE_REGEX', message: 'Repetition bounds above 1000 are not allowed in search regexes.' }
      }
      if (pattern[end] === '?') end += 1
      frames[frames.length - 1].hasQuantifier = true
      lastAtom = { kind: 'quantified' }
      index = end
      continue
    }
    lastAtom = { kind: ch === '^' || ch === '$' ? 'assert' : 'char' }
    index += 1
  }
  if (inClass) {
    return { ok: false, code: 'INVALID_REGEX', message: 'Invalid regular expression: unterminated character class.' }
  }
  try {
    new RegExp(pattern)
  } catch (error) {
    return { ok: false, code: 'INVALID_REGEX', message: `Invalid regular expression: ${error?.message ?? String(error)}` }
  }
  return { ok: true }
}

const REGEX_SEARCH_SCRIPT = new vm.Script(`
  const re = new RegExp(pattern, flags);
  const occurrences = [];
  const capped = [];
  for (let t = 0; t < texts.length; t++) {
    checkAbort();
    const text = texts[t];
    const found = [];
    let limitHit = false;
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        if (re.lastIndex > text.length) break;
        continue;
      }
      if (found.length >= occurrenceCap) {
        limitHit = true;
        break;
      }
      found.push([match.index, match[0].length]);
    }
    occurrences.push(found);
    capped.push(limitHit);
  }
  ({ occurrences, capped });
`)

/**
 * Keyword/regex search over event text without reading a range into context.
 * Matches and snippets are capped; reasoning blocks are excluded by
 * extractEventText just like extract. Regex matching runs inside a vm context
 * with a hard timeout so catastrophic backtracking cannot block the event loop,
 * and both modes honor an AbortSignal plus a time budget.
 */
export function searchEvents(events, options = {}) {
  const query = typeof options.query === 'string' ? options.query : ''
  if (query.length === 0) return { error: 'INVALID_ARGUMENT', message: 'query must be a non-empty string.' }
  if (query.length > 500) return { error: 'INVALID_ARGUMENT', message: 'query must be at most 500 characters.' }
  const regex = options.regex === true
  const caseSensitive = options.caseSensitive === true
  const maxResults = Math.max(1, Math.min(Number(options.maxResults) || 20, 100))
  const typeSet = expandTypes(options.types)
  const fromSeq = Number.isInteger(options.fromSeq) ? options.fromSeq : null
  const toSeq = Number.isInteger(options.toSeq) ? options.toSeq : null
  const signal = options.signal
  const requestedBudget = Number(options.timeBudgetMs)
  const budgetMs = Math.max(1, Math.min(Number.isFinite(requestedBudget) && requestedBudget > 0 ? requestedBudget : 2000, 60_000))
  const deadline = Date.now() + budgetMs
  const abortResult = () => ({ error: 'SEARCH_ABORTED', message: 'Search was aborted.' })
  const budgetResult = () => ({
    error: 'SEARCH_BUDGET_EXCEEDED',
    message: `Search exceeded its ${budgetMs}ms time budget. Narrow from_seq/to_seq or types, or use a simpler query.`,
  })
  if (fromSeq != null && toSeq != null && fromSeq > toSeq) {
    return { error: 'INVALID_ARGUMENT', message: 'from_seq must be <= to_seq.' }
  }
  if (signal?.aborted) return abortResult()

  let needle = null
  if (regex) {
    const validation = validateRegexPattern(query)
    if (!validation.ok) return { error: validation.code, message: validation.message }
  } else {
    needle = caseSensitive ? query : query.toLowerCase()
  }

  const sorted = [...(events ?? [])].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))
  const OCCURRENCE_CAP = 5000

  const candidates = []
  for (const event of sorted) {
    if (fromSeq != null && (event?.seq ?? -1) < fromSeq) continue
    if (toSeq != null && (event?.seq ?? -1) > toSeq) continue
    if (typeSet && !typeSet.has(event?.type)) continue
    const text = extractEventText(event).text
    if (!text) continue
    candidates.push({ event, text })
    if ((candidates.length & 15) === 0) {
      if (signal?.aborted) return abortResult()
      if (Date.now() > deadline) return budgetResult()
    }
  }
  if (signal?.aborted) return abortResult()

  let regexOccurrences = null
  let regexCapped = null
  if (regex && candidates.length > 0) {
    const context = vm.createContext({
      texts: candidates.map((candidate) => candidate.text),
      pattern: query,
      flags: caseSensitive ? 'g' : 'gi',
      occurrenceCap: OCCURRENCE_CAP,
      checkAbort: () => {
        if (signal?.aborted) throw new Error('SEARCH_ABORTED')
        if (Date.now() > deadline) throw new Error('SEARCH_BUDGET_EXCEEDED')
      },
    })
    try {
      const output = REGEX_SEARCH_SCRIPT.runInContext(context, { timeout: Math.max(1, deadline - Date.now()) })
      regexOccurrences = output.occurrences
      regexCapped = output.capped
    } catch (error) {
      const message = String(error?.message ?? error)
      if (signal?.aborted || message.includes('SEARCH_ABORTED')) return abortResult()
      if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || message.includes('SEARCH_BUDGET_EXCEEDED') || Date.now() >= deadline) {
        return budgetResult()
      }
      return { error: 'INVALID_REGEX', message }
    }
  }

  const matches = []
  let totalMatches = 0
  let hasMore = false
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
    if ((candidateIndex & 15) === 0) {
      if (signal?.aborted) return abortResult()
      if (Date.now() > deadline) return budgetResult()
    }
    const { event, text } = candidates[candidateIndex]
    let occurrences
    let capped
    if (regex) {
      occurrences = regexOccurrences?.[candidateIndex] ?? []
      capped = regexCapped?.[candidateIndex] ?? false
    } else {
      occurrences = []
      const haystack = caseSensitive ? text : text.toLowerCase()
      let from = 0
      while (true) {
        const index = haystack.indexOf(needle, from)
        if (index < 0) break
        if (occurrences.length >= OCCURRENCE_CAP) {
          capped = true
          break
        }
        occurrences.push([index, needle.length])
        from = index + Math.max(1, needle.length)
      }
    }
    if (occurrences.length === 0) continue
    totalMatches += occurrences.length
    if (matches.length >= maxResults) {
      hasMore = true
      continue
    }
    const snippets = []
    for (const occurrence of occurrences) {
      if (snippets.length >= 2) {
        hasMore = true
        break
      }
      snippets.push(snippetAround(text, occurrence[0], occurrence[1]))
    }
    matches.push({
      seq: event.seq,
      type: event.type ?? 'unknown',
      matchCount: occurrences.length,
      ...(capped ? { matchCountCapped: true } : {}),
      snippets,
    })
  }
  return {
    matches,
    totalMatches,
    returned: matches.length,
    truncated: hasMore,
    maxResults,
    ...(hasMore ? { moreAvailable: true } : {}),
  }
}
