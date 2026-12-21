import { pool } from '../database/pool.js';
import { AppError } from '../utils/app-error.js';
import { customerId } from '../validators/customer.validator.js';
import { hashPassword } from '../utils/password.js';

// Staff accounts are made by admins. Staff record payments, meter readings and
// customer details, online or offline. A new account, or a password reset by an
// admin, must choose its own password at the next sign-in.

const USERNAME = /^[A-Za-z0-9._-]{3,40}$/;
const PLAIN = /[<>\u0000-\u001f\u007f]/;

function cleanName(value) {
  if (typeof value !== 'string' || value.trim().length < 2 || value.trim().length > 120 || PLAIN.test(value))
    throw new AppError('Enter the staff member\'s full name (2–120 characters).', 400, { field: 'fullName' });
  return value.trim().replace(/\s+/g, ' ');
}
function cleanPassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128)
    throw new AppError('Password must contain 8–128 characters.', 400, { field: 'password' });
  return value;
}
const view = (row) => ({
  id: String(row.id),
  username: row.username,
  fullName: row.fullName || '',
  active: Number(row.active) === 1,
  mustChangePassword: Number(row.mustChangePassword) === 1,
  lastLogin: row.lastLogin || '',
  createdAt: row.createdAt || '',
});

export function createStaffService({ db = pool, hash = hashPassword } = {}) {
  async function find(id, connection = db, lock = false) {
    const [[row]] = await connection.execute(
      `SELECT id, username, full_name AS fullName, is_active AS active,
        must_change_password AS mustChangePassword,
        DATE_FORMAT(CONVERT_TZ(last_login_at, '+00:00', '+08:00'), '%Y-%m-%d %H:%i') AS lastLogin,
        DATE_FORMAT(CONVERT_TZ(created_at, '+00:00', '+08:00'), '%Y-%m-%d') AS createdAt
      FROM users WHERE id = ? AND role = 'staff'${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    return row || null;
  }
  async function log(connection, actorId, action, id, description) {
    await connection.execute(
      `INSERT INTO activity_logs (actor_id, actor_role, action, entity_type, entity_id, description)
      VALUES (?, 'admin', ?, 'user', ?, ?)`,
      [actorId, action, id, description.slice(0, 500)],
    );
  }
  async function inTransaction(work) {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      if (error.code === 'ER_DUP_ENTRY')
        throw new AppError('That username is already taken.', 409, { field: 'username' });
      throw error;
    } finally {
      connection.release();
    }
  }

  return {
    async list() {
      const [rows] = await db.query(
        `SELECT id, username, full_name AS fullName, is_active AS active,
          must_change_password AS mustChangePassword,
          DATE_FORMAT(CONVERT_TZ(last_login_at, '+00:00', '+08:00'), '%Y-%m-%d %H:%i') AS lastLogin,
          DATE_FORMAT(CONVERT_TZ(created_at, '+00:00', '+08:00'), '%Y-%m-%d') AS createdAt
        FROM users WHERE role = 'staff' ORDER BY is_active DESC, full_name, username`,
      );
      return rows.map(view);
    },

    async create(body, actorId) {
      if (!body || typeof body !== 'object') throw new AppError('Provide the staff details.', 400);
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      if (!USERNAME.test(username))
        throw new AppError('Username must be 3–40 letters, digits, dots, dashes or underscores.', 400, { field: 'username' });
      const fullName = cleanName(body.fullName);
      const passwordHash = await hash(cleanPassword(body.password));
      return inTransaction(async (connection) => {
        const [result] = await connection.execute(
          `INSERT INTO users (username, full_name, password_hash, role, is_active, must_change_password)
          VALUES (?, ?, ?, 'staff', 1, 1)`,
          [username, fullName, passwordHash],
        );
        await log(connection, actorId, 'staff.created', result.insertId, 'Staff account ' + username + ' (' + fullName + ') created');
        return view(await find(result.insertId, connection));
      });
    },

    // Change the name, reset the password (staff must choose a new one), or
    // activate / deactivate. Deactivating or resetting signs the staff out everywhere.
    async update(id, body, actorId) {
      customerId(id);
      if (!body || typeof body !== 'object') throw new AppError('Provide the changes.', 400);
      const changes = {};
      if (body.fullName !== undefined) changes.fullName = cleanName(body.fullName);
      if (body.password !== undefined) changes.passwordHash = await hash(cleanPassword(body.password));
      if (body.active !== undefined) {
        if (typeof body.active !== 'boolean') throw new AppError('Choose active or inactive.', 400);
        changes.active = body.active;
      }
      if (!Object.keys(changes).length) throw new AppError('Nothing to change.', 400);
      return inTransaction(async (connection) => {
        const staff = await find(id, connection, true);
        if (!staff) throw new AppError('Staff account not found.', 404);
        const notes = [];
        if (changes.fullName !== undefined) {
          await connection.execute('UPDATE users SET full_name = ? WHERE id = ?', [changes.fullName, id]);
          notes.push('name set to ' + changes.fullName);
        }
        if (changes.passwordHash) {
          await connection.execute(
            'UPDATE users SET password_hash = ?, must_change_password = 1, auth_version = auth_version + 1 WHERE id = ?',
            [changes.passwordHash, id],
          );
          notes.push('password reset');
        }
        if (changes.active !== undefined && changes.active !== (Number(staff.active) === 1)) {
          await connection.execute(
            'UPDATE users SET is_active = ?, auth_version = auth_version + 1 WHERE id = ?',
            [changes.active ? 1 : 0, id],
          );
          notes.push(changes.active ? 'activated' : 'deactivated');
        }
        if (notes.length)
          await log(connection, actorId, 'staff.updated', id, 'Staff account ' + staff.username + ': ' + notes.join(', '));
        return view(await find(id, connection));
      });
    },
  };
}

export const staffService = createStaffService();
