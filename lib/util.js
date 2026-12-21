import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function sha256Buffer(data) {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text), 'utf8'))
}

/**
 * Deterministic JSON for hashing and integrity checks. Object keys are sorted;
 * array order is preserved; undefined object members are omitted.
 */
export function stableStringify(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item === undefined ? null : item)).join(',')}]`
  }
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function stripIntegrity(object) {
  const { integrity: _ignored, ...rest } = object
  return rest
}

export function sealObject(object) {
  const clean = stripIntegrity(object)
  return { ...clean, integrity: sha256Text(stableStringify(clean)) }
}

export function verifySealedObject(object) {
  return Boolean(object) && typeof object === 'object'
    && typeof object.integrity === 'string'
    && object.integrity === sha256Text(stableStringify(stripIntegrity(object)))
}

export function newId(prefix) {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`
}

export async function pathExists(target) {
  try {
    await fs.lstat(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw error
  }
}

export async function readJsonFile(file, fallback) {
  try {
    const text = await fs.readFile(file, 'utf8')
    return JSON.parse(text)
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

export async function atomicWriteFile(file, data, options = {}) {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true })
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await fs.writeFile(temp, data, { flag: 'wx', mode: options.mode })
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export async function atomicWriteJson(file, value) {
  await atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

export async function realpathOrResolve(target) {
  const absolute = path.resolve(target)
  try {
    return await fs.realpath(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return absolute
    throw error
  }
}

export function isWithin(parent, child) {
  const relative = path.relative(parent, child)
  // Only an exact ".." segment or a ".." path prefix escapes the parent.
  // A child named "..env.tmp" starts with two dots but is still inside.
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export function toPosixRelative(relativePath) {
  return relativePath.split(path.sep).join('/')
}

export function fromPosixRelative(relativePath) {
  return relativePath.split('/').join(path.sep)
}

export function resolveFromCwd(cwd, target) {
  return path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd, target)
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export function isoTime(ms) {
  try {
    return new Date(ms).toISOString()
  } catch {
    return String(ms)
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function resolveDshDataDir(rawConfig = {}) {
  if (rawConfig.dataDir) return path.resolve(String(rawConfig.dataDir))
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profileDir = process.env.DSH_PROFILE_DIR
    || path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'default')
  return path.join(profileDir, 'context-rewind')
}

export function previewText(text, max = 160) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`
}

export function unique(values) {
  return [...new Set(values)]
}

/**
 * Small in-process FIFO keyed by string. Used to serialize index/plan writes
 * without holding a global lock for unrelated sessions.
 */
export class KeyedMutex {
  constructor() {
    this.chains = new Map()
  }

  run(key, task) {
    const previous = this.chains.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    this.chains.set(key, next)
    return next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key)
    })
  }
}

export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let index = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const current = index
      index += 1
      if (current >= items.length) return
      results[current] = await worker(items[current], current)
    }
  })
  await Promise.all(runners)
  return results
}
