
import { analyzeSession, buildOutline, selectExtractEvents, buildExtractResult, compactOutlineRecords, searchEvents } from './session-analysis.js'

import { errorMessage } from './util.js'
import { storeError } from './store.js'
import { ARG_ERROR_HINT, failure, stringArg, integerArg, booleanArg, stringListArg, sessionContextOf, readSessionSnapshot, headerSummaryFor, planSummary, isRelevantToSession, readLineage, lineageForOutline, summarizeTurns, boundaryWindow, summarizeCheckpoints, checkpointsUsefulForCoverage } from './tool-shared.js'

export function createHistoryHandlers({ store, sessionQuery, config }) {
  // ------------------------------------------------------------- outline

  async function handleOutline(args, exec) {
    const { sessionId } = sessionContextOf(exec)
    const aroundInput = integerArg(args.around_seq, 'around_seq', { min: 0, required: false })
    const limit = integerArg(args.limit, 'limit', { min: 1, max: 200, required: false, fallback: 60 })
    const compact = booleanArg(args.compact, 'compact', false)
    const types = stringListArg(args.types, 'types')
    const requested = stringArg(args.session_id, 'session_id') ?? sessionId

    const loaded = await lineageForOutline({ store, sessionQuery, sessionId, targetSessionId: requested })
    if (!loaded.targetIncluded) {
      return failure(
        'SESSION_NOT_IN_LINEAGE',
        `Session ${requested} is not in the ancestry or descendant lineage of the current session ${sessionId}.`,
        { currentSessionId: sessionId, targetSessionId: requested },
        'Only sessions in the current session lineage can be inspected. Use the root session id to see other branches? Branches are isolated on purpose; inspect the current branch or its ancestors/descendants.',
      )
    }

    const targetSnapshot = await readSessionSnapshot(sessionQuery, requested)
    const checkpoints = await store.listCheckpoints(requested)
    const useful = checkpointsUsefulForCoverage(checkpoints)
    const analysis = analyzeSession(targetSnapshot.events, {
      checkpointAnchors: new Set(useful.map((cp) => cp.anchorSeq)),
    })
    let aroundSeq = aroundInput ?? (analysis.lastSeq >= 0 ? analysis.lastSeq : 0)
    if (analysis.lastSeq >= 0) aroundSeq = Math.min(aroundSeq, Math.max(analysis.lastSeq, 0))
    else aroundSeq = 0

    let outline = buildOutline(targetSnapshot.events, {
      limit,
      aroundSeq,
      ...(types ? { types } : {}),
    }, analysis)

    const boundaries = boundaryWindow(analysis, aroundSeq, compact ? 20 : 60)
    const turns = summarizeTurns(targetSnapshot.events, analysis, compact ? 15 : 60)
    if (compact) {
      outline = {
        ...outline,
        records: compactOutlineRecords(outline.records),
        compact: true,
      }
      if (loaded.lineage?.nodes) {
        loaded.lineage.nodes = loaded.lineage.nodes.slice(0, 30)
      }
    }
    const plans = (await store.listPlans())
      .filter((plan) => plan && typeof plan === 'object' && isRelevantToSession(plan, requested))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, compact ? 5 : 12)
      .map(planSummary)

    const header = headerSummaryFor(targetSnapshot, requested)
    const checkpointsSummary = summarizeCheckpoints(checkpoints)
    if (compact) {
      checkpointsSummary.recent = checkpointsSummary.recent.slice(0, 5)
    }
    return {
      ok: true,
      currentSessionId: sessionId,
      targetSessionId: requested,
      compact,
      lineage: loaded.lineage,
      session: {
        ...header,
        eventCount: targetSnapshot.events.length,
        inheritedEventCount: targetSnapshot.inheritedEventCount,
        lastSeq: analysis.lastSeq,
        pendingToolCalls: analysis.pendingCalls.length,
        pendingToolCallIds: analysis.pendingCalls.slice(0, compact ? 5 : 20).map((call) => call.callId),
      },
      turns,
      boundaries,
      outline,
      checkpoints: checkpointsSummary,
      plans,
      hint: 'Use stable boundary seq values with restore_files=true for an exact rollback; use context_history_extract for full text of any event or range, or context_history_search to find keywords across the lineage. Any event seq can be extracted, including decision text.',
    }
  }

  // ------------------------------------------------------------- extract

  async function handleExtract(args, exec) {
    const { sessionId } = sessionContextOf(exec)
    const requested = stringArg(args.session_id, 'session_id') ?? sessionId
    const seq = integerArg(args.seq, 'seq', { min: 0, required: false })
    const fromSeq = integerArg(args.from_seq, 'from_seq', { min: 0, required: false })
    const toSeq = integerArg(args.to_seq, 'to_seq', { min: 0, required: false })
    const maxChars = integerArg(args.max_chars, 'max_chars', { min: 1, max: 200000, required: false })
    const charOffset = integerArg(args.char_offset, 'char_offset', { min: 0, required: false })
    const types = stringListArg(args.types, 'types')

    // Membership only: a single-event or range extraction must not summarize
    // every session in the lineage just to validate the session id.
    const lineage = await readLineage(store, sessionId, requested)
    if (!lineage.targetIncluded) {
      return failure(
        'SESSION_NOT_IN_LINEAGE',
        `Session ${requested} is not in the lineage of the current session ${sessionId}.`,
        { currentSessionId: sessionId, targetSessionId: requested },
      )
    }

    const snapshot = await readSessionSnapshot(sessionQuery, requested)
    const selectionArgs = {
      ...(seq !== undefined ? { seq } : {}),
      ...(fromSeq !== undefined ? { fromSeq } : {}),
      ...(toSeq !== undefined ? { toSeq } : {}),
      ...(types ? { types } : {}),
    }
    const selection = selectExtractEvents(snapshot.events, selectionArgs)
    if (selection.error) {
      return failure(selection.error, selection.message ?? 'Could not select events for extraction.', selection.details)
    }
    const extraction = buildExtractResult(requested, selection.scope, {
      ...(maxChars !== undefined ? { maxChars } : {}),
      ...(charOffset !== undefined ? { charOffset } : {}),
    }, { maxExtractChars: config.maxExtractChars })
    if (extraction.error) {
      return failure(extraction.error, extraction.message ?? 'Could not extract events.', extraction.details)
    }
    return {
      ok: true,
      ...extraction,
      targetSessionId: requested,
      totalEvents: snapshot.events.length,
      selectionNote: selection.selectionNote ?? null,
      hint: 'Extraction is read-only. Text may be truncated by max_chars; use char_offset or narrower ranges to page through it.',
    }
  }

  // -------------------------------------------------------------- search

  async function handleSearch(args, exec) {
    const { sessionId } = sessionContextOf(exec)
    const query = stringArg(args.query, 'query', { required: true })
    if (query.trim().length === 0) {
      throw storeError('INVALID_ARGUMENT', 'query must contain non-whitespace text', { argument: 'query' }, ARG_ERROR_HINT)
    }
    if (query.length > 500) {
      throw storeError('INVALID_ARGUMENT', 'query must be at most 500 characters', { argument: 'query' }, ARG_ERROR_HINT)
    }
    const requested = stringArg(args.session_id, 'session_id') ?? null
    const allLineage = booleanArg(args.all_lineage, 'all_lineage', false)
    if (allLineage && requested) {
      throw storeError('INVALID_ARGUMENT', 'Use either session_id or all_lineage=true, not both', { argument: 'session_id' }, ARG_ERROR_HINT)
    }
    const regex = booleanArg(args.regex, 'regex', false)
    const caseSensitive = booleanArg(args.case_sensitive, 'case_sensitive', false)
    const maxResults = integerArg(args.max_results, 'max_results', { min: 1, max: 100, required: false, fallback: 20 })
    const fromSeq = integerArg(args.from_seq, 'from_seq', { min: 0, required: false })
    const toSeq = integerArg(args.to_seq, 'to_seq', { min: 0, required: false })
    if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq) {
      throw storeError('INVALID_ARGUMENT', 'from_seq must be <= to_seq', { argument: 'from_seq' }, ARG_ERROR_HINT)
    }
    const types = stringListArg(args.types, 'types')

    let sessionIds
    let lineageSessionCount = 1
    let lineageTruncated = false
    if (allLineage) {
      const lineage = await readLineage(store, sessionId, sessionId)
      lineageSessionCount = lineage.nodeIds.length
      lineageTruncated = lineageSessionCount > 50
      sessionIds = lineage.nodeIds.slice(0, 50)
    } else {
      const target = requested ?? sessionId
      const lineage = await readLineage(store, sessionId, target)
      if (!lineage.targetIncluded) {
        return failure(
          'SESSION_NOT_IN_LINEAGE',
          `Session ${target} is not in the lineage of the current session ${sessionId}.`,
          { currentSessionId: sessionId, targetSessionId: target },
        )
      }
      sessionIds = [target]
    }

    const searchArgs = {
      query,
      regex,
      caseSensitive,
      ...(types ? { types } : {}),
      ...(fromSeq !== undefined ? { fromSeq } : {}),
      ...(toSeq !== undefined ? { toSeq } : {}),
      maxResults: Math.min(maxResults, 100),
      signal: exec?.signal,
    }
    const searched = []
    const sessionErrors = []
    const combined = []
    let totalMatches = 0
    let searchTruncated = false
    for (const id of sessionIds) {
      let snapshot
      try {
        snapshot = await readSessionSnapshot(sessionQuery, id)
      } catch (error) {
        sessionErrors.push({ sessionId: id, code: error?.code ?? null, message: errorMessage(error) })
        continue
      }
      const result = searchEvents(snapshot.events, searchArgs)
      if (result.error) {
        return failure(result.error, result.message ?? 'Could not search session events.', result.details)
      }
      searched.push(id)
      totalMatches += result.totalMatches
      if (result.truncated) searchTruncated = true
      for (const match of result.matches) {
        combined.push({ sessionId: id, ...match })
      }
    }
    const matches = combined.slice(0, maxResults)
    const truncated = searchTruncated || combined.length > maxResults
    return {
      ok: true,
      query,
      mode: { regex, caseSensitive },
      allLineage,
      lineageSessionCount,
      lineageTruncated,
      searchedSessionIds: searched,
      sessionErrors,
      totalMatches,
      returned: matches.length,
      truncated,
      matches,
      hint: matches.length > 0
        ? 'Use context_history_extract with session_id and seq to read a full event, or from_seq/to_seq for a range. Reasoning blocks are excluded from search text.'
        : (lineageTruncated
          ? `No event text matched in the first 50 of ${lineageSessionCount} lineage sessions. Search a specific session_id or narrow the lineage; lineage search is capped at 50 sessions.`
          : 'No event text matched. Broaden the query, clear types/seq filters, or set all_lineage=true to search ancestors and descendants.'),
    }
  }

  return { handleOutline, handleExtract, handleSearch }
}
