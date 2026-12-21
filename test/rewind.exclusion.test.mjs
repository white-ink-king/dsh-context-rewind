import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createExclusionSpec,
  compileExclusionSpec,
  filterWorkspaceByExclusions,
} from '../lib/exclude.js'
import { scanWorkspace, treeDigestOf } from '../lib/scan.js'
import { RewindStore } from '../lib/store.js'
import { TOOL_NAMES } from '../lib/tools.js'
import { createHarness } from './harness.mjs'

async function tempRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-exclude-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

test('exclusion spec: sensitive deny-list wins over negations, config globs, and .dshignore rules', async (t) => {
  const root = await tempRoot(t)
  await fs.writeFile(path.join(root, '.dshignore'), '*.log\n!keep.log\nbuild/\n')
  const spec = await createExclusionSpec({
    roots: [root],
    excludeGlobs: ['generated/**', '*.tmp'],
  })
  const matcher = compileExclusionSpec(spec)

  assert.equal(matcher.isExcluded(root, '.env', false), 'sensitive')
  assert.equal(matcher.isExcluded(root, 'nested/.env.local', false), 'sensitive')
  assert.equal(matcher.isExcluded(root, '.env.example', false), null)
  assert.equal(matcher.isExcluded(root, 'keys/server.pem', false), 'sensitive')
  assert.equal(matcher.isExcluded(root, '.ssh/id_rsa', false), 'sensitive')
  assert.equal(matcher.isExcluded(root, 'zero.log', false), '.dshignore')
  assert.equal(matcher.isExcluded(root, 'sub/zero.log', false), '.dshignore')
  assert.equal(matcher.isExcluded(root, 'keep.log', false), null)
  assert.equal(matcher.isExcluded(root, 'build', true), '.dshignore')
  assert.equal(matcher.isExcluded(root, 'build/out.txt', false), '.dshignore')
  assert.equal(matcher.isExcluded(root, 'generated/a/b.txt', false), 'config-exclude')
  assert.equal(matcher.isExcluded(root, 'scratch.tmp', false), 'config-exclude')
  assert.equal(matcher.isExcluded(root, 'src/app.js', false), null)

  // An ignore negation cannot re-include a built-in sensitive path.
  await fs.writeFile(path.join(root, '.dshignore'), '!.env\n*.log\n')
  const strict = compileExclusionSpec(await createExclusionSpec({ roots: [root] }))
  assert.equal(strict.isExcluded(root, '.env', false), 'sensitive')
  assert.equal(strict.isExcluded(root, '.env.example', false), null)

  // Explicit opt-in disables only the sensitive deny-list, not config/ignore.
  const optedIn = compileExclusionSpec(await createExclusionSpec({ roots: [root], includeSensitive: true, excludeGlobs: ['*.tmp'] }))
  assert.equal(optedIn.isExcluded(root, '.env', false), null)
  assert.equal(optedIn.isExcluded(root, '.ssh/id_rsa', false), null)
  assert.equal(optedIn.isExcluded(root, 'app.tmp', false), 'config-exclude')
  assert.equal(optedIn.isExcluded(root, 'zero.log', false), '.dshignore')

  assert.deepEqual(spec.excludeGlobs, ['generated/**', '*.tmp'])
  assert.equal(spec.includeSensitive, false)
})

test('scanWorkspace and filterWorkspaceByExclusions keep excluded files out of trees without touching snapshots', async (t) => {
  const base = await tempRoot(t)
  const root = path.join(base, 'workspace')
  const dataDir = path.join(base, 'data')
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(path.join(root, 'build'), { recursive: true })
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.writeFile(path.join(root, 'src', 'a.js'), 'export const a = 1\n')
  await fs.writeFile(path.join(root, 'keep.log'), 'keep\n')
  await fs.writeFile(path.join(root, 'drop.log'), 'drop\n')
  await fs.writeFile(path.join(root, 'build', 'out.js'), 'out\n')
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n')
  await fs.writeFile(path.join(root, '.env.example'), 'SECRET=example\n')
  const store = new RewindStore(dataDir)
  await store.init()
  const spec = await createExclusionSpec({ roots: [root], excludeGlobs: ['build/**'], includeSensitive: false })
  const matcher = compileExclusionSpec(spec)

  const scanned = await scanWorkspace([root], { store, dataDir, useCache: false, exclusion: matcher })
  const paths = scanned.roots[0].entries.map((entry) => entry.path)
  assert.deepEqual(paths, ['.env.example', 'build', 'drop.log', 'keep.log', 'src', 'src/a.js'])
  assert.ok(scanned.coverage.excludedPaths.some((item) => item.path === '.env' && item.reason === 'sensitive'))
  assert.ok(scanned.coverage.excludedPaths.some((item) => item.path === 'build/out.js' && item.reason === 'config-exclude'))

  // Filter a previously unfiltered (older) snapshot through the same spec.
  const raw = await scanWorkspace([root], { store, dataDir, useCache: false })
  const rawDigest = treeDigestOf(raw)
  const { workspace: filtered, excluded } = filterWorkspaceByExclusions(raw, spec)
  assert.equal(raw.roots[0].entries.length, 8)
  assert.equal(treeDigestOf(raw), rawDigest, 'filtering must not mutate the source workspace')
  assert.deepEqual(filtered.roots[0].entries.map((entry) => entry.path), paths)
  assert.equal(treeDigestOf(filtered), treeDigestOf(scanned))
  assert.ok(excluded.some((item) => item.path === '.env' && item.reason === 'sensitive'))
  assert.ok(excluded.some((item) => item.path === 'build/out.js' && item.reason === 'config-exclude'))
})

async function twoTurnExcludedFixture(config = {}) {
  const host = await createHarness({
    config,
    files: {
      'a.txt': 'v1',
      '.env': 'SECRET=one',
      '.env.example': 'SECRET=example',
      'build/out.txt': 'generated-one',
      '.dshignore': '*.log\n',
      'keep.log': 'keep-one',
    },
  })
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Create a.txt with v1')
  await host.appendAssistant('s1', 'Creating the file.')
  await host.runMutatingTool('s1', {
    callId: 'call-1',
    mutate: async (workspace) => {
      await fs.writeFile(path.join(workspace, 'a.txt'), 'v1')
    },
  })
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  await host.settle()

  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 2 } })
  await host.appendUser('s1', 'Change files')
  await host.runMutatingTool('s1', {
    callId: 'call-2',
    mutate: async (workspace) => {
      await fs.writeFile(path.join(workspace, 'a.txt'), 'v2')
      await fs.writeFile(path.join(workspace, '.env'), 'SECRET=two')
      await fs.writeFile(path.join(workspace, 'build', 'out.txt'), 'generated-two')
      await fs.writeFile(path.join(workspace, 'keep.log'), 'keep-two')
    },
  })
  await host.appendAssistant('s1', 'Changed them.')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 2, reason: 'completed' } })
  await host.settle()
  return host
}

test('prepare/branch/restore excludes sensitive and configured paths by default', async (t) => {
  const host = await twoTurnExcludedFixture({ excludeGlobs: ['build/**'] })
  t.after(() => host.close())

  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  assert.equal(prep.exclusions.includeSensitive, false)
  assert.ok(prep.exclusions.configGlobs.includes('build/**'))
  assert.ok(prep.notes.some((note) => /Sensitive files/i.test(note)))

  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  const childId = branch.branch.sessionId
  const restored = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, childId)
  assert.equal(restored.ok, true, JSON.stringify(restored))

  assert.equal(await host.readFile('a.txt'), 'v1', 'ordinary tracked file is restored')
  assert.equal(await host.readFile('.env'), 'SECRET=two', 'sensitive file is left untouched')
  assert.equal(await host.readFile('build/out.txt'), 'generated-two', 'configured exclusion is left untouched')
  assert.equal(await host.readFile('keep.log'), 'keep-two', 'ignored file is left untouched')
  assert.equal(await host.readFile('.env.example'), 'SECRET=example')
})

test('include_sensitive=true never recovers or deletes secrets that snapshots never captured', async (t) => {
  const host = await twoTurnExcludedFixture()
  t.after(() => host.close())

  const prep = await host.callTool(TOOL_NAMES.prepare, {
    target_seq: 5,
    restore_files: true,
    include_sensitive: true,
  }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  assert.equal(prep.exclusions.includeSensitive, false)
  assert.ok(prep.notes.some((note) => /no captured sensitive files/i.test(note)))
  const plan = await host.runtime.store.readPlan(prep.planId)
  assert.equal(plan.exclusions.includeSensitive, false)

  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  const restored = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, branch.branch.sessionId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(await host.readFile('.env'), 'SECRET=two', 'uncaptured sensitive file is left untouched')
  assert.equal(await host.readFile('keep.log'), 'keep-two', '.dshignore still applies')
})

test('config.includeSensitive=true captures sensitive files and restores them when requested', async (t) => {
  const host = await twoTurnExcludedFixture({ includeSensitive: true })
  t.after(() => host.close())

  const prep = await host.callTool(TOOL_NAMES.prepare, {
    target_seq: 5,
    restore_files: true,
  }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  assert.equal(prep.exclusions.includeSensitive, true)
  const plan = await host.runtime.store.readPlan(prep.planId)
  assert.equal(plan.exclusions.includeSensitive, true)

  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  const restored = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, branch.branch.sessionId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(await host.readFile('.env'), 'SECRET=one')
  assert.equal(await host.readFile('keep.log'), 'keep-two', '.dshignore still applies')
})
