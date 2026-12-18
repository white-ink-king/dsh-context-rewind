import test from 'node:test'
import assert from 'node:assert/strict'
import { searchEvents, validateRegexPattern } from '../lib/session-analysis.js'

function messageEvent(seq, text) {
  return {
    seq,
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  }
}

test('regex search validates unsafe patterns before running', () => {
  assert.equal(validateRegexPattern('(a+)+').code, 'UNSAFE_REGEX')
  assert.equal(validateRegexPattern('((ab)*)+').code, 'UNSAFE_REGEX')
  assert.equal(validateRegexPattern('(a)\\1').code, 'UNSAFE_REGEX')
  assert.equal(validateRegexPattern('(?<x>a)\\k<x>').code, 'UNSAFE_REGEX')
  assert.equal(validateRegexPattern('a{100000}').code, 'UNSAFE_REGEX')
  assert.equal(validateRegexPattern('[').code, 'INVALID_REGEX')
  assert.equal(validateRegexPattern('(foo|bar)+').ok, true)
  assert.equal(validateRegexPattern('(?<name>ab)c').ok, true)
  assert.equal(validateRegexPattern('(?<=ab)c').ok, true)
  assert.equal(validateRegexPattern('[a+*?]+').ok, true)
})

test('regex search still finds matches, including zero-length matches', () => {
  const events = [messageEvent(1, 'alpha decision'), messageEvent(2, 'beta'), messageEvent(3, 'another decision')]
  const found = searchEvents(events, { query: 'de[a-z]+', regex: true, maxResults: 10 })
  assert.equal(found.error, undefined)
  assert.equal(found.totalMatches, 2)
  assert.equal(found.returned, 2)
  assert.ok(found.matches[0].snippets[0].includes('decision'))

  const zero = searchEvents(events, { query: '^|$', regex: true, maxResults: 10 })
  assert.equal(zero.error, undefined)
})

test('catastrophic but non-nested regex is stopped by the hard time budget', () => {
  const events = [messageEvent(1, `${'a'.repeat(35)}X`)]
  const started = Date.now()
  const result = searchEvents(events, { query: '(a|aa)+$', regex: true, timeBudgetMs: 80 })
  const elapsed = Date.now() - started
  assert.equal(result.error, 'SEARCH_BUDGET_EXCEEDED')
  assert.ok(elapsed < 2000, `search should stop quickly, took ${elapsed}ms`)
})

test('search honors an already-aborted signal in both modes', () => {
  const events = [messageEvent(1, 'needle')]
  const controller = new AbortController()
  controller.abort()
  const aborted = searchEvents(events, { query: 'needle', signal: controller.signal })
  assert.equal(aborted.error, 'SEARCH_ABORTED')
  const abortedRegex = searchEvents(events, { query: 'needle', regex: true, signal: controller.signal })
  assert.equal(abortedRegex.error, 'SEARCH_ABORTED')
})
