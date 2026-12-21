// Mirror the workstation backup folder to a second disk or a network share.
// Automatic backups land beside the database, so they survive a bad day but
// not a dead disk. Windows-only by design (robocopy). Schedule it daily:
//   schtasks /Create /SC DAILY /TN TechPartsMirror ^
//     /TR "node C:\\TechParts\\scripts\\mirror-backups.js" /ST 21:00
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { getBaseDir } = require('../src/db');

// The installed exe routes its data to C:\ProgramData\TechPartsPOS (or
// %LOCALAPPDATA%\TechPartsPOS on legacy/portable installs) while this script
// (running under node) would otherwise resolve the project folder, so on an exe
// install it mirrored stale files while live backups sat in ProgramData or
// LOCALAPPDATA. Prefer ProgramData first, then LOCALAPPDATA whenever their live
// database exists; POS_BACKUP_DIR still wins for explicit setups.
const programDataHome = path.join(process.env.ProgramData || process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'TechPartsPOS');
const exeHome = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'TechPartsPOS') : '';
const src = process.env.POS_BACKUP_DIR
  || (fs.existsSync(path.join(programDataHome, 'data', 'shop.db'))
    ? path.join(programDataHome, 'backups')
    : (exeHome && fs.existsSync(path.join(exeHome, 'data', 'shop.db'))
      ? path.join(exeHome, 'backups')
      : path.join(getBaseDir(), 'backups')));
const dest = process.env.POS_BACKUP_MIRROR;
// A zip-extract install (the README's own instruction) keeps its data beside
// the exe, so the repo-resolution above can land on the CHECKOUT's backups and
// mirror unrelated snapshots while printing PASS. The off-machine copy the
// operator trusts is the data-loss path, so a source without a recent snapshot
// fails loudly instead of reporting success.
const MAX_AGE_HOURS = Number(process.env.POS_BACKUP_MAX_AGE_HOURS) > 0
  ? Number(process.env.POS_BACKUP_MAX_AGE_HOURS)
  : 30;

function newestSnapshotMs(dir) {
  let newest = 0;
  for (const f of fs.readdirSync(dir)) {
    // Both snapshot families: automatic daily shop-YYYY-MM-DD.db (hyphen) and
    // manual shop_backup_*.db. The old underscore-only shape ignored every
    // automatic snapshot, so a healthy install failed its own freshness gate.
    if (!/^shop.*\.db$/.test(f)) continue;
    const m = fs.statSync(path.join(dir, f)).mtimeMs;
    if (m > newest) newest = m;
  }
  return newest;
}

function mirrorSnapshotsFs(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const f of fs.readdirSync(srcDir)) {
    if (!/^(shop-.*|shop_backup_.*)\.db$/.test(f)) continue;
    const from = path.join(srcDir, f);
    const to = path.join(destDir, f);
    const st = fs.statSync(from);
    if (!st.isFile()) continue;
    if (fs.existsSync(to)) {
      const dst = fs.statSync(to);
      if (dst.size === st.size && Math.abs(dst.mtimeMs - st.mtimeMs) < 1000) continue;
    }
    const tmp = `${to}.tmp-${process.pid}`;
    try {
      fs.copyFileSync(from, tmp);
      fs.utimesSync(tmp, st.atime, st.mtime);
      fs.renameSync(tmp, to);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
      throw err;
    }
  }
}

const newest = fs.existsSync(src) ? newestSnapshotMs(src) : 0;
if (!dest) {
  console.error('FAIL set POS_BACKUP_MIRROR to a folder on a second disk or share, e.g. \\\\nas\\pos-backups');
  process.exitCode = 2;
} else if (!fs.existsSync(src)) {
  console.error(`FAIL backup folder not found: ${src}. Point POS_BACKUP_DIR at the live install's backups folder.`);
  process.exitCode = 2;
} else if (!(newest > Date.now() - MAX_AGE_HOURS * 3600000)) {
  console.error(`FAIL ${src} holds no snapshot newer than ${MAX_AGE_HOURS}h (newest: ${newest ? new Date(newest).toISOString() : 'none'}). `
    + 'Either this is not the live install (set POS_BACKUP_DIR to its backups folder) or automatic snapshots have not been running (check Settings > Data and pos-server.log).');
  process.exitCode = 2;
} else if (process.platform === 'win32') {
  // Args array, never a shell string: a path with spaces or quotes must not
  // become a command line.
  const r = spawnSync('robocopy', [src, dest, 'shop-*.db', 'shop_backup_*.db', '/NJH', '/NJS', '/R:2', '/W:5'], { encoding: 'utf8' });
  if (r.error) {
    console.error(`FAIL robocopy could not run: ${r.error.message}`);
    process.exitCode = 1;
  } else if (r.status > 7) {
    // robocopy reports success as 0-7, not 0.
    console.error(`FAIL robocopy exited with ${r.status}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS mirrored ${src} to ${dest}`);
  }
} else {
  try {
    mirrorSnapshotsFs(src, dest);
    console.log(`PASS mirrored ${src} to ${dest}`);
  } catch (err) {
    console.error(`FAIL backup mirror failed: ${err.message}`);
    process.exitCode = 1;
  }
}
