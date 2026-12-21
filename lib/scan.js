import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  fromPosixRelative,
  isWithin,
  mapLimit,
  realpathOrResolve,
  resolveFromCwd,
  sha256Buffer,
  sha256Text,
  stableStringify,
  toPosixRelative,
} from './util.js'
import { compileExclusionSpec } from './exclude.js'

export const DEFAULT_EXCLUDED_NAMES = ['.git']
const HASH_CONCURRENCY = 8
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

export class SnapshotLimitError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SnapshotLimitError'
    this.code = code
    this.details = details
  }
}

/** A path, root, or stored tree failed strict safety validation. */
export class PathSafetyError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'PathSafetyError'
    this.code = code
    this.details = details
  }
}

/**
 * Validate a POSIX-style relative path from a snapshot or transaction.
 * Snapshot paths are always slash-separated and relative to a root. Rejecting
 * traversal, absolute paths, NULs, and Windows device names keeps a malformed
 * manifest from redirecting a restore outside the workspace root.
 */
export function validateRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new PathSafetyError('INVALID_RELATIVE_PATH', 'stored relative path must be a non-empty string', { path: relativePath })
  }
  if (relativePath.includes('\u0000')) {
    throw new PathSafetyError('INVALID_RELATIVE_PATH', 'stored relative path contains a NUL byte', { path: relativePath })
  }
  if (relativePath.startsWith('/') || relativePath.endsWith('/') || relativePath.includes('//')) {
    throw new PathSafetyError('INVALID_RELATIVE_PATH', `stored relative path must not be absolute or contain empty segments: ${relativePath}`, { path: relativePath })
  }
  if (process.platform === 'win32' && relativePath.includes('\\')) {
    throw new PathSafetyError('INVALID_RELATIVE_PATH', `stored relative path must not contain backslashes on Windows: ${relativePath}`, { path: relativePath })
  }
  const segments = relativePath.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new PathSafetyError('INVALID_RELATIVE_PATH', `stored relative path contains a traversal segment: ${relativePath}`, { path: relativePath, segment })
    }
    if (process.platform === 'win32') {
      if (/[<>:"|?*\u0000-\u001f]/.test(segment)) {
        throw new PathSafetyError('INVALID_RELATIVE_PATH', `stored relative path contains characters that are unsafe on Windows: ${relativePath}`, { path: relativePath, segment })
      }
      if (segment.endsWith('.') || segment.endsWith(' ')) {
        throw new PathSafetyError('INVALID_RELATIVE_PATH', `stored relative path has a segment ending in a dot or space: ${relativePath}`, { path: relativePath, segment })
      }
      if (WINDOWS_RESERVED_NAME.test(segment)) {
        throw new PathSafetyError('INVALID_RELATIVE_PATH', `stored relative path uses a reserved Windows device name: ${relativePath}`, { path: relativePath, segment })
      }
    }
  }
  return relativePath
}

/** Validate a stored workspace root path. */
export function validateWorkspaceRoot(root) {
  if (typeof root !== 'string' || root.length === 0 || root.includes('\u0000')) {
    throw new PathSafetyError('INVALID_ROOT', 'workspace root must be a non-empty path', { root })
  }
  if (!path.isAbsolute(root)) {
    throw new PathSafetyError('INVALID_ROOT', `workspace root must be absolute: ${root}`, { root })
  }
  if (root !== path.normalize(root) || root !== path.resolve(root)) {
    throw new PathSafetyError('INVALID_ROOT', `workspace root must be normalized and resolved: ${root}`, { root })
  }
  if (path.dirname(root) === root) {
    throw new PathSafetyError('INVALID_ROOT', `refusing to use a filesystem root as a workspace root: ${root}`, { root })
  }
  return root
}

/**
 * Validate a stored workspace tree before planning or executing a restore.
 * Orphan child entries (missing ancestors) and children beneath a symlink/file
 * ancestor are structurally impossible for a scan and are a classic way a
 * hostile manifest tries to escape a root.
 */
export function assertSafeWorkspaceTree(workspace) {
  if (!workspace || !Array.isArray(workspace.roots)) {
    throw new PathSafetyError('INVALID_WORKSPACE_TREE', 'workspace tree has no roots array')
  }
  const seenRoots = new Set()
  const normalizedRoots = []
  for (const root of workspace.roots) {
    const normalized = validateWorkspaceRoot(root?.path)
    const rootKey = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (seenRoots.has(rootKey)) {
      throw new PathSafetyError('DUPLICATE_ROOT', `workspace tree lists a root more than once: ${normalized}`, { root: normalized })
    }
    for (const other of normalizedRoots) {
      if (isWithin(other, normalized) || isWithin(normalized, other)) {
        throw new PathSafetyError('NESTED_ROOTS', `workspace roots overlap: ${normalized} and ${other}`, { root: normalized, other })
      }
    }
    seenRoots.add(rootKey)
    normalizedRoots.push(normalized)
    if (!root.exists) continue
    if (!Array.isArray(root.entries)) {
      throw new PathSafetyError('INVALID_WORKSPACE_TREE', `root has no entries array: ${normalized}`, { root: normalized })
    }
    const entries = new Map()
    for (const entry of root.entries) {
      validateRelativePath(entry?.path)
      if (entries.has(entry.path)) {
        throw new PathSafetyError('DUPLICATE_ENTRY', `stored tree lists an entry twice: ${entry.path}`, { root: normalized, path: entry.path })
      }
      if (!['dir', 'file', 'symlink', 'special'].includes(entry.type)) {
        throw new PathSafetyError('INVALID_ENTRY_TYPE', `stored tree has an unsupported entry type: ${entry.path}`, { root: normalized, path: entry.path, type: entry.type })
      }
      entries.set(entry.path, entry)
    }
    for (const entry of root.entries) {
      const parts = entry.path.split('/')
      for (let index = 1; index < parts.length; index += 1) {
        const ancestorPath = parts.slice(0, index).join('/')
        const ancestor = entries.get(ancestorPath)
        if (!ancestor) {
          throw new PathSafetyError('INVALID_PARENT_CHAIN', `stored entry has no parent directory entry: ${entry.path}`, { root: normalized, path: entry.path, parent: ancestorPath })
        }
        if (ancestor.type !== 'dir') {
          throw new PathSafetyError('UNSAFE_PARENT_ENTRY', `stored entry is nested beneath a non-directory entry: ${entry.path}`, { root: normalized, path: entry.path, parent: ancestorPath, parentType: ancestor.type })
        }
      }
      if (entry.type === 'file' && !entry.skipped && !/^[0-9a-f]{64}$/i.test(entry.sha256 ?? '')) {
        throw new PathSafetyError('INVALID_FILE_ENTRY', `stored file entry has no valid sha256: ${entry.path}`, { root: normalized, path: entry.path })
      }
      if (entry.type === 'symlink' && typeof entry.target !== 'string') {
        throw new PathSafetyError('INVALID_SYMLINK_ENTRY', `stored symlink entry has no target string: ${entry.path}`, { root: normalized, path: entry.path })
      }
    }
  }
  return workspace
}

/**
 * Resolve the configured workspace roots against a session cwd. Existing paths
 * are canonicalized; nested roots are collapsed to the outermost root because
 * one scan of the outer root already includes them. The plugin data directory
 * is never a root (and is skipped inside any root that happens to contain it).
 */
export async function normalizeRoots(cwd, extraRoots = [], dataDir = null) {
  const candidates = [cwd, ...extraRoots.map((root) => resolveFromCwd(cwd, String(root)))]
  const canonical = []
  for (const candidate of candidates) {
    if (!candidate) continue
    const resolved = await realpathOrResolve(candidate)
    if (dataDir && (isWithin(dataDir, resolved) || resolved === path.resolve(dataDir))) continue
    canonical.push(resolved)
  }
  const uniqueSorted = [...new Set(canonical)].sort((a, b) => a.length - b.length || a.localeCompare(b))
  const result = []
  for (const root of uniqueSorted) {
    if (result.some((outer) => isWithin(outer, root))) continue
    result.push(root)
  }
  return result.sort()
}

function cacheFingerprint(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}

/**
 * Scan and archive every tracked entry under roots.
 *
 * @param {string[]} roots canonical absolute root directories
 * @param {object} options
 * @param {object} options.store RewindStore used to archive file bytes
 * @param {string} options.dataDir plugin data directory to exclude
 * @param {number} [options.maxFileBytes]
 * @param {number} [options.maxFiles]
 * @param {boolean} [options.useCache]
 * @param {Map} [options.cache]
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.exclusion] frozen exclusion spec or compiled matcher
 */
export async function scanWorkspace(roots, options) {
  const {
    store,
    dataDir,
    maxFileBytes = 32 * 1024 * 1024,
    maxFiles = 200_000,
    useCache = false,
    cache = new Map(),
    signal,
    excludedNames = DEFAULT_EXCLUDED_NAMES,
    exclusion = null,
  } = options
  if (!store) throw new Error('scanWorkspace requires a store')
  const exclusionMatcher = exclusion
    ? (typeof exclusion.isExcluded === 'function' ? exclusion : compileExclusionSpec(exclusion))
    : null
  const canonicalDataDir = dataDir ? path.resolve(await realpathOrResolve(dataDir)) : null
  const rootSnapshots = []
  const gaps = []
  const excludedPaths = []
  let totalFiles = 0
  let archivedBytes = 0
  let totalBytes = 0
  const stats = { files: 0, dirs: 0, symlinks: 0, special: 0, skipped: 0 }
  const blobPresence = new Map()
  const seenFiles = new Set()
  const cacheKeyOf = (file) => (process.platform === 'win32' ? file.toLowerCase() : file)
  const blobExists = (sha256) => {
    let pending = blobPresence.get(sha256)
    if (!pending) {
      pending = store.hasBlob(sha256).catch((error) => {
        blobPresence.delete(sha256)
        throw error
      })
      blobPresence.set(sha256, pending)
    }
    return pending
  }

  for (const root of roots) {
    const rootAbs = path.resolve(root)
    let rootStat
    try {
      rootStat = await fs.lstat(rootAbs)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        rootSnapshots.push({ path: rootAbs, exists: false, entries: [] })
        continue
      }
      throw error
    }
    if (rootStat.isSymbolicLink()) {
      throw new SnapshotLimitError('UNSAFE_ROOT', `workspace root is a symbolic link: ${rootAbs}`, { root: rootAbs })
    }
    if (!rootStat.isDirectory()) {
      throw new SnapshotLimitError('ROOT_NOT_DIRECTORY', `workspace root is not a directory: ${rootAbs}`, { root: rootAbs })
    }

    const entries = []
    const fileDescriptors = []
    // Directories are lstat'ed exactly once, when they are popped from the
    // stack, and readdir returns Dirent types so ordinary files need one lstat
    // instead of a second type-probing lstat.
    const stack = [{ abs: rootAbs, rel: '', rootStat }]
    while (stack.length > 0) {
      if (signal?.aborted) throw new Error('context-rewind: scan aborted')
      const current = stack.pop()
      // Re-check that the directory was not swapped for a symlink since it was
      // discovered. (This narrows the race; it does not turn Node's path-based
      // filesystem API into an openat-style descriptor API.)
      let currentStat = current.rootStat
      if (!currentStat) {
        try {
          currentStat = await fs.lstat(current.abs)
        } catch (error) {
          if (error?.code === 'ENOENT') {
            throw new SnapshotLimitError('SCAN_UNSTABLE', `directory disappeared during scan: ${current.abs}`, { root: rootAbs, path: current.rel })
          }
          throw error
        }
        if (!currentStat.isDirectory()) {
          throw new SnapshotLimitError('SCAN_UNSTABLE', `directory changed type during scan: ${current.abs}`, { root: rootAbs, path: current.rel })
        }
      }
      if (current.rel !== '') {
        entries.push({ path: current.rel, type: 'dir', mode: currentStat.mode & 0o777 })
        stats.dirs += 1
      }
      let dirents
      try {
        dirents = await fs.readdir(current.abs, { withFileTypes: true })
      } catch (error) {
        throw new SnapshotLimitError('UNREADABLE_DIRECTORY', `cannot read directory ${current.abs}: ${error?.message ?? error}`, {
          root: rootAbs,
          path: current.rel,
        })
      }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      const childDirs = []
      for (const dirent of dirents) {
        const name = dirent.name
        const abs = path.join(current.abs, name)
        const rel = current.rel ? `${current.rel}/${name}` : name
        if (excludedNames.includes(name)) continue
        if (canonicalDataDir && (abs === canonicalDataDir || isWithin(canonicalDataDir, abs))) {
          excludedPaths.push({ root: rootAbs, path: rel, reason: 'plugin-data-dir' })
          continue
        }
        let kind
        if (dirent.isSymbolicLink()) kind = 'symlink'
        else if (dirent.isDirectory()) kind = 'dir'
        else if (dirent.isFile()) kind = 'file'
        else kind = 'unknown'
        if (exclusionMatcher) {
          const reason = exclusionMatcher.isExcluded(rootAbs, rel, kind === 'dir')
          if (reason) {
            excludedPaths.push({ root: rootAbs, path: rel, reason })
            continue
          }
        }
        let stat = null
        if (kind !== 'dir') {
          try {
            stat = await fs.lstat(abs)
          } catch (error) {
            if (error?.code === 'ENOENT') {
              throw new SnapshotLimitError('SCAN_UNSTABLE', `path disappeared during scan: ${abs}`, { root: rootAbs, path: rel })
            }
            throw error
          }
          if (stat.isSymbolicLink()) kind = 'symlink'
          else if (stat.isDirectory()) kind = 'dir'
          else if (stat.isFile()) kind = 'file'
          else kind = 'special'
        }
        if (kind === 'symlink') {
          let target
          try {
            target = await fs.readlink(abs)
          } catch (error) {
            if (error?.code === 'ENOENT') {
              throw new SnapshotLimitError('SCAN_UNSTABLE', `symlink disappeared during scan: ${abs}`, { root: rootAbs, path: rel })
            }
            throw error
          }
          let linkType = 'file'
          try {
            linkType = (await fs.stat(abs)).isDirectory() ? 'dir' : 'file'
          } catch {
            // Broken links are still captured by their raw link target.
          }
          entries.push({ path: rel, type: 'symlink', target, linkType, mode: stat.mode & 0o777 })
          stats.symlinks += 1
          continue
        }
        if (kind === 'dir') {
          childDirs.push({ abs, rel })
          continue
        }
        if (kind === 'file') {
          totalFiles += 1
          if (totalFiles > maxFiles) {
            throw new SnapshotLimitError('MAX_FILES_EXCEEDED', `workspace has more than ${maxFiles} files`, {
              maxFiles,
              root: rootAbs,
            })
          }
          totalBytes += stat.size
          if (stat.size > maxFileBytes) {
            entries.push({
              path: rel,
              type: 'file',
              size: stat.size,
              mode: stat.mode & 0o777,
              skipped: true,
              reason: 'max-file-bytes',
            })
            stats.files += 1
            stats.skipped += 1
            gaps.push({
              root: rootAbs,
              path: rel,
              kind: 'file-too-large',
              size: stat.size,
              maxFileBytes,
              reason: `file exceeds maxFileBytes (${maxFileBytes})`,
            })
            continue
          }
          fileDescriptors.push({ abs, rel, stat })
          continue
        }
        entries.push({ path: rel, type: 'special', mode: stat.mode & 0o777, skipped: true, reason: 'special-file' })
        stats.special += 1
        stats.skipped += 1
        gaps.push({
          root: rootAbs,
          path: rel,
          kind: 'special-file',
          reason: 'special filesystem entry cannot be snapshotted',
        })
      }
      // Reverse push so directories are processed in lexical order with a stack.
      for (let index = childDirs.length - 1; index >= 0; index -= 1) stack.push(childDirs[index])
    }

    const hashed = await mapLimit(fileDescriptors, HASH_CONCURRENCY, async (descriptor) => {
      if (signal?.aborted) throw new Error('context-rewind: scan aborted')
      const { abs, rel, stat } = descriptor
      const fingerprint = cacheFingerprint(stat)
      const cached = useCache ? cache.get(abs) : undefined
      let sha256
      let data = null
      if (cached && cached.fingerprint === fingerprint && cached.sha256) {
        // Deduplicate existence probes for identical content within one scan.
        // A blob that disappeared since the previous scan is re-read and
        // re-archived, so the cache never hides missing data.
        if (await blobExists(cached.sha256)) {
          sha256 = cached.sha256
        }
      }
      if (!sha256) {
        try {
          data = await fs.readFile(abs, signal ? { signal } : undefined)
        } catch (error) {
          if (error?.code === 'ENOENT') {
            throw new SnapshotLimitError('SCAN_UNSTABLE', `file disappeared during scan: ${abs}`, { root: rootAbs, path: rel })
          }
          throw error
        }
        // The file may have grown after lstat. Never archive an oversized file
        // without accounting for it as a gap.
        if (data.length > maxFileBytes) {
          return {
            path: rel,
            type: 'file',
            size: data.length,
            mode: stat.mode & 0o777,
            skipped: true,
            reason: 'max-file-bytes',
            gap: {
              root: rootAbs,
              path: rel,
              kind: 'file-too-large',
              size: data.length,
              maxFileBytes,
              reason: `file exceeds maxFileBytes (${maxFileBytes})`,
            },
          }
        }
        sha256 = sha256Buffer(data)
        await store.putBlob(data)
      }
      if (useCache) {
        cache.set(abs, { fingerprint, sha256 })
        seenFiles.add(cacheKeyOf(abs))
      }
      return {
        path: rel,
        type: 'file',
        size: data ? data.length : stat.size,
        mode: stat.mode & 0o777,
        sha256,
      }
    })

    for (const entry of hashed) {
      entries.push(entry)
      if (entry.skipped) {
        stats.files += 1
        stats.skipped += 1
        gaps.push(entry.gap)
      } else {
        stats.files += 1
        archivedBytes += entry.size
      }
    }
    entries.sort((a, b) => a.path.localeCompare(b.path))
    rootSnapshots.push({ path: rootAbs, exists: true, entries })
  }

  if (useCache) {
    // Keep the hot cache bounded to paths that still exist under the scanned
    // roots; deleted files and files that became oversized are dropped.
    const prefixes = roots.map((root) => cacheKeyOf(`${path.resolve(root)}${path.sep}`))
    for (const key of cache.keys()) {
      const normalized = cacheKeyOf(key)
      if (!seenFiles.has(normalized) && prefixes.some((prefix) => normalized.startsWith(prefix))) cache.delete(key)
    }
  }
  rootSnapshots.sort((a, b) => a.path.localeCompare(b.path))
  const workspace = {
    roots: rootSnapshots,
    gaps,
    coverage: {
      excludedRules: [...excludedNames],
      excludedPaths,
      dataDirInsideRoot: excludedPaths.some((item) => item.reason === 'plugin-data-dir'),
      limits: { maxFileBytes, maxFiles },
      exclusion: exclusionMatcher
        ? {
          ...exclusionMatcher.rulesSummary,
          specDigest: sha256Text(stableStringify(exclusionMatcher.spec)),
        }
        : null,
    },
    stats: { ...stats, archivedBytes, totalBytes },
  }
  workspace.treeDigest = treeDigestOf(workspace)
  return workspace
}

/** Only content-bearing fields participate in tree equality. Modes are advisory. */
export function canonicalRoots(workspace) {
  return (workspace?.roots ?? []).map((root) => ({
    path: root.path,
    exists: Boolean(root.exists),
    entries: root.exists
      ? [...(root.entries ?? [])]
        .map((entry) => {
          const canonical = { path: entry.path, type: entry.type }
          if (entry.type === 'file') {
            if (entry.skipped) {
              canonical.skipped = true
              canonical.reason = entry.reason ?? 'unarchived'
              canonical.size = entry.size ?? null
            } else {
              canonical.sha256 = entry.sha256
              canonical.size = entry.size ?? null
            }
          } else if (entry.type === 'symlink') {
            canonical.target = entry.target
            canonical.linkType = entry.linkType ?? 'file'
          }
          return canonical
        })
        .sort((a, b) => a.path.localeCompare(b.path))
      : [],
  })).sort((a, b) => a.path.localeCompare(b.path))
}

export function treeDigestOf(workspace) {
  return sha256Text(stableStringify(canonicalRoots(workspace)))
}

/**
 * Compare a reference tree (`expected`) with an observed tree (`actual`).
 * `toCreate` exists in expected but not actual; `toDelete` exists in actual but
 * not expected; `toModify` exists in both with different type/content/link.
 */
export function compareTrees(expected, actual) {
  const expectedRoots = new Map((expected?.roots ?? []).map((root) => [root.path, root]))
  const actualRoots = new Map((actual?.roots ?? []).map((root) => [root.path, root]))
  const rootPaths = [...new Set([...expectedRoots.keys(), ...actualRoots.keys()])].sort()
  const result = {
    toCreate: [],
    toDelete: [],
    toModify: [],
    unverified: [],
    rootMissing: [],
    rootUnexpected: [],
  }

  const pushEntry = (list, rootPath, entry, extra = {}) => {
    list.push({ root: rootPath, path: entry.path, type: entry.type, entry, ...extra })
  }

  for (const rootPath of rootPaths) {
    const exp = expectedRoots.get(rootPath)
    const act = actualRoots.get(rootPath)
    const expExists = Boolean(exp?.exists)
    const actExists = Boolean(act?.exists)
    if (expExists && !actExists) {
      result.rootMissing.push(rootPath)
      for (const entry of exp.entries ?? []) pushEntry(result.toCreate, rootPath, entry)
      continue
    }
    if (!expExists && actExists) {
      // A root absent from the target snapshot is deliberately not deleted: it
      // may have been created later and is outside the recorded scope.
      result.rootUnexpected.push(rootPath)
      continue
    }
    if (!expExists && !actExists) continue

    const expEntries = new Map((exp.entries ?? []).map((entry) => [entry.path, entry]))
    const actEntries = new Map((act.entries ?? []).map((entry) => [entry.path, entry]))
    for (const [entryPath, expectedEntry] of expEntries) {
      const actualEntry = actEntries.get(entryPath)
      if (!actualEntry) {
        pushEntry(result.toCreate, rootPath, expectedEntry)
        continue
      }
      if (expectedEntry.type !== actualEntry.type) {
        result.toModify.push({
          root: rootPath,
          path: entryPath,
          type: expectedEntry.type,
          entry: expectedEntry,
          actual: actualEntry,
          expected: expectedEntry,
          reason: 'type',
        })
        continue
      }
      if (expectedEntry.type === 'file') {
        if (expectedEntry.skipped || actualEntry.skipped) {
          result.unverified.push({
            root: rootPath,
            path: entryPath,
            reason: 'content-not-archived',
            expected: expectedEntry,
            actual: actualEntry,
          })
          continue
        }
        if (expectedEntry.sha256 !== actualEntry.sha256) {
          result.toModify.push({
            root: rootPath,
            path: entryPath,
            type: 'file',
            entry: expectedEntry,
            actual: actualEntry,
            expected: expectedEntry,
            reason: 'content',
          })
        }
        continue
      }
      if (expectedEntry.type === 'symlink' && expectedEntry.target !== actualEntry.target) {
        result.toModify.push({
          root: rootPath,
          path: entryPath,
          type: 'symlink',
          entry: expectedEntry,
          actual: actualEntry,
          expected: expectedEntry,
          reason: 'symlink-target',
        })
      }
      if (expectedEntry.type === 'special') {
        result.unverified.push({
          root: rootPath,
          path: entryPath,
          reason: 'special-file',
          expected: expectedEntry,
          actual: actualEntry,
        })
      }
    }
    for (const [entryPath, actualEntry] of actEntries) {
      if (!expEntries.has(entryPath)) pushEntry(result.toDelete, rootPath, actualEntry)
    }
  }

  result.counts = {
    createFiles: result.toCreate.filter((item) => item.type === 'file').length,
    createDirs: result.toCreate.filter((item) => item.type === 'dir').length,
    createSymlinks: result.toCreate.filter((item) => item.type === 'symlink').length,
    deleteFiles: result.toDelete.filter((item) => item.type === 'file').length,
    deleteDirs: result.toDelete.filter((item) => item.type === 'dir').length,
    deleteSymlinks: result.toDelete.filter((item) => item.type === 'symlink').length,
    modifyFiles: result.toModify.filter((item) => item.type === 'file').length,
    modifySymlinks: result.toModify.filter((item) => item.type === 'symlink').length,
    typeChanges: result.toModify.filter((item) => item.reason === 'type').length,
    unverified: result.unverified.length,
    rootsMissing: result.rootMissing.length,
    rootsUnexpected: result.rootUnexpected.length,
  }
  return result
}

export function listEntryPaths(diff, limit = 20) {
  const take = (items) => items.slice(0, limit).map((item) => ({
    root: item.root,
    path: item.path,
    type: item.type ?? item.expected?.type ?? item.actual?.type,
    reason: item.reason,
  }))
  return {
    toCreate: take(diff.toCreate),
    toDelete: take(diff.toDelete),
    toModify: take(diff.toModify),
    unverified: diff.unverified.slice(0, limit).map((item) => ({
      root: item.root,
      path: item.path,
      reason: item.reason,
    })),
    truncated: diff.toCreate.length > limit || diff.toDelete.length > limit
      || diff.toModify.length > limit || diff.unverified.length > limit,
  }
}

export function entryAbsolutePath(root, relativePath) {
  validateWorkspaceRoot(root)
  validateRelativePath(relativePath)
  const base = path.resolve(root)
  const target = path.resolve(base, fromPosixRelative(relativePath))
  if (target === base || !isWithin(base, target)) throw new Error(`context-rewind: path escapes recorded root: ${relativePath}`)
  return target
}

export function rootRelative(root, target) {
  return toPosixRelative(path.relative(root, target))
}
