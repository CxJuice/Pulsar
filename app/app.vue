<script setup lang="ts">
import { appearanceCssVariables, appearanceStorageKey, defaultAppearanceSettings, parseAppearanceSettings } from '~/utils/appearance'
import { compileTermExemptionRules, defaultTermExemptionRules } from '~/utils/termHighlights'
import { waitForIdle } from '~/utils/waitForIdle'

const editor = reactive(useEditor())
type CloseFlusher = (closing: boolean) => Promise<void>
const closeFlushers = new Set<CloseFlusher>()
async function flushEditorSurfaces(closing = false) {
  await editor.flushDraft(true)
  await Promise.all([...closeFlushers].map(flush => flush(closing)))
}
provide('workspace-close-flusher', (flush: CloseFlusher) => {
  closeFlushers.add(flush)
  return () => closeFlushers.delete(flush)
})
const closeRequest = ref<number | null>(null)
async function prepareClose(id: number) {
  closeRequest.value = id
  try {
    await nextTick()
    await Promise.all([
      flushEditorSurfaces(true),
      waitForIdle(() => navigation.saving, '项目仍在保存，请稍后重试关闭'),
    ])
    await editor.waitForSubmissions()
    await editor.flushDraft(true)
    if (id === closeRequest.value) window.scKit?.closeResponse(id, true)
  } catch (reason) {
    if (id !== closeRequest.value) return
    editor.error = (reason as Error).message
    window.scKit?.closeResponse(id, false, editor.error)
  }
}
let removeBeforeClose: (() => void) | undefined
let removeSessionRestored: (() => void) | undefined
async function sessionRestored(result: import('~/types/editor').SessionRestoration) {
  if (!result.ok) {
    // A failed proxy rollback leaves no usable service session. Settings
    // changes already drained the editor before the restart.
    if (result.sessionLost) editor.resetWorkspace()
    editor.error = result.message || '登录恢复失败，可在项目主页重试登录'
    return
  }
  const observedSession = editor.sessionInfo
  try {
    const session = result.session ?? await editor.api<import('~/types/editor').SessionStatus>('session')
    if (editor.sessionInfo !== observedSession) return
    if (session.authenticated) {
      if (editor.connected && editor.sessionInfo.user?.id === session.user?.id) {
        editor.sessionInfo = session
        if (editor.presenceProjectId && observedSession.connectionEpoch !== session.connectionEpoch) {
          await editor.presence.retry()
        }
        return
      }
      await editor.restoreSession(session)
      navigation.finishGuide()
    }
  } catch (reason) { if (editor.sessionInfo === observedSession) editor.error = (reason as Error).message }
}
const navigation = reactive(useWorkspaceNavigation(editor, flushEditorSurfaces))
const theme = ref('light')
const translationLayout = ref<'horizontal' | 'vertical'>('horizontal')
const appearance = ref(defaultAppearanceSettings())
const termRecognitionEnabled = ref(true)
const termExemptionRules = ref([...defaultTermExemptionRules])
const defaultTermExemptionPatterns = compileTermExemptionRules(defaultTermExemptionRules).patterns
const termExemptionPatterns = shallowRef(defaultTermExemptionPatterns)
watchEffect(() => { editor.qualityTermExemptionPatterns = termExemptionPatterns.value })
if (import.meta.client) {
  try { termRecognitionEnabled.value = localStorage.getItem('sckit-term-recognition-enabled') !== '0' }
  catch { /* Keep term recognition enabled when local storage is unavailable. */ }
  try {
    const savedRules = JSON.parse(localStorage.getItem('sckit-term-exemption-rules') || 'null')
    if (Array.isArray(savedRules) && savedRules.every((rule): rule is string => typeof rule === 'string')) {
      const cleanedRules = savedRules.map(rule => rule.trim()).filter(Boolean)
      const compiledRules = compileTermExemptionRules(cleanedRules)
      if (!compiledRules.error) {
        termExemptionRules.value = cleanedRules
        termExemptionPatterns.value = compiledRules.patterns
      }
    }
  } catch { /* Use the default exemption rules when storage is unavailable or invalid. */ }
}
const appearanceStyle = computed(() => appearanceCssVariables(appearance.value, theme.value))
const route = useRoute()
const loadingLabel = computed(() => {
  if (route.path === '/layout-preview') return ''
  if (navigation.showConnection || navigation.loginBusy) return ''
  if (!navigation.guideReady) return '正在准备工作台…'
  if (navigation.loadingLabel) return navigation.loadingLabel
  if (editor.initializing) return '正在准备工作台…'
  return navigation.catalogBusy ? '正在加载项目…' : ''
})
const pageLoading = computed(() => !!loadingLabel.value)
provide('workspace-loading', pageLoading)
watch(() => route.path, path => { if (path === '/editor') navigation.alignEditor() })
watchEffect(() => {
  editor.presenceProjectId = route.path === '/editor' && editor.workspaceReady ? editor.project.id : navigation.projectChosen ? navigation.browse.id : 0
})
provide('workspace-navigation', navigation)
provide('workspace-theme', theme)
provide('workspace-translation-layout', translationLayout)
provide('workspace-appearance', appearance)
provide('workspace-term-recognition', termRecognitionEnabled)
provide('workspace-term-exemption-rules', termExemptionRules)
provide('workspace-term-exemption-patterns', termExemptionPatterns)
onMounted(() => {
  removeBeforeClose = window.scKit?.onBeforeClose(id => { void prepareClose(id) }, id => {
    if (closeRequest.value === id) closeRequest.value = null
  })
  removeSessionRestored = window.scKit?.onSessionRestored(result => { void sessionRestored(result) })
  try {
    const savedTheme = localStorage.getItem('sckit-theme')
    if (savedTheme === 'dark' || savedTheme === 'light') theme.value = savedTheme
    const savedLayout = localStorage.getItem('sckit-translation-layout')
    if (savedLayout === 'horizontal' || savedLayout === 'vertical') translationLayout.value = savedLayout
    appearance.value = parseAppearanceSettings(localStorage.getItem(appearanceStorageKey))
  } catch { /* Use the default layout when storage is unavailable. */ }
})
onBeforeUnmount(() => { removeBeforeClose?.(); removeSessionRestored?.() })
</script>
<template>
  <div class="app-shell" :inert="closeRequest !== null" :data-theme="theme" :style="appearanceStyle">
    <WorkspaceTitlebar :editor="editor" :caption="route.path === '/layout-preview' ? '本地布局测试' : route.path === '/editor' ? '翻译工作台' : route.path === '/settings' ? '设置' : route.path === '/project-section/overview' || route.path === '/' ? '项目主页' : route.path.startsWith('/project-section/') ? '项目栏目' : '项目主页'" />
    <SubmissionNotifications :editor="editor" />
    <div class="application-body" :inert="navigation.loginBusy || navigation.showConnection">
      <ApplicationSidebar :editor="editor" :navigation="navigation" />
      <div class="application-content" :aria-busy="pageLoading">
        <div class="application-page"><NuxtPage :editor="editor" :keepalive="true" :transition="{ name: 'page', mode: 'out-in' }" /></div>
        <div v-show="pageLoading" class="project-loading-status" role="status"><span><LoadingIndicator :size="20" :label="loadingLabel" primary />{{ loadingLabel }}</span></div>
      </div>
    </div>
    <Transition name="dialog"><ConnectionDialog v-if="navigation.showConnection" :desktop="editor.desktop" @close="navigation.showConnection = false" @pending="value => navigation.loginBusy = value" @connected="navigation.connected" /></Transition>
    <UpdateNoticeDialog v-if="editor.desktop" />
  </div>
</template>
