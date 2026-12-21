# Contributing

Thanks for improving `dsh-context-rewind`. This document covers the development workflow and the constraints that tests rely on.

## Prerequisites

- Node.js `>= 22` (CI runs Node 22 and 24).
- npm (the committed `package-lock.json` is the dependency source of truth).
- No DSH installation is required for the test suite: tests use the fake host in [`test/harness.mjs`](test/harness.mjs).

## Setup

```bash
npm ci
npm run lint
npm test
npm run test:coverage
```

Useful commands:

```bash
npm run benchmark -- --files 100,1000,10000
node scripts/store-gc.mjs --data-dir ./tmp-data --dry-run
npm run encrypt -- --dry-run --data-dir ./tmp-data
```

## Where the code lives

| Path | Responsibility |
| --- | --- |
| `index.js` | Plugin `apply`, config defaults, hooks, cleanup, route registration, built-in Skill registration |
| `client.js` | Web client half: composer-dock branch-switch prompt (uses the host UI's slots, `uiWorkspace.openSession` and locale services) |
| `lib/scan.js`, `lib/snapshotter.js` | Workspace scanning, stat-fingerprint cache, snapshot manifests and shared trees |
| `lib/scan-cache.js` | Persistent scan cache (`<dataDir>/scan-cache.json`) with corrupt-file fallback |
| `lib/exclude.js` | Built-in sensitive patterns, `.dshignore` and `excludeGlobs` matching |
| `lib/crypto.js` | scrypt passphrase derivation and AES-256-GCM blob encryption |
| `lib/handoff.js` | Branch-switch handoff store and identifier-only host routes |
| `lib/store.js` | Persistent store, checkpoint index, plans, journals, blobs, encryption migration, GC and storage reports |
| `lib/restore.js` | Restore planning, transactional apply/rollback, fault-injection hooks, path safety |
| `lib/session-analysis.js` | Timeline/outline/extract/search, regex validation and search time budget |
| `lib/tool-*.js`, `lib/tools.js` | Tool handlers, schemas, shared argument validation and registration |
| `lib/branch-resume.js` | Branch continuation and startup reconciliation of interrupted branch plans |
| `lib/lock.js` | Root locks and cooperative store-level lock (reentrant, live-owner aware) |
| `scripts/store-encrypt.mjs` | CLI to encrypt existing plaintext blobs under the store lock |
| `skills/context-rewind/` | User-facing Skill instructions and tool reference |

## Development rules

- Keep `apply()` in `index.js` returning `undefined` from its async function. Cordis treats a returned object as an invalid effect.
- The plugin does not switch the server-side agent context. Any change to rewind behavior must keep returning `branch.sessionId` and session-switch guidance. Browser workspace switching belongs to `client.js`: the host writes an identifier-only handoff record, and the client uses `uiWorkspace.openSession` only when the source session is open and idle; it never transfers conversation text or implies the server-side context switched.
- Workspace mutation is limited to explicit restore/rollback operations inside `lib/restore.js`; outline, search, extract and prepare must stay read-only.
- New persistence fields must remain compatible with existing v1/v2 data in `dataDir`. Prefer additive fields and test both old and new shapes.
- Any new filesystem path must be validated with the existing realpath/path-containment helpers before write, delete, rename or quarantine operations.
- Search regex handling must stay bounded (pattern validation plus time budget); do not remove the vm timeout guard.
- Keep `engines.dsh` accurate when relying on a newer DSH host API.

## Tests and coverage

- Add a regression test for every bug fix and every new failure branch.
- Restore/rollback changes should use the existing fault-injection points and verify restart recovery, not only the happy path.
- Run the full suite on Windows and Linux when changing path, lock, link or rename behavior. CI covers both operating systems.
- The current coverage gates are line 75%, branch 65%, function 70%. Keep them passing; adding targeted tests is preferred over lowering gates.

## Documentation

When tool arguments/results, config keys, storage layout, GC or installation commands change, update:

- [`skills/context-rewind/SKILL.md`](skills/context-rewind/SKILL.md) for model-facing workflow rules;
- [`skills/context-rewind/references/tools.md`](skills/context-rewind/references/tools.md) for exact parameters and error codes;
- [`README.md`](README.md) for installation, behavior, security boundaries and operations;
- [`CHANGELOG.md`](CHANGELOG.md) for user-visible changes.

## Pull requests

Before opening a PR:

1. `npm run lint` and `npm test` pass.
2. `npm run test:coverage` meets the gates.
3. `npm pack --dry-run` lists only intended package files.
4. Docs/Skill references are updated for user-visible behavior changes.
5. Note the DSH version(s) you tested against when changing host integration.

## Releases

1. Update `version` in `package.json` and `package-lock.json`, and add the `CHANGELOG.md` entry.
2. Land the release commit on `main` and confirm CI is green.
3. Push a matching tag (`v0.4.0`). The release workflow verifies the tag equals `package.json` version, runs tests, packs the tarball and attaches it to a GitHub Release.
4. The tarball URL is then used in the README installation command.
