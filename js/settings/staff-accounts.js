// Admins add staff accounts, reset their passwords and activate or deactivate them.
(function staffAccounts() {
  const form = document.getElementById('staffForm');
  const rows = document.getElementById('staffRows');
  const message = document.getElementById('staffMessage');
  if (!form || !rows) return;
  let busy = false;

  function passwordField(labelText) {
    const section = document.createElement('section');
    section.className = 'staff-password-field';
    const label = document.createElement('label');
    label.textContent = labelText;
    // A temporary password the admin reads out to the staff member: shown as text,
    // and kept out of the browser's saved passwords.
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('autocapitalize', 'off');
    input.placeholder = 'At least 8 characters';
    input.minLength = 8;
    input.maxLength = 128;
    input.required = true;
    label.appendChild(input);
    section.appendChild(label);
    return { section, input };
  }

  async function change(staff, body, success) {
    if (busy) return;
    busy = true;
    try {
      await AdminAPI.request('/staff/' + encodeURIComponent(staff.id), { method: 'PATCH', body });
      await showNotice(success.title, success.text);
      await load();
    } catch (error) {
      await showNotice('Staff account not changed', error.message);
    } finally {
      busy = false;
    }
  }

  async function resetPassword(staff) {
    const field = passwordField('New temporary password (8–128 characters)');
    const accepted = await confirmAction(
      'Reset password?',
      staff.fullName + ' (' + staff.username + ') will be signed out and must choose a new password at the next sign-in.',
      'Reset password',
      field.section,
    );
    if (!accepted) return;
    if (field.input.value.length < 8 || field.input.value.length > 128)
      return showNotice('Password not reset', 'The temporary password must contain 8–128 characters.');
    await change(staff, { password: field.input.value }, {
      title: 'Password reset successfully',
      text: 'Give the temporary password to ' + staff.fullName + '. They choose a new one at the next sign-in.',
    });
  }

  async function toggleActive(staff) {
    const activate = !staff.active;
    const accepted = await confirmAction(
      activate ? 'Activate staff account?' : 'Deactivate staff account?',
      activate
        ? staff.fullName + ' can sign in again.'
        : staff.fullName + ' is signed out and cannot sign in. Records they saved offline but have not synced stay on their computer until the account is activated again.',
      activate ? 'Activate' : 'Deactivate',
    );
    if (!accepted) return;
    await change(staff, { active: activate }, {
      title: activate ? 'Staff account activated successfully' : 'Staff account deactivated successfully',
      text: staff.fullName + (activate ? ' can sign in again.' : ' can no longer sign in.'),
    });
  }

  async function load() {
    if (!rows.children.length) AdminUI.loading(rows, 5, 'Loading staff accounts...');
    try {
      const staffList = await AdminAPI.request('/staff');
      rows.replaceChildren();
      for (const staff of staffList) {
        const row = rows.insertRow();
        AdminUI.cell(row, staff.fullName || '—', 'Full name').className = 'cashier-name';
        AdminUI.cell(row, staff.username, 'Username');
        const status = AdminUI.cell(row, '', 'Status');
        const pill = document.createElement('span');
        pill.className = 'service-status-pill ' + (staff.active ? 'is-active' : 'is-disconnected');
        pill.textContent = staff.active ? (staff.mustChangePassword ? 'Active · new password due' : 'Active') : 'Inactive';
        status.appendChild(pill);
        AdminUI.cell(row, staff.lastLogin || 'Never', 'Last sign-in');
        const actions = AdminUI.cell(row, '', 'Actions');
        AdminUI.button(actions, 'Reset password', () => resetPassword(staff));
        AdminUI.button(actions, staff.active ? 'Deactivate' : 'Activate', () => toggleActive(staff));
      }
      AdminUI.empty(rows, 5, 'No staff accounts yet. Add one above.');
    } catch (error) {
      rows.replaceChildren();
      AdminUI.empty(rows, 5, error.message);
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    if (!form.checkValidity()) return form.reportValidity();
    const body = {
      fullName: form.elements.fullName.value.trim(),
      username: form.elements.username.value.trim(),
      password: form.elements.password.value,
    };
    busy = true;
    message.textContent = '';
    form.inert = true;
    try {
      const created = await AdminAPI.request('/staff', { method: 'POST', body });
      form.reset();
      await showNotice(
        'Staff account saved successfully',
        created.fullName + ' can sign in as "' + created.username +
          '" with the temporary password, then chooses a new password.',
      );
      await load();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      busy = false;
      form.inert = false;
    }
  });

  AdminAuth.ready.then((user) => {
    if (user?.role === 'admin' && !user.mustChangePassword) load();
  });
})();
