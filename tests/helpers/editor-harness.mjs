// Run the actual Vue composables without a Nuxt server or Electron process.
import { readFileSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import ts from 'typescript'
import * as vue from 'vue'
import { sortFilesByCompletion } from '../../app/utils/fileSort.ts'
import { collectStringPages, ListRequestCoordinator } from '../../app/utils/listRequestCoordinator.ts'
import { prepareSuggestions } from '../../app/utils/suggestionMatch.ts'
import { toParaTranzText } from '../../app/utils/translationText.ts'
import { waitForIdle } from '../../app/utils/waitForIdle.ts'

function compile(file) {
  const source = readFileSync(new URL('../../app/' + file + '.ts', import.meta.url), 'utf8')
    .replace(/^import .+$/gm, '').replace(/^export /gm, '').replaceAll('import.meta.client', 'true')
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
}
const dependencies = {
  waitForIdle,
  ref: vue.ref, shallowRef: vue.shallowRef, watch: vue.watch, computed: vue.computed, reactive: vue.reactive, nextTick: vue.nextTick,
  onMounted() {}, onBeforeUnmount: vue.onScopeDispose, usePresence: () => ({}), collectStringPages, ListRequestCoordinator, toParaTranzText, sortFilesByCompletion,
  matchSuggestions: async (rows, current) => prepareSuggestions(rows, current),
  useRoute: () => ({ path: '/editor' }), navigateTo: async () => {},
  localStorage: { setItem() {}, getItem() { return null } },
}
const create = Function(...Object.keys(dependencies), 'window',
  ['utils/entryAuxCache', 'composables/useEditor', 'composables/useWorkspaceNavigation'].map(compile).join('\n')
  + '\nconst editor = reactive(useEditor()); return { editor, navigation: reactive(useWorkspaceNavigation(editor)) }')

export function mountEditor(t, bridge) {
  const scope = vue.effectScope()
  const callbacks = []
  const app = scope.run(() => create(...Object.values({ ...dependencies, onMounted(callback) { callbacks.push(callback) } }), { scKit: { reportMcpWorkspaceContext() {}, ...bridge } }))
  t.after(async () => { await app.editor.waitForSubmissions(); scope.stop() })
  return { ...app, async mount() { for (const callback of callbacks) await callback() } }
}
export function row(id, values = {}) {
  return { id, project: 1, key: 'K' + id, fileId: 11, original: 'original ' + id, translation: '远端' + id, stage: 1, updatedAt: 'v1', ...values }
}
export const session = id => ({ user: { id }, authenticated: true, mode: 'session', connectionEpoch: id })
export const ok = data => ({ ok: true, data: structuredClone(data) })
export const fail = (status, message) => ({ ok: false, status, message })

export async function workspace(t, options = {}) {
  const db = { account: 1, rows: [row(1), row(2)], drafts: {}, calls: [], ...options }
  const files = [{ id: 11, project: 1, name: '一.txt' }, { id: 12, project: 1, name: '二.txt' }]
  const { editor, navigation, mount } = mountEditor(t, {
    onMcpRemoteSaved(callback) { db.remoteSaved = callback; return () => { delete db.remoteSaved } },
    onMcpDraftUpdated(callback) { db.draftUpdated = callback; return () => { delete db.draftUpdated } },
    reportMcpWorkspaceContext(context) { db.report?.(context) },
    async disconnect() { db.account = null; return ok(null) },
    async request(action, body) {
      db.calls.push({ action, body: JSON.parse(JSON.stringify(body)), account: db.account })
      if (action === 'session') return ok(session(db.account))
      if (action === 'draft') {
        if (db.account !== body.accountId) return fail(403, '草稿账号与当前登录账号不一致')
        if (db.diskError) return fail(500, '无法写入本地草稿')
        const key = body.projectId + '/' + body.stringId
        const previous = db.drafts[key]
        for (const [expected, field] of [['expectedDraftUpdatedAt', 'updatedAt'], ['expectedDraftStage', 'stage'], ['expectedDraftTranslation', 'translation']]) {
          if (expected in body && body[expected] !== (previous?.[field] ?? null)) return fail(409, '本机草稿已变化')
        }
        if (db.beforeWrite) await db.beforeWrite(body)
        if (body.remove) delete db.drafts[key]
        else db.drafts[key] = { translation: body.translation, stage: body.stage, updatedAt: body.updatedAt, intentionalEmpty: body.intentionalEmpty }
        return ok({ saved: true })
      }
      if (action === 'drafts') return ok(Object.fromEntries(Object.entries(db.drafts)
        .filter(([key]) => !body.projectId || key.startsWith(body.projectId + '/'))))
      if (action === 'legacyDrafts') return ok({ count: 0, recovery: db.recovery })
      if (action === 'projects') return db.catalogRead ? db.catalogRead() : ok([{ id: 1, name: '测试项目' }])
      if (action === 'project') return db.projectRead ? db.projectRead(body) : ok({ id: body.projectId, name: '测试项目' })
      if (action === 'files') return db.filesRead ? db.filesRead(body) : ok(files)
      if (action === 'renameFile' || action === 'updateProject') return db.updateDetails(action, body)
      if (action === 'suggestions') return ok([])
      if (action === 'terms') return ok(db.terms || [])
      if (action === 'string') return db.read ? db.read(body) : ok(db.rows.find(r => r.id === body.stringId))
      if (action === 'strings') {
        if (db.failFile === body.fileId && body.stage !== 2) return fail(502, '文件列表暂不可用')
        if (db.beforeList && body.stage !== 2) await db.beforeList(body)
        if (db.list && body.stage !== 2) return db.list(body)
        const rows = db.rows.filter(r => (!body.fileId || body.fileId === r.fileId) && (body.stage == null || body.stage === r.stage))
        const start = (body.page - 1) * body.pageSize
        return ok({ results: rows.slice(start, start + body.pageSize), rowCount: rows.length, page: body.page, pageSize: body.pageSize,
          pageCount: Math.max(1, Math.ceil(rows.length / body.pageSize)) })
      }
      if (action === 'save') {
        if (db.save) return db.save(body)
        const target = db.rows.find(r => r.id === body.stringId)
        Object.assign(target, { translation: body.translation, stage: body.stage, updatedAt: 'v2' })
        return ok(target)
      }
      throw Error(action)
    },
  })
  if (options.mount) await mount()
  Object.assign(editor, {
    connected: true, initializing: false, sessionInfo: session(db.account), workspaceReady: true,
    project: { id: 1, name: '项目' }, fileId: 11, files, file: files[0], stageFilter: options.stageFilter ?? null,
    drafts: structuredClone(db.drafts), pageSize: options.pageSize || 50,
  })
  await editor.loadStrings()
  await tick()
  return { db, editor, navigation }
}
