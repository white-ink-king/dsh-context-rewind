import { promises as fs } from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, sha256Text } from './util.js'

const CACHE_VERSION = 1
const DEFAULT_MAX_ENTRIES = 200_000

/**
 * Map-compatible scan cache that survives process restarts. Entries are keyed
 * by absolute path and validated against lstat fingerprints plus the store's
 * blob-presence check in scanWorkspace, so stale data can only cost a re-hash,
 * never corrupt a snapshot.
 */
export class PersistentScanCache {
  constructor(file, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.file = path.resolve(file)
    this.maxEntries = maxEntries
    this.map = new Map()
    this.loaded = false
    this.dirty = false
    this.writeChain = Promise.resolve()
    this.timer = null
  }

  async load() {
    if (this.loaded) return this
    this.loaded = true
    try {
      const text = await fs.readFile(this.file, 'utf8')
      const parsed = JSON.parse(text)
      if (!parsed || parsed.version !== CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') return this
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (value && typeof value.fingerprint === 'string' && /^[0-9a-f]{64}$/i.test(value.sha256 ?? '')) {
          this.map.set(key, { fingerprint: value.fingerprint, sha256: value.sha256 })
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A corrupt or unreadable cache is discarded; the snapshot scan then
        // falls back to reading files from disk.
        try { await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`) } catch { /* ignore */ }
      }
    }
    return this
  }

  get(key) {
    return this.map.get(key)
  }

  has(key) {
    return this.map.has(key)
  }

  set(key, value) {
    this.map.delete(key)
    this.map.set(key, value)
    if (this.map.size > this.maxEntries) {
      const first = this.map.keys().next().value
      if (first !== undefined) this.map.delete(first)
    }
    this.dirty = true
    this.scheduleFlush()
    return this
  }

  delete(key) {
    const removed = this.map.delete(key)
    if (removed) {
      this.dirty = true
      this.scheduleFlush()
    }
    return removed
  }

  clear() {
    this.map.clear()
    this.dirty = true
    this.scheduleFlush()
    return this
  }

  keys() {
    return this.map.keys()
  }

  entries() {
    return this.map.entries()
  }

  get size() {
    return this.map.size
  }

  scheduleFlush() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush().catch(() => {})
    }, 250)
    this.timer.unref?.()
  }

  async flush() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return this.writeChain
    this.dirty = false
    const snapshot = { version: CACHE_VERSION, generatedAt: Date.now(), entries: Object.fromEntries(this.map) }
    this.writeChain = this.writeChain.catch(() => {}).then(() => atomicWriteJson(this.file, snapshot))
    await this.writeChain
    return this.writeChain
  }

  async close() {
    await this.flush()
  }

  /** Stable digest for diagnostics/tests. */
  digest() {
    return sha256Text(JSON.stringify([...this.map.entries()].sort(([a], [b]) => a.localeCompare(b))))
  }
}
