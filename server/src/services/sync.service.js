import { pool } from '../database/pool.js';
import { AppError } from '../utils/app-error.js';
import { listBills } from '../models/bill.model.js';
import { paymentService } from './payment.service.js';
import { meterEntryService } from './meter-entry.service.js';
import { listBillingSetups } from '../models/billing-setup.model.js';
import { today } from '../validators/customer.validator.js';
import { listAllCustomerRows } from '../models/customer.model.js';
import { customerView } from './customer-mapper.js';
import { saveCustomer } from './customer.service.js';

// Offline recording for admins. The website keeps a copy of the records it needs
// (snapshot) and queues what the admin saves while offline; once online it sends
// the queue here. Each operation runs on its own, and its result is stored under
// the client's operation id, so a resend returns the first result instead of
// applying the record twice.

export const OFFLINE_DAYS = 5;
const OP_ID = /^[A-Za-z0-9_-]{16,64}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_BATCH = 50;

function recordedAtOf(value, now) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  // Accept records from the offline window, with a few minutes of clock drift.
  if (!Number.isFinite(time) || time > now + 5 * 60000 || time < now - (OFFLINE_DAYS * 24 + 1) * 3600000)
    return null;
  return new Date(time);
}

// Unpaid bills with the same fields the Payment page uses, so it can work offline.
const outstandingBills = async () =>
  (await listBills({ status: 'outstanding', page: 1, limit: 1 }, pool, { all: true })).bills;

// This month's billing setups with their eligible meters and saved readings, so the
// Billing & Meter Reading page can record readings offline.
const meterReadings = async () => {
  const setups = await listBillingSetups(today().slice(0, 7));
  return Promise.all(setups.map(async (setup) => ({ setupId: setup.id, ...(await meterEntryService.list(setup.id)) })));
};
// Calendar month in the Philippines (UTC+8) for a moment in time.
const philippineMonth = (date) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 7);

// Full customer records (with their revision) so customers can be added or edited offline.
const allCustomers = async () => (await listAllCustomerRows()).map(customerView);

export function createSyncService({
  db = pool, handlers = {}, now = () => Date.now(), bills = outstandingBills, meter = meterReadings, customers = allCustomers,
} = {}) {
  async function stored(clientOpId) {
    const [[row]] = await db.execute(
      `SELECT actor_id AS actorId, op_type AS type, status, message, result
      FROM sync_operations WHERE client_op_id = ?`,
      [clientOpId],
    );
    return row || null;
  }

  async function remember(op, actorId, deviceId, recordedAt, outcome) {
    await db.execute(
      `INSERT INTO sync_operations (client_op_id, device_id, actor_id, op_type, status, message, result, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        op.id, deviceId, actorId, op.type, outcome.status, outcome.message || null,
        outcome.result === undefined ? null : JSON.stringify(outcome.result),
        recordedAt.toISOString().slice(0, 19).replace('T', ' '),
      ],
    );
  }

  async function runOne(op, actorId, deviceId) {
    if (!op || typeof op !== 'object' || !OP_ID.test(op.id || ''))
      return { id: String(op?.id || ''), status: 'Rejected', message: 'Invalid offline record.' };
    const previous = await stored(op.id);
    if (previous) {
      if (String(previous.actorId) !== String(actorId) || previous.type !== op.type)
        return { id: op.id, status: 'Rejected', message: 'This offline record belongs to another sync.' };
      return {
        id: op.id, status: previous.status, message: previous.message || undefined,
        result: previous.result ? JSON.parse(previous.result) : undefined, duplicate: true,
      };
    }
    const recordedAt = recordedAtOf(op.recordedAt, now());
    let outcome;
    if (!recordedAt) {
      outcome = { status: 'Rejected', message: 'This offline record is older than ' + OFFLINE_DAYS + ' days or has an invalid time.' };
    } else if (!Object.hasOwn(handlers, op.type)) {
      outcome = { status: 'Rejected', message: 'This kind of offline record is not supported.' };
    } else if (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload)) {
      outcome = { status: 'Rejected', message: 'Invalid offline record.' };
    } else {
      try {
        outcome = { status: 'Applied', result: await handlers[op.type](op.payload, { actorId, recordedAt, opId: op.id }) };
      } catch (error) {
        // A conflict (409) needs a person to decide; bad data (400/404) cannot be applied.
        // Anything else (server or database trouble) is retried on the next sync.
        if (!(error instanceof AppError) || error.statusCode >= 500 || error.statusCode === 429)
          return { id: op.id, status: 'Retry', message: 'The server could not save this record yet.' };
        outcome = { status: error.statusCode === 409 ? 'Review' : 'Rejected', message: error.message };
      }
    }
    try {
      await remember(op, actorId, deviceId, recordedAt || new Date(now()), outcome);
    } catch (error) {
      // Another request stored the same record at the same time: return its result.
      if (error.code === 'ER_DUP_ENTRY') return runOne(op, actorId, deviceId);
      throw error;
    }
    return { id: op.id, ...outcome };
  }

  return {
    async snapshot() {
      const [barangays] = await db.query(
        'SELECT id, name FROM barangays WHERE is_active = 1 ORDER BY name, id',
      );
      const ids = (rows) => rows.map((row) => ({ ...row, id: String(row.id) }));
      return {
        generatedAt: new Date(now()).toISOString(),
        offlineDays: OFFLINE_DAYS,
        barangays: ids(barangays),
        customers: await customers(),
        meter: await meter(),
        bills: (await bills()).map((row) => ({ ...row, id: String(row.id), customerId: String(row.customerId), balance: String(row.balance) })),
      };
    },

    async process(actorId, body) {
      if (!body || typeof body !== 'object' || !DEVICE_ID.test(body.deviceId || ''))
        throw new AppError('Provide a valid device id.', 400);
      if (!Array.isArray(body.operations) || body.operations.length > MAX_BATCH)
        throw new AppError('Send between 0 and ' + MAX_BATCH + ' offline records at a time.', 400);
      const results = [];
      // In order: a later record may depend on an earlier one from the same device.
      for (const op of body.operations) results.push(await runOne(op, actorId, body.deviceId));
      return { results, supported: Object.keys(handlers) };
    },
  };
}

// Kinds of offline records and how each is saved.
export const sync = createSyncService({
  handlers: {
    payment: async (payload, context) => {
      const saved = await paymentService.saveOffline(payload, context);
      return { paymentId: saved.payment.id, receipt: saved.payment.receipt, billId: saved.payment.billId };
    },
    'customer-create': async (payload, context) => {
      const saved = await saveCustomer(payload, context.actorId);
      return { customerId: saved.id, account: saved.account, name: saved.name };
    },
    'customer-update': async (payload, context) => {
      const { id, ...body } = payload;
      const saved = await saveCustomer(body, context.actorId, id);
      return { customerId: saved.id, account: saved.account, name: saved.name };
    },
    'meter-reading': async (payload, context) => {
      const saved = await meterEntryService.save(payload, context.actorId, { month: philippineMonth(context.recordedAt) });
      return { entryId: saved.id, customerId: saved.customerId };
    },
  },
});
