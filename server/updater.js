// Checks GitHub Releases for a newer TrickLine.exe and installs it (Windows app only).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const CURRENT = require('../package.json').version;
const REPO = process.env.UPDATE_REPO || 'rickbesada-netizen/trickline';
const ASSET = 'TrickLine.exe';
const IS_APP = Boolean(process.pkg);
const CAN_INSTALL = IS_APP && process.platform === 'win32';

let latest = null;       // last check result
let installing = false;

function newer(a, b) { // is version a newer than b?
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

async function check() {
  const api = process.env.UPDATE_API || 'https://api.github.com';
  const r = await fetch(`${api}/repos/${REPO}/releases/latest`, {
    headers: { 'User-Agent': 'TrickLine-updater', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(10000),
  });
  if (r.status === 404) throw new Error('No public releases found. The GitHub repo needs to be public for updates to work.');
  if (!r.ok) throw new Error(`GitHub returned ${r.status}`);
  const rel = await r.json();
  const asset = (rel.assets || []).find((a) => a.name === ASSET);
  const version = String(rel.tag_name || '').replace(/^v/, '');
  latest = {
    current: CURRENT,
    latest: version,
    available: Boolean(asset) && newer(version, CURRENT),
    url: asset?.browser_download_url || null,
    notes: rel.body || '',
    publishedAt: rel.published_at,
    canInstall: CAN_INSTALL,
    checkedAt: new Date().toISOString(),
  };
  return latest;
}

async function status() {
  try { return await check(); }
  catch (e) { return { current: CURRENT, available: false, canInstall: CAN_INSTALL, error: e.message }; }
}

// Downloads the new exe, then a small script swaps it in once this app has closed, and restarts it.
async function install() {
  if (!CAN_INSTALL) throw Object.assign(new Error('Updates can only be installed from the Windows app'), { status: 400 });
  if (installing) throw Object.assign(new Error('An update is already being installed'), { status: 409 });
  const info = await check();
  if (!info.available) throw Object.assign(new Error('You already have the latest version'), { status: 400 });
  installing = true;
  try {
    const exePath = process.execPath;
    const tmp = path.join(os.tmpdir(), `TrickLine-update-${info.latest}.exe`);
    const r = await fetch(info.url, { headers: { 'User-Agent': 'TrickLine-updater' }, redirect: 'follow' });
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
    if (fs.statSync(tmp).size < 10e6) throw new Error('Downloaded update looks incomplete');

    const script = path.join(os.tmpdir(), 'TrickLine-update.cmd');
    fs.writeFileSync(script, [
      '@echo off',
      'title Updating TrickLine',
      `set PID=${process.pid}`,
      ':wait',
      'tasklist /FI "PID eq %PID%" 2>nul | find "%PID%" >nul && (timeout /t 1 /nobreak >nul & goto wait)',
      'set TRIES=0',
      ':copy',
      `copy /y "${tmp}" "${exePath}" >nul 2>&1`,
      'if errorlevel 1 (',
      '  set /a TRIES+=1',
      '  if %TRIES% lss 20 (timeout /t 1 /nobreak >nul & goto copy)',
      '  echo Could not replace TrickLine.exe. Please download the new version from GitHub.',
      '  pause',
      '  exit /b 1',
      ')',
      `del "${tmp}" >nul 2>&1`,
      `start "" "${exePath}"`,
      'del "%~f0"',
    ].join('\r\n'));

    const child = spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    // Give the HTTP response time to reach the browser, then exit so the file can be replaced.
    setTimeout(() => process.exit(0), 1500);
    return { ok: true, version: info.latest };
  } catch (e) {
    installing = false;
    throw e;
  }
}

function startAutoCheck() {
  const run = () => check().then((i) => {
    if (i.available) console.log(`  Update available: TrickLine ${i.latest} (you have ${CURRENT}). Install it from the admin panel.\n`);
  }).catch(() => {});
  setTimeout(run, 5000);
  setInterval(run, 6 * 3600 * 1000).unref();
}

module.exports = { CURRENT, status, install, startAutoCheck, cached: () => latest };
