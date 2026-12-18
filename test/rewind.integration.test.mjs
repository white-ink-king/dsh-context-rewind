import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHarness, TOOL_NAMES } from './harness.mjs'

async function writeViaTool(host, sessionId, callId, content) {
  return host.runMutatingTool(sessionId, {
    callId,
    name: 'write',
    mutate: async (workspace) => {
      await fs.writeFile(path.join(workspace, 'a.txt'), content)
    },
  })
}

async function twoTurnFixture() {
  const host = await createHarness()
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Create a.txt with v1')
  await host.appendAssistant('s1', 'Creating the file.')
  await writeViaTool(host, 's1', 'call-1', 'v1')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  await host.settle()

  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 2 } })
  await host.appendUser('s1', 'Change a.txt to v2')
  await writeViaTool(host, 's1', 'call-2', 'v2')
  await host.appendAssistant('s1', 'Changed it to v2.')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 2, reason: 'completed' } })
  await host.settle()
  return host
}

test('outline and extract expose history without changing the session', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const outline = await host.callTool(TOOL_NAMES.outline, { limit: 100 }, 's1')
  assert.equal(outline.ok, true)
  assert.equal(outline.targetSessionId, 's1')
  assert.equal(outline.lineage.nodes[0].sessionId, 's1')
  const boundarySeqs = outline.boundaries.items.map((boundary) => boundary.seq)
  assert.ok(boundarySeqs.includes(5), 'turn 1 end should be a stable boundary')
  assert.ok(boundarySeqs.includes(7), 'before-user seq 7 should be a stable boundary')

  const extraction = await host.callTool(TOOL_NAMES.extract, { seq: 7 }, 's1')
  assert.equal(extraction.ok, true)
  assert.match(JSON.stringify(extraction.items), /Change a\.txt to v2/)
  assert.equal(host.session('s1').events.length, 12)
})

test('tool results are lossless JSON (no undefined object fields)', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const results = [
    await host.callTool(TOOL_NAMES.outline, { limit: 100 }, 's1'),
    await host.callTool(TOOL_NAMES.extract, { seq: 7 }, 's1'),
    await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: false }, 's1'),
  ]
  for (const result of results) {
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  }
})

test('prepare, branch and restore rewind conversation and workspace exactly', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  assert.equal(prep.status, 'prepared')
  assert.equal(prep.forkAtSeq, 5)
  assert.equal(prep.restoreFiles, true)
  assert.equal(prep.coverage.required, true)
  assert.equal(prep.coverage.ok, true)
  assert.ok(prep.checkpoint?.id)
  assert.ok(prep.checkpoint.anchorSeq <= 5)
  assert.ok(prep.discarded.nonReadOnlyCalls.some((call) => call.callId === 'call-2'))
  assert.equal(prep.discarded.fromSeq, 6)
  assert.equal(prep.discarded.toSeq, 11)
  assert.ok(prep.diffPreview.totalEntries > 0, 'target and current workspaces differ')

  // A plan alone does not mutate the session or files.
  assert.equal((await host.readFile('a.txt')), 'v2')
  assert.equal(host.session('s1').events.length, 12)

  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  assert.equal(branch.phase, 'branch')
  assert.equal(branch.alreadyBranched, false)
  assert.equal(branch.filesRestore, 'pending')
  const childId = branch.branch.sessionId
  assert.match(childId, /^child-/)
  assert.equal(branch.branch.cutSeq, 5)
  assert.equal(branch.branch.inheritedEventCount, 6)
  assert.equal(host.concludedTurns, 1)
  assert.equal((await host.readFile('a.txt')), 'v2')

  const child = host.session(childId)
  assert.equal(child.header.isSeeded, true)
  assert.equal(child.inheritedEventCount, 6)
  assert.equal(child.events.length, 7)
  assert.equal(child.events.at(-1).type, 'session/end-seed')
  assert.equal((await host.runtime.store.readBindings()).edges.length, 1)
  const retired = await host.runtime.store.readRetired('s1')
  assert.equal(retired.childSessionId, childId)
  assert.equal(retired.planId, prep.planId)

  // A retired source session cannot execute mutating tools through the hooks.
  const denied = await host.runMutatingTool('s1', {
    callId: 'call-after-retire',
    mutate: async (workspace) => {
      await fs.writeFile(path.join(workspace, 'a.txt'), 'must-not-happen')
    },
  })
  assert.equal(denied.denied, true)
  assert.equal(denied.executed, false)
  assert.equal((await host.readFile('a.txt')), 'v2')
  assert.ok(host.logs.length >= 0)

  // Repeating branch commit is idempotent and does not fork again.
  const again = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(again.ok, true)
  assert.equal(again.alreadyBranched, true)
  assert.equal(again.branch.sessionId, childId)
  assert.equal(host.concludedTurns, 1)

  const restored = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, childId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(restored.phase, 'restore')
  assert.equal(restored.alreadyRestored, false)
  assert.equal(restored.status, 'committed')
  assert.equal((await host.readFile('a.txt')), 'v1')

  const restoredAgain = await host.callTool(TOOL_NAMES.commit, { phase: 'restore' }, childId)
  assert.equal(restoredAgain.ok, true)
  assert.equal(restoredAgain.alreadyRestored, true)
  assert.equal(restoredAgain.planId, prep.planId)

  const plan = await host.runtime.store.readPlan(prep.planId)
  assert.equal(plan.status, 'committed')
  assert.equal(plan.filesRestore, 'restored')
  assert.equal(plan.restore.ok, true)
})

test('restore_files=false branches history without touching files', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())

  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  assert.equal(prep.checkpoint, null)
  assert.equal(prep.coverage.required, false)
  assert.equal(prep.filesRestore, 'skipped')

  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  assert.equal(branch.status, 'committed')
  assert.equal(branch.filesRestore, 'skipped')
  assert.equal((await host.readFile('a.txt')), 'v2')
  const childId = branch.branch.sessionId

  const restore = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, childId)
  assert.equal(restore.ok, false)
  assert.equal(restore.error.code, 'NOTHING_TO_RESTORE')
})

test('prepare rejects an explicit checkpoint that does not cover a later mutating call', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())
  const records = await host.runtime.store.listCallRecords('s1')
  const first = records.find((record) => record.callId === 'call-1')
  assert.ok(first?.checkpointId, 'first mutating call should have a post-tool checkpoint')

  const result = await host.callTool(TOOL_NAMES.prepare, {
    target_seq: 11,
    checkpoint_id: first.checkpointId,
    restore_files: true,
  }, 's1')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'CHECKPOINT_GAP')
  assert.ok(result.error.hint)
})

test('apply registers the bundled context-rewind skill with usable metadata', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())

  assert.equal(host.registeredSkills.length, 1)
  const skill = host.registeredSkills[0]
  assert.equal(skill.name, 'context-rewind')
  assert.equal(skill.source, 'bundled')
  assert.equal(skill.provider, 'context-rewind')
  assert.equal(skill.invocation.modelInvocable, true)
  assert.equal(skill.invocation.userInvocable, true)
  assert.ok(skill.description.includes('精确回溯'))
  assert.ok(skill.content.startsWith('# Context Rewind'))
  assert.ok(!skill.content.startsWith('---'))
  assert.equal(skill.resourceBase.kind, 'directory')
  assert.equal(skill.resourceBase.path, path.dirname(skill.path))
  assert.ok(path.isAbsolute(skill.path))

  await host.close()
  assert.deepEqual(host.unregisteredSkills, ['context-rewind'])
})
