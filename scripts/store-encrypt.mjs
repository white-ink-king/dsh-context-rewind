#!/usr/bin/env node
/**
 * Encrypt plaintext snapshot blobs in an existing store.
 *
 * Usage:
 *   node scripts/store-encrypt.mjs [--data-dir <dir>] [--key-env NAME] [--dry-run]
 *
 * The passphrase is read from the environment variable named by --key-env
 * (default DSH_CONTEXT_REWIND_KEY). It is never written to disk or printed.
 * The operation holds the store-wide lock, so it is safe to run while the
 * plugin is live: scans, snapshots, GC and encryption are serialized.
 * Already-encrypted blobs are skipped, making the command safe to re-run.
 */
import { DEFAULT_KEY_ENV } from '../lib/crypto.js'
import { RewindStore } from '../lib/store.js'
import { resolveDshDataDir } from '../lib/util.js'

function parseArgs(argv) {
  const out = { dataDir: undefined, keyEnv: DEFAULT_KEY_ENV, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--key-env') {
      const value = argv[i + 1]
      if (!value || value.trim() === '') throw new Error('--key-env requires an environment variable name')
      out.keyEnv = value.trim()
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

const USAGE = `Usage: node scripts/store-encrypt.mjs [--data-dir <dir>] [--key-env NAME] [--dry-run]

  --key-env NAME   Environment variable holding the passphrase (default ${DEFAULT_KEY_ENV}).
  --dry-run        Report how many plaintext blobs would be encrypted; change nothing.
  --data-dir DIR   Store directory (defaults to the plugin's resolved data directory).
`

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(USAGE)
    return
  }
  const dataDir = resolveDshDataDir({ dataDir: args.dataDir })
  const store = new RewindStore(dataDir, { keyEnv: args.keyEnv })
  await store.init()
  const result = await store.encryptExistingBlobs({ dryRun: args.dryRun })
  process.stdout.write(`${JSON.stringify({
    dataDir,
    encryption: store.encryptionStatus(),
    ...result,
  }, null, 2)}\n`)
}

main().catch((error) => {
  const code = error?.code ? ` [${error.code}]` : ''
  process.stderr.write(`store-encrypt failed${code}: ${error?.message ?? String(error)}\n`)
  process.exitCode = 1
})
