import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createJiti } from 'jiti'
import { fileURLToPath } from 'node:url'

const jiti = createJiti(import.meta.url, { alias: { '~': fileURLToPath(new URL('../app', import.meta.url)) }, fsCache: false })
const { qualityIssues } = await jiti.import('../app/utils/quality.ts')
const { qualityStatus, resolveQualityLocation, visibleQualityWhitespace } = await jiti.import('../app/utils/qualityPresentation.ts')
const { compileTermExemptionRules, createTermHighlighter, createTranslationHighlighter, replaceSourceTerms } = await jiti.import('../app/utils/termHighlights.ts')
const { isCommunityProject, matchLocalUnresolvedTerms } = await jiti.import('../app/utils/localUnresolvedTerms.ts')
const find = (original, translation, type, terms = [], patterns) => qualityIssues(original, translation, '', terms, patterns).find(issue => issue.type === type)

test('leading spaces are checked per logical line, include Unicode spaces, and preserve source indentation', () => {
  for (const delimiter of ['\\n', '\n', '\r\n', '\r\\n']) {
    for (const space of [' ', '\u00a0', '\u3000']) {
      const issue = find(`First${delimiter}Second`, `第一行${delimiter}${space}第二行`, 'leading_space_after_newline')
      assert.deepEqual(issue.target, ['2'])
      assert.equal(issue.locations.target[0].text, space)
      assert.equal(issue.locations.target[0].line, 2)
      assert.equal(find(`First${delimiter} Second`, `第一行${delimiter}${space}第二行`, 'leading_space_after_newline'), undefined)
    }
  }
})

test('nonempty whitespace-only translations report issues instead of looking clean', () => {
  assert.ok(find('First\\nSecond', '\\n ', 'whitespace_only'))
  assert.ok(find('First\\nSecond', '\\n ', 'leading_space_after_newline'))
  assert.deepEqual(qualityIssues('First', ''), [])
})

test('boundary whitespace is representation-independent and allows unchanged source formatting', () => {
  assert.equal(find(' A ', ' 甲 ', 'whitespace'), undefined)
  for (const source of ['A\\n', 'A\n', 'A\r\n']) {
    for (const target of ['甲\\n', '甲\n', '甲\r\n']) assert.equal(find(source, target, 'whitespace'), undefined)
  }
  const issue = find('A', ' 甲 ', 'whitespace')
  assert.equal(issue.locations.target.length, 2)
  assert.equal(issue.locations.target[0].label, '开头空白 × 1')
  assert.equal(issue.locations.target[1].label, '结尾空白 × 1')
})

test('term QA uses the same complete slash translations and custom exemptions as the glossary', () => {
  const term = { id: 1, term: 'm/s', translation: '米/秒' }
  assert.ok(find('m/s', '米', 'term_usage', [term]))
  assert.equal(find('m/s', '米/秒', 'term_usage', [term]), undefined)
  const custom = { id: 2, term: 'up/down', translation: '上/下' }
  const { patterns } = compileTermExemptionRules(['up/down'])
  assert.ok(find('up/down', '上', 'term_usage', [custom], patterns))
  assert.equal(find('up/down', '上/下', 'term_usage', [custom], patterns), undefined)
  assert.equal(find('cat', '喵', 'term_usage', [{id:3,term:'cat',translation:'猫/喵'}]), undefined)
})

test('numeric checks compare scientific notation as exact values rather than a bag of digits', () => {
  assert.ok(find('1e3', '3e1', 'number'))
  for (const [source, target] of [['1e3', '1000'], ['1.5e-3', '0.0015'], ['- 5', '-5'], ['1.20e2', '120'], ['1e-2%', '0.01%'], ['9007199254740993', '9007199254740993']]) {
    assert.equal(find(source, target, 'number'), undefined, `${source} / ${target}`)
    assert.equal(find(source, target, 'percentage'), undefined, `${source} / ${target}`)
  }
  assert.ok(find('- 5', '5', 'number'))
  assert.ok(find('9007199254740993', '9007199254740992', 'number'))
  assert.ok(find('1e100000000', '2e100000000', 'number'))
})

test('URLs report additions and changes while excluding sentence punctuation', () => {
  assert.ok(find('Hello', '你好 https://example.com', 'url'))
  assert.ok(find('https://example.com', 'https://other.example', 'url'))
  for (const [source, target] of [
    ['Visit https://example.com now.', '访问 https://example.com。'],
    ['https://example.com/path(test)', '参考（https://example.com/path(test)）。'],
    ['https://example.com/a?b=1', '“https://example.com/a?b=1”'],
  ]) assert.equal(find(source, target, 'url'), undefined, `${source} / ${target}`)
})

test('tag order errors do not hide extra unrelated tags', () => {
  const issues = qualityIssues('<b>X</b>', '</b>甲<b><img src="extra">')
  assert.ok(issues.some(issue => issue.type === 'tag_structure'))
  assert.ok(issues.find(issue => issue.type === 'extra').target.includes('<img src="extra">'))
  assert.ok(find('<b>X</b>', '<b>甲', 'missing'))
})

test('missing and extra generic tokens retain occurrence counts and usable locations', () => {
  const missing = find('A {name} B {name} C {name}', '甲 {name}', 'missing')
  assert.deepEqual(missing.source, ['{name}', '{name}'])
  assert.deepEqual(missing.tokens, ['{name}'])
  assert.equal(missing.locations.source.length, 2)
  const extra = find('A', '甲 {name} {name}', 'extra')
  assert.equal(extra.target.length, 2)
  assert.equal(extra.locations.target.length, 2)
})

test('locations select the same logical character with displayed or escaped line breaks', () => {
  const location = find('A\\n2', '甲\\n3', 'number').locations.target[0]
  for (const displayed of ['甲\\n3', '甲\n3', '甲\r\n3', '甲\r\\n3']) {
    const selected = resolveQualityLocation(location, displayed)
    assert.ok(selected)
    assert.equal(displayed.slice(selected.start, selected.end), '3')
  }
  assert.equal(resolveQualityLocation(location, '甲\\n4'), null)
  const whitespace = find('A', '甲\\n', 'whitespace').locations.target[0]
  const selected = resolveQualityLocation(whitespace, '甲\\n')
  assert.equal(selected.text, '\\n')
})

test('shared QA status distinguishes pending, unavailable, empty, warning and completed checks', () => {
  const base = {text:'甲',connected:true,termsBusy:false,termsError:''}
  assert.equal(qualityStatus([], base).state, 'passed')
  assert.equal(qualityStatus([], {...base,text:''}).state, 'empty')
  assert.equal(qualityStatus([], {...base,termsBusy:true}).state, 'checking')
  assert.equal(qualityStatus([], {...base,termsError:'timeout'}).state, 'unavailable')
  assert.equal(qualityStatus([], {...base,connected:false}).attention, true)
  assert.equal(qualityStatus(qualityIssues('1','2'),base).state, 'warning')
  assert.equal(find('A','甲 https://example.com','url').severity, 'advisory')
  assert.equal(find('1','2','number').severity, 'warning')
})

test('whitespace markers are visible without changing the selected source text', () => {
  assert.equal(visibleQualityWhitespace(' \t\n\u00a0\u3000'), '␠⇥↵⍽□')
})

test('reusable term matching preserves longest phrases, case, variants, and Unicode boundaries', () => {
  const terms = [
    { id: 1, term: 'Silver', translation: '银色' },
    { id: 2, term: 'Silver Strike', translation: '银色打击', variants: ['Strike-2'] },
    { id: 3, term: 'Strike', translation: '打击' },
    { id: 4, term: 'RaD', caseSensitive: true, translation: '雷' },
    { id: 5, term: 'A+B', translation: '相加' },
    { id: 6, term: 'Silver Strike', translation: '银击' },
    { id: 7, term: 'Σ', translation: '西格玛' },
  ]
  const highlight = createTermHighlighter(terms)
  const text = 'Silver Strike Strike-2 XSilver Silver_ rad RaD A+B ΟΣ 🔑Silver中文'
  const matches = () => highlight(text).filter(part => part.terms).map(part => [part.text, part.terms.map(term => term.id)])
  const expected = [['Silver Strike', [2, 6]], ['Strike-2', [2]], ['RaD', [4]], ['A+B', [5]], ['Σ', [7]], ['Silver', [1]]]
  assert.deepEqual(matches(), expected)
  assert.deepEqual(highlight('no matches'), [{ text: 'no matches' }])
  assert.deepEqual(matches(), expected)
  assert.equal(highlight(text).map(part => part.text).join(''), text)
})

test('translation highlights and replacement honor source and custom slash exemptions', () => {
  const terms = [
    { id: 1, term: 'km/s', translation: '千米/秒' },
    { id: 2, term: 'Alpha/Beta', translation: '甲/乙' },
    { id: 3, term: 'Choice', translation: '候选一／候选二' },
  ]
  const patterns = compileTermExemptionRules(['km/s', 'Alpha/Beta']).patterns
  assert.equal(replaceSourceTerms('km/s Alpha/Beta Choice ~test(Choice) {Choice} <Choice>', terms, patterns).text,
    '千米/秒 甲/乙 候选一 ~test(Choice) {Choice} <Choice>')
  const highlight = createTranslationHighlighter(terms, patterns)
  const visible = text => highlight(text).filter(part => part.terms).map(part => part.text)
  assert.deepEqual(visible('甲 乙 甲/乙 <Tag name="候选一"> ~test(候选二) 候选一'), ['甲/乙', '候选一'])
  assert.deepEqual(visible('千米/秒 千米 候选二'), ['千米/秒', '候选二'])
})

test('community candidates are scoped to the configured project and ignore protected text', () => {
  for (const id of [834, 18340, 83401]) assert.equal(isCommunityProject(id), false)
  assert.equal(isCommunityProject(8340), true)
  const entries = ['Station', 'Station Dock', 'Hidden', 'Secret', 'Hub', 'Unseen'].map((source, id) => ({ id, source }))
  const source = 'Station Dock <Hidden> ~note(Secret) {Hidden} {{Unseen}}\\nHUB StationDock'
  assert.deepEqual(matchLocalUnresolvedTerms(source, entries).map(entry => entry.source), ['Station Dock', 'Hub'])
})

test('long repeated source terms produce every occurrence without overlap or dropped text', () => {
  const highlight = createTermHighlighter([{ id: 1, term: '空间', translation: 'Space' }, { id: 2, term: '空间站', translation: 'Station' }])
  const text = '空间站'.repeat(3000)
  const parts = highlight(text)
  assert.equal(parts.length, 3000)
  assert.ok(parts.every(part => part.terms[0].id === 2 && part.text === '空间站'))
  assert.equal(parts.map(part => part.text).join(''), text)
})
