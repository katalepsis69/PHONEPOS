// phone-repair-pos/src/license.js
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Ed25519 vendor PUBLIC key (SPKI DER, base64). Safe to ship: it can only verify,
// never sign. The matching PRIVATE key stays on the vendor's machine and is the
// only thing that can mint keys -- never commit it, never bundle it.
// Rotate with: node scripts/generate-license.js --init
const VENDOR_PUBLIC_KEY_B64 = 'MCowBQYDK2VwAyEA/T/4JtvgWuWDcJJXHtXylSQSwiEtEbOlLtCi0zf9zjc=';

// Transition key: the public key this app shipped before the 2026-10-14
// rotation. Every seat activated against it must keep validating after the
// update, or the rotation itself 402-locks customers. Verification tries the
// current key first and falls back to this one; it can only verify, never sign.
// Drop it once no seat minted before the rotation is left in the field.
const VENDOR_PUBLIC_KEY_PREVIOUS_B64 = 'MCowBQYDK2VwAyEABLKie0DXZHrIofXh5EU5L+DLbe96wu51O9vcO7pP1Bg=';

const PUBLIC_KEY_CACHE = new Map();
function publicKey(b64 = VENDOR_PUBLIC_KEY_B64) {
  let k = PUBLIC_KEY_CACHE.get(b64);
  if (!k) {
    k = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    PUBLIC_KEY_CACHE.set(b64, k);
  }
  return k;
}

const LICENSE_STMT_CACHE = new WeakMap();
function prep(db, sql) {
  let m = LICENSE_STMT_CACHE.get(db);
  if (!m) { m = new Map(); LICENSE_STMT_CACHE.set(db, m); }
  let stmt = m.get(sql);
  if (!stmt) { stmt = db.prepare(sql); m.set(sql, stmt); }
  return stmt;
}

const DB_BIRTH_CACHE = new WeakMap();
function getDbBirthtimeMs(db) {
  const dbFile = db?.shopDbPath || null;
  if (!dbFile) return null;
  if (DB_BIRTH_CACHE.has(db)) return DB_BIRTH_CACHE.get(db);
  let birth = null;
  try { birth = fs.statSync(dbFile).birthtimeMs; } catch (_) {}
  if (Number.isFinite(birth)) DB_BIRTH_CACHE.set(db, birth);
  return birth;
}

function vendorVerifyKeyB64s() {
  const keys = [VENDOR_PUBLIC_KEY_B64];
  if (VENDOR_PUBLIC_KEY_PREVIOUS_B64 && VENDOR_PUBLIC_KEY_PREVIOUS_B64 !== VENDOR_PUBLIC_KEY_B64) {
    keys.push(VENDOR_PUBLIC_KEY_PREVIOUS_B64);
  }
  return keys;
}

// Constant for the process lifetime; os.cpus()+sha256 per call was ~150us of
// every API request via the license gate.
// The hostname is deliberately NOT part of the binding: it was, and renaming a
// PC silently invalidated a paid seat with no recovery besides a vendor
// re-mint. Keys minted before this change carry the hostname-bound ID, so
// verification still accepts that legacy shape (getLegacyMachineId).
function computeMachineId({ includeHostname }) {
  const platform = os.platform();
  const arch = os.arch();
  const cpus = os.cpus();
  const cpuModel = cpus.length > 0 ? cpus[0].model : 'unknown';
  const raw = includeHostname
    ? `${platform}|${os.hostname()}|${arch}|${cpuModel}`
    : `${platform}|${arch}|${cpuModel}`;
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const short = hash.substring(0, 8).toUpperCase();
  return `TP-${platform.substring(0, 3).toUpperCase()}-${short.substring(0, 4)}-${short.substring(4, 8)}`;
}

let cachedMachineId;
let cachedLegacyMachineId;
function getMachineId() {
  if (!cachedMachineId) cachedMachineId = computeMachineId({ includeHostname: false });
  return cachedMachineId;
}
function getLegacyMachineId() {
  if (!cachedLegacyMachineId) cachedLegacyMachineId = computeMachineId({ includeHostname: true });
  return cachedLegacyMachineId;
}
// Both IDs are accepted for a stored key; minting always uses getMachineId().
// The persisted workstation_machine_id row is only honored when it belongs to
// THIS machine: a cloned shop.db carrying license_key + workstation_machine_id
// used to verify on any other PC (11-15 audit #24). The Windows MachineGuid,
// stored beside the ID when it is persisted, is the anchor a settings-row edit
// cannot reuse on foreign hardware.
let cachedMachineGuid;
let machineGuidTried = false;
function getWindowsMachineGuid() {
  if (machineGuidTried) return cachedMachineGuid;
  machineGuidTried = true;
  cachedMachineGuid = null;
  if (os.platform() !== 'win32') return cachedMachineGuid;
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-f-]+)/i);
    if (m) cachedMachineGuid = m[1].toLowerCase();
  } catch (_) {}
  return cachedMachineGuid;
}

function getMachineIds(db = null) {
  const ids = new Set([getMachineId(), getLegacyMachineId()]);
  if (db) {
    try {
      const row = prep(db, "SELECT value FROM shop_settings WHERE key = 'workstation_machine_id'").get();
      if (row && row.value) {
        const guid = getWindowsMachineGuid();
        const guidRow = prep(db, "SELECT value FROM shop_settings WHERE key = 'workstation_machine_guid'").get();
        if (!guid) {
          // Off Windows (dev/test) or the registry read failed: no anchor available.
          ids.add(row.value);
        } else if (guidRow && guidRow.value) {
          if (guidRow.value.toLowerCase() === guid) ids.add(row.value);
        } else if (ids.has(row.value)) {
          // Legacy seat without the anchor: the persisted ID is one this machine
          // computes anyway. Backfill the anchor so the next clone is refused.
          ids.add(row.value);
          try {
            prep(db, "INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_guid', ?)").run(guid);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }
  return Array.from(ids);
}

function getActiveMachineId(db = null) {
  if (!db) return getMachineId();
  try {
    const row = prep(db, "SELECT value FROM shop_settings WHERE key = 'workstation_machine_id'").get();
    if (row && row.value) return row.value;

    const licRow = prep(db, "SELECT value FROM shop_settings WHERE key = 'license_key'").get();
    if (licRow && licRow.value) {
      const match = matchVendorKey(licRow.value, licenseNow(db), db);
      if (match && match.result && match.result.valid && match.machineId) {
        prep(db, "INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_id', ?)").run(match.machineId);
        persistMachineGuid(db);
        return match.machineId;
      }
    }

    const currentId = getMachineId();
    prep(db, "INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_id', ?)").run(currentId);
    persistMachineGuid(db);
    return currentId;
  } catch (_) {
    return getMachineId();
  }
}

function persistMachineGuid(db) {
  const guid = getWindowsMachineGuid();
  if (!guid) return;
  try {
    prep(db, "INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_guid', ?)").run(guid);
  } catch (_) {}
}

function extractLicenseKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  // 1. Wrapped across lines by email/notepad with spaces or newlines inside base64url
  const compact = s.replace(/\s+/g, '');
  if (/^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{40,}$/.test(compact)) return compact;
  // 2. Embedded inside surrounding chat copy (e.g. Messenger/Viber paste; base64 JSON starts with "ey")
  const chatMatch = s.match(/(ey[A-Za-z0-9_-]{14,}\.[A-Za-z0-9_-]{40,})/) || s.match(/([A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{40,})/);
  if (chatMatch) return chatMatch[1];
  return s;
}

function verifyLicenseKey(licenseKey, currentMachineId, verifyKey = publicKey(), nowMs = Date.now()) {
  try {
    const cleaned = extractLicenseKey(licenseKey);
    const [payloadB64, signature] = String(cleaned).split('.');
    if (!payloadB64 || !signature) return { valid: false, error: 'Malformed key' };

    const signatureOk = crypto.verify(null, Buffer.from(payloadB64), verifyKey, Buffer.from(signature, 'base64url'));
    if (!signatureOk) return { valid: false, error: 'Invalid signature' };

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());

    if (currentMachineId && payload.machine_id !== currentMachineId) {
      return { valid: false, error: 'Machine ID mismatch', ...payload };
    }

    let is_expired = false;
    let days_left = -1;
    // Any plan that carries an expiry date gets checked — monthly/yearly keys
    // must lapse exactly like legacy 'subscription' keys do.
    // expires_at is date-only (YYYY-MM-DD), and the generator has only ever
    // minted that shape. new Date('YYYY-MM-DD') parses as UTC midnight, so a
    // Date-vs-local-now compare skews the deadline ±14h by timezone; comparing
    // local calendar dates as strings matches the app's day convention
    // (listSales, dashboard) with no zone guessing.
    if (payload.expires_at) {
      const localNow = new Date(nowMs);
      const todayLocal = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, '0')}-${String(localNow.getDate()).padStart(2, '0')}`;
      const expiryDay = String(payload.expires_at).slice(0, 10);
      is_expired = todayLocal > expiryDay;
      // Both parsed as UTC midnights -> exact integer day distance.
      days_left = Math.max(0, Math.round(
        (Date.parse(`${expiryDay}T00:00:00Z`) - Date.parse(`${todayLocal}T00:00:00Z`)) / 86400000
      ));
    } else {
      days_left = 99999;
    }

    return {
      valid: !is_expired,
      machine_id: payload.machine_id,
      plan_type: payload.plan_type,
      expires_at: payload.expires_at || '',
      customer_name: payload.customer_name || '',
      is_expired,
      days_left
    };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

// Verification against every vendor key and every accepted machine ID, for the
// callers that hold the stored key (status, activation). A correctly signed key
// is returned even when it is expired or machine-mismatched: only a signature
// that matches NO vendor key is "Invalid signature". Returns the winning pair so
// the caller can remember it.
function matchVendorKey(licenseKey, nowMs = Date.now(), db = null) {
  const machineIds = getMachineIds(db);
  let signedButRejected = null;
  for (const b64 of vendorVerifyKeyB64s()) {
    let key;
    try { key = publicKey(b64); } catch (_) { continue; }
    for (const machineId of machineIds) {
      const result = verifyLicenseKey(licenseKey, machineId, key, nowMs);
      if (!result.error) return { result, keyB64: b64, machineId };
      if (result.error !== 'Invalid signature' && !signedButRejected) {
        signedButRejected = { result, keyB64: b64, machineId };
      }
    }
  }
  return signedButRejected || { result: { valid: false, error: 'Invalid signature' }, keyB64: '', machineId: '' };
}

function verifyLicenseKeyWithVendorKeys(licenseKey, nowMs = Date.now()) {
  return matchVendorKey(licenseKey, nowMs).result;
}

const TRIAL_MS = 14 * 24 * 60 * 60 * 1000;
// Legacy salt: kept ONLY to migrate seals minted before the per-install secret
// existed. New seals key on a random per-install secret (11-15 audit #25): the
// old salt ships in source, so anyone could recompute a matching seal over
// edited rows; a bypass now needs DB read access, not just the source.
const TRIAL_SEAL_SALT = 'tp-pos-offline-anti-tamper-v1';

function computeTrialSeal(machineId, firstRunStr, compromisedStr, secret = TRIAL_SEAL_SALT) {
  return crypto.createHmac('sha256', secret)
    .update(`${machineId}|${firstRunStr}|${compromisedStr}`)
    .digest('hex');
}

// Reads and advances the trial clock. Called on every API request: two/three
// tiny SELECTs plus at most one throttled write per hour. Memoize nothing.
function getTrialState(db) {
  const kv = {};
  for (const row of prep(db, "SELECT key, value FROM shop_settings WHERE key IN ('first_run_ts','last_seen_ts','trial_compromised','trial_seal','trial_seal_secret','trial_max_seen_ts')").all()) {
    kv[row.key] = row.value;
  }
  const get = key => kv[key];
  const set = (key, value) => prep(db, 'INSERT OR REPLACE INTO shop_settings (key, value) VALUES (?, ?)').run(key, value);
  const now = Date.now();
  let firstRunStr = get('first_run_ts') || new Date(now).toISOString();
  let firstRun = Date.parse(firstRunStr) || now;
  const lastSeen = Date.parse(get('last_seen_ts')) || firstRun;
  let compromised = get('trial_compromised') === '1';

  const machineId = getActiveMachineId(db);
  const storedSeal = get('trial_seal');
  let sealSecret = get('trial_seal_secret');
  if (!sealSecret) {
    sealSecret = crypto.randomBytes(32).toString('hex');
    set('trial_seal_secret', sealSecret);
  }
  let expectedSeal = computeTrialSeal(machineId, firstRunStr, compromised ? '1' : '0', sealSecret);

  if (!storedSeal) {
    // A deleted seal must not buy a fresh trial: an attacker edits
    // first_run_ts/last_seen_ts to now and this branch reseeds honestly over
    // the edited inputs. Floor first-run at the oldest evidence a DB edit
    // cannot move (the shop.db file's own birth time, first audit row), then
    // reseed over the floored value. ponytail: evidence is advisory, a wiped
    // audit log plus a moved database file is beyond the casual bypass this
    // closes.
    const evidence = [];
    const birth = getDbBirthtimeMs(db);
    if (Number.isFinite(birth)) evidence.push(birth);
    try {
      const row = prep(db, 'SELECT MIN(created_at) AS m FROM audit_log').get();
      const t = row && Date.parse(row.m);
      if (Number.isFinite(t)) evidence.push(t);
    } catch (_) {}
    const earliest = evidence.length ? Math.min(...evidence) : null;
    // A first-run pushed past last-seen is the edit itself: flag it on the
    // stored value before flooring, so the tamper stays on the record.
    if (firstRun > lastSeen + 60 * 1000) {
      compromised = true;
      set('trial_compromised', '1');
    }
    if (earliest && firstRun > earliest + 60 * 1000) {
      firstRun = earliest;
      firstRunStr = new Date(firstRun).toISOString();
      set('first_run_ts', firstRunStr);
    }
    expectedSeal = computeTrialSeal(machineId, firstRunStr, compromised ? '1' : '0', sealSecret);
    set('trial_seal', expectedSeal);
  } else if (storedSeal !== expectedSeal) {
    // One-time migration: a seal minted with the shipped salt re-seals under
    // the per-install secret without flagging an honest seat.
    const legacySeal = computeTrialSeal(machineId, firstRunStr, compromised ? '1' : '0');
    if (storedSeal === legacySeal) {
      set('trial_seal', expectedSeal);
    } else {
      compromised = true;
      set('trial_compromised', '1');
      set('trial_seal', computeTrialSeal(machineId, firstRunStr, '1', sealSecret));
    }
  } else {
    // Seal matches. A determined user with DB write access can still recompute
    // a matching seal over an edited first_run_ts using the stored secret. The
    // db file's birth time is an anchor a settings-row edit cannot move: a
    // first_run newer than the install itself is the edit. Birth time only (not
    // the audit log) so an honest restore (recent file, old first_run) or a
    // fresh trial DB holding old audit rows is not flagged. Residual: copying
    // or moving the db file resets the birth time (accepted, offline).
    const birth = getDbBirthtimeMs(db);
    if (Number.isFinite(birth) && firstRun > birth + 60 * 1000) {
      compromised = true;
      set('trial_compromised', '1');
      firstRun = birth;
      firstRunStr = new Date(firstRun).toISOString();
      set('first_run_ts', firstRunStr);
      set('trial_seal', computeTrialSeal(machineId, firstRunStr, '1', sealSecret));
    }
  }

  // Rollback no longer flags the seat permanently: the max-seen high-water
  // below already stops any back-step from extending the trial, and a CMOS
  // battery failure on a trial PC used to 402-lock the register with no
  // in-app recovery (11-15 audit #36). trial_compromised is reserved for seal
  // mismatches; activation clears the gate.
  if (now > lastSeen + 60 * 60 * 1000) {
    // Advance: throttled write on the read path catches rollback while running.
    set('last_seen_ts', new Date(now).toISOString());
  }

  // Crawl guard: the highest clock ever observed is persisted and expiry is
  // judged against it. A daily 23h59m back-step stops extending anything on
  // the first day. ponytail: a clock set legitimately AHEAD once costs those
  // days back, fail-closed.
  const storedMax = Date.parse(get('trial_max_seen_ts') || '') || 0;
  const maxSeen = Math.max(storedMax, now, lastSeen);
  if (!storedMax || maxSeen > storedMax + 60 * 1000) set('trial_max_seen_ts', new Date(maxSeen).toISOString());

  const trialEnd = firstRun + TRIAL_MS;
  const active = !compromised && maxSeen <= trialEnd;
  const days_left = compromised ? 0 : Math.max(0, Math.ceil((trialEnd - maxSeen) / (24 * 60 * 60 * 1000)));
  return { active, days_left, machineId };
}

// Test seam: node --test loads tests and the server in one process, so a test
// can point the default verify key at a throwaway keypair. Production never calls this.
let verifyKeyOverride;
function setVerifyKeyForTests(key) { verifyKeyOverride = key; }

// One of: 'trial' | 'expired' | 'monthly' | 'yearly' | 'lifetime'.
// Precedence: a verified license outranks the trial; an activated key without
// an expiry is lifetime; time-boxed keys carry their tier in plan_type.
// Legacy 'subscription' keys predate the split, so the tier is derived from
// remaining time — close enough for display, and the generator now mints
// explicit tiers so the fallback only serves old keys.
function classifyLicenseStatus({ activated, plan_type, expires_at, days_left, trial_active }) {
  if (activated) {
    if (plan_type === 'lifetime' || !expires_at) return 'lifetime';
    if (plan_type === 'monthly' || plan_type === 'yearly') return plan_type;
    return Number(days_left) > 180 ? 'yearly' : 'monthly';
  }
  return trial_active ? 'trial' : 'expired';
}

// License expiry gets the same anti-rollback treatment the trial already has: a
// monotonic last-seen stamp, so setting the PC clock back cannot hold a
// monthly/yearly key open indefinitely. Seeded on first read: unseeded, seen
// stayed 0 and both legs below were dead (their windows never match a real
// clock). A rollback past 24h holds the deadline at its highest seen value; a
// forward jump is recorded like any other advance, so the clamp base keeps
// tracking the running clock instead of freezing after a >48h gap.
function licenseNow(db) {
  const get = key => prep(db, 'SELECT value FROM shop_settings WHERE key = ?').get(key)?.value;
  const set = (key, value) => prep(db, 'INSERT OR REPLACE INTO shop_settings (key, value) VALUES (?, ?)').run(key, value);
  const now = Date.now();
  const seen = Date.parse(get('license_seen_ts')) || 0;
  if (!seen) {
    set('license_seen_ts', new Date(now).toISOString());
    return now;
  }
  // ANY rollback holds the highest seen, not just past-24h jumps: a daily
  // 23h59m back-step used to slip under the old threshold and stretch a
  // time-boxed key indefinitely. An honest small correction rides out the
  // difference in wall-clock time; fail-closed is the correct bias here.
  if (now < seen) return seen;
  if (now > seen + 60 * 60 * 1000) {
    // Advance, throttled to one write per hour on the read path.
    set('license_seen_ts', new Date(now).toISOString());
  }
  return now;
}

// Every accepted binding (stable ID first, then the legacy hostname-bound ID)
// against one key: a key minted before the hostname was dropped from the hash
// must still verify on the machine that holds the same hostname.
function verifyWithKey(licenseKey, key, nowMs, db = null) {
  let signedButRejected = null;
  for (const machineId of getMachineIds(db)) {
    const result = verifyLicenseKey(licenseKey, machineId, key, nowMs);
    if (!result.error) return result;
    if (result.error !== 'Invalid signature' && !signedButRejected) signedButRejected = result;
  }
  return signedButRejected || { valid: false, error: 'Invalid signature' };
}

// One crypto.verify per request on the hot license-gate path: the (key, machine
// ID) pair that verified last time is remembered and tried first, and only a
// change re-runs the full search.
let matchedLicenseKey = null; // { licenseKey, keyB64, machineId }
function verifyStoredKey(db, licenseKey) {
  const nowMs = licenseNow(db);
  if (verifyKeyOverride) return verifyWithKey(licenseKey, verifyKeyOverride, nowMs, db);
  const cached = matchedLicenseKey;
  if (cached && cached.licenseKey === licenseKey && getMachineIds(db).includes(cached.machineId)) {
    try {
      const result = verifyLicenseKey(licenseKey, cached.machineId, publicKey(cached.keyB64), nowMs);
      if (!result.error) return result;
    } catch (_) {}
    matchedLicenseKey = null;
  }
  const match = matchVendorKey(licenseKey, nowMs, db);
  if (!match.result.error) {
    matchedLicenseKey = { licenseKey, keyB64: match.keyB64, machineId: match.machineId };
  }
  return match.result;
}

function verifyAndPersistLicense(db, rawKey, verifyKey = null) {
  const cleanedKey = extractLicenseKey(rawKey);
  if (!cleanedKey) return { valid: false, error: 'Invalid license key' };
  const key = verifyKey || verifyKeyOverride || null;
  const result = key
    ? verifyWithKey(cleanedKey, key, licenseNow(db), db)
    : matchVendorKey(cleanedKey, licenseNow(db), db).result;
  if (result && result.valid) {
    prep(db, "INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('license_key', ?)").run(cleanedKey);
    if (result.machine_id) {
      prep(db, "INSERT OR REPLACE INTO shop_settings (key, value) VALUES ('workstation_machine_id', ?)").run(result.machine_id);
      persistMachineGuid(db);
    }
    matchedLicenseKey = null; // the stored key changed; re-match on the next status read
  }
  return { ...result, cleanedKey };
}

function getLicenseStatus(db, verifyKey = null, opts = {}) {
  const trial = getTrialState(db);
  let row = prep(db, "SELECT value FROM shop_settings WHERE key = 'license_key'").get();
  let licenseKey = row?.value || '';
  let activeId = trial.machineId;

  if (!licenseKey && opts.checkDropIn !== false && db && db.shopDbPath) {
    const dir = path.dirname(db.shopDbPath);
    for (const fname of ['license.txt', 'license.key']) {
      const fpath = path.join(dir, fname);
      try {
        if (fs.existsSync(fpath)) {
          const check = verifyAndPersistLicense(db, fs.readFileSync(fpath, 'utf8'), verifyKey);
          if (check.valid) {
            if (check.machine_id) activeId = check.machine_id;
            licenseKey = check.cleanedKey;
            break;
          }
        }
      } catch (_) {}
    }
  }

  const result = licenseKey
    ? (verifyKey
        ? verifyWithKey(licenseKey, verifyKey, licenseNow(db), db)
        : verifyStoredKey(db, licenseKey))
    : { valid: false };

  const reportedMachineId = (result && result.valid && result.machine_id)
    ? result.machine_id
    : activeId;

  const base = {
    machine_id: reportedMachineId,
    legacy_machine_id: getLegacyMachineId(),
    trial_active: trial.active,
    trial_days_left: trial.days_left
  };

  if (!licenseKey) {
    return { ...base, activated: false, plan_type: '', expires_at: '', days_left: 0, customer_name: '', license_required: !trial.active, status: classifyLicenseStatus({ activated: false, trial_active: trial.active }) };
  }

  return {
    ...base,
    activated: result.valid,
    plan_type: result.plan_type || '',
    expires_at: result.expires_at || '',
    days_left: result.days_left || 0,
    customer_name: result.customer_name || '',
    error: result.error || '',
    license_required: !result.valid && !trial.active,
    status: classifyLicenseStatus({
      activated: result.valid,
      plan_type: result.plan_type || '',
      expires_at: result.expires_at || '',
      days_left: result.days_left || 0,
      trial_active: trial.active
    })
  };
}

function activateLicense(db, licenseKey, verifyKey = null) {
  const result = verifyAndPersistLicense(db, licenseKey, verifyKey);
  if (!result.valid) {
    throw new Error(result.error || 'Invalid license key');
  }
  return getLicenseStatus(db, verifyKey);
}

module.exports = {
  getMachineId,
  getActiveMachineId,
  getLegacyMachineId,
  getMachineIds,
  getWindowsMachineGuid,
  extractLicenseKey,
  verifyLicenseKey,
  verifyLicenseKeyWithVendorKeys,
  getLicenseStatus,
  classifyLicenseStatus,
  activateLicense,
  setVerifyKeyForTests,
  publicKey,
  VENDOR_PUBLIC_KEY_B64,
  VENDOR_PUBLIC_KEY_PREVIOUS_B64
};
