import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import ts from 'typescript'
import * as vue from 'vue'
import { prepareSuggestions, suggestionBadge } from '../app/utils/suggestionMatch.ts'
import { ListRequestCoordinator } from '../app/utils/listRequestCoordinator.ts'
import { toParaTranzText } from '../app/utils/translationText.ts'

const row = (id, original) => ({ id, project: 1, fileId: 2, stage: 0, original, translation: '' })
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

// Exercise the real composable with Vue's synchronous watches. Only replace
// Nuxt lifecycle hooks, the desktop bridge and the worker transport.
function compile(file) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    .replace(/^import .+$/gm, '').replace(/^export /gm, '').replaceAll('import.meta.client', 'false')
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
}
const dependencies = {
  ref: vue.ref, shallowRef: vue.shallowRef, watch: vue.watch, computed: vue.computed, reactive: vue.reactive,
  onMounted() {}, onBeforeUnmount() {}, usePresence: () => ({}), ListRequestCoordinator, toParaTranzText,
  matchSuggestions: async (rows, current) => prepareSuggestions(rows, current),
}
const makeEditor = Function(...Object.keys(dependencies), 'window',
  compile('../app/utils/entryAuxCache.ts') + compile('../app/composables/useEditor.ts') + '\nreturn useEditor()')

for (const order of ['detail first', 'suggestions first', 'prefetched']) {
  test('same-ID source replacement invalidates the old score: ' + order, async t => {
    const scope = vue.effectScope()
    t.after(() => scope.stop())
    const detail = Promise.withResolvers(), old = Promise.withResolvers()
    const listRow = row(1, 'Open door'), updated = row(1, 'Close door')
    const candidates = [candidate(2, 'Open door'), candidate(3, 'door')]
    let requests = 0
    const scKit = { async request(action) {
      if (action === 'string') return { ok: true, data: await detail.promise }
      if (action === 'suggestions') return { ok: true, data: ++requests === 1 ? await old.promise : candidates }
      if (action === 'strings') return { ok: true, data: { results: [], pageCount: 1 } }
      if (action === 'terms') return { ok: true, data: [] }
      throw Error('Unexpected request ' + action)
    } }
    const editor = scope.run(() => vue.reactive(makeEditor(...Object.values(dependencies), { scKit })))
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
