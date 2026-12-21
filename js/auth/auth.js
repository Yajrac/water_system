const AdminAuth = {
  user: null,
  sessionError: '',
  checking: null,
  expiryTimer: null,
  idleTimer: null,
  idleExpired: false,
  idleKey: 'pwss-admin-last-activity',
  idleLimitMs: 8 * 60 * 60 * 1000,
  checkIdle() {
    if (!AdminAPI.getToken() && !localStorage.getItem('pwss-admin-refresh-token') &&
        sessionStorage.getItem('pwss-offline-unlocked') !== '1') return true;
    const last = Number(localStorage.getItem(this.idleKey));
    if (last > 0 && Date.now() - last >= this.idleLimitMs) {
      // Idle sign-out keeps offline access, so the admin can unlock again offline.
      this.clear({ keepOffline: true });
      this.idleExpired = true;
      this.redirectToLogin('idle');
      return false;
    }
    if (!last) localStorage.setItem(this.idleKey, String(Date.now()));
    return true;
  },
  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (!this.checkIdle() || !AdminAPI.getToken()) return;
    const last = Number(localStorage.getItem(this.idleKey));
    this.idleTimer = setTimeout(() => this.scheduleIdle(), Math.max(1, this.idleLimitMs - (Date.now() - last)));
  },
  recordActivity() {
    if (!this.checkIdle() || (!AdminAPI.getToken() && !this.offline)) return;
    const last = Number(localStorage.getItem(this.idleKey));
    if (Date.now() - last < 30000) return;
    localStorage.setItem(this.idleKey, String(Date.now()));
    this.scheduleIdle();
  },
  loggedIn() {
    return Boolean(this.user && AdminAPI.getToken());
  },
  // Offline recording: an admin verified online within the last 5 days may keep
  // working while the server cannot be reached; records sync when it is back.
  // If the session ended (for example after 8 idle hours), the admin unlocks it
  // offline with the same password, checked against a PBKDF2 hash saved at the
  // last online sign-in. Only Log out or a server rejection removes this.
  offline: false,
  offlineDays: 5,
  // Admins use the whole website; staff record payments, meter readings and customers.
  websiteRoles: ['admin', 'staff'],
  staffPages: [
    'record-payment.html', 'payment-history.html', 'bill-balances.html', 'billing.html',
    'generated-bills.html', 'customers.html', 'customer-form.html', 'customer-profile.html',
    'customer-application.html', 'settings.html',
  ],
  staffHome: 'record-payment.html',
  isStaff() {
    return this.user?.role === 'staff';
  },
  allowsPage(page, user = this.user) {
    return user?.role !== 'staff' || this.staffPages.includes(page);
  },
  offlineKeys: ['pwss-offline-verified-at', 'pwss-offline-user', 'pwss-offline-verifier'],
  rememberVerified(user) {
    // Offline recording is for staff accounts only; admins work online.
    if (user?.role !== 'staff') {
      for (const key of this.offlineKeys) localStorage.removeItem(key);
      return;
    }
    localStorage.setItem('pwss-offline-verified-at', String(Date.now()));
    localStorage.setItem('pwss-offline-user', JSON.stringify(user));
  },
  async derivePassword(password, salt) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 210000, hash: 'SHA-256' }, key, 256);
    return btoa(String.fromCharCode(...new Uint8Array(bits)));
  },
  async rememberPassword(username, password) {
    if (!globalThis.crypto?.subtle) return;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    localStorage.setItem('pwss-offline-verifier', JSON.stringify({
      username: username.trim().toLowerCase(),
      salt: btoa(String.fromCharCode(...salt)),
      hash: await this.derivePassword(password, salt),
    }));
  },
  offlineWindowOpen() {
    const verifiedAt = Number(localStorage.getItem('pwss-offline-verified-at'));
    return Boolean(verifiedAt) && Date.now() - verifiedAt <= this.offlineDays * 86400000;
  },
  offlineUser() {
    if (!this.offlineWindowOpen()) return null;
    const unlocked = sessionStorage.getItem('pwss-offline-unlocked') === '1';
    if (!unlocked && !AdminAPI.getToken() && !localStorage.getItem('pwss-admin-refresh-token')) return null;
    try {
      const user = JSON.parse(localStorage.getItem('pwss-offline-user'));
      return user?.role === 'staff' ? user : null;
    } catch {
      return null;
    }
  },
  async unlockOffline(username, password) {
    const fail = (message) => { throw new AdminApiError(message, 0); };
    if (!this.offlineWindowOpen())
      fail('Cannot reach the server, and offline sign-in is only available within ' +
        this.offlineDays + ' days of your last online sign-in on this computer.');
    let verifier = null;
    try { verifier = JSON.parse(localStorage.getItem('pwss-offline-verifier')); } catch { /* none */ }
    if (!verifier || !globalThis.crypto?.subtle) fail('Cannot reach the server. Offline sign-in is not set up on this computer.');
    const salt = Uint8Array.from(atob(verifier.salt), (c) => c.charCodeAt(0));
    const hash = await this.derivePassword(password, salt);
    if (verifier.username !== username.trim().toLowerCase() || hash !== verifier.hash)
      fail('Wrong username or password for offline sign-in.');
    sessionStorage.setItem('pwss-offline-unlocked', '1');
    localStorage.setItem(this.idleKey, String(Date.now()));
    this.idleExpired = false;
    return this.offlineUser();
  },
  clear({ keepOffline = false } = {}) {
    clearTimeout(this.expiryTimer);
    clearTimeout(this.idleTimer);
    localStorage.removeItem(this.idleKey);
    sessionStorage.removeItem(AdminAPI.tokenKey);
    localStorage.removeItem(AdminAPI.tokenKey);
    localStorage.removeItem('pwss-admin-refresh-token');
    sessionStorage.removeItem('pwss-admin-session');
    sessionStorage.removeItem('pwss-offline-unlocked');
    localStorage.removeItem('pwss-admin-role');
    if (!keepOffline) for (const key of this.offlineKeys) localStorage.removeItem(key);
    this.user = null;
    this.offline = false;
  },
  scheduleExpiry(token) {
    clearTimeout(this.expiryTimer);
    try {
      const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const expires = JSON.parse(atob(part)).exp * 1000;
      if (!Number.isFinite(expires)) return;
      const delay = Math.max(0, Math.min(expires - Date.now() - 60000, 2147483647));
      this.expiryTimer = setTimeout(async () => {
        if (AdminAPI.getToken() !== token) return;
        if (!localStorage.getItem('pwss-admin-refresh-token')) {
          this.clear({ keepOffline: true });
          this.redirectToLogin('expired');
          return;
        }
        try { await this.renewSession(); }
        catch (error) {
          if (error.status === 401) { this.clear(); this.redirectToLogin('expired'); }
          else this.expiryTimer = setTimeout(() => this.scheduleExpiry(token), 30000);
        }
      }, delay);
    } catch {
      // Authentication decisions still come from /auth/me and API 401 responses.
    }
  },
  renewing: null,
  async renewSession() {
    if (!this.checkIdle()) throw new AdminApiError('Session ended after 8 hours of inactivity.', 401);
    if (this.renewing) return this.renewing;
    const refreshToken = localStorage.getItem('pwss-admin-refresh-token');
    if (!refreshToken) return;
    this.renewing = (async () => {
      const result = await AdminAPI.request('/auth/refresh', {
        method: 'POST', body: { refreshToken }, authenticated: false,
      });
      if (localStorage.getItem('pwss-admin-refresh-token') !== refreshToken) return;
      sessionStorage.removeItem(AdminAPI.tokenKey);
      localStorage.setItem(AdminAPI.tokenKey, result.accessToken);
      localStorage.setItem('pwss-admin-refresh-token', result.refreshToken);
      this.user = result.user;
      this.scheduleExpiry(result.accessToken);
    })();
    try { await this.renewing; } finally { this.renewing = null; }
  },
  async verifySession() {
    if (!this.checkIdle()) return null;
    // AdminAPI renews expiring credentials before authenticated requests.
    if (!AdminAPI.getToken() && localStorage.getItem('pwss-admin-refresh-token')) await this.renewSession();
    const token = AdminAPI.getToken();
    if (!token) {
      this.user = null;
      return null;
    }
    if (this.checking) return this.checking;
    this.checking = (async () => {
      const result = await AdminAPI.request('/auth/me');
      if (!AdminAPI.getToken()) return null;
      if (!this.websiteRoles.includes(result?.user?.role)) {
        this.clear();
        throw new AdminApiError('This account does not have access to the office website.', 403);
      }
      this.user = result.user;
      this.offline = false;
      this.rememberVerified(result.user);
      this.scheduleExpiry(AdminAPI.getToken());
      this.scheduleIdle();
      return this.user;
    })();
    try {
      return await this.checking;
    } finally {
      this.checking = null;
    }
  },
  async login(username, password) {
    const result = await AdminAPI.request('/auth/login', {
      method: 'POST',
      body: { username, password },
      authenticated: false,
    });
    if (!this.websiteRoles.includes(result?.user?.role)) {
      throw new AdminApiError('This account does not have access to the office website.', 403);
    }
    if (typeof result.accessToken !== 'string' || !result.accessToken) {
      throw new AdminApiError('The server returned an unexpected login response.');
    }
    this.clear();
    this.idleExpired = false;
    localStorage.setItem(AdminAPI.tokenKey, result.accessToken);
    if (result.refreshToken) localStorage.setItem('pwss-admin-refresh-token', result.refreshToken);
    this.user = result.user;
    this.rememberVerified(result.user);
    // Lets a staff member unlock the website offline for the next few days.
    if (result.user.role === 'staff') await this.rememberPassword(username, password).catch(() => {});
    localStorage.setItem(this.idleKey, String(Date.now()));
    this.scheduleExpiry(result.accessToken);
    this.scheduleIdle();
    return this.user;
  },
  async logout() {
    const refreshToken = localStorage.getItem('pwss-admin-refresh-token');
    this.clear();
    // The saved copy of customers and bills goes too; unsynced records are kept
    // (the Log out button refuses while any are pending).
    if (typeof PWSSOffline !== 'undefined') await PWSSOffline.clearLocal().catch(() => {});
    if (refreshToken) {
      try { await AdminAPI.request('/auth/logout', { method: 'POST', body: { refreshToken }, authenticated: false }); }
      catch { /* Local credentials stay cleared even if the server is unreachable. */ }
    }
    location.replace('login.html');
  },
  destination() {
    if (this.user?.mustChangePassword) return 'settings.html#passwordSettingsPanel';
    const next = new URLSearchParams(location.search).get('next') || 'index.html';
    const allowed = [
      'index.html',
      'customers.html',
      'customer-form.html',
      'customer-application.html',
      'customer-profile.html',
      'barangays.html',
      'disconnected.html',
      'feedback.html',
      'billing.html',
      'generated-bills.html',
      'rates-fees.html',
      'payment-history.html',
      'broadcast.html',
      'reports.html',
      'settings.html',
      'record-payment.html',
      'bill-balances.html',
    ];
    const page = next.split('?')[0];
    if (!allowed.includes(page)) return this.isStaff() ? this.staffHome : 'index.html';
    return this.allowsPage(page) ? next : this.staffHome;
  },
  redirectToLogin(reason = '') {
    if (isPublicAuthPage) return;
    const query = new URLSearchParams({ next: currentAuthPage + location.search });
    if (this.idleExpired) reason = 'idle';
    if (reason) query.set('reason', reason);
    location.replace('login.html?' + query);
  },
};

const currentAuthPage = location.pathname.split('/').pop();
// The last signed-in role is applied before the page is drawn, so a staff member
// never sees the admin menu flash while the session is being checked.
try {
  if (localStorage.getItem('pwss-admin-role') === 'staff') document.documentElement.classList.add('role-staff');
} catch { /* storage unavailable: the role is applied after verification */ }
const isPublicAuthPage = currentAuthPage === 'login.html';
let initialRequests = 0;
let initialSessionReady = false;
let initialDocumentReady = document.readyState !== 'loading';
let initialLoadingFinished = false;
let initialFinishTimer;
function finishInitialLoading() {
  clearTimeout(initialFinishTimer);
  if (!initialSessionReady || !initialDocumentReady || initialRequests || initialLoadingFinished) return;
  // Let page initialization start dependent requests and finish rendering first.
  initialFinishTimer = setTimeout(() => {
    if (initialRequests) return;
    initialLoadingFinished = true;
    document.documentElement.classList.remove('auth-pending');
  }, 0);
}
const originalAdminRequest = AdminAPI.request;
AdminAPI.request = async function (...args) {
  const track = !initialLoadingFinished;
  if (track) initialRequests++;
  try { return await originalAdminRequest.apply(this, args); }
  finally {
    if (track) { initialRequests--; finishInitialLoading(); }
  }
};
document.addEventListener('DOMContentLoaded', () => {
  initialDocumentReady = true;
  finishInitialLoading();
}, { once: true });

// Keep navigation visible while the protected content is being verified.
const authGateStyle = document.createElement('style');
authGateStyle.textContent = `
  html.auth-pending main > :not(.page-header):not(.admin-session-loading) {
    display: none !important;
  }
  html.auth-pending.auth-dashboard:not(.auth-session-error) main > #summary,
  html.auth-pending.auth-dashboard:not(.auth-session-error) main > .dashboard-charts {
    display: grid !important;
  }
  html.auth-pending.auth-dashboard:not(.auth-session-error) .admin-session-loading {
    display: none;
  }
  html.auth-pending main > .page-header :is(button, a, input, select) {
    visibility: hidden;
  }
  .admin-session-loading { display: none; }
  html.auth-pending .admin-session-loading {
    visibility: visible;
    position: relative;
    width: 100%;
    min-height: 320px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    justify-content: center;
    gap: 12px;
    padding: 24px;
    box-sizing: border-box;
    background: var(--card-bg, #fff);
    color: var(--color-text, inherit);
    border-radius: 12px;
    font: 500 16px/1.5 system-ui, sans-serif;
    text-align: center;
  }
  .admin-session-loading p { margin: 0; }
  .admin-session-loading small { font-size: 13px; }
  html.auth-pending.auth-session-error .admin-session-loading {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 16px;
    min-height: 260px;
    padding: 32px 24px;
    background: var(--color-surface, #fff);
    color: var(--color-ink, #102f43);
    border: 1px solid var(--color-border, #a3b9c8);
    border-radius: 14px;
    text-align: center;
  }
  html.auth-session-error .admin-session-label {
    color: var(--color-ink, #102f43);
    font-size: 1.15rem;
    font-weight: 700;
  }
  html.auth-session-error .admin-session-hint {
    color: var(--color-ink-muted, #38566b);
    max-width: 48ch;
    line-height: 1.6;
  }
  html.auth-session-error .admin-session-retry {
    width: auto;
    align-self: center;
    padding: 12px 22px;
    min-height: 44px;
  }
  .admin-session-skeleton { display: grid; gap: 20px; width: 100%; }
  .admin-skeleton-cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
  .admin-skeleton-block { height: 16px; }
  .admin-skeleton-card { padding: 20px; border: 1px solid var(--color-border); border-radius: 10px; }
  .admin-skeleton-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; }
  .admin-skeleton-field .skeleton-number { width: 100%; height: 42px; margin: 0; }
  .admin-skeleton-plots { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
  .admin-skeleton-cards .admin-skeleton-block { height: 88px; }
  .admin-skeleton-row { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 24px; padding: 16px 0; }
  .admin-session-label[hidden], .admin-session-hint[hidden],
  .admin-session-retry[hidden], .admin-session-skeleton[hidden] { display: none; }
  @media (max-width: 600px) {
    .admin-skeleton-cards { grid-template-columns: 1fr; }
    .admin-skeleton-fields, .admin-skeleton-plots { grid-template-columns: 1fr; }
    .admin-skeleton-cards .admin-skeleton-block { height: 56px; }
    .admin-skeleton-row { gap: 12px; }
  }
`;
document.head.appendChild(authGateStyle);
function mountSessionLoading() {
  if (isPublicAuthPage) return;
  const loading = document.createElement('div');
  loading.className = 'admin-session-loading';
  loading.setAttribute('role', 'status');
  loading.setAttribute('aria-live', 'polite');
  loading.setAttribute('aria-label', 'Loading page content');
  const skeleton = document.createElement('div');
  skeleton.className = 'admin-session-skeleton';
  skeleton.setAttribute('aria-hidden', 'true');
  const cards = document.createElement('div');
  cards.className = 'admin-skeleton-cards';
  function placeholder() {
    const block = document.createElement('span');
    block.className = 'skeleton-block skeleton-row-text admin-skeleton-block';
    return block;
  }
  const dashboard = Boolean(document.getElementById('summary') && document.getElementById('collectionsChart'));
  if (dashboard) document.documentElement.classList.add('auth-dashboard');
  const isForm = !document.querySelector('main table') && Boolean(document.querySelector('main form'));
  for (let index = 0; index < (dashboard ? 8 : 3); index++) {
    const card = document.createElement('div');
    card.className = 'admin-skeleton-card';
    for (const kind of ['heading', 'number', 'caption']) {
      const block = placeholder();
      block.className = 'skeleton-block skeleton-' + kind;
      card.appendChild(block);
    }
    cards.appendChild(card);
  }
  if (dashboard) cards.className = 'admin-summary';
  skeleton.appendChild(cards);
  if (dashboard || isForm) {
    const fields = document.createElement('div');
    fields.className = dashboard ? 'admin-skeleton-plots' : 'admin-skeleton-fields';
    for (let index = 0; index < (dashboard ? 3 : 6); index++) {
      const field = document.createElement('div');
      field.className = 'admin-skeleton-field';
      const title = placeholder();
      title.className = 'skeleton-block skeleton-heading';
      const value = placeholder();
      value.className = 'skeleton-block ' + (dashboard ? 'skeleton-plot' : 'skeleton-number');
      field.append(title, value);
      fields.appendChild(field);
    }
    skeleton.appendChild(fields);
  }
  for (let index = 0; index < (dashboard || isForm ? 0 : 5); index++) {
    const row = document.createElement('div');
    row.className = 'admin-skeleton-row';
    row.append(placeholder(), placeholder(), placeholder());
    skeleton.appendChild(row);
  }
  const label = document.createElement('p');
  label.className = 'admin-session-label';
  label.hidden = true;
  const hint = document.createElement('small');
  hint.className = 'admin-session-hint';
  hint.hidden = true;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-primary admin-session-retry';
  retry.textContent = 'Retry connection';
  retry.hidden = true;
  retry.addEventListener('click', () => location.reload());
  loading.append(skeleton, label, hint, retry);
  const content = document.querySelector('main');
  if (!content) return;
  content.appendChild(loading);
  if (AdminAuth.sessionError) showSessionConnectionError();
}
function showSessionConnectionError() {
  const loading = document.querySelector('.admin-session-loading');
  if (!loading) return;
  document.documentElement.classList.add('auth-session-error');
  loading.removeAttribute('aria-label');
  loading.querySelector('.admin-session-skeleton').hidden = true;
  loading.querySelector('.admin-session-label').hidden = false;
  loading.querySelector('.admin-session-hint').hidden = false;
  loading.querySelector('.admin-session-label').textContent = 'Unable to load this page';
  loading.querySelector('.admin-session-hint').textContent = AdminAuth.sessionError;
  loading.querySelector('.admin-session-retry').hidden = false;
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountSessionLoading, { once: true });
} else {
  mountSessionLoading();
}

let adminPageVerified = false;
// Staff see only their pages in the sidebar; html.role-staff hides admin-only controls.
function applyRoleToPage(user) {
  try {
    if (user?.role) localStorage.setItem('pwss-admin-role', user.role);
  } catch { /* storage unavailable */ }
  const apply = () => {
    if (user?.role !== 'staff') return document.documentElement.classList.remove('role-staff');
    document.documentElement.classList.add('role-staff');
    document.querySelectorAll('.sidebar-menu a[href]').forEach((link) => {
      let page = link.getAttribute('href').split(/[?#]/)[0];
      // Staff menu opens their work pages, which also work offline.
      const workPage = { 'generated-bills.html': 'billing.html', 'payment-history.html': 'record-payment.html' }[page];
      if (workPage) {
        link.setAttribute('href', workPage);
        page = workPage;
      }
      const item = link.closest('li') || link;
      item.hidden = !AdminAuth.staffPages.includes(page);
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
}
function enterOfflineSession(user, checkInBackground) {
  if (!isPublicAuthPage && !AdminAuth.allowsPage(currentAuthPage, user)) {
    location.replace(AdminAuth.staffHome);
    return null;
  }
  applyRoleToPage(user);
  AdminAuth.user = user;
  AdminAuth.offline = true;
  adminPageVerified = true;
  if (checkInBackground) document.documentElement.classList.remove('auth-pending');
  else {
    initialSessionReady = true;
    finishInitialLoading();
  }
  return user;
}
async function requireAdminSession({ background = false } = {}) {
  const checkInBackground = background && adminPageVerified && initialLoadingFinished;
  if (!isPublicAuthPage && !checkInBackground) document.documentElement.classList.add('auth-pending');
  AdminAuth.sessionError = '';
  try {
    sessionStorage.removeItem('pwss-admin-session');
    const user = await AdminAuth.verifySession();
    if (!user && !isPublicAuthPage) {
      // Unlocked offline on the sign-in page (no online session yet).
      const offlineUser = sessionStorage.getItem('pwss-offline-unlocked') === '1' ? AdminAuth.offlineUser() : null;
      if (offlineUser) return enterOfflineSession(offlineUser, checkInBackground);
      AdminAuth.redirectToLogin();
      return null;
    }
    if (user?.mustChangePassword && currentAuthPage !== 'settings.html' && !isPublicAuthPage) {
      location.replace('settings.html#passwordSettingsPanel');
      return null;
    }
    if (user && !isPublicAuthPage && !AdminAuth.allowsPage(currentAuthPage, user)) {
      location.replace(AdminAuth.staffHome);
      return null;
    }
    adminPageVerified = Boolean(user);
    applyRoleToPage(user);
    if (checkInBackground || isPublicAuthPage) {
      document.documentElement.classList.remove('auth-pending');
    } else {
      initialSessionReady = true;
      finishInitialLoading();
    }
    return user;
  } catch (error) {
    if ([401, 403].includes(error.status)) AdminAuth.clear();
    // No connection: keep working offline with the admin verified in the last 5 days.
    const offlineUser = !error.status ? AdminAuth.offlineUser() : null;
    if (offlineUser) return enterOfflineSession(offlineUser, checkInBackground);
    AdminAuth.sessionError = error.message;
    // A connection failure does not prove that the existing session is invalid.
    // Protected API requests continue to enforce authentication on the server.
    if (checkInBackground && ![401, 403].includes(error.status)) return null;
    if (!isPublicAuthPage && ![401, 403].includes(error.status)) {
      showSessionConnectionError();
      return null;
    }
    AdminAuth.redirectToLogin(error.status === 401 ? 'expired' : 'unavailable');
    return null;
  }
}

window.addEventListener('admin:unauthorized', (event) => {
  if (event.detail.token !== AdminAPI.getToken()) return;
  AdminAuth.clear();
  AdminAuth.redirectToLogin('expired');
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) requireAdminSession({ background: true });
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !isPublicAuthPage) requireAdminSession({ background: true });
});
for (const activity of ['pointerdown', 'keydown', 'touchstart', 'scroll']) {
  document.addEventListener(activity, () => AdminAuth.recordActivity(), { passive: true, capture: true });
}
AdminAuth.ready = requireAdminSession();

window.addEventListener('storage', (event) => {
  if (event.key === 'pwss-admin-refresh-token' && !event.newValue) {
    AdminAuth.clear({ keepOffline: true });
    AdminAuth.redirectToLogin();
  }
});
