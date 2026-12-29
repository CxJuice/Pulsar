<script setup lang="ts">
import type { LocalUnresolvedTerm, Term } from '~/types/editor'
import { createTermHighlighter, termDescription } from '~/utils/termHighlights'
import { localTermCandidates } from '~/utils/localUnresolvedTerms'
import { searchHighlightParts } from '~/utils/searchHighlight'
const props = defineProps<{ text: string; breaks?: boolean; interactive?: boolean; disabled?: boolean; terms?: Term[]; unresolvedTerms?: LocalUnresolvedTerm[]; searchQuery?: string }>()
const emit = defineEmits<{ insert: [token: string]; term: [terms: Term[], position: { x: number; y: number; focus: boolean }] }>()
const termRecognitionEnabled = inject<Ref<boolean>>('workspace-term-recognition')!
const termExemptionPatterns = inject<Ref<RegExp[]>>('workspace-term-exemption-patterns')!
// CR is ignored by the source display; only the literal \n marker controls wrapping.
const displayText = computed(() => props.text.replace(/\r/g, ''))
const localCandidates = computed(() => localTermCandidates(displayText.value, props.unresolvedTerms || []))
const unresolvedTermIds = computed(() => new Set(localCandidates.value.flatMap((entry, index) => entry.sourceType === '归档' ? [] : [-index - 1])))
const recognizedTerms = computed(() => [
  ...(termRecognitionEnabled.value ? props.terms || [] : []),
  ...localCandidates.value.map((entry, index): Term => ({
    id: -index - 1,
    term: entry.source,
    translation: entry.sourceType === '归档' ? entry.candidates[0] || '' : '',
    note: entry.sourceType === '归档'
      ? `译名已归档：${entry.candidates[0] || '暂无'}（${entry.category}）`
      : `译名未定 · 正在${entry.sourceType}；候选：${entry.candidates.join('、') || '暂无'}`,
  })),
])
const describeTerms = (terms: Term[]) => termDescription(terms, termExemptionPatterns.value)
const hasUnresolvedTerm = (terms?: Term[]) => !!terms?.some(term => unresolvedTermIds.value.has(term.id))
function hasActiveTextSelection() {
  const selection = window.getSelection()
  return !!selection && !selection.isCollapsed
}
function insertToken(event: MouseEvent, token: string) {
  if (hasActiveTextSelection()) { event.preventDefault(); return }
  emit('insert', token)
}
function insertTerm(event: MouseEvent, terms: Term[]) {
  if (hasActiveTextSelection()) { event.preventDefault(); return }
  const button = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const rect = button?.getBoundingClientRect()
  const keyboard = event.detail === 0
  emit('term', terms, {
    x: keyboard && rect ? rect.left + rect.width / 2 : event.clientX,
    y: keyboard && rect ? rect.bottom : event.clientY,
    focus: keyboard,
  })
}
const highlight = computed(() => createTermHighlighter(recognizedTerms.value))
const pieces = computed(() => {
  const pattern = /<\/?[A-Za-z][^>]*>|~\w+\([^)]*\)|\\n|\{\{[^}]+\}\}|\{\w+\}|%(?:\d+\$)?[sdif]/g
  const result: Array<{ text: string; token: boolean; newline?: boolean; terms?: Term[]; searchParts?: ReturnType<typeof searchHighlightParts> }> = []
  const plain = (text: string) => result.push(...highlight.value(text).map(piece => ({ ...piece, token: false, searchParts: searchHighlightParts(piece.text, props.searchQuery || '') })))
  let start = 0
  for (const match of displayText.value.matchAll(pattern)) {
    if (match.index! > start) plain(displayText.value.slice(start, match.index))
    result.push({ text: match[0], token: true, newline: match[0] === '\\n' }); start = match.index! + match[0].length
  }
  if (start < displayText.value.length) plain(displayText.value.slice(start))
  return result
})
</script>
<template>
  <span class="protected-text"><template v-for="(piece, index) in pieces" :key="index"><template v-if="piece.token"><template v-if="piece.newline && breaks">{{ '\n' }}</template><button v-else-if="interactive" class="inline-token" :class="{ newline: piece.newline }" :title="`插入 ${piece.text}`" :disabled="disabled" @click="insertToken($event, piece.text)">{{ piece.text }}</button><span v-else class="inline-token" :class="{ newline: piece.newline }">{{ piece.text }}</span></template><template v-else-if="piece.terms?.length"><button v-if="interactive" class="term-highlight" :class="{ 'community-unresolved-highlight': hasUnresolvedTerm(piece.terms) }" :title="describeTerms(piece.terms)" :aria-label="`选择填入译名：${describeTerms(piece.terms)}`" :disabled="disabled || !piece.terms.some(term => term.translation.trim())" @click="insertTerm($event, piece.terms)"><template v-for="(part, partIndex) in piece.searchParts" :key="partIndex"><mark v-if="part.hit" class="search-match">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></button><mark v-else class="term-highlight" :class="{ 'community-unresolved-highlight': hasUnresolvedTerm(piece.terms) }" :title="describeTerms(piece.terms)"><template v-for="(part, partIndex) in piece.searchParts" :key="partIndex"><span v-if="part.hit" class="search-match">{{ part.text }}</span><template v-else>{{ part.text }}</template></template></mark></template><template v-else><template v-for="(part, partIndex) in piece.searchParts" :key="partIndex"><mark v-if="part.hit" class="search-match">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></template></template></span>
</template>
