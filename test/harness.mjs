import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { apply, runtimeOf } from '../index.js'
import { TOOL_NAMES } from '../lib/tools.js'

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function makeLiveSession(session) {
  const live = {
    id: session.id,
    header: session.header,
    seq: session.events.length > 0 ? session.events.at(-1).seq : null,
  }
  return live
}

export class FakeHost {
  constructor({ root, workspace, dataDir, config = {} }) {
    this.root = root
    this.workspace = workspace
    this.dataDir = dataDir
    this.config = config
    this.sessions = new Map()
    this.handlers = new Map()
    this.definitions = new Map()
    this.effects = []
    this.logs = []
    this.registeredSkills = []
    this.unregisteredSkills = []
    this.nextChild = 1
    this.callCounter = 0
    this.directCallCounter = 0
    this.concludedTurns = 0
  }

  async start() {
    this.ctx = {
      logger: {
        info() {},
        debug() {},
        warn: (...args) => this.logs.push(args.map((item) => String(item)).join(' ')),
      },
      tools: {
        register: (definition, _options) => {
          this.definitions.set(definition.name, definition)
          return () => {
            if (this.definitions.get(definition.name) === definition) this.definitions.delete(definition.name)
          }
        },
      },
      sessionQuery: {
        readSession: (id) => this.readSession(id),
        observeSession: (id, options) => this.observeSession(id, options),
      },
      sessionController: {
        fork: (request) => this.fork(request),
      },
      skills: {
        register: (skill) => {
          this.registeredSkills.push(skill)
          return () => {
            this.unregisteredSkills.push(skill.name)
          }
        },
      },
      on: (event, handler) => {
        if (!this.handlers.has(event)) this.handlers.set(event, [])
        this.handlers.get(event).push(handler)
        return () => {
          const list = this.handlers.get(event) ?? []
          const index = list.indexOf(handler)
          if (index >= 0) list.splice(index, 1)
        }
      },
      effect: (callback) => {
        const cleanup = callback()
        if (typeof cleanup === 'function') this.effects.push(cleanup)
        return cleanup
      },
    }
    const result = await apply(this.ctx, { dataDir: this.dataDir, ...this.config })
    if (result !== undefined) throw new Error(`apply() must resolve to undefined, got ${typeof result}`)
    this.runtime = runtimeOf(this.ctx)
    if (!this.runtime) throw new Error('runtimeOf(ctx) returned no runtime after apply()')
    return this
  }

  createSession(id, { cwd = this.workspace, header = {} } = {}) {
    const session = {
      id,
      header: { id, cwd, origin: 'interactive', ...header },
      events: [],
      inheritedEventCount: 0,
      live: null,
    }
    session.live = makeLiveSession(session)
    this.sessions.set(id, session)
    return session
  }

  session(id) {
    const session = this.sessions.get(id)
    if (!session) throw new Error(`missing fake session ${id}`)
    return session
  }

  async readSession(id) {
    const session = this.sessions.get(id)
    if (!session) {
      const error = new Error(`session not found: ${id}`)
      error.code = 'SESSION_NOT_FOUND'
      throw error
    }
    return {
      session: clone(session.header),
      inheritedEventCount: session.inheritedEventCount,
      events: clone(session.events),
    }
  }

  async observeSession(id) {
    const session = this.sessions.get(id)
    if (!session) {
      const error = new Error(`session not found: ${id}`)
      error.code = 'SESSION_NOT_FOUND'
      throw error
    }
    return {
      header: clone(session.header),
      inheritedEventCount: session.inheritedEventCount,
      events: clone(session.events),
      cursor: session.events.length > 0 ? session.events.at(-1).seq : -1,
      [Symbol.dispose]() {},
    }
  }

  async fork({ sessionId, atSeq }) {
    const parent = this.session(sessionId)
    if (!Number.isInteger(atSeq) || atSeq < 0) throw new Error('fake fork requires a non-negative atSeq')
    const prefix = parent.events.filter((event) => event.seq <= atSeq).map(clone)
    if (prefix.length === 0 || prefix.at(-1).seq !== atSeq) throw new Error('fake fork could not materialize the prefix')
    const childId = `child-${this.nextChild++}`
    const child = {
      id: childId,
      header: { ...clone(parent.header), id: childId, isSeeded: true },
      events: [
        ...prefix,
        {
          seq: atSeq + 1,
          time: Date.now(),
          type: 'session/end-seed',
          data: { fromSessionId: sessionId, atSeq },
        },
      ],
      inheritedEventCount: prefix.length,
      live: null,
    }
    child.live = makeLiveSession(child)
    this.sessions.set(childId, child)
    return { sessionId: childId }
  }

  async emit(event, ...args) {
    for (const handler of this.handlers.get(event) ?? []) {
      await handler(...args)
    }
  }

  async appendEvent(sessionId, { type, data = {}, time = Date.now() }) {
    const session = this.session(sessionId)
    const seq = session.events.length > 0 ? session.events.at(-1).seq + 1 : 0
    const event = { seq, time, type, data }
    session.events.push(event)
    session.live.seq = seq
    await this.emit('session/event', session.live, event)
    return event
  }

  async appendUser(sessionId, text) {
    return this.appendEvent(sessionId, {
      type: 'user/message',
      data: { content: [{ type: 'text', text }] },
    })
  }

  async appendAssistant(sessionId, text) {
    return this.appendEvent(sessionId, {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
    })
  }

  async settle() {
    await this.runtime.snapshotter.flushAll()
  }

  async runMutatingTool(sessionId, { name = 'write', callId = `call-${++this.callCounter}`, mutate = null } = {}) {
    const session = this.session(sessionId)
    const live = session.live
    await this.appendEvent(sessionId, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId, name, arguments: '{}' },
    })
    const exec = {
      name,
      callId,
      rootCallId: callId,
      token: Symbol(`token-${callId}`),
      arguments: {},
      agent: { session: live },
      parent: undefined,
      signal: undefined,
      deferContext() {},
      concludeTurn() {},
    }
    let decision = { kind: 'allow' }
    for (const handler of this.handlers.get('tools/pre-execute') ?? []) {
      const value = await handler(exec, async () => ({ kind: 'allow' }))
      if (value && value.kind !== 'allow') {
        decision = value
        break
      }
    }
    let executed = false
    if (decision.kind === 'allow') {
      if (mutate) await mutate(this.workspace)
      executed = true
    }
    for (const handler of this.handlers.get('tools/post-execute') ?? []) {
      await handler(exec, { kind: decision.kind === 'allow' ? 'allow' : 'post-result' }, async () => ({ kind: 'allow' }))
    }
    const denied = decision.kind !== 'allow'
    await this.appendEvent(sessionId, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        callId,
        message: {
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: denied ? `denied: ${decision.reason ?? decision.kind}` : 'ok' }],
          isError: denied,
        },
        ...(denied ? { error: { code: decision.info?.code ?? 'DENIED', message: decision.reason ?? decision.kind } } : {}),
      },
    })
    return { callId, executed, denied, decision, callSeq: session.events.at(-2).seq, resultSeq: session.events.at(-1).seq }
  }

  async callTool(toolName, args, sessionId) {
    const definition = this.definitions.get(toolName)
    if (!definition) throw new Error(`tool not registered: ${toolName}`)
    const session = this.session(sessionId)
    const exec = {
      name: toolName,
      callId: `direct-${++this.directCallCounter}`,
      token: Symbol('direct'),
      arguments: args,
      agent: { session: session.live },
      parent: undefined,
      signal: undefined,
      deferContext() {},
      concludeTurn: () => {
        this.concludedTurns += 1
      },
    }
    return definition.execute(args, exec)
  }

  async writeFile(relativePath, content) {
    const absolute = path.join(this.workspace, relativePath)
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    await fs.writeFile(absolute, content)
    return absolute
  }

  async readFile(relativePath) {
    return fs.readFile(path.join(this.workspace, relativePath), 'utf8')
  }

  async close() {
    const effects = this.effects.splice(0).reverse()
    for (const cleanup of effects) {
      try {
        await cleanup()
      } catch {
        // best effort
      }
    }
    await fs.rm(this.root, { recursive: true, force: true }).catch(() => {})
  }
}

export async function createHarness({ config = {}, files = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-context-rewind-'))
  const workspace = path.join(root, 'workspace')
  const dataDir = path.join(root, 'data')
  await fs.mkdir(workspace, { recursive: true })
  const host = new FakeHost({ root, workspace, dataDir, config })
  for (const [relativePath, content] of Object.entries(files)) {
    await host.writeFile(relativePath, content)
  }
  await host.start()
  return host
}

export { TOOL_NAMES }
