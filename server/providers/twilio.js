// Twilio provider: real numbers, SMS and browser calling (Twilio Voice JS SDK).
// cfg holds the keys saved in Settings (or .env); getPublicUrl() returns the app's current public address.
const twilio = require('twilio');

const WEBHOOKS = {
  sms: '/webhooks/twilio/sms',
  smsStatus: '/webhooks/twilio/sms/status',
  voiceIn: '/webhooks/twilio/voice/incoming',
  voiceOut: '/webhooks/twilio/voice/outgoing',
  voiceStatus: '/webhooks/twilio/voice/status',
};

function createTwilioProvider(cfg, getPublicUrl) {
  const client = twilio(cfg.accountSid, cfg.authToken);
  const hook = (p) => (getPublicUrl() ? `${getPublicUrl()}${p}` : undefined);

  return {
    name: 'twilio',
    get supportsBrowserCalling() { return Boolean(cfg.apiKey && cfg.apiSecret && cfg.appSid && getPublicUrl()); },
    get publicUrl() { return getPublicUrl(); },

    async searchAvailable({ country = 'AU', type = 'mobile', areaCode, contains, limit = 12 }) {
      const query = { limit, smsEnabled: type === 'mobile' ? true : undefined, voiceEnabled: true };
      if (areaCode) query.areaCode = areaCode;
      if (contains) query.contains = contains;
      for (const k of Object.keys(query)) if (query[k] === undefined) delete query[k];
      const list = client.availablePhoneNumbers(country);
      const rows = await (type === 'local' ? list.local : list.mobile).list(query);
      return rows.map((r) => ({
        e164: r.phoneNumber, country, type,
        locality: r.locality || r.region || (type === 'mobile' ? 'Mobile' : ''),
        costMonthlyCents: null, // Twilio's search doesn't return the price; enter it from twilio.com/pricing
      }));
    },

    async buy(e164, country) {
      const params = { phoneNumber: e164, smsUrl: hook(WEBHOOKS.sms), voiceUrl: hook(WEBHOOKS.voiceIn), statusCallback: hook(WEBHOOKS.voiceStatus) };
      // Australian (and many other) numbers need an approved regulatory bundle and address.
      if ((country || '').toUpperCase() === 'AU' || !country) {
        if (cfg.bundleSid) params.bundleSid = cfg.bundleSid;
        if (cfg.addressSid) params.addressSid = cfg.addressSid;
      }
      for (const k of Object.keys(params)) if (params[k] === undefined) delete params[k];
      try {
        const n = await client.incomingPhoneNumbers.create(params);
        return { sid: n.sid };
      } catch (e) {
        throw friendly(e);
      }
    },

    async release(providerSid) {
      await client.incomingPhoneNumbers(providerSid).remove();
      return true;
    },

    async sendSms({ from, to, body }) {
      try {
        const params = { from, to, body };
        if (hook(WEBHOOKS.smsStatus)) params.statusCallback = hook(WEBHOOKS.smsStatus);
        const m = await client.messages.create(params);
        return { sid: m.sid, status: m.status };
      } catch (e) {
        throw friendly(e);
      }
    },

    voiceToken(identity) {
      if (!this.supportsBrowserCalling) return null;
      const { AccessToken } = twilio.jwt;
      const token = new AccessToken(cfg.accountSid, cfg.apiKey, cfg.apiSecret, { identity, ttl: 3600 });
      token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: cfg.appSid, incomingAllow: true }));
      return token.toJwt();
    },

    validateWebhook(req) {
      const base = getPublicUrl();
      if (!base) return false;
      const sig = req.headers['x-twilio-signature'];
      return twilio.validateRequest(cfg.authToken, sig, base + req.originalUrl, req.body || {});
    },

    // Point the calling app and every number we own at our current public address.
    async repoint(numbers) {
      const url = getPublicUrl();
      if (!url) return { updated: 0 };
      if (cfg.appSid) {
        await client.applications(cfg.appSid).update({ voiceUrl: url + WEBHOOKS.voiceOut, voiceMethod: 'POST' });
      }
      let updated = 0;
      for (const n of numbers) {
        if (!n.provider_sid) continue;
        try {
          await client.incomingPhoneNumbers(n.provider_sid).update({
            smsUrl: url + WEBHOOKS.sms, smsMethod: 'POST',
            voiceUrl: url + WEBHOOKS.voiceIn, voiceMethod: 'POST',
            statusCallback: url + WEBHOOKS.voiceStatus,
          });
          updated++;
        } catch { /* number may have been released in the Twilio Console */ }
      }
      return { updated };
    },

    // Texts that arrived while TrickLine was closed (Twilio keeps them in its message log).
    async inboundSince(e164, since) {
      const rows = await client.messages.list({ to: e164, dateSentAfter: since, limit: 100 });
      return rows.filter((m) => m.direction === 'inbound').map((m) => ({ sid: m.sid, from: m.from, to: m.to, body: m.body, at: m.dateSent }));
    },

    async listOwned() {
      const rows = await client.incomingPhoneNumbers.list({ limit: 500 });
      return rows.map((r) => ({ sid: r.sid, e164: r.phoneNumber, friendlyName: r.friendlyName, sms: r.capabilities?.sms }));
    },

    twiml: twilio.twiml,
  };
}

// Turn Twilio's error codes into something a person can act on.
function friendly(e) {
  if (['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(e?.code)) {
    return Object.assign(new Error("Couldn't reach Twilio. Check this PC's internet connection and try again."), { status: 502 });
  }
  if (e?.status === 401) e = { ...e, code: 20003 };
  const msg = {
    21631: 'Twilio needs an approved Australian regulatory bundle before you can buy this number. Check Settings → Phone service.',
    21649: 'Twilio needs an approved regulatory bundle for this number type. Check Settings → Phone service.',
    21615: 'Twilio needs an address on your account for this number. Check Settings → Phone service.',
    21422: 'That number was just taken. Search again and pick another.',
    21404: 'Your Twilio account is still a trial. Upgrade it in the Twilio Console to buy numbers.',
    21608: 'Your Twilio account is still a trial, so it can only text numbers you have verified. Upgrade it in the Twilio Console.',
    21610: 'That person has replied STOP, so Twilio blocks texts to them.',
    21211: "That phone number doesn't look right.",
    20003: 'Twilio rejected your Account SID or Auth Token. Check them in Settings → Phone service.',
  }[e?.code];
  const err = new Error(msg || e?.message || String(e));
  err.status = e?.status && e.status < 500 ? 400 : 502;
  return err;
}

// ---------- first-time connection: checks the keys and sets up what TrickLine needs ----------
async function setupAccount({ accountSid, authToken, existing = {} }) {
  const client = twilio(accountSid, authToken);
  let account;
  try {
    account = await client.api.v2010.accounts(accountSid).fetch();
  } catch (e) {
    throw friendly(e);
  }
  const out = { accountSid, authToken, accountName: account.friendlyName, accountType: account.type, accountStatus: account.status };

  // API key + secret for browser calling (the secret is only shown once, so reuse the saved one when present).
  if (existing.apiKey && existing.apiSecret && existing.accountSid === accountSid) {
    out.apiKey = existing.apiKey; out.apiSecret = existing.apiSecret;
  } else {
    const key = await client.newKeys.create({ friendlyName: 'TrickLine' });
    out.apiKey = key.sid; out.apiSecret = key.secret;
  }

  // TwiML app that browser calls go through.
  let appSid = existing.accountSid === accountSid ? existing.appSid : null;
  if (appSid) {
    try { await client.applications(appSid).fetch(); } catch { appSid = null; }
  }
  if (!appSid) {
    const found = (await client.applications.list({ friendlyName: 'TrickLine', limit: 5 }))[0];
    appSid = found ? found.sid : (await client.applications.create({ friendlyName: 'TrickLine', voiceMethod: 'POST' })).sid;
  }
  out.appSid = appSid;

  Object.assign(out, await checkCompliance(client));
  return out;
}

// Finds an approved Australian bundle and address, or reports what's still pending.
async function checkCompliance(clientOrCfg) {
  const client = clientOrCfg.api ? clientOrCfg : twilio(clientOrCfg.accountSid, clientOrCfg.authToken);
  const out = { bundleSid: '', addressSid: '', bundleStatus: 'none' };
  try {
    const bundles = await client.numbers.v2.regulatoryCompliance.bundles.list({ isoCountry: 'AU', limit: 50 });
    const approved = bundles.filter((b) => b.status === 'twilio-approved');
    const pick = approved.find((b) => b.numberType === 'mobile') || approved[0];
    if (pick) { out.bundleSid = pick.sid; out.bundleStatus = 'approved'; }
    else if (bundles.some((b) => ['pending-review', 'in-review'].includes(b.status))) out.bundleStatus = 'pending';
    else if (bundles.some((b) => b.status === 'twilio-rejected')) out.bundleStatus = 'rejected';
    else if (bundles.some((b) => b.status === 'draft')) out.bundleStatus = 'draft';
  } catch { out.bundleStatus = 'unknown'; }
  try {
    const addrs = await client.addresses.list({ isoCountry: 'AU', limit: 20 });
    const a = addrs.find((x) => x.validated !== false) || addrs[0];
    if (a) out.addressSid = a.sid;
  } catch { /* optional */ }
  return out;
}

module.exports = { createTwilioProvider, setupAccount, checkCompliance, WEBHOOKS };
