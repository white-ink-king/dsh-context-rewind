import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  PathSafetyError,
  assertSafeWorkspaceTree,
  compareTrees,
  entryAbsolutePath,
  scanWorkspace,
  validateWorkspaceRoot,
} from './scan.js'
import { withRootLocks } from './lock.js'
import { compileExclusionSpec } from './exclude.js'
import { errorMessage, isWithin, newId, stableStringify } from './util.js'

function exclusionFor(spec) {
  return spec ? compileExclusionSpec(spec) : null
}

export class RestoreError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'RestoreError'
    this.code = code
    this.details = details
  }
}

/**
 * A test-only crash marker. A fault injector returns 'crash' (or true) at a
 * named point and executeRestore/rollbackOps propagate this error without
 * running normal error recovery, letting tests exercise startup recovery as
 * if the process had died at that exact step.
 */
export class SimulatedCrashError extends Error {
  constructor(point, details = {}) {
    super(`simulated crash at ${point}`)
    this.name = 'SimulatedCrashError'
    this.code = 'SIMULATED_CRASH'
    this.point = point
    this.details = details
  }
}

async function maybeCrash(faultInjector, point, info) {
  if (typeof faultInjector !== 'function') return
  const outcome = await faultInjector(point, info)
  if (outcome === 'crash' || outcome === true || outcome === point) {
    throw new SimulatedCrashError(point, info)
  }
}

async function crashAt(config, point, info) {
  await maybeCrash(config?.faultInjector, point, info)
}

function isSkippable(entry) {
  return entry?.skipped === true || entry?.type === 'special'
}

function depthOf(relativePath) {
  return relativePath ? relativePath.split('/').length : 0
}

function keyOf(root, relativePath) {
  return `${root}\u0000${relativePath}`
}

function txLogFile(store, txId) {
  return path.join(store.transactionsDir, `${txId}.log.jsonl`)
}

async function appendTxLog(store, tx, entry) {
  try {
    await fs.appendFile(txLogFile(store, tx.id), `${JSON.stringify({ time: Date.now(), ...entry })}\n`, 'utf8')
  } catch {
    // Logging progress is best-effort; tx.ops is the source of truth for rollback.
  }
}

async function readOpStatuses(store, txId) {
  const statuses = new Map()
  try {
    const text = await fs.readFile(txLogFile(store, txId), 'utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (entry.opId && (entry.event === 'started' || entry.event === 'done' || entry.event === 'skipped' || entry.event === 'failed' || entry.event === 'reversed')) {
          statuses.set(entry.opId, entry.event)
        }
      } catch {
        // A torn final line is ignored; the affected op is treated as pending
        // and reverse checks its filesystem effects.
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return statuses
}

async function addExpectedOp({ ops, gaps, root, expected }) {
  if (!expected || isSkippable(expected)) {
    gaps.push({
      root,
      path: expected?.path ?? null,
      type: expected?.type ?? null,
      reason: expected?.reason ?? (expected?.type === 'special' ? 'special-file' : 'content-not-archived'),
      skipped: true,
    })
    return
  }
  const abs = entryAbsolutePath(root, expected.path)
  const index = ops.length + 1
  const opId = `op-${String(index).padStart(6, '0')}`
  if (expected.type === 'dir') {
    ops.push({ id: opId, kind: 'mkdir', root, path: expected.path, abs, mode: expected.mode ?? null })
  } else if (expected.type === 'file') {
    if (!expected.sha256) {
      gaps.push({ root, path: expected.path, type: 'file', reason: 'missing-sha256', skipped: true })
      return
    }
    ops.push({
      id: opId,
      kind: 'writeFile',
      root,
      path: expected.path,
      abs,
      sha256: expected.sha256,
      mode: expected.mode ?? null,
      tempPath: path.join(path.dirname(abs), `.${path.basename(abs)}.dsh-rewind-${opId}.tmp`),
    })
  } else if (expected.type === 'symlink') {
    ops.push({
      id: opId,
      kind: 'createSymlink',
      root,
      path: expected.path,
      abs,
      target: expected.target,
      linkType: expected.linkType ?? 'file',
    })
  } else {
    gaps.push({ root, path: expected.path, type: expected.type, reason: expected.type === 'special' ? 'special-file' : 'unsupported-type', skipped: true })
  }
}

/**
 * Build an ordered list of filesystem operations. Destructive operations are
 * all quarantine moves (never direct deletes); writes/symlink creations happen
 * only after the old entry at the same path has been moved away.
 */
export function planRestoreOps({ targetWorkspace, currentWorkspace, txId, quarantineRoot }) {
  try {
    assertSafeWorkspaceTree(targetWorkspace)
    assertSafeWorkspaceTree(currentWorkspace)
  } catch (error) {
    if (error instanceof PathSafetyError) {
      throw new RestoreError('UNSAFE_TARGET_TREE', error.message, { safetyCode: error.code, ...error.details })
    }
    throw error
  }
  const diff = compareTrees(targetWorkspace, currentWorkspace)
  const ops = []
  const gaps = []
  const warnings = []
  const currentRoots = new Map((currentWorkspace.roots ?? []).map((root) => [root.path, root]))
  const addMkdir = (root, relativePath, abs, mode = null, extra = {}) => {
    const opId = `op-${String(ops.length + 1).padStart(6, '0')}`
    ops.push({ id: opId, kind: 'mkdir', root, path: relativePath, abs, mode, ...extra })
  }

  for (const root of targetWorkspace.roots ?? []) {
    if (root.exists && !currentRoots.get(root.path)?.exists) {
      addMkdir(root.path, '', root.path, null, { rootMkdir: true })
    }
  }

  const candidates = []
  for (const item of diff.toDelete) {
    candidates.push({
      kind: 'delete',
      root: item.root,
      path: item.path,
      abs: entryAbsolutePath(item.root, item.path),
      type: item.type,
      expected: null,
    })
  }
  for (const item of diff.toModify) {
    candidates.push({
      kind: 'modify',
      root: item.root,
      path: item.path,
      abs: entryAbsolutePath(item.root, item.path),
      type: item.type,
      expected: item.expected,
      reason: item.reason,
    })
  }
  candidates.sort((a, b) => (
    depthOf(a.path) - depthOf(b.path)
    || a.root.localeCompare(b.root)
    || a.path.localeCompare(b.path)
  ))
  const chosen = new Map()
  const hasChosenAncestor = (root, relativePath) => {
    const parts = relativePath.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      if (chosen.has(keyOf(root, parts.slice(0, i).join('/')))) return true
    }
    return false
  }
  for (const candidate of candidates) {
    if (hasChosenAncestor(candidate.root, candidate.path)) continue
    chosen.set(keyOf(candidate.root, candidate.path), candidate)
    const opId = `op-${String(ops.length + 1).padStart(6, '0')}`
    const quarantinePath = path.join(quarantineRoot, 'entries', opId, path.basename(candidate.abs))
    ops.push({
      id: opId,
      kind: 'quarantine',
      root: candidate.root,
      path: candidate.path,
      abs: candidate.abs,
      type: candidate.type,
      quarantinePath,
      reason: candidate.kind === 'modify' ? candidate.reason : 'extra-entry',
    })
    if (candidate.kind === 'modify') {
      addExpectedOp({ ops, gaps, root: candidate.root, expected: candidate.expected })
    }
  }

  const creates = [...diff.toCreate].sort((a, b) => (
    depthOf(a.path) - depthOf(b.path)
    || a.root.localeCompare(b.root)
    || a.path.localeCompare(b.path)
  ))
  for (const item of creates) {
    addExpectedOp({ ops, gaps, root: item.root, expected: item.entry })
  }

  for (const item of diff.unverified) {
    gaps.push({
      root: item.root,
      path: item.path,
      type: item.expected?.type ?? item.type ?? null,
      reason: item.reason,
      skipped: true,
    })
  }
  for (const root of diff.rootUnexpected) {
    warnings.push({
      root,
      kind: 'target-root-absent',
      message: 'This root exists now but is absent from the target snapshot; it was left untouched.',
    })
  }

  return { diff, ops, gaps, warnings }
}

/** Compare a target tree with a scan and classify only real mismatches as failures. */
export function verifyTree(targetWorkspace, actualWorkspace) {
  const diff = compareTrees(targetWorkspace, actualWorkspace)
  const failures = []
  const gaps = []
  const warnings = []
  for (const item of diff.toDelete) {
    failures.push({ kind: 'extra-entry', root: item.root, path: item.path, type: item.type })
  }
  for (const item of diff.toModify) {
    failures.push({ kind: 'unexpected-change', root: item.root, path: item.path, type: item.type, reason: item.reason })
  }
  for (const item of diff.toCreate) {
    if (isSkippable(item.entry)) {
      gaps.push({ root: item.root, path: item.path, type: item.type, reason: 'target-content-not-archived' })
    } else {
      failures.push({ kind: 'missing-entry', root: item.root, path: item.path, type: item.type })
    }
  }
  for (const item of diff.unverified) {
    if (isSkippable(item.expected)) {
      gaps.push({ root: item.root, path: item.path, type: item.expected?.type ?? item.type ?? null, reason: item.reason })
    } else {
      failures.push({ kind: 'unverified-entry', root: item.root, path: item.path, type: item.type, reason: item.reason })
    }
  }
  for (const root of diff.rootMissing) {
    failures.push({ kind: 'missing-root', root })
  }
  for (const root of diff.rootUnexpected) {
    warnings.push({ root, kind: 'target-root-absent', message: 'Root exists in workspace but is absent from target snapshot; left untouched.' })
  }
  return {
    ok: failures.length === 0,
    diff,
    failures,
    gaps,
    warnings,
  }
}

async function copyEntry(source, destination) {
  const stat = await fs.lstat(source)
  if (stat.isSymbolicLink()) {
    const target = await fs.readlink(source)
    let type = 'file'
    try {
      if ((await fs.stat(source)).isDirectory()) type = 'dir'
    } catch {
      // Broken links keep the 'file' hint; POSIX ignores it.
    }
    await fs.symlink(target, destination, type)
    return
  }
  if (stat.isDirectory()) {
    await fs.mkdir(destination)
    const names = await fs.readdir(source)
    for (const name of names) await copyEntry(path.join(source, name), path.join(destination, name))
    await fs.chmod(destination, stat.mode & 0o777).catch(() => {})
    return
  }
  if (stat.isFile()) {
    await fs.copyFile(source, destination)
    await fs.chmod(destination, stat.mode & 0o777).catch(() => {})
    return
  }
  throw new Error(`cannot move special filesystem entry: ${source}`)
}

async function movePath(source, destination) {
  try {
    await fs.rename(source, destination)
    return
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
  }
  const temp = path.join(path.dirname(destination), `.move-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`)
  try {
    await copyEntry(source, temp)
    await fs.rename(temp, destination)
    await fs.rm(source, { recursive: true, force: false })
  } catch (error) {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function addModeIfNeeded(target, mode) {
  if (process.platform !== 'win32' && typeof mode === 'number') {
    await fs.chmod(target, mode).catch(() => {})
  }
}

async function existsLstat(target) {
  try {
    return await fs.lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

function safeOpPath(op) {
  try {
    if (op.kind === 'mkdir' && (op.rootMkdir || op.path === '')) {
      const rootAbs = validateWorkspaceRoot(op.root)
      if (path.resolve(op.abs ?? '') !== rootAbs) {
        throw new RestoreError('UNSAFE_PATH', `stored operation target does not match its workspace root: ${op.root}`, { root: op.root })
      }
      return rootAbs
    }
    const abs = entryAbsolutePath(op.root, op.path)
    if (typeof op.abs !== 'string' || path.resolve(op.abs) !== abs) {
      throw new RestoreError('UNSAFE_PATH', `stored operation target does not match its relative path: ${op.path}`, { root: op.root, path: op.path })
    }
    return abs
  } catch (error) {
    if (error instanceof RestoreError) throw error
    if (error instanceof PathSafetyError) {
      throw new RestoreError('UNSAFE_PATH', error.message, { safetyCode: error.code, ...error.details })
    }
    throw error
  }
}

function assertSafeQuarantineRoot(store, quarantineRoot) {
  const base = path.resolve(store.quarantineDir)
  const rootAbs = path.resolve(quarantineRoot ?? '')
  if (rootAbs === base || !isWithin(base, rootAbs)) {
    throw new RestoreError('UNSAFE_PATH', `quarantine directory escapes the plugin data directory: ${quarantineRoot}`, { path: quarantineRoot })
  }
  return rootAbs
}

function safeQuarantinePath(quarantineRoot, candidate) {
  const rootAbs = path.resolve(quarantineRoot)
  const target = path.resolve(candidate ?? '')
  if (target === rootAbs || !isWithin(rootAbs, target)) {
    throw new RestoreError('UNSAFE_PATH', `quarantine path escapes its transaction directory: ${candidate}`, { path: candidate })
  }
  return target
}

/**
 * Walk every component between a workspace root and `directory` with lstat.
 * Symlinks, junction-like directory links, and files are never traversed.
 * With create=true, missing directories are created one component at a time
 * only after their parent has been verified to be a real directory.
 */
async function ensureRealDirectoryInsideRoot(root, directory, { create = false } = {}) {
  const rootAbs = validateWorkspaceRoot(root)
  const dirAbs = path.resolve(directory)
  if (!isWithin(rootAbs, dirAbs)) {
    throw new RestoreError('UNSAFE_PATH', `directory escapes recorded root: ${directory}`, { root: rootAbs, directory: dirAbs })
  }
  let rootStat = await existsLstat(rootAbs)
  if (!rootStat) {
    if (!create) throw new RestoreError('RESTORE_CONFLICT', `workspace root is missing: ${rootAbs}`)
    const parent = path.dirname(rootAbs)
    if (parent === rootAbs) throw new RestoreError('UNSAFE_PATH', `refusing to create a filesystem root: ${rootAbs}`)
    const parentStat = await existsLstat(parent)
    if (!parentStat?.isDirectory()) {
      throw new RestoreError('UNSAFE_PATH', `parent of workspace root is not a real directory: ${parent}`)
    }
    await fs.mkdir(rootAbs)
    rootStat = await existsLstat(rootAbs)
  }
  if (!rootStat?.isDirectory()) {
    throw new RestoreError('UNSAFE_PATH', `workspace root is not a real directory: ${rootAbs}`, { root: rootAbs })
  }
  if (dirAbs === rootAbs) return rootAbs
  const rel = path.relative(rootAbs, dirAbs)
  const parts = rel.split(path.sep).filter(Boolean)
  let current = rootAbs
  for (const part of parts) {
    current = path.join(current, part)
    let stat = await existsLstat(current)
    if (!stat) {
      if (!create) throw new RestoreError('RESTORE_CONFLICT', `directory is missing: ${current}`)
      await fs.mkdir(current)
      stat = await existsLstat(current)
    }
    if (!stat?.isDirectory()) {
      throw new RestoreError('UNSAFE_PATH', `path component is a symlink or not a directory: ${current}`, { path: current })
    }
  }
  return dirAbs
}

async function executeOp(store, op, tx) {
  const abs = safeOpPath(op)
  const quarantineRoot = assertSafeQuarantineRoot(store, tx.quarantineRoot)
  if (op.kind === 'mkdir') {
    if (op.rootMkdir || op.path === '') {
      const existing = await existsLstat(abs)
      if (existing) {
        if (existing.isDirectory()) return { status: 'skipped', reason: 'directory already exists' }
        throw new RestoreError('RESTORE_CONFLICT', `cannot create directory over existing non-directory: ${abs}`)
      }
      await ensureRealDirectoryInsideRoot(op.root, op.root, { create: true })
      return { status: 'done' }
    }
    const parent = path.dirname(abs)
    await ensureRealDirectoryInsideRoot(op.root, parent)
    const existing = await existsLstat(abs)
    if (existing) {
      if (existing.isDirectory()) return { status: 'skipped', reason: 'directory already exists' }
      throw new RestoreError('RESTORE_CONFLICT', `cannot create directory over existing non-directory: ${abs}`)
    }
    await fs.mkdir(abs, { recursive: false })
    await addModeIfNeeded(abs, op.mode)
    return { status: 'done' }
  }
  if (op.kind === 'writeFile') {
    const parent = path.dirname(abs)
    await ensureRealDirectoryInsideRoot(op.root, parent)
    const existing = await existsLstat(abs)
    if (existing) throw new RestoreError('RESTORE_CONFLICT', `refusing to overwrite an unprepared path: ${abs}`)
    const tempPath = path.resolve(op.tempPath ?? '')
    if (path.dirname(tempPath) !== parent || !isWithin(op.root, tempPath) || tempPath === abs) {
      throw new RestoreError('UNSAFE_PATH', `temporary file path escapes the target directory: ${op.tempPath}`, { path: op.tempPath })
    }
    const data = await store.getBlob(op.sha256)
    try {
      await fs.writeFile(tempPath, data, { flag: 'wx', mode: process.platform === 'win32' ? undefined : (op.mode ?? 0o600) })
      await fs.rename(tempPath, abs)
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {})
      throw error
    }
    await addModeIfNeeded(abs, op.mode)
    return { status: 'done' }
  }
  if (op.kind === 'createSymlink') {
    if (typeof op.target !== 'string' || op.target.includes('\u0000')) {
      throw new RestoreError('UNSAFE_PATH', `symlink target must be a string without NUL bytes: ${op.path}`, { path: op.path })
    }
    const parent = path.dirname(abs)
    await ensureRealDirectoryInsideRoot(op.root, parent)
    const existing = await existsLstat(abs)
    if (existing) throw new RestoreError('RESTORE_CONFLICT', `refusing to create a symlink over an existing path: ${abs}`)
    await fs.symlink(op.target, abs, process.platform === 'win32' ? (op.linkType === 'dir' ? 'dir' : 'file') : 'file')
    return { status: 'done' }
  }
  if (op.kind === 'quarantine') {
    const parent = path.dirname(abs)
    await ensureRealDirectoryInsideRoot(op.root, parent)
    const existing = await existsLstat(abs)
    if (!existing) return { status: 'skipped', reason: 'source path no longer exists' }
    const quarantinePath = safeQuarantinePath(quarantineRoot, op.quarantinePath)
    if (await existsLstat(quarantinePath)) {
      throw new RestoreError('RESTORE_CONFLICT', `quarantine destination already exists: ${quarantinePath}`)
    }
    await fs.mkdir(path.dirname(quarantinePath), { recursive: true })
    await movePath(abs, quarantinePath)
    return { status: 'done' }
  }
  throw new RestoreError('RESTORE_INTERNAL', `unknown restore op kind: ${op.kind}`)
}

async function removeCreatedPath(target, kind) {
  const stat = await existsLstat(target)
  if (!stat) return { removed: false }
  if (stat.isDirectory()) {
    if (kind === 'writeFile' || kind === 'createSymlink') {
      throw new Error(`expected a ${kind === 'writeFile' ? 'file' : 'symlink'} but found a directory: ${target}`)
    }
    const names = await fs.readdir(target)
    if (names.length > 0) throw new Error(`created directory is not empty: ${target}`)
    await fs.rmdir(target)
    return { removed: true }
  }
  await fs.rm(target, { force: true })
  return { removed: true }
}

/**
 * Reverse every planned operation. Safe for both live failures and crash
 * recovery: statuses from the JSONL log are consulted when present, and every
 * path is checked on disk so an op that never ran is a no-op.
 */
export async function rollbackOps(store, tx, options = {}) {
  const faultInjector = typeof options.faultInjector === 'function' ? options.faultInjector : null
  const statuses = await readOpStatuses(store, tx.id)
  const errors = []
  const warnings = []
  const conflicts = []
  let reversed = 0
  let quarantineRoot
  try {
    quarantineRoot = assertSafeQuarantineRoot(store, tx.quarantineRoot)
  } catch (error) {
    return {
      ok: false,
      reversedOps: 0,
      errors: [{ kind: 'unsafe-quarantine', message: errorMessage(error) }],
      warnings,
      conflicts,
    }
  }
  const ops = [...(tx.ops ?? [])].reverse()
  const journaled = Number(tx.journalVersion ?? 0) >= 2
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index]
    const opIndex = ops.length - 1 - index
    const status = statuses.get(op.id) ?? 'pending'
    // Journaled transactions log a 'started' entry immediately before each
    // forward operation. A pending operation therefore never touched the
    // filesystem and must not be reversed (otherwise rollback would delete the
    // original file planned for overwrite when the process died before any op
    // ran). Legacy transactions without 'started' entries keep the old
    // filesystem-inspection fallback.
    if (status === 'reversed') continue
    if (journaled && (status === 'pending' || status === 'skipped')) continue
    if (!journaled && status === 'skipped') continue
    const markReversed = async () => {
      await appendTxLog(store, tx, { opId: op.id, kind: op.kind, path: op.path, event: 'reversed' })
    }
    try {
      await maybeCrash(faultInjector, 'rollback:before-op', {
        txId: tx.id, opId: op.id, kind: op.kind, path: op.path, index: opIndex,
      })
      const abs = safeOpPath(op)
      const parent = path.dirname(abs)
      const isRootMkdir = op.kind === 'mkdir' && (op.rootMkdir || op.path === '')
      if (op.kind === 'writeFile') {
        let parentSafe = false
        try {
          await ensureRealDirectoryInsideRoot(op.root, parent)
          parentSafe = true
        } catch (error) {
          if (error?.code !== 'RESTORE_CONFLICT') throw error
        }
        if (parentSafe) {
          const tempPath = path.resolve(op.tempPath ?? '')
          if (path.dirname(tempPath) === parent && isWithin(op.root, tempPath) && tempPath !== abs) {
            await fs.rm(tempPath, { force: true }).catch(() => {})
          }
          await removeCreatedPath(abs, 'writeFile')
          reversed += 1
          await markReversed()
        }
      } else if (op.kind === 'createSymlink') {
        let parentSafe = false
        try {
          await ensureRealDirectoryInsideRoot(op.root, parent)
          parentSafe = true
        } catch (error) {
          if (error?.code !== 'RESTORE_CONFLICT') throw error
        }
        if (parentSafe) {
          await removeCreatedPath(abs, 'createSymlink')
          reversed += 1
          await markReversed()
        }
      } else if (op.kind === 'mkdir') {
        if (isRootMkdir) {
          const stat = await existsLstat(abs)
          if (!stat) {
            await markReversed()
            continue
          }
          if (!stat.isDirectory()) {
            errors.push({ opId: op.id, kind: 'mkdir', path: op.path, message: 'path is no longer a directory' })
            continue
          }
          const names = await fs.readdir(abs)
          if (names.length > 0) {
            errors.push({ opId: op.id, kind: 'mkdir', path: op.path, message: 'created directory is not empty; left in place' })
            continue
          }
          await fs.rmdir(abs)
          reversed += 1
          await markReversed()
        } else {
          let parentSafe = false
          try {
            await ensureRealDirectoryInsideRoot(op.root, parent)
            parentSafe = true
          } catch (error) {
            if (error?.code !== 'RESTORE_CONFLICT') throw error
          }
          if (!parentSafe) {
            await markReversed()
            continue
          }
          const stat = await existsLstat(abs)
          if (!stat) {
            await markReversed()
            continue
          }
          if (!stat.isDirectory()) {
            errors.push({ opId: op.id, kind: 'mkdir', path: op.path, message: 'path is no longer a directory' })
            continue
          }
          const names = await fs.readdir(abs)
          if (names.length > 0) {
            errors.push({ opId: op.id, kind: 'mkdir', path: op.path, message: 'created directory is not empty; left in place' })
            continue
          }
          await fs.rmdir(abs)
          reversed += 1
          await markReversed()
        }
      } else if (op.kind === 'quarantine') {
        await ensureRealDirectoryInsideRoot(op.root, parent, { create: true })
        const qpath = safeQuarantinePath(quarantineRoot, op.quarantinePath)
        const quarantined = await existsLstat(qpath)
        const target = await existsLstat(abs)
        if (!quarantined) {
          // Rollback may itself be interrupted and resumed. Once the quarantined
          // original has been moved back (or if the forward quarantine never
          // happened and the target is still in place), the path is already in
          // its pre-forward state and there is nothing left to reverse.
          if (!target) {
            errors.push({ opId: op.id, kind: 'quarantine', path: op.path, message: 'quarantined original is missing; cannot restore it automatically' })
            continue
          }
          await markReversed()
          continue
        }
        if (target) {
          const conflictPath = safeQuarantinePath(quarantineRoot, path.join(quarantineRoot, 'conflicts', `${op.id}-${path.basename(abs)}`))
          await fs.mkdir(path.dirname(conflictPath), { recursive: true })
          await movePath(abs, conflictPath)
          conflicts.push({ path: op.path, preservedAt: conflictPath })
        }
        await ensureRealDirectoryInsideRoot(op.root, parent, { create: true })
        await movePath(qpath, abs)
        reversed += 1
        await markReversed()
      } else {
        errors.push({ opId: op.id, kind: op.kind, message: 'unknown op kind in transaction' })
      }
      await maybeCrash(faultInjector, 'rollback:after-op', {
        txId: tx.id, opId: op.id, kind: op.kind, path: op.path, index: opIndex,
      })
    } catch (error) {
      if (error instanceof SimulatedCrashError) throw error
      errors.push({ opId: op.id, kind: op.kind, path: op.path, message: errorMessage(error) })
    }
  }
  if (warnings.length > 0) {
    // Reserved for future non-fatal rollback observations.
  }
  return { ok: errors.length === 0, reversedOps: reversed, errors, warnings, conflicts }
}

async function writeTx(store, tx, fields = {}) {
  Object.assign(tx, fields)
  await store.saveTransaction(tx)
  return tx
}

/**
 * Execute a prepared restore plan. The caller must hold workspace root locks,
 * have verified the current tree digest, and have created a safety snapshot.
 */
export async function executeRestore({
  store,
  dataDir,
  plan,
  targetSnapshot,
  safetySnapshot,
  sessionId,
  currentCursor,
  currentWorkspace,
  config = {},
}) {
  const injector = typeof config?.faultInjector === 'function' ? config.faultInjector : null
  const dataDirAbs = path.resolve(dataDir ?? store.dataDir)
  const roots = []
  for (const root of plan.roots ?? []) {
    let rootAbs
    try {
      rootAbs = validateWorkspaceRoot(root)
      assertSafeWorkspaceTree({ roots: [{ path: rootAbs, exists: false, entries: [] }] })
    } catch (error) {
      throw new RestoreError('UNSAFE_ROOT', `restore plan contains an unsafe workspace root: ${errorMessage(error)}`, { root })
    }
    if (isWithin(dataDirAbs, rootAbs)) {
      throw new RestoreError('UNSAFE_ROOT', `refusing to restore a workspace root inside the plugin data directory: ${rootAbs}`, { root: rootAbs })
    }
    if (!roots.includes(rootAbs)) roots.push(rootAbs)
  }
  if (roots.length === 0) throw new RestoreError('UNSAFE_ROOT', 'restore plan has no workspace roots')
  try {
    assertSafeWorkspaceTree(targetSnapshot.workspace)
  } catch (error) {
    if (error instanceof PathSafetyError) {
      throw new RestoreError('UNSAFE_TARGET_TREE', error.message, { safetyCode: error.code, ...error.details })
    }
    throw error
  }
  const targetRoots = (targetSnapshot.workspace.roots ?? []).map((root) => root.path).sort()
  if (stableStringify(targetRoots) !== stableStringify(roots.slice().sort())) {
    throw new RestoreError('PLAN_ROOT_MISMATCH', 'target snapshot roots do not match the restore plan roots', { planRoots: roots, targetRoots })
  }
  const txId = newId('tx')
  const quarantineRoot = assertSafeQuarantineRoot(store, path.join(store.quarantineDir, txId))
  const planned = planRestoreOps({
    targetWorkspace: targetSnapshot.workspace,
    currentWorkspace,
    txId,
    quarantineRoot,
  })
  const tx = {
    schemaVersion: 1,
    journalVersion: 2,
    kind: 'restore-transaction',
    id: txId,
    planId: plan.id,
    sourceSessionId: plan.sourceSessionId,
    childSessionId: sessionId,
    targetSeq: plan.targetSeq,
    status: 'in_progress',
    createdAt: Date.now(),
    roots: plan.roots,
    targetSnapshotId: targetSnapshot.id,
    safetySnapshotId: safetySnapshot.id,
    quarantineRoot,
    currentTreeDigestBefore: currentWorkspace.treeDigest,
    targetTreeDigest: targetSnapshot.workspace.treeDigest,
    ...(plan.exclusions ? { exclusion: plan.exclusions } : {}),
    ops: planned.ops,
    gaps: planned.gaps,
    warnings: planned.warnings,
    logFile: txLogFile(store, txId),
  }
  await store.saveTransaction(tx)
  await crashAt(config, 'restore:after-tx-saved', { txId, planId: plan.id, opCount: planned.ops.length })
  await appendTxLog(store, tx, { event: 'start', planId: plan.id, ops: planned.ops.length })

  let forwardVerification = null
  let restoreCheckpoint = null
  try {
    for (let opIndex = 0; opIndex < planned.ops.length; opIndex += 1) {
      const op = planned.ops[opIndex]
      await crashAt(config, 'restore:before-op', {
        txId, opIndex, opId: op.id, kind: op.kind, path: op.path,
      })
      let outcome
      await appendTxLog(store, tx, { opId: op.id, kind: op.kind, path: op.path, event: 'started' })
      try {
        outcome = await executeOp(store, op, tx)
      } catch (error) {
        await appendTxLog(store, tx, { opId: op.id, kind: op.kind, path: op.path, event: 'failed', message: errorMessage(error) })
        throw error
      }
      await appendTxLog(store, tx, { opId: op.id, kind: op.kind, path: op.path, event: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) })
      await crashAt(config, 'restore:after-op', {
        txId, opIndex, opId: op.id, kind: op.kind, path: op.path, status: outcome.status,
      })
    }
    await crashAt(config, 'restore:after-ops', { txId, opCount: planned.ops.length })

    await crashAt(config, 'restore:before-verify', { txId })
    const actualWorkspace = await scanWorkspace(plan.roots, {
      store,
      dataDir,
      maxFileBytes: config.maxFileBytes ?? 32 * 1024 * 1024,
      maxFiles: config.maxFiles ?? 200_000,
      useCache: false,
      exclusion: exclusionFor(plan.exclusions),
    })
    forwardVerification = verifyTree(targetSnapshot.workspace, actualWorkspace)
    tx.verification = {
      ok: forwardVerification.ok,
      failures: forwardVerification.failures.slice(0, 100),
      failureCount: forwardVerification.failures.length,
      gaps: [...planned.gaps, ...forwardVerification.gaps].slice(0, 100),
      warnings: [...planned.warnings, ...forwardVerification.warnings].slice(0, 100),
    }
    if (!forwardVerification.ok) {
      throw new RestoreError(
        'RESTORE_VERIFY_FAILED',
        `Post-restore verification found ${forwardVerification.failures.length} mismatch(es); rolling back.`,
        { failures: forwardVerification.failures.slice(0, 50) },
      )
    }
    await crashAt(config, 'restore:after-verify', {
      txId, failures: forwardVerification.failures.length,
    })

    restoreCheckpoint = await store.saveCheckpoint({
      sessionId,
      snapshotId: targetSnapshot.id,
      anchorSeq: currentCursor,
      coversThroughSeq: currentCursor,
      trigger: 'restore-applied',
      reason: `restored to seq ${plan.targetSeq} via plan ${plan.id}`,
      state: 'ok',
      stats: targetSnapshot.workspace.stats,
      gaps: [...planned.gaps, ...forwardVerification.gaps],
      extra: {
        roots: plan.roots,
        treeDigest: targetSnapshot.workspace.treeDigest,
        planId: plan.id,
        txId,
      },
    })

    // Persist the checkpoint reference before doing anything else. If the
    // process stops now, recovery knows to remove this checkpoint when it rolls
    // the transaction back instead of leaving an orphan restore-applied record.
    await writeTx(store, tx, { restoreCheckpointId: restoreCheckpoint.id })
    await crashAt(config, 'restore:after-checkpoint', { txId, checkpointId: restoreCheckpoint.id })
    await crashAt(config, 'restore:before-commit', { txId, checkpointId: restoreCheckpoint.id })
    await writeTx(store, tx, {
      status: 'committed',
      committedAt: Date.now(),
      restoreCheckpointId: restoreCheckpoint.id,
      opsExecuted: planned.ops.length,
    })
    await appendTxLog(store, tx, { event: 'committed', txId, checkpointId: restoreCheckpoint.id })
    await crashAt(config, 'restore:after-commit', { txId, checkpointId: restoreCheckpoint.id })
    return {
      ok: true,
      txId,
      quarantineRoot,
      opsPlanned: planned.ops.length,
      checkpoint: restoreCheckpoint,
      verification: {
        ok: true,
        failures: [],
        gaps: [...planned.gaps, ...forwardVerification.gaps],
        warnings: [...planned.warnings, ...forwardVerification.warnings],
        diffCounts: forwardVerification.diff.counts,
      },
    }
  } catch (error) {
    if (error instanceof SimulatedCrashError) {
      await appendTxLog(store, tx, { event: 'simulated-crash', point: error.point })
      throw error
    }
    await appendTxLog(store, tx, { event: 'rollback-start', reason: errorMessage(error) })
    await crashAt(config, 'restore:before-rollback', { txId, errorCode: error?.code ?? 'RESTORE_FAILED' })
    let rollback
    try {
      rollback = await rollbackOps(store, tx, { faultInjector: injector })
    } catch (rollbackError) {
      await appendTxLog(store, tx, {
        event: 'rollback-interrupted',
        point: rollbackError?.point ?? null,
        message: errorMessage(rollbackError),
      })
      throw rollbackError
    }
    let rollbackVerification = null
    if (rollback.ok && safetySnapshot) {
      try {
        const afterRollback = await scanWorkspace(plan.roots, {
          store,
          dataDir,
          maxFileBytes: config.maxFileBytes ?? 32 * 1024 * 1024,
          maxFiles: config.maxFiles ?? 200_000,
          useCache: false,
          exclusion: exclusionFor(plan.exclusions),
        })
        rollbackVerification = verifyTree(safetySnapshot.workspace, afterRollback)
        if (!rollbackVerification.ok) {
          rollback.ok = false
          rollback.errors.push({
            kind: 'rollback-verify',
            message: `Rollback verification found ${rollbackVerification.failures.length} mismatch(es).`,
            failures: rollbackVerification.failures.slice(0, 50),
          })
        }
      } catch (verifyError) {
        rollback.ok = false
        rollback.errors.push({ kind: 'rollback-verify', message: errorMessage(verifyError) })
      }
    }
    if (restoreCheckpoint) {
      try {
        await store.deleteCheckpoint(sessionId, restoreCheckpoint.id)
      } catch (deleteError) {
        rollback.errors.push({ kind: 'checkpoint-cleanup', message: errorMessage(deleteError) })
        rollback.ok = false
      }
    }
    await crashAt(config, 'restore:after-rollback-ops', { txId, rollbackOk: rollback.ok })
    await writeTx(store, tx, {
      status: rollback.ok ? 'rolled_back' : 'needs_manual',
      failedAt: Date.now(),
      error: {
        code: error?.code ?? 'RESTORE_FAILED',
        message: errorMessage(error),
        details: error?.details ?? null,
      },
      rollback: {
        ok: rollback.ok,
        reversedOps: rollback.reversedOps,
        errors: rollback.errors.slice(0, 100),
        conflicts: rollback.conflicts.slice(0, 100),
        verification: rollbackVerification ? {
          ok: rollbackVerification.ok,
          failureCount: rollbackVerification.failures.length,
          gaps: rollbackVerification.gaps.slice(0, 50),
        } : null,
      },
    })
    await appendTxLog(store, tx, { event: rollback.ok ? 'rolled-back' : 'needs-manual', errors: rollback.errors.length })
    await crashAt(config, 'restore:after-rollback-commit', { txId, rollbackOk: rollback.ok })
    return {
      ok: false,
      code: rollback.ok ? 'RESTORE_FAILED_ROLLED_BACK' : 'RESTORE_FAILED_ROLLBACK_INCOMPLETE',
      txId,
      quarantineRoot,
      message: errorMessage(error),
      errorCode: error?.code ?? 'RESTORE_FAILED',
      rollback,
      verification: forwardVerification ? {
        ok: false,
        failures: forwardVerification.failures.slice(0, 50),
        failureCount: forwardVerification.failures.length,
        gaps: [...planned.gaps, ...forwardVerification.gaps].slice(0, 50),
        warnings: [...planned.warnings, ...forwardVerification.warnings].slice(0, 50),
      } : null,
      gaps: planned.gaps,
      warnings: planned.warnings,
    }
  }
}

async function reconcilePlanAfterRecovery(store, tx, rollbackOk, failureMessage) {
  if (!tx.planId) return
  let plan
  try {
    plan = await store.readPlan(tx.planId)
  } catch {
    return
  }
  if (!plan || plan.status === 'committed' || plan.status === 'restore_interrupted') {
    if (plan && plan.status === 'committed' && !rollbackOk) {
      // A tx cannot be rolled back after a committed plan without manual work.
      plan.status = 'restore_interrupted'
      plan.recovery = { at: Date.now(), txId: tx.id, message: failureMessage ?? 'committed transaction later reported a recovery issue' }
      await store.savePlan(plan)
    }
    return
  }
  plan.status = rollbackOk ? 'restore_failed' : 'restore_interrupted'
  plan.updatedAt = Date.now()
  plan.recovery = {
    at: Date.now(),
    txId: tx.id,
    rolledBack: rollbackOk,
    message: failureMessage ?? (rollbackOk
      ? 'An interrupted restore was rolled back to the pre-restore state on startup. Retrying context_rewind_commit restore is allowed.'
      : 'An interrupted restore could not be fully rolled back on startup. Inspect the workspace, the safety snapshot, and the transaction quarantine before continuing.'),
  }
  await store.savePlan(plan)
}

/**
 * Startup recovery. Any transaction left in_progress by a crash is rolled back
 * under workspace locks, then verified against its pre-restore safety snapshot.
 * It is never rolled forward automatically. Plans are reconciled to
 * restore_failed (safe retry) or restore_interrupted (manual attention).
 */
export async function recoverInterruptedTransactions({ store, config = {}, logger = null }) {
  const log = (message) => {
    if (logger?.warn) logger.warn(`[context-rewind] ${message}`)
  }
  const transactions = await store.listTransactions()
  for (const tx of transactions) {
    if (tx.corrupt) {
      log(`transaction ${tx.id} is unreadable: ${tx.error}`)
      continue
    }
    if (tx.status !== 'in_progress' && tx.status !== 'rollback_in_progress') continue
    let rolledBack = false
    let message = null
    try {
      await withRootLocks(store.dataDir, tx.roots ?? [], async () => {
        const rollback = await rollbackOps(store, tx)
        if (rollback.ok && tx.restoreCheckpointId) {
          const checkpointSession = tx.childSessionId ?? tx.sourceSessionId
          if (checkpointSession) {
            try {
              await store.deleteCheckpoint(checkpointSession, tx.restoreCheckpointId)
            } catch (error) {
              rollback.ok = false
              rollback.errors.push({ kind: 'checkpoint-cleanup', message: errorMessage(error) })
            }
          }
        }
        let verification = null
        if (rollback.ok && tx.safetySnapshotId) {
          try {
            const safety = await store.readSnapshot(tx.safetySnapshotId)
            const actual = await scanWorkspace(tx.roots, {
              store,
              dataDir: store.dataDir,
              maxFileBytes: config.maxFileBytes ?? 32 * 1024 * 1024,
              maxFiles: config.maxFiles ?? 200_000,
              useCache: false,
              exclusion: exclusionFor(tx.exclusion),
            })
            verification = verifyTree(safety.workspace, actual)
            if (!verification.ok) {
              rollback.ok = false
              rollback.errors.push({ kind: 'rollback-verify', message: `Rollback verification found ${verification.failures.length} mismatch(es).` })
            }
          } catch (error) {
            rollback.ok = false
            rollback.errors.push({ kind: 'rollback-verify', message: errorMessage(error) })
          }
        }
        rolledBack = rollback.ok
        await writeTx(store, tx, {
          status: rollback.ok ? 'rolled_back' : 'needs_manual',
          recoveredAt: Date.now(),
          error: tx.error ?? { code: 'INTERRUPTED', message: 'DSH stopped while this restore transaction was in progress.' },
          rollback: {
            ok: rollback.ok,
            reversedOps: rollback.reversedOps,
            errors: rollback.errors.slice(0, 100),
            conflicts: rollback.conflicts.slice(0, 100),
            verification: verification ? { ok: verification.ok, failureCount: verification.failures.length } : null,
          },
        })
        await appendTxLog(store, tx, { event: rollback.ok ? 'recovered-rolled-back' : 'recovery-needs-manual' })
        message = rollback.ok ? null : rollback.errors.map((item) => item.message).join('; ')
      })
    } catch (error) {
      message = `recovery could not acquire workspace locks or run: ${errorMessage(error)}`
      rolledBack = false
      log(message)
    }
    await reconcilePlanAfterRecovery(store, tx, rolledBack, message).catch((error) => {
      log(`could not reconcile plan ${tx.planId}: ${errorMessage(error)}`)
    })
  }

  // Reconcile plans whose transaction was committed but whose plan update was
  // lost to a crash, or whose transaction vanished entirely. Never roll forward.
  const plans = await store.listPlans()
  for (const plan of plans) {
    if (plan.status !== 'restoring' && plan.status !== 'prepared' && plan.status !== 'branch_created') continue
    const related = transactions
      .filter((tx) => !tx.corrupt && tx.planId === plan.id)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const latest = related[0]
    if (!latest) {
      if (plan.status === 'restoring') {
        plan.status = 'restore_interrupted'
        plan.updatedAt = Date.now()
        plan.recovery = { at: Date.now(), txId: null, rolledBack: false, message: 'Plan was marked restoring but no transaction record remains.' }
        await store.savePlan(plan).catch((error) => log(`could not update plan ${plan.id}: ${errorMessage(error)}`))
      }
      continue
    }
    if (plan.status !== 'restoring') continue
    if (latest.status === 'committed') {
      plan.status = 'committed'
      plan.updatedAt = Date.now()
      plan.recovery = { at: Date.now(), txId: latest.id, rolledBack: false, message: 'Transaction had committed before the interruption; plan status was reconciled.' }
      await store.savePlan(plan).catch((error) => log(`could not update plan ${plan.id}: ${errorMessage(error)}`))
    } else if (latest.status === 'rolled_back') {
      plan.status = 'restore_failed'
      plan.updatedAt = Date.now()
      plan.recovery = { at: Date.now(), txId: latest.id, rolledBack: true, message: 'Transaction was rolled back after interruption; restore may be retried.' }
      await store.savePlan(plan).catch((error) => log(`could not update plan ${plan.id}: ${errorMessage(error)}`))
    } else if (latest.status === 'needs_manual') {
      plan.status = 'restore_interrupted'
      plan.updatedAt = Date.now()
      plan.recovery = { at: Date.now(), txId: latest.id, rolledBack: false, message: 'Transaction needs manual inspection.' }
      await store.savePlan(plan).catch((error) => log(`could not update plan ${plan.id}: ${errorMessage(error)}`))
    }
  }
}

export { isSkippable }
