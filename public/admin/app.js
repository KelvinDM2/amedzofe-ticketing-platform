const state = { token: localStorage.getItem('admin_token') || null, staff: null, nationalities: [], categories: [] };
const propertyCode = new URLSearchParams(location.search).get('property');
const PROPERTY_LABELS = { CANOPY_WALKWAY: 'Amedzofe Canopy Walkway', ZIPLINE: 'Amedzofe-Biakpa Zipline' };
if (propertyCode && PROPERTY_LABELS[propertyCode]) {
  document.getElementById('login-brand-mark').textContent = PROPERTY_LABELS[propertyCode];
  document.title = `${PROPERTY_LABELS[propertyCode]} Admin`;
}

const el = (id) => document.getElementById(id);

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...options, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `${res.status} ${res.statusText}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function showError(message) {
  const banner = el('error-banner');
  banner.textContent = message;
  banner.classList.remove('hidden');
  setTimeout(() => banner.classList.add('hidden'), 6000);
}

// --- Login -------------------------------------------------------------------

if (!propertyCode) {
  el('login-error').textContent = 'No property selected -- go back and choose a property first.';
  el('login-button').disabled = true;
}

el('login-button').addEventListener('click', async () => {
  const username = el('login-username').value.trim();
  const password = el('login-password').value;
  el('login-error').textContent = '';
  try {
    const res = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, propertyCode }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Login failed');
    const result = await res.json();
    state.token = result.token;
    localStorage.setItem('admin_token', result.token);
    await afterLogin();
  } catch (err) {
    el('login-error').textContent = err.message;
  }
});

el('logout-link').addEventListener('click', async (e) => {
  e.preventDefault();
  try { await api('/auth/logout', { method: 'POST' }); } catch {}
  localStorage.removeItem('admin_token');
  location.reload();
});

async function afterLogin() {
  const me = await api('/auth/me');
  if (me.roleCode !== 'ADMIN') {
    showError('This account does not have admin access.');
    localStorage.removeItem('admin_token');
    return;
  }
  state.staff = me;
  el('who-am-i').textContent = `${me.fullName} (${me.roleCode})`;
  el('nav-title').textContent = PROPERTY_LABELS[me.propertyCode] ? `${PROPERTY_LABELS[me.propertyCode]} Admin` : 'Admin';
  el('login-screen').classList.add('hidden');
  el('main-screen').classList.remove('hidden');

  const today = new Date().toISOString().slice(0, 10);
  el('report-from').value = today;
  el('report-to').value = today;
  el('submitted-from').value = today;
  el('submitted-to').value = today;
  el('new-activity-effective-from').value = today;

  [state.nationalities, state.categories] = await Promise.all([api('/catalog/nationalities'), api('/catalog/categories')]);
  renderActivityRateGrid();

  await Promise.all([loadRates(), loadActivities(), loadInventory(), loadStaff(), loadAllowToggles(), loadSubmitted()]);
}

// --- Nav -----------------------------------------------------------------

document.querySelectorAll('.nav-item').forEach((btn) =>
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    btn.classList.add('active');
    el(btn.dataset.view).classList.add('active');
  })
);

// --- Reports -----------------------------------------------------------------

function reportUrl(format) {
  const type = el('report-type').value;
  const from = el('report-from').value;
  const to = el('report-to').value;
  return `/reports/${type}?from=${from}&to=${to}&format=${format}`;
}

el('run-report-button').addEventListener('click', async () => {
  try {
    const data = await api(reportUrl('json'));
    renderReport(el('report-type').value, data);
  } catch (err) {
    showError(err.message);
  }
});

async function downloadReport(format) {
  const res = await fetch(reportUrl(format), { headers: { Authorization: `Bearer ${state.token}` } });
  if (!res.ok) return showError('Failed to generate export.');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${el('report-type').value}.${format}`;
  a.click();
  URL.revokeObjectURL(url);
}
el('download-csv-button').addEventListener('click', () => downloadReport('csv'));
el('download-pdf-button').addEventListener('click', () => downloadReport('pdf'));

function table(headers, rows) {
  return `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function renderReport(type, data) {
  const out = el('report-output');
  if (type === 'collections') {
    out.innerHTML =
      `<h2>Total Collected: GHS ${data.totalCollected.toFixed(2)}</h2>` +
      '<h3>By Activity</h3>' + table(['Activity', 'Amount'], data.byActivity.map((r) => `<tr><td>${r.key}</td><td>GHS ${r.amount.toFixed(2)}</td></tr>`)) +
      '<h3>By Nationality</h3>' + table(['Nationality', 'Amount'], data.byNationality.map((r) => `<tr><td>${r.key}</td><td>GHS ${r.amount.toFixed(2)}</td></tr>`)) +
      '<h3>By Visitor Category</h3>' + table(['Category', 'Amount'], data.byCategory.map((r) => `<tr><td>${r.key}</td><td>GHS ${r.amount.toFixed(2)}</td></tr>`)) +
      '<h3>By Retail Category</h3>' + table(['Category', 'Amount'], data.byRetailCategory.map((r) => `<tr><td>${r.key}</td><td>GHS ${r.amount.toFixed(2)}</td></tr>`)) +
      '<h3>By Payment Method</h3>' + table(['Method', 'Amount', 'Count'], data.byPaymentMethod.map((r) => `<tr><td>${r.method}</td><td>GHS ${r.amount.toFixed(2)}</td><td>${r.count}</td></tr>`));
  } else if (type === 'staff-sales') {
    const rows = data.staff.flatMap((s) => s.byMethod.map((m) => `<tr><td>${s.username}</td><td>${s.fullName}</td><td>${m.method}</td><td>GHS ${m.amount.toFixed(2)}</td><td>${m.count}</td><td>${s.orderCount}</td></tr>`));
    out.innerHTML = table(['Username', 'Name', 'Method', 'Amount', 'Payments', 'Orders'], rows);
  } else if (type === 'revenue-share') {
    out.innerHTML =
      `<h2>Total Collected: GHS ${data.totalCollected.toFixed(2)}</h2>` +
      (data.configured ? '' : '<p class="muted">No revenue-share rules configured -- showing 100% unallocated.</p>') +
      table(['Stakeholder', 'Percentage', 'Amount'], data.shares.map((s) => `<tr><td>${s.label}</td><td>${s.percentage}%</td><td>GHS ${s.amount.toFixed(2)}</td></tr>`));
  } else if (type === 'manual-momo') {
    // Every MoMo payment confirmed by a staff-typed transaction ID instead of
    // MTN's own API -- see reportingService.getManualMomoPayments. This is
    // the spot-check list against the real MoMo device/statement.
    out.innerHTML =
      (data.payments.length === 0 ? '<p class="muted">No manually-confirmed MoMo payments in this period.</p>' : '') +
      table(
        ['Order', 'Amount', 'Transaction ID', 'Payer MoMo #', 'Entered By', 'Confirmed At'],
        data.payments.map(
          (p) =>
            `<tr><td>${p.order_number}</td><td>GHS ${p.amount.toFixed(2)}</td><td>${p.transaction_id}</td><td>${p.payer_msisdn || '—'}</td>` +
            `<td>${p.staff_full_name || '—'} ${p.staff_username ? `(${p.staff_username})` : ''}</td><td>${new Date(p.confirmed_at).toLocaleString()}</td></tr>`
        )
      );
  }
}

// --- Rates ---------------------------------------------------------------

async function loadRates() {
  const rates = await api('/rates');
  el('rates-table').querySelector('tbody').innerHTML = rates
    .map(
      (r) =>
        `<tr><td>${r.activity_code}</td><td>${r.variant_code}</td><td>${r.nationality_code}</td><td>${r.category_code || '(all)'}</td><td>${r.rate_type}</td><td>GHS ${Number(r.amount).toFixed(2)}</td><td>${r.effective_from}</td></tr>`
    )
    .join('');
}

el('update-rate-button').addEventListener('click', async () => {
  try {
    await api('/rates', {
      method: 'POST',
      body: JSON.stringify({
        activityCode: el('rate-activity-code').value.trim(),
        variantCode: el('rate-variant-code').value.trim() || 'DEFAULT',
        nationalityCode: el('rate-nationality-code').value.trim(),
        categoryCode: el('rate-category-code').value.trim() || null,
        rateType: el('rate-type-select').value,
        amount: Number(el('rate-amount').value),
        effectiveFrom: el('rate-effective-from').value,
      }),
    });
    await loadRates();
  } catch (err) {
    showError(err.message);
  }
});

// --- Activities (add / delete) ------------------------------------------------
// "Mandatory?" here means literally "is this Entrance Fee" -- the only
// activity orderService.createOrder ever treats as required, and only on a
// property that has one. Every activity created through this page is
// is_addon TRUE and never mandatory (see rateService.createActivity).

async function loadActivities() {
  const activities = await api('/rates/activities');
  el('activities-table').querySelector('tbody').innerHTML = activities
    .map(
      (a) => `<tr>
        <td>${a.code}</td><td>${a.label}</td><td>${a.pricing_model}</td>
        <td>${a.code === 'ENTRANCE_FEE' ? 'Yes' : 'No'}</td>
        <td><span class="status-pill status-${a.active}">${a.active ? 'Active' : 'Inactive'}</span></td>
        <td>
          ${
            a.code === 'ENTRANCE_FEE'
              ? '<span class="muted">reserved</span>'
              : a.active
                ? `<button class="danger delete-activity-button" data-id="${a.id}" data-code="${a.code}">Delete</button>`
                : `<button class="secondary reactivate-activity-button" data-id="${a.id}">Reactivate</button>`
          }
        </td>
      </tr>`
    )
    .join('');

  document.querySelectorAll('.delete-activity-button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      if (!confirm(`Delete "${btn.dataset.code}"? If it has ticket sales/bundle history it will be hidden instead of removed.`)) return;
      try {
        const result = await api(`/rates/activities/${btn.dataset.id}`, { method: 'DELETE' });
        alert(
          result.mode === 'hard'
            ? `"${btn.dataset.code}" deleted permanently (no history referenced it).`
            : `"${btn.dataset.code}" has ticket sales/bundle history, so it was hidden from future selection instead of deleted (kept for reporting).`
        );
        await Promise.all([loadActivities(), loadRates()]);
      } catch (err) {
        showError(err.message);
      }
    })
  );

  document.querySelectorAll('.reactivate-activity-button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/rates/activities/${btn.dataset.id}/active`, { method: 'PATCH', body: JSON.stringify({ active: true }) });
        await Promise.all([loadActivities(), loadRates()]);
      } catch (err) {
        showError(err.message);
      }
    })
  );
}

// Rebuilds the rate-entry grid to match the chosen pricing model: one row per
// nationality, either one column per visitor category (FLAT_BY_CATEGORY) or
// a single amount column (FLAT_BY_NATIONALITY) -- the same two shapes the
// seed data itself uses (see db/seed.sql, db/seed_zipline.sql).
function renderActivityRateGrid() {
  const pricingModel = el('new-activity-pricing-model').value;
  const byCategory = pricingModel === 'FLAT_BY_CATEGORY';
  const columns = byCategory ? state.categories : [{ code: '', label: 'Rate' }];

  el('new-activity-rate-grid').innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Nationality</th>${columns.map((c) => `<th>${c.label}</th>`).join('')}</tr></thead>
        <tbody>
          ${state.nationalities
            .map(
              (n) => `<tr>
                <td>${n.label}</td>
                ${columns
                  .map(
                    (c) =>
                      `<td><input type="number" step="0.01" min="0" class="activity-rate-input" data-nationality="${n.code}" data-category="${c.code}" placeholder="0.00"></td>`
                  )
                  .join('')}
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

el('new-activity-pricing-model').addEventListener('change', renderActivityRateGrid);

el('create-activity-button').addEventListener('click', async () => {
  try {
    const rates = Array.from(document.querySelectorAll('.activity-rate-input'))
      .filter((input) => input.value !== '')
      .map((input) => ({
        nationalityCode: input.dataset.nationality,
        categoryCode: input.dataset.category || null,
        amount: Number(input.value),
      }));

    await api('/rates/activities', {
      method: 'POST',
      body: JSON.stringify({
        code: el('new-activity-code').value.trim().toUpperCase(),
        label: el('new-activity-label').value.trim(),
        pricingModel: el('new-activity-pricing-model').value,
        requiresSlot: el('new-activity-requires-slot').checked,
        effectiveFrom: el('new-activity-effective-from').value,
        rates,
      }),
    });

    el('new-activity-code').value = '';
    el('new-activity-label').value = '';
    el('new-activity-requires-slot').checked = false;
    renderActivityRateGrid();

    await Promise.all([loadActivities(), loadRates()]);
  } catch (err) {
    showError(err.message);
  }
});

// --- Inventory ---------------------------------------------------------------

let inventoryCache = [];
let editingItemId = null;

async function loadInventory() {
  const includeInactive = el('inventory-show-inactive').checked;
  const [items, lowStock] = await Promise.all([
    api(`/retail/items?q=${includeInactive ? '&includeInactive=1' : ''}`),
    api('/retail/low-stock'),
  ]);
  inventoryCache = items;

  el('inventory-table').querySelector('tbody').innerHTML = items
    .map(
      (i) => `<tr>
        <td>${i.sku}</td><td>${i.name}</td><td>${i.category_code || ''}</td>
        <td>GHS ${Number(i.unit_price).toFixed(2)}</td><td>${i.stock_quantity}</td><td>${i.reorder_threshold}</td>
        <td><span class="status-pill status-${i.active}">${i.active ? 'Active' : 'Inactive'}</span></td>
        <td>
          <button class="secondary edit-item-button" data-id="${i.id}">Edit</button>
          ${
            i.active
              ? `<button class="danger delete-item-button" data-id="${i.id}" data-name="${i.name}">Delete</button>`
              : `<button class="secondary reactivate-item-button" data-id="${i.id}">Reactivate</button>`
          }
        </td>
      </tr>`
    )
    .join('');

  document.querySelectorAll('.edit-item-button').forEach((btn) => btn.addEventListener('click', () => startEditItem(Number(btn.dataset.id))));
  document.querySelectorAll('.delete-item-button').forEach((btn) => btn.addEventListener('click', () => deleteItem(Number(btn.dataset.id), btn.dataset.name)));
  document.querySelectorAll('.reactivate-item-button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/retail/items/${btn.dataset.id}/active`, { method: 'PATCH', body: JSON.stringify({ active: true }) });
        await loadInventory();
      } catch (err) {
        showError(err.message);
      }
    })
  );

  const banner = el('low-stock-banner');
  if (lowStock.length) {
    banner.textContent = `Low stock: ${lowStock.map((i) => `${i.name} (${i.stock_quantity} left)`).join(', ')}`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

el('inventory-show-inactive').addEventListener('change', () => loadInventory().catch((err) => showError(err.message)));

el('restock-button').addEventListener('click', async () => {
  try {
    await api(`/retail/items/${el('restock-item-id').value}/restock`, {
      method: 'POST',
      body: JSON.stringify({ quantity: Number(el('restock-quantity').value), notes: el('restock-notes').value || undefined }),
    });
    await loadInventory();
  } catch (err) {
    showError(err.message);
  }
});

el('adjust-button').addEventListener('click', async () => {
  try {
    await api(`/retail/items/${el('adjust-item-id').value}/adjust`, {
      method: 'POST',
      body: JSON.stringify({
        changeQty: Number(el('adjust-quantity').value),
        notes: el('adjust-notes').value || undefined,
        wastage: el('adjust-wastage').checked,
      }),
    });
    el('adjust-item-id').value = '';
    el('adjust-quantity').value = '';
    el('adjust-notes').value = '';
    el('adjust-wastage').checked = false;
    await loadInventory();
  } catch (err) {
    showError(err.message);
  }
});

// Same "Add a new item" panel doubles as the edit form -- Edit populates it
// and flips create-item-button into an update; stock isn't editable here
// (see retailService.updateItem), so that field is hidden while editing.
function startEditItem(id) {
  const item = inventoryCache.find((i) => i.id === id);
  if (!item) return;
  editingItemId = id;
  el('item-form-heading').textContent = `Edit ${item.name}`;
  el('new-item-sku').value = item.sku;
  el('new-item-barcode').value = item.barcode || '';
  el('new-item-name').value = item.name;
  el('new-item-category').value = item.category_code || '';
  el('new-item-price').value = item.unit_price;
  el('new-item-threshold').value = item.reorder_threshold;
  el('new-item-stock').classList.add('hidden');
  el('create-item-button').textContent = 'Update item';
  el('cancel-edit-item-button').classList.remove('hidden');
}

function resetItemForm() {
  editingItemId = null;
  el('item-form-heading').textContent = 'Add a new item';
  el('new-item-sku').value = '';
  el('new-item-barcode').value = '';
  el('new-item-name').value = '';
  el('new-item-category').value = '';
  el('new-item-price').value = '';
  el('new-item-stock').value = '';
  el('new-item-stock').classList.remove('hidden');
  el('new-item-threshold').value = '';
  el('create-item-button').textContent = 'Add item';
  el('cancel-edit-item-button').classList.add('hidden');
}

el('cancel-edit-item-button').addEventListener('click', resetItemForm);

el('create-item-button').addEventListener('click', async () => {
  try {
    const payload = {
      sku: el('new-item-sku').value.trim(),
      barcode: el('new-item-barcode').value.trim() || null,
      name: el('new-item-name').value.trim(),
      categoryCode: el('new-item-category').value.trim() || null,
      unitPrice: Number(el('new-item-price').value),
      reorderThreshold: Number(el('new-item-threshold').value || 0),
    };
    if (editingItemId) {
      await api(`/retail/items/${editingItemId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      resetItemForm();
    } else {
      await api('/retail/items', { method: 'POST', body: JSON.stringify({ ...payload, initialStock: Number(el('new-item-stock').value || 0) }) });
      resetItemForm();
    }
    await loadInventory();
  } catch (err) {
    showError(err.message);
  }
});

// Backend decides hard-delete vs. soft-deactivate depending on whether
// sales/stock movements/a bundle reference this item -- see retailService.
// deleteOrDeactivateItem for why.
async function deleteItem(id, name) {
  if (!confirm(`Delete "${name}"? If it has sales/stock history it will be hidden instead of removed.`)) return;
  try {
    const result = await api(`/retail/items/${id}`, { method: 'DELETE' });
    alert(
      result.mode === 'hard'
        ? `"${name}" deleted permanently (no history referenced it).`
        : `"${name}" has sales/stock history, so it was hidden from the picker instead of deleted (kept for reporting). Reactivate it anytime from "Show inactive items".`
    );
    await loadInventory();
  } catch (err) {
    showError(err.message);
  }
}

// --- Staff accounts ------------------------------------------------------

async function loadStaff() {
  const accounts = await api('/staff/accounts');
  el('staff-table').querySelector('tbody').innerHTML = accounts
    .map(
      (a) => `<tr>
        <td>${a.username}</td><td>${a.full_name}</td>
        <td><span class="status-pill status-${a.role_code}">${a.role_code}</span></td>
        <td><span class="status-pill status-${a.active}">${a.active ? 'Active' : 'Inactive'}</span></td>
        <td>${a.last_login_at ? new Date(a.last_login_at).toLocaleString() : 'never'}</td>
        <td><button class="secondary toggle-active-button" data-id="${a.id}" data-active="${a.active}">${a.active ? 'Deactivate' : 'Reactivate'}</button></td>
        <td>${a.active ? '' : `<button class="danger delete-account-button" data-id="${a.id}" data-username="${a.username}">Delete</button>`}</td>
      </tr>`
    )
    .join('');

  document.querySelectorAll('.toggle-active-button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/staff/accounts/${btn.dataset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ active: btn.dataset.active !== 'true' }),
        });
        await loadStaff();
      } catch (err) {
        showError(err.message);
      }
    })
  );

  // Only ever shown for already-deactivated accounts (enforced server-side
  // too, not just by hiding the button) -- the backend decides hard-delete
  // vs. scrub-and-keep depending on whether payments/stock movements/cash
  // counts/shift submissions reference this account. See
  // authService.deleteOrScrubStaffAccount for why.
  document.querySelectorAll('.delete-account-button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      if (!confirm(`Permanently delete "${btn.dataset.username}"? This cannot be undone.`)) return;
      try {
        const result = await api(`/staff/accounts/${btn.dataset.id}`, { method: 'DELETE' });
        alert(
          result.mode === 'hard'
            ? `Account deleted permanently (no historical records referenced it).`
            : `Account had historical records (payments/stock/cash counts) so it couldn't be safely deleted -- login access was permanently removed instead, and it's no longer listed here.`
        );
        await loadStaff();
      } catch (err) {
        showError(err.message);
      }
    })
  );
}

el('create-staff-button').addEventListener('click', async () => {
  try {
    await api('/staff/accounts', {
      method: 'POST',
      body: JSON.stringify({
        username: el('new-staff-username').value.trim(),
        password: el('new-staff-password').value,
        fullName: el('new-staff-name').value.trim(),
        roleCode: el('new-staff-role').value,
      }),
    });
    el('new-staff-username').value = '';
    el('new-staff-password').value = '';
    el('new-staff-name').value = '';
    await loadStaff();
  } catch (err) {
    showError(err.message);
  }
});

// --- Allow Staff To (role-permission toggles) ---------------------------
// See the note in public/admin/index.html's Allow Staff To panel: these
// toggles are role-level (all of Cashier), not per individual account.

const CASHIER_TOGGLES = [
  { code: 'redemption:view', label: 'Scan / Redeem', desc: 'Use the QR scanner to check visitors in' },
  { code: 'bundles:view', label: 'Combo', desc: 'See and sell combo/bundle deals' },
  { code: 'retail:view', label: 'Retail / Items', desc: 'Look up and sell cafe/souvenir items' },
  { code: 'activities:discount', label: 'Activity Discounts', desc: 'Apply a 5/10/15/20% discount to non-Entrance-Fee activities (Canopy Walkway, Zipline Ride, Birdwatching, ...) at checkout' },
  { code: 'payments:momo-manual', label: 'Manual MoMo Entry', desc: 'Confirm a MoMo payment by typing in the transaction ID from the separate MoMo device, instead of only the MTN request-to-pay flow' },
];

// Sales staff also take payment (see routes/payments.js), so payments:momo-
// manual matters for them here. retail:manage is off by default -- Sales
// keeps plain retail:view (look up/sell items) regardless of this toggle;
// switching it on additionally exposes the Inventory tab in their own
// console (add/edit/delete items, restock, adjust stock -- the same actions
// admin's Inventory page has) since retail:manage is a real permission
// requirePermission enforces on those routes, not a role check -- granting
// it to Sales here is what makes the Inventory tab both visible AND
// functional for them, the same way every other toggle on this page works.
const SALES_TOGGLES = [
  { code: 'payments:momo-manual', label: 'Manual MoMo Entry', desc: 'Confirm a MoMo payment by typing in the transaction ID from the separate MoMo device, instead of only the MTN request-to-pay flow' },
  { code: 'retail:manage', label: 'Inventory Management', desc: 'Add/edit/delete retail items, restock, and adjust stock -- beyond just looking up and selling items' },
];

async function loadAllowTogglesForRole(roleCode, toggles, containerId) {
  const granted = new Set(await api(`/role-permissions/${roleCode}`));
  const container = el(containerId);
  container.innerHTML = toggles.map(
    (t) => `
      <div class="toggle-row">
        <span>
          <span class="toggle-label">${t.label}</span>
          <span class="toggle-desc">${t.desc}</span>
        </span>
        <label class="switch">
          <input type="checkbox" data-permission="${t.code}" ${granted.has(t.code) ? 'checked' : ''}>
          <span class="slider"></span>
        </label>
      </div>`
  ).join('');

  container.querySelectorAll('input[type=checkbox]').forEach((input) =>
    input.addEventListener('change', async () => {
      try {
        await api(`/role-permissions/${input.checked ? 'grant' : 'revoke'}`, {
          method: 'POST',
          body: JSON.stringify({ roleCode, permissionCode: input.dataset.permission }),
        });
      } catch (err) {
        input.checked = !input.checked;
        showError(err.message);
      }
    })
  );
}

async function loadAllowToggles() {
  await Promise.all([
    loadAllowTogglesForRole('CASHIER', CASHIER_TOGGLES, 'allow-toggles-cashier'),
    loadAllowTogglesForRole('SALES', SALES_TOGGLES, 'allow-toggles-sales'),
  ]);
}

// --- Submitted (Finish for the Day submissions, all cashiers/sales) -------

let submittedCache = [];

async function loadSubmitted() {
  const from = el('submitted-from').value;
  const to = el('submitted-to').value;
  submittedCache = await api(`/shift/all?from=${from}&to=${to}`);

  const unmatchedCount = submittedCache.filter((s) => !s.matched).length;
  const banner = el('submitted-mismatch-banner');
  if (unmatchedCount > 0) {
    banner.textContent = `${unmatchedCount} submission(s) have a cash variance and need review.`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  el('submitted-table').querySelector('tbody').innerHTML = submittedCache
    .map(
      (s, i) => `
      <tr class="submitted-row" data-index="${i}" style="cursor:pointer;">
        <td>${s.fullName} <span class="muted">(${s.username})</span></td>
        <td><span class="status-pill status-${s.roleCode}">${s.roleCode}</span></td>
        <td>${s.businessDate}</td>
        <td>GHS ${s.expectedCash.toFixed(2)}</td>
        <td>GHS ${s.countedCash.toFixed(2)}</td>
        <td>GHS ${s.variance.toFixed(2)}</td>
        <td><span class="status-pill ${s.matched ? 'status-matched' : 'status-discrepancy'}">${s.matched ? 'Matched' : 'Discrepancy'}</span></td>
      </tr>`
    )
    .join('');

  document.querySelectorAll('.submitted-row').forEach((row) =>
    row.addEventListener('click', () => showSubmittedDetail(submittedCache[Number(row.dataset.index)]))
  );
}

function showSubmittedDetail(s) {
  el('submitted-detail-panel').classList.remove('hidden');
  el('submitted-detail-body').innerHTML = `
    <div class="cart-line"><span>Staff</span><span>${s.fullName} (${s.username}, ${s.roleCode})</span></div>
    <div class="cart-line"><span>Business date</span><span>${s.businessDate}</span></div>
    <div class="cart-line"><span>Submitted at</span><span>${new Date(s.countedAt).toLocaleString()}</span></div>
    <div class="cart-line"><span>Cash</span><span>GHS ${s.expectedCash.toFixed(2)}</span></div>
    <div class="cart-line"><span>Card</span><span>GHS ${s.card.toFixed(2)}</span></div>
    <div class="cart-line"><span>MoMo</span><span>GHS ${s.momo.toFixed(2)}</span></div>
    <div class="cart-line"><span>Total collected</span><span>GHS ${s.totalCollected.toFixed(2)}</span></div>
    <div class="cart-line"><span>Counted cash</span><span>GHS ${s.countedCash.toFixed(2)}</span></div>
    <div class="cart-line"><span>Variance</span><span>GHS ${s.variance.toFixed(2)}</span></div>
    <div class="cart-line"><span>Status</span><span class="status-pill ${s.matched ? 'status-matched' : 'status-discrepancy'}">${s.matched ? 'Matched' : 'Discrepancy -- flagged for review'}</span></div>
    ${s.notes ? `<div class="cart-line"><span>Notes</span><span>${s.notes}</span></div>` : ''}
  `;
}

el('run-submitted-button').addEventListener('click', () => loadSubmitted().catch((err) => showError(err.message)));

// --- Boot ------------------------------------------------------------------

if (state.token) {
  afterLogin().catch(() => {
    localStorage.removeItem('admin_token');
    location.reload();
  });
}
