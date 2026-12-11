// TrickLine — virtual phone number platform.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Minimal .env loader (no extra dependency).
const envFile = path.join(__dirname, '..', '.env');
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

app.use('/vendor/twilio-voice.min.js', (_req, res) =>
  res.sendFile(require.resolve('@twilio/voice-sdk/dist/twilio.min.js')));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 && !err.status ? 'Something went wrong' : err.message });
});

bootstrap();
setInterval(core.runBillingCycle, 60 * 60 * 1000).unref();
core.runBillingCycle();

app.listen(PORT, () => {
  console.log(`  TrickLine running on ${PUBLIC_URL}  (provider: ${provider.name})`);
  console.log(`  Phone app: ${PUBLIC_URL}/phone   Admin: ${PUBLIC_URL}/admin\n`);
});
