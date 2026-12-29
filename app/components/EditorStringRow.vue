<script setup lang="ts">
import { Check, CheckCheck, Circle, TriangleAlert } from 'lucide-vue-next'
import type { UnwrapNestedRefs } from 'vue'
import type { LocalUnresolvedTerm, StringItem } from '~/types/editor'
import type { AppearanceSettings } from '~/utils/appearance'
import { abbreviateText } from '~/utils/text'

const props = defineProps<{
  editor: UnwrapNestedRefs<ReturnType<typeof useEditor>>
  item: StringItem
  number: number
  checked: boolean
  originalQuery: string
  translationQuery: string
  unresolvedTerms: LocalUnresolvedTerm[]
}>()
const emit = defineEmits<{ toggle: [id: number] }>()
const e = props.editor
const appearance = inject<Ref<AppearanceSettings>>('workspace-appearance')!
// Comparing the derived values here keeps unrelated rows out of selection and presence updates.
const selected = computed(() => e.selected?.id === props.item.id)
const occupants = computed(() => e.presence.byString.get(props.item.id))
const sourceFile = computed(() => e.stringFileName(props.item))
const source = computed(() => abbreviateText(props.item.original.replace(/\r/g, ''), appearance.value.listTextLimits.source))
const translation = computed(() => abbreviateText(props.item.translation, appearance.value.listTextLimits.translation))
</script>
<template>
  <div class="string-row" :class="{ selected }" role="option" :aria-selected="selected" @click="e.select(item)">
    <div class="row-status">
      <CheckCheck v-if="item.stage === 5 || item.stage === 3" :size="15" />
      <Check v-else-if="item.stage === 1" :size="15" />
      <TriangleAlert v-else-if="item.stage === 2" :size="14" />
      <Circle v-else :size="11" :fill="item.stage === 0 ? 'currentColor' : 'none'" />
      <span>{{ number }}</span>
    </div>
    <button type="button" class="row-content" :title="item.key" :aria-label="`打开词条 ${item.key}`"
      :disabled="e.listBusy || e.initializing || e.reloadBusy">
      <span v-if="e.showSourceFile" class="row-file" :title="sourceFile">{{ sourceFile }}</span>
      <span class="row-source">
        <ProtectedText :text="source" :terms="selected ? e.terms : undefined"
          :unresolved-terms="selected ? unresolvedTerms : undefined" :search-query="originalQuery" />
      </span>
      <span class="row-translation"><SearchHighlightedText :text="translation" :query="translationQuery" /></span>
      <OccupancyBadge v-if="occupants" :users="occupants" :user-id="e.presence.state.userId" compact icon-only />
    </button>
    <input type="checkbox" :checked="checked" :aria-label="`选择词条 ${item.key}`" @click.stop @change="emit('toggle', item.id)" />
  </div>
</template>
