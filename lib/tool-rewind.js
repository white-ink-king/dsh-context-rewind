import { TOOL_NAMES } from './tool-shared.js'
import { scanWorkspace, compareTrees, listEntryPaths, treeDigestOf } from './scan.js'
import { createExclusionSpec, compileExclusionSpec, filterWorkspaceByExclusions, exclusionSpecSummary } from './exclude.js'
import { analyzeSession, nearestStableBoundaries, validateTargetSeq, isReadOnlyTool, isPluginHistoryTool } from './session-analysis.js'
import { selectTargetCheckpoint, validateCheckpointCoverage, sessionCwdOf } from './snapshotter.js'
import { executeRestore } from './restore.js'
import { withRootLocks } from './lock.js'
import { HandoffStore } from './handoff.js'
import { errorMessage, newId } from './util.js'
import { compareCheckpointsDesc, storeError } from './store.js'
import { ALREADY_BRANCHED_STATUSES, RESTORE_CANDIDATE_STATUSES, FILE_TOOL_HINTS, DRIFT_HINT, ARG_ERROR_HINT, faultPoint, CALL_RECORD_BASE_FIELDS, logWarn, failure, toFailure, stringArg, integerArg, booleanArg, sumCounts, sessionContextOf, liveCursorOf, closeDisposable, normalizeSessionSnapshot, readSessionSnapshot, prefixDigestOf, headerSummaryFor, boundarySummary, hasRetiredMarker, readLineage, checkpointsUsefulForCoverage } from './tool-shared.js'

export function createRewindHandlers(runtime) {
  const {
    store, snapshotter, sessionQuery, sessionController, config, dataDir, logger,
    branchLock, restoreLock,
  } = runtime
  const handoffs = new HandoffStore(dataDir)

  async function rememberHandoff(sourceSessionId, result) {
    const childSessionId = result?.branch?.sessionId ?? result?.branchSessionId ?? null
    if (!sourceSessionId || !childSessionId) return null
    try {
      return await handoffs.set({
        sourceSessionId,
        childSessionId,
        planId: result.planId ?? null,
      })
    } catch (error) {
      logWarn(logger, 'could not publish the branch-switch handoff', error)
      return null
    }
  }

  function matcherFor(spec) {
    return spec ? compileExclusionSpec(spec) : null
  }

  /** Filter a stored tree through the frozen plan rules and recompute its digest. */
  function effectiveWorkspace(workspace, matcher) {
    if (!matcher) return workspace
    const { workspace: filtered } = filterWorkspaceByExclusions(workspace, matcher)
    return { ...filtered, treeDigest: treeDigestOf(filtered) }
  }

  async function currentExclusionSpec(roots, includeSensitive = config.includeSensitive === true) {
    return createExclusionSpec({
      roots,
      excludeGlobs: config.excludeGlobs ?? [],
      includeSensitive,
    })
  }

  function scanOptionsWithExclusion(spec, extra = {}) {
    return {
      store,
      dataDir,
      maxFileBytes: config.maxFileBytes,
      maxFiles: config.maxFiles,
      useCache: false,
      exclusion: matcherFor(spec),
      ...extra,
    }
  }

  // ------------------------------------------------------------- prepare

  async function handlePrepare(args, exec) {
    const { session: liveSession, sessionId } = sessionContextOf(exec)
    const targetSeq = integerArg(args.target_seq, 'target_seq', { min: 0 })
    const restoreFiles = booleanArg(args.restore_files, 'restore_files', true)
    const checkpointId = stringArg(args.checkpoint_id, 'checkpoint_id')
    const overwriteDrift = booleanArg(args.overwrite_drift, 'overwrite_drift', false)
    const requestedIncludeSensitive = booleanArg(args.include_sensitive, 'include_sensitive', config.includeSensitive === true)
    let includeSensitive = requestedIncludeSensitive
    let sensitiveNotCaptured = false
    const note = stringArg(args.note, 'note') ?? ''
    if (note.length > 4000) throw storeError('INVALID_ARGUMENT', 'note must be at most 4000 characters', { argument: 'note' }, ARG_ERROR_HINT)

    const retired = await store.readRetired(sessionId)
    if (hasRetiredMarker(retired)) {
      return failure(
        'SESSION_RETIRED',
        'This session was retired by an earlier rewind branch and cannot prepare a new rewind.',
        { sessionId, childSessionId: retired?.childSessionId ?? null, planId: retired?.planId ?? null },
        'Run context_rewind_prepare in the current branch session (the retired marker points to it).',
      )
    }

    const parentSnapshot = await readSessionSnapshot(sessionQuery, sessionId)
    const events = parentSnapshot.events
    if (!validateTargetSeq(events, targetSeq)) {
      return failure(
        'SEQ_NOT_FOUND',
        `Event seq ${targetSeq} does not exist in session ${sessionId}.`,
        { sessionId, targetSeq, lastSeq: events.at(-1)?.seq ?? null },
        'Call context_history_outline to list valid event seq values.',
      )
    }

    const existingCheckpoints = await store.listCheckpoints(sessionId)
    const existingUseful = checkpointsUsefulForCoverage(existingCheckpoints)
    const analysis = analyzeSession(events, {
      checkpointAnchors: new Set(existingUseful.map((cp) => cp.anchorSeq)),
    })
    const targetEvent = analysis.events.find((event) => event.seq === targetSeq)
    const boundary = analysis.boundaryBySeq.get(targetSeq)
    if (!boundary || boundary.stable !== true) {
      const near = nearestStableBoundaries(analysis, targetSeq)
      return failure(
        'UNSTABLE_BOUNDARY',
        `Seq ${targetSeq} is not a stable rewind boundary (it may be mid-turn, mid-tool-call, or not a supported boundary event type).`,
        {
          targetSeq,
          targetEvent: targetEvent ? { seq: targetEvent.seq, type: targetEvent.type } : null,
          pendingToolCalls: analysis.pendingCalls.length,
          nearestStableBoundaries: {
            previous: boundarySummary(near.previous),
            next: boundarySummary(near.next),
          },
        },
        'Only stable boundaries can be used as target_seq. Use context_history_outline and pick a boundary seq from boundaries.items.',
      )
    }

    const forkAtSeq = boundary.kind === 'before-user' ? targetSeq - 1 : targetSeq
    const lastSeq = analysis.lastSeq
    const prefixEvents = analysis.events.filter((event) => event.seq <= forkAtSeq)
    if (forkAtSeq < 0 || prefixEvents.length === 0) {
      return failure(
        'EMPTY_PREFIX_UNSUPPORTED',
        'This boundary leaves no parent events to keep; a branch must retain at least one event.',
        { targetSeq, forkAtSeq, boundary: boundarySummary(boundary) },
        'Choose a later stable boundary.',
      )
    }
    if (!analysis.events.some((event) => event.seq === forkAtSeq)) {
      return failure(
        'FORK_POINT_NOT_FOUND',
        `Retained boundary seq ${forkAtSeq} is not present in the session log.`,
        { targetSeq, forkAtSeq },
        'Choose a later stable boundary.',
      )
    }
    const prefixDigest = prefixDigestOf(analysis.events, forkAtSeq)

    const discardedEvents = analysis.events.filter((event) => event.seq > forkAtSeq)
    const typeCounts = {}
    for (const event of discardedEvents) {
      const type = String(event.type ?? 'unknown')
      typeCounts[type] = (typeCounts[type] ?? 0) + 1
    }
    const readOnlyTools = Array.isArray(config.extraReadOnlyTools) ? config.extraReadOnlyTools : []
    const relevantDiscardedCalls = analysis.calls
      .filter((call) => {
        const inDiscard = call.resultSeq != null ? call.resultSeq > forkAtSeq : call.callSeq > forkAtSeq
        if (!inDiscard) return false
        if (isReadOnlyTool(call.name, readOnlyTools) || isPluginHistoryTool(call.name)) return false
        return true
      })
    const discardedCallSummary = relevantDiscardedCalls.slice(0, 100).map((call) => ({
      callId: call.callId,
      name: call.name,
      callSeq: call.callSeq,
      resultSeq: call.resultSeq ?? null,
      status: call.resultSeq != null ? 'completed' : 'pending',
    }))
    const externalSideEffects = [...new Set(relevantDiscardedCalls.map((call) => call.name))]

    const lineage = await readLineage(store, sessionId, sessionId)
    const now = Date.now()
    const plan = {
      schemaVersion: 1,
      kind: 'rewind-plan',
      id: newId('plan'),
      status: 'prepared',
      createdAt: now,
      updatedAt: now,
      sourceSessionId: sessionId,
      sourceSessionHeader: {
        ...headerSummaryFor(parentSnapshot, sessionId),
        cwd: parentSnapshot.header.cwd ?? sessionCwdOf(liveSession),
      },
      boundary: {
        seq: boundary.seq,
        kind: boundary.kind,
        label: boundary.label,
      },
      targetSeq,
      forkAtSeq,
      retainedThroughSeq: forkAtSeq,
      lastSeq,
      discarded: {
        fromSeq: forkAtSeq + 1,
        toSeq: lastSeq,
        eventCount: discardedEvents.length,
        typeCounts,
        nonReadOnlyCalls: discardedCallSummary,
        nonReadOnlyCallsTotal: relevantDiscardedCalls.length,
        truncated: relevantDiscardedCalls.length > discardedCallSummary.length,
      },
      prefixDigest,
      checkpoint: null,
      restoreFiles,
      roots: [],
      workspace: null,
      coverage: { required: false, skippedReason: 'restore_files=false' },
      diffPreview: null,
      drift: null,
      overwriteDrift,
      note,
      lineage: {
        rootSessionId: lineage.rootSessionId,
        currentSessionId: sessionId,
        nodes: lineage.allNodeIds,
      },
      branch: null,
      restore: null,
      filesRestore: restoreFiles ? 'pending' : 'skipped',
    }

    let coverageResult
    if (restoreFiles) {
      let selection
      try {
        selection = await selectTargetCheckpoint({
          store,
          sessionId,
          targetSeq,
          boundary,
          checkpointId: checkpointId ?? null,
        })
      } catch (error) {
        const result = toFailure(error)
        if (result.error.code === 'CHECKPOINT_GAP' || result.error.code === 'NO_CHECKPOINT_FOR_BOUNDARY') {
          result.error.hint = FILE_TOOL_HINTS
        }
        return result
      }
      if ((selection.checkpoint.anchorSeq ?? -1) > forkAtSeq) {
        return failure(
          'CHECKPOINT_AFTER_BOUNDARY',
          `Checkpoint ${selection.checkpoint.id} is anchored at seq ${selection.checkpoint.anchorSeq}, which is after the retained boundary seq ${forkAtSeq}.`,
          { checkpointId: selection.checkpoint.id, anchorSeq: selection.checkpoint.anchorSeq, forkAtSeq },
          'Omit checkpoint_id so a checkpoint at or before the retained boundary is chosen automatically, or choose a later boundary.',
        )
      }
      try {
        coverageResult = await validateCheckpointCoverage({
          store,
          sessionId,
          analysis,
          checkpoint: selection.checkpoint,
          snapshotId: selection.targetSnapshotId,
          limit: forkAtSeq,
          readOnlyTools,
        })
      } catch (error) {
        const result = toFailure(error)
        if (result.error.code === 'CHECKPOINT_GAP' || result.error.code === 'NO_CHECKPOINT_FOR_BOUNDARY') {
          result.error.hint = FILE_TOOL_HINTS
        }
        return result
      }
      const targetSnapshot = selection.snapshot
      const targetWorkspace = targetSnapshot?.workspace
      if (!targetWorkspace || !Array.isArray(targetWorkspace.roots)) {
        return failure(
          'SNAPSHOT_INVALID',
          `Snapshot ${selection.targetSnapshotId} has no workspace root list.`,
          { checkpointId: selection.checkpoint.id, snapshotId: selection.targetSnapshotId },
        )
      }
      const roots = targetWorkspace.roots.map((root) => root?.path).filter((root) => typeof root === 'string' && root.length > 0)
      if (roots.length === 0) {
        return failure(
          'NO_WORKSPACE_ROOTS',
          `Snapshot ${selection.targetSnapshotId} contains no workspace roots to restore.`,
          { checkpointId: selection.checkpoint.id, snapshotId: selection.targetSnapshotId },
          'Use restore_files=false to branch the conversation without touching the filesystem.',
        )
      }

      // A per-plan opt-in cannot recover secrets that were never captured.
      // Check the selected snapshot with sensitive matching enabled before
      // honoring include_sensitive, otherwise an uncaptured .env in the
      // current workspace would look like an extra file to delete.
      if (includeSensitive) {
        const sensitiveProbe = compileExclusionSpec({
          version: 1,
          includeSensitive: false,
          excludeGlobs: [],
          configRules: [],
          ignoreFiles: [],
        })
        const capturedSensitive = filterWorkspaceByExclusions(targetWorkspace, sensitiveProbe)
          .excluded.some((item) => item.reason === 'sensitive')
        if (!capturedSensitive) {
          includeSensitive = false
          sensitiveNotCaptured = true
        }
      }

      // Freeze the exclusion rules into the plan. The same rules are used for
      // every scan during this plan, so files created while a rewind is pending
      // cannot cause false drift, and excluded secrets are never restored.
      const exclusionSpec = await currentExclusionSpec(roots, includeSensitive)
      const exclusionMatcher = matcherFor(exclusionSpec)
      const filteredTarget = effectiveWorkspace(targetWorkspace, exclusionMatcher)
      const scanOptions = scanOptionsWithExclusion(exclusionSpec)
      const currentWorkspace = await scanWorkspace(roots, scanOptions)
      const diff = compareTrees(filteredTarget, currentWorkspace)
      const diffPreview = {
        counts: diff.counts,
        totalEntries: sumCounts(diff.counts),
        sample: listEntryPaths(diff, 30),
      }

      let drift
      const sortedCheckpoints = (await store.listCheckpointIndex(sessionId)).sort(compareCheckpointsDesc)
      const baseline = sortedCheckpoints.find((cp) => (
        !cp.corrupt && cp.state === 'ok' && cp.snapshotId && (cp.anchorSeq ?? -1) <= lastSeq
      ))
      if (!baseline) {
        drift = {
          checked: false,
          baselineCheckpointId: null,
          baselineSnapshotId: null,
          baselineAnchorSeq: null,
          hasDrift: null,
          reason: 'no successful checkpoint exists at or before the last session event, so workspace drift cannot be verified',
        }
      } else {
        try {
          const baselineSnapshot = await store.readSnapshot(baseline.snapshotId)
          const baselineRoots = (baselineSnapshot?.workspace?.roots ?? [])
            .map((root) => root?.path)
            .filter((root) => typeof root === 'string' && root.length > 0)
          if (!baselineSnapshot?.workspace || baselineRoots.length === 0) {
            throw new Error('baseline snapshot has no workspace roots')
          }
          const actualWorkspace = await scanWorkspace(baselineRoots, scanOptions)
          const driftTarget = effectiveWorkspace(baselineSnapshot.workspace, exclusionMatcher)
          const driftDiff = compareTrees(driftTarget, actualWorkspace)
          drift = {
            checked: true,
            baselineCheckpointId: baseline.id,
            baselineSnapshotId: baseline.snapshotId,
            baselineAnchorSeq: baseline.anchorSeq,
            hasDrift: sumCounts(driftDiff.counts) > 0,
            counts: driftDiff.counts,
            sample: listEntryPaths(driftDiff, 20),
          }
        } catch (error) {
          drift = {
            checked: false,
            baselineCheckpointId: baseline?.id ?? null,
            baselineSnapshotId: baseline?.snapshotId ?? null,
            baselineAnchorSeq: baseline?.anchorSeq ?? null,
            hasDrift: null,
            reason: errorMessage(error),
          }
        }
      }
      if (!drift.checked && !overwriteDrift) {
        return failure(
          'DRIFT_UNVERIFIED',
          'Whether the workspace changed relative to the latest checkpoint could not be verified, so file restore is blocked.',
          { drift, diffPreview },
          `${DRIFT_HINT} Or pass overwrite_drift=true after reviewing the workspace.`,
        )
      }
      if (drift.checked && drift.hasDrift === true && !overwriteDrift) {
        return failure(
          'WORKSPACE_DRIFT',
          'The workspace changed outside the recorded session snapshots. Restoring files now could discard unrelated work.',
          { drift, diffPreview },
          DRIFT_HINT,
        )
      }
      drift.overwritten = overwriteDrift === true

      plan.checkpoint = {
        id: selection.checkpoint.id,
        anchorSeq: selection.checkpoint.anchorSeq,
        coversThroughSeq: selection.checkpoint.coversThroughSeq,
        snapshotId: selection.targetSnapshotId,
        trigger: selection.checkpoint.trigger,
      }
      plan.roots = roots
      plan.exclusions = exclusionSpec
      plan.workspace = {
        roots,
        targetTreeDigest: filteredTarget.treeDigest,
        originalTargetTreeDigest: targetWorkspace.treeDigest,
        workspaceDigestAtPrepare: currentWorkspace.treeDigest,
      }
      plan.coverage = { ...coverageResult, required: true }
      plan.diffPreview = diffPreview
      plan.drift = drift
    }

    const saved = await store.savePlan(plan)
    const notes = []
    if (!restoreFiles) {
      notes.push('restore_files=false: files and outside side effects are not reverted; only conversation history is branched.')
    }
    if (boundary.kind === 'before-user') {
      notes.push(`The user message at seq ${targetSeq} is excluded by this before-user rewind and would not exist in the branch.`)
    }
    if (externalSideEffects.length > 0) {
      notes.push(`Tools with possible outside side effects in the discarded range: ${externalSideEffects.join(', ')}. A file restore reverts workspace files only; network calls, spawned processes, and other external side effects are not undone.`)
    }
    if (restoreFiles && overwriteDrift) {
      notes.push('overwrite_drift=true: the drift guard is disabled for this plan; review diffPreview before committing.')
    }
    if (restoreFiles && sensitiveNotCaptured) {
      notes.push('include_sensitive=true was requested, but the target snapshot contains no captured sensitive files. Sensitive files are captured only when config.includeSensitive=true before snapshots are taken; enabling it in a later prepare cannot recover files that were never stored. They remain excluded and untouched.')
    }
    if (restoreFiles && saved.exclusions && !saved.exclusions.includeSensitive) {
      notes.push(`Sensitive files matching the built-in deny list are excluded from this plan (${exclusionSpecSummary(saved.exclusions).sensitivePatterns} patterns). To capture them, set config.includeSensitive=true before snapshots are taken; include_sensitive=true can only restore sensitive files already present in the chosen snapshot.`)
    }
    if (saved.drift?.checked === false) {
      notes.push('Workspace drift could not be verified; overwrite_drift=true was required.')
    }

    return {
      ok: true,
      planId: saved.id,
      status: saved.status,
      sourceSessionId: sessionId,
      targetSeq,
      targetEvent: targetEvent ? { seq: targetEvent.seq, type: targetEvent.type } : null,
      boundary: boundarySummary(boundary),
      forkAtSeq,
      retainedThroughSeq: forkAtSeq,
      eventCount: events.length,
      lastSeq,
      discarded: {
        ...saved.discarded,
        nonReadOnlyCalls: saved.discarded.nonReadOnlyCalls.slice(0, 30),
      },
      checkpoint: saved.checkpoint,
      restoreFiles,
      filesRestore: saved.filesRestore,
      coverage: saved.coverage,
      workspace: saved.workspace,
      roots: saved.roots,
      exclusions: saved.exclusions ? {
        ...exclusionSpecSummary(saved.exclusions),
        configGlobs: saved.exclusions.excludeGlobs,
      } : null,
      diffPreview: saved.diffPreview,
      drift: saved.drift,
      externalSideEffects,
      notes,
      next: {
        action: 'confirm_and_commit_branch',
        planId: saved.id,
        instructions: 'Show this plan to the user and wait for explicit confirmation. Then call context_rewind_commit with phase=branch and the same plan_id in this session. A successful branch retires this session; switch to the returned branch session to continue.',
      },
    }
  }

  // --------------------------------------------------------------- commit

  async function finalizeBranch({ plan, parentId, parentSnapshot, parentLive }) {
    const childId = plan.branch?.sessionId
    if (!childId) throw storeError('BRANCH_STATE_INVALID', 'The plan is missing its branch session id.')
    let observation
    let observationSnapshot
    try {
      observation = await sessionQuery.observeSession(childId, { projectionMode: 'none' })
      const events = Array.isArray(observation?.events) ? [...observation.events] : []
      const inherited = Number.isInteger(observation?.inheritedEventCount) ? observation.inheritedEventCount : 0
      const actualDigest = prefixDigestOf(events, plan.forkAtSeq)
      if (inherited !== plan.forkAtSeq + 1 || actualDigest !== plan.prefixDigest) {
        plan.status = 'branch_failed'
        plan.updatedAt = Date.now()
        plan.branch = {
          ...(plan.branch ?? {}),
          sessionId: childId,
          verified: false,
          error: 'child prefix verification failed',
          expectedInheritedEventCount: plan.forkAtSeq + 1,
          actualInheritedEventCount: inherited,
          expectedPrefixDigest: plan.prefixDigest,
          actualPrefixDigest: actualDigest,
        }
        await store.savePlan(plan)
        throw storeError('BRANCH_VERIFY_FAILED', `The forked session ${childId} did not preserve the expected event prefix.`, {
          planId: plan.id,
          branchSessionId: childId,
          expectedInheritedEventCount: plan.forkAtSeq + 1,
          actualInheritedEventCount: inherited,
          expectedPrefixDigest: plan.prefixDigest,
          actualPrefixDigest: actualDigest,
        }, 'The branch is marked branch_failed and must not be used. Inspect the session service and prepare a new plan from this session.')
      }
      const cursor = Number.isInteger(observation?.cursor)
        ? observation.cursor
        : (Number.isInteger(events.at(-1)?.seq) ? events.at(-1).seq : plan.forkAtSeq)
      observationSnapshot = { events, inheritedEventCount: inherited, cursor }
    } finally {
      await closeDisposable(observation)
    }
    await faultPoint(config, 'branch:after-verify', { planId: plan.id, childId })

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
      const cwd = plan.sourceSessionHeader?.cwd ?? (parentLive ? sessionCwdOf(parentLive) : undefined)
      const result = await snapshotter.takeSnapshot({
        sessionId: childId,
        cwd,
        anchorSeq: observationSnapshot.cursor,
        coversThroughSeq: observationSnapshot.cursor,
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
    const parentCheckpoints = await store.listCheckpoints(parentId)
    for (const cp of parentCheckpoints) {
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
      const parentRecords = await store.listCallRecords(parentId)
      for (const record of parentRecords) {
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
    await faultPoint(config, 'branch:after-clone', { planId: plan.id, childId })

    const bindings = await store.readBindings()
    const existingEdge = (bindings.edges ?? []).find((edge) => edge?.childSessionId === childId)
    if (existingEdge && (existingEdge.parentSessionId !== parentId || (existingEdge.planId && existingEdge.planId !== plan.id))) {
      throw storeError('BRANCH_CONFLICT', `Branch session ${childId} is already bound to another parent or plan.`, {
        planId: plan.id,
        childSessionId: childId,
        existingEdge,
      })
    }
    const existingParentEdge = (bindings.edges ?? []).find((edge) => edge?.childSessionId === childId)
    if (!existingParentEdge) {
      await store.addBinding({
        parentSessionId: parentId,
        childSessionId: childId,
        cutSeq: plan.forkAtSeq,
        planId: plan.id,
        createdAt: plan.branch?.createdAt ?? Date.now(),
        reason: 'context-rewind-branch',
        branchRootSnapshotId: branchRootSnapshot?.id ?? null,
      })
    } else {
      const updated = (bindings.edges ?? []).map((edge) => (
        edge.childSessionId === childId
          ? { ...edge, parentSessionId: parentId, cutSeq: plan.forkAtSeq, planId: plan.id, branchRootSnapshotId: edge.branchRootSnapshotId ?? branchRootSnapshot?.id ?? null }
          : edge
      ))
      await store.writeBindings(updated)
    }
    await faultPoint(config, 'branch:after-bindings', { planId: plan.id, childId })

    const retired = await store.readRetired(parentId)
    if (retired && (retired.corrupt || retired.childSessionId !== childId || (retired.planId && retired.planId !== plan.id))) {
      throw storeError('BRANCH_CONFLICT', 'The parent session was already retired by a different branch.', {
        planId: plan.id,
        parentId,
        childId,
        retired,
      })
    }
    if (!retired) {
      await store.writeRetired(parentId, {
        childSessionId: childId,
        planId: plan.id,
        cutSeq: plan.forkAtSeq,
        reason: 'rewind-branch-created',
      })
    }
    await faultPoint(config, 'branch:after-retire', { planId: plan.id, childId })

    const warningsLimited = [...(plan.branch?.warnings ?? []), ...warnings].slice(0, 50)
    plan.branch = {
      ...(plan.branch ?? {}),
      sessionId: childId,
      cutSeq: plan.forkAtSeq,
      cursor: observationSnapshot.cursor,
      inheritedEventCount: observationSnapshot.inheritedEventCount,
      verified: true,
      verifiedAt: Date.now(),
      branchRootCheckpointId: branchRootCheckpointId ?? null,
      branchRootSnapshotId: branchRootSnapshot?.id ?? null,
      warnings: warningsLimited,
      cloned: { checkpoints: clonedCheckpoints, callRecords: clonedCallRecords },
      bindingAdded: true,
      parentRetired: true,
    }
    plan.status = plan.restoreFiles === false ? 'committed' : 'branched'
    plan.filesRestore = plan.restoreFiles === false ? 'skipped' : 'pending'
    plan.updatedAt = Date.now()
    await faultPoint(config, 'branch:before-save', { planId: plan.id, childId })
    await store.savePlan(plan)
    await faultPoint(config, 'branch:after-save', { planId: plan.id, childId })
    return {
      ok: true,
      phase: 'branch',
      alreadyBranched: false,
      planId: plan.id,
      status: plan.status,
      sourceSessionId: parentId,
      sourceRetired: true,
      branch: {
        sessionId: childId,
        cutSeq: plan.forkAtSeq,
        cursor: observationSnapshot.cursor,
        inheritedEventCount: observationSnapshot.inheritedEventCount,
      },
      restoreFiles: plan.restoreFiles !== false,
      filesRestore: plan.filesRestore,
      branchRootSnapshotId: plan.branch.branchRootSnapshotId,
      branchRootCheckpointId: plan.branch.branchRootCheckpointId,
      warnings: warningsLimited,
      next: branchNext(plan),
    }
  }

  function branchNext(plan) {
    const branchSessionId = plan.branch?.sessionId ?? null
    if (plan.filesRestore === 'pending') {
      return {
        action: 'switch_session_then_restore',
        branchSessionId,
        requiresSessionSwitch: true,
        tool: TOOL_NAMES.commit,
        args: { phase: 'restore', plan_id: plan.id },
        instructions: 'Switch the conversation to the branch session, then call context_rewind_commit with phase="restore" and this plan_id from that new session.',
      }
    }
    if (plan.filesRestore === 'skipped') {
      return {
        action: 'switch_session',
        branchSessionId,
        requiresSessionSwitch: true,
        instructions: 'Switch the conversation to the branch session to continue. Files were not restored because restore_files=false.',
      }
    }
    if (plan.filesRestore === 'restored') {
      return { action: 'none', branchSessionId, requiresSessionSwitch: false, instructions: 'Files are restored. Continue in this branch session.' }
    }
    if (plan.filesRestore === 'restore_failed' || plan.filesRestore === 'restore_interrupted') {
      return {
        action: 'retry_or_manual',
        branchSessionId,
        requiresSessionSwitch: false,
        instructions: plan.filesRestore === 'restore_failed'
          ? 'The restore rolled back cleanly and can be retried in this branch session.'
          : 'The restore did not complete cleanly. Inspect the quarantine directory and resolve manually before further edits.',
      }
    }
    return { action: 'none', branchSessionId, requiresSessionSwitch: false }
  }

  async function handleBranchCommit(args, exec) {
    const { session: liveSession, sessionId } = sessionContextOf(exec)
    const planId = stringArg(args.plan_id, 'plan_id', { required: true })
    return branchLock.run(sessionId, async () => {
      let plan = await store.readPlan(planId)
      if (plan.sourceSessionId !== sessionId) {
        return failure('PLAN_SESSION_MISMATCH', `Plan ${planId} belongs to session ${plan.sourceSessionId}, not this session.`, {
          planId,
          currentSessionId: sessionId,
          planSourceSessionId: plan.sourceSessionId ?? null,
        })
      }
      if (ALREADY_BRANCHED_STATUSES.has(plan.status) && plan.branch?.sessionId) {
        return {
          ok: true,
          phase: 'branch',
          alreadyBranched: true,
          planId: plan.id,
          status: plan.status,
          sourceSessionId: plan.sourceSessionId,
          sourceRetired: true,
          branch: {
            sessionId: plan.branch.sessionId,
            cutSeq: plan.forkAtSeq,
            cursor: plan.branch.cursor ?? null,
            inheritedEventCount: plan.branch.inheritedEventCount ?? plan.forkAtSeq + 1,
          },
          restoreFiles: plan.restoreFiles !== false,
          filesRestore: plan.filesRestore,
          branchRootSnapshotId: plan.branch.branchRootSnapshotId ?? null,
          warnings: plan.branch.warnings ?? [],
          next: branchNext(plan),
        }
      }
      if (plan.status === 'branch_failed') {
        return failure('PLAN_BRANCH_FAILED', `Plan ${planId} failed branch verification and cannot be reused.`, {
          planId,
          branchSessionId: plan.branch?.sessionId ?? null,
          error: plan.branch?.error ?? null,
        }, 'Prepare a new plan from this session.')
      }
      if (plan.status === 'branching' && !plan.branch?.sessionId) {
        return failure('PLAN_IN_PROGRESS', `Plan ${planId} is already being branched.`, { planId }, 'Wait for the other commit to finish, or prepare a new plan if the process restarted.')
      }
      if (plan.status !== 'prepared' && !(plan.status === 'branching' && plan.branch?.sessionId)) {
        return failure('PLAN_NOT_PREPARED', `Plan ${planId} is ${plan.status}, not prepared.`, { planId, status: plan.status })
      }

      const parentSnapshot = await readSessionSnapshot(sessionQuery, sessionId)
      if (plan.status === 'branching' && plan.branch?.sessionId) {
        return finalizeBranch({ plan, parentId: sessionId, parentSnapshot, parentLive: liveSession })
      }

      const retired = await store.readRetired(sessionId)
      if (retired) {
        return failure('SESSION_RETIRED', 'This session was already retired by another rewind branch.', {
          sessionId,
          childSessionId: retired.childSessionId ?? null,
          planId: retired.planId ?? null,
        })
      }
      if (!parentSnapshot.events.some((event) => event.seq === plan.forkAtSeq)) {
        return failure('FORK_POINT_MISSING', `The retained event seq ${plan.forkAtSeq} is not present in the current session log.`, {
          planId,
          forkAtSeq: plan.forkAtSeq,
        }, 'The session grew or changed in a way that invalidated the plan; prepare a new plan.')
      }
      const currentDigest = prefixDigestOf(parentSnapshot.events, plan.forkAtSeq)
      if (currentDigest !== plan.prefixDigest) {
        return failure('PREFIX_CHANGED', 'The session prefix has changed since the rewind plan was prepared.', {
          planId,
          expectedPrefixDigest: plan.prefixDigest,
          actualPrefixDigest: currentDigest,
        }, 'Prepare a new rewind plan.')
      }

      plan.status = 'branching'
      plan.updatedAt = Date.now()
      plan = await store.savePlan(plan)
      await faultPoint(config, 'branch:after-mark', { planId, sessionId })

      let childId
      try {
        const forkResult = await sessionController.fork({ sessionId, atSeq: plan.forkAtSeq })
        childId = forkResult?.sessionId ?? forkResult?.id ?? null
        if (typeof childId !== 'string' || childId.length === 0) throw new Error('sessionController.fork did not return a session id')
      } catch (error) {
        plan.status = 'prepared'
        plan.updatedAt = Date.now()
        plan.branchError = { code: 'FORK_FAILED', message: errorMessage(error), at: Date.now() }
        await store.savePlan(plan)
        return failure('FORK_FAILED', `Could not fork the session: ${errorMessage(error)}`, {
          planId,
          atSeq: plan.forkAtSeq,
        }, 'The plan is still prepared. Fix the session fork failure and call commit again.')
      }

      plan.branch = {
        sessionId: childId,
        cutSeq: plan.forkAtSeq,
        verified: false,
        createdAt: Date.now(),
        warnings: [],
      }
      plan.updatedAt = Date.now()
      await store.savePlan(plan)
      await faultPoint(config, 'branch:after-fork', { planId, childId })
      return finalizeBranch({ plan, parentId: sessionId, parentSnapshot, parentLive: liveSession })
    })
  }

  async function detectWorkspaceRestored(plan, targetSnapshot) {
    try {
      const roots = plan.roots ?? []
      if (!Array.isArray(roots) || roots.length === 0) return false
      const matcher = matcherFor(plan.exclusions)
      const expected = effectiveWorkspace(targetSnapshot.workspace, matcher)
      const current = await scanWorkspace(roots, scanOptionsWithExclusion(plan.exclusions))
      return current.treeDigest === expected.treeDigest
    } catch {
      return false
    }
  }

  async function handleRestoreCommit(args, exec, contextOverride = null) {
    const context = contextOverride ?? sessionContextOf(exec)
    const liveSession = context.session ?? null
    const sessionId = context.sessionId
    const providedSnapshot = context.snapshot ?? null
    const requestedPlanId = stringArg(args.plan_id, 'plan_id')
    const overwriteDrift = booleanArg(args.overwrite_drift, 'overwrite_drift', false)
    return restoreLock.run(sessionId, async () => {
      let plan
      if (requestedPlanId) {
        plan = await store.readPlan(requestedPlanId)
        if (plan.branch?.sessionId !== sessionId) {
          return failure('NOT_BRANCH_SESSION', `Plan ${requestedPlanId} is not bound to the current branch session ${sessionId}.`, {
            planId: requestedPlanId,
            currentSessionId: sessionId,
            branchSessionId: plan.branch?.sessionId ?? null,
          }, 'Run phase="restore" in the branch session returned by phase="branch".')
        }
      } else {
        const candidates = (await store.listPlans())
          .filter((candidate) => candidate && typeof candidate === 'object'
            && candidate.branch?.sessionId === sessionId
            && candidate.restoreFiles !== false
            && RESTORE_CANDIDATE_STATUSES.has(candidate.status))
        if (candidates.length === 0) {
          return failure('NO_PENDING_PLAN', 'No rewind plan with a pending file restore is associated with this branch session.', {
            currentSessionId: sessionId,
          }, 'Pass plan_id explicitly, or run phase="branch" in the source session first.')
        }
        candidates.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        plan = await store.readPlan(candidates[0].id)
      }

      if (plan.restoreFiles === false || plan.filesRestore === 'skipped') {
        return failure('NOTHING_TO_RESTORE', 'This plan was created with restore_files=false; no files need restoring.', { planId: plan.id })
      }
      if (plan.status === 'prepared' || plan.status === 'branching') {
        return failure('BRANCH_REQUIRED', 'The branch has not been finalized yet. Complete phase="branch" first.', { planId: plan.id, status: plan.status })
      }
      if (plan.status === 'branch_failed') {
        return failure('BRANCH_STATE_ERROR', 'The plan failed branch verification and has no usable branch.', { planId: plan.id, status: plan.status })
      }
      if (plan.status === 'restoring') {
        return failure('RESTORE_IN_PROGRESS', 'This plan is already restoring files.', { planId: plan.id }, 'Wait for the in-flight restore to finish.')
      }
      if (plan.status === 'restore_interrupted') {
        return failure('RESTORE_INTERRUPTED', 'This plan did not complete cleanly and requires manual inspection before another attempt.', {
          planId: plan.id,
          status: plan.status,
          restore: plan.restore ?? null,
        }, 'Inspect the quarantine directory and workspace, then prepare a new plan if needed.')
      }

      if (plan.status === 'committed') {
        if (plan.filesRestore === 'restored' && plan.restore?.ok === true) {
          return {
            ok: true,
            phase: 'restore',
            alreadyRestored: true,
            recovered: false,
            planId: plan.id,
            status: plan.status,
            report: plan.restore,
          }
        }
        if (!plan.checkpoint) {
          return failure('RESTORE_STATE_UNCERTAIN', 'The plan is committed but carries no checkpoint to verify file state.', { planId: plan.id })
        }
        let targetSnapshot
        try {
          targetSnapshot = await store.readSnapshot(plan.checkpoint.snapshotId)
        } catch (error) {
          return failure('RESTORE_STATE_UNCERTAIN', `Could not read the target snapshot to verify restore state: ${errorMessage(error)}`, { planId: plan.id })
        }
        const restoredNow = await detectWorkspaceRestored(plan, targetSnapshot)
        if (!restoredNow) {
          return failure('RESTORE_STATE_UNCERTAIN', 'The plan is committed, but the workspace does not match the target snapshot.', {
            planId: plan.id,
            targetTreeDigest: targetSnapshot.workspace?.treeDigest ?? null,
            filesRestore: plan.filesRestore ?? null,
          }, 'Inspect the workspace manually. Do not continue edits on top of an uncertain restore.')
        }
        plan.filesRestore = 'restored'
        plan.restore = {
          ...(plan.restore ?? {}),
          ok: true,
          recovered: true,
          verifiedAt: Date.now(),
          recoveryNote: 'The workspace matched the target snapshot after an interrupted commit; marked restored.',
        }
        plan.updatedAt = Date.now()
        await store.savePlan(plan)
        return {
          ok: true,
          phase: 'restore',
          alreadyRestored: true,
          recovered: true,
          planId: plan.id,
          status: plan.status,
          report: plan.restore,
        }
      }

      // Validate lineage, prefix digest and artifacts before touching files.
      const bindings = await store.readBindings()
      const edge = (bindings.edges ?? []).find((item) => item?.childSessionId === sessionId && item?.planId === plan.id)
      if (!edge || edge.parentSessionId !== plan.sourceSessionId) {
        return failure('LINEAGE_MISMATCH', 'This branch session is not bound to the plan source session.', {
          planId: plan.id,
          currentSessionId: sessionId,
          planSourceSessionId: plan.sourceSessionId,
          edge: edge ?? null,
        }, 'Run restore only in the branch session returned by the branch commit.')
      }
      if (edge.cutSeq !== plan.forkAtSeq) {
        return failure('LINEAGE_MISMATCH', 'The branch binding cut point does not match this plan.', {
          planId: plan.id,
          edgeCutSeq: edge.cutSeq ?? null,
          planForkAtSeq: plan.forkAtSeq,
        })
      }
      const retired = await store.readRetired(plan.sourceSessionId)
      if (retired && (retired.corrupt || retired.childSessionId !== sessionId || retired.planId !== plan.id)) {
        return failure('LINEAGE_MISMATCH', 'The source session retirement marker does not match this branch and plan.', {
          planId: plan.id,
          sourceSessionId: plan.sourceSessionId,
          retired: retired ? { childSessionId: retired.childSessionId ?? null, planId: retired.planId ?? null, corrupt: retired.corrupt === true } : null,
        })
      }

      const currentSnapshot = providedSnapshot
        ? normalizeSessionSnapshot(providedSnapshot, sessionId)
        : await readSessionSnapshot(sessionQuery, sessionId)
      if (currentSnapshot.header?.isSeeded !== true || currentSnapshot.inheritedEventCount !== plan.forkAtSeq + 1) {
        return failure('LINEAGE_MISMATCH', 'The branch session header does not match the inherited prefix for this plan.', {
          planId: plan.id,
          isSeeded: currentSnapshot.header?.isSeeded ?? null,
          expectedInheritedEventCount: plan.forkAtSeq + 1,
          actualInheritedEventCount: currentSnapshot.inheritedEventCount,
        })
      }
      const branchDigest = prefixDigestOf(currentSnapshot.events, plan.forkAtSeq)
      if (branchDigest !== plan.prefixDigest) {
        return failure('PREFIX_MISMATCH', 'The branch prefix digest does not match the plan.', {
          planId: plan.id,
          expectedPrefixDigest: plan.prefixDigest,
          actualPrefixDigest: branchDigest,
        })
      }

      if (!plan.checkpoint?.id || !plan.checkpoint?.snapshotId) {
        return failure('CHECKPOINT_MISSING', 'The plan has no target checkpoint.', { planId: plan.id })
      }
      const sourceCheckpoint = await store.readCheckpoint(plan.sourceSessionId, plan.checkpoint.id)
      if (sourceCheckpoint.state !== 'ok' || sourceCheckpoint.snapshotId !== plan.checkpoint.snapshotId || sourceCheckpoint.anchorSeq > plan.forkAtSeq) {
        return failure('CHECKPOINT_MISSING', 'The source checkpoint is missing, invalid, or lies after the retained boundary.', {
          planId: plan.id,
          checkpointId: plan.checkpoint.id,
          sourceState: sourceCheckpoint.state ?? null,
          sourceSnapshotId: sourceCheckpoint.snapshotId ?? null,
          sourceAnchorSeq: sourceCheckpoint.anchorSeq ?? null,
          forkAtSeq: plan.forkAtSeq,
        })
      }
      const targetSnapshot = await store.readSnapshot(plan.checkpoint.snapshotId)
      const targetWorkspaceRaw = targetSnapshot?.workspace
      const planExclusionMatcher = matcherFor(plan.exclusions)
      const targetWorkspace = targetWorkspaceRaw && planExclusionMatcher
        ? effectiveWorkspace(targetWorkspaceRaw, planExclusionMatcher)
        : targetWorkspaceRaw
      if (!targetWorkspace || targetWorkspace.treeDigest !== plan.workspace?.targetTreeDigest) {
        return failure('TARGET_SNAPSHOT_INVALID', 'The target snapshot does not match the tree digest recorded in the plan.', {
          planId: plan.id,
          snapshotId: plan.checkpoint.snapshotId,
          expectedTreeDigest: plan.workspace?.targetTreeDigest ?? null,
          actualTreeDigest: targetWorkspace?.treeDigest ?? null,
        })
      }
      const targetRoots = (targetWorkspace.roots ?? []).map((root) => root?.path).filter((root) => typeof root === 'string' && root.length > 0)
      const plannedRoots = Array.isArray(plan.roots) ? plan.roots : []
      if (targetRoots.length !== plannedRoots.length || [...targetRoots].sort().join('\u0000') !== [...plannedRoots].sort().join('\u0000')) {
        return failure('TARGET_SNAPSHOT_INVALID', 'The target snapshot workspace roots do not match the roots recorded in the plan.', {
          planId: plan.id,
          targetRoots,
          planRoots: plannedRoots,
        })
      }

      const missingBlobs = []
      let checkedBlobs = 0
      for (const root of targetWorkspace.roots ?? []) {
        for (const entry of root?.entries ?? []) {
          if (entry?.type !== 'file' || entry?.skipped || typeof entry?.sha256 !== 'string' || entry.sha256.length === 0) continue
          checkedBlobs += 1
          let exists
          try {
            exists = await store.hasBlob(entry.sha256)
          } catch {
            exists = false
          }
          if (!exists) missingBlobs.push({ root: root.path, path: entry.path, sha256: entry.sha256 })
        }
      }
      if (missingBlobs.length > 0) {
        return failure('BLOB_MISSING', 'Some archived file contents needed for this restore are missing from the content store.', {
          planId: plan.id,
          missingCount: missingBlobs.length,
          missing: missingBlobs.slice(0, 20),
        }, 'Do not attempt this restore until the missing blobs are recovered or a new plan is prepared with a snapshot that has complete coverage.')
      }

      // Serialize filesystem changes for every root this plan touches.
      return withRootLocks(dataDir, plannedRoots, async () => {
        const freshPlan = await store.readPlan(plan.id)
        if (freshPlan.status === 'committed' && freshPlan.filesRestore === 'restored') {
          return {
            ok: true,
            phase: 'restore',
            alreadyRestored: true,
            recovered: false,
            planId: freshPlan.id,
            status: freshPlan.status,
            report: freshPlan.restore ?? null,
          }
        }
        const currentWorkspace = await scanWorkspace(plannedRoots, scanOptionsWithExclusion(plan.exclusions))
        const driftNow = compareTrees(targetWorkspace, currentWorkspace)
        if (currentWorkspace.treeDigest !== freshPlan.workspace.workspaceDigestAtPrepare && !overwriteDrift) {
          return failure(
            'WORKSPACE_DRIFT',
            'The workspace changed since this plan was prepared. Restoring files now could discard unrelated work.',
            {
              planId: freshPlan.id,
              prepareTreeDigest: freshPlan.workspace.workspaceDigestAtPrepare,
              targetTreeDigest: targetWorkspace.treeDigest,
              currentTreeDigest: currentWorkspace.treeDigest,
              diffPreview: {
                counts: driftNow.counts,
                totalEntries: sumCounts(driftNow.counts),
                sample: listEntryPaths(driftNow, 30),
              },
            },
            'Review the changes. If they are intentional, call context_rewind_commit phase="restore" again with overwrite_drift=true.',
          )
        }

        const cursorForSnapshot = liveCursorOf(liveSession, snapshotter, sessionId, currentSnapshot.events.at(-1)?.seq ?? plan.forkAtSeq)
        const safetySnapshot = await store.saveSnapshot({
          sessionId,
          anchorSeq: cursorForSnapshot,
          coversThroughSeq: cursorForSnapshot,
          trigger: 'pre-restore-safety',
          reason: 'safety snapshot before rewind restore',
          workspace: currentWorkspace,
        })
        const safetyCheckpoint = await store.saveCheckpoint({
          sessionId,
          snapshotId: safetySnapshot.id,
          anchorSeq: cursorForSnapshot,
          coversThroughSeq: cursorForSnapshot,
          trigger: 'pre-restore-safety',
          reason: 'safety snapshot before rewind restore',
          state: 'ok',
          stats: currentWorkspace.stats ?? null,
          gaps: currentWorkspace.gaps ?? null,
          extra: {
            roots: plannedRoots,
            treeDigest: currentWorkspace.treeDigest,
          },
        })

        freshPlan.status = 'restoring'
        freshPlan.updatedAt = Date.now()
        freshPlan.restore = {
          startedAt: Date.now(),
          cursor: cursorForSnapshot,
          overwriteDriftApplied: overwriteDrift === true,
          prepareTreeDigest: freshPlan.workspace.workspaceDigestAtPrepare,
          currentTreeDigest: currentWorkspace.treeDigest,
          driftAtRestore: {
            counts: driftNow.counts,
            totalEntries: sumCounts(driftNow.counts),
            sample: listEntryPaths(driftNow, 20),
          },
          safetySnapshotId: safetySnapshot.id,
          safetyCheckpointId: safetyCheckpoint.id,
          checkedBlobs,
        }
        await store.savePlan(freshPlan)

        let restoreResult
        try {
          restoreResult = await executeRestore({
            store,
            dataDir,
            plan: freshPlan,
            targetSnapshot: { ...targetSnapshot, workspace: targetWorkspace },
            safetySnapshot,
            sessionId,
            currentCursor: cursorForSnapshot,
            currentWorkspace,
            config,
          })
        } catch (error) {
          freshPlan.status = 'restore_interrupted'
          freshPlan.filesRestore = 'restore_interrupted'
          freshPlan.updatedAt = Date.now()
          freshPlan.restore = {
            ...(freshPlan.restore ?? {}),
            ok: false,
            code: 'RESTORE_EXCEPTION',
            message: errorMessage(error),
            completedAt: Date.now(),
          }
          await store.savePlan(freshPlan)
          logWarn(logger, `restore threw unexpectedly for plan ${freshPlan.id}`, error)
          return failure('RESTORE_EXCEPTION', `File restore threw while applying changes: ${errorMessage(error)}`, {
            planId: freshPlan.id,
            phase: 'restore',
            status: freshPlan.status,
            quarantineRoot: freshPlan.restore?.quarantineRoot ?? null,
          }, 'Inspect the workspace and quarantine directory before continuing. This plan cannot be retried.')
        }

        if (restoreResult.ok) {
          freshPlan.status = 'committed'
          freshPlan.filesRestore = 'restored'
          freshPlan.updatedAt = Date.now()
          freshPlan.restore = {
            ...(freshPlan.restore ?? {}),
            ok: true,
            txId: restoreResult.txId,
            checkpointId: restoreResult.checkpoint?.id ?? null,
            safetySnapshotId: safetySnapshot.id,
            safetyCheckpointId: safetyCheckpoint.id,
            verification: restoreResult.verification ?? null,
            completedAt: Date.now(),
          }
          await store.savePlan(freshPlan)
          return {
            ok: true,
            phase: 'restore',
            alreadyRestored: false,
            recovered: false,
            planId: freshPlan.id,
            status: freshPlan.status,
            report: {
              ...freshPlan.restore,
              quarantineRoot: restoreResult.quarantineRoot ?? null,
              opsPlanned: restoreResult.opsPlanned ?? null,
            },
            next: branchNext(freshPlan),
          }
        }

        const cleanRollback = restoreResult.code === 'RESTORE_FAILED_ROLLED_BACK'
        freshPlan.status = cleanRollback ? 'restore_failed' : 'restore_interrupted'
        freshPlan.filesRestore = cleanRollback ? 'restore_failed' : 'restore_interrupted'
        freshPlan.updatedAt = Date.now()
        freshPlan.restore = {
          ...(freshPlan.restore ?? {}),
          ok: false,
          code: restoreResult.code,
          message: restoreResult.message,
          txId: restoreResult.txId ?? null,
          quarantineRoot: restoreResult.quarantineRoot ?? null,
          rollback: restoreResult.rollback ? {
            ok: restoreResult.rollback.ok,
            reversedOps: restoreResult.rollback.reversedOps ?? null,
            errors: Array.isArray(restoreResult.rollback.errors) ? restoreResult.rollback.errors.slice(0, 50) : [],
            conflicts: Array.isArray(restoreResult.rollback.conflicts) ? restoreResult.rollback.conflicts.slice(0, 50) : [],
            verification: restoreResult.rollback.verification ?? null,
          } : null,
          verification: restoreResult.verification ?? null,
          completedAt: Date.now(),
        }
        await store.savePlan(freshPlan)
        return failure(restoreResult.code, restoreResult.message, {
          planId: freshPlan.id,
          phase: 'restore',
          status: freshPlan.status,
          txId: restoreResult.txId ?? null,
          quarantineRoot: restoreResult.quarantineRoot ?? null,
          rollbackOk: restoreResult.rollback?.ok ?? null,
        }, cleanRollback
          ? 'The partial restore was rolled back cleanly. Review the workspace and retry phase="restore" when ready.'
          : 'The restore could not verify a clean rollback. Inspect the quarantine directory and workspace manually before further edits.')
      }, { timeoutMs: 120_000 })
    })
  }

  async function handleCommit(args, exec) {
    const phase = stringArg(args.phase, 'phase', { required: true })
    if (phase === 'branch') {
      const result = await handleBranchCommit(args, exec)
      if (result?.ok) {
        await rememberHandoff(result.sourceSessionId ?? exec?.agent?.session?.id ?? exec?.session?.id ?? null, result)
        if (result.alreadyBranched !== true && typeof exec?.concludeTurn === 'function') {
          try {
            exec.concludeTurn()
          } catch (error) {
            logWarn(logger, 'concludeTurn failed after branch commit', error)
          }
        }
      }
      return result
    }
    if (phase === 'restore') return handleRestoreCommit(args, exec)
    throw storeError('INVALID_ARGUMENT', 'phase must be "branch" or "restore"', { argument: 'phase' }, ARG_ERROR_HINT)
  }

  async function handleOneStep(args, exec) {
    const prepared = await handlePrepare(args, exec)
    if (!prepared?.ok) return prepared
    const planId = prepared.planId
    const planSummary = {
      planId,
      sourceSessionId: prepared.sourceSessionId,
      targetSeq: prepared.targetSeq,
      boundary: prepared.boundary,
      forkAtSeq: prepared.forkAtSeq,
      discarded: prepared.discarded,
      checkpoint: prepared.checkpoint,
      restoreFiles: prepared.restoreFiles,
      coverage: prepared.coverage,
      diffPreview: prepared.diffPreview,
      drift: prepared.drift,
      notes: prepared.notes,
    }

    let branch
    try {
      branch = await handleBranchCommit({ plan_id: planId }, exec)
    } catch (error) {
      return { ...toFailure(error), oneStep: true, phase: 'branch_failed', planId, plan: planSummary }
    }
    if (!branch?.ok) {
      return { ...branch, oneStep: true, phase: 'branch_failed', planId, plan: planSummary }
    }
    await rememberHandoff(prepared.sourceSessionId, branch)

    if (branch.alreadyBranched !== true && typeof exec?.concludeTurn === 'function') {
      try {
        exec.concludeTurn()
      } catch (error) {
        logWarn(logger, 'concludeTurn failed after one-step branch', error)
      }
    }

    const branchSessionId = branch.branch?.sessionId ?? null
    if (prepared.restoreFiles === false || branch.filesRestore === 'skipped') {
      return {
        ok: true,
        oneStep: true,
        phase: 'branched',
        planId,
        sourceSessionId: prepared.sourceSessionId,
        branchSessionId,
        plan: planSummary,
        branch,
        restore: null,
        next: {
          action: 'switch_session',
          branchSessionId,
          requiresSessionSwitch: true,
          instructions: 'The conversation branch was created. Files were not restored because restore_files=false. Switch the conversation to the branch session to continue; this source session is retired.',
        },
      }
    }
    if (branch.filesRestore === 'restored') {
      return {
        ok: true,
        oneStep: true,
        phase: 'complete',
        planId,
        sourceSessionId: prepared.sourceSessionId,
        branchSessionId,
        plan: planSummary,
        branch,
        restore: null,
        next: {
          action: 'switch_session',
          branchSessionId,
          requiresSessionSwitch: true,
          instructions: 'The plan was already restored in this branch session. Switch the conversation to the branch session to continue.',
        },
      }
    }
    if (!branchSessionId) {
      return {
        ok: false,
        error: { code: 'BRANCH_STATE_INVALID', message: 'Branch commit succeeded without a branch session id.' },
        oneStep: true,
        phase: 'branch_failed',
        planId,
        plan: planSummary,
      }
    }

    let childSnapshot
    try {
      childSnapshot = await readSessionSnapshot(sessionQuery, branchSessionId)
    } catch (error) {
      return {
        ...toFailure(error, 'CHILD_SESSION_READ_FAILED'),
        oneStep: true,
        phase: 'branch_created_restore_failed',
        planId,
        sourceSessionId: prepared.sourceSessionId,
        branchSessionId,
        plan: planSummary,
        branch,
        restore: null,
        next: {
          action: 'switch_session_then_restore',
          branchSessionId,
          requiresSessionSwitch: true,
          instructions: `The branch was created, but its session could not be read for restore. Switch to the branch session and call context_rewind_commit with phase="restore" and plan_id="${planId}".`,
        },
      }
    }

    let restore
    try {
      restore = await handleRestoreCommit(
        { plan_id: planId, overwrite_drift: args.overwrite_drift },
        exec,
        { session: null, sessionId: branchSessionId, snapshot: childSnapshot },
      )
    } catch (error) {
      restore = toFailure(error, 'RESTORE_EXCEPTION')
    }
    if (!restore?.ok) {
      return {
        ...restore,
        oneStep: true,
        phase: 'branch_created_restore_failed',
        planId,
        sourceSessionId: prepared.sourceSessionId,
        branchSessionId,
        plan: planSummary,
        branch,
        restore,
        next: {
          action: 'switch_session_then_restore',
          branchSessionId,
          requiresSessionSwitch: true,
          instructions: `The conversation branch was created, but the file restore did not complete. Switch the conversation to branch session ${branchSessionId}, inspect the reported error, then call context_rewind_commit with phase="restore" and plan_id="${planId}" (add overwrite_drift=true only after reviewing any detected drift).`,
        },
      }
    }

    return {
      ok: true,
      oneStep: true,
      phase: 'complete',
      planId,
      sourceSessionId: prepared.sourceSessionId,
      branchSessionId,
      plan: planSummary,
      branch,
      restore,
      next: {
        action: 'switch_session',
        branchSessionId,
        requiresSessionSwitch: true,
        instructions: 'The rewind completed and the files were restored in the new branch session. Switch the conversation to that branch session to continue; this source session is retired.',
      },
    }
  }

  return { handlePrepare, handleBranchCommit, handleRestoreCommit, handleCommit, handleOneStep }
}
