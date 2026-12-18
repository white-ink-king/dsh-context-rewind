import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { RewindStore } from '../lib/store.js'
import { scanWorkspace } from '../lib/scan.js'
import { selectTargetCheckpoint } from '../lib/snapshotter.js'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

async function makeStore(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-retention-'))
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const root = path.join(base, 'workspace')
  const dataDir = path.join(base, 'data')
  await fs.mkdir(root, { recursive: true })
  const store = new RewindStore(dataDir)
  await store.init()
  return { base, root, dataDir, store }
}

async function saveVersion(store, dataDir, root, sessionId, version, { checkpoint = true, anchorSeq = null } = {}) {
  await fs.writeFile(path.join(root, 'a.txt'), `version ${version}\n`)
  const workspace = await scanWorkspace([root], { store, dataDir, useCache: false })
  const snapshot = await store.saveSnapshot({
    sessionId,
    anchorSeq: anchorSeq ?? version,
    coversThroughSeq: anchorSeq ?? version,
    trigger: 'test',
    workspace,
  })
  let cp = null
  if (checkpoint) {
    cp = await store.saveCheckpoint({
      sessionId,
      snapshotId: snapshot.id,
      anchorSeq: anchorSeq ?? version,
      coversThroughSeq: anchorSeq ?? version,
      trigger: 'test',
      state: 'ok',
      stats: workspace.stats,
      extra: { roots: [root], treeDigest: workspace.treeDigest },
    })
  }
  return { snapshot, cp, workspace }
}

function blobOf(workspace, fileName = 'a.txt') {
  const entry = workspace.roots[0].entries.find((item) => item.path === fileName)
  assert.ok(entry?.sha256, `blob entry for ${fileName}`)
  return entry.sha256
}

test('checkpoint index is light, reconciled against the checkpoint directory, and usable for selection', async (t) => {
  const { store, dataDir, root } = await makeStore(t)
  const sessionId = 'sess-index'
  const one = await saveVersion(store, dataDir, root, sessionId, 1)
  const two = await saveVersion(store, dataDir, root, sessionId, 2)

  const indexFile = store.checkpointIndexPath(sessionId)
  const initialDoc = JSON.parse(await fs.readFile(indexFile, 'utf8'))
  assert.equal(initialDoc.kind, 'checkpoint-index')
  assert.equal(initialDoc.entries.length, 2)
  assert.deepEqual(initialDoc.entries.map((entry) => entry.id), [two.cp.id, one.cp.id])
  assert.equal(initialDoc.entries[0].stats, undefined)
  assert.equal(initialDoc.entries[0].gaps, undefined)
  assert.ok(initialDoc.entries[0].treeDigest)

  const stale = await fs.readFile(indexFile, 'utf8')
  const three = await saveVersion(store, dataDir, root, sessionId, 3)
  await fs.writeFile(indexFile, stale)
  const reconciled = await store.listCheckpointIndex(sessionId)
  assert.deepEqual(reconciled.map((entry) => entry.id), [three.cp.id, two.cp.id, one.cp.id])

  await fs.writeFile(indexFile, '{not json')
  const rebuilt = await store.listCheckpointIndex(sessionId)
  assert.deepEqual(rebuilt.map((entry) => entry.id), [three.cp.id, two.cp.id, one.cp.id])

  const selection = await selectTargetCheckpoint({ store, sessionId, targetSeq: 2, boundary: { kind: 'after-user' } })
  assert.equal(selection.checkpoint.id, two.cp.id)
  assert.equal(selection.snapshot.id, two.snapshot.id)

  await store.deleteCheckpoint(sessionId, one.cp.id)
  const afterDelete = await store.listCheckpointIndex(sessionId)
  assert.deepEqual(afterDelete.map((entry) => entry.id), [three.cp.id, two.cp.id])
  await fs.access(path.join(store.checkpointDir(sessionId), `${one.cp.id}.json`)).then(
    () => assert.fail('deleted checkpoint file still exists'),
    (error) => assert.equal(error.code, 'ENOENT'),
  )

  await fs.rm(path.join(store.checkpointDir(sessionId), `${two.cp.id}.json`))
  const afterExternalRemove = await store.listCheckpointIndex(sessionId)
  assert.deepEqual(afterExternalRemove.map((entry) => entry.id), [three.cp.id])
})

test('gcStore --keep retains newest checkpoints, protects active state and lineage, and dry-run predicts deletion', async (t) => {
  const { store, dataDir, root } = await makeStore(t)
  const sessionId = 'sess-gc'
  const one = await saveVersion(store, dataDir, root, sessionId, 1)
  const two = await saveVersion(store, dataDir, root, sessionId, 2)
  const three = await saveVersion(store, dataDir, root, sessionId, 3)
  const four = await saveVersion(store, dataDir, root, sessionId, 4)
  const orphan = await saveVersion(store, dataDir, root, sessionId, 5, { checkpoint: false, anchorSeq: 5 })
  const lineage = await saveVersion(store, dataDir, root, sessionId, 6, { checkpoint: false, anchorSeq: 6 })
  const gap = await store.saveCheckpoint({
    sessionId,
    snapshotId: null,
    anchorSeq: 0,
    coversThroughSeq: 0,
    trigger: 'test-gap',
    state: 'gap',
    gap: { message: 'test gap' },
  })

  await store.savePlan({
    schemaVersion: 1,
    kind: 'rewind-plan',
    id: 'plan-active',
    status: 'prepared',
    sourceSessionId: sessionId,
    checkpoint: { id: two.cp.id, snapshotId: two.snapshot.id },
  })
  await store.savePlan({
    schemaVersion: 1,
    kind: 'rewind-plan',
    id: 'plan-done',
    status: 'committed',
    sourceSessionId: sessionId,
    checkpoint: { id: one.cp.id, snapshotId: one.snapshot.id },
  })
  await store.addBinding({
    parentSessionId: 'parent',
    childSessionId: 'child',
    cutSeq: 1,
    planId: 'plan-lineage',
    branchRootSnapshotId: lineage.snapshot.id,
  })

  const dry = await store.gcStore({ dryRun: true, keepCheckpoints: 2 })
  assert.equal(dry.unsafe, false)
  assert.equal(dry.checkpoints.total, 5)
  assert.equal(dry.checkpoints.removed, 1)
  assert.deepEqual(dry.checkpoints.removedIds.map((item) => item.id), [one.cp.id])
  assert.equal(dry.checkpoints.kept, 4)
  assert.equal(dry.checkpoints.protectedKept, 1)
  assert.equal(dry.checkpoints.gapsKept, 1)
  assert.deepEqual(dry.snapshots.removedIds.sort(), [one.snapshot.id, orphan.snapshot.id].sort())
  assert.equal(dry.snapshots.kept, 4)
  assert.ok(dry.blobs.removedBlobs.includes(blobOf(one.workspace)))
  assert.ok(dry.blobs.removedBlobs.includes(blobOf(orphan.workspace)))
  assert.ok(dry.trees.orphanTrees.includes(one.workspace.treeDigest))
  assert.ok(dry.trees.orphanTrees.includes(orphan.workspace.treeDigest))
  assert.ok(dry.storage.before.total.files > 0)

  await fs.access(path.join(store.checkpointDir(sessionId), `${one.cp.id}.json`))
  await fs.access(path.join(store.snapshotsDir, `${one.snapshot.id}.json`))
  await fs.access(path.join(store.snapshotsDir, `${orphan.snapshot.id}.json`))

  const applied = await store.gcStore({ keepCheckpoints: 2 })
  assert.equal(applied.unsafe, false)
  assert.equal(applied.checkpoints.removed, dry.checkpoints.removed)
  assert.equal(applied.snapshots.removed, dry.snapshots.removed)
  assert.equal(applied.blobs.removed, dry.blobs.removed)
  assert.equal(applied.trees.removed, dry.trees.removed)
  assert.ok(applied.storage.reclaimedBytes > 0)

  const remainingIds = (await store.listCheckpointIndex(sessionId)).map((entry) => entry.id).sort()
  assert.deepEqual(remainingIds, [gap.id, two.cp.id, three.cp.id, four.cp.id].sort())
  for (const survivor of [two, three, four]) {
    await fs.access(path.join(store.snapshotsDir, `${survivor.snapshot.id}.json`))
  }
  await fs.access(path.join(store.snapshotsDir, `${lineage.snapshot.id}.json`))
  await fs.access(path.join(store.store ?? store.dataDir, 'bindings.json'))
  await fs.access(path.join(store.snapshotsDir, `${one.snapshot.id}.json`)).then(
    () => assert.fail('committed-plan snapshot should have been collected'),
    (error) => assert.equal(error.code, 'ENOENT'),
  )
  await fs.access(store.blobPath(blobOf(one.workspace))).then(
    () => assert.fail('blob only used by removed snapshots still exists'),
    (error) => assert.equal(error.code, 'ENOENT'),
  )
  await fs.access(store.blobPath(blobOf(orphan.workspace))).then(
    () => assert.fail('orphan snapshot blob still exists'),
    (error) => assert.equal(error.code, 'ENOENT'),
  )
  await fs.access(store.blobPath(blobOf(lineage.workspace)))

  const report = await store.storageReport()
  assert.equal(report.dataDir, store.dataDir)
  assert.equal(report.snapshots.files, 4)
  assert.ok(report.total.bytes >= report.objects.bytes)
})

test('gcStore skips destructive retention when protected state cannot be read', async (t) => {
  const { store, dataDir, root } = await makeStore(t)
  const sessionId = 'sess-unsafe'
  const one = await saveVersion(store, dataDir, root, sessionId, 1)
  const two = await saveVersion(store, dataDir, root, sessionId, 2)
  const brokenPlan = path.join(store.plansDir, 'broken.json')
  await fs.writeFile(brokenPlan, '{broken plan')
  try {
    const blocked = await store.gcStore({ keepCheckpoints: 1 })
    assert.equal(blocked.unsafe, true)
    assert.equal(blocked.checkpoints.skipped, true)
    assert.equal(blocked.snapshots.skipped, true)
    assert.ok(blocked.issues.length > 0)
    await fs.access(path.join(store.checkpointDir(sessionId), `${one.cp.id}.json`))
    await fs.access(path.join(store.snapshotsDir, `${one.snapshot.id}.json`))
  } finally {
    await fs.rm(brokenPlan, { force: true })
  }
  const resumed = await store.gcStore({ keepCheckpoints: 1 })
  assert.equal(resumed.unsafe, false)
  assert.deepEqual(resumed.checkpoints.removedIds.map((item) => item.id), [one.cp.id])
  assert.equal(resumed.snapshots.removed, 1)
  await fs.access(path.join(store.snapshotsDir, `${two.snapshot.id}.json`))
})

test('store-gc CLI supports --report, --keep validation and --dry-run', async (t) => {
  const { store, dataDir, root } = await makeStore(t)
  const sessionId = 'sess-cli'
  const one = await saveVersion(store, dataDir, root, sessionId, 1)
  await saveVersion(store, dataDir, root, sessionId, 2)
  const script = path.join(repoRoot, 'scripts', 'store-gc.mjs')

  const reportRun = await execFileAsync(process.execPath, [script, '--data-dir', dataDir, '--report'])
  const reportJson = JSON.parse(reportRun.stdout)
  assert.equal(reportJson.dataDir, dataDir)
  assert.equal(reportJson.report.checkpoints.files, 2)

  const dryRun = await execFileAsync(process.execPath, [script, '--data-dir', dataDir, '--dry-run', '--keep', '1'])
  const dryJson = JSON.parse(dryRun.stdout)
  assert.equal(dryJson.dryRun, true)
  assert.equal(dryJson.checkpoints.removed, 1)
  assert.equal(dryJson.snapshots.removed, 1)
  await fs.access(path.join(store.snapshotsDir, `${one.snapshot.id}.json`))

  await assert.rejects(
    execFileAsync(process.execPath, [script, '--data-dir', dataDir, '--keep', '0']),
    (error) => error.code === 1 && /positive integer/.test(error.stderr),
  )
})
