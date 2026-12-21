'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { createCustomerRelease } = require('./release-customer');

const ROOT_DIR = path.join(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const RELEASE_DIR = path.join(ROOT_DIR, 'release', 'customer');
const PUBLISH_DIR = path.join(ROOT_DIR, 'publish');

const args = new Set(process.argv.slice(2));
const cleanBuild = args.has('--clean');
const withTests = args.has('--with-tests');
const noInstaller = args.has('--no-installer');

function runNode(argsList, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argsList, {
      cwd: ROOT_DIR,
      env: opts.env || process.env,
      stdio: opts.buffer ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true
    });
    let out = '';
    let err = '';
    if (opts.buffer) {
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
    }
    child.once('error', reject);
    child.once('exit', code => {
      if (opts.buffer) {
        if (out) process.stdout.write(out);
        if (err) process.stderr.write(err);
      }
      if (code === 0) resolve();
      else reject(new Error(`Step failed (${argsList[0]} exit ${code})`));
    });
  });
}

function assertTargetsUnlocked() {
  for (const target of [path.join(DIST_DIR, 'TechPartsPOS.exe'), path.join(RELEASE_DIR, 'TechPartsPOS.exe')]) {
    if (!fs.existsSync(target)) continue;
    try {
      fs.accessSync(target, fs.constants.W_OK);
    } catch {
      throw new Error(`${path.relative(ROOT_DIR, target)} is locked, close TechPartsPOS.exe first`);
    }
  }
}

function stageCustomerOutputs(stagedExe, stagedManifest) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.mkdirSync(PUBLISH_DIR, { recursive: true });

  const distExe = path.join(DIST_DIR, 'TechPartsPOS.exe');
  const distManifest = `${distExe}.manifest.json`;

  fs.rmSync(distExe, { force: true });
  fs.rmSync(distManifest, { force: true });
  fs.renameSync(stagedExe, distExe);
  if (fs.existsSync(stagedManifest)) fs.renameSync(stagedManifest, distManifest);

  createCustomerRelease();
  const relExe = path.join(RELEASE_DIR, 'TechPartsPOS.exe');
  const sha256Hex = crypto.createHash('sha256').update(fs.readFileSync(relExe)).digest('hex');

  const version = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const outName = `TechPartsPOS-${version}-${stamp}.exe`;
  const pubExe = path.join(PUBLISH_DIR, outName);

  fs.copyFileSync(relExe, pubExe);
  fs.writeFileSync(`${pubExe}.sha256.txt`, `${sha256Hex}  ${outName}\n`, 'utf8');
  console.log(`Staged: publish\\${outName} (${(fs.statSync(pubExe).size / 1048576).toFixed(2)} MB)`);
  console.log(`SHA-256: ${sha256Hex}`);

  const old = fs.readdirSync(PUBLISH_DIR)
    .filter(f => /^TechPartsPOS-.*\.exe$/.test(f))
    .map(f => ({ name: f, time: fs.statSync(path.join(PUBLISH_DIR, f)).mtimeMs }))
    .sort((a, b) => b.time - a.time)
    .slice(5);
  for (const x of old) {
    fs.rmSync(path.join(PUBLISH_DIR, x.name), { force: true });
    fs.rmSync(path.join(PUBLISH_DIR, `${x.name}.sha256.txt`), { force: true });
    console.log(`Pruned: ${x.name}`);
  }
}

async function main() {
  const t0 = Date.now();
  assertTargetsUnlocked();
  if (cleanBuild) {
    for (const rel of [['release', 'customer.previous'], ['dist', '.staging-pos'], ['dist', '.staging-license']]) {
      fs.rmSync(path.join(ROOT_DIR, ...rel), { recursive: true, force: true });
    }
  }

  if (withTests) {
    console.log('[1/3] Running test suite...');
    execFileSync(process.execPath, ['--test', 'tests/*.test.js'], { cwd: ROOT_DIR, stdio: 'inherit' });
  } else {
    console.log('[1/3] Fast mode (skipping test suite; pass --with-tests or run publish-release.bat for full QA).');
  }

  console.log('\n[2/3] Building CSS, TechPartsPOS.exe, and changelog...');
  const changelogTask = runNode([path.join(__dirname, 'generate-changelog.js')], { buffer: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(DIST_DIR, '.staging-local-'));
  try {
    const tailwindCli = path.join(ROOT_DIR, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
    execFileSync(process.execPath, [tailwindCli, '-i', 'public/tailwind.css', '-o', 'public/tailwind.build.css', '--minify'], { cwd: ROOT_DIR, stdio: 'inherit' });
    execFileSync(process.execPath, [path.join(__dirname, 'compat-css.js')], { cwd: ROOT_DIR, stdio: 'inherit' });
    execFileSync(process.execPath, [path.join(__dirname, 'build-exe.js')], {
      cwd: ROOT_DIR,
      env: { ...process.env, BUILD_OUTPUT_DIR: stageDir },
      stdio: 'inherit'
    });

    execFileSync(process.execPath, [path.join(__dirname, 'verify-exe.js'), '--pos-only'], {
      cwd: ROOT_DIR,
      env: { ...process.env, BUILD_OUTPUT_DIR: stageDir },
      stdio: 'inherit'
    });
    const stagedExe = path.join(stageDir, 'TechPartsPOS.exe');
    const stagedManifest = path.join(stageDir, 'TechPartsPOS.exe.manifest.json');
    stageCustomerOutputs(stagedExe, stagedManifest);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  console.log('\n[3/3] Packaging installer...');
  const postTasks = [changelogTask];
  if (!noInstaller) {
    postTasks.push(runNode([path.join(__dirname, 'build-installer.js')], { buffer: true }));
  } else {
    console.log('Installer skipped (--no-installer).');
  }
  await Promise.all(postTasks);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n======================================================`);
  console.log(`  CUSTOMER BUILD STAGED (${elapsed}s)`);
  console.log(`======================================================\n`);
}

main().catch(err => {
  console.error(`\n[FAILED] ${err.message}`);
  process.exit(1);
});
