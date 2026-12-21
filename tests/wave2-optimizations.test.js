const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const { ROOT, TOKEN_A, startCloud, stopCloud, event, sync, login } = require('./cloud-hardening-harness');
const { initDb } = require('../src/db');
const { ensureSyncTables, getSyncStatus } = require('../src/sync');
const { audit, listAuditLog } = require('../src/audit');
const { addExpense, listExpenses } = require('../src/expenses');
const { upsertRepair } = require('../src/repairs');
const { compatTransform } = require('../scripts/compat-css');

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, method = 0, rawComp } of entries) {
    const nameBytes = Buffer.from(name);
    const comp = rawComp || (method === 8 ? zlib.deflateRawSync(data) : data);
    const crc = crc32(data || Buffer.alloc(0));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE((data || comp).length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(Buffer.concat([local, nameBytes, comp]));
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE((data || comp).length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBytes]));
    offset += locals[locals.length - 1].length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

test('cloud-deploy files are byte-identical to cloud/', () => {
  for (const rel of ['server.js', path.join('public', 'app.js'), path.join('public', 'index.html')]) {
    assert.equal(
      sha256File(path.join(ROOT, 'cloud', rel)),
      sha256File(path.join(ROOT, 'cloud-deploy', rel)),
      `parity mismatch for ${rel}`
    );
  }
});

test('cloud: rejects impossible dates, deletes legacy NULL store_id shops, and indexes bulk imports', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-cloud-w2-'));
  fs.writeFileSync(path.join(dataDir, 'manager-pin.txt'), '2468\n');
  let child;
  try {
    const running = await startCloud(dataDir);
    child = running.child;
    const base = running.base;

    const synced = await sync(base, TOKEN_A, 'ignored', [
      event(1, 'inventory', 1, {
        id: 1,
        brand: 'Samsung',
        model_name: 'A54',
        part_type: 'LCD',
        sku_barcode: 'SAM-A54-LCD',
        cost_price: 500,
        price_retail: 1000,
        stock_quantity: 2,
        archived: 0
      })
    ]);
    assert.equal(synced.status, 200);

    const auth = await login(base, '2468');
    assert.equal(auth.res.status, 200);
    const headers = { 'Content-Type': 'application/json', 'x-manager-session': auth.cookie ? '' : '', cookie: auth.cookie };
    delete headers['x-manager-session'];

    const badDateRes = await fetch(`${base}/api/analytics?from=2026-02-30`, { headers });
    assert.equal(badDateRes.status, 400);

    const importRows = [
      { brand: 'Samsung', model_name: 'A54', part_type: 'LCD', sku_barcode: 'sam-a54-lcd', stock_quantity: 3 },
      { brand: 'Samsung', model_name: 'A54', part_type: 'LCD', stock_quantity: 1 }
    ];
    for (let i = 0; i < 200; i++) {
      importRows.push({
        brand: 'Apple',
        model_name: `Model${i}`,
        part_type: 'Battery',
        sku_barcode: `BAT-${i}`,
        cost_price: 100,
        price_retail: 250,
        stock_quantity: 5
      });
    }
    const impRes = await fetch(`${base}/api/inventory/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ shop_id: 'north', rows: importRows })
    });
    assert.equal(impRes.status, 200);
    const impBody = await impRes.json();
    assert.equal(impBody.updated, 2);
    assert.equal(impBody.created, 200);

    const cdb = new DatabaseSync(path.join(dataDir, 'cloud.db'));
    try {
      const lcd = JSON.parse(cdb.prepare("SELECT row_json FROM shop_rows WHERE shop_id = 'north' AND table_name = 'inventory' AND local_id = 1").get().row_json);
      assert.equal(lcd.stock_quantity, 6);
      cdb.prepare("UPDATE shops SET store_id = NULL WHERE shop_id = 'north'").run();
    } finally {
      cdb.close();
    }

    const delRes = await fetch(`${base}/api/shops/north`, { method: 'DELETE', headers });
    assert.equal(delRes.status, 200);
    const badStatic = await fetch(`${base}/%00.js`);
    assert.ok(badStatic.status === 400 || badStatic.status === 403 || badStatic.status === 404);
  } finally {
    await stopCloud(child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('main.js wires Enter keydown once each for login-gate-pin and pin-input', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'main.js'), 'utf8');
  assert.equal((src.match(/on\('login-gate-pin', 'keydown'/g) || []).length, 1);
  assert.equal((src.match(/on\('pin-input', 'keydown'/g) || []).length, 1);
});

test('importer.js skips irrelevant media entries and rejects truncated zips', async () => {
  const { parseXlsx } = await import('../public/js/importer.js');
  const zip = buildZip([
    { name: 'xl/media/junk.png', data: Buffer.from('junk'), method: 8, rawComp: Buffer.from([0xff, 0xff, 0x00, 0x01]) },
    { name: 'xl/workbook.xml', data: Buffer.from('<workbook><sheets><sheet name="Parts" r:id="rId1"/></sheets></workbook>') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from('<worksheet><row r="1"><c r="A1"><v>77</v></c></row></worksheet>') }
  ]);
  assert.deepEqual(await parseXlsx(zip), [['77']]);
  await assert.rejects(() => parseXlsx(zip.subarray(0, zip.length - 40)));
});

test('ui.js attachCombo shares global scroll/resize listeners, dedupes attach, and flips upward', () => {
  const fullUi = fs.readFileSync(path.join(ROOT, 'public', 'js', 'ui.js'), 'utf8');
  const start = fullUi.indexOf('let activeComboPosition = null;');
  const end = fullUi.indexOf('export function formatDateTime');
  assert.ok(start > 0 && end > start, 'attachCombo slice not found');
  const uiSrc = fullUi.slice(start, end).replace(/export\s+/g, '');
  let docScrollAdds = 0;
  let winResizeAdds = 0;
  const makeEl = (id, rect) => {
    const classes = new Set();
    const attrs = {};
    const listeners = {};
    return {
      id,
      value: '',
      dataset: {},
      style: {},
      offsetHeight: 160,
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        contains: c => classes.has(c)
      },
      setAttribute: (k, v) => { attrs[k] = v; },
      removeAttribute: k => { delete attrs[k]; },
      getBoundingClientRect: () => rect,
      addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
      querySelector: () => null,
      emit: (ev, e = {}) => { for (const fn of (listeners[ev] || [])) fn(e); }
    };
  };
  const appended = [];
  const sandbox = {
    Math,
    Number,
    String,
    Set,
    document: {
      body: { appendChild: el => { appended.push(el); return el; } },
      createElement: () => makeEl('list', { left: 0, top: 0, bottom: 0, width: 100 }),
      addEventListener: ev => { if (ev === 'scroll') docScrollAdds++; }
    },
    window: {
      innerHeight: 400,
      addEventListener: ev => { if (ev === 'resize') winResizeAdds++; }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(uiSrc, sandbox);
  const a = makeEl('a', { left: 10, top: 320, bottom: 360, width: 200 });
  const b = makeEl('b', { left: 10, top: 40, bottom: 80, width: 200 });
  sandbox.attachCombo(a, { getOptions: () => ['one'], renderOption: x => x });
  sandbox.attachCombo(a, { getOptions: () => ['two'], renderOption: x => x });
  sandbox.attachCombo(b, { getOptions: () => ['three'], renderOption: x => x });
  assert.equal(docScrollAdds, 1);
  assert.equal(winResizeAdds, 1);
  assert.equal(appended.length, 2);
  a.emit('focus');
  assert.equal(appended[0].style.top, '155px');
});

test('sync, audit, expenses, repairs, and compat-css edge cases', () => {
  const db = initDb(':memory:');
  try {
    ensureSyncTables(db);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_outbox_created_at'").get();
    assert.ok(idx);

    db.prepare("INSERT INTO sync_outbox (table_name, local_id, payload, created_at, synced_at) VALUES ('inventory', 1, '{}', ?, NULL)").run(new Date().toISOString());
    db.prepare("INSERT INTO sync_outbox (table_name, local_id, payload, created_at, synced_at) VALUES ('inventory', 2, '{}', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    db.prepare("INSERT INTO shop_settings (key, value) VALUES ('sync_url', 'https://example.invalid') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const st = getSyncStatus(db);
    assert.equal(st.total, 2);
    assert.equal(st.pending, 1);
    assert.equal(st.synced, 1);

    const actor = { type: 'manager', id: null, name: 'Manager' };
    audit(db, actor, true, 'test', 'check', { ok: true });
    assert.equal(listAuditLog(db, { days: 7 }).total, 1);

    assert.throws(() => addExpense(db, actor, { category: 'Rent', amount: 'abc' }), err => err.statusCode === 400);
    assert.throws(() => upsertRepair(db, actor, { ref_code: 'RO-TEST1', estimate: 'abc' }), err => err.statusCode === 400);
    const exp = listExpenses(db, { from: '2026-02-30', to: '2026-02-31' });
    assert.match(exp.from, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(exp.count, 0);

    assert.equal(compatTransform('.x{rotate:-90deg;}'), '.x{transform:rotate(-90deg);rotate:-90deg;}');
  } finally {
    db.close();
  }
});
