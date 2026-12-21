import { S } from '../state.js';
import { attachCombo, closeModal, confirmModal, copyTextSafe, describeLoadFailure, escHtml, fmtMoney, formatDateTime, openModal, showSkeleton, showToast } from '../ui.js';
import { formatCostPrice, hasElevation, isStaff, requireManagerPin } from '../auth.js';
import { loadPosCatalog } from './pos.js';
import { IMPORT_COLUMNS, matchHeaders, normalizeHeader, parseMoney, parseSku, parseXlsx, smartDetectSheet } from '../importer.js';
import { printSkuLabels } from '../receipts.js';
import { t } from '../i18n.js';

let inventoryRequest = 0;
export const selectedPartIds = new Set();

export function clearInventorySelection() {
  selectedPartIds.clear();
  updateBulkBar();
  document.querySelectorAll('.inv-row-check').forEach(cb => { cb.checked = false; });
  const allCb = document.getElementById('inv-select-all');
  if (allCb) { allCb.checked = false; allCb.indeterminate = false; }
}

function getVisibleSelectedIds() {
  const mode = S.shopSettings?.business_type || 'hybrid';
  const visibleSet = new Set((S.inventoryRowsCache || [])
    .filter(i => itemVisibleInProfile(i, mode))
    .map(i => Number(i.id)));
  return [...selectedPartIds].filter(id => visibleSet.has(Number(id)));
}

export function printBulkSkuLabels() {
  const ids = getVisibleSelectedIds();
  if (ids.length === 0) {
    showToast(t('bulk.none_selected', 'Select one or more parts first'), 'error');
    return;
  }
  const byId = new Map();
  for (const it of (S.inventoryItems || [])) byId.set(Number(it.id), it);
  for (const it of (S.inventoryRowsCache || [])) byId.set(Number(it.id), it);
  const items = ids.map(id => byId.get(Number(id))).filter(Boolean);
  printSkuLabels(items);
}

export function printEditModalLabel() {
  const id = Number(document.getElementById('edit-part-id')?.value);
  const item_name = document.getElementById('edit-part-name')?.value.trim() || '';
  const brand = document.getElementById('edit-part-brand')?.value || '';
  const model_name = document.getElementById('edit-part-model')?.value.trim() || '';
  const part_type = document.getElementById('edit-part-type')?.value.trim() || '';
  const sku_barcode = document.getElementById('edit-part-sku')?.value.trim() || '';
  const price_retail = Number(document.getElementById('edit-part-retail')?.value) || 0;
  printSkuLabels([{ id, item_name, brand, model_name, part_type, sku_barcode, price_retail }]);
}

export function updateBulkBar() {
  const bar = document.getElementById('inv-bulk-bar');
  const hint = document.getElementById('inv-bulk-hint');
  const countEl = document.getElementById('inv-bulk-count');
  const allCb = document.getElementById('inv-select-all');
  const mode = S.shopSettings?.business_type || 'hybrid';
  const visibleIds = (S.inventoryRowsCache || [])
    .filter(i => itemVisibleInProfile(i, mode))
    .map(i => i.id);
  const visibleSelected = getVisibleSelectedIds().length;
  if (bar) {
    bar.classList.toggle('hidden', visibleSelected === 0);
  }
  if (hint) {
    hint.classList.toggle('hidden', visibleSelected > 0);
  }
  if (countEl) {
    countEl.textContent = `${visibleSelected} ${t('common.selected', 'selected')}`;
  }
  if (allCb) {
    allCb.checked = visibleIds.length > 0 && visibleSelected === visibleIds.length;
    allCb.indeterminate = visibleSelected > 0 && visibleSelected < visibleIds.length;
  }
}

// -------------------------------------------------------------
// INVENTORY CATALOG VIEW
// -------------------------------------------------------------
// index.html is kept static, so the metric strip, part-type filter and
// sales-rate column are injected here (same pattern as the wiring above).
export function setupInventoryEnhancements() {
  const view = document.getElementById('view-inventory');
  if (!view) return;

  if (!document.getElementById('inv-metric-total')) {
    const metrics = document.createElement('div');
    metrics.className = 'grid grid-cols-2 md:grid-cols-4 gap-3 shrink-0';
    metrics.innerHTML = `
      <div class="stat">
        <span class="stat__label" data-i18n="inv.stat_parts">${t('inv.stat_parts', 'Parts in catalog')}</span>
        <span id="inv-metric-total" class="stat__value">0</span>
        <span id="inv-metric-stock" class="stat__meta">0 units on hand</span>
      </div>
      <div class="stat stat--pos">
        <span class="stat__label" data-i18n="inv.stat_in_stock">${t('inv.stat_in_stock', 'In stock')}</span>
        <span id="inv-metric-in" class="stat__value">0</span>
        <span id="inv-metric-in-meta" class="stat__meta" data-i18n="inv.stat_healthy">${t('inv.stat_healthy', 'healthy levels')}</span>
      </div>
      <div class="stat stat--warn">
        <span class="stat__label" data-i18n="inv.stat_low_stock">${t('inv.stat_low_stock', 'Low stock')}</span>
        <span id="inv-metric-low" class="stat__value">0</span>
        <span class="stat__meta" data-i18n="inv.stat_reorder">${t('inv.stat_reorder', 'at or below reorder point')}</span>
      </div>
      <div id="inv-metric-out-card" class="stat">
        <span class="stat__label" data-i18n="inv.stat_out_stock">${t('inv.stat_out_stock', 'Out of stock')}</span>
        <span id="inv-metric-out" class="stat__value">0</span>
        <span id="inv-metric-out-meta" class="stat__meta" data-i18n="inv.stat_restock">${t('inv.stat_restock', 'needs restock')}</span>
      </div>
    `;
    view.prepend(metrics);
  }

  const brandSel = document.getElementById('inv-brand-filter');
  if (brandSel && !document.getElementById('inv-type-filter')) {
    const typeSel = document.createElement('select');
    typeSel.id = 'inv-type-filter';
    typeSel.className = 'select-sm';
    typeSel.setAttribute('aria-label', 'Filter parts by part type');
    typeSel.innerHTML = `<option value="" data-i18n="inv.all_types">${t('inv.all_types', 'All Part Types')}</option>`;
    typeSel.addEventListener('change', loadInventoryTable);
    brandSel.insertAdjacentElement('afterend', typeSel);
  }

  const allCb = document.getElementById('inv-select-all');
  if (allCb && !allCb.dataset.bound) {
    allCb.dataset.bound = '1';
    allCb.addEventListener('change', () => {
      const mode = S.shopSettings?.business_type || 'hybrid';
      const visibleIds = (S.inventoryRowsCache || [])
        .filter(i => itemVisibleInProfile(i, mode))
        .map(i => i.id);
      if (allCb.checked) {
        visibleIds.forEach(id => selectedPartIds.add(id));
      } else {
        visibleIds.forEach(id => selectedPartIds.delete(id));
      }
      document.querySelectorAll('.inv-row-check').forEach(cb => {
        const id = Number(cb.dataset.id);
        cb.checked = selectedPartIds.has(id);
      });
      updateBulkBar();
    });
  }

  for (const [id, delta] of [['inv-pager-prev', -1], ['inv-pager-next', 1]]) {
    const btn = document.getElementById(id);
    if (btn && !btn.dataset.bound) {
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        invPage += delta;
        const scroller = document.getElementById('inventory-tbody')?.closest?.('.overflow-y-auto');
        if (scroller) scroller.scrollTop = 0;
        renderInventoryTable(S.inventoryRowsCache || []);
      });
    }
  }

  const tbody = document.getElementById('inventory-tbody');
  if (tbody && !tbody.dataset.bulkBound) {
    tbody.dataset.bulkBound = '1';
    tbody.addEventListener('change', e => {
      if (e.target.classList.contains('inv-row-check')) {
        const id = Number(e.target.dataset.id);
        if (e.target.checked) selectedPartIds.add(id);
        else selectedPartIds.delete(id);
        updateBulkBar();
      }
    });
  }

  const clearBtn = document.getElementById('inv-bulk-clear-btn');
  if (clearBtn && !clearBtn.dataset.bound) {
    clearBtn.dataset.bound = '1';
    clearBtn.addEventListener('click', clearInventorySelection);
  }

  const editBtn = document.getElementById('inv-bulk-edit-btn');
  if (editBtn && !editBtn.dataset.bound) {
    editBtn.dataset.bound = '1';
    editBtn.addEventListener('click', openBulkEditModal);
  }

  const reorderToggle = document.getElementById('inv-reorder-toggle');
  if (reorderToggle && !reorderToggle.dataset.bound) {
    reorderToggle.dataset.bound = '1';
    reorderToggle.addEventListener('click', () => {
      const panel = document.getElementById('inv-reorder-panel');
      if (!panel) return;
      const willShow = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willShow);
      reorderToggle.classList.toggle('is-active', willShow);
      reorderToggle.setAttribute('aria-expanded', String(willShow));
      // Re-fetch on every open so the sheet is never stale, not even after a sale.
      if (willShow) loadReorderPanel();
    });
  }

  const reorderDays = document.getElementById('inv-reorder-days');
  if (reorderDays && !reorderDays.dataset.bound) {
    reorderDays.dataset.bound = '1';
    reorderDays.addEventListener('change', () => {
      const customDays = document.getElementById('inv-reorder-custom-days');
      if (customDays) {
        const isCustom = reorderDays.value === 'custom';
        customDays.classList.toggle('hidden', !isCustom);
        if (isCustom) {
          customDays.focus();
          customDays.select();
        }
      }
      loadReorderPanel();
    });
  }

  const customDays = document.getElementById('inv-reorder-custom-days');
  if (customDays && !customDays.dataset.bound) {
    customDays.dataset.bound = '1';
    let customTimer = null;
    customDays.addEventListener('input', () => {
      clearTimeout(customTimer);
      customTimer = setTimeout(() => {
        const n = Math.floor(Number(customDays.value));
        if (n >= 1 && n <= 90) loadReorderPanel();
      }, 180);
    });
    customDays.addEventListener('change', () => {
      clearTimeout(customTimer);
      const n = Math.floor(Number(customDays.value));
      customDays.value = String(Number.isFinite(n) && n >= 1 ? Math.min(90, n) : 3);
      loadReorderPanel();
    });
  }

  // One delegated listener covers per-supplier copy buttons and copy-all (*).
  const reorderPanel = document.getElementById('inv-reorder-panel');
  if (reorderPanel && !reorderPanel.dataset.copyBound) {
    reorderPanel.dataset.copyBound = '1';
    reorderPanel.addEventListener('click', e => {
      const btn = e.target.closest('[data-reorder-copy]');
      if (btn) copyReorderList(btn.dataset.reorderCopy);
    });
  }

  // Edited order quantities and unit costs re-price their row and group live.
  const reorderContent = document.getElementById('inv-reorder-content');
  if (reorderContent && !reorderContent.dataset.qtyBound) {
    reorderContent.dataset.qtyBound = '1';
    reorderContent.addEventListener('input', e => {
      if (e.target.matches('input[data-qty-id], input[data-cost-id]')) updateReorderMoney(e.target);
    });
    reorderContent.addEventListener('click', e => {
      const recvBtn = e.target.closest('[data-reorder-receive]');
      if (recvBtn) {
        receiveReorderPrompt(recvBtn.dataset.reorderReceive);
        return;
      }
      const stepBtn = e.target.closest('[data-reorder-step]');
      if (!stepBtn) return;
      const id = stepBtn.dataset.targetId;
      const input = reorderContent.querySelector(`input[data-qty-id="${id}"]`);
      if (!input) return;
      const delta = Number(stepBtn.dataset.reorderStep) || 0;
      const cur = Math.max(0, Number(input.value) || 0);
      const next = Math.max(0, roundQty(cur + delta));
      input.value = String(next);
      updateReorderMoney(input);
    });
  }
}

export async function loadInventoryTable() {
  const request = ++inventoryRequest;
  invPage = 0;
  const search = document.getElementById('inv-search')?.value || '';
  const brand = document.getElementById('inv-brand-filter')?.value || '';
  const partType = document.getElementById('inv-type-filter')?.value || '';
  const lowStock = document.getElementById('inv-low-stock-check')?.checked || false;
  const showArchived = document.getElementById('inv-archived-check')?.checked || false;
  showSkeleton('inventory-tbody', 9);

  let url = `/api/inventory?search=${encodeURIComponent(search)}`;
  if (brand) url += `&brand=${encodeURIComponent(brand)}`;
  if (partType) url += `&part_type=${encodeURIComponent(partType)}`;
  if (lowStock) url += `&low_stock=true`;
  if (showArchived) url += `&include_archived=true`;

  let res = null;
  const unfiltered = !search && !brand && !partType && !lowStock && !showArchived;
  try {
    let items;
    if (unfiltered) {
      let fetchPromise = S._invPendingFetch;
      if (!fetchPromise) {
        fetchPromise = fetch(url).then(async r => {
          if (!r.ok) {
            const err = new Error('Inventory request failed');
            err._res = r;
            throw err;
          }
          return r.json();
        });
        S._invPendingFetch = fetchPromise;
      }
      try {
        items = await fetchPromise;
      } finally {
        if (S._invPendingFetch === fetchPromise) S._invPendingFetch = null;
      }
    } else {
      res = await fetch(url);
      if (!res.ok) throw new Error('Inventory request failed');
      items = await res.json();
    }
    if (request !== inventoryRequest) return;
    if (unfiltered) {
      S.inventoryItems = items;
      refreshInventoryBadge(items);
    }
    renderInventoryTable(items);
    renderInventoryMetrics(items);
    const reorderPanel = document.getElementById('inv-reorder-panel');
    if (reorderPanel && !reorderPanel.classList.contains('hidden')) loadReorderPanel();
  } catch (err) {
    if (request !== inventoryRequest) return;
    res = res || err?._res || null;
    console.error('Failed to load inventory table:', err);
    // If a skeleton is showing (no previous rows to keep), replace it with an
    // honest error state + retry instead of leaving "perpetual loading".
    // When older rows exist they stay on screen: stale data beats a blank
    // table, and the toast says the refresh failed. The body states the REAL
    // failure (status + server message, or not-reachable), never a generic
    // sentence: a dead server, a 500 and a license lock read differently.
    const reason = await describeLoadFailure(err, res);
    const tbody = document.getElementById('inventory-tbody');
    if (tbody && tbody.querySelector('.skel')) {
      tbody.innerHTML = `<tr><td colspan="9">
        <div class="empty">
          <div class="empty__icon"><i class="ph ph-wifi-slash w-5 h-5"></i></div>
          <div class="empty__title">Couldn't load inventory</div>
          <p class="empty__body">${escHtml(reason)}</p>
          <button type="button" class="chip" data-action="reload-inventory">Retry</button>
        </div>
      </td></tr>`;
    }
    showToast(`Could not load inventory: ${reason}`, 'error');
  }
}

// Latest rows rendered in the inventory view — the edit modal reads from here
// so opening it costs no extra fetch.
// initialized in state.js: S.inventoryRowsCache

export function renderInventoryMetrics(items) {
  const mode = S.shopSettings?.business_type || 'hybrid';
  const visible = items.filter(item => itemVisibleInProfile(item, mode));
  let inStock = 0, low = 0, out = 0, units = 0;
  visible.forEach(i => {
    const q = Number(i.stock_quantity) || 0;
    const min = Number(i.min_stock_alert) || 0;
    units += q;
    if (i.archived) return;
    if (q <= 0) out++;
    else if (q <= min) low++;
    else inStock++;
  });
  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  set('inv-metric-total', visible.length);
  const unitsLabel = units === 1 ? t('inv.stat_unit_single', 'unit on hand') : t('inv.stat_units', 'units on hand');
  set('inv-metric-stock', `${units.toLocaleString()} ${unitsLabel}`);
  set('inv-metric-in', inStock);
  const inMeta = inStock > 0
    ? t('inv.stat_healthy', 'healthy levels')
    : (units > 0 ? t('inv.stat_low_only', 'below alert level') : t('inv.stat_none', 'nothing on hand'));
  set('inv-metric-in-meta', inMeta);
  set('inv-metric-low', low);
  set('inv-metric-out', out);
  const outCard = document.getElementById('inv-metric-out-card');
  if (outCard) outCard.classList.toggle('stat--danger', out > 0);
  set('inv-metric-out-meta', out === 0
    ? t('inv.stat_out_ok', 'all stocked')
    : t('inv.stat_restock', 'needs restock'));
}

// -------------------------------------------------------------
// REORDER SHEET — computed live from recent sales, grouped by supplier
// -------------------------------------------------------------
let reorderReport = null;
let reorderRequest = 0;
let receiveInFlight = false;

export async function loadReorderPanel() {
  const request = ++reorderRequest;
  const daysSelect = document.getElementById('inv-reorder-days');
  const customInput = document.getElementById('inv-reorder-custom-days');
  let days = daysSelect?.value || '3';
  if (days === 'custom') {
    days = customInput?.value || '3';
  }
  const content = document.getElementById('inv-reorder-content');
  if (!content) return;
  try {
    const res = await fetch(`/api/inventory/reorder?days=${encodeURIComponent(days)}`);
    if (!res.ok) throw new Error('Reorder request failed');
    const report = await res.json();
    if (request !== reorderRequest) return;
    renderReorderPanel(report);
  } catch (err) {
    if (request !== reorderRequest) return;
    console.error('Failed to load reorder list:', err);
    content.innerHTML = `<p class="foot-note p-3">${escHtml(t('inv.reorder_error', "Couldn't load the reorder list."))}</p>`;
    showToast(t('inv.reorder_error', "Couldn't load the reorder list."), 'error');
  }
}

// Server rows arrive sorted by supplier, so insertion order keeps that grouping.
function reorderGroups(report) {
  const bySupplier = new Map();
  for (const r of (report?.rows || [])) {
    const supplier = (r.supplier || '').trim();
    let g = bySupplier.get(supplier);
    if (!g) bySupplier.set(supplier, g = { supplier, rows: [] });
    g.rows.push(r);
  }
  return [...bySupplier.values()];
}

const reorderItemName = r => r.item_name || `${r.brand} ${r.model_name} - ${r.part_type}`;

const round2 = v => Math.round((Number(v) || 0) * 100) / 100;
const roundQty = v => Math.round((Number(v) || 0) * 1000) / 1000;

// The edited order quantity lives in the DOM input — single source of truth,
// no edit-state to keep in sync. Falls back to the server suggestion.
function domQty(id, fallback) {
  const input = document.querySelector(`input[data-qty-id="${id}"]`);
  if (!input) return fallback;
  const row = reorderReport?.rows?.find(r => r.id === id);
  const raw = Math.max(0, Number(input.value) || 0);
  return row?.allow_fractional ? roundQty(raw) : Math.floor(raw);
}

function domCost(id, fallback) {
  const input = document.querySelector(`input[data-cost-id="${id}"]`);
  if (!input || input.value === '') return fallback;
  const raw = Number(input.value);
  return Number.isFinite(raw) && raw >= 0 ? round2(raw) : fallback;
}

// One cell renderer for the est-cost column, used at render time and on live
// edits, so the two can never drift. The "ea" suffix is the unit-cost anchor:
// it shows what the total is based on so the manager can trim the order.
const estCellHtml = (r, qty, unitCost = r.cost_price) => {
  if (unitCost == null) return '—';
  const unit = ` <span class="reorder-unit">${fmtMoney(round2(unitCost))} ea</span>`;
  return `${fmtMoney(round2(qty * unitCost))}${unit}`;
};

function updateReorderSummary() {
  const sumEl = document.getElementById('inv-reorder-summary');
  if (!sumEl) return;
  const rows = reorderReport?.rows || [];
  if (!rows.length) {
    sumEl.textContent = '';
    return;
  }
  let parts = 0, units = 0, cost = 0, hasCost = false;
  for (const r of rows) {
    const q = domQty(r.id, r.suggested_qty);
    if (q > 0) {
      parts++;
      units += q;
      const unitCost = domCost(r.id, r.cost_price);
      if (unitCost != null) {
        hasCost = true;
        cost += q * unitCost;
      }
    }
  }
  if (parts === 0) {
    sumEl.textContent = `${rows.length} sold ${rows.length === 1 ? 'item' : 'items'} · 0 to order`;
    return;
  }
  const cleanUnits = roundQty(units);
  const base = `${parts} ${parts === 1 ? 'part' : 'parts'} · ${cleanUnits} ${cleanUnits === 1 ? 'unit' : 'units'}`;
  sumEl.textContent = hasCost ? `${base} · ${fmtMoney(round2(cost))}` : base;
}

// Keep the money honest while the cashier edits quantities or unit costs.
function updateReorderMoney(inputEl) {
  if (!reorderReport) return;
  updateReorderSummary();
  const targetId = Number(inputEl.dataset.qtyId || inputEl.dataset.costId);
  const row = reorderReport.rows.find(r => r.id === targetId);
  if (!row) return;
  const qty = domQty(row.id, row.suggested_qty);
  const unitCost = domCost(row.id, row.cost_price);
  const estCell = document.querySelector(`[data-est-id="${row.id}"]`);
  if (estCell) estCell.innerHTML = estCellHtml(row, qty, unitCost);
  const group = inputEl.closest('[data-reorder-group]');
  if (!group) return;
  let sum = 0;
  let hasGroupCost = false;
  for (const r of reorderReport.rows) {
    if ((r.supplier || '').trim() !== group.dataset.reorderGroup) continue;
    const rc = domCost(r.id, r.cost_price);
    if (rc != null) {
      hasGroupCost = true;
      sum += domQty(r.id, r.suggested_qty) * rc;
    }
  }
  const sub = group.querySelector('[data-reorder-subtotal]');
  if (sub) sub.textContent = hasGroupCost ? fmtMoney(round2(sum)) : '—';
}

// Plain-text order sheet to paste into a supplier chat (Messenger/Viber).
// Quantities come from the editable inputs; only actionable lines (qty > 0) travel.
function buildReorderText() {
  const groups = reorderGroups(reorderReport);
  return groups.map(g => {
    const lines = [
      `ORDER - ${g.supplier || t('inv.reorder_no_supplier', 'No supplier')} - ${new Date().toLocaleDateString('en-CA')}`,
      ...g.rows
        .map(r => ({ r, qty: domQty(r.id, r.suggested_qty) }))
        .filter(x => x.qty > 0)
        .map(x => `${x.qty}x ${reorderItemName(x.r)}${x.r.sku_barcode ? ` (${x.r.sku_barcode})` : ''}`)
    ];
    if (g.rows.some(r => domCost(r.id, r.cost_price) != null)) {
      const sum = g.rows.reduce((s, r) => {
        const rc = domCost(r.id, r.cost_price);
        return rc != null ? s + domQty(r.id, r.suggested_qty) * rc : s;
      }, 0);
      lines.push(`Est. cost: ${fmtMoney(round2(sum))}`);
    }
    return lines.join('\n');
  }).join('\n\n');
}

async function copyReorderList() {
  if (!reorderReport || !(reorderReport.rows || []).length) {
    showToast(t('inv.reorder_empty', 'No parts sold in this window.'), 'info');
    return;
  }
  const hasAny = reorderGroups(reorderReport).some(g => g.rows.some(r => domQty(r.id, r.suggested_qty) > 0));
  if (!hasAny) {
    showToast(t('inv.reorder_empty', 'No parts sold in this window.'), 'info');
    return;
  }
  const ok = await copyTextSafe(buildReorderText());
  if (ok) {
    showToast(t('inv.reorder_copied', 'Order list copied - paste it to your supplier'), 'success');
  } else {
    showToast('Could not copy - check that the page is focused and try again', 'error');
  }
}

export function exportReorderCsv() {
  if (!reorderReport || !(reorderReport.rows || []).length) {
    showToast(t('inv.reorder_export_empty', 'No items to export in this window.'), 'info');
    return;
  }
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to export reorder sheet', () => exportReorderCsv());
    return;
  }
  const mode = S.shopSettings?.business_type || 'hybrid';
  const slug = PROFILE_TEMPLATE_SLUGS[mode] || 'phone-repair';
  const itemFirst = mode === 'grocery' || mode === 'retail' || mode === 'service' || mode === 'hybrid';
  const headers = itemFirst
    ? ['Item Name', 'Brand', 'Category / Type', 'Barcode', 'Capital', 'Retail Price', 'Wholesale Price', 'Sold', 'Current Stock', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Shelf / Bin']
    : ['Brand', 'Device / Model', 'Part Type', 'Barcode', 'Capital', 'Retail Price', 'Wholesale Price', 'Sold', 'Current Stock', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Shelf / Bin'];
  const rows = [];
  for (const r of reorderReport.rows) {
    rows.push(itemFirst
      ? [
          r.item_name || r.model_name || '',
          r.brand ?? '',
          r.category || r.part_type || '',
          r.sku_barcode ?? '',
          r.cost_price ?? '',
          r.price_retail ?? '',
          r.price_technician ?? '',
          r.qty_sold ?? 0,
          r.stock_quantity ?? 0,
          '',
          r.min_stock_alert ?? '',
          r.supplier ?? '',
          r.location ?? ''
        ]
      : [
          r.brand ?? '',
          r.model_name ?? '',
          r.part_type ?? '',
          r.sku_barcode ?? '',
          r.cost_price ?? '',
          r.price_retail ?? '',
          r.price_technician ?? '',
          r.qty_sold ?? 0,
          r.stock_quantity ?? 0,
          '',
          r.min_stock_alert ?? '',
          r.supplier ?? '',
          r.location ?? ''
        ]);
  }
  const csvEsc = v => {
    let s = String(v ?? '');
    if (/^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-?\d+(\.\d+)?$/.test(s))) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = '\uFEFF' + [headers, ...rows].map(row => row.map(csvEsc).join(',')).join('\r\n') + '\r\n';
  const a = document.createElement('a');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.href = url;
  a.download = `${slug}-reorder-${reorderReport.days}days-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast(t('inv.reorder_export_success', 'Reorder sheet exported.'), 'success');
}

export function matchReorderToSold() {
  if (!reorderReport || !(reorderReport.rows || []).length) {
    showToast(t('inv.reorder_empty', 'No parts sold in this window.'), 'info');
    return;
  }
  for (const r of reorderReport.rows) {
    const input = document.querySelector(`input[data-qty-id="${r.id}"]`);
    if (!input) continue;
    const target = Math.max(Number(r.suggested_qty) || 0, Number(r.qty_sold) || 0);
    input.value = String(r.allow_fractional ? roundQty(target) : Math.floor(target));
    updateReorderMoney(input);
  }
  updateReorderSummary();
}

export async function receiveReorderPrompt(supplierFilter = null) {
  if (receiveInFlight) return;
  if (!reorderReport || !(reorderReport.rows || []).length) {
    showToast(t('inv.reorder_empty', 'No parts sold in this window.'), 'info');
    return;
  }
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to receive reorder stock', () => receiveReorderPrompt(supplierFilter));
    return;
  }
  const sourceRows = supplierFilter !== null
    ? reorderReport.rows.filter(r => (r.supplier || '').trim() === supplierFilter)
    : reorderReport.rows;
  const lines = sourceRows
    .map(r => ({ r, qty: domQty(r.id, r.suggested_qty), unitCost: domCost(r.id, r.cost_price) }))
    .filter(x => x.qty > 0);
  if (!lines.length) {
    showToast(t('inv.reorder_need_qty', 'Set an order quantity above 0 first (use + or Match sold).'), 'info');
    return;
  }
  const totalUnits = roundQty(lines.reduce((s, x) => s + x.qty, 0));
  const totalCost = round2(lines.reduce((s, x) => s + x.qty * (Number(x.unitCost) || 0), 0));
  const scopeLabel = supplierFilter !== null ? ` from ${supplierFilter || t('inv.reorder_no_supplier', 'No supplier')}` : '';
  const ok = await confirmModal(
    `Receive ${totalUnits} unit(s) across ${lines.length} item(s)${scopeLabel} (${fmtMoney(totalCost)} est. capital) into inventory stock?`,
    {
      title: t('inv.reorder_receive_confirm_title', 'Receive reorder stock?'),
      yes: t('inv.reorder_receive_confirm_yes', 'Receive stock')
    }
  );
  if (!ok || receiveInFlight) return;
  receiveInFlight = true;
  const batchId = crypto.randomUUID();
  try {
    const res = await fetch('/api/inventory/receive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: lines.map((x, idx) => ({
          id: x.r.id,
          quantity: x.qty,
          ...(x.unitCost != null ? { unit_cost: Number(x.unitCost) } : {}),
          op_id: `${batchId}-${idx}`
        }))
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not receive stock');
    loadInventoryTable();
    loadPosCatalog();
    loadReorderPanel();
    showToast(`Received ${totalUnits} unit(s) across ${lines.length} item(s)${scopeLabel}.`, 'success');
  } catch (err) {
    showToast(t('inv.reorder_receive_failed', 'Receive failed: {error}').replace('{error}', err.message), 'error');
  } finally {
    receiveInFlight = false;
  }
}

function renderReorderPanel(report) {
  const content = document.getElementById('inv-reorder-content');
  if (!content) return;
  const mode = S.shopSettings?.business_type || 'hybrid';
  const filteredReport = {
    ...report,
    rows: (report?.rows || []).filter(r => itemVisibleInProfile(r, mode))
  };
  reorderReport = filteredReport;
  const groups = reorderGroups(filteredReport);
  if (groups.length === 0) {
    content.innerHTML = `<p class="foot-note p-3">${escHtml(t('inv.reorder_empty', 'No parts sold in this window.'))}</p>`;
    updateReorderSummary();
    return;
  }
  // Staff sessions get est_cost nulled server-side; hide the whole money column
  // instead of showing dashes that say nothing to a cashier.
  const showCost = (filteredReport.rows || []).some(r => r.est_cost != null);
  content.innerHTML = groups.map(g => `
    <div class="reorder-group" data-reorder-group="${escHtml(g.supplier)}">
      <h3 class="reorder-group__head">
        <span>${escHtml(g.supplier || t('inv.reorder_no_supplier', 'No supplier'))}</span>
        <span class="reorder-group__meta">
          <span class="foot-note font-mono">${g.rows.length} ${g.rows.length === 1 ? 'item' : 'items'}</span>
          ${showCost ? `<button type="button" class="btn-mini" data-reorder-receive="${escHtml(g.supplier)}" title="${escHtml(t('inv.reorder_receive_title', "Receive this supplier's items into stock"))}">${escHtml(t('inv.reorder_receive_btn', 'Receive'))}</button>` : ''}
        </span>
      </h3>
      <table class="ptable reorder-table">
        <thead><tr>
          <th data-i18n="inv.reorder_col_item">${t('inv.reorder_col_item', 'Item')}</th>
          <th class="is-mid" data-i18n="inv.reorder_col_sku">${t('inv.reorder_col_sku', 'Barcode')}</th>
          <th class="is-num" data-i18n="inv.reorder_col_sold">${t('inv.reorder_col_sold', 'Sold')}</th>
          <th class="is-num" data-i18n="inv.reorder_col_on_hand">${t('inv.reorder_col_on_hand', 'Current Stock')}</th>
          <th class="is-num" data-i18n="inv.th_min_alert" title="Low-stock alert threshold">${t('inv.th_min_alert', 'Low Stock Alert')}</th>
          <th class="is-num" data-i18n="inv.reorder_col_order">${t('inv.reorder_col_order', 'Order')}</th>
          ${showCost ? `<th class="is-num" data-i18n="inv.reorder_col_cost">${t('inv.reorder_col_cost', 'Est. cost (₱)')}</th>` : ''}
        </tr></thead>
        <tbody>
          ${g.rows.map(r => {
            const qty = Number(r.stock_quantity) || 0;
            const minA = Number(r.min_stock_alert || 0);
            const stCls = qty <= 0 ? ' stock--out' : (qty <= minA ? ' stock--low' : '');
            return `
          <tr>
            <td class="font-medium">
              <span class="block pname__t">${escHtml(r.item_name || r.model_name || reorderItemName(r))}</span>
              <span class="inline-flex flex-wrap items-center gap-1.5 mt-0.5">
                ${r.brand ? `<span class="foot-note uppercase">${escHtml(r.brand)}</span>` : ''}
                ${r.part_type ? `<span class="tag tag--subtle text-xs">${escHtml(r.part_type)}</span>` : ''}
                ${r.location ? `<span class="foot-note">${escHtml(r.location)}</span>` : ''}
              </span>
            </td>
            <td class="is-mid font-mono text-xs">${r.sku_barcode ? escHtml(r.sku_barcode) : '<span class="foot-note">—</span>'}</td>
            <td class="is-num font-mono tabular-nums">${r.qty_sold}</td>
            <td class="is-num"><span class="stock${stCls}">${r.stock_quantity}</span></td>
            <td class="is-num font-mono" style="color: var(--txt-2);">${r.min_stock_alert ?? 0}</td>
            <td class="is-num">
              <div class="reorder-stepper">
                <button type="button" class="reorder-step-btn" data-reorder-step="-1" data-target-id="${r.id}" aria-label="Decrease order quantity for ${escHtml(reorderItemName(r))}">-</button>
                <input type="number" inputmode="${r.allow_fractional ? 'decimal' : 'numeric'}" min="0" step="${r.allow_fractional ? 'any' : '1'}" value="${r.suggested_qty}" data-qty-id="${r.id}"
                  class="reorder-qty"
                  aria-label="${escHtml(t('inv.reorder_col_order', 'Order quantity'))} - ${escHtml(reorderItemName(r))}">
                <button type="button" class="reorder-step-btn" data-reorder-step="1" data-target-id="${r.id}" aria-label="Increase order quantity for ${escHtml(reorderItemName(r))}">+</button>
              </div>
            </td>
            ${showCost ? `<td class="is-num font-mono tabular-nums">
              <div data-est-id="${r.id}">${estCellHtml(r, r.suggested_qty)}</div>
              <input type="number" inputmode="decimal" min="0" step="any" value="${r.cost_price != null ? round2(r.cost_price) : ''}" data-cost-id="${r.id}" class="reorder-cost" aria-label="Unit cost for ${escHtml(reorderItemName(r))}" title="${escHtml(t('inv.reorder_unit_cost_title', 'Edit unit cost before receiving'))}">
            </td>` : ''}
          </tr>`;
          }).join('')}
        </tbody>
        ${showCost ? `<tfoot><tr>
            <td colspan="6" class="text-right font-bold">${escHtml(t('inv.reorder_group_total', 'Est. cost'))}</td>
            <td class="is-num font-mono tabular-nums font-bold" data-reorder-subtotal>${fmtMoney(round2(g.rows.reduce((s, r) => s + (r.est_cost || 0), 0)))}</td>
          </tr></tfoot>` : ''}
      </table>
    </div>`).join('');
  updateReorderSummary();
}

export function refreshInventoryBadge(items = S.inventoryItems) {
  const badge = document.getElementById('nav-lowstock-badge');
  if (!badge) return;
  const mode = S.shopSettings?.business_type || 'hybrid';
  const list = Array.isArray(items) ? items : [];
  const profileItems = list.filter(i => itemVisibleInProfile(i, mode));
  const lowCount = profileItems.filter(isActionableLowStock).length;
  badge.textContent = String(lowCount);
  badge.title = lowCount ? `${lowCount} low or out-of-stock item${lowCount === 1 ? '' : 's'} in current store profile` : '';
  badge.classList.toggle('hidden', !(lowCount > 0));
}

export function isActionableLowStock(item) {
  if (!item || item.archived) return false;
  const q = Number(item.stock_quantity) || 0;
  const min = Number(item.min_stock_alert) || 0;
  return q <= 0 || q <= min;
}

export const TEMPLATE_CATEGORIES = {
  grocery: ['Beverages', 'Canned Goods', 'Snacks & Chips', 'Dairy & Eggs', 'Instant Noodles', 'Rice & Grains', 'Condiments & Sauces', 'Personal Care', 'Household & Cleaning', 'Other'],
  retail: ['Apparel & Clothing', 'Accessories', 'Electronics', 'Footwear', 'Health & Beauty', 'Home & Living', 'Stationery & Office', 'Toys & Hobbies', 'Other'],
  pc: ['Processors (CPU)', 'Motherboards', 'Graphics Cards (GPU)', 'Memory (RAM)', 'Storage (SSD/HDD)', 'Power Supplies (PSU)', 'Cases & Chassis', 'Cooling', 'Peripherals', 'Other'],
  phone: ['LCD Screens', 'Batteries', 'Charging Ports & Flex', 'Back Glass & Housing', 'Cameras & Lenses', 'Speakers & Audio', 'Buttons & Switches', 'Accessories', 'Other'],
  service: ['Hardware Repair', 'Software & Flashing', 'Diagnostics & Cleaning', 'Installation', 'Other']
};

export function renderPartTypeOptions() {
  const sel = document.getElementById('inv-type-filter');
  if (!sel) return;
  const current = sel.value;
  const mode = S.shopSettings?.business_type || 'hybrid';
  const profileItems = S.inventoryItems.filter(i => itemVisibleInProfile(i, mode));

  const catalogTypes = [...new Set(profileItems.map(i => (i.part_type || i.category || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const templateTypes = (TEMPLATE_CATEGORIES[mode] || TEMPLATE_CATEGORIES.retail || []).filter(c => c !== 'Other');
  const types = catalogTypes.length > 0 ? catalogTypes : templateTypes;

  sel.innerHTML = `<option value="" data-i18n="inv.all_types">${escHtml(t('inv.all_types', 'All Categories'))}</option>` +
    types.map(tp => `<option value="${escHtml(tp)}">${escHtml(tp)}</option>`).join('');
  if (types.includes(current)) sel.value = current;
  else sel.value = '';
}

// The inventory tab's brand filter mirrors the POS one: options from the live
// catalog, not the hardcoded launch list. (Archived-only brands drop out —
// the catalog cache excludes them; acceptable edge.)
export function renderInvBrandFilter() {
  const sel = document.getElementById('inv-brand-filter');
  if (!sel) return;
  const current = sel.value;
  const mode = S.shopSettings?.business_type || 'hybrid';
  const profileItems = S.inventoryItems.filter(i => itemVisibleInProfile(i, mode));

  const catalogBrands = [...new Set(profileItems.map(i => (i.brand || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const templateBrands = (TEMPLATE_BRANDS[mode] || TEMPLATE_BRANDS.retail || []).filter(b => b !== 'Other');
  const brands = catalogBrands.length > 0 ? catalogBrands : templateBrands;

  sel.innerHTML = `<option value="" data-i18n="inv.all_brands">${escHtml(t('inv.all_brands', 'All Brands'))}</option>` +
    brands.map(b => `<option value="${escHtml(b)}">${escHtml(b)}</option>`).join('');
  if (brands.includes(current)) sel.value = current;
  else sel.value = '';
}

// Model + Part Type comboboxes for the Add/Edit part modals. Options are read
// live on every open/keystroke, so a brand change re-scopes the model list
// with no extra wiring; typed text always stands (new phones must be enterable).
// No COMBO_MAX cap here: the list is bounded by the shop's own catalog and the
// dropdown already scrolls — capping made a brand's model list look truncated.
export function attachPartCombos({ brandId, modelId, typeId }) {
  const modelInput = document.getElementById(modelId);
  if (modelInput) {
    attachCombo(modelInput, {
      getOptions: q => {
        const brand = document.getElementById(brandId)?.value || '';
        const ql = q.toLowerCase();
        const mode = S.shopSettings?.business_type || 'hybrid';
        const profileItems = S.inventoryItems.filter(i => itemVisibleInProfile(i, mode));
        return [...new Set(profileItems.filter(i => !brand || i.brand === brand).map(i => i.model_name || i.item_name).filter(Boolean))]
          .sort()
          .filter(m => m.toLowerCase().includes(ql));
      },
      renderOption: m => `<span class="combo__name">${escHtml(m)}</span>`,
      renderEmpty: q => `<div class="combo__empty">No saved model${q ? ' matching "' + escHtml(q) + '"' : ' for this brand'} - your text will be saved as new.</div>`
    });
  }
  const typeInput = document.getElementById(typeId);
  if (typeInput) {
    attachCombo(typeInput, {
      getOptions: q => {
        const ql = q.toLowerCase();
        const mode = S.shopSettings?.business_type || 'hybrid';
        const profileItems = S.inventoryItems.filter(i => itemVisibleInProfile(i, mode));
        const catalogTypes = profileItems.map(i => (i.part_type || i.category || '').trim()).filter(Boolean);
        const templateTypes = TEMPLATE_CATEGORIES[mode] || TEMPLATE_CATEGORIES.retail || [];
        return [...new Set([...catalogTypes, ...templateTypes])]
          .sort((a, b) => a.localeCompare(b))
          .filter(t => t.toLowerCase().includes(ql));
      },
      renderOption: t => `<span class="combo__name">${escHtml(t)}</span>`,
      renderEmpty: q => `<div class="combo__empty">No saved category / type${q ? ' matching "' + escHtml(q) + '"' : ''} - your text will be saved as new.</div>`
    });
  }
}

// Inline "SKU already taken" warning for the Add/Edit part forms.
export function attachSkuWarning(inputId, warnId, excludeIdFn) {
  const input = document.getElementById(inputId);
  const warn = document.getElementById(warnId);
  if (!input || !warn) return;
  input.addEventListener('input', () => {
    const sku = input.value.trim();
    const exclude = excludeIdFn ? excludeIdFn() : null;
    warn.classList.toggle('hidden', !(sku && S.inventoryItems.some(i => i.sku_barcode === sku && i.id !== exclude)));
  });
}

export function itemMatchesProfile(item, profile) {
  if (!profile || profile === 'hybrid') return true;

  const b = String(item.brand || '').trim().toLowerCase();
  const m = String(item.model_name || '').trim().toLowerCase();
  const pt = String(item.part_type || '').trim().toLowerCase();
  const cat = String(item.category || '').trim().toLowerCase();
  const name = String(item.item_name || '').trim().toLowerCase();
  const combined = `${b} ${m} ${pt} ${cat} ${name}`;

  const isPcPart = (
    /\b(gpu|cpu|motherboard|mobo|ram|ddr4|ddr5|ddr3|nvme|ssd|hdd|power supply|psu|pc case|cooler|thermal paste|graphics card|processor|geforce|radeon|ryzen|intel core)\b/i.test(combined) ||
    /^(asus|gigabyte|msi|kingston|corsair|amd|intel|deepcool|fantech|western digital|seagate|nvidia|asrock|zotac|palit)$/i.test(b)
  );

  const isPhoneBrand = /^(apple|iphone|samsung|xiaomi|redmi|iredmi|poco|infinix|inifnix|tecno|realme|oppo|vivo|huawei|huawe|honor|itel|pixel|nokia|motorola)$/i.test(b);

  const isPhonePart = (
    /\b(lcd|oled|amoled|incell|screen|touchscreen|flex cable|charging flex|charging board|charging port|camera glass|back cam|front cam|air piece|earpiece|ear piece|center case|midframe|middle frame|power swich|power switch|back cover|back glass|housing|soldering tip)\b/i.test(combined) ||
    ((/\bbatt(?:ery)?\b/i.test(combined)) && (isPhoneBrand || /\b(iphone|iph|galaxy|redmi|iredmi|note|poco|infinix|inifnix|tecno|realme|oppo|vivo|huawei|huawe|samsung|apple|pixel|honor)\b/i.test(combined))) ||
    (!isPcPart && (isPhoneBrand || /^(gx|jk|ca|orig|wf|swich|power swich|charging flex|charging board|air piece|center case)$/i.test(pt)) && !name && !item.allow_fractional)
  );

  if (profile === 'phone') {
    return isPhonePart;
  }
  if (profile === 'pc') {
    if (isPhonePart) return false;
    return isPcPart;
  }
  if (profile === 'grocery') {
    if (isPhonePart) return false;
    if (isPcPart && !/\b(peripherals|mouse|keyboard|cable|usb)\b/i.test(combined)) return false;
    return true;
  }
  if (profile === 'retail') {
    if (isPhonePart) return false;
    return true;
  }
  if (profile === 'service') {
    if (isPhonePart || isPcPart) return false;
    return true;
  }

  return true;
}

// Lane rule: hybrid sees everything; 'shared' spans every lane; a tagged item
// belongs to exactly one lane; untagged legacy rows fall back to keyword guess.
export function itemVisibleInProfile(item, profile) {
  if (!profile || profile === 'hybrid') return true;
  if (item.profile === 'shared') return true;
  if (item.profile) return item.profile === profile;
  return itemMatchesProfile(item, profile);
}

// The catalog renders one page at a time: a 2000-row innerHTML rebuild per
// debounced keystroke stalled the field PC (11-15 audit #20). Metrics and
// bulk selection still run over the full cached array.
let invPage = 0;
const INV_PAGE_SIZE = 100;

function updatePager(total, startIdx, shown) {
  const pager = document.getElementById('inv-pager');
  if (!pager) return;
  if (total <= INV_PAGE_SIZE) { pager.classList.add('hidden'); return; }
  pager.classList.remove('hidden');
  const pageCount = Math.ceil(total / INV_PAGE_SIZE);
  const range = document.getElementById('inv-pager-range');
  const page = document.getElementById('inv-pager-page');
  const prev = document.getElementById('inv-pager-prev');
  const next = document.getElementById('inv-pager-next');
  if (range) range.textContent = `${startIdx + 1}-${startIdx + shown} of ${total}`;
  if (page) page.textContent = `${invPage + 1} / ${pageCount}`;
  if (prev) prev.disabled = invPage === 0;
  if (next) next.disabled = invPage >= pageCount - 1;
}

export function renderInventoryTable(items) {
  S.inventoryRowsCache = items;
  const tbody = document.getElementById('inventory-tbody');
  if (!tbody) return;

  const mode = S.shopSettings?.business_type || 'hybrid';
  const visibleItems = items.filter(item => itemVisibleInProfile(item, mode));

  if (visibleItems.length === 0) {
    const hint = escHtml(t('inv.empty_catalog_hint', 'Adjust the filter, or add a new item to the catalog.'));
    tbody.innerHTML = `
      <tr><td colspan="9">
        <div class="empty">
          <div class="empty__icon"><i class="ph ph-package w-5 h-5"></i></div>
          <div class="empty__title">${escHtml(t('inv.empty_title', 'No items in catalog yet'))}</div>
          <p class="empty__body">${hint}</p>
          <button type="button" class="chip" data-action="open-add-part" data-manager-only>+ ${escHtml(t('inv.add_part', 'Add Item'))}</button>
        </div>
      </td></tr>`;
    updatePager(0, 0, 0);
    updateBulkBar();
    return;
  }

  const pageCount = Math.ceil(visibleItems.length / INV_PAGE_SIZE);
  if (invPage >= pageCount) invPage = pageCount - 1;
  if (invPage < 0) invPage = 0;
  const startIdx = invPage * INV_PAGE_SIZE;
  const pageItems = visibleItems.slice(startIdx, startIdx + INV_PAGE_SIZE);

  tbody.innerHTML = pageItems.map(item => {
    const isOut = item.stock_quantity <= 0;
    const isLow = item.stock_quantity > 0 && item.stock_quantity <= item.min_stock_alert;

    // Price/part editing is manager-only: hide (not just re-prompt) for a
    // plain staff session. Stock adjust and history stay for everyone.
    const canEditParts = !isStaff() || hasElevation();
    const isChecked = selectedPartIds.has(item.id);

    return `
      <tr${item.archived ? ' class="archived-row"' : ''}>
        <td class="w-8 text-center">
          <input type="checkbox" class="inv-row-check checkbox-sm cursor-pointer" data-id="${item.id}"
            aria-label="Select ${escHtml(item.brand)} ${escHtml(item.model_name)} ${escHtml(item.part_type)}"
            ${isChecked ? 'checked' : ''}>
        </td>
        <td>
          <span class="block pname__t">${escHtml(item.item_name || item.model_name)}</span>
          <span class="block foot-note uppercase">${escHtml(item.brand)}</span>
        </td>
        <td>
          <span class="tag tag--subtle font-mono uppercase text-xs">${escHtml(item.part_type)}</span>
          ${item.location ? `<span class="block foot-note mt-0.5">${escHtml(item.location)}</span>` : ''}
        </td>
        <td class="is-num">
          <button type="button" class="cell-btn font-mono" data-action="reveal-cost" title="Click to unlock/view cost prices">${formatCostPrice(item.cost_price)}</button>
        </td>
        <td class="is-num money font-mono">${fmtMoney(Number(item.price_retail))}</td>
        <td class="is-num font-mono font-bold">${fmtMoney(Number(item.price_technician))}</td>
        <td class="is-mid"><span class="stock${isOut ? ' stock--out' : (isLow ? ' stock--low' : '')}">${item.stock_quantity}${item.uom && item.uom !== 'pcs' ? ' ' + escHtml(item.uom) : ''}</span></td>
        <td class="is-mid font-mono" style="color: var(--txt-2);">${item.min_stock_alert ?? 0}</td>
        <td class="is-mid">
          <span class="inv-actions-row">
            ${canEditParts ? `<button data-action="edit-part" data-part-id="${item.id}" class="btn-mini btn-inv-action" title="Edit part / set stock" aria-label="Edit part / set stock">
              <i class="ph ph-pencil-simple w-3.5 h-3.5"></i>
            </button>` : ''}
            <button data-action="adjust-stock" data-part-id="${item.id}" class="btn-mini btn-inv-action" title="Adjust / receive with reason" aria-label="Adjust stock">
              <i class="ph ph-sliders-horizontal w-3.5 h-3.5"></i> Adj
            </button>
            <button data-action="movement-history" data-part-id="${item.id}" class="btn-mini btn-inv-action" title="Stock movement history" aria-label="Stock movement history">
              <i class="ph ph-clock-counter-clockwise w-3.5 h-3.5"></i> Hist
            </button>
            ${canEditParts ? (item.archived
              ? `<button data-action="unarchive-part" data-part-id="${item.id}" class="btn-mini btn-inv-action" title="Restore this part to the active catalog" aria-label="Unarchive part"><i class="ph ph-arrow-u-up-left w-3.5 h-3.5"></i> Unarch</button>`
              : `<button data-action="archive-part" data-part-id="${item.id}" class="btn-mini btn-mini--danger btn-inv-action" title="Archive: hide from catalog and POS, keep stock and history" aria-label="Archive part"><i class="ph ph-archive w-3.5 h-3.5"></i> Arch</button>`) : ''}
            ${canEditParts ? `<button data-action="delete-part" data-part-id="${item.id}" class="btn-mini btn-mini--danger btn-inv-action" title="Delete permanently" aria-label="Delete part"><i class="ph ph-trash w-3.5 h-3.5"></i> Del</button>` : ''}
          </span>
        </td>
      </tr>
    `;
  }).join('');

  updatePager(visibleItems.length, startIdx, pageItems.length);
  updateBulkBar();
}

export const TEMPLATE_BRANDS = {
  grocery: ['Generic', 'Nestle', 'Unilever', 'Coca-Cola', 'Monde Nissin', 'Universal Robina', 'San Miguel', 'Procter & Gamble', 'Other'],
  retail: ['Generic', 'Bench', 'Penshoppe', 'Uniqlo', 'Miniso', 'Nike', 'Adidas', 'Other'],
  pc: ['Generic', 'ASUS', 'Gigabyte', 'MSI', 'Kingston', 'Corsair', 'AMD', 'Intel', 'Western Digital', 'Seagate', 'Deepcool', 'Fantech', 'Logitech', 'Other'],
  phone: ['Apple', 'Samsung', 'Xiaomi', 'Infinix', 'Tecno', 'Realme', 'Oppo', 'Vivo', 'Huawei', 'Other'],
  service: ['Service', 'Other']
};

let currentAddTemplate = 'retail';
let servicePrefillApplied = false;

// Show only the attribute controls relevant to the active store profile and template:
// phone repair & general retail count whole pieces (all hidden), PC tracks serials,
// and grocery/hybrid retail track unit of measure & decimals.
function syncItemAttrVisibility(prefix, { showUom, showSerial, resetHidden = false }) {
  const wrapId = prefix === 'edit' ? 'field-wrap-edit-attrs' : 'field-wrap-item-attrs';
  const uomId = prefix === 'edit' ? 'edit-part-uom' : 'part-uom';
  const fracId = prefix === 'edit' ? 'edit-part-allow-fractional' : 'part-allow-fractional';
  const serialId = prefix === 'edit' ? 'edit-part-track-serial' : 'part-track-serial';

  const uomEl = document.getElementById(uomId);
  const fracEl = document.getElementById(fracId);
  const serialEl = document.getElementById(serialId);
  const wrapEl = document.getElementById(wrapId);

  if (resetHidden && !showUom) {
    if (uomEl) uomEl.value = 'pcs';
    if (fracEl) fracEl.checked = false;
  }
  if (resetHidden && !showSerial && serialEl) serialEl.checked = false;

  uomEl?.closest?.('.field')?.classList?.toggle?.('hidden', !showUom);
  fracEl?.closest?.('.field')?.classList?.toggle?.('hidden', !showUom);
  serialEl?.closest?.('.field')?.classList?.toggle?.('hidden', !showSerial);
  wrapEl?.classList?.toggle?.('hidden', !showUom && !showSerial);
}

export function setAddItemTemplate(tpl) {
  currentAddTemplate = tpl || 'retail';

  ['retail', 'grocery', 'pc', 'phone', 'service'].forEach(k => {
    const btn = document.getElementById(`tpl-btn-${k}`);
    if (btn) btn.classList.toggle('is-active', k === currentAddTemplate);
  });

  const brandSel = document.getElementById('part-brand');
  const brands = TEMPLATE_BRANDS[tpl] || TEMPLATE_BRANDS.retail;
  if (brandSel) {
    brandSel.innerHTML = brands.map(b => `<option value="${escHtml(b)}">${escHtml(b)}</option>`).join('');
    brandSel.value = brands[0];
  }

  const nameInput = document.getElementById('part-name');
  const nameLabel = document.getElementById('label-part-name');
  const modelInput = document.getElementById('part-model');
  const modelLabel = document.querySelector('label[for="part-model"]');
  const typeInput = document.getElementById('part-type');
  const typeLabel = document.querySelector('label[for="part-type"]');
  const costInput = document.getElementById('part-cost');
  const retailInput = document.getElementById('part-retail');
  const techInput = document.getElementById('part-tech');
  const stockInput = document.getElementById('part-stock');
  const skuInput = document.getElementById('part-sku');
  const uomSel = document.getElementById('part-uom');
  const fracCb = document.getElementById('part-allow-fractional');
  const serialCb = document.getElementById('part-track-serial');

  const mode = S.shopSettings?.business_type || 'hybrid';
  const fracEnabled = S.shopSettings?.enable_fractional_qty === '1';
  const serialEnabled = S.shopSettings?.enable_serial_tracking === '1';

  // Clear service preset values whenever switching to a non-service item so
  // "Labor" / "Service" / 999 never leak into phone, PC, grocery, or retail forms.
  if (tpl !== 'service' && (servicePrefillApplied || (modelInput?.value === 'Labor' && typeInput?.value === 'Service'))) {
    if (modelInput && modelInput.value === 'Labor') modelInput.value = '';
    if (typeInput && typeInput.value === 'Service') typeInput.value = '';
    if (costInput && costInput.value === '0') costInput.value = '';
    if (retailInput && retailInput.value === '350') retailInput.value = '';
    if (techInput && techInput.value === '300') techInput.value = '';
    if (stockInput && stockInput.value === '999') stockInput.value = '5';
    servicePrefillApplied = false;
  }

  let showUom = false;
  let showSerial = false;

  if (tpl === 'retail' || tpl === 'grocery') {
    if (nameLabel) nameLabel.innerHTML = 'Product / Item Name *';
    if (nameInput) {
      nameInput.placeholder = tpl === 'grocery'
        ? 'e.g. San Miguel Pale Pilsen 330ml, Alaska Evaporated Milk'
        : 'e.g. Cotton T-Shirt, Wireless Mouse, Canvas Tote Bag';
      nameInput.required = true;
    }
    if (modelLabel) modelLabel.textContent = 'Variant / Size';
    if (modelInput) { modelInput.placeholder = 'e.g. 1.5L, 330ml, Pack of 6'; modelInput.required = false; }
    if (typeLabel) typeLabel.textContent = 'Category / Department *';
    if (typeInput) {
      typeInput.placeholder = tpl === 'grocery'
        ? 'e.g. Beverages, Canned Goods, Snacks, Condiments'
        : 'e.g. Apparel, Accessories, Stationery, Home & Living';
    }
    if (skuInput) skuInput.placeholder = 'e.g. 4800016644408 (Scan Barcode)';
    showUom = fracEnabled;
    showSerial = mode === 'hybrid' ? false : serialEnabled;
    if (uomSel) uomSel.value = 'pcs';
    if (fracCb) fracCb.checked = showUom;
    if (serialCb) serialCb.checked = false;
    nameInput?.focus();
  } else if (tpl === 'pc') {
    if (nameLabel) nameLabel.innerHTML = 'Component / Hardware Name *';
    if (nameInput) { nameInput.placeholder = 'e.g. GeForce RTX 4060 Ventus 2X 8GB OC, Fury 16GB DDR5'; nameInput.required = true; }
    if (modelLabel) modelLabel.textContent = 'Model / Spec *';
    if (modelInput) { modelInput.placeholder = 'e.g. RTX 4060, B650M-A, 1TB NVMe'; modelInput.required = true; }
    if (typeLabel) typeLabel.textContent = 'Component Category *';
    if (typeInput) typeInput.placeholder = 'e.g. GPU, CPU, Motherboard, RAM, SSD, Power Supply, Case';
    if (skuInput) skuInput.placeholder = 'e.g. Serial / Barcode';
    showUom = mode === 'hybrid' ? false : fracEnabled;
    showSerial = serialEnabled;
    if (uomSel) uomSel.value = 'pcs';
    if (fracCb) fracCb.checked = false;
    if (serialCb) serialCb.checked = showSerial;
    nameInput?.focus();
  } else if (tpl === 'phone') {
    if (nameLabel) nameLabel.innerHTML = 'Part Name <span class="field__opt">optional alias</span>';
    if (nameInput) { nameInput.placeholder = 'e.g. iPhone 11 Incell Screen Replacement'; nameInput.required = false; }
    if (modelLabel) modelLabel.textContent = 'Phone Model *';
    if (modelInput) { modelInput.placeholder = 'e.g. iPhone 11, Redmi Note 12, Galaxy A14'; modelInput.required = true; }
    if (typeLabel) typeLabel.textContent = 'Part Type / Screen Spec *';
    if (typeInput) typeInput.placeholder = 'e.g. LCD (OLED), LCD (Incell), Battery 5000mAh, Port Flex';
    if (skuInput) skuInput.placeholder = 'e.g. AP-LCD-11';
    showUom = mode === 'hybrid' ? false : fracEnabled;
    showSerial = mode === 'hybrid' ? false : serialEnabled;
    if (uomSel) uomSel.value = 'pcs';
    if (fracCb) fracCb.checked = false;
    if (serialCb) serialCb.checked = false;
    modelInput?.focus();
  } else if (tpl === 'service') {
    if (nameLabel) nameLabel.innerHTML = 'Service / Job Description *';
    if (nameInput) { nameInput.placeholder = 'e.g. Windows 11 Format + Basic Apps, Screen Replacement Labor, Deep Cleaning'; nameInput.required = true; }
    if (modelLabel) modelLabel.textContent = 'Type / Detail';
    if (modelInput) { modelInput.value = 'Labor'; modelInput.required = false; }
    if (typeLabel) typeLabel.textContent = 'Service Category *';
    if (typeInput) { typeInput.value = 'Service'; typeInput.placeholder = 'e.g. Software, Hardware Labor, Cleaning, Diagnostics'; }
    if (costInput && (!costInput.value || costInput.value === '450')) costInput.value = '0';
    if (retailInput && (!retailInput.value || retailInput.value === '1100')) retailInput.value = '350';
    if (techInput && (!techInput.value || techInput.value === '850')) techInput.value = '300';
    if (stockInput) stockInput.value = '999';
    servicePrefillApplied = true;
    showUom = false;
    showSerial = false;
    if (uomSel) uomSel.value = 'pcs';
    if (fracCb) fracCb.checked = false;
    if (serialCb) serialCb.checked = false;
    nameInput?.focus();
  }

  syncItemAttrVisibility('add', { showUom, showSerial, resetHidden: true });

  const titleSpan = document.querySelector('#add-part-title [data-i18n="part.add_title"]');
  if (titleSpan) {
    const titles = {
      grocery: t('part.add_grocery', 'Add Grocery Item'),
      retail: t('part.add_retail', 'Add Product'),
      pc: t('part.add_pc', 'Add PC Component'),
      phone: t('part.add_phone', 'Add Phone Part'),
      service: t('part.add_service', 'Add Service / Labor')
    };
    titleSpan.textContent = titles[tpl] || t('part.add_title', 'Add Item');
  }
}

export function openAddPartModal() {
  // One key per modal open, like edit and bulk edit: a retry after a lost
  // response must dedup, not mint a duplicate part (11-15 audit #19).
  addPartOpId = crypto.randomUUID();
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to add parts to the catalog', () => openAddPartModal());
    return;
  }
  document.getElementById('form-add-part')?.reset?.();
  document.getElementById('part-sku-warn')?.classList.add('hidden');
  servicePrefillApplied = false;

  const mode = S.shopSettings?.business_type || 'hybrid';
  const isHybrid = mode === 'hybrid';
  const templateBar = document.getElementById('item-template-bar');
  if (templateBar) {
    templateBar.classList.toggle('hidden', !isHybrid);
  }

  let initialTemplate = 'retail';
  if (mode === 'phone' || mode === 'pc' || mode === 'grocery' || mode === 'retail' || mode === 'service') initialTemplate = mode;
  else if (mode === 'hybrid') initialTemplate = currentAddTemplate || 'retail';
  setAddItemTemplate(initialTemplate);
  openModal('modal-add-part');
}

// Slow POST + a second Enter would create the part twice.
let addPartInFlight = false;
let addPartOpId = null;
export async function submitAddPart(e) {
  e.preventDefault();
  const rawName = document.getElementById('part-name')?.value.trim();
  const rawModel = document.getElementById('part-model')?.value.trim();
  const item_name = rawName || null;
  const brand = document.getElementById('part-brand').value || (item_name ? 'General' : '');
  const model_name = rawModel || (item_name ? item_name : '');
  const part_type = document.getElementById('part-type').value.trim() || (item_name ? 'General' : '');
  const category = part_type;
  const uom = document.getElementById('part-uom')?.value || 'pcs';
  const allow_fractional = document.getElementById('part-allow-fractional')?.checked ? 1 : 0;
  const track_serial = document.getElementById('part-track-serial')?.checked ? 1 : 0;
  const cost_price = Number(document.getElementById('part-cost').value);
  const price_retail = Number(document.getElementById('part-retail').value);
  const price_technician = Number(document.getElementById('part-tech').value);
  const stock_quantity = Number(document.getElementById('part-stock').value);
  const min_stock_alert = Number(document.getElementById('part-min-alert').value);
  const sku_barcode = document.getElementById('part-sku').value.trim();
  const supplier = document.getElementById('part-supplier').value.trim();
  const location = document.getElementById('part-location').value.trim();

  // Duplicate guard (client): same brand+model+type can be legit (quality
  // grades), so ask before creating a near-twin row.
  const dup = findPartDuplicate(brand, model_name, part_type);
  if (dup) {
    const ok = await confirmModal(
      `${brand} ${model_name} - ${part_type} already exists with ${dup.stock_quantity} in stock. Create anyway?`,
      { title: 'Duplicate part?', yes: 'Create anyway' });
    if (!ok) return;
  }

  if (addPartInFlight) return;
  addPartInFlight = true;
  try {
    const res = await fetch('/api/inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op_id: addPartOpId || crypto.randomUUID(),
        item_name,
        category,
        uom,
        allow_fractional,
        track_serial,
        brand, model_name, part_type, sku_barcode, supplier, location,
        cost_price, price_retail, price_technician, stock_quantity, min_stock_alert,
        profile: currentAddTemplate
      })
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to create part');
    }
    closeModal('modal-add-part');
    document.getElementById('form-add-part').reset();
    document.getElementById('part-sku-warn')?.classList.add('hidden');
    loadInventoryTable();
    loadPosCatalog();
    showToast(t('inv.part_added_toast', 'Item added to catalog'), 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  } finally {
    addPartInFlight = false;
  }
}

// Case-insensitive brand+model+part_type match against the cached catalog.
export function findPartDuplicate(brand, model_name, part_type, excludeId) {
  const norm = s => String(s || '').trim().toLowerCase();
  return S.inventoryItems.find(i =>
    i.id !== excludeId &&
    norm(i.brand) === norm(brand) &&
    norm(i.model_name) === norm(model_name) &&
    norm(i.part_type) === norm(part_type)) || null;
}

// ---- Adjust / Receive modal (reason + note land in the stock ledger) ----
export function openAdjustStockModal(id) {
  const item = S.inventoryRowsCache.find(i => i.id === id);
  if (!item) return;
  document.getElementById('adjust-part-id').value = id;
  const label = item.item_name || `${item.brand} ${item.model_name} - ${item.part_type}`;
  document.getElementById('adjust-part-name').textContent =
    `${label} (stock: ${item.stock_quantity}${item.uom ? ' ' + item.uom : ''} · Retail ${fmtMoney(item.price_retail)})`;
  const deltaInput = document.getElementById('adjust-delta');
  deltaInput.value = '';
  deltaInput.step = item.allow_fractional ? 'any' : '1';
  deltaInput.inputMode = item.allow_fractional ? 'decimal' : 'numeric';
  document.getElementById('adjust-reason').value = 'receive';
  document.getElementById('adjust-note').value = '';
  openModal('modal-adjust-stock');
}

let adjustInFlight = false;
export async function submitAdjustStock(e) {
  e.preventDefault();
  const id = document.getElementById('adjust-part-id').value;
  const delta = Number(document.getElementById('adjust-delta').value);
  const reason = document.getElementById('adjust-reason').value;
  const note = document.getElementById('adjust-note').value.trim();
  if (adjustInFlight) return;
  adjustInFlight = true;
  try {
    const res = await fetch(`/api/inventory/${id}/adjust-stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta, reason, note, op_id: crypto.randomUUID() })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Stock adjustment failed');
    }
    closeModal('modal-adjust-stock');
    loadInventoryTable();
    loadPosCatalog();
    showToast(`Stock ${delta > 0 ? '+' : ''}${delta} recorded (${reason})`, 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  } finally {
    adjustInFlight = false;
  }
}

// ---- Stock movement history (read-only ledger view) ----
export async function openMovementHistory(id) {
  const item = S.inventoryRowsCache.find(i => i.id === id);
  if (!item) return;
  const label = item.item_name || `${item.brand} ${item.model_name} - ${item.part_type}`;
  document.getElementById('history-part-name').textContent =
    `${label} (current stock: ${item.stock_quantity}${item.uom ? ' ' + item.uom : ''})`;
  const body = document.getElementById('history-body');
  body.innerHTML = '<p class="foot-note">Loading…</p>';
  openModal('modal-movement-history');
  try {
    const res = await fetch(`/api/inventory/${id}/movements`);
    if (!res.ok) throw new Error('Could not load history');
    const moves = await res.json();
    if (moves.length === 0) {
      body.innerHTML = '<p class="foot-note">No stock movements recorded yet.</p>';
      return;
    }
    body.innerHTML = moves.map(m => `
      <div class="flex items-center gap-2" style="padding:6px 0;border-bottom:1px solid var(--line-soft, rgba(148,163,184,.15));">
        <span class="stock${m.delta < 0 ? ' stock--out' : ' stock--low'} font-mono" style="min-width:3rem;">${m.delta > 0 ? '+' : ''}${m.delta}</span>
        <span class="tag">${escHtml(m.reason)}</span>
        ${m.ref ? `<span class="foot-note font-mono">${escHtml(m.ref)}</span>` : ''}
        ${m.note ? `<span class="foot-note">${escHtml(m.note)}</span>` : ''}
        <span class="foot-note font-mono" style="margin-left:auto;">${escHtml(formatDateTime(m.created_at))}</span>
      </div>`).join('');
  } catch (err) {
    body.innerHTML = `<p class="foot-note">${escHtml(err.message)}</p>`;
  }
}

// ---- Archive / Unarchive (soft delete; stock and history stay) ----
// `isArchived` = the item's CURRENT state: true means it is archived and the
// action is Unarchive. Callers pass this from the row's rendered action
// (active rows render "Archive", archived rows render "Unarchive").
export async function archiveInventoryItemPrompt(id, isArchived) {
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to archive parts', () => archiveInventoryItemPrompt(id, isArchived));
    return;
  }
  const item = S.inventoryRowsCache.find(i => i.id === id);
  const label = item ? `${item.brand} ${item.model_name} — ${item.part_type}` : 'This part';
  const ok = await confirmModal(
    isArchived
      ? `${label} will be restored to the active catalog and POS.`
      : `${label} will be hidden from the catalog and POS. Its stock and history are kept.`,
    { title: isArchived ? 'Unarchive part?' : 'Archive part?', yes: isArchived ? 'Unarchive' : 'Archive', danger: !isArchived });
  if (!ok) return;
  try {
    const res = await fetch(`/api/inventory/${id}/${isArchived ? 'unarchive' : 'archive'}`, { method: 'POST' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Archive failed');
    }
    loadInventoryTable();
    loadPosCatalog();
    showToast(isArchived ? 'Part restored to the catalog' : 'Part archived', 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

function buildDeleteConfirmOptions(items) {
  const list = items.filter(Boolean);
  const withSales = list.filter(i => Number(i.sold_count || 0) > 0);
  const totalSales = withSales.reduce((sum, i) => sum + Number(i.sold_count || 0), 0);
  if (list.length <= 1) {
    const item = list[0];
    const label = item ? (item.item_name || `${item.brand} ${item.model_name} - ${item.part_type}`) : 'This item';
    if (totalSales > 0) {
      return {
        message: `${label} has ${totalSales} recorded sale(s). Deleting it removes it from inventory permanently, while past sales receipts and history stay intact.`,
        title: 'Delete item with sales?',
        yes: 'Delete anyway'
      };
    }
    return {
      message: `${label} will be permanently deleted, including its stock ledger.`,
      title: 'Delete item permanently?',
      yes: 'Delete'
    };
  }
  if (withSales.length > 0) {
    return {
      message: `${list.length} item(s) will be permanently deleted, including their stock ledgers. ${withSales.length} of these item(s) have ${totalSales} recorded sale(s); past receipts and sales history stay intact.`,
      title: 'Delete selected items with sales?',
      yes: 'Delete anyway'
    };
  }
  return {
    message: `${list.length} item(s) will be permanently deleted, including their stock ledgers.`,
    title: 'Delete selected items?',
    yes: 'Delete'
  };
}

// ---- Hard delete (unlinks sale_items.inventory_id so receipt snapshots stay intact) ----
export async function deleteInventoryItemPrompt(id) {
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to delete parts', () => deleteInventoryItemPrompt(id));
    return;
  }
  const item = S.inventoryRowsCache.find(i => i.id === id);
  const copy = buildDeleteConfirmOptions([item]);
  const ok = await confirmModal(copy.message, { title: copy.title, yes: copy.yes, danger: true });
  if (!ok) return;
  try {
    const res = await fetch(`/api/inventory/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Delete failed');
    }
    selectedPartIds.delete(id);
    loadInventoryTable();
    loadPosCatalog();
    showToast('Item deleted', 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

export async function bulkDeleteSelectedPrompt() {
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to delete selected items', () => bulkDeleteSelectedPrompt());
    return;
  }
  const ids = getVisibleSelectedIds();
  if (ids.length === 0) {
    showToast(t('bulk.none_selected', 'Select one or more items first'), 'error');
    return;
  }
  const byId = new Map((S.inventoryRowsCache || []).map(i => [Number(i.id), i]));
  const copy = buildDeleteConfirmOptions(ids.map(id => byId.get(Number(id)) || { id }));
  const ok = await confirmModal(copy.message, { title: copy.title, yes: copy.yes, danger: true });
  if (!ok) return;
  try {
    const res = await fetch('/api/inventory/bulk-edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, action: 'delete', op_id: crypto.randomUUID() })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('bulk.failed', 'Bulk edit failed'));
    clearInventorySelection();
    loadInventoryTable();
    loadPosCatalog();
    showToast(`Deleted ${data.updated} item(s).`, 'success');
  } catch (err) {
    showToast(`${t('bulk.failed', 'Bulk edit failed')}: ${err.message}`, 'error');
  }
}

// ---- CSV import (client parse; the server applies every good row and
// reports each refused one by number and reason) ----
// Quoted-CSV state machine: handles quotes, embedded commas/quotes/newlines.
export function parseCsv(rawText) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '');
  // Auto-detect delimiter from the first non-empty line outside quotes so
  // semicolon-separated Excel exports and TSV files parse like standard CSV.
  let delim = ',';
  const firstLineEnd = text.search(/\r?\n/);
  const sampleLine = firstLineEnd >= 0 ? text.slice(0, firstLineEnd) : text;
  let inQ = false, hasComma = false, hasSemi = false, hasTab = false;
  for (let i = 0; i < sampleLine.length; i++) {
    const ch = sampleLine[i];
    if (ch === '"') inQ = !inQ;
    else if (!inQ) {
      if (ch === ',') hasComma = true;
      else if (ch === ';') hasSemi = true;
      else if (ch === '\t') hasTab = true;
    }
  }
  if (!hasComma) {
    if (hasSemi) delim = ';';
    else if (hasTab) delim = '\t';
  }

  const rows = [];
  let row = [], field = '', inQuotes = false;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row); // skip blank lines
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === delim) {
      endField();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else field += c;
  }
  endRow();
  return rows;
}

// Only a name column and a quantity are required: brand and part type fall
// back to "General" server-side, so a sheet missing those columns imports
// instead of being refused outright (client complaint, 2026-11-14).
const IMPORT_REQUIRED = ['model_name'];
const IMPORT_PRICE_COLS = ['cost_price', 'price_retail', 'price_technician'];
let importState = null; // { rows, header } for the mapping preview

// Re-import guard: quantity is a DELTA, so re-importing a corrected file adds
// the already-applied rows again. Remember what landed (per browser) and warn
// when the next preview matches it; the partial-apply list names the rows.
const LAST_IMPORT_KEY = 'techparts_last_import';
function importRowKey(obj) {
  const sku = String(obj.sku_barcode || '').trim().toLowerCase();
  if (sku) return `sku:${sku}`;
  const b = String(obj.brand || '').trim().toLowerCase();
  const m = String(obj.model_name || obj.item_name || '').trim().toLowerCase();
  const t = String(obj.part_type || obj.category || '').trim().toLowerCase();
  return (b || m || t) ? `triple:${b}|${m}|${t}` : null;
}
function importKeysFromRaw(rawRows, auto) {
  const keys = [];
  for (const r of rawRows) {
    const obj = {};
    for (const col of ['sku_barcode', 'brand', 'model_name', 'part_type', 'item_name', 'category']) {
      const idx = auto[col];
      if (idx !== undefined && idx !== -1 && idx != null) obj[col] = String(r[idx] ?? '').trim();
    }
    const k = importRowKey(obj);
    if (k) keys.push(k);
  }
  return keys;
}
function importKeysFromObjects(rowObjs, applied) {
  const keys = [];
  for (const a of Array.isArray(applied) ? applied : []) {
    const obj = rowObjs[a.row - 1];
    if (!obj) continue;
    const k = importRowKey(obj);
    if (k) keys.push(k);
  }
  return keys;
}
function lastImportOverlap(keys) {
  try {
    const last = JSON.parse(localStorage.getItem(LAST_IMPORT_KEY) || 'null');
    if (!last || !Array.isArray(last.keys) || Date.now() - last.at > 7 * 24 * 3600 * 1000) return null;
    const set = new Set(last.keys);
    const count = keys.filter(k => set.has(k)).length;
    return count ? { count, when: new Date(last.at).toLocaleString() } : null;
  } catch (_) { return null; }
}
function rememberImport(keys) {
  try { localStorage.setItem(LAST_IMPORT_KEY, JSON.stringify({ at: Date.now(), keys })); } catch (_) {}
}

export function importCsvFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  (async () => {
    try {
      if (!/\.(csv|xlsx)$/i.test(file.name)) throw new Error('Save this file as .xlsx or .csv first; legacy .xls is not supported.');
      if (file.size > 5 * 1024 * 1024) throw new Error('Import files must be 5 MB or smaller.');
      const isXlsx = /\.xlsx$/i.test(file.name);
      const rows = isXlsx ? await parseXlsx(await file.arrayBuffer()) : parseCsv(await file.text());
      openImportPreview(rows);
    } catch (err) {
      showToast(`Import failed: ${err.message}`, 'error');
    } finally {
      event.target.value = ''; // re-selecting the same file re-fires onchange
    }
  })();
}

// ---- Import preview: shows matched columns and sample rows.
// Anything the server refuses is reported row-wise; the good rows still land.
function ensureImportPreviewModal() {
  if (document.getElementById('modal-import-preview')) return;
  document.body.insertAdjacentHTML('beforeend', `
    <div id="modal-import-preview" class="modal-backdrop fixed inset-0 z-[92] flex items-center justify-center hidden p-4"
      role="dialog" aria-modal="true" aria-labelledby="import-preview-title">
      <div class="modal-card w-full max-w-2xl">
        <div class="modal-card__head"><h3 id="import-preview-title" class="modal-card__title" data-i18n="import.preview_title">${escHtml(t('import.preview_title', 'Confirm import'))}</h3></div>
        <div class="modal-card__body space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p id="import-preview-note" class="foot-note flex-1 min-w-0"></p>
            <button type="button" id="import-toggle-mapper" class="btn-mini shrink-0" data-i18n="import.adjust_columns">${escHtml(t('import.adjust_columns', 'Adjust columns'))}</button>
          </div>
          <div id="import-missing-warning" class="hidden p-2.5 rounded border text-xs" style="border-color: var(--danger); color: var(--danger);"></div>
          <div id="import-column-mapper" class="hidden rounded-lg border border-[var(--line-soft)] bg-[var(--surface-2)] px-3 py-2 text-xs space-y-2">
            <div id="import-mapper-grid" class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 max-h-40 overflow-y-auto pr-1"></div>
            <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--line-soft)]">
              <label class="check text-xs cursor-pointer">
                <input type="checkbox" id="import-map-no-header">
                <span data-i18n="import.no_header_row">${escHtml(t('import.no_header_row', 'First row is an item (no header row)'))}</span>
              </label>
              <button type="button" id="import-download-sample-btn" class="btn-mini" data-i18n="import.choose_template">${escHtml(t('import.choose_template', 'Choose & Download Template'))}</button>
            </div>
          </div>
          <div id="import-reimport-warning" class="hidden p-2.5 rounded border text-xs" style="border-color: var(--warn, #d97706); color: var(--warn, #d97706);"></div>
          <div id="import-swap-warning" class="hidden p-2.5 rounded border text-xs flex items-center justify-between gap-2" style="border-color: var(--warn, #d97706); color: var(--warn, #d97706);"></div>
          <div id="import-table-wrap" class="max-h-56 overflow-auto rounded border border-[var(--line-soft)]">
            <table id="import-preview-table" class="w-full text-xs"></table>
          </div>
          <div id="import-errors" class="hidden rounded border p-2 max-h-32 overflow-auto" style="border-color: var(--danger);"></div>
          <div id="import-applied" class="hidden rounded border p-2 max-h-32 overflow-auto text-xs" style="border-color: var(--line-soft);"></div>
        </div>
        <div class="modal-card__foot">
          <button type="button" id="import-preview-cancel" class="btn-quiet" data-i18n="import.cancel">${escHtml(t('import.cancel', 'Cancel'))}</button>
          <button type="button" id="import-preview-ok" class="btn-primary">${escHtml(t('import.submit_default', 'Import'))}</button>
        </div>
      </div>
    </div>`);

  document.getElementById('import-preview-cancel').addEventListener('click', () => closeModal('modal-import-preview'));
  document.getElementById('import-preview-ok').addEventListener('click', applyImport);
  document.getElementById('import-download-sample-btn')?.addEventListener('click', () => openImportTemplateModal());
  document.getElementById('import-toggle-mapper')?.addEventListener('click', () => {
    document.getElementById('import-column-mapper')?.classList.toggle('hidden');
  });
  const modal = document.getElementById('modal-import-preview');
  modal.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModal('modal-import-preview');
    }
  });
}

export function renderImportPreviewTable() {
  if (!importState) return;
  const { rows, auto } = importState;
  const dataRows = importState.hasHeader === false ? rows : rows.slice(1);
  const swapBox = document.getElementById('import-swap-warning');
  if (swapBox) {
    const uBrands = new Set(dataRows.map(r => String(r[auto.brand] ?? '').trim().toLowerCase()).filter(Boolean)).size;
    const uModels = new Set(dataRows.map(r => String(r[auto.model_name] ?? '').trim().toLowerCase()).filter(Boolean)).size;
    if (auto.brand !== -1 && auto.model_name !== -1 && uBrands > 20 && uBrands > uModels * 2) {
      swapBox.innerHTML = `<span><strong>Brand and Model look swapped</strong> (${uBrands} unique Brands vs ${uModels} Models).</span><button type="button" id="import-swap-btn" class="btn-mini shrink-0">Swap Brand &amp; Model</button>`;
      swapBox.classList.remove('hidden');
      swapBox.querySelector('#import-swap-btn')?.addEventListener('click', () => {
        [importState.auto.brand, importState.auto.model_name] = [importState.auto.model_name, importState.auto.brand];
        const bSel = document.getElementById(`import-col-map-${importState.auto.brand}`);
        const mSel = document.getElementById(`import-col-map-${importState.auto.model_name}`);
        if (bSel) bSel.value = 'brand';
        if (mSel) mSel.value = 'model_name';
        renderImportPreviewTable();
      });
    } else {
      swapBox.innerHTML = '';
      swapBox.classList.add('hidden');
    }
  }

  const previewData = dataRows.slice(0, 4).map(r => {
    const obj = {};
    for (const [col, idx] of Object.entries(auto)) {
      if (idx !== -1) obj[col] = String(r[idx] ?? '').trim();
    }
    return obj;
  });

  const laneLabels = {
    phone: 'Phone Repair', pc: 'PC & Electronics', grocery: 'Grocery & Market',
    retail: 'General Retail', service: 'Service / Labor', hybrid: 'Hybrid (All Profiles)'
  };
  const activeMode = (typeof S !== 'undefined' && S.shopSettings?.business_type) || '';
  const lanePrefix = activeMode && laneLabels[activeMode] ? `[${laneLabels[activeMode]}] ` : '';
  document.getElementById('import-preview-note').textContent =
    `${lanePrefix}${dataRows.length} item(s) ready to import. Quantity changes current stock: positive adds, negative removes, 0 leaves it.`;

  document.getElementById('import-preview-table').innerHTML = `
    <thead>
      <tr class="text-left border-b border-[var(--line-soft)]">
        <th class="px-2 py-1">${escHtml(t('part.brand', 'Brand'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.model', 'Device / Model'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.type', 'Part Type / Category'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.cost', 'Capital'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.retail', 'Retail Price'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.wholesale', 'Wholesale Price'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.stock', 'Stock Count'))}</th>
        <th class="px-2 py-1">${escHtml(t('part.min_alert', 'Low Stock Alert'))}</th>
      </tr>
    </thead>
    <tbody>
      ${previewData.map(p => {
        const hasAlert = p.min_stock_alert !== '' && p.min_stock_alert != null;
        return `
        <tr class="border-b border-[var(--line-soft)]">
          <td class="px-2 py-1">${escHtml(p.brand || '-')}</td>
          <td class="px-2 py-1">${escHtml(p.model_name || p.item_name || '-')}</td>
          <td class="px-2 py-1">${escHtml(p.part_type || p.category || '-')}</td>
          <td class="px-2 py-1 font-mono">${p.cost_price ? '₱' + escHtml(p.cost_price) : '-'}</td>
          <td class="px-2 py-1 font-mono">${p.price_retail ? '₱' + escHtml(p.price_retail) : '-'}</td>
          <td class="px-2 py-1 font-mono">${p.price_technician ? '₱' + escHtml(p.price_technician) : '-'}</td>
          <td class="px-2 py-1 font-mono">${escHtml(p.stock_quantity || '0')}</td>
          <td class="px-2 py-1 font-mono">${hasAlert ? escHtml(p.min_stock_alert) : '3 <span class="tag tag--quiet text-xs">default</span>'}</td>
        </tr>`;
      }).join('')}
    </tbody>`;
}

const IMPORT_HEADER_MAP_KEY = 'techparts_import_header_map';
const IMPORT_MAP_FIELDS = [
  ['model_name', 'Item / Model *'],
  ['stock_quantity', 'Stock Count *'],
  ['brand', 'Brand'],
  ['part_type', 'Part Type / Category'],
  ['sku_barcode', 'SKU / Barcode'],
  ['cost_price', 'Capital'],
  ['price_retail', 'Retail Price'],
  ['price_technician', 'Wholesale Price'],
  ['min_stock_alert', 'Low Stock Alert'],
  ['supplier', 'Supplier'],
  ['location', 'Location'],
  ['uom', 'Unit (UOM)']
];

function loadSavedHeaderMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(IMPORT_HEADER_MAP_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) { return {}; }
}

function saveHeaderMap(headerRow, auto, hasHeader) {
  if (!hasHeader || !Array.isArray(headerRow)) return;
  try {
    const saved = loadSavedHeaderMap();
    for (const [col] of IMPORT_MAP_FIELDS) {
      const idx = auto[col];
      if (idx == null || idx === -1) continue;
      const n = normalizeHeader(headerRow[idx]);
      if (n) saved[n] = col;
    }
    localStorage.setItem(IMPORT_HEADER_MAP_KEY, JSON.stringify(saved));
  } catch (_) {}
}

export function openImportPreview(rawRows) {
  if (!Array.isArray(rawRows) || rawRows.length < 1) {
    showToast('The file has no data rows', 'error');
    return;
  }
  const savedMap = loadSavedHeaderMap();
  const detected = smartDetectSheet(rawRows, savedMap);
  const { rows, header, auto, hasHeader } = detected;

  ensureImportPreviewModal();
  const errBox = document.getElementById('import-errors');
  if (errBox) { errBox.innerHTML = ''; errBox.classList.add('hidden'); }
  importState = { rows, header, op_id: crypto.randomUUID(), applied: false };
  importState.auto = auto;
  importState.hasHeader = hasHeader;

  const warnBox = document.getElementById('import-missing-warning');
  const swapBox = document.getElementById('import-swap-warning');
  const tableWrap = document.getElementById('import-table-wrap');
  const okBtn = document.getElementById('import-preview-ok');
  const mapperWrap = document.getElementById('import-column-mapper');
  const mapperGrid = document.getElementById('import-mapper-grid');
  const noHeaderCb = document.getElementById('import-map-no-header');
  const appliedBox = document.getElementById('import-applied');
  const reimportBox = document.getElementById('import-reimport-warning');
  if (appliedBox) { appliedBox.innerHTML = ''; appliedBox.classList.add('hidden'); }

  const colCount = Math.max(header.length, ...(rows.slice(0, 10).map(r => r.length)));
  const fieldForCol = colIdx => {
    for (const [k] of IMPORT_MAP_FIELDS) {
      if (importState.auto[k] === colIdx) return k;
    }
    return '';
  };
  const buildFieldOpts = (selectedField) => {
    const opts = [`<option value=""${!selectedField ? ' selected' : ''}>(Ignore column)</option>`];
    for (const [k, label] of IMPORT_MAP_FIELDS) {
      opts.push(`<option value="${k}"${selectedField === k ? ' selected' : ''}>${escHtml(label)}</option>`);
    }
    return opts.join('');
  };

  if (mapperGrid) {
    const items = [];
    for (let i = 0; i < colCount; i++) {
      const letter = String.fromCharCode(65 + (i % 26));
      const sample = String(rows[0]?.[i] ?? '').trim();
      const title = sample ? `Col ${letter}: ${sample.slice(0, 26)}` : `Col ${letter}`;
      items.push(`
        <label class="text-[11px] block">
          <span class="block font-semibold mb-0.5 text-[var(--txt-2)] truncate" title="${escHtml(sample)}">${escHtml(title)}</span>
          <select id="import-col-map-${i}" data-col-idx="${i}" class="select-sm w-full text-xs">${buildFieldOpts(fieldForCol(i))}</select>
        </label>`);
    }
    mapperGrid.innerHTML = items.join('');
  }
  if (noHeaderCb) noHeaderCb.checked = !hasHeader;

  const updateMissingAndPreview = () => {
    const dataLen = importState.hasHeader ? rows.length - 1 : rows.length;
    const missing = IMPORT_REQUIRED.filter(col => {
      if (col === 'model_name' && importState.auto.item_name != null && importState.auto.item_name !== -1) return false;
      return importState.auto[col] === -1;
    });
    const ready = missing.length === 0 && dataLen > 0;
    if (warnBox) {
      if (missing.length > 0) {
        warnBox.innerHTML = `<p class="font-semibold">Pick which spreadsheet column is the Item / Model Name below.</p>`;
        warnBox.classList.remove('hidden');
      } else {
        warnBox.innerHTML = '';
        warnBox.classList.add('hidden');
      }
    }
    if (tableWrap) tableWrap.classList.toggle('hidden', !ready);
    if (reimportBox) {
      const sliceStart = importState.hasHeader ? 1 : 0;
      const overlap = ready ? lastImportOverlap(importKeysFromRaw(rows.slice(sliceStart), importState.auto)) : null;
      if (overlap) {
        reimportBox.textContent = `${overlap.count} row(s) match your previous import (${overlap.when}). Quantity is ADDED to current stock: if those rows already landed, remove them from the sheet or set their quantity to 0, or stock doubles.`;
        reimportBox.classList.remove('hidden');
      } else {
        reimportBox.textContent = '';
        reimportBox.classList.add('hidden');
      }
    }
    if (ready) {
      renderImportPreviewTable();
      if (!importState.applied) {
        okBtn.disabled = false;
        okBtn.textContent = `Import ${dataLen} part(s)`;
      }
    } else {
      if (swapBox) { swapBox.innerHTML = ''; swapBox.classList.add('hidden'); }
      document.getElementById('import-preview-note').textContent = dataLen > 0
        ? `${dataLen} data row(s) detected. Choose the Item / Model column below.`
        : 'No data rows found in this file.';
      if (!importState.applied) {
        okBtn.disabled = true;
        okBtn.textContent = t('import.select_column', 'Select column');
      }
    }
  };

  if (mapperGrid) {
    mapperGrid.querySelectorAll('select[data-col-idx]').forEach(sel => {
      sel.addEventListener('change', () => {
        const colIdx = Number(sel.dataset.colIdx);
        const chosenField = sel.value;
        // Clear previous assignment pointing to this spreadsheet column
        for (const [k] of IMPORT_MAP_FIELDS) {
          if (importState.auto[k] === colIdx) importState.auto[k] = -1;
        }
        // If another dropdown held this field, clear it cleanly so mappings stay 1-to-1
        if (chosenField) {
          for (const other of mapperGrid.querySelectorAll('select[data-col-idx]')) {
            if (other !== sel && other.value === chosenField) other.value = '';
          }
          importState.auto[chosenField] = colIdx;
        }
        saveHeaderMap(header, importState.auto, importState.hasHeader);
        updateMissingAndPreview();
      });
    });
  }
  if (noHeaderCb) {
    noHeaderCb.onchange = () => {
      importState.hasHeader = !noHeaderCb.checked;
      updateMissingAndPreview();
    };
  }

  const initialMissing = IMPORT_REQUIRED.filter(col => {
    if (col === 'model_name' && auto.item_name != null && auto.item_name !== -1) return false;
    return auto[col] === -1;
  });
  // Keep the column mapper tucked away unless required matching failed.
  if (mapperWrap) mapperWrap.classList.toggle('hidden', initialMissing.length === 0);

  if (rows.length < 2 && hasHeader && !initialMissing.length) {
    showToast('The file has no data rows', 'error');
    return;
  }

  okBtn.onclick = null;
  updateMissingAndPreview();
  openModal('modal-import-preview');
}

function showImportErrors(messages) {
  const box = document.getElementById('import-errors');
  if (!box) return;
  box.innerHTML = messages.map(m => `<p class="foot-note stock--out">${escHtml(m)}</p>`).join('');
  box.classList.remove('hidden');
}

let importInFlight = false;
async function applyImport() {
  if (importInFlight || importState.applied) return;
  const auto = importState.auto || matchHeaders(importState.header);
  let rows;
  try {
    const rawDataRows = importState.hasHeader === false ? importState.rows : importState.rows.slice(1);
    rows = rawDataRows.map(r => {
      const obj = {};
      for (const [col, hdrIdx] of Object.entries(auto)) {
        if (hdrIdx === -1) continue;
        let v = String(r[hdrIdx] ?? '').trim();
        if (v === '') continue;
        if (IMPORT_PRICE_COLS.includes(col)) v = parseMoney(v);
        else if (col === 'stock_quantity') v = v.replace(/\s*(?:pcs?|pieces?|units?|ea)\s*$/i, '').trim();
        else if (col === 'sku_barcode') v = parseSku(v);
        else if (col === 'profile') v = v.toLowerCase();
        obj[col] = v;
      }
      return obj;
    }).filter(o => Object.keys(o).length);
  } catch (err) {
    showImportErrors([err.message]);
    return;
  }
  if (!rows.length) {
    showImportErrors(['No data rows to import']);
    return;
  }
  const btn = document.getElementById('import-preview-ok');
  btn.disabled = true;
  btn.textContent = 'Importing…';
  importInFlight = true;
  try {
    const res = await fetch('/api/inventory/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows,
        op_id: importState.op_id
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Import failed');
    loadInventoryTable();
    loadPosCatalog();
    const skipped = Array.isArray(data.errors) ? data.errors.length : 0;
    if (data.replayed) {
      closeModal('modal-import-preview');
      showToast('Import was already applied (duplicate submit)', 'success');
    } else if (skipped > 0) {
      // The good rows landed; every refused row is stated here by number and
      // reason. The modal stays open so the list stays readable, and the
      // button becomes a plain Close: re-submitting would double the stock.
      showImportErrors(data.errors);
      const appliedBox = document.getElementById('import-applied');
      if (appliedBox && Array.isArray(data.applied) && data.applied.length) {
        appliedBox.innerHTML = `<p class="font-semibold">Already applied (${data.applied.length} row(s)):</p>`
          + data.applied.map(a => `<p>${escHtml(`Row ${a.row}: ${a.label} (${a.quantity >= 0 ? '+' : ''}${a.quantity})`)}</p>`).join('')
          + `<p class="mt-1 font-semibold">Remove these rows from the sheet or set their quantity to 0 before re-importing. Importing adds quantity to stock again.</p>`;
        appliedBox.classList.remove('hidden');
      }
      rememberImport(importKeysFromObjects(rows, data.applied));
      showToast(`Imported ${data.created + data.updated} part(s), skipped ${skipped}: see the list below`, 'error');
      if (btn) {
        importState.applied = true;
        btn.disabled = false;
        btn.textContent = 'Close';
        btn.onclick = () => { importState.applied = false; closeModal('modal-import-preview'); };
      }
    } else {
      rememberImport(importKeysFromObjects(rows, data.applied));
      closeModal('modal-import-preview');
      showToast(`Import complete: ${data.created} created, ${data.updated} updated`, 'success');
    }
  } catch (err) {
    showImportErrors(err.message.split(' | '));
    showToast('Import failed: fix the highlighted rows and try again', 'error');
    if (btn) {
      btn.disabled = false;
      const dataLen = importState.hasHeader === false ? importState.rows.length : importState.rows.length - 1;
      btn.textContent = `Import ${dataLen} part(s)`;
    }
  } finally {
    importInFlight = false;
  }
}

export function triggerCsvImport() {
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to import inventory', () => triggerCsvImport());
    return;
  }
  document.getElementById('inv-import-file')?.click();
}

function ensureImportTemplateModal() {
  if (document.getElementById('modal-import-template')) return;
  document.body.insertAdjacentHTML('beforeend', `
    <div id="modal-import-template" class="modal-backdrop fixed inset-0 z-[93] flex items-center justify-center hidden p-4"
      role="dialog" aria-modal="true" aria-labelledby="import-template-title">
      <div class="modal-card w-full max-w-md">
        <div class="modal-card__head">
          <h3 id="import-template-title" class="modal-card__title"><i class="ph ph-file-csv w-4 h-4"></i> <span data-i18n="import.tpl_title">${escHtml(t('import.tpl_title', 'Choose Import Template'))}</span></h3>
          <button type="button" id="import-template-x" class="modal-card__x" aria-label="Close">
            <i class="ph ph-x w-4 h-4"></i>
          </button>
        </div>
        <form id="form-import-template" class="modal-card__body space-y-2.5">
          <p class="foot-note" data-i18n="import.tpl_hint">${escHtml(t('import.tpl_hint', 'Select a CSV template to download and fill in Excel or Google Sheets.'))}</p>
          <label class="flex items-start gap-3 p-3 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] cursor-pointer min-h-[44px]">
            <input type="radio" name="import-template-choice" value="simple" checked class="mt-1 shrink-0">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold text-[var(--txt)]" data-i18n="import.tpl_simple_title">${escHtml(t('import.tpl_simple_title', '1. Simple 3-Column Sheet'))}</span>
                <span class="tag tag--pos text-[11px]" data-i18n="import.tpl_default_tag">${escHtml(t('import.tpl_default_tag', 'Default'))}</span>
              </div>
              <p class="foot-note font-mono" data-i18n="import.tpl_simple_cols">${escHtml(t('import.tpl_simple_cols', 'Device / Model · Retail Price · Stock Count'))}</p>
              <p class="foot-note" data-i18n="import.tpl_simple_desc">${escHtml(t('import.tpl_simple_desc', 'Fastest way to list items, retail prices, and stock counts.'))}</p>
            </div>
          </label>
          <label class="flex items-start gap-3 p-3 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] cursor-pointer min-h-[44px]">
            <input type="radio" name="import-template-choice" value="full" class="mt-1 shrink-0">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-semibold text-[var(--txt)]" data-i18n="import.tpl_full_title">${escHtml(t('import.tpl_full_title', '2. Full Store Template'))}</span>
                <span id="import-template-full-badge" class="tag text-[11px]"></span>
              </div>
              <p id="import-template-full-cols" class="foot-note font-mono break-words"></p>
              <p class="foot-note" data-i18n="import.tpl_full_desc">${escHtml(t('import.tpl_full_desc', 'Includes Brand, Capital, Wholesale Price, Barcode, Supplier, and Shelf / Bin.'))}</p>
            </div>
          </label>
          <div class="modal-card__foot px-0 pb-0 pt-2">
            <button type="button" id="import-template-cancel" class="btn-quiet" data-i18n="import.cancel">${escHtml(t('import.cancel', 'Cancel'))}</button>
            <button type="submit" id="import-template-download" class="btn-primary">
              <i class="ph ph-download-simple w-3.5 h-3.5"></i> <span data-i18n="import.tpl_download">${escHtml(t('import.tpl_download', 'Download CSV'))}</span>
            </button>
          </div>
        </form>
      </div>
    </div>`);

  const modal = document.getElementById('modal-import-template');
  document.getElementById('import-template-x')?.addEventListener('click', () => closeModal('modal-import-template'));
  document.getElementById('import-template-cancel')?.addEventListener('click', () => closeModal('modal-import-template'));
  modal?.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModal('modal-import-template');
    }
  });
  document.getElementById('form-import-template')?.addEventListener('submit', e => {
    e.preventDefault();
    const choice = modal.querySelector('input[name="import-template-choice"]:checked')?.value || 'simple';
    downloadImportTemplate(undefined, choice);
    closeModal('modal-import-template');
  });
}

export function openImportTemplateModal() {
  ensureImportTemplateModal();
  const modal = document.getElementById('modal-import-template');
  const activeMode = (typeof S !== 'undefined' && S.shopSettings?.business_type) || 'phone';
  const modeLabels = {
    phone: 'Phone Repair',
    pc: 'PC & Electronics',
    grocery: 'Grocery',
    retail: 'General Retail',
    service: 'Service / Labor',
    hybrid: 'Hybrid'
  };
  const badge = document.getElementById('import-template-full-badge');
  if (badge) badge.textContent = modeLabels[activeMode] || 'Phone Repair';
  const colsEl = document.getElementById('import-template-full-cols');
  const fullHeaders = PROFILE_IMPORT_TEMPLATES[activeMode] || IMPORT_TEMPLATE_HEADERS;
  if (colsEl) colsEl.textContent = fullHeaders.join(' · ');
  const simpleRadio = modal?.querySelector('input[name="import-template-choice"][value="simple"]');
  if (simpleRadio) simpleRadio.checked = true;
  openModal('modal-import-template');
  setTimeout(() => simpleRadio?.focus(), 60);
}

// Friendly plain-English headers with no dummy data rows.
export const PROFILE_TEMPLATE_SLUGS = {
  phone: 'phone-repair',
  pc: 'pc-electronics',
  grocery: 'grocery',
  retail: 'retail',
  service: 'service-labor',
  hybrid: 'hybrid'
};

const SIMPLE_IMPORT_TEMPLATE_HEADERS = ['Device / Model', 'Retail Price', 'Stock Count'];

const IMPORT_TEMPLATE_HEADERS = ['Brand', 'Device / Model', 'Part Type', 'Barcode', 'Capital',
  'Retail Price', 'Wholesale Price', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Shelf / Bin'];

const PROFILE_IMPORT_TEMPLATES = {
  phone: IMPORT_TEMPLATE_HEADERS,
  pc: ['Brand', 'Device / Model', 'Component Type', 'Barcode', 'Capital',
    'Retail Price', 'Wholesale Price', 'Stock Count', 'Low Stock Alert', 'Requires Serial No.', 'Supplier', 'Shelf / Bin'],
  grocery: ['Item Name', 'Brand', 'Category', 'Unit', 'Sell by Weight or Decimal', 'Barcode', 'Capital',
    'Retail Price', 'Wholesale Price', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Shelf / Bin'],
  retail: ['Item Name', 'Brand', 'Category', 'Unit', 'Sell by Weight or Decimal', 'Barcode', 'Capital',
    'Retail Price', 'Wholesale Price', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Shelf / Bin'],
  service: ['Service Name', 'Provider / Brand', 'Category', 'Service Code', 'Capital',
    'Retail Price', 'Wholesale Price', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Bench / Area'],
  hybrid: ['Shop Type', 'Item Name', 'Brand', 'Device / Model', 'Category / Type', 'Unit', 'Sell by Weight or Decimal',
    'Requires Serial No.', 'Barcode', 'Capital', 'Retail Price', 'Wholesale Price', 'Stock Count', 'Low Stock Alert', 'Supplier', 'Shelf / Bin']
};

export function downloadImportTemplate(profileOverride, variant = 'simple') {
  const explicitMode = typeof profileOverride === 'string' && profileOverride ? profileOverride : '';
  const activeMode = explicitMode || (typeof S !== 'undefined' ? (S.shopSettings?.business_type || 'phone') : 'phone');
  const slug = PROFILE_TEMPLATE_SLUGS[activeMode] || 'phone-repair';
  const useFull = variant === 'full';
  const headers = useFull ? (PROFILE_IMPORT_TEMPLATES[activeMode] || IMPORT_TEMPLATE_HEADERS) : SIMPLE_IMPORT_TEMPLATE_HEADERS;
  const csv = [headers].map(row => row.join(',')).join('\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = useFull ? `${slug}-import-template.csv` : `${slug}-simple-import-template.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---- Edit part (modal is in index.html) ----
export function openEditPartModal(id) {
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to edit parts and prices', () => openEditPartModal(id));
    return;
  }
  const item = S.inventoryRowsCache.find(i => i.id === id);
  if (!item) return;

  const mode = S.shopSettings?.business_type || 'hybrid';
  const isServiceItem = /^(service|labor)$/i.test(String(item.brand || '').trim())
    || /^(service|labor)$/i.test(String(item.part_type || '').trim())
    || /^(service|labor)$/i.test(String(item.category || '').trim());
  let tpl = 'retail';
  if (item.profile && TEMPLATE_BRANDS[item.profile]) tpl = item.profile;
  else if (itemMatchesProfile(item, 'phone')) tpl = 'phone';
  else if (itemMatchesProfile(item, 'pc')) tpl = 'pc';
  else if (isServiceItem) tpl = 'service';
  else if (TEMPLATE_BRANDS[mode]) tpl = mode;

  const baseBrands = TEMPLATE_BRANDS[tpl] || TEMPLATE_BRANDS.retail;
  const brandSel = document.getElementById('edit-part-brand');
  const brands = baseBrands.includes(item.brand) ? baseBrands : [item.brand, ...baseBrands];
  brandSel.innerHTML = brands.map(b => `<option value="${escHtml(b)}">${escHtml(b)}</option>`).join('');
  brandSel.value = item.brand;

  const titleSpan = document.querySelector('#edit-part-title [data-i18n="part.edit_title"]');
  if (titleSpan) {
    const editTitles = {
      grocery: t('part.edit_grocery', 'Edit Grocery Item'),
      retail: t('part.edit_retail', 'Edit Product'),
      pc: t('part.edit_pc', 'Edit PC Component'),
      phone: t('part.edit_phone', 'Edit Phone Part'),
      service: t('part.edit_service', 'Edit Service / Labor')
    };
    titleSpan.textContent = editTitles[tpl] || t('part.edit_title', 'Edit Item');
  }

  document.getElementById('edit-part-id').value = item.id;
  if (document.getElementById('edit-part-name')) {
    document.getElementById('edit-part-name').value = item.item_name || '';
  }
  document.getElementById('edit-part-model').value = item.model_name || '';
  document.getElementById('edit-part-type').value = item.part_type || '';
  document.getElementById('edit-part-sku').value = item.sku_barcode || '';
  document.getElementById('edit-part-supplier').value = item.supplier || '';
  document.getElementById('edit-part-location').value = item.location || '';
  document.getElementById('edit-part-cost').value = item.cost_price ?? 0;
  document.getElementById('edit-part-retail').value = item.price_retail ?? 0;
  document.getElementById('edit-part-tech').value = item.price_technician ?? 0;
  document.getElementById('edit-part-stock').value = item.stock_quantity ?? 0;
  document.getElementById('edit-part-min-alert').value = item.min_stock_alert ?? 2;
  if (document.getElementById('edit-part-uom')) {
    document.getElementById('edit-part-uom').value = item.uom || 'pcs';
  }
  if (document.getElementById('edit-part-allow-fractional')) {
    document.getElementById('edit-part-allow-fractional').checked = Number(item.allow_fractional) === 1;
  }
  if (document.getElementById('edit-part-track-serial')) {
    document.getElementById('edit-part-track-serial').checked = Number(item.track_serial) === 1;
  }
  const profileSel = document.getElementById('edit-part-profile');
  if (profileSel) profileSel.value = item.profile || '';

  const fracEnabled = S.shopSettings?.enable_fractional_qty === '1';
  const serialEnabled = S.shopSettings?.enable_serial_tracking === '1';
  const itemHasUom = Number(item.allow_fractional) === 1 || (item.uom && item.uom !== 'pcs');
  const itemHasSerial = Number(item.track_serial) === 1;
  const showUom = tpl === 'service'
    ? itemHasUom
    : (mode === 'hybrid'
      ? ((tpl === 'retail' || tpl === 'grocery') ? fracEnabled || itemHasUom : itemHasUom)
      : fracEnabled || itemHasUom);
  const showSerial = tpl === 'service'
    ? itemHasSerial
    : (mode === 'hybrid'
      ? (tpl === 'pc' ? serialEnabled || itemHasSerial : itemHasSerial)
      : serialEnabled || itemHasSerial);
  syncItemAttrVisibility('edit', { showUom, showSerial });

  document.getElementById('edit-part-sku-warn')?.classList.add('hidden');
  // Stamped at open: the PUT sends it back and the server refuses the save if
  // a sale moved the shelf since this form was filled (stale-form overwrite).
  editPartExpectedStock = item.stock_quantity ?? 0;
  editPartOpId = crypto.randomUUID();

  openModal('modal-edit-part');
}

let editPartInFlight = false;
// Stamped by openEditPartModal, sent with every Apply until the modal closes:
// the shelf count the form was filled from, plus one op key for dedup.
let editPartExpectedStock = null;
let editPartOpId = null;
export async function submitEditPart(e) {
  e.preventDefault();
  const id = Number(document.getElementById('edit-part-id').value);
  const item_name = document.getElementById('edit-part-name')?.value.trim() || null;
  const brand = document.getElementById('edit-part-brand').value || (item_name ? 'General' : '');
  const model_name = document.getElementById('edit-part-model').value.trim() || (item_name ? item_name : '');
  const part_type = document.getElementById('edit-part-type').value.trim() || (item_name ? 'General' : '');
  const category = part_type;
  const uom = document.getElementById('edit-part-uom')?.value || 'pcs';
  const allow_fractional = document.getElementById('edit-part-allow-fractional')?.checked ? 1 : 0;
  const track_serial = document.getElementById('edit-part-track-serial')?.checked ? 1 : 0;

  // Identity moved onto another existing row? Ask before saving the merge.
  const dup = findPartDuplicate(brand, model_name, part_type, id);
  if (dup) {
    const ok = await confirmModal(
      `${brand} ${model_name} - ${part_type} already exists (ID ${dup.id}, ${dup.stock_quantity} in stock). Merge-looking edit - save anyway?`,
      { title: 'Duplicate part?', yes: 'Save anyway' });
    if (!ok) return;
  }

  const prevItem = (S.inventoryRowsCache || []).find(i => Number(i.id) === id)
    || (S.inventoryItems || []).find(i => Number(i.id) === id);
  const newCost = Number(document.getElementById('edit-part-cost').value);
  const newRetail = Number(document.getElementById('edit-part-retail').value);
  const oldCost = Number(prevItem?.cost_price) || 0;
  const oldRetail = Number(prevItem?.price_retail) || 0;
  if (prevItem && oldCost > 0 && Number.isFinite(newCost) && newCost > oldCost * 1.05 && newRetail <= oldRetail) {
    const jumpPct = Math.round(((newCost - oldCost) / oldCost) * 100);
    const ok = await confirmModal(
      `Supplier cost jumped ${fmtMoney(oldCost)} to ${fmtMoney(newCost)} (+${jumpPct}%) while retail stays ${fmtMoney(newRetail)}. Save without raising retail?`,
      { title: 'Supplier Cost Jump Alert', yes: 'Save anyway' }
    );
    if (!ok) return;
  }

  if (editPartInFlight) return;
  editPartInFlight = true;
  try {
    const res = await fetch(`/api/inventory/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        item_name,
        category,
        uom,
        allow_fractional,
        track_serial,
        brand,
        model_name,
        part_type,
        sku_barcode: document.getElementById('edit-part-sku').value.trim(),
        supplier: document.getElementById('edit-part-supplier').value.trim(),
        location: document.getElementById('edit-part-location').value.trim(),
        cost_price: Number(document.getElementById('edit-part-cost').value),
        price_retail: Number(document.getElementById('edit-part-retail').value),
        price_technician: Number(document.getElementById('edit-part-tech').value),
        stock_quantity: Number(document.getElementById('edit-part-stock').value),
        min_stock_alert: Number(document.getElementById('edit-part-min-alert').value),
        profile: document.getElementById('edit-part-profile')?.value || '',
        expected_stock: editPartExpectedStock,
        op_id: editPartOpId
      })
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      // The shelf moved under this form (a concurrent sale): keep the modal
      // open with the fresh row so the manager can decide, instead of
      // resurrecting sold units.
      if (res.status === 409) {
        showToast(data.error || 'Stock changed; reopening the part with the current shelf count.', 'error');
        await loadInventoryTable();
        closeModal('modal-edit-part');
        openEditPartModal(id);
        return;
      }
      throw new Error(data.error || 'Failed to save part');
    }

    closeModal('modal-edit-part');
    loadInventoryTable();
    loadPosCatalog();
    showToast('Part updated', 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  } finally {
    editPartInFlight = false;
  }
}

// -------------------------------------------------------------
// BULK EDIT MODAL
// -------------------------------------------------------------
// BULK EDIT MODAL
// -------------------------------------------------------------
function ensureBulkEditModal() {
  const modal = document.getElementById('modal-bulk-edit');
  if (!modal || modal.dataset.bound) return;
  modal.dataset.bound = '1';

  const actionSel = document.getElementById('bulk-action-type');
  const cancelBtn = document.getElementById('bulk-edit-cancel');
  const form = document.getElementById('form-bulk-edit');

  actionSel.addEventListener('change', () => {
    const act = actionSel.value;
    document.getElementById('bulk-panel-adjust-price').classList.toggle('hidden', act !== 'adjust_price');
    document.getElementById('bulk-panel-fields').classList.toggle('hidden', act !== 'update_fields');
    document.getElementById('bulk-panel-archive').classList.toggle('hidden', act !== 'archive' && act !== 'unarchive');
    document.getElementById('bulk-panel-delete').classList.toggle('hidden', act !== 'delete');
    const infoEl = document.getElementById('bulk-archive-info');
    if (infoEl) {
      if (act === 'archive') {
        infoEl.dataset.i18n = 'bulk.archive_info';
        infoEl.textContent = t('bulk.archive_info', 'Selected parts will be hidden from the active catalog and POS. Stock quantity and ledger history will be preserved.');
      } else if (act === 'unarchive') {
        infoEl.dataset.i18n = 'bulk.unarchive_info';
        infoEl.textContent = t('bulk.unarchive_info', 'Selected parts will be restored to the active catalog and POS.');
      }
    }
  });

  cancelBtn.addEventListener('click', () => closeModal('modal-bulk-edit'));
  modal.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModal('modal-bulk-edit');
    }
    if (e.key === 'Tab') {
      const controls = [...modal.querySelectorAll('input:not(:disabled), select:not(:disabled), button:not(:disabled)')];
      if (!controls.length) return;
      const first = controls[0], last = controls[controls.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  form.addEventListener('submit', submitBulkEdit);
}

let bulkEditInFlight = false;
// One op_id per modal session, reused by every Apply until the modal closes on
// success: a retry after a lost response re-answers instead of moving every
// selected price twice.
let bulkEditOpId = null;
async function submitBulkEdit(e) {
  e.preventDefault();
  if (bulkEditInFlight) return;
  if (selectedPartIds.size === 0) {
    showToast(t('bulk.none_selected', 'Select one or more parts first'), 'error');
    return;
  }
  const action = document.getElementById('bulk-action-type').value;
  const params = {};

  if (action === 'adjust_price') {
    const rawVal = document.getElementById('bulk-price-val').value.trim();
    if (!rawVal || !Number.isFinite(Number(rawVal))) {
      showToast('Enter a valid adjustment value', 'error');
      return;
    }
    params.target = document.getElementById('bulk-price-target').value;
    params.mode = document.getElementById('bulk-price-mode').value;
    params.value = Number(rawVal);
  } else if (action === 'update_fields') {
    const sup = document.getElementById('bulk-supplier').value.trim();
    const loc = document.getElementById('bulk-location').value.trim();
    const minAlert = document.getElementById('bulk-min-alert').value.trim();
    const profile = document.getElementById('bulk-profile')?.value;
    if (sup) params.supplier = sup;
    if (loc) params.location = loc;
    if (minAlert !== '') {
      const parsedAlert = Number(minAlert);
      if (!Number.isInteger(parsedAlert) || parsedAlert < 0) {
        showToast('Min stock alert must be a non-negative whole number', 'error');
        return;
      }
      params.min_stock_alert = parsedAlert;
    }
    if (profile != null && profile !== 'keep') params.profile = profile;
    if (Object.keys(params).length === 0) {
      showToast('Please fill in at least one field to update', 'error');
      return;
    }
  } else if (action === 'delete') {
    const visibleIds = getVisibleSelectedIds();
    const byId = new Map((S.inventoryRowsCache || []).map(i => [Number(i.id), i]));
    const copy = buildDeleteConfirmOptions(visibleIds.map(id => byId.get(Number(id)) || { id }));
    const ok = await confirmModal(copy.message, { title: copy.title, yes: copy.yes, danger: true });
    if (!ok) return;
  }

  const ids = getVisibleSelectedIds();
  if (ids.length === 0) {
    showToast(t('bulk.none_selected', 'Select one or more parts first'), 'error');
    return;
  }

  const submitBtn = document.getElementById('bulk-edit-submit');
  bulkEditInFlight = true;
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = t('bulk.applying', 'Applying...'); }
  try {
    const res = await fetch('/api/inventory/bulk-edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, action, params, op_id: bulkEditOpId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('bulk.failed', 'Bulk edit failed'));
    closeModal('modal-bulk-edit');
    clearInventorySelection();
    loadInventoryTable();
    loadPosCatalog();
    if (data.replayed) {
      showToast(t('bulk.replayed', 'Bulk edit was already applied (duplicate submit)'), 'success');
    } else if (action === 'delete') {
      showToast(`Deleted ${data.updated} item(s).`, 'success');
    } else {
      showToast(`${t('bulk.applied', 'Bulk edit applied to')} ${data.updated} ${t('bulk.parts_count', 'part(s)')}`, 'success');
    }
  } catch (err) {
    showToast(`${t('bulk.failed', 'Bulk edit failed')}: ${err.message}`, 'error');
  } finally {
    bulkEditInFlight = false;
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = t('bulk.apply', 'Apply Changes'); }
  }
}

export function openBulkEditModal() {
  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to bulk edit inventory', () => openBulkEditModal());
    return;
  }
  const ids = getVisibleSelectedIds();
  if (ids.length === 0) {
    showToast(t('bulk.none_selected', 'Select one or more parts first'), 'error');
    return;
  }
  ensureBulkEditModal();
  // Fresh intent per modal session; every Apply inside reuses this id so a
  // lost-response retry resolves to the same op instead of applying twice.
  bulkEditOpId = crypto.randomUUID();
  const badge = document.getElementById('bulk-edit-badge');
  if (badge) badge.textContent = `${ids.length} ${t('common.selected', 'selected')}`;

  document.getElementById('bulk-action-type').value = 'adjust_price';
  document.getElementById('bulk-action-type').dispatchEvent(new Event('change'));
  document.getElementById('bulk-price-val').value = '';
  const bulkProfile = document.getElementById('bulk-profile');
  if (bulkProfile) bulkProfile.value = 'keep';

  openModal('modal-bulk-edit');
}
