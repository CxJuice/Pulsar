// Local synthetic workload. Compare medians on the same machine, without
// timing assertions that would make CI depend on host speed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
import { nextTick } from 'vue'
import { row, workspace } from '../tests/helpers/editor-harness.mjs'

const loader = createJiti(import.meta.url, { alias: { '~': fileURLToPath(new URL('../app', import.meta.url)) }, fsCache: false })
const { matchLocalUnresolvedTerms } = await loader.import('../app/utils/localUnresolvedTerms.ts')
const { createTranslationHighlighter, highlightTerms } = await loader.import('../app/utils/termHighlights.ts')

function report(t, label, samples) {
  samples.sort((a, b) => a - b)
  const ms = fraction => samples[Math.floor(fraction * samples.length)].toFixed(3)
  t.diagnostic(`${label}  n=${samples.length}  median=${ms(0.5)}ms  p90=${ms(0.9)}ms`)
}

test('editor request counts and global ordering', { timeout: 30_000 }, async t => {
  const rows = Array.from({ length: 4800 }, (_, i) => row(i + 1, { original: '原'.repeat((i * 23) % 300 + 1) }))
  const { editor, db } = await workspace(t, { rows })
  const reads = () => db.calls.filter(c => c.action === 'strings' && c.body.stage !== 2).length
  editor.input('当前编辑内容')
  for (let i = 0; i < 5; i++) await editor.flushDraft(true)
  const writes = db.calls.filter(c => c.action === 'draft').length
  const before = reads()
  assert.ok(await editor.openString(1, 25))
  t.diagnostic(`Five flushes wrote ${writes} draft(s). Locating the row read ${reads() - before} page(s).`)
  assert.equal(writes, 1)
  assert.equal(reads() - before, 1)

  const samples = []
  for (let i = 0; i < 6; i++) {
    const { editor } = await workspace(t, { rows, beforeList: () => delay(35) })
    const start = performance.now()
    editor.sort = 'length'
    await nextTick()
    while (editor.listBusy) await delay(1)
    if (i) samples.push(performance.now() - start)
    assert.equal(editor.error, '')
    assert.equal(editor.rowCount, rows.length)
    assert.equal(editor.items[0].original.length, 300)
  }
  report(t, 'Sort 4,800 rows with 35ms per page', samples)
})

test('term recognition and live highlighting', t => {
  const entries = Array.from({ length: 2400 }, (_, i) => ({ source: 'station ' + i, id: i + 1 }))
  const terms = entries.map(({ source, id }) => ({ term: source, translation: '空间站 ' + (id - 1), id }))
  const source = 'Station 8, Station 2047.\n ~value(1.0) <EM>Open station 899</EM> <button>station 25</button> %s'
  const text = '空间站 8 和空间站 999\n ~value(1.0) <EM>空间站 12</EM> <button>空间站 25</button> %s '.repeat(3)
  const highlight = createTranslationHighlighter(terms.slice(0, 24))
  const run = (label, count, expected, operation) => {
    const samples = []
    for (let i = 0; i < count + 2; i++) {
      const start = performance.now()
      const matches = operation(i)
      if (i >= 2) samples.push(performance.now() - start)
      assert.equal(matches, expected)
    }
    report(t, label, samples)
  }
  run('Match 2,400 community entries', 10, 4, () => matchLocalUnresolvedTerms(source, entries).length)
  run('Highlight with 2,400 terms', 16, 4, () => highlightTerms(source, terms).filter(part => part.terms).length)
  run('Edit with 24 active terms', 75, 6, i => highlight(text + i).filter(part => part.terms).length)
  run('Highlight 2,700 repetitions', 15, 2700, () => highlightTerms('space '.repeat(2700), [{ id: 4, term: 'space' }]).filter(part => part.terms).length)
})
