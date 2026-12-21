const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { initDb } = require('../src/db');
const { createInventoryItem } = require('../src/inventory');
const { createSale, voidSale } = require('../src/sales');
const { upsertRepair, listRepairs } = require('../src/repairs');

const ROOT = path.join(__dirname, '..');
const actor = { type: 'manager', id: null, name: 'Manager' };
const ctx = { actor, elevated: true };

test('listRepairs matches phone number and attaches sale_code, billed_at, and parts_used', () => {
  const db = initDb(':memory:');
  try {
    const part = createInventoryItem(db, {
      brand: 'Samsung',
      model_name: 'A54',
      part_type: 'LCD',
      sku_barcode: 'A54-LCD-1',
      cost_price: 500,
      price_retail: 1200,
      stock_quantity: 5
    }, ctx);
    const sale = createSale(db, {
      customer_name: 'Juan Dela Cruz',
      customer_phone: '09171234567',
      items: [{ inventory_id: part.id, quantity: 1 }],
      amount_paid: 1200
    }, ctx);
    upsertRepair(db, actor, {
      ref_code: 'RO-PHONE1',
      customer_name: 'Juan Dela Cruz',
      customer_phone: '09171234567',
      device: 'Samsung A54',
      imei: '356938035643809',
      sale_id: sale.id,
      status: 'ready'
    });
    upsertRepair(db, actor, {
      ref_code: 'RO-OTHER2',
      customer_name: 'Maria',
      customer_phone: '09189998888',
      device: 'iPhone 12',
      status: 'intake'
    });

    const found = listRepairs(db, { search: '1234567' });
    assert.equal(found.repairs.length, 1);
    const r = found.repairs[0];
    assert.equal(r.ref_code, 'RO-PHONE1');
    assert.equal(r.sale_code, sale.sale_code);
    assert.ok(r.billed_at);
    assert.equal(r.billed_total, 1200);
    assert.equal(r.parts_used.length, 1);
    assert.equal(r.parts_used[0].quantity, 1);
    assert.match(r.parts_used[0].item_name, /A54/);

    const other = listRepairs(db, { search: 'RO-OTHER2' });
    assert.equal(other.repairs.length, 1);
    assert.deepEqual(other.repairs[0].parts_used, []);
  } finally {
    db.close();
  }
});

test('repairs view exposes free pickup message, SMS link, and keeps rail tab hidden for now', () => {
  const repairsSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'views', 'repairs.js'), 'utf8');
  const start = repairsSrc.indexOf('const hasActiveSale =');
  const end = repairsSrc.indexOf('function sanitizeSmsPhone(');
  assert.ok(start > 0 && end > start);
  const sandbox = {
    fmtMoney: v => `₱${Number(v).toFixed(2)}`,
    t: (_k, fb) => fb,
    escHtml: s => String(s),
    warrantyDays: d => Number(d || 7),
    S: { shopSettings: { warranty_days: 7 } },
    Date,
    Number,
    String,
    Boolean,
    Math
  };
  vm.createContext(sandbox);
  vm.runInContext(repairsSrc.slice(start, end).replace('export ', ''), sandbox);
  const msg = sandbox.buildPickupMessage({
    customer_name: 'Ana',
    device: 'iPhone 13',
    ref_code: 'RO-9001',
    sale_id: 1,
    sale_voided: 0,
    billed_total: 2500
  }, 'FixIt Hub');
  assert.equal(msg, 'Hi Ana, your iPhone 13 (Ref RO-9001) is ready for pickup at FixIt Hub. Total: ₱2500.00. Thank you!');
  assert.doesNotMatch(msg, /—/);

  // #97: voided sale falls back to estimate instead of quoting voided billed_total
  const voidedMsg = sandbox.buildPickupMessage({
    customer_name: 'Ana',
    device: 'iPhone 13',
    ref_code: 'RO-9002',
    sale_id: 2,
    sale_voided: 1,
    billed_total: 2500,
    estimate: 1800
  }, 'FixIt Hub');
  assert.equal(voidedMsg, 'Hi Ana, your iPhone 13 (Ref RO-9002) is ready for pickup at FixIt Hub. Total: ₱1800.00. Thank you!');

  // #99: space-separated SQLite UTC billed_at parses as UTC, not local time
  const almostExpiredIso = new Date(Date.now() - (6 * 86400000 + 23 * 3600000)).toISOString();
  const almostExpiredSql = almostExpiredIso.slice(0, 19).replace('T', ' ');
  assert.equal(sandbox.parseUtcMs(almostExpiredSql), Date.parse(almostExpiredIso.slice(0, 19) + 'Z'));
  const badge = sandbox.warrantyBadgeHtml({
    sale_id: 1,
    sale_voided: 0,
    billed_at: almostExpiredSql
  });
  assert.match(badge, /Warranty 1d left/);

  assert.match(repairsSrc, /data-action="copy-pickup"/);
  assert.match(repairsSrc, /href="sms:/);
  assert.match(repairsSrc, /repairs\.parts_prefix/);
  assert.match(repairsSrc, /warrantyBadgeHtml/);

  const authSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'auth.js'), 'utf8');
  assert.match(authSrc, /getElementById\('tab-btn-repairs'\)/);
  assert.match(authSrc, /repairsTabBtn\.classList\.add\('hidden'\)/);
  assert.match(authSrc, /if \(S\.currentTab === 'repairs'\)/);
  assert.match(authSrc, /getElementById\('tab-btn-pos'\)\?\.click\?\.\(\)/);
  const mainSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.match(mainSrc, /if \(tab === 'repairs'\) tab = 'pos';/);
});

test('listRepairs omits parts_used when linked sale is voided (#97)', () => {
  const db = initDb(':memory:');
  try {
    const part = createInventoryItem(db, {
      brand: 'Apple',
      model_name: 'iPhone 12',
      part_type: 'Battery',
      sku_barcode: 'IP12-BAT-V',
      cost_price: 400,
      price_retail: 1000,
      stock_quantity: 3
    }, ctx);
    const sale = createSale(db, {
      customer_name: 'Leo',
      items: [{ inventory_id: part.id, quantity: 1 }],
      amount_paid: 1000
    }, ctx);
    upsertRepair(db, actor, {
      ref_code: 'RO-VOID1',
      customer_name: 'Leo',
      device: 'iPhone 12',
      sale_id: sale.id,
      status: 'ready'
    });
    voidSale(db, sale.id, 'cancelled repair', ctx);
    const found = listRepairs(db, { search: 'RO-VOID1' });
    assert.equal(found.repairs.length, 1);
    assert.equal(Number(found.repairs[0].sale_voided), 1);
    assert.deepEqual(found.repairs[0].parts_used, []);
  } finally {
    db.close();
  }
});

test('reorder UI adds per-supplier receive, inline unit cost, null-cost recompute (#96), and in-flight lock (#98)', () => {
  const invSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'views', 'inventory.js'), 'utf8');
  assert.match(invSrc, /function domCost\(/);
  assert.match(invSrc, /data-reorder-receive=/);
  assert.match(invSrc, /data-cost-id=/);
  assert.match(invSrc, /receiveReorderPrompt\(supplierFilter = null\)/);
  // #98: in-flight lock guards receiveReorderPrompt
  assert.match(invSrc, /let receiveInFlight = false;/);
  assert.match(invSrc, /if \(receiveInFlight\) return;/);
  assert.match(invSrc, /finally \{\s*receiveInFlight = false;/);

  // #96: updateReorderMoney updates rows and subtotals even when row.cost_price is null
  const fnStart = invSrc.indexOf('function updateReorderMoney(');
  const fnEnd = invSrc.indexOf('// Plain-text order sheet');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const estCell = { innerHTML: '' };
  const subCell = { textContent: '' };
  const groupEl = { dataset: { reorderGroup: 'SupA' }, querySelector: sel => (sel === '[data-reorder-subtotal]' ? subCell : null) };
  const sandbox = {
    reorderReport: { rows: [{ id: 10, supplier: 'SupA', cost_price: null, suggested_qty: 2, allow_fractional: 0 }] },
    updateReorderSummary: () => {},
    domQty: () => 2,
    domCost: () => 150,
    estCellHtml: (_r, qty, unitCost) => `₱${qty * unitCost}`,
    fmtMoney: v => `₱${Number(v).toFixed(2)}`,
    round2: v => Math.round(v * 100) / 100,
    document: { querySelector: sel => (sel === '[data-est-id="10"]' ? estCell : null) },
    Number
  };
  vm.createContext(sandbox);
  vm.runInContext(invSrc.slice(fnStart, fnEnd), sandbox);
  sandbox.updateReorderMoney({ dataset: { costId: '10' }, closest: () => groupEl });
  assert.equal(estCell.innerHTML, '₱300');
  assert.equal(subCell.textContent, '₱300.00');

  assert.match(invSrc, /g\.rows\.some\(r => domCost\(r\.id, r\.cost_price\) != null\)/);

  const styles = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  assert.match(styles, /\.reorder-cost\s*\{/);
  assert.match(styles, /\.reorder-group__meta\s*\{/);
});

test('cloud briefing renders top 3 profitable parts and stays mirrored to cloud-deploy', () => {
  const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const rel of ['server.js', path.join('public', 'app.js'), path.join('public', 'index.html')]) {
    assert.equal(sha(path.join(ROOT, 'cloud', rel)), sha(path.join(ROOT, 'cloud-deploy', rel)));
  }

  const appSrc = fs.readFileSync(path.join(ROOT, 'cloud', 'public', 'app.js'), 'utf8');
  const start = appSrc.indexOf('function renderMorningBriefing(');
  const end = appSrc.indexOf('function setDeltaPill(');
  assert.ok(start > 0 && end > start);
  const card = { innerHTML: '', classList: { remove: () => {} } };
  const sandbox = {
    period: 'day',
    document: { getElementById: id => (id === 'morning-briefing' ? card : null) },
    fmtMoney: v => `₱${Number(v).toFixed(0)}`,
    esc: s => String(s),
    Number,
    Math,
    String,
    parseInt
  };
  vm.createContext(sandbox);
  vm.runInContext(appSrc.slice(start, end), sandbox);
  sandbox.renderMorningBriefing({
    analytics: {
      current: { net_profit: 1200, gross_profit: 1500, revenue: 3000, sale_count: 5 },
      top_products: [
        { item_name: 'A54 LCD', profit: 500 },
        { item_name: 'IP11 Battery', profit: 900 },
        { item_name: 'Loss Item', profit: -50 },
        { item_name: 'Charging Port', profit: 300 },
        { item_name: 'Tempered Glass', profit: 100 }
      ]
    },
    standing: { aging: [], debtors: 0 },
    reorder: [],
    reconciliations: [],
    shifts: []
  });
  assert.match(card.innerHTML, /briefing-top/);
  assert.match(card.innerHTML, /IP11 Battery \+₱900/);
  assert.match(card.innerHTML, /A54 LCD \+₱500/);
  assert.match(card.innerHTML, /Charging Port \+₱300/);
  assert.doesNotMatch(card.innerHTML, /Tempered Glass/);
  assert.doesNotMatch(card.innerHTML, /Loss Item/);
});
