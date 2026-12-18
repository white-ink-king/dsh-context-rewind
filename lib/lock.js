import { promises as fs } from 'node:fs'
import path from 'node:path'
import { errorMessage, pidAlive, sha256Text, sleep } from './util.js'

/**
 * Workspace-scoped exclusive lock. One lock directory is derived per resolved
 * root; acquiring roots in sorted order avoids deadlocks between transactions.
 */
export async function withRootLocks(dataDir, roots, task, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000
  const staleMs = options.staleMs ?? 10 * 60_000
  const lockRoot = path.join(dataDir, 'locks')
  await fs.mkdir(lockRoot, { recursive: true })

  const keys = [...new Set(roots.map((root) => path.resolve(root)))].sort()
  const acquired = []
  try {
    for (const key of keys) {
      const lockDir = path.join(lockRoot, `${sha256Text(key).slice(0, 24)}.lock`)
      const token = await acquireLock(lockDir, { key, timeoutMs, staleMs })
      acquired.push({ lockDir, token })
    }
    return await task()
  } finally {
    for (const { lockDir, token } of acquired.reverse()) {
      await releaseLock(lockDir, token).catch(() => {})
    }
  }
}

async function acquireLock(lockDir, { key, timeoutMs, staleMs }) {
  const started = Date.now()
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  while (true) {
    try {
      await fs.mkdir(lockDir)
      await fs.writeFile(
        path.join(lockDir, 'owner.json'),
        JSON.stringify({ pid: process.pid, token, key, acquiredAt: Date.now() }),
        'utf8',
      )
      return token
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const stale = await readStale(lockDir, staleMs)
      if (stale) {
        await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {})
        continue
      }
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`context-rewind: timed out waiting for workspace lock (${key})`, { cause: error })
      }
      await sleep(40 + Math.floor(Math.random() * 60))
    }
  }
}

async function readStale(lockDir, staleMs) {
  try {
    const text = await fs.readFile(path.join(lockDir, 'owner.json'), 'utf8')
    const owner = JSON.parse(text)
    if (!pidAlive(owner.pid)) return true
    if (typeof owner.acquiredAt === 'number' && Date.now() - owner.acquiredAt > staleMs) return true
    return false
  } catch (error) {
    // A creator may be between mkdir and writing owner.json. Give it a short
    // grace period instead of stealing its lock immediately.
    try {
      const stat = await fs.stat(lockDir)
      return Date.now() - stat.mtimeMs > Math.max(5_000, staleMs / 4)
    } catch (statError) {
      if (statError?.code === 'ENOENT') return false
      throw statError
    }
  }
}

async function releaseLock(lockDir, token) {
  try {
    const owner = JSON.parse(await fs.readFile(path.join(lockDir, 'owner.json'), 'utf8'))
    if (owner?.token !== token) return
  } catch (error) {
    if (error?.code === 'ENOENT') return
  }
  await fs.rm(lockDir, { recursive: true, force: true })
}

export function lockErrorText(error) {
  return errorMessage(error)
}
