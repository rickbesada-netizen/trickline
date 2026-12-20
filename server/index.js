// TrickLine — virtual phone number platform.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Hide Node's "SQLite is experimental" notice; it isn't useful to people running the app.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => {
  if (String(w?.message || w).includes('SQLite is an experimental')) return;
  return emitWarning.call(process, w, ...rest);
};

// Packaged Windows app: keep data in %LOCALAPPDATA%\TrickLine and read .env from beside the .exe.
const IS_APP = Boolean(process.pkg);
const APP_DIR = IS_APP ? path.dirname(process.execPath) : path.join(__dirname, '..');
if (IS_APP && !process.env.DATA_DIR) {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || require('os').homedir();
  process.env.DATA_DIR = path.join(base, 'TrickLine');
}

// If the app crashes, keep the window open and save the error, so it doesn't just vanish.
function fatal(err) {
  const msg = `${new Date().toISOString()}\n${err && err.stack ? err.stack : String(err)}\n`;
  console.error('\n  TrickLine could not start:\n\n  ' + String(err && err.message || err) + '\n');
  try {
    const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'error.log');
    fs.appendFileSync(f, msg + '\n');
    console.error(`  Details saved to ${f}\n`);
  } catch { /* ignore */ }
  if (IS_APP && process.stdin.isTTY !== false) {
    console.error('  Press Enter to close this window.');
    process.stdin.resume();
    process.stdin.once('data', () => process.exit(1));
  } else {
    process.exit(1);
  }
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

// Minimal .env loader (no extra dependency).
const envFile = path.join(APP_DIR, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const express = require('express');
const { db } = require('./db');
const auth = require('./auth');
const core = require('./core');
const live = require('./live');

const FIXED_PORT = Boolean(process.env.PORT);
let PORT = +process.env.PORT || 3000;
let PUBLIC_URL = `http://localhost:${PORT}`; // where you open TrickLine on this PC
// Test mode or your Twilio account, depending on Settings → Phone service. Switches without a restart.
const START_PORT = PORT;
live.init(PORT);
const provider = live.provider;

// ---------- first-run setup ----------
function bootstrap() {
  // An admin is only created automatically when ADMIN_PASSWORD is set (e.g. on a server).
  // Otherwise the first visit to the sign-in page asks you to create one.
  const hasAdmin = db.prepare("SELECT 1 FROM users WHERE role='admin'").get();
  if (!hasAdmin && process.env.ADMIN_PASSWORD) {
    const email = (process.env.ADMIN_EMAIL || 'admin@trickline.local').toLowerCase();
    db.prepare("INSERT INTO users(email,name,password_hash,role,verified) VALUES (?,?,?,'admin',1)")
      .run(email, 'Admin', auth.hashPassword(process.env.ADMIN_PASSWORD));
    console.log(`\n  Admin account created: ${email}\n`);
  }
  // Demo data so mock mode has something to click on.
  const { getConfig, setConfig } = require('./db');
  if (provider.name === 'mock' && process.env.SEED_DEMO !== '0' && !getConfig().demo_seeded
      && !db.prepare("SELECT 1 FROM users WHERE role='client'").get()) {
    setConfig({ demo_seeded: '1' }); // only ever once, so removing it in Settings sticks
    const info = db.prepare("INSERT INTO users(email,name,company,password_hash,role,verified) VALUES (?,?,?,?, 'client',1)")
      .run('demo@trickline.local', 'Demo Client', 'Demo Pty Ltd', auth.hashPassword('demo12345'));
    const n = db.prepare(`INSERT INTO numbers(e164,country,locality,type,provider,provider_sid,cost_monthly_cents,price_monthly_cents)
      VALUES ('+61412345678','AU','Mobile','mobile','mock','PNMOCKDEMO',650,1500)`).run();
    core.assignNumber(Number(n.lastInsertRowid), Number(info.lastInsertRowid));
    core.recordInboundSms({ to: '+61412345678', from: '+61498765432', body: 'Hey! Welcome to your new number 👋' });
    console.log('  Demo client: demo@trickline.local / demo12345\n');
  }
}

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
  next();
});

app.use('/webhooks', require('./routes/webhooks')(provider));

app.use('/api', express.json({ limit: '100kb' }), auth.loadUser, auth.requireJson);

// ---------- first-run setup & sign-up ----------
// True only for requests made on this PC itself, not ones arriving through the tunnel or a proxy.
const isLocal = (req) => {
  const ip = String(req.socket.remoteAddress || '');
  const h = req.headers;
  return !h['x-forwarded-for'] && !h['cf-connecting-ip'] && !h['cf-ray'] && !h.forwarded
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
};

// Slow down password guessing now that TrickLine can be reached from the internet.
const attempts = new Map();
function tooManyAttempts(req) {
  const key = String(req.headers['cf-connecting-ip'] || req.ip || '');
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  attempts.set(key, list);
  return list.length >= 10;
}
function noteFailedAttempt(req) {
  const key = String(req.headers['cf-connecting-ip'] || req.ip || '');
  attempts.set(key, [...(attempts.get(key) || []), Date.now()]);
}
// Setup is offered on this computer only, while there's no admin yet, or the admin has never signed in.
function setupTarget() {
  if (process.env.ADMIN_PASSWORD) return null; // admin is configured in .env, no setup needed
  const admins = db.prepare("SELECT id,last_login_at FROM users WHERE role='admin'").all();
  if (!admins.length) return { create: true };
  if (admins.length === 1 && !admins[0].last_login_at) return { replaceId: admins[0].id };
  return null;
}
app.get('/api/setup', (req, res) => {
  const s = require('./db').getSettings();
  res.json({ needed: Boolean(setupTarget()) && isLocal(req), signup: s.allow_signup === '1', business: s.business_name });
});
function validateAccount({ name, email, password }) {
  name = String(name || '').trim(); email = String(email || '').toLowerCase().trim(); password = String(password || '');
  if (!name) throw core.httpError(400, 'Enter your name');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw core.httpError(400, 'Enter a valid email address');
  if (password.length < 8) throw core.httpError(400, 'Password must be at least 8 characters');
  return { name, email, password };
}
function signIn(req, res, userId, role) {
  db.prepare("UPDATE users SET last_login_at=datetime('now') WHERE id=?").run(userId);
  auth.setSessionCookie(req, res, auth.createSession(userId));
  res.json({ role });
}
app.post('/api/setup', (req, res) => {
  const t = setupTarget();
  if (!t || !isLocal(req)) throw core.httpError(403, 'Setup is already done. Sign in instead.');
  const { name, email, password } = validateAccount(req.body || {});
  const clash = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (clash && clash.id !== t.replaceId) throw core.httpError(409, 'That email is already used by another account');
  let id = t.replaceId;
  if (id) db.prepare('UPDATE users SET name=?, email=?, password_hash=? WHERE id=?').run(name, email, auth.hashPassword(password), id);
  else id = Number(db.prepare("INSERT INTO users(email,name,password_hash,role,verified) VALUES (?,?,?,'admin',1)").run(email, name, auth.hashPassword(password)).lastInsertRowid);
  signIn(req, res, id, 'admin');
});
app.post('/api/signup', (req, res) => {
  if (require('./db').getSettings().allow_signup !== '1') throw core.httpError(403, 'Sign-ups are closed. Contact us for an account.');
  const { name, email, password } = validateAccount(req.body || {});
  const company = String(req.body?.company || '').trim() || null;
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw core.httpError(409, 'An account with that email already exists. Sign in instead.');
  const id = Number(db.prepare("INSERT INTO users(email,name,company,password_hash,role) VALUES (?,?,?,?, 'client')")
    .run(email, name, company, auth.hashPassword(password)).lastInsertRowid);
  signIn(req, res, id, 'client');
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  if (tooManyAttempts(req)) return res.status(429).json({ error: 'Too many wrong passwords. Wait 15 minutes and try again.' });
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').toLowerCase().trim());
  if (!u || !auth.checkPassword(String(password || ''), u.password_hash)) {
    noteFailedAttempt(req);
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  if (u.suspended) return res.status(403).json({ error: 'This account is suspended' });
  signIn(req, res, u.id, u.role);
});
app.post('/api/logout', (req, res) => {
  if (req.sessionToken) auth.destroySession(req.sessionToken);
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});
app.get('/api/session', (req, res) => res.json({ user: req.user || null }));
const updater = require('./updater');
app.get('/api/health', (_req, res) => res.json({ app: 'trickline', version: updater.CURRENT }));
app.get('/api/admin/update', auth.requireRole('admin'), async (_req, res) => res.json(await updater.status()));
app.post('/api/admin/update/install', auth.requireRole('admin'), async (_req, res) => res.json(await updater.install()));

app.use('/api/admin', auth.requireRole('admin'), require('./routes/admin')(provider));
app.use('/api/client', auth.requireRole('client'), require('./routes/client')(provider));

const VOICE_SDK = path.join(__dirname, '..', 'node_modules', '@twilio', 'voice-sdk', 'dist', 'twilio.min.js');
app.get('/vendor/twilio-voice.min.js', (_req, res) => {
  res.type('application/javascript').send(fs.readFileSync(VOICE_SDK));
});
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 && !err.status ? 'Something went wrong' : err.message });
});

bootstrap();
if (IS_APP) updater.startAutoCheck();
setInterval(core.runBillingCycle, 60 * 60 * 1000).unref();
core.runBillingCycle();

function openBrowser(url) {
  const { exec } = require('child_process');
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

// Is TrickLine itself already answering on this port?
// Is TrickLine already answering on this port? Returns its version ('old' if it's too old to say), or null.
async function runningTrickLine(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    const h = await r.json();
    return h.app === 'trickline' ? (h.version || 'old') : null;
  } catch { return null; }
}

function start(port, triesLeft) {
  const server = app.listen(port);
  server.once('listening', () => {
    PORT = port;
    PUBLIC_URL = `http://localhost:${port}`;
    if (port !== START_PORT) live.setPort(port); // the tunnel must point at the port we actually got
    console.log(`  TrickLine ${updater.CURRENT} running on ${PUBLIC_URL}  (provider: ${provider.name})`);
    console.log(`  Phone app: ${PUBLIC_URL}/phone   Admin: ${PUBLIC_URL}/admin\n`);
    if (IS_APP) {
      console.log('  Keep this window open while you use TrickLine. Close it to stop.\n');
      openBrowser(`http://localhost:${port}/`);
    }
  });
  server.once('error', async (err) => {
    if (err.code !== 'EADDRINUSE') return fatal(err);
    const running = await runningTrickLine(port);
    if (running && running !== updater.CURRENT) {
      // A different (usually older) copy is still open: opening it would show the old version.
      return fatal(new Error(`Another copy of TrickLine (version ${running === 'old' ? 'older' : running}) is still running. ` +
        'Close its window, or end "TrickLine" in Task Manager (Ctrl+Shift+Esc), then open this one again.'));
    }
    if (running) {
      console.log('  TrickLine is already running. Opening it in your browser...');
      openBrowser(`http://localhost:${port}/`);
      setTimeout(() => process.exit(0), 2500);
      return;
    }
    // Something else (another app) is using this port: try the next one.
    if (!FIXED_PORT && triesLeft > 0) {
      console.log(`  Port ${port} is busy (another app is using it). Trying ${port + 1}...`);
      return start(port + 1, triesLeft - 1);
    }
    fatal(new Error(`Port ${port} is already being used by another app. Close that app, or set PORT=another number in a .env file next to TrickLine.exe.`));
  });
}
start(PORT, 20);
