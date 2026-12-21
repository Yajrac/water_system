// Monthly billing uses database setups, eligible meters and saved entries.
(async function initializeBillingLedger() {
  if (!(await AdminAuth.ready)) return;
  const get = (id) => document.getElementById(id);
  // Offline: setups, meters and readings come from the copy saved on this computer
  // (js/shared/offline.js) and readings are queued; they are sent when online.
  const offlineAvailable = typeof PWSSOffline !== 'undefined' && PWSSOffline.enabled();
  const workingOffline = () => offlineAvailable && (AdminAuth.offline || !PWSSOffline.isOnline());
  const unreachable = (error) => offlineAvailable && !error?.status;
  const offlineText = 'Offline: readings are saved on this computer and sent to the server when the internet is back.';
  let offlineMode = false;
  // Staff record readings only: billing setups and bill generation are done by an admin.
  const staff = AdminAuth.isStaff?.() === true;
  const pickOnly = () => offlineMode || staff;
  const needsInternet = (what) => staff
    ? showNotice('Admin needed', what + ' is done by an admin. Ask an admin, then reload this page.')
    : showNotice('Internet needed', what + ' needs an internet connection. Meter readings can still be saved offline.');
  // Entry status text plus a tone for its pill: saved, unsaved, busy or error.
  const setEntryStatus = (text) => {
    const node = get('ledgerEntryStatus');
    node.textContent = text;
    node.setAttribute('data-tone', !text ? ''
      : text === 'Saved' ? 'saved'
        : /^Saving/.test(text) ? 'busy'
          : /not saved/i.test(text) ? 'error'
            : 'unsaved');
  };
  const cycle = WaterStore.today().slice(0, 7);
  const form = get('ledgerEntryForm');
  const setupForm = get('ledgerSetupForm');
  const setupDialog = get('ledgerSetupDialog');
  const setupArea = get('ledgerSetupBarangay');
  const saveButton = get('saveLedgerEntry');
  get('changeLedgerSetup').disabled = true;
  let areas = [],
    setups = new Map(),
    customers = [],
    entries = new Map();
  let selectedArea = '',
    selectedId = null,
    loading = false,
    saving = false,
    savingSetup = false,
    generating = false,
    dirty = false;
  let loadVersion = 0;
  const monthLabel = new Intl.DateTimeFormat('en-PH', {
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Manila',
  }).format(new Date(cycle + '-01T12:00:00+08:00'));
  get('ledgerMonth').textContent = monthLabel;
  get('ledgerSetupMonth').value = monthLabel;
  get('generationDateLabel').textContent = 'Generation date: ' + WaterStore.today();

  function currentSetup() {
    return setups.get(selectedArea);
  }
  function selectedCustomer() {
    return customers.find((customer) => customer.id === selectedId);
  }
  function setFieldsDisabled(disabled) {
    form.querySelectorAll('input:not([readonly]),select,button').forEach((field) => {
      field.disabled = disabled;
    });
    saveButton.disabled = disabled;
  }
  function totals() {
    const customer = selectedCustomer();
    const raw = form.elements.consumption.value;
    const usage = /^\d+(\.\d{1,3})?$/.test(raw) ? Number(raw) : 0;
    form.elements.current.value =
      customer && raw !== '' ? String(Number((Number(customer.previous) + usage).toFixed(3))) : '';
    const water = Math.round(usage * Number(currentSetup()?.rate || 0) * 100) / 100;
    const extra = ['connection', 'late', 'other'].reduce(
      (sum, key) => sum + (Number(form.elements[key].value) || 0),
      0,
    );
    get('ledgerUsage').textContent = usage + ' m\u00b3';
    get('ledgerWater').textContent = WaterStore.money(water);
    get('ledgerTotal').textContent = WaterStore.money(water + extra);
  }
  function clearEntry() {
    dirty = false;
    selectedId = null;
    form.reset();
    for (const key of ['consumption', 'current']) form.elements[key].value = '';
    for (const key of ['connection', 'late', 'other']) form.elements[key].value = '0';
    get('ledgerPrevious').value = '';
    get('ledgerSelected').textContent = 'Select a consumer';
    setEntryStatus('');
    setFieldsDisabled(true);
    totals();
  }
  function render() {
    const query = get('ledgerSearch').value.trim().toLowerCase();
    const list = get('ledgerConsumers');
    list.replaceChildren();
    customers
      .filter((customer) => (customer.name + ' ' + customer.account).toLowerCase().includes(query))
      .forEach((customer) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ledger-consumer';
        button.disabled = saving || loading || generating;
        button.setAttribute('aria-pressed', String(customer.id === selectedId));
        const identity = document.createElement('span');
        const name = document.createElement('strong');
        name.textContent = customer.name;
        const account = document.createElement('small');
        account.textContent = customer.account;
        identity.append(name, account);
        const status = document.createElement('span');
        const complete = entries.has(customer.id);
        status.className = 'ledger-completion' + (complete ? ' is-completed' : '');
        if (complete) {
          status.setAttribute('aria-label', 'Completed');
          const icon = document.createElement('i');
          icon.className = 'bi bi-check-lg';
          icon.setAttribute('aria-hidden', 'true');
          status.appendChild(icon);
        } else status.textContent = 'Pending';
        button.append(identity, status);
        button.addEventListener('click', () => selectCustomer(customer.id));
        list.appendChild(button);
      });
    // While meters load, show placeholder rows shaped like the customer list.
    if (loading && !customers.length) {
      for (let index = 0; index < 3; index++) {
        const placeholder = document.createElement('div');
        placeholder.className = 'ledger-consumer-skeleton';
        placeholder.setAttribute('aria-hidden', 'true');
        list.appendChild(placeholder);
      }
    }
    if (!customers.length || !list.childElementCount) {
      const text = document.createElement('p');
      text.className = loading ? 'form-help ledger-loading-text' : 'form-help';
      if (loading) text.setAttribute('role', 'status');
      text.textContent = loading
        ? 'Loading customer meters...'
        : selectedArea
          ? 'No eligible installed customers match this barangay or search.'
          : 'Choose a barangay in Billing setup.';
      list.appendChild(text);
    }
    const completed = customers.filter((customer) => entries.has(customer.id)).length;
    get('draftCount').textContent = completed + ' / ' + customers.length + ' completed';
    // Drives the progress bar drawn under the count.
    get('draftCount').setAttribute(
      'style',
      '--progress: ' + (customers.length ? Math.round((completed / customers.length) * 100) : 0) + '%',
    );
    get('ledgerProgress').textContent = loading
      ? 'Loading entries...'
      : customers.length
        ? completed === customers.length
          ? 'All consumer entries are saved.'
          : 'Save the meter entries for this barangay.'
        : 'No eligible customers awaiting a bill.';
    get('ledgerBarangay').textContent = selectedArea || 'Select barangay';
    get('ledgerDue').textContent = currentSetup()?.due || 'Not configured';
    get('ledgerRate').textContent = currentSetup()
      ? WaterStore.money(Number(currentSetup().rate))
      : 'Not configured';
    get('generateLedgerBills').disabled =
      generating ||
      saving ||
      loading ||
      dirty ||
      !customers.length ||
      customers.some((customer) => !entries.has(customer.id));
  }
  function selectCustomer(id) {
    if (saving || loading || generating) return;
    selectedId = id;
    dirty = false;
    const customer = selectedCustomer();
    if (!customer) return clearEntry();
    const saved = entries.get(id);
    get('ledgerPrevious').value = customer.previous;
    get('ledgerSelected').textContent = customer.name;
    form.elements.consumption.value = saved?.consumption ?? '';
    form.elements.connection.value = saved?.connectionCharge ?? '0';
    form.elements.late.value = saved?.late ?? '0';
    form.elements.other.value = saved?.other ?? '0';
    setEntryStatus(saved ? 'Saved' : 'Unsaved entry');
    setFieldsDisabled(false);
    render();
    totals();
  }
  async function loadMeterData(setupId) {
    if (!offlineMode) {
      try { return await MeterEntryAPI.list(setupId); }
      catch (error) {
        if (!unreachable(error)) throw error;
        offlineMode = true;
      }
    }
    const record = await PWSSOffline.get('meter', String(setupId));
    if (!record) throw new AdminApiError('The meters of this barangay were not saved for offline use.', 0);
    return record;
  }
  async function saveReading(setupId, customer, fields, existing) {
    if (!offlineMode) {
      try { return await MeterEntryAPI.save(setupId, customer, fields, existing); }
      catch (error) {
        if (!unreachable(error)) throw error;
        offlineMode = true;
      }
    }
    const payload = {
      setupId: String(setupId), customerId: String(customer.id), meterId: String(customer.meterId),
      previous: customer.previous, consumption: fields.consumption.value.trim(),
      connectionCharge: fields.connection.value.trim() || '0',
      late: fields.late.value.trim() || '0', other: fields.other.value.trim() || '0',
    };
    // One queued reading per customer: saving again replaces it, keeping the
    // revision of the reading the server knows (if any).
    const queued = (await PWSSOffline.getAll('queue')).find((op) => op.type === 'meter-reading' &&
      op.payload.setupId === payload.setupId && op.payload.customerId === payload.customerId);
    const revision = queued ? queued.payload.revision : existing?.pendingSync ? undefined : existing?.revision;
    if (revision) payload.revision = revision;
    if (queued) await PWSSOffline.put('queue', { ...queued, payload, recordedAt: new Date().toISOString() });
    else await PWSSOffline.enqueue('meter-reading', payload);
    const record = await PWSSOffline.get('meter', payload.setupId);
    if (record) await PWSSOffline.put('meter', PWSSOffline.withReading(record, payload));
    await PWSSOffline.countQueue();
    return PWSSOffline.withReading({ entries: [] }, payload).entries[0];
  }
  async function loadEntries({ preserve = false } = {}) {
    const version = ++loadVersion;
    const previousId = selectedId;
    if (!preserve) {
      customers = [];
      entries = new Map();
      clearEntry();
    }
    if (!currentSetup()) {
      render();
      return;
    }
    loading = true;
    if (!preserve) render();
    try {
      const data = await loadMeterData(currentSetup().id);
      if (version !== loadVersion) return;
      customers = data.customers;
      entries = new Map(
        data.entries
          .filter((entry) => entry.status === 'Saved')
          .map((entry) => [entry.customerId, entry]),
      );
      setups.set(selectedArea, data.setup);
      AdminUI.message(offlineMode ? offlineText : '');
    } catch (error) {
      if (version === loadVersion)
        AdminUI.message(error.message + ' Reopen Billing setup and continue to retry.');
    } finally {
      if (version === loadVersion) {
        loading = false;
        if (preserve && dirty) render();
        else if (customers.length && !generating) selectCustomer(
          preserve && customers.some((customer) => customer.id === previousId) ? previousId : customers[0].id,
        );
        else render();
      }
    }
  }
  form.addEventListener('input', () => {
    dirty = true;
    totals();
    setEntryStatus('Unsaved changes');
    render();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || loading || generating) return;
    const customer = selectedCustomer();
    if (!customer || !currentSetup())
      return showNotice(
        'Select a consumer first',
        'Choose a billing setup and customer before saving.',
      );
    if (
      !/^\d+(\.\d{1,3})?$/.test(form.elements.consumption.value) ||
      !['connection', 'late', 'other'].every((key) =>
        Validation.money(form.elements[key].value || '0'),
      )
    )
      return showNotice(
        'Entry not saved',
        'Enter non-negative consumption (up to 3 decimals) and charges (up to 2 decimals).',
      );
    saving = true;
    setFieldsDisabled(true);
    get('changeLedgerSetup').disabled = true;
    setEntryStatus('Saving entry...');
    render();
    try {
      const saved = await saveReading(
        currentSetup().id,
        customer,
        form.elements,
        entries.get(customer.id),
      );
      entries.set(customer.id, saved);
      dirty = false;
      setEntryStatus('Saved');
      const index = customers.findIndex((item) => item.id === customer.id);
      const ordered = [...customers.slice(index + 1), ...customers.slice(0, index)];
      const next = ordered.find((item) => !entries.has(item.id));
      saving = false;
      if (next) {
        get('ledgerSearch').value = '';
        selectCustomer(next.id);
        AdminUI.message(customer.name + ' entry saved. Next consumer: ' + next.name + '.');
      } else {
        render();
        AdminUI.message(staff
          ? 'All consumer entries are saved. An admin can now generate the bills.'
          : 'All consumer entries are saved. You can now generate bills.');
      }
    } catch (error) {
      setEntryStatus('Entry not saved');
      await showNotice('Entry not saved', error.message);
    } finally {
      saving = false;
      setFieldsDisabled(false);
      get('changeLedgerSetup').disabled = false;
      render();
      if (!dirty && selectedId !== customer.id) form.elements.consumption.focus();
    }
  });
  // A new setup is due on the last day of the billing month.
  const [cycleYear, cycleMonth] = cycle.split('-').map(Number);
  const endOfMonth = new Date(Date.UTC(cycleYear, cycleMonth, 0)).toISOString().slice(0, 10);
  function loadSetupFields() {
    const setup = setups.get(setupArea.value);
    const pick = pickOnly();
    get('ledgerSetupDue').min = WaterStore.today();
    get('ledgerSetupDue').value = setup?.due || (endOfMonth >= WaterStore.today() ? endOfMonth : WaterStore.today());
    get('ledgerSetupRate').value = setup?.rate || '';
    // Staff (and offline) only choose a barangay; its due date and rate are set by an admin.
    for (const id of ['ledgerSetupDue', 'ledgerSetupRate']) get(id).readOnly = pick;
    setupDialog.classList?.toggle('setup-pick-only', pick);
    const description = setupDialog.querySelector?.('.entry-modal-description');
    if (description) description.textContent = pick
      ? 'Choose the barangay to read meters for. Its due date and water rate were set by an admin.'
      : 'Set your service area, due date and water rate.';
    const continueLabel = setupDialog.querySelector?.('.setup-continue')?.firstChild;
    if (continueLabel) continueLabel.textContent = pick ? 'Open barangay ' : 'Continue ';
  }
  setupArea.addEventListener('change', loadSetupFields);
  get('changeLedgerSetup').addEventListener('click', () => {
    if (pickOnly()) {
      // Offline: only switch between the barangays saved on this computer.
      setupArea.value = selectedArea;
      loadSetupFields();
      setupDialog.showModal();
      return;
    }
    setupArea.value = selectedArea;
    loadSetupFields();
    setupDialog.showModal();
  });
  for (const id of ['cancelLedgerSetup', 'closeLedgerSetup'])
    get(id).addEventListener('click', () => {
      if (!savingSetup) setupDialog.close();
    });
  setupDialog.addEventListener('cancel', (event) => {
    if (savingSetup) event.preventDefault();
  });
  setupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (savingSetup) return;
    const area = areas.find((item) => item.name === setupArea.value);
    if (pickOnly()) {
      // Offline (or for staff) the dialog only picks an existing setup; changing its rate or due date needs internet.
      const saved = setups.get(setupArea.value);
      if (!saved) return needsInternet('Creating a billing setup');
      if (get('ledgerSetupDue').value !== saved.due || get('ledgerSetupRate').value !== saved.rate)
        return needsInternet('Changing a billing setup');
      setupDialog.close();
      selectedArea = setupArea.value;
      return loadEntries();
    }
    const due = get('ledgerSetupDue').value;
    const rate = get('ledgerSetupRate').value;
    if (
      !area ||
      !Validation.date(due) ||
      due < WaterStore.today() ||
      !Validation.money(rate) ||
      Number(rate) <= 0
    )
      return AdminUI.message('Choose a registered barangay, valid due date and positive rate.');
    savingSetup = true;
    const button = setupForm.querySelector('.btn-primary');
    button.disabled = true;
    setupDialog.close();
    try {
      if (
        !(await confirmAction(
          'Save billing setup?',
          area.name + ' | ' + monthLabel + ' | Due: ' + due + ' | Rate: ' + rate,
          'Confirm setup',
        ))
      ) {
        setupDialog.showModal();
        return;
      }
      const saved = await AdminAPI.request('/billing-setups', {
        method: 'PUT',
        body: { barangayId: String(area.id), month: cycle, due, rate },
      });
      setups.set(saved.barangay, saved);
      selectedArea = saved.barangay;
      await loadEntries();
      await showNotice(
        'Billing setup saved successfully',
        saved.barangay + ' setup was saved for ' + monthLabel + '.',
      );
    } catch (error) {
      await showNotice('Billing setup not saved', error.message);
      setupDialog.showModal();
    } finally {
      savingSetup = false;
      button.disabled = false;
    }
  });
  get('ledgerSearch').addEventListener('input', render);
  get('generateLedgerBills').addEventListener('click', async () => {
    if (generating || saving || loading || dirty || !currentSetup()) return;
    if (staff || offlineMode || workingOffline()) return needsInternet('Generating bills');
    generating = true;
    get('changeLedgerSetup').disabled = true;
    setFieldsDisabled(true);
    render();
    try {
      const setupId = currentSetup().id;
      const preview = await AdminAPI.request('/bills/preview', {
        method: 'POST',
        body: { setupId },
      });
      const rows = preview.bills.map((bill) => ({
        ...bill,
        ...Object.fromEntries(
          ['previous', 'current', 'consumption', 'ratePerCubic', 'total'].map((key) => [
            key,
            Number(bill[key]),
          ]),
        ),
      }));
      if (!(await confirmGeneratedBills(rows, { customers }))) return;
      const result = await AdminAPI.request('/bills/generate', {
        method: 'POST',
        body: { setupId, revision: preview.revision },
      });
      await loadEntries();
      await showNotice(
        'Bills generated successfully',
        result.count + ' bills saved. Open Generated Bills to review them.',
      );
    } catch (error) {
      await showNotice('Bills not generated', error.message);
    } finally {
      generating = false;
      get('changeLedgerSetup').disabled = false;
      setFieldsDisabled(!selectedCustomer());
      render();
    }
  });
  // Back online: read from the server again when nothing is being typed.
  if (typeof window !== 'undefined') window.addEventListener('pwss:connection', (event) => {
    if (!event.detail.online || !offlineMode || !AdminAPI.getToken()) return;
    offlineMode = false;
    if (!dirty && !saving && !generating) loadEntries({ preserve: true });
  });
  document.addEventListener('admin:refresh-content', (event) => {
    if (dirty || generating || saving || savingSetup || loading) {
      AdminUI.message('Save your meter reading before refreshing.');
      return;
    }
    event.detail.tasks.push(loadEntries({ preserve: true }));
  });
  if (staff) get('generateLedgerBills').hidden = true;
  clearEntry();
  render();
  try {
    let registered, saved;
    if (!workingOffline()) {
      try {
        [registered, saved] = await Promise.all([
          AdminAPI.request('/barangays'),
          AdminAPI.request('/billing-setups?month=' + cycle),
        ]);
      } catch (error) {
        if (!unreachable(error)) throw error;
      }
    }
    if (!registered) {
      offlineMode = true;
      registered = (await PWSSOffline.getAll('barangays')).map((area) => ({ ...area, is_active: 1 }));
      saved = (await PWSSOffline.getAll('meter')).map((record) => record.setup).filter((setup) => setup?.month === cycle);
      AdminUI.message(saved.length ? offlineText : 'Offline: no billing setup for this month was saved on this computer. Connect to the internet to set one up.');
    }
    areas = registered.filter((area) => Number(area.is_active) === 1);
    get('changeLedgerSetup').disabled = false;
    setups = new Map(saved.map((setup) => [setup.barangay, setup]));
    // Staff (and offline) can only open barangays that already have this month's setup.
    areas
      .filter((area) => !pickOnly() || setups.has(area.name))
      .forEach((area) => setupArea.add(new Option(globalThis.barangayLabel?.(area.name) ?? area.name, area.name)));
    const requested = new URLSearchParams(location.search).get('barangay');
    if (areas.some((area) => area.name === requested)) selectedArea = requested;
    if (pickOnly() && !currentSetup() && setups.size) selectedArea = [...setups.keys()][0];
    await loadEntries();
    if (!currentSetup() && !pickOnly()) {
      loadSetupFields();
      setupDialog.showModal();
    }
    if (staff && !setups.size)
      AdminUI.message('No billing setup for this month yet. Ask an admin to set one up before recording meter readings.');
  } catch (error) {
    get('changeLedgerSetup').disabled = true;
    await showNotice('Billing setup unavailable', error.message + ' Reload the page to try again.');
  }
})();
