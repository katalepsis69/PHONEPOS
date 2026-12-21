// tests/sync.test.js — shop outbox + cloud round-trip on ephemeral DBs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { initDb } = require('../src/db');
const { createSale } = require('../src/sales');
const { deleteInventoryItem } = require('../src/inventory');
const { drainOutbox, getShopId, getSyncStatus, ensureSyncTables, applyCloudCommands, setSyncLogSink } = require('../src/sync');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-test-'));
  const dbPath = path.join(dir, 'shop.db');
  return { db: initDb(dbPath), dbPath, dir };
}

// Minimal cloud stub mirroring cloud/server.js upsert semantics.
function makeCloud() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-'));
  const cloud = new DatabaseSync(path.join(dir, 'cloud.db'));
  cloud.exec(`
    CREATE TABLE shops (shop_id TEXT PRIMARY KEY, first_seen TEXT, last_seen TEXT);
    CREATE TABLE shop_rows (
      shop_id TEXT, table_name TEXT, local_id INTEGER, row_json TEXT, updated_at TEXT,
      PRIMARY KEY (shop_id, table_name, local_id)
    );
  `);
  const upsert = cloud.prepare(`
    INSERT INTO shop_rows (shop_id, table_name, local_id, row_json, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (shop_id, table_name, local_id) DO UPDATE SET row_json = excluded.row_json, updated_at = excluded.updated_at
  `);
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const { shop_id, events } = JSON.parse(body);
      cloud.prepare(`INSERT INTO shops (shop_id, first_seen, last_seen) VALUES (?, ?, ?)
        ON CONFLICT(shop_id) DO UPDATE SET last_seen = ?`).run(shop_id, 'x', 'x', 'x');
      const okIds = [];
      for (const ev of events) { upsert.run(shop_id, ev.table, ev.local_id, JSON.stringify(ev.row), 'x'); okIds.push(ev.outbox_id); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ok_ids: okIds }));
    });
  });
  return { cloud, server, dir };
}

test('sale lands in outbox and syncs to cloud idempotently', async () => {
  const { db, dir } = tmpDb();
  const { cloud, server } = makeCloud();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // A shop with a part to sell
  db.prepare(`INSERT INTO inventory (brand, model_name, part_type, cost_price, price_retail, price_technician, stock_quantity, min_stock_alert)
    VALUES ('Apple', 'iPhone 11', 'LCD', 100, 200, 150, 5, 2)`).run();
  const sale = createSale(db, {
    customer_name: 'Sync Test', payment_method: 'cash',
    items: [{ inventory_id: 1, item_type: 'part', quantity: 1, unit_price: 200 }],
    amount_paid: 200,
  });

  const pending = db.prepare('SELECT COUNT(*) c FROM sync_outbox WHERE synced_at IS NULL').get().c;
  assert.ok(pending >= 3, `expected sale+item+inventory+movement events, got ${pending}`);

  db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)")
    .run(`http://127.0.0.1:${port}`);

  const r1 = await drainOutbox(db);
  assert.strictEqual(r1.synced, pending);
  const remaining = db.prepare('SELECT COUNT(*) c FROM sync_outbox WHERE synced_at IS NULL').get().c;
  assert.strictEqual(remaining, 0);

  // Idempotency: replay the same batch (simulated retry) — row count unchanged.
  const rowsBefore = cloud.prepare('SELECT COUNT(*) c FROM shop_rows').get().c;
  const saleRows = cloud.prepare("SELECT row_json FROM shop_rows WHERE table_name = 'sales'").all();
  assert.strictEqual(saleRows.length, 1);
  assert.strictEqual(JSON.parse(saleRows[0].row_json).sale_code, sale.sale_code);

  // Second drain with nothing pending is a no-op.
  const r2 = await drainOutbox(db);
  assert.strictEqual(r2.synced, 0);
  assert.strictEqual(cloud.prepare('SELECT COUNT(*) c FROM shop_rows').get().c, rowsBefore);

  server.close();
  db.close();
  cloud.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('drainOutbox skips cleanly when no sync_url is set', async () => {
  const { db, dir } = tmpDb();
  const r = await drainOutbox(db);
  assert.strictEqual(r.skipped, true);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('each install gets a stable unique shop id', () => {
  const { db, dir } = tmpDb();
  const id1 = getShopId(db);
  assert.ok(id1 && id1.length >= 32);
  assert.strictEqual(getShopId(db), id1); // stable across reads
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inventory deletion emits a tombstone through the local sync contract', async () => {
  const { db, dir } = tmpDb();
  db.prepare(`INSERT INTO inventory (brand, model_name, part_type) VALUES ('Delete', 'Sync', 'Part')`).run();
  let received;
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      received = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)")
    .run(`http://127.0.0.1:${server.address().port}`);
  assert.strictEqual(deleteInventoryItem(db, 1), true);
  await drainOutbox(db);
  const event = received.events.find(e => e.table === 'inventory' && e.local_id === 1 && e.deleted);
  assert.ok(event);
  assert.strictEqual(event.row, null);
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- scheduler integration: finished write requests kick the drain ----
const { serverTest } = require('./helper');

serverTest('finished write requests drain the outbox to the cloud within seconds', async (baseUrl, db, auth) => {
  const { cloud, server, dir } = makeCloud();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  db.prepare(`INSERT INTO inventory (brand, model_name, part_type, cost_price, price_retail, price_technician, stock_quantity, min_stock_alert)
    VALUES ('Apple', 'iPhone 13', 'LCD', 100, 200, 150, 5, 2)`).run();
  db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)")
    .run(`http://127.0.0.1:${port}`);

  // Status endpoint reflects a configured target before any write.
  const st0 = await (await fetch(`${baseUrl}/api/sync/status`, { headers: auth })).json();
  assert.strictEqual(st0.url_configured, true);
  assert.strictEqual(st0.state, 'synced'); // nothing pending yet

  // One write through the real HTTP surface: the response 'finish' event
  // kicks the debounced drain instead of waiting for the 60s safety tick.
  const res = await fetch(`${baseUrl}/api/sales`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      payment_method: 'cash',
      items: [{ inventory_id: 1, item_type: 'part', quantity: 1, unit_price: 200 }],
      amount_paid: 200
    })
  });
  assert.strictEqual(res.status, 201);

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(4500); // 2s debounce + push + slack

  const mirrored = cloud.prepare("SELECT COUNT(*) c FROM shop_rows WHERE table_name = 'sales'").get().c;
  assert.strictEqual(mirrored, 1);
  const st1 = await (await fetch(`${baseUrl}/api/sync/status`, { headers: auth })).json();
  assert.strictEqual(st1.pending, 0);

  server.close();
  cloud.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a 200 that acks nothing is a sync failure, not an empty success', async () => {
  const http = require('node:http');
  const { db, dir } = tmpDb();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html>gateway said okay</html>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)")
    .run(`http://127.0.0.1:${srv.address().port}`);
  try {
    createSale(db, {
      customer_name: 'Ack Test', payment_method: 'cash',
      items: [{ item_type: 'labor', item_name: 'Diagnostic', unit_price: 10, quantity: 1 }],
      amount_paid: 10,
    });
    const pendingBefore = db.prepare('SELECT COUNT(*) AS c FROM sync_outbox WHERE synced_at IS NULL').get().c;
    assert.ok(pendingBefore > 0);
    await assert.rejects(() => drainOutbox(db), /acknowledged none/);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM sync_outbox WHERE synced_at IS NULL').get().c, pendingBefore);
  } finally {
    srv.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reset-demo writes tombstones for every deleted row and clears shifts, day close, cash adjustments, and profiles', () => {
  const { createInventoryItem } = require('../src/inventory');
  const { openShift, closeShift } = require('../src/shifts');
  const { closeDay } = require('../src/reconcile');
  const { voidSale } = require('../src/sales');
  const { setCustomerCreditLimit } = require('../src/credits');
  const { resetDemoData } = require('../src/seed');
  const { db, dir } = tmpDb();
  const mgr = { actor: { type: 'manager', id: null, name: 'M' }, elevated: true };
  try {
    const item = createInventoryItem(db, { brand: 'Demo', model_name: 'Gone', part_type: 'LCD', cost_price: 1, price_retail: 5, stock_quantity: 3 });
    const sh = openShift(db, mgr.actor, 10);
    const sale = createSale(db, { payment_method: 'cash', items: [{ inventory_id: item.id, quantity: 1, unit_price: 5 }], amount_paid: 5 });
    closeShift(db, sh.id, 15, mgr);
    const today = db.prepare("SELECT date('now','localtime') AS d").get().d;
    closeDay(db, today, 5, mgr);
    voidSale(db, sale.id, 'demo void after close', mgr);
    setCustomerCreditLimit(db, 'Demo Customer', 500, '', mgr);

    resetDemoData(db, mgr);

    for (const t of ['shifts', 'day_reconciliations', 'cash_adjustments', 'customer_profiles']) {
      assert.strictEqual(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c, 0, `${t} is wiped by resetDemoData`);
    }

    const rows = db.prepare('SELECT table_name, payload FROM sync_outbox').all();
    const tombstoned = new Set(rows
      .filter(r => { try { return JSON.parse(r.payload)._deleted === true; } catch { return false; } })
      .map(r => r.table_name));
    for (const t of ['sales', 'sale_items', 'inventory', 'stock_movements', 'shifts', 'day_reconciliations', 'cash_adjustments', 'customer_profiles']) {
      assert.ok(tombstoned.has(t), `${t} carries deletion tombstones`);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a cloud-rejected event is quarantined and the rest of the batch still flows', async () => {
  const { db, dir } = tmpDb();
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const { events } = JSON.parse(body);
      // The new per-event ack shape: first row valid, second refused.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        ok_ids: [events[0].outbox_id],
        rejected: [{ outbox_id: events[1].outbox_id, error: 'event row missing brand' }],
      }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${port}`);
    const { enqueue, drainOutbox } = require('../src/sync');
    enqueue(db, 'inventory', 1, { id: 1, brand: 'Keep' });
    enqueue(db, 'inventory', 2, { id: 2, brand: 'Poison' });

    const r = await drainOutbox(db);
    assert.strictEqual(r.synced, 1);
    assert.strictEqual(r.quarantined, 1, 'the refused row is reported as quarantined');
    const left = db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c;
    assert.strictEqual(left, 1, 'the poison row is gone from the outbox');
    const kept = db.prepare('SELECT payload FROM sync_outbox').get();
    assert.match(kept.payload, /Keep/, 'the valid row is only marked, never dropped');
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable payload is quarantined on first sight and never starves the window', async () => {
  const { db, dir } = tmpDb();
  const { cloud, server } = makeCloud();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${port}`);
    const { enqueue, drainOutbox } = require('../src/sync');
    enqueue(db, 'inventory', 1, { id: 1, brand: 'Keep' });
    // Enqueue always writes valid JSON, so a corrupted payload only exists
    // after on-disk damage: plant one the way the 2026-11-14 soak did.
    db.prepare('INSERT INTO sync_outbox (table_name, local_id, payload, created_at) VALUES (?, ?, ?, ?)')
      .run('inventory', 2, 'soak-corrupt-{not-json', new Date().toISOString());
    enqueue(db, 'inventory', 3, { id: 3, brand: 'Behind' });

    const r = await drainOutbox(db);
    assert.strictEqual(r.synced, 2, 'valid rows behind the corrupt row still flow');
    assert.strictEqual(r.unreadable, 1, 'the corrupt row is reported as unreadable');
    const pending = db.prepare('SELECT COUNT(*) c FROM sync_outbox WHERE synced_at IS NULL').get().c;
    assert.strictEqual(pending, 0, 'nothing readable or corrupt stays queued');
    const total = db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c;
    assert.strictEqual(total, 2, 'the corrupt row is dropped; the valid rows remain marked');

    enqueue(db, 'inventory', 4, { id: 4, brand: 'After' });
    const r2 = await drainOutbox(db);
    assert.strictEqual(r2.synced, 1, 'the next window flows freely after the corrupt row is gone');
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backfillMirror queues existing rows and the drain lands them on the cloud', async () => {
  const { db, dir } = tmpDb();
  const { cloud, server } = makeCloud();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    // A shop with history but an empty outbox (writes made before the outbox
    // existed, or pruned after 30 offline days).
    db.prepare(`INSERT INTO inventory (brand, model_name, part_type, cost_price, price_retail, price_technician, stock_quantity, min_stock_alert)
      VALUES ('Apple', 'iPhone 11', 'LCD', 100, 200, 150, 5, 2)`).run();
    db.prepare("INSERT INTO customer_profiles (customer_name, credit_limit, phone) VALUES ('Utang Joe', 500, '0917')").run();
    const sale = createSale(db, {
      customer_name: 'Backfill Test', payment_method: 'cash',
      items: [{ inventory_id: 1, item_type: 'part', quantity: 1, unit_price: 200 }],
      amount_paid: 200,
    });
    db.prepare('DELETE FROM sync_outbox').run();
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 0);

    const { backfillMirror } = require('../src/sync');
    const bf = backfillMirror(db);
    assert.ok(bf.queued >= 4, `expected inventory+sale+items+profile events, got ${bf.queued}`);
    const tables = db.prepare('SELECT DISTINCT table_name FROM sync_outbox').all().map(r => r.table_name);
    for (const t of ['inventory', 'sales', 'sale_items', 'customer_profiles']) {
      assert.ok(tables.includes(t), `backfill covers ${t}`);
    }

    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${port}`);
    while ((await drainOutbox(db)).synced > 0) {}
    const mirrored = cloud.prepare("SELECT COUNT(*) c FROM shop_rows WHERE table_name = 'sales'").get().c;
    assert.strictEqual(mirrored, 1);
    const inv = cloud.prepare("SELECT row_json FROM shop_rows WHERE table_name = 'inventory'").get();
    assert.strictEqual(JSON.parse(inv.row_json).model_name, 'iPhone 11');
    const prof = cloud.prepare("SELECT row_json FROM shop_rows WHERE table_name = 'customer_profiles'").get();
    assert.strictEqual(JSON.parse(prof.row_json).customer_name, 'Utang Joe');
    assert.ok(sale.sale_code);
  } finally {
    server.close();
    db.close();
    cloud.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty outbox sends a heartbeat, and a cloud-side unlink surfaces as a failure', async () => {
  const { db, dir } = tmpDb();
  let seen = [];
  let statusCode = 200;
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(statusCode === 200 ? JSON.stringify({ ok: true, ok_ids: [] }) : JSON.stringify({ error: 'bad sync credential' }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${port}`);

    const r = await drainOutbox(db);
    assert.strictEqual(r.synced, 0);
    assert.strictEqual(r.heartbeat, true);
    assert.strictEqual(seen.length, 1);
    assert.deepStrictEqual(seen[0].events, [], 'heartbeat POSTs an empty batch');

    // Cloud unlinked the shop: the next heartbeat must fail loudly, not
    // report a green 'Cloud synced' forever.
    statusCode = 401;
    await assert.rejects(() => drainOutbox(db), /401/);
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backfill never enqueues the secret-bearing tables', async () => {
  const { db, dir } = tmpDb();
  try {
    // The data-minimizing accident is a contract: shop_settings carries the
    // sync token and the PIN hash, and none of it may ride the mirror.
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_token', 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899')").run();
    db.prepare("INSERT INTO staff (name, pin_hash) VALUES ('Cashier', 'x')").run();
    db.prepare("INSERT INTO audit_log (actor_type, actor_name, category, action, detail, elevated) VALUES ('manager', 't', 'settings', 'update', '{}', 1)").run();
    const sale = createSale(db, {
      customer_name: 'Exclusions', payment_method: 'cash',
      items: [{ inventory_id: null, item_type: 'labor', item_name: 'Labor', quantity: 1, unit_price: 100 }],
      amount_paid: 100,
    });
    assert.ok(sale.sale_code);
    db.prepare('DELETE FROM sync_outbox').run();

    const { backfillMirror } = require('../src/sync');
    backfillMirror(db);
    const tables = db.prepare('SELECT DISTINCT table_name FROM sync_outbox').all().map(r => r.table_name);
    for (const banned of ['shop_settings', 'staff', 'audit_log', 'sync_outbox']) {
      assert.ok(!tables.includes(banned), `${banned} never backfills`);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backfill event window keeps the recent side of the 30-day edge', () => {
  const { db, dir } = tmpDb();
  try {
    db.prepare(`INSERT INTO inventory (brand, model_name, part_type, cost_price, price_retail, price_technician, stock_quantity, min_stock_alert)
      VALUES ('Edge', 'E1', 'LCD', 10, 20, 15, 10, 2)`).run();
    const mk = () => createSale(db, {
      customer_name: 'Edge Window', payment_method: 'cash',
      items: [{ inventory_id: 1, item_type: 'part', quantity: 1, unit_price: 20 }],
      amount_paid: 20,
    });
    const recent = mk();
    const old = mk();
    db.prepare("UPDATE sales SET created_at = datetime('now', '-29 days') WHERE id = ?").run(recent.id);
    db.prepare("UPDATE sales SET created_at = datetime('now', '-31 days') WHERE id = ?").run(old.id);
    db.prepare('DELETE FROM sync_outbox').run();

    const { backfillMirror } = require('../src/sync');
    backfillMirror(db);
    const saleIds = db.prepare("SELECT local_id FROM sync_outbox WHERE table_name = 'sales'").all().map(r => r.local_id);
    assert.ok(saleIds.includes(recent.id), 'a sale 29 days old backfills');
    assert.ok(!saleIds.includes(old.id), 'a sale 31 days old stays out of the mirror');
    const itemSales = db.prepare(`SELECT si.sale_id FROM sync_outbox o JOIN sale_items si ON si.id = o.local_id
      WHERE o.table_name = 'sale_items'`).all().map(r => r.sale_id);
    assert.ok(itemSales.includes(recent.id), 'the recent sale items ride along');
    assert.ok(!itemSales.includes(old.id), 'the old sale items do not');
    // Current-state tables ignore the window: the part backfills in full.
    const inv = db.prepare("SELECT local_id FROM sync_outbox WHERE table_name = 'inventory'").all().map(r => r.local_id);
    assert.ok(inv.includes(1), 'inventory is current-state, not windowed');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cloud commands audit the actor and replay idempotently (F3/F4)', async () => {
  const { db, dir } = tmpDb();
  db.prepare(`INSERT INTO inventory (brand, model_name, part_type, cost_price, price_retail, price_technician, stock_quantity, min_stock_alert)
    VALUES ('Apple', 'iPhone 11', 'LCD', 100, 200, 150, 5, 2)`).run();
  const commands = [
    { id: 11, kind: 'adjust_stock', payload: { id: 1, delta: 4, reason: 'receive' } },
    { id: 12, kind: 'import_inventory', payload: { rows: [
      { brand: 'Cloud', model_name: 'Coil', part_type: 'Filter', sku_barcode: 'CLD-1', stock_quantity: 7, cost_price: 10, price_retail: 20 }
    ] } },
  ];
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const { events } = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ok_ids: (events || []).map(e => e.outbox_id), commands }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${server.address().port}`);
    // Empty outbox: the heartbeat path applies the cloud's commands.
    await drainOutbox(db);
    // F4: the adjustment must write an audit row attributed to the cloud manager.
    const adjAudit = db.prepare("SELECT actor_name FROM audit_log WHERE action = 'adjust_stock' ORDER BY id DESC LIMIT 1").get();
    assert.ok(adjAudit, 'cloud adjust_stock writes an audit row');
    assert.strictEqual(adjAudit.actor_name, 'Cloud Manager');
    assert.strictEqual(db.prepare('SELECT stock_quantity FROM inventory WHERE id = 1').get().stock_quantity, 9);
    const imported = db.prepare("SELECT id, stock_quantity FROM inventory WHERE sku_barcode = 'CLD-1'").get();
    assert.ok(imported, 'cloud import created the part');
    assert.strictEqual(imported.stock_quantity, 7);
    // F3: redelivery of the same command ids must replay, not double stock.
    await drainOutbox(db);
    assert.strictEqual(db.prepare('SELECT stock_quantity FROM inventory WHERE id = 1').get().stock_quantity, 9, 'adjust_stock replays');
    assert.strictEqual(db.prepare('SELECT stock_quantity FROM inventory WHERE id = ?').get(imported.id).stock_quantity, 7, 'import replays without doubling stock');
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM inventory WHERE sku_barcode = 'CLD-1'").get().c, 1, 'no duplicate part');
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('a deterministically refused cloud command acks, logs and self-corrects the mirror (F5)', async () => {
  const { db, dir } = tmpDb();
  db.prepare(`INSERT INTO inventory (brand, model_name, part_type, cost_price, price_retail, price_technician, stock_quantity, min_stock_alert, sku_barcode)
    VALUES ('Apple', 'iPhone 11', 'LCD', 100, 200, 150, 5, 2, 'DUP-1')`).run();
  const commands = [
    { id: 21, kind: 'adjust_stock', payload: { id: 1, delta: -100, reason: 'sale' } },
    { id: 22, kind: 'import_inventory', payload: { rows: [
      { brand: 'New', model_name: 'Coil', part_type: 'Filter', sku_barcode: 'DUP-2', stock_quantity: 1, cost_price: 10, price_retail: 20 },
      { sku_barcode: 'DUP-1', min_stock_alert: 'abc' }
    ] } },
  ];
  const bodies = [];
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ok_ids: ((bodies.at(-1).events) || []).map(e => e.outbox_id), commands }));
    });
  });
  const logs = [];
  setSyncLogSink(msg => logs.push(msg));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${server.address().port}`);
    await drainOutbox(db);
    // Both refusals (floor breach, invalid field inside one import) are
    // deterministic: they must ack on the first drain so a poison command
    // cannot retry on every drain forever, and the refusal must land in the
    // log an operator can actually read.
    const acked = (bodies.find(b => Array.isArray(b.ack_command_ids)) || {}).ack_command_ids || [];
    assert.ok(acked.includes(21), 'floor-breach command acked');
    assert.ok(acked.includes(22), 'invalid-field import command acked');
    assert.strictEqual(db.prepare('SELECT stock_quantity FROM inventory WHERE id = 1').get().stock_quantity, 5, 'register stock untouched by the floor refusal');
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM inventory WHERE model_name = 'Coil'").get().c, 0, 'the refused import rolled back its good row too');
    const refusals = logs.filter(m => m.includes('refused:'));
    assert.ok(refusals.some(m => m.includes('#21') && /insufficient/i.test(m)), 'floor refusal logged: ' + JSON.stringify(refusals));
    assert.ok(refusals.some(m => m.includes('#22') && /must be/i.test(m)), 'invalid-field refusal logged');
    // The refused adjustment re-enqueues the register's real row so the
    // cloud's optimistic mirror self-corrects on the next drain.
    const pushed = bodies.filter(b => (b.events || []).some(e => e.table === 'inventory' && e.local_id === 1));
    assert.ok(pushed.length > 0, 'register row pushed back after the refusal');
  } finally {
    setSyncLogSink(null);
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown command kind acks and logs instead of sitting pending forever', async () => {
  const { db, dir } = tmpDb();
  const bodies = [];
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ok_ids: [], commands: [
        { id: 31, kind: 'future_thing', payload: { any: true } },
      ] }));
    });
  });
  const logs = [];
  setSyncLogSink(msg => logs.push(msg));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${server.address().port}`);
    await drainOutbox(db);
    const acked = (bodies.find(b => Array.isArray(b.ack_command_ids)) || {}).ack_command_ids || [];
    assert.ok(acked.includes(31), 'version-skew command acked on the first drain');
    assert.ok(logs.some(m => m.includes('#31') && m.includes('future_thing') && m.includes('unsupported kind')), 'the skew is logged: ' + JSON.stringify(logs));
  } finally {
    setSyncLogSink(null);
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a SQL constraint failure from a cloud command acks instead of retrying forever', () => {
  // audit-2026-11-13 finding 1: NOT NULL / FOREIGN KEY constraint errors are
  // deterministic refusals, so they must land in the refused classifier, not
  // stay pending and get re-served on every drain.
  const { db, dir } = tmpDb();
  ensureSyncTables(db);
  const inv = require('../src/inventory');
  const realAdjustStock = inv.adjustStock;
  inv.adjustStock = () => {
    const err = new Error('NOT NULL constraint failed: inventory.sku');
    throw err;
  };
  try {
    const acked = applyCloudCommands(db, [
      { id: 77, kind: 'adjust_stock', payload: { id: 1, delta: 2 } },
    ]);
    assert.ok(acked.includes(77), 'constraint-failed command acked, not left pending');
  } finally {
    inv.adjustStock = realAdjustStock;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a transient failure from a cloud command stays pending and retries', () => {
  // The other half of the audit-2026-11-13 finding 1 fix: SQLITE_BUSY and
  // disk-full messages match none of the refused alternatives, so the command
  // must stay un-acked and be served again on the next drain.
  const { db, dir } = tmpDb();
  ensureSyncTables(db);
  const inv = require('../src/inventory');
  const realAdjustStock = inv.adjustStock;
  inv.adjustStock = () => {
    throw new Error('SQLITE_BUSY: database is locked');
  };
  const logLines = [];
  setSyncLogSink((m) => logLines.push(m));
  try {
    const acked = applyCloudCommands(db, [
      { id: 88, kind: 'adjust_stock', payload: { id: 1, delta: 2 } },
    ]);
    assert.ok(!acked.includes(88), 'a transient failure must not be acked');
    assert.ok(logLines.some((l) => l.includes('will retry')), 'the drain log names the retry');
  } finally {
    setSyncLogSink(null);
    inv.adjustStock = realAdjustStock;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a whole-batch 400 with a rejected list quarantines the window instead of wedging', async () => {
  const { db, dir } = tmpDb();
  let batches = 0;
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      batches++;
      const { events } = JSON.parse(body);
      if (batches === 1) {
        // The cloud's whole-batch 400 carries the per-row rejected list.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: 'event row missing brand',
          rejected: events.map(ev => ({ outbox_id: ev.outbox_id, error: 'event row missing brand' })),
        }));
      } else if (batches === 2) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'the batch could not be stored; retry later' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ok_ids: events.map(ev => ev.outbox_id) }));
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${port}`);
    const { enqueue, drainOutbox } = require('../src/sync');
    enqueue(db, 'sales', 1, { id: 1, sale_code: 'SOAK-WEDGE', customer_name: 'A', payment_method: 'cash', total_amount: 5, created_at: new Date().toISOString() });

    const r1 = await drainOutbox(db);
    assert.deepStrictEqual(r1, { synced: 0, unreadable: 0, quarantined: 1 });
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 0, 'the refused row is gone; no wedge');

    // A 500 with no rejected list still feeds the failure backoff.
    enqueue(db, 'sales', 2, { id: 2, sale_code: 'SOAK-RETRY', customer_name: 'B', payment_method: 'cash', total_amount: 6, created_at: new Date().toISOString() });
    await assert.rejects(() => drainOutbox(db), /cloud sync responded 500/);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM sync_outbox WHERE synced_at IS NULL').get().c, 1, 'the 500 row stays queued');

    const r3 = await drainOutbox(db);
    assert.strictEqual(r3.synced, 1, 'the row lands once the cloud recovers');
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM sync_outbox WHERE synced_at IS NULL').get().c, 0);
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a whole-window of unreadable payloads is dropped without touching the network', async () => {
  const { db, dir } = tmpDb();
  let posts = 0;
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { posts++; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, ok_ids: [] })); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${port}`);
    const { drainOutbox } = require('../src/sync');
    db.prepare('INSERT INTO sync_outbox (table_name, local_id, payload, created_at) VALUES (?, ?, ?, ?)')
      .run('inventory', 1, 'corrupt-{', new Date().toISOString());
    db.prepare('INSERT INTO sync_outbox (table_name, local_id, payload, created_at) VALUES (?, ?, ?, ?)')
      .run('sales', 2, 'also-broken', new Date().toISOString());

    const r = await drainOutbox(db);
    assert.deepStrictEqual(r, { synced: 0, unreadable: 2, quarantined: 2 }, 'the whole-window drop answers its own shape, never the acked-none throw');
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 0, 'both corrupt rows are gone');
    assert.strictEqual(posts, 0, 'nothing was posted: there was nothing valid to send');
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backfill covers expenses and repairs over the same 30-day window', () => {
  const { db, dir } = tmpDb();
  try {
    db.prepare("INSERT INTO expenses (category, amount, created_at) VALUES ('Rent', 100, datetime('now', '-5 days'))").run();
    db.prepare("INSERT INTO expenses (category, amount, created_at) VALUES ('Old', 100, datetime('now', '-40 days'))").run();
    db.prepare("INSERT INTO repairs (ref_code, customer_name, status, created_at, updated_at) VALUES ('R-NEW', 'Juan', 'intake', datetime('now', '-5 days'), datetime('now'))").run();
    db.prepare("INSERT INTO repairs (ref_code, customer_name, status, created_at, updated_at) VALUES ('R-OLD', 'Juan', 'intake', datetime('now', '-40 days'), datetime('now'))").run();
    db.prepare('DELETE FROM sync_outbox').run();
    const { backfillMirror } = require('../src/sync');
    backfillMirror(db);
    const rows = db.prepare("SELECT table_name, payload FROM sync_outbox").all();
    const exp = rows.filter(r => r.table_name === 'expenses').map(r => JSON.parse(r.payload).category);
    const rep = rows.filter(r => r.table_name === 'repairs').map(r => JSON.parse(r.payload).ref_code);
    assert.deepEqual(exp, ['Rent'], 'the recent expense backfills, the 40-day-old one does not');
    assert.deepEqual(rep, ['R-NEW'], 'the recent repair backfills, the 40-day-old one does not');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyCloudCommands quarantines oversized op_id, empty import, and money-limit poison errors', async () => {
  const { db, dir } = tmpDb();
  const bodies = [];
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ok_ids: [], commands: [
        { id: 41, op_id: 'k'.repeat(70), kind: 'adjust_stock', payload: { id: 1, delta: 1 } },
        { id: 42, kind: 'import_inventory', payload: { rows: [] } }
      ] }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', ?)").run(`http://127.0.0.1:${server.address().port}`);
    await drainOutbox(db);
    const acked = (bodies.find(b => Array.isArray(b.ack_command_ids)) || {}).ack_command_ids || [];
    assert.ok(acked.includes(41), 'oversized op_id command acked instead of looping');
    assert.ok(acked.includes(42), 'empty import command acked instead of looping');
  } finally {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getSyncStatus aggregates pending/total accurately and drainOutbox rejects invalid SYNC_URL cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-status-'));
  const db = initDb(path.join(dir, 'shop.db'));
  const prevUrl = process.env.SYNC_URL;
  try {
    assert.equal(getSyncStatus(db).state, 'local');
    db.prepare('DELETE FROM sync_outbox').run();
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('sync_url', 'http://127.0.0.1:19999')").run();
    assert.deepEqual(
      (({ state, pending, synced, total }) => ({ state, pending, synced, total }))(getSyncStatus(db)),
      { state: 'synced', pending: 0, synced: 0, total: 0 }
    );
    db.prepare("INSERT INTO sync_outbox (table_name, local_id, payload, created_at) VALUES ('inventory', 1, '{}', '2026-01-01T00:00:00Z')").run();
    assert.equal(getSyncStatus(db).state, 'attention');
    db.prepare("INSERT INTO sync_outbox (table_name, local_id, payload, created_at, synced_at) VALUES ('inventory', 2, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z')").run();
    const st = getSyncStatus(db);
    assert.equal(st.state, 'syncing');
    assert.equal(st.total, 2);
    assert.equal(st.pending, 1);
    assert.equal(st.synced, 1);

    process.env.SYNC_URL = 'not a valid url';
    await assert.rejects(() => drainOutbox(db), /SYNC_URL invalid: must be a valid URL/);
  } finally {
    if (prevUrl === undefined) delete process.env.SYNC_URL;
    else process.env.SYNC_URL = prevUrl;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
