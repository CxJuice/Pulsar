<script setup lang="ts">
import { TriangleAlert, Info, LocateFixed } from 'lucide-vue-next'
import type { QualityIssue, QualityLocation } from '~/utils/quality'
import { qualityIssueTitle, visibleQualityWhitespace } from '~/utils/qualityPresentation'
const props = defineProps<{ issue: QualityIssue; allowInsert?: boolean; allowLocate?: boolean }>()
const emit = defineEmits<{ insert: [text: string]; locate: [location: QualityLocation] }>()
const termUsage = computed(() => props.issue.type === 'term_usage')
const title = computed(() => qualityIssueTitle(props.issue))
const whitespace = computed(() => ['leading_space_after_newline', 'whitespace', 'whitespace_only'].includes(props.issue.type))
const contexts = computed(() => {
  const source = props.issue.locations?.source || [], target = props.issue.locations?.target || []
  const rows: Array<{ side: 'source' | 'target'; location: QualityLocation }> = []
  for (let index = 0; index < Math.max(source.length, target.length); index++) {
    if (target[index]) rows.push({ side: 'target', location: target[index]! })
    if (source[index]) rows.push({ side: 'source', location: source[index]! })
  }
  return rows
})
function locationCaption(location: QualityLocation, side: 'source' | 'target') {
  if (props.issue.type === 'whitespace_only') return `空白 × ${location.text.length}`
  const edge = props.issue.type === 'whitespace' ? location.label?.replace('空白', '') : ''
  const prefix = props.issue.locations?.source.length ? `${side === 'source' ? '原文' : '译文'} · ` : ''
  return `${prefix}第 ${location.line} 行${edge ? ` · ${edge}` : ''}`
}
function values(rows: string[]) {
  if (['tag_structure', 'url'].includes(props.issue.type)) return rows.map(value => ({ value, count: 1 }))
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row, (counts.get(row) || 0) + 1)
  return [...counts].map(([value, count]) => ({ value, count }))
}
</script>
<template>
  <article class="quality-card" :class="{ 'qa-advisory': issue.severity === 'advisory' }" :aria-label="title">
    <div class="qa-issue-body">
      <div class="qa-issue-heading"><Info v-if="issue.severity === 'advisory'" :size="16" /><TriangleAlert v-else :size="16" /><strong>{{ title }}</strong><small v-if="contexts.length > 1" class="qa-group-count">{{ contexts.length }} 处</small></div>
      <template v-if="issue.type === 'newline'">
        <p class="qa-counts">原文 {{ issue.source[0] }} · 译文 {{ issue.target[0] }}</p>
      </template>
      <ul v-else-if="termUsage" class="qa-term-list"><li v-for="(term, index) in issue.source" :key="index"><span>{{ term }}</span><span aria-hidden="true">→</span><span>{{ issue.target[index] }}</span></li></ul>
      <dl v-else-if="!contexts.length && !whitespace && (issue.source.length || issue.target.length)" class="qa-values" :class="{ 'qa-values-single': !issue.source.length || !issue.target.length }">
        <template v-if="issue.source.length"><dt v-if="issue.target.length">原文</dt><dd><span v-for="(item, index) in values(issue.source)" :key="index" class="qa-value qa-source-value"><span>{{ item.value }}</span><small v-if="item.count > 1">×{{ item.count }}</small></span></dd></template>
        <template v-if="issue.target.length"><dt v-if="issue.source.length">译文</dt><dd><span v-for="(item, index) in values(issue.target)" :key="index" class="qa-value qa-target-value"><span>{{ item.value }}</span><small v-if="item.count > 1">×{{ item.count }}</small></span></dd></template>
      </dl>
      <ul v-if="contexts.length" class="qa-context-list">
        <li v-for="(context, index) in contexts" :key="`${context.side}-${context.location.start}-${index}`" class="qa-context" :class="`qa-context-${context.side}`">
          <div class="qa-context-heading"><span>{{ locationCaption(context.location, context.side) }}</span><button v-if="context.side === 'target'" class="qa-locate" :disabled="!allowLocate" :aria-label="`定位译文第 ${context.location.line} 行的 ${context.location.label || context.location.text}`" title="在译文中选中此处" @click="emit('locate', context.location)"><LocateFixed :size="13" />定位</button></div>
          <p class="qa-context-text">{{ context.location.before }}<mark>{{ whitespace ? visibleQualityWhitespace(context.location.text) : context.location.text }}</mark>{{ context.location.after }}</p>
        </li>
      </ul>
      <div v-if="allowInsert && issue.insertable" class="quality-tokens"><button v-for="token in issue.tokens" :key="token" :title="`插入 ${token}`" @click="emit('insert', token)">插入 {{ token }}</button></div>
    </div>
  </article>
</template>
