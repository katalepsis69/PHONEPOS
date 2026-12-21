const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const styles = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const backofficeJs = fs.readFileSync(path.join(ROOT, 'public/js/views/backoffice.js'), 'utf8');

test('updater antislop iconography: ph-sparkle eliminated in favor of purposeful arrow-circle-up', () => {
  // Hard Gate / Antislop tell: sparkles are generic AI decoration
  assert.ok(!indexHtml.includes('ph-sparkle'), 'index.html must not contain generic ph-sparkle icons');

  // Status chip in header is the single passive update surface (the top
  // notification banner was deleted: it was permanently display:none while
  // JS still maintained it — dead UI)
  assert.match(
    indexHtml,
    /<button[^>]*id="update-status-chip"[^>]*>[\s\S]*?<i class="ph ph-arrow-circle-up/
  );
  assert.ok(!indexHtml.includes('update-notification-banner'), 'the dead update banner must stay deleted');
});

test('updater DOM ergonomics: modal control IDs, span wrappers, and aria-live announcements', () => {
  // Status message has polite live region
  assert.match(indexHtml, /<p id="update-status-msg"[^>]*aria-live="polite">/);

  // Button text is wrapped in span for icon-safe text manipulation
  assert.match(indexHtml, /<button[^>]*id="btn-check-updates"[^>]*>[\s\S]*?<span[^>]*>Check for updates<\/span>/);
  assert.match(indexHtml, /<button[^>]*id="btn-apply-update"[^>]*>[\s\S]*?<span>Update Now<\/span>/);
});

test('updater motion ergonomics: spin animation with reduced-motion compliance', () => {
  // Spin keyframes & utility class in styles.css
  assert.match(styles, /@keyframes spin\s*\{[\s\S]*?to\s*\{[\s\S]*?transform:\s*rotate\(360deg\);/);
  assert.match(styles, /\.animate-spin\s*\{[\s\S]*?animation:\s*spin 0\.8s linear infinite;/);

  // Reduced motion support (ui-design-spec / antislop-human)
  assert.match(
    styles,
    /@media \(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.animate-spin\s*\{[\s\S]*?animation:\s*none;/
  );
});

test('updater backoffice controller: in-flight state tracking and loading synchronization', () => {
  // Guards against concurrent in-flight checks and downloads
  assert.match(backofficeJs, /let _updateCheckInFlight = false;/);
  assert.match(backofficeJs, /let _updateApplyInFlight = false;/);

  // Synchronized button states during check phase
  assert.match(backofficeJs, /function setCheckLoading\(loading\)/);
  assert.match(backofficeJs, /icon\.className = 'ph ph-arrows-clockwise w-3\.5 h-3\.5 animate-spin';/);
  assert.match(backofficeJs, /label\.textContent = t\('update\.checking', 'Checking…'\);/);

  // Synchronized button states during apply/download phase
  assert.match(backofficeJs, /function setApplyLoading\(loading\)/);
  assert.match(backofficeJs, /icon\.className = 'ph ph-circle-notch w-3\.5 h-3\.5 animate-spin';/);
  assert.match(backofficeJs, /label\.textContent = t\('update\.downloading_btn', 'Downloading…'\);/);

  // Banner dismiss disabled while update is in flight
  assert.match(backofficeJs, /if \(_updateApplyInFlight\) return;/);

  // Checks and applies wrap in try/finally to guarantee release
  assert.match(backofficeJs, /finally\s*\{[\s\S]*?if \(!silent\) setCheckLoading\(false\);/);
});

test('software updates settings card styling: clean theme tokens, zero muddy dark background slop', () => {
  // Anti-slop / contrast fix: settings card must not hardcode muddy slate-800/40 over light theme
  const cardMatch = indexHtml.match(/<div class="[^"]*rounded-lg[^"]*"[\s\S]*?Software Updates[\s\S]*?id="btn-check-updates"/);
  assert.ok(cardMatch, 'updates card should exist');
  const cardSnippet = cardMatch[0];
  assert.ok(!cardSnippet.includes('bg-slate-800/40'), 'updates card must not use bg-slate-800/40');
  assert.ok(!cardSnippet.includes('text-slate-200'), 'updates card must not use text-slate-200');

  // Must use theme-aware surface and text tokens
  assert.match(cardSnippet, /border-\[var\(--line\)\]/);
  assert.match(cardSnippet, /bg-\[var\(--surface-2\)\]/);
  assert.match(cardSnippet, /text-\[var\(--txt\)\]/);
});

test('software update modal ergonomics: popup dialog on available update with actionable controls', () => {
  // Dedicated update modal in index.html
  assert.match(indexHtml, /<div[^>]*id="modal-update"[^>]*class="[^"]*modal-backdrop/);
  assert.match(indexHtml, /id="modal-update-version"/);
  assert.match(indexHtml, /id="modal-update-current"/);
  assert.match(indexHtml, /id="btn-modal-apply-update"/);
  assert.match(indexHtml, /data-modal="modal-update"/);

  // Controller triggers openModal('modal-update') when hasUpdate is true
  assert.match(backofficeJs, /openModal\(['"]modal-update['"]\)/);
  assert.match(backofficeJs, /btn-modal-apply-update/);
});

test('automatic update detection: runs only after sign-in, pops once per session, stacks below gates', () => {
  const mainJs = fs.readFileSync(path.join(ROOT, 'public/js/main.js'), 'utf8');
  const authJs = fs.readFileSync(path.join(ROOT, 'public/js/auth.js'), 'utf8');

  // Boot update check runs inside DOMContentLoaded AFTER initSessionGate(), never at top-level before login
  const domStart = mainJs.indexOf("document.addEventListener('DOMContentLoaded'");
  const domEnd = mainJs.indexOf('function initMobileNav');
  const bootBody = mainJs.slice(domStart, domEnd);
  const gateIdx = bootBody.indexOf('await initSessionGate();');
  const updateCallIdx = bootBody.indexOf('checkForAppUpdates(true);');
  assert.ok(gateIdx > -1 && updateCallIdx > gateIdx, 'boot update check must run after initSessionGate()');

  const tail = mainJs.slice(domEnd);
  assert.ok(!/^\s*checkForAppUpdates\(/m.test(tail), 'no unguarded top-level checkForAppUpdates() call on script load');

  // Background timer and reconnect check only when signed in and outside blocking gates
  assert.match(mainJs, /setInterval\(\(\)\s*=>\s*\{\s*if \(navigator\.onLine && S\.sessionToken && !hasBlockingGate\(\)\) checkForAppUpdates\(true\);\s*\}, 30 \* 60 \* 1000\);/);
  assert.match(mainJs, /window\.addEventListener\('online',\s*\(\)\s*=>\s*\{\s*if \(S\.sessionToken && !hasBlockingGate\(\)\) checkForAppUpdates\(true\);\s*\}\);/);
  assert.match(mainJs, /window\.addEventListener\('tp:pin-setup-done',\s*\(\)\s*=>\s*checkForAppUpdates\(true\)\);/);

  // Logout / session reset clears prompted-version flags for next sign-in
  assert.match(authJs, /k\.startsWith\('tp_update_prompted_'\)/);

  // Modal z-index sits below login-gate (85) so it can never render on top of sign-in
  assert.match(indexHtml, /id="modal-update"[^>]*z-\[80\]/);
  assert.match(indexHtml, /id="modal-update-title"/);
  assert.match(styles, /#modal-update\s*\{\s*z-index:\s*80;\s*\}/);

  // Status chip is revealed automatically when update is ready
  assert.match(backofficeJs, /if \(chip\) \{\s*if \(chipIcon\) chipIcon\.className/);

  // Dead banner dismissal state must stay deleted
  assert.ok(!backofficeJs.includes('_bannerDismissed'), 'the banner dismissal state must stay deleted');
});

test('checkForAppUpdates behavior: silent while signed out or gated, prompts once after sign-in, always on manual check', async () => {
  const start = backofficeJs.indexOf('export async function checkForAppUpdates(');
  const end = backofficeJs.indexOf('export async function applyAppUpdate(');
  assert.ok(start > -1 && end > start, 'checkForAppUpdates slice bounds');
  const fnSource = backofficeJs.slice(start, end).replace(/export /g, '');

  const makeEl = (initialHidden = true) => {
    const classes = new Set(initialHidden ? ['hidden'] : []);
    return {
      textContent: '',
      href: '',
      className: '',
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        contains: c => classes.has(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c)))
      },
      querySelector: () => ({ className: '' }),
      addEventListener: () => {}
    };
  };

  const els = {
    'update-status-msg': makeEl(false),
    'btn-apply-update': makeEl(true),
    'update-release-link': makeEl(true),
    'update-current-version': makeEl(false),
    'update-status-chip': makeEl(true),
    'update-chip-text': makeEl(false),
    'modal-update-version': makeEl(false),
    'modal-update-current': makeEl(false),
    'modal-update-notes-link': makeEl(false),
    'btn-modal-apply-update': makeEl(false),
  };

  const storage = new Map();
  let fetchCount = 0;
  const openedModals = [];
  const toasts = [];
  let gating = true;
  const S = { sessionToken: null, modalStack: [] };

  const ctx = vm.createContext({
    S,
    _lastUpdateCheck: null,
    _updateCheckInFlight: false,
    _updateApplyInFlight: false,
    setCheckLoading: () => {},
    hasBlockingGate: () => gating,
    openModal: id => openedModals.push(id),
    closeModal: () => {},
    applyAppUpdate: () => {},
    showToast: (msg, type) => toasts.push(`${type}:${msg}`),
    t: (k, fb) => fb || k,
    document: { getElementById: id => els[id] || null },
    sessionStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    fetch: async () => {
      fetchCount++;
      return {
        json: async () => ({
          hasUpdate: true,
          currentVersion: '1.6',
          latestVersion: '1.7',
          htmlUrl: 'https://github.com/katalepsis69/PHONEPOS/releases/tag/v1.7'
        })
      };
    }
  });
  vm.runInContext(fnSource, ctx);
  const runCheck = silent => vm.runInContext(`checkForAppUpdates(${Boolean(silent)})`, ctx);

  // 1. Signed out on login screen: silent check must do nothing
  await runCheck(true);
  assert.equal(fetchCount, 0);
  assert.deepEqual(openedModals, []);
  assert.equal(els['update-status-chip'].classList.contains('hidden'), true);

  // 2. Token present but blocking gate (e.g. pin setup / license) still open: silent check stays quiet
  S.sessionToken = 'tok-1';
  gating = true;
  await runCheck(true);
  assert.equal(fetchCount, 0);
  assert.deepEqual(openedModals, []);

  // 3. Signed in and past gates: check reveals chip, updates Settings, and pops modal ONCE
  gating = false;
  await runCheck(true);
  assert.equal(fetchCount, 1);
  assert.deepEqual(openedModals, ['modal-update']);
  assert.equal(toasts.length, 1);
  assert.equal(els['update-status-chip'].classList.contains('hidden'), false);
  assert.equal(els['btn-apply-update'].classList.contains('hidden'), false);
  assert.equal(storage.get('tp_update_prompted_1.7'), '1');

  // 4. Subsequent silent poll in same session does NOT pop modal or toast again
  await runCheck(true);
  assert.equal(fetchCount, 2);
  assert.deepEqual(openedModals, ['modal-update']);
  assert.equal(toasts.length, 1);

  // 5. Manual check from Settings (silent=false) ALWAYS opens the update modal
  await runCheck(false);
  assert.equal(fetchCount, 3);
  assert.deepEqual(openedModals, ['modal-update', 'modal-update']);
  assert.equal(toasts.length, 2);
});

test('update check strings are translated: t() with keys in both en and tl tables', () => {
  const i18nJs = fs.readFileSync(path.join(ROOT, 'public/js/i18n.js'), 'utf8');
  const keys = [
    'update.available_toast',
    'update.up_to_date',
    'update.up_to_date_app',
    'update.chip',
    'update.check_failed_status',
    'update.check_failed',
  ];
  for (const key of keys) {
    const hits = i18nJs.split(`'${key}':`).length - 1;
    assert.equal(hits, 2, `${key} must exist in both the en and tl tables`);
  }

  // The controller routes every user-visible check outcome through t(); scope
  // to the check function so unrelated literals elsewhere in backoffice.js
  // (exceptions panel, report errors) do not trip the negatives.
  const fnStart = backofficeJs.indexOf('export async function checkForAppUpdates');
  assert.ok(fnStart > -1, 'checkForAppUpdates must exist');
  const fnBody = backofficeJs.slice(fnStart, backofficeJs.indexOf('\nexport ', fnStart + 8));
  assert.match(fnBody, /t\('update\.available_toast'/);
  assert.match(fnBody, /t\('update\.chip'/);
  assert.match(fnBody, /t\('update\.up_to_date'/);
  assert.match(fnBody, /t\('update\.up_to_date_app'/);
  assert.match(fnBody, /t\('update\.check_failed_status'/);
  assert.match(fnBody, /t\('update\.check_failed'/);
  // The old raw literals must not come back in their direct-use forms.
  assert.ok(!fnBody.includes('`Update ${'), 'hardcoded update-available toast must stay translated');
  assert.ok(!fnBody.includes('`You are up to date!'), 'hardcoded up-to-date status must stay translated');
  assert.ok(!fnBody.includes('`TechParts POS is up to date'), 'hardcoded up-to-date toast must stay translated');
  assert.ok(!fnBody.includes("textContent = 'Could not"), 'hardcoded check-failure status must stay translated');
  assert.ok(!fnBody.includes("showToast('Failed to check"), 'hardcoded check-failure toast must stay translated');
  // setApplyLoading renders the idle chip label too; it lives in another function.
  assert.match(backofficeJs, /t\('update\.chip', 'Update %s'\)/);
});

test('debouncedViewLoad stays deleted: no public/js source references the dead export', () => {
  const jsDir = path.join(ROOT, 'public/js');
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.js')) files.push(p);
    }
  })(jsDir);
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!src.includes('debouncedViewLoad'), `${path.relative(jsDir, file)} must not reference the deleted export`);
  }
});

test('the stalled handoff screen names the .old rename recovery', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'views', 'backoffice.js'), 'utf8');
  const start = src.indexOf('function showUpdateHandoffStalled(');
  const screen = src.slice(start, src.indexOf('\n}', start) + 2);
  assert.match(screen, /rename <strong>TechPartsPOS\.exe\.old<\/strong> to <strong>TechPartsPOS\.exe<\/strong>/,
    'the screen tells the operator how to recover a half-finished swap');
});

test('manager-scoped auto-prompt and deferred modal queue: quiet on cashier, automatic on manager sign-in or elevation', async () => {
  const start = backofficeJs.indexOf('export async function checkForAppUpdates(');
  const end = backofficeJs.indexOf('export async function applyAppUpdate(');
  const fnSource = backofficeJs.slice(start, end).replace(/export /g, '');

  const makeEl = (initialHidden = true) => {
    const classes = new Set(initialHidden ? ['hidden'] : []);
    return {
      textContent: '',
      innerHTML: '',
      href: '',
      className: '',
      dataset: {},
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        contains: c => classes.has(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c)))
      },
      setAttribute: () => {},
      querySelector: () => ({ className: '' }),
      addEventListener: () => {}
    };
  };

  const els = {
    'update-status-msg': makeEl(false),
    'btn-apply-update': makeEl(true),
    'btn-review-update': makeEl(true),
    'update-release-link': makeEl(true),
    'update-current-version': makeEl(false),
    'update-status-chip': makeEl(true),
    'update-chip-text': makeEl(false),
    'modal-update-version': makeEl(false),
    'modal-update-current': makeEl(false),
    'modal-update-meta': makeEl(false),
    'modal-update-badge': makeEl(false),
    'modal-update-notes-wrap': makeEl(true),
    'modal-update-notes-list': makeEl(false),
    'modal-update-notes-link': makeEl(false),
    'btn-modal-apply-update': makeEl(false),
  };

  const storage = new Map();
  const openedModals = [];
  const toasts = [];
  const S = {
    sessionToken: 'staff-tok',
    sessionActor: { type: 'staff', id: 2, name: 'Juan' },
    isManagerUnlocked: false,
    elevationToken: null,
    elevationExpiresAt: 0,
    modalStack: []
  };

  const ctx = vm.createContext({
    S,
    _lastUpdateCheck: null,
    _updateCheckInFlight: false,
    _updateApplyInFlight: false,
    setCheckLoading: () => {},
    hasBlockingGate: () => false,
    openModal: id => { openedModals.push(id); S.modalStack.push({ id }); },
    closeModal: id => { S.modalStack = S.modalStack.filter(m => m.id !== id); },
    applyAppUpdate: () => {},
    showToast: (msg, type) => toasts.push(`${type}:${msg}`),
    t: (k, fb) => fb || k,
    document: { getElementById: id => els[id] || null },
    sessionStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    fetch: async () => ({
      json: async () => ({
        hasUpdate: true,
        currentVersion: '1.7',
        latestVersion: '1.8',
        releaseName: 'TechParts POS v1.8',
        publishedAt: '2026-12-19T08:00:00Z',
        expectedBytes: 92274688,
        downloadUrl: 'https://github.com/katalepsis69/PHONEPOS/releases/download/v1.8/TechPartsPOS.exe',
        notes: '## Highlights\n- Automatic manager update check\n- <script>alert(1)</script> Safe notes',
        htmlUrl: 'https://github.com/katalepsis69/PHONEPOS/releases/tag/v1.8'
      })
    })
  });
  vm.runInContext(fnSource, ctx);

  // 1. Cashier session: silent check does NOT pop modal, does NOT reveal chip, and does NOT burn prompt flag
  await vm.runInContext('checkForAppUpdates(true)', ctx);
  assert.deepEqual(openedModals, []);
  assert.equal(els['update-status-chip'].classList.contains('hidden'), true);
  assert.equal(storage.has('tp_update_prompted_1.8'), false);

  // Release notes parsed & HTML-escaped safely
  assert.equal(els['modal-update-notes-wrap'].classList.contains('hidden'), false);
  assert.ok(els['modal-update-notes-list'].innerHTML.includes('Automatic manager update check'));
  assert.ok(!els['modal-update-notes-list'].innerHTML.includes('<script>'), 'release notes must HTML-escape tags');
  assert.ok(els['modal-update-meta'].textContent.includes('88.0 MB'), 'package size formatted in MB');

  // 2. Manager unlocks while another modal (e.g. modal-settings) is currently open: queues prompt until modal closes
  S.isManagerUnlocked = true;
  S.modalStack = [{ id: 'modal-settings' }];
  await vm.runInContext('checkForAppUpdates(true)', ctx);
  assert.equal(els['update-status-chip'].classList.contains('hidden'), false, 'chip appears for manager');
  assert.deepEqual(openedModals, [], 'does not collide over active settings modal');
  assert.equal(storage.has('tp_update_prompted_1.8'), false, 'deferred prompt must not prematurely mark as shown');

  // 3. Closing the blocking modal flushes the queued update prompt automatically for the manager
  S.modalStack = [];
  vm.runInContext('flushPendingUpdatePrompt()', ctx);
  assert.deepEqual(openedModals, ['modal-update']);
  assert.equal(storage.get('tp_update_prompted_1.8'), '1');
});

test('in-modal download lifecycle: clicking Update Now keeps modal-update open and locks accidental dismissal while applying', () => {
  const uiJs = fs.readFileSync(path.join(ROOT, 'public/js/ui.js'), 'utf8');
  const authJs = fs.readFileSync(path.join(ROOT, 'public/js/auth.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(ROOT, 'public/js/main.js'), 'utf8');

  // Clicking #btn-modal-apply-update must NOT close modal-update before applyAppUpdate()
  const syncStart = backofficeJs.indexOf('function syncUpdateModalDom(');
  const syncEnd = backofficeJs.indexOf('export function flushPendingUpdatePrompt', syncStart);
  const syncBody = backofficeJs.slice(syncStart, syncEnd);
  assert.ok(!syncBody.includes("closeModal('modal-update')"), 'modal apply button must keep #modal-update open for live progress');

  // 3-stage pipeline markup exists inside #modal-update
  assert.match(indexHtml, /id="modal-update-steps"/);
  assert.match(indexHtml, /data-update-step="download"/);
  assert.match(indexHtml, /data-update-step="verify"/);
  assert.match(indexHtml, /data-update-step="restart"/);
  assert.match(indexHtml, /id="modal-update-error-box"/);

  // closeModal guards against closing modal-update while S.updateApplyInFlight is active
  assert.match(uiJs, /if \(id === 'modal-update' && S\.updateApplyInFlight && !opts\.force\) return;/);

  // Manager login/elevation dispatches tp:manager-authenticated and main.js wires both listeners
  assert.match(authJs, /tp:manager-authenticated/);
  assert.match(mainJs, /window\.addEventListener\('tp:manager-authenticated',\s*\(\)\s*=>\s*checkForAppUpdates\(true\)\);/);
  assert.match(mainJs, /window\.addEventListener\('tp:modals-cleared',\s*\(\)\s*=>\s*flushPendingUpdatePrompt\(\)\);/);
});
