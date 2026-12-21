const paymentForm = document.getElementById('paymentForm');
const cashierPager = createPagination('cashierPagination', renderCashierRegistry);
let cashierBills = [],
  selectedBill = null,
  cashierVersion = 0,
  paying = false,
  requestKey = null;
let cashierTimer;
let openingVersion = 0;
const cashierCustomer = new URLSearchParams(location.search).get('customer') || '';

// ---------- Offline ----------
// Without internet the page lists unpaid bills from the copy saved on this computer
// (js/shared/offline.js), and payments are queued with their final receipt number.
const offlineAvailable = () => typeof PWSSOffline !== 'undefined' && PWSSOffline.enabled();
const workingOffline = () => offlineAvailable() && (AdminAuth.offline || !PWSSOffline.isOnline());
const unreachable = (error) => offlineAvailable() && !error?.status;
async function offlineNote(show) {
  if (!show) return AdminUI.message('');
  const meta = await PWSSOffline.get('meta', 'snapshot').catch(() => null);
  const saved = meta?.at
    ? new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' }).format(new Date(meta.at))
    : 'your last online sign-in';
  AdminUI.message('Offline: showing unpaid bills saved on ' + saved +
    '. Payments you record now are sent to the server when the internet is back.');
}
// Official receipt number made on this computer, in the server's format and dated
// in Philippine time; the server keeps it, so the printed receipt stays valid.
function offlineReceiptNumber() {
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10).replaceAll('-', '');
  const random = [...crypto.getRandomValues(new Uint8Array(10))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  return 'OR-' + day + '-' + random;
}
const cents = (value) => Math.round(Number(value) * 100);
const fromCents = (value) => (value / 100).toFixed(2);

function fillCashierDetails(id, rows) {
  const container = document.getElementById(id);
  container.replaceChildren();
  for (const [label, value] of rows) {
    const group = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label;
    const text = document.createElement('dd');
    text.textContent = value;
    group.append(term, text);
    container.appendChild(group);
  }
}
function drawCashierRows(body) {
  body.replaceChildren();
  for (const bill of cashierBills) {
    const row = body.insertRow();
    // Account as a tag, short barangay name, billing month as "Oct 2026".
    const accountCell = AdminUI.cell(row, '', 'Submitter / account no.');
    const accountTag = document.createElement('span');
    accountTag.className = 'payment-receipt-tag';
    accountTag.textContent = bill.submitterNumber || bill.account;
    accountCell.appendChild(accountTag);
    AdminUI.cell(row, bill.name, 'Full name').className = 'cashier-name';
    AdminUI.cell(row, globalThis.barangayLabel?.(bill.barangay) ?? bill.barangay, 'Barangay');
    AdminUI.cell(row, /^\d{4}-\d{2}$/.test(String(bill.cycle))
      ? new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' })
        .format(new Date(bill.cycle + '-01T00:00:00Z'))
      : bill.cycle, 'Billing month');
    const actions = AdminUI.cell(row, '', 'Action');
    AdminUI.button(actions, 'Process payment', () => openCashierBill(bill.id));
  }
  AdminUI.empty(body, 5, 'No unpaid bills match your search.');
}
async function renderOfflineRegistry(version, body) {
  const search = document.getElementById('cashierSearch').value.trim().toLowerCase();
  const barangayId = document.getElementById('cashierBarangay').value;
  const rows = (await PWSSOffline.getAll('bills'))
    .filter((bill) => cents(bill.balance) > 0)
    .filter((bill) => !barangayId || String(bill.barangayId) === barangayId)
    .filter((bill) => !cashierCustomer || String(bill.customerId) === cashierCustomer)
    .filter((bill) => !search || [bill.name, bill.account, bill.billNumber, bill.submitterNumber]
      .some((value) => String(value || '').toLowerCase().includes(search)))
    .sort((a, b) => String(b.generatedOn).localeCompare(String(a.generatedOn)) || Number(b.id) - Number(a.id));
  if (version !== cashierVersion) return;
  cashierPager.update(rows.length);
  const start = (cashierPager.page - 1) * cashierPager.size;
  cashierBills = rows.slice(start, start + cashierPager.size);
  drawCashierRows(body);
  await offlineNote(true);
}
async function renderCashierRegistry() {
  const version = ++cashierVersion;
  const body = document.getElementById('cashierRows');
  if (!body.children.length) AdminUI.loading(body, 5, 'Loading unpaid bills...');
  if (workingOffline()) return renderOfflineRegistry(version, body);
  try {
    const query = new URLSearchParams({
      page: cashierPager.page,
      limit: 10,
      status: 'outstanding',
      search: document.getElementById('cashierSearch').value.trim(),
      barangayId: document.getElementById('cashierBarangay').value,
      customerId: cashierCustomer,
    });
    const data = await AdminAPI.request('/bills?' + query);
    if (version !== cashierVersion) return;
    cashierBills = data.bills;
    cashierPager.page = data.pagination.page;
    cashierPager.update(data.pagination.total);
    drawCashierRows(body);
    if (offlineAvailable()) await offlineNote(false);
  } catch (error) {
    if (version !== cashierVersion) return;
    if (unreachable(error)) return renderOfflineRegistry(version, body);
    body.replaceChildren();
    AdminUI.empty(body, 5, error.message);
    cashierPager.update(0);
  }
}
async function findBill(id) {
  if (!workingOffline()) {
    try {
      const data = await AdminAPI.request('/bills?' + new URLSearchParams({ billId: id, status: 'outstanding' }));
      return data.bills[0];
    } catch (error) {
      if (!unreachable(error)) throw error;
    }
  }
  const bill = await PWSSOffline.get('bills', String(id));
  return bill && cents(bill.balance) > 0 ? bill : null;
}
async function openCashierBill(id) {
  if (paying) return;
  const version = ++openingVersion;
  try {
    const bill = await findBill(id);
    if (version !== openingVersion || paying) return;
    if (!bill)
      return showNotice('Bill no longer unpaid', 'Reload the list to see the latest bills.');
    selectedBill = bill;
    requestKey = null;
    paymentForm.reset();
    const select = document.getElementById('paymentBill');
    select.replaceChildren(new Option(bill.cycle, bill.id));
    select.value = bill.id;
    paymentForm.elements.amount.value = bill.balance;
    fillCashierDetails('cashierContext', [
      ['Submitter / account no.', bill.submitterNumber || bill.account],
      ['Customer name', bill.name],
      ['Billing month', bill.cycle],
      ['Due date', bill.due],
    ]);
    fillCashierDetails('cashierReadings', [
      ['Previous reading', bill.previous + ' m3'],
      ['Current reading', bill.current + ' m3'],
      ['Consumption', bill.consumption + ' m3'],
    ]);
    fillCashierDetails('cashierCharges', [
      ['Water charge', WaterStore.money(Number(bill.water))],
      ['Connection / reconnection', WaterStore.money(Number(bill.connection))],
      ['Late fee', WaterStore.money(Number(bill.late))],
      ['Other charges', WaterStore.money(Number(bill.other))],
      ['Bill total', WaterStore.money(Number(bill.total))],
      ['Previously paid', WaterStore.money(Number(bill.total) - Number(bill.balance))],
    ]);
    document.getElementById('cashierAmountDue').textContent = WaterStore.money(
      Number(bill.balance),
    );
    document.getElementById('cashierRegistry').hidden = true;
    document.getElementById('cashierSettlement').hidden = false;
    updateCashierValidation();
    paymentForm.elements.amount.focus();
  } catch (error) {
    await showNotice('Payment unavailable', error.message);
  }
}
function updateCashierValidation() {
  const amount = paymentForm.elements.amount.value.trim();
  const balance = Number(selectedBill?.balance || 0);
  const valid = Validation.money(amount) && Number(amount) > 0 && Number(amount) <= balance;
  const message = document.getElementById('cashierValidation');
  message.textContent = !valid
    ? 'Enter a valid amount'
    : Number(amount) === balance
      ? 'Exact amount verified'
      : 'Partial payment';
  message.parentElement.classList.toggle('is-valid', valid);
  document.getElementById('recordPaymentButton').disabled = paying || !valid;
  const bank = paymentForm.elements.method.value === 'Bank transfer';
  paymentForm.elements.reference.required = bank;
}
function showCashierRegistry() {
  if (paying) return;
  openingVersion++;
  document.getElementById('cashierSettlement').hidden = true;
  document.getElementById('cashierRegistry').hidden = false;
  selectedBill = null;
  requestKey = null;
  renderCashierRegistry();
}
document.getElementById('backToCashier').addEventListener('click', showCashierRegistry);
for (const event of ['input', 'change'])
  paymentForm.addEventListener(event, () => {
    requestKey = null;
    updateCashierValidation();
  });
for (const id of ['cashierSearch', 'cashierBarangay'])
  document.getElementById(id).addEventListener(id === 'cashierSearch' ? 'input' : 'change', () => {
    cashierPager.page = 1;
    cashierVersion++;
    clearTimeout(cashierTimer);
    cashierTimer = setTimeout(renderCashierRegistry, id === 'cashierSearch' ? 250 : 0);
  });

// Queue the payment for the server and lower the saved balance so it is not collected twice.
async function savePaymentOffline(body, bill, preview) {
  const receipt = offlineReceiptNumber();
  await PWSSOffline.enqueue('payment', {
    billId: bill.id,
    amount: body.amount,
    expectedBalance: body.expectedBalance,
    method: body.method,
    reference: body.reference,
    remarks: body.remarks,
    receipt,
  }, { id: body.requestKey });
  const left = cents(bill.balance) - cents(body.amount);
  await PWSSOffline.put('bills', { ...bill, balance: fromCents(Math.max(0, left)) });
  return {
    payment: {
      ...preview,
      receipt,
      createdAt: new Date().toISOString(),
      collectedBy: AdminAuth.user?.fullName || AdminAuth.user?.username || '',
    },
    customer: bill,
    office: { name: 'PIO DURAN WATER SUPPLY SYSTEM' },
  };
}
paymentForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (paying || !selectedBill) return;
  updateCashierValidation();
  if (document.getElementById('recordPaymentButton').disabled || !paymentForm.checkValidity())
    return paymentForm.reportValidity();
  const bill = selectedBill;
  // Doubles as the offline record id, so a payment is saved once even if it is sent twice.
  requestKey ||= crypto.randomUUID();
  const body = {
    billId: bill.id,
    amount: paymentForm.elements.amount.value.trim(),
    expectedBalance: bill.balance,
    method: paymentForm.elements.method.value,
    reference: paymentForm.elements.reference.value.trim(),
    remarks: paymentForm.elements.remarks.value.trim(),
    requestKey,
  };
  const numericBill = {
    ...bill,
    ...Object.fromEntries(
      [
        'previous',
        'current',
        'consumption',
        'ratePerCubic',
        'water',
        'connection',
        'late',
        'other',
        'total',
      ].map((key) => [key, Number(bill[key])]),
    ),
  };
  const amount = Number(body.amount),
    before = Number(bill.balance);
  const preview = {
    receipt: workingOffline() ? 'Assigned on save (offline)' : 'Assigned on save',
    amount,
    method: body.method,
    reference: body.reference,
    remarks: body.remarks,
    date: WaterStore.today(),
    balanceBefore: before,
    balanceAfter: Math.round((before - amount) * 100) / 100,
    allocations: [
      {
        ...numericBill,
        billId: bill.id,
        amount,
        balanceAfter: Math.round((before - amount) * 100) / 100,
      },
    ],
  };
  paying = true;
  paymentForm.inert = true;
  try {
    const saved = await reviewPaymentReceipt(
      preview,
      bill,
      numericBill,
      { name: 'PIO DURAN WATER SUPPLY SYSTEM' },
      async () => {
        if (workingOffline()) return savePaymentOffline(body, bill, preview);
        try {
          return PaymentAPI.receiptData(await AdminAPI.request('/payments', { method: 'POST', body }));
        } catch (error) {
          // Connection lost while saving: queue it. The same id means the server
          // keeps only one copy if the first attempt did arrive.
          if (unreachable(error)) return savePaymentOffline(body, bill, preview);
          throw error;
        }
      },
    );
    if (saved) {
      paying = false;
      showCashierRegistry();
    }
  } finally {
    paying = false;
    paymentForm.inert = false;
    updateCashierValidation();
  }
});

async function loadBarangayFilter() {
  let areas = [];
  try {
    areas = workingOffline() ? await PWSSOffline.getAll('barangays') : await AdminAPI.request('/barangays');
  } catch (error) {
    if (!unreachable(error)) return AdminUI.message(error.message);
    areas = await PWSSOffline.getAll('barangays');
  }
  for (const area of areas)
    document.getElementById('cashierBarangay').add(new Option(globalThis.barangayLabel?.(area.name) ?? area.name, String(area.id)));
}
AdminAuth.ready.then(async (user) => {
  if (!user) return;
  await loadBarangayFilter();
  await renderCashierRegistry();
});
// Refresh the list after queued payments reach the server or the connection changes.
if (typeof window !== 'undefined') for (const name of ['pwss:offline-synced', 'pwss:connection'])
  window.addEventListener(name, () => {
    if (!paying && !document.getElementById('cashierRegistry').hidden) renderCashierRegistry();
  });
