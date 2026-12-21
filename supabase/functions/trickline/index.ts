// TrickLine backend, running as a Supabase Edge Function. The website on Netlify forwards
// /api/* and /webhooks/* here, so to the browser and to Twilio everything lives on one address.
import { Hono, type Context } from "npm:hono@4.6.14";
import { getCookie } from "npm:hono@4.6.14/cookie";
import postgres from "npm:postgres@3.4.5";
import { scryptSync, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import * as tw from "./twilio.ts";
import { HttpError } from "./twilio.ts";
import * as mock from "./mock.ts";

const sql = postgres(Deno.env.get("TRICKLINE_DB_URL") || Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false, max: 3, idle_timeout: 20, connection: { search_path: "tl" },
});
const SESSION_DAYS = 30;
const err = (status: number, msg: string) => new HttpError(status, msg);

// ---------------------------------------------------------------- settings & config
const SETTING_KEYS = ["business_name", "currency", "default_price_monthly_cents", "sms_out_cents", "sms_in_cents",
  "call_per_min_cents", "self_serve", "allow_signup"];
async function getSettings(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of await sql`SELECT key, value FROM tl.settings`) out[r.key] = r.value;
  return out;
}
async function getConfig(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of await sql`SELECT key, value FROM tl.config`) out[r.key] = r.value;
  return out;
}
async function setConfig(values: Record<string, unknown>) {
  for (const [k, v] of Object.entries(values)) {
    if (v === null || v === undefined || v === "") await sql`DELETE FROM tl.config WHERE key=${k}`;
    else await sql`INSERT INTO tl.config(key, value) VALUES (${k}, ${String(v)}) ON CONFLICT (key) DO UPDATE SET value=excluded.value`;
  }
}

// ---------------------------------------------------------------- phone service (mock or Twilio)
async function twCfg(): Promise<(tw.TwilioCfg & Record<string, string>) | null> {
  const c = await getConfig();
  if (!c.twilio_account_sid || !c.twilio_auth_token) return null;
  return {
    ...c,
    accountSid: c.twilio_account_sid, authToken: c.twilio_auth_token, apiKey: c.twilio_api_key, apiSecret: c.twilio_api_secret,
    appSid: c.twilio_app_sid, bundleSid: c.twilio_bundle_sid, addressSid: c.twilio_address_sid,
  };
}
async function publicUrl() {
  return ((await getConfig()).public_url || Deno.env.get("PUBLIC_URL") || "").replace(/\/$/, "");
}
async function providerName() { return (await twCfg()) ? "twilio" : "mock"; }

function background(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  const safe = p.catch((e) => console.error("background task failed", e));
  if (rt?.waitUntil) rt.waitUntil(safe);
}

// ---------------------------------------------------------------- auth helpers
function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${scryptSync(pw, salt, 64).toString("hex")}`;
}
function checkPassword(pw: string, stored: string) {
  const [, saltHex, hashHex] = String(stored).split("$");
  if (!saltHex) return false;
  const hash = scryptSync(pw, Buffer.from(saltHex, "hex"), 64);
  const want = Buffer.from(hashHex, "hex");
  return want.length === hash.length && timingSafeEqual(want, hash);
}
async function createSession(userId: number) {
  const token = randomBytes(32).toString("base64url");
  await sql`INSERT INTO tl.sessions(token, user_id, expires_at) VALUES (${token}, ${userId}, now() + ${SESSION_DAYS + " days"}::interval)`;
  return token;
}
const cookie = (token: string, maxAge: number) =>
  `tl_session=${token}; HttpOnly; Path=/; SameSite=Lax; Secure; Max-Age=${maxAge}`;
function clientIp(c: Context) {
  return (c.req.header("x-nf-client-connection-ip") || c.req.header("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}

type User = { id: number; email: string; name: string; company: string | null; role: string; verified: boolean; suspended: boolean };

// ---------------------------------------------------------------- phone number helpers
const COUNTRY_CODES: Record<string, string> = { AU: "61", US: "1", CA: "1", GB: "44", NZ: "64" };
function normalize(input: unknown, defaultCountry = "AU") {
  let s = String(input || "").trim().replace(/[^\d+]/g, "");
  if (!s) return null;
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (s.startsWith("+")) return /^\+\d{6,15}$/.test(s) ? s : null;
  const cc = COUNTRY_CODES[defaultCountry] || "61";
  if (cc === "1") {
    if (s.length === 11 && s.startsWith("1")) return "+" + s;
    if (s.length === 10) return "+1" + s;
  } else if (s.startsWith("0")) return "+" + cc + s.slice(1);
  return /^\d{6,15}$/.test(s) ? "+" + cc + s : null;
}
// No location is passed on over this line, so emergency calls must use a normal phone.
const EMERGENCY = new Set(["000", "112", "911", "999", "106", "111", "+61000", "+61112"]);
const isEmergency = (raw: unknown) => EMERGENCY.has(String(raw || "").replace(/[^\d+]/g, ""));

// ---------------------------------------------------------------- billing
async function charge(o: { clientId: number | null; numberId?: number | null; kind: string; cents: number; description?: string }) {
  if (!o.clientId || !o.cents) return;
  await sql`INSERT INTO tl.ledger(client_id, number_id, kind, amount_cents, description)
    VALUES (${o.clientId}, ${o.numberId ?? null}, ${o.kind}, ${Math.round(o.cents)}, ${o.description ?? null})`;
}
async function balanceOf(clientId: number) {
  const [r] = await sql`SELECT COALESCE(SUM(amount_cents), 0)::int AS c FROM tl.ledger WHERE client_id=${clientId}`;
  return r.c as number;
}
async function billRent(n: any, from?: Date) {
  await charge({ clientId: n.client_id, numberId: n.id, kind: "rent", cents: n.price_monthly_cents, description: `Monthly rental ${n.e164}` });
  const base = from || new Date();
  await sql`UPDATE tl.numbers SET next_bill_at = ${base}::timestamptz + interval '1 month' WHERE id=${n.id}`;
}
// There's no clock running in the background, so rentals are charged when anyone uses the app.
async function runBillingCycle(force = false) {
  const c = await getConfig();
  if (!force && c.last_billing_run && Date.now() - Number(c.last_billing_run) < 10 * 60 * 1000) return 0;
  await setConfig({ last_billing_run: Date.now() });
  let charged = 0;
  for (let guard = 0; guard < 500; guard++) {
    const due = await sql`SELECT * FROM tl.numbers WHERE status='assigned' AND client_id IS NOT NULL
      AND next_bill_at IS NOT NULL AND next_bill_at <= now() LIMIT 50`;
    if (!due.length) break;
    for (const n of due) { await billRent(n, n.next_bill_at); charged++; }
  }
  return charged;
}

// ---------------------------------------------------------------- numbers, messages, calls
async function ownedNumber(user: User, numberId: number) {
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${numberId || 0} AND status='assigned'`;
  if (!n || (user.role !== "admin" && n.client_id !== user.id)) throw err(404, "Number not found");
  return n;
}
async function assignNumber(numberId: number, clientId: number, priceCents?: number) {
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${numberId}`;
  if (!n) throw err(404, "Number not found");
  if (n.status === "released") throw err(400, "Number was released");
  const [client] = await sql`SELECT id FROM tl.users WHERE id=${clientId || 0} AND role='client'`;
  if (!client) throw err(404, "Client not found");
  const [updated] = await sql`UPDATE tl.numbers SET client_id=${clientId}, status='assigned',
    price_monthly_cents=${priceCents ?? n.price_monthly_cents}, assigned_at=now() WHERE id=${numberId} RETURNING *`;
  await billRent(updated); // first month charged on assignment
  return updated;
}

async function recordInboundSms(o: { to: string; from: string; body: string; sid?: string }) {
  const [n] = await sql`SELECT * FROM tl.numbers WHERE e164=${o.to} AND status!='released'`;
  if (!n) return null;
  const rows = await sql`INSERT INTO tl.messages(number_id, direction, peer, body, status, provider_sid)
    VALUES (${n.id}, 'in', ${o.from}, ${o.body || ""}, 'received', ${o.sid ?? null})
    ON CONFLICT (provider_sid) DO NOTHING RETURNING *`;
  if (!rows.length) return null; // already have it
  if (n.client_id) {
    const s = await getSettings();
    await charge({ clientId: n.client_id, numberId: n.id, kind: "sms", cents: +s.sms_in_cents, description: `SMS in from ${o.from}` });
  }
  return rows[0];
}

async function sendSms(user: User, numberId: number, toRaw: unknown, bodyRaw: unknown) {
  const n = await ownedNumber(user, numberId);
  const prov = await providerName();
  if (n.provider !== prov) {
    throw err(400, n.provider === "mock" ? "This is a test number from test mode, so it can't send real texts. Use a real number."
      : "This number belongs to a different phone service than the one connected now.");
  }
  const to = normalize(toRaw, n.country);
  if (!to) throw err(400, "That phone number doesn't look right");
  const body = String(bodyRaw || "").trim();
  if (!body) throw err(400, "Message is empty");
  if (body.length > 1600) throw err(400, "Message is too long (1600 characters max)");
  const [msg] = await sql`INSERT INTO tl.messages(number_id, direction, peer, body, status, is_read)
    VALUES (${n.id}, 'out', ${to}, ${body}, 'sending', true) RETURNING id`;
  try {
    let res;
    if (prov === "twilio") res = await tw.sendSms((await twCfg())!, n.e164, to, body, await publicUrl());
    else {
      res = { sid: mock.sid("SMMOCK"), status: "delivered" };
      // A pretend contact replies so two-way texting can be tried in test mode.
      background((async () => {
        await new Promise((r) => setTimeout(r, 2500));
        await recordInboundSms({ to: n.e164, from: to, body: `Auto-reply from ${to}: got "${body.slice(0, 60)}"`, sid: mock.sid("SMMOCK") });
      })());
    }
    await sql`UPDATE tl.messages SET status=${res.status || "sent"}, provider_sid=${res.sid} WHERE id=${msg.id}`;
    const s = await getSettings();
    const segments = Math.max(1, Math.ceil(body.length / 153));
    await charge({ clientId: n.client_id, numberId: n.id, kind: "sms", cents: segments * +s.sms_out_cents, description: `SMS to ${to}` });
  } catch (e) {
    await sql`UPDATE tl.messages SET status='failed' WHERE id=${msg.id}`;
    throw e instanceof HttpError ? e : err(502, "The message couldn't be sent: " + (e as Error).message);
  }
  const [out] = await sql`SELECT * FROM tl.messages WHERE id=${msg.id}`;
  return out;
}

async function recordCall(o: { numberId: number; direction: string; peer: string; status?: string; sid?: string }) {
  const [c] = await sql`INSERT INTO tl.calls(number_id, direction, peer, status, provider_sid)
    VALUES (${o.numberId}, ${o.direction}, ${o.peer}, ${o.status || "ringing"}, ${o.sid ?? null}) RETURNING *`;
  return c;
}
async function finishCall(callId: number, o: { status?: string; durationSec?: number }) {
  const [c] = await sql`SELECT c.*, n.client_id FROM tl.calls c JOIN tl.numbers n ON n.id=c.number_id WHERE c.id=${callId}`;
  if (!c) return null;
  const dur = Math.max(0, Math.round(o.durationSec || 0));
  await sql`UPDATE tl.calls SET status=${o.status || "completed"}, duration_sec=${dur} WHERE id=${callId}`;
  if (!c.billed && dur > 0) {
    const mins = Math.ceil(dur / 60);
    const s = await getSettings();
    await charge({ clientId: c.client_id, numberId: c.number_id, kind: "call", cents: mins * +s.call_per_min_cents,
      description: `Call ${c.direction === "out" ? "to" : "from"} ${c.peer} (${mins} min)` });
    await sql`UPDATE tl.calls SET billed=true WHERE id=${callId}`;
  }
  const [out] = await sql`SELECT * FROM tl.calls WHERE id=${callId}`;
  return out;
}

// ---------------------------------------------------------------- app
type Env = { Variables: { user: User | null; sessionToken?: string } };
const app = new Hono<Env>().basePath("/trickline");

app.onError((e, c) => {
  const status = e instanceof HttpError ? e.status : 500;
  if (status >= 500 && !(e instanceof HttpError)) console.error(e);
  return c.json({ error: e instanceof HttpError ? e.message : "Something went wrong" }, status as any);
});

const security = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "Cache-Control": "no-store" };

// ---------- /api: session, JSON-only for writes
app.use("/api/*", async (c, next) => {
  for (const [k, v] of Object.entries(security)) c.header(k, v);
  if (["POST", "PUT", "PATCH"].includes(c.req.method) && !(c.req.header("content-type") || "").includes("application/json")) {
    return c.json({ error: "Expected JSON" }, 415);
  }
  const token = getCookie(c, "tl_session");
  c.set("user", null);
  if (token) {
    const [u] = await sql`SELECT u.id, u.email, u.name, u.company, u.role, u.verified, u.suspended
      FROM tl.sessions s JOIN tl.users u ON u.id=s.user_id WHERE s.token=${token} AND s.expires_at > now()`;
    if (u) { c.set("user", u as unknown as User); c.set("sessionToken", token); }
  }
  await next();
});
const body = async (c: Context) => { try { return await c.req.json(); } catch { return {}; } };
function requireRole(role?: string) {
  return async (c: Context<Env>, next: () => Promise<void>) => {
    const u = c.get("user");
    if (!u) return c.json({ error: "Not signed in" }, 401);
    if (u.suspended) return c.json({ error: "Account suspended" }, 403);
    if (role && u.role !== role) return c.json({ error: "Forbidden" }, 403);
    await next();
  };
}
async function signIn(c: Context, userId: number, role: string) {
  await sql`UPDATE tl.users SET last_login_at=now() WHERE id=${userId}`;
  c.header("Set-Cookie", cookie(await createSession(userId), SESSION_DAYS * 86400));
  return c.json({ role });
}
function validateAccount(b: any) {
  const name = String(b.name || "").trim(), email = String(b.email || "").toLowerCase().trim(), password = String(b.password || "");
  if (!name) throw err(400, "Enter your name");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err(400, "Enter a valid email address");
  if (password.length < 8) throw err(400, "Password must be at least 8 characters");
  return { name, email, password };
}

app.get("/api/health", (c) => c.json({ app: "trickline", hosted: true }));
app.get("/api/session", (c) => c.json({ user: c.get("user") }));

// First admin: needs the setup code (set as a secret on the server), so nobody else can claim the site.
app.get("/api/setup", async (c) => {
  const [a] = await sql`SELECT 1 FROM tl.users WHERE role='admin' LIMIT 1`;
  const s = await getSettings();
  return c.json({ needed: !a, signup: s.allow_signup === "1", business: s.business_name });
});
app.post("/api/setup", async (c) => {
  const [a] = await sql`SELECT 1 FROM tl.users WHERE role='admin' LIMIT 1`;
  if (a) throw err(403, "Setup is already done. Sign in instead.");
  const b = await body(c);
  // The code is a function secret (SETUP_CODE) or stored once in tl.config; it's deleted after use.
  const code = Deno.env.get("SETUP_CODE") || (await getConfig()).setup_code || "";
  const given = String(b.setupCode || "").trim().toUpperCase();
  if (!code || given.length !== code.length || !timingSafeEqual(Buffer.from(given), Buffer.from(code.toUpperCase()))) {
    throw err(403, "That setup code isn't right.");
  }
  const { name, email, password } = validateAccount(b);
  const [u] = await sql`INSERT INTO tl.users(email, name, password_hash, role, verified)
    VALUES (${email}, ${name}, ${hashPassword(password)}, 'admin', true) RETURNING id`;
  await setConfig({ setup_code: "" });
  return signIn(c, u.id, "admin");
});
app.post("/api/signup", async (c) => {
  const s = await getSettings();
  if (s.allow_signup !== "1") throw err(403, "Sign-ups are closed. Contact us for an account.");
  const b = await body(c);
  const { name, email, password } = validateAccount(b);
  const [exists] = await sql`SELECT 1 FROM tl.users WHERE email=${email}`;
  if (exists) throw err(409, "An account with that email already exists. Sign in instead.");
  const [u] = await sql`INSERT INTO tl.users(email, name, company, password_hash, role)
    VALUES (${email}, ${name}, ${String(b.company || "").trim() || null}, ${hashPassword(password)}, 'client') RETURNING id`;
  return signIn(c, u.id, "client");
});
app.post("/api/login", async (c) => {
  const ip = clientIp(c);
  const [f] = await sql`SELECT COUNT(*)::int AS n FROM tl.login_failures WHERE ip=${ip} AND at > now() - interval '15 minutes'`;
  if (f.n >= 10) return c.json({ error: "Too many wrong passwords. Wait 15 minutes and try again." }, 429);
  const b = await body(c);
  const [u] = await sql`SELECT * FROM tl.users WHERE email=${String(b.email || "").toLowerCase().trim()}`;
  if (!u || !checkPassword(String(b.password || ""), u.password_hash)) {
    await sql`INSERT INTO tl.login_failures(ip) VALUES (${ip})`;
    await sql`DELETE FROM tl.login_failures WHERE at < now() - interval '1 day'`;
    return c.json({ error: "Wrong email or password" }, 401);
  }
  if (u.suspended) return c.json({ error: "This account is suspended" }, 403);
  return signIn(c, u.id, u.role);
});
app.post("/api/logout", async (c) => {
  const t = c.get("sessionToken");
  if (t) await sql`DELETE FROM tl.sessions WHERE token=${t}`;
  c.header("Set-Cookie", cookie("", 0));
  return c.json({ ok: true });
});

// ================================================================ admin
const admin = new Hono<Env>();
admin.use("*", requireRole("admin"));
const cents = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Math.round(Number(v)));

admin.get("/overview", async (c) => {
  await runBillingCycle();
  const [o] = await sql`SELECT
    (SELECT COUNT(*)::int FROM tl.users WHERE role='client') AS clients,
    (SELECT COUNT(*)::int FROM tl.numbers WHERE status='assigned') AS "numbersAssigned",
    (SELECT COUNT(*)::int FROM tl.numbers WHERE status='in_stock') AS "numbersInStock",
    (SELECT COALESCE(SUM(price_monthly_cents),0)::int FROM tl.numbers WHERE status='assigned') AS "monthlyRevenueCents",
    (SELECT COALESCE(SUM(cost_monthly_cents),0)::int FROM tl.numbers WHERE status!='released') AS "monthlyCostCents",
    (SELECT COALESCE(SUM(amount_cents),0)::int FROM tl.ledger) AS "outstandingCents",
    (SELECT COUNT(*)::int FROM tl.messages WHERE created_at > now() - interval '30 days') AS "messages30d",
    (SELECT COUNT(*)::int FROM tl.calls WHERE created_at > now() - interval '30 days') AS "calls30d"`;
  return c.json({ provider: await providerName(), ...o });
});

admin.get("/clients", async (c) => c.json(await sql`SELECT u.id, u.email, u.name, u.company, u.verified, u.suspended, u.created_at,
    (SELECT COUNT(*)::int FROM tl.numbers n WHERE n.client_id=u.id AND n.status='assigned') AS numbers,
    (SELECT COALESCE(SUM(amount_cents),0)::int FROM tl.ledger l WHERE l.client_id=u.id) AS balance_cents
  FROM tl.users u WHERE role='client' ORDER BY u.id DESC`));
admin.post("/clients", async (c) => {
  const b = await body(c);
  if (!b.email || !b.name || !b.password) throw err(400, "Email, name and password are required");
  if (String(b.password).length < 8) throw err(400, "Password must be at least 8 characters");
  const email = String(b.email).toLowerCase().trim();
  const [exists] = await sql`SELECT 1 FROM tl.users WHERE email=${email}`;
  if (exists) throw err(409, "A user with that email already exists");
  const [u] = await sql`INSERT INTO tl.users(email, name, company, password_hash, role)
    VALUES (${email}, ${String(b.name).trim()}, ${b.company || null}, ${hashPassword(String(b.password))}, 'client') RETURNING id`;
  return c.json({ id: u.id });
});
admin.patch("/clients/:id", async (c) => {
  const id = +c.req.param("id");
  const b = await body(c);
  if (b.name !== undefined) await sql`UPDATE tl.users SET name=${b.name} WHERE id=${id} AND role='client'`;
  if (b.company !== undefined) await sql`UPDATE tl.users SET company=${b.company} WHERE id=${id} AND role='client'`;
  if (b.verified !== undefined) await sql`UPDATE tl.users SET verified=${!!b.verified} WHERE id=${id} AND role='client'`;
  if (b.suspended !== undefined) {
    await sql`UPDATE tl.users SET suspended=${!!b.suspended} WHERE id=${id} AND role='client'`;
    if (b.suspended) await sql`DELETE FROM tl.sessions WHERE user_id=${id}`;
  }
  if (b.password) {
    if (String(b.password).length < 8) throw err(400, "Password must be at least 8 characters");
    await sql`UPDATE tl.users SET password_hash=${hashPassword(String(b.password))} WHERE id=${id} AND role='client'`;
  }
  return c.json({ ok: true });
});
admin.post("/clients/:id/payments", async (c) => {
  const b = await body(c);
  const amount = cents(b.amountCents);
  if (!amount || amount <= 0) throw err(400, "Enter a payment amount");
  const id = +c.req.param("id");
  await charge({ clientId: id, kind: "payment", cents: -amount, description: b.note || "Payment received" });
  return c.json({ ok: true, balanceCents: await balanceOf(id) });
});
admin.get("/clients/:id/ledger", async (c) =>
  c.json(await sql`SELECT * FROM tl.ledger WHERE client_id=${+c.req.param("id")} ORDER BY id DESC LIMIT 500`));

admin.get("/numbers", async (c) => c.json(await sql`SELECT n.*, u.name AS client_name, u.email AS client_email
  FROM tl.numbers n LEFT JOIN tl.users u ON u.id=n.client_id WHERE n.status!='released' ORDER BY n.id DESC`));
admin.get("/numbers/search", async (c) => {
  const q = c.req.query();
  const o = { country: q.country || "AU", type: q.type || "mobile", areaCode: q.areaCode, contains: q.contains };
  const cfg = await twCfg();
  return c.json(cfg ? await tw.searchAvailable(cfg, { ...o, currency: (await getSettings()).currency }) : mock.searchAvailable(o));
});
admin.post("/numbers/buy", async (c) => {
  const b = await body(c);
  const e164 = String(b.e164 || ""), country = b.country || "AU", type = b.type || "mobile";
  if (!/^\+\d{6,15}$/.test(e164)) throw err(400, "Invalid number");
  const [have] = await sql`SELECT 1 FROM tl.numbers WHERE e164=${e164} AND status!='released'`;
  if (have) throw err(409, "You already own that number");
  const cfg = await twCfg();
  const { sid } = cfg ? await tw.buy(cfg, e164, country, await publicUrl()) : { sid: mock.sid("PNMOCK") };
  const s = await getSettings();
  await sql`DELETE FROM tl.numbers WHERE e164=${e164} AND status='released'`;
  const [n] = await sql`INSERT INTO tl.numbers(e164, country, locality, type, provider, provider_sid, cost_monthly_cents, price_monthly_cents)
    VALUES (${e164}, ${country}, ${b.locality || null}, ${type}, ${cfg ? "twilio" : "mock"}, ${sid},
      ${cents(b.costMonthlyCents) ?? 0}, ${cents(b.priceMonthlyCents) ?? +s.default_price_monthly_cents}) RETURNING *`;
  return c.json(n);
});
admin.patch("/numbers/:id", async (c) => {
  const id = +c.req.param("id");
  const b = await body(c);
  if (b.label !== undefined) await sql`UPDATE tl.numbers SET label=${b.label || null} WHERE id=${id}`;
  if (cents(b.priceMonthlyCents) !== undefined) await sql`UPDATE tl.numbers SET price_monthly_cents=${cents(b.priceMonthlyCents)!} WHERE id=${id}`;
  if (cents(b.costMonthlyCents) !== undefined) await sql`UPDATE tl.numbers SET cost_monthly_cents=${cents(b.costMonthlyCents)!} WHERE id=${id}`;
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${id}`;
  return c.json(n);
});
admin.post("/numbers/:id/assign", async (c) => {
  const b = await body(c);
  return c.json(await assignNumber(+c.req.param("id"), +b.clientId, cents(b.priceMonthlyCents)));
});
admin.post("/numbers/:id/unassign", async (c) => {
  await sql`UPDATE tl.numbers SET client_id=NULL, status='in_stock', assigned_at=NULL, next_bill_at=NULL WHERE id=${+c.req.param("id")}`;
  return c.json({ ok: true });
});
admin.delete("/numbers/:id", async (c) => {
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${+c.req.param("id")}`;
  if (!n) throw err(404, "Number not found");
  const cfg = await twCfg();
  if (n.provider === "twilio" && n.provider_sid) {
    if (!cfg) throw err(400, "Connect Twilio first, so the number can be released there too.");
    await tw.release(cfg, n.provider_sid);
  }
  await sql`UPDATE tl.numbers SET status='released', client_id=NULL, next_bill_at=NULL WHERE id=${n.id}`;
  return c.json({ ok: true });
});

admin.get("/activity", async (c) => c.json({
  messages: await sql`SELECT m.*, n.e164 FROM tl.messages m JOIN tl.numbers n ON n.id=m.number_id ORDER BY m.id DESC LIMIT 50`,
  calls: await sql`SELECT c.*, n.e164 FROM tl.calls c JOIN tl.numbers n ON n.id=c.number_id ORDER BY c.id DESC LIMIT 50`,
}));

admin.get("/settings", async (c) => c.json(await getSettings()));
admin.put("/settings", async (c) => {
  const b = await body(c);
  for (const [k, v] of Object.entries(b)) {
    if (!SETTING_KEYS.includes(k)) throw err(400, "Unknown setting " + k);
    await sql`INSERT INTO tl.settings(key, value) VALUES (${k}, ${String(v)}) ON CONFLICT (key) DO UPDATE SET value=excluded.value`;
  }
  return c.json(await getSettings());
});
admin.post("/billing/run", async (c) => c.json({ charged: await runBillingCycle(true) }));

// ----- test-mode tools
admin.post("/simulate/sms", async (c) => {
  if (await twCfg()) throw err(400, "Only available in test mode");
  const b = await body(c);
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${+b.numberId || 0}`;
  if (!n) throw err(404, "Number not found");
  const from = normalize(b.from || "+61400000000", n.country)!;
  return c.json(await recordInboundSms({ to: n.e164, from, body: b.body || "Hello from the simulator", sid: mock.sid("SMMOCK") }));
});
admin.post("/simulate/call", async (c) => {
  if (await twCfg()) throw err(400, "Only available in test mode");
  const b = await body(c);
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${+b.numberId || 0} AND status='assigned'`;
  if (!n) throw err(404, "Pick a number that is assigned to a client");
  return c.json(await recordCall({ numberId: n.id, direction: "in", peer: normalize(b.from || "+61400000000", n.country)!, status: "ringing" }));
});

// ----- phone service: connect Twilio
async function liveStatus() {
  const cfg = await twCfg();
  const [t] = await sql`SELECT
    (SELECT COUNT(*)::int FROM tl.numbers WHERE provider='mock' AND status!='released') AS numbers,
    EXISTS(SELECT 1 FROM tl.users WHERE email='demo@trickline.local') AS "demoClient"`;
  return {
    live: !!cfg, provider: cfg ? "twilio" : "mock", hosted: true,
    account: cfg ? { sid: cfg.accountSid, name: cfg.twilio_account_name || "", type: cfg.twilio_account_type || "" } : null,
    calling: !!(cfg?.apiKey && cfg?.apiSecret && cfg?.appSid),
    bundle: cfg ? { status: cfg.bundleSid ? "approved" : (cfg.twilio_bundle_status || "none"), sid: cfg.bundleSid || "", address: !!cfg.addressSid } : null,
    publicUrl: await publicUrl(), customUrl: "", tunnel: { status: "hosted", url: "", error: "" },
    testData: t,
  };
}
async function repointAll() {
  const cfg = await twCfg(), base = await publicUrl();
  if (!cfg || !base) return 0;
  const sids = (await sql`SELECT provider_sid FROM tl.numbers WHERE provider='twilio' AND status!='released' AND provider_sid IS NOT NULL`).map((r) => r.provider_sid);
  return await tw.repoint(cfg, base, sids);
}
admin.get("/live", async (c) => c.json(await liveStatus()));
admin.post("/live/connect", async (c) => {
  const b = await body(c);
  const accountSid = String(b.accountSid || "").trim(), authToken = String(b.authToken || "").trim();
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) throw err(400, "The Account SID starts with AC and is 34 characters long. Copy it from the Twilio Console home page.");
  if (!/^[0-9a-f]{32}$/i.test(authToken)) throw err(400, 'The Auth Token is 32 letters and numbers. Click "Show" next to it in the Twilio Console and copy it.');
  // Twilio will call us at the address this admin is using.
  const origin = (c.req.header("origin") || "").replace(/\/$/, "");
  if (/^https:\/\//.test(origin)) await setConfig({ public_url: origin });
  const prev = await getConfig();
  const r = await tw.setupAccount(accountSid, authToken, {
    accountSid: prev.twilio_account_sid, apiKey: prev.twilio_api_key, apiSecret: prev.twilio_api_secret, appSid: prev.twilio_app_sid,
  }, await publicUrl());
  await setConfig({
    twilio_account_sid: r.accountSid, twilio_auth_token: r.authToken, twilio_api_key: r.apiKey, twilio_api_secret: r.apiSecret,
    twilio_app_sid: r.appSid, twilio_bundle_sid: r.bundleSid, twilio_address_sid: r.addressSid,
    twilio_account_name: r.accountName, twilio_account_type: r.accountType, twilio_bundle_status: r.bundleStatus,
  });
  await repointAll().catch(() => 0);
  return c.json(await liveStatus());
});
admin.post("/live/disconnect", async (c) => {
  await setConfig({ twilio_account_sid: "", twilio_auth_token: "", twilio_api_key: "", twilio_api_secret: "", twilio_app_sid: "",
    twilio_bundle_sid: "", twilio_address_sid: "", twilio_account_name: "", twilio_account_type: "", twilio_bundle_status: "" });
  return c.json(await liveStatus());
});
admin.post("/live/recheck", async (c) => {
  const cfg = await twCfg();
  if (!cfg) throw err(400, "Connect your Twilio account first.");
  const r = await tw.checkCompliance(cfg);
  await setConfig({ twilio_bundle_sid: r.bundleSid, twilio_address_sid: r.addressSid, twilio_bundle_status: r.bundleStatus });
  await repointAll().catch(() => 0);
  return c.json(await liveStatus());
});
admin.post("/live/import", async (c) => {
  const cfg = await twCfg();
  if (!cfg) throw err(400, "Connect your Twilio account first.");
  const owned = await tw.listOwned(cfg);
  const s = await getSettings();
  let added = 0;
  for (const n of owned) {
    const [row] = await sql`SELECT id, status FROM tl.numbers WHERE e164=${n.e164}`;
    if (row && row.status !== "released") continue;
    if (row) await sql`DELETE FROM tl.numbers WHERE id=${row.id}`;
    const country = n.e164.startsWith("+61") ? "AU" : n.e164.startsWith("+44") ? "GB" : n.e164.startsWith("+1") ? "US" : "AU";
    const type = /^\+614|^\+447/.test(n.e164) ? "mobile" : "local";
    await sql`INSERT INTO tl.numbers(e164, country, locality, type, provider, provider_sid, price_monthly_cents)
      VALUES (${n.e164}, ${country}, ${type === "mobile" ? "Mobile" : ""}, ${type}, 'twilio', ${n.sid}, ${+s.default_price_monthly_cents})`;
    added++;
  }
  await repointAll().catch(() => 0);
  return c.json({ added, total: owned.length });
});
admin.post("/live/clear-test-data", async (c) => {
  const [r] = await sql`SELECT COUNT(*)::int AS n FROM tl.numbers WHERE provider='mock'`;
  await sql`DELETE FROM tl.numbers WHERE provider='mock'`;
  const demo = await sql`DELETE FROM tl.users WHERE email='demo@trickline.local' AND role='client' RETURNING id`;
  return c.json({ numbers: r.n, demoClient: demo.length > 0 });
});
// ----- Trickster link: a key that lets the Trickster apps read your numbers and the texts they receive
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
admin.get("/ext-key", async (c) => c.json({ set: !!(await getConfig()).ext_key_hash }));
admin.post("/ext-key", async (c) => {
  const key = "tlk_" + randomBytes(24).toString("base64url");
  await setConfig({ ext_key_hash: sha256(key) });
  return c.json({ key }); // shown once; only its fingerprint is kept
});
admin.delete("/ext-key", async (c) => { await setConfig({ ext_key_hash: "" }); return c.json({ ok: true }); });
app.route("/api/admin", admin);

// ================================================================ Trickster link (key in the Authorization header)
const ext = new Hono<Env>();
ext.use("*", async (c, next) => {
  const ip = "ext:" + clientIp(c);
  const [f] = await sql`SELECT COUNT(*)::int AS n FROM tl.login_failures WHERE ip=${ip} AND at > now() - interval '15 minutes'`;
  if (f.n >= 20) return c.json({ error: "Too many wrong keys. Wait 15 minutes." }, 429);
  const key = (c.req.header("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const want = (await getConfig()).ext_key_hash || "";
  const ok = !!want && !!key && timingSafeEqual(Buffer.from(sha256(key)), Buffer.from(want));
  if (!ok) {
    await sql`INSERT INTO tl.login_failures(ip) VALUES (${ip})`;
    return c.json({ error: want ? "That TrickLine key isn't right. Make a new one in TrickLine: Settings, Trickster link." : "No Trickster link key yet. Make one in TrickLine: Settings, Trickster link." }, 401);
  }
  await next();
});
ext.get("/ping", async (c) => {
  const s = await getSettings();
  return c.json({ ok: true, business: s.business_name, provider: await providerName() });
});
ext.get("/numbers", async (c) => c.json(await sql`SELECT n.e164, n.label, n.country, n.type, n.status, n.provider,
    u.name AS client_name,
    (SELECT MAX(m.created_at) FROM tl.messages m WHERE m.number_id=n.id AND m.direction='in') AS last_text_at
  FROM tl.numbers n LEFT JOIN tl.users u ON u.id=n.client_id WHERE n.status!='released' ORDER BY n.e164`));
// Texts your numbers received, newest first. ?number=+614... for one number; ?after=ID for only newer ones.
ext.get("/messages", async (c) => {
  const q = c.req.query();
  const after = Math.max(0, +(q.after || 0) || 0);
  const limit = Math.min(100, Math.max(1, +(q.limit || 30) || 30));
  const number = String(q.number || "").trim();
  if (number && !/^\+\d{6,15}$/.test(number)) throw err(400, "Use the number in +61… form");
  const rows = number
    ? await sql`SELECT m.id, n.e164 AS number, m.peer AS sender, m.body, m.created_at FROM tl.messages m JOIN tl.numbers n ON n.id=m.number_id
        WHERE n.e164=${number} AND n.status!='released' AND m.direction='in' AND m.id > ${after} ORDER BY m.id DESC LIMIT ${limit}`
    : await sql`SELECT m.id, n.e164 AS number, m.peer AS sender, m.body, m.created_at FROM tl.messages m JOIN tl.numbers n ON n.id=m.number_id
        WHERE n.status!='released' AND m.direction='in' AND m.id > ${after} ORDER BY m.id DESC LIMIT ${limit}`;
  return c.json(rows);
});
// Trickster names the number after the profile it's linked to, so you can see it in TrickLine too.
ext.post("/label", async (c) => {
  const b = await body(c);
  const e164 = String(b.number || "");
  const label = String(b.label ?? "").trim().slice(0, 80);
  const rows = await sql`UPDATE tl.numbers SET label=${label || null} WHERE e164=${e164} AND status!='released' RETURNING e164`;
  if (!rows.length) throw err(404, "That number isn't in TrickLine");
  return c.json({ ok: true });
});
app.route("/api/ext", ext);

// ================================================================ client (phone app)
const client = new Hono<Env>();
client.use("*", requireRole("client"));
const me = (c: Context<Env>) => c.get("user")!;

client.get("/me", async (c) => {
  await runBillingCycle();
  const u = me(c), s = await getSettings(), cfg = await twCfg();
  return c.json({
    user: u,
    numbers: await sql`SELECT id, e164, country, type, locality, label, price_monthly_cents, assigned_at, next_bill_at
      FROM tl.numbers WHERE client_id=${u.id} AND status='assigned' ORDER BY id`,
    balanceCents: await balanceOf(u.id),
    provider: cfg ? "twilio" : "mock",
    browserCalling: !!(cfg?.apiKey && cfg?.apiSecret && cfg?.appSid && await publicUrl()),
    business: { name: s.business_name, currency: s.currency, selfServe: s.self_serve === "1" },
    pricing: { smsOutCents: +s.sms_out_cents, smsInCents: +s.sms_in_cents, callPerMinCents: +s.call_per_min_cents },
  });
});
client.get("/threads", async (c) => {
  const n = await ownedNumber(me(c), +c.req.query("numberId")!);
  return c.json(await sql`SELECT m.peer, m.body, m.direction, m.created_at, m.status,
      (SELECT COUNT(*)::int FROM tl.messages x WHERE x.number_id=m.number_id AND x.peer=m.peer AND NOT x.is_read AND x.direction='in') AS unread
    FROM tl.messages m WHERE m.id IN (SELECT MAX(id) FROM tl.messages WHERE number_id=${n.id} GROUP BY peer) ORDER BY m.id DESC`);
});
client.get("/messages", async (c) => {
  const n = await ownedNumber(me(c), +c.req.query("numberId")!);
  return c.json(await sql`SELECT * FROM tl.messages WHERE number_id=${n.id} AND peer=${c.req.query("peer") || ""} ORDER BY id LIMIT 1000`);
});
client.post("/messages/read", async (c) => {
  const b = await body(c);
  const n = await ownedNumber(me(c), +b.numberId);
  await sql`UPDATE tl.messages SET is_read=true WHERE number_id=${n.id} AND peer=${String(b.peer || "")} AND direction='in'`;
  return c.json({ ok: true });
});
client.post("/messages", async (c) => {
  const b = await body(c);
  return c.json(await sendSms(me(c), +b.numberId, b.to, b.body));
});
client.get("/calls", async (c) => {
  const n = await ownedNumber(me(c), +c.req.query("numberId")!);
  return c.json(await sql`SELECT * FROM tl.calls WHERE number_id=${n.id} ORDER BY id DESC LIMIT 200`);
});
client.get("/voice/token", async (c) => {
  const cfg = await twCfg();
  const token = cfg && await publicUrl() ? await tw.voiceToken(cfg, `client_${me(c).id}`) : null;
  if (!token) throw err(400, "Browser calling is not configured");
  return c.json({ token });
});
// Test mode: the browser drives the call itself.
client.post("/calls/start", async (c) => {
  if (await twCfg()) throw err(400, "Use the voice SDK for live calls");
  const b = await body(c);
  const n = await ownedNumber(me(c), +b.numberId);
  if (isEmergency(b.to)) throw err(400, "Emergency calls are not supported on this line. Use a mobile or landline phone.");
  const to = normalize(b.to, n.country);
  if (!to) throw err(400, "That phone number doesn't look right");
  return c.json(await recordCall({ numberId: n.id, direction: "out", peer: to, status: "in-progress" }));
});
async function myCall(c: Context<Env>) {
  const [call] = await sql`SELECT c.* FROM tl.calls c JOIN tl.numbers n ON n.id=c.number_id WHERE c.id=${+c.req.param("id")} AND n.client_id=${me(c).id}`;
  if (!call) throw err(404, "Call not found");
  return call;
}
client.post("/calls/:id/answer", async (c) => {
  const call = await myCall(c);
  await sql`UPDATE tl.calls SET status='in-progress' WHERE id=${call.id}`;
  return c.json({ ok: true });
});
client.post("/calls/:id/end", async (c) => {
  if (await twCfg()) throw err(400, "Live calls are ended by the provider");
  const call = await myCall(c);
  const b = await body(c);
  const status = ["completed", "missed", "declined"].includes(b.status) ? b.status : "completed";
  return c.json(await finishCall(call.id, { status, durationSec: status === "completed" ? +b.durationSec || 0 : 0 }));
});
client.get("/billing", async (c) => c.json({
  balanceCents: await balanceOf(me(c).id),
  ledger: await sql`SELECT * FROM tl.ledger WHERE client_id=${me(c).id} ORDER BY id DESC LIMIT 200`,
}));
client.get("/store/search", async (c) => {
  const s = await getSettings();
  if (s.self_serve !== "1") throw err(403, "Contact us to get a new number");
  const q = c.req.query();
  const o = { country: q.country || "AU", type: q.type || "mobile", areaCode: q.areaCode, contains: q.contains, limit: 8 };
  const cfg = await twCfg();
  const list = cfg ? await tw.searchAvailable(cfg, o) : mock.searchAvailable(o);
  return c.json(list.map((n: any) => ({ ...n, costMonthlyCents: undefined, priceMonthlyCents: +s.default_price_monthly_cents })));
});
client.post("/store/rent", async (c) => {
  const s = await getSettings();
  if (s.self_serve !== "1") throw err(403, "Contact us to get a new number");
  if (!me(c).verified) throw err(403, "Your account needs to be verified before you can rent numbers. We'll be in touch.");
  const b = await body(c);
  const e164 = String(b.e164 || ""), country = b.country || "AU", type = b.type || "mobile";
  if (!/^\+\d{6,15}$/.test(e164)) throw err(400, "Invalid number");
  const [have] = await sql`SELECT 1 FROM tl.numbers WHERE e164=${e164} AND status!='released'`;
  if (have) throw err(409, "That number was just taken");
  const cfg = await twCfg();
  const { sid } = cfg ? await tw.buy(cfg, e164, country, await publicUrl()) : { sid: mock.sid("PNMOCK") };
  await sql`DELETE FROM tl.numbers WHERE e164=${e164} AND status='released'`;
  const [n] = await sql`INSERT INTO tl.numbers(e164, country, locality, type, provider, provider_sid, price_monthly_cents)
    VALUES (${e164}, ${country}, ${b.locality || null}, ${type}, ${cfg ? "twilio" : "mock"}, ${sid}, ${+s.default_price_monthly_cents}) RETURNING id`;
  return c.json(await assignNumber(n.id, me(c).id));
});
// The phone app asks for anything new every few seconds while it's open.
client.get("/updates", async (c) => {
  const u = me(c);
  const m = +(c.req.query("m") || 0), k = +(c.req.query("c") || 0);
  const [last] = await sql`SELECT
    (SELECT COALESCE(MAX(x.id),0)::int FROM tl.messages x JOIN tl.numbers n ON n.id=x.number_id WHERE n.client_id=${u.id}) AS m,
    (SELECT COALESCE(MAX(x.id),0)::int FROM tl.calls x JOIN tl.numbers n ON n.id=x.number_id WHERE n.client_id=${u.id}) AS c`;
  if (!m && !k) return c.json({ cursor: last, messages: [], calls: [] });
  return c.json({
    cursor: last,
    messages: await sql`SELECT x.* FROM tl.messages x JOIN tl.numbers n ON n.id=x.number_id
      WHERE n.client_id=${u.id} AND x.id > ${m} AND x.direction='in' ORDER BY x.id LIMIT 50`,
    calls: await sql`SELECT x.* FROM tl.calls x JOIN tl.numbers n ON n.id=x.number_id
      WHERE n.client_id=${u.id} AND x.id > ${k} ORDER BY x.id LIMIT 20`,
  });
});
app.route("/api/client", client);

// ================================================================ Twilio webhooks
const hooks = new Hono<Env>();
const xml = (c: Context, s: string) => c.body(s, 200, { "Content-Type": "text/xml" });
hooks.use("*", async (c, next) => {
  const cfg = await twCfg();
  if (!cfg) return c.body(null, 404);
  const form: Record<string, string> = {};
  for (const [k, v] of Object.entries(await c.req.parseBody())) if (typeof v === "string") form[k] = v;
  const u = new URL(c.req.url);
  const path = u.pathname.replace(/^\/trickline/, "") + u.search;
  const ok = await tw.validSignature(cfg.authToken, c.req.header("x-twilio-signature") || null, (await publicUrl()) + path, form);
  if (!ok) return c.text("Invalid signature", 403);
  (c as any).form = form;
  await next();
});
const F = (c: Context) => (c as any).form as Record<string, string>;

hooks.post("/twilio/sms", async (c) => {
  const f = F(c);
  await recordInboundSms({ to: f.To, from: f.From, body: f.Body, sid: f.MessageSid });
  return xml(c, tw.twiml.empty());
});
hooks.post("/twilio/sms/status", async (c) => {
  const f = F(c);
  await sql`UPDATE tl.messages SET status=${f.MessageStatus} WHERE provider_sid=${f.MessageSid}`;
  return c.body(null, 204);
});
// Someone rings one of your numbers: ring the client's phone app.
hooks.post("/twilio/voice/incoming", async (c) => {
  const f = F(c);
  const [n] = await sql`SELECT * FROM tl.numbers WHERE e164=${f.To} AND status='assigned'`;
  if (!n) return xml(c, tw.twiml.say("The number you have called is not in service."));
  const call = await recordCall({ numberId: n.id, direction: "in", peer: f.From, status: "ringing", sid: f.CallSid });
  return xml(c, tw.twiml.dialClient(`client_${n.client_id}`, `/webhooks/twilio/voice/dial-done?callId=${call.id}`));
});
// The client presses Call in the app.
hooks.post("/twilio/voice/outgoing", async (c) => {
  const f = F(c);
  const userId = +String(f.From || f.Caller || "").replace(/^client:/, "").replace(/^client_/, "");
  const [n] = await sql`SELECT * FROM tl.numbers WHERE id=${+f.NumberId || 0} AND client_id=${userId || 0} AND status='assigned'`;
  const [u] = await sql`SELECT suspended FROM tl.users WHERE id=${userId || 0}`;
  if (!n || !u || u.suspended) return xml(c, tw.twiml.say("This line is not available."));
  if (isEmergency(f.To)) return xml(c, tw.twiml.say("Emergency calls are not supported on this line. Please hang up and use a mobile or landline phone."));
  const to = normalize(f.To, n.country);
  if (!to) return xml(c, tw.twiml.say("That number could not be dialled."));
  const call = await recordCall({ numberId: n.id, direction: "out", peer: to, status: "in-progress", sid: f.CallSid });
  return xml(c, tw.twiml.dialNumber(to, n.e164, `/webhooks/twilio/voice/dial-done?callId=${call.id}`));
});
hooks.post("/twilio/voice/dial-done", async (c) => {
  const f = F(c);
  const callId = +(c.req.query("callId") || 0);
  const [call] = await sql`SELECT * FROM tl.calls WHERE id=${callId}`;
  if (call) {
    const missed = ["no-answer", "busy", "failed", "canceled"].includes(f.DialCallStatus);
    await finishCall(callId, { status: missed ? (call.direction === "in" ? "missed" : f.DialCallStatus) : "completed", durationSec: +f.DialCallDuration || 0 });
    if (missed && call.direction === "in") return xml(c, tw.twiml.say("The person you are calling is unavailable. Please try again later."));
  }
  return xml(c, tw.twiml.empty());
});
hooks.post("/twilio/voice/status", (c) => c.body(null, 204));
app.route("/webhooks", hooks);

Deno.serve(app.fetch);
