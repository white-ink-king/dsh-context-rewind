import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHarness, TOOL_NAMES } from './harness.mjs'
import { reconcileBranchingPlans } from '../lib/tools.js'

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

function crashController() {
  const points = new Set()
  const seen = []
  const injector = async (point) => {
    seen.push(point)
    return points.has(point) ? 'crash' : undefined
  }
  return { injector, points, seen }
}

async function reconcile(host) {
  return reconcileBranchingPlans({
    store: host.runtime.store,
    snapshotter: host.runtime.snapshotter,
    sessionQuery: host.ctx.sessionQuery,
    sessionController: host.ctx.sessionController,
    config: host.runtime.config,
    logger: host.ctx.logger,
  })
}

async function preparedPlan(host) {
  await setupTwoTurns(host)
  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  return prep.planId
}

test('a crash after marking branching fails cleanly during startup reconciliation', async (t) => {
  const crash = crashController()
  const host = await createHarness({ config: { faultInjector: crash.injector } })
  t.after(() => host.close())
  const planId = await preparedPlan(host)

  crash.points.add('branch:after-mark')
  const crashed = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
  assert.equal(crashed.ok, false)
  let plan = await host.runtime.store.readPlan(planId)
  assert.equal(plan.status, 'branching')
  assert.equal(plan.branch?.sessionId, undefined)
  assert.equal(host.nextChild, 1, 'the fork must not run after the mark crash')

  crash.points.clear()
  const results = await reconcile(host)
  assert.deepEqual(results.map((item) => item.status), ['branch_failed'])
  plan = await host.runtime.store.readPlan(planId)
  assert.equal(plan.status, 'branch_failed')
  assert.equal(plan.branch.verified, false)
  assert.equal((await host.runtime.store.readBindings()).edges.length, 0)
  assert.equal(await host.runtime.store.readRetired('s1'), null)

  const retry = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
  assert.equal(retry.ok, false)
  assert.equal(retry.error.code, 'PLAN_BRANCH_FAILED')
  assert.equal(host.nextChild, 1, 'a failed plan must never fork twice')
})

test('a crash after fork is resumed at startup without duplicating the branch', async (t) => {
  const crash = crashController()
  const host = await createHarness({ config: { faultInjector: crash.injector } })
  t.after(() => host.close())
  const planId = await preparedPlan(host)

  crash.points.add('branch:after-fork')
  const crashed = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
  assert.equal(crashed.ok, false)
  let plan = await host.runtime.store.readPlan(planId)
  assert.equal(plan.status, 'branching')
  assert.equal(plan.branch.sessionId, 'child-1')
  assert.equal(plan.branch.verified, false)
  assert.equal((await host.runtime.store.readBindings()).edges.length, 0)

  crash.points.clear()
  const results = await reconcile(host)
  assert.deepEqual(results.map((item) => item.status), ['committed'])
  plan = await host.runtime.store.readPlan(planId)
  assert.equal(plan.status, 'committed')
  assert.equal(plan.branch.verified, true)
  assert.equal(plan.branch.sessionId, 'child-1')
  assert.equal((await host.runtime.store.readBindings()).edges.length, 1)
  assert.equal((await host.runtime.store.readRetired('s1')).childSessionId, 'child-1')
  assert.equal(host.session('child-1').inheritedEventCount, plan.forkAtSeq + 1)

  const again = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.alreadyBranched, true)
  assert.equal(again.branch.sessionId, 'child-1')
  assert.equal(host.nextChild, 2)
})

test('a crash during reconciliation can be retried idempotently', async (t) => {
  const crash = crashController()
  const host = await createHarness({ config: { faultInjector: crash.injector } })
  t.after(() => host.close())
  const planId = await preparedPlan(host)

  crash.points.add('branch:after-fork')
  await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
  crash.points.clear()
  crash.points.add('branch:reconcile:after-bindings')
  const interrupted = await reconcile(host)
  assert.equal(interrupted[0].status, 'branching')
  assert.ok(interrupted[0].error)
  let plan = await host.runtime.store.readPlan(planId)
  assert.equal(plan.status, 'branching')
  assert.equal((await host.runtime.store.readBindings()).edges.length, 1)

  crash.points.clear()
  const finished = await reconcile(host)
  assert.deepEqual(finished.map((item) => item.status), ['committed'])
  plan = await host.runtime.store.readPlan(planId)
  assert.equal(plan.status, 'committed')
  assert.equal(plan.branch.verified, true)
  assert.equal((await host.runtime.store.readBindings()).edges.length, 1)
  assert.equal((await host.runtime.store.readRetired('s1')).childSessionId, 'child-1')
})

for (const point of ['branch:after-verify', 'branch:after-clone', 'branch:after-bindings', 'branch:after-retire', 'branch:before-save', 'branch:after-save']) {
  test(`branch finalization crash at ${point} leaves a recoverable plan`, async (t) => {
    const crash = crashController()
    const host = await createHarness({ config: { faultInjector: crash.injector } })
    t.after(() => host.close())
    const planId = await preparedPlan(host)

    crash.points.add(point)
    const crashed = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
    assert.equal(crashed.ok, false)
    if (point === 'branch:after-save') {
      // The plan was already committed before the simulated crash.
      assert.equal((await host.runtime.store.readPlan(planId)).status, 'committed')
    } else {
      assert.equal((await host.runtime.store.readPlan(planId)).status, 'branching')
    }

    crash.points.clear()
    await reconcile(host)
    const plan = await host.runtime.store.readPlan(planId)
    assert.equal(plan.status, 'committed')
    assert.equal(plan.branch.verified, true)
    assert.equal((await host.runtime.store.readBindings()).edges.length, 1)
    assert.equal((await host.runtime.store.readRetired('s1')).childSessionId, plan.branch.sessionId)
    const again = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: planId }, 's1')
    assert.equal(again.ok, true, JSON.stringify(again))
    assert.equal(again.alreadyBranched, true)
    assert.equal(host.nextChild, 2)
  })
}
