import test from 'node:test';
import assert from 'node:assert/strict';

// Standalone tests never load .env or connect to a real database.
process.env.DB_HOST ||= '127.0.0.1';
process.env.DB_NAME ||= 'water_system_test';
process.env.DB_USER ||= 'test';

const { createPaymentService } = await import('../src/services/payment.service.js');
const { today } = await import('../src/validators/customer.validator.js');

const TODAY = today();
const day = (offset) => new Date(Date.parse(TODAY + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10);
// Paid at 10:00 Philippine time (02:00 UTC) on the given day.
const paidAt = (date) => new Date(date + 'T02:00:00Z');
const receiptFor = (date) => 'OR-' + date.replaceAll('-', '') + '-' + 'A1'.repeat(10);

function fixture({ bill = {}, events = [], paid = '0.00', existing = null } = {}) {
  const calls = [];
  const state = {
    bill: { id: '5', total: '1000.00', late: '0.00', due: day(-20), generatedOn: day(-40), ...bill },
    events: [...events],
    payments: paid === '0.00' ? [] : [{ amount: paid, day: day(-30) }],
  };
  const connection = {
    async beginTransaction() { calls.push('begin'); },
    async commit() { calls.push('commit'); },
    async rollback() { calls.push('rollback'); },
    release() {},
  };
  const model = {
    lockBillForOffline: async () => state.bill,
    findRequest: async () => existing,
    lateEventsAfter: async (id, after) => state.events.filter((event) => event.day > after),
    paidForBill: async () => paid,
    removeLateEventsAfter: async (id, after) => {
      calls.push('remove-after:' + after);
      state.events = state.events.filter((event) => event.day <= after);
    },
    paymentsForBill: async () => state.payments,
    addLateEvents: async (id, list) => { calls.push('add-events:' + list.length); },
    setBillLateFee: async (id, plan) => { calls.push('set:' + plan.total + '/' + plan.late); },
    insertOfflinePayment: async (details, actorId, offline) => {
      calls.push({ insert: { amount: details.amount, ...offline } });
      state.payments.push({ amount: details.amount, day: offline.paidAt.slice(0, 10) });
      return '99';
    },
    getReceipt: async (id) => ({
      office: {}, row: { id, billId: '5', customerId: '7', receipt: receiptFor(day(-10)), amount: '1000.00',
        balanceBefore: '1000.00', name: 'Maria', account: 'PD-1' },
    }),
  };
  const fees = { accrueBill: async () => ({ day: TODAY }) };
  const service = createPaymentService({ database: { getConnection: async () => connection }, model, fees });
  return { service, calls, state };
}

const payload = (date, extra = {}) => ({ billId: '5', amount: '1000.00', method: 'Cash', receipt: receiptFor(date), ...extra });
const context = (date) => ({ actorId: '1', recordedAt: paidAt(date), opId: 'op-' + 'b'.repeat(32) });

test('an offline payment keeps its printed receipt and the day it was received', async () => {
  const paidDay = day(-25);
  const { service, calls } = fixture();
  await service.saveOffline(payload(paidDay), context(paidDay));
  const insert = calls.find((call) => call.insert).insert;
  assert.equal(insert.receipt, receiptFor(paidDay));
  assert.equal(insert.paidAt, paidDay + ' 02:00:00');
  assert.equal(insert.totalAtPaid, '1000.00');
  assert.ok(calls.includes('commit'));
});

test('late fees charged after the payment day are removed and recalculated with it', async () => {
  // Due 20 days ago; fees were charged 19 and 12 days ago because the payment
  // made 25 days ago (before the due date) had not synced yet.
  const paidDay = day(-25);
  const { service, calls } = fixture({
    bill: { total: '1210.00', late: '210.00' },
    events: [{ day: day(-19), amount: '100.00' }, { day: day(-12), amount: '110.00' }],
  });
  await service.saveOffline(payload(paidDay), context(paidDay));
  const insert = calls.find((call) => call.insert).insert;
  assert.equal(insert.totalAtPaid, '1000.00');
  assert.equal(insert.lateAtPaid, '0.00');
  assert.ok(calls.includes('remove-after:' + paidDay));
  // Fully paid on time, so no fee is charged again.
  assert.ok(calls.includes('add-events:0'));
  assert.ok(calls.includes('set:1000.00/0.00'));
});

test('a partial offline payment keeps fees only on the unpaid part', async () => {
  const paidDay = day(-25);
  const { service, calls } = fixture({
    bill: { total: '1210.00', late: '210.00' },
    events: [{ day: day(-19), amount: '100.00' }, { day: day(-12), amount: '110.00' }],
  });
  await service.saveOffline(payload(paidDay, { amount: '600.00' }), context(paidDay));
  // 400 left after the payment. Periods start 19, 12 and 5 days ago:
  // 10% of 400 = 40.00, of 440 = 44.00, of 484 = 48.40, so 132.40 in fees.
  assert.ok(calls.includes('add-events:3'));
  assert.ok(calls.includes('set:1132.40/132.40'));
});

test('offline payments that no longer fit go to review instead of being saved', async () => {
  const paidDay = day(-5);
  const paidOff = fixture({ paid: '1000.00' });
  await assert.rejects(paidOff.service.saveOffline(payload(paidDay), context(paidDay)), { statusCode: 409 });
  const tooMuch = fixture({ paid: '400.00' });
  await assert.rejects(tooMuch.service.saveOffline(payload(paidDay), context(paidDay)), (error) =>
    error.statusCode === 409 && /more than the balance/.test(error.message));
  assert.ok(tooMuch.calls.includes('rollback'));
});

test('bad receipts, dates before the bill and resends are handled', async () => {
  const paidDay = day(-5);
  const { service } = fixture();
  await assert.rejects(service.saveOffline(payload(paidDay, { receipt: 'OR-1' }), context(paidDay)), { statusCode: 400 });
  await assert.rejects(service.saveOffline(payload(day(-4)), context(paidDay)), { statusCode: 400 });
  const early = fixture({ bill: { generatedOn: day(-1) } });
  await assert.rejects(early.service.saveOffline(payload(paidDay), context(paidDay)), { statusCode: 400 });
  // Already saved by an earlier sync: return the receipt, insert nothing.
  const resent = fixture({ existing: { id: '99' } });
  const saved = await resent.service.saveOffline(payload(paidDay), context(paidDay));
  assert.equal(saved.payment.id, '99');
  assert.ok(!resent.calls.some((call) => call.insert));
});
