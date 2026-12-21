// phone-repair-pos/public/js/views/repairs.js
// Repair ticket queue: the bench list the intake flow never had. Tickets are
// upserted by job reference from the POS (hold, sale, resume); this view
// tracks status, assignment, and pickup.
import { S } from '../state.js';
import { t } from '../i18n.js';
import { copyTextSafe, describeLoadFailure, escHtml, fmtMoney, formatDateTime, showToast, warrantyDays } from '../ui.js';
import { autoPrintSlip, renderPickupReadyNotice, renderPickupFallbackNotice, shopIdentityIsPlaceholder } from '../receipts.js';

const STATUSES = ['intake', 'in_repair', 'ready', 'released', 'cancelled'];
const statusLabel = s => t(`repairs.status_${s}`, s);

let repairsState = { status: '', search: '', wired: false, timer: null, reqSeq: 0, byId: new Map() };

const hasActiveSale = r => Boolean(r?.sale_id) && Number(r?.sale_voided) !== 1;

function parseUtcMs(ts) {
  const s = String(ts || '').trim();
  if (!s) return NaN;
  const norm = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) && !/[Z+-]/.test(s.slice(10)) ? `${s.replace(' ', 'T')}Z` : s;
  return Date.parse(norm);
}

export function buildPickupMessage(r, shopName) {
  const shop = String(shopName || 'TechParts POS').trim() || 'TechParts POS';
  const name = String(r?.customer_name || 'Customer').trim() || 'Customer';
  const device = String(r?.device || 'device').trim() || 'device';
  const total = hasActiveSale(r) && Number(r?.billed_total) > 0
    ? Number(r.billed_total)
    : (Number(r?.estimate) > 0 ? Number(r.estimate) : 0);
  const totalPart = total > 0 ? ` Total: ${fmtMoney(total)}.` : '';
  return `Hi ${name}, your ${device} (Ref ${r?.ref_code || ''}) is ready for pickup at ${shop}.${totalPart} Thank you!`;
}

function warrantyBadgeHtml(r) {
  if (!r?.billed_at || !hasActiveSale(r)) return '';
  const wDays = warrantyDays(S.shopSettings?.warranty_days);
  if (wDays <= 0) return '';
  const startMs = parseUtcMs(r.billed_at);
  if (!Number.isFinite(startMs)) return '';
  const expiryMs = startMs + wDays * 86400000;
  const daysLeft = Math.ceil((expiryMs - Date.now()) / 86400000);
  if (daysLeft > 0) return `<span class="tag tag--pos">${escHtml(t('repairs.warranty_left', 'Warranty {days}d left').replace('{days}', String(daysLeft)))}</span>`;
  return `<span class="tag tag--subtle">${escHtml(t('repairs.warranty_ended', 'Warranty ended'))}</span>`;
}

function sanitizeSmsPhone(raw) {
  const cleaned = String(raw || '').replace(/[^+\d]/g, '');
  return cleaned.replace(/\D/g, '').length >= 7 ? cleaned : '';
}

export async function loadRepairs() {
  const list = document.getElementById('repairs-list');
  if (!list) return;
  const seq = ++repairsState.reqSeq;
  const qs = new URLSearchParams();
  if (repairsState.status) qs.set('status', repairsState.status);
  if (repairsState.search) qs.set('search', repairsState.search);
  let res = null;
  try {
    res = await fetch('/api/repairs?' + qs);
    if (!res.ok) throw new Error('unavailable');
    const data = await res.json();
    if (seq !== repairsState.reqSeq) return;
    renderRepairs(data);
  } catch (err) {
    if (seq !== repairsState.reqSeq) return;
    const reason = (await describeLoadFailure(err, res)) || t('repairs.load_failed_body', 'Load failed; check the server and retry.');
    if (seq !== repairsState.reqSeq) return;
    list.innerHTML = `<div class="empty"><div class="empty__icon"><i class="ph ph-wifi-slash w-5 h-5"></i></div><div class="empty__title">${t('repairs.load_failed_title', 'Repairs unavailable')}</div><p class="empty__body">${escHtml(reason)}</p></div>`;
  }
}

function statusChip(status) {
  const tone = { intake: 'info', in_repair: 'warn', ready: 'pos', released: '', cancelled: '' }[status] || '';
  return `<span class="tag tag--${tone}">${escHtml(statusLabel(status))}</span>`;
}

function renderRepairs(data) {
  const list = document.getElementById('repairs-list');
  if (!list) return;
  const counts = data.counts || {};
  document.querySelectorAll('#repairs-filter [data-status]').forEach(b => {
    const st = b.dataset.status || '';
    const n = st === '' ? STATUSES.reduce((a, s) => a + (counts[s] || 0), 0) - (counts.released || 0) - (counts.cancelled || 0) : (counts[st] || 0);
    const label = st === '' ? t('repairs.filter_open', 'Open') : statusLabel(st);
    b.textContent = st === '' ? `${label} · ${n}` : `${label} ${n}`;
    b.classList.toggle('is-active', repairsState.status === st);
  });

  const rows = data.repairs || [];
  repairsState.byId = new Map(rows.map(r => [String(r.id), r]));
  const shopName = S.shopSettings?.shop_name || 'TechParts POS';
  list.innerHTML = rows.length
    ? rows.map(r => {
      const activeSale = hasActiveSale(r);
      const partsText = activeSale && Array.isArray(r.parts_used) && r.parts_used.length
        ? r.parts_used.map(p => `${p.quantity}x ${p.item_name}`).join(', ')
        : '';
      const displayTotal = activeSale && Number(r.billed_total) > 0 ? Number(r.billed_total) : Number(r.estimate || 0);
      const smsPhone = sanitizeSmsPhone(r.customer_phone);
      const pickupMsg = buildPickupMessage(r, shopName);
      return `
      <div class="kv items-start">
        <div class="min-w-0 flex-1">
          <span class="block font-bold font-mono">${escHtml(r.ref_code)}${activeSale && r.sale_code ? ` <span class="foot-note">· ${escHtml(r.sale_code)}</span>` : ''}</span>
          <span class="block truncate"><strong>${escHtml(r.customer_name)}</strong>${r.customer_phone ? ` <span class="foot-note font-mono">${escHtml(r.customer_phone)}</span>` : ''}</span>
          <span class="block foot-note truncate">${escHtml(r.device || '')}${r.imei ? ` · IMEI ${escHtml(r.imei)}` : ''}</span>
          ${r.issue_note ? `<span class="block foot-note truncate">${escHtml(r.issue_note)}</span>` : ''}
          ${partsText ? `<span class="block foot-note truncate">${escHtml(t('repairs.parts_prefix', 'Parts'))}: ${escHtml(partsText)}</span>` : ''}
          <span class="block foot-note font-mono">${escHtml(formatDateTime(r.updated_at))}${r.assigned_to ? ` · ${escHtml(r.assigned_to)}` : ''}${activeSale ? ` · ${t('repairs.billed', 'billed')}` : ''}</span>
        </div>
        <div class="text-right shrink-0 flex flex-col items-end gap-1">
          ${displayTotal > 0 ? `<span class="font-mono font-bold">${fmtMoney(displayTotal)}</span>` : ''}
          <span class="inline-flex flex-wrap justify-end gap-1">${statusChip(r.status)}${warrantyBadgeHtml(r)}</span>
          <span class="inline-flex flex-wrap justify-end gap-1">
            <button type="button" class="btn-mini" data-action="print-pickup" data-repair-id="${r.id}" data-repair-ref="${escHtml(r.ref_code)}"><i class="ph ph-printer w-3.5 h-3.5"></i> ${t('repairs.print_pickup', 'Pickup slip')}</button>
            <button type="button" class="btn-mini" data-action="copy-pickup" data-repair-id="${r.id}" title="${escHtml(t('repairs.copy_notice_title', 'Copy ready-for-pickup message'))}"><i class="ph ph-copy w-3.5 h-3.5"></i> ${escHtml(t('repairs.copy_notice', 'Copy notice'))}</button>
            ${smsPhone ? `<a class="btn-mini" href="sms:${encodeURIComponent(smsPhone)}?body=${encodeURIComponent(pickupMsg)}" title="${escHtml(t('repairs.sms_title', 'Open SMS app with pickup message'))}"><i class="ph ph-chat-text w-3.5 h-3.5"></i> ${escHtml(t('repairs.sms_btn', 'SMS'))}</a>` : ''}
          </span>
          <label class="sr-only" for="repair-status-${r.id}">${t('repairs.set_status', 'Set status')}</label>
          <select id="repair-status-${r.id}" class="select-sm" data-repair-status="${r.id}" data-prev="${escHtml(r.status)}">
            ${STATUSES.map(s => `<option value="${s}" ${s === r.status ? 'selected' : ''}>${escHtml(statusLabel(s))}</option>`).join('')}
          </select>
        </div>
      </div>`;
    }).join('')
    : `<div class="empty"><div class="empty__icon"><i class="ph ph-wrench w-5 h-5"></i></div><div class="empty__title">${t('repairs.empty_title', 'No repair tickets here')}</div><p class="empty__body">${t('repairs.empty_body', 'Hold a job on the counter or take an intake; it shows up here by reference.')}</p></div>`;
}

export function wireRepairsView() {
  if (repairsState.wired || typeof document === 'undefined') return;
  repairsState.wired = true;
  const filter = document.getElementById('repairs-filter');
  if (filter) filter.addEventListener('click', e => {
    const b = e.target.closest('[data-status]');
    if (!b) return;
    repairsState.status = b.dataset.status;
    loadRepairs();
  });
  const search = document.getElementById('repairs-search');
  if (search) search.addEventListener('input', () => {
    clearTimeout(repairsState.timer);
    repairsState.timer = setTimeout(() => {
      repairsState.search = search.value.trim();
      loadRepairs();
    }, 250);
  });
  const list = document.getElementById('repairs-list');
  if (list) list.addEventListener('click', async e => {
    const copyBtn = e.target.closest('[data-action="copy-pickup"]');
    if (copyBtn) {
      const ticket = repairsState.byId.get(copyBtn.dataset.repairId);
      if (!ticket) return;
      const msg = buildPickupMessage(ticket, S.shopSettings?.shop_name);
      const ok = await copyTextSafe(msg);
      showToast(ok ? t('repairs.copied_toast', 'Pickup notice copied. Paste in Messenger, Viber, or SMS.') : msg, ok ? 'success' : 'info');
      return;
    }
    const btn = e.target.closest('[data-action="print-pickup"]');
    if (!btn) return;
    if (shopIdentityIsPlaceholder()) {
      showToast('Shop identity is still the placeholder. Save real shop details in Settings before printing.', 'error');
      return;
    }
    // The slip states the queue's truth, so only the id rides the request;
    // the server reads the ticket row itself.
    const printState = await autoPrintSlip(
      { kind: 'pickup_ready', repair_id: Number(btn.dataset.repairId) },
      async () => {
        try {
          const res = await fetch('/api/repairs?' + new URLSearchParams({ search: btn.dataset.repairRef }));
          const body = await res.json();
          const ticket = (body.repairs || []).find(x => String(x.id) === btn.dataset.repairId);
          if (ticket) {
            renderPickupReadyNotice(ticket);
            return true;
          }
        } catch (_) {}
        // The fetch failed or the ticket vanished: render a minimal local
        // notice so window.print() never puts the PREVIOUS customer's slip
        // on paper (11-15 audit #11).
        renderPickupFallbackNotice(btn.dataset.repairRef);
        return true;
      }
    );
    if (printState === 'locked') {
      showToast(t('repairs.print_locked', 'A print job is still running; try the pickup slip again in a moment.'), 'info');
    }
  });
  if (list) list.addEventListener('change', async e => {
    const select = e.target.closest('[data-repair-status]');
    if (!select) return;
    const id = select.dataset.repairStatus;
    try {
      const res = await fetch(`/api/repairs/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: select.value })
      });
      if (!res.ok) throw new Error('failed');
      showToast(t('repairs.status_saved', 'Status saved.'), 'success');
      loadRepairs();
    } catch (_) {
      showToast(t('repairs.status_failed', 'Could not save the status.'), 'error');
      select.value = select.dataset.prev; // snap back to the server's truth
      loadRepairs();
    }
  });
}
