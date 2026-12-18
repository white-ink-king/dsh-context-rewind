
import { analyzeSession } from './session-analysis.js'

import { errorMessage } from './util.js'
import { storeError } from './store.js'
import { faultPoint, CALL_RECORD_BASE_FIELDS, logWarn, closeDisposable, readSessionSnapshot, prefixDigestOf } from './tool-shared.js'

// ---------------------------------------------------- startup reconciliation

/**
 * Finish or fail any plan that crashed while status was 'branching'. Plans
 * whose fork never returned a child id are failed; plans with a child id are
 * resumed through the same prefix verification and idempotent finalization
 * used by phase="branch".
 */
export async function reconcileBranchingPlans({ store, snapshotter, sessionQuery, sessionController, config = {}, logger = null }) {
  const plans = await store.listPlans()
  const results = []
  const runtime = createBranchResumer({ store, snapshotter, sessionQuery, sessionController, config, logger })
  for (const plan of plans) {
    if (!plan || typeof plan !== 'object' || plan.status !== 'branching') continue
    try {
      if (!plan.branch?.sessionId) {
        plan.status = 'branch_failed'
        plan.updatedAt = Date.now()
        plan.branch = { ...(plan.branch ?? {}), verified: false, error: 'process stopped before fork returned a child session id' }
        await store.savePlan(plan)
        results.push({ planId: plan.id, status: plan.status })
        continue
      }
      const result = await runtime.resume(plan)
      results.push({ planId: plan.id, status: result?.status ?? plan.status })
    } catch (error) {
      logWarn(logger, `could not reconcile branching plan ${plan.id}`, error)
      results.push({ planId: plan.id, status: 'branching', error: errorMessage(error) })
    }
  }
  return results
}

function createBranchResumer({ store, snapshotter, sessionQuery, sessionController, config, logger }) {
  return {
    async resume(plan) {
      const parentSnapshot = await readSessionSnapshot(sessionQuery, plan.sourceSessionId)
      const parentId = plan.sourceSessionId
      const childId = plan.branch.sessionId
      const observation = await sessionQuery.observeSession(childId, { projectionMode: 'none' })
      let inherited
      let cursor
      let events
      try {
        events = Array.isArray(observation?.events) ? [...observation.events] : []
        inherited = Number.isInteger(observation?.inheritedEventCount) ? observation.inheritedEventCount : 0
        const digest = prefixDigestOf(events, plan.forkAtSeq)
        if (inherited !== plan.forkAtSeq + 1 || digest !== plan.prefixDigest) {
          plan.status = 'branch_failed'
          plan.updatedAt = Date.now()
          plan.branch = {
            ...(plan.branch ?? {}),
            verified: false,
            error: 'child prefix verification failed during startup reconciliation',
            expectedInheritedEventCount: plan.forkAtSeq + 1,
            actualInheritedEventCount: inherited,
            expectedPrefixDigest: plan.prefixDigest,
            actualPrefixDigest: digest,
          }
          await store.savePlan(plan)
          return { ok: false, status: 'branch_failed' }
        }
        cursor = Number.isInteger(observation?.cursor) ? observation.cursor : (Number.isInteger(events.at(-1)?.seq) ? events.at(-1).seq : plan.forkAtSeq)
      } finally {
        await closeDisposable(observation)
      }
      await faultPoint(config, 'branch:reconcile:after-verify', { planId: plan.id, childId })

      const warnings = []
      const existingBranch = plan.branch ?? {}
      let branchRootSnapshot = null
      if (existingBranch.branchRootSnapshotId) {
        try {
          const existing = await store.readSnapshot(existingBranch.branchRootSnapshotId)
          if (existing?.sessionId === childId) branchRootSnapshot = existing
        } catch (error) {
          warnings.push(`could not reuse branch-root snapshot: ${errorMessage(error)}`)
        }
      }
      let branchRootCheckpointId = existingBranch.branchRootCheckpointId ?? null
      if (!branchRootSnapshot) {
        const result = await snapshotter.takeSnapshot({
          sessionId: childId,
          cwd: plan.sourceSessionHeader?.cwd,
          anchorSeq: cursor,
          coversThroughSeq: cursor,
          trigger: 'branch-root',
          reason: `branch root for plan ${plan.id}`,
          useCache: false,
          failureMode: 'gap',
        })
        if (result?.ok) {
          branchRootSnapshot = result.snapshot
          branchRootCheckpointId = result.checkpoint?.id ?? branchRootCheckpointId
        } else {
          warnings.push(`branch-root snapshot failed: ${errorMessage(result?.error ?? 'snapshot unavailable')}`)
        }
      }

      let clonedCheckpoints = 0
      for (const cp of await store.listCheckpoints(parentId)) {
        if (cp.corrupt || (cp.anchorSeq ?? -1) > plan.forkAtSeq) continue
        try {
          const restored = await store.readCheckpoint(parentId, cp.id)
          await store.saveCheckpoint({
            id: restored.id,
            sessionId: childId,
            snapshotId: restored.snapshotId ?? null,
            anchorSeq: restored.anchorSeq,
            coversThroughSeq: restored.coversThroughSeq,
            trigger: restored.trigger,
            reason: restored.reason ?? '',
            createdAt: restored.createdAt,
            state: restored.state,
            gap: restored.gap ?? null,
            stats: restored.stats ?? null,
            gaps: restored.gaps ?? null,
            extra: restored.extra ?? null,
          })
          clonedCheckpoints += 1
        } catch (error) {
          warnings.push(`could not clone checkpoint ${cp.id}: ${errorMessage(error)}`)
        }
      }

      let clonedCallRecords = 0
      try {
        const parentAnalysis = analyzeSession(parentSnapshot.events, {})
        const inheritedCallIds = new Set(
          parentAnalysis.calls
            .filter((call) => call.resultSeq != null && call.resultSeq <= plan.forkAtSeq)
            .map((call) => call.callId),
        )
        for (const record of await store.listCallRecords(parentId)) {
          if (!inheritedCallIds.has(record.callId)) continue
          const extra = {}
          for (const [key, value] of Object.entries(record)) {
            if (!CALL_RECORD_BASE_FIELDS.has(key)) extra[key] = value
          }
          try {
            await store.saveCallRecord(childId, {
              callId: record.callId,
              name: record.name,
              ok: record.ok,
              skipped: record.skipped === true,
              reason: record.reason ?? null,
              snapshotId: record.snapshotId ?? null,
              checkpointId: record.checkpointId ?? null,
              checkpointAnchorSeq: record.checkpointAnchorSeq ?? null,
              anchorSeq: record.anchorSeq ?? null,
              recordedAt: record.recordedAt,
              extra,
            })
            clonedCallRecords += 1
          } catch (error) {
            warnings.push(`could not clone call record ${record.callId}: ${errorMessage(error)}`)
          }
        }
      } catch (error) {
        warnings.push(`could not clone call records: ${errorMessage(error)}`)
      }
      await faultPoint(config, 'branch:reconcile:after-clone', { planId: plan.id, childId })

      const bindings = await store.readBindings()
      const existingEdge = (bindings.edges ?? []).find((edge) => edge?.childSessionId === childId)
      if (existingEdge && (existingEdge.parentSessionId !== parentId || (existingEdge.planId && existingEdge.planId !== plan.id))) {
        throw storeError('BRANCH_CONFLICT', `Branch session ${childId} is already bound to another parent or plan.`, { planId: plan.id })
      }
      if (!existingEdge) {
        await store.addBinding({
          parentSessionId: parentId,
          childSessionId: childId,
          cutSeq: plan.forkAtSeq,
          planId: plan.id,
          createdAt: plan.branch?.createdAt ?? Date.now(),
          reason: 'context-rewind-branch',
          branchRootSnapshotId: branchRootSnapshot?.id ?? null,
        })
      }
      await faultPoint(config, 'branch:reconcile:after-bindings', { planId: plan.id, childId })
      const retired = await store.readRetired(parentId)
      if (retired && (retired.corrupt || retired.childSessionId !== childId || (retired.planId && retired.planId !== plan.id))) {
        throw storeError('BRANCH_CONFLICT', 'The parent session was already retired by a different branch.', { planId: plan.id })
      }
      if (!retired) {
        await store.writeRetired(parentId, {
          childSessionId: childId,
          planId: plan.id,
          cutSeq: plan.forkAtSeq,
          reason: 'rewind-branch-created',
        })
      }
      await faultPoint(config, 'branch:reconcile:after-retire', { planId: plan.id, childId })

      plan.branch = {
        ...(plan.branch ?? {}),
        sessionId: childId,
        cutSeq: plan.forkAtSeq,
        cursor,
        inheritedEventCount: inherited,
        verified: true,
        verifiedAt: Date.now(),
        branchRootCheckpointId: branchRootCheckpointId ?? null,
        branchRootSnapshotId: branchRootSnapshot?.id ?? null,
        warnings: [...(plan.branch?.warnings ?? []), ...warnings].slice(0, 50),
        cloned: { checkpoints: clonedCheckpoints, callRecords: clonedCallRecords },
        bindingAdded: true,
        parentRetired: true,
      }
      plan.status = plan.restoreFiles === false ? 'committed' : 'branched'
      plan.filesRestore = plan.restoreFiles === false ? 'skipped' : 'pending'
      plan.updatedAt = Date.now()
      await faultPoint(config, 'branch:reconcile:before-save', { planId: plan.id, childId })
      await store.savePlan(plan)
      await faultPoint(config, 'branch:reconcile:after-save', { planId: plan.id, childId })
      return { ok: true, status: plan.status }
    },
  }
}

// Re-exported for tests of the startup path without going through Cordis.
export { createBranchResumer }
