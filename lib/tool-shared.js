
import { analyzeSession, nearestStableBoundaries, eventPreview } from './session-analysis.js'
import { sessionHeaderSummary, isSubagentSession } from './snapshotter.js'
import { SimulatedCrashError } from './restore.js'

import { errorMessage, sha256Text, stableStringify, verifySealedObject, mapLimit } from './util.js'
import { compareCheckpointsDesc, storeError } from './store.js'

export const TOOL_NAMES = Object.freeze({
  outline: 'context_history_outline',
  extract: 'context_history_extract',
  search: 'context_history_search',
  prepare: 'context_rewind_prepare',
  commit: 'context_rewind_commit',
  rewind: 'context_rewind',
})

const ALREADY_BRANCHED_STATUSES = new Set([
  'branched',
  'committed',
  'restoring',
  'restore_failed',
  'restore_interrupted',
])
const RESTORE_CANDIDATE_STATUSES = new Set([
  'branched',
  'restore_failed',
  'committed',
  'restore_interrupted',
  'restoring',
])
const FILE_TOOL_HINTS = 'Choose a later stable target_seq whose checkpoint covers every mutating tool call, or set restore_files=false to branch the conversation without restoring files.'
const DRIFT_HINT = 'Review the workspace changes; if they are intentional and should be preserved as the new baseline, call commit again with overwrite_drift=true.'
const ARG_ERROR_HINT = 'See the tool schema for accepted arguments.'

/** Test-only fault point shared with the restore journal recovery tests. */
async function faultPoint(config, point, info = {}) {
  const injector = config?.faultInjector
  if (typeof injector !== 'function') return
  const outcome = await injector(point, info)
  if (outcome === 'crash' || outcome === true || outcome === point) {
    throw new SimulatedCrashError(point, info)
  }
}
const CALL_RECORD_BASE_FIELDS = new Set([
  'schemaVersion', 'kind', 'sessionId', 'callId', 'name', 'ok', 'skipped', 'reason',
  'snapshotId', 'checkpointId', 'checkpointAnchorSeq', 'anchorSeq', 'recordedAt', 'integrity',
])
const FS_ERRNO_CODES = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'EISDIR', 'ENOTDIR', 'ENOTEMPTY', 'EBUSY',
  'EMFILE', 'ENFILE', 'ENOSPC', 'EROFS', 'EXDEV', 'EINVAL', 'ENOTSUP', 'ELOOP',
])
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: true,
}

// ---------------------------------------------------------------- utilities

function logWarn(logger, message, error) {
  try {
    if (logger?.warn) logger.warn(`[context-rewind] ${message}${error ? `: ${errorMessage(error)}` : ''}`)
  } catch {
    // logging must never affect the operation
  }
}

function failure(code, message, details, hint) {
  const error = { code: String(code), message: String(message) }
  if (details !== undefined) error.details = details
  if (hint) error.hint = hint
  return { ok: false, error }
}

function toLosslessJson(value) {
  const text = JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item))
  return text === undefined ? null : JSON.parse(text)
}

function toFailure(error, fallback = 'INTERNAL_ERROR') {
  let code = error?.code
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{2,}$/.test(code) || FS_ERRNO_CODES.has(code)) code = fallback
  const out = failure(code, errorMessage(error))
  if (error?.details !== undefined) out.error.details = error.details
  else if (error?.info !== undefined) out.error.details = error.info
  if (error?.hint) out.error.hint = error.hint
  return out
}

function stringArg(value, name, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw storeError('INVALID_ARGUMENT', `${name} is required`, { argument: name }, ARG_ERROR_HINT)
    return undefined
  }
  if (typeof value !== 'string') throw storeError('INVALID_ARGUMENT', `${name} must be a string`, { argument: name }, ARG_ERROR_HINT)
  return value
}

function integerArg(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER, required = true, fallback } = {}) {
  if (value === undefined || value === null) {
    if (!required) return fallback
    throw storeError('INVALID_ARGUMENT', `${name} is required`, { argument: name }, ARG_ERROR_HINT)
  }
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    throw storeError('INVALID_ARGUMENT', `${name} must be an integer between ${min} and ${max}`, { argument: name }, ARG_ERROR_HINT)
  }
  return number
}

function booleanArg(value, name, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw storeError('INVALID_ARGUMENT', `${name} must be a boolean`, { argument: name }, ARG_ERROR_HINT)
  return value
}

function stringListArg(value, name) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw storeError('INVALID_ARGUMENT', `${name} must be an array of non-empty strings`, { argument: name }, ARG_ERROR_HINT)
  }
  return [...new Set(value)]
}

function sumCounts(counts) {
  return Object.values(counts ?? {}).reduce((total, value) => total + (Number(value) || 0), 0)
}

function sessionIdOfLive(session) {
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' && id.length > 0 ? id : null
}

function liveSessionOf(exec) {
  return exec?.agent?.session ?? null
}

function sessionContextOf(exec) {
  const session = liveSessionOf(exec)
  const sessionId = sessionIdOfLive(session)
  if (!session || !sessionId) throw storeError('NO_SESSION', 'This tool needs a live agent session.')
  if (isSubagentSession(session)) {
    throw storeError('SUBAGENT_SESSION', 'Context rewind runs in the top-level session, not inside a subagent.')
  }
  return { session, sessionId }
}

function liveCursorOf(session, snapshotter, sessionId, fallback = null) {
  const seq = session?.seq
  if (Number.isInteger(seq) && seq >= 0) return seq
  const cursor = snapshotter?.getCursor?.(sessionId)
  if (Number.isInteger(cursor) && cursor >= 0) return cursor
  return fallback
}

function closeDisposable(resource) {
  try {
    if (typeof resource?.[Symbol.asyncDispose] === 'function') return Promise.resolve(resource[Symbol.asyncDispose]()).catch(() => {})
    if (typeof resource?.[Symbol.dispose] === 'function') {
      resource[Symbol.dispose]()
      return Promise.resolve()
    }
    if (typeof resource?.dispose === 'function') return Promise.resolve(resource.dispose()).catch(() => {})
  } catch {
    // releasing a read lease is best effort
  }
  return Promise.resolve()
}

function normalizeSessionSnapshot(raw, sessionId) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.events)) {
    throw storeError('SESSION_READ_FAILED', `Session snapshot ${sessionId} has no event list.`)
  }
  const header = raw.session && typeof raw.session === 'object'
    ? raw.session
    : (raw.header && typeof raw.header === 'object' ? raw.header : {})
  return {
    session: header,
    header,
    inheritedEventCount: Number.isInteger(raw.inheritedEventCount) ? raw.inheritedEventCount : 0,
    events: [...raw.events],
  }
}

async function readSessionSnapshot(sessionQuery, sessionId) {
  if (!sessionId) throw storeError('SESSION_ID_REQUIRED', 'A session id is required.')
  try {
    if (typeof sessionQuery?.readSession === 'function') {
      return normalizeSessionSnapshot(await sessionQuery.readSession(sessionId), sessionId)
    }
    if (typeof sessionQuery?.observeSession === 'function') {
      const observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
      try {
        return normalizeSessionSnapshot({
          session: observation?.header ?? observation?.session,
          inheritedEventCount: observation?.inheritedEventCount,
          events: observation?.events,
        }, sessionId)
      } finally {
        await closeDisposable(observation)
      }
    }
    throw storeError('SESSION_QUERY_UNAVAILABLE', 'The session query service is unavailable.')
  } catch (error) {
    if (error?.code) throw error
    throw storeError('SESSION_READ_FAILED', `Could not read session ${sessionId}: ${errorMessage(error)}`)
  }
}

function prefixDigestOf(events, throughSeq) {
  const projection = (events ?? [])
    .filter((event) => Number.isInteger(event?.seq) && event.seq >= 0 && event.seq <= throughSeq)
    .sort((a, b) => a.seq - b.seq)
    .map((event) => ({
      seq: event.seq,
      type: event.type,
      time: event.time ?? null,
      data: event.data ?? null,
    }))
  return sha256Text(stableStringify(projection))
}

function headerSummaryFor(snapshot, fallbackId = null) {
  const summary = sessionHeaderSummary({ header: snapshot?.header ?? {} })
  return { ...summary, id: summary.id ?? fallbackId }
}

function boundarySummary(boundary) {
  if (!boundary) return null
  return {
    seq: boundary.seq,
    kind: boundary.kind,
    label: boundary.label,
    stable: boundary.stable !== false,
    ...(boundary.userSeq !== undefined ? { userSeq: boundary.userSeq } : {}),
    ...(boundary.toolName !== undefined ? { toolName: boundary.toolName } : {}),
    ...(boundary.checkpointed !== undefined ? { checkpointed: boundary.checkpointed } : {}),
  }
}

function checkpointSummary(checkpoint) {
  if (!checkpoint) return null
  return {
    id: checkpoint.id ?? null,
    anchorSeq: checkpoint.anchorSeq ?? null,
    coversThroughSeq: checkpoint.coversThroughSeq ?? null,
    snapshotId: checkpoint.snapshotId ?? null,
    trigger: checkpoint.trigger ?? null,
    state: checkpoint.state ?? null,
    corrupt: checkpoint.corrupt === true,
    createdAt: checkpoint.createdAt ?? null,
    ...(checkpoint.corrupt ? { error: checkpoint.gap?.message ?? 'metadata failed integrity check' } : {}),
  }
}

function planSummary(plan) {
  if (!plan) return null
  const summary = {
    id: plan.id ?? null,
    corrupt: verifySealedObject(plan) === false,
    status: plan.status ?? null,
    sourceSessionId: plan.sourceSessionId ?? null,
    targetSeq: plan.targetSeq ?? null,
    forkAtSeq: plan.forkAtSeq ?? null,
    restoreFiles: plan.restoreFiles !== false,
    filesRestore: plan.filesRestore ?? null,
    branchSessionId: plan.branch?.sessionId ?? null,
    restoreOk: plan.restore?.ok ?? null,
    createdAt: plan.createdAt ?? null,
    updatedAt: plan.updatedAt ?? null,
  }
  if (plan.restore?.code) summary.errorCode = plan.restore.code
  if (plan.restore?.message) summary.errorMessage = plan.restore.message
  if (plan.branch?.error) summary.branchError = plan.branch.error
  return summary
}

function hasRetiredMarker(retired) {
  return Boolean(retired)
}

function isRelevantToSession(plan, sessionId) {
  if (!sessionId) return false
  if (plan.sourceSessionId === sessionId) return true
  if (plan.branch?.sessionId === sessionId) return true
  const nodes = new Set(plan.lineage?.nodes ?? [])
  return nodes.has(sessionId) || plan.lineage?.rootSessionId === sessionId
}

// ------------------------------------------------------------------ lineage

async function readLineage(store, focusSessionId, targetSessionId = focusSessionId) {
  const bindings = await store.readBindings()
  const edges = (Array.isArray(bindings?.edges) ? bindings.edges : []).filter((edge) => (
    edge && typeof edge.parentSessionId === 'string' && typeof edge.childSessionId === 'string'
      && edge.parentSessionId !== edge.childSessionId
  ))
  const parentByChild = new Map()
  const childrenByParent = new Map()
  for (const edge of edges) {
    if (!parentByChild.has(edge.childSessionId)) parentByChild.set(edge.childSessionId, edge)
    if (!childrenByParent.has(edge.parentSessionId)) childrenByParent.set(edge.parentSessionId, [])
    childrenByParent.get(edge.parentSessionId).push(edge)
  }

  const ancestors = []
  const seen = new Set([focusSessionId])
  let cursor = focusSessionId
  while (parentByChild.has(cursor)) {
    const edge = parentByChild.get(cursor)
    if (seen.has(edge.parentSessionId)) break
    seen.add(edge.parentSessionId)
    ancestors.unshift(edge.parentSessionId)
    cursor = edge.parentSessionId
  }

  const depth = new Map()
  const chain = [...ancestors, focusSessionId]
  chain.forEach((id, index) => depth.set(id, index))

  const descendants = []
  const queue = [focusSessionId]
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const edge of childrenByParent.get(parent) ?? []) {
      if (seen.has(edge.childSessionId)) continue
      seen.add(edge.childSessionId)
      const parentDepth = depth.get(parent) ?? 0
      depth.set(edge.childSessionId, parentDepth + 1)
      descendants.push(edge.childSessionId)
      queue.push(edge.childSessionId)
    }
  }

  const rootSessionId = ancestors[0] ?? focusSessionId
  const roleOf = (id) => {
    if (id === focusSessionId) return 'current'
    if (ancestors.includes(id)) return 'ancestor'
    if (descendants.includes(id)) return 'descendant'
    return 'other'
  }
  const order = [focusSessionId, rootSessionId, ...[...ancestors].reverse(), ...descendants]
  const allNodeIds = [...new Set(order)]
  const nodeIdSet = new Set(allNodeIds)
  const targetIncluded = nodeIdSet.has(targetSessionId)
  const listedNodeIds = [...new Set([focusSessionId, targetSessionId, rootSessionId, ...[...ancestors].reverse(), ...descendants])].filter(Boolean)
  const edgeList = edges
    .filter((edge) => nodeIdSet.has(edge.parentSessionId) && nodeIdSet.has(edge.childSessionId))
    .map((edge) => ({
      parentSessionId: edge.parentSessionId,
      childSessionId: edge.childSessionId,
      cutSeq: edge.cutSeq ?? null,
      planId: edge.planId ?? null,
      reason: edge.reason ?? null,
    }))

  return {
    rootSessionId,
    focusSessionId,
    currentSessionId: focusSessionId,
    targetSessionId,
    targetIncluded,
    ancestors,
    descendants,
    allNodeIds,
    nodeIds: listedNodeIds,
    roles: new Map(listedNodeIds.map((id) => [id, roleOf(id)])),
    depth,
    edges: edgeList,
  }
}

async function summarizeLineageNode({ store, sessionQuery, lineage, nodeId }) {
  const base = {
    sessionId: nodeId,
    role: lineage.roles.get(nodeId) ?? 'other',
    depth: lineage.depth.get(nodeId) ?? 0,
    isCurrent: nodeId === lineage.focusSessionId,
  }
  try {
    const snapshot = await readSessionSnapshot(sessionQuery, nodeId)
    const summary = headerSummaryFor(snapshot, nodeId)
    const checkpoints = await store.listCheckpoints(nodeId)
    const okCheckpoints = checkpoints
      .filter((cp) => !cp.corrupt && cp.state === 'ok' && cp.snapshotId)
      .sort(compareCheckpointsDesc)
    const analysis = analyzeSession(snapshot.events, {
      checkpointAnchors: new Set(okCheckpoints.map((cp) => cp.anchorSeq)),
    })
    const realUsers = analysis.userMessages.filter((message) => !message.derived)
    const lastUser = realUsers.at(-1)
    const lastUserEvent = lastUser ? analysis.events.find((event) => event.seq === lastUser.seq) : null
    return {
      ...base,
      ok: true,
      header: summary,
      eventCount: snapshot.events.length,
      lastSeq: analysis.lastSeq,
      userMessageCount: realUsers.length,
      lastUserSeq: lastUser?.seq ?? null,
      lastUserPreview: lastUserEvent ? eventPreview(lastUserEvent, analysis).preview : null,
      checkpoints: {
        total: checkpoints.length,
        ok: okCheckpoints.length,
        gap: checkpoints.filter((cp) => !cp.corrupt && cp.state === 'gap').length,
        corrupt: checkpoints.filter((cp) => cp.corrupt).length,
      },
      latestCheckpoint: checkpointSummary(okCheckpoints[0]),
    }
  } catch (error) {
    return {
      ...base,
      ok: false,
      code: error?.code ?? null,
      error: errorMessage(error),
    }
  }
}

async function lineageForOutline({ store, sessionQuery, sessionId, targetSessionId }) {
  const lineage = await readLineage(store, sessionId, targetSessionId)
  if (!lineage.targetIncluded && targetSessionId !== sessionId) {
    return { lineage, targetIncluded: false, nodes: [] }
  }
  const nodeIds = lineage.nodeIds.slice(0, 60)
  const nodes = await mapLimit(nodeIds, 4, (nodeId) => summarizeLineageNode({ store, sessionQuery, lineage, nodeId }))
  const targetNode = nodes.find((node) => node.sessionId === targetSessionId)
  return {
    lineage: {
      ...lineage,
      targetIncluded: true,
      rootSessionId: lineage.rootSessionId,
      currentSessionId: lineage.focusSessionId,
      targetSessionId,
      nodes,
      edges: lineage.edges.slice(0, 80),
      omits: Math.max(0, lineage.nodeIds.length - nodes.length),
    },
    targetIncluded: true,
    nodes,
    targetNode,
  }
}

// ------------------------------------------------------------ timeline views

function summarizeTurns(events, analysis, limit = 60) {
  const entries = []
  let current = null
  const ensure = () => {
    if (!current) {
      current = {
        turn: entries.length + 1,
        startSeq: null,
        endSeq: null,
        userSeq: null,
        userPreview: null,
        assistantPreview: null,
        endReason: null,
      }
      entries.push(current)
    }
    return current
  }
  for (const event of analysis.events) {
    if (event.type === 'turn/start') {
      current = {
        turn: event.data?.turn ?? entries.length + 1,
        startSeq: event.seq,
        endSeq: null,
        userSeq: null,
        userPreview: null,
        assistantPreview: null,
        endReason: null,
      }
      entries.push(current)
    } else if (event.type === 'user/message') {
      const item = ensure()
      const view = eventPreview(event, analysis)
      if (item.userSeq == null && !view.derived) {
        item.userSeq = event.seq
        item.userPreview = view.preview
      }
    } else if (event.type === 'assistant/message') {
      const item = ensure()
      if (item.assistantPreview == null) {
        const view = eventPreview(event, analysis)
        if (view.preview) item.assistantPreview = view.preview
      }
    } else if (event.type === 'turn/end') {
      const item = ensure()
      item.endSeq = event.seq
      item.endReason = event.data?.reason ?? null
      current = null
    }
  }
  const total = entries.length
  return {
    total,
    truncated: total > limit,
    items: entries.slice(-limit),
  }
}

function boundaryWindow(analysis, aroundSeq, limit = 60) {
  const all = analysis.boundaries ?? []
  const nearest = nearestStableBoundaries(analysis, aroundSeq)
  let start = 0
  if (all.length > limit) {
    let index = all.findIndex((boundary) => boundary.seq >= aroundSeq)
    if (index < 0) index = all.length
    start = Math.max(0, Math.min(all.length - limit, index - Math.floor(limit / 2)))
  }
  const items = all.slice(start, start + limit).map(boundarySummary)
  return {
    aroundSeq,
    current: boundarySummary(nearest.current),
    previous: boundarySummary(nearest.previous),
    next: boundarySummary(nearest.next),
    total: all.length,
    truncated: all.length > items.length,
    items,
  }
}

function summarizeCheckpoints(checkpoints) {
  const sorted = [...checkpoints].sort(compareCheckpointsDesc)
  return {
    total: sorted.length,
    ok: sorted.filter((cp) => !cp.corrupt && cp.state === 'ok' && cp.snapshotId).length,
    gap: sorted.filter((cp) => !cp.corrupt && cp.state === 'gap').length,
    corrupt: sorted.filter((cp) => cp.corrupt).length,
    recent: sorted.slice(0, 12).map(checkpointSummary),
  }
}

function checkpointsUsefulForCoverage(checkpoints) {
  return checkpoints.filter((cp) => !cp.corrupt && cp.state === 'ok' && cp.snapshotId)
}

export {
  ALREADY_BRANCHED_STATUSES,
  RESTORE_CANDIDATE_STATUSES,
  FILE_TOOL_HINTS,
  DRIFT_HINT,
  ARG_ERROR_HINT,
  faultPoint,
  CALL_RECORD_BASE_FIELDS,
  FS_ERRNO_CODES,
  OUTPUT_SCHEMA,
  logWarn,
  failure,
  toLosslessJson,
  toFailure,
  stringArg,
  integerArg,
  booleanArg,
  stringListArg,
  sumCounts,
  sessionIdOfLive,
  liveSessionOf,
  sessionContextOf,
  liveCursorOf,
  closeDisposable,
  normalizeSessionSnapshot,
  readSessionSnapshot,
  prefixDigestOf,
  headerSummaryFor,
  boundarySummary,
  checkpointSummary,
  planSummary,
  hasRetiredMarker,
  isRelevantToSession,
  readLineage,
  summarizeLineageNode,
  lineageForOutline,
  summarizeTurns,
  boundaryWindow,
  summarizeCheckpoints,
  checkpointsUsefulForCoverage,
}
