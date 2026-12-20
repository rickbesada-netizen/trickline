// Business logic shared by routes and webhooks.
const { db, getSettings, tx } = require('./db');

// ---------- live updates (Server-Sent Events) ----------
const subscribers = new Map(); // userId -> Set(res)
function subscribe(userId, res) {
  if (!subscribers.has(userId)) subscribers.set(userId, new Set());
  subscribers.get(userId).add(res);
  return () => subscribers.get(userId)?.delete(res);
}
function push(userId, event, data) {
  if (!userId) return;
  for (const res of subscribers.get(userId) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ---------- phone number helpers ----------
const COUNTRY_CODES = { AU: '61', US: '1', CA: '1', GB: '44', NZ: '64' };
function normalize(input, defaultCountry = 'AU') {
  let s = String(input || '').trim().replace(/[^\d+]/g, '');
  if (!s) return null;
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('+')) return /^\+\d{6,15}$/.test(s) ? s : null;
  const cc = COUNTRY_CODES[defaultCountry] || '61';
  if (cc === '1') {
    if (s.length === 11 && s.startsWith('1')) return '+' + s;
    if (s.length === 10) return '+1' + s;
  } else if (s.startsWith('0')) {
    return '+' + cc + s.slice(1);
  }
  return /^\d{6,15}$/.test(s) ? '+' + cc + s : null;
}
// Emergency calls must not go through a rented VoIP line in this MVP: no location data is passed on.
const EMERGENCY = new Set(['000', '112', '911', '999', '106', '111', '+61000', '+61112']);
function isEmergency(raw) {
  const d = String(raw || '').replace(/[^\d+]/g, '');
  return EMERGENCY.has(d);
}

// ---------- billing ----------
function charge({ clientId, numberId, kind, cents, description }) {
  if (!clientId || !cents) return;
  db.prepare('INSERT INTO ledger(client_id,number_id,kind,amount_cents,description) VALUES (?,?,?,?,?)')
    .run(clientId, numberId || null, kind, Math.round(cents), description || null);
}
function addMonth(date) {
  const d = new Date(date); d.setUTCMonth(d.getUTCMonth() + 1); return d;
}
function sqlTime(d) { return d.toISOString().replace('T', ' ').slice(0, 19); }

function billRent(number, now = new Date()) {
  charge({
    clientId: number.client_id, numberId: number.id, kind: 'rent', cents: number.price_monthly_cents,
    description: `Monthly rental ${number.e164}`,
  });
  db.prepare('UPDATE numbers SET next_bill_at=? WHERE id=?').run(sqlTime(addMonth(now)), number.id);
}
// Charges any rentals whose billing date has come round. Runs hourly.
function runBillingCycle() {
  const due = db.prepare(`SELECT * FROM numbers WHERE status='assigned' AND client_id IS NOT NULL
    AND next_bill_at IS NOT NULL AND next_bill_at <= datetime('now')`).all();
  for (const n of due) billRent(n, new Date(n.next_bill_at.replace(' ', 'T') + 'Z'));
  return due.length;
}
function balanceOf(clientId) {
  return db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS c FROM ledger WHERE client_id=?').get(clientId).c;
}

// ---------- numbers ----------
function assignNumber(numberId, clientId, priceCents) {
  return tx(() => {
    const n = db.prepare('SELECT * FROM numbers WHERE id=?').get(numberId);
    if (!n) throw httpError(404, 'Number not found');
    if (n.status === 'released') throw httpError(400, 'Number was released');
    const client = db.prepare("SELECT id FROM users WHERE id=? AND role='client'").get(clientId);
    if (!client) throw httpError(404, 'Client not found');
    const price = priceCents ?? n.price_monthly_cents;
    db.prepare(`UPDATE numbers SET client_id=?, status='assigned', price_monthly_cents=?, assigned_at=datetime('now') WHERE id=?`)
      .run(clientId, price, numberId);
    const updated = db.prepare('SELECT * FROM numbers WHERE id=?').get(numberId);
    billRent(updated); // first month charged on assignment
    return updated;
  });
}
function unassignNumber(numberId) {
  db.prepare(`UPDATE numbers SET client_id=NULL, status='in_stock', assigned_at=NULL, next_bill_at=NULL WHERE id=?`).run(numberId);
}

// ---------- messaging ----------
function recordInboundSms({ to, from, body, sid }) {
  const n = db.prepare(`SELECT * FROM numbers WHERE e164=? AND status!='released'`).get(to);
  if (!n) return null;
  // The same text can arrive by webhook and by the catch-up check; keep one copy.
  if (sid && db.prepare('SELECT 1 FROM messages WHERE provider_sid=?').get(sid)) return null;
  const r = db.prepare(`INSERT INTO messages(number_id,direction,peer,body,status,provider_sid) VALUES (?,?,?,?,?,?)`)
    .run(n.id, 'in', from, body || '', 'received', sid || null);
  const msg = db.prepare('SELECT * FROM messages WHERE id=?').get(r.lastInsertRowid);
  if (n.client_id) {
    charge({ clientId: n.client_id, numberId: n.id, kind: 'sms', cents: +getSettings().sms_in_cents, description: `SMS in from ${from}` });
    push(n.client_id, 'message', msg);
  }
  return msg;
}

async function sendSms(provider, user, numberId, toRaw, body) {
  const n = ownedNumber(user, numberId);
  if (n.provider !== provider.name) {
    throw httpError(400, n.provider === 'mock'
      ? "This is a test number from test mode, so it can't send real texts. Use a real number."
      : 'This number belongs to a different phone service than the one connected now.');
  }
  const to = normalize(toRaw, n.country);
  if (!to) throw httpError(400, 'That phone number doesn\'t look right');
  body = String(body || '').trim();
  if (!body) throw httpError(400, 'Message is empty');
  if (body.length > 1600) throw httpError(400, 'Message is too long (1600 characters max)');
  const r = db.prepare(`INSERT INTO messages(number_id,direction,peer,body,status,is_read) VALUES (?,?,?,?,?,1)`)
    .run(n.id, 'out', to, body, 'sending');
  const id = r.lastInsertRowid;
  try {
    const res = await provider.sendSms({ from: n.e164, to, body });
    db.prepare('UPDATE messages SET status=?, provider_sid=? WHERE id=?').run(res.status || 'sent', res.sid, id);
    const segments = Math.max(1, Math.ceil(body.length / 153));
    charge({ clientId: n.client_id, numberId: n.id, kind: 'sms', cents: segments * +getSettings().sms_out_cents, description: `SMS to ${to}` });
  } catch (e) {
    db.prepare("UPDATE messages SET status='failed' WHERE id=?").run(id);
    throw httpError(502, 'Provider rejected the message: ' + e.message);
  }
  return db.prepare('SELECT * FROM messages WHERE id=?').get(id);
}

// ---------- calls ----------
function recordCall({ numberId, direction, peer, status, sid }) {
  const r = db.prepare('INSERT INTO calls(number_id,direction,peer,status,provider_sid) VALUES (?,?,?,?,?)')
    .run(numberId, direction, peer, status || 'ringing', sid || null);
  return db.prepare('SELECT * FROM calls WHERE id=?').get(r.lastInsertRowid);
}
function finishCall(callId, { status, durationSec }) {
  const c = db.prepare('SELECT c.*, n.client_id, n.e164 FROM calls c JOIN numbers n ON n.id=c.number_id WHERE c.id=?').get(callId);
  if (!c) return null;
  const dur = Math.max(0, Math.round(durationSec || 0));
  db.prepare('UPDATE calls SET status=?, duration_sec=? WHERE id=?').run(status || 'completed', dur, callId);
  if (!c.billed && dur > 0) {
    const mins = Math.ceil(dur / 60);
    charge({ clientId: c.client_id, numberId: c.number_id, kind: 'call', cents: mins * +getSettings().call_per_min_cents,
      description: `Call ${c.direction === 'out' ? 'to' : 'from'} ${c.peer} (${mins} min)` });
    db.prepare('UPDATE calls SET billed=1 WHERE id=?').run(callId);
  }
  const updated = db.prepare('SELECT * FROM calls WHERE id=?').get(callId);
  push(c.client_id, 'call', updated);
  return updated;
}

// ---------- helpers ----------
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function ownedNumber(user, numberId) {
  const n = db.prepare(`SELECT * FROM numbers WHERE id=? AND status='assigned'`).get(numberId);
  if (!n || (user.role !== 'admin' && n.client_id !== user.id)) throw httpError(404, 'Number not found');
  return n;
}

module.exports = {
  subscribe, push, normalize, isEmergency, charge, billRent, runBillingCycle, balanceOf,
  assignNumber, unassignNumber, recordInboundSms, sendSms, recordCall, finishCall,
  httpError, ownedNumber, sqlTime,
};
