<script setup lang="ts">
const props = defineProps<{ target?: HTMLElement; label: string; height: number | null }>()
const emit = defineEmits<{ resize: [height: number]; expand: [] }>()
const minimum = 64
const measured = ref(minimum)
watch(() => props.target, (target, _, onCleanup) => {
  if (!target) return
  const measure = () => { measured.value = Math.round(target.getBoundingClientRect().height) }
  measure()
  const observer = new ResizeObserver(measure)
  observer.observe(target)
  onCleanup(() => observer.disconnect())
}, { immediate: true, flush: 'post' })

let drag: { id: number; y: number; height: number; moved: boolean } | undefined
function start(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || !props.target) return
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  drag = { id: event.pointerId, y: event.clientY, height: props.target.getBoundingClientRect().height, moved: false }
}
function move(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId) return
  const delta = event.clientY - drag.y
  if (!drag.moved && Math.abs(delta) < 3) return
  drag.moved = true
  emit('resize', Math.max(minimum, Math.round(drag.height + delta)))
}
function finish(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return
  move(event)
  const expand = !drag.moved && props.height !== null
  drag = undefined
  if (expand) emit('expand')
}
function adjust(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || !['ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return
  event.preventDefault()
  const step = event.key === 'ArrowUp' ? -24 : 24
  emit('resize', event.key === 'Home' ? minimum : Math.max(minimum, (props.height ?? measured.value) + step))
}
</script>

<template>
  <div class="editor-height-handle" role="separator" tabindex="0" aria-orientation="horizontal"
    :aria-label="`调整${label}栏高度`" :aria-controls="target?.id" :aria-valuenow="measured"
    :aria-valuetext="height === null ? '随内容展开' : `${height} 像素，内部滚动`"
    :title="height === null ? `上下拖动调整${label}栏高度` : `单击恢复${label}栏自动展开，上下拖动调整高度`"
    @pointerdown="start" @pointermove="move" @pointerup="finish" @lostpointercapture="drag = undefined"
    @keydown="adjust" @keydown.enter.prevent.stop="emit('expand')" @keydown.space.prevent.stop="emit('expand')" />
</template>

<style scoped>
.editor-height-handle {
  position: relative;
  z-index: 1;
  display: grid;
  align-items: center;
  height: 14px;
  cursor: ns-resize;
  touch-action: none;
  user-select: none;
}
.editor-height-handle::before {
  content: '';
  height: 1px;
  background: var(--border);
}
.editor-height-handle:focus-visible { outline: none; }
.editor-height-handle:is(:hover, :active, :focus-visible)::before {
  height: 2px;
  background: var(--accent);
}
</style>
