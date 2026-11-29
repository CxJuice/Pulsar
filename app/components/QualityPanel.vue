<script setup lang="ts">
import { CircleCheck, ShieldCheck } from 'lucide-vue-next'
import type { UnwrapNestedRefs } from 'vue'
import type { QualityLocation } from '~/utils/quality'
import { qualityStatus } from '~/utils/qualityPresentation'
const props = defineProps<{ editor: UnwrapNestedRefs<ReturnType<typeof useEditor>> }>()
const emit = defineEmits<{ insert: [text: string]; locate: [location: QualityLocation] }>()
const status = computed(() => qualityStatus(props.editor.issues, props.editor))
const passed = computed(() => status.value.state === 'passed')
</script>
<template>
  <section class="aux-content qa-panel" aria-label="当前词条质量检查">
    <div v-if="!props.editor.selected" class="empty-state"><ShieldCheck :size="30" /><h3>未选择词条</h3></div>
    <template v-else>
      <div class="quality-summary" :class="{ passed, 'has-issues': status.attention }" :title="props.editor.termsError || undefined" role="status">
        <CircleCheck v-if="passed" :size="20" /><ShieldCheck v-else :size="20" />
        <h3>{{ status.label }}</h3>
        <button v-if="props.editor.termsError && props.editor.connected" type="button" class="qa-retry" :disabled="props.editor.termsBusy" @click="props.editor.loadTerms(true)">重试</button>
      </div>
      <QualityIssueCard v-for="issue in props.editor.issues" :key="`${props.editor.selected.project}/${props.editor.selected.id}/${issue.type}`" :issue="issue" :allow-insert="!props.editor.locked && !props.editor.listBusy && !props.editor.initializing && !props.editor.reloadBusy" :allow-locate="!props.editor.locked && !props.editor.listBusy && !props.editor.initializing && !props.editor.reloadBusy" @insert="emit('insert', $event)" @locate="emit('locate', $event)" />
    </template>
  </section>
</template>
