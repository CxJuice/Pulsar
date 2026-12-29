const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { isTranslationTimeout, withTranslationTimeoutRetries } = require('../electron/translation-retry.cjs');

const mainPath = path.resolve(__dirname, '../electron/main.cjs');
const requireFromMain = createRequire(mainPath);
const source = fs.readFileSync(mainPath, 'utf8').split('if (!smoke && !app.requestSingleInstanceLock())')[0];

function harness(t, overrides = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sckit-state-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const sessions = new Map();
  const ipcHandlers = new Map();
  const getSession = name => {
    if (!sessions.has(name)) sessions.set(name, {
      proxy: { mode: 'system' },
      async setProxy(config) { this.proxy = config; },
      async closeAllConnections() {},
      async clearStorageData() { this.storageCleared = true; },
      async resolveProxy() { return 'DIRECT'; },
      cookies: { async get() { return []; }, async flushStore() {} },
    });
    return sessions.get(name);
  };
  const autoUpdater = Object.assign(new EventEmitter(), {
    async checkForUpdates() { return null; },
    quitAndInstall() {},
  });
  const electron = {
    app: { getAppPath: () => folder, getPath: () => folder, setPath() {}, isPackaged: false },
    protocol: { registerSchemesAsPrivileged() {} },
    net: overrides.net || {},
    ipcMain: { handle(name, action) { ipcHandlers.set(name, action); }, on(name, action) { ipcHandlers.set(name, action); } },
    session: { defaultSession: getSession('default'), fromPartition: getSession },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: value => Buffer.from(Buffer.from(value).toString('base64')),
      decryptString: value => Buffer.from(value.toString(), 'base64').toString(),
    },
    dialog: { showErrorBox() { throw new Error('Unexpected service error dialog'); } },
  };
  const context = vm.createContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'electron-updater') return { autoUpdater };
      if (name === './presence.cjs') return () => ({ stop() {} });
      if (name === 'node:child_process' && overrides.spawn) return { spawn: overrides.spawn };
      return requireFromMain(name);
    },
    process: { argv: [], env: overrides.env || {}, platform: 'win32' },
    __dirname: path.dirname(mainPath), Buffer, URL, AbortSignal, AbortController,
    setTimeout, clearTimeout, fetch: overrides.fetch || fetch,
  });
  vm.runInContext(source, context, { filename: mainPath });
  const run = expression => vm.runInContext(expression, context);
  return { run, context, folder, sessions, electron, ipcHandlers, autoUpdater };
}

test('an unwritable diagnostics log cannot turn a confirmed save into a service failure', async t => {
  const saved = { id: 9, translation: '已保存' };
  const h = harness(t, { fetch: async () => ({ ok: true, status: 200, json: async () => saved }) });
  const blocked = path.join(h.folder, 'app.log');
  fs.mkdirSync(blocked);
  const result = await h.run("serviceRequest('/rpc/save', 'POST', { stringId: 9 })");
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, saved);
  await h.run('appLog.flush()');
  assert.equal(fs.statSync(blocked).isDirectory(), true);
});

test('diagnostics batch writes in order, cap pending lines and rotate one previous log', async t => {
  const h = harness(t);
  const filename = path.join(h.folder, 'app.log');
  const { createAppLog } = require('../electron/app-log.cjs');
  const logger = createAppLog(filename, 16_384);
  for (let index = 0; index < 300; index++) logger.write(`message ${index}`);
  assert.equal(fs.existsSync(filename), false);
  const flush = logger.flush();
  logger.write('after\nflush');
  await Promise.all([flush, logger.flush()]);
  const lines = fs.readFileSync(filename, 'utf8').trim().split('\n');
  assert.equal(lines.length, 257);
  assert.match(lines[0], /message 44$/);
  assert.match(lines.at(-2), /message 299$/);
  assert.match(lines.at(-1), /after flush$/);
  for (const value of ['一', '二']) {
    for (let n = 0; n < 4; n++) logger.write(value.repeat(1024));
    await logger.flush();
  }
  assert.match(fs.readFileSync(filename + '.1', 'utf8'), /一/);
  assert.match(fs.readFileSync(filename, 'utf8'), /二/);
});

test('LLM URL, model, prompt and API key survive inactive-provider saves and rereading', t => {
  const h = harness(t);
  h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), provider: 'llm', llmRequestUrl: 'https://example.test/v1/chat/completions', llmModel: 'test-model', llmPrefixPrompt: 'Keep placeholders.', llmApiKey: 'test-only-key' })`);
  h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), provider: 'google', llmRequestUrl: '', llmModel: '', llmPrefixPrompt: '' })`);
  const saved = h.run('readTranslationSettings()');
  assert.equal(saved.llmRequestUrl, 'https://example.test/v1/chat/completions');
  assert.equal(saved.llmModel, 'test-model');
  assert.equal(saved.llmPrefixPrompt, 'Keep placeholders.');
  assert.equal(saved.llmApiKey, 'test-only-key');
  assert.equal(h.run('publicTranslationSettings()').llmConfigured, true);
  assert.equal('llmApiKey' in h.run('publicTranslationSettings()'), false);
  h.run(`saveTranslationSettings({ ...readTranslationSettings(), provider: 'llm', llmPrefixPrompt: '' })`);
  assert.equal(h.run('readTranslationSettings().llmPrefixPrompt'), '');
});

test('unreadable translation settings are never replaced by default provider preferences', async t => {
  const h = harness(t);
  h.run('validateSender = () => {}; registerIpc()');
  const filename = path.join(h.folder, 'translation-settings.bin');
  for (const damaged of [Buffer.from('broken'), h.electron.safeStorage.encryptString('[]')]) {
    fs.writeFileSync(filename, damaged);
    for (const [handler, input] of [
      ['sc:translation-settings:get'],
      ['sc:translation-selection:save', { provider: 'google' }],
      ['sc:translation-settings:save', h.run('defaultTranslationSettings()')],
    ]) {
      const result = await h.ipcHandlers.get(handler)({}, input);
      assert.equal(result.ok, false);
      assert.match(result.message, /翻译设置.*备份/);
      assert.deepEqual(fs.readFileSync(filename), damaged);
    }
  }
  fs.writeFileSync(filename, h.electron.safeStorage.encryptString('{"provider":"llm","llmApiKey":"test-only"}'));
  const restored = await h.ipcHandlers.get('sc:translation-settings:get')({});
  assert.equal(restored.data.llmConfigured, true);
  assert.equal('llmApiKey' in restored.data, false);
  const original = fs.readFileSync(filename);
  h.electron.safeStorage.decryptString = () => { throw Object.assign(new Error('Missing keyring'), { code: 'ENOENT' }); };
  const blocked = await h.ipcHandlers.get('sc:translation-settings:save')({}, h.run('defaultTranslationSettings()'));
  assert.equal(blocked.ok, false);
  assert.deepEqual(fs.readFileSync(filename), original);
});

function tokenLoginHarness(t, { redirect = '/', cookies = true, serviceOk = true, requestError = false } = {}) {
  const submissions = [], credentialCalls = [];
  const oldCookie = { name: 'sid', value: 'previous-session', domain: 'paratranz.cn', path: '/', hostOnly: true, secure: true, httpOnly: true, session: true, sameSite: 'lax' };
  const newCookie = { ...oldCookie, value: 'new-session', session: false, expirationDate: 2_000_000_000 };
  const cookieJar = initial => {
    let values = initial;
    return {
      async get() { return values; }, async flushStore() {},
      async remove(_url, name) { values = values.filter(cookie => cookie.name !== name); },
      async set(details) {
        values = values.filter(cookie => cookie.name !== details.name);
        values.push({ ...details, domain: details.domain || 'paratranz.cn', hostOnly: !details.domain, session: !details.expirationDate });
      },
    };
  };
  const h = harness(t, { net: { request(options) {
    options.session.cookies = cookieJar([]);
    const request = new EventEmitter();
    const submission = { options, headers: {}, body: '', followed: false, aborted: false };
    submissions.push(submission);
    request.setHeader = (name, value) => { submission.headers[name] = value; };
    request.abort = () => { submission.aborted = true; };
    request.followRedirect = () => {
      submission.followed = true;
      const response = new EventEmitter(); response.statusCode = 200;
      request.emit('response', response);
      response.emit('data', Buffer.from('<html>ParaTranz</html>'));
      response.emit('end');
    };
    request.end = body => {
      submission.body = body;
      queueMicrotask(async () => {
        if (requestError) return request.emit('error', new Error('test network failure'));
        if (cookies) {
          await options.session.cookies.set(newCookie);
          await options.session.cookies.set({ ...newCookie, name: 'unrelated', value: 'excluded' });
        }
        request.emit('redirect', 302, 'GET', new URL(redirect, 'https://paratranz.cn').href, {});
      });
    };
    return request;
  } } });
  const liveCookies = cookieJar([oldCookie]);
  h.sessions.set('persist:paratranz', { cookies: liveCookies });
  h.context.recordCredentialCall = (endpoint, body) => {
    credentialCalls.push({ endpoint, body });
    return serviceOk ? { ok: true, data: { authenticated: true, mode: 'session', user: { id: 2 } } } : { ok: false, status: 401, message: 'Not authenticated' };
  };
  h.run(`serviceRequest = async (endpoint, method, body) => recordCredentialCall(endpoint, body); validateSender = () => {}; registerIpc()`);
  return { ...h, submissions, credentialCalls, liveCookies, oldCookie, newCookie };
}

test('Token login submits the website form, follows redirects and connects using the resulting Cookie', async t => {
  const h = tokenLoginHarness(t);
  const token = '0123456789abcdefghijklmnopqrstuv';
  h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), proxy: { mode: 'socks5', host: '127.0.0.1', port: 10808 } })`);
  const result = await h.ipcHandlers.get('sc:connect')({}, token, true, 0);
  assert.equal(result.ok, true);
  assert.equal(result.data.mode, 'session');
  assert.equal(h.submissions.length, 1);
  const submitted = h.submissions[0];
  assert.equal(submitted.options.url, 'https://paratranz.cn/oauth/token');
  assert.equal(submitted.options.method, 'POST');
  assert.equal(submitted.options.redirect, 'manual');
  assert.equal(submitted.options.credentials, 'include');
  assert.equal(submitted.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(submitted.body, `token=${token}`);
  assert.equal(submitted.followed, true);
  assert.equal(submitted.options.session.storageCleared, true);
  assert.equal(submitted.options.session.proxy.proxyRules, 'socks5://127.0.0.1:10808');
  assert.equal([...h.sessions.keys()].find(name => name.startsWith('paratranz-token-')).startsWith('persist:'), false);
  assert.equal(h.credentialCalls.length, 1);
  assert.equal(h.credentialCalls[0].endpoint, '/credentials');
  assert.equal(h.credentialCalls[0].body.cookie, 'sid=new-session');
  assert.equal('token' in h.credentialCalls[0].body, false);
  assert.equal((await h.liveCookies.get())[0].expirationDate, h.newCookie.expirationDate);
  assert.equal(fs.readFileSync(path.join(h.folder, 'credentials.bin'), 'utf8').includes(token), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.folder, 'connection.json'), 'utf8')).mode, 'token');
});

test('Token login makes the exchanged web session available to presence authentication', async t => {
  const h = tokenLoginHarness(t);
  assert.equal((await h.ipcHandlers.get('sc:connect')({}, '0'.repeat(32), false, 0)).ok, true);
  await h.run('presenceCredentials()');
  assert.equal(h.credentialCalls.at(-1).endpoint, '/internal/presence');
  assert.equal(h.credentialCalls.at(-1).body.cookie, 'sid=new-session');
});

test('local credential errors report a warning without concealing a completed account switch', async t => {
  const h = tokenLoginHarness(t);
  const key = path.join(h.folder, 'credentials.bin');
  fs.writeFileSync(key, h.electron.safeStorage.encryptString(JSON.stringify({ token: '1'.repeat(32) })));
  const encrypt = h.electron.safeStorage.encryptString;
  h.electron.safeStorage.encryptString = input => {
    if (input.includes('"token"')) throw new Error('keyring unavailable');
    return encrypt(input);
  };
  const result = await h.ipcHandlers.get('sc:connect')({}, '2'.repeat(32), true, 0);
  assert.equal(result.ok, true);
  assert.equal(result.data.user.id, 2);
  assert.match(result.message, /已登录.*Token/);
  assert.equal(fs.existsSync(key), false);
  assert.equal((await h.run('restoreConnection()')).ok, true);
  assert.equal(h.submissions.length, 1);
  assert.equal(h.credentialCalls.at(-1).body.cookie, 'sid=new-session');
});

test('a fresh profile is signed out quietly after one cookie read and no retry delays', async t => {
  const h = harness(t);
  const delays = [];
  let reads = 0;
  h.context.setTimeout = (run, duration) => { delays.push(duration); return setImmediate(run); };
  h.electron.session.fromPartition('persist:paratranz').cookies.get = async () => { reads++; return []; };
  const result = await h.run('restoreConnection()');
  assert.equal(reads, 1);
  assert.deepEqual(delays, []);
  assert.equal(result.ok, true);
  assert.equal(result.data.authenticated, false);
  assert.equal(result.data.mode, 'none');
});

test('a legacy session without a preferences file is restored when a cookie exists', async t => {
  const h = tokenLoginHarness(t);
  const result = await h.run('restoreConnection()');
  assert.equal(result.ok, true);
  assert.equal(result.data.authenticated, true);
  assert.equal(h.credentialCalls.length, 1);
  assert.equal(h.credentialCalls[0].body.cookie, 'sid=previous-session');
});

test('manual Token login waits for startup connection restoration before submitting', async t => {
  const h = tokenLoginHarness(t);
  h.run('connectionRestoration = new Promise(resolve => { globalThis.finishRestoration = resolve; })');
  const pending = h.ipcHandlers.get('sc:connect')({}, '0'.repeat(32), false, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.submissions.length, 0);
  assert.equal(h.credentialCalls.length, 0);
  h.run('finishRestoration()');
  assert.equal((await pending).ok, true);
  assert.equal(h.submissions.length, 1);
  assert.equal(h.credentialCalls[0].body.cookie, 'sid=new-session');
});

test('a rejected Token cannot reuse or overwrite an existing login or saved Token', async t => {
  const h = tokenLoginHarness(t, { redirect: '/login?fail=1&message=Token%20error', cookies: false });
  fs.writeFileSync(path.join(h.folder, 'credentials.bin'), 'previous archive');
  fs.writeFileSync(path.join(h.folder, 'connection.json'), '{"mode":"session"}');
  const result = await h.ipcHandlers.get('sc:connect')({}, '0'.repeat(32), true, 0);
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.equal(h.submissions[0].followed, false);
  assert.equal(h.credentialCalls.length, 0);
  assert.deepEqual(await h.liveCookies.get(), [h.oldCookie]);
  assert.equal(fs.readFileSync(path.join(h.folder, 'credentials.bin'), 'utf8'), 'previous archive');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.folder, 'connection.json'), 'utf8')).mode, 'session');
});

test('missing Cookie, network failures and external redirects never connect', async t => {
  for (const options of [{ cookies: false }, { requestError: true }, { redirect: 'https://example.test/' }]) {
    const h = tokenLoginHarness(t, options);
    const result = await h.ipcHandlers.get('sc:connect')({}, '0'.repeat(32), false, 0);
    assert.equal(result.ok, false);
    assert.equal(h.credentialCalls.length, 0);
    assert.deepEqual(await h.liveCookies.get(), [h.oldCookie]);
    assert.equal(h.run('tokenLoginInFlight'), false);
  }
});

test('account verification failure restores the previous Cookie and keeps saved credentials', async t => {
  const h = tokenLoginHarness(t, { serviceOk: false });
  fs.writeFileSync(path.join(h.folder, 'credentials.bin'), 'previous archive');
  const result = await h.ipcHandlers.get('sc:connect')({}, '0'.repeat(32), true, 0);
  assert.equal(result.status, 401);
  assert.equal(h.credentialCalls.length, 1);
  assert.equal((await h.liveCookies.get())[0].value, 'previous-session');
  assert.equal(fs.readFileSync(path.join(h.folder, 'credentials.bin'), 'utf8'), 'previous archive');
});

test('saved Bearer Tokens use website login and an unremembered Token falls back to the web session', async t => {
  const h = tokenLoginHarness(t);
  const saved = h.electron.safeStorage.encryptString(JSON.stringify({ token: `Bearer ${'0'.repeat(32)}`, projectId: 8340 }));
  fs.writeFileSync(path.join(h.folder, 'credentials.bin'), saved);
  fs.writeFileSync(path.join(h.folder, 'connection.json'), '{"mode":"token"}');
  assert.equal((await h.run('restoreConnection()')).ok, true);
  assert.equal(h.submissions[0].body, `token=${'0'.repeat(32)}`);
  assert.equal(h.credentialCalls[0].body.projectId, 0);
  await h.ipcHandlers.get('sc:connect')({}, '1'.repeat(32), false, 0);
  assert.equal(fs.existsSync(path.join(h.folder, 'credentials.bin')), false);
  assert.equal((await h.run('restoreConnection()')).ok, true);
  assert.equal(h.submissions.length, 2);
  assert.equal(h.credentialCalls.at(-1).body.cookie, 'sid=new-session');
});

test('invalid Token format and concurrent logins are rejected before issuing network requests', async t => {
  const h = tokenLoginHarness(t);
  for (const token of [null, '', 'short', '0'.repeat(31), '0'.repeat(33), '0'.repeat(31) + '\n', '0'.repeat(30) + '\n0']) {
    assert.equal((await h.ipcHandlers.get('sc:connect')({}, token, false, 0)).ok, false);
  }
  assert.equal(h.submissions.length, 0);
  h.run('tokenLoginInFlight = true');
  assert.equal((await h.ipcHandlers.get('sc:connect')({}, '0'.repeat(32), false, 0)).ok, false);
  assert.equal((await h.run('login(0)')).ok, false);
  assert.equal(h.submissions.length, 0);
});

test('testing unsaved proxy values leaves login, translation and persisted settings unchanged', async t => {
  const h = harness(t);
  h.run(`probeProxyUrl = async target => ({ target: new URL(target).origin, ok: true, status: 200, elapsedMs: 1 })`);
  const modes = ['http', 'socks5', 'direct', 'system'];
  for (const mode of modes) {
    const result = await h.run(`testProxyConnectivity({ mode: '${mode}', host: '127.0.0.1', port: 7890 })`);
    assert.equal(result.ok, true);
    assert.equal(result.results.length, 2);
  }
  assert.equal(h.sessions.has('persist:paratranz'), false);
  assert.equal(h.sessions.has('persist:translation-web'), false);
  assert.equal(h.run('readTranslationSettings().proxy.mode'), 'system');
  assert.equal(fs.existsSync(path.join(h.folder, 'translation-settings.bin')), false);
});

test('global proxy settings cover all desktop sessions and encode IPv6 correctly', async t => {
  const h = harness(t);
  await h.run(`configureGlobalProxy({ proxy: { mode: 'socks5', host: '[::1]', port: 1080 } })`);
  for (const name of ['default', 'persist:paratranz', 'persist:translation-web', 'persist:cambridge']) {
    assert.equal(h.sessions.get(name).proxy.proxyRules, 'socks5://[::1]:1080');
  }
  assert.equal(h.run(`serviceProxyUrl({ proxy: { mode: 'socks5', host: '[::1]', port: 1080 } })`), 'socks5h://[::1]:1080');
  assert.throws(() => h.run(`proxyForTest({ mode: 'http', host: 'http://127.0.0.1', port: 7890 })`));
  assert.throws(() => h.run(`proxyForTest({ mode: 'socks5', host: '127.0.0.1', port: 65536 })`));
});

test('proxy change rolls settings back when service restoration fails', async t => {
  const h = harness(t);
  h.run(`validateSender = () => {}; globalThis.restartCount = 0;
    configureGlobalProxy = async settings => { globalThis.lastProxy = settings.proxy.mode; };
    restartService = async () => { if (++restartCount === 1) throw new Error('simulated restart failure'); };
    registerIpc()`);
  const result = await h.ipcHandlers.get('sc:translation-settings:save')({}, {
    ...h.run('defaultTranslationSettings()'), proxy: { mode: 'direct' },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /已恢复原设置/);
  assert.equal(h.run('readTranslationSettings().proxy.mode'), 'system');
  assert.equal(h.run('lastProxy'), 'system');
  assert.equal(h.run('restartCount'), 2);
});

test('connectivity probes finish at response headers and enforce an overall deadline', async t => {
  const h = harness(t);
  const server = http.createServer((request, response) => {
    if (request.url === '/headers') { response.writeHead(200); response.flushHeaders(); }
    // /stall deliberately never sends a response.
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = await h.run(`probeProxyUrl('${base}/headers', undefined, 500)`);
  assert.equal(headers.ok, true);
  assert.equal(headers.status, 200);
  const stalled = await h.run(`probeProxyUrl('${base}/stall', undefined, 50)`);
  assert.equal(stalled.ok, false);
  assert.equal(stalled.message, '连接超时');
  assert.ok(stalled.elapsedMs < 1000);
});

test('expired login credentials are not retried as cookie-readiness failures', async t => {
  const h = harness(t);
  h.sessions.set('persist:paratranz', { cookies: { async get() {
    return [{ name: 'sid', value: 'test-session' }, { name: 'unrelated', value: 'excluded' }];
  } } });
  h.run(`globalThis.credentialCalls = 0; serviceRequest = async () => { credentialCalls++; return { ok: false, status: 401 }; }`);
  const result = await h.run('cookieConnection(0, 8)');
  assert.equal(result.status, 401);
  assert.equal(h.run('credentialCalls'), 1);
  assert.equal(h.run(`cookieHeader([{ name: 'sid', value: 'test-session' }])`), 'sid=test-session');
});

test('login retries cookie readiness before connecting and accepts an existing session', async t => {
  const h = harness(t);
  let reads = 0;
  h.sessions.set('persist:paratranz', { cookies: {
    async get() { return ++reads === 1 ? [] : [{ name: 'sid', value: 'test-session' }]; },
  } });
  h.run(`serviceRequest = async () => ({ ok: true, data: { authenticated: true } })`);
  const result = await h.run('cookieConnection(0, 2)');
  assert.equal(result.ok, true);
  assert.equal(reads, 2);
});

test('session login cookies are stored using safeStorage and restored without overwriting live cookies', async t => {
  const h = harness(t);
  const stored = [{ name: 'sid', value: 'test-session', domain: 'paratranz.cn', path: '/', hostOnly: true, secure: true, httpOnly: true, session: true, sameSite: 'lax' },
    { name: 'user', value: 'test-user', domain: '.paratranz.cn', path: '/', hostOnly: false, session: true, sameSite: 'lax' },
    { name: 'locale', value: 'zh-CN', domain: 'paratranz.cn', session: false },
    { name: 'unrelated', value: 'excluded', domain: 'paratranz.cn', session: true }];
  let cookies = stored;
  const restored = [];
  h.sessions.set('persist:paratranz', { cookies: {
    async get() { return cookies; }, async flushStore() {}, async set(details) { restored.push(details); },
  } });
  await h.run(`persistLoginSession(session.fromPartition('persist:paratranz'))`);
  const archive = fs.readFileSync(path.join(h.folder, 'paratranz-session.bin'), 'utf8');
  assert.equal(archive.includes('test-session'), false);
  cookies = [stored[0]];
  await h.run('restoreLoginSession()');
  assert.equal(restored.length, 1);
  assert.equal(restored[0].name, 'user');
  assert.equal(restored[0].domain, '.paratranz.cn');
  assert.equal('expirationDate' in restored[0], false);
  restored.length = 0;
  cookies = [];
  await h.run('restoreLoginSession()');
  assert.equal(restored.length, 2);
  assert.equal('domain' in restored.find(cookie => cookie.name === 'sid'), false);
});

test('disconnect removes the saved login snapshot and the login session storage', async t => {
  const h = harness(t);
  let cleared = false;
  h.sessions.set('persist:paratranz', { async clearStorageData() { cleared = true; } });
  fs.writeFileSync(path.join(h.folder, 'paratranz-session.bin'), 'test snapshot');
  h.run(`validateSender = () => {}; serviceRequest = async () => ({ ok: true }); registerIpc()`);
  const result = await h.ipcHandlers.get('sc:disconnect')({});
  assert.equal(result.ok, true);
  assert.equal(cleared, true);
  assert.equal(fs.existsSync(path.join(h.folder, 'paratranz-session.bin')), false);
});

test('partial logout still revokes the service session, warns, and does not poison the next login', async t => {
  const h = tokenLoginHarness(t);
  fs.mkdirSync(path.join(h.folder, 'credentials.bin'));
  fs.writeFileSync(path.join(h.folder, 'paratranz-session.bin'), 'unusable');
  h.sessions.get('persist:paratranz').clearStorageData = async () => { throw new Error('busy'); };
  const result = await h.ipcHandlers.get('sc:disconnect')({});
  assert.equal(result.ok, true);
  assert.match(result.message, /断开.*未能清除/);
  assert.equal(h.credentialCalls.length, 1);
  assert.equal(h.credentialCalls[0].endpoint, '/credentials');
  assert.equal(fs.existsSync(path.join(h.folder, 'paratranz-session.bin')), false);
  await h.run('restoreConnection()');
  assert.equal(h.credentialCalls.length, 1);
  assert.equal((await h.ipcHandlers.get('sc:connect')({}, '2'.repeat(32), false, 0)).ok, true);
  assert.equal(h.submissions.length, 1);
});

test('logout invalidates a login waiting for startup restoration and does not wait for that restoration', async t => {
  const h = harness(t); let release;
  h.context.restorationGate = new Promise(resolve => { release = resolve; });
  const calls = [];
  h.context.record = (endpoint, method) => { calls.push([endpoint, method]); return {ok:true}; };
  h.run(`validateSender = () => {}; serviceRequest = async (endpoint, method) => record(endpoint, method); connectionRestoration = restorationGate; registerIpc()`);
  const connect = h.ipcHandlers.get('sc:connect')({}, '0123456789abcdefghijklmnopqrstuv', true, 0);
  assert.equal((await h.ipcHandlers.get('sc:disconnect')({})).ok, true);
  release(); assert.equal((await connect).status, 499);
  assert.deepEqual(calls, [['/credentials', 'DELETE']]);
  assert.equal(h.run('activeServiceCredentials'), null);
});

test('logout during candidate login cannot restore old cookies or recreate persisted credentials', async t => {
  const h = tokenLoginHarness(t); let release, started;
  const began = new Promise(resolve => { started = resolve; });
  h.context.submitGate = new Promise(resolve => { release = resolve; }); h.context.started = started;
  h.run('submitParaTranzToken = async () => { started(); await submitGate; return {ok:true}; }');
  h.sessions.get('persist:paratranz').clearStorageData = async () => { await h.liveCookies.remove('https://paratranz.cn', 'sid'); };
  const connect = h.ipcHandlers.get('sc:connect')({}, '0123456789abcdefghijklmnopqrstuv', true, 0);
  await began; const logout = h.ipcHandlers.get('sc:disconnect')({}); release();
  assert.equal((await connect).ok, false); await logout;
  assert.deepEqual(await h.liveCookies.get(), []);
  assert.equal(h.credentialCalls.filter(call => call.body?.cookie).length, 0);
  assert.equal(fs.existsSync(path.join(h.folder, 'credentials.bin')), false);
});

test('logout during a proxy restart prevents restoration of the captured account', async t => {
  const h = harness(t); let release, started;
  const began = new Promise(resolve => { started = resolve; });
  h.context.restartGate = new Promise(resolve => { release = resolve; }); h.context.started = started;
  const calls = []; h.context.record = (endpoint, method) => { calls.push([endpoint, method]); return {ok:true}; };
  h.run(`validateSender = () => {}; serviceRequest = async (endpoint, method) => record(endpoint, method);
    stopService = async () => {}; startService = async () => { started(); await restartGate; };
    activeServiceCredentials = {cookie:'sid=old'}; registerIpc()`);
  const restart = h.run('restartService()'); await began;
  await h.ipcHandlers.get('sc:disconnect')({}); release(); await restart;
  assert.equal(calls.some(([endpoint, method]) => endpoint === '/credentials' && method === 'POST'), false);
});

test('a new login waits for logout credential deletion to finish', async t => {
  const h=tokenLoginHarness(t);let release,started;
  const began=new Promise(resolve=>{started=resolve;});
  h.context.logoutGate=new Promise(resolve=>{release=resolve;});h.context.started=started;
  h.sessions.get('persist:paratranz').clearStorageData=async()=>{await h.liveCookies.remove('https://paratranz.cn','sid');};
  h.run(`serviceRequest=async(endpoint,method,body)=>{if(method==='DELETE'){started();await logoutGate;return {ok:true};}return recordCredentialCall(endpoint,body);}`);
  const logout=h.ipcHandlers.get('sc:disconnect')({});await began;
  const connect=h.ipcHandlers.get('sc:connect')({},'0123456789abcdefghijklmnopqrstuv',true,0);
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(h.submissions.length,0);
  release();await logout;assert.equal((await connect).ok,true);assert.equal(h.submissions.length,1);
});

test('direct mode removes inherited proxy environment when restarting the service', async t => {
  let serviceEnv;
  const h = harness(t, {
    env: { HTTP_PROXY: 'http://old.test:7890', https_proxy: 'http://old.test:7890', ALL_PROXY: 'socks5://old.test:1080', SCKIT_PROXY: 'http://old.test:7890' },
    spawn(_exe, _args, options) {
      serviceEnv = options.env;
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.kill = () => child.emit('exit', 0);
      setImmediate(() => child.stdout.emit('data', Buffer.from('{"status":"ready","port":12345}\n')));
      return child;
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ authenticated: true }) }),
  });
  const servicePath = path.join(h.folder, 'service/target/release/sctranslate-service.exe');
  fs.mkdirSync(path.dirname(servicePath), { recursive: true });
  fs.writeFileSync(servicePath, 'test placeholder');
  h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), proxy: { mode: 'direct', host: '127.0.0.1', port: 7890 } })`);
  await h.run('startService()');
  for (const key of ['HTTP_PROXY', 'https_proxy', 'ALL_PROXY', 'SCKIT_PROXY']) assert.equal(key in serviceEnv, false);
  await h.run(`serviceRequest('/credentials', 'POST', { token: 'test-only-token', projectId: 0 })`);
  await h.run('restartService()');
  assert.equal(h.run('activeServiceCredentials.token'), 'test-only-token');
  await h.run(`serviceRequest('/credentials', 'DELETE')`);
  assert.equal(h.run('activeServiceCredentials'), null);
  h.run('closing = true');
  await h.run('stopService()');
});

test('translation request rejects when a response disconnects before its body completes', async t => {
  const h = harness(t);
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
    response.write('{"partial":');
    setTimeout(() => response.destroy(), 10);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const target = new URL(`http://127.0.0.1:${server.address().port}/`);
  await assert.rejects(
    Promise.race([
      h.context.postTranslationJson(target, {}, {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error('request remained pending')), 1000)),
    ]),
    /翻译服务响应中途断开/,
  );
});

test('translation timeouts retry twice and preserve the last failure', async () => {
  let attempts = 0;
  const failure = Object.assign(new Error('翻译请求超时'), { code: 'ETIMEDOUT' });
  await assert.rejects(withTranslationTimeoutRetries(async () => {
    attempts++;
    throw failure;
  }, undefined, { delayMs: 0 }), error => error === failure);
  assert.equal(attempts, 3);
  for (const error of [new Error('翻译请求超时'), new Error('request timed out'), { name: 'TimeoutError' },
    { code: 'ESOCKETTIMEDOUT' }, { status: 408 }, { status: 504 },
    { status: 502, message: 'upstream request timed out' }]) assert.equal(isTranslationTimeout(error), true);
});

test('a stalled partial translation response preserves timeout classification and can recover', async t => {
  const h = harness(t);
  h.context.setTimeout = (callback, delay, ...args) => setTimeout(callback, delay === 45000 ? 15 : delay, ...args);
  let attempts = 0;
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    if (++attempts < 3) response.write('{"partial":');
    else response.end('{"finished":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const target = new URL(`http://127.0.0.1:${server.address().port}/`);
  const response = await withTranslationTimeoutRetries(() => h.context.postTranslationJson(target, {}, {}), undefined, { delayMs: 0 });
  assert.equal(response.finished, true);
  assert.equal(attempts, 3);
});

test('translation authentication, rate limits and malformed responses are not retried', async () => {
  for (const error of [Object.assign(new Error('timeout mentioned in an auth error'), { status: 401 }),
    Object.assign(new Error('rate limited'), { status: 429 }), new Error('翻译服务返回了无效响应')]) {
    let attempts = 0;
    await assert.rejects(withTranslationTimeoutRetries(async () => {
      attempts++;
      throw error;
    }, undefined, { delayMs: 0 }), rejected => rejected === error);
    assert.equal(attempts, 1);
  }
});

test('canceling a translation interrupts the retry delay without sending another request', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pending = withTranslationTimeoutRetries(async () => {
    attempts++;
    throw new Error('翻译请求超时');
  }, controller.signal, { delayMs: 10000 });
  const rejected = assert.rejects(pending, /翻译已取消/);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await rejected;
  assert.equal(attempts, 1);
});

test('LLM translation retries HTTP 504 with the same source and reference context', async t => {
  const h = harness(t);
  const bodies = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', part => { body += part; });
    request.on('end', () => {
      bodies.push(JSON.parse(body));
      response.writeHead(bodies.length < 3 ? 504 : 200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(bodies.length < 3 ? { message: 'Gateway deadline exceeded' }
        : { choices: [{ message: { content: '测试译文' } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const target = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), provider: 'llm', mode: 'api', llmRequestUrl: '${target}', llmModel: 'synthetic-model' })`);
  const context = { key: 'TEST_KEY', recommendations: [{ original: 'Test source', translation: '参考译文', similarity: 0.9 }],
    terms: [{ term: 'Test', translation: '测试' }] };
  h.context.testTranslationContext = context;
  const translated = await h.run("translateToChinese('Test source', testTranslationContext)");
  assert.equal(translated.text, '测试译文');
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[1], bodies[0]);
  assert.deepEqual(bodies[2], bodies[0]);
  const input = JSON.parse(bodies[0].messages[1].content);
  assert.equal(input.entry.key, context.key);
  assert.equal(input.reference.recommendations[0].translation, '参考译文');
  assert.equal(input.reference.terms[0].translation, '测试');
});

test('prompt percentages ignore IPC scores and compare full strings before clipping', t => {
  const h = harness(t);
  const recommendation = (source, original, similarity = 1) => {
    h.context.sourceText = source;
    h.context.supplied = { recommendations: [{ original, translation: '示例', similarity }] };
    return JSON.parse(h.run('llmTranslationInput(sourceText, supplied, defaultTranslationSettings())')).reference.recommendations[0];
  };
  assert.equal(recommendation('RS', 'Delphi RS-10').similarity, 16);
  assert.equal(recommendation('abcde', 'aXXXX').similarity, 20);
  assert.equal(recommendation('Open door', 'Open door', 0).similarity, 100);
  for (const length of [199, 1200, 3000]) {
    const prefix = 'x'.repeat(length);
    assert.equal(recommendation(prefix + '1', prefix + '2').similarity, 99);
    assert.equal(recommendation(prefix + '1', prefix + '1').similarity, 100);
  }
});

test('Chat Completions and Responses preserve the same shared prefix with independent variant details', async t => {
  const h = harness(t), bodies = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', part => { body += part; });
    request.on('end', () => {
      bodies.push(JSON.parse(body));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(request.url.endsWith('/responses') ? { output_text: '合成测试译文' } : { choices: [{ message: { content: '合成测试译文' } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const shared = { exemplar: 'Avenger Combat Helmet Red', variantTemplate: 'avenger combat helmet [variant]',
    recommendations: [{ original: 'Avenger Combat Helmet Red', translation: '复仇者战斗头盔 红色', similarity: 1 }],
    terms: [{ term: 'Avenger', translation: '复仇者' }] };
  for (const protocol of ['chat/completions', 'responses']) {
    h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), provider: 'llm', mode: 'api', llmRequestUrl: 'http://127.0.0.1:${server.address().port}/v1/${protocol}', llmModel: 'synthetic-model', llmPrompt: 'Preserve variant differences and placeholders.' })`);
    for (const variant of ['Red', 'Blue']) {
      h.context.variantSource = `Avenger Combat Helmet ${variant}`;
      h.context.variantContext = { shared, key: `HELMET_${variant}`, terms: [{ term: variant, translation: variant === 'Red' ? '红色' : '蓝色' }], notes: { entryContext: `Only ${variant}` } };
      await h.run('translateToChinese(variantSource, variantContext)');
    }
    const [a, b] = bodies.slice(-2);
    const inputA = protocol === 'responses' ? a.input : a.messages[1].content;
    const inputB = protocol === 'responses' ? b.input : b.messages[1].content;
    assert.equal(inputA.slice(0, inputA.indexOf(',"source":')), inputB.slice(0, inputB.indexOf(',"source":')));
    assert.equal(JSON.parse(inputB).source, 'Avenger Combat Helmet Blue');
    assert.equal(JSON.parse(inputB).reference.recommendations[0].matchesExemplar, true);
    assert.equal(JSON.parse(inputB).reference.recommendations[0].similarity, undefined);
    assert.equal(JSON.parse(inputB).entry.terms[0].translation, '蓝色');
    assert.equal(JSON.parse(inputB).entry.notes.entryContext, 'Only Blue');
    assert.equal(JSON.parse(inputB).reference.recommendations[0].translation, shared.recommendations[0].translation);
    const configuredPrompt = h.run('readTranslationSettings().llmPrompt');
    assert.equal(protocol === 'responses' ? a.instructions : a.messages[0].content, configuredPrompt);
    assert.equal(protocol === 'responses' ? b.instructions : b.messages[0].content, configuredPrompt);
    assert.deepEqual(Object.keys(a).sort(), (protocol === 'responses' ? ['input', 'instructions', 'model'] : ['messages', 'model']).sort());
  }
  h.context.variantContext = { shared, key: 'HIDDEN', terms: [{ term: 'Blue', translation: '蓝色' }], notes: { entryContext: 'HIDDEN' } };
  h.run('saveTranslationSettings({ ...readTranslationSettings(), llmContext: { key: false, terms: false, recommendations: false, recommendationCount: 1, notes: false } })');
  const disabled = JSON.parse(h.run("llmTranslationInput('Avenger Combat Helmet Blue', variantContext, readTranslationSettings())"));
  assert.equal(disabled.reference.terms, undefined);
  assert.equal(disabled.reference.recommendations, undefined);
  assert.deepEqual(Object.keys(disabled.reference), []);
  assert.deepEqual(Object.keys(disabled.entry), []);
});

test('canceling one list request aborts it without affecting another sender', async t => {
  const signals = [];
  const h = harness(t, {
    fetch: (_url, options) => new Promise(resolve => {
      signals.push(options.signal);
      options.signal.addEventListener('abort', () => resolve({ ok: false, status: 499, json: async () => ({ message: 'canceled' }) }), { once: true });
    }),
  });
  h.run('validateSender = () => {}; serviceUrl = "http://127.0.0.1:12345"; registerIpc()');
  const request = h.ipcHandlers.get('sc:request');
  const cancel = h.ipcHandlers.get('sc:request-cancel');
  const first = request({ sender: { id: 1 } }, 'strings', { page: 1 }, 'list-1');
  const second = request({ sender: { id: 2 } }, 'strings', { page: 1 }, 'list-1');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signals.length, 2);
  assert.equal(cancel({ sender: { id: 1 } }, 'list-1').ok, true);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.equal((await first).status, 499);
  cancel({ sender: { id: 2 } }, 'list-1');
  assert.equal((await second).status, 499);
});

test('exact translation results reuse a real HTTP reply, isolate scope/context/settings, and support forced requests', async t => {
  const h = harness(t), bodies = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8'); request.on('data', part => { body += part; });
    request.on('end', () => {
      bodies.push(JSON.parse(body));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: `Reply ${bodies.length}` } }], usage: { prompt_cache_hit_tokens: 32 } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  h.run(`saveTranslationSettings({ ...defaultTranslationSettings(), provider: 'llm', mode: 'api', llmRequestUrl: 'http://127.0.0.1:${server.address().port}/v1/chat/completions', llmModel: 'synthetic-model' })`);
  h.context.cacheTestContext = { cacheScope: 'account-one:file-one', key: 'HELMET', terms: [{ term: 'Blue', translation: '蓝色' }] };
  const translate = () => h.run("translateToChinese('Avenger Combat Helmet Blue', cacheTestContext)");
  const first = await translate();
  assert.equal(first.localCacheHit, false); assert.equal(first.providerCachedInputTokens, 32);
  const cached = await translate();
  assert.equal(cached.text, 'Reply 1'); assert.equal(cached.localCacheHit, true); assert.equal(bodies.length, 1);
  assert.equal(cached.providerCachedInputTokens, undefined);
  h.context.cacheTestContext.bypassCache = true;
  assert.equal((await translate()).text, 'Reply 2');
  delete h.context.cacheTestContext.bypassCache;
  assert.equal((await translate()).text, 'Reply 2'); assert.equal(bodies.length, 2);
  h.context.cacheTestContext.cacheScope = 'account-two:file-one';
  assert.equal((await translate()).localCacheHit, false); assert.equal(bodies.length, 3);
  h.context.cacheTestContext.terms[0].translation = '新蓝色译名';
  await translate(); assert.equal(bodies.length, 4);
  h.context.cacheTestContext.notes = { entryContext: 'Updated source context' };
  await translate(); assert.equal(bodies.length, 5);
  h.run("saveTranslationSettings({ ...readTranslationSettings(), llmPrefixPrompt: 'New style' })");
  await translate(); assert.equal(bodies.length, 6);
  h.run("saveTranslationSettings({ ...readTranslationSettings(), llmApiKey: 'replacement-test-key' })");
  await translate(); assert.equal(bodies.length, 7);
  h.run("saveTranslationSettings({ ...readTranslationSettings(), llmModel: 'different-model' })");
  await translate(); assert.equal(bodies.length, 8);
  for (const body of bodies) {
    assert.equal(JSON.stringify(body).includes('cacheScope'), false);
    assert.equal(JSON.stringify(body).includes('bypassCache'), false);
  }
  assert.ok([...h.run('translationResultCache.entries.keys()')].every(key => /^[a-f\d]{64}$/.test(key)));
});

test('canceled, failed and invalidated pending translations cannot populate the result cache', async t => {
  const h = harness(t);
  h.run("saveTranslationSettings({ ...defaultTranslationSettings(), provider: 'llm', mode: 'api', llmRequestUrl: 'http://127.0.0.1:12345/v1/chat/completions', llmModel: 'synthetic-model' })");
  let resolve, sends = 0;
  h.context.fakeSend = async () => { sends++; await new Promise(done => { resolve = done; }); return { choices: [{ message: { content: 'Late reply' } }] }; };
  h.run('postTranslationJson = fakeSend');
  const controller = new AbortController(); h.context.cacheTestSignal = controller.signal;
  const canceled = h.run("translateToChinese('Original', {}, cacheTestSignal)");
  const rejected = assert.rejects(canceled, /翻译已取消/);
  await new Promise(done => setImmediate(done)); controller.abort(); resolve(); await rejected;
  assert.equal(h.run('translationResultCache.entries.size'), 0);
  const pending = h.run("translateToChinese('Original')");
  await new Promise(done => setImmediate(done));
  h.run('persistTranslationSettings(readTranslationSettings())');
  resolve(); await pending;
  assert.equal(h.run('translationResultCache.entries.size'), 0);
  h.context.fakeSend = async () => { sends++; throw Object.assign(new Error('Synthetic unauthorized'), { status: 401 }); };
  h.run('postTranslationJson = fakeSend');
  for (let index = 0; index < 2; index++) await assert.rejects(h.run("translateToChinese('Original')"), /Synthetic unauthorized/);
  assert.equal(h.run('translationResultCache.entries.size'), 0); assert.equal(sends, 4);
});

function presenceHarness(t) {
  const socket = new EventEmitter();
  const claims = [], snapshots = [];
  socket.timeout = () => socket;
  socket.connect = () => { socket.connected = true; socket.emit('connect'); return socket; };
  socket.disconnect = () => { socket.connected = false; socket.emit('disconnect'); return socket; };
  socket.on('edit', (target, answer) => claims.push({ target, answer }));
  const module = { exports: {} };
  const presencePath = path.resolve(__dirname, '../electron/presence.cjs');
  vm.runInNewContext(fs.readFileSync(presencePath, 'utf8'), {
    module, setInterval, clearInterval,
    require: name => name === 'socket.io-client' ? { io: () => socket } : requireFromMain(name),
  }, { filename: presencePath });
  const presence = module.exports({
    credentials: async () => ({ ok: true, data: { userId: 1, headers: {} } }),
    resolveProxy: async () => '', publish: value => snapshots.push(value), log() {},
  });
  t.after(() => presence.stop());
  return { socket, claims, snapshots, select: stringId => presence.set({ projectId: 1, stringId }) };
}

test('presence sends one update per changed roster and preserves other editors', async t => {
  const { socket, claims, snapshots, select } = presenceHarness(t);
  await select(11);
  socket.id = 'own';
  socket.connect();
  const other = { editing: 12, id: 2, editorSessionId: 'other', username: 'A' };
  socket.emit('editors', [other]);
  assert.equal(claims.length, 1);
  const roster = [other, { editing: 11, id: 1, editorSessionId: 'own', username: 'B' }];
  const before = snapshots.length;
  socket.emit('editors', roster);
  claims[0].answer(null, roster);
  await select(11);
  socket.emit('editors', structuredClone(roster));
  assert.equal(snapshots.length, before + 1);
  assert.equal(snapshots.at(-1).editors.length, 2);
  await select(12);
  assert.equal(claims.length, 1);
  socket.emit('editors', []);
  assert.equal(claims.at(-1).target, 12);
});

test('a delayed acknowledgement cannot overwrite state after the same socket reconnects', async t => {
  const { socket, claims, snapshots, select } = presenceHarness(t);
  await select(11);
  socket.id = 'first';
  socket.connect();
  socket.emit('editors', []);
  socket.disconnect();
  socket.id = 'second';
  socket.connect();
  socket.emit('editors', []);
  assert.equal(claims.length, 2);
  const before = snapshots.length;
  claims[0].answer(new Error('old timeout'));
  assert.equal(snapshots.length, before);
  await select(12);
  assert.equal(claims.length, 2);
  claims[1].answer(null, []);
  assert.equal(claims.length, 3);
  assert.equal(claims[2].target, 12);
});

function closeHarness(t) {
  const h = harness(t);
  const events = [];
  const frame = { url: 'sckit://app/editor' };
  const webContents = { mainFrame: frame, send: (...args) => events.push(args) };
  const event = { sender: webContents, senderFrame: frame };
  const closed = () => events.push(['window-closed']);
  h.context.windowMock = { webContents, isDestroyed: () => false, close: closed };
  h.autoUpdater.quitAndInstall = (...args) => events.push(['install', ...args]);
  h.run("mainWindow = windowMock; autoUpdatesEnabled = true; autoUpdateState.status = 'downloaded'; registerIpc()");
  return {
    ...h, events,
    install: () => h.ipcHandlers.get('sc:update-install')(event),
    reply: (id, ok, message = '') => h.ipcHandlers.get('sc:close-response')(event, { id, ok, message }),
  };
}

test('local packages have no inferred update feed and published packages use the intended platform', () => {
  const filename = path.resolve(__dirname, '../electron-builder.config.cjs');
  const load = env => {
    const context = { require: createRequire(filename), module: { exports: {} }, __dirname: path.dirname(filename),
      process: { env, platform: 'linux', arch: 'x64', cwd: () => path.dirname(filename) } };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context);
    return context.module.exports;
  };
  assert.equal(load({}).publish, null);
  const origin = 'https://pulsar.42kit.com';
  for (const [platform, arch] of [['win', 'x64'], ['linux', 'x64'], ['linux', 'arm64'], ['mac', 'universal']]) {
    const { publish } = load({ SCKIT_UPDATE_URL: origin, CI_PLATFORM: platform, CI_ARCH: arch });
    assert.equal(publish[0].provider, 'generic');
    assert.equal(publish[0].url, `${origin}/${platform}/${arch}/`);
  }
  assert.throws(() => load({ SCKIT_UPDATE_URL: origin + ':9443' }), /HTTPS origin/);
  assert.throws(() => load({ SCKIT_UPDATE_URL: origin, CI_PLATFORM: 'win', CI_ARCH: 'arm64' }), /Unsupported/);
  assert.equal(load({}).publish, null);
});

test('manual macOS updates keep the official origin and universal package name', t => {
  const h = harness(t);
  const download = url => h.run(`macDmgDownloadUrl({files:[{url:${JSON.stringify(url)}}]})`);
  const file = 'Pulsar-0.1.9-build.42-mac-universal.zip';
  assert.equal(download(file), 'https://pulsar.42kit.com/mac/universal/Pulsar-0.1.9-build.42-mac-universal.dmg');
  assert.equal(download('https://pulsar.42kit.com:9443/mac/universal/' + file), '');
  assert.equal(download('https://pulsar.42kit.com/linux/x64/' + file), '');
});

test('update installation waits for persistence and ignores stale and duplicate close responses', async t => {
  const h = closeHarness(t);
  const installing = h.install();
  assert.deepEqual(h.events, [['sc:prepare-close', 1]]);
  assert.equal((await h.install()).ok, false);
  h.reply(0, true);
  assert.equal(h.events.length, 1);
  h.reply(1, true);
  h.reply(1, true);
  assert.equal((await installing).ok, true);
  assert.deepEqual(h.events, [['sc:prepare-close', 1], ['install', false, true]]);
  assert.equal(h.run('closeApproved'), true);
});

test('a save failure or a rejected installer leaves the editor open and re-enables close checks', async t => {
  const h = closeHarness(t);
  const first = h.install();
  h.reply(1, false, '本地写入失败');
  assert.equal((await first).message, '本地写入失败');
  assert.deepEqual(h.events.at(-1), ['sc:close-cancelled', 1]);
  assert.equal(h.run('closeApproved'), false);
  h.autoUpdater.quitAndInstall = () => { throw new Error('installer unavailable'); };
  const second = h.install();
  h.reply(1, true);
  assert.deepEqual(h.events.at(-1), ['sc:prepare-close', 2]);
  h.reply(2, true);
  assert.equal((await second).message, 'installer unavailable');
  assert.deepEqual(h.events.at(-1), ['sc:close-cancelled', 2]);
  assert.equal(h.run('closeApproved'), false);
});

test('a late success cannot bypass an open close warning or a subsequent save check', async t => {
  const h = closeHarness(t);
  const decision = Promise.withResolvers();
  h.electron.dialog.showMessageBox = async () => decision.promise;
  const first = h.run('requestCloseCheck()');
  h.reply(1, false, '模拟超时');
  h.reply(1, true);
  assert.equal((await h.run('requestCloseCheck()')).ok, false);
  assert.equal(h.events.length, 1);
  decision.resolve({ response: 0 });
  assert.equal((await first).ok, false);
  assert.equal(h.run('closeApproved'), false);
  assert.deepEqual(h.events.at(-1), ['sc:close-cancelled', 1]);
  const second = h.run('requestCloseCheck()');
  h.reply(1, true);
  assert.equal(h.run('closeApproved'), false);
  h.reply(2, true);
  assert.equal((await second).ok, true);
  assert.deepEqual(h.events.at(-1), ['window-closed']);
});

test('a forced exit with unconfirmed edits does not silently install a downloaded update', async t => {
  const h = closeHarness(t);
  h.autoUpdater.autoInstallOnAppQuit = true;
  h.electron.dialog.showMessageBox = async () => ({ response: 1 });
  const closing = h.run('requestCloseCheck()');
  h.reply(1, false, '保存失败');
  assert.equal((await closing).ok, true);
  assert.equal(h.autoUpdater.autoInstallOnAppQuit, false);
  assert.deepEqual(h.events.at(-1), ['window-closed']);
});

test('a crashed renderer prompts immediately and cannot confirm an update', async t => {
  const h = closeHarness(t);
  h.context.windowMock.webContents.isCrashed = () => true;
  let warned = false;
  h.electron.dialog.showMessageBox = async () => { warned = true; return { response: 0 }; };
  const closing = h.run('requestCloseCheck()');
  assert.equal(warned, true);
  assert.equal((await closing).ok, false);
  assert.equal((await h.install()).ok, false);
  assert.equal(h.events.some(([event]) => event === 'install' || event === 'sc:prepare-close'), false);
});
