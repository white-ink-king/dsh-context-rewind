import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RewindStore } from './lib/store.js'
import { Snapshotter, isSubagentSession, sessionCwdOf } from './lib/snapshotter.js'
import { isReadOnlyTool, isPluginHistoryTool } from './lib/session-analysis.js'
import { recoverInterruptedTransactions } from './lib/restore.js'
import { registerContextRewindTools, reconcileBranchingPlans } from './lib/tools.js'
import { HandoffStore, registerHandoffRoutes } from './lib/handoff.js'
import { DEFAULT_KEY_ENV } from './lib/crypto.js'
import { errorMessage, resolveDshDataDir } from './lib/util.js'

export const name = 'context-rewind'
export const inject = ['tools', 'sessionQuery', 'sessionController', 'skills']

const pluginDir = path.dirname(fileURLToPath(import.meta.url))

function loadBundledSkill() {
  const skillFile = path.join(pluginDir, 'skills', 'context-rewind', 'SKILL.md')
  const raw = readFileSync(skillFile, 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!match) throw new Error(`missing frontmatter in ${skillFile}`)
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon > 0) meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  if (!meta.name || !meta.description) throw new Error(`missing name or description in ${skillFile}`)
  return {
    name: meta.name,
    description: meta.description,
    content: raw.slice(match[0].length).trimStart(),
    path: skillFile,
    source: 'bundled',
    provider: 'context-rewind',
    resourceBase: { kind: 'directory', path: path.dirname(skillFile) },
    invocation: { modelInvocable: true, userInvocable: true },
  }
}

const runtimes = new WeakMap()

/** Test/inspection helper: the runtime created by apply() for a plugin context. */
export function runtimeOf(ctx) {
  return runtimes.get(ctx) ?? null
}

const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_FILES = 200_000
const DEFAULT_MAX_EXTRACT_CHARS = 60_000

function logWarn(logger, message, error) {
  try {
    logger?.warn?.(`[context-rewind] ${message}${error ? `: ${errorMessage(error)}` : ''}`)
  } catch {
    // logging must never break a tool call or hook
  }
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function normalizeConfig(rawConfig, ctx) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const dataDir = resolveDshDataDir(raw)
  const excludeGlobs = Array.isArray(raw.excludeGlobs)
    ? [...new Set(raw.excludeGlobs.map((item) => String(item).trim()).filter(Boolean))]
    : []
  const keyEnv = typeof raw.keyEnv === 'string' && raw.keyEnv.trim().length > 0
    ? raw.keyEnv.trim()
    : DEFAULT_KEY_ENV
  return {
    dataDir,
    extraRoots: Array.isArray(raw.extraRoots)
      ? raw.extraRoots.map((item) => String(item)).filter(Boolean)
      : [],
    excludeGlobs,
    includeSensitive: raw.includeSensitive === true,
    scanCache: raw.scanCache !== false,
    keyEnv,
    maxFileBytes: positiveInt(raw.maxFileBytes, DEFAULT_MAX_FILE_BYTES),
    maxFiles: positiveInt(raw.maxFiles, DEFAULT_MAX_FILES),
    maxExtractChars: positiveInt(raw.maxExtractChars, DEFAULT_MAX_EXTRACT_CHARS),
    failurePolicy: raw.failurePolicy === 'gap' ? 'gap' : 'block',
    extraReadOnlyTools: Array.isArray(raw.extraReadOnlyTools)
      ? [...new Set(raw.extraReadOnlyTools.map((item) => String(item)).filter(Boolean))]
      : [],
    faultInjector: typeof raw.faultInjector === 'function' ? raw.faultInjector : null,
    logger: ctx?.logger ?? raw.logger ?? null,
  }
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' && id.length > 0 ? id : null
}

function pendingKeyOf(exec) {
  if (exec?.token !== undefined && exec?.token !== null) return exec.token
  if (typeof exec?.callId === 'string' && exec.callId.length > 0) return `call:${exec.callId}`
  return null
}

/**
 * Register the 4 context-rewind tools, lifecycle hooks and startup recovery.
 *
 * Tool-surface contract with the host:
 * - our own tools are skipped by the snapshot hooks (isPluginHistoryTool),
 * - read-only tools are skipped (DEFAULT_READ_ONLY_TOOLS + extraReadOnlyTools),
 * - mutating top-level calls get a pre-tool and a post-tool snapshot, with a
 *   coverage record anchored at the tool/call event seq so a later rewind can
 *   prove that the chosen checkpoint covers every mutating call it discards.
 */
export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig, ctx)
  const { dataDir, logger } = config
  const store = new RewindStore(dataDir, { keyEnv: config.keyEnv })
  await store.init()
  const snapshotter = new Snapshotter({ store, config, dataDir })
  const handoffs = new HandoffStore(dataDir)
  await handoffs.init()

  try {
    await recoverInterruptedTransactions({ store, config, logger })
  } catch (error) {
    logWarn(logger, 'startup transaction recovery failed', error)
  }
  try {
    await reconcileBranchingPlans({
      store,
      snapshotter,
      sessionQuery: ctx.sessionQuery,
      sessionController: ctx.sessionController,
      config,
      logger,
    })
  } catch (error) {
    logWarn(logger, 'startup branch reconciliation failed', error)
  }

  const pending = new Map()
  const runtime = {
    ctx,
    store,
    snapshotter,
    sessionQuery: ctx.sessionQuery,
    sessionController: ctx.sessionController,
    config,
    dataDir,
    logger,
    pending,
  }

  const register = () => {
    const registration = registerContextRewindTools(runtime)
    let disposeSkill = null
    try {
      if (ctx.skills && typeof ctx.skills.register === 'function') {
        disposeSkill = ctx.skills.register(loadBundledSkill())
      }
    } catch (error) {
      logWarn(logger, 'bundled skill registration failed', error)
    }
    return () => {
      try {
        disposeSkill?.()
      } catch (error) {
        logWarn(logger, 'skill disposal failed', error)
      }
      try {
        registration.dispose()
      } catch (error) {
        logWarn(logger, 'tool disposal failed', error)
      }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(register)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', register())
  } else {
    register()
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection'], (scope) => {
        if (typeof scope.effect === 'function') {
          scope.effect(() => registerHandoffRoutes(scope.connection, handoffs, logger))
        } else {
          registerHandoffRoutes(scope.connection, handoffs, logger)
        }
      })
    } catch (error) {
      logWarn(logger, 'handoff web routes could not be registered', error)
    }
  }

  async function writeSkipped(entry, reason) {
    if (!entry?.sessionId || !entry?.callId) return
    try {
      await store.saveCallRecord(entry.sessionId, {
        callId: entry.callId,
        name: entry.name,
        ok: false,
        skipped: true,
        reason,
        anchorSeq: Number.isInteger(entry.callSeq) ? entry.callSeq : null,
        extra: {
          callSeq: Number.isInteger(entry.callSeq) ? entry.callSeq : null,
          skippedAt: entry.skippedAt ?? 'pre-execute',
        },
      })
    } catch (error) {
      logWarn(logger, `could not record skipped call ${entry.callId}`, error)
    }
  }

  async function finalizeMutatingCall(entry, exec) {
    let snapshotResult
    try {
      snapshotResult = await snapshotter.takeSnapshot({
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        anchorSeq: entry.callSeq,
        coversThroughSeq: entry.callSeq,
        trigger: 'post-tool',
        reason: `after ${entry.name}`,
        useCache: true,
        failureMode: 'gap',
        signal: exec?.signal,
      })
      if (snapshotResult?.ok) {
        await store.saveCallRecord(entry.sessionId, {
          callId: entry.callId,
          name: entry.name,
          ok: true,
          skipped: false,
          snapshotId: snapshotResult.snapshot.id,
          checkpointId: snapshotResult.checkpoint.id,
          checkpointAnchorSeq: snapshotResult.checkpoint.anchorSeq ?? entry.callSeq,
          anchorSeq: entry.callSeq,
          extra: {
            callSeq: entry.callSeq,
            trigger: 'post-tool',
          },
        })
        return
      }
      await store.saveCallRecord(entry.sessionId, {
        callId: entry.callId,
        name: entry.name,
        ok: false,
        skipped: false,
        snapshotId: null,
        checkpointId: snapshotResult?.checkpoint?.id ?? null,
        checkpointAnchorSeq: snapshotResult?.checkpoint?.anchorSeq ?? null,
        anchorSeq: entry.callSeq,
        reason: errorMessage(snapshotResult?.error ?? new Error('post-tool snapshot unavailable')),
        extra: {
          callSeq: entry.callSeq,
          trigger: 'post-tool',
        },
      })
    } catch (error) {
      logWarn(logger, `post-tool snapshot failed for ${entry.name} (${entry.callId})`, error)
      try {
        await store.saveCallRecord(entry.sessionId, {
          callId: entry.callId,
          name: entry.name,
          ok: false,
          skipped: false,
          snapshotId: null,
          checkpointId: snapshotResult?.checkpoint?.id ?? null,
          checkpointAnchorSeq: snapshotResult?.checkpoint?.anchorSeq ?? null,
          anchorSeq: entry.callSeq,
          reason: errorMessage(error),
          extra: {
            callSeq: entry.callSeq,
            trigger: 'post-tool',
          },
        })
      } catch (saveError) {
        logWarn(logger, `could not record failed post-tool snapshot for ${entry.callId}`, saveError)
      }
    }
  }

  ctx.on('session/event', (session, event) => {
    try {
      snapshotter.observeEvent(session, event)
    } catch (error) {
      logWarn(logger, 'session event hook failed', error)
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.parent != null) return next()
    const session = exec?.agent?.session
    const sessionId = sessionIdOf(session)
    if (!sessionId || isSubagentSession(session)) return next()

    const toolName = typeof exec.name === 'string' && exec.name.length > 0 ? exec.name : 'unknown'
    const readOnlyTools = config.extraReadOnlyTools
    if (isReadOnlyTool(toolName, readOnlyTools) || isPluginHistoryTool(toolName)) return next()
    if (typeof exec.callId !== 'string' || exec.callId.length === 0) return next()

    let callSeq = Number.isInteger(session.seq) && session.seq >= 0 ? session.seq : null
    if (callSeq === null) {
      const cursor = snapshotter.getCursor(sessionId)
      if (Number.isInteger(cursor) && cursor >= 0) callSeq = cursor
    }
    const entry = {
      sessionId,
      callId: exec.callId,
      name: toolName,
      callSeq,
      cwd: sessionCwdOf(session),
      skippedAt: 'pre-execute',
    }

    let retired
    try {
      retired = await store.readRetired(sessionId)
    } catch (error) {
      retired = { corrupt: true, childSessionId: null, planId: null, error: errorMessage(error) }
    }
    if (retired) {
      await writeSkipped(entry, 'session retired by context-rewind; mutating tools are disabled in this session')
      return {
        kind: 'deny',
        reason: 'context-rewind: this session was retired when a rewind branch was created. Continue in the branch session instead of mutating the retired source session.',
        info: {
          name: 'ContextRewindRetired',
          code: 'SESSION_RETIRED',
          childSessionId: retired.childSessionId ?? null,
          planId: retired.planId ?? null,
        },
      }
    }

    if (callSeq === null) {
      await writeSkipped(entry, 'no session log cursor was available for a pre-tool snapshot')
      return {
        kind: 'deny',
        reason: 'context-rewind could not determine the current session log position, so this mutating tool was not started.',
        info: { name: 'ContextRewindSnapshotError', code: 'NO_SESSION_CURSOR' },
      }
    }

    try {
      const result = await snapshotter.takeSnapshot({
        sessionId,
        cwd: entry.cwd,
        anchorSeq: callSeq,
        coversThroughSeq: callSeq,
        trigger: 'pre-tool',
        reason: `before ${toolName}`,
        useCache: true,
        failureMode: 'throw',
        signal: exec.signal,
      })
      if (!result?.ok) {
        throw result?.error instanceof Error ? result.error : new Error('pre-tool snapshot did not return a snapshot')
      }
    } catch (error) {
      const message = errorMessage(error)
      if (config.failurePolicy === 'gap') {
        try {
          await snapshotter.saveGapCheckpoint({
            sessionId,
            anchorSeq: callSeq,
            coversThroughSeq: callSeq,
            trigger: 'pre-tool',
            reason: `before ${toolName}`,
            gapMessage: message,
            gapDetails: { code: error?.code ?? null },
          })
        } catch (gapError) {
          logWarn(logger, `could not record a pre-tool gap checkpoint for ${toolName}`, gapError)
        }
        pending.set(pendingKeyOf(exec), entry)
        return next()
      }
      await writeSkipped(entry, `pre-tool snapshot failed: ${message}`)
      return {
        kind: 'deny',
        reason: `context-rewind could not create a pre-tool snapshot at seq ${callSeq}: ${message}. The tool was not started. Fix the snapshot error, raise maxFileBytes/maxFiles, exclude trusted tools with extraReadOnlyTools, or set failurePolicy="gap".`,
        info: { name: 'ContextRewindSnapshotError', code: 'PRE_SNAPSHOT_FAILED' },
      }
    }

    const key = pendingKeyOf(exec)
    pending.set(key, entry)
    try {
      const decision = await next()
      if (decision?.kind === 'deny' || decision?.kind === 'cancel') {
        if (pending.get(key) === entry) pending.delete(key)
        await writeSkipped(entry, `pre-execute decision: ${decision.kind}${decision.reason ? ` (${decision.reason})` : ''}`)
      }
      return decision
    } catch (error) {
      if (pending.get(key) === entry) pending.delete(key)
      await writeSkipped(entry, `pre-execute pipeline failed before tool dispatch: ${errorMessage(error)}`)
      throw error
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    let decision
    let thrown = null
    try {
      decision = await next()
    } catch (error) {
      thrown = error
    }
    try {
      const key = pendingKeyOf(exec)
      const entry = key !== null ? pending.get(key) : null
      if (entry) {
        pending.delete(key)
        await finalizeMutatingCall(entry, exec)
      }
    } catch (error) {
      logWarn(logger, 'post-execute hook failed while recording a snapshot', error)
    }
    if (thrown) throw thrown
    return decision
  })

  // Async plugins must resolve to undefined: Cordis treats a returned object as
  // an effect value and rejects it with "Invalid effect". The runtime is kept
  // in a WeakMap for the bundled test harness only.
  runtimes.set(ctx, runtime)
}
