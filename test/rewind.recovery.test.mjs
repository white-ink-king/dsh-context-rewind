import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  SimulatedCrashError,
  executeRestore,
  recoverInterruptedTransactions,
  rollbackOps,
} from '../lib/restore.js'
import { scanWorkspace } from '../lib/scan.js'
import { RewindStore } from '../lib/store.js'
import { newId, sha256Text } from '../lib/util.js'

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rewind-recovery-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function scanFixture(fixture) {
  return scanWorkspace([fixture.workspace], {
    store: fixture.store,
    dataDir: fixture.dataDir,
    useCache: false,
  })
}

async function digestOf(fixture) {
  return (await scanFixture(fixture)).treeDigest
}

async function createFixture(t) {
  const tmp = await makeTempDir(t)
  const workspace = path.join(tmp, 'workspace')
  const dataDir = path.join(tmp, 'data')
  await fs.mkdir(workspace)
  const store = new RewindStore(dataDir)
  await store.init()

  // Target state: one file.
  await fs.writeFile(path.join(workspace, 'a.txt'), 'target-v1')
  const targetWorkspace = await scanFixture({ workspace, store, dataDir })
  const targetSnapshot = await store.saveSnapshot({
    sessionId: 'source-recovery',
    anchorSeq: 3,
    coversThroughSeq: 3,
    trigger: 'manual',
    reason: 'target',
    workspace: targetWorkspace,
  })

  // Current state: changed file plus a file and a directory that do not exist
  // in the target, so restore plans quarantines, a writeFile, and directory ops.
  await fs.writeFile(path.join(workspace, 'a.txt'), 'current-v2')
  await fs.writeFile(path.join(workspace, 'extra.txt'), 'current-extra')
  await fs.mkdir(path.join(workspace, 'only-current-dir'))
  await fs.writeFile(path.join(workspace, 'only-current-dir', 'file.txt'), 'dir-file')
  const safetyWorkspace = await scanFixture({ workspace, store, dataDir })
  const safetySnapshot = await store.saveSnapshot({
    sessionId: 'child-recovery',
    anchorSeq: 10,
    coversThroughSeq: 10,
    trigger: 'pre-restore-safety',
    reason: 'safety',
    workspace: safetyWorkspace,
  })

  const plan = {
    schemaVersion: 1,
    kind: 'rewind-plan',
    id: newId('plan'),
    status: 'restoring',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceSessionId: 'source-recovery',
    targetSeq: 4,
    forkAtSeq: 4,
    restoreFiles: true,
    roots: [workspace],
    checkpoint: {
      id: newId('cp'),
      snapshotId: targetSnapshot.id,
      anchorSeq: 3,
      coversThroughSeq: 3,
    },
    workspace: { roots: [workspace], targetTreeDigest: targetWorkspace.treeDigest },
  }
  await store.savePlan(plan)

  return {
    tmp, workspace, dataDir, store, plan, targetSnapshot, safetySnapshot, targetWorkspace, safetyWorkspace,
  }
}

function runRestore(fixture, config = {}) {
  return executeRestore({
    store: fixture.store,
    dataDir: fixture.dataDir,
    plan: fixture.plan,
    targetSnapshot: fixture.targetSnapshot,
    safetySnapshot: fixture.safetySnapshot,
    sessionId: 'child-recovery',
    currentCursor: 12,
    currentWorkspace: fixture.safetyWorkspace,
    config,
  })
}

async function readFixtureState(fixture) {
  const transactions = await fixture.store.listTransactions()
  const plan = await fixture.store.readPlan(fixture.plan.id)
  const checkpoints = await fixture.store.listCheckpoints('child-recovery')
  return { transactions, plan, checkpoints }
}

test('restore crash points roll back and can be retried; a crash after commit stays committed', async (t) => {
  const forwardPoints = [
    'restore:after-tx-saved',
    'restore:before-op',
    'restore:after-op',
    'restore:after-ops',
    'restore:before-verify',
    'restore:after-verify',
    'restore:after-checkpoint',
    'restore:before-commit',
    'restore:after-commit',
  ]
  for (const point of forwardPoints) {
    await t.test(point, async (t) => {
      const fixture = await createFixture(t)
      const afterCommit = point === 'restore:after-commit'
      let hit = false
      const faultInjector = async (where) => {
        if (where === point) {
          hit = true
          return 'crash'
        }
      }
      await assert.rejects(
        runRestore(fixture, { faultInjector }),
        (error) => error instanceof SimulatedCrashError && error.point === point,
      )
      assert.equal(hit, true)

      const crashed = await readFixtureState(fixture)
      assert.equal(crashed.transactions.length, 1)
      assert.equal(crashed.transactions[0].status, afterCommit ? 'committed' : 'in_progress')

      await recoverInterruptedTransactions({ store: fixture.store })
      const recovered = await readFixtureState(fixture)
      const tx = recovered.transactions[0]
      assert.equal(tx.status, afterCommit ? 'committed' : 'rolled_back', `tx rollback details: ${JSON.stringify(tx.rollback ?? null)}`)
      assert.equal(recovered.plan.status, afterCommit ? 'committed' : 'restore_failed')

      if (afterCommit) {
        assert.equal(await digestOf(fixture), fixture.targetWorkspace.treeDigest)
        assert.ok(recovered.checkpoints.some((checkpoint) => checkpoint.trigger === 'restore-applied'))
        assert.equal(await fs.readFile(path.join(fixture.workspace, 'a.txt'), 'utf8'), 'target-v1')
        return
      }

      assert.equal(await digestOf(fixture), fixture.safetyWorkspace.treeDigest)
      assert.ok(recovered.checkpoints.every((checkpoint) => checkpoint.trigger !== 'restore-applied'))
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'a.txt'), 'utf8'), 'current-v2')
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'extra.txt'), 'utf8'), 'current-extra')
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'only-current-dir', 'file.txt'), 'utf8'), 'dir-file')

      // Recovery is idempotent.
      await recoverInterruptedTransactions({ store: fixture.store })
      const recoveredTwice = await readFixtureState(fixture)
      assert.equal(recoveredTwice.transactions[0].status, 'rolled_back')
      assert.equal(recoveredTwice.plan.status, 'restore_failed')

      // The plan is still retryable after recovery.
      const retried = await runRestore(fixture)
      assert.equal(retried.ok, true)
      assert.equal(await digestOf(fixture), fixture.targetWorkspace.treeDigest)
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'a.txt'), 'utf8'), 'target-v1')
    })
  }
})

test('restore and rollback crash points recover through a live forward failure', async (t) => {
  const failurePoints = [
    'restore:before-rollback',
    'rollback:before-op',
    'rollback:after-op',
    'restore:after-rollback-ops',
    'restore:after-rollback-commit',
  ]
  for (const point of failurePoints) {
    await t.test(point, async (t) => {
      const fixture = await createFixture(t)
      // Make the forward write fail after quarantines have been executed: the
      // target blob for a.txt is removed, so executeOp cannot write it and the
      // restore enters its rollback path.
      await fs.rm(fixture.store.blobPath(sha256Text('target-v1')), { force: true })
      let hit = false
      const faultInjector = async (where) => {
        if (where === point) {
          hit = true
          return 'crash'
        }
      }
      await assert.rejects(
        runRestore(fixture, { faultInjector }),
        (error) => error instanceof SimulatedCrashError && error.point === point,
      )
      assert.equal(hit, true)
      const crashed = await readFixtureState(fixture)
      assert.equal(crashed.transactions.length, 1)

      await recoverInterruptedTransactions({ store: fixture.store })
      const recovered = await readFixtureState(fixture)
      assert.equal(recovered.transactions[0].status, 'rolled_back', `tx after recovery at ${point}`)
      assert.equal(recovered.plan.status, 'restore_failed', `plan after recovery at ${point}`)
      assert.equal(await digestOf(fixture), fixture.safetyWorkspace.treeDigest)
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'a.txt'), 'utf8'), 'current-v2')
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'extra.txt'), 'utf8'), 'current-extra')
      assert.equal(await fs.readFile(path.join(fixture.workspace, 'only-current-dir', 'file.txt'), 'utf8'), 'dir-file')
      assert.ok(recovered.checkpoints.every((checkpoint) => checkpoint.trigger !== 'restore-applied'))
    })
  }
})

test('a normal rollback is idempotent when rollbackOps runs again', async (t) => {
  const fixture = await createFixture(t)
  await fs.rm(fixture.store.blobPath(sha256Text('target-v1')), { force: true })
  const result = await runRestore(fixture)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'RESTORE_FAILED_ROLLED_BACK')
  assert.equal(await digestOf(fixture), fixture.safetyWorkspace.treeDigest)
  const tx = (await fixture.store.listTransactions())[0]
  const again = await rollbackOps(fixture.store, tx)
  assert.equal(again.ok, true, `unexpected rollback errors: ${JSON.stringify(again.errors)}`)
  assert.equal(await digestOf(fixture), fixture.safetyWorkspace.treeDigest)
  assert.equal(await fs.readFile(path.join(fixture.workspace, 'extra.txt'), 'utf8'), 'current-extra')
  assert.equal(await fs.readFile(path.join(fixture.workspace, 'only-current-dir', 'file.txt'), 'utf8'), 'dir-file')
})
