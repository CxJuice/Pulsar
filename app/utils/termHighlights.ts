import type { Term } from '~/types/editor'
import { toEditorText } from '~/utils/translationText'

export interface TermTextPart { text: string; terms?: Term[] }
export interface SourceTermReplacement { source: string; translation: string; term: Term }
const wordCharacter = /[\p{Script=Latin}\p{N}_]/u
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const defaultTermExemptionRules = [
  String.raw`\(Forward/Backward/Left/Right\)`,
  String.raw`[\p{L}\p{N}_-]+/s(?![\p{L}\p{N}_-])`,
]
export function compileTermExemptionRules(rules: readonly string[]) {
  const patterns: RegExp[] = []
  for (const [index, rule] of rules.entries()) {
    const source = rule.trim()
    if (!source) continue
    try { patterns.push(new RegExp(source, 'giu')) }
    catch { return { patterns: [], error: `第 ${index + 1} 行规则无效，请检查正则表达式。` } }
  }
  return { patterns, error: '' }
}
const defaultTermExemptionPatterns = compileTermExemptionRules(defaultTermExemptionRules).patterns
function findExemptionRanges(value: string, exemptionPatterns: readonly RegExp[]) {
  const ranges: Array<{ start: number; end: number }> = []
  if (!value.includes('/') && !value.includes('／')) return ranges
  for (const pattern of exemptionPatterns) {
    const matcher = new RegExp(pattern.source, 'giu')
    for (const match of value.matchAll(matcher)) {
      const start = match.index!, end = start + match[0].length
      if (match[0].includes('/') || match[0].includes('／')) ranges.push({ start, end })
    }
  }
  return ranges
}
export function splitTranslationAlternatives(value: string, exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns) {
  if (!value.includes('/') && !value.includes('／')) return value.trim() ? [value.trim()] : []
  const protectedSlashes = new Set<number>()
  for (const { start, end } of findExemptionRanges(value, exemptionPatterns)) {
    for (let index = start; index < end; index++) {
      if (value[index] === '/' || value[index] === '／') protectedSlashes.add(index)
    }
  }
  const alternatives: string[] = []
  let start = 0
  for (let index = 0; index < value.length; index++) {
    if ((value[index] === '/' || value[index] === '／') && !protectedSlashes.has(index)) {
      alternatives.push(value.slice(start, index).trim())
      start = index + 1
    }
  }
  alternatives.push(value.slice(start).trim())
  return alternatives.filter(Boolean)
}
export function termTranslationAlternatives(term: Pick<Term, 'term' | 'translation' | 'match' | 'variants'>, exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns) {
  const translation = toEditorText(term.translation)
  const sourceSpellings = [term.term, ...(term.match || []), ...(term.variants || [])]
  if (sourceSpellings.some(spelling => typeof spelling === 'string' && findExemptionRanges(spelling, exemptionPatterns).length > 0)) {
    return translation.trim() ? [translation.trim()] : []
  }
  return splitTranslationAlternatives(translation, exemptionPatterns)
}

// A whole-string lowercase check is only a prefilter. Greek final sigma and
// case conversions that change length need matching against the original text.
export function foldTermText(text: string) {
  const folded = text.toLocaleLowerCase()
  return folded.length === text.length && !text.includes('Σ') ? folded : undefined
}

// Compile once per glossary, then reuse the matcher across protected spans and keystrokes.
export function createTermHighlighter(terms: Term[], side: 'source' | 'translation' = 'source', exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns) {
  if (!terms.length) return (text: string): TermTextPart[] => [{ text }]
  const spellings = (term: Term) => side === 'translation' ? termTranslationAlternatives(term, exemptionPatterns) : [...(term.match || []), ...(term.variants || []), term.term]
  const variants = new Map<string, Term[]>()
  for (const term of terms) {
    for (const value of spellings(term)) {
      if (typeof value !== 'string' || !value.trim()) continue
      const key = value.toLocaleLowerCase()
      const entries = variants.get(key) || []
      if (!entries.some(entry => entry.id === term.id)) entries.push(term)
      variants.set(key, entries)
    }
  }
  const patterns = new Map<string, RegExp>()
  return (text: string): TermTextPart[] => {
    if (!variants.size || !text) return [{ text }]
    const folded = foldTermText(text)
    const occurrences: Array<{ start: number; end: number; text: string; terms: Term[] }> = []
    for (const spelling of variants.keys()) {
      if (folded !== undefined && !folded.includes(spelling)) continue
      let pattern = patterns.get(spelling)
      if (!pattern) {
        pattern = new RegExp(escapePattern(spelling), 'giu')
        patterns.set(spelling, pattern)
      }
      for (const match of text.matchAll(pattern)) {
        const start = match.index!, value = match[0], end = start + value.length
        const before = Array.from(text.slice(Math.max(0, start - 2), start)).at(-1) || ''
        const after = Array.from(text.slice(end, end + 2))[0] || ''
        const first = Array.from(value.slice(0, 2))[0]!, last = Array.from(value.slice(-2)).at(-1)!
        if ((wordCharacter.test(first) && wordCharacter.test(before)) || (wordCharacter.test(last) && wordCharacter.test(after))) continue
        const matched = variants.get(value.toLocaleLowerCase())?.filter(term => !term.caseSensitive || spellings(term).includes(value)) || []
        if (matched.length) occurrences.push({ start, end, text: value, terms: matched })
      }
    }
    // Resolve overlaps longest-first so a phrase such as "Silver Strike" wins
    // over shorter glossary entries for "Silver" and "Strike".
    occurrences.sort((left, right) => (right.end - right.start) - (left.end - left.start) || left.start - right.start)
    if (!occurrences.length) return [{ text }]
    const selected: typeof occurrences = []
    // Work per matched character instead of comparing every pair of occurrences.
    const covered = new Uint8Array(text.length)
    select: for (const occurrence of occurrences) {
      for (let index = occurrence.start; index < occurrence.end; index++) {
        if (covered[index]) continue select
      }
      covered.fill(1, occurrence.start, occurrence.end)
      selected.push(occurrence)
    }
    selected.sort((left, right) => left.start - right.start || right.end - left.end)
    const result: TermTextPart[] = []
    let start = 0
    for (const occurrence of selected) {
      if (occurrence.start > start) result.push({ text: text.slice(start, occurrence.start) })
      result.push({ text: occurrence.text, terms: occurrence.terms })
      start = occurrence.end
    }
    if (start < text.length) result.push({ text: text.slice(start) })
    return result.length ? result : [{ text }]
  }
}

export function highlightTerms(text: string, terms: Term[], side: 'source' | 'translation' = 'source', exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns): TermTextPart[] {
  return createTermHighlighter(terms, side, exemptionPatterns)(text)
}

export function replaceSourceTerms(text: string, terms: Term[], exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns) {
  const replacements: SourceTermReplacement[] = []
  const highlight = createTermHighlighter(terms)
  const replacePlainText = (value: string) => highlight(value).map(part => {
    const term = part.terms?.[0]
    if (!term?.translation.trim()) return part.text
    // Multiple approved names are alternatives, not a literal phrase to inject.
    const translation = termTranslationAlternatives(term, exemptionPatterns)[0] || ''
    replacements.push({ source: part.text, translation, term })
    return translation
  }).join('')
  const result: string[] = []
  const protectedPattern = /<\/?[A-Za-z][^>]*>|~\w+\([^)]*\)|\\n|\{\{[^}]+\}\}|\{\w+\}|%(?:\d+\$)?[sdif]/g
  let start = 0
  for (const match of text.matchAll(protectedPattern)) {
    if (match.index! > start) result.push(replacePlainText(text.slice(start, match.index)))
    result.push(match[0])
    start = match.index! + match[0].length
  }
  if (start < text.length) result.push(replacePlainText(text.slice(start)))
  return { text: result.join(''), replacements }
}

export function createTranslationHighlighter(terms: Term[], exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns) {
  const highlight = createTermHighlighter(terms, 'translation', exemptionPatterns)
  return (text: string): TermTextPart[] => {
    // Tags and variable parameters are protected syntax, not translated prose.
    const pattern = /<\/?[A-Za-z][^>]*>|~\w+\([^)]*\)|\{\{[^}]+\}\}|\{\w+\}|%(?:\d+\$)?[sdif]/g
    const result: TermTextPart[] = []
    let start = 0
    for (const match of text.matchAll(pattern)) {
      if (match.index! > start) result.push(...highlight(text.slice(start, match.index)))
      result.push({ text: match[0] }); start = match.index! + match[0].length
    }
    if (start < text.length) result.push(...highlight(text.slice(start)))
    return result.length ? result : [{ text }]
  }
}

export function highlightTranslatedTerms(text: string, terms: Term[], exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns): TermTextPart[] {
  return createTranslationHighlighter(terms, exemptionPatterns)(text)
}

export function termDescription(terms: Term[], exemptionPatterns: readonly RegExp[] = defaultTermExemptionPatterns) {
  return terms.map(term => `${term.term} → ${termTranslationAlternatives(term, exemptionPatterns).join(' / ')}${term.pos ? ` (${term.pos})` : ''}${term.note ? `\n${term.note}` : ''}`).join('\n\n')
}
