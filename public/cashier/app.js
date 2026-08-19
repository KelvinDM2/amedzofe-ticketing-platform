const ROLE_LABELS = { CASHIER: 'Cashier', SALES: 'Sales', CHECKER: 'Checker' };
const expectedRole = new URLSearchParams(location.search).get('role') || 'CASHIER';
const propertyCode = new URLSearchParams(location.search).get('property');
const PROPERTY_LABELS = { CANOPY_WALKWAY: 'Amedzofe Canopy Walkway', ZIPLINE: 'Amedzofe-Biakpa Zipline' };
if (propertyCode && PROPERTY_LABELS[propertyCode]) {
  document.getElementById('login-brand-mark').textContent = PROPERTY_LABELS[propertyCode];
  document.title = `${PROPERTY_LABELS[propertyCode]} Staff Console`;
}

const state = {
  token: localStorage.getItem('cashier_token') || null,
  staff: null,
  permissions: new Set(),
  activities: [],
  bundles: [],
  cart: { visitors: [], retailItems: [], bundles: [] },
  pendingActivities: [],
  currentOrder: null,
  lastSummary: null, // cached so the print button doesn't need a fresh fetch
  lastTicket: null, // single group QR covering every visitor on the order
  activityLabels: new Map(), // code -> label, including Entrance Fee (for receipt line labels)
  retailItems: [], // last-loaded tile list, for cart-line/receipt lookups
  hasEntranceFee: false, // whether THIS property sells an Entrance Fee activity at all (false for Zipline)
};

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

// --- Login -----------------------------------------------------------------

el('login-heading').textContent = `${ROLE_LABELS[expectedRole] || expectedRole} Sign In`;

if (!propertyCode) {
  el('login-error').textContent = 'No property selected -- go back and choose a property first.';
  el('login-button').disabled = true;
}

el('login-button').addEventListener('click', async () => {
  const username = el('login-username').value.trim();
  const password = el('login-password').value;
  el('login-error').textContent = '';
  try {
    const result = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, expectedRole, propertyCode }),
    }).then(async (res) => {
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Login failed');
      return res.json();
    });
    state.token = result.token;
    localStorage.setItem('cashier_token', result.token);
    await afterLogin();
  } catch (err) {
    el('login-error').textContent = err.message;
  }
});

el('logout-link').addEventListener('click', async (e) => {
  e.preventDefault();
  try { await api('/auth/logout', { method: 'POST' }); } catch {}
  localStorage.removeItem('cashier_token');
  location.reload();
});

async function afterLogin() {
  const me = await api('/auth/me');
  state.staff = me;
  state.permissions = new Set(me.permissions);
  el('who-am-i').textContent = `${me.fullName} (${me.roleCode})`;
  const propertyLabel = PROPERTY_LABELS[me.propertyCode];
  el('header-title').textContent = propertyLabel
    ? `${propertyLabel} ${ROLE_LABELS[me.roleCode] || me.roleCode} Console`
    : `${ROLE_LABELS[me.roleCode] || me.roleCode} Console`;
  el('login-screen').classList.add('hidden');
  el('main-screen').classList.remove('hidden');

  await applyPermissions();
  await loadCatalog();
  renderBuilder();
}

// --- Permission-driven visibility --------------------------------------------
// Every cell here reflects a real backend permission (see routes/orders.js
// assertOrderBodyPermissions and routes/redemption.js access-check) -- this
// isn't just cosmetic hiding, the underlying actions 403 if attempted without
// the permission, whether or not this code hid the button.
async function applyPermissions() {
  const has = (p) => state.permissions.has(p);

  el('visitor-panel').classList.toggle('hidden', !has('tickets:sell'));
  el('retail-panel').classList.toggle('hidden', !has('retail:view'));
  el('combo-panel').classList.toggle('hidden', !has('bundles:view'));

  // Without payments:momo-manual, this account can still take MoMo payments,
  // just only via the MTN request-to-pay flow -- the manual-entry option
  // (no live verification against MTN at all) is removed from the picker
  // entirely, not just hidden behind a still-selectable option.
  const momoManualOption = el('momo-mode').querySelector('option[value="MANUAL"]');
  if (!has('payments:momo-manual') && momoManualOption) {
    momoManualOption.remove();
    el('momo-mode').value = 'REQUEST';
  }

  const canSell = has('tickets:sell') || has('retail:view') || has('bundles:view');
  const canManageInventory = has('retail:manage');
  const canScanTab = has('redemption:view');
  const canShift = has('payments:record');

  const tabs = [
    { id: 'tab-sell', label: 'Sell', visible: canSell },
    { id: 'tab-inventory', label: 'Inventory', visible: canManageInventory },
    { id: 'tab-scan', label: 'Scan / Redeem', visible: canScanTab },
    { id: 'tab-shift', label: 'Finish for the Day', visible: canShift },
  ];

  if (canManageInventory) loadCashierInventory();

  document.querySelectorAll('.tab-button').forEach((btn) => {
    const tab = tabs.find((t) => t.id === btn.dataset.tab);
    btn.classList.toggle('hidden', !tab.visible);
  });

  if (canScanTab) {
    // Real backend check, not just a client-side permission flag -- see the
    // comment on GET /redemption/access-check for why this exists separately
    // from the device-token-gated /redeem action itself.
    try {
      await api('/redemption/access-check');
      el('scan-denied').classList.add('hidden');
      el('scan-controls').classList.remove('hidden');
    } catch {
      el('scan-denied').classList.remove('hidden');
      el('scan-controls').classList.add('hidden');
    }
  }

  const firstVisible = tabs.find((t) => t.visible);
  if (firstVisible) selectTab(firstVisible.id);
}

function selectTab(tabId) {
  document.querySelectorAll('.tab-button').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tabId));
  document.querySelectorAll('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.id === tabId));
  if (tabId === 'tab-shift') refreshShiftSummary();
}

document.querySelectorAll('.tab-button').forEach((btn) => btn.addEventListener('click', () => selectTab(btn.dataset.tab)));

// --- Catalog -----------------------------------------------------------------

async function loadCatalog() {
  const promises = [api('/catalog/nationalities'), api('/catalog/categories')];
  // These calls 403 for roles without the matching permission -- only fetch
  // what this account can actually see.
  promises.push(state.permissions.has('tickets:sell') ? api('/catalog/activities') : Promise.resolve([]));
  promises.push(state.permissions.has('bundles:view') ? api('/bundles') : Promise.resolve([]));
  const [nationalities, categories, activities, bundles] = await Promise.all(promises);

  // Captured before filtering below, so receipt/consolidated-line rendering
  // still has a label for Entrance Fee even though it's excluded from the
  // manual activity picker.
  state.activityLabels = new Map(activities.map((a) => [a.code, a.label]));

  // Driven entirely by what /catalog/activities actually returns for this
  // property -- not a hardcoded property-code check. Canopy Walkway has an
  // active Entrance Fee activity, so it's mandatory there exactly as before;
  // Zipline has none at all, so there's no mandatory activity for it -- see
  // resetPendingActivities and orderService.createOrder's matching
  // requiresEntranceFee check.
  state.hasEntranceFee = activities.some((a) => a.code === 'ENTRANCE_FEE');
  el('entrance-fee-note').textContent = state.hasEntranceFee
    ? 'Entrance Fee is added automatically -- every visitor must have it.'
    : 'No mandatory activity for this property -- add Zipline Ride and/or a combo below.';

  // Entrance Fee (when this property has one) is added automatically to
  // every visitor (see resetPendingActivities' seeding and orderService's
  // server-side enforcement) -- remove it from the manual picker so it can't
  // be added a second time.
  state.activities = activities.filter((a) => a.code !== 'ENTRANCE_FEE');
  state.bundles = bundles;

  el('visitor-nationality').innerHTML = nationalities.map((n) => `<option value="${n.code}">${n.label}</option>`).join('');
  el('visitor-category').innerHTML = categories.map((c) => `<option value="${c.code}">${c.label}</option>`).join('');
  el('activity-select').innerHTML = state.activities.map((a) => `<option value="${a.code}">${a.label}</option>`).join('');
  el('visitor-visit-date').value = new Date().toISOString().slice(0, 10);

  el('bundle-tiles').innerHTML = bundles
    .map((b) => `<button class="bundle-tile" data-code="${b.code}">${b.name}</button>`)
    .join('');
  document.querySelectorAll('.bundle-tile').forEach((btn) => btn.addEventListener('click', () => addBundleToCart(btn.dataset.code)));

  updateActivityVariantVisibility();

  if (state.permissions.has('retail:view')) loadRetailTiles();
}

el('activity-select').addEventListener('change', updateActivityVariantVisibility);

function updateActivityVariantVisibility() {
  const activity = state.activities.find((a) => a.code === el('activity-select').value);
  const variantSelect = el('variant-select');
  const extraHours = el('extra-hours');
  const discountSelect = el('activity-discount-select');
  if (!activity) return;

  if (activity.variants.length > 1) {
    variantSelect.innerHTML = activity.variants.map((v) => `<option value="${v.code}">${v.label}</option>`).join('');
    variantSelect.classList.remove('hidden');
  } else {
    variantSelect.classList.add('hidden');
  }
  extraHours.classList.toggle('hidden', activity.pricingModel !== 'HOURLY');

  // Every activity in this dropdown is discountable -- Entrance Fee is never
  // in state.activities (it's excluded in loadCatalog and added separately,
  // seeded mandatory with no discount control at all), so this can never
  // surface a discount option for it. Only shown at all when this account's
  // role has been granted activities:discount by an admin.
  discountSelect.classList.toggle('hidden', !state.permissions.has('activities:discount'));
  discountSelect.value = '0';
}

// --- Visitor / activity builder ---------------------------------------------
// Entrance Fee is mandatory on every visitor ON PROPERTIES THAT SELL ONE
// (server-enforced too, in orderService.createOrder's requiresEntranceFee
// check) -- it's seeded into pendingActivities the moment the form is ready
// and can't be removed from here. A property with no Entrance Fee activity
// at all (Zipline) has no mandatory activity -- pendingActivities simply
// starts empty, and a visitor can be added with any mix of direct activities
// and/or a combo picked afterward from the Combos panel.
function resetPendingActivities() {
  // Entrance Fee is never discountable, so it's seeded with no discount
  // field at all -- there's no control on this entry for one to set anyway.
  state.pendingActivities = state.hasEntranceFee
    ? [{ activityCode: 'ENTRANCE_FEE', variantCode: 'DEFAULT', extraHours: 0, discountPercent: 0, mandatory: true }]
    : [];
  renderPendingActivities();
}

el('add-activity-button').addEventListener('click', () => {
  const activityCode = el('activity-select').value;
  const activity = state.activities.find((a) => a.code === activityCode);
  if (!activity) return;
  const variantCode = activity.variants.length > 1 ? el('variant-select').value : 'DEFAULT';
  const extraHours = activity.pricingModel === 'HOURLY' ? Number(el('extra-hours').value || 0) : 0;
  const discountPercent = state.permissions.has('activities:discount') ? Number(el('activity-discount-select').value || 0) : 0;

  state.pendingActivities.push({ activityCode, variantCode, extraHours, discountPercent });
  el('activity-discount-select').value = '0';
  renderPendingActivities();
});

function renderPendingActivities() {
  el('pending-activities-list').innerHTML = state.pendingActivities
    .map((a, i) => {
      const label = a.activityCode === 'ENTRANCE_FEE' ? 'Entrance Fee' : (state.activities.find((x) => x.code === a.activityCode) || {}).label || a.activityCode;
      const extra = a.extraHours ? ` (+${a.extraHours}h)` : '';
      const discount = a.discountPercent ? ` (${a.discountPercent}% off)` : '';
      const remove = a.mandatory ? '<span class="muted">required</span>' : `<a href="#" data-i="${i}" class="remove-pending">remove</a>`;
      return `<li>${label}${extra}${discount} ${remove}</li>`;
    })
    .join('');
  document.querySelectorAll('.remove-pending').forEach((link) =>
    link.addEventListener('click', (e) => {
      e.preventDefault();
      state.pendingActivities.splice(Number(link.dataset.i), 1);
      renderPendingActivities();
    })
  );
}

el('add-visitor-button').addEventListener('click', () => {
  // Defensive re-check, even though the entry can't be removed via the UI --
  // the real guarantee is server-side in orderService.createOrder's
  // requiresEntranceFee check. Only applies on properties that sell an
  // Entrance Fee at all; on one that doesn't (Zipline), pendingActivities
  // may legitimately be empty here -- the visitor can still get a combo
  // afterward from the Combos panel (orderService's no-empty-visitor check
  // catches it server-side if they end up with neither).
  if (state.hasEntranceFee && !state.pendingActivities.some((a) => a.activityCode === 'ENTRANCE_FEE')) {
    return showError('Entrance Fee is required for every visitor.');
  }

  const count = Math.max(1, Number(el('visitor-count').value || 1));
  const activities = state.pendingActivities.map(({ mandatory, ...rest }) => rest);
  for (let i = 0; i < count; i++) {
    state.cart.visitors.push({
      nationalityCode: el('visitor-nationality').value,
      categoryCode: el('visitor-category').value,
      visitDate: el('visitor-visit-date').value,
      displayName: el('visitor-name').value ? `${el('visitor-name').value}${count > 1 ? ` (${i + 1})` : ''}` : null,
      activities,
    });
  }

  resetPendingActivities();
  el('visitor-name').value = '';
  el('visitor-count').value = '1';
  renderBundleVisitorSelect();
  renderCart();
});

function renderBundleVisitorSelect() {
  const select = el('bundle-visitor-select');
  select.innerHTML =
    '<option value="">(no visitor -- retail-only combo)</option>' +
    state.cart.visitors.map((v, i) => `<option value="${i}">${v.displayName || `Visitor ${i + 1}`} (${v.nationalityCode}/${v.categoryCode})</option>`).join('');
}

// --- Retail items: visible tiles (no search needed to see what's for sale) --
// The whole retail catalog (up to the /retail/items 50-row cap) is loaded and
// shown as tiles the moment this account can see the panel at all -- the
// search box just narrows the same tile grid, it's never required to see an
// item in the first place. Retail items are always sold at the listed price
// -- no discount option here; that lives on activities instead (see the
// visitor builder's activity-discount-select).

let retailFilterTimer = null;

el('retail-search').addEventListener('input', () => {
  clearTimeout(retailFilterTimer);
  retailFilterTimer = setTimeout(() => loadRetailTiles(el('retail-search').value.trim()), 200);
});

async function loadRetailTiles(term = '') {
  const items = await api(`/retail/items?q=${encodeURIComponent(term)}`);
  state.retailItems = items;
  renderRetailTiles();
}

function renderRetailTiles() {
  const items = state.retailItems;

  if (items.length === 0) {
    el('retail-tiles').innerHTML = '<p class="muted">No items found.</p>';
    return;
  }

  el('retail-tiles').innerHTML = items
    .map((item) => {
      const outOfStock = item.stock_quantity <= 0;
      return `
        <div class="retail-tile ${outOfStock ? 'out-of-stock' : ''}" data-sku="${item.sku}">
          <div class="retail-tile-name">${item.name}</div>
          <div class="retail-tile-meta muted">${item.sku} &middot; stock ${item.stock_quantity}</div>
          <div class="retail-tile-price">GHS ${Number(item.unit_price).toFixed(2)}</div>
          <div class="retail-tile-add">
            <input type="number" min="1" value="1" class="retail-qty-input" id="qty-${item.sku}" ${outOfStock ? 'disabled' : ''}>
            <button class="secondary" data-sku="${item.sku}" ${outOfStock ? 'disabled' : ''}>${outOfStock ? 'Out of stock' : 'Add'}</button>
          </div>
        </div>`;
    })
    .join('');

  document.querySelectorAll('.retail-tile-add button').forEach((btn) =>
    btn.addEventListener('click', () => {
      const sku = btn.dataset.sku;
      const qty = Number(el(`qty-${sku}`).value || 1);
      state.cart.retailItems.push({ sku, quantity: qty });
      renderCart();
    })
  );
}

// --- Bundles -----------------------------------------------------------------

function addBundleToCart(bundleCode) {
  const visitorIndexValue = el('bundle-visitor-select').value;
  state.cart.bundles.push({
    bundleCode,
    visitorIndex: visitorIndexValue === '' ? null : Number(visitorIndexValue),
  });
  renderCart();
}

// --- Cart / order creation ----------------------------------------------------

function renderCart() {
  const lines = [];
  state.cart.visitors.forEach((v, i) => {
    v.activities.forEach((a) => {
      const extra = a.extraHours ? ` (+${a.extraHours}h)` : '';
      const discount = a.discountPercent ? ` (${a.discountPercent}% off)` : '';
      lines.push(`Visitor ${i + 1}: ${a.activityCode}${extra}${discount}`);
    });
  });
  state.cart.retailItems.forEach((r) => {
    const item = state.retailItems.find((i) => i.sku === r.sku);
    const name = item ? item.name : r.sku;
    lines.push(`Retail: ${name} x${r.quantity}`);
  });
  state.cart.bundles.forEach((b) => lines.push(`Combo: ${b.bundleCode}`));

  el('cart-lines').innerHTML = lines.length
    ? lines.map((l) => `<div class="cart-line"><span>${l}</span></div>`).join('')
    : '<p class="muted">Cart is empty.</p>';
  el('cart-total-amount').textContent = 'Priced at checkout';
  el('create-order-button').disabled = lines.length === 0;
}

el('create-order-button').addEventListener('click', async () => {
  try {
    const order = await api('/orders', { method: 'POST', body: JSON.stringify({ channel: 'GATE', ...state.cart }) });
    state.currentOrder = order.orderId;
    state.cart = { visitors: [], retailItems: [], bundles: [] };
    el('builder-view').classList.add('hidden');
    el('checkout-view').classList.remove('hidden');
    await refreshCheckout();
  } catch (err) {
    showError(err.message);
  }
});

// Consolidates repeated line items -- e.g. a group of 4 each buying Entrance
// + Canopy Walkway -- into qty/price/total rows instead of listing every
// visitor's activities one at a time: "Entrance  x4  GHS 20.00  GHS 80.00"
// rather than four separate "Entrance" lines. Grouping key includes the
// per-unit price (lineTotal/unit_price), so a mixed-nationality group where
// people pay different rates for the same activity still gets separate,
// individually-priced rows rather than being merged incorrectly. Bundle
// COMPONENTS (bundleItemId/bundle_item_id set) are excluded -- their cost is
// already captured once by the bundle's own consolidated row, so including
// both would double-count against the real total.
function buildConsolidatedLines(summary) {
  const groups = new Map();
  const addLine = (key, label, unitPrice, qty, total) => {
    const existing = groups.get(key);
    if (existing) {
      existing.qty += qty;
      existing.total += total;
    } else {
      groups.set(key, { label, unitPrice, qty, total });
    }
  };

  summary.visitors.forEach((v) => {
    v.activities
      .filter((a) => !a.bundleItemId && a.status !== 'VOID')
      .forEach((a) => {
        const discount = a.discountPercent || 0;
        const baseLabel = state.activityLabels.get(a.activityCode) || a.activityCode;
        const label = discount ? `${baseLabel} (${discount}% off)` : baseLabel;
        addLine(`act:${a.activityCode}:${discount}:${a.lineTotal}`, label, a.lineTotal, 1, a.lineTotal);
      });
  });

  summary.retailItems
    .filter((r) => !r.bundle_item_id && r.status !== 'VOID')
    .forEach((r) => {
      const unitPrice = r.quantity > 0 ? r.line_total / r.quantity : Number(r.unit_price);
      addLine(`retail:${r.sku}`, r.name, unitPrice, r.quantity, r.line_total);
    });

  summary.bundleItems
    .filter((b) => b.status !== 'VOID')
    .forEach((b) => {
      addLine(`bundle:${b.code}:${b.bundle_price}`, `Combo: ${b.name}`, b.bundle_price, 1, b.bundle_price);
    });

  return Array.from(groups.values());
}

async function refreshCheckout() {
  const summary = await api(`/orders/${state.currentOrder}`);
  state.lastSummary = summary;
  el('checkout-order-number').textContent = summary.orderNumber;
  el('checkout-status').textContent = summary.paymentStatus;
  el('checkout-status').className = `status-pill status-${summary.paymentStatus}`;
  el('checkout-total').textContent = `GHS ${summary.totalAmount.toFixed(2)}`;

  // retailItems includes every retail_sale_items row for this order, whether
  // it's a standalone sale or a bundle's retail component -- so its presence
  // alone (independent of the bundleItemId/bundle_item_id split used for line
  // display below) is exactly "this receipt includes a taxed retail item."
  const hasRetail = summary.retailItems.some((r) => r.status !== 'VOID');
  el('checkout-tax-note').classList.toggle('hidden', !hasRetail);

  const consolidated = buildConsolidatedLines(summary);
  el('checkout-lines').innerHTML = consolidated
    .map((l) => `<div class="cart-line"><span>${l.label}${l.qty > 1 ? ` x${l.qty}` : ''}</span><span class="amount">GHS ${l.total.toFixed(2)}</span></div>`)
    .join('');

  const paid = ['PAID'].includes(summary.paymentStatus);
  el('payment-panel').classList.toggle('hidden', paid);
  el('payment-amount').value = summary.totalAmount.toFixed(2);
  el('checkout-balance').textContent = paid ? 'Fully paid.' : `Balance owing shown above (split payments allowed).`;

  if (paid) {
    // One shared group QR for the whole order, not one per visitor -- see
    // ticketService.issueTickets. ticket.qrImageDataUrl is null for a
    // retail-only order (no visitors to admit).
    const ticket = await api(`/orders/${state.currentOrder}/tickets`);
    state.lastTicket = ticket;
    if (ticket.qrImageDataUrl) {
      const names = ticket.visitors.map((v) => v.displayName || 'Visitor').join(', ');
      el('tickets-list').innerHTML = `
        <div class="ticket-card">
          <div>${ticket.visitors.length === 1 ? 'Visitor' : `Group of ${ticket.visitors.length}`}: ${names}</div>
          <span class="status-pill status-ISSUED">1 QR code -- admits the whole group</span>
          <div><img src="${ticket.qrImageDataUrl}" alt="QR code"></div>
        </div>`;
    } else {
      el('tickets-list').innerHTML = '<p class="muted">No ticket QR for this order (retail-only sale).</p>';
    }
  } else {
    state.lastTicket = null;
  }
  el('print-receipt-button').disabled = false;
}

// Builds the printable receipt from cached state (no re-fetch needed) and
// prints it. #print-receipt is hidden on screen and shown only by the
// @media print rule in style.css, which hides everything else on the page --
// so this works with the printer's own OS driver via the normal print
// dialog, no new dependency. For silent/driverless ESC/POS printing instead
// of the OS dialog, point the browser at a local bridge like QZ Tray.
function renderPrintReceipt() {
  const summary = state.lastSummary;
  if (!summary) return;

  const consolidated = buildConsolidatedLines(summary);
  const lineHeaderHtml = `
    <div class="receipt-line-4col receipt-line-head">
      <span>Description</span><span>Qty</span><span>Price</span><span>Total</span>
    </div>`;
  const lineHtml = consolidated
    .map(
      (l) =>
        `<div class="receipt-line-4col">
          <span>${l.label}</span><span>${l.qty}</span><span>${l.unitPrice.toFixed(2)}</span><span>${l.total.toFixed(2)}</span>
        </div>`
    )
    .join('');

  const hasRetail = summary.retailItems.some((r) => r.status !== 'VOID');
  const taxNoteHtml = hasRetail
    ? `<div class="receipt-line receipt-tax-note"><span>NHIL 2.5%</span></div>
       <div class="receipt-line receipt-tax-note"><span>Getfund 2.5%</span></div>
       <div class="receipt-line receipt-tax-note"><span>VAT 15%</span></div>`
    : '';

  // One QR for the whole order/group -- not one per visitor. See
  // ticketService.issueTickets and the group-redemption design in
  // redemptionService.processGroupRedemptionEvent: a single scan at the gate
  // admits every visitor listed here for the scanned activity at once.
  const ticket = state.lastTicket;
  const qrHtml =
    ticket && ticket.qrImageDataUrl
      ? `<div class="receipt-ticket">
          <div>${ticket.visitors.length === 1 ? 'Visitor' : `Group of ${ticket.visitors.length}`}</div>
          <div>${ticket.visitors.map((v) => v.displayName || 'Visitor').join(', ')}</div>
          <img src="${ticket.qrImageDataUrl}" alt="QR code">
          <div class="muted">1 QR code for the whole group -- one scan admits everyone listed above</div>
        </div>`
      : '';

  const receiptTitle = PROPERTY_LABELS[state.staff?.propertyCode] || 'Onepone Forest Adventure';
  el('print-receipt').innerHTML = `
    <div class="receipt-header">
      <div class="receipt-title">${receiptTitle}</div>
      <div>Order ${summary.orderNumber}</div>
      <div>${new Date().toLocaleString()}</div>
    </div>
    <div class="receipt-divider"></div>
    ${lineHeaderHtml}
    ${lineHtml}
    <div class="receipt-divider"></div>
    <div class="receipt-line receipt-total"><span>Total</span><span>GHS ${summary.totalAmount.toFixed(2)}</span></div>
    ${taxNoteHtml}
    <div class="receipt-line"><span>Status</span><span>${summary.paymentStatus}</span></div>
    ${qrHtml ? `<div class="receipt-divider"></div>${qrHtml}` : ''}
    <div class="receipt-divider"></div>
    <div class="receipt-footer">Thank you for visiting!</div>
  `;
}

el('print-receipt-button').addEventListener('click', () => {
  renderPrintReceipt();
  window.print();
});

// MoMo has two confirmation modes (see routes/payments.js): MANUAL is the
// normal case here -- the actual charge already happened on a separate
// physical MoMo device, so staff just record the transaction ID it gave
// them, no live MTN call at all. REQUEST is the original app-initiated
// request-to-pay flow via MTN's Collections API.
function updateMomoModeVisibility() {
  const method = el('payment-method').value;
  const mode = el('momo-mode').value;
  el('momo-mode-row').classList.toggle('hidden', method !== 'MOMO');
  el('payment-momo-txn').classList.toggle('hidden', !(method === 'MOMO' && mode === 'MANUAL'));
  el('payment-msisdn').classList.toggle('hidden', !(method === 'MOMO' && mode === 'REQUEST'));
  el('payment-external-ref').classList.toggle('hidden', method !== 'CARD');
}
el('payment-method').addEventListener('change', updateMomoModeVisibility);
el('momo-mode').addEventListener('change', updateMomoModeVisibility);

el('add-payment-button').addEventListener('click', async () => {
  try {
    const method = el('payment-method').value;
    const body = { method, amount: Number(el('payment-amount').value) };

    if (method === 'MOMO' && el('momo-mode').value === 'MANUAL') {
      const transactionId = el('payment-momo-txn').value.trim();
      // Required, not just a placeholder -- see paymentService.
      // recordManualMomoPayment's matching server-side check. Caught here
      // first so a cashier isn't left waiting on a round trip for something
      // this obviously incomplete.
      if (!transactionId) return showError('Enter the MoMo transaction ID before adding this payment.');
      body.transactionId = transactionId;
    } else if (method === 'MOMO') {
      body.payerMsisdn = el('payment-msisdn').value || undefined;
    } else if (method === 'CARD') {
      body.externalReference = el('payment-external-ref').value || undefined;
    }

    await api(`/orders/${state.currentOrder}/payments`, { method: 'POST', body: JSON.stringify(body) });
    await refreshCheckout();
  } catch (err) {
    showError(err.message);
  }
});

el('new-sale-button').addEventListener('click', () => {
  state.currentOrder = null;
  state.lastSummary = null;
  state.lastTicket = null;
  el('print-receipt-button').disabled = true;
  el('checkout-view').classList.add('hidden');
  el('builder-view').classList.remove('hidden');
  renderCart();
});

function renderBuilder() {
  resetPendingActivities();
  renderBundleVisitorSelect();
  renderCart();
}

// --- Inventory management (only visible with retail:manage -- see          --
// --- applyPermissions) -- mirrors admin's Inventory tab, same endpoints,   --
// --- so a Sales account granted this toggle gets identical capability.     --

let cashierInventoryCache = [];
let cashierEditingItemId = null;

async function loadCashierInventory() {
  const includeInactive = el('inv-show-inactive').checked;
  const [items, lowStock] = await Promise.all([
    api(`/retail/items?q=${includeInactive ? '&includeInactive=1' : ''}`),
    api('/retail/low-stock'),
  ]);
  cashierInventoryCache = items;

  el('inv-items-table').querySelector('tbody').innerHTML = items
    .map(
      (i) => `<tr>
        <td>${i.sku}</td><td>${i.name}</td><td>${i.category_code || ''}</td>
        <td>GHS ${Number(i.unit_price).toFixed(2)}</td><td>${i.stock_quantity}</td><td>${i.reorder_threshold}</td>
        <td><span class="status-pill status-${i.active}">${i.active ? 'Active' : 'Inactive'}</span></td>
        <td>
          <button class="secondary inv-edit-item-button" data-id="${i.id}">Edit</button>
          ${
            i.active
              ? `<button class="danger inv-delete-item-button" data-id="${i.id}" data-name="${i.name}">Delete</button>`
              : `<button class="secondary inv-reactivate-item-button" data-id="${i.id}">Reactivate</button>`
          }
        </td>
      </tr>`
    )
    .join('');

  document.querySelectorAll('.inv-edit-item-button').forEach((btn) => btn.addEventListener('click', () => startEditCashierItem(Number(btn.dataset.id))));
  document.querySelectorAll('.inv-delete-item-button').forEach((btn) => btn.addEventListener('click', () => deleteCashierItem(Number(btn.dataset.id), btn.dataset.name)));
  document.querySelectorAll('.inv-reactivate-item-button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/retail/items/${btn.dataset.id}/active`, { method: 'PATCH', body: JSON.stringify({ active: true }) });
        await loadCashierInventory();
      } catch (err) {
        showError(err.message);
      }
    })
  );

  const banner = el('inv-low-stock-banner');
  if (lowStock.length) {
    banner.textContent = `Low stock: ${lowStock.map((i) => `${i.name} (${i.stock_quantity} left)`).join(', ')}`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

el('inv-show-inactive').addEventListener('change', () => loadCashierInventory().catch((err) => showError(err.message)));

el('inv-restock-button').addEventListener('click', async () => {
  try {
    await api(`/retail/items/${el('inv-restock-item-id').value}/restock`, {
      method: 'POST',
      body: JSON.stringify({ quantity: Number(el('inv-restock-quantity').value), notes: el('inv-restock-notes').value || undefined }),
    });
    el('inv-restock-item-id').value = '';
    el('inv-restock-quantity').value = '';
    el('inv-restock-notes').value = '';
    await loadCashierInventory();
  } catch (err) {
    showError(err.message);
  }
});

el('inv-adjust-button').addEventListener('click', async () => {
  try {
    await api(`/retail/items/${el('inv-adjust-item-id').value}/adjust`, {
      method: 'POST',
      body: JSON.stringify({
        changeQty: Number(el('inv-adjust-quantity').value),
        notes: el('inv-adjust-notes').value || undefined,
        wastage: el('inv-adjust-wastage').checked,
      }),
    });
    el('inv-adjust-item-id').value = '';
    el('inv-adjust-quantity').value = '';
    el('inv-adjust-notes').value = '';
    el('inv-adjust-wastage').checked = false;
    await loadCashierInventory();
  } catch (err) {
    showError(err.message);
  }
});

function startEditCashierItem(id) {
  const item = cashierInventoryCache.find((i) => i.id === id);
  if (!item) return;
  cashierEditingItemId = id;
  el('inv-item-form-heading').textContent = `Edit ${item.name}`;
  el('inv-new-item-sku').value = item.sku;
  el('inv-new-item-barcode').value = item.barcode || '';
  el('inv-new-item-name').value = item.name;
  el('inv-new-item-category').value = item.category_code || '';
  el('inv-new-item-price').value = item.unit_price;
  el('inv-new-item-threshold').value = item.reorder_threshold;
  el('inv-new-item-stock').classList.add('hidden');
  el('inv-create-item-button').textContent = 'Update item';
  el('inv-cancel-edit-item-button').classList.remove('hidden');
}

function resetCashierItemForm() {
  cashierEditingItemId = null;
  el('inv-item-form-heading').textContent = 'Add a new item';
  el('inv-new-item-sku').value = '';
  el('inv-new-item-barcode').value = '';
  el('inv-new-item-name').value = '';
  el('inv-new-item-category').value = '';
  el('inv-new-item-price').value = '';
  el('inv-new-item-stock').value = '';
  el('inv-new-item-stock').classList.remove('hidden');
  el('inv-new-item-threshold').value = '';
  el('inv-create-item-button').textContent = 'Add item';
  el('inv-cancel-edit-item-button').classList.add('hidden');
}

el('inv-cancel-edit-item-button').addEventListener('click', resetCashierItemForm);

el('inv-create-item-button').addEventListener('click', async () => {
  try {
    const payload = {
      sku: el('inv-new-item-sku').value.trim(),
      barcode: el('inv-new-item-barcode').value.trim() || null,
      name: el('inv-new-item-name').value.trim(),
      categoryCode: el('inv-new-item-category').value.trim() || null,
      unitPrice: Number(el('inv-new-item-price').value),
      reorderThreshold: Number(el('inv-new-item-threshold').value || 0),
    };
    if (cashierEditingItemId) {
      await api(`/retail/items/${cashierEditingItemId}`, { method: 'PATCH', body: JSON.stringify(payload) });
      resetCashierItemForm();
    } else {
      await api('/retail/items', { method: 'POST', body: JSON.stringify({ ...payload, initialStock: Number(el('inv-new-item-stock').value || 0) }) });
      resetCashierItemForm();
    }
    await loadCashierInventory();
    // Selling picker shares the same catalog -- keep it in sync so a
    // just-added/edited item shows up there immediately too.
    if (state.permissions.has('retail:view')) loadRetailTiles();
  } catch (err) {
    showError(err.message);
  }
});

async function deleteCashierItem(id, name) {
  if (!confirm(`Delete "${name}"? If it has sales/stock history it will be hidden instead of removed.`)) return;
  try {
    const result = await api(`/retail/items/${id}`, { method: 'DELETE' });
    alert(
      result.mode === 'hard'
        ? `"${name}" deleted permanently (no history referenced it).`
        : `"${name}" has sales/stock history, so it was hidden from the picker instead of deleted (kept for reporting). Reactivate it anytime from "Show inactive items".`
    );
    await loadCashierInventory();
    if (state.permissions.has('retail:view')) loadRetailTiles();
  } catch (err) {
    showError(err.message);
  }
}

// --- Scan / redeem (device-token authenticated, separate from staff login) --

el('scan-device-token').value = localStorage.getItem('device_token') || '';
el('save-device-token-button').addEventListener('click', () => {
  localStorage.setItem('device_token', el('scan-device-token').value.trim());
  el('scan-result').textContent = 'Saved.';
});

el('scan-button').addEventListener('click', async () => {
  const deviceToken = localStorage.getItem('device_token');
  if (!deviceToken) return (el('scan-result').textContent = 'Set the device token first.');
  try {
    const res = await fetch('/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deviceToken}` },
      body: JSON.stringify({
        qrToken: el('scan-qr-token').value.trim(),
        activityCode: el('scan-activity-code').value.trim(),
        staffIdentifier: state.staff ? state.staff.fullName : undefined,
        clientEventId: crypto.randomUUID(),
      }),
    });
    const body = await res.json();
    // A single scan of the group QR redeems the activity for every entitled
    // visitor in the group at once (see redemptionService.
    // processGroupRedemptionEvent) -- totalInGroup/admittedCount tell staff
    // how many of the group's visitors that covered, e.g. "4 of 4 admitted"
    // for a full group or "2 of 4 admitted" if some were already redeemed.
    const countNote = typeof body.totalInGroup === 'number' ? ` <span class="muted">${body.admittedCount} of ${body.totalInGroup} admitted</span>` : '';
    el('scan-result').innerHTML = `<span class="status-pill status-${body.result}">${body.result}</span>${countNote}`;
  } catch (err) {
    el('scan-result').textContent = err.message;
  }
});

// --- Finish for the Day -------------------------------------------------------

function resetShiftMismatchUI() {
  el('shift-mismatch-banner').classList.add('hidden');
  el('shift-acknowledge-row').classList.add('hidden');
  el('shift-acknowledge-checkbox').checked = false;
}

async function refreshShiftSummary() {
  try {
    resetShiftMismatchUI();
    const summary = await api('/shift/summary');
    el('shift-summary').innerHTML = `
      <div class="cart-line"><span>Cash</span><span class="amount">GHS ${summary.cash.toFixed(2)}</span></div>
      <div class="cart-line"><span>Card</span><span class="amount">GHS ${summary.card.toFixed(2)}</span></div>
      <div class="cart-line"><span>MoMo</span><span class="amount">GHS ${summary.momo.toFixed(2)}</span></div>
      <div class="cart-total"><span>Total Collected</span><span>GHS ${summary.totalCollected.toFixed(2)}</span></div>
      <div class="cart-line"><span>Expected Cash</span><span class="amount">GHS ${summary.expectedCash.toFixed(2)}</span></div>
      ${
        summary.countedCash !== null
          ? `<div class="cart-line"><span>Counted Cash</span><span class="amount">GHS ${summary.countedCash.toFixed(2)}</span></div>
             <div class="cart-line"><span>Variance</span><span class="amount">GHS ${summary.variance.toFixed(2)}</span></div>
             <div class="cart-line"><span>Status</span><span class="status-pill status-${summary.matched}">${summary.matched ? 'Submitted' : 'Submitted -- flagged for review'}</span></div>`
          : '<p class="muted">Not submitted yet today.</p>'
      }
    `;
    if (summary.countedCash !== null) el('shift-counted-cash').value = summary.countedCash.toFixed(2);
  } catch (err) {
    showError(err.message);
  }
}

// Two-stage submit: first attempt validates against expected cash and, on a
// mismatch, shows the exact difference and reveals an acknowledgement
// checkbox instead of saving -- second attempt (with the box checked) sends
// acknowledgeDiscrepancy so a genuinely unresolvable variance still gets
// submitted (flagged for admin review in the Submitted tab) rather than
// blocking the cashier from closing out their shift indefinitely.
el('shift-submit-button').addEventListener('click', async () => {
  try {
    const res = await fetch('/shift/count', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
      body: JSON.stringify({
        countedCashAmount: Number(el('shift-counted-cash').value),
        notes: el('shift-notes').value || undefined,
        acknowledgeDiscrepancy: el('shift-acknowledge-checkbox').checked || undefined,
      }),
    });
    const body = await res.json();

    if (!res.ok && body.requiresAcknowledgement) {
      const direction = body.variance > 0 ? 'too much' : 'short';
      el('shift-mismatch-banner').textContent =
        `Counted cash (GHS ${body.countedCash.toFixed(2)}) doesn't match expected (GHS ${body.expectedCash.toFixed(2)}) -- ` +
        `off by GHS ${Math.abs(body.variance).toFixed(2)} (${direction}). Recheck your count, or confirm below to submit anyway.`;
      el('shift-mismatch-banner').classList.remove('hidden');
      el('shift-acknowledge-row').classList.remove('hidden');
      return;
    }
    if (!res.ok) throw new Error(body.error || 'Failed to submit');

    await refreshShiftSummary();
  } catch (err) {
    showError(err.message);
  }
});

// --- Boot --------------------------------------------------------------------

if (state.token) {
  afterLogin().catch(() => {
    localStorage.removeItem('cashier_token');
    location.reload();
  });
}
