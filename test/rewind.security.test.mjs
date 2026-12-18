import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  PathSafetyError,
  assertSafeWorkspaceTree,
  entryAbsolutePath,
  scanWorkspace,
  validateRelativePath,
  validateWorkspaceRoot,
} from '../lib/scan.js'
import { RestoreError, executeRestore, rollbackOps } from '../lib/restore.js'
import { RewindStore } from '../lib/store.js'
import { newId, pathExists, sha256Text } from '../lib/util.js'

async function makeTempDir(t, prefix = 'dsh-rewind-security-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeDirLink(t, target, linkPath) {
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    await fs.symlink(target, linkPath, type)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOTSUP') {
      t.skip(`directory links are unavailable on this host: ${error.code}`)
      return false
    }
    throw error
  }
  return true
}

test('relative paths reject traversal, absolute paths, and reserved Windows names', () => {
  for (const bad of ['', '../escape', 'a/../../b', '/abs', 'a//b', './a', 'a/./b', 'a\0b', 'dir/', 'dir/..']) {
    assert.throws(() => validateRelativePath(bad), (error) => error instanceof PathSafetyError, `expected ${JSON.stringify(bad)} to be rejected`)
  }
  if (process.platform === 'win32') {
    for (const bad of ['..\\escape', 'C:/abs', 'C:\\abs', 'a/b:c', 'dir/CON', 'dir/aux.txt', 'name.', 'name ', 'dir\\file']) {
      assert.throws(() => validateRelativePath(bad), (error) => error instanceof PathSafetyError, `expected ${JSON.stringify(bad)} to be rejected on Windows`)
    }
    assert.throws(() => validateWorkspaceRoot('C:\\'), (error) => error instanceof PathSafetyError && error.code === 'INVALID_ROOT')
  }
  assert.equal(validateRelativePath('a.txt'), 'a.txt')
  assert.equal(validateRelativePath('dir/sub/file.txt'), 'dir/sub/file.txt')
})

test('absolute entry paths cannot escape their workspace root', async (t) => {
  const root = await makeTempDir(t)
  assert.equal(entryAbsolutePath(root, 'dir/file.txt'), path.join(root, 'dir', 'file.txt'))
  const bad = ['../outside.txt', path.join(root, '..', 'outside.txt')]
  if (process.platform === 'win32') {
    bad.push('/etc/passwd', 'C:/Windows/win.ini', '..\\outside.txt')
  } else {
    bad.push('/etc/passwd', '/tmp/outside.txt')
  }
  for (const candidate of bad) {
    assert.throws(() => entryAbsolutePath(root, candidate), (error) => error instanceof PathSafetyError, `expected ${JSON.stringify(candidate)} to be rejected`)
  }
})

test('stored workspace trees reject symlink ancestors and orphan entries', async (t) => {
  const root = await makeTempDir(t)
  const validHash = sha256Text('content')
  const cases = [
    {
      code: 'UNSAFE_PARENT_ENTRY',
      entries: [
        { path: 'link', type: 'symlink', target: '..' },
        { path: 'link/evil.txt', type: 'file', sha256: validHash },
      ],
    },
    {
      code: 'UNSAFE_PARENT_ENTRY',
      entries: [
        { path: 'a', type: 'file', sha256: validHash },
        { path: 'a/b.txt', type: 'file', sha256: validHash },
      ],
    },
    {
      code: 'INVALID_PARENT_CHAIN',
      entries: [{ path: 'dir/file.txt', type: 'file', sha256: validHash }],
    },
    {
      code: 'DUPLICATE_ENTRY',
      entries: [
        { path: 'a.txt', type: 'file', sha256: validHash },
        { path: 'a.txt', type: 'file', sha256: validHash },
      ],
    },
    {
      code: 'INVALID_FILE_ENTRY',
      entries: [{ path: 'a.txt', type: 'file', sha256: 'not-a-sha' }],
    },
    {
      code: 'INVALID_SYMLINK_ENTRY',
      entries: [{ path: 'link', type: 'symlink' }],
    },
    {
      code: 'INVALID_ENTRY_TYPE',
      entries: [{ path: 'thing', type: 'device' }],
    },
  ]
  for (const item of cases) {
    assert.throws(
      () => assertSafeWorkspaceTree({ roots: [{ path: root, exists: true, entries: item.entries }] }),
      (error) => error instanceof PathSafetyError && error.code === item.code,
      `expected ${item.code}`,
    )
  }
  // A well-formed nested tree is accepted.
  assert.doesNotThrow(() => assertSafeWorkspaceTree({
    roots: [{
      path: root,
      exists: true,
      entries: [
        { path: 'dir', type: 'dir' },
        { path: 'dir/file.txt', type: 'file', sha256: validHash },
      ],
    }],
  }))
})

test('executeRestore rejects a hostile target tree before planning or writing', async (t) => {
  const tmp = await makeTempDir(t)
  const workspace = path.join(tmp, 'workspace')
  const dataDir = path.join(tmp, 'data')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'victim.txt'), 'original')
  const store = new RewindStore(dataDir)
  await store.init()
  const currentWorkspace = await scanWorkspace([workspace], { store, dataDir, useCache: false })
  const safetySnapshot = await store.saveSnapshot({
    sessionId: 'security-test', anchorSeq: 1, coversThroughSeq: 1,
    trigger: 'manual', reason: 'safety', workspace: currentWorkspace,
  })
  const maliciousWorkspace = {
    roots: [{
      path: workspace,
      exists: true,
      entries: [
        { path: 'link', type: 'symlink', target: '..' },
        { path: 'link/evil.txt', type: 'file', sha256: sha256Text('evil') },
      ],
    }],
    stats: currentWorkspace.stats,
    gaps: [],
    coverage: { complete: true },
    treeDigest: sha256Text('malicious-tree'),
  }
  const targetSnapshot = await store.saveSnapshot({
    sessionId: 'security-test', anchorSeq: 2, coversThroughSeq: 2,
    trigger: 'manual', reason: 'hostile', workspace: maliciousWorkspace,
  })
  await assert.rejects(
    executeRestore({
      store,
      dataDir,
      plan: { id: newId('plan'), sourceSessionId: 'security-test', targetSeq: 2, roots: [workspace] },
      targetSnapshot,
      safetySnapshot,
      sessionId: 'child-security',
      currentCursor: 3,
      currentWorkspace,
      config: {},
    }),
    (error) => error instanceof RestoreError && error.code === 'UNSAFE_TARGET_TREE',
  )
  assert.equal(await fs.readFile(path.join(workspace, 'victim.txt'), 'utf8'), 'original')
  assert.equal((await fs.readdir(workspace)).length, 1)
  assert.equal((await store.listTransactions()).length, 0)
})

test('executeRestore never follows a symlink parent out of the workspace', async (t) => {
  const tmp = await makeTempDir(t)
  const workspace = path.join(tmp, 'workspace')
  const outside = path.join(tmp, 'outside')
  const dataDir = path.join(tmp, 'data')
  await fs.mkdir(path.join(workspace, 'sub'), { recursive: true })
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'a.txt'), 'outside-original')
  await fs.writeFile(path.join(workspace, 'sub', 'a.txt'), 'target-content')
  const store = new RewindStore(dataDir)
  await store.init()
  const targetWorkspace = await scanWorkspace([workspace], { store, dataDir, useCache: false })
  const targetSnapshot = await store.saveSnapshot({
    sessionId: 'security-test', anchorSeq: 1, coversThroughSeq: 1,
    trigger: 'manual', reason: 'target', workspace: targetWorkspace,
  })
  // Prepare a current tree that differs, then swap the parent directory for a
  // junction/symlink before the restore actually starts.
  await fs.writeFile(path.join(workspace, 'sub', 'a.txt'), 'stale-current')
  const staleWorkspace = await scanWorkspace([workspace], { store, dataDir, useCache: false })
  const safetySnapshot = await store.saveSnapshot({
    sessionId: 'security-test', anchorSeq: 2, coversThroughSeq: 2,
    trigger: 'manual', reason: 'safety', workspace: staleWorkspace,
  })
  await fs.rm(path.join(workspace, 'sub'), { recursive: true, force: true })
  if (!(await makeDirLink(t, outside, path.join(workspace, 'sub')))) return
  const result = await executeRestore({
    store,
    dataDir,
    plan: { id: newId('plan'), sourceSessionId: 'security-test', targetSeq: 2, roots: [workspace] },
    targetSnapshot,
    safetySnapshot,
    sessionId: 'child-security',
    currentCursor: 3,
    currentWorkspace: staleWorkspace,
    config: {},
  })
  assert.equal(result.ok, false)
  assert.equal(await fs.readFile(path.join(outside, 'a.txt'), 'utf8'), 'outside-original')
  assert.deepEqual((await fs.readdir(outside)).sort(), ['a.txt'])
})

test('rollbackOps refuses to write quarantined content through a symlink parent', async (t) => {
  const tmp = await makeTempDir(t)
  const workspace = path.join(tmp, 'workspace')
  const outside = path.join(tmp, 'outside')
  const dataDir = path.join(tmp, 'data')
  await fs.mkdir(path.join(workspace, 'dir'), { recursive: true })
  await fs.mkdir(outside)
  await fs.writeFile(path.join(workspace, 'dir', 'victim.txt'), 'workspace-original')
  await fs.writeFile(path.join(outside, 'victim.txt'), 'outside-original')
  const store = new RewindStore(dataDir)
  await store.init()
  const quarantineRoot = path.join(store.quarantineDir, newId('tx'))
  const quarantined = path.join(quarantineRoot, 'entries', 'op-000001', 'victim.txt')
  await fs.mkdir(path.dirname(quarantined), { recursive: true })
  await fs.rename(path.join(workspace, 'dir', 'victim.txt'), quarantined)
  await fs.rm(path.join(workspace, 'dir'), { recursive: true, force: true })
  if (!(await makeDirLink(t, outside, path.join(workspace, 'dir')))) return
  const tx = {
    id: newId('tx'),
    quarantineRoot,
    ops: [{
      id: 'op-000001',
      kind: 'quarantine',
      root: workspace,
      path: 'dir/victim.txt',
      abs: path.join(workspace, 'dir', 'victim.txt'),
      quarantinePath: quarantined,
    }],
  }
  const result = await rollbackOps(store, tx)
  assert.equal(result.ok, false)
  assert.ok(result.errors.length > 0)
  assert.equal(await fs.readFile(path.join(outside, 'victim.txt'), 'utf8'), 'outside-original')
  assert.equal(await pathExists(quarantined), true)
  assert.deepEqual((await fs.readdir(outside)).sort(), ['victim.txt'])
})

test('scanWorkspace refuses a workspace root that has been replaced by a symlink', async (t) => {
  const tmp = await makeTempDir(t)
  const realRoot = path.join(tmp, 'real')
  const linkedRoot = path.join(tmp, 'linked-root')
  const dataDir = path.join(tmp, 'data')
  await fs.mkdir(realRoot)
  await fs.writeFile(path.join(realRoot, 'file.txt'), 'data')
  if (!(await makeDirLink(t, realRoot, linkedRoot))) return
  const store = new RewindStore(dataDir)
  await store.init()
  await assert.rejects(
    scanWorkspace([linkedRoot], { store, dataDir, useCache: false }),
    (error) => error?.code === 'UNSAFE_ROOT',
  )
})
