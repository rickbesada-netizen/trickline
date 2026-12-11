// Twilio provider: real numbers, SMS and browser calling (Twilio Voice JS SDK).
const twilio = require('twilio');

function createTwilioProvider({ publicUrl }) {
  const {
    TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
    TWILIO_API_KEY, TWILIO_API_SECRET, TWILIO_TWIML_APP_SID,
    TWILIO_BUNDLE_SID, TWILIO_ADDRESS_SID,
  } = process.env;
  const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
  const hook = (p) => `${publicUrl}${p}`;

  return {
    name: 'twilio',
    supportsBrowserCalling: Boolean(TWILIO_API_KEY && TWILIO_API_SECRET && TWILIO_TWIML_APP_SID),

    async searchAvailable({ country = 'AU', type = 'mobile', areaCode, contains, limit = 12 }) {
      const query = { limit, smsEnabled: true, voiceEnabled: true };
      if (areaCode) query.areaCode = areaCode;
      if (contains) query.contains = contains;
      const list = client.availablePhoneNumbers(country);
      const rows = await (type === 'local' ? list.local : list.mobile).list(query);
      return rows.map((r) => ({
        e164: r.phoneNumber, country, type,
        locality: r.locality || r.region || (type === 'mobile' ? 'Mobile' : ''),
        costMonthlyCents: null, // see Twilio pricing for the country; set it in the admin panel
      }));
    },

    async buy(e164) {
      const params = {
        phoneNumber: e164,
        smsUrl: hook('/webhooks/twilio/sms'),
        voiceUrl: hook('/webhooks/twilio/voice/incoming'),
        statusCallback: hook('/webhooks/twilio/voice/status'),
      };
      // Australian (and many other) numbers need a regulatory bundle + address on your Twilio account.
      if (TWILIO_BUNDLE_SID) params.bundleSid = TWILIO_BUNDLE_SID;
      if (TWILIO_ADDRESS_SID) params.addressSid = TWILIO_ADDRESS_SID;
      const n = await client.incomingPhoneNumbers.create(params);
      return { sid: n.sid };
    },

    async release(providerSid) {
      await client.incomingPhoneNumbers(providerSid).remove();
      return true;
    },

    async sendSms({ from, to, body }) {
      const m = await client.messages.create({ from, to, body, statusCallback: hook('/webhooks/twilio/sms/status') });
      return { sid: m.sid, status: m.status };
    },

    voiceToken(identity) {
      if (!this.supportsBrowserCalling) return null;
      const { AccessToken } = twilio.jwt;
      const token = new AccessToken(TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, { identity, ttl: 3600 });
      token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: TWILIO_TWIML_APP_SID, incomingAllow: true }));
      return token.toJwt();
    },

    validateWebhook(req) {
      const sig = req.headers['x-twilio-signature'];
      return twilio.validateRequest(TWILIO_AUTH_TOKEN, sig, publicUrl + req.originalUrl, req.body || {});
    },

    twiml: twilio.twiml,
  };
}

module.exports = { createTwilioProvider };
