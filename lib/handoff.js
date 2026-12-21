import { promises as fs } from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, errorMessage, newId, sha256Text, verifySealedObject, sealObject } from './util.js'

const MAX_ID_LENGTH = 512
const ROUTE_PREFIX = '/api/context-rewind'
/** Pending switch prompts expire so an old branch cannot surprise a user later. */
export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function readJsonBody(request) {
  let text
  try {
    text = await request.text()
  } catch {
    return { error: 'request body could not be read' }
  }
  if (text.trim() === '') return { body: {} }
  try {
    const body = JSON.parse(text)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'request body must be a JSON object' }
    return { body }
  } catch {
    return { error: 'request body is not valid JSON' }
  }
}

function validId(value, max = MAX_ID_LENGTH) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/**
 * One pending "switch to the new branch" card per source session. Handoffs are
 * keyed by a hash of the session id, so ids from the browser never become path
 * segments. A handoff carries only session/plan identifiers — no user content.
 */
export class HandoffStore {
  constructor(dataDir) {
    this.dir = path.join(path.resolve(dataDir), 'handoffs')
  }

  fileFor(sourceSessionId) {
    const key = sha256Text(String(sourceSessionId)).slice(0, 40)
    return path.join(this.dir, `${key}.json`)
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true })
  }

  async get(sourceSessionId, now = Date.now()) {
    if (typeof sourceSessionId !== 'string' || sourceSessionId.length === 0 || sourceSessionId.length > MAX_ID_LENGTH) return null
    try {
      const raw = JSON.parse(await fs.readFile(this.fileFor(sourceSessionId), 'utf8'))
      if (!verifySealedObject(raw)) return null
      if (raw.sourceSessionId !== sourceSessionId) return null
      if (typeof raw.childSessionId !== 'string' || raw.childSessionId.length === 0) return null
      if (!Number.isFinite(raw.createdAt) || now - raw.createdAt > HANDOFF_TTL_MS) {
        await fs.rm(this.fileFor(sourceSessionId), { force: true }).catch(() => {})
        return null
      }
      return raw
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
      return null
    }
  }

  /** Publish (or refresh) the handoff for a successfully created branch. */
  async set({ sourceSessionId, childSessionId, planId = null, mode = 'auto' }) {
    if (typeof sourceSessionId !== 'string' || sourceSessionId.length === 0) throw new Error('context-rewind: a source session id is required for a handoff')
    if (typeof childSessionId !== 'string' || childSessionId.length === 0) throw new Error('context-rewind: a child session id is required for a handoff')
    await this.init()
    const existing = await this.get(sourceSessionId)
    const now = Date.now()
    const sameTarget = existing?.childSessionId === childSessionId && (existing.planId ?? null) === (planId ?? null)
    const record = {
      schemaVersion: 1,
      id: sameTarget ? existing.id : newId('handoff'),
      sourceSessionId,
      childSessionId,
      planId: planId ?? null,
      mode: mode === 'manual' ? 'manual' : 'auto',
      createdAt: sameTarget ? existing.createdAt : now,
      updatedAt: now,
    }
    await atomicWriteJson(this.fileFor(sourceSessionId), sealObject(record))
    return record
  }

  /**
   * Remove a pending handoff after the client switched (or explicitly dismissed).
   * A client must not treat an id mismatch as permission to discard a newer prompt.
   */
  async ack(sourceSessionId, id = null) {
    const existing = await this.get(sourceSessionId)
    if (!existing) return { acked: false, reason: 'missing' }
    if (id !== null && existing.id !== id) return { acked: false, reason: 'mismatch' }
    try {
      await fs.rm(this.fileFor(sourceSessionId), { force: true })
    } catch {
      return { acked: false, reason: 'failed' }
    }
    return { acked: true }
  }
}

/**
 * Register the browser bridge used by the composer card. Routes expose only
 * session/plan identifiers; they never switch sessions server-side.
 * @param connection - host connection service with `fetch.register`.
 * @param handoffs - the HandoffStore used by the host plugin.
 * @param logger - optional logger.
 * @returns a disposer for every registered route.
 */
export function registerHandoffRoutes(connection, handoffs, logger = null) {
  if (typeof connection?.fetch?.register !== 'function') return () => {}
  const logWarn = (message, error) => {
    try {
      logger?.warn?.(`[context-rewind] ${message}: ${errorMessage(error)}`)
    } catch {
      // logging must never break route cleanup
    }
  }
  const dispose = []
  const register = (route) => {
    const remove = connection.fetch.register({
      ...route,
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          return await route.fetch(request)
        } catch (error) {
          logWarn(`${route.path} failed`, error)
          return jsonResponse({ error: 'handoff request failed', code: 'internal' }, 500)
        }
      },
    })
    if (typeof remove === 'function') dispose.push(remove)
  }

  register({
    path: `${ROUTE_PREFIX}/handoff`,
    methods: ['GET'],
    fetch: async (request) => {
      const url = new URL(request.url, 'http://localhost')
      const sessionId = url.searchParams.get('sessionId')
      if (!validId(sessionId)) return jsonResponse({ error: 'sessionId is required', code: 'bad-request' }, 400)
      const handoff = await handoffs.get(sessionId)
      return jsonResponse({
        handoff: handoff ? {
          id: handoff.id,
          sourceSessionId: handoff.sourceSessionId,
          childSessionId: handoff.childSessionId,
          planId: handoff.planId ?? null,
          mode: handoff.mode ?? 'auto',
          createdAt: handoff.createdAt ?? null,
        } : null,
      })
    },
  })
  register({
    path: `${ROUTE_PREFIX}/handoff/ack`,
    methods: ['POST'],
    fetch: async (request) => {
      const parsed = await readJsonBody(request)
      if (parsed.error) return jsonResponse({ error: parsed.error, code: 'bad-request' }, 400)
      const { sessionId, id = null } = parsed.body
      if (!validId(sessionId)) return jsonResponse({ error: 'sessionId is required', code: 'bad-request' }, 400)
      if (id !== null && !validId(id, 256)) return jsonResponse({ error: 'id must be a handoff id', code: 'bad-request' }, 400)
      const result = await handoffs.ack(sessionId, id)
      if (result.acked) return jsonResponse({ ok: true, acked: true })
      if (result.reason === 'missing') return jsonResponse({ ok: true, acked: false, reason: 'missing' })
      if (result.reason === 'mismatch') {
        return jsonResponse({ error: 'a newer handoff is pending for this session', code: 'handoff-mismatch' }, 409)
      }
      return jsonResponse({ error: 'handoff could not be acknowledged', code: 'ack-failed' }, 500)
    },
  })
  return () => {
    for (const remove of dispose) {
      try {
        remove()
      } catch {
        // disposal is best effort
      }
    }
  }
}
