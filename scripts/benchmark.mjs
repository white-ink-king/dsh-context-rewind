#!/usr/bin/env node
// Scan benchmark: cold scan vs hot-cache scan, digest stability, and mutation
// detection. Usage: node scripts/benchmark.mjs [--files 100,10000,100000]
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { scanWorkspace } from '../lib/scan.js'
import { RewindStore } from '../lib/store.js'

function parseSizes(argv) {
  const index = argv.indexOf('--files')
  if (index !== -1 && argv[index + 1]) {
    return argv[index + 1].split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0)
  }
  return [100, 10000, 100000]
}

async function mapLimit(items, limit, worker) {
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      await worker(items[index], index)
    }
  })
  await Promise.all(runners)
}

async function createFixture(root, count) {
  const dirCount = Math.max(1, Math.min(100, Math.ceil(count / 100)))
  const dirs = Array.from({ length: dirCount }, (_, index) => path.join(root, `d${String(index).padStart(3, '0')}`))
  await Promise.all(dirs.map((dir) => fs.mkdir(dir, { recursive: true })))
  const files = Array.from({ length: count }, (_, index) => {
    const dir = dirs[index % dirCount]
    const name = `f${String(index).padStart(6, '0')}.txt`
    return { abs: path.join(dir, name), index }
  })
  await mapLimit(files, 64, async (file) => {
    const digest = createHash('sha256').update(`benchmark-file-${file.index}`).digest('hex')
    await fs.writeFile(file.abs, `file ${file.index}\n${digest}\n`)
  })
  return files
}

async function timedScan(root, store, dataDir, cache) {
  const started = performance.now()
  const workspace = await scanWorkspace([root], { store, dataDir, useCache: true, cache })
  return { ms: performance.now() - started, workspace }
}

async function runSize(fileCount) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), `rewind-bench-${fileCount}-`))
  const root = path.join(base, 'workspace')
  const dataDir = path.join(base, 'data')
  await fs.mkdir(root, { recursive: true })
  try {
    const files = await createFixture(root, fileCount)
    const store = new RewindStore(dataDir)
    await store.init()
    const cache = new Map()

    const cold = await timedScan(root, store, dataDir, cache)
    const warm = await timedScan(root, store, dataDir, cache)
    const warmAgain = await timedScan(root, store, dataDir, cache)
    const digestStable = cold.workspace.treeDigest === warm.workspace.treeDigest
      && warm.workspace.treeDigest === warmAgain.workspace.treeDigest

    const target = files[0]
    await fs.writeFile(target.abs, `changed at ${Date.now()}\n`)
    const changed = await timedScan(root, store, dataDir, cache)
    const mutationDetected = changed.workspace.treeDigest !== cold.workspace.treeDigest
    const changedAgain = await timedScan(root, store, dataDir, cache)
    const changedStable = changedAgain.workspace.treeDigest === changed.workspace.treeDigest
    const cacheBounded = cache.size === fileCount && [...cache.keys()].every((key) => key.startsWith(root))

    return {
      files: fileCount,
      coldMs: Number(cold.ms.toFixed(2)),
      warmMs: Number(warm.ms.toFixed(2)),
      warmAgainMs: Number(warmAgain.ms.toFixed(2)),
      speedup: Number((cold.ms / Math.max(1, warm.ms)).toFixed(2)),
      filesScanned: warm.workspace.stats.files,
      digestStable,
      mutationDetected,
      changedStable,
      cacheBounded,
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

const sizes = parseSizes(process.argv.slice(2))
console.log('files\tcold_ms\twarm_ms\twarm2_ms\tspeedup\tfiles_ok\tdigest_ok\tmutation_ok\tcache_ok')
let failed = false
for (const size of sizes) {
  const result = await runSize(size)
  const ok = result.digestStable && result.mutationDetected && result.changedStable && result.cacheBounded
    && result.filesScanned === size && result.warmMs <= result.coldMs
  if (!ok) failed = true
  console.log(`${result.files}\t${result.coldMs}\t${result.warmMs}\t${result.warmAgainMs}\t${result.speedup}x\t`
    + `${result.filesScanned === size}\t${result.digestStable}\t${result.mutationDetected && result.changedStable}\t${result.cacheBounded}`)
}
if (failed) process.exitCode = 1
