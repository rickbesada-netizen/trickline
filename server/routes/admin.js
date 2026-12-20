const express = require('express');
const { db, getSettings, setSetting } = require('../db');
const { hashPassword } = require('../auth');
const core = require('../core');

module.exports = function adminRoutes(provider) {
  const r = express.Router();
  const cents = (v) => (v === undefined || v === null || v === '' ? undefined : Math.round(Number(v)));

  r.get('/overview', (_req, res) => {
    const q = (sql) => db.prepare(sql).get();
    res.json({
      provider: provider.name,
      clients: q("SELECT COUNT(*) c FROM users WHERE role='client'").c,
      numbersAssigned: q("SELECT COUNT(*) c FROM numbers WHERE status='assigned'").c,
      numbersInStock: q("SELECT COUNT(*) c FROM numbers WHERE status='in_stock'").c,
      monthlyRevenueCents: q("SELECT COALESCE(SUM(price_monthly_cents),0) c FROM numbers WHERE status='assigned'").c,
      monthlyCostCents: q("SELECT COALESCE(SUM(cost_monthly_cents),0) c FROM numbers WHERE status!='released'").c,
      outstandingCents: q('SELECT COALESCE(SUM(amount_cents),0) c FROM ledger').c,
      messages30d: q("SELECT COUNT(*) c FROM messages WHERE created_at > datetime('now','-30 days')").c,
      calls30d: q("SELECT COUNT(*) c FROM calls WHERE created_at > datetime('now','-30 days')").c,
    });
  });

  // ----- clients -----
  r.get('/clients', (_req, res) => {
    const rows = db.prepare(`SELECT u.id,u.email,u.name,u.company,u.verified,u.suspended,u.created_at,
        (SELECT COUNT(*) FROM numbers n WHERE n.client_id=u.id AND n.status='assigned') AS numbers,
        (SELECT COALESCE(SUM(amount_cents),0) FROM ledger l WHERE l.client_id=u.id) AS balance_cents
      FROM users u WHERE role='client' ORDER BY u.id DESC`).all();
    res.json(rows);
  });
  r.post('/clients', (req, res) => {
    const { email, name, company, password } = req.body || {};
    if (!email || !name || !password) throw core.httpError(400, 'Email, name and password are required');
    if (String(password).length < 8) throw core.httpError(400, 'Password must be at least 8 characters');
    try {
      const info = db.prepare(`INSERT INTO users(email,name,company,password_hash,role) VALUES (?,?,?,?, 'client')`)
        .run(String(email).toLowerCase().trim(), name.trim(), company || null, hashPassword(password));
      res.json({ id: Number(info.lastInsertRowid) });
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw core.httpError(409, 'A user with that email already exists');
      throw e;
    }
  });
  r.patch('/clients/:id', (req, res) => {
    const { name, company, verified, suspended, password } = req.body || {};
    const id = +req.params.id;
    if (name !== undefined) db.prepare('UPDATE users SET name=? WHERE id=? AND role=\'client\'').run(name, id);
    if (company !== undefined) db.prepare('UPDATE users SET company=? WHERE id=? AND role=\'client\'').run(company, id);
    if (verified !== undefined) db.prepare('UPDATE users SET verified=? WHERE id=? AND role=\'client\'').run(verified ? 1 : 0, id);
    if (suspended !== undefined) {
      db.prepare('UPDATE users SET suspended=? WHERE id=? AND role=\'client\'').run(suspended ? 1 : 0, id);
      if (suspended) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    }
    if (password) {
      if (String(password).length < 8) throw core.httpError(400, 'Password must be at least 8 characters');
      db.prepare('UPDATE users SET password_hash=? WHERE id=? AND role=\'client\'').run(hashPassword(password), id);
    }
    res.json({ ok: true });
  });
  r.post('/clients/:id/payments', (req, res) => {
    const amount = cents(req.body?.amountCents);
    if (!amount || amount <= 0) throw core.httpError(400, 'Enter a payment amount');
    core.charge({ clientId: +req.params.id, kind: 'payment', cents: -amount, description: req.body?.note || 'Payment received' });
    res.json({ ok: true, balanceCents: core.balanceOf(+req.params.id) });
  });
  r.get('/clients/:id/ledger', (req, res) => {
    res.json(db.prepare('SELECT * FROM ledger WHERE client_id=? ORDER BY id DESC LIMIT 500').all(+req.params.id));
  });

  // ----- numbers -----
  r.get('/numbers', (_req, res) => {
    res.json(db.prepare(`SELECT n.*, u.name AS client_name, u.email AS client_email FROM numbers n
      LEFT JOIN users u ON u.id=n.client_id WHERE n.status!='released' ORDER BY n.id DESC`).all());
  });
  r.get('/numbers/search', async (req, res) => {
    const { country = 'AU', type = 'mobile', areaCode, contains } = req.query;
    res.json(await provider.searchAvailable({ country, type, areaCode, contains }));
  });
  r.post('/numbers/buy', async (req, res) => {
    const { e164, country = 'AU', type = 'mobile', locality } = req.body || {};
    if (!/^\+\d{6,15}$/.test(e164 || '')) throw core.httpError(400, 'Invalid number');
    if (db.prepare('SELECT 1 FROM numbers WHERE e164=? AND status!=\'released\'').get(e164)) throw core.httpError(409, 'You already own that number');
    const { sid } = await provider.buy(e164, country);
    const s = getSettings();
    db.prepare('DELETE FROM numbers WHERE e164=? AND status=\'released\'').run(e164);
    const info = db.prepare(`INSERT INTO numbers(e164,country,locality,type,provider,provider_sid,cost_monthly_cents,price_monthly_cents)
      VALUES (?,?,?,?,?,?,?,?)`).run(e164, country, locality || null, type, provider.name, sid,
      cents(req.body.costMonthlyCents) ?? 0, cents(req.body.priceMonthlyCents) ?? +s.default_price_monthly_cents);
    res.json(db.prepare('SELECT * FROM numbers WHERE id=?').get(info.lastInsertRowid));
  });
  r.patch('/numbers/:id', (req, res) => {
    const { label, priceMonthlyCents, costMonthlyCents } = req.body || {};
    const id = +req.params.id;
    if (label !== undefined) db.prepare('UPDATE numbers SET label=? WHERE id=?').run(label || null, id);
    if (cents(priceMonthlyCents) !== undefined) db.prepare('UPDATE numbers SET price_monthly_cents=? WHERE id=?').run(cents(priceMonthlyCents), id);
    if (cents(costMonthlyCents) !== undefined) db.prepare('UPDATE numbers SET cost_monthly_cents=? WHERE id=?').run(cents(costMonthlyCents), id);
    res.json(db.prepare('SELECT * FROM numbers WHERE id=?').get(id));
  });
  r.post('/numbers/:id/assign', (req, res) => {
    res.json(core.assignNumber(+req.params.id, +req.body?.clientId, cents(req.body?.priceMonthlyCents)));
  });
  r.post('/numbers/:id/unassign', (req, res) => { core.unassignNumber(+req.params.id); res.json({ ok: true }); });
  r.delete('/numbers/:id', async (req, res) => {
    const n = db.prepare('SELECT * FROM numbers WHERE id=?').get(+req.params.id);
    if (!n) throw core.httpError(404, 'Number not found');
    if (n.provider_sid && n.provider === provider.name) await provider.release(n.provider_sid);
    db.prepare(`UPDATE numbers SET status='released', client_id=NULL, next_bill_at=NULL WHERE id=?`).run(n.id);
    res.json({ ok: true });
  });

  // ----- activity -----
  r.get('/activity', (_req, res) => {
    res.json({
      messages: db.prepare(`SELECT m.*, n.e164 FROM messages m JOIN numbers n ON n.id=m.number_id ORDER BY m.id DESC LIMIT 50`).all(),
      calls: db.prepare(`SELECT c.*, n.e164 FROM calls c JOIN numbers n ON n.id=c.number_id ORDER BY c.id DESC LIMIT 50`).all(),
    });
  });

  // ----- phone service (test mode / Twilio) -----
  const live = require('../live');
  r.get('/live', (_req, res) => res.json(live.status()));
  r.post('/live/connect', async (req, res) => res.json(await live.connect(req.body || {})));
  r.post('/live/disconnect', (_req, res) => res.json(live.disconnect()));
  r.post('/live/recheck', async (_req, res) => res.json(await live.recheck()));
  r.post('/live/public-url', (req, res) => res.json(live.setPublicUrl(req.body?.url)));
  r.post('/live/import', async (_req, res) => res.json(await live.importNumbers()));
  r.post('/live/sync', async (_req, res) => res.json({ added: await live.syncInbound() }));
  r.post('/live/clear-test-data', (_req, res) => res.json(live.clearTestData()));

  // ----- settings -----
  r.get('/settings', (_req, res) => res.json(getSettings()));
  r.put('/settings', (req, res) => {
    for (const [k, v] of Object.entries(req.body || {})) setSetting(k, v);
    res.json(getSettings());
  });

  r.post('/billing/run', (_req, res) => res.json({ charged: core.runBillingCycle() }));

  // ----- mock-mode testing tools -----
  r.post('/simulate/sms', (req, res) => {
    if (provider.name !== 'mock') throw core.httpError(400, 'Only available in mock mode');
    const n = db.prepare('SELECT * FROM numbers WHERE id=?').get(+req.body?.numberId);
    if (!n) throw core.httpError(404, 'Number not found');
    const from = core.normalize(req.body.from || '+61400000000', n.country);
    res.json(core.recordInboundSms({ to: n.e164, from, body: req.body.body || 'Hello from the simulator' }));
  });
  r.post('/simulate/call', (req, res) => {
    if (provider.name !== 'mock') throw core.httpError(400, 'Only available in mock mode');
    const n = db.prepare('SELECT * FROM numbers WHERE id=? AND status=\'assigned\'').get(+req.body?.numberId);
    if (!n) throw core.httpError(404, 'Pick a number that is assigned to a client');
    const from = core.normalize(req.body.from || '+61400000000', n.country);
    const call = core.recordCall({ numberId: n.id, direction: 'in', peer: from, status: 'ringing' });
    core.push(n.client_id, 'incoming_call', call);
    res.json(call);
  });

  return r;
};
