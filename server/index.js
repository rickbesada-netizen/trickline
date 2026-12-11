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
const { createMockProvider } = require('./providers/mock');
const { createTwilioProvider } = require('./providers/twilio');

const PORT = +process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const useTwilio = process.env.PROVIDER === 'twilio' && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN;
const provider = useTwilio
  ? createTwilioProvider({ publicUrl: PUBLIC_URL })
  : createMockProvider({ onInboundSms: core.recordInboundSms });

// ---------- first-run setup ----------
function bootstrap() {
  const hasAdmin = db.prepare("SELECT 1 FROM users WHERE role='admin'").get();
  if (!hasAdmin) {
    const email = (process.env.ADMIN_EMAIL || 'admin@trickline.local').toLowerCase();
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    db.prepare("INSERT INTO users(email,name,password_hash,role,verified) VALUES (?,?,?,'admin',1)")
      .run(email, 'Admin', auth.hashPassword(password));
    console.log(`\n  Admin account created: ${email} / ${password}\n  (change it by setting ADMIN_PASSWORD before first run, or in the database)\n`);
    // Also save it, so it isn't lost when the window is closed.
    try {
      const f = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'admin-login.txt');
      fs.writeFileSync(f, `TrickLine admin login\nEmail: ${email}\nPassword: ${password}\n`);
      console.log(`  Saved to ${f}\n`);
    } catch { /* not critical */ }
  }
  // Demo data so mock mode has something to click on.
  if (provider.name === 'mock' && process.env.SEED_DEMO !== '0' && !db.prepare("SELECT 1 FROM users WHERE role='client'").get()) {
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

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').toLowerCase().trim());
  if (!u || !auth.checkPassword(String(password || ''), u.password_hash)) return res.status(401).json({ error: 'Wrong email or password' });
  if (u.suspended) return res.status(403).json({ error: 'This account is suspended' });
  auth.setSessionCookie(req, res, auth.createSession(u.id));
  res.json({ role: u.role });
});
app.post('/api/logout', (req, res) => {
  if (req.sessionToken) auth.destroySession(req.sessionToken);
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});
app.get('/api/session', (req, res) => res.json({ user: req.user || null }));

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
setInterval(core.runBillingCycle, 60 * 60 * 1000).unref();
core.runBillingCycle();

function openBrowser(url) {
  const { exec } = require('child_process');
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

const server = app.listen(PORT, (err) => {
  if (err) return; // handled by the 'error' listener below
  console.log(`  TrickLine running on ${PUBLIC_URL}  (provider: ${provider.name})`);
  console.log(`  Phone app: ${PUBLIC_URL}/phone   Admin: ${PUBLIC_URL}/admin\n`);
  if (IS_APP) {
    console.log('  Keep this window open while you use TrickLine. Close it to stop.\n');
    openBrowser(`http://localhost:${PORT}/`);
  }
});
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && IS_APP) {
    // Probably already running: just open it.
    console.log(`  TrickLine is already running. Opening it in your browser...`);
    openBrowser(`http://localhost:${PORT}/`);
    setTimeout(() => process.exit(0), 1500);
  } else {
    console.error(err);
    process.exit(1);
  }
});
