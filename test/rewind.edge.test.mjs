import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHarness, TOOL_NAMES } from './harness.mjs'

async function setupTwoTurns(host) {
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Create a.txt with v1')
  await host.appendAssistant('s1', 'Creating the file.')
  await host.runMutatingTool('s1', {
    callId: 'call-1',
    mutate: async (workspace) => fs.writeFile(path.join(workspace, 'a.txt'), 'v1'),
  })
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  await host.settle()
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 2 } })
  await host.appendUser('s1', 'Change a.txt to v2')
  await host.runMutatingTool('s1', {
    callId: 'call-2',
    mutate: async (workspace) => fs.writeFile(path.join(workspace, 'a.txt'), 'v2'),
  })
  await host.appendAssistant('s1', 'Changed it to v2.')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 2, reason: 'completed' } })
  await host.settle()
}

test('before-user rewind keeps the turn boundary but drops the target user message', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  await setupTwoTurns(host)

  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 7, restore_files: true }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  assert.equal(prep.boundary.kind, 'before-user')
  assert.equal(prep.forkAtSeq, 6)
  assert.ok(prep.discarded.typeCounts['user/message'] >= 1)
  assert.ok(prep.notes.some((note) => note.includes('seq 7')))

  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  const childId = branch.branch.sessionId
  const child = host.session(childId)
  assert.equal(child.events.filter((event) => event.seq <= 6).length, 7)
  assert.equal(child.inheritedEventCount, 7)
  assert.ok(child.events.some((event) => event.type === 'turn/start' && event.seq === 6))
  assert.ok(!child.events.some((event) => event.seq === 7 && event.type === 'user/message'))

  const restored = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, childId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(await host.readFile('a.txt'), 'v1')
})

test('workspace drift is blocked at prepare and can be explicitly overridden', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  await setupTwoTurns(host)

  await host.writeFile('a.txt', 'external-change')
  const blocked = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'WORKSPACE_DRIFT')
  assert.equal(blocked.error.details.drift.hasDrift, true)
  assert.ok(blocked.error.hint.includes('overwrite_drift'))

  const allowed = await host.callTool(TOOL_NAMES.prepare, {
    target_seq: 5,
    restore_files: true,
    overwrite_drift: true,
  }, 's1')
  assert.equal(allowed.ok, true, JSON.stringify(allowed))
  assert.equal(allowed.drift.overwritten, true)
  assert.equal(allowed.workspace.workspaceDigestAtPrepare, allowed.workspace.workspaceDigestAtPrepare)
})

test('restore-time drift requires overwrite_drift and preserves plan after refusal', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  await setupTwoTurns(host)

  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  const childId = branch.branch.sessionId

  await host.writeFile('a.txt', 'sneaky-edit')
  const refused = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, childId)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'WORKSPACE_DRIFT')
  assert.equal(await host.readFile('a.txt'), 'sneaky-edit')
  const planAfterRefusal = await host.runtime.store.readPlan(prep.planId)
  assert.equal(planAfterRefusal.status, 'branched')

  const override = await host.callTool(TOOL_NAMES.commit, {
    phase: 'restore',
    plan_id: prep.planId,
    overwrite_drift: true,
  }, childId)
  assert.equal(override.ok, true, JSON.stringify(override))
  assert.equal(await host.readFile('a.txt'), 'v1')
})

test('a failed fork leaves the plan prepared and can be retried', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  await setupTwoTurns(host)
  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))

  const originalFork = host.fork.bind(host)
  host.fork = async () => {
    throw new Error('simulated fork outage')
  }
  const failed = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'FORK_FAILED')
  let plan = await host.runtime.store.readPlan(prep.planId)
  assert.equal(plan.status, 'prepared')
  assert.equal(plan.branchError.code, 'FORK_FAILED')

  host.fork = originalFork
  const retry = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.branch.sessionId, 'child-1')
  plan = await host.runtime.store.readPlan(prep.planId)
  assert.equal(plan.status, 'committed')
})

test('a failing pre-tool snapshot blocks a mutating tool by default', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Create a.txt')
  await host.writeFile('a.txt', 'before')

  const original = host.runtime.snapshotter.takeSnapshot.bind(host.runtime.snapshotter)
  host.runtime.snapshotter.takeSnapshot = async () => {
    throw new Error('simulated scan failure')
  }
  const denied = await host.runMutatingTool('s1', {
    callId: 'call-denied',
    mutate: async (workspace) => fs.writeFile(path.join(workspace, 'a.txt'), 'changed'),
  })
  assert.equal(denied.denied, true)
  assert.equal(denied.executed, false)
  assert.equal(denied.decision.info.code, 'PRE_SNAPSHOT_FAILED')
  assert.equal(await host.readFile('a.txt'), 'before')

  const records = await host.runtime.store.listCallRecords('s1')
  const skipped = records.find((record) => record.callId === 'call-denied')
  assert.ok(skipped)
  assert.equal(skipped.skipped, true)

  // With snapshots working again, later mutating calls and rewinds are fine.
  host.runtime.snapshotter.takeSnapshot = original
  await host.runMutatingTool('s1', {
    callId: 'call-allowed',
    mutate: async (workspace) => fs.writeFile(path.join(workspace, 'a.txt'), 'after'),
  })
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  await host.settle()
  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
})

test('failurePolicy=gap allows a call after a failed pre-snapshot and recovers coverage post-tool', async (t) => {
  const host = await createHarness({ config: { failurePolicy: 'gap' } })
  t.after(() => host.close())
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Create a.txt')
  await host.writeFile('a.txt', 'before')

  const original = host.runtime.snapshotter.takeSnapshot.bind(host.runtime.snapshotter)
  let failures = 0
  host.runtime.snapshotter.takeSnapshot = async (options) => {
    if (options.trigger === 'pre-tool') {
      failures += 1
      throw new Error('simulated pre-scan failure')
    }
    return original(options)
  }
  const result = await host.runMutatingTool('s1', {
    callId: 'call-gap',
    mutate: async (workspace) => fs.writeFile(path.join(workspace, 'a.txt'), 'after'),
  })
  assert.equal(failures, 1)
  assert.equal(result.denied, false)
  assert.equal(result.executed, true)
  assert.equal(await host.readFile('a.txt'), 'after')

  const records = await host.runtime.store.listCallRecords('s1')
  const record = records.find((item) => item.callId === 'call-gap')
  assert.ok(record)
  assert.equal(record.ok, true)
  assert.ok(record.snapshotId)
  const checkpoints = await host.runtime.store.listCheckpoints('s1')
  assert.ok(checkpoints.some((checkpoint) => checkpoint.trigger === 'pre-tool' && checkpoint.state === 'gap'))
})
