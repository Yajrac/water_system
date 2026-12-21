import { pool } from '../database/pool.js';
import * as paymentModel from '../models/payment.model.js';
import { AppError } from '../utils/app-error.js';
import { scaled } from '../utils/decimal.js';
import { today, customerId } from '../validators/customer.validator.js';
import { validatePayment, validatePaymentQuery } from '../validators/payment.validator.js';
import { automaticLateFees, automaticLateFeePlan } from './automatic-late-fee.service.js';

function money(value) {
  return (value / 100n).toString() + '.' + (value % 100n).toString().padStart(2, '0');
}
function receiptView(result) {
  if (!result) throw new AppError('Payment receipt not found.', 404);
  const { row, office } = result;
  const bill = Object.fromEntries(
    [
      'cycle',
      'due',
      'previous',
      'current',
      'consumption',
      'ratePerCubic',
      'water',
      'connection',
      'late',
      'other',
      'total',
      'billNumber',
    ].map((key) => [key, row[key]]),
  );
  const balanceBefore = String(row.balanceBefore),
    balanceAfter = money(scaled(balanceBefore, 2) - scaled(row.amount, 2));
  return {
    office,
    bill: { ...bill, id: String(row.billId) },
    customer: {
      id: String(row.customerId),
      name: row.name,
      account: row.account,
      submitterNumber: row.submitterNumber,
      address: row.address,
      street: row.street || '',
      barangay: row.barangay,
    },
    payment: {
      id: String(row.id),
      billId: String(row.billId),
      customerId: String(row.customerId),
      receipt: row.receipt,
      amount: row.amount,
      method: row.method,
      reference: row.reference,
      remarks: row.remarks,
      date: row.date,
      createdAt: row.createdAt,
      collectedBy: row.collectedBy,
      balanceBefore,
      balanceAfter,
      allocations: [{ ...bill, billId: String(row.billId), amount: row.amount, balanceAfter }],
    },
  };
}

export function createPaymentService({ database = pool, model = paymentModel, fees = automaticLateFees } = {}) {
  return {
    list: (query) => model.listPayments(validatePaymentQuery(query)),
    async receipt(id) {
      customerId(id);
      return receiptView(await model.getReceipt(id));
    },
    async save(body, actorId) {
      const details = validatePayment(body);
      // Commit due fees independently so a stale payment review cannot roll
      // them back. Recheck the Philippine day after acquiring the bill lock.
      const synced = await fees.accrueBill(details.billId);
      const connection = await database.getConnection();
      try {
        await connection.beginTransaction();
        const bill = await model.lockBill(details.billId, connection);
        if (!bill) throw new AppError('Bill not found.', 404);
        if (synced.day !== today()) throw new AppError('The calendar date changed. Reload the bill before paying.', 409);
        const previous = await model.findRequest(details.requestKey, connection);
        let id;
        if (previous) {
          if (
            String(previous.billId) !== details.billId ||
            String(previous.actorId) !== String(actorId) ||
            previous.amount !== details.amount ||
            previous.method !== details.method ||
            previous.reference !== details.reference ||
            previous.remarks !== details.remarks
          )
            throw new AppError('This request key belongs to a different payment.', 409);
          id = previous.id;
        } else {
          const balance =
            scaled(bill.total, 2) - scaled(await model.paidForBill(details.billId, connection), 2);
          if (bill.generatedOn > today())
            throw new AppError('Payment cannot precede bill generation.', 409);
          if (balance <= 0n) throw new AppError('This bill is already fully paid.', 409);
          if (balance !== scaled(details.expectedBalance, 2))
            throw new AppError('The balance changed. Reload and review the payment.', 409);
          if (scaled(details.amount, 2) > balance)
            throw new AppError('Payment cannot exceed the remaining balance.', 400);
          id = await model.insertPayment(details, actorId, connection);
        }
        const receipt = receiptView(await model.getReceipt(id, connection));
        await connection.commit();
        return receipt;
      } catch (error) {
        await connection.rollback();
        if (['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.code))
          throw new AppError(
            'Payment data changed. Retry the same review or reload the bill.',
            409,
          );
        throw error;
      } finally {
        connection.release();
      }
    },

    // A payment the admin recorded offline, sent by the sync queue. It is dated when it
    // was received, keeps the receipt number already printed for the customer, and
    // automatic late fees assessed after that day are recalculated with it included.
    async saveOffline(payload, { actorId, recordedAt, opId }) {
      if (!payload || typeof payload !== 'object') throw new AppError('Invalid offline payment.', 400);
      const details = validatePayment({
        billId: payload.billId,
        amount: payload.amount,
        expectedBalance: payload.expectedBalance ?? payload.amount,
        method: payload.method,
        reference: payload.reference ?? '',
        remarks: payload.remarks ?? '',
        requestKey: opId,
      });
      const paidDay = philippineDay(recordedAt);
      const receipt = String(payload.receipt || '');
      if (!new RegExp('^OR-' + paidDay.replaceAll('-', '') + '-[0-9A-F]{20}$').test(receipt))
        throw new AppError('Invalid offline receipt number.', 400);
      if (paidDay > today()) throw new AppError('The offline payment date is in the future.', 400);
      await fees.accrueBill(details.billId);
      const connection = await database.getConnection();
      try {
        await connection.beginTransaction();
        const bill = await model.lockBillForOffline(details.billId, connection);
        if (!bill) throw new AppError('Bill not found.', 404);
        const previous = await model.findRequest(details.requestKey, connection);
        let id = previous?.id;
        if (!id) {
          if (bill.generatedOn > paidDay) throw new AppError('Payment cannot precede bill generation.', 400);
          const later = await model.lateEventsAfter(details.billId, paidDay, connection);
          const removed = later.reduce((sum, event) => sum + scaled(event.amount, 2), 0n);
          const totalAtPaid = scaled(bill.total, 2) - removed;
          const lateAtPaid = scaled(bill.late, 2) - removed;
          const balance = totalAtPaid - scaled(await model.paidForBill(details.billId, connection), 2);
          if (balance <= 0n)
            throw new AppError('This bill was already fully paid when this offline payment was synced.', 409);
          if (scaled(details.amount, 2) > balance)
            throw new AppError('This offline payment is more than the balance on ' + paidDay +
              ' (PHP ' + money(balance) + ').', 409);
          id = await model.insertOfflinePayment(details, actorId, {
            receipt,
            paidAt: recordedAt.toISOString().slice(0, 19).replace('T', ' '),
            totalAtPaid: money(totalAtPaid),
            lateAtPaid: money(lateAtPaid),
          }, connection);
          if (later.length) {
            // Undo fees charged after the payment day, then assess them again from that
            // day with the payment counted.
            await model.removeLateEventsAfter(details.billId, paidDay, connection);
            const plan = automaticLateFeePlan(
              { total: money(totalAtPaid), late: money(lateAtPaid), due: bill.due, next: later[0].day },
              await model.paymentsForBill(details.billId, connection),
              today(),
            );
            await model.addLateEvents(details.billId, plan.events, connection);
            await model.setBillLateFee(details.billId, plan, connection);
          }
        }
        const saved = receiptView(await model.getReceipt(id, connection));
        await connection.commit();
        return saved;
      } catch (error) {
        await connection.rollback();
        if (error.code === 'ER_DUP_ENTRY')
          throw new AppError('This offline receipt number is already used. Review the payment.', 409);
        if (['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.code))
          throw new AppError('Payment data is busy. The sync will try again.', 503);
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}
// Calendar day in the Philippines (UTC+8) for a moment in time.
function philippineDay(date) {
  return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}
export const paymentService = createPaymentService();
