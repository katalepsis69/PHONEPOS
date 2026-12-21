import { S } from './state.js';
import { closeModal, confirmModal, copyTextSafe, describeLoadFailure, escHtml, fmtMoney, formatDateTime, inputModal, openModal, showGate, showToast, showSkeleton, syncAppInert } from './ui.js';
import { clearInventorySelection, loadInventoryTable, refreshInventoryBadge, renderInvBrandFilter, renderInventoryMetrics, renderInventoryTable, renderPartTypeOptions, setAddItemTemplate } from './views/inventory.js';
import { syncAppearanceModal } from './theme.js';
import { loadPosCatalog, populateDeviceDatalist, renderBrandChips, renderCategoryOptions, renderPartsTable } from './views/pos.js';
import { applyLanguage, setBusinessProfile, t } from './i18n.js';

// Session / role state. Token lives in memory + sessionStorage (survives F5,
// dies on tab close). Elevation rides the same storage with a 15-min TTL
// (verified server-side on every privileged call), so a manager session
// restored after F5 stays unlocked until the TTL runs out.
// initialized in state.js: S.sessionToken
// initialized in state.js: S.sessionActor
// initialized in state.js: S.elevationToken
// initialized in state.js: S.elevationExpiresAt
// initialized in state.js: S.loginGateResolve
// initialized in state.js: S.loginGateTarget

export const isStaff = () => S.sessionActor?.type === 'staff';
export const hasElevation = () => !!S.elevationToken && Date.now() < S.elevationExpiresAt;

// Manager Authentication State (client convenience flag; the server decides)
// initialized in state.js: S.isManagerUnlocked
// initialized in state.js: S.pendingPinCallback

export function setElevation(token, expiresAt) {
  const wasUnlocked = Boolean(S.isManagerUnlocked);
  S.elevationToken = token || null;
  S.elevationExpiresAt = Number(expiresAt) || 0;
  S.isManagerUnlocked = hasElevation();
  clearTimeout(window._pinLockTimer);
  // Mirror the session token: lives in sessionStorage so an F5 restores it
  // (still 15-min TTL, still verified server-side on every privileged call).
  try {
    if (S.elevationToken) sessionStorage.setItem('pos_elevation', JSON.stringify({ t: S.elevationToken, e: S.elevationExpiresAt }));
    else sessionStorage.removeItem('pos_elevation');
  } catch (_) {}
  if (S.elevationToken) {
    window._pinLockTimer = setTimeout(() => {
      setElevation(null, 0);
      S.costPricesRevealed = false;
      // Re-render so manager-only controls disappear with the elevation.
      if (S.currentTab === 'inventory') loadInventoryTable();
    }, Math.max(0, S.elevationExpiresAt - Date.now()));
    if (!wasUnlocked && S.isManagerUnlocked && S.sessionToken) {
      setTimeout(() => {
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('tp:manager-authenticated'));
        }
      }, 80);
    }
  }
}

export function clearSession() {
  S.sessionToken = null;
  S.sessionActor = null;
  S.elevationToken = null;
  S.elevationExpiresAt = 0;
  S.isManagerUnlocked = false;
  S.costPricesRevealed = false;
  clearTimeout(window._pinLockTimer);
  try { sessionStorage.removeItem('pos_session'); sessionStorage.removeItem('pos_elevation'); } catch (_) {}
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('tp_update_prompted_')) sessionStorage.removeItem(k);
    }
  } catch (_) {}
}

// -------------------------------------------------------------
// SERVER HEALTH PROBE (boot gate)
// -------------------------------------------------------------
// The page can outlive its own backend: the packaged exe self-terminates when
// its kiosk window never heartbeats, and a GUI-subsystem crash shows nothing.
// Without this probe the user was parked at the login gate with every action
// silently failing; now the failure has a face and a retry.
function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(t));
}

export function syncServiceModeUi(flag) {
  S.serviceMode = Boolean(flag);
  const skipBtn = document.getElementById('pin-setup-skip');
  if (skipBtn) {
    skipBtn.classList.toggle('hidden', S.serviceMode);
  }
  const exitBtn = document.getElementById('counter-exit-btn') || document.querySelector('[data-action="shutdown"]');
  if (exitBtn) {
    if (S.serviceMode) {
      exitBtn.title = 'Close POS Window';
      exitBtn.setAttribute?.('aria-label', 'Close POS Window');
      const labelSpan = exitBtn.querySelector?.('.rail-label') || exitBtn.querySelector?.('span');
      if (labelSpan) labelSpan.textContent = 'Close POS';
    } else {
      exitBtn.title = 'Quit / Exit POS';
      exitBtn.setAttribute?.('aria-label', 'Quit or exit POS');
      const labelSpan = exitBtn.querySelector?.('.rail-label') || exitBtn.querySelector?.('span');
      if (labelSpan) labelSpan.textContent = 'Quit';
    }
  }
}

function syncRunningVersionUi(version) {
  if (!version) return;
  const clean = String(version).trim().replace(/^[vV]/, '');
  if (!clean) return;
  S.appVersion = clean;
  const verEl = document.getElementById('update-current-version');
  if (verEl) verEl.textContent = `v${clean}`;
}

export async function probeServer() {
  const overlay = document.getElementById('server-down-overlay');
  const detail = document.getElementById('server-down-detail');
  const show = msg => {
    if (detail && msg) detail.textContent = msg;
    if (overlay) showGate('server-down-overlay');
  };
  const hide = () => {
    overlay?.classList.add('hidden');
    syncAppInert();
  };
  try {
    const res = await fetchWithTimeout('/api/license/status', 5000);
    if (res.status === 403) {
      // Static files are ungated but /api/* enforces a localhost Host/Origin
      // gate: opening the page via the machine name or LAN IP loads fine and
      // then fails on every API call. Name the actual mistake.
      show(`The server refused this address (localhost-only gate). Reopen the app via http://localhost:${window.location.port || '3000'}.`);
      return false;
    }
    if (!res.ok) {
      show(`The POS server answered with HTTP ${res.status}. Restart TechPartsPOS if this persists.`);
      return false;
    }
    const data = await res.json().catch(() => ({}));
    syncServiceModeUi(Boolean(data.service_mode));
    syncRunningVersionUi(data.version);
    hide();
    return true;
  } catch (_) {
    show('The POS server is not answering. Start TechPartsPOS.exe (or start.bat) and try again.');
    return false;
  }
}

// -------------------------------------------------------------
// LOGIN GATE ("Who's on shift?")
// -------------------------------------------------------------
export async function initSessionGate() {
  if (S.sessionToken) {
    try {
      const res = await fetch('/api/auth/session');
      if (res.ok) {
        const data = await res.json();
        S.sessionActor = data.actor;
        hideLoginGate();
        applyRoleVisibility();
        return;
      }
    } catch (_) {}
    clearSession();
  }
  // Block app init (and the app itself) until someone logs in.
  await new Promise(resolve => { S.loginGateResolve = resolve; renderLoginGate(); });
}

// initialized in state.js: S.loginGatePickerInited
export function initLoginGateListeners() {
  if (S.loginGatePickerInited) return;
  const rolePicker = document.getElementById('login-gate-role-picker');
  if (!rolePicker) return;
  S.loginGatePickerInited = true;
  rolePicker.addEventListener('click', e => {
    const manualBtn = e.target.closest('[data-login-manual]');
    if (manualBtn) {
      loginGatePick(null, '', true);
      return;
    }
    const roleBtn = e.target.closest('[data-login-role]');
    if (roleBtn) {
      const role = roleBtn.dataset.loginRole;
      // Manager role: no staffId, goes straight to PIN
      if (role === 'manager') {
        loginGatePick(null, 'Manager', false);
      } else if (role === 'cashier') {
        // Cashier: pick a known staff account (PIN only) from this machine's roster
        renderCashierStaffPicker();
      }
      return;
    }
  });

  // Cashier staff picker: roster buttons carry data-login-staff/data-login-name,
  // read via .dataset like the role buttons above.
  // Also handles the empty-state "Log in as Manager" button (data-login-role="manager-then-staff").
  document.getElementById('login-gate-staff-picker')?.addEventListener('click', e => {
    const roleBtn = e.target.closest('[data-login-role]');
    if (roleBtn && roleBtn.dataset.loginRole === 'manager-then-staff') {
      // Close picker, go to manager PIN entry
      loginGatePick(null, 'Manager', false);
      return;
    }
    const btn = e.target.closest('[data-login-staff]');
    if (!btn) return;
    loginGatePick(btn.dataset.loginStaff === '' ? null : Number(btn.dataset.loginStaff), btn.dataset.loginName, false);
  });
}

// The roster cache is the only pre-login staff source: GET /api/auth/staff
// needs a session, and the login gate runs before anyone has one.
export function renderCashierStaffPicker() {
  let roster = [];
  try { roster = JSON.parse(localStorage.getItem('pos_staff_roster') || '[]'); } catch (_) {}
  const list = document.getElementById('cashier-staff-list');
  if (!list) return;

  document.getElementById('login-gate-role-picker')?.classList.add('hidden');
  document.getElementById('login-gate-staff-picker')?.classList.remove('hidden');
  document.getElementById('login-gate-error')?.classList.add('hidden');

  if (!Array.isArray(roster) || roster.length === 0) {
    list.innerHTML = `
      <div class="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-center space-y-2">
        <p class="text-amber-300 font-medium"><i class="ph ph-warning-circle mr-1"></i>No cashier accounts found yet.</p>
        <p class="text-slate-400">Log in as Manager to add cashiers in Settings → Cashiers.</p>
        <button type="button" class="gate__btn gate__btn--quiet w-full" data-login-role="manager-then-staff">Log in as Manager</button>
      </div>`;
  } else {
    list.innerHTML = roster.map(s => `
      <button type="button" class="gate__btn gate__btn--quiet" data-login-staff="${s.id ?? ''}" data-login-name="${escHtml(s.name)}">
        ${escHtml(s.name)}
      </button>`).join('');
  }
}

export async function renderLoginGate(subText) {
  const gate = document.getElementById('login-gate');
  if (!gate) return;
  const sub = document.getElementById('login-gate-sub');
  if (sub && subText) sub.textContent = subText;
  showGate('login-gate');

  initLoginGateListeners();

  S.loginGateTarget = null;
  const rolePicker = document.getElementById('login-gate-role-picker');
  const pinRow = document.getElementById('login-gate-pin-row');
  pinRow?.classList.add('hidden');
  rolePicker?.classList.remove('hidden');

  document.getElementById('login-gate-forgot-pin')?.classList.add('hidden');
  document.getElementById('login-gate-no-recovery')?.classList.add('hidden');

  // BUG FIX: Clear any previous error when re-rendering the gate
  const errEl = document.getElementById('login-gate-error');
  if (errEl) errEl.classList.add('hidden');

}

// Delegated listener: names never enter a JS string context (inline onclick
// attributes are HTML-entity-decoded before JS parsing — quoted names broke
// the button, crafted names ran arbitrary code).
export function loginGatePick(staffId, name, isManual = false) {
  S.loginGateTarget = { staffId, name, isManual };
  document.getElementById('login-gate-role-picker')?.classList.add('hidden');
  document.getElementById('login-gate-staff-picker')?.classList.add('hidden');
  const pinRow = document.getElementById('login-gate-pin-row');
  pinRow?.classList.remove('hidden');
  const who = document.getElementById('login-gate-who');
  const nameInput = document.getElementById('login-gate-name-input');

  // BUG FIX: Clear error and old values before showing PIN row
  const err = document.getElementById('login-gate-error');
  if (err) err.classList.add('hidden');

  const isManager = !isManual && staffId === null;
  const forgotBtn = document.querySelector('[data-action="forgot-pin-open"]');
  if (forgotBtn) forgotBtn.classList.toggle('hidden', !isManager);
  document.getElementById('login-gate-forgot-pin')?.classList.add('hidden');
  document.getElementById('login-gate-no-recovery')?.classList.add('hidden');

  if (isManual) {
    if (who) who.textContent = 'Staff Login';
    if (nameInput) {
      nameInput.classList.remove('hidden');
      nameInput.value = '';
      // BUG FIX: Increased delay to ensure DOM is ready
      setTimeout(() => nameInput.focus(), 100);
    }
  } else {
    if (who) who.textContent = `PIN for ${name}`;
    if (nameInput) nameInput.classList.add('hidden');
    const input = document.getElementById('login-gate-pin');
    if (input) { input.value = ''; setTimeout(() => input.focus(), 100); }
  }
}

export function loginGateBack() {
  const pinInput = document.getElementById('login-gate-pin');
  if (pinInput) pinInput.value = '';
  const nameInput = document.getElementById('login-gate-name-input');
  if (nameInput) nameInput.value = '';
  S.loginGateTarget = null;

  // BUG FIX: Clear error when going back
  const err = document.getElementById('login-gate-error');
  if (err) err.classList.add('hidden');

  document.getElementById('login-gate-forgot-pin')?.classList.add('hidden');
  document.getElementById('login-gate-no-recovery')?.classList.add('hidden');
  document.getElementById('login-gate-pin-row')?.classList.add('hidden');
  document.getElementById('login-gate-staff-picker')?.classList.add('hidden');
  document.getElementById('login-gate-role-picker')?.classList.remove('hidden');
}

export async function openForgotPinPanel() {
  const forgotPanel = document.getElementById('login-gate-forgot-pin');
  const noRecoveryPanel = document.getElementById('login-gate-no-recovery');
  const errorEl = document.getElementById('recover-error');
  if (errorEl) errorEl.classList.add('hidden');

  try {
    const res = await fetch('/api/auth/recovery-status');
    const data = await res.json().catch(() => ({}));
    if (data.configured) {
      noRecoveryPanel?.classList.add('hidden');
      forgotPanel?.classList.remove('hidden');
      const pwInput = document.getElementById('recover-pw');
      if (pwInput) {
        pwInput.value = '';
        setTimeout(() => pwInput.focus(), 100);
      }
      const newPinInput = document.getElementById('recover-new-pin');
      if (newPinInput) newPinInput.value = '';
      const confPinInput = document.getElementById('recover-confirm-pin');
      if (confPinInput) confPinInput.value = '';
    } else {
      forgotPanel?.classList.add('hidden');
      noRecoveryPanel?.classList.remove('hidden');
    }
  } catch (err) {
    if (errorEl) {
      errorEl.textContent = 'Cannot reach the POS server.';
      errorEl.classList.remove('hidden');
    }
  }
}

export function closeForgotPinPanel() {
  document.getElementById('login-gate-forgot-pin')?.classList.add('hidden');
  document.getElementById('login-gate-no-recovery')?.classList.add('hidden');
  const input = document.getElementById('login-gate-pin');
  if (input) setTimeout(() => input.focus(), 50);
}

export async function submitRecoveryPinReset() {
  const pwInput = document.getElementById('recover-pw');
  const newPinInput = document.getElementById('recover-new-pin');
  const confPinInput = document.getElementById('recover-confirm-pin');
  const errEl = document.getElementById('recover-error');

  const fail = msg => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    }
  };

  const recoveryPassword = (pwInput?.value || '').trim();
  const newPin = (newPinInput?.value || '').trim();
  const confirmPin = (confPinInput?.value || '').trim();

  if (!recoveryPassword) return fail('Please enter your recovery password.');
  if (!/^\d{4,}$/.test(newPin)) return fail('New PIN must be at least 4 digits.');
  if (newPin === '1234') return fail('Choose a PIN other than 1234.');
  if (newPin !== confirmPin) return fail('The two PINs do not match.');

  try {
    const res = await fetch('/api/auth/recover-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recovery_password: recoveryPassword, new_pin: newPin })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return fail(data.error || 'Failed to reset PIN.');
    }
    if (!data.token) return fail('Recovery failed: invalid response.');

    S.sessionToken = data.token;
    try { sessionStorage.setItem('pos_session', S.sessionToken); } catch (_) {}
    S.sessionActor = data.actor;
    if (data.elevationToken) setElevation(data.elevationToken, data.expiresAt);
    pinSetupPinChanged = false;

    if (pwInput) pwInput.value = '';
    if (newPinInput) newPinInput.value = '';
    if (confPinInput) confPinInput.value = '';
    const loginPinInput = document.getElementById('login-gate-pin');
    if (loginPinInput) loginPinInput.value = '';

    closeForgotPinPanel();
    hideLoginGate();
    applyRoleVisibility();

    const resolve = S.loginGateResolve;
    S.loginGateResolve = null;
    if (resolve) {
      resolve();
    } else {
      window.location.reload();
    }
    showToast('Manager PIN reset successfully. Logged in as Manager.', 'success');
  } catch (err) {
    fail('Cannot reach the POS server.');
  }
}

let isLoginSubmitting = false;

export async function submitLoginPin() {
  if (isLoginSubmitting || !S.loginGateTarget) return;
  const inputEl = document.getElementById('login-gate-pin');
  const errorEl = document.getElementById('login-gate-error');
  const nameField = document.getElementById('login-gate-name-input');
  inputEl?.removeAttribute('aria-invalid');
  nameField?.removeAttribute('aria-invalid');
  const fail = (msg, fld) => {
    if (errorEl) { errorEl.textContent = msg; errorEl.classList.remove('hidden'); }
    (fld || inputEl)?.setAttribute('aria-invalid', 'true');
  };

  let staffName = null;
  if (S.loginGateTarget.isManual) {
    staffName = (document.getElementById('login-gate-name-input')?.value || '').trim();
    if (!staffName) return fail('Please enter your staff name', nameField);
  }

  const pin = (inputEl?.value || '').trim();
  if (!pin) return fail('Please enter the PIN');

  try {
    isLoginSubmitting = true;
    const payload = S.loginGateTarget.isManual
      ? { staffName, pin }
      : (S.loginGateTarget.staffId !== null ? { staffId: S.loginGateTarget.staffId, pin } : { pin });
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Name the failure mode instead of a blanket "Login failed": a 400 with
      // a message is server-surfaced (lockout, malformed body); a 403 is the
      // localhost Host/Origin gate, which means the page was opened by the
      // wrong address — a wrong PIN has nothing to do with it.
      if (res.status === 403) {
        return fail(`${data.error || 'Request blocked'} — open the app via http://localhost:${window.location.port || '3000'}`);
      }
      return fail(data.error || 'Login failed');
    }
    if (!data.token) return fail('Incorrect PIN');

    S.sessionToken = data.token;
    try { sessionStorage.setItem('pos_session', S.sessionToken); } catch (_) {}
    S.sessionActor = data.actor;
    if (data.elevationToken) setElevation(data.elevationToken, data.expiresAt); // manager login = fresh PIN entry
    if (inputEl) inputEl.value = '';

    // Remember staff who have used this machine — the login gate's cashier
    // picker reads this cache (pre-login, the roster API needs a session).
    if (data.actor?.type === 'staff' && data.actor.id && data.actor.name) {
      try {
        const cached = JSON.parse(localStorage.getItem('pos_staff_roster') || '[]');
        if (!cached.some(s => s.id === data.actor.id)) {
          cached.push({ id: data.actor.id, name: data.actor.name });
          localStorage.setItem('pos_staff_roster', JSON.stringify(cached));
        }
      } catch (_) {}
    }

    hideLoginGate();
    applyRoleVisibility();
    const resolve = S.loginGateResolve;
    S.loginGateResolve = null;
    if (resolve) {
      resolve(); // first boot: app init continues under the session
    } else {
      // Session died mid-run (PIN changed elsewhere): views hold stale data.
      window.location.reload();
    }
    showToast(`Logged in as ${data.actor.name}`, 'info');
  } catch (err) {
    // TypeError is what fetch throws for network-level failure (refused /
    // unreachable / aborted). Say the server is down — do not let the user
    // believe their PIN was wrong and burn the lockout retrying.
    if (err instanceof TypeError) {
      fail('Cannot reach the POS server — it may have stopped. Restart TechPartsPOS.');
    } else {
      fail(`Login failed: ${err?.message || 'unknown error'}`);
    }
  } finally {
    isLoginSubmitting = false;
  }
}

export function hideLoginGate() {
  document.getElementById('login-gate')?.classList.add('hidden');
  syncAppInert();
}

export async function doLogout() {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (_) {}
  clearSession();
  window.location.reload(); // cleanest: every view re-renders behind the gate
}

// Hide (not just re-prompt) manager-only controls for staff sessions.
export function applyRoleVisibility() {
  document.querySelectorAll('[data-manager-only]').forEach(el => {
    el.classList.toggle('hidden', isStaff());
  });
  const shift = document.getElementById('store-card-shift');
  if (shift && S.sessionActor) {
    shift.textContent = `${S.sessionActor.name} · on shift`;
    fetch('/api/shifts').then(r => r.json()).then(shifts => {
      const open = (Array.isArray(shifts) ? shifts : []).find(s => s.status === 'open');
      if (shift) {
        if (open) shift.textContent = `Drawer #${open.id} OPEN · ${open.staff_name || S.sessionActor.name}`;
        else shift.textContent = `Drawer CLOSED · ${S.sessionActor.name}`;
      }
    }).catch(() => {});
  }
}

// -------------------------------------------------------------
// SHOP SETTINGS & GCASH QR
// -------------------------------------------------------------
export async function loadShopSettings() {
  try {
    const res = await fetch('/api/settings');
    if (res.ok) {
      const data = await res.json();
      S.shopSettings = { ...S.shopSettings, ...data };
      S.recoveryConfigured = Boolean(data.recovery_password_configured);
      S.shopSettingsUnavailable = false;
      hideSettingsBanner();
      updateGcashUiDisplays();
      applyBusinessModeUi();
      enforcePinSetup();
      syncRecoveryStatusUi();
      return;
    }
  } catch (err) {
    console.error('Failed to load shop settings:', err);
  }
  // Fetch failed or answered non-ok: the counter is running on the built-in
  // placeholder identity, so say so persistently (a 3s toast dies, a demo
  // GCash number on a receipt does not).
  S.shopSettingsUnavailable = true;
  showSettingsBanner();
}

function showSettingsBanner() {
  let el = document.getElementById('settings-banner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'settings-banner';
    el.setAttribute('role', 'alert');
    el.className = 'settings-banner';
    el.textContent = 'Shop settings could not be loaded. Receipts would print placeholder shop details. Fix the connection or check pos-server.log, then reload.';
    document.body.prepend(el);
  }
  el.classList.remove('hidden');
}

function hideSettingsBanner() {
  document.getElementById('settings-banner')?.classList.add('hidden');
}

export function updateShopBrandUi() {
  const brandName = S.shopSettings.gcash_name || 'TechParts POS';
  const brandNumber = S.shopSettings.gcash_number || '09xx-xxx-xxxx';

  const railName = document.getElementById('rail-shop-name') || document.querySelector('.rail-word');
  if (railName) railName.textContent = brandName;

  // The rail subtitle is owned by applyLanguage through PROFILE_VOCAB's
  // nav.rail_sub; overriding it here with a literal would flip it back to
  // English on every Settings open in Tagalog mode.

  document.title = S.shopSettings.gcash_name ? `${S.shopSettings.gcash_name} — POS` : 'TechParts POS — repair counter';

  const loginGateShop = document.getElementById('login-gate-shop-name');
  if (loginGateShop) {
    loginGateShop.textContent = S.shopSettings.gcash_name || '';
    loginGateShop.classList.toggle('hidden', !S.shopSettings.gcash_name);
  }

  ['pos-gcash-shop-name', 'modal-gcash-name'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = S.shopSettings.gcash_name || 'GCash Payment';
  });
  ['pos-gcash-shop-number', 'modal-gcash-number'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = brandNumber;
  });

  const qrSrc = S.shopSettings.gcash_qr_url || generateFallbackQrSvg();
  const thumbImg = document.getElementById('pos-gcash-qr-thumb');
  const largeImg = document.getElementById('large-gcash-qr-img');
  if (thumbImg) thumbImg.src = qrSrc;
  if (largeImg) largeImg.src = qrSrc;

  // Sync settings inputs
  const inputs = {
    'settings-gcash-name': S.shopSettings.gcash_name,
    'settings-owner-name': S.shopSettings.owner_name,
    'settings-shop-address': S.shopSettings.shop_address,
    'settings-gcash-number': S.shopSettings.gcash_number,
    'settings-gcash-qr': S.shopSettings.gcash_qr_url,
    'settings-footer-note': S.shopSettings.shop_footer_note,
    'settings-warranty-days': S.shopSettings.warranty_days,
    'settings-warranty-policy': S.shopSettings.warranty_policy_text,
    'settings-paper-width': S.shopSettings.receipt_paper_width || '80mm',
    'settings-print-mode': S.shopSettings.print_mode || 'auto',
    'settings-template': S.shopSettings.receipt_template || 'standard',
    'settings-item-rows': S.shopSettings.receipt_item_rows || 'auto',
    'settings-sync-url': S.shopSettings.sync_url || DEFAULT_CLOUD_URL,
    'settings-settle-threshold': S.shopSettings.settle_elevation_threshold,
    'settings-shift-variance': S.shopSettings.shift_variance_threshold,
    'settings-business-type': S.shopSettings.business_type || 'hybrid',
    'topbar-profile-switcher': S.shopSettings.business_type || 'hybrid'
  };
  for (const [id, val] of Object.entries(inputs)) {
    const el = document.getElementById(id);
    if (el && typeof val !== 'undefined') el.value = val || '';
  }
  const benchCb = document.getElementById('settings-enable-service-bench');
  if (benchCb) benchCb.checked = S.shopSettings.enable_service_bench !== '0';
  const fracCb = document.getElementById('settings-enable-fractional-qty');
  if (fracCb) fracCb.checked = S.shopSettings.enable_fractional_qty === '1';
  const serCb = document.getElementById('settings-enable-serial-tracking');
  if (serCb) serCb.checked = S.shopSettings.enable_serial_tracking === '1';

  syncQrStatusUi(S.shopSettings.gcash_qr_url);
  updateStorePresetSummary(S.shopSettings.business_type || 'hybrid');
}

function updateStorePresetSummary(preset) {
  const el = document.getElementById('settings-profile-summary');
  if (!el) return;
  const map = {
    phone: ['profile.workflow_phone', 'Phone parts catalog|Repair bench & claim stub|Integer stock'],
    pc: ['profile.workflow_pc', 'PC & electronics catalog|Repair bench & claim stub|Serial tracking'],
    grocery: ['profile.workflow_grocery', 'Grocery & dry goods|Fractional weights / qty|Direct counter checkout'],
    retail: ['profile.workflow_retail', 'General retail catalog|Direct counter checkout|Barcode labels'],
    service: ['profile.workflow_service', 'Service & labor catalog|Repair bench & claim stub|Fee & labor items'],
    hybrid: ['profile.workflow_hybrid', 'All categories|Repair bench|Fractional qty|Serial tracking']
  };
  const [key, fallback] = map[preset] || map.hybrid;
  const chips = t(key, fallback).split('|');
  el.innerHTML = `<span class="font-semibold text-[var(--txt-2)] mr-1">${escHtml(t('profile.workflow_label', 'Enabled workflow:'))}</span>` +
    chips.map(c => `<span class="tag">${escHtml(c)}</span>`).join('');
}

export function applyBusinessPreset(preset) {
  const benchCb = document.getElementById('settings-enable-service-bench');
  const fracCb = document.getElementById('settings-enable-fractional-qty');
  const serCb = document.getElementById('settings-enable-serial-tracking');
  if (!benchCb || !fracCb || !serCb) return;
  if (preset === 'grocery') {
    benchCb.checked = false;
    fracCb.checked = true;
    serCb.checked = false;
  } else if (preset === 'pc') {
    benchCb.checked = true;
    fracCb.checked = false;
    serCb.checked = true;
  } else if (preset === 'phone' || preset === 'service') {
    benchCb.checked = true;
    fracCb.checked = false;
    serCb.checked = false;
  } else if (preset === 'retail') {
    benchCb.checked = false;
    fracCb.checked = false;
    serCb.checked = false;
  } else {
    // hybrid
    benchCb.checked = true;
    fracCb.checked = true;
    serCb.checked = true;
  }
  if (typeof updateStorePresetSummary === 'function') updateStorePresetSummary(preset);
}

export function applyBusinessModeUi() {
  const mode = S.shopSettings?.business_type || 'hybrid';
  const topSwitcher = document.getElementById('topbar-profile-switcher');
  if (topSwitcher) topSwitcher.value = mode;
  const settingsType = document.getElementById('settings-business-type');
  if (settingsType) settingsType.value = mode;
  if (typeof updateStorePresetSummary === 'function') updateStorePresetSummary(mode);
  setBusinessProfile(mode);
  applyLanguage();

  const isHybrid = mode === 'hybrid';
  const templateBar = document.getElementById('item-template-bar');
  if (templateBar) {
    templateBar.classList.toggle('hidden', !isHybrid);
  }

  if (typeof setAddItemTemplate === 'function') {
    setAddItemTemplate(mode === 'hybrid' ? 'retail' : mode);
  }

  const hasBench = S.shopSettings?.enable_service_bench !== 0 && S.shopSettings?.enable_service_bench !== '0';
  // Keep Repairs tab hidden for now while bench intake remains active.
  const repairsTabBtn = document.getElementById('tab-btn-repairs');
  if (repairsTabBtn) repairsTabBtn.classList.add('hidden');
  if (S.currentTab === 'repairs') {
    document.getElementById('tab-btn-pos')?.click?.();
  }
  const unitBox = document.querySelector('.unit.unit--compact');
  const noteWrap = document.getElementById('repair-note-wrap');
  const noteBtn = document.querySelector('[data-action="toggle-note"]');
  const claimStubBtn = document.getElementById('btn-claim-stub') || document.querySelector('[data-action="print-claim-stub"]');
  if (unitBox) unitBox.classList.toggle('hidden', !hasBench);
  if (claimStubBtn) claimStubBtn.classList.toggle('hidden', !hasBench);
  if (!hasBench) {
    if (noteWrap) noteWrap.classList.add('hidden');
    if (noteBtn) noteBtn.classList.add('hidden');
  } else {
    if (noteBtn) noteBtn.classList.remove('hidden');
  }

  if (typeof clearInventorySelection === 'function') clearInventorySelection();
  if (typeof renderInvBrandFilter === 'function') renderInvBrandFilter();
  if (typeof renderPartTypeOptions === 'function') renderPartTypeOptions();
  if (typeof renderBrandChips === 'function') renderBrandChips();
  if (typeof renderCategoryOptions === 'function') renderCategoryOptions();
  if (typeof populateDeviceDatalist === 'function') populateDeviceDatalist();
  if (typeof renderPartsTable === 'function') renderPartsTable();
  if (typeof renderInventoryTable === 'function' && S.inventoryItems) {
    renderInventoryTable(S.inventoryRowsCache || S.inventoryItems);
  }
  if (typeof renderInventoryMetrics === 'function' && S.inventoryItems) {
    renderInventoryMetrics(S.inventoryRowsCache || S.inventoryItems);
  }
  if (typeof refreshInventoryBadge === 'function' && S.inventoryItems) {
    refreshInventoryBadge(S.inventoryItems);
  }
}

function refreshProfileViews() {
  if (typeof loadInventoryTable === 'function') loadInventoryTable();
  if (typeof loadPosCatalog === 'function') loadPosCatalog();
  if (S.currentTab === 'dashboard') {
    import('./views/backoffice.js').then(m => m.loadDashboardData?.()).catch(() => {});
  }
}

export async function switchActiveBusinessProfile(nextPreset) {
  const PRESET_FLAGS = {
    grocery: { enable_service_bench: '0', enable_fractional_qty: '1', enable_serial_tracking: '0' },
    pc:      { enable_service_bench: '1', enable_fractional_qty: '0', enable_serial_tracking: '1' },
    phone:   { enable_service_bench: '1', enable_fractional_qty: '0', enable_serial_tracking: '0' },
    service: { enable_service_bench: '1', enable_fractional_qty: '0', enable_serial_tracking: '0' },
    retail:  { enable_service_bench: '0', enable_fractional_qty: '0', enable_serial_tracking: '0' },
    hybrid:  { enable_service_bench: '1', enable_fractional_qty: '1', enable_serial_tracking: '1' }
  };
  const preset = Object.prototype.hasOwnProperty.call(PRESET_FLAGS, nextPreset) ? nextPreset : 'hybrid';
  const prevMode = S.shopSettings?.business_type || 'hybrid';
  const topSwitcher = document.getElementById('topbar-profile-switcher');
  if (preset === prevMode) return;

  if (!hasElevation()) {
    if (topSwitcher) topSwitcher.value = prevMode;
    requireManagerPin(t('profile.pin_prompt', 'Enter manager PIN to switch active store profile'), () => {
      switchActiveBusinessProfile(preset);
    });
    return;
  }

  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        business_type: preset,
        ...PRESET_FLAGS[preset]
      })
    });
    const savedData = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (topSwitcher) topSwitcher.value = prevMode;
      // The server answers the factory-PIN refusal with the same elevation code
      // as a lapsed session (src/server.js factoryPinDenied), so the client
      // state decides: while the factory PIN is live the PIN setup screen is
      // the only action that can unblock this save.
      if (res.status === 403 && S.shopSettings?.pin_change_required) {
        enforcePinSetup();
        return;
      }
      if (res.status === 403 && (savedData.code === 'elevation_required' || /manager/i.test(savedData.error || ''))) {
        requireManagerPin(t('profile.pin_prompt', 'Enter manager PIN to switch active store profile'), () => {
          switchActiveBusinessProfile(preset);
        });
        return;
      }
      throw new Error(savedData.error || 'Failed to switch store profile');
    }

    S.shopSettings = savedData;
    updateGcashUiDisplays();
    if (typeof applyBusinessPreset === 'function') applyBusinessPreset(preset);
    applyBusinessModeUi();
    refreshProfileViews();
    const labels = {
      hybrid: ['profile.option_hybrid', 'Hybrid (All Active)'],
      pc: ['profile.option_pc', 'PC & Electronics'],
      phone: ['profile.option_phone', 'Phone Repair'],
      grocery: ['profile.option_grocery', 'Grocery & Market'],
      retail: ['profile.option_retail', 'General Retail'],
      service: ['profile.option_service', 'Service / Labor']
    };
    const [labelKey, labelFallback] = labels[preset] || [null, preset];
    const label = labelKey ? t(labelKey, labelFallback) : labelFallback;
    showToast(t('profile.switched', 'Active profile: %s').replace('%s', label), 'success');
  } catch (err) {
    if (topSwitcher) topSwitcher.value = prevMode;
    showToast(t('profile.switch_failed', 'Could not switch profile: %s').replace('%s', err.message), 'error');
  }
}

export const DEFAULT_CLOUD_URL = 'https://repairsync.bot-keep.xyz';

export function syncCloudUi(providedStatus) {
  const isConnected = Boolean(S.shopSettings.sync_url && S.shopSettings.sync_token_configured);
  const badge = document.getElementById('settings-sync-status-badge');
  const disconnectBtn = document.getElementById('btn-disconnect-cloud');
  if (disconnectBtn) disconnectBtn.classList.toggle('hidden', !isConnected);

  const bannerBadge = document.getElementById('dash-cloud-badge');
  const bannerText = document.getElementById('dash-cloud-text');
  const btnLabel = document.getElementById('dash-cloud-btn-label');
  if (btnLabel) {
    btnLabel.textContent = isConnected ? 'Manage' : 'Pair Phone';
  }

  const setLocalReportUrl = (lanUrl) => {
    const localUrlEl = document.getElementById('local-report-url');
    if (!localUrlEl) return;
    if (lanUrl) {
      localUrlEl.textContent = lanUrl.replace(/^https?:\/\//, '');
      localUrlEl.title = lanUrl;
    } else if (typeof window !== 'undefined' && window.location?.host && localUrlEl.textContent === 'localhost:3000/report.html') {
      localUrlEl.textContent = `${window.location.host}/report.html`;
    }
  };
  setLocalReportUrl(providedStatus?.lan_report_url);

  if (!isConnected) {
    if (badge) {
      badge.textContent = 'Not connected';
      badge.className = 'px-2 py-0.5 rounded text-xs font-mono border border-[var(--line)] bg-[var(--surface-2)] text-[var(--txt-3)]';
    }
    if (bannerBadge) {
      bannerBadge.textContent = 'Remote Access';
      bannerBadge.className = 'px-1.5 py-0.2 rounded text-[10px] font-mono border border-[var(--line)] bg-[var(--surface-3)] text-[var(--txt-3)]';
    }
    if (bannerText) {
      bannerText.innerHTML = 'View live store sales and cash drawer from your phone anytime at <a href="https://repairsync.bot-keep.xyz/" target="_blank" rel="noopener noreferrer" class="underline underline-offset-2 font-mono text-[var(--txt)]">repairsync.bot-keep.xyz</a>.';
    }
    const lastEl = document.getElementById('settings-sync-last');
    const qEl = document.getElementById('settings-sync-queue');
    const errEl = document.getElementById('settings-sync-err');
    if (lastEl) lastEl.textContent = '-';
    if (qEl) qEl.textContent = '0 pending';
    if (errEl) errEl.textContent = 'Pair a device below';
    return;
  }

  const setSyncTelemetry = (lastVal, qVal, errVal) => {
    const lastEl = document.getElementById('settings-sync-last');
    const qEl = document.getElementById('settings-sync-queue');
    const errEl = document.getElementById('settings-sync-err');
    if (lastEl) lastEl.textContent = lastVal;
    if (qEl) qEl.textContent = qVal;
    if (errEl) {
      errEl.textContent = errVal;
      errEl.title = errVal;
    }
  };

  const applyStatus = (d) => {
    if (!d) return;
    setLocalReportUrl(d.lan_report_url);

    if (d.offline) {
      if (badge) {
        badge.textContent = 'Sync offline';
        badge.className = 'px-2 py-0.5 rounded text-xs font-mono border border-rose-500/40 bg-rose-500/15 text-rose-400';
      }
      if (bannerBadge) {
        bannerBadge.textContent = 'Sync offline';
        bannerBadge.className = 'px-1.5 py-0.2 rounded text-[10px] font-mono border border-rose-500/40 bg-rose-500/15 text-rose-400';
      }
      if (bannerText) {
        bannerText.innerHTML = 'Unable to reach sync service. Counter transactions held safely locally.';
      }
      setSyncTelemetry(d.last_synced_at ? formatDateTime(d.last_synced_at) : '-', `${d.pending || 0} pending`, 'Server unreachable');
      return;
    }

    const n = d.pending || 0;
    let badgeText = 'Connected · Synced';
    let badgeClass = 'px-2 py-0.5 rounded text-xs font-mono badge-emerald';
    let bannerTextVal = 'Connected';
    let bannerClass = 'px-1.5 py-0.2 rounded text-[10px] font-mono badge-emerald';
    let bannerMsg = 'Real-time telemetry active. Counter sales and register totals stream live to <a href="https://repairsync.bot-keep.xyz/" target="_blank" rel="noopener noreferrer" class="underline underline-offset-2 font-mono text-[var(--txt)]">repairsync.bot-keep.xyz</a>.';

    if (d.in_flight || d.state === 'syncing') {
      badgeText = n > 0 ? `Syncing (${n})` : 'Syncing...';
      badgeClass = 'px-2 py-0.5 rounded text-xs font-mono border border-sky-500/40 bg-sky-500/15 text-sky-400';
      bannerTextVal = n > 0 ? `Syncing (${n})` : 'Syncing';
      bannerClass = 'px-1.5 py-0.2 rounded text-[10px] font-mono border border-sky-500/40 bg-sky-500/15 text-sky-400';
      bannerMsg = 'Streaming counter sales and cash drawer activity to cloud...';
    } else if (d.last_error || d.state === 'attention') {
      badgeText = n > 0 ? `Unsynced · ${n} queued` : 'Sync error';
      badgeClass = 'px-2 py-0.5 rounded text-xs font-mono border border-rose-500/40 bg-rose-500/15 text-rose-400';
      bannerTextVal = n > 0 ? `Unsynced (${n} queued)` : 'Sync error';
      bannerClass = 'px-1.5 py-0.2 rounded text-[10px] font-mono border border-rose-500/40 bg-rose-500/15 text-rose-400';
      bannerMsg = `Cloud sync paused (${escHtml(d.last_error || 'queued rows pending')}). All sales held safely locally.`;
    } else if (d.stale) {
      badgeText = n > 0 ? `Unsynced · ${n} queued` : 'Stale';
      badgeClass = 'px-2 py-0.5 rounded text-xs font-mono border border-amber-500/40 bg-amber-500/15 text-amber-400';
      bannerTextVal = n > 0 ? `Unsynced (${n} queued)` : 'Cloud stale';
      bannerClass = 'px-1.5 py-0.2 rounded text-[10px] font-mono border border-amber-500/40 bg-amber-500/15 text-amber-400';
      bannerMsg = n > 0
        ? `${n} change${n === 1 ? '' : 's'} waiting to push. Telemetry stream has not reported in over 2 minutes.`
        : 'Telemetry stream has not reported in over 2 minutes. Checking network connection...';
    } else if (n > 0) {
      badgeText = `Unsynced · ${n} queued`;
      badgeClass = 'px-2 py-0.5 rounded text-xs font-mono border border-amber-500/40 bg-amber-500/15 text-amber-400';
      bannerTextVal = `Unsynced (${n} queued)`;
      bannerClass = 'px-1.5 py-0.2 rounded text-[10px] font-mono border border-amber-500/40 bg-amber-500/15 text-amber-400';
      bannerMsg = `${n} sale(s) waiting to sync to the manager portal.`;
    }

    if (badge) {
      badge.textContent = badgeText;
      badge.className = badgeClass;
    }
    if (bannerBadge) {
      bannerBadge.textContent = bannerTextVal;
      bannerBadge.className = bannerClass;
    }
    if (bannerText) {
      bannerText.innerHTML = bannerMsg;
    }
    const lastStr = d.last_synced_at ? formatDateTime(d.last_synced_at) : 'Never yet';
    const queueStr = `${n} pending (${d.synced || 0} sent)`;
    const connStr = d.last_error
      ? String(d.last_error)
      : (d.stale ? 'Quiet >2m' : (d.in_flight || d.state === 'syncing' ? 'Syncing now' : 'Healthy'));
    setSyncTelemetry(lastStr, queueStr, connStr);
  };

  if (providedStatus) {
    applyStatus(providedStatus);
    return;
  }

  if (typeof fetch === 'function') {
    fetch('/api/sync/status')
      .then(r => r.ok ? r.json() : { offline: true })
      .then(applyStatus)
      .catch(() => applyStatus({ offline: true }));
  }
}

function syncQrStatusUi(qrVal) {
  const hasQr = Boolean((qrVal || '').trim());
  const statusEl = document.getElementById('settings-qr-status');
  if (statusEl) statusEl.textContent = hasQr ? 'Custom QR image active.' : 'No custom QR uploaded.';
  const clearBtn = document.getElementById('settings-qr-clear');
  if (clearBtn) clearBtn.classList.toggle('hidden', !hasQr);
}

export function clearQrImage() {
  const qrInput = document.getElementById('settings-gcash-qr');
  if (qrInput) qrInput.value = '';
  const fileInput = document.getElementById('settings-qr-file');
  if (fileInput) fileInput.value = '';
  const preview = document.getElementById('settings-qr-preview');
  if (preview) preview.src = generateFallbackQrSvg();
  syncQrStatusUi('');
}

export function updateGcashUiDisplays() {
  updateShopBrandUi();
}

export function generateFallbackQrSvg() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120"><rect x="3" y="3" width="114" height="114" rx="14" fill="#f8fafc" stroke="#cbd5e1" stroke-width="4" stroke-dasharray="8 6"/><rect x="18" y="18" width="26" height="26" rx="4" fill="none" stroke="#94a3b8" stroke-width="4"/><rect x="26" y="26" width="10" height="10" rx="2" fill="#94a3b8"/><rect x="76" y="18" width="26" height="26" rx="4" fill="none" stroke="#94a3b8" stroke-width="4"/><rect x="84" y="26" width="10" height="10" rx="2" fill="#94a3b8"/><rect x="18" y="76" width="26" height="26" rx="4" fill="none" stroke="#94a3b8" stroke-width="4"/><rect x="26" y="84" width="10" height="10" rx="2" fill="#94a3b8"/><text x="88" y="93" fill="#64748b" font-size="14" font-weight="700" font-family="ui-monospace,monospace" text-anchor="middle">QR</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function openQrModal() {
  const total = document.getElementById('pos-total')?.textContent || '₱0.00';
  const amountEl = document.getElementById('modal-gcash-amount');
  if (amountEl) amountEl.textContent = total;
  openModal('modal-gcash-qr');
}

// -------------------------------------------------------------
// SETTINGS MODAL — six tabs (Store · Staff & Security · Printing · Appearance · Cloud Sync · Data), gated by manager PIN.
// -------------------------------------------------------------
export function switchSettingsTab(tab) {
  document.querySelectorAll('.settings-tab').forEach(b => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('[data-settings-pane]').forEach(p =>
    p.classList.toggle('hidden', p.dataset.settingsPane !== tab));
  if (tab === 'data') { renderLicenseCard(); loadDataDiagnostics(); }
  if (tab === 'staff') renderStaffPanel();
  if (tab === 'cloud') syncCloudUi();
  if (tab === 'printing') {
    if (typeof isPrintingPaneVisible !== 'function' || isPrintingPaneVisible()) {
      loadPrinters({ silent: loadPrinters._state === 'ready' });
      loadReceiptPreview();
      if (typeof startPrinterMonitor === 'function') startPrinterMonitor();
    }
  } else if (typeof stopPrinterMonitor === 'function') {
    stopPrinterMonitor();
  }
}

function setTrustItem(itemId, textId, tone, text) {
  const item = document.getElementById(itemId);
  const val = document.getElementById(textId);
  if (item) {
    item.classList.remove('is-ok', 'is-warn', 'is-bad');
    if (tone) item.classList.add(`is-${tone}`);
  }
  if (val) val.textContent = text;
}

function formatBackupAge(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return t('data.trust_saved', 'Saved');
  const now = new Date();
  const d = new Date(ts);
  const dayStart = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.floor((dayStart(now) - dayStart(d)) / 86400000);
  if (diffDays <= 0) return t('data.trust_today', 'Today');
  if (diffDays === 1) return t('data.trust_yesterday', 'Yesterday');
  if (diffDays < 30) return `${diffDays}d ago`;
  return d.toLocaleDateString();
}

export async function loadDataDiagnostics() {
  const el = document.getElementById('data-backup-summary');
  const [backupRes, auditRes] = await Promise.allSettled([
    fetch('/api/backup/list'),
    fetch('/api/audit/verify')
  ]);

  let localAnswered = false;

  if (backupRes.status === 'fulfilled' && backupRes.value.ok) {
    localAnswered = true;
    try {
      const { backups = [] } = await backupRes.value.json();
      if (!backups.length) {
        if (el) el.textContent = '0 backups yet';
        setTrustItem('trust-backup-item', 'trust-backup-status', 'warn', t('data.trust_no_backup', 'No backup yet'));
      } else {
        const latest = backups[0];
        const bytes = latest.size_bytes ?? latest.size;
        const kb = bytes ? ` · ${Math.max(1, Math.round(bytes / 1024))} KB` : '';
        if (el) el.textContent = `${backups.length} saved${kb}`;
        setTrustItem('trust-backup-item', 'trust-backup-status', 'ok', `${t('data.trust_saved', 'Saved')} · ${formatBackupAge(latest.modified_at)}`);
      }
    } catch (_) {
      if (el) el.textContent = 'Local backups folder';
      setTrustItem('trust-backup-item', 'trust-backup-status', 'warn', t('data.trust_could_not_check', 'Could not check'));
    }
  } else {
    if (backupRes.status === 'fulfilled') localAnswered = true;
    if (el) el.textContent = 'Local backups folder';
    setTrustItem('trust-backup-item', 'trust-backup-status', 'warn', t('data.trust_could_not_check', 'Could not check'));
  }

  if (auditRes.status === 'fulfilled' && auditRes.value.ok) {
    localAnswered = true;
    try {
      const { ok, first_bad_id } = await auditRes.value.json();
      if (ok === true) {
        setTrustItem('trust-audit-item', 'trust-audit-status', 'ok', t('data.trust_records_ok', 'Records untouched'));
      } else if (ok === false) {
        setTrustItem('trust-audit-item', 'trust-audit-status', 'bad', t('data.trust_records_bad', 'Changed at #{id}').replace('{id}', String(first_bad_id)));
      } else {
        setTrustItem('trust-audit-item', 'trust-audit-status', 'warn', t('data.trust_could_not_check', 'Could not check'));
      }
    } catch (_) {
      setTrustItem('trust-audit-item', 'trust-audit-status', 'warn', t('data.trust_could_not_check', 'Could not check'));
    }
  } else {
    if (auditRes.status === 'fulfilled') localAnswered = true;
    setTrustItem('trust-audit-item', 'trust-audit-status', 'warn', t('data.trust_could_not_check', 'Could not check'));
  }

  if (localAnswered) {
    setTrustItem('trust-offline-item', 'trust-offline-status', 'ok', t('data.trust_ready_offline', 'Ready offline · Local PC'));
  } else {
    setTrustItem('trust-offline-item', 'trust-offline-status', 'bad', t('data.trust_register_offline', 'Register offline'));
  }
}

// Interactive license card in the Data tab (plus full dialog option).
export async function renderLicenseCard() {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  try {
    const res = await fetch('/api/license/status');
    const data = await res.json();
    set('license-card-machine-id', data.machine_id || '-');
    set('license-card-status', licenseChipText(data));
    set('license-card-customer', data.activated ? (data.customer_name || 'This workstation') : 'Not activated yet');
    set('license-card-expires', data.activated
      ? (data.expires_at ? `Until ${data.expires_at} (${data.days_left}d left)` : 'No expiry (Lifetime)')
      : (data.trial_active ? `${data.trial_days_left} trial day(s) left` : 'Trial ended'));
  } catch (_) {
    set('license-card-status', 'Could not read the license status');
  }
}

// The queue picker in Settings → Printing. An empty dropdown would otherwise
// leave the operator unable to tell "no printers on this machine" from "the
// lookup broke", so all three states get their own copy, and a failed lookup
// carries the server's clipped reason rather than a generic one.
export async function loadPrinters(opts = {}) {
  const select = document.getElementById('settings-printer');
  const note = document.getElementById('settings-printer-note');
  if (!select || !note) return;
  if (opts?.silent && loadPrinters._inFlight) return;
  const seq = (loadPrinters._seq = (loadPrinters._seq || 0) + 1);
  loadPrinters._inFlight = true;
  const silent = Boolean(opts?.silent && loadPrinters._state && loadPrinters._state !== 'loading');
  const prevValue = select.value || '';
  const wasDirty = select.dataset?.dirty === '1';
  if (!silent) {
    select.disabled = true;
    if (select.dataset) {
      select.dataset.loaded = '0';
      select.dataset.dirty = '';
      select.dataset.open = '';
    }
    loadPrinters._state = 'loading';
    loadPrinters._rows = [];
    loadPrinters._autoTarget = null;
    loadPrinters._renderedSig = '';
    loadPrinters._spoolerRunning = true;
    loadPrinters._error = '';
    updatePrinterAvailabilityUi();
    select.innerHTML = '<option value="">Detecting printers...</option>';
  }
  let printers = [];
  let spoolerRunning = true;
  try {
    const res = await fetch('/api/printers');
    if (seq !== loadPrinters._seq) return;
    // A 502 body is the one line that says WHY (dead spooler, clipped helper
    // stderr); "printer lookup failed (502)" would throw it away.
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (seq !== loadPrinters._seq) return;
    if (!res.ok) throw new Error(data?.error || `Printer lookup failed (HTTP ${res.status}).`);
    printers = data?.printers || [];
    spoolerRunning = data?.spoolerRunning !== false;
  } catch (err) {
    if (seq !== loadPrinters._seq) return;
    // TypeError is what fetch throws for a network-level failure, same rule
    // as submitLoginPin: name the server being down instead of echoing
    // "Failed to fetch".
    note.textContent = err instanceof TypeError
      ? 'Could not reach the POS server, so the printer list is unavailable.'
      : err.message;
    if (!silent) select.innerHTML = '<option value="">Printer list unavailable</option>';
    loadPrinters._state = 'error';
    loadPrinters._error = note.textContent;
    updatePrinterAvailabilityUi();
    return;
  } finally {
    if (seq === loadPrinters._seq) loadPrinters._inFlight = false;
  }
  if (!printers.length) {
    note.textContent = 'No printers found. Check the cable, then Refresh.';
    select.innerHTML = '<option value="">No printers found</option>';
    loadPrinters._state = 'empty';
    loadPrinters._rows = [];
    loadPrinters._autoTarget = null;
    loadPrinters._renderedSig = '';
    loadPrinters._spoolerRunning = spoolerRunning;
    S.detectedPrinters = [];
    S.detectedPrinter = null;
    updatePrinterAvailabilityUi();
    return;
  }
  note.textContent = '';
  const saved = S.shopSettings.printer_name || '';
  const usable = printers.some((p) => p.name === saved);
  const missing = saved && !usable;
  const anyOnline = printers.some((p) => !p.offline);
  // Mirrors defaultPrinter() in src/printer.js: physical queues beat virtual
  // ones so an unplugged physical default is not shadowed by OneNote/PDF.
  const isVirt = (p) => p.kind === 'virtual'
    || /microsoft print to pdf|microsoft xps|onenote|fax|pdfcreator|foxit|adobe pdf|cutepdf|pdf24|bullzip|dopdf|send to|save as pdf/i.test(`${p.name || ''} ${p.driver || ''}`)
    || /^(?:portprompt|file|nul|shrfax|pdf):/i.test(p.port || '');
  const phys = printers.filter((p) => !isVirt(p));
  const autoTarget = (phys.find((p) => p.isDefault && !p.offline)
    || phys.find((p) => !p.offline)
    || phys.find((p) => p.isDefault)
    || printers.find((p) => p.isDefault && !p.offline)
    || printers.find((p) => !p.offline)
    || printers.find((p) => p.isDefault)
    || printers[0]).name;
  loadPrinters._rows = printers;
  loadPrinters._autoTarget = autoTarget;
  loadPrinters._spoolerRunning = spoolerRunning;
  loadPrinters._state = 'ready';
  S.detectedPrinters = printers;
  // Preserve open dropdown menu during background live polls, and track
  // _renderedSig so a deferred DOM update still applies on the next tick.
  const nextSig = `${autoTarget}|${printers.map(p => `${p.name}:${p.offline ? 1 : 0}:${p.isDefault ? 1 : 0}:${p.port || ''}:${p.kind || ''}:${p.suggestedWidth || ''}`).join(';')}|${spoolerRunning}`;
  const isPopupOpen = Boolean(silent && select.dataset?.open === '1');
  if (!silent || nextSig !== loadPrinters._renderedSig) {
    if (!isPopupOpen) {
      const selectedTarget = (silent && prevValue && (prevValue === '__auto__' || printers.some((p) => p.name === prevValue)))
        ? prevValue
        : (!saved ? '__auto__' : (usable ? saved : autoTarget));
      // Queue names are user-chosen strings on this machine, so every insertion
      // goes through escHtml, value attribute and label alike.
      const autoOption = `<option value="__auto__"${selectedTarget === '__auto__' ? ' selected' : ''}>Automatic (Windows default: ${escHtml(autoTarget)})</option>`;
      select.innerHTML = autoOption + printers.map((p) => {
        const tags = [p.port, p.isDefault && 'default', anyOnline && p.offline && 'offline'].filter(Boolean).join(', ');
        const chosen = selectedTarget === p.name;
        return `<option value="${escHtml(p.name)}"${chosen ? ' selected' : ''}>${escHtml(p.name)}${tags ? ` (${escHtml(tags)})` : ''}</option>`;
      }).join('');
      if (silent && (prevValue === '__auto__' || printers.some((p) => p.name === prevValue)) && (wasDirty || !usable)) {
        select.value = selectedTarget;
      }
      loadPrinters._renderedSig = nextSig;
    }
  }
  select.disabled = false;
  if (select.dataset) select.dataset.loaded = '1';
  if (missing) note.textContent = `Saved printer "${saved}" is not installed here. Pick one and save.`;
  updatePrinterAvailabilityUi();
  if ((!silent || nextSig !== (loadPrinters._lastPreviewSig || '')) && document.getElementById('settings-paper-width')?.value === 'auto' && typeof loadReceiptPreview === 'function') {
    loadPrinters._lastPreviewSig = nextSig;
    loadReceiptPreview();
  }
}

export function updatePrinterAvailabilityUi() {
  const badge = document.getElementById('settings-printer-status');
  const hint = document.getElementById('settings-printer-hint');
  const setBadge = (state, text) => {
    if (!badge) return;
    badge.textContent = text;
    if (badge.dataset) badge.dataset.state = state;
  };
  const inferPrinter = (r) => {
    if (!r) return null;
    const name = String(r.name || '');
    const driver = String(r.driver || '');
    const port = String(r.port || '');
    const isVirtual = r.kind === 'virtual' || /microsoft print to pdf|microsoft xps|onenote|fax|pdfcreator|foxit|adobe pdf|cutepdf|pdf24|bullzip|dopdf|send to|save as pdf/i.test(`${name} ${driver}`) || /^(?:portprompt|file|nul|shrfax|pdf):/i.test(port);
    const isThermal = !isVirtual && (r.kind === 'thermal' || /thermal|pos-?\d|pos\s*printer|xp-?\d|xprinter|epson\s*tm|tm-t|tm-m|tm-u|star\s*tsp|bixolon|rongta|gprinter|munbyn|niimbot|zywell|hprt|sewoo|citizen\s*ct|sunmi|elgin|bematech|goojprt|peripage|phomemo|zjiang|58mm|80mm|76mm|receipt|esc\/?pos|generic\s*\/\s*text/i.test(`${name} ${driver}`));
    const isDesktop = !isVirtual && !isThermal && /\b(hp|hewlett|laserjet|deskjet|officejet|envy|smart\s*tank|canon|pixma|imageclass|maxify|epson\s*(?:l\d|m\d|et-|ecotank|workforce)|brother|hl-|mfc-|dcp-|samsung|xerox|ricoh|kyocera|lexmark|pantum|inkjet|laser|pcl|postscript)\b/i.test(`${name} ${driver}`);
    const kind = r.kind || (isVirtual ? 'virtual' : (isThermal ? 'thermal' : 'standard'));
    const suggestedWidth = r.suggestedWidth || ((kind === 'virtual' || isDesktop) ? 'a4' : (/\b58\b|58mm|pos-?58|xp-?58/i.test(`${name} ${driver}`) ? '58mm' : (/\b76\b|76mm|tm-u/i.test(`${name} ${driver}`) ? '76mm' : '80mm')));
    const recommendedMode = r.recommendedMode || (kind === 'thermal' ? 'escpos' : ((kind === 'virtual' || isDesktop) ? 'browser' : 'escpos'));
    return { ...r, kind, suggestedWidth, recommendedMode };
  };
  const syncAutoOptionLabels = (row, resolvedMode, resolvedWidth) => {
    const modeSelect = document.getElementById('settings-print-mode');
    const modeAutoOpt = modeSelect?.querySelector?.('option[value="auto"]');
    if (modeAutoOpt) {
      if (!row) modeAutoOpt.textContent = 'Auto (detect printer)';
      else modeAutoOpt.textContent = resolvedMode === 'browser' ? 'Auto: OS / Browser Driver' : 'Auto: Direct Thermal (ESC/POS)';
    }
    const widthSelect = document.getElementById('settings-paper-width');
    const widthAutoOpt = widthSelect?.querySelector?.('option[value="auto"]');
    if (widthAutoOpt) {
      const labels = { '58mm': '58mm thermal', '76mm': '76mm roll', '80mm': '80mm thermal', a5: 'A5 sheet', a4: 'A4 sheet' };
      widthAutoOpt.textContent = row ? `Auto (${labels[resolvedWidth] || resolvedWidth})` : 'Auto (match printer)';
    }
  };
  const st = loadPrinters._state || 'loading';
  if (st === 'loading') {
    syncAutoOptionLabels(null, 'escpos', '80mm');
    return setBadge('checking', 'Checking...');
  }
  if (st === 'error') {
    syncAutoOptionLabels(null, 'escpos', '80mm');
    return setBadge('error', 'Spooler unavailable');
  }
  if (st === 'empty') {
    syncAutoOptionLabels(null, 'browser', 'a4');
    return setBadge('none', 'No printer detected · OS/PDF ready');
  }
  const select = document.getElementById('settings-printer');
  const rows = loadPrinters._rows || [];
  const raw = select?.value || '';
  const targetName = (!raw || raw === '__auto__') ? (loadPrinters._autoTarget || '') : raw;
  const saved = S.shopSettings.printer_name || '';
  if (saved && !rows.some((p) => p.name === saved) && select?.dataset?.dirty !== '1' && raw === (loadPrinters._autoTarget || '')) {
    syncAutoOptionLabels(null, 'escpos', '80mm');
    return setBadge('missing', 'Saved printer not installed');
  }
  const rawRow = rows.find((p) => p.name === targetName);
  if (!rawRow) {
    syncAutoOptionLabels(null, 'escpos', '80mm');
    return setBadge('missing', 'Not installed');
  }
  const row = inferPrinter(rawRow);
  S.detectedPrinter = row;
  const widthSelectEl = document.getElementById('settings-paper-width');
  const rawPaperWidth = widthSelectEl?.value || S.shopSettings.receipt_paper_width || '80mm';
  const effectiveWidth = rawPaperWidth === 'auto' ? row.suggestedWidth : rawPaperWidth;
  const printMode = document.getElementById('settings-print-mode')?.value || S.shopSettings.print_mode || 'auto';
  const isSheet = effectiveWidth === 'a4' || effectiveWidth === 'a5';
  const resolvedAutoMode = (isSheet || row.recommendedMode === 'browser') ? 'browser' : 'escpos';
  const viaDriver = printMode === 'browser' || (printMode === 'auto' && resolvedAutoMode === 'browser');
  syncAutoOptionLabels(row, resolvedAutoMode, row.suggestedWidth);

  const spoolerRunning = loadPrinters._spoolerRunning !== false && row.spoolerRunning !== false;
  if (hint) {
    if (!spoolerRunning) {
      hint.textContent = row.offlineReason?.toLowerCase().includes('not connected')
        ? 'Printer is unplugged and Windows Print Spooler is stopped. Reconnect USB/power or switch Print method to OS / Browser Driver.'
        : 'Windows Print Spooler is stopped. Start the Print Spooler service for Direct Thermal, or use OS / Browser Driver.';
    } else if (row.offline) {
      hint.textContent = 'Printer is not connected or powered off. Plug it in and status updates automatically.';
    } else if (row.kind === 'thermal' && printMode === 'browser') {
      hint.textContent = 'Thermal printer detected. Switch Print method to Auto or Direct Thermal (ESC/POS) for sharp receipts.';
    } else if (row.recommendedMode === 'browser' && printMode === 'escpos') {
      hint.textContent = 'Desktop/PDF printer detected. Switch Print method to Auto or OS / Browser Driver.';
    } else {
      hint.textContent = viaDriver
        ? 'Routing via OS / Browser Driver (crisp desktop, A4/A5, or PDF layout).'
        : `Direct Thermal (ESC/POS) active for ${row.suggestedWidth} thermal receipts.`;
    }
  }

  if (!spoolerRunning) {
    const offLabel = row.offlineReason?.toLowerCase().includes('not connected') ? 'Offline · Not connected' : 'Offline · Spooler stopped';
    return setBadge('error', offLabel);
  }
  if (row.offline) {
    const reason = row.offlineReason && row.offlineReason !== 'Printer offline' ? row.offlineReason : 'Not connected';
    return setBadge('offline', viaDriver ? `Offline · ${reason} (OS driver)` : `Offline · ${reason}`);
  }
  const kindText = viaDriver
    ? (row.kind === 'virtual' ? 'Virtual / PDF' : 'OS / Browser Driver')
    : (row.kind === 'thermal' ? 'Direct Thermal (ESC/POS)' : (row.kindLabel || 'Printer'));
  return setBadge('available', `Available · ${kindText}`);
}

// Paper preview in Settings > Printing: the server renders the same slip
// builder the print queue feeds to encode(), so the preview cannot drift from
// what the roll outputs. Re-fetched whenever template, width or item rows move.
export async function loadReceiptPreview() {
  const pre = document.getElementById('settings-receipt-preview');
  if (!pre) return;
  const seq = (loadReceiptPreview._seq = (loadReceiptPreview._seq || 0) + 1);
  const template = document.getElementById('settings-template')?.value || 'standard';
  const itemRowsEl = document.getElementById('settings-item-rows');
  if (itemRowsEl) itemRowsEl.disabled = template === 'grid';
  const select = document.getElementById('settings-printer');
  const rawPrinter = select?.value || '';
  const targetName = (!rawPrinter || rawPrinter === '__auto__') ? (loadPrinters._autoTarget || S.shopSettings?.printer_name || '') : rawPrinter;
  const targetRow = (loadPrinters._rows || []).find((p) => p.name === targetName);
  const rawWidth = document.getElementById('settings-paper-width')?.value || '80mm';
  const body = {
    template,
    item_rows: itemRowsEl?.value || 'auto',
    paper_width: rawWidth,
    printer_name: targetName,
    printer_driver: targetRow?.driver || '',
    printer_port: targetRow?.port || '',
  };
  const storeFieldMap = {
    gcash_name: 'settings-gcash-name',
    shop_address: 'settings-shop-address',
    gcash_number: 'settings-gcash-number',
    warranty_days: 'settings-warranty-days',
    warranty_policy_text: 'settings-warranty-policy',
    shop_footer_note: 'settings-footer-note',
    business_type: 'settings-business-type',
  };
  for (const [key, id] of Object.entries(storeFieldMap)) {
    const el = document.getElementById(id);
    if (el && typeof el.value === 'string') body[key] = el.value;
  }
  const updateBadge = (w) => {
    const paperKey = ['58mm', '76mm', '80mm', 'a5', 'a4'].includes(w) ? w : '80mm';
    if (pre.dataset) pre.dataset.paper = paperKey;
    const caption = document.getElementById('receipt-preview-caption');
    if (caption) {
      caption.textContent = (paperKey === 'a4' || paperKey === 'a5')
        ? 'Live sheet layout preview (OS / Browser Driver).'
        : 'Live thermal roll layout for a sample sale.';
    }
    const widthBadge = document.getElementById('printing-width-badge');
    if (!widthBadge) return;
    const badgeLabels = {
      '58mm': '58mm · 32 col',
      '76mm': '76mm · 42 col',
      '80mm': '80mm · 48 col',
      a5: 'A5 · Half page',
      a4: 'A4 · Full page',
    };
    const label = badgeLabels[paperKey] || '80mm · 48 col';
    widthBadge.textContent = rawWidth === 'auto' ? `Auto · ${label}` : label;
  };
  updateBadge(rawWidth === 'auto' ? (targetRow?.suggestedWidth || '80mm') : rawWidth);
  try {
    const res = await fetch('/api/receipt/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (seq !== loadReceiptPreview._seq) return;
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Preview failed');
    }
    const { lines, resolved_width } = await res.json();
    if (seq !== loadReceiptPreview._seq) return;
    if (resolved_width) updateBadge(resolved_width);
    // Every line is one block span, and no '\n' joins them: a display:block
    // element already breaks the line, so joining with a newline rendered
    // centered and wide rows with blank lines the roll never prints. Empty
    // lines keep their height through a non-breaking space.
    pre.innerHTML = (lines || []).map((l) => {
      const cls = `rp-l${l.centered ? ' rp-c' : ''}${l.wide ? ' rp-w' : ''}`;
      return `<span class="${cls}">${escHtml(l.text) || '\u00a0'}</span>`;
    }).join('');
  } catch (err) {
    if (seq !== loadReceiptPreview._seq) return;
    pre.textContent = err.message;
  }
}

export function openSettingsModal(targetTab = 'store') {
  if (!S.isManagerUnlocked) {
    requireManagerPin('Enter manager PIN to open Settings', () => {
      openSettingsModal(targetTab);
    });
    return;
  }

  switchSettingsTab(targetTab);
  updateShopBrandUi();
  loadReceiptPreview();

  // Native ESC/POS goes to the queue named in Settings whatever opened the
  // window, so the launcher's #kiosk=1 marker (per-tab sessionStorage) now only
  // decides what the browser fallback looks like: with --kiosk-printing the
  // fallback prints with no dialog, in a window opened by hand it shows one.
  // "Print test receipt" covers the queue itself.
  const kioskStatus = document.getElementById('kiosk-status');
  if (kioskStatus) {
    kioskStatus.textContent = sessionStorage.getItem('pos_kiosk') === '1'
      ? 'Active: slips print to the queue you picked in Settings. If a job ever falls back to the browser, this window prints without a dialog.'
      : 'Not active: slips still print to the queue you picked in Settings, but a browser fallback here would show the print dialog. Reopen the POS from its desktop icon (or start.bat) to print without it.';
  }

  const syncTokenInput = document.getElementById('settings-sync-token');
  if (syncTokenInput) {
    syncTokenInput.value = '';
    syncTokenInput.placeholder = S.shopSettings.sync_token_configured
      ? 'Configured - enter a replacement only'
      : 'Leave blank unless replacing manually';
  }
  const syncUrlInput = document.getElementById('settings-sync-url');
  if (syncUrlInput) {
    syncUrlInput.value = S.shopSettings.sync_url || DEFAULT_CLOUD_URL;
  }
  if (targetTab !== 'cloud') syncCloudUi();
  const pairCodeInput = document.getElementById('settings-pair-code');
  if (pairCodeInput) pairCodeInput.value = '';
  if (document.getElementById('settings-current-pin')) document.getElementById('settings-current-pin').value = '';
  if (document.getElementById('settings-new-pin')) document.getElementById('settings-new-pin').value = '';
  if (document.getElementById('settings-pin-msg')) document.getElementById('settings-pin-msg').classList.add('hidden');
  if (document.getElementById('settings-recovery-new')) document.getElementById('settings-recovery-new').value = '';
  if (document.getElementById('settings-recovery-confirm')) document.getElementById('settings-recovery-confirm').value = '';
  if (document.getElementById('settings-recovery-msg')) document.getElementById('settings-recovery-msg').classList.add('hidden');
  syncRecoveryStatusUi();

  const preview = document.getElementById('settings-qr-preview');
  if (preview) {
    preview.src = S.shopSettings.gcash_qr_url || generateFallbackQrSvg();
  }

  // Auto-print seg mirrors the shared key (the receipt slip's checkbox is the
  // other door to the same switch). Mirrors pos.js autoPrintEnabled().
  const autoprintOn = localStorage.getItem('techparts_autoprint') !== '0';
  document.querySelectorAll('[data-action="autoprint-set"]').forEach(b => {
    const active = (b.dataset.on === '1') === autoprintOn;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  // Re-enumerate the queues on every open: USB printers come and go between
  // the last save and this visit, and the read is cheap.
  loadPrinters();

  syncAppearanceModal();
  // renderStaffPanel() is now called by switchSettingsTab when tab === 'staff'.
  // Still call it eagerly here if opening to a non-staff tab so the list is
  // warm when the user switches to Cashiers manually.
  if (targetTab !== 'staff') renderStaffPanel();
  const setupBanner = document.getElementById('settings-pin-setup-banner');
  if (setupBanner) {
    setupBanner.classList.toggle('hidden', !S.shopSettings.pin_change_required);
  }
  openModal('modal-settings');
  if (targetTab === 'printing') startPrinterMonitor();
  else stopPrinterMonitor();
}

let printerMonitorTimer = null;

export function isPrintingPaneVisible() {
  const modal = document.getElementById('modal-settings');
  const pane = document.querySelector('[data-settings-pane="printing"]');
  return Boolean(modal && !modal.classList.contains('hidden') && pane && !pane.classList.contains('hidden'));
}

export function stopPrinterMonitor() {
  if (printerMonitorTimer) {
    clearTimeout(printerMonitorTimer);
    printerMonitorTimer = null;
  }
}

export function startPrinterMonitor() {
  stopPrinterMonitor();
  if (!isPrintingPaneVisible()) return;
  const scheduleNext = () => {
    printerMonitorTimer = setTimeout(async () => {
      printerMonitorTimer = null;
      if (!isPrintingPaneVisible()) return;
      if (!document.hidden) await loadPrinters({ silent: true });
      if (isPrintingPaneVisible()) scheduleNext();
    }, 3500);
  };
  scheduleNext();
}

export function handleQrFileUpload(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function (e) {
    const dataUrl = e.target.result;
    const qrInput = document.getElementById('settings-gcash-qr');
    if (qrInput) qrInput.value = dataUrl;
    const preview = document.getElementById('settings-qr-preview');
    if (preview) preview.src = dataUrl;
    syncQrStatusUi(dataUrl);
  };
  reader.readAsDataURL(file);
}

export function cleanQrPath(p) {
  return (p || '').trim().replace(/^["']|["']$/g, '');
}

export function onSettingsQrPathInput() {
  const raw = document.getElementById('settings-gcash-qr')?.value || '';
  const cleaned = cleanQrPath(raw);
  const preview = document.getElementById('settings-qr-preview');
  if (preview) {
    preview.src = cleaned || generateFallbackQrSvg();
  }
  syncQrStatusUi(cleaned);
}

export async function saveShopSettings(e) {
  e.preventDefault();
  const gcash_name = document.getElementById('settings-gcash-name').value.trim();
  const owner_name = (document.getElementById('settings-owner-name')?.value || '').trim();
  const shop_address = (document.getElementById('settings-shop-address')?.value || '').trim();
  const gcash_number = document.getElementById('settings-gcash-number').value.trim();
  let gcash_qr_url = document.getElementById('settings-gcash-qr').value.trim();
  gcash_qr_url = cleanQrPath(gcash_qr_url);
  const receipt_paper_width = document.getElementById('settings-paper-width').value;
  const print_mode = document.getElementById('settings-print-mode')?.value || 'auto';
  const receipt_template = document.getElementById('settings-template')?.value || 'standard';
  const receipt_item_rows = document.getElementById('settings-item-rows')?.value || 'auto';
  const printerEl = document.getElementById('settings-printer');
  const rawPrinter = printerEl && !printerEl.disabled ? (printerEl.value || '') : '';
  const storedPrinter = S.shopSettings.printer_name || '';
  const nextPrinter = rawPrinter === '__auto__' ? '' : rawPrinter;
  const printingVisible = Boolean(
    typeof document.querySelector === 'function'
    && !document.querySelector('[data-settings-pane="printing"]')?.classList?.contains('hidden')
  );
  const shouldSendPrinter = Boolean(rawPrinter)
    && nextPrinter !== storedPrinter
    && (printerEl?.dataset?.loaded !== '1' || printerEl?.dataset?.dirty === '1' || printingVisible);
  const warranty_days = document.getElementById('settings-warranty-days').value.trim() || '7';
  const settle_elevation_threshold = document.getElementById('settings-settle-threshold').value.trim() || '500';
  // The exceptions report's materiality line had a code path and no screen;
  // this is its reader, so the value is no longer API-only.
  const shift_variance_threshold = document.getElementById('settings-shift-variance')?.value.trim() || '50';
  const business_type = document.getElementById('settings-business-type')?.value || 'hybrid';
  const enable_service_bench = document.getElementById('settings-enable-service-bench')?.checked ? '1' : '0';
  const enable_fractional_qty = document.getElementById('settings-enable-fractional-qty')?.checked ? '1' : '0';
  const enable_serial_tracking = document.getElementById('settings-enable-serial-tracking')?.checked ? '1' : '0';
  const warranty_policy_text = document.getElementById('settings-warranty-policy').value.trim();
  const shop_footer_note = document.getElementById('settings-footer-note').value.trim();
  const sync_url = document.getElementById('settings-sync-url')?.value.trim() || '';
  const syncTokenReplacement = document.getElementById('settings-sync-token')?.value.trim() || '';

  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gcash_name,
        owner_name,
        shop_address,
        gcash_number,
        gcash_qr_url,
        receipt_paper_width,
        print_mode,
        receipt_template,
        receipt_item_rows,
        warranty_days,
        settle_elevation_threshold,
        shift_variance_threshold,
        business_type,
        enable_service_bench,
        enable_fractional_qty,
        enable_serial_tracking,
        warranty_policy_text,
        shop_footer_note,
        sync_url,
        ...(syncTokenReplacement ? { sync_token: syncTokenReplacement } : {}),
        ...(shouldSendPrinter ? { printer_name: nextPrinter } : {})
      })
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Failed to update settings');
    }

    const savedData = await res.json();
    const prevMode = S.shopSettings?.business_type || 'hybrid';
    S.shopSettings = savedData;
    S.recoveryConfigured = Boolean(savedData.recovery_password_configured);
    syncRecoveryStatusUi();
    updateGcashUiDisplays();
    applyBusinessModeUi();
    if ((savedData.business_type || 'hybrid') !== prevMode) {
      refreshProfileViews();
    }
    enforcePinSetup();
    stopPrinterMonitor();
    closeModal('modal-settings');
    showToast('Settings saved', 'success');
  } catch (err) {
    showToast(`Error saving settings: ${err.message}`, 'error');
  }
}

// Cloud register pairing with 6-digit code (Option A)
export async function pairCloudWithCode() {
  const syncUrlInput = document.getElementById('settings-sync-url');
  const codeInput = document.getElementById('settings-pair-code');
  const pairBtn = document.getElementById('btn-pair-cloud');

  // The URL field is a managed, readonly link to the vendor cloud: an empty
  // value falls back to DEFAULT_CLOUD_URL, so there is no empty-URL refusal
  // to reach anymore. The 6-digit code is the only user input here.
  const sync_url = syncUrlInput?.value.trim() || DEFAULT_CLOUD_URL;
  const code = codeInput?.value.trim().replace(/\s+/g, '') || '';

  if (!/^\d{6}$/.test(code)) {
    showToast('Enter a valid 6-digit pairing code', 'error');
    codeInput?.focus();
    return;
  }

  const originalBtnHtml = pairBtn ? pairBtn.innerHTML : '';
  if (pairBtn) {
    pairBtn.disabled = true;
    pairBtn.innerHTML = '<i class="ph ph-spinner animate-spin w-3.5 h-3.5"></i> Connecting...';
  }

  try {
    const res = await fetch('/api/settings/pair-cloud', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_url, code })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Pairing failed');
    }

    S.shopSettings = data;
    if (codeInput) codeInput.value = '';
    const tokenInput = document.getElementById('settings-sync-token');
    if (tokenInput) {
      tokenInput.placeholder = 'Configured via 6-digit code';
    }
    syncCloudUi();
    if (typeof window.refreshSyncChip === 'function') window.refreshSyncChip();
    showToast('Register paired with Cloud successfully!', 'success');
  } catch (err) {
    showToast(`Pairing failed: ${err.message}`, 'error');
  } finally {
    if (pairBtn) {
      pairBtn.disabled = false;
      pairBtn.innerHTML = originalBtnHtml;
    }
  }
}

export async function disconnectCloud() {
  const ok = await confirmModal('Disconnect this workstation from Manager Live View? Real-time sync will stop.', {
    title: 'Disconnect Cloud Sync?',
    yes: 'Disconnect',
    danger: true
  });
  if (!ok) return;

  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_url: '', sync_token: '' })
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to disconnect');
    }
    S.shopSettings = await res.json();
    updateShopBrandUi();
    if (typeof window.refreshSyncChip === 'function') window.refreshSyncChip();
    showToast('Cloud sync disconnected', 'info');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// Security tab's own action — the PIN change no longer rides the settings save.
export async function submitPinChange() {
  const currentPin = document.getElementById('settings-current-pin')?.value.trim();
  const newPin = document.getElementById('settings-new-pin')?.value.trim();
  const msg = document.getElementById('settings-pin-msg');
  const fail = m => { if (msg) { msg.textContent = m; msg.classList.remove('hidden'); } };
  if (!newPin) return fail('Enter a new PIN to change it.');

  if (!S.recoveryConfigured) {
    fail('Set a Manager Recovery Password first so your PIN can be recovered if forgotten.');
    const recInput = document.getElementById('settings-recovery-new');
    if (recInput) setTimeout(() => recInput.focus(), 50);
    return;
  }

  try {
    const res = await fetch('/api/auth/change-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ old_pin: currentPin, new_pin: newPin })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Elevation can lapse while the modal is open — re-prompt, don't dead-end.
      if (res.status === 403 && (data.code === 'elevation_required' || /manager/i.test(data.error || ''))) {
        requireManagerPin('Enter manager PIN to change the PIN', () => submitPinChange());
        return;
      }
      return fail(data.error || 'Could not change the PIN.');
    }

    // The change invalidated this session and elevation — swap in the fresh
    // ones the server handed back, or the manager self-logs-out.
    if (data.token) { S.sessionToken = data.token; try { sessionStorage.setItem('pos_session', S.sessionToken); } catch (_) {} }
    if (data.elevationToken) setElevation(data.elevationToken, data.expiresAt);
    document.getElementById('settings-current-pin').value = '';
    document.getElementById('settings-new-pin').value = '';
    if (msg) msg.classList.add('hidden');
    showToast('Manager PIN updated', 'success');
  } catch (err) {
    fail('Could not reach the server.');
  }
}

export function syncRecoveryStatusUi() {
  const statusEl = document.getElementById('settings-recovery-status');
  if (statusEl) {
    if (S.recoveryConfigured) {
      statusEl.textContent = 'Configured';
      statusEl.className = 'text-xs font-semibold text-emerald-500';
    } else {
      statusEl.textContent = 'Not set';
      statusEl.className = 'text-xs font-semibold text-amber-500';
    }
  }
  const pinChip = document.getElementById('staff-pin-status-chip');
  if (pinChip) {
    const isFactory = Boolean(S.shopSettings?.pin_change_required);
    pinChip.textContent = isFactory ? 'Factory PIN 1234' : 'Custom Manager PIN';
    pinChip.className = isFactory ? 'tag tag--warn font-mono text-xs' : 'tag tag--pos font-mono text-xs';
  }
  const recChip = document.getElementById('staff-recovery-chip');
  if (recChip) {
    recChip.textContent = S.recoveryConfigured ? 'Recovery: Configured' : 'Recovery: Not set';
    recChip.className = S.recoveryConfigured ? 'tag tag--pos font-mono text-xs' : 'tag tag--warn font-mono text-xs';
  }
}

export async function submitRecoveryPasswordChange() {
  const newPw = (document.getElementById('settings-recovery-new')?.value || '').trim();
  const confirmPw = (document.getElementById('settings-recovery-confirm')?.value || '').trim();
  const msg = document.getElementById('settings-recovery-msg');
  const fail = m => { if (msg) { msg.textContent = m; msg.classList.remove('hidden'); } };

  if (newPw.length < 6) return fail('Recovery password must be at least 6 characters.');
  if (newPw === '1234') return fail('Recovery password cannot be 1234.');
  if (newPw !== confirmPw) return fail('The recovery passwords do not match.');

  if (!hasElevation()) {
    requireManagerPin('Enter manager PIN to set recovery password', () => submitRecoveryPasswordChange());
    return;
  }

  try {
    const res = await fetch('/api/auth/recovery-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recovery_password: newPw })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 403 && (data.code === 'elevation_required' || /manager/i.test(data.error || ''))) {
        requireManagerPin('Enter manager PIN to set recovery password', () => submitRecoveryPasswordChange());
        return;
      }
      return fail(data.error || 'Could not save recovery password.');
    }

    S.recoveryConfigured = true;
    syncRecoveryStatusUi();
    const newEl = document.getElementById('settings-recovery-new');
    const confEl = document.getElementById('settings-recovery-confirm');
    if (newEl) newEl.value = '';
    if (confEl) confEl.value = '';
    if (msg) msg.classList.add('hidden');
    showToast('Manager recovery password updated', 'success');
  } catch (err) {
    fail('Could not reach the server.');
  }
}

// -------------------------------------------------------------
// LICENSE ACTIVATION & VERIFICATION
// -------------------------------------------------------------
// Tone per status. Empty = draft-chip's default warn tone (trial).
// ponytail: inline styles instead of new CSS classes — five one-off tones.
const LICENSE_CHIP_STYLES = {
  trial: '',
  monthly: 'color:var(--info);border-color:var(--line);border-color:color-mix(in oklab,var(--info) 34%,transparent)',
  yearly: 'color:var(--pos);border-color:var(--line);border-color:color-mix(in oklab,var(--pos) 34%,transparent)',
  lifetime: 'color:var(--txt-2);border-color:var(--line);border-color:color-mix(in oklab,var(--txt-2) 30%,transparent)',
  expired: 'color:var(--danger);border-color:var(--line);border-color:color-mix(in oklab,var(--danger) 34%,transparent)'
};

export function licenseChipText(data) {
  const days = n => `${n} day${n === 1 ? '' : 's'} left`;
  switch (data.status) {
    case 'monthly': return `Monthly \u00b7 ${days(data.days_left)}`;
    case 'yearly': return `Yearly \u00b7 ${days(data.days_left)}`;
    case 'lifetime': return 'Lifetime license';
    case 'expired': return 'License expired \u2014 activate';
    default: return `Trial: ${days(data.trial_days_left)}`;
  }
}

export function dismissLicenseOverlay() {
  if (S.licenseRequired) return;
  const overlay = document.getElementById('license-overlay');
  if (overlay) overlay.classList.add('hidden');
  syncAppInert();
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('tp:modals-cleared'));
  }
}

export function extractLicenseKeyClient(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const compact = s.replace(/\s+/g, '');
  if (/^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{40,}$/.test(compact)) return compact;
  const chatMatch = s.match(/(ey[A-Za-z0-9_-]{14,}\.[A-Za-z0-9_-]{40,})/) || s.match(/([A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{40,})/);
  if (chatMatch) return chatMatch[1];
  return s;
}

export function inspectLicenseKeyClient(raw, currentMachineId = '') {
  const cleaned = extractLicenseKeyClient(raw);
  if (!cleaned) return null;
  if (cleaned.startsWith('TP-') && !cleaned.includes('.')) {
    return { ok: false, message: 'You pasted your Machine ID. Paste the signed License Key from the vendor.' };
  }
  const parts = cleaned.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, message: 'Incomplete key format (expected payload.signature).' };
  }
  try {
    const b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const jsonStr = atob(padded);
    const payload = JSON.parse(jsonStr);
    const plan = (payload.plan_type || 'lifetime').toUpperCase();
    const who = payload.customer_name || 'This workstation';
    const exp = payload.expires_at ? `until ${payload.expires_at}` : 'no expiry';
    if (currentMachineId && payload.machine_id && payload.machine_id !== currentMachineId) {
      return {
        ok: false,
        message: `Key is bound to ${payload.machine_id} (this PC is ${currentMachineId}).`
      };
    }
    return {
      ok: true,
      cleaned,
      message: `Ready: ${who} · ${plan} (${exp})`
    };
  } catch (_) {
    return { ok: false, message: 'Could not decode license key payload.' };
  }
}

export function updateLicensePreview(inputId = 'license-key-input', previewId = 'license-key-preview') {
  const input = document.getElementById(inputId);
  const preview = document.getElementById(previewId);
  if (!input || !preview) return;
  const currentMid = (
    document.getElementById('license-machine-id')?.textContent ||
    document.getElementById('license-card-machine-id')?.textContent ||
    ''
  ).trim();
  const info = inspectLicenseKeyClient(input.value, currentMid.startsWith('TP-') ? currentMid : '');
  if (!info) {
    preview.classList.add('hidden');
    preview.textContent = '';
    return;
  }
  preview.textContent = info.message;
  preview.style.color = info.ok ? 'var(--pos)' : 'var(--warn)';
  preview.classList.remove('hidden');
}

export async function copyMachineId(btnEl) {
  const mid = (
    document.getElementById('license-machine-id')?.textContent ||
    document.getElementById('license-card-machine-id')?.textContent ||
    document.getElementById('setup-machine-id')?.textContent ||
    ''
  ).trim();
  if (!mid || mid === 'Loading...' || mid === '-') {
    showToast('Machine ID is still loading', 'warning');
    return;
  }
  const copied = await copyTextSafe(mid);
  if (copied) {
    if (btnEl) {
      const prev = btnEl.innerHTML;
      btnEl.textContent = 'Copied!';
      setTimeout(() => { btnEl.innerHTML = prev; }, 1600);
    }
    showToast(`Copied Machine ID: ${mid}`, 'success');
  } else {
    showToast(`Machine ID: ${mid}`, 'info');
  }
}

export async function pasteLicenseKeyTo(inputId = 'license-key-input', previewId = 'license-key-preview') {
  const input = document.getElementById(inputId);
  if (!input) return;
  try {
    if (navigator.clipboard?.readText) {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        input.value = extractLicenseKeyClient(text);
        updateLicensePreview(inputId, previewId);
        return;
      }
    }
    input.focus();
    showToast('Press Ctrl+V to paste your license key', 'info');
  } catch (_) {
    input.focus();
    showToast('Press Ctrl+V to paste your license key', 'info');
  }
}

export function handleLicenseFileUpload(event, inputId = 'license-key-input', previewId = 'license-key-preview') {
  const file = event.target?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function (e) {
    const raw = String(e.target?.result || '');
    const input = document.getElementById(inputId);
    if (input) {
      input.value = extractLicenseKeyClient(raw);
      updateLicensePreview(inputId, previewId);
      showToast(`Loaded key from ${file.name}`, 'info');
    }
    event.target.value = '';
  };
  reader.readAsText(file);
}

export async function checkLicenseStatus(forceOverlay = false) {
  try {
    const res = await fetch('/api/license/status');
    const data = await res.json();
    syncServiceModeUi(Boolean(data.service_mode));
    syncRunningVersionUi(data.version);
    const overlay = document.getElementById('license-overlay');
    const machineIdEl = document.getElementById('license-machine-id');
    const setupMidEl = document.getElementById('setup-machine-id');

    if (machineIdEl) machineIdEl.textContent = data.machine_id || 'Unknown';
    if (setupMidEl) setupMidEl.textContent = data.machine_id || 'Unknown';

    S.licenseRequired = !!data.license_required;
    // A lifetime license has nothing to activate — a chip click confirms the
    // license instead of reopening the key-paste form. Every other status
    // (trial = activate early, monthly/yearly = renew, expired = locked) has
    // a reason for the overlay.
    if (data.license_required || (forceOverlay && data.status !== 'lifetime')) {
      if (overlay) showGate('license-overlay');
    } else {
      if (overlay) overlay.classList.add('hidden');
      if (forceOverlay && data.status === 'lifetime') {
        showToast(`Licensed to ${data.customer_name || 'this workstation'} - no expiry`, 'success');
      }
    }
    syncAppInert();

    // Escape hatch for the mid-trial "chip click" path: the overlay can be
    // dismissed only while the trial still runs. Locked installs never see it,
    // so the gate stays a gate.
    const dismiss = document.getElementById('license-dismiss');
    if (dismiss) dismiss.classList.toggle('hidden', !!data.license_required);
    const closeX = document.getElementById('license-close-x');
    if (closeX) closeX.classList.toggle('hidden', !!data.license_required);

    // Status chip: Trial / Monthly / Yearly / Lifetime — click opens the
    // license overlay. Hidden only on the locked screen, where the overlay
    // itself is the message.
    const chip = document.getElementById('trial-chip');
    if (chip) {
      if (data.license_required) {
        chip.classList.add('hidden');
      } else {
        chip.classList.remove('hidden');
        chip.style.cssText = LICENSE_CHIP_STYLES[data.status] ?? '';
        chip.textContent = licenseChipText(data);
        chip.title = data.activated
          ? `Licensed to ${data.customer_name || 'this workstation'}${data.expires_at ? ` until ${data.expires_at}` : ', no expiry'}`
          : 'Trial days remaining. Click to activate this workstation now.';
      }
    }
  } catch (err) {
    console.error('License check failed:', err);
    showToast('License status could not be checked; the trial chip may be stale', 'warning');
  }
}

export async function submitLicenseActivation() {
  const input = document.getElementById('license-key-input');
  const errorEl = document.getElementById('license-error');
  const btn = document.getElementById('btn-activate-license');
  const key = extractLicenseKeyClient(input?.value || '');

  if (!key) {
    if (errorEl) { errorEl.textContent = 'Please paste a license key'; errorEl.classList.remove('hidden'); }
    return;
  }

  if (key.startsWith('TP-') && !key.includes('.')) {
    if (errorEl) {
      errorEl.textContent = 'You pasted your Machine ID. Please enter the signed License Key issued by the vendor.';
      errorEl.classList.remove('hidden');
    }
    return;
  }

  const wasLocked = Boolean(S.licenseRequired);
  const prevBtnText = btn ? btn.textContent : 'Activate License';
  if (btn) { btn.disabled = true; btn.textContent = 'Activating...'; }

  try {
    const res = await fetch('/api/license/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: key })
    });
    const data = await res.json();

    if (data.activated) {
      const overlay = document.getElementById('license-overlay');
      if (overlay) overlay.classList.add('hidden');
      if (input) input.value = '';
      document.getElementById('license-key-preview')?.classList.add('hidden');
      if (errorEl) errorEl.classList.add('hidden');
      showToast(`License activated for ${data.customer_name || 'Customer'}`, 'success');
      await checkLicenseStatus(false);
      await renderLicenseCard();
      syncAppInert();
      if (wasLocked) {
        setTimeout(() => window.location.reload(), 600);
      }
    } else {
      throw new Error(data.error || 'Activation failed');
    }
  } catch (err) {
    if (errorEl) {
      errorEl.textContent = err.message || 'Invalid license key';
      errorEl.classList.remove('hidden');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = prevBtnText; }
  }
}

export async function submitSettingsLicenseActivation() {
  const input = document.getElementById('settings-license-key-input');
  const msgEl = document.getElementById('settings-license-msg');
  const btn = document.getElementById('btn-settings-activate-license');
  const key = extractLicenseKeyClient(input?.value || '');
  const showMsg = (text, ok) => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.style.color = ok ? 'var(--pos)' : 'var(--danger)';
    msgEl.classList.remove('hidden');
  };

  if (!key) {
    showMsg('Please paste or load a license key first.', false);
    input?.focus();
    return;
  }
  if (key.startsWith('TP-') && !key.includes('.')) {
    showMsg('You pasted your Machine ID. Please paste the signed License Key from the vendor.', false);
    return;
  }

  const prevHtml = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Activating...'; }
  try {
    const res = await fetch('/api/license/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ license_key: key })
    });
    const data = await res.json();
    if (!data.activated) throw new Error(data.error || 'Activation failed');
    if (input) input.value = '';
    document.getElementById('settings-license-preview')?.classList.add('hidden');
    showMsg(`Activated for ${data.customer_name || 'this workstation'} (${licenseChipText(data)})`, true);
    showToast(`License activated for ${data.customer_name || 'Customer'}`, 'success');
    await checkLicenseStatus(false);
    await renderLicenseCard();
  } catch (err) {
    showMsg(err.message || 'Invalid license key', false);
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = prevHtml; }
  }
}

// -------------------------------------------------------------
// MANAGER PIN AUTHENTICATION
// -------------------------------------------------------------

const FIRST_RUN_PROFILES = [
  ['phone', 'profile.phone_title', 'Phone Repair', 'profile.phone_desc', 'Repair bench, claim stubs, and whole-unit parts inventory.'],
  ['pc', 'profile.pc_title', 'PC & Electronics', 'profile.pc_desc', 'Repair bench, claim stubs, and serial number tracking.'],
  ['grocery', 'profile.grocery_title', 'Grocery & Market', 'profile.grocery_desc', 'Fast counter checkout with decimal weights (kg, L); bench hidden.'],
  ['retail', 'profile.retail_title', 'General Retail', 'profile.retail_desc', 'Counter barcode and SKU sales; repair bench hidden.'],
  ['service', 'profile.service_title', 'Service / Labor', 'profile.service_desc', 'Repair bench, service tickets, and labor billing.'],
  ['hybrid', 'profile.hybrid_title', 'Hybrid (All Active)', 'profile.hybrid_desc', 'All modules enabled: repair bench, decimal qty, and serials.']
];

export function promptFirstRunStoreProfile() {
  if (typeof document === 'undefined' || !document.body) return Promise.resolve(null);
  const current = S.shopSettings?.business_type || 'hybrid';
  let modal = document.getElementById('modal-setup-profile');
  if (!modal) {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="modal-setup-profile" class="modal-backdrop fixed inset-0 z-[96] flex items-center justify-center hidden p-4"
        role="dialog" aria-modal="true" aria-labelledby="setup-profile-title">
        <div class="modal-card w-full max-w-lg">
          <div class="modal-card__head">
            <h3 id="setup-profile-title" class="modal-card__title">
              <i class="ph ph-storefront w-4 h-4 text-[var(--accent)]"></i> <span data-i18n="profile.setup_title">${escHtml(t('profile.setup_title', 'Choose Your Store Profile'))}</span>
            </h3>
            <button type="button" id="setup-profile-x" class="modal-card__x" aria-label="Close">
              <i class="ph ph-x w-4 h-4"></i>
            </button>
          </div>
          <form id="form-setup-profile" class="modal-card__body space-y-3">
            <p class="foot-note" data-i18n="profile.setup_hint">${escHtml(t('profile.setup_hint', 'Pick how your store operates. You can switch profiles anytime from the top bar or Settings.'))}</p>
            <div id="setup-profile-options" class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              ${FIRST_RUN_PROFILES.map(([id, titleKey, title, descKey, desc]) => `
                <label class="flex items-start gap-2.5 p-2.5 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] cursor-pointer min-h-[44px] hover:border-[var(--accent)]">
                  <input type="radio" name="setup-profile-choice" value="${escHtml(id)}" class="mt-0.5 shrink-0">
                  <span class="min-w-0 flex-1">
                    <span class="block text-xs font-semibold text-[var(--txt)]" data-i18n="${titleKey}">${escHtml(t(titleKey, title))}</span>
                    <span class="block text-[11px] leading-snug text-[var(--txt-3)]" data-i18n="${descKey}">${escHtml(t(descKey, desc))}</span>
                  </span>
                </label>`).join('')}
            </div>
            <div class="modal-card__foot px-0 pb-0 pt-1">
              <button type="button" id="setup-profile-skip" class="btn-quiet" data-i18n="profile.keep_current">${escHtml(t('profile.keep_current', 'Keep Current'))}</button>
              <button type="submit" id="setup-profile-apply" class="btn-primary" data-i18n="profile.apply_btn">${escHtml(t('profile.apply_btn', 'Apply Profile'))}</button>
            </div>
          </form>
        </div>
      </div>`);
    modal = document.getElementById('modal-setup-profile');
  }

  const radios = modal.querySelectorAll('input[name="setup-profile-choice"]');
  radios.forEach(r => { r.checked = (r.value === current); });

  return new Promise(resolve => {
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      S.setupProfileResolveFn = null;
      closeModal('modal-setup-profile');
      resolve(val);
    };
    S.setupProfileResolveFn = finish;

    const form = document.getElementById('form-setup-profile');
    const skipBtn = document.getElementById('setup-profile-skip');
    const xBtn = document.getElementById('setup-profile-x');

    modal.onkeydown = e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        finish(null);
      }
    };
    if (xBtn) xBtn.onclick = () => finish(null);
    if (skipBtn) skipBtn.onclick = () => finish(null);
    if (form) {
      form.onsubmit = async e => {
        e.preventDefault();
        const picked = modal.querySelector('input[name="setup-profile-choice"]:checked')?.value || current;
        const applyBtn = document.getElementById('setup-profile-apply');
        if (applyBtn) applyBtn.disabled = true;
        try {
          if (picked && picked !== (S.shopSettings?.business_type || 'hybrid')) {
            await switchActiveBusinessProfile(picked);
          }
          finish(picked);
        } finally {
          if (applyBtn) applyBtn.disabled = false;
        }
      };
    }

    openModal('modal-setup-profile');
  });
}

// Every fresh install ships with PIN 1234, so a shop that never visits Settings would
// run forever with a PIN that is printed in the manual. Block the app until it changes.
export function enforcePinSetup() {
  const overlay = document.getElementById('pin-setup-overlay');
  if (!overlay) return;
  if (S.licenseRequired) return; // one gate at a time: activation reload re-runs this
  if (!S.shopSettings.pin_change_required || sessionStorage.getItem('pin_setup_skipped') === '1') {
    overlay.classList.add('hidden');
    syncAppInert();
    return;
  }

  // Pre-fill shop name & details if empty
  [
    ['setup-shop-name', S.shopSettings.gcash_name],
    ['setup-owner-name', S.shopSettings.owner_name],
    ['setup-shop-address', S.shopSettings.shop_address],
    ['setup-shop-phone', S.shopSettings.gcash_number],
    ['setup-footer-note', S.shopSettings.shop_footer_note],
    ['setup-warranty-days', S.shopSettings.warranty_days || '7']
  ].forEach(([id, val]) => {
    const el = document.getElementById(id);
    if (el && !el.value) el.value = val || '';
  });

  // Sync active width button with current setting
  const curWidth = S.shopSettings.receipt_paper_width || '80mm';
  overlay.querySelectorAll('[data-setup-width]').forEach(b => {
    const active = b.dataset.setupWidth === curWidth;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  overlay.classList.remove('hidden');
  syncAppInert();
  setTimeout(() => {
    const shopNameInput = document.getElementById('setup-shop-name');
    const target = (shopNameInput && !shopNameInput.value) ? shopNameInput : document.getElementById('pin-setup-new');
    target?.focus();
  }, 100);
}

let isPinSetupSubmitting = false;
// True once an attempt has successfully changed the PIN — a retry then skips
// change-pin instead of re-sending the factory PIN (which now fails).
let pinSetupPinChanged = false;
let pinSetupRecoverySaved = false;

export function openPinSetup() {
  try { sessionStorage.removeItem('pin_setup_skipped'); } catch (_) {}
  enforcePinSetup();
}

export function skipPinSetup() {
  if (isPinSetupSubmitting || S.serviceMode) return;
  try { sessionStorage.setItem('pin_setup_skipped', '1'); } catch (_) {}
  document.getElementById('pin-setup-overlay')?.classList.add('hidden');
  syncAppInert();
  showToast('Setup skipped. You can configure shop name and PIN anytime in Settings.', 'info');
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('tp:pin-setup-done'));
  }
}

export async function submitPinSetup() {
  if (isPinSetupSubmitting) return;
  const shopName = (document.getElementById('setup-shop-name')?.value || '').trim();
  const ownerName = (document.getElementById('setup-owner-name')?.value || '').trim();
  const shopAddress = (document.getElementById('setup-shop-address')?.value || '').trim();
  const shopPhone = (document.getElementById('setup-shop-phone')?.value || '').trim();
  const footerNote = (document.getElementById('setup-footer-note')?.value || '').trim();
  const warrantyDays = (document.getElementById('setup-warranty-days')?.value || '').trim() || '7';
  const newPin = (document.getElementById('pin-setup-new')?.value || '').trim();
  const confirmPin = (document.getElementById('pin-setup-confirm')?.value || '').trim();
  const recoveryPw = (document.getElementById('pin-setup-recovery')?.value || '').trim();
  const confirmRecoveryPw = (document.getElementById('pin-setup-recovery-confirm')?.value || '').trim();
  const activeWidthBtn = document.querySelector('[data-setup-width].is-active');
  const paperWidth = activeWidthBtn?.dataset?.setupWidth || '80mm';
  const shouldSeedParts = document.getElementById('setup-seed-parts')?.checked ?? false;
  const errorEl = document.getElementById('pin-setup-error');
  if (errorEl) errorEl.classList.add('hidden');
  ['pin-setup-new', 'pin-setup-confirm', 'pin-setup-recovery', 'pin-setup-recovery-confirm'].forEach(id => document.getElementById(id)?.removeAttribute('aria-invalid'));
  const fail = msg => {
    if (errorEl) { errorEl.textContent = msg; errorEl.classList.remove('hidden'); }
    // PIN-related failures mark the fields; the error paragraph is a live
    // region (role="alert"), so the message is announced.
    if (/PIN/i.test(msg)) ['pin-setup-new', 'pin-setup-confirm'].forEach(id => document.getElementById(id)?.setAttribute('aria-invalid', 'true'));
    if (/recovery password/i.test(msg)) ['pin-setup-recovery', 'pin-setup-recovery-confirm'].forEach(id => document.getElementById(id)?.setAttribute('aria-invalid', 'true'));
  };

  if (!shopName) return fail('Please enter your shop name.');
  if (!/^\d{4,}$/.test(newPin)) return fail('PIN must be at least 4 digits.');
  if (newPin === '1234') return fail('Choose a PIN other than 1234, or click "Keep factory PIN / Skip" below.');
  if (newPin !== confirmPin) return fail('The two PINs do not match.');
  if (recoveryPw.length < 6) return fail('Recovery password must be at least 6 characters.');
  if (recoveryPw === '1234') return fail('Recovery password cannot be 1234.');
  if (recoveryPw === newPin) return fail('Recovery password cannot be the same as your PIN.');
  if (recoveryPw !== confirmRecoveryPw) return fail('The recovery passwords do not match.');

  const submitBtn = document.querySelector('[data-action="save-pin-setup"]');
  const skipBtn = document.querySelector('[data-action="skip-pin-setup"]');
  const origText = submitBtn ? submitBtn.textContent : '';

  try {
    isPinSetupSubmitting = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Configuring shop...'; }
    if (skipBtn) skipBtn.disabled = true;

    // A retry after a partial failure must not re-send the factory PIN: the
    // previous attempt already changed it, so only the remaining steps run.
    if (pinSetupPinChanged) {
      showToast('PIN already set — finishing setup…', 'info');
    } else {
      const res = await fetch('/api/auth/change-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ old_pin: '1234', new_pin: newPin })
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 403 && (data.code === 'elevation_required' || /manager/i.test(data.error || ''))) {
          requireManagerPin('Enter manager PIN to set your new PIN', () => submitPinSetup());
          return;
        }
        return fail(data.error || 'Could not change PIN.');
      }

      if (data.token) { S.sessionToken = data.token; try { sessionStorage.setItem('pos_session', S.sessionToken); } catch (_) {} }
      if (data.elevationToken) setElevation(data.elevationToken, data.expiresAt);
      pinSetupPinChanged = true;
    }

    if (!pinSetupRecoverySaved) {
      const recRes = await fetch('/api/auth/recovery-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recovery_password: recoveryPw })
      });
      if (!recRes.ok) {
        const rdata = await recRes.json().catch(() => ({}));
        return fail(rdata.error || 'Could not save recovery password — submit again to retry (your PIN is already set).');
      }
      pinSetupRecoverySaved = true;
      S.recoveryConfigured = true;
    }

    // Save shop settings (api.js fetch automatically attaches session & X-Elevation)
    const settingsPayload = {
      gcash_name: shopName,
      owner_name: ownerName || S.shopSettings.owner_name || '',
      shop_address: shopAddress || S.shopSettings.shop_address || '',
      receipt_paper_width: paperWidth,
      gcash_number: shopPhone || S.shopSettings.gcash_number,
      shop_footer_note: footerNote || S.shopSettings.shop_footer_note,
      warranty_days: warrantyDays
    };

    // Settings save is critical — a silent failure here used to announce
    // "configured successfully" while the shop ran on placeholder defaults.
    const settingsRes = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settingsPayload)
    });
    if (!settingsRes.ok) {
      const sdata = await settingsRes.json().catch(() => ({}));
      return fail(sdata.error || 'Shop settings could not be saved — submit again to retry (your PIN is already set).');
    }

    // Optionally seed 17 standard phone repair parts with 0 initial stock.
    // Seeding is convenience, not critical: report it, but don't block setup.
    if (shouldSeedParts) {
      const seedRes = await fetch('/api/inventory/seed-starter', { method: 'POST' });
      if (!seedRes.ok) showToast('Shop is ready, but starter parts could not be seeded - add parts or import a CSV.', 'warning');
    }

    const setupKey = extractLicenseKeyClient(document.getElementById('setup-license-key')?.value || '');
    if (setupKey) {
      try {
        const licRes = await fetch('/api/license/activate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ license_key: setupKey })
        });
        const licData = await licRes.json().catch(() => ({}));
        if (licData.activated) {
          await checkLicenseStatus(false);
        } else {
          showToast(`Shop saved, but license key was not activated: ${licData.error || 'invalid key'}`, 'warning');
        }
      } catch (licErr) {
        showToast(`Shop saved, but license key could not be verified: ${licErr.message || 'network error'}`, 'warning');
      }
    }

    await loadShopSettings();
    await loadPosCatalog();
    pinSetupPinChanged = false;
    pinSetupRecoverySaved = false;
    const recEl = document.getElementById('pin-setup-recovery');
    if (recEl) recEl.value = '';
    const recConfEl = document.getElementById('pin-setup-recovery-confirm');
    if (recConfEl) recConfEl.value = '';
    document.getElementById('pin-setup-overlay')?.classList.add('hidden');
    syncAppInert();
    showToast('Shop configured successfully! Ready for sales.', 'success');
    await promptFirstRunStoreProfile();
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('tp:pin-setup-done'));
    }
  } catch (err) {
    fail('Could not reach the server.');
  } finally {
    isPinSetupSubmitting = false;
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = origText || 'Save & Launch Shop'; }
    if (skipBtn) skipBtn.disabled = false;
  }
}

export function requireManagerPin(reason, callback, opts = {}) {
  // opts.fresh: always prompt even when unlocked -- kept for callers whose
  // wording implies a fresh PIN; the elevation token is short-lived anyway.
  if (S.isManagerUnlocked && !opts.fresh) {
    callback();
    return;
  }

  S.pendingPinCallback = callback;
  const reasonEl = document.getElementById('pin-prompt-reason');
  const errorEl = document.getElementById('pin-error');
  const inputEl = document.getElementById('pin-input');

  if (reasonEl) reasonEl.textContent = reason || 'Enter manager PIN to continue';
  if (errorEl) errorEl.classList.add('hidden');
  if (inputEl) { inputEl.value = ''; inputEl.removeAttribute('aria-invalid'); }

  openModal('modal-pin');
  setTimeout(() => { if (inputEl) inputEl.focus(); }, 100);
}

// Elevation: the PIN modal now trades the manager PIN for a signed 15-minute
// elevation token (verified server-side on every privileged request).
export async function submitPinVerification() {
  const inputEl = document.getElementById('pin-input');
  const errorEl = document.getElementById('pin-error');
  const pin = (inputEl?.value || '').trim();
  inputEl?.removeAttribute('aria-invalid');

  if (!pin) {
    if (errorEl) { errorEl.textContent = 'Please enter PIN'; errorEl.classList.remove('hidden'); }
    inputEl?.setAttribute('aria-invalid', 'true');
    return;
  }

  try {
    const res = await fetch('/api/auth/elevate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      // Lockout surfaces its real message ('Locked for 43s').
      if (errorEl) { errorEl.textContent = data.error || 'Verification failed'; errorEl.classList.remove('hidden'); }
      inputEl?.setAttribute('aria-invalid', 'true');
      if (inputEl) inputEl.focus();
      return;
    }

    if (data.valid) {
      setElevation(data.elevationToken, data.expiresAt);
      closeModal('modal-pin');
      if (errorEl) errorEl.classList.add('hidden');

      // Re-render inventory table if currently visible so cost prices appear
      if (S.currentTab === 'inventory') loadInventoryTable();

      if (S.pendingPinCallback) {
        const cb = S.pendingPinCallback;
        S.pendingPinCallback = null;
        cb();
      }
    } else {
      if (errorEl) { errorEl.textContent = 'Incorrect PIN'; errorEl.classList.remove('hidden'); }
      if (inputEl) { inputEl.value = ''; inputEl.focus(); }
    }
  } catch (err) {
    if (errorEl) { errorEl.textContent = 'Verification failed'; errorEl.classList.remove('hidden'); }
  }
}

export function closePinModal() {
  closeModal('modal-pin');
  S.pendingPinCallback = null;
}

export function formatCostPrice(value) {
  if (S.costPricesRevealed) return fmtMoney(value);
  return '••••';
}

export function toggleCostPriceReveal() {
  // costPricesRevealed is a display flag of its own: overwriting
  // isManagerUnlocked here left hasElevation() true while the unlock flag was
  // false, so one manager surface re-prompted while another did not.
  if (S.costPricesRevealed) {
    S.costPricesRevealed = false;
    loadInventoryTable();
  } else {
    requireManagerPin('Enter manager PIN to reveal cost prices', () => {
      S.costPricesRevealed = true;
      loadInventoryTable();
    });
  }
}

export async function triggerResetDemoData() {
  // The elevation token proves a fresh manager PIN entry; the body no longer
  // carries one.
  requireManagerPin('Enter manager PIN to confirm Demo Data Reset', async () => {
    if (!await confirmModal('This will wipe active transactions and restore clean demonstration parts & sales.', { title: 'Reset demo data?', yes: 'Wipe & reset', danger: true })) return;
    try {
      const res = await fetch('/api/settings/reset-demo', { method: 'POST' });
      if (!res.ok) throw new Error('Reset failed');
      closeModal('modal-settings');
      showToast('Demo data reset successfully', 'success');
      setTimeout(() => window.location.reload(), 800);
    } catch (err) {
      showToast(`Error: ${err.message}`, 'error');
    }
  });
}

// -------------------------------------------------------------
// STAFF MANAGEMENT (manager-gated, lives in Store & print settings)
// -------------------------------------------------------------
export async function renderStaffPanel() {
  syncRecoveryStatusUi();
  const list = document.getElementById('staff-list');
  if (!list) return;
  let staff = [];
  let failed = false;
  let res = null;
  let failErr = null;
  try {
    res = await fetch('/api/auth/staff');
    if (res.ok) {
      staff = await res.json();
      try { localStorage.setItem('pos_staff_roster', JSON.stringify(staff.map(s => ({ id: s.id, name: s.name })))); } catch (_) {}
    } else {
      failed = true;
    }
  } catch (err) {
    failed = true;
    failErr = err;
  }
  if (failed) {
    // A fetch failure rendered as "No staff yet" once and invited the manager
    // to re-add existing cashiers. Say what actually happened instead.
    const reason = await describeLoadFailure(failErr, res);
    list.innerHTML = `
      <div class="empty">
        <div class="empty__icon"><i class="ph ph-wifi-slash w-5 h-5"></i></div>
        <div class="empty__title">Couldn't load staff</div>
        <p class="empty__body">${escHtml(reason)} This list may be out of date; retry before adding anyone new.</p>
        <button type="button" class="chip" data-action="reload-staff">Retry</button>
      </div>`;
    return;
  }
  const countChip = document.getElementById('staff-count-chip');
  if (countChip) {
    countChip.textContent = `${staff.length} cashier account${staff.length === 1 ? '' : 's'}`;
    countChip.className = 'tag font-mono text-xs';
  }
  list.innerHTML = staff.length === 0
    ? '<p class="foot-note">No staff yet. Add one so sales and returns are logged under their name.</p>'
    : staff.map(s => {
        const init = escHtml((s.name || '?').trim().slice(0, 2).toUpperCase());
        return `
      <div class="staff-row flex items-center gap-2.5">
        <span class="staff-row__avatar font-mono" aria-hidden="true">${init}</span>
        <div class="flex-1 min-w-0">
          <span class="text-xs font-bold text-[var(--txt)] truncate block">${escHtml(s.name)}</span>
          <span class="foot-note">Cashier PIN active</span>
        </div>
        <button type="button" class="btn-mini" data-staff-act="reset" data-staff-id="${s.id}" data-staff-name="${escHtml(s.name)}">Reset PIN</button>
        <button type="button" class="btn-mini btn-mini--danger" data-staff-act="deactivate" data-staff-id="${s.id}" data-staff-name="${escHtml(s.name)}">Deactivate</button>
      </div>`;
      }).join('');
}

export async function submitNewStaff() {
  const name = document.getElementById('staff-new-name')?.value.trim();
  const pin = document.getElementById('staff-new-pin')?.value.trim();
  const msg = document.getElementById('staff-msg');
  const fail = m => { if (msg) { msg.textContent = m; msg.classList.remove('hidden'); } };
  if (!name || !pin) return fail('Name and PIN are both required.');
  try {
    const res = await fetch('/api/auth/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, pin })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return fail(data.error || 'Could not add staff.');
    document.getElementById('staff-new-name').value = '';
    document.getElementById('staff-new-pin').value = '';
    if (msg) msg.classList.add('hidden');
    renderStaffPanel();
    showToast(`Staff "${name}" added`, 'success');
  } catch (err) {
    fail('Could not reach the server.');
  }
}

export async function resetStaffPinPrompt(id, name) {
  const pin = await inputModal(`New PIN for ${name}`, { placeholder: 'At least 4 digits, not 1234', inputType: 'password', yes: 'Reset PIN' });
  if (pin === null || !pin.trim()) return;
  try {
    const res = await fetch(`/api/auth/staff/${id}/reset-pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pin.trim() })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Reset failed');
    showToast(`PIN reset for ${name} — their open tab logs out on next use`, 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

export async function deactivateStaffPrompt(id, name) {
  if (!await confirmModal(`${name} will no longer be able to log in. Their history in the audit log is kept.`, { title: 'Deactivate staff?', yes: 'Deactivate', danger: true })) return;
  try {
    const res = await fetch(`/api/auth/staff/${id}/deactivate`, { method: 'POST' });
    if (!res.ok) throw new Error('Deactivation failed');
    try {
      const cached = JSON.parse(localStorage.getItem('pos_staff_roster') || '[]');
      localStorage.setItem('pos_staff_roster', JSON.stringify(cached.filter(s => s.id !== id)));
    } catch (_) {}
    renderStaffPanel();
    showToast(`${name} deactivated`, 'success');
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// -------------------------------------------------------------
// AUDIT LOG VIEW (manager-gated tab, read-only)
// -------------------------------------------------------------
const AUDIT_PAGE = 100;
let auditOffset = 0;     // paging cursor for "Load more"
let auditGen = 0;        // generation token: a stale filter fetch must not win the DOM
let auditCategory = '';  // active category chip ('' = All)
let auditShown = 0;      // rows on screen for the current filter
let auditInited = false; // one-time filter listener wiring

// ---- Human-readable action labels ----------------------------------------
// Re-keyed 2026-09-27 from the actions the server actually emits
// (SELECT DISTINCT category, action FROM audit_log). Keys not in this map
// still render via the fallback in auditLabel().
const ACTION_LABELS = {
  // security
  'security login':              'Signed in',
  'security login_failed':       'Wrong PIN',
  'security logout':             'Signed out',
  'security elevate':            'Elevation granted',
  'security elevate_failed':     'Elevation failed',
  'security change_pin':         'PIN changed',
  'security staff_create':       'Staff added',
  'security staff_reset_pin':    'Staff PIN reset',
  'security staff_deactivate':   'Staff deactivated',
  'security uninstall_failed':   'Uninstall wrong PIN',
  'security reset_everything_failed': 'Reset wrong PIN',
  'security report_login':       'Report page signed in',
  'security report_login_failed':'Report page wrong PIN',
  // sale / receipt
  'sale create':                 'Sale recorded',
  'sale void':                   'Sale voided',
  'receipt reprint':             'Receipt reprinted',
  // credit
  'credit settle':               'Credit settled',
  'credit set_limit':            'Credit limit set',
  // return
  'return create':               'Warranty return',
  // inventory
  'inventory create':            'Part added',
  'inventory update':            'Part updated',
  'inventory adjust_stock':      'Stock adjusted',
  'inventory archive':           'Part archived',
  'inventory unarchive':         'Part unarchived',
  'inventory delete':            'Part deleted',
  'inventory export':            'Inventory exported',
  'inventory import':            'CSV imported',
  'inventory bulk_edit':         'Bulk edit parts',
  'inventory seed_starter':      'Starter catalog seeded',
  // settings
  'settings update':             'Settings changed',
  'settings cloud_paired':       'Cloud register paired',
  // print
  'print sale':                  'Sale receipt printed',
  'print return':                'Return slip printed',
  'print payment':               'Payment receipt printed',
  'print drawer':                'Cash drawer kicked',
  'print test':                  'Test slip printed',
  // shift / day close / system
  'shift open':                  'Shift opened',
  'shift close':                 'Shift closed',
  'day_close close':             'Day closed',
  'system backup':               'Backup triggered',
  'system restore':              'Backup restored',
  'system export':               'Data exported',
  'system shutdown':             'Server shut down',
  'system reset_demo':           'Demo data reset',
  'system reset_everything':     'Factory reset everything',
  'system uninstall':            'System uninstalled',
  'system update_apply':         'App update applied',
};

// ---- Category → quiet text label ------------------------------------------
// The feed colors outcomes, not categories, so a category is a plain word in
// the meta line, never a colored badge.
const CATEGORY_LABELS = {
  security:  'Security',
  sale:      'Sales',
  receipt:   'Sales',
  print:     'Printer',
  credit:    'Credits',
  return:    'Returns',
  inventory: 'Stock',
  settings:  'Settings',
  shift:     'Shift',
  day_close: 'Day close',
  system:    'System',
};

function auditCategoryLabel(category) {
  return CATEGORY_LABELS[category] || category;
}

// Category dots: the color anchor the eye scans by (user-requested highlight).
// They identify the category only; good/bad still lives in the sentence color,
// so a routine green dot never disguises a red outcome.
const CATEGORY_DOT_CLASS = {
  security:  'danger',
  sale:      'pos',
  receipt:   'pos',
  credit:    'info',
  return:    'info',
  inventory: 'warn',
};
const auditCatDot = (c) => {
  const m = CATEGORY_DOT_CLASS[c];
  return `<span class="audit-cat-dot${m ? ` audit-cat-dot--${m}` : ''}"></span>`;
};
// Manager override on a staff session: a real status worth spotting fast.
const auditElevBadge = () => ' <span class="audit-elev-badge">elevated</span>';

function auditLabel(r) {
  const key = `${r.category} ${r.action}`;
  return ACTION_LABELS[key] || r.action.replace(/_/g, ' ');
}

function formatReason(r) {
  if (!r) return '';
  const map = {
    damage: 'Damaged stock',
    damaged: 'Damaged stock',
    defect: 'Defective unit',
    defective: 'Defective unit',
    audit_correction: 'Audit recount',
    correction: 'Inventory recount',
    warranty: 'Warranty write-off',
    supplier_return: 'Returned to supplier',
    lost: 'Missing / lost stock',
    expired: 'Expired'
  };
  return map[r] || String(r).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// ---- Sentence feed: one human line per entry -------------------------------
// parseAuditDetail: the raw detail JSON, or null when the row carries none.
// A malformed payload surfaces as { raw }, so broken JSON is inspectable
// instead of silently blank.
function parseAuditDetail(r) {
  try {
    const d = r.detail ? JSON.parse(r.detail) : null;
    return d && typeof d === 'object' && Object.keys(d).length ? d : null;
  } catch (_) {
    return { raw: String(r.detail) };
  }
}

function auditPayloadHtml(d) {
  const rows = Object.entries(d).map(([k, v]) => {
    const val = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return `<div><dt>${escHtml(k)}</dt><dd>${escHtml(val)}</dd></div>`;
  }).join('');
  return `<details class="audit-raw-toggle"><summary class="audit-raw-toggle__summary">Details</summary><dl class="audit-detail__dl">${rows}</dl></details>`;
}

// The sentence carries the event's own figures (money, stock, names) inline so
// the feed reads like the day's story; the raw payload stays one Details click
// away. tone colors outcomes only: red where money or access went wrong,
// green where a balance settled. Categories stay colorless on purpose, so a
// routine sign-in never looks like an alarm.
// Builders emit HTML: identifiers (sale codes, part names, customers) go
// through ref() so the "where" is scannable; every other dynamic value goes
// through txt(). Both escape at the source, so the renderer can trust
// sentence.html directly.
const ref = (v) => `<b class="audit-line__ref">${escHtml(String(v))}</b>`;
const txt = (v) => escHtml(String(v));

function auditSentence(r, d) {
  const label = txt(auditLabel(r));
  if (!d) return { html: label, tone: '' };
  const cat = r.category;
  const act = r.action;
  const P = fmtMoney;
  const pair = (k, v) => `${txt(k)}: ${txt(v)}`;

  if (cat === 'security' && (act === 'login_failed' || act === 'report_login_failed')) {
    return { html: 'Incorrect PIN entered, access rejected', tone: 'neg' };
  }
  if (cat === 'sale' && act === 'void') {
    const bits = [`Sale ${d.sale_code ? ref(d.sale_code) : ''} voided`];
    if (d.total !== undefined) bits.push(`amount ${P(d.total)}`);
    if (d.restored) bits.push('stock restored');
    if (d.reason) bits.push(`reason: ${txt(d.reason)}`);
    return { html: bits.join(', '), tone: 'neg' };
  }
  if (cat === 'sale' && act === 'create') {
    const bits = [`${d.sale_code ? ref(d.sale_code) : 'Sale'} recorded`];
    if (d.total !== undefined) bits.push(P(d.total));
    if (d.payment_method) bits.push(txt(String(d.payment_method).toUpperCase()));
    if (d.items) bits.push(`${txt(d.items)} item${d.items > 1 ? 's' : ''}`);
    if (d.customer) bits.push(ref(d.customer));
    return { html: bits.join(' · '), tone: '' };
  }
  if (cat === 'receipt' && act === 'reprint') {
    return { html: `Receipt reprinted for ${d.sale_code ? ref(d.sale_code) : 'a sale'}`, tone: '' };
  }
  if (cat === 'credit' && act === 'settle') {
    const bits = [`${ref(d.customer || d.customer_name || 'Customer')} paid ${P(d.amount)}`];
    if (d.method) bits.push(txt(String(d.method).toUpperCase()));
    if (d.reference) bits.push(`ref ${ref(d.reference)}`);
    return { html: bits.join(' · '), tone: 'pos' };
  }
  if (cat === 'credit' && act === 'set_limit') {
    const limit = Number(d.credit_limit) > 0 ? P(d.credit_limit) : 'no limit';
    return { html: `${ref(d.customer || d.customer_name || 'Customer')}: credit limit set to ${limit}`, tone: '' };
  }
  if (cat === 'return' && act === 'create') {
    const what = d.type === 'replacement' ? 'part replacement' : `refund ${P(d.amount)}`;
    return { html: `${d.return_code ? ref(d.return_code) : 'Warranty return'} on sale ${d.sale_code ? ref(d.sale_code) : ''}: ${what}`, tone: '' };
  }
  if (cat === 'inventory' && (act === 'adjust_stock' || act === 'adjust')) {
    const part = d.part || (d.id ? `Part #${txt(d.id)}` : 'Inventory item');
    const delta = Number(d.delta) || 0;
    const before = d.before !== undefined ? d.before : '?';
    const after = d.after !== undefined ? d.after : '?';
    const reason = d.reason ? `, reason: ${txt(formatReason(d.reason))}` : '';
    return { html: `${ref(part)}: stock ${txt(before)} → ${txt(after)} (${delta >= 0 ? '+' : ''}${delta} units${reason})`, tone: '' };
  }
  if (cat === 'inventory' && act === 'create') {
    const bits = [`${d.part ? ref(d.part) : 'New part'} added`];
    if (d.stock !== undefined) bits.push(`stock ${txt(d.stock)}`);
    if (d.price !== undefined) bits.push(`price ${P(d.price)}`);
    if (d.sku) bits.push(`SKU ${ref(d.sku)}`);
    return { html: bits.join(', '), tone: '' };
  }
  if (cat === 'inventory' && (act === 'archive' || act === 'unarchive')) {
    return { html: `${d.part ? ref(d.part) : `Part #${txt(d.id)}`} ${act === 'archive' ? 'archived from' : 'restored to'} the catalog`, tone: '' };
  }
  if (cat === 'inventory' && act === 'delete') {
    return { html: `${d.part ? ref(d.part) : `Part #${txt(d.id)}`} deleted`, tone: 'neg' };
  }
  if (cat === 'inventory' && act === 'import') {
    return { html: `CSV import: ${txt(d.created || 0)} created, ${txt(d.updated || 0)} stock updated`, tone: '' };
  }
  if (cat === 'inventory' && act === 'bulk_edit') {
    const act2 = d.action ? `, ${txt(String(d.action).replace(/_/g, ' '))}` : '';
    return { html: `Bulk edit: ${txt(d.count || 0)} part(s)${act2}`, tone: '' };
  }
  if ((cat === 'shift' || cat === 'day_close') && act === 'close') {
    const variance = Number(d.variance) || 0;
    const balanced = Math.abs(variance) < 0.01;
    const title = cat === 'day_close' ? `Day ${d.day ? ref(d.day) : ''} closed` : `Shift #${ref(d.shift_id || '1')} closed`;
    const verdict = balanced ? 'balanced' : `variance ${P(variance)}`;
    return { html: `${title}: counted ${P(d.counted_cash)}, expected ${P(d.expected_cash)}, ${verdict}`, tone: balanced ? 'pos' : 'neg' };
  }
  if (cat === 'settings' && act === 'update' && d.changes && typeof d.changes === 'object') {
    const keys = Object.keys(d.changes).map((k) => txt(k.replace(/_/g, ' ')));
    const shown = keys.slice(0, 3).join(', ');
    const more = keys.length > 3 ? ` +${keys.length - 3} more` : '';
    return { html: `Settings changed: ${shown}${more}`, tone: '' };
  }
  if (cat === 'settings' && act === 'cloud_paired') {
    const backfill = Number(d.backfill_rows) > 0 ? `, ${txt(d.backfill_rows)} rows backfilled` : '';
    return { html: `Cloud register paired, shop ${txt(d.shop_id || '')}${backfill}`, tone: '' };
  }
  // Unknown shapes: the label plus the first few payload pairs, values
  // bounded so one long field cannot stretch the line.
  const entries = Object.entries(d).filter(([k]) => !['id', 'staff_id', 'customer_id', 'hold_id'].includes(k));
  if (!entries.length) return { html: label, tone: '' };
  const pairs = entries.slice(0, 3).map(([k, v]) => {
    const val = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return pair(k, val.length > 48 ? `${val.slice(0, 48)}...` : val);
  }).join(', ');
  return { html: `${label}: ${pairs}`, tone: '' };
}

// ---- Relative timestamp --------------------------------------------------
function auditRelTime(dateStr) {
  const d = new Date(dateStr);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60)   return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return '';
}

// ---- Day label for group header ------------------------------------------
// Weekday form already carries the date, so appending it again produced
// "Thursday, Nov 5, 2026 · Nov 5, 2026". Today/Yesterday keep the date,
// other days say it once.
function auditDayLabel(dateStr) {
  const d = new Date(dateStr);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, today)) return `Today · ${d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
  if (sameDay(d, yesterday)) return `Yesterday · ${d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
  return d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });
}

function auditDayKey(dateStr) {
  const d = new Date(dateStr);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

// Filters re-query immediately; no separate "apply" step.
function initAuditFilters() {
  auditInited = true;
  const actorInput = document.getElementById('audit-filter-actor');
  let actorDebounce;
  actorInput?.addEventListener('input', () => {
    clearTimeout(actorDebounce);
    actorDebounce = setTimeout(() => loadAuditLog(), 300);
  });
  // Category chips (pill buttons) drive loadAuditLog through auditCategory
  document.getElementById('audit-filter-days')?.addEventListener('change', () => loadAuditLog());
  document.getElementById('audit-more')?.addEventListener('click', () => loadAuditLog({ append: true }));

  // Category chip buttons (in redesigned toolbar)
  document.querySelector('[data-audit-cats]')?.addEventListener('click', e => {
    const chip = e.target.closest('[data-cat]');
    if (!chip) return;
    document.querySelectorAll('[data-audit-cats] [data-cat]').forEach(b => b.classList.remove('is-active'));
    chip.classList.add('is-active');
    auditCategory = chip.dataset.cat;
    loadAuditLog();
  });
}

export async function loadAuditLog({ append = false } = {}) {
  const tbody = document.getElementById('audit-tbody');
  if (!tbody) return;
  if (!hasElevation()) {
    if (S.currentTab === 'audit') {
      requireManagerPin('Enter manager PIN to view the audit log', () => {
        loadAuditLog({ append });
        loadAuditChain();
      });
    }
    return;
  }
  if (!auditInited) initAuditFilters();
  if (!append) tbody.innerHTML = '<li class="audit-loading">Loading audit entries...</li>';
  const gen = ++auditGen;
  try {
    const actor = document.getElementById('audit-filter-actor')?.value.trim() || '';
    const category = auditCategory;
    const days = document.getElementById('audit-filter-days')?.value || '30';
    const offset = append ? auditOffset : 0;
    const qs = new URLSearchParams({ actor, category, days, limit: String(AUDIT_PAGE), offset: String(offset) });
    const res = await fetch(`/api/audit?${qs}`);
    if (res.status === 403) {
      if (S.currentTab === 'audit') {
        requireManagerPin('Enter manager PIN to view the audit log', () => {
          loadAuditLog({ append });
          loadAuditChain();
        });
      }
      return;
    }
    if (!res.ok) throw new Error('Could not load the audit log');
    const { rows, total } = await res.json();
    if (gen !== auditGen) return; // a newer filter already owns the feed
    auditOffset = offset + rows.length;
    auditShown = append ? auditShown + rows.length : rows.length;

    const countEl = document.getElementById('audit-count');
    if (countEl) countEl.textContent = `${auditShown} of ${total} entries`;
    const moreBtn = document.getElementById('audit-more');
    if (moreBtn) moreBtn.classList.toggle('hidden', auditShown >= total);

    if (!append && rows.length === 0) {
      tbody.innerHTML = `
        <li class="audit-loading">
          <div class="empty">
            <div class="empty__icon"><i class="ph ph-shield-check w-5 h-5"></i></div>
            <div class="empty__title">No audit entries found</div>
            <p class="empty__body">No activity logged for this filter or date range.</p>
          </div>
        </li>`;
      return;
    }

    // Build the feed: day headers, then entries. Consecutive detail-less
    // entries with the same who + what (the sign-in spam case) collapse into
    // one expandable row; every entry is still in the log and listed on expand.
    // ponytail: a repeat straddling a "Load more" boundary renders as two
    // groups; merging across pages needs state the DOM does not carry.
    let lastDay = append ? [...tbody.querySelectorAll('[data-day]')].pop()?.dataset.day || '' : '';
    const parts = [];
    let group = null;
    const flushGroup = () => {
      if (!group) return;
      const n = group.times.length;
      const name = escHtml(group.actor || 'Unknown');
      const meta = `${auditCatDot(group.category)}${escHtml(auditCategoryLabel(group.category))}${group.elevated ? auditElevBadge() : ''}`;
      // One occurrence is a plain row; the expander only earns its keep from 2 up.
      // Range reads oldest to newest even though the feed is newest-first.
      if (n === 1) {
        parts.push(`
        <li class="audit-line">
          <span class="audit-line__time">${escHtml(group.times[0])}</span>
          <span class="audit-line__actor" title="${name}">${name}</span>
          <div class="audit-line__body">
            <p class="audit-line__sentence">${escHtml(group.label)}</p>
            <p class="audit-line__meta">${meta}</p>
          </div>
        </li>`);
      } else {
        parts.push(`
        <li class="audit-line">
          <span class="audit-line__time">${escHtml(group.times[0])}</span>
          <span class="audit-line__actor" title="${name}">${name}</span>
          <div class="audit-line__body">
            <details class="audit-repeat">
              <summary class="audit-line__sentence">${escHtml(group.label)} · ${n} times, ${escHtml(group.times[n - 1])} to ${escHtml(group.times[0])}</summary>
              <ul class="audit-repeat__list">${group.times.map((t) => `<li>${escHtml(t)}</li>`).join('')}</ul>
            </details>
            <p class="audit-line__meta">${meta}</p>
          </div>
        </li>`);
      }
      group = null;
    };
    for (const r of rows) {
      const dayKey = auditDayKey(r.created_at);
      if (dayKey !== lastDay) {
        flushGroup();
        lastDay = dayKey;
        parts.push(`<li class="audit-day" data-day="${escHtml(dayKey)}"><span class="audit-day__label">${escHtml(auditDayLabel(r.created_at))}</span></li>`);
      }
      const detail = parseAuditDetail(r);
      const timeStr = new Date(r.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (!detail) {
        const key = `${r.actor_name}|${r.elevated}|${r.category}|${r.action}`;
        if (group && group.key === key) {
          group.times.push(timeStr);
          continue;
        }
        flushGroup();
        group = { key, label: auditLabel(r), actor: r.actor_name, category: r.category, elevated: !!r.elevated, times: [timeStr] };
        continue;
      }
      flushGroup();
      const sentence = auditSentence(r, detail);
      const tone = sentence.tone === 'neg' ? ' audit-line__sentence--neg' : sentence.tone === 'pos' ? ' audit-line__sentence--pos' : '';
      const rel = auditRelTime(r.created_at);
      parts.push(`
        <li class="audit-line">
          <span class="audit-line__time">${escHtml(timeStr)}</span>
          <span class="audit-line__actor" title="${escHtml(r.actor_name)}">${escHtml(r.actor_name || 'Unknown')}</span>
          <div class="audit-line__body">
            <p class="audit-line__sentence${tone}">${sentence.html}</p>
            <p class="audit-line__meta">${auditCatDot(r.category)}${escHtml(auditCategoryLabel(r.category))}${r.elevated ? auditElevBadge() : ''}${rel ? ` · ${escHtml(rel)}` : ''}</p>
            ${auditPayloadHtml(detail)}
          </div>
        </li>`);
    }
    flushGroup();
    const html = parts.join('');

    if (append) tbody.insertAdjacentHTML('beforeend', html);
    else tbody.innerHTML = html;
  } catch (err) {
    if (!append) tbody.innerHTML = `<li class="audit-loading"><p class="foot-note" style="padding:8px 0;">${escHtml(err.message)}</p></li>`;
    showToast(err.message, 'error');
  }
}

// Tamper check chip in the Audit toolbar.
export async function loadAuditChain() {
  const chip = document.getElementById('audit-chain');
  if (!chip) return;
  try {
    const res = await fetch('/api/audit/verify');
    if (!res.ok) throw new Error();
    const { ok, first_bad_id } = await res.json();
    chip.classList.toggle('is-bad', ok === false);
    chip.classList.toggle('is-warn', ok !== true && ok !== false);
    const label = ok === true
      ? 'Records untouched'
      : ok === false
        ? `Changed at #${first_bad_id}`
        : 'Could not check';
    chip.innerHTML = `<span class="chain-chip__dot"></span>${label}`;
  } catch (_) {
    chip.classList.remove('is-bad');
    chip.classList.add('is-warn');
    chip.innerHTML = '<span class="chain-chip__dot"></span>Could not check';
  }
}
