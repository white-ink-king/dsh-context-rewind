import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  atomicWriteJson,
  atomicWriteFile,
  errorMessage,
  KeyedMutex,
  newId,
  pathExists,
  readJsonFile,
  sha256Buffer,
  stripIntegrity,
  verifySealedObject,
  sealObject,
} from './util.js'
import { BlobCipher, DEFAULT_KEY_ENV } from './crypto.js'
import { withStoreLock } from './lock.js'

function encodeKey(value) {
  return encodeURIComponent(value).replace(/\./g, '%2E').replace(/\*/g, '%2A')
}

function storeError(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

function integrityChecked(object, what, code = 'STORE_CORRUPT') {
  if (!object || typeof object !== 'object' || !verifySealedObject(object)) {
    throw storeError(code, `${what} integrity check failed`)
  }
  return object
}

function checkpointKey(sessionId, checkpointId) {
  return `${sessionId}\u0000${checkpointId}`
}

/** Small, index-safe projection of a full checkpoint record. */
function summarizeCheckpoint(checkpoint) {
  return {
    id: checkpoint.id ?? null,
    snapshotId: checkpoint.snapshotId ?? null,
    anchorSeq: checkpoint.anchorSeq ?? null,
    coversThroughSeq: checkpoint.coversThroughSeq ?? checkpoint.anchorSeq ?? null,
    trigger: checkpoint.trigger ?? null,
    createdAt: checkpoint.createdAt ?? null,
    state: checkpoint.state ?? null,
    ...(checkpoint.corrupt ? { corrupt: true } : {}),
    ...(checkpoint.extra?.treeDigest ? { treeDigest: checkpoint.extra.treeDigest } : {}),
  }
}

/**
 * Durable storage for file blobs, snapshots, lightweight checkpoint records,
 * tool coverage records, plans, branch bindings, transactions and quarantine.
 *
 * Layout under dataDir:
 *   objects/<aa>/<sha256>.data        content-addressed file bytes
 *   snapshots/<id>.json               sealed full snapshot (with workspace tree)
 *   sessions/<encodedId>/checkpoints/<id>.json
 *   sessions/<encodedId>/calls/<callIdHash>.json
 *   sessions/<encodedId>/retired.json
 *   bindings.json                     sealed branch lineage edges
 *   plans/<planId>.json               sealed plan document
 *   transactions/<txId>.json          sealed restore transaction
 *   quarantine/<txId>/...             removed files/directories preserved for rollback
 *   locks/                            workspace lock directories
 */
export class RewindStore {
  constructor(dataDir, options = {}) {
    this.dataDir = path.resolve(dataDir)
    this.keyEnv = options.keyEnv || DEFAULT_KEY_ENV
    this.cipher = new BlobCipher({
      keyEnv: this.keyEnv,
      saltFile: path.join(this.dataDir, 'crypto.json'),
    })
    this.objectsDir = path.join(this.dataDir, 'objects')
    this.snapshotsDir = path.join(this.dataDir, 'snapshots')
    this.treesDir = path.join(this.dataDir, 'trees')
    this.sessionsDir = path.join(this.dataDir, 'sessions')
    this.plansDir = path.join(this.dataDir, 'plans')
    this.transactionsDir = path.join(this.dataDir, 'transactions')
    this.quarantineDir = path.join(this.dataDir, 'quarantine')
    this.bindingsFile = path.join(this.dataDir, 'bindings.json')
    this.indexMutex = new KeyedMutex()
    this.treeCache = new Map()
    this.initialized = false
  }

  async init() {
    for (const dir of [
      this.dataDir, this.objectsDir, this.snapshotsDir, this.treesDir, this.sessionsDir,
      this.plansDir, this.transactionsDir, this.quarantineDir,
    ]) {
      await fs.mkdir(dir, { recursive: true })
    }
    await this.cipher.init()
    this.initialized = true
  }

  /** Whether new blobs will be encrypted, without exposing the key itself. */
  encryptionStatus() {
    return { enabled: this.cipher.enabled, keyEnv: this.keyEnv }
  }

  sessionDir(sessionId) {
    return path.join(this.sessionsDir, encodeKey(String(sessionId)))
  }

  checkpointDir(sessionId) {
    return path.join(this.sessionDir(sessionId), 'checkpoints')
  }

  callRecordDir(sessionId) {
    return path.join(this.sessionDir(sessionId), 'calls')
  }

  // ---------------------------------------------------------------- blobs

  blobPath(sha256) {
    return path.join(this.objectsDir, sha256.slice(0, 2), `${sha256}.data`)
  }

  async hasBlob(sha256) {
    try {
      const stat = await fs.stat(this.blobPath(sha256))
      return stat.isFile()
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
      throw error
    }
  }

  async putBlob(buffer) {
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
    const sha256 = sha256Buffer(data)
    const target = this.blobPath(sha256)
    if (await this.hasBlob(sha256)) return sha256
    await fs.mkdir(path.dirname(target), { recursive: true })
    const temp = path.join(path.dirname(target), `.${sha256}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`)
    const stored = this.cipher.encrypt(data, sha256)
    try {
      await fs.writeFile(temp, stored, { flag: 'wx' })
      try {
        await fs.rename(temp, target)
      } catch (error) {
        // Another writer may have completed the same content-addressed blob.
        if (await this.hasBlob(sha256)) {
          await fs.rm(temp, { force: true }).catch(() => {})
          return sha256
        }
        throw error
      }
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
    return sha256
  }

  async getBlob(sha256) {
    const target = this.blobPath(sha256)
    let data
    try {
      data = await fs.readFile(target)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw storeError('SNAPSHOT_INCOMPLETE', `content blob is missing: ${sha256}`)
      }
      throw error
    }
    const plaintext = this.cipher.decrypt(data, sha256)
    if (sha256Buffer(plaintext) !== sha256) {
      throw storeError('SNAPSHOT_INCOMPLETE', `content blob hash mismatch: ${sha256}`)
    }
    return plaintext
  }

  /**
   * Encrypt plaintext blobs in place under the store lock. Already encrypted
   * blobs are skipped, so this is safe to re-run after enabling the key.
   */
  async encryptExistingBlobs(options = {}) {
    return withStoreLock(this.dataDir, () => this.encryptExistingBlobsUnlocked(options), {
      operation: 'encrypt blobs',
      timeoutMs: 30 * 60 * 1000,
    })
  }

  async encryptExistingBlobsUnlocked({ dryRun = false } = {}) {
    if (!this.cipher.enabled) {
      throw storeError('ENCRYPTION_KEY_MISSING', `set ${this.keyEnv} before encrypting existing blobs`, { keyEnv: this.keyEnv })
    }
    let encrypted = 0
    let alreadyEncrypted = 0
    let total = 0
    const walk = async (dir) => {
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return
        throw error
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.isFile() && entry.name.endsWith('.data')) {
          total += 1
          const raw = await fs.readFile(full)
          if (BlobCipher.isEncrypted(raw)) {
            alreadyEncrypted += 1
            continue
          }
          if (dryRun) {
            encrypted += 1
            continue
          }
          const sha256 = path.basename(entry.name, '.data')
          if (sha256Buffer(raw) !== sha256) throw storeError('SNAPSHOT_INCOMPLETE', `content blob hash mismatch: ${sha256}`)
          await atomicWriteFile(full, this.cipher.encrypt(raw, sha256), { mode: 0o600 })
          encrypted += 1
        }
      }
    }
    await walk(this.objectsDir)
    return { total, alreadyEncrypted, encrypted, dryRun: dryRun === true }
  }

  // ------------------------------------------------------------- snapshots

  treePath(digest) {
    return path.join(this.treesDir, `${digest}.json`)
  }

  /**
   * Store a scanned workspace tree under its content digest. Trees are
   * immutable and shared by every snapshot with the same digest.
   */
  async saveTree(workspace) {
    if (!workspace || typeof workspace.treeDigest !== 'string' || workspace.treeDigest.length === 0) {
      throw new Error('saveTree requires a scanned workspace')
    }
    const digest = workspace.treeDigest
    const file = this.treePath(digest)
    if (await pathExists(file)) return { digest, file, reused: true }
    const record = sealObject({
      schemaVersion: 1,
      kind: 'workspace-tree',
      digest,
      createdAt: Date.now(),
      workspace,
    })
    try {
      await atomicWriteJson(file, record)
      return { digest, file, reused: false }
    } catch (error) {
      // Trees are content-addressed and immutable. Multiple snapshots can scan
      // the same workspace concurrently and race to create this exact file.
      // On Windows a rename over the just-created target fails with EPERM (or
      // EACCES) even when both writers hold identical data, so treat a readable
      // complete tree with the expected digest as a successful reuse.
      try {
        const existing = await this.readTree(digest)
        if (existing?.workspace?.treeDigest === digest) {
          return { digest, file, reused: true }
        }
      } catch {
        // Fall through to the original write error.
      }
      throw error
    }
  }

  async readTree(digest) {
    const cached = this.treeCache.get(digest)
    if (cached) return cached
    const tree = await readJsonFile(this.treePath(digest), null)
    if (!tree) throw storeError('TREE_MISSING', `workspace tree not found: ${digest}`)
    integrityChecked(tree, `workspace tree ${digest}`, 'TREE_CORRUPT')
    if (tree.digest !== digest || tree.workspace?.treeDigest !== digest) {
      throw storeError('TREE_CORRUPT', `workspace tree ${digest} does not match its digest`)
    }
    this.treeCache.set(digest, tree)
    if (this.treeCache.size > 16) this.treeCache.delete(this.treeCache.keys().next().value)
    return tree
  }

  async saveSnapshot({ sessionId, anchorSeq, coversThroughSeq, trigger, reason, workspace, createdAt = Date.now() }) {
    if (!workspace || !workspace.treeDigest) throw new Error('saveSnapshot requires a scanned workspace')
    const id = newId('snap')
    await this.saveTree(workspace)
    const snapshot = sealObject({
      schemaVersion: 2,
      kind: 'snapshot',
      id,
      sessionId,
      anchorSeq,
      coversThroughSeq: coversThroughSeq ?? anchorSeq,
      trigger,
      reason: reason ?? '',
      createdAt,
      treeDigest: workspace.treeDigest,
    })
    await atomicWriteJson(path.join(this.snapshotsDir, `${id}.json`), snapshot)
    return { ...snapshot, workspace }
  }

  async readSnapshot(id) {
    const file = path.join(this.snapshotsDir, `${id}.json`)
    const snapshot = await readJsonFile(file, null)
    if (!snapshot) throw storeError('SNAPSHOT_MISSING', `snapshot not found: ${id}`)
    integrityChecked(snapshot, `snapshot ${id}`, 'SNAPSHOT_CORRUPT')
    if (snapshot.workspace && typeof snapshot.workspace === 'object') return snapshot
    if (typeof snapshot.treeDigest !== 'string' || snapshot.treeDigest.length === 0) {
      throw storeError('SNAPSHOT_CORRUPT', `snapshot ${id} has neither an inline workspace nor a tree digest`)
    }
    let tree
    try {
      tree = await this.readTree(snapshot.treeDigest)
    } catch (error) {
      throw storeError('SNAPSHOT_CORRUPT', `snapshot ${id} references an unreadable workspace tree: ${errorMessage(error)}`)
    }
    return { ...snapshot, workspace: tree.workspace }
  }

  async listSnapshotFiles() {
    let names
    try {
      names = await fs.readdir(this.snapshotsDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    return names.filter((name) => name.endsWith('.json')).map((name) => path.join(this.snapshotsDir, name))
  }

  // ----------------------------------------------------------- checkpoints

  checkpointIndexPath(sessionId) {
    return path.join(this.sessionDir(sessionId), 'checkpoint-index.json')
  }

  async saveCheckpoint(input) {
    const {
      id = newId('cp'),
      sessionId,
      snapshotId = null,
      anchorSeq,
      coversThroughSeq = anchorSeq,
      trigger,
      reason = '',
      createdAt = Date.now(),
      state = snapshotId ? 'ok' : 'gap',
      gap = null,
      stats = null,
      gaps = null,
      extra = null,
    } = input
    const checkpoint = sealObject({
      schemaVersion: 1,
      kind: 'checkpoint',
      id,
      sessionId,
      snapshotId,
      anchorSeq,
      coversThroughSeq,
      trigger,
      reason,
      createdAt,
      state,
      gap,
      stats,
      gaps,
      ...(extra ? { extra } : {}),
    })
    await atomicWriteJson(path.join(this.checkpointDir(sessionId), `${id}.json`), checkpoint)
    await this.indexMutex.run(`checkpoint-index:${sessionId}`, async () => {
      const entries = await this.loadCheckpointIndexUnlocked(sessionId)
      const entry = summarizeCheckpoint(checkpoint)
      const next = [...entries.filter((item) => item.id !== entry.id), entry]
      await this.writeCheckpointIndexFile(sessionId, next)
    })
    return checkpoint
  }

  async deleteCheckpoint(sessionId, id) {
    await fs.rm(path.join(this.checkpointDir(sessionId), `${id}.json`), { force: true })
    await this.indexMutex.run(`checkpoint-index:${sessionId}`, async () => {
      // The directory scan inside load reconciles the index if the remove
      // happened outside this process or an earlier write was interrupted.
      const entries = await this.loadCheckpointIndexUnlocked(sessionId)
      if (entries.some((entry) => entry.id === id)) {
        await this.writeCheckpointIndexFile(sessionId, entries.filter((entry) => entry.id !== id))
      }
    })
  }

  async readCheckpoint(sessionId, id) {
    const file = path.join(this.checkpointDir(sessionId), `${id}.json`)
    const checkpoint = await readJsonFile(file, null)
    if (!checkpoint) throw storeError('CHECKPOINT_MISSING', `checkpoint not found: ${id}`)
    return integrityChecked(checkpoint, `checkpoint ${id}`)
  }

  async readCheckpointFiles(sessionId) {
    const dir = this.checkpointDir(sessionId)
    let names
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const checkpoints = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const fallbackId = name.slice(0, -5)
      let checkpoint
      try {
        checkpoint = await readJsonFile(path.join(dir, name), null)
      } catch {
        checkpoints.push({
          id: fallbackId,
          corrupt: true,
          state: 'gap',
          snapshotId: null,
          gap: { message: 'checkpoint file is unreadable' },
        })
        continue
      }
      if (checkpoint && checkpoint.schemaVersion === 1) {
        // Keep integrity failures visible as unusable entries instead of failing
        // the whole session listing or silently trusting corrupted metadata.
        if (!verifySealedObject(checkpoint)) {
          checkpoints.push({
            ...stripIntegrity(checkpoint ?? {}),
            id: checkpoint?.id ?? fallbackId,
            corrupt: true,
            state: 'gap',
            snapshotId: null,
            gap: { message: 'checkpoint metadata failed its integrity check' },
          })
          continue
        }
        if (checkpoint.kind && checkpoint.kind !== 'checkpoint') continue
        checkpoints.push(checkpoint)
      }
    }
    return checkpoints
  }

  async listCheckpoints(sessionId) {
    return this.readCheckpointFiles(sessionId)
  }

  async listCheckpointsSortedDesc(sessionId) {
    const list = await this.listCheckpoints(sessionId)
    return list.sort(compareCheckpointsDesc)
  }

  async writeCheckpointIndexFile(sessionId, entries) {
    const list = [...entries].sort(compareCheckpointsDesc)
    const doc = sealObject({
      schemaVersion: 1,
      kind: 'checkpoint-index',
      sessionId,
      updatedAt: Date.now(),
      entries: list,
    })
    await atomicWriteJson(this.checkpointIndexPath(sessionId), doc)
    return list
  }

  async rebuildCheckpointIndexUnlocked(sessionId) {
    const dir = this.checkpointDir(sessionId)
    let exists = true
    try {
      await fs.access(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') exists = false
      else throw error
    }
    if (!exists) return []
    const checkpoints = await this.readCheckpointFiles(sessionId)
    return this.writeCheckpointIndexFile(sessionId, checkpoints.map(summarizeCheckpoint))
  }

  async loadCheckpointIndexUnlocked(sessionId) {
    let doc
    try {
      doc = await readJsonFile(this.checkpointIndexPath(sessionId), null)
    } catch {
      doc = null
    }
    let names
    try {
      names = (await fs.readdir(this.checkpointDir(sessionId))).filter((name) => name.endsWith('.json'))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      names = []
    }
    const ids = new Set(names.map((name) => name.slice(0, -5)))
    const validDoc = doc && typeof doc === 'object' && verifySealedObject(doc)
      && doc.schemaVersion === 1 && doc.kind === 'checkpoint-index'
      && doc.sessionId === sessionId && Array.isArray(doc.entries)
    if (validDoc) {
      const seen = new Set()
      let matches = doc.entries.length === ids.size
      for (const entry of doc.entries) {
        if (!entry || typeof entry.id !== 'string' || !ids.has(entry.id) || seen.has(entry.id)) {
          matches = false
          break
        }
        seen.add(entry.id)
      }
      if (matches) return doc.entries
    }
    return this.rebuildCheckpointIndexUnlocked(sessionId)
  }

  async rebuildCheckpointIndex(sessionId) {
    return this.indexMutex.run(`checkpoint-index:${sessionId}`, () => this.rebuildCheckpointIndexUnlocked(sessionId))
  }

  async listCheckpointIndex(sessionId) {
    return this.indexMutex.run(`checkpoint-index:${sessionId}`, () => this.loadCheckpointIndexUnlocked(sessionId))
  }

  // ---------------------------------------------------------- call records

  callRecordPath(sessionId, callId) {
    return path.join(this.callRecordDir(sessionId), `${sha256Buffer(Buffer.from(String(callId)))}.json`)
  }

  async saveCallRecord(sessionId, record) {
    const sealed = sealObject({
      schemaVersion: 1,
      kind: 'call-record',
      sessionId,
      callId: record.callId,
      name: record.name,
      ok: Boolean(record.ok),
      skipped: record.skipped === true,
      reason: record.reason ?? null,
      snapshotId: record.snapshotId ?? null,
      checkpointId: record.checkpointId ?? null,
      checkpointAnchorSeq: record.checkpointAnchorSeq ?? null,
      anchorSeq: record.anchorSeq ?? null,
      recordedAt: record.recordedAt ?? Date.now(),
      ...(record.extra ?? {}),
    })
    await atomicWriteJson(this.callRecordPath(sessionId, record.callId), sealed)
    return sealed
  }

  async listCallRecords(sessionId) {
    const dir = this.callRecordDir(sessionId)
    let names
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const records = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = await readJsonFile(path.join(dir, name), null)
      if (record && verifySealedObject(record)) records.push(record)
    }
    return records
  }

  // --------------------------------------------------------------- retired

  async writeRetired(sessionId, retired) {
    const doc = sealObject({
      schemaVersion: 1,
      kind: 'retired',
      sessionId,
      childSessionId: retired.childSessionId,
      planId: retired.planId ?? null,
      cutSeq: retired.cutSeq ?? null,
      retiredAt: retired.retiredAt ?? Date.now(),
      reason: retired.reason ?? 'rewind-branch-created',
    })
    await atomicWriteJson(path.join(this.sessionDir(sessionId), 'retired.json'), doc)
    return doc
  }

  async readRetired(sessionId) {
    try {
      const doc = await readJsonFile(path.join(this.sessionDir(sessionId), 'retired.json'), null)
      if (!doc) return null
      if (!verifySealedObject(doc)) {
        return { ...stripIntegrity(doc), corrupt: true, childSessionId: doc?.childSessionId ?? null }
      }
      return doc
    } catch {
      return { corrupt: true, childSessionId: null, retiredAt: null, reason: 'retired marker unreadable' }
    }
  }

  // -------------------------------------------------------------- bindings

  async readBindings() {
    const doc = await readJsonFile(this.bindingsFile, null)
    if (!doc) return { schemaVersion: 1, kind: 'bindings', edges: [] }
    if (!verifySealedObject(doc) || !Array.isArray(doc.edges)) {
      throw storeError('BINDINGS_CORRUPT', 'branch binding file failed its integrity check')
    }
    return doc
  }

  async writeBindings(edges) {
    const doc = sealObject({
      schemaVersion: 1,
      kind: 'bindings',
      edges,
    })
    await atomicWriteJson(this.bindingsFile, doc)
    return doc
  }

  async addBinding(edge) {
    return this.indexMutex.run('bindings', async () => {
      const doc = await this.readBindings()
      const exists = doc.edges.some((item) => item.childSessionId === edge.childSessionId)
      if (exists) return doc
      const sealedEdge = sealObject({
        schemaVersion: 1,
        kind: 'binding-edge',
        parentSessionId: edge.parentSessionId,
        childSessionId: edge.childSessionId,
        cutSeq: edge.cutSeq,
        planId: edge.planId ?? null,
        createdAt: edge.createdAt ?? Date.now(),
        reason: edge.reason ?? 'context-rewind-branch',
        branchRootSnapshotId: edge.branchRootSnapshotId ?? null,
      })
      const edges = [...doc.edges, sealedEdge]
      await this.writeBindings(edges)
      return { ...doc, edges }
    })
  }

  // ----------------------------------------------------------------- plans

  planPath(planId) {
    return path.join(this.plansDir, `${planId}.json`)
  }

  async savePlan(plan) {
    const sealed = sealObject(plan)
    await atomicWriteJson(this.planPath(plan.id), sealed)
    return sealed
  }

  async readPlan(planId) {
    const plan = await readJsonFile(this.planPath(planId), null)
    if (!plan) throw storeError('PLAN_NOT_FOUND', `plan not found: ${planId}`)
    if (!verifySealedObject(plan)) throw storeError('PLAN_CORRUPT', `plan integrity check failed: ${planId}`)
    return plan
  }

  async listPlans() {
    let names
    try {
      names = await fs.readdir(this.plansDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const plans = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const plan = await readJsonFile(path.join(this.plansDir, name), null)
      if (plan) plans.push(plan)
    }
    return plans
  }

  // ---------------------------------------------------------- transactions

  transactionPath(txId) {
    return path.join(this.transactionsDir, `${txId}.json`)
  }

  async saveTransaction(tx) {
    const sealed = sealObject(tx)
    await atomicWriteJson(this.transactionPath(tx.id), sealed)
    return sealed
  }

  async readTransaction(txId) {
    const tx = await readJsonFile(this.transactionPath(txId), null)
    if (!tx) throw storeError('TRANSACTION_MISSING', `transaction not found: ${txId}`)
    if (!verifySealedObject(tx)) throw storeError('TRANSACTION_CORRUPT', `transaction integrity check failed: ${txId}`)
    return tx
  }

  async listTransactions() {
    let names
    try {
      names = await fs.readdir(this.transactionsDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const transactions = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        transactions.push(await this.readTransaction(name.slice(0, -5)))
      } catch (error) {
        // Keep corrupt transaction files discoverable by their filename.
        transactions.push({ id: name.slice(0, -5), status: 'corrupt', corrupt: true, error: errorMessage(error) })
      }
    }
    return transactions
  }

  // -------------------------------------------------------------------- gc

  async referencedBlobs({ excludeSnapshotIds = null } = {}) {
    const refs = new Set()
    const files = await this.listSnapshotFiles()
    for (const file of files) {
      if (excludeSnapshotIds?.has(path.basename(file, '.json'))) continue
      const snapshot = await readJsonFile(file, null)
      if (!snapshot || !verifySealedObject(snapshot)) continue
      let workspace = snapshot.workspace
      if (!workspace && typeof snapshot.treeDigest === 'string') {
        try {
          workspace = (await this.readTree(snapshot.treeDigest)).workspace
        } catch {
          workspace = null
        }
      }
      for (const root of workspace?.roots ?? []) {
        for (const entry of root.entries ?? []) {
          if (entry.type === 'file' && !entry.skipped && entry.sha256) refs.add(entry.sha256)
        }
      }
    }
    return refs
  }

  async listTreeFiles() {
    let names
    try {
      names = await fs.readdir(this.treesDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    return names.filter((name) => name.endsWith('.json')).map((name) => path.join(this.treesDir, name))
  }

  async gcBlobs({ dryRun = false, excludeSnapshotIds = null } = {}) {
    const refs = await this.referencedBlobs({ excludeSnapshotIds })
    const removed = []
    const kept = []
    async function walk(dir) {
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT') return
        throw error
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.isFile() && entry.name.endsWith('.data')) {
          const sha = entry.name.slice(0, -5)
          if (refs.has(sha)) {
            kept.push(sha)
          } else {
            removed.push(sha)
            if (!dryRun) await fs.rm(full, { force: true })
          }
        }
      }
    }
    await walk(this.objectsDir)

    const referencedTrees = new Set()
    for (const file of await this.listSnapshotFiles()) {
      if (excludeSnapshotIds?.has(path.basename(file, '.json'))) continue
      const snapshot = await readJsonFile(file, null)
      if (!snapshot) continue
      if (typeof snapshot.treeDigest === 'string') referencedTrees.add(snapshot.treeDigest)
      else if (typeof snapshot.workspace?.treeDigest === 'string') referencedTrees.add(snapshot.workspace.treeDigest)
    }
    const orphanTrees = []
    const treeFiles = await this.listTreeFiles()
    for (const file of treeFiles) {
      const digest = path.basename(file, '.json')
      if (referencedTrees.has(digest)) continue
      orphanTrees.push(digest)
      if (!dryRun) await fs.rm(file, { force: true })
    }
    return {
      referenced: refs.size,
      kept: kept.length,
      removed: removed.length,
      removedBlobs: dryRun ? removed : undefined,
      treesReferenced: referencedTrees.size,
      treesKept: treeFiles.length - orphanTrees.length,
      treesRemoved: orphanTrees.length,
      orphanTrees: dryRun ? orphanTrees : undefined,
      dryRun,
    }
  }

  async listSessionIds() {
    let entries
    try {
      entries = await fs.readdir(this.sessionsDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const ids = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        ids.push(decodeURIComponent(entry.name))
      } catch {
        ids.push(entry.name)
      }
    }
    return ids.sort()
  }

  async summarizeDirectory(dir) {
    let files = 0
    let bytes = 0
    async function walk(current) {
      let entries
      try {
        entries = await fs.readdir(current, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return
        throw error
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.isFile()) {
          try {
            const stat = await fs.stat(full)
            files += 1
            bytes += stat.size
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
        }
      }
    }
    await walk(dir)
    return { files, bytes }
  }

  /** Storage report grouped by data category, safe to run at any time. */
  async storageReport() {
    const sum = (items) => items.reduce((acc, item) => ({ files: acc.files + item.files, bytes: acc.bytes + item.bytes }), { files: 0, bytes: 0 })
    const [total, objects, trees, snapshots, plans, transactions, quarantine, sessions, locks] = await Promise.all([
      this.summarizeDirectory(this.dataDir),
      this.summarizeDirectory(this.objectsDir),
      this.summarizeDirectory(this.treesDir),
      this.summarizeDirectory(this.snapshotsDir),
      this.summarizeDirectory(this.plansDir),
      this.summarizeDirectory(this.transactionsDir),
      this.summarizeDirectory(this.quarantineDir),
      this.summarizeDirectory(this.sessionsDir),
      this.summarizeDirectory(path.join(this.dataDir, 'locks')),
    ])
    const checkpointDirs = []
    const callDirs = []
    for (const sessionId of await this.listSessionIds()) {
      checkpointDirs.push(this.summarizeDirectory(this.checkpointDir(sessionId)))
      callDirs.push(this.summarizeDirectory(this.callRecordDir(sessionId)))
    }
    return {
      dataDir: this.dataDir,
      generatedAt: Date.now(),
      total,
      objects,
      trees,
      snapshots,
      plans,
      transactions,
      quarantine,
      sessions,
      checkpoints: sum(await Promise.all(checkpointDirs)),
      callRecords: sum(await Promise.all(callDirs)),
      locks,
    }
  }

  /**
   * Checkpoints, snapshots and lineage state that cleanup must never remove:
   * anything referenced by an unfinished plan or transaction, plus snapshots
   * that are branch lineage roots.
   */
  async collectProtectedState() {
    const protectedCheckpoints = new Set()
    const protectedSnapshots = new Set()
    const issues = []
    let activePlans = 0
    let activeTransactions = 0
    const protectCheckpoint = (sessionId, id) => {
      if (typeof sessionId === 'string' && sessionId && typeof id === 'string' && id) {
        protectedCheckpoints.add(checkpointKey(sessionId, id))
      }
    }
    const protectSnapshot = (id) => {
      if (typeof id === 'string' && id) protectedSnapshots.add(id)
    }

    let plans = []
    try {
      plans = await this.listPlans()
    } catch (error) {
      issues.push(`plans could not be listed: ${errorMessage(error)}`)
    }
    for (const plan of plans) {
      if (!plan || !verifySealedObject(plan)) {
        issues.push(`plan failed its integrity check: ${plan?.id ?? 'unknown'}`)
        continue
      }
      if (plan.status === 'committed') continue
      activePlans += 1
      protectCheckpoint(plan.sourceSessionId, plan.checkpoint?.id)
      protectCheckpoint(plan.sourceSessionId, plan.checkpointId)
      protectSnapshot(plan.checkpoint?.snapshotId)
      const branchSessionId = plan.branch?.sessionId ?? null
      protectCheckpoint(branchSessionId, plan.branch?.branchRootCheckpointId)
      protectCheckpoint(branchSessionId, plan.branchRootCheckpointId)
      protectCheckpoint(branchSessionId, plan.restore?.safetyCheckpointId)
      protectCheckpoint(branchSessionId, plan.safetyCheckpointId)
      for (const id of [
        plan.branch?.branchRootSnapshotId,
        plan.branchRootSnapshotId,
        plan.restore?.safetySnapshotId,
        plan.safetySnapshotId,
      ]) protectSnapshot(id)
    }

    let transactions = []
    try {
      transactions = await this.listTransactions()
    } catch (error) {
      issues.push(`transactions could not be listed: ${errorMessage(error)}`)
    }
    for (const tx of transactions) {
      if (tx?.corrupt) {
        issues.push(`transaction failed its integrity check: ${tx.id ?? 'unknown'}`)
        continue
      }
      if (tx.status === 'committed' || tx.status === 'rolled_back') continue
      activeTransactions += 1
      protectCheckpoint(tx.childSessionId, tx.restoreCheckpointId)
      protectCheckpoint(tx.sourceSessionId, tx.restoreCheckpointId)
      protectSnapshot(tx.targetSnapshotId)
      protectSnapshot(tx.safetySnapshotId)
    }

    try {
      const bindings = await this.readBindings()
      for (const edge of bindings.edges ?? []) protectSnapshot(edge?.branchRootSnapshotId)
    } catch (error) {
      issues.push(`branch bindings could not be read: ${errorMessage(error)}`)
    }

    return { protectedCheckpoints, protectedSnapshots, activePlans, activeTransactions, issues }
  }

  /**
   * Clean up stored data. Unreferenced snapshots, trees and blobs are always
   * candidates; with keepCheckpoints=N, only the newest N successful
   * checkpoints per session are retained. Records referenced by unfinished
   * plans or transactions and lineage-root snapshots are always preserved.
   * If protected state cannot be read reliably, destructive retention is
   * skipped and the reason is reported.
   */
  async gcStore(options = {}) {
    return withStoreLock(this.dataDir, () => this.gcStoreUnlocked(options), {
      timeoutMs: options.lockTimeoutMs ?? 120_000,
    })
  }

  async gcStoreUnlocked({ dryRun = false, keepCheckpoints = null } = {}) {
    if (keepCheckpoints !== null && (!Number.isInteger(keepCheckpoints) || keepCheckpoints < 1)) {
      throw storeError('GC_INVALID_KEEP', 'keepCheckpoints must be a positive integer')
    }
    const before = await this.storageReport()
    const protection = await this.collectProtectedState()
    const result = {
      dryRun,
      keepCheckpoints,
      unsafe: protection.issues.length > 0,
      issues: protection.issues,
      protected: {
        activePlans: protection.activePlans,
        activeTransactions: protection.activeTransactions,
        checkpoints: protection.protectedCheckpoints.size,
        snapshots: protection.protectedSnapshots.size,
      },
      checkpoints: { total: 0, kept: 0, removed: 0, protectedKept: 0, gapsKept: 0, removedIds: [], skipped: false },
      snapshots: { total: 0, kept: 0, removed: 0, removedIds: [], skipped: false },
      blobs: null,
      trees: null,
      storage: null,
    }
    const snapshotKeep = new Set(protection.protectedSnapshots)

    if (!result.unsafe) {
      const removedBySession = new Map()
      for (const sessionId of await this.listSessionIds()) {
        const checkpoints = await this.listCheckpoints(sessionId)
        result.checkpoints.total += checkpoints.length
        const keptIds = new Set()
        if (keepCheckpoints === null) {
          for (const cp of checkpoints) keptIds.add(cp.id)
        } else {
          const successful = checkpoints
            .filter((cp) => !cp.corrupt && cp.state === 'ok' && cp.snapshotId)
            .sort(compareCheckpointsDesc)
          for (const cp of successful.slice(0, keepCheckpoints)) keptIds.add(cp.id)
        }
        for (const cp of checkpoints) {
          if (cp.corrupt || cp.state !== 'ok' || !cp.snapshotId) {
            keptIds.add(cp.id)
            if (cp.state === 'gap') result.checkpoints.gapsKept += 1
            continue
          }
          if (keepCheckpoints === null || keptIds.has(cp.id)) continue
          if (protection.protectedCheckpoints.has(checkpointKey(sessionId, cp.id))) {
            keptIds.add(cp.id)
            result.checkpoints.protectedKept += 1
            continue
          }
          result.checkpoints.removedIds.push({ sessionId, id: cp.id })
        }
        for (const cp of checkpoints) {
          if (keptIds.has(cp.id) && cp.snapshotId) snapshotKeep.add(cp.snapshotId)
        }
        const removed = [...new Set(checkpoints.filter((cp) => !keptIds.has(cp.id)).map((cp) => cp.id))]
        if (removed.length > 0) removedBySession.set(sessionId, removed)
      }
      result.checkpoints.removed = [...removedBySession.values()].reduce((count, ids) => count + ids.length, 0)
      result.checkpoints.kept = result.checkpoints.total - result.checkpoints.removed

      if (!dryRun) {
        for (const [sessionId, ids] of removedBySession) {
          for (const id of ids) {
            await fs.rm(path.join(this.checkpointDir(sessionId), `${id}.json`), { force: true })
          }
          await this.rebuildCheckpointIndex(sessionId)
        }
      }

      for (const file of await this.listSnapshotFiles()) {
        const id = path.basename(file, '.json')
        result.snapshots.total += 1
        if (snapshotKeep.has(id)) {
          result.snapshots.kept += 1
          continue
        }
        result.snapshots.removed += 1
        result.snapshots.removedIds.push(id)
        if (!dryRun) await fs.rm(file, { force: true })
      }
    } else {
      result.checkpoints.skipped = true
      result.snapshots.skipped = true
      // Counts only; nothing is removed while protected state is unreadable.
      for (const sessionId of await this.listSessionIds()) {
        result.checkpoints.total += (await this.listCheckpoints(sessionId)).length
      }
      result.checkpoints.kept = result.checkpoints.total
      result.snapshots.total = (await this.listSnapshotFiles()).length
      result.snapshots.kept = result.snapshots.total
    }

    const dryRunExcludedSnapshots = new Set(result.snapshots.removedIds)
    const gc = await this.gcBlobs({ dryRun, excludeSnapshotIds: dryRun ? dryRunExcludedSnapshots : null })
    result.blobs = {
      referenced: gc.referenced,
      kept: gc.kept,
      removed: gc.removed,
      ...(dryRun ? { removedBlobs: gc.removedBlobs } : {}),
    }
    result.trees = {
      referenced: gc.treesReferenced,
      kept: gc.treesKept,
      removed: gc.treesRemoved,
      ...(dryRun ? { orphanTrees: gc.orphanTrees } : {}),
    }
    const after = dryRun ? before : await this.storageReport()
    result.storage = { before, after, reclaimedBytes: Math.max(0, before.total.bytes - after.total.bytes) }
    return result
  }
}

export function compareCheckpointsDesc(a, b) {
  if ((a.anchorSeq ?? -1) !== (b.anchorSeq ?? -1)) return (b.anchorSeq ?? -1) - (a.anchorSeq ?? -1)
  if ((a.createdAt ?? 0) !== (b.createdAt ?? 0)) return (b.createdAt ?? 0) - (a.createdAt ?? 0)
  const aId = String(a.id ?? '')
  const bId = String(b.id ?? '')
  return aId < bId ? -1 : aId > bId ? 1 : 0
}

export { storeError }
