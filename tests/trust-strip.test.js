const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEl(id) {
  const classes = new Set();
  return {
    id,
    textContent: '',
    innerHTML: '',
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains: c => classes.has(c),
      list: () => [...classes]
    }
  };
}

function loadAuthSlice(elements, fetchImpl) {
  const authSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'auth.js'), 'utf8');
  const dStart = authSrc.indexOf('function setTrustItem(');
  const dEnd = authSrc.indexOf('// Interactive license card');
  const aStart = authSrc.indexOf('// Tamper check chip');
  assert.ok(dStart > 0 && dEnd > dStart && aStart > 0, 'auth slices not found');
  const code = (authSrc.slice(dStart, dEnd) + '\n' + authSrc.slice(aStart))
    .replace(/export\s+/g, '');
  const sandbox = {
    document: { getElementById: id => elements[id] || null },
    fetch: fetchImpl,
    t: (_k, fb) => fb,
    Date,
    Math,
    Number,
    Promise,
    String
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

test('Settings > Data includes safety status strip with zero em dashes and plain-English wording', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const dataPane = html.match(/<section[^>]*data-settings-pane="data"[\s\S]*?<\/section>/)?.[0] || '';
  assert.ok(dataPane, 'data settings pane missing');
  for (const id of [
    'settings-trust-strip',
    'trust-backup-item', 'trust-backup-status',
    'trust-audit-item', 'trust-audit-status',
    'trust-offline-item', 'trust-offline-status'
  ]) {
    assert.match(dataPane, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  const modal = html.match(/<div id="modal-settings"[\s\S]*?<\/form>\s*<\/div>\s*<\/div>\s*<\/div>/)?.[0] || '';
  assert.doesNotMatch(modal, /—/);
  assert.doesNotMatch(html, /Hash-chain integrity/);
  assert.match(html, /Checking records\.\.\./);

  const backoffice = fs.readFileSync(path.join(ROOT, 'public', 'js', 'views', 'backoffice.js'), 'utf8');
  assert.match(backoffice, /Activity log check:/);
  assert.doesNotMatch(backoffice, /Audit chain:/);
  assert.doesNotMatch(backoffice, /TAMPERED at #/);
});

test('loadDataDiagnostics uses size_bytes and populates all three safety statuses', async () => {
  const ids = [
    'data-backup-summary',
    'trust-backup-item', 'trust-backup-status',
    'trust-audit-item', 'trust-audit-status',
    'trust-offline-item', 'trust-offline-status'
  ];
  const makeElements = () => Object.fromEntries(ids.map(id => [id, makeEl(id)]));

  // Case 1: healthy backup + untouched records
  const elOk = makeElements();
  const sOk = loadAuthSlice(elOk, async url => {
    if (url === '/api/backup/list') {
      return { ok: true, json: async () => ({ backups: [{ file: 'shop-1.db', size_bytes: 20480, modified_at: new Date().toISOString() }] }) };
    }
    return { ok: true, json: async () => ({ ok: true, first_bad_id: null }) };
  });
  await sOk.loadDataDiagnostics();
  assert.equal(elOk['data-backup-summary'].textContent, '1 saved · 20 KB');
  assert.ok(elOk['trust-backup-item'].classList.contains('is-ok'));
  assert.equal(elOk['trust-backup-status'].textContent, 'Saved · Today');
  assert.ok(elOk['trust-audit-item'].classList.contains('is-ok'));
  assert.equal(elOk['trust-audit-status'].textContent, 'Records untouched');
  assert.ok(elOk['trust-offline-item'].classList.contains('is-ok'));
  assert.equal(elOk['trust-offline-status'].textContent, 'Ready offline · Local PC');

  // Case 2: no backups + changed record
  const elBad = makeElements();
  const sBad = loadAuthSlice(elBad, async url => {
    if (url === '/api/backup/list') {
      return { ok: true, json: async () => ({ backups: [] }) };
    }
    return { ok: true, json: async () => ({ ok: false, first_bad_id: 7 }) };
  });
  await sBad.loadDataDiagnostics();
  assert.equal(elBad['data-backup-summary'].textContent, '0 backups yet');
  assert.ok(elBad['trust-backup-item'].classList.contains('is-warn'));
  assert.equal(elBad['trust-backup-status'].textContent, 'No backup yet');
  assert.ok(elBad['trust-audit-item'].classList.contains('is-bad'));
  assert.equal(elBad['trust-audit-status'].textContent, 'Changed at #7');

  // Case 3: server unreachable
  const elDown = makeElements();
  const sDown = loadAuthSlice(elDown, async () => { throw new Error('offline'); });
  await sDown.loadDataDiagnostics();
  assert.ok(elDown['trust-backup-item'].classList.contains('is-warn'));
  assert.ok(elDown['trust-audit-item'].classList.contains('is-warn'));
  assert.ok(elDown['trust-offline-item'].classList.contains('is-bad'));
  assert.equal(elDown['trust-offline-status'].textContent, 'Register offline');
});

test('loadAuditChain uses plain-English labels and tone classes', async () => {
  const chip = makeEl('audit-chain');
  let mode = 'ok';
  const s = loadAuthSlice({ 'audit-chain': chip }, async () => {
    if (mode === 'err') throw new Error('boom');
    if (mode === 'ok') return { ok: true, json: async () => ({ ok: true }) };
    if (mode === 'bad') return { ok: true, json: async () => ({ ok: false, first_bad_id: 12 }) };
    return { ok: true, json: async () => ({ ok: 'unknown' }) };
  });

  await s.loadAuditChain();
  assert.match(chip.innerHTML, /Records untouched/);
  assert.equal(chip.classList.contains('is-bad'), false);
  assert.equal(chip.classList.contains('is-warn'), false);

  mode = 'bad';
  await s.loadAuditChain();
  assert.match(chip.innerHTML, /Changed at #12/);
  assert.equal(chip.classList.contains('is-bad'), true);
  assert.equal(chip.classList.contains('is-warn'), false);

  mode = 'unknown';
  await s.loadAuditChain();
  assert.match(chip.innerHTML, /Could not check/);
  assert.equal(chip.classList.contains('is-bad'), false);
  assert.equal(chip.classList.contains('is-warn'), true);

  mode = 'err';
  await s.loadAuditChain();
  assert.match(chip.innerHTML, /Could not check/);
  assert.equal(chip.classList.contains('is-bad'), false);
  assert.equal(chip.classList.contains('is-warn'), true);
});

test('Settings > Data trust strip, repairs pickup, and reorder receive expose EN and TL i18n keys (#102)', () => {
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'i18n.js'), 'utf8');
  const I18N = vm.runInNewContext(`${i18nSrc.replace(/^export /gm, '')}\n; I18N`, {
    localStorage: { getItem: () => 'en', setItem: () => {} },
    document: { documentElement: {} }
  });
  for (const key of [
    'data.trust_backups', 'data.trust_activity', 'data.trust_offline',
    'data.trust_checking', 'data.trust_saved', 'data.trust_today',
    'data.trust_yesterday', 'data.trust_no_backup', 'data.trust_records_ok',
    'data.trust_records_bad', 'data.trust_could_not_check',
    'data.trust_ready_offline', 'data.trust_register_offline',
    'repairs.parts_prefix', 'repairs.copy_notice', 'repairs.sms_btn',
    'repairs.warranty_left', 'repairs.warranty_ended',
    'inv.reorder_receive_btn', 'inv.reorder_receive_confirm_title',
    'inv.reorder_receive_confirm_yes', 'inv.reorder_receive_failed'
  ]) {
    assert.ok(I18N.en[key], `missing en.${key}`);
    assert.ok(I18N.tl[key], `missing tl.${key}`);
  }
});
