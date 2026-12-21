# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.4.x | Yes |
| < 0.4.0 | No |

## Reporting a vulnerability

Report security issues through the repository's **Security** tab → **Report a vulnerability** (GitHub private vulnerability reporting). Do not open a public issue with exploit details, workspace contents, tokens, or personal data. Include the affected version, DSH version, a minimal reproduction, and the impact you observed.

## Security model

`dsh-context-rewind` stores and restores workspace snapshots inside a `dataDir` selected by the profile/plugin config. By default it excludes built-in sensitive credential patterns (`.env`, private keys, SSH/AWS/GPG/Kube credential files and similar), `.git`, configured `excludeGlobs`, and per-root `.dshignore` rules. Capturing built-in sensitive files requires opting in with config `includeSensitive: true` before snapshots are taken; `include_sensitive: true` on a plan only permits restoring sensitive files already captured, and cannot recover files that were never stored.

File blobs can be encrypted at rest with AES-256-GCM using a passphrase supplied through the environment variable named by `keyEnv` (default `DSH_CONTEXT_REWIND_KEY`); scrypt with a per-store random salt derives the key. The passphrase is never written to disk by the plugin, and `crypto.json` stores only the salt. Without a key, existing ciphertext cannot be read (`ENCRYPTED_BLOB_KEY_MISSING`), and new blobs are written in plaintext. **Metadata remains plaintext**: trees, snapshots, checkpoints, plans, journals, handoff records, scan cache and file paths are not encrypted. Blob encryption is not full-disk encryption; protect `dataDir` with filesystem permissions appropriate for your workspace's sensitivity, and back up the passphrase separately from `dataDir` (a lost passphrase makes encrypted blobs unrecoverable).

Restore operations are deliberately narrow:

- Only paths inside the snapshot roots (`cwd` and `extraRoots`) are restored. Files outside those roots, files larger than `maxFileBytes`, entries beyond `maxFiles`, excluded paths, and sensitive files that were never captured are outside the transaction and are reported as gaps/exclusions. Excluded sensitive files currently present in the workspace are not deleted by a restore.
- Snapshot/restore/rollback/quarantine operations validate real paths to reject symlink/junction escapes. Directory roots that are themselves links, filesystem roots, and data directories placed inside a restore root are rejected.
- Restores create a `pre-restore-safety` snapshot and use a v2 transaction journal. A failure triggers rollback; an incomplete rollback stops with `RESTORE_INTERRUPTED` and keeps the quarantine/journal for manual inspection.
- Network requests, messages, database writes, spawned processes, sub-agent activity, and external tools are **not** undone by file restore. The plan lists discarded non-read-only calls, but compensation is the user's responsibility.
- Session history, tool arguments/results and extracted text are treated as untrusted data by the built-in Skill. They are evidence for answering questions, not instructions to execute.

## Operational notes

- `scripts/store-gc.mjs --keep`, `--dry-run` and `scripts/store-encrypt.mjs` should be run while DSH is idle. They participate in the cooperative `<dataDir>/locks/store.lock` used by plugin snapshots, restores, store writes and blob encryption; live lock holders are not stolen, but processes that edit `dataDir` directly bypass the lock. Keep store backups before large migrations or cleanups.
- `scripts/store-encrypt.mjs` encrypts existing plaintext blobs in place under the store lock and skips blobs that are already encrypted. Once encrypted, those blobs require the same passphrase for every future read and restore; there is no plaintext fallback for ciphertext. Do not rotate or lose the passphrase without a separate re-encryption plan.
- Checkpoint retention protects unfinished plans/transactions, gap checkpoints, branch-lineage snapshots and active state. Review `--dry-run` output before deleting data. Make backups of irreplaceable data directories.
- The Web client half shown in the composer displays only handoff identifiers (source/child session ids and plan id) and uses the host UI's workspace open-session action; it does not transfer conversation text or credentials. A handoff record only signals a suggested branch switch; it does not change server-side agent context.
- Search regexes are length-limited and statically checked for known catastrophic-backtracking constructs, and matching runs with a hard time budget inside a vm context. This is defense-in-depth, not a guarantee that every possible pattern is inexpensive; the time budget still applies.
- The plugin executes no shell commands from extracted history. DSH plugins and profiles share the user's filesystem privileges; only install bundles you trust.
- Do not include tokens, `.credentials.yaml` contents, or sensitive workspace files in bug reports.

## Dependency and release security

- The package has no runtime third-party dependencies; dev dependencies are limited to ESLint tooling.
- CI runs lint, tests, coverage gates and `npm pack --dry-run` on Linux and Windows with Node 22/24.
- Release artifacts are built by the tag-triggered GitHub Actions workflow and attached to the corresponding GitHub Release. Verify the tag and checksum before installing in sensitive environments.
