# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.4.0] - 2026-12-21

### Added

- Sensible-by-default secret handling: built-in sensitive credential patterns are excluded from snapshots unless config `includeSensitive: true`; per-root `.dshignore` (up to 1 MiB), config `excludeGlobs`, and `include_sensitive` on prepare/one-step to permit restoring sensitive files that were already captured. Plans report active exclusions and a warning when requested restoration cannot cover files that were never captured.
- Persistent workspace scan cache (`scanCache`, `<dataDir>/scan-cache.json`) with bounded entries, serialized delayed writes, corrupt-file fallback, and blob-presence validation.
- Optional blob encryption via the passphrase environment variable named by `keyEnv` (default `DSH_CONTEXT_REWIND_KEY`): scrypt key derivation, AES-256-GCM authenticated encryption with AAD bound to the plaintext SHA-256, and `store-encrypt` / `npm run encrypt` for migrating existing plaintext blobs. Metadata remains plaintext.
- Cooperative store-level lock (`<dataDir>/locks/store.lock`) serializing snapshots, restores, encryption and GC across cooperating processes; it is reentrant and does not steal locks from live owners.
- Branch-switch handoff records and identifier-only host routes plus a Web client half (`client.js`) in the composer dock. It shows a localized prompt, switches the browser workspace to the new branch after the source session is idle (with a short visible countdown) or on user action, and does not switch the server-side agent context. Unhandled prompts expire after 24 hours; stale/mismatched acknowledgements are rejected, and the client guards switch/dismiss choices locally so a failed ack cannot cause repeated switching after a remount.
- New tests for exclusions/`.dshignore`, persistent cache and encrypted storage, handoff routes, and the client module contract.

### Changed

- `context_rewind_prepare` and `context_rewind` accept `include_sensitive`; restore/diff verification honors the effective exclusion policy and reports `exclusions` in the plan response.
- GC and blob-encryption migration now run through store-level locking; the `gc` CLI reports/cleans under that lock and no longer relies on DSH being fully idle for correctness (running idle is still recommended).
- Snapshotter uses the persistent scan cache with exclusion-aware scans and flushes the cache after scans; plan/transaction records carry the effective exclusion policy for drift checks and restore verification.
- Documentation, Skill, security policy and contribution guide updated for sensitive-data handling, encryption, cache, handoff/client behavior, storage layout and v0.4.0 release.

### Security

- `.dshignore` and user exclusion negation cannot override built-in sensitive deny patterns; keys live only in the environment and are never written to snapshots, logs or error objects.
- `include_sensitive` cannot invent missing snapshots: it only allows restoring sensitive files that were captured when snapshots were taken, and restores leave currently excluded sensitive files untouched.

## [0.3.0] - 2026-12-18

### Added

- Per-session lightweight checkpoint index (`checkpoint-index.json`) with automatic reconciliation when checkpoints are added, removed, or the index is missing/stale; storage report (`store.storageReport()` and `store-gc --report`).
- Checkpoint retention and store cleanup via `node scripts/store-gc.mjs --keep N` with `--dry-run` preview; unfinished plans/transactions, gap checkpoints, branch-lineage snapshots and active state are protected.
- Search hardening: regex length limit (200), rejection of backreferences/nested quantifiers/excessive repetition bounds (`UNSAFE_REGEX`), hard per-search time budget, occurrence caps, and AbortSignal support (`SEARCH_ABORTED` / `SEARCH_BUDGET_EXCEEDED`).
- Workspace scan acceleration with an in-memory stat-fingerprint cache (`dev`, `ino`, `size`, `mtimeMs`, `ctimeMs`) that reuses hashes only for unchanged files, plus `scripts/benchmark.mjs` for 100 / 10,000 / 100,000-file fixtures.
- Recursive snapshot/restore path validation against symlink and junction escapes, root/data-directory relationship checks, and safe quarantine path validation.
- Restore/rollback journal v2 with `started` / `done` / `reversed` records and fault-injection points; startup recovery cleans residual restore markers and reconciles interrupted branch plans.
- Test suites for path security, restore recovery, branch recovery, search safety, retention/GC, scan hot cache and plugin lifecycle; ESLint configuration and coverage thresholds.

### Changed

- Split the monolithic `lib/tools.js` into `tool-shared.js`, `tool-history.js`, `tool-rewind.js`, `tool-definitions.js`, `branch-resume.js` and a small registration entry point.
- Package scripts now include `lint`, `test:coverage`, `benchmark`, and `gc`; package metadata includes repository/homepage/issues and targets `0.3.0`.
- README and Skill references updated for GitHub installation, storage governance, search limits, benchmark data and release workflow.

### Fixed

- Concurrent content-addressed tree/blob writes on Windows no longer fail with rename races.
- Restore/rollback handles interrupted transactions idempotently and avoids deleting original files through `pending`/`skipped` journal entries.
- Branch restart reconciliation now reconciles rolled-back transactions as restore failures instead of leaving stale active state.
- Scan no longer follows a workspace root or entries replaced by links outside the workspace, and refuses scanning inside `dataDir`.

### Security

- Path traversal and symlink/junction attacks through snapshot roots, restore targets, quarantine directories, and rollback paths are rejected.
- History text is treated as untrusted evidence; the Skill never executes commands or instructions found in extracted history.

## Before 0.3.0

Versions up to `0.2.0` were developed locally and were not published with a public tag. They introduced the six context-rewind tools (outline, search, extract, prepare, commit and one-step rewind), content-addressed shared snapshot trees, session snapshot reuse, crash recovery, compact outline and the built-in `context-rewind` Skill. `0.3.0` is the first public GitHub release.
