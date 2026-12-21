// Twilio over its REST API (no SDK needed): numbers, SMS, voice tokens, webhook signatures, TwiML.

export interface TwilioCfg {
  accountSid: string; authToken: string;
  apiKey?: string; apiSecret?: string; appSid?: string;
  bundleSid?: string; addressSid?: string;
}

export const WEBHOOKS = {
  sms: "/webhooks/twilio/sms",
  smsStatus: "/webhooks/twilio/sms/status",
  voiceIn: "/webhooks/twilio/voice/incoming",
  voiceOut: "/webhooks/twilio/voice/outgoing",
  voiceStatus: "/webhooks/twilio/voice/status",
};

const API = "https://api.twilio.com/2010-04-01";
const NUMBERS_API = "https://numbers.twilio.com/v2";
const PRICING_API = "https://pricing.twilio.com/v1";

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const FRIENDLY: Record<number, string> = {
  21631: "Twilio needs an approved Australian regulatory bundle before you can buy this number. Check Settings → Phone service.",
  21649: "Twilio needs an approved regulatory bundle for this number type. Check Settings → Phone service.",
  21615: "Twilio needs an address on your account for this number. Check Settings → Phone service.",
  21422: "That number was just taken. Search again and pick another.",
  21404: "Your Twilio account is still a trial. Upgrade it in the Twilio Console to buy numbers.",
  21608: "Your Twilio account is still a trial, so it can only text numbers you've verified. Upgrade it in the Twilio Console.",
  21610: "That person has replied STOP, so Twilio blocks texts to them.",
  21211: "That phone number doesn't look right.",
  20003: "Twilio rejected your Account SID or Auth Token. Check them and try again.",
  20404: "Twilio couldn't find that item. It may have been removed in the Twilio Console.",
};

async function call(cfg: TwilioCfg, method: string, url: string, params?: Record<string, string | undefined>) {
  const headers: Record<string, string> = { Authorization: "Basic " + btoa(`${cfg.accountSid}:${cfg.authToken}`) };
  let body: string | undefined;
  if (params && method !== "GET") {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") p.set(k, v);
    body = p.toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  } else if (params) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") p.set(k, v);
    const qs = p.toString();
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }
  let r: Response;
  try {
    r = await fetch(url, { method, headers, body });
  } catch {
    throw new HttpError(502, "Couldn't reach Twilio. Try again in a moment.");
  }
  if (r.status === 204) return {};
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const code = r.status === 401 ? 20003 : data.code;
    throw new HttpError(r.status < 500 ? 400 : 502, FRIENDLY[code] || data.message || `Twilio error ${r.status}`);
  }
  return data;
}
const acct = (cfg: TwilioCfg) => `${API}/Accounts/${cfg.accountSid}`;

// What Twilio charges per month for a number of this country and type. Twilio's number search
// doesn't include prices, so they come from its pricing service (cached for a few hours).
const cache = new Map<string, { at: number; value: any }>();
async function cached<T>(key: string, hours: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hours * 3600_000) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}
export async function numberPrice(cfg: TwilioCfg, country: string, type: string): Promise<{ cents: number; currency: string } | null> {
  try {
    const d = await cached(`price:${cfg.accountSid}:${country}`, 6, () => call(cfg, "GET", `${PRICING_API}/PhoneNumbers/Countries/${country}`));
    const want = type === "local" ? "local" : "mobile";
    const row = (d.phone_number_prices || []).find((p: any) => String(p.number_type).toLowerCase() === want);
    const amount = row ? Number(row.current_price ?? row.base_price) : NaN;
    if (!Number.isFinite(amount)) return null;
    return { cents: Math.round(amount * 100), currency: String(d.price_unit || "USD").toUpperCase() };
  } catch {
    return null; // prices are a nice extra; searching still works without them
  }
}
// Rough exchange rate (European Central Bank figures via frankfurter.app), so costs can show in your currency.
async function rate(from: string, to: string): Promise<number | null> {
  if (from === to) return 1;
  try {
    return await cached(`fx:${from}:${to}`, 12, async () => {
      const r = await fetch(`https://api.frankfurter.app/latest?from=${from}&to=${to}`, { signal: AbortSignal.timeout(5000) });
      const v = Number((await r.json()).rates?.[to]);
      if (!r.ok || !Number.isFinite(v)) throw new Error("no rate");
      return v;
    });
  } catch {
    return null;
  }
}

export async function searchAvailable(cfg: TwilioCfg, o: { country?: string; type?: string; areaCode?: string; contains?: string; limit?: number; currency?: string }) {
  const country = (o.country || "AU").toUpperCase();
  const kind = o.type === "local" ? "Local" : "Mobile";
  const [d, price] = await Promise.all([
    call(cfg, "GET", `${acct(cfg)}/AvailablePhoneNumbers/${country}/${kind}.json`, {
      PageSize: String(o.limit || 12), AreaCode: o.areaCode || undefined, Contains: o.contains || undefined,
      VoiceEnabled: "true", SmsEnabled: kind === "Mobile" ? "true" : undefined,
    }),
    numberPrice(cfg, country, o.type || "mobile"),
  ]);
  const local = (o.currency || "AUD").toUpperCase();
  const fx = price ? await rate(price.currency, local) : null;
  return (d.available_phone_numbers || []).map((n: any) => ({
    e164: n.phone_number, country, type: o.type === "local" ? "local" : "mobile",
    locality: n.locality || n.region || (kind === "Mobile" ? "Mobile" : ""),
    providerCostCents: price?.cents ?? null, providerCurrency: price?.currency ?? null,
    costMonthlyCents: price && fx ? Math.round(price.cents * fx) : null,   // roughly, in your currency
  }));
}

export async function buy(cfg: TwilioCfg, e164: string, country: string, base: string) {
  const au = !country || country.toUpperCase() === "AU";
  const d = await call(cfg, "POST", `${acct(cfg)}/IncomingPhoneNumbers.json`, {
    PhoneNumber: e164,
    SmsUrl: base ? base + WEBHOOKS.sms : undefined,
    VoiceUrl: base ? base + WEBHOOKS.voiceIn : undefined,
    StatusCallback: base ? base + WEBHOOKS.voiceStatus : undefined,
    BundleSid: au ? cfg.bundleSid : undefined,
    AddressSid: au ? cfg.addressSid : undefined,
  });
  return { sid: d.sid as string };
}

export async function release(cfg: TwilioCfg, sid: string) {
  await call(cfg, "DELETE", `${acct(cfg)}/IncomingPhoneNumbers/${sid}.json`);
}

export async function sendSms(cfg: TwilioCfg, from: string, to: string, body: string, base: string) {
  const d = await call(cfg, "POST", `${acct(cfg)}/Messages.json`, {
    From: from, To: to, Body: body, StatusCallback: base ? base + WEBHOOKS.smsStatus : undefined,
  });
  return { sid: d.sid as string, status: d.status as string };
}

export async function listOwned(cfg: TwilioCfg) {
  const d = await call(cfg, "GET", `${acct(cfg)}/IncomingPhoneNumbers.json`, { PageSize: "500" });
  return (d.incoming_phone_numbers || []).map((n: any) => ({ sid: n.sid as string, e164: n.phone_number as string }));
}

// Point the calling app and every number we own at our public address.
export async function repoint(cfg: TwilioCfg, base: string, sids: string[]) {
  if (cfg.appSid) await call(cfg, "POST", `${acct(cfg)}/Applications/${cfg.appSid}.json`, { VoiceUrl: base + WEBHOOKS.voiceOut, VoiceMethod: "POST" });
  let updated = 0;
  for (const sid of sids) {
    try {
      await call(cfg, "POST", `${acct(cfg)}/IncomingPhoneNumbers/${sid}.json`, {
        SmsUrl: base + WEBHOOKS.sms, SmsMethod: "POST", VoiceUrl: base + WEBHOOKS.voiceIn, VoiceMethod: "POST",
        StatusCallback: base + WEBHOOKS.voiceStatus,
      });
      updated++;
    } catch { /* released in the Console */ }
  }
  return updated;
}

// First-time connection: checks the keys and creates what TrickLine needs.
export async function setupAccount(accountSid: string, authToken: string, existing: Partial<TwilioCfg & { accountSid: string }>, base: string) {
  const cfg: TwilioCfg = { accountSid, authToken };
  const account = await call(cfg, "GET", `${API}/Accounts/${accountSid}.json`);
  const out: any = { accountSid, authToken, accountName: account.friendly_name, accountType: account.type };
  if (existing.accountSid === accountSid && existing.apiKey && existing.apiSecret) {
    out.apiKey = existing.apiKey; out.apiSecret = existing.apiSecret;
  } else {
    const key = await call(cfg, "POST", `${acct(cfg)}/Keys.json`, { FriendlyName: "TrickLine" });
    out.apiKey = key.sid; out.apiSecret = key.secret;
  }
  let appSid = existing.accountSid === accountSid ? existing.appSid : undefined;
  if (appSid) {
    try { await call(cfg, "GET", `${acct(cfg)}/Applications/${appSid}.json`); } catch { appSid = undefined; }
  }
  if (!appSid) {
    const found = (await call(cfg, "GET", `${acct(cfg)}/Applications.json`, { FriendlyName: "TrickLine" })).applications?.[0];
    appSid = found ? found.sid : (await call(cfg, "POST", `${acct(cfg)}/Applications.json`, {
      FriendlyName: "TrickLine", VoiceUrl: base ? base + WEBHOOKS.voiceOut : undefined, VoiceMethod: "POST",
    })).sid;
  }
  out.appSid = appSid;
  Object.assign(out, await checkCompliance(cfg));
  return out;
}

export async function checkCompliance(cfg: TwilioCfg) {
  const out = { bundleSid: "", addressSid: "", bundleStatus: "none" };
  try {
    const d = await call(cfg, "GET", `${NUMBERS_API}/RegulatoryCompliance/Bundles`, { IsoCountry: "AU", PageSize: "50" });
    const bundles = d.results || [];
    const approved = bundles.filter((b: any) => b.status === "twilio-approved");
    const pick = approved.find((b: any) => b.number_type === "mobile") || approved[0];
    if (pick) { out.bundleSid = pick.sid; out.bundleStatus = "approved"; }
    else if (bundles.some((b: any) => ["pending-review", "in-review"].includes(b.status))) out.bundleStatus = "pending";
    else if (bundles.some((b: any) => b.status === "twilio-rejected")) out.bundleStatus = "rejected";
    else if (bundles.some((b: any) => b.status === "draft")) out.bundleStatus = "draft";
  } catch { out.bundleStatus = "unknown"; }
  try {
    const d = await call(cfg, "GET", `${acct(cfg)}/Addresses.json`, { IsoCountry: "AU" });
    const a = (d.addresses || []).find((x: any) => x.validated !== false) || d.addresses?.[0];
    if (a) out.addressSid = a.sid;
  } catch { /* optional */ }
  return out;
}

// ---------- crypto helpers ----------
const enc = new TextEncoder();
function b64url(bytes: Uint8Array | string) {
  const s = typeof bytes === "string" ? btoa(unescape(encodeURIComponent(bytes))) : btoa(String.fromCharCode(...bytes));
  return s.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}
async function hmac(alg: "SHA-1" | "SHA-256", key: string, data: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: alg }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

// Access token for the Twilio Voice JS SDK in the phone app.
export async function voiceToken(cfg: TwilioCfg, identity: string) {
  if (!cfg.apiKey || !cfg.apiSecret || !cfg.appSid) return null;
  const now = Math.floor(Date.now() / 1000);
  const header = { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" };
  const payload = {
    jti: `${cfg.apiKey}-${now}`, iss: cfg.apiKey, sub: cfg.accountSid, iat: now, nbf: now, exp: now + 3600,
    grants: { identity, voice: { incoming: { allow: true }, outgoing: { application_sid: cfg.appSid } } },
  };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${unsigned}.${b64url(await hmac("SHA-256", cfg.apiSecret, unsigned))}`;
}

// Twilio signs each webhook: HMAC-SHA1 of the full URL plus the sorted form fields.
export async function validSignature(authToken: string, signature: string | null, url: string, params: Record<string, string>) {
  if (!signature) return false;
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const expected = btoa(String.fromCharCode(...await hmac("SHA-1", authToken, data)));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// ---------- TwiML ----------
const x = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));
export const twiml = {
  say: (text: string) => `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${x(text)}</Say></Response>`,
  empty: () => `<?xml version="1.0" encoding="UTF-8"?><Response/>`,
  dialClient: (identity: string, action: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="25" action="${x(action)}"><Client>${x(identity)}</Client></Dial></Response>`,
  dialNumber: (to: string, callerId: string, action: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Response><Dial callerId="${x(callerId)}" action="${x(action)}"><Number>${x(to)}</Number></Dial></Response>`,
};
