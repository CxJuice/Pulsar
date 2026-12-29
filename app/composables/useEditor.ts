import type { AdvancedStringFilters, Draft, FileInfo, HistoryEntry, ProjectInfo, RequestAction, SessionStatus, StringFileLabel, StringItem, StringPage, Suggestion, Term } from '~/types/editor'
import { qualityIssues } from '~/utils/quality'
import { matchSuggestions } from '~/utils/textWorker'
import { toParaTranzText } from '~/utils/translationText'
import { sortFilesByCompletion } from '~/utils/fileSort'
import { EntryAuxCache } from '~/utils/entryAuxCache'
import { collectStringPages, ListRequestCoordinator } from '~/utils/listRequestCoordinator'
import { waitForIdle } from '~/utils/waitForIdle'

const emptyProject = (): ProjectInfo => ({ id: 0, name: '', source: '', dest: '' })
const emptyFile = (): FileInfo => ({ id: 0, name: '', project: 0, total: 0, translated: 0, disputed: 0, checked: 0, reviewed: 0, hidden: 0, locked: 0, words: 0 })
const emptyAdvancedFilters = (): AdvancedStringFilters => ({
  conditions: [], filename: '', fileLabels: [], stages: [], createdAtFrom: '', createdAtTo: '', updatedAtFrom: '', updatedAtTo: '',
  lastModifiedScope: '', lastModifiedBy: [], translateBy: [], reviewBy: [], searchInCurrentFile: true, ignoreCase: false, includeHidden: false,
})
function validCatalogEntry(entry: { id: number; name: string }) {
  return !!entry && Number.isSafeInteger(entry.id) && entry.id > 0 && typeof entry.name === 'string'
}
function validStringItem(item: StringItem, project: unknown) {
  return !!item && Number.isSafeInteger(item.id) && item.id > 0 && item.project === project &&
    typeof item.key === 'string' && typeof item.original === 'string' && typeof item.translation === 'string' &&
    [0, 1, 2, 3, 5, 9, -1].includes(item.stage)
}
function serviceErrorStatus(reason: unknown) {
  return reason && typeof reason === 'object' && 'status' in reason && typeof reason.status === 'number'
    ? reason.status
    : undefined
}
function cloneAdvancedFilters(filters: AdvancedStringFilters): AdvancedStringFilters {
  return { ...filters, conditions: filters.conditions.map(condition => ({ ...condition })), fileLabels: filters.fileLabels.map(label => ({ ...label })), stages: [...filters.stages],
    lastModifiedBy: filters.lastModifiedBy.map(user => ({ ...user })), translateBy: filters.translateBy.map(user => ({ ...user })), reviewBy: filters.reviewBy.map(user => ({ ...user })) }
}
interface Submission {
  id: number; item: StringItem; fileId: number; accountId: number; translation: string; stage: number
  session: number; connectionEpoch?: number
}
interface SubmissionFailure extends Submission { message: string; persisted: boolean }
interface WorkspaceLocation {
  projectId: number
  fileId: number
  stringId?: number
  key?: string
  fileName?: string
  stageFilter: number | null
  search: string
  searchMode: string
  sort: string
  page: number
  pageSize: number
  advancedFilters: AdvancedStringFilters
}
export function useEditor() {
  const desktop = ref(false), connected = ref(false), initializing = ref(true)
  const workspaceReady = ref(false)
  const project = ref<ProjectInfo>(emptyProject()), file = ref<FileInfo>(emptyFile())
  const files = ref<FileInfo[]>([]), items = ref<StringItem[]>([])
  const sortedFiles = computed(() => sortFilesByCompletion(files.value))
  const fileNames = computed(() => new Map(files.value.map(entry => [entry.id, entry.name])))
  const selected = ref<StringItem | null>(items.value[0] || null)
  const navigationHistory = ref<WorkspaceLocation[]>([])
  const canGoBack = computed(() => navigationHistory.value.length > 0)
  const backNavigationTitle = computed(() => {
    const previous = navigationHistory.value.at(-1)
    if (!previous) return '返回上一个词条和文件'
    const locationName = previous.fileId === 0 ? '全文聚合' : previous.fileName || `文件 ${previous.fileId}`
    return `返回 ${locationName} · ${previous.key || '此前位置'}`
  })
  const text = ref(''), editStage = ref(0), translationDisplayCleared = ref(false), stageFilter = ref<number | null>(0), search = ref(''), searchMode = ref('text')
  let blankVerification: 'pending' | 'failed' | null = null
  let preferredStage: number | null = null
  const page = ref(1), pageSize = ref(50), pageCount = ref(1), rowCount = ref(0), fileId = ref(0), sort = ref('default')
  const advancedFilters = ref<AdvancedStringFilters>(emptyAdvancedFilters())
  const aggregateMode = computed(() => project.value.id > 0 && fileId.value === 0)
  const allFilesScope = computed(() => aggregateMode.value || (fileId.value > 0 && !advancedFilters.value.searchInCurrentFile))
  const aggregateFile = computed<FileInfo>(() => {
    const summary = { ...emptyFile(), name: '全文聚合', project: project.value.id }
    for (const entry of files.value) {
      summary.total += entry.total; summary.translated += entry.translated
      summary.disputed += entry.disputed; summary.checked += entry.checked; summary.reviewed += entry.reviewed
      summary.hidden += entry.hidden; summary.locked += entry.locked; summary.words += entry.words
    }
    return summary
  })
  watch(aggregateFile, summary => { if (aggregateMode.value) file.value = summary }, { flush: 'sync' })
  function stringFileName(item: StringItem) {
    const sourceFileId = item.fileId || item.file?.id
    return (sourceFileId && fileNames.value.get(sourceFileId)) || item.file?.name
      || (sourceFileId ? `文件 ${sourceFileId}` : aggregateMode.value ? '未知文件' : file.value.name)
  }
  function inCurrentScope(item: StringItem, fallbackFileId = fileId.value) {
    return project.value.id === item.project && (allFilesScope.value || fileId.value === (item.fileId || item.file?.id || fallbackFileId))
  }
  function captureWorkspaceLocation(): WorkspaceLocation | null {
    if (!workspaceReady.value || project.value.id <= 0) return null
    const item = selected.value
    const sourceFileId = item?.fileId || item?.file?.id || fileId.value
    const sourceFile = fileNames.value.get(sourceFileId) || item?.file?.name || file.value.name
    return {
      projectId: project.value.id,
      // Keep the active scope (including the all-files aggregate) separate from
      // the file that owns the selected string.
      fileId: fileId.value,
      ...(item ? { stringId: item.id, key: item.key } : {}),
      ...(sourceFile ? { fileName: sourceFile } : {}),
      stageFilter: stageFilter.value,
      search: search.value,
      searchMode: searchMode.value,
      sort: sort.value,
      page: page.value,
      pageSize: pageSize.value,
      advancedFilters: cloneAdvancedFilters(advancedFilters.value),
    }
  }
  function rememberWorkspaceLocation(previous: WorkspaceLocation | null, target?: { projectId: number; fileId: number; stringId?: number }) {
    if (!previous) return
    if (target && previous.projectId === target.projectId &&
      (previous.stringId === target.stringId || (!previous.stringId && previous.fileId === target.fileId))) return
    navigationHistory.value = [...navigationHistory.value, previous]
  }
  const listBusy = ref(false), listProgress = ref(''), error = ref(''), notice = ref(''), draftStatus = ref('')
  const pendingSubmissions = ref<Submission[]>([]), submissionFailures = ref<SubmissionFailure[]>([])
  const pendingCount = computed(() => pendingSubmissions.value.length)
  const submissionQueue: Array<{ submission: Submission; persisted: Promise<Draft | undefined>; advance?: { sequence: number; clear: boolean } }> = []
  const submittedVersions = new Map<string, StringItem>()
  let submissionId = 0, processingSubmissions = false
  const submissionProcessing = ref(false)
  const requestCount = ref(0), reloadBusy = ref(false), exportBusy = ref(false)
  const selectedIds = ref<number[]>([]), drafts = ref<Record<string, Draft>>({})
  const legacyDraftCount = ref(0), draftRecovery = ref('')
  let reportedRecovery = ''
  const panel = ref<'context' | 'suggestions' | 'history' | 'terms' | 'quality' | 'comments' | 'dictionary'>('suggestions')
  const suggestions = ref<Suggestion[]>([]), terms = ref<Term[]>([]), history = ref<HistoryEntry[]>([])
  const auxiliaryCacheVersion = ref(0)
  const termsBusy = ref(false), termsError = ref('')
  const suggestionsBusy = ref(false), suggestionsError = ref(''), historyBusy = ref(false), historyError = ref('')
  const auxBusy = computed(() => panel.value === 'suggestions' ? suggestionsBusy.value : panel.value === 'history' ? historyBusy.value : false)
  const auxError = computed(() => panel.value === 'suggestions' ? suggestionsError.value : panel.value === 'history' ? historyError.value : '')
  const sessionInfo = ref<SessionStatus>({ authenticated: false, mode: 'none' })
  const presenceProjectId = ref(0)
  const presenceLoginBusy = ref(false)
  const presence = reactive(usePresence(presenceProjectId, computed(() => selected.value?.id || null), computed(() => desktop.value && connected.value && sessionInfo.value.authenticated), computed(() => workspaceReady.value && ![9, -1].includes(selected.value?.stage ?? 0))))
  let draftTimer: ReturnType<typeof setTimeout>, searchTimer: ReturnType<typeof setTimeout>
  let listSequence = 0, auxSequence = 0, historySequence = 0, termsSequence = 0, selectionSequence = 0, changing = false, sessionGeneration = 0, termsLoaded = false
  let suggestionsLoaded = false, historyLoaded = false, openingString = false, suppressFilterWatch = false
  let suggestionsRequest: { sequence: number; promise: Promise<void> } | undefined
  let historyRequest: { sequence: number; promise: Promise<void> } | undefined
  let termsRequest: { sequence: number; promise: Promise<void> } | undefined
  let draftWrites: Promise<void> = Promise.resolve()
  const detachedNeighbors = shallowRef<{ previousId?: number; nextId?: number; index: number; page: number } | null>(null)
  const termsCache = new EntryAuxCache<Term[]>(), suggestionsCache = new EntryAuxCache<Suggestion[]>(), disputedStringsCache = new EntryAuxCache<StringItem[]>(120_000, 8)
  const clientSortedStringsCache = shallowRef<{ key: string; items: StringItem[] } | null>(null)
  const listRequests = new ListRequestCoordinator(id => { void window.scKit?.cancelRequest?.(id) })
  const globalSortLimit = 20_000
  let updatedSortNeedsRefresh = false
  let prefetchTimer: ReturnType<typeof setTimeout> | undefined, prefetchSequence = 0, disposed = false
  const auxiliaryKey = (item: StringItem) => JSON.stringify([sessionInfo.value.user?.id, sessionInfo.value.connectionEpoch, sessionInfo.value.mode, item.project, item.id, item.original])
  const workspaceTerms = computed(() => terms.value.map(term => ({ term: term.term, translation: term.translation, note: term.note || '' })))
  function reportMcpWorkspaceContext() {
    if (!import.meta.client || !window.scKit) return
    if (disposed || !connected.value || !workspaceReady.value || !sessionInfo.value.authenticated) { window.scKit.reportMcpWorkspaceContext(null); return }
    const item = selected.value
    window.scKit.reportMcpWorkspaceContext({
      accountId: sessionInfo.value.user?.id, connectionEpoch: sessionInfo.value.connectionEpoch,
      project: { id: project.value.id, name: project.value.name },
      file: { id: file.value.id, name: file.value.name },
      selected: item ? {
        id: item.id, key: item.key, original: item.original, translation: item.translation,
        stage: item.stage, context: item.context, updatedAt: item.updatedAt,
        fileId: item.fileId || item.file?.id || file.value.id,
      } : null,
      editorText: text.value,
      editorStage: editStage.value,
      dirty: dirty.value,
      terms: workspaceTerms.value,
    })
  }
  function hasAdvancedFilterCriteria() {
    const filters = advancedFilters.value
    return filters.conditions.some(condition => condition.value !== '' || ['@=', '!@='].includes(condition.operator)) ||
      !!filters.filename.trim() || filters.fileLabels.length > 0 || filters.stages.length > 0 || !!filters.createdAtFrom || !!filters.createdAtTo ||
      !!filters.updatedAtFrom || !!filters.updatedAtTo || !!filters.lastModifiedScope || filters.lastModifiedBy.length > 0 ||
      filters.translateBy.length > 0 || filters.reviewBy.length > 0 || filters.ignoreCase || filters.includeHidden ||
      (fileId.value > 0 && !filters.searchInCurrentFile)
  }
  function stringFilterParams(includeSort = true): Array<[string, string]> {
    const filters = advancedFilters.value, params: Array<[string, string]> = []
    for (const condition of filters.conditions) {
      if (!condition.value && !['@=', '!@='].includes(condition.operator)) continue
      params.push([`${condition.field}${condition.operator}`, condition.value])
    }
    if (filters.stages.length) for (const stage of filters.stages) params.push(['stage', String(stage)])
    for (const label of filters.fileLabels) params.push(['fileLabel', String(label.id)])
    for (const user of filters.lastModifiedBy) params.push(['uid', String(user.id)])
    for (const user of filters.translateBy) params.push(['translateBy', String(user.id)])
    for (const user of filters.reviewBy) params.push(['reviewBy', String(user.id)])
    if (filters.lastModifiedScope && sessionInfo.value.user?.id) {
      const id = sessionInfo.value.user.id * (filters.lastModifiedScope === 'others' ? -1 : 1)
      params.push(['uid', String(id)])
    }
    if (filters.filename.trim()) params.push(['filename', filters.filename.trim()])
    const asIsoDate = (value: string) => {
      const timestamp = Date.parse(value)
      return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : value
    }
    if (filters.createdAtFrom) params.push(['createdAt>=', asIsoDate(filters.createdAtFrom)])
    if (filters.createdAtTo) params.push(['createdAt<=', asIsoDate(filters.createdAtTo)])
    if (filters.updatedAtFrom) params.push(['updatedAt>=', asIsoDate(filters.updatedAtFrom)])
    if (filters.updatedAtTo) params.push(['updatedAt<=', asIsoDate(filters.updatedAtTo)])
    if (hasAdvancedFilterCriteria()) params.push(['advanced', '1'])
    const mode = (filters.ignoreCase ? 1 : 0) | (filters.includeHidden ? 4 : 0)
    if (mode) params.push(['mode', String(mode)])
    if (includeSort && sort.value === 'key') params.push(['orderBy', 'key'])
    else if (includeSort && sort.value === 'updated') params.push(['orderBy', '-updatedAt'])
    return params
  }
  function sortedStringsQueryKey() {
    return JSON.stringify([project.value.id, fileId.value, stageFilter.value, searchMode.value, search.value, sort.value, advancedFilters.value])
  }
  function updateSortedViewAfterSave(saved: StringItem, preferSaved = false) {
    if (sort.value === 'updated') {
      // ParaTranz owns updatedAt and the order of ties. Refresh its page after a save.
      clientSortedStringsCache.value = null
      updatedSortNeedsRefresh = true
      if (preferSaved) page.value = 1
      return
    }
    const cache = clientSortedStringsCache.value
    if (!cache) return
    // A translation-only edit cannot move a row sorted by key or original length.
    // For text queries and advanced filters only the server can decide membership.
    if (cache.key === sortedStringsQueryKey() && !search.value.trim() && !hasAdvancedFilterCriteria()) {
      const index = cache.items.findIndex(row => row.id === saved.id && row.project === saved.project)
      const previous = cache.items[index]
      if (previous && previous.original === saved.original && previous.key === saved.key &&
        previous.fileId === saved.fileId && ![9, -1].includes(saved.stage)) {
        if (stageFilter.value !== null && saved.stage !== stageFilter.value) cache.items.splice(index, 1)
        else cache.items[index] = saved
        return
      }
    }
    clientSortedStringsCache.value = null
  }
  const visibleItems = computed(() => sort.value === 'length'
    ? [...items.value].sort((a, b) => b.original.length - a.original.length)
    : items.value)
  function adjacentItem(direction: number) {
    if (!selected.value) return undefined
    const rows = visibleItems.value, at = rows.findIndex(item => item.id === selected.value!.id)
    if (at >= 0) return rows[at + direction]
    const neighbors = detachedNeighbors.value
    if (!neighbors) return direction > 0 ? rows[0] : undefined
    const id = direction > 0 ? neighbors.nextId : neighbors.previousId
    const remembered = rows.find(item => item.id === id)
    if (remembered) return remembered
    if (neighbors.page === page.value) return rows[neighbors.index + (direction > 0 ? 0 : -1)]
    if (direction < 0 && neighbors.page > page.value) return rows.at(-1)
    return undefined
  }
  const nextLocalItem = computed(() => adjacentItem(1))
  const dirty = computed(() => {
    const item = selected.value
    if (!item) return false
    if (translationDisplayCleared.value) return false
    const queued = pendingSubmissions.value.findLast(job => job.item.project === item.project && job.item.id === item.id)
    return toParaTranzText(text.value) !== toParaTranzText(queued?.translation ?? item.translation) || editStage.value !== (queued?.stage ?? item.stage)
  })
  // Report one consistent snapshot per Vue update, including edits before the next IPC event.
  watch([connected, workspaceReady, () => sessionInfo.value.authenticated, () => sessionInfo.value.user?.id,
    () => sessionInfo.value.connectionEpoch, () => project.value.id, () => project.value.name,
    () => file.value.id, () => file.value.name, selected, text, editStage, dirty, workspaceTerms], reportMcpWorkspaceContext)
  const locked = computed(() => [9, -1].includes(selected.value?.stage ?? 0))
  const qualityTermExemptionPatterns = shallowRef<readonly RegExp[]>()
  const issues = computed(() => selected.value ? qualityIssues(selected.value.original, text.value, selected.value.key, terms.value, qualityTermExemptionPatterns.value) : [])
  const untranslated = computed(() => Math.max(0, file.value.total - file.value.translated - file.value.hidden))
  const draftKey = (item = selected.value) => item ? `${item.project}/${item.id}` : ''
  const pendingFor = (item: StringItem) => pendingSubmissions.value.some(job => job.item.project === item.project && job.item.id === item.id)
  function submissionQueued(stage = editStage.value) {
    if (!selected.value) return false
    const latest = pendingSubmissions.value.findLast(job => job.item.project === selected.value!.project && job.item.id === selected.value!.id)
    return !!latest && latest.translation === toParaTranzText(text.value) && latest.stage === stage
  }

  async function api<T>(action: RequestAction, payload: Record<string, unknown> = {}, requestId?: string): Promise<T> {
    const bridge = window.scKit
    if (!bridge) throw new Error('请在 Electron 应用中连接 ParaTranz')
    const generation = sessionGeneration
    const epoch = sessionInfo.value.connectionEpoch
    requestCount.value++
    try {
      const result = await bridge.request<T>(action, payload, requestId)
      if (generation !== sessionGeneration || epoch !== sessionInfo.value.connectionEpoch) throw new Error('登录已变更，此次请求结果已失效')
      if (!result.ok) {
        if (result.status === 401) sessionInfo.value.authenticated = false
        const error = new Error(result.message || '请求失败')
        Object.assign(error, { status: result.status })
        throw error
      }
      const data = result.data
      if (action === 'projects' && (!Array.isArray(data) || !data.every(validCatalogEntry))) {
        throw new Error('项目列表数据无效，请重新载入')
      }
      if (action === 'project') {
        const info = data as unknown as ProjectInfo
        if (!validCatalogEntry(info) || info.id !== payload.projectId) throw new Error('返回的项目与请求不一致，请重新载入')
      }
      if (action === 'files' && (!Array.isArray(data) || data.some(file => !validCatalogEntry(file) || file.project !== payload.projectId))) {
        throw new Error('文件列表包含无效或不属于当前项目的记录，请重新载入')
      }
      if (action === 'string' || action === 'save') {
        const item = normalizeStringItem(data)
        if (action === 'string' && (!validStringItem(item, payload.projectId) || item.id !== payload.stringId)) {
          throw new Error('ParaTranz 返回的词条与请求不一致，请重新载入')
        }
        return item as T
      }
      if (action === 'strings') {
        const response = data as unknown as StringPage
        const size = response?.pageSize ?? Number(payload.pageSize || 50)
        const requested = Number(payload.page || 1), page = response?.page ?? requested
        if (!Array.isArray(response?.results) || !Number.isSafeInteger(response.rowCount) || response.rowCount < 0 ||
          !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(size) || size < 1 || size > 800 ||
          response.results.length > size || response.results.length > response.rowCount) throw new Error('词条列表分页数据无效，请重新载入')
        const pageCount = Math.max(1, Math.ceil(response.rowCount / size))
        const expected = Math.max(0, Math.min(size, response.rowCount - (page - 1) * size))
        if ((page !== requested && !(requested > pageCount && page === pageCount)) || response.results.length !== expected) {
          throw new Error('词条分页数据不完整或已发生变化，请重新载入')
        }
        const results = response.results.map(normalizeStringItem)
        const file = payload.searchInCurrentFile === false ? 0 : payload.fileId
        if (results.some(row => !validStringItem(row, payload.projectId) ||
          (file && row.fileId && row.fileId !== file))) throw new Error('词条列表包含无效或不属于当前范围的记录，请重新载入')
        if (new Set(results.map(row => row.id)).size !== results.length) throw new Error('词条分页包含重复记录，请重新载入')
        return { ...response, page, pageSize: size, pageCount, results } as T
      }
      return data as T
    } finally { requestCount.value-- }
  }
  function normalizeStringItem(value: unknown): StringItem {
    if (!value || typeof value !== 'object') return value as StringItem
    // ParaTranz returns `file` as a numeric ID; the editor uses `fileId` plus
    // an optional expanded file object for display and scope checks.
    const item = value as Record<string, unknown>
    const file = item.file
    const nestedFile = file && typeof file === 'object' ? file as Record<string, unknown> : null
    const candidates = [item.fileId, typeof file === 'number' ? file : undefined, nestedFile?.id]
    const sourceFileId = candidates.find(candidate => typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0)
    return {
      ...item,
      ...(typeof sourceFileId === 'number' ? { fileId: sourceFileId } : {}),
      ...(typeof file === 'number' ? { file: undefined } : {}),
    } as unknown as StringItem
  }
  function stopListRequests() {
    listRequests.cancelAll()
  }
  async function listPage(payload: Record<string, unknown>, includeSort = true): Promise<StringPage> {
    return listRequests.run(id => api<StringPage>('strings', {
      ...payload, filterParams: stringFilterParams(includeSort), searchInCurrentFile: advancedFilters.value.searchInCurrentFile,
    }, id))
  }
  function remoteStringPageSize(page: StringPage, requestedPageSize: number) {
    return Number.isInteger(page.pageSize) && page.pageSize > 0
      ? Math.min(page.pageSize, 800)
      : requestedPageSize
  }
  function remoteStringPageCount(page: StringPage, requestedPageSize: number) {
    return Math.max(1, Math.ceil(Math.max(0, page.rowCount) / remoteStringPageSize(page, requestedPageSize)))
  }
  function sortFetchedStrings(rows: StringItem[], mode: string) {
    if (mode === 'key') return rows.sort((a, b) => a.key.localeCompare(b.key) || a.id - b.id)
    if (mode === 'updated') {
      return rows.map(row => ({ row, updated: Date.parse(row.updatedAt || '') || 0 }))
        .sort((a, b) => b.updated - a.updated || b.row.id - a.row.id).map(entry => entry.row)
    }
    return rows.sort((a, b) => b.original.length - a.original.length)
  }
  function listQuery() {
    return { projectId: project.value.id, fileId: fileId.value, stage: stageFilter.value, text: search.value, searchMode: searchMode.value }
  }
  async function clientSortedPage(sequence: number, retained?: StringItem, force = false): Promise<StringPage | undefined> {
    const key = sortedStringsQueryKey()
    let all = !force && clientSortedStringsCache.value?.key === key ? clientSortedStringsCache.value.items : undefined
    if (!all) {
      const query = { ...listQuery(), pageSize: 800 }
      const first = await listPage({ ...query, page: 1 }, false)
      if (sequence !== listSequence) return
      if (!allFilesScope.value && first.rowCount > globalSortLimit) {
        throw new Error(`单文件全局排序最多处理 ${globalSortLimit.toLocaleString()} 条词条，请先按状态或搜索缩小范围。`)
      }
      try {
        const rows = await collectStringPages(first, page => listPage({ ...query, page }, false), () => sequence === listSequence,
          (finished, count) => { listProgress.value = `已读取 ${finished} / ${count} 页，正在整理排序` })
        if (!rows || sequence !== listSequence) return
        all = sortFetchedStrings(rows, sort.value)
      } catch (reason) {
        if (sequence === listSequence) stopListRequests()
        throw reason
      }
      clientSortedStringsCache.value = { key, items: all }
    }
    const size = pageSize.value, count = Math.max(1, Math.ceil(all.length / size))
    let target = page.value
    if (retained) {
      const index = all.findIndex(item => item.id === retained.id && item.project === retained.project)
      if (index >= 0) target = Math.floor(index / size) + 1
      else notice.value = '当前筛选结果不包含此前选中的词条。'
    }
    target = Math.max(1, Math.min(target, count))
    return { results: all.slice((target - 1) * size, target * size), page: target, pageCount: count, rowCount: all.length, pageSize: size }
  }
  async function remotePage(sequence: number, retained?: StringItem): Promise<StringPage | undefined> {
    const query = listQuery(), size = pageSize.value
    let target = page.value
    if (retained) {
      let offset = 0, found = false
      const first = await listPage({ ...query, pageSize: 800, page: 1 })
      if (sequence !== listSequence) return
      if (!allFilesScope.value && first.rowCount > globalSortLimit) throw new Error(`定位原选中词条需要扫描超过 ${globalSortLimit.toLocaleString()} 条记录，请先缩小筛选范围。`)
      const count = remoteStringPageCount(first, 800)
      for (let number = 1; number <= count; number++) {
        const data = number === 1 ? first : await listPage({ ...query, pageSize: 800, page: number })
        if (sequence !== listSequence) return
        listProgress.value = `正在定位所选词条：${number} / ${count} 页`
        const match = data.results.findIndex(item => item.id === retained.id && item.project === retained.project)
        if (match >= 0) {
          found = true
          target = Math.floor((offset + match) / size) + 1
          const start = (target - 1) * size, end = Math.min(start + size, data.rowCount)
          // A scan page can already contain the entire display page.
          if (start >= offset && end <= offset + data.results.length && end > offset + match) {
            return { results: data.results.slice(start - offset, end - offset), page: target, pageSize: size,
              rowCount: data.rowCount, pageCount: Math.max(1, Math.ceil(data.rowCount / size)) }
          }
          break
        }
        offset += remoteStringPageSize(first, 800)
      }
      if (!found) notice.value = '当前筛选结果不包含此前选中的词条。'
    }
    const requested = await listPage({ ...query, page: target, pageSize: size })
    if (sequence !== listSequence) return
    const last = Math.max(1, requested.pageCount)
    if (!requested.results.length && target > last) return listPage({ ...query, page: last, pageSize: size })
    return requested
  }
  function choose(item: StringItem | null, clearTranslation = false) {
    ++selectionSequence
    blankVerification = null
    detachedNeighbors.value = null
    changing = true
    translationDisplayCleared.value = false
    selected.value = item
    const draft = item ? drafts.value[draftKey(item)] : undefined
    // Only an explicit deletion may hide a remote translation. Legacy blank drafts
    // carry no intent and must survive navigation until the user edits or discards them.
    const blankDraft = !!draft && !draft.intentionalEmpty && !draft.translation.trim()
    const blankDraftWithRemoteTranslation = blankDraft && !!item?.translation.trim()
    const visibleDraft = blankDraft ? undefined : draft
    text.value = toParaTranzText(visibleDraft?.translation ?? item?.translation ?? '')
    editStage.value = visibleDraft?.stage ?? item?.stage ?? 0
    // A stage-0 list row can omit its translation; confirm blank entries by ID
    // before treating the editor as empty or allowing a blank submission.
    if (item && item.stage === 0 && !visibleDraft && connected.value && sessionInfo.value.authenticated && !text.value.trim()) {
      translationDisplayCleared.value = true
      blankVerification = 'pending'
      draftStatus.value = '正在核对远端译文…'
      void confirmBlankUntranslatedItem(item, selectionSequence)
    // Clearing after submit must not hide the next entry's translation or prefilled draft.
    } else if (clearTranslation && item && !draft && !text.value) {
      text.value = ''
      translationDisplayCleared.value = true
      draftStatus.value = '译文框已清空'
    } else draftStatus.value = blankDraftWithRemoteTranslation
      ? '已显示远端译文（本地空草稿仍保留）'
      : draft ? '已恢复本地草稿' : ''
    changing = false
    scheduleAux()
    scheduleTerms()
  }
  async function confirmBlankUntranslatedItem(item: StringItem, sequence: number) {
    const previous = selected.value
    const stillVerifying = () => sequence === selectionSequence && selected.value === previous && blankVerification === 'pending'
    try {
      const latest = await api<StringItem>('string', { projectId: item.project, stringId: item.id })
      if (!stillVerifying() || pendingFor(item)) return
      blankVerification = null

      const index = items.value.findIndex(row => row.project === latest.project && row.id === latest.id)
      if (index >= 0) items.value[index] = latest
      selected.value = latest

      // Keep any typing the user started while the verification request was in flight.
      if (!translationDisplayCleared.value || text.value.trim()) return
      const draft = drafts.value[draftKey(latest)]
      const blankDraft = !!draft && !draft.intentionalEmpty && !draft.translation.trim()
      const visibleDraft = blankDraft ? undefined : draft
      changing = true
      text.value = toParaTranzText(visibleDraft?.translation ?? latest.translation ?? '')
      editStage.value = visibleDraft?.stage ?? latest.stage ?? 0
      translationDisplayCleared.value = !visibleDraft && !text.value.trim()
      draftStatus.value = text.value.trim()
        ? blankDraft ? '已显示远端译文（本地空草稿仍保留）' : visibleDraft ? '已恢复本地草稿' : '已加载远端译文'
        : '远端译文为空；译文框已清空'
      changing = false
    } catch {
      if (stillVerifying() && translationDisplayCleared.value) {
        blankVerification = 'failed'
        draftStatus.value = '远端译文读取失败，已阻止空提交'
      }
    }
  }
  function restoreClearedTranslation() {
    const item = selected.value
    if (!translationDisplayCleared.value || !item) return
    if (blankVerification) {
      error.value = blankVerification === 'pending' ? '正在核对远端译文，请稍后重试。' : '无法确认远端译文，请重新载入词条后再修改状态。'
      return
    }
    changing = true
    translationDisplayCleared.value = false
    const draft = drafts.value[draftKey(item)]
    const visible = draft?.intentionalEmpty || draft?.translation.trim() ? draft : undefined
    text.value = toParaTranzText(visible?.translation ?? item.translation ?? '')
    editStage.value = visible?.stage ?? item.stage ?? 0
    draftStatus.value = visible ? '已恢复本地草稿' : ''
    changing = false
  }
  // Publish only confirmed writes. Comparing inside the queue also coalesces
  // an autosave and a navigation flush that arrive while the disk is busy.
  async function persistDraft(item: StringItem, translation: string, stage: number, remove = false, onlyIf?: Draft | null) {
    translation = toParaTranzText(translation)
    const { user, connectionEpoch } = sessionInfo.value
    const accountId = user?.id, generation = sessionGeneration, key = draftKey(item)
    if (!accountId) { draftStatus.value = '草稿保存失败：请先登录'; return false }
    const current = () => generation === sessionGeneration && sessionInfo.value.user?.id === accountId && sessionInfo.value.connectionEpoch === connectionEpoch
    const write = async () => {
      if (!current()) throw new Error('登录已变更，未写入草稿')
      const previous = drafts.value[key]
      // null means the entry had no draft when the prefill joined the queue.
      // Cleanup of an older version is a no-op, but stale writes must fail.
      if (onlyIf !== undefined && (previous ?? null) !== onlyIf) {
        if (remove) return
        throw new Error('本机草稿已变化，已跳过预填充')
      }
      const intentionalEmpty = !translation.trim()
      if (remove ? !previous : previous?.translation === translation && previous.stage === stage &&
        (!intentionalEmpty || previous.intentionalEmpty)) return
      const draft: Draft = { translation, stage, updatedAt: new Date().toISOString(), ...(intentionalEmpty && !remove ? { intentionalEmpty: true } : {}) }
      await api('draft', {
        accountId, expectedConnectionEpoch: connectionEpoch, projectId: item.project, stringId: item.id, ...draft, remove,
        expectedDraftUpdatedAt: previous?.updatedAt ?? null, expectedDraftTranslation: previous?.translation ?? null, expectedDraftStage: previous?.stage ?? null,
      })
      if (!current()) return
      if (drafts.value[key] !== previous) {
        if (onlyIf && remove) return
        throw new Error('本机草稿已变化，请重新载入词条并核对')
      }
      if (remove) delete drafts.value[key]
      else drafts.value[key] = draft
    }
    const pending = draftWrites.then(write)
    draftWrites = pending.catch(() => {})
    try {
      await pending
      if (current() && draftKey() === key && (remove ? !drafts.value[key] && !dirty.value : text.value === translation && editStage.value === stage)) {
        draftStatus.value = remove ? '' : '草稿已保存到本地'
      }
      return current()
    } catch (reason) {
      if (current() && draftKey() === key) draftStatus.value = `草稿保存失败：${(reason as Error).message}`
      return false
    }
  }
  async function savePrefillDraft(item: StringItem, translation: string, expectedDraftVersion?: string | null) {
    const normalized = toParaTranzText(translation), current = selected.value?.project === item.project && selected.value.id === item.id
    const previous = drafts.value[draftKey(item)] ?? null
    if (expectedDraftVersion !== undefined &&
      ((previous?.updatedAt ?? null) !== expectedDraftVersion ||
        (current && dirty.value) || !!item.translation.trim())) {
      throw new Error('翻译期间已有新的人工编辑或草稿，已跳过此词条')
    }
    const wasClean = current && !dirty.value
    if (!await persistDraft(item, normalized, 0, false, previous)) {
      if ((drafts.value[draftKey(item)] ?? null) !== previous) throw new Error('本机草稿已变化，已跳过预填充')
      throw new Error(current && draftStatus.value || '本机草稿保存失败')
    }
    const draft = drafts.value[draftKey(item)]
    if (!draft || draft.translation !== normalized || draft.stage !== 0) throw new Error('本地草稿已变化，已停止保存此词条')
    if (wasClean && selected.value?.project === item.project && selected.value.id === item.id && !dirty.value) {
      changing = true
      translationDisplayCleared.value = false
      text.value = normalized
      editStage.value = 0
      changing = false
    }
    return draft
  }
  function verifySaved(item: StringItem, saved: StringItem, translation: string, stage: number) {
    if (!validStringItem(saved, item.project) || saved.id !== item.id ||
      toParaTranzText(saved.translation) !== translation || saved.stage !== stage) {
      throw new Error('ParaTranz 返回的词条、译文或状态与提交内容不一致，请重新读取并核对历史后再操作。')
    }
  }
  function updateSavedRow(saved: StringItem, sameSelection: boolean, fallbackFileId = fileId.value) {
    suggestionsCache.clear(); disputedStringsCache.clear()
    if (!inCurrentScope(saved, fallbackFileId)) return
    updateSortedViewAfterSave(saved, sameSelection)
    const index = items.value.findIndex(row => row.project === saved.project && row.id === saved.id)
    if (index < 0) return
    const stages = advancedFilters.value.stages
    if ((stageFilter.value === null || saved.stage === stageFilter.value) && (!stages.length || stages.includes(saved.stage))) {
      items.value[index] = saved
      return
    }
    if (sameSelection) {
      const rows = visibleItems.value, at = rows.findIndex(row => row.id === saved.id)
      detachedNeighbors.value = { previousId: rows[at - 1]?.id, nextId: rows[at + 1]?.id, index: at, page: page.value }
    }
    items.value.splice(index, 1)
    selectedIds.value = selectedIds.value.filter(id => id !== saved.id)
    rowCount.value = Math.max(0, rowCount.value - 1)
    pageCount.value = Math.max(1, Math.ceil(rowCount.value / pageSize.value))
  }
  function ownsPrefill(item: StringItem, draft: Draft) {
    return drafts.value[draftKey(item)] === draft && draft.stage === 0 &&
      (draftKey() !== draftKey(item) || (toParaTranzText(text.value) === draft.translation && editStage.value === draft.stage))
  }
  async function savePrefillToParaTranz(item: StringItem, draft: Draft, retry = false) {
    if (!connected.value || !sessionInfo.value.authenticated) throw new Error('请先登录 ParaTranz')
    if ([9, -1].includes(item.stage)) throw new Error('此词条已锁定，无法保存')
    const accountId = sessionInfo.value.user?.id, connectionEpoch = sessionInfo.value.connectionEpoch
    if (!accountId) throw new Error('请重新登录后提交')
    const key = draftKey(item), translation = draft.translation
    if (!ownsPrefill(item, draft)) throw new Error('预填充草稿已被修改，不再提交此词条')
    // A lost acknowledgement can mean the first PUT succeeded. Only retry a
    // write against the original remote version, never against intervening edits.
    let saved: StringItem | undefined
    if (retry) {
      const latest = await api<StringItem>('string', { projectId: item.project, stringId: item.id })
      if (!ownsPrefill(item, draft)) throw new Error('预填充草稿已被修改，不再提交此词条')
      if (latest.id !== item.id || latest.project !== item.project || latest.original !== item.original) {
        throw new Error('词条原文已变化，请重新读取后核对')
      }
      if (toParaTranzText(latest.translation) === translation && latest.stage === 0) saved = latest
      else if (latest.translation !== item.translation || latest.stage !== item.stage || latest.updatedAt !== item.updatedAt) {
        throw new Error('远端词条已变化，请重新读取后核对')
      }
    }
    saved ??= await api<StringItem>('save', {
      projectId: item.project, stringId: item.id, translation, stage: 0, rejectConflict: retry,
      expectedUserId: accountId, expectedConnectionEpoch: connectionEpoch, expectedUpdatedAt: item.updatedAt ?? null,
      expectedTranslation: item.translation, expectedStage: item.stage, expectedOriginal: item.original,
      expectedDraftUpdatedAt: draft.updatedAt, expectedDraftTranslation: draft.translation, expectedDraftStage: draft.stage,
    })
    verifySaved(item, saved, translation, 0)
    const sameSelection = draftKey() === key
    updateSavedRow(saved, sameSelection, item.fileId)
    if (sameSelection) selected.value = saved
    if (ownsPrefill(item, draft)) {
      if (!await persistDraft(saved, '', 0, true, draft)) throw new Error('译文已上传，但本地草稿清理失败')
    } else if (sameSelection && dirty.value) {
      if (!await persistDraft(saved, text.value, editStage.value)) throw new Error('译文已上传，但后续输入保存失败')
    }
    // Refresh the server-owned order once, after the prefill queue drains.
    return saved
  }
  async function flushDraft(strict = false) {
    clearTimeout(draftTimer)
    const sequence = selectionSequence
    await draftWrites
    while (sequence === selectionSequence && selected.value && !translationDisplayCleared.value) {
      const item = selected.value, translation = text.value, stage = editStage.value
      const draft = drafts.value[draftKey(item)]
      let persisted = true
      if (dirty.value || (pendingFor(item) && (translation !== toParaTranzText(item.translation) || stage !== item.stage))) {
        persisted = await persistDraft(item, translation, stage)
      }
      else if (!pendingFor(item) && draft && (draft.intentionalEmpty || draft.translation.trim())) {
        persisted = await persistDraft(item, '', 0, true, draft)
      }
      if (strict && !persisted) throw new Error(draftStatus.value || '本地草稿保存失败')
      if (translation === text.value && stage === editStage.value) break
      clearTimeout(draftTimer)
    }
  }
  async function select(item: StringItem, clearTranslation = false) {
    if (listBusy.value || initializing.value || reloadBusy.value || selected.value?.id === item.id) return
    const sequence = ++selectionSequence
    try { await flushDraft(true) } catch (reason) { error.value = (reason as Error).message; return }
    if (sequence !== selectionSequence || listBusy.value || initializing.value || reloadBusy.value) return
    choose(item, clearTranslation)
  }
  function setSaveStage(stage: number) {
    if (!selected.value || listBusy.value || initializing.value || reloadBusy.value || locked.value || ![0, 1, 2, 3, 5].includes(stage)) return
    restoreClearedTranslation()
    if (translationDisplayCleared.value) return
    preferredStage = stage
    editStage.value = stage
  }
  function input(value: string) {
    if (listBusy.value || initializing.value || reloadBusy.value || locked.value) return
    // Only an explicit status choice carries over, and only when editing a
    // clean entry. Merely browsing must never create a new draft.
    const usePreference = preferredStage !== null && !dirty.value && !drafts.value[draftKey()] && !submissionQueued()
    translationDisplayCleared.value = false
    text.value = toParaTranzText(value)
    if (usePreference && preferredStage !== null && value.trim()) editStage.value = preferredStage
    else if (editStage.value === 0 && value.trim() && preferredStage !== 0) editStage.value = 1
    if (editStage.value === 1 && !value.trim()) editStage.value = 0
  }
  watch([text, editStage], () => {
    if (changing || !selected.value || translationDisplayCleared.value) return
    clearTimeout(draftTimer)
    const save = dirty.value || pendingFor(selected.value)
    draftStatus.value = save ? '正在保存草稿…' : ''
    // Reconcile with the latest input after any slow write, including undo to the remote value.
    if (save || drafts.value[draftKey()]) draftTimer = setTimeout(() => { void flushDraft() }, 450)
  }, { flush: 'sync' })

  async function loadStrings(preferredId?: number, retainedSelection?: StringItem, edge: 'first' | 'last' | 'retain' | number = 'first', clearTranslation = false, force = true) {
    // An explicit load already includes the current search. A pending timer
    // must not start it again and reset a subsequent manual selection.
    clearTimeout(searchTimer)
    const sequence = ++listSequence
    stopListRequests()
    listBusy.value = true; listProgress.value = ''; error.value = ''
    try {
      await flushDraft(true)
      if (!connected.value || sequence !== listSequence) return false
      let data: StringPage | undefined
      if (sort.value === 'length' || (!force && clientSortedStringsCache.value?.key === sortedStringsQueryKey())) {
        data = await clientSortedPage(sequence, retainedSelection, force)
      } else {
        try { data = await remotePage(sequence, retainedSelection) }
        catch (reason) {
          if (sequence !== listSequence || serviceErrorStatus(reason) !== 405 || !['key', 'updated'].includes(sort.value)) throw reason
          data = await clientSortedPage(sequence, retainedSelection, true)
        }
      }
      if (!data || sequence !== listSequence) return false
      items.value = data.results; rowCount.value = data.rowCount; pageCount.value = Math.max(1, data.pageCount); page.value = data.page
      selectedIds.value = []
      displayedList = captureListControls()
      if (sort.value === 'updated') updatedSortNeedsRefresh = false
      const rows = visibleItems.value
      if (edge !== 'retain') {
        choose(rows.find(item => item.id === preferredId) || (edge === 'last' ? rows.at(-1) : rows[typeof edge === 'number' ? edge : 0]) || null, clearTranslation)
      }
      return true
    } catch (reason) {
      if (sequence === listSequence) {
        restoreDisplayedList()
        error.value = (reason as Error).message
      }
      return false
    } finally { if (sequence === listSequence) { listBusy.value = false; listProgress.value = '' } }
  }
  function cancelListLoad(silent = false) {
    if (!listBusy.value) return
    ++listSequence
    stopListRequests()
    listBusy.value = false
    listProgress.value = ''
    if (!silent) restoreDisplayedList()
    notice.value = silent ? '' : '已停止加载词条列表。'
  }
  let displayedList: ReturnType<typeof captureListControls> | undefined
  function captureListControls() {
    return {
      projectId: project.value.id, fileId: fileId.value, page: page.value, size: pageSize.value,
      stage: stageFilter.value, filters: cloneAdvancedFilters(advancedFilters.value),
      search: search.value, mode: searchMode.value, sort: sort.value,
    }
  }
  function restoreListControls(view: ReturnType<typeof captureListControls>) {
    suppressFilterWatch = true
    page.value = view.page; pageSize.value = view.size
    stageFilter.value = view.stage; advancedFilters.value = view.filters
    search.value = view.search; searchMode.value = view.mode; sort.value = view.sort
    void nextTick(() => { suppressFilterWatch = false })
  }
  // A failed page or filter request must not relabel the rows still on screen.
  function restoreDisplayedList() {
    if (displayedList?.projectId === project.value.id && displayedList.fileId === fileId.value) restoreListControls(displayedList)
  }
  function checkpointView() {
    const session = sessionGeneration, previous = captureListControls()
    const previousFile = file.value, cache = clientSortedStringsCache.value
    return () => {
      if (session !== sessionGeneration) return
      file.value = previousFile; fileId.value = previous.fileId; clientSortedStringsCache.value = cache
      restoreListControls(previous)
    }
  }
  async function bootstrap(projectId: number, newFileId: number, query?: { text: string; searchMode: 'key' | 'original'; item?: StringItem }) {
    if (!sessionInfo.value.authenticated || initializing.value && connected.value) return
    try { await flushDraft(true) } catch (reason) { error.value = (reason as Error).message; return }
    const rollback = checkpointView(), session = sessionGeneration
    const previous = { project: project.value, files: files.value, legacy: legacyDraftCount.value, drafts: drafts.value,
      selected: selected.value, checked: selectedIds.value, ready: workspaceReady.value }
    clearAuxiliaryCache()
    clientSortedStringsCache.value = null
    initializing.value = true; error.value = ''
    try {
      const accountId = sessionInfo.value.user?.id
      const scope = { accountId, projectId, expectedConnectionEpoch: sessionInfo.value.connectionEpoch }
      const pendingKeys = new Set(pendingSubmissions.value.map(job => draftKey(job.item)))
      const [newProject, newFiles, localDrafts, legacy] = await Promise.all([
        api<ProjectInfo>('project', { projectId }), api<FileInfo[]>('files', { projectId }),
        api<Record<string, Draft>>('drafts', scope), api<{ count: number; recovery?: string }>('legacyDrafts', scope),
      ])
      if (!newFiles.length) throw new Error('项目中没有可翻译的文件')
      if (newFileId !== 0 && !newFiles.some(entry => entry.id === newFileId)) throw new Error('目标文件不可用，无法定位词条')
      // In-flight submissions can finish while a different project is opening.
      // Keep their current version (or deletion), not an older IPC snapshot.
      for (const key of pendingKeys) {
        const current = drafts.value[key]
        if (current) localDrafts[key] = current
        else delete localDrafts[key]
      }
      ++fileRefreshSequence
      project.value = newProject; files.value = newFiles; drafts.value = localDrafts; legacyDraftCount.value = legacy.count
      advancedFilters.value = emptyAdvancedFilters()
      file.value = newFileId === 0 ? aggregateFile.value : newFiles.find(entry => entry.id === newFileId) || newFiles[0]!
      fileId.value = file.value.id; connected.value = true; choose(null); page.value = 1
      if (aggregateMode.value) stageFilter.value = null
      clearTimeout(searchTimer); search.value = query?.text || ''; selectedIds.value = []
      if (query) { searchMode.value = query.searchMode; stageFilter.value = null }
      if (!await loadStrings(query?.item?.id, query?.item)) throw new Error(error.value || '打开文件已取消')
      workspaceReady.value = true
      if (legacy.recovery && legacy.recovery !== reportedRecovery) {
        draftRecovery.value = reportedRecovery = legacy.recovery
      }
      rememberFile()
    } catch (reason) {
      if (session !== sessionGeneration) return
      rollback()
      project.value = previous.project; files.value = previous.files; drafts.value = previous.drafts; legacyDraftCount.value = previous.legacy
      selectedIds.value = previous.checked; workspaceReady.value = previous.ready
      if (selected.value !== previous.selected) choose(previous.selected)
      error.value = (reason as Error).message
    } finally { initializing.value = false }
  }
  function rememberFile() {
    try { localStorage.setItem('sckit-workspace', JSON.stringify({ projectId: project.value.id, fileId: fileId.value })) }
    catch { /* Storage availability does not determine whether a file opened. */ }
  }
  async function changeFile(id: number, recordHistory = true) {
    if (initializing.value || listBusy.value || id === fileId.value || (id !== 0 && !files.value.some(entry => entry.id === id))) return
    const previousLocation = recordHistory ? captureWorkspaceLocation() : null
    error.value = ''
    try { await flushDraft(true) } catch (reason) { error.value = (reason as Error).message; return }
    const rollback = checkpointView()
    clientSortedStringsCache.value = null; fileId.value = id; file.value = id === 0 ? aggregateFile.value : files.value.find(entry => entry.id === id) || file.value
    if (aggregateMode.value) stageFilter.value = null
    page.value = 1
    if (!await loadStrings()) { rollback(); return }
    rememberWorkspaceLocation(previousLocation, { projectId: project.value.id, fileId: id })
    rememberFile()
  }
  async function openFile(projectId: number, id: number, recordHistory = true) {
    if (initializing.value || listBusy.value || reloadBusy.value) return false
    if (!connected.value || !sessionInfo.value.authenticated) throw new Error('请先登录 ParaTranz')
    if (workspaceReady.value && project.value.id === projectId && fileId.value === id) return true
    const previousLocation = recordHistory ? captureWorkspaceLocation() : null
    error.value = ''
    if (workspaceReady.value && project.value.id === projectId) await changeFile(id, false)
    else await bootstrap(projectId, id)
    if (error.value) throw new Error(error.value)
    if (!workspaceReady.value || project.value.id !== projectId || fileId.value !== id) return false
    rememberWorkspaceLocation(previousLocation, { projectId, fileId: id })
    return true
  }
  let fileRefreshSequence = 0
  async function refreshFiles() {
    if (!connected.value) return
    const projectId = project.value.id, sequence = ++fileRefreshSequence, previous = files.value
    const refreshed = await api<FileInfo[]>('files', { projectId })
    if (sequence !== fileRefreshSequence || project.value.id !== projectId || files.value !== previous) return
    files.value = refreshed
    file.value = aggregateMode.value ? aggregateFile.value : refreshed.find(entry => entry.id === fileId.value) || file.value
  }
  async function openString(projectId: number, stringId: number, recordHistory = true) {
    if (initializing.value || listBusy.value || reloadBusy.value) return false
    if (!connected.value || !sessionInfo.value.authenticated) throw new Error('请先登录 ParaTranz')
    const previousLocation = recordHistory ? captureWorkspaceLocation() : null
    reloadBusy.value = true; openingString = true; error.value = ''; notice.value = ''
    const rollback = checkpointView()
    clearTimeout(searchTimer)
    try {
      const item = await api<StringItem>('string', { projectId, stringId })
      if (!item || item.id !== stringId || item.project !== projectId) throw new Error('未找到目标词条')
      const targetFileId = item.fileId || item.file?.id
      if (!targetFileId) throw new Error('目标词条缺少文件信息，无法定位')
      await flushDraft(true)
      if (!workspaceReady.value || project.value.id !== projectId) {
        await bootstrap(projectId, targetFileId, { text: item.key, searchMode: 'key', item })
        if (error.value) throw new Error(error.value)
      } else {
        const targetFile = files.value.find(entry => entry.id === targetFileId)
        if (!targetFile) throw new Error('目标文件不可用，无法定位词条')
        fileId.value = targetFileId; file.value = targetFile
        advancedFilters.value = emptyAdvancedFilters()
        clientSortedStringsCache.value = null
        stageFilter.value = null; searchMode.value = 'key'; search.value = item.key; page.value = 1
        await nextTick()
        if (!await loadStrings(item.id, item)) throw new Error(error.value || '定位词条已取消')
      }
      choose(item)
      rememberWorkspaceLocation(previousLocation, { projectId, fileId: targetFileId, stringId: item.id })
      rememberFile()
      return true
    } catch (reason) { rollback(); throw reason }
    finally { openingString = false; reloadBusy.value = false }
  }
  async function openOccurrences(projectId: number, original: string) {
    if (initializing.value || listBusy.value || reloadBusy.value) return false
    if (!connected.value || !sessionInfo.value.authenticated) throw new Error('请先登录 ParaTranz')
    const query = original.trim()
    if (!query) throw new Error('请输入要查询的原文')
    if (new TextEncoder().encode(query).length > 1000) throw new Error('原文过长，请选择较短的片段查询（最多 1000 UTF-8 字节）')
    const previousLocation = captureWorkspaceLocation(), rollback = checkpointView()
    reloadBusy.value = true; openingString = true; error.value = ''; notice.value = ''
    clearTimeout(searchTimer)
    try {
      await flushDraft(true)
      sort.value = 'default'
      advancedFilters.value = emptyAdvancedFilters()
      await nextTick()
      if (!workspaceReady.value || project.value.id !== projectId) {
        await bootstrap(projectId, 0, { text: query, searchMode: 'original' })
      } else {
        clientSortedStringsCache.value = null
        fileId.value = 0; file.value = aggregateFile.value
        stageFilter.value = null; searchMode.value = 'original'; search.value = query; page.value = 1
        await nextTick()
        if (!await loadStrings()) throw new Error(error.value || '查询已取消')
      }
      if (error.value) throw new Error(error.value)
      rememberWorkspaceLocation(previousLocation)
      rememberFile()
      return true
    } catch (reason) { rollback(); throw reason }
    finally { openingString = false; reloadBusy.value = false }
  }
  async function goBack() {
    const previous = navigationHistory.value.at(-1)
    if (!previous || initializing.value || listBusy.value || reloadBusy.value) return false
    let retained: StringItem | undefined
    let restored = false
    if (previous.stringId) {
      restored = await openString(previous.projectId, previous.stringId, false)
      retained = selected.value || undefined
    } else {
      restored = await openFile(previous.projectId, previous.fileId, false)
    }
    if (restored) {
      // Opening a linked string uses a temporary key search. Restore the exact
      // view the user came from before loading its original result page.
      openingString = true
      const rollback = checkpointView()
      try {
        clearTimeout(searchTimer)
        error.value = ''
        fileId.value = previous.fileId
        file.value = previous.fileId === 0
          ? aggregateFile.value
          : files.value.find(entry => entry.id === previous.fileId) || file.value
        stageFilter.value = previous.stageFilter
        searchMode.value = previous.searchMode
        search.value = previous.search
        sort.value = previous.sort
        pageSize.value = previous.pageSize
        page.value = previous.page
        advancedFilters.value = cloneAdvancedFilters(previous.advancedFilters)
        clientSortedStringsCache.value = null
        await nextTick()
        restored = await loadStrings(previous.stringId, retained)
        if (!restored) rollback()
      } finally { openingString = false }
      if (restored) rememberFile()
    }
    if (restored) navigationHistory.value = navigationHistory.value.slice(0, -1)
    return restored
  }
  function filter(stage: number | null) {
    clearTimeout(searchTimer)
    advancedFilters.value = { ...advancedFilters.value, stages: [] }
    stageFilter.value = stage; page.value = 1
    return loadStrings()
  }
  function applyAdvancedFilters(filters: AdvancedStringFilters, nextSort = sort.value) {
    advancedFilters.value = cloneAdvancedFilters(filters)
    stageFilter.value = null
    const sortChanged = sort.value !== nextSort
    sort.value = nextSort
    page.value = 1
    clientSortedStringsCache.value = null
    if (!sortChanged) void loadStrings()
  }
  function clearFilters() {
    clearTimeout(searchTimer)
    suppressFilterWatch = true
    search.value = ''; searchMode.value = 'text'; stageFilter.value = null
    advancedFilters.value = emptyAdvancedFilters(); sort.value = 'default'; page.value = 1
    clientSortedStringsCache.value = null
    void nextTick(() => { suppressFilterWatch = false; void loadStrings(selected.value?.id) })
  }
  watch([search, searchMode], (_value, previous) => {
    clearTimeout(searchTimer)
    if (!workspaceReady.value || initializing.value || openingString || suppressFilterWatch) return
    if (listBusy.value) cancelListLoad(true)
    const preserve = !search.value.trim() && !!previous?.[0] ? selected.value || undefined : undefined
    searchTimer = setTimeout(() => { page.value = 1; void loadStrings(preserve?.id, preserve) }, 350)
  })
  watch(sort, () => { if (openingString || suppressFilterWatch) return; page.value = 1; void loadStrings(selected.value?.id) })
  async function paginate(newPage: number, edge: 'first' | 'last' | number = 'first', clearTranslation = false) { if (listBusy.value) return; page.value = Math.max(1, Math.min(newPage, pageCount.value)); await loadStrings(undefined, undefined, edge, clearTranslation, false) }
  async function changePageSize(size: number) {
    if (listBusy.value || !Number.isSafeInteger(size) || size < 1 || size > 800 || size === pageSize.value) return
    pageSize.value = size; page.value = 1
    await loadStrings(undefined, undefined, 'first', false, false)
  }

  async function loadTerms(force = false): Promise<void> {
    if (force) { auxiliaryCacheVersion.value++; termsCache.clear(); ++termsSequence; termsLoaded = false; termsRequest = undefined }
    const item = selected.value, sequence = termsSequence
    if (!item || !connected.value) { termsBusy.value = false; return }
    if (termsRequest?.sequence === sequence) return termsRequest.promise
    if (termsLoaded && !force) return
    const key = auxiliaryKey(item), cached = termsCache.read(key)
    if (cached !== undefined) { terms.value = cached; termsLoaded = true; termsBusy.value = false; termsError.value = ''; return }
    termsBusy.value = true; termsError.value = ''
    const promise = (async () => {
      try {
        const data = await termsCache.load(key, () => api<Term[]>('terms', { projectId: item.project, stringId: item.id }))
        if (sequence === termsSequence) { terms.value = data; termsLoaded = true }
      } catch (reason) { if (sequence === termsSequence) termsError.value = (reason as Error).message }
      finally { if (sequence === termsSequence) { termsBusy.value = false; termsRequest = undefined } }
    })()
    termsRequest = { sequence, promise }
    await promise
    if (termsRequest?.sequence === sequence) termsRequest = undefined
    if (force) scheduleNextPrefetch()
  }
  function termsFor(item: StringItem): Promise<Term[]> {
    return termsCache.load(auxiliaryKey(item), () => api<Term[]>('terms', { projectId: item.project, stringId: item.id }))
  }
  function scheduleTerms() {
    ++termsSequence
    terms.value = []; termsError.value = ''; termsLoaded = false; termsRequest = undefined
    termsBusy.value = !!selected.value
    if (selected.value) void loadTerms()
  }
  async function loadSuggestions(force = false): Promise<void> {
    if (force) { auxiliaryCacheVersion.value++; suggestionsCache.clear(); ++auxSequence; suggestionsLoaded = false; suggestionsRequest = undefined }
    const item = selected.value, sequence = auxSequence
    if (!item || !connected.value) return
    if (suggestionsRequest?.sequence === sequence) return suggestionsRequest.promise
    if (suggestionsLoaded) return
    const key = auxiliaryKey(item), cached = suggestionsCache.read(key)
    if (cached !== undefined) { suggestions.value = cached; suggestionsLoaded = true; suggestionsBusy.value = false; suggestionsError.value = ''; return }
    suggestionsBusy.value = true; suggestionsError.value = ''
    const promise = (async () => {
      try {
        const matched = await suggestionsFor(item)
        if (sequence === auxSequence && selected.value && auxiliaryKey(selected.value) === key) { suggestions.value = matched; suggestionsLoaded = true }
      } catch (reason) { if (sequence === auxSequence) suggestionsError.value = (reason as Error).message }
      finally { if (sequence === auxSequence) { suggestionsBusy.value = false; suggestionsRequest = undefined } }
    })()
    suggestionsRequest = { sequence, promise }
    await promise
    if (suggestionsRequest?.sequence === sequence) suggestionsRequest = undefined
    if (force) scheduleNextPrefetch()
  }
  async function suggestionsFor(item: StringItem, source = item.original): Promise<Suggestion[]> {
    const snapshot = { ...item }
    const rows = await suggestionsCache.load(auxiliaryKey(snapshot), () => fetchSuggestions(snapshot))
    // A selection or edited input must be ranked before taking the top N.
    return source === snapshot.original ? rows : matchSuggestions(rows, source)
  }
  async function fetchSuggestions(item: StringItem) {
    const [data, disputed] = await Promise.all([
      api<Suggestion[]>('suggestions', { projectId: item.project, stringId: item.id }),
      fetchDisputedStrings(item).catch(() => []),
    ])
    const candidates = new Map(data.map(suggestion => [suggestion.id, suggestion]))
    for (const entry of disputed) {
      if (entry.id === item.id || !entry.translation.trim()) continue
      const existing = candidates.get(entry.id)
      candidates.set(entry.id, existing ? { ...existing, stage: 2 } : {
        id: entry.id, key: entry.key, original: entry.original, translation: entry.translation,
        matching: 0, stage: 2, project: { id: entry.project, name: project.value.name },
        file: entry.file || { id: entry.fileId || item.fileId || item.file?.id || fileId.value, name: stringFileName(entry), project: entry.project },
        user: entry.user, updatedAt: entry.updatedAt || undefined,
      })
    }
    return matchSuggestions([...candidates.values()], item.original)
  }
  async function fetchDisputedStrings(item: StringItem): Promise<StringItem[]> {
    const sourceFileId = item.fileId || item.file?.id || (project.value.id === item.project ? fileId.value : 0)
    if (!sourceFileId) return []
    return disputedStringsCache.load(`${item.project}/${sourceFileId}`, async () => {
      const pageSize = 800
      const first = await api<StringPage>('strings', { projectId: item.project, fileId: sourceFileId, page: 1, pageSize, stage: 2 })
      const entries = [...first.results]
      for (let page = 2; page <= first.pageCount; page++) {
        const next = await api<StringPage>('strings', { projectId: item.project, fileId: sourceFileId, page, pageSize, stage: 2 })
        entries.push(...next.results)
      }
      return entries.filter(entry => entry.stage === 2)
    })
  }
  function clearAuxiliaryCache() {
    auxiliaryCacheVersion.value++
    clearTimeout(prefetchTimer); ++prefetchSequence
    termsCache.clear(); suggestionsCache.clear(); disputedStringsCache.clear()
  }
  function scheduleNextPrefetch() {
    clearTimeout(prefetchTimer)
    const sequence = ++prefetchSequence, item = selected.value
    if (disposed || !item || !connected.value || !sessionInfo.value.authenticated || listBusy.value || initializing.value || reloadBusy.value) return
    // Finish foreground requests first so background work cannot delay this entry.
    void Promise.allSettled([loadTerms(), loadSuggestions()]).then(() => {
      if (sequence !== prefetchSequence || disposed || !connected.value || !sessionInfo.value.authenticated) return
      prefetchTimer = setTimeout(() => { void prefetchNext(sequence).catch(() => {}) }, 120)
    })
  }
  async function prefetchNext(sequence: number) {
    const valid = () => !disposed && sequence === prefetchSequence && connected.value && sessionInfo.value.authenticated && !listBusy.value && !initializing.value && !reloadBusy.value
    if (!valid()) return
    let next = nextLocalItem.value
    if (!next && page.value < pageCount.value) {
      const cache = clientSortedStringsCache.value
      if (cache?.key === sortedStringsQueryKey()) next = cache.items[page.value * pageSize.value]
      else if (sort.value !== 'length') {
        const data = await listPage({ ...listQuery(), page: page.value + 1, pageSize: pageSize.value })
        if (!valid()) return
        next = data.results[0]
      }
    }
    if (!next || !valid()) return
    const upcoming = next, key = auxiliaryKey(upcoming)
    await Promise.allSettled([
      termsCache.load(key, () => api<Term[]>('terms', { projectId: upcoming.project, stringId: upcoming.id })),
      suggestionsFor(upcoming),
    ])
  }
  watch([selected, nextLocalItem, sort, page, pageSize, stageFilter, search, searchMode, fileId, listBusy, initializing, reloadBusy], scheduleNextPrefetch)
  watch([connected, () => sessionInfo.value.authenticated, () => sessionInfo.value.user?.id, () => sessionInfo.value.mode, () => sessionInfo.value.connectionEpoch], () => {
    clearAuxiliaryCache()
    clientSortedStringsCache.value = null
  }, { flush: 'sync' })
  async function loadHistory(force = false): Promise<void> {
    if (force) { ++historySequence; historyLoaded = false; historyRequest = undefined }
    const item = selected.value, sequence = historySequence
    if (!item || !connected.value) return
    if (historyRequest?.sequence === sequence) return historyRequest.promise
    if (historyLoaded) return
    historyBusy.value = true; historyError.value = ''
    const promise = (async () => {
      try {
        const data = await api<{ results: HistoryEntry[] } | HistoryEntry[]>('history', { projectId: item.project, stringId: item.id })
        if (sequence === historySequence) { history.value = Array.isArray(data) ? data : data.results || []; historyLoaded = true }
      } catch (reason) { if (sequence === historySequence) historyError.value = (reason as Error).message }
      finally { if (sequence === historySequence) { historyBusy.value = false; historyRequest = undefined } }
    })()
    historyRequest = { sequence, promise }
    await promise
    if (historyRequest?.sequence === sequence) historyRequest = undefined
  }
  async function loadAux(force = true) {
    if (panel.value === 'suggestions') await loadSuggestions(force)
    else if (panel.value === 'history') await loadHistory(force)
  }
  function scheduleSuggestions() {
    ++auxSequence
    suggestions.value = []; suggestionsError.value = ''
    suggestionsLoaded = false; suggestionsRequest = undefined; suggestionsBusy.value = false
    void loadSuggestions()
  }
  // Detail verification and save callbacks can replace a row without calling choose().
  watch([() => selected.value?.project, () => selected.value?.id, () => selected.value?.original],
    ([projectId, id, original], [oldProject, oldId, oldOriginal]) => {
      if (!changing && id !== undefined && id === oldId && projectId === oldProject && original !== oldOriginal) {
        scheduleSuggestions()
        scheduleTerms()
      }
    }, { flush: 'sync' })
  function scheduleAux() {
    scheduleSuggestions()
    ++historySequence
    history.value = []; historyError.value = ''
    historyLoaded = false; historyRequest = undefined; historyBusy.value = false
    if (panel.value === 'history') void loadHistory()
  }
  watch(panel, () => { void loadAux(false) })

  function activeSubmission(job: Submission) {
    return job.session === sessionGeneration && job.accountId === sessionInfo.value.user?.id && job.connectionEpoch === sessionInfo.value.connectionEpoch
  }
  async function restoreListAfterSave() {
    if (!workspaceReady.value || !connected.value || !sessionInfo.value.authenticated || listBusy.value || initializing.value || reloadBusy.value) return
    if (updatedSortNeedsRefresh && sort.value === 'updated') {
      // A delayed refresh must not navigate away from the user's latest edit.
      await loadStrings(undefined, undefined, 'retain')
    } else if (!items.value.length && (rowCount.value || page.value > pageCount.value)) {
      // The submitted entry can remain open even after its status filters it
      // out. Refill the list without replacing the editor or its undo history.
      page.value = Math.min(page.value, pageCount.value)
      if (displayedList) displayedList.page = page.value
      await loadStrings(undefined, undefined, 'retain', false, false)
    }
  }
  function save(next = true, stage?: 2 | 5, clearTranslationAfterNext = false) {
    if (!connected.value || !sessionInfo.value.authenticated || !selected.value || listBusy.value || initializing.value || reloadBusy.value || locked.value) return
    if (stage === 2 || stage === 5) {
      restoreClearedTranslation()
      if (translationDisplayCleared.value) return
      editStage.value = stage
    }
    if (![0, 1, 2, 3, 5].includes(editStage.value)) { error.value = '请选择可提交的词条状态'; return }
    if (submissionQueued()) return
    if (!dirty.value) { if (next) void move(1, clearTranslationAfterNext); return }
    const accountId = sessionInfo.value.user?.id
    if (!accountId) { error.value = '请重新登录后提交'; return }
    const item = { ...selected.value }, translation = toParaTranzText(text.value)
    const following = next ? adjacentItem(1) : undefined, sequence = selectionSequence
    const submission: Submission = {
      id: ++submissionId, item, fileId: fileId.value, accountId, translation, stage: editStage.value,
      session: sessionGeneration, connectionEpoch: sessionInfo.value.connectionEpoch,
    }
    clearTimeout(draftTimer)
    const persisted = persistDraft(item, translation, submission.stage)
      .then(ok => ok ? drafts.value[draftKey(item)] : undefined)
    pendingSubmissions.value.push(submission)
    // Moving within a page only waits for local persistence. At a page boundary
    // wait for the server to update the filtered result before computing the offset.
    const advance = next && !following ? { sequence, clear: clearTranslationAfterNext } : undefined
    submissionQueue.push({ submission, persisted, advance })
    submissionFailures.value = submissionFailures.value.filter(failure => failure.item.project !== item.project || failure.item.id !== item.id || failure.accountId !== accountId)
    notice.value = ''
    if (following) void persisted.then(ok => {
      if (ok && activeSubmission(submission) && sequence === selectionSequence && !listBusy.value && !reloadBusy.value &&
        text.value === translation && editStage.value === submission.stage) choose(following, clearTranslationAfterNext)
    })
    void processSubmissions()
  }
  async function processSubmissions() {
    if (processingSubmissions) return
    processingSubmissions = true
    submissionProcessing.value = true
    try {
      while (submissionQueue.length) {
        const { submission: job, persisted, advance } = submissionQueue.shift()!
        const key = draftKey(job.item), versionKey = `${job.accountId}/${key}`
        let onDisk = false, shouldAdvance = false
        try {
          const submittedDraft = await persisted
          onDisk = !!submittedDraft
          if (!activeSubmission(job)) continue
          if (!onDisk) throw new Error('本地草稿保存失败，未上传。请检查磁盘后重试。')
          if (!connected.value || !sessionInfo.value.authenticated) throw new Error('登录已过期，请使用原账号重新提交。')
          const base = submittedVersions.get(versionKey) || job.item
          const saved = await api<StringItem>('save', { projectId: job.item.project, stringId: job.item.id,
            translation: job.translation, stage: job.stage, expectedUserId: job.accountId, expectedConnectionEpoch: job.connectionEpoch,
            expectedUpdatedAt: base.updatedAt ?? null, expectedTranslation: base.translation, expectedStage: base.stage, expectedOriginal: base.original })
          if (!activeSubmission(job)) continue
          verifySaved(job.item, saved, job.translation, job.stage)
          if (saved.overwroteConflict) notice.value = `已覆盖 ${job.item.key || '#' + job.item.id} 的远端新修改。`
          submittedVersions.set(versionKey, saved)
          const sameSelection = draftKey() === key
          updateSavedRow(saved, sameSelection, job.fileId)
          // Update only the remote baseline. A newer edit or a later job owns its own draft.
          if (sameSelection) selected.value = saved
          const draft = drafts.value[key]
          const newerInput = sameSelection && (toParaTranzText(text.value) !== job.translation || editStage.value !== job.stage)
          const newerSubmission = pendingSubmissions.value.some(other => other.id > job.id && draftKey(other.item) === key)
          if (sameSelection) clearTimeout(draftTimer)
          if (newerInput && selected.value) {
            onDisk = await persistDraft(selected.value, text.value, editStage.value)
            if (!onDisk) throw new Error('译文已上传，但后续编辑的草稿保存失败。请返回词条保存。')
          } else if (!newerSubmission && draft && draft === submittedDraft) {
            if (!await persistDraft(job.item, '', 0, true, draft)) throw new Error('译文已上传，但本地草稿清理失败。请返回词条核对。')
          }
          shouldAdvance = sameSelection && !newerInput && !newerSubmission
        } catch (reason) {
          // The exact draft was written before dispatch. Never recreate an old job
          // in a different session or replace text typed after the failed write.
          if (activeSubmission(job)) submissionFailures.value.push({ ...job, persisted: onDisk, message: (reason as Error).message })
        } finally {
          pendingSubmissions.value = pendingSubmissions.value.filter(other => other.id !== job.id)
          if (!pendingSubmissions.value.some(other => draftKey(other.item) === key && other.accountId === job.accountId)) submittedVersions.delete(versionKey)
        }
        if (shouldAdvance && advance && advance.sequence === selectionSequence && activeSubmission(job) && !dirty.value) {
          await move(1, advance.clear)
        }
      }
    } finally {
      processingSubmissions = false
      await restoreListAfterSave()
      submissionProcessing.value = false
      scheduleNextPrefetch()
      if (workspaceReady.value && connected.value && sessionInfo.value.authenticated) void refreshFiles().catch(() => {})
    }
  }
  function dismissSubmission(id: number) { submissionFailures.value = submissionFailures.value.filter(failure => failure.id !== id) }
  async function openSubmission(id: number) {
    const failure = submissionFailures.value.find(job => job.id === id)
    if (!failure || listBusy.value || initializing.value || reloadBusy.value) return false
    if (!sessionInfo.value.authenticated || sessionInfo.value.user?.id !== failure.accountId) throw new Error('请先使用提交时的账号登录')
    reloadBusy.value = true
    try {
      await flushDraft(true)
      if (!workspaceReady.value || project.value.id !== failure.item.project || fileId.value !== failure.fileId) {
        await bootstrap(failure.item.project, failure.fileId)
        if (error.value) throw new Error(error.value)
      }
      const sequence = selectionSequence
      const data = await api<StringItem>('string', { projectId: failure.item.project, stringId: failure.item.id })
      if (sequence !== selectionSequence || project.value.id !== failure.item.project || fileId.value !== failure.fileId || sessionInfo.value.user?.id !== failure.accountId) return false
      // A newer draft or an explicit discard wins over the notification's old payload.
      choose(data)
      return true
    } finally { reloadBusy.value = false }
  }
  async function move(direction: number, clearTranslation = false) {
    if (listBusy.value || initializing.value) return
    const target = adjacentItem(direction)
    if (target) await select(target, clearTranslation)
    else if (direction > 0) {
      // Saves can shorten the current page. Rows from the next page shift
      // into the resulting gaps, even when pageCount has just fallen to one.
      const offset = (page.value - 1) * pageSize.value + visibleItems.value.length
      if (offset < rowCount.value) await paginate(Math.floor(offset / pageSize.value) + 1, offset % pageSize.value, clearTranslation)
    }
    else if (direction < 0 && page.value > 1) await paginate(page.value - 1, 'last')
  }
  async function reloadSelected() {
    if (!selected.value || !connected.value || reloadBusy.value || listBusy.value) return
    const item = selected.value
    reloadBusy.value = true; error.value = ''; notice.value = ''
    try {
      await flushDraft(true)
      clearAuxiliaryCache()
      const data = await api<StringItem>('string', { projectId: item.project, stringId: item.id })
      if (selected.value?.id !== item.id || selected.value.project !== item.project) return
      updateSortedViewAfterSave(data, true)
      const index = items.value.findIndex(item => item.id === data.id); if (index !== -1) items.value[index] = data
      choose(data); notice.value = drafts.value[draftKey(data)] ? '已载入远端版本，本地草稿已保留' : '已载入远端版本'
      if (updatedSortNeedsRefresh && sort.value === 'updated') {
        updatedSortNeedsRefresh = false
        await loadStrings(data.id)
      }
    } catch (reason) { error.value = (reason as Error).message }
    finally { reloadBusy.value = false }
  }
  async function discardDraft() {
    if (!selected.value) return
    const item = selected.value, translation = text.value, stage = editStage.value
    clearTimeout(draftTimer)
    if (!await persistDraft(item, '', 0, true)) { error.value = draftStatus.value; return }
    if (selected.value === item && text.value === translation && editStage.value === stage) choose(item)
  }
  // Credentials have already changed here. All editor surfaces were flushed
  // before the connection IPC, so teardown must perform no writes.
  function resetWorkspace() {
    ++sessionGeneration; ++listSequence; preferredStage = null
    clearTimeout(draftTimer); clearTimeout(searchTimer); stopListRequests()
    clearAuxiliaryCache()
    clientSortedStringsCache.value = null
    updatedSortNeedsRefresh = false
    navigationHistory.value = []; displayedList = undefined
    submissionQueue.length = 0; pendingSubmissions.value = []; submissionFailures.value = []; submittedVersions.clear()
    connected.value = false; workspaceReady.value = false
    sessionInfo.value = { authenticated: false, mode: 'none' }
    items.value = []; project.value = emptyProject(); file.value = emptyFile(); files.value = []; drafts.value = {}; legacyDraftCount.value = 0
    fileId.value = 0; stageFilter.value = 0; search.value = ''; page.value = 1; rowCount.value = 0; pageCount.value = 1; error.value = ''; notice.value = ''; selectedIds.value = []; draftStatus.value = ''
    listBusy.value = false; listProgress.value = ''; advancedFilters.value = emptyAdvancedFilters()
    choose(null)
  }
  async function restoreSession(session: SessionStatus) {
    resetWorkspace()
    sessionInfo.value = session; connected.value = session.authenticated
    // bootstrap() reads the current account's drafts together with the project.
  }
  function waitForSubmissions(): Promise<void> {
    return waitForIdle(() => pendingCount.value > 0 || submissionProcessing.value, '后台提交仍在进行，请稍后重试关闭')
  }
  async function claimLegacyDrafts() {
    const accountId = sessionInfo.value.user?.id, projectId = project.value.id
    if (!accountId || !projectId) return
    await flushDraft(true)
    const scope = { accountId, projectId, expectedConnectionEpoch: sessionInfo.value.connectionEpoch }
    const result = await api<{ imported: number }>('claimLegacyDrafts', scope)
    drafts.value = await api<Record<string, Draft>>('drafts', scope)
    legacyDraftCount.value = (await api<{ count: number }>('legacyDrafts', scope)).count
    if (selected.value) choose(selected.value)
    notice.value = `已将 ${result.imported} 条旧草稿归入当前账号`
  }
  async function exportPage() {
    if (exportBusy.value) return
    exportBusy.value = true
    try {
    const checked = new Set(selectedIds.value)
    const data = checked.size ? visibleItems.value.filter(item => checked.has(item.id)) : visibleItems.value
    const content = JSON.stringify(data.map(({ id, key, original, translation, stage, context }) => ({ id, key, original, translation, stage, context })), null, 2)
    const name = `sckit-${project.value.id}-${fileId.value}-page${page.value}.json`
    if (window.scKit) await window.scKit.exportData(content, name)
    else { const url = URL.createObjectURL(new Blob([content], { type: 'application/json' })); const link = document.createElement('a'); link.href = url; link.download = name; link.click(); URL.revokeObjectURL(url) }
    } catch (reason) { error.value = (reason as Error).message }
    finally { exportBusy.value = false }
  }
  async function loginPresence() {
    if (presenceLoginBusy.value || listBusy.value || initializing.value || reloadBusy.value || !window.scKit) return
    presenceLoginBusy.value = true
    try {
      await flushDraft(true)
      const result = await window.scKit.loginPresence(presenceProjectId.value || project.value.id)
      if (!result.ok) throw new Error(result.message || '未完成占用同步登录')
      await presence.retry()
    } catch (reason) { error.value = (reason as Error).message }
    finally { presenceLoginBusy.value = false }
  }
  let removeMcpDraftUpdate: (() => void) | undefined, removeMcpRemoteSaved: (() => void) | undefined
  onMounted(async () => {
    desktop.value = !!window.scKit
    if (desktop.value) {
      removeMcpDraftUpdate = window.scKit?.onMcpDraftUpdated(update => {
        if (update.accountId !== undefined && update.accountId !== sessionInfo.value.user?.id) return
        if (update.connectionEpoch !== undefined && update.connectionEpoch !== sessionInfo.value.connectionEpoch) return
        if (!Number.isInteger(update.projectId) || !Number.isInteger(update.stringId) || !update.draft) return
        const key = `${update.projectId}/${update.stringId}`
        const previousDraft = drafts.value[key]
        drafts.value[key] = update.draft
        if (selected.value?.project !== update.projectId || selected.value.id !== update.stringId || (dirty.value && (text.value !== previousDraft?.translation || editStage.value !== previousDraft?.stage))) return
        changing = true
        translationDisplayCleared.value = false
        text.value = toParaTranzText(update.draft.translation)
        editStage.value = update.draft.stage
        draftStatus.value = 'MCP 已填入本机草稿'
        changing = false
      })
      removeMcpRemoteSaved = window.scKit?.onMcpRemoteSaved(update => {
        if (update.accountId !== undefined && update.accountId !== sessionInfo.value.user?.id) return
        if (update.connectionEpoch !== undefined && update.connectionEpoch !== sessionInfo.value.connectionEpoch) return
        const saved = normalizeStringItem(update.item)
        if (!Number.isInteger(update.projectId) || !Number.isInteger(update.stringId) ||
          !validStringItem(saved, update.projectId) || saved.id !== update.stringId) return
        const key = `${update.projectId}/${update.stringId}`
        const sameSelection = selected.value?.project === update.projectId && selected.value.id === update.stringId
        const editorWasClean = sameSelection && !dirty.value
        const previousDraft = drafts.value[key]
        // The editor may have written a new version between disk cleanup and
        // this IPC notification. Only acknowledge the version actually removed.
        const cleared = update.clearedDraft
        const clearedCurrent = update.draftCleared && !!previousDraft && !!cleared &&
          previousDraft.updatedAt === cleared.updatedAt && previousDraft.stage === cleared.stage &&
          previousDraft.translation === cleared.translation
        if (clearedCurrent) delete drafts.value[key]
        updateSavedRow(saved, sameSelection)
        if (sameSelection) {
          selected.value = saved
          if (editorWasClean || (clearedCurrent && toParaTranzText(text.value) === saved.translation && editStage.value === previousDraft.stage)) {
            changing = true
            translationDisplayCleared.value = false
            text.value = toParaTranzText(saved.translation)
            editStage.value = saved.stage
            changing = false
          }
          draftStatus.value = drafts.value[key] ? 'MCP 已直接保存到 ParaTranz；本机草稿仍保留' : 'MCP 已直接保存到 ParaTranz'
        }
        void restoreListAfterSave()
      })
      const generation = sessionGeneration
      try {
        sessionInfo.value = await api<SessionStatus>('session')
        if (sessionInfo.value.authenticated) {
          await restoreSession(sessionInfo.value)
        }
      } catch (reason) { if (generation === sessionGeneration) error.value = (reason as Error).message }
    }
    initializing.value = false
  })
  onBeforeUnmount(() => { window.scKit?.reportMcpWorkspaceContext(null); removeMcpDraftUpdate?.(); removeMcpRemoteSaved?.(); disposed = true; stopListRequests(); clearAuxiliaryCache(); clearTimeout(draftTimer); clearTimeout(searchTimer); ++auxSequence; ++historySequence; ++termsSequence; flushDraft() })
  const translationCacheState = { auxiliaryCacheVersion }
  return { qualityTermExemptionPatterns, ...translationCacheState, desktop, connected, initializing, workspaceReady, project, file, files, sortedFiles, aggregateMode, allFilesScope, showSourceFile: allFilesScope, aggregateFile, stringFileName, items, visibleItems, selected, canGoBack, backNavigationTitle, text, editStage, stageFilter, search, searchMode, advancedFilters, applyAdvancedFilters, clearFilters, page, pageSize, pageCount, rowCount, fileId, sort, listBusy, listProgress, cancelListLoad, pendingCount, submissionFailures, error, notice, draftStatus, dirty, locked, issues, untranslated, selectedIds, panel, suggestions, suggestionsBusy, suggestionsError, terms, history, historyBusy, historyError, auxBusy, auxError, termsBusy, termsError, sessionInfo, drafts, legacyDraftCount, draftRecovery, claimLegacyDrafts,
    presence, presenceProjectId, presenceLoginBusy, loginPresence, requestCount, reloadBusy, exportBusy, api, input, setSaveStage, select, loadStrings, bootstrap, changeFile, openFile, refreshFiles, restoreListAfterSave, openString, openOccurrences, goBack, filter, paginate, changePageSize, loadAux, loadTerms, loadSuggestions, loadHistory, termsFor, suggestionsFor, submissionQueued, dismissSubmission, openSubmission, save, move, reloadSelected, discardDraft, restoreClearedTranslation, savePrefillDraft, ownsPrefill, savePrefillToParaTranz, translationDisplayCleared, resetWorkspace, restoreSession, flushDraft, waitForSubmissions, exportPage }
}
