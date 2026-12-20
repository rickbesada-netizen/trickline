// Gives TrickLine a public https address from your own PC, so Twilio can deliver texts and calls to it.
// Uses Cloudflare's free "quick tunnel" (cloudflared). The address changes each time it starts, so
// whoever listens to onUrl re-points Twilio at the new one.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const RELEASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
const ASSET = { win32: 'cloudflared-windows-amd64.exe', linux: 'cloudflared-linux-amd64', darwin: null }[process.platform];

const state = { status: 'off', url: '', error: '' };
let child = null;
let stopped = true;
let restartTimer = null;
let listeners = [];

function binPath() {
  const dir = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'bin');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}

async function ensureBinary() {
  const file = binPath();
  if (fs.existsSync(file) && fs.statSync(file).size > 5e6) return file;
  if (!ASSET) throw new Error('The built-in tunnel works on Windows and Linux. Use your own public address instead.');
  state.status = 'downloading';
  const r = await fetch(RELEASE + ASSET, { redirect: 'follow' });
  if (!r.ok) throw new Error(`Couldn't download the tunnel program (${r.status})`);
  const tmp = file + '.part';
  fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
}

async function start(port) {
  stopped = false;
  clearTimeout(restartTimer);
  if (child) return;
  try {
    const bin = await ensureBinary();
    if (stopped) return;
    state.status = 'starting'; state.error = '';
    child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { windowsHide: true });
    const onData = (buf) => {
      const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && m[0] !== state.url) {
        state.url = m[0]; state.status = 'on';
        console.log(`  Public address for Twilio: ${state.url}\n`);
        for (const fn of listeners) Promise.resolve(fn(state.url)).catch((e) => console.error('  Tunnel update failed:', e.message));
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      child = null;
      state.url = ''; state.status = stopped ? 'off' : 'restarting';
      if (!stopped) {
        state.error = `Tunnel stopped (code ${code}). Restarting…`;
        restartTimer = setTimeout(() => start(port), 10000);
      }
    });
  } catch (e) {
    state.status = 'error'; state.error = e.message;
    if (!stopped) restartTimer = setTimeout(() => start(port), 60000);
  }
}

function stop() {
  stopped = true;
  clearTimeout(restartTimer);
  if (child) child.kill();
  child = null;
  state.status = 'off'; state.url = '';
}

function onUrl(fn) { listeners.push(fn); }

process.on('exit', () => { if (child) child.kill(); });

module.exports = { start, stop, onUrl, state };
