import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createJiti } from 'jiti'
import { fileURLToPath } from 'node:url'

const jiti = createJiti(import.meta.url, { alias: { '~': fileURLToPath(new URL('../app', import.meta.url)) }, fsCache: false })
const { qualityIssues } = await jiti.import('../app/utils/quality.ts')
const { qualityStatus, resolveQualityLocation, visibleQualityWhitespace } = await jiti.import('../app/utils/qualityPresentation.ts')
const { compileTermExemptionRules } = await jiti.import('../app/utils/termHighlights.ts')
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
