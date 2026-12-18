#!/usr/bin/env node
/**
 * Clean up unused snapshot data and optionally apply checkpoint retention.
 *
 * Usage:
 *   node scripts/store-gc.mjs [--data-dir <dir>] [--dry-run] [--keep <N>] [--report]
 *
 * --keep N    keep only the newest N successful checkpoints per session.
 *             Checkpoints referenced by unfinished plans/transactions, gap
 *             entries, branch-lineage snapshots and active state are preserved.
 * --report    print a storage report and exit without deleting anything.
 * --dry-run   show what would be removed without deleting anything.
 *
 * The data directory defaults to the same resolution as the plugin:
 * $DSH_HOME/profiles/$DSH_PROFILE/context-rewind (or
 * $DSH_PROFILE_DIR/context-rewind). Run cleanup while DSH is idle: a snapshot
 * written by another process during cleanup is not coordinated with this scan.
 */
import { RewindStore } from '../lib/store.js'
import { resolveDshDataDir } from '../lib/util.js'

function parseArgs(argv) {
  const out = { dataDir: undefined, dryRun: false, keep: null, reportOnly: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--report') out.reportOnly = true
    else if (arg === '--keep' || arg === '--keep-checkpoints') {
      const value = argv[i + 1]
      if (!value || !/^[1-9]\d*$/.test(value)) throw new Error(`${arg} requires a positive integer`)
      out.keep = Number(value)
      i += 1
    } else if (arg === '--data-dir' || arg === '--dataDir') {
      const value = argv[i + 1]
      if (!value) throw new Error(`${arg} requires a directory`)
      out.dataDir = value
      i += 1
    } else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

const USAGE = `Usage: node scripts/store-gc.mjs [--data-dir <dir>] [--dry-run] [--keep <N>] [--report]

  --keep N    Keep only the newest N successful checkpoints per session.
              Unfinished plans/transactions and branch-lineage snapshots are protected.
  --dry-run   Show what would be removed without deleting anything.
  --report    Print the storage report and exit (no deletion).
`

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(USAGE)
    return
  }
  const dataDir = resolveDshDataDir({ dataDir: args.dataDir })
  const store = new RewindStore(dataDir)
  await store.init()
  if (args.reportOnly) {
    const report = await store.storageReport()
    process.stdout.write(`${JSON.stringify({ dataDir, report }, null, 2)}\n`)
    return
  }
  const result = await store.gcStore({ dryRun: args.dryRun, keepCheckpoints: args.keep })
  process.stdout.write(`${JSON.stringify({ dataDir, ...result }, null, 2)}\n`)
}

main().catch((error) => {
  process.stderr.write(`store-gc failed: ${error?.message ?? String(error)}\n`)
  process.exitCode = 1
})
