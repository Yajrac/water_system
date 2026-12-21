// Offline recording for admins.
// - Keeps a copy of barangays, customers and unpaid bills in IndexedDB (the
//   browser's built-in database) so pages can still show them without internet.
// - Queues what the admin saves while offline and sends it to /sync, oldest
//   first, as soon as the server can be reached again.
// - Shows Online / Offline / Syncing and the number of pending records in the sidebar.
const PWSSOffline = (() => {
  const DB_NAME = 'pwss-offline';
  const DB_VERSION = 2;
  const STORES = ['meta', 'barangays', 'customers', 'bills', 'meter', 'queue', 'review'];
  const KEYS = { meta: 'key', meter: 'setupId' };
  const DEVICE_KEY = 'pwss-offline-device';
  const SNAPSHOT_EVERY_MS = 10 * 60 * 1000;
  const CHECK_EVERY_MS = 30 * 1000;
  const BATCH = 25;
  let database = null;
  let sequence = 0;
  const state = { online: navigator.onLine, syncing: false, pending: 0, review: 0, snapshotAt: '', error: '' };

  // ---------- IndexedDB ----------
  function open() {
    if (database) return database;
    database = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('This browser cannot store offline records.'));
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        for (const name of STORES)
          if (!request.result.objectStoreNames.contains(name))
            request.result.createObjectStore(name, { keyPath: KEYS[name] || 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return database;
  }
  async function run(store, mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const result = work(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(result?.result ?? result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  const getAll = (store) => run(store, 'readonly', (s) => s.getAll());
  const get = (store, key) => run(store, 'readonly', (s) => s.get(key));
  const put = (store, value) => run(store, 'readwrite', (s) => s.put(value));
  const remove = (store, key) => run(store, 'readwrite', (s) => s.delete(key));
  const replaceAll = (store, rows) => run(store, 'readwrite', (s) => {
    s.clear();
    for (const row of rows) s.put(row);
  });

  // ---------- Device and queue ----------
  function deviceId() {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id || '')) {
      id = 'pc-' + crypto.randomUUID().replace(/-/g, '');
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  // `id` lets a page reuse its own request id, so a record that was already sent
  // online (connection lost before the answer) is not saved twice.
  async function enqueue(type, payload, { id } = {}) {
    const op = {
      id: /^[A-Za-z0-9_-]{16,64}$/.test(id || '') ? id : 'op-' + crypto.randomUUID().replace(/-/g, ''),
      type,
      payload,
      recordedAt: new Date().toISOString(),
      seq: Date.now() * 1000 + (sequence++ % 1000),
    };
    await put('queue', op);
    await countQueue();
    void flush();
    return op;
  }

  async function countQueue() {
    try {
      state.pending = (await getAll('queue')).length;
      state.review = (await getAll('review')).length;
    } catch {
      state.pending = 0;
    }
    render();
    return state.pending;
  }

  // Sort server results for a batch: done (applied or already applied), review, retry.
  function sortResults(items, results) {
    const byId = new Map(results.map((result) => [result.id, result]));
    const outcome = { done: [], review: [], retry: [] };
    for (const item of items) {
      const result = byId.get(item.id);
      if (!result || result.status === 'Retry') outcome.retry.push(item);
      else if (result.status === 'Applied') outcome.done.push({ item, result });
      else outcome.review.push({ item, result });
    }
    return outcome;
  }

  async function flush() {
    if (state.syncing || !state.online || !AdminAPI.getToken()) return;
    state.syncing = true;
    state.error = '';
    render();
    try {
      for (;;) {
        const items = (await getAll('queue')).sort((a, b) => a.seq - b.seq).slice(0, BATCH);
        if (!items.length) break;
        const data = await AdminAPI.request('/sync', {
          method: 'POST',
          body: {
            deviceId: deviceId(),
            operations: items.map(({ id, type, recordedAt, payload }) => ({ id, type, recordedAt, payload })),
          },
        });
        const outcome = sortResults(items, data.results || []);
        for (const { item, result } of outcome.done) {
          await remove('queue', item.id);
          window.dispatchEvent(new CustomEvent('pwss:offline-synced', { detail: { item, result } }));
        }
        for (const { item, result } of outcome.review) {
          await put('review', { ...item, status: result.status, message: result.message || '', reviewedAt: new Date().toISOString() });
          await remove('queue', item.id);
        }
        // Stop when the server asks to retry later; keep the order for the next sync.
        if (outcome.retry.length) break;
      }
    } catch (error) {
      if (!error.status) setOnline(false);
      state.error = error.message;
    } finally {
      state.syncing = false;
      await countQueue();
    }
  }

  // ---------- Snapshot ----------
  // Put a reading saved offline into a setup's saved copy (shown as completed).
  function withReading(record, payload) {
    const entries = record.entries.filter((entry) => String(entry.customerId) !== String(payload.customerId));
    const current = (Number(payload.previous) + Number(payload.consumption)).toFixed(3);
    entries.push({
      customerId: String(payload.customerId), meterId: String(payload.meterId), previous: payload.previous,
      consumption: payload.consumption, current, connectionCharge: payload.connectionCharge,
      late: payload.late, other: payload.other, status: 'Saved', pendingSync: true, revision: payload.revision,
    });
    return { ...record, entries };
  }
  function applyQueuedReadings(record, queued) {
    return queued
      .filter((op) => op.type === 'meter-reading' && String(op.payload.setupId) === String(record.setupId))
      .reduce((copy, op) => withReading(copy, op.payload), record);
  }

  async function refreshSnapshot({ force = false } = {}) {
    if (!state.online || !AdminAPI.getToken()) return;
    const meta = await get('meta', 'snapshot').catch(() => null);
    if (!force && meta && Date.now() - Date.parse(meta.at) < SNAPSHOT_EVERY_MS) {
      state.snapshotAt = meta.at;
      return render();
    }
    try {
      const data = await AdminAPI.request('/sync/snapshot');
      // Payments still waiting in the queue are not on the server yet: keep their
      // amounts off the saved balances so a bill is not collected twice.
      const waiting = new Map();
      const queued = await getAll('queue');
      for (const op of queued)
        if (op.type === 'payment')
          waiting.set(op.payload.billId, (waiting.get(op.payload.billId) || 0) + Math.round(Number(op.payload.amount) * 100));
      const bills = data.bills.map((bill) => waiting.has(bill.id)
        ? { ...bill, balance: (Math.max(0, Math.round(Number(bill.balance) * 100) - waiting.get(bill.id)) / 100).toFixed(2) }
        : bill);
      // Readings still in the queue stay visible on the refreshed copy.
      const meter = (data.meter || []).map((record) => applyQueuedReadings(record, queued));
      await replaceAll('barangays', data.barangays);
      // Customers added or edited offline and still queued keep their local version.
      const queuedIds = new Set(queued.filter((op) => op.type.startsWith('customer-'))
        .map((op) => op.type === 'customer-create' ? op.localId : String(op.payload.id)));
      const local = (await getAll('customers')).filter((row) => row.pendingSync && queuedIds.has(String(row.id)));
      const localIds = new Set(local.map((row) => String(row.id)));
      await replaceAll('customers', [...data.customers.filter((row) => !localIds.has(String(row.id))), ...local]);
      await replaceAll('bills', bills);
      await replaceAll('meter', meter);
      await put('meta', { key: 'snapshot', at: data.generatedAt, offlineDays: data.offlineDays });
      state.snapshotAt = data.generatedAt;
    } catch (error) {
      if (!error.status) setOnline(false);
    }
    render();
  }

  async function clearLocal() {
    for (const store of ['meta', 'barangays', 'customers', 'bills', 'meter'])
      await run(store, 'readwrite', (s) => s.clear()).catch(() => {});
    state.snapshotAt = '';
  }

  // ---------- Connection ----------
  function setOnline(online) {
    const changed = state.online !== online;
    state.online = online;
    // Back online with a session: leave offline mode (an offline unlock still needs sign-in).
    if (online && AdminAPI.getToken()) AdminAuth.offline = false;
    render();
    if (changed) window.dispatchEvent(new CustomEvent('pwss:connection', { detail: { online } }));
    if (changed && online) {
      void flush().then(() => refreshSnapshot({ force: true }));
    }
  }

  // The browser may report "online" while the server cannot be reached, so ask the server.
  async function checkServer() {
    if (!navigator.onLine) return setOnline(false);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(AdminApiConfig.baseUrl.replace(/\/$/, '') + '/health', {
        cache: 'no-store', credentials: 'omit', signal: controller.signal,
      });
      setOnline(response.ok);
    } catch {
      setOnline(false);
    } finally {
      clearTimeout(timer);
    }
  }

  // Offline recording is for staff accounts only.
  const enabled = () => typeof AdminAuth !== 'undefined' && AdminAuth.user?.role === 'staff';

  // ---------- Sidebar status ----------
  let box = null;
  function render() {
    if (!enabled()) return;
    const tools = document.querySelector('.sidebar-tools');
    if (!tools || typeof isPublicAuthPage === 'undefined' || isPublicAuthPage) return;
    if (!box) {
      box = document.createElement('div');
      box.className = 'offline-status';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      tools.prepend(box);
    }
    const label = state.syncing ? 'Syncing…' : state.online ? 'Online' : 'Offline';
    box.dataset.state = state.syncing ? 'syncing' : state.online ? 'online' : 'offline';
    box.replaceChildren();
    const head = document.createElement('div');
    head.className = 'offline-status-head';
    const dot = document.createElement('span');
    dot.className = 'offline-status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const strong = document.createElement('strong');
    strong.textContent = label;
    head.append(dot, strong);
    const detail = document.createElement('small');
    const parts = [];
    if (state.pending) parts.push(state.pending + ' pending');
    if (state.review) parts.push(state.review + ' need review');
    if (!parts.length) parts.push(state.online ? 'All records synced' : 'Records will sync when online');
    detail.textContent = parts.join(' · ');
    box.append(head, detail);
    // Unlocked offline (no online session): the admin signs in when ready, so
    // nothing being typed is lost by a sudden redirect.
    if (state.online && !AdminAPI.getToken()) {
      detail.textContent = 'Internet is back. Sign in to sync.';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn offline-sync-now';
      button.textContent = 'Sign in to sync';
      button.addEventListener('click', () => AdminAuth.redirectToLogin('sync'));
      box.appendChild(button);
    } else if (state.online && state.pending && !state.syncing) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn offline-sync-now';
      button.textContent = 'Sync now';
      button.addEventListener('click', () => void flush());
      box.appendChild(button);
    }
    if (state.pending || state.review) {
      const details = document.createElement('button');
      details.type = 'button';
      details.className = 'btn offline-sync-now';
      details.textContent = 'View details';
      details.addEventListener('click', () => void openCenter());
      box.appendChild(details);
    }
  }

  // ---------- Sync center (records waiting or needing review) ----------
  const TYPE_LABELS = {
    payment: 'Payment',
    'meter-reading': 'Meter reading',
    'customer-create': 'New customer',
    'customer-update': 'Customer update',
  };
  function describe(op) {
    const p = op.payload || {};
    if (op.type === 'payment')
      return 'PHP ' + Number(p.amount).toFixed(2) + ' · ' + (p.method || '') + ' · Receipt ' + (p.receipt || '') + ' · Bill #' + p.billId;
    if (op.type === 'meter-reading')
      return 'Customer #' + p.customerId + ' · ' + p.consumption + ' m³ used';
    if (op.type.startsWith('customer-'))
      return [p.firstName, p.middleName, p.lastName, p.extensionName].filter(Boolean).join(' ') +
        (p.contact ? ' · ' + p.contact : '');
    return '';
  }
  const when = (iso) => new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' }).format(new Date(iso));

  async function openCenter() {
    document.getElementById('offlineCenter')?.remove();
    const dialog = document.createElement('dialog');
    dialog.id = 'offlineCenter';
    dialog.className = 'confirmation-dialog offline-center';
    dialog.setAttribute('aria-labelledby', 'offlineCenterTitle');
    const title = document.createElement('h2');
    title.id = 'offlineCenterTitle';
    title.textContent = 'Offline records';
    const body = document.createElement('div');
    body.className = 'offline-center-body';
    const actions = document.createElement('div');
    actions.className = 'confirmation-actions';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn btn-primary';
    close.textContent = 'Close';
    close.addEventListener('click', () => dialog.close());
    actions.appendChild(close);
    dialog.append(title, body, actions);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.appendChild(dialog);

    async function fill() {
      const pending = (await getAll('queue')).sort((a, b) => a.seq - b.seq);
      const review = (await getAll('review')).sort((a, b) => a.seq - b.seq);
      body.replaceChildren();
      const section = (heading, rows, emptyText, buttons) => {
        const h = document.createElement('h3');
        h.textContent = heading + ' (' + rows.length + ')';
        body.appendChild(h);
        if (!rows.length) {
          const p = document.createElement('p');
          p.className = 'offline-center-empty';
          p.textContent = emptyText;
          return body.appendChild(p);
        }
        const list = document.createElement('ul');
        list.className = 'offline-center-list';
        for (const op of rows) {
          const item = document.createElement('li');
          const head = document.createElement('strong');
          head.textContent = (TYPE_LABELS[op.type] || op.type) + ' · ' + when(op.recordedAt);
          const text = document.createElement('span');
          text.textContent = describe(op);
          item.append(head, text);
          if (op.message) {
            const reason = document.createElement('em');
            reason.textContent = op.message;
            item.appendChild(reason);
          }
          if (buttons) item.appendChild(buttons(op));
          list.appendChild(item);
        }
        body.appendChild(list);
      };
      section('Waiting to sync', pending, 'Nothing is waiting. All records reached the server.');
      section('Needs review', review, 'No records need review.', (op) => {
        const row = document.createElement('div');
        row.className = 'offline-center-actions';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn';
        retry.textContent = 'Retry';
        retry.addEventListener('click', async () => {
          const { status, message, reviewedAt, ...op2 } = op;
          await put('queue', op2);
          await remove('review', op.id);
          await countQueue();
          await fill();
          void flush().then(fill);
        });
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.className = 'btn offline-discard';
        discard.textContent = 'Discard';
        discard.addEventListener('click', async () => {
          const warning = op.type === 'payment'
            ? 'This payment will not be recorded on the server, although its receipt may have been given to the customer. Record it again online if it was really paid.'
            : 'This record will not be saved on the server.';
          if (typeof confirmAction === 'function' &&
              !(await confirmAction('Discard this offline record?', warning, 'Discard record'))) return;
          await remove('review', op.id);
          await countQueue();
          await fill();
        });
        row.append(retry, discard);
        return row;
      });
    }
    await fill();
    dialog.showModal();
  }

  // ---------- Start ----------
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const secure = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!secure) return;
    // The worker lives at the site root so it can serve every page and asset.
    navigator.serviceWorker.register(new URL('../sw.js', location.href)).catch(() => {});
  }

  async function start() {
    registerServiceWorker();
    if (typeof isPublicAuthPage !== 'undefined' && isPublicAuthPage) return;
    window.addEventListener('online', () => void checkServer());
    window.addEventListener('offline', () => setOnline(false));
    const user = await AdminAuth.ready;
    if (!user || user.role !== 'staff') return;
    await countQueue();
    if (AdminAuth.offline) setOnline(false);
    else await checkServer();
    if (state.online) {
      await flush();
      await refreshSnapshot();
    }
    setInterval(async () => {
      await checkServer();
      if (state.online) {
        await flush();
        await refreshSnapshot();
      }
    }, CHECK_EVERY_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else void start();

  return {
    state,
    deviceId,
    enqueue,
    flush,
    refreshSnapshot,
    clearLocal,
    countQueue,
    sortResults,
    withReading,
    getAll,
    get,
    put,
    isOnline: () => state.online,
    enabled,
  };
})();
