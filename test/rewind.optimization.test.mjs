import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHarness, TOOL_NAMES } from './harness.mjs'
import { RewindStore } from '../lib/store.js'
import { scanWorkspace } from '../lib/scan.js'
import { sealObject } from '../lib/util.js'
import { compactOutlineRecords, isReadOnlyTool } from '../lib/session-analysis.js'

async function writeViaTool(host, sessionId, callId, content, relPath = 'a.txt') {
  return host.runMutatingTool(sessionId, {
    callId,
    name: 'write',
    mutate: async (workspace) => {
      const file = path.join(workspace, relPath)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, content)
    },
  })
}

async function twoTurnFixture() {
  const host = await createHarness()
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Create a.txt with v1')
  await host.appendAssistant('s1', 'Creating the file, alpha decision.')
  await writeViaTool(host, 's1', 'call-1', 'v1')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  await host.settle()

  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 2 } })
  await host.appendUser('s1', 'Change a.txt to v2')
  await writeViaTool(host, 's1', 'call-2', 'v2')
  await host.appendAssistant('s1', 'Changed it to v2, beta decision.')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 2, reason: 'completed' } })
  await host.settle()
  return host
}

test('snapshots use shared immutable trees, remain backward compatible with v1, and GC orphan trees', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-context-rewind-store-'))
  try {
    const workspace = path.join(root, 'workspace')
    const other = path.join(root, 'other')
    await fs.mkdir(workspace, { recursive: true })
    await fs.mkdir(other, { recursive: true })
    await fs.writeFile(path.join(workspace, 'a.txt'), 'v1')
    await fs.writeFile(path.join(other, 'b.txt'), 'orphan')
    const store = new RewindStore(path.join(root, 'data'))
    await store.init()

    const scan1 = await scanWorkspace([workspace], { store, dataDir: store.dataDir })
    const scanOther = await scanWorkspace([other], { store, dataDir: store.dataDir })
    const snap1 = await store.saveSnapshot({
      sessionId: 's1', anchorSeq: 3, coversThroughSeq: 3, trigger: 'post-tool', reason: 'test', workspace: scan1,
    })
    assert.equal(snap1.schemaVersion, 2)
    assert.equal(snap1.treeDigest, scan1.treeDigest)
    const snapshotFile = path.join(store.snapshotsDir, `${snap1.id}.json`)
    const meta = JSON.parse(await fs.readFile(snapshotFile, 'utf8'))
    assert.equal(meta.schemaVersion, 2)
    assert.equal(meta.treeDigest, scan1.treeDigest)
    assert.equal(meta.workspace, undefined, 'v2 snapshot metadata must not inline the scanned workspace')
    await fs.access(path.join(store.treesDir, `${scan1.treeDigest}.json`))

    const loaded = await store.readSnapshot(snap1.id)
    assert.deepEqual(loaded.workspace, scan1)

    // Unsigned/legacy v1 snapshots with an inline workspace still load.
    const legacyId = 'snap_legacy_inline'
    const legacy = sealObject({
      schemaVersion: 1,
      kind: 'snapshot',
      id: legacyId,
      sessionId: 's1',
      anchorSeq: 3,
      coversThroughSeq: 3,
      trigger: 'post-tool',
      reason: 'legacy',
      createdAt: Date.now(),
      workspace: scan1,
    })
    await fs.writeFile(path.join(store.snapshotsDir, `${legacyId}.json`), JSON.stringify(legacy))
    const loadedLegacy = await store.readSnapshot(legacyId)
    assert.deepEqual(loadedLegacy.workspace, scan1)

    // GC removes the unreferenced tree and its unreferenced content blobs.
    await store.saveTree(scanOther)
    assert.ok(await fs.stat(path.join(store.treesDir, `${scanOther.treeDigest}.json`)))
    const dry = await store.gcBlobs({ dryRun: true })
    assert.ok(dry.orphanTrees.includes(scanOther.treeDigest))
    const gc = await store.gcBlobs()
    assert.equal(gc.treesRemoved, 1)
    await assert.rejects(fs.access(path.join(store.treesDir, `${scanOther.treeDigest}.json`)))
    await fs.access(path.join(store.treesDir, `${scan1.treeDigest}.json`))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('concurrent content-addressed tree writes tolerate races and leave one valid tree', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-context-rewind-race-'))
  try {
    const workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(path.join(workspace, 'a.txt'), 'v1')
    const store = new RewindStore(path.join(root, 'data'))
    await store.init()
    const scanned = await scanWorkspace([workspace], { store, dataDir: store.dataDir })
    const treeFile = path.join(store.treesDir, `${scanned.treeDigest}.json`)

    // Remove any pre-existing file so every caller races to create the same tree.
    await fs.rm(treeFile, { force: true })
    const results = await Promise.all(Array.from({ length: 12 }, () => store.saveTree(scanned)))
    assert.ok(results.every((result) => result.digest === scanned.treeDigest))
    assert.ok(results.every((result) => typeof result.reused === 'boolean'))
    const onDisk = JSON.parse(await fs.readFile(treeFile, 'utf8'))
    assert.equal(onDisk.digest, scanned.treeDigest)
    assert.equal(onDisk.workspace.treeDigest, scanned.treeDigest)
    assert.equal(onDisk.workspace.roots[0].entries.find((entry) => entry.path === 'a.txt').sha256.length, 64)

    // Snapshot metadata written by the racers is all readable and shares this tree.
    const snapshots = await Promise.all(Array.from({ length: 8 }, (_, index) => store.saveSnapshot({
      sessionId: 's-race', anchorSeq: index, coversThroughSeq: index, trigger: 'post-tool', reason: 'race', workspace: scanned,
    })))
    for (const snapshot of snapshots) {
      const loaded = await store.readSnapshot(snapshot.id)
      assert.equal(loaded.workspace.treeDigest, scanned.treeDigest)
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('snapshotter reuses a snapshot only inside the same session when the tree digest is unchanged', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const snapshotter = host.runtime.snapshotter
  const config = host.runtime.store
  const scanCalls = []
  const first = await snapshotter.takeSnapshot({
    sessionId: 's1', cwd: host.workspace, anchorSeq: 12, coversThroughSeq: 12,
    trigger: 'post-tool', reason: 'reuse-one', useCache: true, failureMode: 'throw',
  })
  assert.equal(first.ok, true)
  const filesBefore = (await config.listSnapshotFiles()).length
  const second = await snapshotter.takeSnapshot({
    sessionId: 's1', cwd: host.workspace, anchorSeq: 13, coversThroughSeq: 13,
    trigger: 'post-tool', reason: 'reuse-two', useCache: true, failureMode: 'throw',
  })
  assert.equal(second.ok, true)
  assert.equal(second.reused, true)
  assert.equal(second.snapshot.id, first.snapshot.id)
  assert.notEqual(second.checkpoint.id, first.checkpoint.id)
  assert.equal(second.checkpoint.extra.reusedSnapshot, true)
  assert.equal((await config.listSnapshotFiles()).length, filesBefore, 'reuse must not create another snapshot file')
  scanCalls.push(await snapshotter.takeSnapshot({
    sessionId: 's1', cwd: host.workspace, anchorSeq: 14, coversThroughSeq: 14,
    trigger: 'post-tool', reason: 'reuse-three', useCache: true, failureMode: 'throw',
  }))
  assert.equal(scanCalls[0].reused, true)
  assert.equal(scanCalls[0].snapshot.id, first.snapshot.id)

  // Another session must not borrow s1's snapshot even with an identical tree.
  host.createSession('s2')
  const otherSession = await snapshotter.takeSnapshot({
    sessionId: 's2', cwd: host.workspace, anchorSeq: 0, coversThroughSeq: 0,
    trigger: 'post-tool', reason: 'first-in-s2', useCache: true, failureMode: 'throw',
  })
  assert.equal(otherSession.ok, true)
  assert.equal(otherSession.reused, false)
  assert.notEqual(otherSession.snapshot.id, first.snapshot.id)
  assert.equal(otherSession.snapshot.sessionId, 's2')
  assert.equal(otherSession.snapshot.treeDigest, scanCalls[0].snapshot.treeDigest)
})

test('context_history_search finds text, respects regex/types/filters, excludes reasoning, and can search the lineage', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const found = await host.callTool(TOOL_NAMES.search, { query: 'decision' }, 's1')
  assert.equal(found.ok, true, JSON.stringify(found))
  assert.ok(found.totalMatches >= 2)
  assert.ok(found.matches.some((match) => match.seq === 2 && match.type === 'assistant/message'))
  assert.ok(found.matches.some((match) => match.seq === 10 && match.type === 'assistant/message'))
  assert.ok(found.matches[0].snippets[0].includes('alpha decision'))

  const byType = await host.callTool(TOOL_NAMES.search, { query: 'di[a-z]+', regex: true, types: ['assistant/message'] }, 's1')
  assert.equal(byType.ok, true, JSON.stringify(byType))
  assert.ok(byType.matches.every((match) => match.type === 'assistant/message'))

  const regexError = await host.callTool(TOOL_NAMES.search, { query: '[', regex: true }, 's1')
  assert.equal(regexError.ok, false)
  assert.equal(regexError.error.code, 'INVALID_REGEX')

  const invalidCombo = await host.callTool(TOOL_NAMES.search, { query: 'v2', session_id: 's1', all_lineage: true }, 's1')
  assert.equal(invalidCombo.ok, false)
  assert.equal(invalidCombo.error.code, 'INVALID_ARGUMENT')

  // Reasoning-only text is not searchable; visible assistant text is.
  await host.appendEvent('s1', {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'private-keyword-only-in-reasoning' },
      { type: 'text', text: 'visible answer' },
    ] } },
  })
  const hidden = await host.callTool(TOOL_NAMES.search, { query: 'private-keyword-only-in-reasoning' }, 's1')
  assert.equal(hidden.ok, true)
  assert.equal(hidden.totalMatches, 0)
  const visible = await host.callTool(TOOL_NAMES.search, { query: 'visible answer' }, 's1')
  assert.equal(visible.ok, true)
  assert.equal(visible.totalMatches, 1)

  // Branch at turn 1: the child prefix has no v2, but all_lineage reaches the ancestor.
  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(prep.ok, true)
  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true)
  const childId = branch.branch.sessionId
  const own = await host.callTool(TOOL_NAMES.search, { query: 'v2' }, childId)
  assert.equal(own.ok, true)
  assert.equal(own.totalMatches, 0)
  const lineage = await host.callTool(TOOL_NAMES.search, { query: 'v2', all_lineage: true }, childId)
  assert.equal(lineage.ok, true, JSON.stringify(lineage))
  assert.ok(lineage.searchedSessionIds.includes('s1'))
  assert.ok(lineage.searchedSessionIds.includes(childId))
  assert.ok(lineage.matches.some((match) => match.sessionId === 's1' && match.seq === 7))
})

test('compact outline keeps accurate stable boundaries while compacting records and lists', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())
  const full = await host.callTool(TOOL_NAMES.outline, { limit: 100 }, 's1')
  const compact = await host.callTool(TOOL_NAMES.outline, { limit: 100, compact: true }, 's1')
  assert.equal(full.ok, true)
  assert.equal(compact.ok, true)
  assert.equal(compact.compact, true)
  assert.equal(full.compact, false)
  assert.ok(compact.lineage.nodes.length <= full.lineage.nodes.length)
  assert.ok(compact.boundaries.items.length <= 20)
  assert.ok(compact.turns.items.length <= 15)
  assert.ok(compact.boundaries.items.some((boundary) => boundary.seq === 5 && boundary.stable))
  assert.ok(compact.boundaries.items.some((boundary) => boundary.seq === 7 && boundary.stable))

  const grouped = compactOutlineRecords([
    { seq: 1, type: 'step/start', preview: 'a'.repeat(200) },
    { seq: 2, type: 'step/start', preview: 'b'.repeat(200) },
    { seq: 3, type: 'user/message', preview: 'c'.repeat(300) },
  ])
  assert.equal(grouped[0].kind, 'run')
  assert.equal(grouped[0].count, 2)
  assert.equal(grouped[0].fromSeq, 1)
  assert.equal(grouped[0].toSeq, 2)
  assert.ok(grouped[0].preview.length <= 81)
  assert.ok(grouped[1].preview.length <= 141)
})

test('context_history_extract on a single event reads only the requested session, not every lineage node', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())
  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(prep.ok, true)
  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true)
  const childId = branch.branch.sessionId

  const query = host.ctx.sessionQuery
  const original = query.readSession
  const reads = []
  query.readSession = async (id) => {
    reads.push(id)
    return original(id)
  }
  try {
    const result = await host.callTool(TOOL_NAMES.extract, { seq: 1 }, childId)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.match(JSON.stringify(result.items), /Create a\.txt with v1/)
    assert.ok(reads.length >= 1)
    assert.deepEqual([...new Set(reads)], [childId], 'single-event extraction must not read ancestor sessions')
  } finally {
    query.readSession = original
  }
})

test('context_rewind performs prepare+branch+restore in one call and switches via returned branch id', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const result = await host.callTool(TOOL_NAMES.rewind, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.oneStep, true)
  assert.equal(result.phase, 'complete')
  assert.equal(result.planId, result.plan.planId)
  assert.match(result.branchSessionId, /^child-/)
  assert.equal(result.branch.branch.sessionId, result.branchSessionId)
  assert.equal(result.next.action, 'switch_session')
  assert.equal(result.next.branchSessionId, result.branchSessionId)
  assert.equal(result.next.requiresSessionSwitch, true)
  assert.equal(host.concludedTurns, 1, 'the source turn is concluded once after branch creation')
  assert.equal(await host.readFile('a.txt'), 'v1')
  assert.equal((await host.runtime.store.readRetired('s1')).childSessionId, result.branchSessionId)
  const child = host.session(result.branchSessionId)
  assert.equal(child.events.at(-1).type, 'session/end-seed')
  assert.equal(child.inheritedEventCount, 6)
  const plan = await host.runtime.store.readPlan(result.planId)
  assert.equal(plan.status, 'committed')
  assert.equal(plan.filesRestore, 'restored')

  // A restored branch is stable: a repeat restore call is idempotent.
  const again = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: result.planId }, result.branchSessionId)
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.alreadyRestored, true)
})

test('context_rewind with restore_files=false only branches the conversation', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())
  const result = await host.callTool(TOOL_NAMES.rewind, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.phase, 'branched')
  assert.equal(result.branch.filesRestore, 'skipped')
  assert.equal(result.restore, null)
  assert.equal(await host.readFile('a.txt'), 'v2')
  assert.equal(result.next.action, 'switch_session')
})

test('context_rewind reports a created branch when file restore is blocked by drift, then retry succeeds in the branch', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  // Simulate a workspace edit between prepare and restore inside the one-step call.
  const originalFork = host.fork.bind(host)
  host.fork = async (request) => {
    const result = await originalFork(request)
    await fs.writeFile(path.join(host.workspace, 'a.txt'), 'external-drift')
    return result
  }

  const result = await host.callTool(TOOL_NAMES.rewind, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.phase, 'branch_created_restore_failed')
  assert.equal(result.error.code, 'WORKSPACE_DRIFT')
  assert.match(result.branchSessionId, /^child-/)
  assert.equal(result.next.action, 'switch_session_then_restore')
  assert.equal(result.next.branchSessionId, result.branchSessionId)
  assert.equal(await host.readFile('a.txt'), 'external-drift')
  assert.equal(host.session('s1').header.isSeeded, undefined, 'source session must not become the branch')
  assert.equal((await host.runtime.store.readRetired('s1')).childSessionId, result.branchSessionId)
  assert.equal(host.concludedTurns, 1)

  // With explicit overwrite_drift=true in the branch session, restore succeeds.
  host.fork = originalFork
  const retry = await host.callTool(TOOL_NAMES.commit, {
    phase: 'restore', plan_id: result.planId, overwrite_drift: true,
  }, result.branchSessionId)
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.status, 'committed')
  assert.equal(await host.readFile('a.txt'), 'v1')
})

test('read-only tool classification supports wildcards and no longer treats context_rewind_commit as read-only', () => {
  assert.equal(isReadOnlyTool('read'), true)
  assert.equal(isReadOnlyTool('context_rewind_commit'), false)
  assert.equal(isReadOnlyTool('context_rewind'), false)
  assert.equal(isReadOnlyTool('context_history_search', ['context_history_*']), true)
  assert.equal(isReadOnlyTool('mcp__docs__get_page', ['mcp__docs__*']), true)
  assert.equal(isReadOnlyTool('mcp__docs__write_page', ['mcp__docs__*']), true, 'wildcard is a caller-declared policy')
  assert.equal(isReadOnlyTool('mcp__other__get_page', ['mcp__docs__*']), false)
  assert.equal(isReadOnlyTool('write', ['read']), false)
  assert.equal(isReadOnlyTool('read', [42, null, '']), true)
})
