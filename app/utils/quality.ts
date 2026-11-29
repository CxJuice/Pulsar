// Ports of SCCL/scripts/{merge_and_check,format_consistency_advisory}.py.
// Game newline escapes are decoded for segment parsing, as in this editor.
import { tokens } from './text'
import type { Term } from '~/types/editor'
import { countLineBreaks, toEditorText, toParaTranzText } from './translationText'
import { termTranslationAlternatives } from './termHighlights'

export interface QualityIssue {
  type: string; message: string; rule: 'SCCL' | 'SCCL 格式提示' | '编辑器'
  severity: 'warning' | 'advisory'
  source: string[]; target: string[]; tokens: string[]; insertable: boolean
  locations?: { source: QualityLocation[]; target: QualityLocation[] }
}
export interface QualityLocation {
  start: number; end: number; line: number; before: string; text: string; after: string; label?: string
}
const ignoredKey = 'item_NameFood_bar_snaggle_01_pepper_a'
const equalBag = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
// SCCL advisory uses Decimal(abs(value)); string normalization avoids float loss.
function canonicalNumber(value: string) {
  const clean = value.normalize('NFKC').replace(/\s/g, '').replace(/%$/, '').replace(/^[+-]+/, '')
  const [coefficient = '0', exponent = '0'] = clean.toLowerCase().split('e')
  let [integer = '0', fraction = ''] = coefficient.split('.')
  if (exponent !== '0') {
    const shift = BigInt(exponent), digits = integer + fraction
    if (shift > 10_000n || shift < -10_000n) {
      const significant = digits.replace(/^0+/, '').replace(/0+$/, '')
      return significant ? `${significant}e${shift - BigInt(fraction.length) + BigInt(digits.length - digits.replace(/0+$/, '').length)}` : '0'
    }
    const point = integer.length + Number(shift)
    integer = point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')
    fraction = point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point)
  }
  const whole = integer.replace(/^0+(?=\d)/, '') || '0', decimal = fraction.replace(/0+$/, '')
  return decimal ? `${whole}.${decimal}` : whole
}
const qualityText = (value: string) => toEditorText(toParaTranzText(value))
function normalized(value: string) {
  return toEditorText(value).normalize('NFKC').split('\n').map(line => line.replace(/[ \t\f\v]+/g, ' ').trimEnd()).join('\n').trim()
}
function tagSignature(raw: string) {
  const match = raw.match(/<\s*(\/)?\s*([A-Za-z][\w:-]*)/)
  return match ? `<${match[1] || ''}${match[2]!.toLowerCase()}>` : raw
}
const tagName = (tag: string) => tag.replace(/^<\/?|>$/g, '')
function tagSignatures(text: string) { return [...normalized(text).matchAll(/<\/?[A-Za-z][^>\n\r]*>/g)].map(match => tagSignature(match[0])) }
function balancedNames(text: string) {
  const open = new Map<string, number>(), close = new Map<string, number>()
  for (const tag of tagSignatures(text)) { const counts = tag.startsWith('</') ? close : open, name = tagName(tag); counts.set(name, (counts.get(name) || 0) + 1) }
  return new Set([...open].filter(([name, count]) => count === close.get(name)).map(([name]) => name))
}
function placeholderSignature(raw: string) {
  const value = normalized(raw), match = value.match(/~\s*([A-Za-z_]\w*)\s*[(（](.*)[)）]/s)
  return match ? `~${match[1]}(${match[2]!.replace(/\s/g, '')})` : value
}
function skeleton(value: string) {
  const text = normalized(value), balanced = balancedNames(text), slots: Array<[string, string]> = []
  const result = text.replace(/(~\s*[A-Za-z_]\w*\s*[(（][^\n\r]*?[)）])|(<\/?[A-Za-z][^>\n\r]*>)|(https?:\/\/[^\s<>]+)|([+-]?\s*\d+(?:\.\d+)?\s*[%％])|([+-]?\s*\d+(?:\.\d+)?)/gi,
    (raw, ph, tag, url, pct) => {
      if (ph) { slots.push(['placeholder', placeholderSignature(raw)]); return `<PH:${raw.match(/~\s*([A-Za-z_]\w*)/)![1]!.toLowerCase()}>` }
      if (tag) { const signature = tagSignature(raw); if (!balanced.has(tagName(signature))) return raw; slots.push(['tag', signature]); return `<TAG:${signature.slice(1, -1)}>` }
      const kind = url ? 'url' : pct ? 'percentage' : 'number'
      slots.push([kind, url ? normalized(raw) : canonicalNumber(raw)])
      return url ? '<URL>' : pct ? '<PERCENT>' : '<NUMBER>'
    })
  return { text: normalized(result), slots }
}
function issue(type: string, message: string, source: string[] = [], target: string[] = [], rule: QualityIssue['rule'] = 'SCCL', insert: string[] = []): QualityIssue {
  return { type, message, source, target, rule, severity: rule === 'SCCL 格式提示' ? 'advisory' : 'warning', tokens: [...new Set(insert)], insertable: !!insert.length }
}
function qualityLocation(text: string, start: number, end: number): QualityLocation {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1, nextBreak = text.indexOf('\n', end)
  const lineEnd = nextBreak < 0 ? text.length : nextBreak
  const beforeStart = Math.max(lineStart, start - 48), afterEnd = Math.min(lineEnd, end + 48)
  return { start, end, line: text.slice(0, start).split('\n').length,
    before: (beforeStart > lineStart ? '…' : '') + text.slice(beforeStart, start), text: text.slice(start, end),
    after: text.slice(end, afterEnd) + (afterEnd < lineEnd ? '…' : '') }
}
function entryPlaceholders(value: string) {
  const text = qualityText(value)
  return [...text.matchAll(/~\s*([\p{L}\p{N}_]+)\s*[(（](.*?)[)）]/gsu)].map(match => ({
    signature: JSON.stringify([match[1], match[2]]), value: match[0],
    location: qualityLocation(text, match.index!, match.index! + match[0].length),
  }))
}
function entryPlaceholderIssues(original: string, translation: string): QualityIssue[] {
  const source = entryPlaceholders(original), target = entryPlaceholders(translation)
  // Multiset comparison, as in SCCL's Counter checks: each occurrence is consumed once.
  function unmatched(rows: typeof source, other: typeof source) {
    const counts = new Map<string, number>()
    for (const row of other) counts.set(row.signature, (counts.get(row.signature) || 0) + 1)
    return rows.filter(row => {
      const count = counts.get(row.signature) || 0
      if (!count) return true
      counts.set(row.signature, count - 1); return false
    })
  }
  const missing = unmatched(source, target), extra = unmatched(target, source)
  if (!missing.length && !extra.length) return []
  const message = !missing.length ? '译文有额外的占位符名称或参数' : !extra.length ? '译文缺少占位符名称或参数' : '占位符名称或参数不一致'
  return [{
    ...issue('key_placeholder', message, missing.map(row => row.value), extra.map(row => row.value), '编辑器', [...new Set(missing.map(row => row.value))]),
    locations: { source: missing.map(row => row.location), target: extra.map(row => row.location) },
  }]
}
// Check all visible numbers, independently of SCCL's key and segment restrictions.
function entryNumbers(value: string) {
  const decoded = qualityText(value), starts: number[] = [], ends: number[] = []
  let normalizedText = '', offset = 0
  // Keep offsets into the displayed text when normalization expands a character.
  for (const character of decoded) {
    const normalizedCharacter = character.normalize('NFKC').replaceAll('−', '-')
    normalizedText += normalizedCharacter
    for (let index = 0; index < normalizedCharacter.length; index++) { starts.push(offset); ends.push(offset + character.length) }
    offset += character.length
  }
  const plain = normalizedText.replace(/https?:\/\/[^\s<>]+|<\/?[A-Za-z][^>]*>|~\s*[\p{L}\p{N}_]+\s*\([^)]*\)|\{\{[^}]+\}\}|\{\w+\}|%(?:\d+\$)?[sdif]/giu, match => match.replace(/[^\n]/g, ' '))
  const values: Array<{ value: string; location: QualityLocation }> = [], percentages: typeof values = []
  for (const match of plain.matchAll(/(?:(?<![\p{L}\p{N}_])[+-][ \t\u00a0]*)?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:[ \t\u00a0]*%)?/gu)) {
    const raw = match[0].replaceAll(',', '').replace(/[ \t\u00a0]/g, ''), absolute = canonicalNumber(raw)
    const number = raw.startsWith('-') && absolute !== '0' ? `-${absolute}` : absolute
    const start = starts[match.index!]!, end = ends[match.index! + match[0].length - 1]!
    const location = qualityLocation(decoded, start, end)
    if (raw.endsWith('%')) percentages.push({ value: number + '%', location })
    else values.push({ value: number, location })
  }
  return { values, percentages }
}
function entryNumericIssues(original: string, translation: string): QualityIssue[] {
  const source = entryNumbers(original), target = entryNumbers(translation), result: QualityIssue[] = []
  function unmatched(rows: typeof source.values, other: typeof source.values) {
    const counts = new Map<string, number>()
    for (const row of other) counts.set(row.value, (counts.get(row.value) || 0) + 1)
    return rows.filter(row => {
      const count = counts.get(row.value) || 0
      if (!count) return true
      counts.set(row.value, count - 1); return false
    })
  }
  for (const [kind, message] of [['values', '数字不一致'], ['percentages', '百分比不一致']] as const) {
    const missing = unmatched(source[kind], target[kind]), extra = unmatched(target[kind], source[kind])
    if (missing.length || extra.length) result.push({
      ...issue(kind === 'values' ? 'number' : 'percentage', message, missing.map(row => row.value), extra.map(row => row.value), '编辑器'),
      locations: { source: missing.map(row => row.location), target: extra.map(row => row.location) },
    })
  }
  return result
}

function entryLeadingSpaceIssues(original: string, translation: string): QualityIssue[] {
  const sourceLines = qualityText(original).split('\n'), target = qualityText(translation)
  const locations: QualityLocation[] = []
  let start = 0
  for (const [index, line] of target.split('\n').entries()) {
    const spaces = line.match(/^\p{Zs}+/u)?.[0]
    if (index > 0 && spaces && !/^\p{Zs}/u.test(sourceLines[index] || '')) locations.push({ ...qualityLocation(target, start, start + spaces.length), label: `行首空格 × ${spaces.length}` })
    start += line.length + 1
  }
  return locations.length
    ? [{ ...issue('leading_space_after_newline', '换行后出现原文对应行没有的前导空格', [], locations.map(location => String(location.line)), '编辑器'), locations: { source: [], target: locations } }]
    : []
}

function entryWhitespaceIssues(original: string, translation: string): QualityIssue[] {
  const source = qualityText(original), target = qualityText(translation)
  if (!target) return []
  if (!target.trim()) {
    if (source === target) return []
    return [{ ...issue('whitespace_only', '译文只有空白字符', [], [`共 ${target.length} 个空白字符`], '编辑器'), locations: { source: [], target: [{ ...qualityLocation(target, 0, target.length), label: '全部译文' }] } }]
  }
  const locations: QualityLocation[] = []
  const leading = target.match(/^\s+/u)?.[0], trailing = target.match(/\s+$/u)?.[0]
  if (leading && leading !== source.match(/^\s+/u)?.[0]) locations.push({ ...qualityLocation(target, 0, leading.length), label: `开头空白 × ${leading.length}` })
  if (trailing && trailing !== source.match(/\s+$/u)?.[0]) locations.push({ ...qualityLocation(target, target.length - trailing.length, target.length), label: `结尾空白 × ${trailing.length}` })
  return locations.length ? [{ ...issue('whitespace', '译文首尾出现与原文不同的空白', [], locations.map(location => location.label!), '编辑器'), locations: { source: [], target: locations } }] : []
}

function entryUrls(value: string) {
  const text = qualityText(value)
  return [...text.matchAll(/https?:\/\/[^\s<>"“”]+/giu)].map(match => {
    let value = match[0].replace(/[.,;:!?，。；：！？、'’》」』]+$/u, '')
    for (const [open, close] of [['（', '）'], ['【', '】'], ['(', ')'], ['[', ']'], ['{', '}']] as const) {
      while (value.endsWith(close) && value.split(close).length > value.split(open).length) value = value.slice(0, -1)
    }
    return { value, location: qualityLocation(text, match.index!, match.index! + value.length) }
  })
}

function entryGenericTokens(value: string) {
  const text = qualityText(value), result: Array<{ value: string; location: QualityLocation }> = []
  let offset = 0
  for (const token of tokens(text)) {
    const start = text.indexOf(token, offset)
    offset = start + token.length
    if (!token.startsWith('~')) result.push({ value: token, location: qualityLocation(text, start, offset) })
  }
  return result
}

const termProtectedPattern = /<\/?[A-Za-z][^>]*>|~\w+\([^)]*\)|\{\{[^}]+\}\}|\{\w+\}|%(?:\d+\$)?[sdif]/g
const termWordCharacter = /[\p{Script=Latin}\p{N}_]/u
const escapeTermPattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface TermOccurrence { start: number; end: number }

function termSpellingOccurrences(text: string, term: Term, side: 'source' | 'translation', offset = 0, exemptionPatterns?: readonly RegExp[]): TermOccurrence[] {
  const spellings = side === 'translation'
    ? termTranslationAlternatives(term, exemptionPatterns)
    : [...(term.match || []), ...(term.variants || []), term.term]
  const occurrences = new Map<string, TermOccurrence>()
  for (const spelling of spellings) {
    if (typeof spelling !== 'string' || !spelling.trim()) continue
    // Look ahead so overlapping occurrences are checked independently too.
    const pattern = new RegExp(`(?=(${escapeTermPattern(spelling)}))`, term.caseSensitive ? 'gu' : 'giu')
    for (const match of text.matchAll(pattern)) {
      const index = match.index!, value = match[1]!, end = index + value.length
      const before = Array.from(text.slice(Math.max(0, index - 2), index)).at(-1) || ''
      const after = Array.from(text.slice(end, end + 2))[0] || ''
      const first = Array.from(value)[0]!, last = Array.from(value).at(-1)!
      if ((termWordCharacter.test(first) && termWordCharacter.test(before)) ||
          (termWordCharacter.test(last) && termWordCharacter.test(after))) continue
      const occurrence = { start: offset + index, end: offset + end }
      occurrences.set(`${occurrence.start}:${occurrence.end}`, occurrence)
    }
  }
  return [...occurrences.values()]
}

function termOccurrencesInProse(text: string, term: Term, side: 'source' | 'translation', exemptionPatterns?: readonly RegExp[]): TermOccurrence[] {
  const occurrences: TermOccurrence[] = []
  let start = 0
  for (const match of text.matchAll(termProtectedPattern)) {
    if (match.index! > start) occurrences.push(...termSpellingOccurrences(text.slice(start, match.index), term, side, start, exemptionPatterns))
    start = match.index! + match[0].length
  }
  if (start < text.length) occurrences.push(...termSpellingOccurrences(text.slice(start), term, side, start, exemptionPatterns))
  return occurrences
}

function termUsageIssues(original: string, translation: string, terms: Term[], exemptionPatterns?: readonly RegExp[]): QualityIssue[] {
  if (!terms.length) return []
  const source = qualityText(original), target = qualityText(translation)
  const sourceMatches = terms
    .filter(term => term.translation.trim())
    .map(term => ({ term, occurrences: termOccurrencesInProse(source, term, 'source') }))
    .filter(match => match.occurrences.length)
  // A phrase's registered translation covers the shorter terms inside that phrase.
  // Keep a short term required when it also occurs outside any longer matched phrase.
  const expectedTerms = sourceMatches
    .filter(({ term, occurrences }) => occurrences.some(occurrence => !sourceMatches.some(({ term: other, occurrences: otherOccurrences }) =>
      other.id !== term.id && other.translation.trim() && otherOccurrences.some(otherOccurrence =>
        otherOccurrence.end - otherOccurrence.start > occurrence.end - occurrence.start &&
        otherOccurrence.start <= occurrence.start && otherOccurrence.end >= occurrence.end))))
    .map(({ term }) => term)
  const missing = expectedTerms.filter(term => !termOccurrencesInProse(target, term, 'translation', exemptionPatterns).length)
  return missing.length
    ? [issue('term_usage', '译文未使用术语表中的对应译名', missing.map(term => term.term), missing.map(term => toEditorText(term.translation)), '编辑器')]
    : []
}

export function qualityIssues(original: string, translation: string, key = '', terms: Term[] = [], exemptionPatterns?: readonly RegExp[]): QualityIssue[] {
  if (!translation) return []
  const target = translation, result = [...entryLeadingSpaceIssues(original, translation), ...entryWhitespaceIssues(original, translation), ...termUsageIssues(original, translation, terms, exemptionPatterns), ...entryNumericIssues(original, translation), ...entryPlaceholderIssues(original, translation)]
  const formal = key !== ignoredKey, advisory = !key.endsWith(',P')
  if (advisory) {
    const source = entryUrls(original), target = entryUrls(translation)
    if (JSON.stringify(source.map(row => row.value)) !== JSON.stringify(target.map(row => row.value))) result.push({
      ...issue('url', 'URL 内容或顺序不一致', source.map(row => row.value), target.map(row => row.value), 'SCCL 格式提示'),
      locations: { source: source.map(row => row.location), target: target.map(row => row.location) },
    })
  }
  if (formal) {
    const a = countLineBreaks(toParaTranzText(original)), b = countLineBreaks(toParaTranzText(target))
    if (a !== b) result.push(issue('newline', '换行数量不一致', [String(a)], [String(b)]))
  }
  if (advisory && normalized(original)) {
    const a = skeleton(original), b = skeleton(target), values = (slots: typeof a.slots, kind: string) => slots.filter(slot => slot[0] === kind).map(slot => slot[1])
    const phA = values(a.slots, 'placeholder'), phB = values(b.slots, 'placeholder')
    if (!equalBag(phA, phB) && !result.some(item => item.type === 'key_placeholder')) result.push(issue('placeholder_count', '占位符数量或名称不一致', phA, phB, 'SCCL 格式提示'))
    const expected = balancedNames(original), tagsA = tagSignatures(original).filter(tag => expected.has(tagName(tag))), tagsB = tagSignatures(target).filter(tag => expected.has(tagName(tag)))
    if (equalBag(tagsA, tagsB) && JSON.stringify(tagsA) !== JSON.stringify(tagsB)) result.push(issue('tag_structure', '成对标签结构不一致', tagsA, tagsB, 'SCCL 格式提示'))
    if (!formal) {
      const a = countLineBreaks(toParaTranzText(original)), b = countLineBreaks(toParaTranzText(target))
      if (a !== b) result.push(issue('newline', '换行数量不一致', [String(a)], [String(b)], 'SCCL 格式提示'))
    }
  }
  if (original.includes('Item Type: ') && !/物品类型\s*[:：]/.test(target)) result.push(issue('item_type_label', '译文缺少物品类型标签', ['物品类型：']))
  const sourceTokens = entryGenericTokens(original), targetTokens = entryGenericTokens(target)
  const unmatched = (rows: typeof sourceTokens, other: typeof sourceTokens) => {
    const counts = new Map<string, number>()
    for (const row of other) counts.set(row.value, (counts.get(row.value) || 0) + 1)
    return rows.filter(row => { const remaining = counts.get(row.value) || 0; if (!remaining) return true; counts.set(row.value, remaining - 1); return false })
  }
  const missing = unmatched(sourceTokens, targetTokens), extra = unmatched(targetTokens, sourceTokens)
  if (missing.length) result.push({ ...issue('missing', '译文缺少标记或变量', missing.map(row => row.value), [], '编辑器', missing.map(row => row.value)), locations: { source: missing.map(row => row.location), target: [] } })
  if (extra.length) result.push({ ...issue('extra', '译文有额外的标记或变量', [], extra.map(row => row.value), '编辑器'), locations: { source: [], target: extra.map(row => row.location) } })
  return result
}
