import path from 'node:path'
import { scanWorkspace, normalizeRoots } from './scan.js'
import { isPluginHistoryTool, isReadOnlyTool } from './session-analysis.js'
import { errorMessage } from './util.js'
import { storeError } from './store.js'
import { createExclusionSpec } from './exclude.js'
import { PersistentScanCache } from './scan-cache.js'
import { withStoreLock } from './lock.js'

export const AUTO_TRIGGER_TYPES = new Set(['turn/start', 'step/end', 'turn/end'])

export function isSubagentSession(session) {
  const header = session?.header ?? {}
  if (header.origin === 'subagent') return true
  if ((header.delegationDepth ?? 0) > 0) return true
  return false
}

export function sessionCwdOf(session) {
  return session?.header?.cwd || session?.cwd || process.cwd()
}

export function sessionHeaderSummary(session) {
  const header = session?.header ?? {}
  return {
    id: session?.id ?? header.id ?? null,
    cwd: header.cwd ?? null,
    origin: header.origin ?? null,
    delegationDepth: header.delegationDepth ?? 0,
    parentSession: header.parentSession ?? null,
    isSeeded: header.isSeeded ?? null,
  }
}

/**
 * Owns automatic checkpoint scheduling and snapshot creation. Scans are
 * serialized per session; unrelated sessions can snapshot concurrently.
 */
export class Snapshotter {
  constructor({ store, config = {}, dataDir }) {
    this.store = store
    this.config = config
    this.dataDir = dataDir
    this.persistentCache = config.scanCache !== false
    this.cache = this.persistentCache
      ? new PersistentScanCache(path.join(dataDir, 'scan-cache.json'))
      : new Map()
    this.cacheLoad = null
    this.reuseBySession = new Map()
    this.cursorBySession = new Map()
    this.seenSessions = new Set()
    this.sessionChains = new Map()
    this.pending = new Set()
    this.logger = config.logger ?? null
  }

  log(message, ...args) {
    if (this.logger?.warn) this.logger.warn(`[context-rewind] ${message}`, ...args)
  }

  getCursor(sessionId) {
    return this.cursorBySession.get(sessionId) ?? -1
  }

  noteCursor(sessionId, seq) {
    if (!Number.isFinite(seq)) return
    const current = this.getCursor(sessionId)
    if (seq > current) this.cursorBySession.set(sessionId, seq)
  }

  clearCache() {
    this.cache.clear()
  }

  async ensureCacheLoaded() {
    if (typeof this.cache.load !== 'function') return
    if (!this.cacheLoad) this.cacheLoad = this.cache.load().catch((error) => { this.log(`scan cache load failed: ${errorMessage(error)}`) })
    await this.cacheLoad
  }

  async flushCache() {
    if (typeof this.cache.flush !== 'function') return
    try {
      await this.cache.flush()
    } catch (error) {
      this.log(`scan cache flush failed: ${errorMessage(error)}`)
    }
  }

  /** Exclusion settings are applied both while scanning and when planning. */
  async exclusionSpecForRoots(roots) {
    return createExclusionSpec({
      roots: roots.map((root) => root.path ?? root),
      excludeGlobs: this.config.excludeGlobs ?? [],
      includeSensitive: this.config.includeSensitive === true,
    })
  }

  enqueue(sessionId, task) {
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    this.sessionChains.set(sessionId, next)
    next.finally(() => {
      if (this.sessionChains.get(sessionId) === next) this.sessionChains.delete(sessionId)
    }).catch(() => {})
    return next
  }

  track(promise) {
    this.pending.add(promise)
    promise.finally(() => this.pending.delete(promise)).catch(() => {})
    return promise
  }

  async flushSession(sessionId) {
    while (true) {
      const current = this.sessionChains.get(sessionId)
      if (!current) return
      await current.catch(() => {})
      if (this.sessionChains.get(sessionId) === current) return
    }
  }

  async flushAll() {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending])
    }
    // Also wait for chains that were not tracked (e.g. awaited pre-tool scans).
    while (this.sessionChains.size > 0) {
      await Promise.allSettled([...this.sessionChains.values()])
    }
  }

  async rootsForCwd(cwd) {
    return normalizeRoots(cwd, this.config.extraRoots ?? [], this.dataDir)
  }

  /** Persist an explicit gap checkpoint (metadata only, no snapshotId). */
  async saveGapCheckpoint({ sessionId, anchorSeq, coversThroughSeq, trigger, reason, gapMessage, gapDetails }) {
    return this.store.saveCheckpoint({
      sessionId,
      snapshotId: null,
      anchorSeq,
      coversThroughSeq: coversThroughSeq ?? anchorSeq,
      trigger,
      reason,
      state: 'gap',
      gap: {
        message: gapMessage || 'snapshot unavailable',
        ...(gapDetails ? { details: gapDetails } : {}),
      },
    })
  }

  /**
   * Find an existing snapshot belonging to this session with identical
   * workspace content. A session never reuses another session's snapshot id.
   */
  async findReusableSnapshot(sessionId, treeDigest) {
    const tried = new Set()
    const cached = this.reuseBySession.get(sessionId)
    if (cached?.treeDigest === treeDigest && cached.snapshotId) {
      tried.add(cached.snapshotId)
      try {
        const snapshot = await this.store.readSnapshot(cached.snapshotId)
        if (snapshot?.sessionId === sessionId && snapshot.workspace?.treeDigest === treeDigest) return snapshot
      } catch {
        // fall through to checkpoint lookup
      }
    }
    let checkpoints
    try {
      checkpoints = await this.store.listCheckpointIndex(sessionId)
    } catch {
      return null
    }
    let examined = 0
    for (const cp of checkpoints) {
      if (examined >= 8) break
      if (cp.corrupt || cp.state !== 'ok' || !cp.snapshotId || tried.has(cp.snapshotId)) continue
      if (cp.treeDigest && cp.treeDigest !== treeDigest) continue
      tried.add(cp.snapshotId)
      examined += 1
      try {
        const snapshot = await this.store.readSnapshot(cp.snapshotId)
        if (snapshot?.sessionId === sessionId && snapshot.workspace?.treeDigest === treeDigest) return snapshot
      } catch {
        // ignore unreadable historical snapshots
      }
    }
    return null
  }

  /**
   * Take a snapshot under the store-wide lock. This keeps GC/encryption from
   * deleting or rewriting blobs while a scan is archiving them and before the
   * snapshot/checkpoint that makes them reachable is written.
   */
  takeSnapshot(options) {
    return withStoreLock(this.dataDir, () => this.takeSnapshotUnlocked(options), {
      timeoutMs: 5 * 60 * 1000,
    })
  }

  /**
   * Take a snapshot and record its checkpoint. `failureMode`:
   *  - 'throw': callers decide (pre-tool hook)
   *  - 'gap': record a visible gap checkpoint (automatic triggers)
   */
  async takeSnapshotUnlocked({
    sessionId,
    cwd,
    anchorSeq,
    coversThroughSeq = anchorSeq,
    trigger,
    reason = '',
    useCache = true,
    failureMode = 'gap',
    signal,
  }) {
    if (!sessionId) throw new Error('takeSnapshot requires sessionId')
    if (!cwd) throw new Error('takeSnapshot requires cwd')
    let roots
    try {
      await this.ensureCacheLoaded()
      roots = await this.rootsForCwd(cwd)
      if (roots.length === 0) throw new Error('no workspace roots resolved (cwd is inside the plugin data directory?)')
      const exclusion = await this.exclusionSpecForRoots(roots)
      const workspace = await scanWorkspace(roots, {
        store: this.store,
        dataDir: this.dataDir,
        maxFileBytes: this.config.maxFileBytes ?? 32 * 1024 * 1024,
        maxFiles: this.config.maxFiles ?? 200_000,
        useCache,
        cache: this.cache,
        signal,
        exclusion,
      })
      const reusable = await this.findReusableSnapshot(sessionId, workspace.treeDigest)
      let snapshot
      let reused = false
      if (reusable) {
        snapshot = reusable
        reused = true
      } else {
        snapshot = await this.store.saveSnapshot({
          sessionId,
          anchorSeq,
          coversThroughSeq,
          trigger,
          reason,
          workspace,
        })
      }
      const checkpoint = await this.store.saveCheckpoint({
        sessionId,
        snapshotId: snapshot.id,
        anchorSeq,
        coversThroughSeq,
        trigger,
        reason,
        state: 'ok',
        stats: workspace.stats,
        gaps: workspace.gaps,
        extra: {
          roots: roots,
          treeDigest: workspace.treeDigest,
          ...(workspace.coverage?.exclusion ? { exclusion: workspace.coverage.exclusion } : {}),
          ...(reused ? { reusedSnapshot: true } : {}),
        },
      })
      this.reuseBySession.set(sessionId, { treeDigest: workspace.treeDigest, snapshotId: snapshot.id })
      await this.flushCache()
      return { ok: true, snapshot, checkpoint, workspace, reused }
    } catch (error) {
      const message = errorMessage(error)
      if (failureMode === 'throw') {
        await this.flushCache()
        throw error
      }
      let checkpoint = null
      try {
        checkpoint = await this.saveGapCheckpoint({
          sessionId,
          anchorSeq,
          coversThroughSeq,
          trigger,
          reason,
          gapMessage: message,
          gapDetails: { code: error?.code ?? null },
        })
      } catch (gapError) {
        this.log(`could not record gap checkpoint for ${sessionId}: ${errorMessage(gapError)}`)
      }
      this.log(`snapshot failed for ${sessionId} at seq ${anchorSeq}: ${message}`)
      await this.flushCache()
      return { ok: false, gap: true, error, checkpoint }
    }
  }

  /**
   * Serialize and execute a snapshot request. Returns the result of
   * takeSnapshot (or the error from a throwing scan via rejected promise).
   */
  snapshotNow(options) {
    const { sessionId } = options
    return this.enqueue(sessionId, () => this.takeSnapshot(options))
  }

  /**
   * Called from the synchronous session/event hook. Never throws; automatic
   * failures become gap checkpoints and are logged.
   */
  observeEvent(session, event) {
    try {
      if (!session?.id || !event || typeof event.seq !== 'number') return
      if (isSubagentSession(session)) return
      const sessionId = session.id
      this.noteCursor(sessionId, event.seq)
      const first = !this.seenSessions.has(sessionId)
      this.seenSessions.add(sessionId)
      const triggers = []
      if (first) triggers.push('first-observe')
      if (AUTO_TRIGGER_TYPES.has(event.type)) triggers.push(event.type)
      if (triggers.length === 0) return
      const trigger = triggers.join('+')
      const promise = this.snapshotNow({
        sessionId,
        cwd: sessionCwdOf(session),
        anchorSeq: event.seq,
        coversThroughSeq: event.seq,
        trigger,
        reason: `automatic checkpoint at ${event.type}`,
        useCache: true,
        failureMode: 'gap',
      })
      this.track(promise)
      promise.catch((error) => {
        this.log(`automatic checkpoint failed for ${sessionId}: ${errorMessage(error)}`)
      })
    } catch (error) {
      this.log(`observeEvent failed: ${errorMessage(error)}`)
    }
  }
}

/**
 * At the same anchor seq a post-tool or restore snapshot observes more of the
 * workspace than a pre-tool capture; prefer it when several are available.
 */
export function triggerPriority(trigger) {
  const value = String(trigger ?? '')
  if (value === 'post-tool') return 60
  if (value === 'restore-applied' || value === 'branch-root') return 55
  if (value.includes('first-observe') || value.includes('turn/') || value.includes('step/')) return 40
  if (value === 'pre-tool') return 30
  if (value === 'pre-restore-safety') return 20
  if (value.includes('gap')) return 10
  return 0
}

/** Choose the latest successful checkpoint appropriate for a rewind target. */
export async function selectTargetCheckpoint({ store, sessionId, targetSeq, boundary, checkpointId = null }) {
  const checkpoints = await store.listCheckpointIndex(sessionId)
  if (checkpointId) {
    let selected = checkpoints.find((entry) => entry.id === checkpointId)
    if (!selected) {
      try {
        selected = await store.readCheckpoint(sessionId, checkpointId)
      } catch (error) {
        if (error?.code === 'CHECKPOINT_MISSING') {
          throw storeError('CHECKPOINT_NOT_FOUND', `checkpoint not found: ${checkpointId}`)
        }
        throw error
      }
    }
    if (selected.state !== 'ok' || !selected.snapshotId) {
      throw storeError('CHECKPOINT_GAP', `checkpoint ${checkpointId} has no snapshot (gap entry) and cannot be restored`)
    }
    const snapshot = await store.readSnapshot(selected.snapshotId)
    return {
      checkpoint: selected,
      snapshot,
      targetSnapshotId: selected.snapshotId,
      targetCheckpointId: selected.id,
      targetCheckpointAnchorSeq: selected.anchorSeq,
    }
  }
  const limitMode = boundary?.kind === 'before-user'
  const candidates = checkpoints.filter((entry) => entry.state === 'ok' && entry.snapshotId && (
    limitMode ? entry.anchorSeq < targetSeq : entry.anchorSeq <= targetSeq
  ))
  candidates.sort((a, b) => {
    if (a.anchorSeq !== b.anchorSeq) return b.anchorSeq - a.anchorSeq
    const rankDiff = triggerPriority(b.trigger) - triggerPriority(a.trigger)
    if (rankDiff !== 0) return rankDiff
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
    return String(a.id) < String(b.id) ? 1 : -1
  })
  if (candidates.length === 0) {
    throw storeError(
      'NO_CHECKPOINT_FOR_BOUNDARY',
      limitMode
        ? `No successful checkpoint exists before seq ${targetSeq} (needed for rewinding to just before a user message).`
        : `No successful checkpoint exists at or before seq ${targetSeq}.`,
      { targetSeq, boundaryKind: boundary?.kind ?? null, mode: limitMode ? 'anchorSeq < targetSeq' : 'anchorSeq <= targetSeq' },
    )
  }
  const checkpoint = candidates[0]
  const snapshot = await store.readSnapshot(checkpoint.snapshotId)
  return {
    checkpoint,
    snapshot,
    targetSnapshotId: checkpoint.snapshotId,
    targetCheckpointId: checkpoint.id,
    targetCheckpointAnchorSeq: checkpoint.anchorSeq,
  }
}

/**
 * Verify that a chosen snapshot is an adequate recovery point: every mutating
 * tool call whose result happened after the snapshot's captured position and
 * at or before `limit` must be represented by a successful coverage record that
 * points at this snapshot. Later successful snapshots (higher anchor) cover
 * earlier gaps; missing post-tool snapshots do not.
 */
export async function validateCheckpointCoverage({
  store,
  sessionId,
  analysis,
  checkpoint,
  snapshotId,
  limit,
  readOnlyTools = [],
}) {
  const threshold = Math.max(checkpoint.anchorSeq ?? -1, checkpoint.coversThroughSeq ?? -1)
  const callRecords = await store.listCallRecords(sessionId)
  const recordsByCallId = new Map(callRecords.map((record) => [record.callId, record]))
  const relevant = analysis.calls.filter((call) => (
    call.resultSeq != null
    && call.resultSeq > threshold
    && call.resultSeq <= limit
    && !isReadOnlyTool(call.name, readOnlyTools)
    && !isPluginHistoryTool(call.name)
  ))
  const uncovered = []
  for (const call of relevant) {
    const record = recordsByCallId.get(call.callId)
    if (record?.skipped === true) continue // our own pre-execute denial: no execution happened
    const covered = Boolean(record && record.ok === true && record.snapshotId === snapshotId)
    if (!covered) {
      uncovered.push({
        callId: call.callId,
        name: call.name,
        callSeq: call.callSeq,
        resultSeq: call.resultSeq,
        record: record ? { ok: record.ok, snapshotId: record.snapshotId ?? null, skipped: record.skipped ?? false } : null,
      })
    }
  }
  if (uncovered.length > 0) {
    const preview = uncovered.slice(0, 12).map((call) => `${call.name}@${call.callSeq}→result ${call.resultSeq}`).join(', ')
    throw storeError(
      'CHECKPOINT_GAP',
      `The latest usable snapshot at or before the boundary does not cover ${uncovered.length} mutating tool call(s) after it: ${preview}${uncovered.length > 12 ? ', …' : ''}. Wait for snapshots to finish, choose a later boundary, or branch without restoring files.`,
      { checkpointId: checkpoint.id, targetSnapshotId: snapshotId, threshold, limit, uncovered: uncovered.slice(0, 50), uncoveredCount: uncovered.length },
    )
  }
  return { ok: true, checkedThroughSeq: limit, threshold, relevantCalls: relevant.length }
}

/**
 * Locate a checkpoint associated with a specific call. Returns null when none.
 * Used by post-hook coverage recording and tests.
 */
export async function findLatestCheckpointForCall(store, sessionId, callId) {
  const records = await store.listCallRecords(sessionId)
  const record = records.find((item) => item.callId === callId)
  if (!record || !record.checkpointId) return null
  try {
    const checkpoint = await store.readCheckpoint(sessionId, record.checkpointId)
    return checkpoint.id === record.checkpointId ? checkpoint : null
  } catch (error) {
    if (error?.code === 'CHECKPOINT_MISSING' || error?.code === 'STORE_CORRUPT') return null
    throw error
  }
}
