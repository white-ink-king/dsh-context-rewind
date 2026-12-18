import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { apply, runtimeOf } from '../index.js'
import { createHarness } from './harness.mjs'

function hook(host, event) {
  const handlers = host.handlers.get(event) ?? []
  assert.ok(handlers.length > 0, `missing hook ${event}`)
  return handlers[0]
}

function makeExec(host, sessionId, overrides = {}) {
  const session = sessionId === null ? null : host.session(sessionId)
  return {
    name: 'write',
    callId: 'call-lifecycle',
    token: Symbol('call-lifecycle'),
    arguments: {},
    agent: { session: session?.live ?? null },
    parent: undefined,
    signal: undefined,
    deferContext() {},
    concludeTurn() {},
    ...overrides,
  }
}

async function pre(host, exec, next = async () => ({ kind: 'allow' })) {
  return hook(host, 'tools/pre-execute')(exec, next)
}

async function post(host, exec, next = async () => ({ kind: 'allow' })) {
  return hook(host, 'tools/post-execute')(exec, { kind: 'allow' }, next)
}

test('pre-execute guards skip parent, subagent, read-only, plugin and id-less calls', async (t) => {
  const host = await createHarness({ files: { 'a.txt': 'hello' } })
  t.after(() => host.close())
  const session = host.createSession('s-main')
  await host.appendUser('s-main', 'go')
  host.createSession('s-sub', { header: { origin: 'subagent' } })

  let nextCalls = 0
  const allow = async () => {
    nextCalls += 1
    return { kind: 'allow' }
  }
  assert.deepEqual(await pre(host, makeExec(host, 's-main', { parent: { id: 'p' } }), allow), { kind: 'allow' })
  assert.deepEqual(await pre(host, makeExec(host, 's-main', { name: 'read' }), allow), { kind: 'allow' })
  assert.deepEqual(await pre(host, makeExec(host, 's-main', { name: 'context_rewind' }), allow), { kind: 'allow' })
  assert.deepEqual(await pre(host, makeExec(host, 's-main', { callId: '' }), allow), { kind: 'allow' })
  assert.deepEqual(await pre(host, makeExec(host, 's-sub'), allow), { kind: 'allow' })
  assert.deepEqual(await pre(host, makeExec(host, null), allow), { kind: 'allow' })
  assert.equal(nextCalls, 6)
  assert.equal(host.runtime.pending.size, 0)
  assert.ok(session.live.seq >= 0)
})

test('pre-execute denies a retired session and records the skipped call', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  host.createSession('s-retired')
  await host.appendUser('s-retired', 'go')
  await host.runtime.store.writeRetired('s-retired', {
    childSessionId: 'child-replacement',
    planId: 'plan-replacement',
    cutSeq: 0,
    reason: 'test',
  })

  const decision = await pre(host, makeExec(host, 's-retired'))
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.info.code, 'SESSION_RETIRED')
  assert.equal(decision.info.childSessionId, 'child-replacement')
  const records = await host.runtime.store.listCallRecords('s-retired')
  assert.equal(records.length, 1)
  assert.equal(records[0].skipped, true)
  assert.match(records[0].reason, /session retired/)
})

test('pre-execute denies when no session cursor is available', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  host.createSession('s-empty')
  const decision = await pre(host, makeExec(host, 's-empty'))
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.info.code, 'NO_SESSION_CURSOR')
  const records = await host.runtime.store.listCallRecords('s-empty')
  assert.equal(records.length, 1)
  assert.equal(records[0].skipped, true)
})

test('block failure policy denies a mutating call when the workspace cannot be snapshotted', async (t) => {
  const host = await createHarness({ config: { maxFiles: 1 }, files: { 'a.txt': 'one', 'b.txt': 'two' } })
  t.after(() => host.close())
  host.createSession('s-block')
  await host.appendUser('s-block', 'go')
  const decision = await pre(host, makeExec(host, 's-block'))
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.info.code, 'PRE_SNAPSHOT_FAILED')
  assert.equal(host.runtime.pending.size, 0)
  const records = await host.runtime.store.listCallRecords('s-block')
  assert.equal(records[0].skipped, true)
})

test('gap failure policy allows the call and still tries to record the post snapshot', async (t) => {
  const host = await createHarness({ config: { failurePolicy: 'gap', maxFiles: 1 }, files: { 'a.txt': 'one', 'b.txt': 'two' } })
  t.after(() => host.close())
  host.createSession('s-gap')
  await host.appendUser('s-gap', 'go')
  const exec = makeExec(host, 's-gap', { callId: 'call-gap' })
  const decision = await pre(host, exec)
  assert.equal(decision.kind, 'allow')
  assert.equal(host.runtime.pending.size, 1)
  const postDecision = await post(host, exec)
  assert.equal(postDecision.kind, 'allow')
  assert.equal(host.runtime.pending.size, 0)
  const records = await host.runtime.store.listCallRecords('s-gap')
  assert.equal(records.length, 1)
  assert.equal(records[0].callId, 'call-gap')
})

test('pre-execute records denial and pipeline failures from next()', async (t) => {
  const host = await createHarness({ files: { 'a.txt': 'hi' } })
  t.after(() => host.close())
  host.createSession('s-next')
  await host.appendUser('s-next', 'go')

  const deniedExec = makeExec(host, 's-next', { callId: 'call-denied' })
  assert.deepEqual(await pre(host, deniedExec, async () => ({ kind: 'deny', reason: 'user said no' })), {
    kind: 'deny', reason: 'user said no',
  })
  assert.equal(host.runtime.pending.size, 0)

  const failedExec = makeExec(host, 's-next', { callId: 'call-failed' })
  await assert.rejects(
    () => pre(host, failedExec, async () => { throw new Error('pipeline broke') }),
    /pipeline broke/,
  )
  assert.equal(host.runtime.pending.size, 0)

  const records = await host.runtime.store.listCallRecords('s-next')
  assert.deepEqual(records.map((record) => record.callId).sort(), ['call-denied', 'call-failed'])
  assert.ok(records.every((record) => record.skipped === true))
})

test('post-execute still finalizes and rethrows a failing next()', async (t) => {
  const host = await createHarness({ files: { 'a.txt': 'hi' } })
  t.after(() => host.close())
  host.createSession('s-post')
  await host.appendUser('s-post', 'go')
  const exec = makeExec(host, 's-post', { callId: 'call-post-error' })
  assert.equal((await pre(host, exec)).kind, 'allow')
  await assert.rejects(
    () => post(host, exec, async () => { throw new Error('post pipeline broke') }),
    /post pipeline broke/,
  )
  assert.equal(host.runtime.pending.size, 0)
  const records = await host.runtime.store.listCallRecords('s-post')
  assert.equal(records.length, 1)
  assert.equal(records[0].callId, 'call-post-error')
  assert.equal(records[0].ok, true)
})

test('session-event hook failures are logged without propagating', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  const session = host.createSession('s-event')
  host.runtime.snapshotter.observeEvent = () => { throw new Error('observer exploded') }
  await host.emit('session/event', session.live, { seq: 0, type: 'turn/start', data: {} })
  assert.ok(host.logs.some((line) => line.includes('session event hook failed')))
})

test('apply supports the legacy dispose hook and logs disposal failures', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-context-rewind-legacy-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const logs = []
  const definitions = new Map()
  const handlers = new Map()
  let skillDisposed = 0
  const ctx = {
    logger: { warn: (...args) => logs.push(args.join(' ')) },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    sessionQuery: {
      readSession: async () => { throw new Error('not used') },
      observeSession: async () => { throw new Error('not used') },
    },
    sessionController: {},
    skills: {
      register() {
        return () => {
          skillDisposed += 1
          throw new Error('skill disposer exploded')
        }
      },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {}
    },
  }

  await apply(ctx, { dataDir: path.join(root, 'data') })
  const runtime = runtimeOf(ctx)
  assert.ok(runtime)
  assert.equal(definitions.size, 6)
  const dispose = handlers.get('dispose')?.[0]
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(skillDisposed, 1)
  assert.equal(definitions.size, 0)
  assert.ok(logs.some((line) => line.includes('skill disposal failed')))
})

test('apply keeps the tools working when bundled skill registration throws', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-context-rewind-skillfail-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const logs = []
  const definitions = new Map()
  const cleanups = []
  const ctx = {
    logger: { warn: (...args) => logs.push(args.join(' ')) },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    sessionQuery: {
      readSession: async () => { throw new Error('not used') },
      observeSession: async () => { throw new Error('not used') },
    },
    sessionController: {},
    skills: {
      register() {
        throw new Error('skill registry unavailable')
      },
    },
    on() {
      return () => {}
    },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }

  await apply(ctx, { dataDir: path.join(root, 'data') })
  assert.ok(runtimeOf(ctx))
  assert.equal(definitions.size, 6)
  assert.ok(logs.some((line) => line.includes('bundled skill registration failed')))
  for (const cleanup of cleanups) cleanup()
  assert.equal(definitions.size, 0)
})

test('apply normalizes invalid optional config values and runs without a skill registry', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-context-rewind-config-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const logs = []
  const definitions = new Map()
  const handlers = new Map()
  const rawLogger = { warn: (...args) => logs.push(args.join(' ')) }
  const ctx = {
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    sessionQuery: {
      readSession: async () => { throw new Error('not used') },
      observeSession: async () => { throw new Error('not used') },
    },
    sessionController: {},
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {}
    },
  }

  await apply(ctx, {
    dataDir: path.join(root, 'data'),
    extraRoots: 'not-an-array',
    extraReadOnlyTools: 'not-an-array',
    maxFileBytes: 0,
    maxFiles: 1.5,
    maxExtractChars: -3,
    failurePolicy: 'unknown',
    faultInjector: async () => {},
    logger: rawLogger,
  })
  const runtime = runtimeOf(ctx)
  assert.ok(runtime)
  assert.deepEqual(runtime.config.extraRoots, [])
  assert.deepEqual(runtime.config.extraReadOnlyTools, [])
  assert.equal(runtime.config.maxFileBytes, 32 * 1024 * 1024)
  assert.equal(runtime.config.maxFiles, 200_000)
  assert.equal(runtime.config.maxExtractChars, 60_000)
  assert.equal(runtime.config.failurePolicy, 'block')
  assert.equal(typeof runtime.config.faultInjector, 'function')
  assert.equal(runtime.config.logger, rawLogger)
  assert.equal(definitions.size, 6)
  assert.deepEqual(logs, [])
  const dispose = handlers.get('dispose')?.[0]
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(definitions.size, 0)
})

test('pre-execute treats an unreadable retired marker as retired', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  host.createSession('s-corrupt-retired')
  await host.appendUser('s-corrupt-retired', 'go')
  host.runtime.store.readRetired = async () => { throw new Error('marker is corrupt') }

  const decision = await pre(host, makeExec(host, 's-corrupt-retired'))
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.info.code, 'SESSION_RETIRED')
  assert.equal(decision.info.childSessionId, null)
  assert.equal(decision.info.planId, null)
  const records = await host.runtime.store.listCallRecords('s-corrupt-retired')
  assert.equal(records.length, 1)
  assert.equal(records[0].skipped, true)
})

test('pre-execute denies when the snapshotter reports an unsuccessful result', async (t) => {
  const host = await createHarness({ files: { 'a.txt': 'hi' } })
  t.after(() => host.close())
  host.createSession('s-no-snapshot')
  await host.appendUser('s-no-snapshot', 'go')
  host.runtime.snapshotter.takeSnapshot = async () => ({ ok: false, error: new Error('camera offline') })

  const decision = await pre(host, makeExec(host, 's-no-snapshot'))
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.info.code, 'PRE_SNAPSHOT_FAILED')
  assert.match(decision.reason, /camera offline/)
  assert.equal(host.runtime.pending.size, 0)
})

test('post-execute passes through when there is no pending entry or call key', async (t) => {
  const host = await createHarness()
  t.after(() => host.close())
  const session = host.createSession('s-unmatched')
  await host.appendUser('s-unmatched', 'go')
  const keyless = { name: 'write', arguments: {}, agent: { session: session.live } }
  assert.deepEqual(await post(host, keyless), { kind: 'allow' })
  const unmatched = makeExec(host, 's-unmatched', { callId: 'call-unmatched' })
  assert.deepEqual(await post(host, unmatched), { kind: 'allow' })
  assert.equal(host.runtime.pending.size, 0)
})

test('runtimeOf returns null for a context that never mounted the plugin', () => {
  assert.equal(runtimeOf({}), null)
})
