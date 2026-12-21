import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BlobCipher } from '../lib/crypto.js'
import { withStoreLock } from '../lib/lock.js'
import { scanWorkspace, treeDigestOf } from '../lib/scan.js'
import { PersistentScanCache } from '../lib/scan-cache.js'
import { RewindStore } from '../lib/store.js'

async function tempRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-storage-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

function useKeyEnv(t, label) {
  const keyEnv = `REWIND_TEST_KEY_${process.pid}_${Date.now()}_${label}_${Math.random().toString(16).slice(2)}`
  const previous = process.env[keyEnv]
  t.after(() => {
    if (previous === undefined) delete process.env[keyEnv]
    else process.env[keyEnv] = previous
  })
  return keyEnv
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

test('encrypted blobs round-trip and fail loudly when the key is missing or wrong', async (t) => {
  const keyEnv = useKeyEnv(t, 'roundtrip')
  process.env[keyEnv] = 'correct horse battery staple'
  const base = await tempRoot(t)
  const dataDir = path.join(base, 'data')
  const store = new RewindStore(dataDir, { keyEnv })
  await store.init()
  assert.deepEqual(store.encryptionStatus(), { enabled: true, keyEnv })

  const plain = Buffer.from('sensitive bytes that must not appear in the blob file')
  const sha = await store.putBlob(plain)
  const raw = await fs.readFile(store.blobPath(sha))
  assert.equal(BlobCipher.isEncrypted(raw), true)
  assert.equal(raw.includes(Buffer.from('sensitive bytes')), false)
  assert.deepEqual(await store.getBlob(sha), plain)

  delete process.env[keyEnv]
  const withoutKey = new RewindStore(dataDir, { keyEnv })
  await withoutKey.init()
  assert.equal(withoutKey.encryptionStatus().enabled, false)
  await assert.rejects(withoutKey.getBlob(sha), (error) => error.code === 'ENCRYPTED_BLOB_KEY_MISSING')

  process.env[keyEnv] = 'the wrong passphrase'
  const wrongKey = new RewindStore(dataDir, { keyEnv })
  await wrongKey.init()
  await assert.rejects(wrongKey.getBlob(sha), (error) => error.code === 'BLOB_DECRYPT_FAILED')
})

test('encryptExistingBlobs migrates plaintext stores once and is safe to re-run', async (t) => {
  const keyEnv = useKeyEnv(t, 'migrate')
  delete process.env[keyEnv]
  const base = await tempRoot(t)
  const dataDir = path.join(base, 'data')
  const plainStore = new RewindStore(dataDir, { keyEnv })
  await plainStore.init()
  const plain = Buffer.from('legacy plaintext blob')
  const sha = await plainStore.putBlob(plain)
  assert.equal(BlobCipher.isEncrypted(await fs.readFile(plainStore.blobPath(sha))), false)
  await assert.rejects(
    plainStore.encryptExistingBlobs(),
    (error) => error.code === 'ENCRYPTION_KEY_MISSING',
  )

  process.env[keyEnv] = 'migration passphrase'
  const encrypted = new RewindStore(dataDir, { keyEnv })
  await encrypted.init()
  const dryRun = await encrypted.encryptExistingBlobs({ dryRun: true })
  assert.deepEqual(dryRun, { total: 1, alreadyEncrypted: 0, encrypted: 1, dryRun: true })
  assert.equal(BlobCipher.isEncrypted(await fs.readFile(encrypted.blobPath(sha))), false, 'dry-run must not rewrite blobs')

  const first = await encrypted.encryptExistingBlobs()
  assert.deepEqual(first, { total: 1, alreadyEncrypted: 0, encrypted: 1, dryRun: false })
  assert.equal(BlobCipher.isEncrypted(await fs.readFile(encrypted.blobPath(sha))), true)
  assert.deepEqual(await encrypted.getBlob(sha), plain)

  const second = await encrypted.encryptExistingBlobs()
  assert.deepEqual(second, { total: 1, alreadyEncrypted: 1, encrypted: 0, dryRun: false })
  assert.deepEqual(await encrypted.getBlob(sha), plain)
})

test('PersistentScanCache persists LRU entries and quarantines corrupt files', async (t) => {
  const base = await tempRoot(t)
  const file = path.join(base, 'scan-cache.json')
  const entry = (name) => ({ fingerprint: `fp-${name}`, sha256: name.repeat(64) })
  const cache = new PersistentScanCache(file, { maxEntries: 2 })
  await cache.load()
  cache.set('a', entry('a'))
  cache.set('b', entry('b'))
  cache.set('a', entry('a'))
  cache.set('c', entry('c'))
  assert.equal(cache.has('a'), true)
  assert.equal(cache.has('b'), false, 'least recently used entry is evicted')
  assert.equal(cache.has('c'), true)
  await cache.flush()
  await cache.close()

  const reloaded = new PersistentScanCache(file, { maxEntries: 2 })
  await reloaded.load()
  assert.equal(reloaded.size, 2)
  assert.deepEqual(reloaded.get('a'), entry('a'))
  assert.deepEqual(reloaded.get('c'), entry('c'))
  assert.equal(reloaded.has('b'), false)

  const corruptFile = path.join(base, 'corrupt-cache.json')
  await fs.writeFile(corruptFile, '{not valid json')
  const corrupt = new PersistentScanCache(corruptFile)
  await corrupt.load()
  assert.equal(corrupt.size, 0)
  const names = await fs.readdir(base)
  assert.ok(names.some((name) => name.startsWith('corrupt-cache.json.corrupt-')))
})

test('scanWorkspace reuses a persisted cache across instances with the same digest', async (t) => {
  const base = await tempRoot(t)
  const root = path.join(base, 'workspace')
  const dataDir = path.join(base, 'data')
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.writeFile(path.join(root, 'src', 'a.js'), 'export const a = 1\n')
  await fs.writeFile(path.join(root, 'b.txt'), 'b\n')
  const store = new RewindStore(dataDir)
  await store.init()
  const cacheFile = path.join(dataDir, 'scan-cache.json')

  const firstCache = new PersistentScanCache(cacheFile)
  await firstCache.load()
  const first = await scanWorkspace([root], { store, dataDir, useCache: true, cache: firstCache })
  assert.ok(firstCache.size >= 2)
  await firstCache.flush()
  await firstCache.close()

  const secondCache = new PersistentScanCache(cacheFile)
  await secondCache.load()
  assert.ok(secondCache.size >= 2)
  const second = await scanWorkspace([root], { store, dataDir, useCache: true, cache: secondCache })
  assert.equal(treeDigestOf(second), treeDigestOf(first))
  assert.deepEqual(second.roots[0].entries.map((item) => item.path), first.roots[0].entries.map((item) => item.path))
})

test('withStoreLock is re-entrant inside one chain and serializes separate chains', async (t) => {
  const base = await tempRoot(t)
  let active = 0
  let maxActive = 0
  const order = []
  const task = (name, delay) => withStoreLock(base, async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    order.push(`${name}:in`)
    await new Promise((resolve) => setTimeout(resolve, delay))
    order.push(`${name}:out`)
    active -= 1
  })
  await Promise.all([task('a', 20), task('b', 5)])
  assert.equal(maxActive, 1)
  assert.equal(order.length, 4)
  for (const name of ['a', 'b']) {
    const inside = order.indexOf(`${name}:in`)
    const outside = order.indexOf(`${name}:out`)
    assert.ok(inside >= 0 && outside > inside)
  }

  let nested = false
  await withStoreLock(base, async () => {
    await withStoreLock(base, async () => { nested = true })
  })
  assert.equal(nested, true)

  const entered = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const first = withStoreLock(base, async () => {
    entered.push('first')
    await gate
  })
  while (entered.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  const second = withStoreLock(base, async () => { entered.push('second') })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(entered, ['first'], 'a separate async chain must wait for the held store lock')
  release()
  await Promise.all([first, second])
  assert.deepEqual(entered, ['first', 'second'])
  await assert.rejects(fs.access(path.join(base, 'locks', 'store.lock')), (error) => error.code === 'ENOENT')
})

test('GC and blob encryption serialize without losing snapshot data', async (t) => {
  const keyEnv = useKeyEnv(t, 'gc')
  delete process.env[keyEnv]
  const base = await tempRoot(t)
  const root = path.join(base, 'workspace')
  const dataDir = path.join(base, 'data')
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(path.join(root, 'a.txt'), 'kept-by-snapshot')
  await fs.writeFile(path.join(root, 'b.txt'), 'also-kept')
  const plainStore = new RewindStore(dataDir, { keyEnv })
  await plainStore.init()
  const scanned = await scanWorkspace([root], { store: plainStore, dataDir, useCache: false })
  const snapshot = await plainStore.saveSnapshot({
    sessionId: 's1', anchorSeq: 1, trigger: 'test', reason: '', workspace: scanned,
  })
  await plainStore.saveCheckpoint({ sessionId: 's1', snapshotId: snapshot.id, anchorSeq: 1, trigger: 'test' })
  const orphan = await plainStore.putBlob(Buffer.from('orphan-to-collect'))

  process.env[keyEnv] = 'gc-and-encryption key'
  const encrypted = new RewindStore(dataDir, { keyEnv })
  await encrypted.init()
  const [encryptResult, gcResult] = await Promise.all([
    encrypted.encryptExistingBlobs(),
    encrypted.gcStore({}),
  ])
  assert.equal(gcResult.unsafe, false)
  assert.equal(gcResult.snapshots.removed, 0)
  assert.ok(gcResult.blobs.removed >= 1)
  assert.ok(encryptResult.total >= 2)
  assert.equal(await encrypted.hasBlob(orphan), false)
  assert.equal(await encrypted.hasBlob(sha256('kept-by-snapshot')), true)
  assert.equal(await encrypted.hasBlob(sha256('also-kept')), true)
  assert.deepEqual(await encrypted.getBlob(sha256('kept-by-snapshot')), Buffer.from('kept-by-snapshot'))
  const restoredSnapshot = await encrypted.readSnapshot(snapshot.id)
  assert.equal(restoredSnapshot.id, snapshot.id)
  await assert.rejects(fs.access(path.join(dataDir, 'locks', 'store.lock')), (error) => error.code === 'ENOENT')
})
