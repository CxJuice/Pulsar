import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { workspace, row, session, ok, fail } from './helpers/editor-harness.mjs'

const untranslated = id => row(id, { stage: 0, translation: '' })
const writes = db => db.calls.filter(c => c.action === 'draft')
const reads = db => db.calls.filter(c => c.action === 'strings' && c.body.stage !== 2)
const saves = db => db.calls.filter(c => c.action === 'save')
const old = { translation: '原草稿', stage: 1, updatedAt: 'v1' }

test('project and file changes require a matching reply and preserve unrelated metadata', async t => {
  const { db, editor, navigation } = await workspace(t)
  editor.project.source = 'en'
  editor.file.total = 30
  navigation.alignEditor()
  navigation.projects = [{ id: 1, name: '项目', permission: 3 }]
  const file = navigation.files[0]
  const expected = { name: '项目', desc: '' }
  for (const reply of [null, { id: 2, name: '新项目', desc: '介绍' }, { id: 1, name: '旧名', desc: '介绍' }, { id: 1, name: '新项目', desc: '过时' }]) {
    db.updateDetails = () => ok(reply)
    await assert.rejects(navigation.updateProject('新项目', '介绍', expected), /核对/)
    assert.equal(navigation.browse.name, '项目')
    assert.equal(editor.project.name, '项目')
  }
  for (const reply of [null, { id: 12, project: 1, name: 'new.txt' }, { id: 11, project: 2, name: 'new.txt' }, { id: 11, project: 1, name: 'old.txt' }]) {
    db.updateDetails = () => ok(reply)
    await assert.rejects(navigation.renameFile(file, 'new.txt'), /核对/)
    assert.equal(navigation.files[0].name, '一.txt')
    assert.equal(editor.file.name, '一.txt')
  }
  db.updateDetails = (action, body) => action === 'updateProject'
    ? ok({ id: body.projectId, name: body.name, desc: body.desc })
    : ok({ id: body.fileId, project: body.projectId, name: body.name })
  await navigation.updateProject(' 新项目 ', '介绍', expected)
  await navigation.renameFile(file, ' folder/new.txt ')
  assert.deepEqual(navigation.projects[0], { id: 1, name: '新项目', permission: 3 })
  assert.equal(editor.project.source, 'en')
  assert.equal(editor.project.desc, '介绍')
  assert.equal(editor.file.total, 30)
  assert.equal(editor.file.name, 'folder/new.txt')
  assert.equal(editor.stringFileName({ ...row(1), file: { id: 11, name: '一.txt' } }), 'folder/new.txt')
  assert.equal(navigation.files[0].name, editor.file.name)
  const before = db.calls.length
  await assert.rejects(navigation.renameFile({ ...file, project: 2 }, 'elsewhere.txt'), /项目/)
  assert.equal(db.calls.length, before)
})

test('logout flushes once before disconnect and clears the old workspace', async t => {
  const { db, editor, navigation } = await workspace(t)
  editor.input('本地未提交')
  await navigation.disconnect()
  assert.equal(db.account, null)
  assert.equal(db.drafts['1/1'].translation, '本地未提交')
  assert.deepEqual(writes(db).map(c => [c.body.accountId, c.account]), [[1, 1]])
  assert.equal(editor.connected, false)
  assert.equal(editor.workspaceReady, false)
  assert.equal(editor.selected, null)
})

test('a failed local save prevents the account change', async t => {
  const { db, editor, navigation } = await workspace(t)
  db.diskError = true
  editor.input('仍需保存')
  await assert.rejects(navigation.prepareSessionChange(), /无法写入/)
  await navigation.disconnect()
  assert.equal(db.account, 1)
  assert.equal(editor.text, '仍需保存')
  assert.match(navigation.error, /无法写入/)
})

test('a successful login cannot reflush stale drafts using new credentials', async t => {
  const { db, editor, navigation } = await workspace(t)
  navigation.alignEditor()
  navigation.projectSearch = '上个账号的查询'
  navigation.fileSearch = '上个文件'
  editor.input('账号一的草稿')
  await navigation.prepareSessionChange()
  db.account = 2
  await navigation.connected(0, 0, session(2))
  assert.equal(editor.sessionInfo.user.id, 2)
  assert.equal(editor.workspaceReady, false)
  assert.equal(editor.project.id, 0)
  assert.equal(navigation.browse.id, 0)
  assert.equal(navigation.projectSearch, '')
  assert.equal(navigation.fileSearch, '')
  assert.equal(navigation.filteredProjects.length, 1)
  assert.deepEqual(editor.drafts, {})
  assert.equal(writes(db).length, 1)
})

test('a late failure cannot persist a draft or expire another session', async t => {
  const { db, editor, navigation } = await workspace(t)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  db.save = async () => { started.resolve(); return pending.promise }
  editor.input('账号一的译文')
  editor.save(true)
  await started.promise
  db.account = 2
  db.drafts = {}
  await navigation.connected(0, 0, session(2))
  pending.resolve(fail(401, '旧会话已过期'))
  await editor.waitForSubmissions()
  assert.equal(editor.sessionInfo.user.id, 2)
  assert.equal(editor.sessionInfo.authenticated, true)
  assert.deepEqual(db.drafts, {})
  assert.equal(editor.submissionFailures.length, 0)
})

test('reload aborts on a draft write error and keeps the input intact', async t => {
  const { db, editor } = await workspace(t)
  db.diskError = true
  editor.input('尚未落盘的新输入')
  await editor.reloadSelected()
  assert.equal(editor.text, '尚未落盘的新输入')
  assert.match(editor.error, /无法写入/)
  assert.equal(editor.notice, '')
  assert.equal(db.calls.some(c => c.action === 'string'), false)
})

test('a failed local save keeps focus and retry restores the latest edit, not a stale draft', async t => {
  const { db, editor } = await workspace(t, { drafts: { '1/1': old } })
  editor.input('最新提交内容')
  db.diskError = true
  editor.save(true)
  await editor.waitForSubmissions()
  assert.equal(editor.selected.id, 1)
  assert.equal(editor.text, '最新提交内容')
  assert.equal(db.drafts['1/1'].translation, old.translation)
  assert.equal(saves(db).length, 0)
  const [failure] = editor.submissionFailures
  assert.equal(failure.persisted, false)
  db.diskError = false
  await editor.openSubmission(failure.id)
  assert.equal(editor.text, '最新提交内容')
  assert.equal(db.drafts['1/1'].translation, '最新提交内容')
})

test('concurrent and subsequent flushes deduplicate the same local version', async t => {
  const { db, editor } = await workspace(t)
  editor.input('同一份内容')
  await Promise.all(Array.from({ length: 3 }, () => editor.flushDraft(true)))
  for (let i = 0; i < 5; i++) await editor.flushDraft(true)
  assert.equal(writes(db).length, 1)
  assert.equal(db.drafts['1/1'].translation, '同一份内容')
})

test('typing during a local write never moves away from newer input', async t => {
  const { db, editor } = await workspace(t)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  db.beforeWrite = async () => { started.resolve(); await pending.promise }
  editor.input('第一版')
  editor.save(true)
  await started.promise
  editor.input('第二版')
  pending.resolve()
  await editor.waitForSubmissions()
  assert.equal(editor.selected.id, 1)
  assert.equal(editor.text, '第二版')
  assert.equal(db.rows[0].translation, '第一版')
  assert.equal(db.drafts['1/1'].translation, '第二版')
})

test('ambiguous legacy blank drafts do not hide remote text or get deleted by navigation', async t => {
  const draft = { translation: '', stage: 0, updatedAt: 'v1' }
  const { db, editor } = await workspace(t, { drafts: { '1/1': draft } })
  assert.equal(editor.text, '远端1')
  assert.equal(editor.dirty, false)
  await editor.move(1)
  assert.deepEqual(db.drafts['1/1'], draft)
})

test('an explicit deletion is restored as a dirty, submittable empty translation', async t => {
  const { db, editor } = await workspace(t)
  editor.input('')
  await editor.move(1)
  assert.equal(db.drafts['1/1'].intentionalEmpty, true)
  await editor.move(-1)
  assert.equal(editor.text, '')
  assert.equal(editor.dirty, true)
  editor.save(false)
  await editor.waitForSubmissions()
  assert.equal(db.rows[0].translation, '')
  assert.equal(db.rows[0].stage, 0)
  assert.equal(db.drafts['1/1'], undefined)
})

test('failed file load rolls back scope, selection and checked rows so retry fetches the target', async t => {
  const { db, editor } = await workspace(t, { rows: [row(1), row(2, { fileId: 12 })] })
  db.failFile = 12
  editor.selectedIds = [1]
  await assert.rejects(editor.openFile(1, 12), /暂不可用/)
  assert.equal(editor.fileId, 11)
  assert.equal(editor.selected.fileId, 11)
  assert.deepEqual(editor.selectedIds, [1])
  db.failFile = undefined
  assert.equal(await editor.openFile(1, 12), true)
  assert.equal(editor.selected.fileId, editor.fileId)
  assert.equal(editor.selected.id, 2)
  assert.equal(reads(db).filter(c => c.body.fileId === 12).length, 2)
})

test('a shrinking filtered page loads the first unseen row without skipping the tail', async t => {
  const rows = Array.from({ length: 52 }, (_, i) => untranslated(i + 1))
  const { editor } = await workspace(t, { rows, pageSize: 50, stageFilter: 0 })
  for (let i = 1; i <= 50; i++) {
    assert.equal(editor.selected?.id, i)
    editor.input('译文' + i)
    editor.save(true)
    await editor.waitForSubmissions()
  }
  assert.equal(editor.selected.id, 51)
  assert.deepEqual(editor.items.map(r => r.id), [51, 52])
  assert.equal(editor.pageCount, 1)
})

test('saving the only match on the last page keeps the submitted entry and restores a reachable page', async t => {
  const rows = Array.from({ length: 6 }, (_, i) => untranslated(i + 1))
  const { editor } = await workspace(t, { rows, pageSize: 5, stageFilter: 0 })
  await editor.paginate(2)
  editor.input('末条已完成')
  editor.save(true)
  await editor.waitForSubmissions()
  assert.equal(editor.pageCount, 1)
  assert.equal(editor.page, 1)
  assert.equal(editor.selected.id, 6)
  assert.equal(editor.text, '末条已完成')
  assert.deepEqual(editor.items.map(item => item.id), [1, 2, 3, 4, 5])
  await editor.move(-1)
  assert.equal(editor.selected.id, 5)
})

test('malformed and wrong-project lists cannot displace the displayed rows', async t => {
  const { editor, db } = await workspace(t)
  for (const entry of [null, row(3, { project: 100 }), row(4, { fileId: 12 }), row(5, { original: null }),
    row(6, { key: null }), row(7, { stage: 4 })]) {
    db.list = () => ok({ results: [entry], rowCount: 1, page: 1, pageCount: 1, pageSize: 50 })
    assert.equal(await editor.loadStrings(), false)
    assert.equal(editor.selected.id, 1)
    assert.deepEqual(editor.items.map(item => item.id), [1, 2])
    assert.match(editor.error, /词条/)
  }
})

test('incorrect page numbers, incomplete pages and duplicate rows leave the visible page intact', async t => {
  const { editor, db } = await workspace(t, { pageSize: 2, rows: [row(1), row(2), row(3), row(4)] })
  for (const response of [
    { page: 1, results: [row(1), row(2)] },
    { page: 2, results: [row(3)] },
    { page: 2, results: [row(3), row(3)] },
  ]) {
    db.list = () => ok({ ...response, rowCount: 4, pageCount: 2, pageSize: 2 })
    await editor.paginate(2)
    assert.equal(editor.page, 1)
    assert.equal(editor.selected.id, 1)
    assert.deepEqual(editor.items.map(item => item.id), [1, 2])
    assert.match(editor.error, /分页|重复/)
  }
})

test('a page size change consumes the pending search without a second read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { editor, db } = await workspace(t)
  const before = reads(db).length
  editor.search = 'original'
  await tick()
  await editor.changePageSize(100)
  await editor.select(editor.items[1])
  t.mock.timers.tick(351)
  await tick()
  assert.equal(reads(db).length, before + 1)
  assert.equal(reads(db).at(-1).body.text, 'original')
  assert.equal(editor.selected.id, 2)
})

test('an automatic order refresh keeps newer input open even if the saved row moved', async t => {
  const { editor, db } = await workspace(t, { pageSize: 1 })
  editor.sort = 'updated'
  await tick()
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  db.save = async body => {
    started.resolve()
    await finish.promise
    db.rows.reverse()
    return ok(row(1, { translation: body.translation }))
  }
  editor.input('提交的版本')
  editor.save(false)
  await started.promise
  editor.input('刚刚输入的新版本')
  finish.resolve()
  await editor.waitForSubmissions()
  assert.equal(editor.items[0].id, 2)
  assert.equal(editor.selected.id, 1)
  assert.equal(editor.text, '刚刚输入的新版本')
  assert.equal(db.drafts['1/1'].translation, editor.text)
})

test('global sorts refuse mixed pages instead of silently dropping duplicate IDs', async t => {
  const { editor, db } = await workspace(t)
  db.list = ({ page }) => ok({
    results: page === 1 ? [row(10), row(11)] : [row(11), row(13)],
    page, rowCount: 4, pageCount: 2, pageSize: 2,
  })
  editor.sort = 'length'
  await tick()
  assert.equal(editor.sort, 'default')
  assert.equal(editor.rowCount, 2)
  assert.equal(editor.selected.id, 1)
  assert.match(editor.error, /分页|重复/)
})

test('a partly filled page advances only to the first missing result', async t => {
  const rows = Array.from({ length: 8 }, (_, i) => untranslated(i + 1))
  const { editor } = await workspace(t, { rows, pageSize: 5, stageFilter: 0 })
  await editor.select(editor.items[4])
  editor.input('译文5')
  editor.save(true)
  await editor.waitForSubmissions()
  assert.equal(editor.selected.id, 6)
  assert.equal(editor.page, 1)
  await editor.move(1)
  assert.equal(editor.selected.id, 7)
})

test('a key jump reuses a scan page that includes the entire display page', async t => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i + 1))
  const { db, editor } = await workspace(t, { rows })
  const before = reads(db).length
  await editor.openString(1, 65)
  assert.equal(editor.selected.id, 65)
  assert.equal(editor.page, 2)
  assert.equal(editor.items.length, 30)
  assert.equal(reads(db).length - before, 1)
})

test('a same-ID source replacement invalidates the old glossary', async t => {
  const { db, editor } = await workspace(t, { terms: [{ term: 'original', translation: '原文' }] })
  await editor.loadTerms()
  db.terms = [{ term: 'new', translation: '新' }]
  db.rows[0].original = 'new source'
  editor.input('提交的内容')
  editor.save(false)
  await editor.waitForSubmissions()
  await editor.loadTerms()
  assert.equal(editor.terms[0]?.term, 'new')
})

test('wrong or incomplete save results cannot acknowledge a save or remove a draft', async t => {
  for (const result of [{ translation: '不同的译文' }, { stage: 2 }, { project: 2 }, { original: null }]) {
    const { db, editor } = await workspace(t)
    db.save = async () => ok(row(1, { translation: '我的译文', updatedAt: 'v2', ...result }))
    editor.input('我的译文')
    editor.save(true)
    await editor.waitForSubmissions()
    assert.equal(db.drafts['1/1']?.translation, '我的译文')
    assert.match(editor.submissionFailures[0]?.message, /不一致/)
  }
})

test('a late file counter refresh cannot replace the latest counts', async t => {
  const { db, editor } = await workspace(t)
  const first = Promise.withResolvers()
  db.filesRead = () => first.promise
  const pending = editor.refreshFiles()
  const files = [{ id: 11, project: 1, name: '一.txt', translated: 14 }]
  db.filesRead = () => ok(files)
  await editor.refreshFiles()
  first.resolve(ok([{ ...files[0], translated: 10 }]))
  await pending
  assert.equal(editor.files[0].translated, 14)
  assert.equal(editor.file.translated, 14)
})

test('an invalid catalog and unrelated project files cannot replace a usable workspace', async t => {
  const { db, editor, navigation } = await workspace(t)
  await navigation.loadCatalog()
  db.catalogRead = () => ok({ error: 'invalid' })
  await navigation.loadCatalog()
  assert.deepEqual(navigation.projects.map(project => project.id), [1])
  assert.match(navigation.catalogError, /项目/)
  db.filesRead = () => ok([{ id: 11, project: 2, name: 'wrong.txt' }])
  await assert.rejects(editor.refreshFiles(), /文件/)
  assert.equal(editor.file.name, '一.txt')
  db.filesRead = () => ok([{ id: 11, project: 2, name: '二.txt' }])
  db.projectRead = () => ok({ id: 3, name: '第三个项目' })
  editor.input('仍然可用的原始草稿')
  await editor.bootstrap(2, 11)
  assert.match(editor.error, /项目/)
  assert.equal(editor.project.id, 1)
  assert.equal(editor.text, '仍然可用的原始草稿')
  assert.equal(db.drafts['1/1'].translation, editor.text)
})

test('a prefill batch in updated order reloads the list once after all saves', async t => {
  const { db, editor } = await workspace(t, { rows: [untranslated(1), untranslated(2), untranslated(3)] })
  editor.sort = 'updated'
  await editor.loadStrings()
  const before = reads(db).length
  for (const item of [...editor.items]) {
    const draft = await editor.savePrefillDraft(item, '机器译文' + item.id, null)
    await editor.savePrefillToParaTranz(item, draft)
  }
  assert.equal(reads(db).length, before)
  await editor.restoreListAfterSave()
  assert.equal(reads(db).length, before + 1)
  assert.equal(saves(db).length, 3)
  assert.deepEqual(editor.items.map(row => row.translation), ['机器译文1', '机器译文2', '机器译文3'])
})

test('locked status never carries over, and browsing alone never creates drafts', async t => {
  const { db, editor } = await workspace(t, { rows: [row(1, { stage: 9 }), row(2), untranslated(3)] })
  await editor.move(1)
  assert.equal(editor.editStage, 1)
  await editor.move(1)
  assert.equal(editor.dirty, false)
  assert.equal(writes(db).length, 0)
  editor.input('输入')
  assert.equal(editor.editStage, 1)
  editor.editStage = -1
  editor.save(true)
  assert.equal(saves(db).length, 0)
})

test('a prefill with a lost acknowledgement verifies the existing translation without repeating PUT', async t => {
  const { db, editor } = await workspace(t, { rows: [untranslated(1)] })
  const item = editor.selected
  const draft = await editor.savePrefillDraft(item, '机器译文', null)
  db.save = async body => {
    db.rows[0].translation = body.translation
    return fail(502, '响应丢失')
  }
  await assert.rejects(editor.savePrefillToParaTranz(item, draft), /响应丢失/)
  await editor.savePrefillToParaTranz(item, draft, true)
  assert.equal(saves(db).length, 1)
  assert.equal(db.drafts['1/1'], undefined)
  assert.equal(editor.dirty, false)
})

test('prefill retries preserve newer local and remote edits', async t => {
  const { db, editor } = await workspace(t, { rows: [untranslated(1)] })
  const item = editor.selected
  const draft = await editor.savePrefillDraft(item, '本机预填充', null)
  db.rows[0].translation = '远端人工修改'
  await assert.rejects(editor.savePrefillToParaTranz(item, draft, true), /远端词条已变化/)
  editor.input('本机人工修改')
  await assert.rejects(editor.savePrefillToParaTranz(item, draft, true), /草稿已被修改/)
  await editor.flushDraft(true)
  assert.equal(saves(db).length, 0)
  assert.equal(db.drafts['1/1'].translation, '本机人工修改')
})

test('a queued prefill cannot replace a draft received while the disk was busy', async t => {
  const { editor, db } = await workspace(t, { mount: true, rows: [row(1), untranslated(2)] })
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  db.beforeWrite = async body => {
    if (body.stringId === 1) { started.resolve(); await finish.promise }
  }
  editor.input('阻塞队列的第一次写入')
  const writing = editor.flushDraft(true)
  await started.promise
  const queued = editor.savePrefillDraft(editor.items[1], '先前生成的译文', null)
  const newer = { translation: '此时由其他窗口写入的草稿', stage: 0, updatedAt: 'v2' }
  db.drafts['1/2'] = newer
  db.draftUpdated({ accountId: 1, connectionEpoch: 1, projectId: 1, stringId: 2, draft: newer })
  finish.resolve()
  await writing
  await assert.rejects(queued, /草稿.*变化|新.*草稿/)
  assert.equal(writes(db).filter(call => call.body.stringId === 2).length, 0)
  assert.equal(editor.drafts['1/2'].translation, newer.translation)
  assert.equal(db.drafts['1/2'].translation, newer.translation)
})

test('opening a project reads only its own drafts and shows the recovery notice once', async t => {
  const { db, editor } = await workspace(t, {
    drafts: { '1/1': old, '2/200': old }, recovery: '已从备份恢复本地草稿',
  })
  await editor.bootstrap(1, 11)
  const call = db.calls.find(c => c.action === 'drafts')
  assert.equal(call.body.projectId, 1)
  assert.equal(call.body.expectedConnectionEpoch, 1)
  assert.deepEqual(Object.keys(editor.drafts), ['1/1'])
  assert.equal(editor.draftRecovery, db.recovery)
  editor.draftRecovery = ''
  await editor.bootstrap(1, 12)
  assert.equal(editor.draftRecovery, '')
})

test('a late blank check cannot roll back a successful edit and save', async t => {
  const pending = Promise.withResolvers()
  const { editor, db } = await workspace(t, { rows: [untranslated(1)], read: () => pending.promise })
  editor.input('现在是非空')
  editor.save(false)
  await editor.waitForSubmissions()
  pending.resolve(ok(untranslated(1)))
  await tick()
  assert.equal(editor.text, '现在是非空')
  assert.equal(editor.selected.translation, '现在是非空')
  assert.equal(editor.items[0].translation, '现在是非空')
  assert.equal(editor.dirty, false)
  assert.deepEqual(db.drafts, {})
})

test('a failed blank check blocks status-only changes until the remote value is known', async t => {
  const { editor, db } = await workspace(t, {
    rows: [untranslated(1), row(2)], read: () => fail(502, '暂不可用'),
  })
  editor.save(true, 2)
  await tick()
  assert.equal(editor.selected.id, 1)
  assert.equal(editor.editStage, 0)
  editor.setSaveStage(2)
  assert.equal(editor.editStage, 0)
  assert.equal(saves(db).length, 0)
  assert.match(editor.error, /远端译文/)
})

test('marking a verified blank as disputed really submits the status before advancing', async t => {
  const { db, editor } = await workspace(t, { rows: [untranslated(1), row(2)] })
  editor.save(true, 2)
  await editor.waitForSubmissions()
  await tick()
  assert.equal(saves(db).length, 1)
  assert.equal(db.rows[0].stage, 2)
  assert.equal(editor.selected.id, 2)
})

test('typing while restoring the remote value does not discard new input', async t => {
  const { db, editor } = await workspace(t, { drafts: { '1/1': old } })
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  db.beforeWrite = async body => { if (body.remove) { started.resolve(); await pending.promise } }
  const restoring = editor.discardDraft()
  await started.promise
  editor.input('恢复过程中输入的新译文')
  pending.resolve()
  await restoring
  await editor.flushDraft(true)
  assert.equal(editor.text, '恢复过程中输入的新译文')
  assert.equal(db.drafts['1/1'].translation, editor.text)
})

test('late cleanup never deletes a newer same-content draft version', async t => {
  const { db, editor } = await workspace(t)
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  db.save = async () => { started.resolve(); return pending.promise }
  editor.input('相同的内容')
  editor.save(false)
  await started.promise
  const later = { translation: '相同的内容', stage: 1, updatedAt: 'later' }
  db.drafts['1/1'] = later
  editor.drafts['1/1'] = structuredClone(later)
  pending.resolve(ok(row(1, { translation: later.translation, updatedAt: 'v2' })))
  await editor.waitForSubmissions()
  assert.deepEqual(db.drafts['1/1'], later)
  assert.equal(writes(db).length, 1)
})

test('opening a failure never invents a persisted draft after a manual discard', async t => {
  const { db, editor } = await workspace(t)
  db.save = () => fail(503, '暂不可用')
  editor.input('已经放弃的编辑')
  editor.save(false)
  await editor.waitForSubmissions()
  await editor.discardDraft()
  assert.deepEqual(db.drafts, {})
  await editor.openSubmission(editor.submissionFailures[0].id)
  assert.equal(editor.text, '远端1')
  assert.deepEqual(editor.drafts, {})
  editor.input('新的编辑')
  await editor.flushDraft(true)
  assert.equal(db.drafts['1/1'].translation, '新的编辑')
})

test('page, page size, filters and checked rows remain consistent after list errors', async t => {
  const { editor, db } = await workspace(t, { rows: Array.from({ length: 110 }, (_, i) => row(i + 1)) })
  await editor.paginate(2)
  editor.selectedIds = [51, 54]
  const check = () => {
    assert.equal(editor.page, 2)
    assert.equal(editor.pageSize, 50)
    assert.equal(editor.selected.id, 51)
    assert.equal(editor.items[0].id, 51)
    assert.deepEqual(editor.selectedIds, [51, 54])
    assert.equal(editor.sort, 'default')
    assert.equal(editor.stageFilter, null)
    assert.match(editor.error, /暂不可用/)
  }
  db.failFile = 11
  await editor.paginate(3)
  check()
  await editor.changePageSize(100)
  check()
  editor.filter(1)
  await tick()
  check()
  editor.sort = 'length'
  await tick()
  check()
  db.failFile = null
  await editor.paginate(3)
  assert.equal(editor.page, 3)
  assert.equal(editor.selected.id, 101)
})

test('changing sort during a slow request ignores late results and restores controls on explicit cancellation', async t => {
  const { editor, db } = await workspace(t, { rows: [row(1), row(2, { original: 'a much longer text' })] })
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  db.beforeList = async () => { started.resolve(); await pending.promise }
  editor.sort = 'length'
  await started.promise
  editor.cancelListLoad()
  assert.equal(editor.listBusy, false)
  assert.equal(editor.sort, 'default')
  assert.equal(editor.visibleItems[0].id, 1)
  db.beforeList = null
  await tick()
  editor.filter(0)
  await tick()
  assert.equal(editor.items.length, 0)
  pending.resolve()
  await tick()
  assert.equal(editor.stageFilter, 0)
  assert.equal(editor.items.length, 0)
  assert.equal(editor.selected, null)
})

test('global length order remains stable across out-of-order pages and saves reuse the sorted list', async t => {
  const rows = Array.from({ length: 3205 }, (_, i) => row(i + 1, { original: 'same length' }))
  const { editor, db } = await workspace(t, { rows })
  const ready = Promise.withResolvers(), finish = Promise.withResolvers()
  let active = 0, peak = 0
  db.beforeList = async body => {
    if (body.pageSize !== 800 || body.page === 1) return
    active++
    peak = Math.max(peak, active)
    if (body.page === 2) await finish.promise
    if (body.page === 4) ready.resolve()
    active--
  }
  editor.sort = 'length'
  await ready.promise
  finish.resolve()
  for (let n = 0; n < 20 && editor.listBusy; n++) await tick()
  assert.equal(editor.listBusy, false)
  assert.ok(peak > 1 && peak <= 3)
  const scans = () => reads(db).filter(c => c.body.pageSize === 800).length
  assert.equal(scans(), 5)
  await editor.paginate(17)
  assert.equal(editor.selected.id, 801)
  editor.input('排序后提交')
  editor.save(false)
  await editor.waitForSubmissions()
  await editor.paginate(18)
  await editor.paginate(17)
  assert.equal(editor.text, '排序后提交')
  assert.equal(scans(), 5)
})

test('undo during a delayed autosave clears the obsolete disk version without navigation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = Promise.withResolvers(), pending = Promise.withResolvers()
  const { editor, db } = await workspace(t, { beforeWrite: async () => { started.resolve(); await pending.promise } })
  editor.input('临时输入')
  t.mock.timers.tick(451)
  await started.promise
  editor.input('远端1')
  pending.resolve()
  await tick()
  t.mock.timers.tick(451)
  await tick()
  assert.equal(editor.dirty, false)
  assert.deepEqual(db.drafts, {})
  assert.equal(editor.draftStatus, '')
})

test('MCP receives a consistent final selection and one update per typing turn', async t => {
  const reports = []
  const { editor } = await workspace(t, { mount: true, report: snapshot => reports.push(snapshot) })
  reports.length = 0
  await editor.select(editor.items[1])
  await tick()
  assert.ok(reports.length)
  assert.ok(reports.every(snapshot => snapshot.selected.id === 2 && snapshot.editorText === '远端2' && !snapshot.dirty))
  reports.length = 0
  editor.input('输入')
  editor.input('输入完成')
  await tick()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].editorText, '输入完成')
  assert.equal(reports[0].dirty, true)
})
