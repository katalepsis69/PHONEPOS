const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, buildUninstallScript } = require('../src/server');
const { createStaff, updateManagerPin } = require('../src/auth');
const { importInventory } = require('../src/inventory');
const { createSale } = require('../src/sales');
const { dbTest, seedSentinelPrinter } = require('./helper');

test('POST /api/system/uninstall enforces manager-only role and password verification', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-uninst-'));
  const dbPath = path.join(dir, 'shop.db');
  const backupDir = path.join(dir, 'backups');
  let capturedScript = '';
  const { server, db } = createServer({
    dbPath,
    backupDir,
    allowUnpackagedUninstall: true,
    onUninstallTest: (script) => {
      capturedScript = script;
      return { testHandled: true };
    }
  });
  seedSentinelPrinter(db);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    updateManagerPin(db, '1234', '5678');
    createStaff(db, 'Cashier1', '9999');

    // Unauthenticated rejected
    let r = await fetch(`${base}/api/system/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '5678', confirm: true })
    });
    assert.strictEqual(r.status, 401);

    // Staff login rejected even with a manager PIN in body
    const staffLogin = await (await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staffName: 'Cashier1', pin: '9999' })
    })).json();
    r = await fetch(`${base}/api/system/uninstall`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${staffLogin.token}`
      },
      body: JSON.stringify({ pin: '5678', confirm: true })
    });
    assert.strictEqual(r.status, 403);

    // Manager login
    const mgrLogin = await (await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '5678' })
    })).json();
    const mgrHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${mgrLogin.token}`,
      'X-Elevation': mgrLogin.elevationToken
    };

    // Missing confirm rejected
    r = await fetch(`${base}/api/system/uninstall`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ pin: '5678' })
    });
    assert.strictEqual(r.status, 400);

    // Missing PIN rejected
    r = await fetch(`${base}/api/system/uninstall`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ confirm: true })
    });
    assert.strictEqual(r.status, 400);

    // Wrong PIN rejected and audited
    r = await fetch(`${base}/api/system/uninstall`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ pin: '1111', confirm: true })
    });
    assert.strictEqual(r.status, 403);
    const failAudit = db.prepare("SELECT * FROM audit_log WHERE category = 'security' AND action = 'uninstall_failed'").get();
    assert.ok(failAudit);

    // Valid manager PIN saves verified safety backup and produces uninstall script
    r = await fetch(`${base}/api/system/uninstall`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ pin: '5678', confirm: true })
    });
    assert.strictEqual(r.status, 200);
    const data = await r.json();
    assert.strictEqual(data.success, true);
    assert.ok(data.backup_path && fs.existsSync(data.backup_path), 'pre-uninstall backup file must exist before uninstall');
    assert.ok(fs.statSync(data.backup_path).size > 0, 'pre-uninstall backup file must be non-empty');
    assert.ok(capturedScript.includes('TechPartsPOS-Server'));
    const okAudit = db.prepare("SELECT * FROM audit_log WHERE category = 'system' AND action = 'uninstall'").get();
    assert.ok(okAudit);
  } finally {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/system/uninstall aborts without invoking uninstall script if pre-uninstall backup fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-uninst-fail-'));
  const dbPath = path.join(dir, 'shop.db');
  const blockedBackupPath = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blockedBackupPath, 'blocker');
  let invoked = false;
  const { server, db } = createServer({
    dbPath,
    backupDir: path.join(dir, 'backups'),
    uninstallBackupDir: blockedBackupPath,
    allowUnpackagedUninstall: true,
    onUninstallTest: () => {
      invoked = true;
      return { testHandled: true };
    }
  });
  seedSentinelPrinter(db);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    updateManagerPin(db, '1234', '5678');
    const login = await (await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '5678' })
    })).json();
    const r = await fetch(`http://127.0.0.1:${port}/api/system/uninstall`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${login.token}`,
        'X-Elevation': login.elevationToken
      },
      body: JSON.stringify({ pin: '5678', confirm: true })
    });
    assert.strictEqual(r.status, 500);
    assert.strictEqual(invoked, false, 'uninstall script must never run when pre-uninstall backup fails');
  } finally {
    await new Promise(resolve => server.close(resolve));
    try { db.close(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildUninstallScript handles installed service mode and portable mode safely', () => {
  const serviceScript = buildUninstallScript({
    pid: 4321,
    execPath: 'C:\\Program Files\\TechPartsPOS\\TechPartsPOS.exe',
    baseDir: 'C:\\ProgramData\\TechPartsPOS',
    dbDir: 'C:\\ProgramData\\TechPartsPOS\\data',
    backupDir: 'C:\\ProgramData\\TechPartsPOS\\backups',
    logFile: 'C:\\ProgramData\\TechPartsPOS\\pos-server.log',
    crashFile: 'C:\\ProgramData\\TechPartsPOS\\pos-crash.log',
    localAppDir: 'C:\\Users\\Cashier\\AppData\\Local\\TechPartsPOS',
    serviceMode: true,
    hasInnoUnins: true
  });
  assert.match(serviceScript, /schtasks \/Delete \/TN "TechPartsPOS-Server" \/F/);
  assert.match(serviceScript, /unins000\.exe" \/VERYSILENT \/NORESTART \/SUPPRESSMSGBOXES/);
  assert.match(serviceScript, /takeown \/F "C:\\ProgramData\\TechPartsPOS" \/A \/R \/D Y/);
  assert.match(serviceScript, /icacls "C:\\ProgramData\\TechPartsPOS" \/grant "\*S-1-5-32-544:\(OI\)\(CI\)F" \/T \/C/);
  assert.match(serviceScript, /rmdir \/s \/q "C:\\ProgramData\\TechPartsPOS"/);
  assert.match(serviceScript, /del \/f \/q "C:\\Program Files\\TechPartsPOS\\TechPartsPOS\.exe\.old"/);
  assert.match(serviceScript, /rmdir \/s \/q "C:\\Program Files\\TechPartsPOS"/);
  assert.match(serviceScript, /AppData\\Local\\TechPartsPOS/);

  const portableScript = buildUninstallScript({
    pid: 9876,
    execPath: 'C:\\Users\\Owner\\Desktop\\TechPartsPOS.exe',
    baseDir: 'C:\\Users\\Owner\\Desktop',
    dbDir: 'C:\\Users\\Owner\\Desktop\\data',
    backupDir: 'C:\\Users\\Owner\\Desktop\\backups',
    logFile: 'C:\\Users\\Owner\\Desktop\\pos-server.log',
    crashFile: 'C:\\Users\\Owner\\Desktop\\pos-crash.log',
    localAppDir: 'C:\\Users\\Owner\\AppData\\Local\\TechPartsPOS',
    serviceMode: false,
    hasInnoUnins: false
  });
  assert.doesNotMatch(portableScript, /rmdir \/s \/q "C:\\Users\\Owner\\Desktop"/i, 'must never delete parent Desktop folder');
  assert.match(portableScript, /rmdir \/s \/q "C:\\Users\\Owner\\Desktop\\data"/);
  assert.match(portableScript, /rmdir \/s \/q "C:\\Users\\Owner\\Desktop\\backups"/);
  assert.match(portableScript, /del \/f \/q "C:\\Users\\Owner\\Desktop\\TechPartsPOS\.exe"/);
  assert.match(portableScript, /del \/f \/q "C:\\Users\\Owner\\Desktop\\TechPartsPOS\.exe\.old"/);
});

test('Settings > Data uninstall/reset card is manager-only in UI markup and offers reset as 2nd choice', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const bo = fs.readFileSync(path.join(__dirname, '../public/js/views/backoffice.js'), 'utf8');
  assert.match(html, /id="settings-uninstall-card"\s+data-manager-only/);
  assert.match(html, /data-action="uninstall-everything"/);
  assert.match(bo, /export async function uninstallEverything\(\)/);
  assert.match(bo, /name="uninstall-reset-choice" value="uninstall" checked/);
  assert.match(bo, /name="uninstall-reset-choice" value="reset"/);
  assert.match(bo, /if \(isStaff\(\)\) return;/);
});

test('POST /api/system/reset-everything enforces manager password, wipes shop data & backups, and keeps license', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-reset-'));
  const dbPath = path.join(dir, 'shop.db');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, 'shop-2026-12-07.db'), 'dummy');

  const { server, db, getDb } = createServer({ dbPath, backupDir });
  seedSentinelPrinter(db);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    updateManagerPin(db, '1234', '5678');
    createStaff(db, 'Cashier1', '9999');
    const futureTs = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('license_key', 'TEST-LICENSE-KEY')").run();
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('license_seen_ts', ?)").run(futureTs);
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('trial_max_seen_ts', ?)").run(futureTs);
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_id', 'TP-WIN-TEST-1234')").run();
    db.prepare("INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_guid', '11111111-2222-3333-4444-555555555555')").run();
    const { createInventoryItem } = require('../src/inventory');
    createInventoryItem(db, { brand: 'Apple', model_name: 'iPhone 13', part_type: 'LCD', price_retail: 3000, stock_quantity: 5 });

    // Staff rejected
    const staffLogin = await (await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staffName: 'Cashier1', pin: '9999' })
    })).json();
    let r = await fetch(`${base}/api/system/reset-everything`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffLogin.token}` },
      body: JSON.stringify({ pin: '5678', confirm: true })
    });
    assert.strictEqual(r.status, 403);

    const mgrLogin = await (await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '5678' })
    })).json();
    const mgrHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${mgrLogin.token}`,
      'X-Elevation': mgrLogin.elevationToken
    };

    // Wrong PIN rejected
    r = await fetch(`${base}/api/system/reset-everything`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ pin: '0000', confirm: true })
    });
    assert.strictEqual(r.status, 403);

    // Valid manager PIN resets everything cleanly
    r = await fetch(`${base}/api/system/reset-everything`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ pin: '5678', confirm: true })
    });
    assert.strictEqual(r.status, 200);
    const data = await r.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.backups_cleared, 1);

    const freshDb = getDb();
    assert.strictEqual(freshDb.prepare('SELECT COUNT(*) AS c FROM inventory').get().c, 0);
    assert.strictEqual(freshDb.prepare('SELECT COUNT(*) AS c FROM staff').get().c, 0);
    assert.strictEqual(freshDb.prepare("SELECT value FROM shop_settings WHERE key = 'license_key'").get().value, 'TEST-LICENSE-KEY');
    assert.strictEqual(freshDb.prepare("SELECT value FROM shop_settings WHERE key = 'license_seen_ts'").get().value, futureTs);
    assert.strictEqual(freshDb.prepare("SELECT value FROM shop_settings WHERE key = 'trial_max_seen_ts'").get().value, futureTs);
    assert.strictEqual(freshDb.prepare("SELECT value FROM shop_settings WHERE key = 'workstation_machine_id'").get().value, 'TP-WIN-TEST-1234');
    assert.strictEqual(freshDb.prepare("SELECT value FROM shop_settings WHERE key = 'workstation_machine_guid'").get().value, '11111111-2222-3333-4444-555555555555');
    assert.strictEqual(fs.existsSync(path.join(backupDir, 'shop-2026-12-07.db')), false);
    const okAudit = freshDb.prepare("SELECT * FROM audit_log WHERE category = 'system' AND action = 'reset_everything'").get();
    assert.ok(okAudit);
  } finally {
    await new Promise(resolve => server.close(resolve));
    try { getDb().close(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

dbTest('3-column simple import template round-trips create, restock update, and sold-item delete', (db) => {
  const res1 = importInventory(db, [
    { 'Device / Model': 'iph 12 mini lcd', 'Retail Price': '2800', 'Stock Count': '1' }
  ]);
  assert.strictEqual(res1.created, 1);
  assert.strictEqual(res1.updated, 0);

  // Re-importing the same 3-column sheet updates instead of creating a duplicate.
  const res2 = importInventory(db, [
    { 'Device / Model': 'iph 12 mini lcd', 'Retail Price': '2900', 'Stock Count': '2' }
  ]);
  assert.strictEqual(res2.created, 0);
  assert.strictEqual(res2.updated, 1);

  const item = db.prepare("SELECT * FROM inventory WHERE model_name = 'iph 12 mini lcd'").get();
  assert.strictEqual(item.price_retail, 2900);
  assert.strictEqual(item.stock_quantity, 3);

  createSale(db, { payment_method: 'cash', items: [{ inventory_id: item.id, quantity: 1, unit_price: 2900 }], amount_paid: 2900 });
  const { deleteInventoryItem, listInventory } = require('../src/inventory');
  assert.strictEqual(listInventory(db)[0].sold_count, 1);
  assert.strictEqual(deleteInventoryItem(db, item.id), true);
});

test('getPreUninstallBackupDir falls back to Windows Public Desktop when PUBLIC env is unset', () => {
  const { getPreUninstallBackupDir } = require('../src/server');
  const resolved = getPreUninstallBackupDir(
    { ignoreTestEnv: true },
    'C:\\ProgramData\\TechPartsPOS\\data\\shop.db',
    { SystemDrive: process.env.SystemDrive || 'C:' }
  );
  if (process.platform === 'win32' && fs.existsSync(path.join(process.env.SystemDrive || 'C:', 'Users', 'Public', 'Desktop'))) {
    assert.match(resolved, /Users[\\/]Public[\\/]Desktop[\\/]TechPartsPOS-Backup$/i);
  } else {
    assert.match(resolved, /TechPartsPOS-Backup$/);
  }
});
