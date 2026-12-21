import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Standalone tests never load .env or connect to a real database.
process.env.DB_HOST ||= '127.0.0.1';
process.env.DB_NAME ||= 'water_system_test';
process.env.DB_USER ||= 'test';

const { createStaffService } = await import('../src/services/staff.service.js');

function fixture({ staff = null, duplicate = false } = {}) {
  const calls = [];
  const row = staff || { id: '8', username: 'juan', fullName: 'Juan Dela Cruz', active: 1, mustChangePassword: 1 };
  const connection = {
    async beginTransaction() { calls.push('begin'); },
    async commit() { calls.push('commit'); },
    async rollback() { calls.push('rollback'); },
    release() {},
    async execute(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('INSERT INTO users')) {
        if (duplicate) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
        return [{ insertId: 8 }];
      }
      if (sql.includes('FROM users WHERE id = ?')) return [[row]];
      return [{}];
    },
  };
  const db = { getConnection: async () => connection, query: async () => [[row]] };
  return { calls, service: createStaffService({ db, hash: async (value) => 'hash:' + value }) };
}
const sqls = (calls) => calls.filter((call) => call.sql).map((call) => call.sql);

test('admins create staff accounts that must choose their own password', async () => {
  const { service, calls } = fixture();
  const created = await service.create({ username: ' juan ', fullName: ' Juan  Dela Cruz ', password: 'Temporary1' }, '1');
  assert.equal(created.fullName, 'Juan Dela Cruz');
  const insert = calls.find((call) => call.sql?.startsWith('INSERT INTO users'));
  assert.match(insert.sql, /'staff', 1, 1\)/);
  assert.deepEqual(insert.params, ['juan', 'Juan Dela Cruz', 'hash:Temporary1']);
  assert.ok(sqls(calls).some((sql) => sql.includes('activity_logs')));
  assert.ok(calls.includes('commit'));
});

test('staff details are validated and usernames stay unique', async () => {
  const { service } = fixture();
  for (const body of [
    { username: 'ju', fullName: 'Juan', password: 'Temporary1' },
    { username: 'juan dela', fullName: 'Juan', password: 'Temporary1' },
    { username: 'juan', fullName: 'J', password: 'Temporary1' },
    { username: 'juan', fullName: '<b>Juan</b>', password: 'Temporary1' },
    { username: 'juan', fullName: 'Juan Dela Cruz', password: 'short' },
  ]) await assert.rejects(service.create(body, '1'), { statusCode: 400 });
  const taken = fixture({ duplicate: true });
  await assert.rejects(taken.service.create({ username: 'juan', fullName: 'Juan Dela Cruz', password: 'Temporary1' }, '1'),
    { statusCode: 409 });
});

test('reset and deactivate sign the staff member out; nothing to change is refused', async () => {
  const reset = fixture();
  await reset.service.update('8', { password: 'NewPass123' }, '1');
  assert.ok(sqls(reset.calls).some((sql) => /must_change_password = 1, auth_version = auth_version \+ 1/.test(sql)));
  const off = fixture();
  await off.service.update('8', { active: false }, '1');
  assert.ok(sqls(off.calls).some((sql) => sql.startsWith('UPDATE users SET is_active = ?, auth_version')));
  const same = fixture();
  await same.service.update('8', { active: true }, '1');
  assert.ok(!sqls(same.calls).some((sql) => sql.startsWith('UPDATE users SET is_active')));
  await assert.rejects(fixture().service.update('8', {}, '1'), { statusCode: 400 });
  await assert.rejects(fixture().service.update('8', { active: 'no' }, '1'), { statusCode: 400 });
});

test('route permissions: staff record, admins manage, offline sync is staff only', async () => {
  const read = (name) => readFile(new URL('../src/routes/' + name, import.meta.url), 'utf8');
  assert.match(await read('payment.routes.js'), /requireRole\('admin', 'staff'\)/);
  assert.match(await read('meter-entry.routes.js'), /requireRole\('admin', 'staff'\)/);
  const customers = await read('customer.routes.js');
  for (const route of ["'/import'", "'/import/preview'", "'/connections'", "'/:id/status'"])
    assert.match(customers, new RegExp(route.replace(/[/:]/g, '\\$&') + ', adminOnly'));
  const bills = await read('bill.routes.js');
  assert.match(bills, /'\/generate', requireRole\('admin'\)/);
  assert.match(await read('billing-setup.routes.js'), /router\.put\('\/', requireRole\('admin'\)/);
  assert.match(await read('sync.routes.js'), /requireRole\('staff'\)/);
  assert.match(await read('staff.routes.js'), /requireRole\('admin'\)/);
  for (const name of ['dashboard.routes.js', 'report.routes.js', 'feedback.routes.js', 'activity.routes.js'])
    assert.doesNotMatch(await read(name), /'staff'/);
});
