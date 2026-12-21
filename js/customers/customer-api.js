// Offline: reads come from the copy saved on this computer (js/shared/offline.js) and
// saves are queued; they reach the server when the internet is back.
const customerOffline = {
  available: () => typeof PWSSOffline !== 'undefined' && PWSSOffline.enabled(),
  active() {
    return this.available() && (AdminAuth.offline || !PWSSOffline.isOnline());
  },
  unreachable(error) {
    return this.available() && !error?.status;
  },
  // Run online; fall back to the offline copy when the server cannot be reached.
  async run(online, offline) {
    if (!this.active()) {
      try { return await online(); }
      catch (error) { if (!this.unreachable(error)) throw error; }
    }
    return offline();
  },
};

const CustomerAPI = {
  barangays: [],
  async loadBarangays() {
    this.barangays = await customerOffline.run(
      () => AdminAPI.request('/barangays'),
      async () => (await PWSSOffline.getAll('barangays')).map((area) => ({ ...area, is_active: 1 })),
    );
    return this.barangays;
  },
  list(filters = {}) {
    const query = new URLSearchParams(
      Object.entries(filters).filter(([, value]) => value !== '' && value !== undefined),
    );
    return customerOffline.run(() => AdminAPI.request('/customers?' + query), () => this.listOffline(filters));
  },
  // Same filters as the server list, applied to the saved copy.
  async listOffline(filters) {
    const search = String(filters.search || '').toLowerCase();
    const status = filters.status || '';
    const everyone = await PWSSOffline.getAll('customers');
    const rows = everyone.filter((customer) => {
      if (search && ![customer.name, customer.account, customer.submitterNumber]
        .some((value) => String(value || '').toLowerCase().includes(search))) return false;
      if (filters.barangayId && String(customer.barangayId) !== String(filters.barangayId)) return false;
      if (filters.type && customer.customerType !== filters.type) return false;
      const service = customer.serviceStatus || 'Pending';
      if (status === 'inactive') return service === 'Installed' && customer.connectionStatus !== 'Active';
      if (status === 'registered') return ['Approved', 'Installed'].includes(service);
      if (status === 'installed') return service === 'Installed';
      if (status === 'approved') return service === 'Approved';
      if (status === 'pending') return service === 'Pending';
      return true;
    }).sort((a, b) => String(a.lastName).localeCompare(String(b.lastName)) ||
      String(a.firstName).localeCompare(String(b.firstName)));
    const limit = Number(filters.limit) || 10;
    const page = Math.min(Math.max(1, Number(filters.page) || 1), Math.max(1, Math.ceil(rows.length / limit)));
    return {
      customers: rows.slice((page - 1) * limit, page * limit),
      pagination: { page, limit, total: rows.length, pages: Math.max(1, Math.ceil(rows.length / limit)) },
      // Same totals as the server: every customer, regardless of filters.
      summary: {
        total: everyone.length,
        registered: everyone.filter((c) => ['Approved', 'Installed'].includes(c.serviceStatus)).length,
        pending: everyone.filter((c) => (c.serviceStatus || 'Pending') === 'Pending').length,
      },
      offline: true,
    };
  },
  profile(id) {
    return customerOffline.run(
      () => AdminAPI.request('/customers/' + encodeURIComponent(id)),
      async () => {
        const customer = await PWSSOffline.get('customers', String(id));
        if (!customer) throw new AdminApiError('This customer was not saved on this computer for offline use.', 0);
        // Bills and payments are not kept offline; the profile shows the customer only.
        return { customer, bills: [], payments: [], disconnections: [] };
      },
    );
  },
  payload(input, password = '') {
    const keys = [
      'firstName',
      'middleName',
      'lastName',
      'extensionName',
      'gender',
      'contact',
      'address',
      'street',
      'customerType',
      'serviceStatus',
      'natureOfWork',
      'dateApplied',
      'dateApproved',
      'dateInstalled',
      'certificateReceived',
      'contractReceived',
      'acknowledgementReceived',
      'meterNumber',
      'meterKind',
      'meterSize',
      'reading',
      'installationFee',
      'setbackLength',
      'setbackRate',
      'reinstallationFee',
      'violationFee',
      'username',
      'revision',
    ];
    const result = Object.fromEntries(
      keys.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]),
    );
    const barangay = this.barangays.find(
      (item) => item.name === input.barangay || String(item.id) === String(input.barangayId),
    );
    if (!barangay) throw new Error('Select a registered barangay.');
    result.barangayId = String(barangay.id);
    if (password) result.password = password;
    return result;
  },
  async save(input, password, id = null) {
    const payload = this.payload(input, password);
    if (customerOffline.active()) return this.saveOffline(input, payload, id);
    if (payload.firstName && payload.lastName && payload.contact && payload.address) {
      let result;
      try {
        result = await AdminAPI.request('/customers/check-duplicate', {
          method: 'POST',
          body: {
            ...Object.fromEntries(
              [
                'firstName',
                'middleName',
                'lastName',
                'extensionName',
                'contact',
                'barangayId',
                'address',
              ].map((key) => [key, payload[key]]),
            ),
            ...(id ? { excludeId: id } : {}),
          },
        });
      } catch (error) {
        if (customerOffline.unreachable(error)) return this.saveOffline(input, payload, id);
        throw error;
      }
      if (result.exists) {
        const accepted = await confirmAction(
          'Possible duplicate customer',
          'A record has the same full name, mobile number, barangay and purok. Verify this is a separate customer or water connection before continuing.',
          'Reviewed ? save separate record',
        );
        if (!accepted)
          throw new Error(
            'Save cancelled. Review the existing customer before adding another record.',
          );
        payload.duplicateReviewed = true;
      }
    }
    try {
      return await AdminAPI.request('/customers' + (id ? '/' + encodeURIComponent(id) : ''), {
        method: id ? 'PUT' : 'POST',
        body: payload,
      });
    } catch (error) {
      if (customerOffline.unreachable(error)) return this.saveOffline(input, payload, id);
      throw error;
    }
  },
  // Queue a new or edited customer. Passwords are never kept on this computer, so a
  // consumer app login cannot be created offline; set it up online afterwards.
  async saveOffline(input, payload, id) {
    const saved = id ? await PWSSOffline.get('customers', String(id)) : null;
    delete payload.password;
    if (!saved?.userId) delete payload.username;
    const localId = id && String(id).startsWith('local-') ? String(id) : null;
    const queue = await PWSSOffline.getAll('queue');
    let opId;
    if (!id || localId) {
      // A customer added offline and edited again before syncing stays one new record.
      const queued = localId && queue.find((op) => op.type === 'customer-create' && op.localId === localId);
      if (queued) {
        await PWSSOffline.put('queue', { ...queued, payload, recordedAt: new Date().toISOString() });
        opId = queued.id;
      } else {
        const op = await PWSSOffline.enqueue('customer-create', payload);
        opId = op.id;
        await PWSSOffline.put('queue', { ...op, localId: 'local-' + op.id });
      }
    } else {
      // Several offline edits of one customer stay one update, based on the revision
      // the server knows, so they are not refused as conflicting with each other.
      const queued = queue.find((op) => op.type === 'customer-update' && String(op.payload.id) === String(id));
      const body = { ...payload, id: String(id), revision: queued ? queued.payload.revision : saved?.revision };
      if (queued) await PWSSOffline.put('queue', { ...queued, payload: body, recordedAt: new Date().toISOString() });
      else await PWSSOffline.enqueue('customer-update', body);
    }
    await PWSSOffline.countQueue();
    const name = [input.firstName, input.middleName, input.lastName, input.extensionName].filter(Boolean).join(' ');
    const record = {
      ...(saved || {}),
      ...input,
      ...payload,
      id: id ? String(id) : 'local-' + opId,
      name,
      reading: Number(saved?.reading ?? input.reading ?? 0) || 0,
      barangay: this.barangays.find((area) => String(area.id) === payload.barangayId)?.name || input.barangay,
      account: saved?.account || 'Assigned when synced',
      submitterNumber: saved?.submitterNumber || 'Assigned when synced',
      applicationNumber: saved?.applicationNumber || 'Assigned when synced',
      pendingSync: true,
    };
    await PWSSOffline.put('customers', record);
    return { ...record, offline: true };
  },
  changeStatus(customer, status, reason) {
    return AdminAPI.request('/customers/' + encodeURIComponent(customer.id) + '/status', {
      method: 'PATCH',
      body: { status, reason, revision: customer.revision },
    });
  },
};
