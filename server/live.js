// Switches TrickLine between test mode and a real Twilio account, keeps Twilio pointed at our
// public address, and collects texts that arrived while TrickLine was closed.
const { db, getConfig, setConfig } = require('./db');
const core = require('./core');
const tunnel = require('./tunnel');
const { createMockProvider } = require('./providers/mock');
const twilioMod = require('./providers/twilio');

let current = null;
let port = 3000;
let syncTimer = null;

// Everything else holds this proxy, so switching providers takes effect everywhere at once.
const provider = new Proxy({}, {
  get(_t, key) { const v = current[key]; return typeof v === 'function' ? v.bind(current) : v; },
});

function twilioCfg() {
  const c = getConfig();
  const env = process.env;
  // Keys saved in Settings win; .env is still supported for servers.
  if (c.twilio_account_sid && c.twilio_auth_token) {
    return {
      accountSid: c.twilio_account_sid, authToken: c.twilio_auth_token,
      apiKey: c.twilio_api_key, apiSecret: c.twilio_api_secret, appSid: c.twilio_app_sid,
      bundleSid: c.twilio_bundle_sid, addressSid: c.twilio_address_sid,
      accountName: c.twilio_account_name, accountType: c.twilio_account_type, bundleStatus: c.twilio_bundle_status,
    };
  }
  if (env.PROVIDER === 'twilio' && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) {
    return {
      accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN, apiKey: env.TWILIO_API_KEY,
      apiSecret: env.TWILIO_API_SECRET, appSid: env.TWILIO_TWIML_APP_SID, bundleSid: env.TWILIO_BUNDLE_SID,
      addressSid: env.TWILIO_ADDRESS_SID, fromEnv: true,
    };
  }
  return null;
}

// A fixed address (your own server or domain) if set, otherwise the tunnel's.
function publicUrl() {
  const fixed = (getConfig().public_url || process.env.PUBLIC_URL || '').replace(/\/$/, '');
  if (fixed && !/localhost|127\.0\.0\.1/.test(fixed)) return fixed;
  return tunnel.state.url || '';
}
const usingTunnel = () => {
  const fixed = getConfig().public_url || process.env.PUBLIC_URL || '';
  return !fixed || /localhost|127\.0\.0\.1/.test(fixed);
};

function activeNumbers() {
  return db.prepare("SELECT * FROM numbers WHERE provider='twilio' AND status!='released'").all();
}

async function repoint() {
  if (current?.name !== 'twilio' || !publicUrl()) return;
  const r = await current.repoint(activeNumbers());
  console.log(`  Twilio now sends texts and calls for ${r.updated} number(s) to ${publicUrl()}\n`);
}

function apply() {
  const cfg = twilioCfg();
  if (cfg) {
    current = twilioMod.createTwilioProvider(cfg, publicUrl);
    if (usingTunnel()) tunnel.start(port); else { tunnel.stop(); repoint().catch(() => {}); }
    startSync();
  } else {
    current = createMockProvider({ onInboundSms: core.recordInboundSms });
    tunnel.stop();
    stopSync();
  }
}

tunnel.onUrl(() => repoint());

// ---------- catch up on texts that came in while we were closed ----------
async function syncInbound() {
  if (current?.name !== 'twilio') return 0;
  const since = new Date(Date.now() - 3 * 864e5); // look back 3 days
  let added = 0;
  for (const n of activeNumbers()) {
    let rows;
    try { rows = await current.inboundSince(n.e164, since); } catch { continue; }
    for (const m of rows.reverse()) {
      if (db.prepare('SELECT 1 FROM messages WHERE provider_sid=?').get(m.sid)) continue;
      if (core.recordInboundSms({ to: n.e164, from: m.from, body: m.body, sid: m.sid })) added++;
    }
  }
  if (added) console.log(`  Collected ${added} text(s) that arrived while TrickLine was closed.\n`);
  return added;
}
function startSync() {
  stopSync();
  setTimeout(() => syncInbound().catch(() => {}), 4000);
  // A safety net in case a webhook is missed (PC asleep, tunnel restarting).
  syncTimer = setInterval(() => syncInbound().catch(() => {}), 60000);
  syncTimer.unref();
}
function stopSync() { clearInterval(syncTimer); syncTimer = null; }

// ---------- admin actions ----------
async function connect({ accountSid, authToken, publicUrl: fixedUrl }) {
  accountSid = String(accountSid || '').trim(); authToken = String(authToken || '').trim();
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) throw core.httpError(400, 'The Account SID starts with AC and is 34 characters long. Copy it from the Twilio Console home page.');
  if (!/^[0-9a-f]{32}$/i.test(authToken)) throw core.httpError(400, 'The Auth Token is 32 letters and numbers. Click "Show" next to it in the Twilio Console and copy it.');
  const prev = getConfig();
  const existing = { accountSid: prev.twilio_account_sid, apiKey: prev.twilio_api_key, apiSecret: prev.twilio_api_secret, appSid: prev.twilio_app_sid };
  const r = await twilioMod.setupAccount({ accountSid, authToken, existing });
  setConfig({
    twilio_account_sid: r.accountSid, twilio_auth_token: r.authToken, twilio_api_key: r.apiKey, twilio_api_secret: r.apiSecret,
    twilio_app_sid: r.appSid, twilio_bundle_sid: r.bundleSid, twilio_address_sid: r.addressSid,
    twilio_account_name: r.accountName, twilio_account_type: r.accountType, twilio_bundle_status: r.bundleStatus,
    public_url: fixedUrl !== undefined ? String(fixedUrl || '').trim().replace(/\/$/, '') : prev.public_url,
  });
  apply();
  return status();
}

function disconnect() {
  setConfig({
    twilio_account_sid: '', twilio_auth_token: '', twilio_api_key: '', twilio_api_secret: '', twilio_app_sid: '',
    twilio_bundle_sid: '', twilio_address_sid: '', twilio_account_name: '', twilio_account_type: '', twilio_bundle_status: '',
  });
  apply();
  return status();
}

async function recheck() {
  const cfg = twilioCfg();
  if (!cfg) throw core.httpError(400, 'Connect your Twilio account first.');
  const r = await twilioMod.checkCompliance(cfg);
  if (!cfg.fromEnv) setConfig({ twilio_bundle_sid: r.bundleSid, twilio_address_sid: r.addressSid, twilio_bundle_status: r.bundleStatus });
  apply();
  return status();
}

function setPublicUrl(url) {
  url = String(url || '').trim().replace(/\/$/, '');
  if (url && !/^https:\/\/[^\s/]+/.test(url)) throw core.httpError(400, 'Enter a full https:// address, or leave it empty to use the built-in tunnel.');
  setConfig({ public_url: url });
  apply();
  return status();
}

// Numbers already in your Twilio account (e.g. bought in the Console) that TrickLine doesn't know about.
async function importNumbers() {
  if (current?.name !== 'twilio') throw core.httpError(400, 'Connect your Twilio account first.');
  const owned = await current.listOwned();
  let added = 0;
  for (const n of owned) {
    const row = db.prepare('SELECT id,status FROM numbers WHERE e164=?').get(n.e164);
    if (row && row.status !== 'released') continue;
    if (row) db.prepare('DELETE FROM numbers WHERE id=?').run(row.id);
    const country = n.e164.startsWith('+61') ? 'AU' : n.e164.startsWith('+44') ? 'GB' : n.e164.startsWith('+1') ? 'US' : 'AU';
    const type = /^\+614/.test(n.e164) || /^\+447/.test(n.e164) ? 'mobile' : 'local';
    db.prepare(`INSERT INTO numbers(e164,country,locality,type,provider,provider_sid,price_monthly_cents)
      VALUES (?,?,?,?, 'twilio', ?, ?)`).run(n.e164, country, type === 'mobile' ? 'Mobile' : '', type, n.sid,
      +require('./db').getSettings().default_price_monthly_cents);
    added++;
  }
  await repoint().catch(() => {});
  return { added, total: owned.length };
}

// Removes the simulated numbers, their texts and calls, and the demo client.
function clearTestData() {
  const nums = db.prepare("SELECT COUNT(*) c FROM numbers WHERE provider='mock'").get().c;
  db.prepare("DELETE FROM numbers WHERE provider='mock'").run();
  const demo = db.prepare("SELECT id FROM users WHERE email='demo@trickline.local' AND role='client'").get();
  if (demo) db.prepare('DELETE FROM users WHERE id=?').run(demo.id);
  return { numbers: nums, demoClient: Boolean(demo) };
}

function status() {
  const cfg = twilioCfg();
  return {
    live: Boolean(cfg),
    provider: current?.name,
    fromEnv: Boolean(cfg?.fromEnv),
    account: cfg ? { sid: cfg.accountSid, name: cfg.accountName || '', type: cfg.accountType || '' } : null,
    calling: Boolean(cfg?.apiKey && cfg?.apiSecret && cfg?.appSid),
    bundle: cfg ? { status: cfg.bundleSid ? 'approved' : (cfg.bundleStatus || 'none'), sid: cfg.bundleSid || '', address: Boolean(cfg.addressSid) } : null,
    publicUrl: publicUrl(),
    customUrl: usingTunnel() ? '' : (getConfig().public_url || process.env.PUBLIC_URL || ''),
    tunnel: { ...tunnel.state },
    testData: {
      numbers: db.prepare("SELECT COUNT(*) c FROM numbers WHERE provider='mock'").get().c,
      demoClient: Boolean(db.prepare("SELECT 1 FROM users WHERE email='demo@trickline.local'").get()),
    },
  };
}

function init(listenPort) { port = listenPort; apply(); }
function setPort(p) { port = p; if (current?.name === 'twilio' && usingTunnel()) { tunnel.stop(); tunnel.start(p); } }

module.exports = { provider, init, setPort, publicUrl, connect, disconnect, recheck, setPublicUrl, importNumbers, clearTestData, status, syncInbound };
