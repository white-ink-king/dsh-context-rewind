import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { HANDOFF_TTL_MS, HandoffStore, registerHandoffRoutes } from '../lib/handoff.js'
import { TOOL_NAMES } from '../lib/tools.js'
import { createHarness } from './harness.mjs'

async function tempRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-handoff-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

test('HandoffStore persists one sealed handoff per source session and acks by id', async (t) => {
  const root = await tempRoot(t)
  const handoffs = new HandoffStore(root)
  await handoffs.init()
  assert.equal(await handoffs.get('source'), null)
  assert.equal(await handoffs.get(''), null)
  assert.equal(await handoffs.get('x'.repeat(600)), null)

  const source = 'session with spaces/中文'
  const first = await handoffs.set({ sourceSessionId: source, childSessionId: 'child-1', planId: 'plan-1' })
  assert.equal(first.mode, 'auto')
  assert.equal(first.childSessionId, 'child-1')
  assert.ok(first.id.startsWith('handoff-'))
  assert.ok(!handoffs.fileFor(source).includes('中文'), 'session id must be hashed into the file name')
  const stored = await handoffs.get(source)
  assert.equal(stored.id, first.id)
  assert.equal(stored.childSessionId, first.childSessionId)
  assert.equal(stored.planId, first.planId)
  assert.equal(stored.mode, first.mode)
  assert.equal(stored.createdAt, first.createdAt)

  const refreshed = await handoffs.set({ sourceSessionId: source, childSessionId: 'child-1', planId: 'plan-1' })
  assert.equal(refreshed.id, first.id)
  assert.equal(refreshed.createdAt, first.createdAt)
  assert.ok(refreshed.updatedAt >= first.updatedAt)

  const otherChild = await handoffs.set({ sourceSessionId: source, childSessionId: 'child-2', planId: 'plan-2', mode: 'manual' })
  assert.notEqual(otherChild.id, first.id)
  assert.equal(otherChild.mode, 'manual')
  assert.equal(otherChild.childSessionId, 'child-2')

  const tampered = JSON.parse(await fs.readFile(handoffs.fileFor(source), 'utf8'))
  tampered.childSessionId = 'evil'
  await fs.writeFile(handoffs.fileFor(source), JSON.stringify(tampered))
  assert.equal(await handoffs.get(source), null, 'a tampered handoff must not be trusted')

  const fresh = await handoffs.set({ sourceSessionId: source, childSessionId: 'child-3' })
  const fake = await handoffs.set({ sourceSessionId: 'other', childSessionId: 'child-4' })
  assert.deepEqual(await handoffs.ack('other', fresh.id), { acked: false, reason: 'mismatch' })
  assert.ok(await handoffs.get('other'))
  assert.deepEqual(await handoffs.ack('other', fake.id), { acked: true })
  assert.equal(await handoffs.get('other'), null)
  assert.deepEqual(await handoffs.ack('other', fake.id), { acked: false, reason: 'missing' })

  const expiring = await handoffs.set({ sourceSessionId: 'expiring', childSessionId: 'child-5' })
  assert.ok(await handoffs.get('expiring'))
  assert.equal(await handoffs.get('expiring', expiring.createdAt + HANDOFF_TTL_MS + 1), null)
  assert.equal(await handoffs.get('expiring'), null, 'an expired handoff is removed from disk')
})

test('handoff routes validate input and expose only identifiers', async (t) => {
  const root = await tempRoot(t)
  const handoffs = new HandoffStore(root)
  await handoffs.init()
  const pending = await handoffs.set({ sourceSessionId: 'source', childSessionId: 'child', planId: 'plan' })

  const routes = new Map()
  const removed = []
  const connection = {
    fetch: {
      register(route) {
        routes.set(`${route.methods.join(',')} ${route.path}`, route)
        return () => { removed.push(route.path) }
      },
    },
  }
  const dispose = registerHandoffRoutes(connection, handoffs)
  const getRoute = routes.get('GET /api/context-rewind/handoff')
  const ackRoute = routes.get('POST /api/context-rewind/handoff/ack')
  assert.ok(getRoute && ackRoute)
  assert.equal(getRoute.requestBody, 'buffered')
  assert.equal(ackRoute.requestBody, 'buffered')

  let response = await getRoute.fetch(new Request('http://localhost/api/context-rewind/handoff'))
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'bad-request')

  response = await getRoute.fetch(new Request('http://localhost/api/context-rewind/handoff?sessionId=source'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  let payload = await response.json()
  assert.deepEqual(payload.handoff, {
    id: pending.id,
    sourceSessionId: 'source',
    childSessionId: 'child',
    planId: 'plan',
    mode: 'auto',
    createdAt: pending.createdAt,
  })

  response = await ackRoute.fetch(new Request('http://localhost/api/context-rewind/handoff/ack', {
    method: 'POST', body: '{not json',
  }))
  assert.equal(response.status, 400)
  response = await ackRoute.fetch(new Request('http://localhost/api/context-rewind/handoff/ack', {
    method: 'POST', body: JSON.stringify({ id: 'x' }),
  }))
  assert.equal(response.status, 400)
  response = await ackRoute.fetch(new Request('http://localhost/api/context-rewind/handoff/ack', {
    method: 'POST', body: JSON.stringify({ sessionId: 'source', id: 'x'.repeat(300) }),
  }))
  assert.equal(response.status, 400)

  response = await ackRoute.fetch(new Request('http://localhost/api/context-rewind/handoff/ack', {
    method: 'POST', body: JSON.stringify({ sessionId: 'source', id: 'wrong-handoff-id' }),
  }))
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'handoff-mismatch')
  assert.ok(await handoffs.get('source'))

  response = await ackRoute.fetch(new Request('http://localhost/api/context-rewind/handoff/ack', {
    method: 'POST', body: JSON.stringify({ sessionId: 'source', id: pending.id }),
  }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, acked: true })
  assert.equal(await handoffs.get('source'), null)

  response = await ackRoute.fetch(new Request('http://localhost/api/context-rewind/handoff/ack', {
    method: 'POST', body: JSON.stringify({ sessionId: 'source', id: pending.id }),
  }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, acked: false, reason: 'missing' })

  dispose()
  assert.equal(removed.length, 2)

  const failingRoutes = new Map()
  registerHandoffRoutes({
    fetch: {
      register(route) { failingRoutes.set(route.path, route); return () => {} },
    },
  }, { get: async () => { throw new Error('boom') }, ack: async () => false })
  response = await failingRoutes.get('/api/context-rewind/handoff').fetch(
    new Request('http://localhost/api/context-rewind/handoff?sessionId=source'),
  )
  assert.equal(response.status, 500)
  assert.equal((await response.json()).code, 'internal')
})

async function twoTurnFixture() {
  const host = await createHarness({ files: { 'a.txt': 'v1' } })
  host.createSession('s1')
  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 1 } })
  await host.appendUser('s1', 'Write a.txt')
  await host.appendAssistant('s1', 'Writing the file.')
  await host.runMutatingTool('s1', {
    callId: 'call-1',
    mutate: async (workspace) => {
      await fs.writeFile(path.join(workspace, 'a.txt'), 'v1')
    },
  })
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  await host.settle()

  await host.appendEvent('s1', { type: 'turn/start', data: { turn: 2 } })
  await host.appendUser('s1', 'Change a.txt')
  await host.runMutatingTool('s1', {
    callId: 'call-2',
    mutate: async (workspace) => {
      await fs.writeFile(path.join(workspace, 'a.txt'), 'v2')
    },
  })
  await host.appendAssistant('s1', 'Changed it.')
  await host.appendEvent('s1', { type: 'turn/end', data: { turn: 2, reason: 'completed' } })
  await host.settle()
  return host
}

test('prepare/branch and one-step rewind publish a pending handoff for the new branch', async (t) => {
  const host = await twoTurnFixture()
  t.after(() => host.close())
  const handoffs = new HandoffStore(host.dataDir)
  assert.equal(await handoffs.get('s1'), null)

  const prep = await host.callTool(TOOL_NAMES.prepare, { target_seq: 5, restore_files: true }, 's1')
  assert.equal(prep.ok, true, JSON.stringify(prep))
  const branch = await host.callTool(TOOL_NAMES.commit, { phase: 'branch', plan_id: prep.planId }, 's1')
  assert.equal(branch.ok, true, JSON.stringify(branch))
  const childId = branch.branch.sessionId
  let handoff = await handoffs.get('s1')
  assert.ok(handoff, 'branch commit must publish a handoff')
  assert.equal(handoff.childSessionId, childId)
  assert.equal(handoff.planId, prep.planId)

  const restored = await host.callTool(TOOL_NAMES.commit, { phase: 'restore', plan_id: prep.planId }, childId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  handoff = await handoffs.get('s1')
  assert.equal(handoff.childSessionId, childId, 'restore does not remove the pending switch card')

  const second = await twoTurnFixture()
  t.after(() => second.close())
  const result = await second.callTool(TOOL_NAMES.rewind, { target_seq: 5, restore_files: false }, 's1')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.phase, 'branched')
  const secondHandoff = await new HandoffStore(second.dataDir).get('s1')
  assert.ok(secondHandoff)
  assert.equal(secondHandoff.childSessionId, result.branchSessionId)
  assert.equal(secondHandoff.planId, result.planId)
})

test('client half loads and registers its composer slot', async (t) => {
  const source = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  let definition = null
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    navigator: { language: 'zh-CN' },
    document: { baseURI: 'http://localhost/' },
    URL,
    fetch: async () => { throw new Error('not called during load') },
    setTimeout,
    clearTimeout,
    console,
  }
  vm.runInNewContext(source, sandbox)
  assert.ok(definition)
  assert.equal(definition.id, 'dsh-context-rewind')
  const React = { useCallback: (fn) => fn, useEffect() {}, useRef: () => ({ current: null }), useState: (value) => [value, () => {}], useSyncExternalStore: (_subscribe, get) => get(), createElement: (type, props) => ({ type, props }) }
  const clientModule = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  assert.deepEqual([...clientModule.inject], ['slots', 'uiWorkspace', 'locale'])

  let registration = null
  const localeDictionaries = new Map()
  const locale = {
    register(namespace, dictionaries) {
      assert.equal(namespace, 'context-rewind')
      for (const [id, dictionary] of Object.entries(dictionaries)) localeDictionaries.set(`${namespace}:${id}`, dictionary)
      return () => {}
    },
    getSnapshot: () => ({ active: 'zh' }),
    subscribe: () => () => {},
    bind: () => (key) => key,
  }
  const uiWorkspace = { openSession() {} }
  clientModule.apply({
    effect(callback) { return callback() },
    locale,
    slots: {
      inject(name, callback) {
        assert.equal(name, 'conversation.composer.dock')
        return callback()
      },
      register(options, render) {
        registration = { options, render }
        return () => {}
      },
    },
    uiWorkspace,
  })
  assert.equal(registration.options.name, 'conversation.composer.dock')
  assert.equal(registration.options.id, 'context-rewind-handoff')
  assert.equal(registration.options.order, 90)
  assert.equal(typeof registration.render, 'function')
  assert.ok(localeDictionaries.has('context-rewind:zh'))
  assert.ok(localeDictionaries.has('context-rewind:en'))
  const rendered = registration.render({ sessionId: 's1' })
  assert.equal(rendered.props.uiWorkspace, uiWorkspace)
  assert.equal(rendered.props.locale, locale)
})
