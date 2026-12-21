import test from 'node:test';
import assert from 'node:assert/strict';

// Standalone tests never load .env or connect to a real database.
process.env.DB_HOST ||= '127.0.0.1';
process.env.DB_NAME ||= 'water_system_test';
process.env.DB_USER ||= 'test';

const { createSyncService, OFFLINE_DAYS } = await import('../src/services/sync.service.js');
const { AppError } = await import('../src/utils/app-error.js');

const NOW = Date.parse('2026-12-20T08:00:00Z');
const op = (id, extra = {}) => ({
  id: 'op-' + id.padEnd(16, 'x'),
  type: 'payment',
  recordedAt: new Date(NOW - 3600000).toISOString(),
  payload: { billId: '1' },
  ...extra,
});

// In-memory sync_operations table.
function fakeDb() {
  const rows = new Map();
  return {
    rows,
    async execute(sql, params) {
      if (sql.startsWith('SELECT actor_id')) {
        const row = rows.get(params[0]);
        return [[row ? { ...row } : undefined].filter(Boolean)];
      }
      if (sql.startsWith('INSERT INTO sync_operations')) {
        const [id, deviceId, actorId, type, status, message, result, recordedAt] = params;
        if (rows.has(id)) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
        rows.set(id, { actorId, type, status, message, result, deviceId, recordedAt });
        return [{}];
      }
      throw new Error('unexpected SQL ' + sql);
    },
  };
}

test('batch input is validated', async () => {
  const service = createSyncService({ db: fakeDb(), now: () => NOW });
  for (const body of [null, {}, { deviceId: 'short', operations: [] }, { deviceId: 'device-123', operations: 'x' },
    { deviceId: 'device-123', operations: Array(51).fill(op('a')) }])
    await assert.rejects(service.process('1', body), { statusCode: 400 });
  assert.deepEqual((await service.process('1', { deviceId: 'device-123', operations: [] })).results, []);
});

test('each record is applied once; a resend returns the first result', async () => {
  const db = fakeDb();
  let calls = 0;
  const handlers = { payment: async (payload, context) => {
    calls++;
    assert.equal(context.actorId, '1');
    assert.equal(context.recordedAt.toISOString(), new Date(NOW - 3600000).toISOString());
    return { receipt: 'OR-1' };
  } };
  const service = createSyncService({ db, handlers, now: () => NOW });
  const first = await service.process('1', { deviceId: 'device-123', operations: [op('a')] });
  assert.equal(first.results[0].status, 'Applied');
  assert.deepEqual(first.results[0].result, { receipt: 'OR-1' });
  const again = await service.process('1', { deviceId: 'device-123', operations: [op('a')] });
  assert.equal(again.results[0].status, 'Applied');
  assert.equal(again.results[0].duplicate, true);
  assert.deepEqual(again.results[0].result, { receipt: 'OR-1' });
  assert.equal(calls, 1);
  // Another admin cannot claim the same record.
  const other = await service.process('2', { deviceId: 'device-123', operations: [op('a')] });
  assert.equal(other.results[0].status, 'Rejected');
});

test('conflicts go to review, bad data is rejected, server trouble is retried later', async () => {
  const db = fakeDb();
  const handlers = {
    payment: async (payload) => {
      if (payload.kind === 'conflict') throw new AppError('This bill is already fully paid.', 409);
      if (payload.kind === 'bad') throw new AppError('Enter a valid amount.', 400);
      throw new Error('database down');
    },
  };
  const service = createSyncService({ db, handlers, now: () => NOW });
  const { results } = await service.process('1', { deviceId: 'device-123', operations: [
    op('c', { payload: { kind: 'conflict' } }),
    op('b', { payload: { kind: 'bad' } }),
    op('d', { payload: { kind: 'down' } }),
  ] });
  assert.deepEqual(results.map((r) => r.status), ['Review', 'Rejected', 'Retry']);
  assert.equal(results[0].message, 'This bill is already fully paid.');
  // Retry is not stored, so the next sync runs the record again.
  assert.equal(db.rows.has(op('d').id), false);
  assert.equal(db.rows.get(op('c').id).status, 'Review');
});

test('unknown kinds, bad ids and records outside the offline window are rejected', async () => {
  const service = createSyncService({ db: fakeDb(), handlers: { payment: async () => ({}) }, now: () => NOW });
  const old = new Date(NOW - (OFFLINE_DAYS + 1) * 86400000).toISOString();
  const future = new Date(NOW + 3600000).toISOString();
  const { results } = await service.process('1', { deviceId: 'device-123', operations: [
    op('u', { type: 'meter-reading' }),
    { id: 'bad id', type: 'payment', recordedAt: new Date(NOW).toISOString(), payload: {} },
    op('o', { recordedAt: old }),
    op('f', { recordedAt: future }),
    op('p', { payload: [] }),
    op('w', { recordedAt: new Date(NOW - (OFFLINE_DAYS * 24 - 1) * 3600000).toISOString() }),
  ] });
  assert.deepEqual(results.map((r) => r.status), ['Rejected', 'Rejected', 'Rejected', 'Rejected', 'Rejected', 'Applied']);
});

test('snapshot returns string ids and the offline window', async () => {
  const db = {
    async query(sql) {
      if (sql.includes('FROM barangays')) return [[{ id: 3, name: 'Agol' }]];
      throw new Error('unexpected');
    },
  };
  const bills = async () => [{ id: 9, customerId: 7, balance: '150.00' }];
  const meter = async () => [{ setupId: '4', setup: { id: '4' }, customers: [], entries: [] }];
  const customers = async () => [{ id: '7', barangayId: '3', name: 'Maria Santos', revision: 'r' }];
  const snapshot = await createSyncService({ db, bills, meter, customers, now: () => NOW }).snapshot();
  assert.equal(snapshot.meter[0].setupId, '4');
  assert.equal(snapshot.offlineDays, OFFLINE_DAYS);
  assert.equal(snapshot.generatedAt, new Date(NOW).toISOString());
  assert.deepEqual([snapshot.barangays[0].id, snapshot.customers[0].id, snapshot.customers[0].barangayId,
    snapshot.bills[0].id, snapshot.bills[0].customerId], ['3', '7', '3', '9', '7']);
});
