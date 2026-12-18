# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.3.x | Yes |
| < 0.3.0 | No (pre-release) |

## Reporting a vulnerability

Report security issues through the repository's **Security** tab → **Report a vulnerability** (GitHub private vulnerability reporting). Do not open a public issue with exploit details, workspace contents, tokens, or personal data. Include the affected version, DSH version, a minimal reproduction, and the impact you observed.

## Security model

`dsh-context-rewind` stores and restores workspace snapshots inside a `dataDir` selected by the profile/plugin config. It never encrypts stored blobs, snapshots, transaction journals, or plans. Protect `dataDir` with filesystem permissions appropriate for your workspace's sensitivity.

Restore operations are deliberately narrow:

- Only paths inside the snapshot roots (`cwd` and `extraRoots`) are restored. Files outside those roots, files larger than `maxFileBytes`, entries beyond `maxFiles`, and excluded paths are outside the transaction and are reported as gaps/exclusions.
- Snapshot/restore/rollback/quarantine operations validate real paths to reject symlink/junction escapes. Directory roots that are themselves links, filesystem roots, and data directories placed inside a restore root are rejected.
- Restores create a `pre-restore-safety` snapshot and use a v2 transaction journal. A failure triggers rollback; an incomplete rollback stops with `RESTORE_INTERRUPTED` and keeps the quarantine/journal for manual inspection.
- Network requests, messages, database writes, spawned processes, sub-agent activity, and external tools are **not** undone by file restore. The plan lists discarded non-read-only calls, but compensation is the user's responsibility.
- Session history, tool arguments/results and extracted text are treated as untrusted data by the built-in Skill. They are evidence for answering questions, not instructions to execute.

## Operational notes

- `scripts/store-gc.mjs --keep` and `--dry-run` should be run while DSH is idle. GC coordinates snapshots written by the plugin through store methods but does not lock against a concurrently writing DSH process; see the script header.
- Checkpoint retention protects unfinished plans/transactions, gap checkpoints, branch-lineage snapshots and active state. Review `--dry-run` output before deleting data. Make backups of irreplaceable data directories.
- Search regexes are length-limited and statically checked for known catastrophic-backtracking constructs, and matching runs with a hard time budget inside a vm context. This is defense-in-depth, not a guarantee that every possible pattern is inexpensive; the time budget still applies.
- The plugin executes no shell commands from extracted history. DSH plugins and profiles share the user's filesystem privileges; only install bundles you trust.
- Do not include tokens, `.credentials.yaml` contents, or sensitive workspace files in bug reports.

## Dependency and release security

- The package has no runtime third-party dependencies; dev dependencies are limited to ESLint tooling.
- CI runs lint, tests, coverage gates and `npm pack --dry-run` on Linux and Windows with Node 22/24.
- Release artifacts are built by the tag-triggered GitHub Actions workflow and attached to the corresponding GitHub Release. Verify the tag and checksum before installing in sensitive environments.
