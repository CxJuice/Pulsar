import { mountEditor } from './helpers/editor-harness.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { prepareSuggestions, suggestionBadge } from '../app/utils/suggestionMatch.ts'

const row = (id, original) => ({ id, key: 'K' + id, project: 1, fileId: 2, stage: 0, original, translation: '' })
const candidate = (id, original) => ({ ...row(id, original), translation: '参考', matching: 1, localMatching: 1, contains: 1 })

test('only identical unmodified sources get a 100% badge, regardless of upstream fields', () => {
  for (const [a, b] of [
    ['Delphi RS-10', 'RS'], ['Open door', 'Open Door'], ['A B', 'A  B'], ['x', 'x '],
    ['a\\nb', 'a\nb'], ['a\r\nb', 'a\nb'], ['é', 'e\u0301'], ['{a}', '{b}'], ['🚀', '🚁'],
    ['x'.repeat(3000) + '1', 'x'.repeat(3000) + '2'],
  ]) {
    const wrong = candidate(1, b)
    const exact = { ...candidate(2, a), matching: 0, localMatching: 0 }
    const [first, second] = prepareSuggestions([wrong, exact], a)
    assert.equal(first.id, 2)
    assert.equal(suggestionBadge(first, a), '100%')
    assert.ok(second.matching < 1)
    assert.equal(second.matching, second.localMatching)
    assert.notEqual(suggestionBadge(second, a), '100%')
    assert.equal(suggestionBadge(wrong, a), '—')
  }
  assert.equal(suggestionBadge(prepareSuggestions([candidate(1, 'aXXXX')], 'abcde')[0], 'abcde'), '20%')
  assert.equal(suggestionBadge(candidate(1, ''), ''), '—')
  assert.equal(suggestionBadge(candidate(1, 'X'), undefined), '—')
  assert.deepEqual(prepareSuggestions([candidate(1, null), candidate(2, '')], ''), [])
})

for (const order of ['detail first', 'suggestions first', 'prefetched']) {
  test('same-ID source replacement invalidates the old score: ' + order, async t => {
    const detail = Promise.withResolvers(), old = Promise.withResolvers()
    const listRow = row(1, 'Open door'), updated = row(1, 'Close door')
    const candidates = [candidate(2, 'Open door'), candidate(3, 'door')]
    let requests = 0
    const scKit = { async request(action) {
      if (action === 'string') return { ok: true, data: await detail.promise }
      if (action === 'suggestions') return { ok: true, data: ++requests === 1 ? await old.promise : candidates }
      if (action === 'strings') return { ok: true, data: { results: [], rowCount: 0, pageCount: 1 } }
      if (action === 'terms') return { ok: true, data: [] }
      throw Error('Unexpected request ' + action)
    } }
    const { editor } = mountEditor(t, scKit)
    editor.connected = true
    editor.initializing = false
    editor.sessionInfo = { authenticated: true, user: { id: 1 } }
    editor.items = [listRow]
    if (order === 'prefetched') {
      old.resolve(candidates)
      await editor.suggestionsFor(listRow)
    }
    await editor.select(listRow)
    await tick()
    if (order !== 'detail first') {
      old.resolve(candidates)
      await editor.loadSuggestions()
      assert.equal(editor.suggestions[0].localMatching, 1)
    }
    detail.resolve(updated)
    await tick()
    old.resolve(candidates)
    await editor.loadSuggestions()
    await tick()
    assert.equal(editor.selected.original, 'Close door')
    assert.equal(editor.suggestions[0].localMatching, 0.5)
    assert.equal(suggestionBadge(editor.suggestions[0], editor.selected.original), '50%')
    const selection = await editor.suggestionsFor(editor.selected, 'door')
    assert.equal(selection[0].original, 'door')
    assert.equal(selection[0].localMatching, 1)
    assert.equal(editor.suggestions[0].localMatching, 0.5)
    assert.equal(requests, 2)
  })
}
