import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const sources = await Promise.all(
  ['js/shared/api-config.js', 'js/shared/api.js', 'js/auth/auth.js'].map((file) =>
    readFile(new URL('../../' + file, import.meta.url), 'utf8'),
  ),
);

test('API config uses Render and allows switching local preview back to the local API', () => {
  for (const [local, hostname, expected] of [
    [false, '127.0.0.1', 'https://water-system-1.onrender.com/api/v1'],
    [true, 'localhost', 'http://localhost:3000/api/v1'],
    [true, '127.0.0.1', 'http://127.0.0.1:3000/api/v1'],
    [true, 'water.example.com', 'https://water-system-1.onrender.com/api/v1'],
  ]) {
    const context = vm.createContext({ location: { hostname } });
    vm.runInContext(sources[0].replace(/const useLocalAdminApi = (?:true|false);/, 'const useLocalAdminApi = ' + local + ';'), context);
    assert.equal(vm.runInContext('AdminApiConfig.baseUrl', context), expected);
  }
});

function browser({ page = 'login.html', search = '', stored = {}, respond } = {}) {
  const storage = new Map(Object.entries(stored));
  const redirects = [];
  const requests = [];
  const timers = new Map();
  const classes = new Set();
  const window = new EventTarget();
  let nextTimer = 0;
  const context = vm.createContext({
    location: {
      hostname: '127.0.0.1',
      pathname: '/html/' + page,
      search,
      replace: (value) => redirects.push(value),
    },
    localStorage: {
      getItem: (key) => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    sessionStorage: {
      getItem: (key) => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    document: {
      readyState: 'complete',
      head: { appendChild() {} },
      createElement: () => ({ setAttribute() {}, append() {}, appendChild() {}, addEventListener() {} }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: {
        classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
      },
      addEventListener() {},
    },
    window,
    CustomEvent,
    AbortController,
    URLSearchParams,
    atob,
    btoa,
    crypto: globalThis.crypto,
    TextEncoder,
    setTimeout: (callback, delay) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
    fetch: async (url, options) => {
      requests.push({ url, options });
      const response = await respond?.(url, options);
      if (response instanceof Error) throw response;
      return {
        status: response?.status || 200,
        ok: (response?.status || 200) < 400,
        json: async () => response?.body ?? { success: true, data: {} },
      };
    },
  });
  for (const source of sources) vm.runInContext(source, context);
  return {
    auth: vm.runInContext('AdminAuth', context),
    api: vm.runInContext('AdminAPI', context),
    storage,
    redirects,
    requests,
    timers,
    classes,
    flushLoading() {
      for (const [id, timer] of timers) {
        if (timer.delay === 0) { timers.delete(id); timer.callback(); }
      }
    },
  };
}

const user = { id: '1', username: 'admin', role: 'admin' };
const token =
  'header.' +
  Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 })).toString('base64url') +
  '.signature';
const key = 'pwss-admin-access-token';

test('expired access renews during session verification without redirecting a valid admin', async () => {
  const expired = 'header.' + Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url') + '.signature';
  const app = browser({ page: 'customers.html', stored: { [key]: expired, 'pwss-admin-refresh-token': 'renewable' },
    respond: (url) => ({ body: { success: true, data: url.endsWith('/auth/refresh')
      ? { user, accessToken: token, refreshToken: 'renewed' } : { user } } }),
  });
  assert.equal((await app.auth.ready).role, 'admin');
  assert.equal(app.storage.get(key), token);
  assert.equal(app.redirects.length, 0);
});

test('8 hours idle ends the browser session before making protected requests', async () => {
  const app = browser({ page: 'customers.html', stored: { [key]: token,
    'pwss-admin-refresh-token': 'renewable', 'pwss-admin-last-activity': String(Date.now() - 8 * 60 * 60 * 1000 - 1) } });
  assert.equal(await app.auth.ready, null);
  assert.equal(app.requests.length, 0);
  assert.equal(app.storage.has(key), false);
  assert.equal(app.storage.has('pwss-admin-refresh-token'), false);
  assert.ok(app.redirects.some((url) => url.includes('reason=idle')));
});

test('background renewal preserves the last interaction time', async () => {
  const last = String(Date.now() - 60 * 60 * 1000);
  const app = browser({ page: 'customers.html', stored: { [key]: token,
    'pwss-admin-refresh-token': 'renewable', 'pwss-admin-last-activity': last },
    respond: (url) => ({ body: { success: true, data: url.endsWith('/auth/refresh')
      ? { user, accessToken: token, refreshToken: 'renewed' } : { user } } }),
  });
  await app.auth.ready;
  await app.auth.renewSession();
  assert.equal(app.storage.get('pwss-admin-last-activity'), last);
  app.auth.recordActivity();
  assert.ok(Number(app.storage.get('pwss-admin-last-activity')) > Number(last));
});

test('a 401 retries once after renewal; a renewal network failure preserves credentials', async () => {
  for (const offline of [false, true]) {
    let protectedCalls = 0;
    const app = browser({ stored: { [key]: token, 'pwss-admin-refresh-token': 'renewable' },
      respond: (url) => {
        if (url.endsWith('/auth/me')) return { body: { success: true, data: { user } } };
        if (url.endsWith('/auth/refresh')) return offline ? new Error('offline') : { body: { success: true, data: { user, accessToken: token, refreshToken: 'renewed' } } };
        protectedCalls++;
        return protectedCalls === 1 ? { status: 401, body: { success: false } } : { body: { success: true, data: { ok: true } } };
      },
    });
    await app.auth.ready;
    if (offline) {
      await assert.rejects(app.api.request('/customers'));
      assert.equal(app.storage.get(key), token);
      assert.equal(protectedCalls, 1);
    } else {
      assert.equal((await app.api.request('/customers')).ok, true);
      assert.equal(protectedCalls, 2);
    }
  }
});

test('legacy demo session cannot grant frontend access', async () => {
  const app = browser({ page: 'reports.html', stored: { 'pwss-admin-session': 'active' } });
  assert.equal(await app.auth.ready, null);
  assert.equal(app.storage.has('pwss-admin-session'), false);
  assert.ok(app.redirects[0].startsWith('login.html?next=reports.html'));
  assert.equal(app.requests.length, 0);
});

test('protected page stays hidden until the server verifies an active admin', async () => {
  let release;
  const app = browser({
    page: 'reports.html',
    stored: { [key]: token },
    respond: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  assert.equal(app.classes.has('auth-pending'), true);
  release({ body: { success: true, data: { user } } });
  assert.equal((await app.auth.ready).role, 'admin');
  app.flushLoading();
  assert.equal(app.classes.has('auth-pending'), false);
  assert.equal(app.requests[0].options.headers.Authorization, 'Bearer ' + token);
});

test('invalid/expired tokens are cleared and redirected to login', async () => {
  const app = browser({
    page: 'barangays.html',
    stored: { [key]: token },
    respond: () => ({ status: 401, body: { success: false, message: 'Expired.' } }),
  });
  await app.auth.ready;
  assert.equal(app.storage.has(key), false);
  assert.ok(app.redirects.some((url) => url.includes('reason=expired')));
});

test('consumer token cannot open admin pages', async () => {
  const app = browser({
    page: 'index.html',
    stored: { [key]: token },
    respond: () => ({
      body: { success: true, data: { user: { ...user, role: 'consumer' } } },
    }),
  });
  await app.auth.ready;
  assert.equal(app.storage.has(key), false);
  assert.equal(app.auth.user, null);
  assert.ok(app.redirects.length > 0);
});

test('API login sends credentials without an old bearer token and stores no password', async () => {
  const app = browser({
    respond: () => ({ body: { success: true, data: { user, accessToken: token } } }),
  });
  await app.auth.ready;
  assert.equal((await app.auth.login('admin', 'test-only-password')).role, 'admin');
  const { url, options } = app.requests[0];
  assert.ok(url.endsWith('/api/v1/auth/login'));
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, undefined);
  assert.equal(options.credentials, 'omit');
  assert.equal(app.storage.get(key), token);
  assert.equal([...app.storage.values()].includes('test-only-password'), false);
});

test('wrong password and rate limit messages reach the login form unchanged', async () => {
  for (const [status, message] of [
    [401, 'Invalid username or password.'],
    [429, 'Too many login attempts.'],
  ]) {
    const app = browser({ respond: () => ({ status, body: { success: false, message } }) });
    await app.auth.ready;
    await assert.rejects(
      app.auth.login('admin', 'wrong'),
      (error) => error.status === status && error.message === message,
    );
    assert.equal(app.storage.has(key), false);
  }
});

test('network failure does not masquerade as invalid credentials or erase the token', async () => {
  const app = browser({
    page: 'reports.html',
    stored: { [key]: token },
    respond: () => new TypeError('Network down'),
  });
  await app.auth.ready;
  assert.equal(app.storage.get(key), token);
  assert.ok(app.auth.sessionError.includes('Cannot reach the server'));
  assert.equal(app.redirects.length, 0);
  assert.equal(app.classes.has('auth-pending'), true);
});

test('logout clears local access and expiry callback ends a verified session', async () => {
  const app = browser({
    page: 'reports.html',
    stored: { [key]: token },
    respond: () => ({ body: { success: true, data: { user } } }),
  });
  await app.auth.ready;
  const expiry = [...app.timers.values()][0];
  expiry.callback();
  assert.equal(app.storage.has(key), false);
  assert.ok(app.redirects[0].includes('reason=expired'));
  app.storage.set(key, token);
  app.auth.logout();
  assert.equal(app.storage.has(key), false);
  assert.equal(app.redirects.at(-1), 'login.html');
});

test('return URL allows only known local admin pages', async () => {
  for (const next of ['https://evil.example', '//evil.example', '../index.html']) {
    const app = browser({ search: '?next=' + encodeURIComponent(next) });
    await app.auth.ready;
    assert.equal(app.auth.destination(), 'index.html');
  }
  const app = browser({ search: '?next=customer-profile.html%3Fid%3D12' });
  await app.auth.ready;
  assert.equal(app.auth.destination(), 'customer-profile.html?id=12');
});

test('every auth-protected HTML page loads config and API helper before authentication', async () => {
  const { readdir } = await import('node:fs/promises');
  const directory = new URL('../../html/', import.meta.url);
  let checked = 0;
  for (const name of await readdir(directory)) {
    if (!name.endsWith('.html')) continue;
    const html = await readFile(new URL(name, directory), 'utf8');
    if (!html.includes('../js/auth/auth.js')) continue;
    const config = html.indexOf('../js/shared/api-config.js');
    const api = html.indexOf('../js/shared/api.js');
    const auth = html.indexOf('../js/auth/auth.js');
    assert.ok(config >= 0 && config < api && api < auth, name);
    checked++;
  }
  assert.ok(checked > 0, 'At least one authentication page must be checked.');
});


test('saved admin session verifies valid access and renews before expiry without redirecting', async () => {
  const app = browser({
    page: 'reports.html',
    stored: { [key]: token, 'pwss-admin-refresh-token': 'session-credential' },
    respond: (url) => ({ body: { success: true, data: url.endsWith('/auth/refresh')
      ? { user, accessToken: token, refreshToken: 'session-credential' } : { user } } }),
  });
  await app.auth.ready;
  assert.equal(app.auth.user.role, 'admin');
  assert.equal(app.redirects.length, 0);
  assert.equal(app.requests.some(({ url }) => url.endsWith('/auth/refresh')), false);
  const expiry = [...app.timers.values()][0];
  await expiry.callback();
  assert.ok(app.requests.some(({ url }) => url.endsWith('/auth/refresh')));
  assert.equal(app.storage.get(key), token);
  assert.equal(app.redirects.length, 0);
  await app.auth.logout();
  assert.equal(app.storage.has('pwss-admin-refresh-token'), false);
  assert.ok(app.requests.some(({ url }) => url.endsWith('/auth/logout')));
});


test('temporary admins are directed to password settings before protected pages', async () => {
  const app = browser({
    page: 'reports.html',
    stored: { 'pwss-admin-access-token': 'temporary-token' },
    respond: async () => ({body: {success: true, data: {user: {id:'1',role:'admin',mustChangePassword:true}}}}),
  });
  await app.auth.ready;
  assert.deepEqual(app.redirects, ['settings.html#passwordSettingsPanel']);
  assert.equal(app.classes.has('auth-pending'), true);
  assert.equal(app.auth.destination(), 'settings.html#passwordSettingsPanel');
});

test('temporary admin can open password settings without a redirect loop', async () => {
  const app = browser({
    page: 'settings.html',
    stored: { 'pwss-admin-access-token': 'temporary-token' },
    respond: async () => ({body: {success: true, data: {user: {id:'1',role:'admin',mustChangePassword:true}}}}),
  });
  await app.auth.ready;
  assert.equal(app.redirects.length, 0);
  app.flushLoading();
  assert.equal(app.classes.has('auth-pending'), false);
});

const day = 24 * 60 * 60 * 1000;
const staff = { id: '2', username: 'juan', fullName: 'Juan Dela Cruz', role: 'staff' };
const offlineIdentity = (verifiedAt = Date.now() - day, who = staff) => ({
  'pwss-offline-verified-at': String(verifiedAt),
  'pwss-offline-user': JSON.stringify(who),
});

test('staff: only their pages open; others go to the Payment page', async () => {
  const blocked = browser({ page: 'index.html', stored: { [key]: token },
    respond: () => ({ body: { success: true, data: { user: staff } } }) });
  assert.equal(await blocked.auth.ready, null);
  assert.deepEqual(blocked.redirects, ['record-payment.html']);
  const allowed = browser({ page: 'billing.html', stored: { [key]: token },
    respond: () => ({ body: { success: true, data: { user: staff } } }) });
  assert.equal((await allowed.auth.ready).role, 'staff');
  assert.equal(allowed.redirects.length, 0);
  assert.equal(allowed.classes.has('role-staff'), true);
  assert.equal(allowed.auth.destination(), 'index.html'.replace('index.html', 'record-payment.html'));
});

test('offline: admins work online only and keep no offline identity', async () => {
  const admin = browser({ page: 'customers.html', stored: { [key]: token, ...offlineIdentity(Date.now() - day, user) },
    respond: () => ({ body: { success: true, data: { user } } }) });
  await admin.auth.ready;
  assert.equal(admin.storage.has('pwss-offline-user'), false);
  const down = browser({ page: 'customers.html',
    stored: { [key]: token, 'pwss-admin-refresh-token': 'renewable', ...offlineIdentity(Date.now() - day, user) },
    respond: () => new TypeError('Network down') });
  assert.equal(await down.auth.ready, null);
  assert.equal(down.auth.offline, false);
  const login = browser({ respond: () => ({ body: { success: true, data: { user, accessToken: token, refreshToken: 'r' } } }) });
  await login.auth.ready;
  await login.auth.login('admin', 'correct horse battery');
  assert.equal(login.storage.has('pwss-offline-verifier'), false);
});

test('offline: a recently verified staff member keeps working when the server cannot be reached', async () => {
  const app = browser({ page: 'record-payment.html',
    stored: { [key]: token, 'pwss-admin-refresh-token': 'renewable', ...offlineIdentity() },
    respond: () => new TypeError('Network down') });
  assert.equal((await app.auth.ready).role, 'staff');
  assert.equal(app.auth.offline, true);
  assert.equal(app.redirects.length, 0);
  assert.equal(app.storage.get(key), token);
});

test('offline: access ends 5 days after the last online verification', async () => {
  const app = browser({ page: 'record-payment.html',
    stored: { [key]: token, 'pwss-admin-refresh-token': 'renewable', ...offlineIdentity(Date.now() - 5 * day - 60000) },
    respond: () => new TypeError('Network down') });
  assert.equal(await app.auth.ready, null);
  assert.equal(app.auth.offline, false);
  assert.ok(app.auth.sessionError.includes('Cannot reach the server'));
});

test('offline: staff sign-in saves a password hash (never the password) and unlocks offline after idle sign-out', async () => {
  const online = browser({ respond: () => ({ body: { success: true, data: { user: staff, accessToken: token, refreshToken: 'r' } } }) });
  await online.auth.ready;
  await online.auth.login('Juan', 'correct horse battery');
  const verifier = JSON.parse(online.storage.get('pwss-offline-verifier'));
  assert.equal(verifier.username, 'juan');
  assert.equal([...online.storage.values()].some((value) => value.includes('correct horse battery')), false);

  // Idle sign-out keeps the offline identity but removes the online session.
  online.storage.set('pwss-admin-last-activity', String(Date.now() - 9 * 60 * 60 * 1000));
  assert.equal(online.auth.checkIdle(), false);
  assert.equal(online.storage.has(key), false);
  assert.ok(online.storage.has('pwss-offline-verifier'));

  await assert.rejects(online.auth.unlockOffline('juan', 'wrong password'), /Wrong username or password/);
  await assert.rejects(online.auth.unlockOffline('other', 'correct horse battery'), /Wrong username or password/);
  assert.equal((await online.auth.unlockOffline(' JUAN ', 'correct horse battery')).role, 'staff');
  assert.equal(online.storage.get('pwss-offline-unlocked'), '1');

  // A staff page then opens offline without an online session.
  const page = browser({ page: 'record-payment.html', stored: Object.fromEntries(online.storage),
    respond: () => new TypeError('Network down') });
  assert.equal((await page.auth.ready).role, 'staff');
  assert.equal(page.auth.offline, true);
  assert.equal(page.redirects.length, 0);
});

test('offline: unlocking is refused after the offline window or without a saved hash', async () => {
  const app = browser({ stored: offlineIdentity(Date.now() - 6 * day), respond: () => new TypeError('Network down') });
  await app.auth.ready;
  await assert.rejects(app.auth.unlockOffline('juan', 'x'), /within 5 days/);
  const fresh = browser({ stored: offlineIdentity(), respond: () => new TypeError('Network down') });
  await fresh.auth.ready;
  await assert.rejects(fresh.auth.unlockOffline('juan', 'x'), /not set up/);
});

test('offline: a server rejection removes offline access completely', async () => {
  const app = browser({ page: 'customers.html',
    stored: { [key]: token, 'pwss-offline-verifier': '{}', ...offlineIdentity() },
    respond: () => ({ status: 401, body: { success: false, message: 'Invalid token' } }) });
  assert.equal(await app.auth.ready, null);
  for (const name of ['pwss-offline-verified-at', 'pwss-offline-user', 'pwss-offline-verifier'])
    assert.equal(app.storage.has(name), false);
});
