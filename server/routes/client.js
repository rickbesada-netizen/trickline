const express = require('express');
const { db, getSettings } = require('../db');
const core = require('../core');

module.exports = function clientRoutes(provider) {
  const r = express.Router();
  const myNumbers = (user) => db.prepare(`SELECT id,e164,country,type,locality,label,price_monthly_cents,assigned_at,next_bill_at
    FROM numbers WHERE client_id=? AND status='assigned' ORDER BY id`).all(user.id);

  r.get('/me', (req, res) => {
    const s = getSettings();
    res.json({
      user: req.user,
      numbers: myNumbers(req.user),
      balanceCents: core.balanceOf(req.user.id),
      provider: provider.name,
      browserCalling: provider.supportsBrowserCalling,
      business: { name: s.business_name, currency: s.currency, selfServe: s.self_serve === '1' },
      pricing: { smsOutCents: +s.sms_out_cents, smsInCents: +s.sms_in_cents, callPerMinCents: +s.call_per_min_cents },
    });
  });

  // ----- messages -----
  r.get('/threads', (req, res) => {
    const n = core.ownedNumber(req.user, +req.query.numberId);
    res.json(db.prepare(`SELECT m.peer, m.body, m.direction, m.created_at, m.status,
        (SELECT COUNT(*) FROM messages u WHERE u.number_id=m.number_id AND u.peer=m.peer AND u.is_read=0 AND u.direction='in') AS unread
      FROM messages m WHERE m.id IN (SELECT MAX(id) FROM messages WHERE number_id=? GROUP BY peer)
      ORDER BY m.id DESC`).all(n.id));
  });
  r.get('/messages', (req, res) => {
    const n = core.ownedNumber(req.user, +req.query.numberId);
    res.json(db.prepare('SELECT * FROM messages WHERE number_id=? AND peer=? ORDER BY id LIMIT 1000').all(n.id, String(req.query.peer || '')));
  });
  r.post('/messages/read', (req, res) => {
    const n = core.ownedNumber(req.user, +req.body?.numberId);
    db.prepare("UPDATE messages SET is_read=1 WHERE number_id=? AND peer=? AND direction='in'").run(n.id, String(req.body.peer || ''));
    res.json({ ok: true });
  });
  r.post('/messages', async (req, res) => {
    const { numberId, to, body } = req.body || {};
    res.json(await core.sendSms(provider, req.user, +numberId, to, body));
  });

  // ----- calls -----
  r.get('/calls', (req, res) => {
    const n = core.ownedNumber(req.user, +req.query.numberId);
    res.json(db.prepare('SELECT * FROM calls WHERE number_id=? ORDER BY id DESC LIMIT 200').all(n.id));
  });
  r.get('/voice/token', (req, res) => {
    const token = provider.voiceToken(`client_${req.user.id}`);
    if (!token) throw core.httpError(400, 'Browser calling is not configured');
    res.json({ token });
  });
  // Mock mode: the browser drives the call lifecycle itself.
  r.post('/calls/start', (req, res) => {
    if (provider.name !== 'mock') throw core.httpError(400, 'Use the voice SDK for live calls');
    const n = core.ownedNumber(req.user, +req.body?.numberId);
    if (core.isEmergency(req.body?.to)) throw core.httpError(400, 'Emergency calls are not supported on this line. Use a mobile or landline phone.');
    const to = core.normalize(req.body?.to, n.country);
    if (!to) throw core.httpError(400, 'That phone number doesn\'t look right');
    res.json(core.recordCall({ numberId: n.id, direction: 'out', peer: to, status: 'in-progress' }));
  });
  r.post('/calls/:id/answer', (req, res) => {
    const c = db.prepare('SELECT c.* FROM calls c JOIN numbers n ON n.id=c.number_id WHERE c.id=? AND n.client_id=?').get(+req.params.id, req.user.id);
    if (!c) throw core.httpError(404, 'Call not found');
    db.prepare("UPDATE calls SET status='in-progress' WHERE id=?").run(c.id);
    res.json({ ok: true });
  });
  r.post('/calls/:id/end', (req, res) => {
    if (provider.name !== 'mock') throw core.httpError(400, 'Live calls are ended by the provider');
    const c = db.prepare('SELECT c.* FROM calls c JOIN numbers n ON n.id=c.number_id WHERE c.id=? AND n.client_id=?').get(+req.params.id, req.user.id);
    if (!c) throw core.httpError(404, 'Call not found');
    const status = ['completed', 'missed', 'declined'].includes(req.body?.status) ? req.body.status : 'completed';
    res.json(core.finishCall(c.id, { status, durationSec: status === 'completed' ? +req.body?.durationSec || 0 : 0 }));
  });

  // ----- billing -----
  r.get('/billing', (req, res) => {
    res.json({
      balanceCents: core.balanceOf(req.user.id),
      ledger: db.prepare('SELECT * FROM ledger WHERE client_id=? ORDER BY id DESC LIMIT 200').all(req.user.id),
    });
  });

  // ----- self-serve number store -----
  r.get('/store/search', async (req, res) => {
    const s = getSettings();
    if (s.self_serve !== '1') throw core.httpError(403, 'Contact us to get a new number');
    const { country = 'AU', type = 'mobile', areaCode, contains } = req.query;
    const list = await provider.searchAvailable({ country, type, areaCode, contains, limit: 8 });
    res.json(list.map((n) => ({ ...n, costMonthlyCents: undefined, priceMonthlyCents: +s.default_price_monthly_cents })));
  });
  r.post('/store/rent', async (req, res) => {
    const s = getSettings();
    if (s.self_serve !== '1') throw core.httpError(403, 'Contact us to get a new number');
    if (!req.user.verified) throw core.httpError(403, 'Your account needs to be verified before you can rent numbers. We\'ll be in touch.');
    const { e164, country = 'AU', type = 'mobile', locality } = req.body || {};
    if (!/^\+\d{6,15}$/.test(e164 || '')) throw core.httpError(400, 'Invalid number');
    if (db.prepare("SELECT 1 FROM numbers WHERE e164=? AND status!='released'").get(e164)) throw core.httpError(409, 'That number was just taken');
    const { sid } = await provider.buy(e164, country);
    db.prepare("DELETE FROM numbers WHERE e164=? AND status='released'").run(e164);
    const info = db.prepare(`INSERT INTO numbers(e164,country,locality,type,provider,provider_sid,price_monthly_cents)
      VALUES (?,?,?,?,?,?,?)`).run(e164, country, locality || null, type, provider.name, sid, +s.default_price_monthly_cents);
    res.json(core.assignNumber(Number(info.lastInsertRowid), req.user.id));
  });

  // ----- live events -----
  r.get('/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('event: hello\ndata: {}\n\n');
    const off = core.subscribe(req.user.id, res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(ping); off(); });
  });

  return r;
};
