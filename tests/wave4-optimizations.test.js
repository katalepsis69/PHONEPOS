const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { runBackupTick } = require('../src/server');

const ROOT = path.join(__dirname, '..');

test('pos.js: monotonic repair refs, held ticket estimate, safe error JSON, and reused profileCount', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'views', 'pos.js'), 'utf8');
  const start = src.indexOf('let lastRepairRefMs = 0;');
  const end = src.indexOf('export function printClaimStub(');
  assert.ok(start > 0 && end > start);
  const sandbox = { Date: Object.assign(function (v) { return new Date(v); }, { now: () => 1700000000000 }) };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end).replace('export ', ''), sandbox);
  const r1 = sandbox.newRepairRef();
  const r2 = sandbox.newRepairRef();
  assert.notEqual(r1, r2, 'consecutive refs minted in the same ms must be unique');

  assert.match(src, /estimate: cartTotals\(\)\.total,/);
  assert.match(src, /const err = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/);
  assert.doesNotMatch(src, /const modeCount =/);
  assert.doesNotMatch(src, /Only one job can be held at a time —/);
});

test('search.js: guards missing caches and drops em dashes', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'search.js'), 'utf8');
  assert.match(src, /S\.allCustomersCache \|\| \[\]/);
  assert.match(src, /S\.posCatalog \|\| S\.inventoryItems \|\| \[\]/);
  assert.doesNotMatch(src, /—/);
});

test('receipts.js: printSlip aborts hung print calls and clears em dash in reprint toast', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'receipts.js'), 'utf8');
  assert.match(src, /const postPrint = async \(\) =>/);
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /clearTimeout\(t\)/);
  assert.match(src, /No receipt yet\. Complete a sale first\./);
});

test('server.js: runBackupTick skips cleanly when DB handle is closed', () => {
  let called = 0;
  runBackupTick(() => { called++; return { isOpen: false }; }, 'does-not-exist.db');
  assert.equal(called, 1);
  const src = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(src, /clearBackupTimers/);
});

test('scripts: build-artifacts, build-common, deploy-cloud, mirror-backups, and set-pin hardening', () => {
  const buildArtifacts = fs.readFileSync(path.join(ROOT, 'scripts', 'build-artifacts.js'), 'utf8');
  assert.match(buildArtifacts, /path\.join\(DIST_DIR, '\.stage-'\)/);
  assert.match(buildArtifacts, /function moveFile\(/);
  assert.match(buildArtifacts, /err\.code !== 'EXDEV'/);

  const buildCommon = fs.readFileSync(path.join(ROOT, 'scripts', 'build-common.js'), 'utf8');
  assert.match(buildCommon, /finally \{\s*if \(fd !== null\)/);

  const deployCloud = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy-cloud.js'), 'utf8');
  assert.match(deployCloud, /\.hostname\.replace\(\/\^\\\[|\\\]\$\/g, ''\)/);

  const mirror = fs.readFileSync(path.join(ROOT, 'scripts', 'mirror-backups.js'), 'utf8');
  assert.match(mirror, /function mirrorSnapshotsFs\(/);
  assert.match(mirror, /process\.env\.LOCALAPPDATA \? path\.join/);
  assert.equal((mirror.match(/newestSnapshotMs\(src\)/g) || []).length, 1);

  const setPin = fs.readFileSync(path.join(ROOT, 'scripts', 'set-pin.js'), 'utf8');
  assert.match(setPin, /PRAGMA busy_timeout = 5000;/);
  assert.doesNotMatch(setPin, /—/);
});

test('wave 5: theme click short-circuit, backup error parsing, server Content-Length, and cross-OS release paths', () => {
  const themeSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'theme.js'), 'utf8');
  assert.match(themeSrc, /const APPEARANCE_ACTIONS = new Set\(/);
  assert.ok(themeSrc.indexOf('if (!APPEARANCE_ACTIONS.has(act)) return;') < themeSrc.indexOf('const app = readAppearance();'));

  const backofficeSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'views', 'backoffice.js'), 'utf8');
  const dlBlock = backofficeSrc.slice(backofficeSrc.indexOf('export async function downloadBackup()'), backofficeSrc.indexOf('function ensureUninstallResetModal()'));
  assert.match(dlBlock, /res\.json\(\)\.catch\(\(\) => \(\{\}\)\)/);
  assert.match(dlBlock, /loadDataDiagnostics\(\)/);

  const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(serverSrc, /Invalid Content-Length/);
  assert.match(serverSrc, /try \{\s*if \(fs\.statSync\(fp\)\.mtimeMs < cutoff\) fs\.unlinkSync\(fp\);\s*\} catch \(_\) \{\}/);

  const relSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'release-customer.js'), 'utf8');
  assert.match(relSrc, /path\.join\(releaseRoot, '\.stage-customer-'\)/);
  assert.doesNotMatch(relSrc, /os\.tmpdir\(\)/);

  const pubSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'publish-local.js'), 'utf8');
  assert.match(pubSrc, /\['release', 'customer\.previous'\]/);
  assert.match(pubSrc, /path\.join\(ROOT_DIR, \.\.\.rel\)/);
});
