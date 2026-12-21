const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dbTest, serverTest, ensurePinChanged } = require('./helper');
const { getLicenseStatus } = require('../src/license');
const { validateSyncUrl, isPrivateIp, isLoopbackHost } = require('../src/settings');
const { sendRawCups, runCommand } = require('../src/printer');
const { initDb } = require('../src/db');
const { foldSql } = require('../src/names');
const { verifyPinHash, createStaff, issueSessionToken, verifySessionToken, deactivateStaff } = require('../src/auth');
const { createInventoryItem, updateInventoryItem, adjustStock, archiveInventoryItem, listInventory, listReorderSuggestions } = require('../src/inventory');
const { createSale, listSales, voidSale } = require('../src/sales');
const { createWarrantyReturn } = require('../src/returns');
const { getExpectedCash, getProductPerformance, getDeadStock, getExceptions } = require('../src/analytics');
const { getDayReconciliation } = require('../src/reconcile');
const { getShiftBreakdown, openShift } = require('../src/shifts');
const { listCustomers } = require('../src/credits');
const { setUpdateTestHooks, applyUpdate, CURRENT_VERSION, REPO } = require('../src/updater');

dbTest('license: trial_max_seen_ts writes are throttled inside 60s and still advance on jumps', (db) => {
  getLicenseStatus(db);
  const first = db.prepare("SELECT value FROM shop_settings WHERE key = 'trial_max_seen_ts'").get().value;
  assert.ok(first);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    getLicenseStatus(db);
    const second = db.prepare("SELECT value FROM shop_settings WHERE key = 'trial_max_seen_ts'").get().value;
    assert.strictEqual(second, first, 'steady-state read within 60s must not write trial_max_seen_ts');

    Date.now = () => realNow() + 120000;
    getLicenseStatus(db);
    const third = db.prepare("SELECT value FROM shop_settings WHERE key = 'trial_max_seen_ts'").get().value;
    assert.notStrictEqual(third, first, 'clock jump past 60s must persist trial_max_seen_ts');
  } finally {
    Date.now = realNow;
  }
});

test('settings: IPv6 bracketed private/mapped/unspecified hosts are rejected and [::1]/Tailscale allowed', () => {
  for (const blocked of [
    'https://[fd00::1]/sync',
    'https://[fe80::1]/sync',
    'https://[fc00::1]/sync',
    'https://[::]/sync',
    'https://0.0.0.0/sync',
    'https://[::ffff:127.0.0.1]/sync',
    'https://[::ffff:169.254.169.254]/sync',
    'https://[::ffff:7f00:1]/sync',
    'https://[::ffff:a9fe:a9fe]/sync'
  ]) {
    assert.throws(() => validateSyncUrl(blocked), /not allowed/i, `should reject ${blocked}`);
  }

  assert.strictEqual(isPrivateIp('[fd00::1]'), true);
  assert.strictEqual(isPrivateIp('[::ffff:127.0.0.1]'), true);
  assert.strictEqual(isPrivateIp('100.64.0.1'), false);
  assert.strictEqual(isLoopbackHost('[::1]'), true);
  assert.strictEqual(isLoopbackHost('::1'), true);
  assert.doesNotThrow(() => validateSyncUrl('http://[::1]:8443/sync'));
  assert.doesNotThrow(() => validateSyncUrl('https://100.64.0.1/sync'));
});

test('printer: sendRawCups pipes raw bytes, rejects unsafe names, and runCommand caps stdout', async () => {
  const bad = await sendRawCups('-evil', Buffer.from('abc'));
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /invalid printer name/i);

  const empty = await sendRawCups('   ', Buffer.from('abc'));
  assert.strictEqual(empty.ok, false);

  const sinkScript = 'const c=[];process.stdin.on("data",d=>c.push(d));process.stdin.on("end",()=>{const b=Buffer.concat(c);process.exit(b.toString()==="ESC-POS-OK"?0:9);});';
  const ok = await sendRawCups('POS-58', Buffer.from('ESC-POS-OK'), {
    command: process.execPath,
    args: ['-e', sinkScript],
    timeoutMs: 5000
  });
  assert.deepStrictEqual(ok, { ok: true });

  const fail = await sendRawCups('POS-58', Buffer.from('WRONG'), {
    command: process.execPath,
    args: ['-e', sinkScript],
    timeoutMs: 5000
  });
  assert.strictEqual(fail.ok, false);
  assert.match(fail.error, /code 9/);

  const flood = await runCommand(process.execPath, ['-e', 'process.stdout.write("A".repeat(1500000));'], {}, 15000);
  assert.strictEqual(flood.error, null);
  assert.ok(flood.out.length <= 1024 * 1024, `expected stdout cap <= 1MB, got ${flood.out.length}`);
});

dbTest('db & names: idx_sale_items_inv_sale exists, clean reopen preserves SKU, and namefold works', (db, dbPath) => {
  const idx = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sale_items_inv_sale'").get();
  assert.ok(idx, 'covering index idx_sale_items_inv_sale must exist');

  const expr = foldSql(db, 'name');
  assert.strictEqual(expr, 'namefold(name)');
  const folded = db.prepare(`SELECT ${expr} AS f FROM (SELECT 'MUÑOZ' AS name)`).get().f;
  assert.strictEqual(folded, 'muñoz');

  createInventoryItem(db, { brand: 'Apple', model_name: '15', part_type: 'LCD', sku_barcode: 'SKU-CLEAN-1', price_retail: 100, stock_quantity: 2 });
  const reopened = initDb(dbPath);
  try {
    const item = reopened.prepare('SELECT sku_barcode FROM inventory ORDER BY id DESC LIMIT 1').get();
    assert.strictEqual(item.sku_barcode, 'SKU-CLEAN-1');
  } finally {
    reopened.close();
  }
});

dbTest('auth: malformed pbkdf2$ and multi-dot tokens fail closed without throwing', (db) => {
  for (const badHash of ['pbkdf2$bad', 'pbkdf2$100$aa$bb', 'pbkdf2$100000$zz$bb', 'pbkdf2$100000$a$bb', 'pbkdf2$100000$aa$bb$extra']) {
    const res = verifyPinHash(badHash, '1234');
    assert.deepStrictEqual(res, { ok: false, upgrade: null }, `should fail closed on ${badHash}`);
  }

  const staff = createStaff(db, 'Nora', '4567');
  const token = issueSessionToken(db, { type: 'staff', id: staff.id, name: 'Nora' });
  assert.deepStrictEqual(verifySessionToken(db, token), { type: 'staff', id: staff.id, name: 'Nora' });
  assert.strictEqual(verifySessionToken(db, `${token}.extra`), null);

  deactivateStaff(db, staff.id);
  assert.strictEqual(verifySessionToken(db, token), null);
});

dbTest('inventory: mutations return decorated rows and lane SQL pre-filter keeps only matching/shared rows', (db) => {
  const phone = createInventoryItem(db, { brand: 'Apple', model_name: 'iPhone 13', part_type: 'LCD', price_retail: 2000, price_technician: 1500, stock_quantity: 4, profile: 'phone' });
  const pc = createInventoryItem(db, { brand: 'AMD', model_name: 'Ryzen 5', part_type: 'CPU', price_retail: 6000, price_technician: 5200, stock_quantity: 3, profile: 'pc' });

  const upd = updateInventoryItem(db, phone.id, { brand: 'Apple', model_name: 'iPhone 13', part_type: 'LCD', price_retail: 2100, price_technician: 1550, stock_quantity: 4 });
  assert.strictEqual(upd.price_wholesale, 1550);
  assert.ok(upd.display_name);

  const adj = adjustStock(db, phone.id, 1, { reason: 'receive' });
  assert.strictEqual(adj.price_wholesale, 1550);
  assert.ok(adj.display_name);

  const arch = archiveInventoryItem(db, pc.id, true);
  assert.strictEqual(arch.price_wholesale, 5200);
  assert.ok(arch.display_name);
  archiveInventoryItem(db, pc.id, false);

  const phoneRows = listInventory(db, { profile: 'phone' });
  assert.ok(phoneRows.some(r => r.id === phone.id));
  assert.ok(!phoneRows.some(r => r.id === pc.id));

  createSale(db, { payment_method: 'cash', items: [{ inventory_id: phone.id, quantity: 2, unit_price: 2100 }], amount_paid: 4200 });
  const reorder = listReorderSuggestions(db, { days: 7, profile: 'phone' });
  assert.ok(reorder.rows.some(r => r.id === phone.id));
});

dbTest('returns, sales, shifts, credits, reconcile, and analytics edge cases', (db) => {
  const part = createInventoryItem(db, { brand: 'Samsung', model_name: 'A15', part_type: 'LCD', cost_price: 500, price_retail: 1000, stock_quantity: 5 });
  const shift = openShift(db, { type: 'manager', id: null, name: 'Manager' }, 1000);
  const sale = createSale(db, { customer_name: 'Zed', payment_method: 'cash', items: [{ inventory_id: part.id, quantity: 1, unit_price: 1000 }], amount_paid: 1000 });
  const today = db.prepare("SELECT date('now','localtime') AS d").get().d;

  assert.strictEqual(listSales(db, { date: today }).length, 1);
  assert.strictEqual(getExpectedCash(db, shift.opened_at, new Date(Date.now() + 60000).toISOString()), 1000);
  assert.strictEqual(getShiftBreakdown(db, shift.id).length, 1);
  assert.strictEqual(listCustomers(db, { filter: 'all' }).length, 1);

  // String replacement_inventory_id matching item.inventory_id must NOT require elevation.
  const rma = createWarrantyReturn(db, {
    sale_id: sale.id,
    sale_item_id: sale.items[0].id,
    quantity: 1,
    return_type: 'replacement',
    return_reason: 'other',
    replacement_inventory_id: String(part.id)
  }, { actor: { type: 'staff', id: 1, name: 'Cashier' }, elevated: false });
  assert.strictEqual(rma.replacement_inventory_id, part.id);

  // Void restores both original and replacement units using hoisted statements.
  const voided = voidSale(db, sale.id, 'wrong entry', { actor: { type: 'manager', id: null, name: 'Manager' }, elevated: true });
  assert.strictEqual(voided.voided, 1);

  // Analytics date validation on product performance & dead stock.
  assert.throws(() => getProductPerformance(db, 'custom', '2026-10-10', 'not-a-date'), /Invalid report date/i);
  assert.throws(() => getProductPerformance(db, 'custom', '2026-10-10', '2026-10-15'), /on or before/i);
  assert.throws(() => getDeadStock(db, 'custom', '2026-10-10', 'not-a-date'), /Invalid report date/i);
  assert.throws(() => getDeadStock(db, 'custom', '2026-10-10', '2026-10-15'), /on or before/i);

  // Corrupt JSON in day_reconciliations.buckets falls back safely to {}.
  db.prepare(`
    INSERT INTO day_reconciliations (day, counted_cash, expected_cash, variance, buckets, status, closed_by, created_at)
    VALUES ('2025-01-01', 100, 100, 0, '{corrupt', 'balanced', 'Manager', '2025-01-01 18:00:00')
  `).run();
  const rec = getDayReconciliation(db, '2025-01-01');
  assert.deepStrictEqual(rec.buckets, {});

  // getExceptions handles mixed space-separated SQLite timestamps cleanly.
  const ex = getExceptions(db, 7);
  assert.ok(Array.isArray(ex.afterClose));
});

test('updater: HTTP 206 Content-Range mismatch deletes stale partial files and succeeds on retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't_updater_w1_'));
  const bytes = Buffer.alloc(1024 * 1024 + 16, 0x33);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const parts = CURRENT_VERSION.split('.').map(n => parseInt(n, 10) || 0);
  const nextTag = `v${(parts[0] || 0) + 1}.0.0`;
  const url = `https://github.com/${REPO}/releases/download/${nextTag}/TechPartsPOS.exe`;
  const partFile = path.join(dir, 'TechPartsPOS_update.part');
  const partMeta = path.join(dir, 'TechPartsPOS_update.part.json');
  fs.writeFileSync(partFile, bytes.subarray(0, 4096));
  fs.writeFileSync(partMeta, JSON.stringify({ url, totalBytes: bytes.length }));

  let exeCalls = 0;
  setUpdateTestHooks({
    stagingDir: dir,
    allowUnpackaged: true,
    skipSpawn: true,
    maxAttempts: 2,
    fetchImpl: async (reqUrl) => {
      if (String(reqUrl).endsWith('.sha256')) return new Response(digest, { status: 200 });
      exeCalls++;
      if (exeCalls === 1) {
        return new Response(bytes.subarray(100), { status: 206, headers: { 'content-range': `bytes 100-${bytes.length - 1}/${bytes.length}` } });
      }
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    }
  });
  try {
    const res = await applyUpdate({ downloadUrl: url, expectedBytes: bytes.length });
    assert.strictEqual(res.success, true);
    assert.strictEqual(exeCalls, 2);
    assert.strictEqual(fs.existsSync(partFile), false);
    assert.strictEqual(fs.existsSync(partMeta), false);
  } finally {
    setUpdateTestHooks(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

serverTest('server: /api/backup/download streams matching Content-Length bytes', async (baseUrl, db, rawAuth) => {
  const auth = await ensurePinChanged(baseUrl, rawAuth);
  const mk = await fetch(`${baseUrl}/api/backup`, { method: 'POST', headers: auth });
  assert.strictEqual(mk.status, 200);
  const { backup_file } = await mk.json();

  const dl = await fetch(`${baseUrl}/api/backup/download?file=${encodeURIComponent(backup_file)}`, { headers: auth });
  assert.strictEqual(dl.status, 200);
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.strictEqual(buf.length, Number(dl.headers.get('content-length')));
  assert.strictEqual(buf.subarray(0, 15).toString('utf8'), 'SQLite format 3');
});
