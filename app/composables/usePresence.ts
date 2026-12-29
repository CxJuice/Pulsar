import type { PresenceState, OccupyingUser } from '~/types/editor'

export function usePresence(project: Ref<number>, selected: Ref<number | null>, enabled: Ref<boolean>, canClaim: Ref<boolean>) {
  const route = useRoute()
  const state = shallowRef<PresenceState>({ projectId: 0, status: 'idle', editors: [], userId: null, sessionId: null, message: '' })
  let unsubscribe: (() => void) | undefined, sequence = 0
  const active = computed(() => enabled.value && project.value > 0)
  const targetProject = computed(() => active.value ? project.value : 0)
  const targetString = computed(() => active.value && canClaim.value && route.path === '/editor' ? selected.value : null)
  const byString = computed(() => {
    const result = new Map<number, OccupyingUser[]>()
    if (!active.value || state.value.projectId !== project.value || state.value.status !== 'connected') return result
    const seen = new Set<string>()
    for (const user of state.value.editors) {
      const key = `${user.editing}/${user.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const users = result.get(user.editing) || []
      users.push(user)
      result.set(user.editing, users)
    }
    return result
  })
  const current = computed(() => selected.value ? byString.value.get(selected.value) || [] : [])
  const occupied = computed(() => current.value.some(user => user.id !== state.value.userId))
  const onlineCount = computed(() => new Set(state.value.editors.map(user => user.id)).size)
  function accept(value: PresenceState) { if (active.value && value.projectId === project.value) state.value = value }
  async function sync() {
    const revision = ++sequence
    const target = { projectId: targetProject.value, stringId: targetString.value }
    // Changing rows on an existing socket must not clear everyone else's badges.
    if (target.projectId !== state.value.projectId) {
      state.value = { projectId: target.projectId, status: target.projectId ? 'connecting' : 'idle', editors: [], userId: null, sessionId: null, message: '' }
    }
    if (!window.scKit?.presence) return
    const before = state.value
    try {
      const result = await window.scKit.presence(target)
      if (revision !== sequence || state.value !== before) return
      if (result.ok && result.data?.projectId === target.projectId) state.value = result.data
      else state.value = { ...state.value, status: 'unavailable', message: result.message || '无法同步占用' }
    } catch { if (revision === sequence && state.value === before) state.value = { ...state.value, status: 'unavailable', message: '无法同步占用，请重新连接 ParaTranz' } }
  }
  async function retry() { await window.scKit?.presence({ projectId: 0, stringId: null }); await sync() }
  watch([targetProject, targetString], sync)
  onMounted(() => { unsubscribe = window.scKit?.onPresence(accept); sync() })
  onBeforeUnmount(() => { ++sequence; unsubscribe?.(); window.scKit?.presence({ projectId: 0, stringId: null }) })
  return { state, byString, current, occupied, onlineCount, retry }
}
