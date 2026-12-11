// Mock telecom provider: lets the whole platform run with no Twilio account.
// Numbers are fake, SMS "delivers" instantly, and a pretend contact replies.
const crypto = require('crypto');

const sid = (p) => p + crypto.randomBytes(12).toString('hex');
const digits = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

const AU_CITIES = ['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Adelaide', 'Canberra', 'Gold Coast'];
const US_CITIES = ['New York', 'Los Angeles', 'Chicago', 'Austin', 'Miami', 'Seattle'];
const UK_CITIES = ['London', 'Manchester', 'Birmingham', 'Leeds'];

function fakeNumber(country, type, areaCode) {
  switch (country) {
    case 'AU':
      if (type === 'local') return `+61${areaCode || ['2', '3', '7', '8'][Math.floor(Math.random() * 4)]}${digits(8)}`;
      return `+614${digits(8)}`;
    case 'GB':
      return type === 'local' ? `+44${areaCode || '20'}${digits(8)}` : `+447${digits(9)}`;
    case 'CA':
    case 'US':
    default: {
      const ac = areaCode || ['212', '310', '512', '305', '206'][Math.floor(Math.random() * 5)];
      return `+1${ac}${2 + Math.floor(Math.random() * 8)}${digits(6)}`;
    }
  }
}

function createMockProvider({ onInboundSms }) {
  return {
    name: 'mock',
    supportsBrowserCalling: false,

    async searchAvailable({ country = 'AU', type = 'mobile', areaCode, contains, limit = 12 }) {
      const cities = country === 'AU' ? AU_CITIES : country === 'GB' ? UK_CITIES : US_CITIES;
      const out = [];
      let guard = 0;
      while (out.length < limit && guard++ < 500) {
        let e164 = fakeNumber(country, type, areaCode);
        if (contains) {
          const c = String(contains).replace(/\D/g, '');
          if (c) e164 = e164.slice(0, e164.length - c.length) + c;
        }
        if (!out.some((n) => n.e164 === e164)) {
          out.push({
            e164, country, type,
            locality: type === 'mobile' ? 'Mobile' : cities[Math.floor(Math.random() * cities.length)],
            costMonthlyCents: country === 'AU' ? (type === 'mobile' ? 650 : 300) : 115,
          });
        }
      }
      return out;
    },

    async buy(e164) { return { sid: sid('PNMOCK') }; },
    async release() { return true; },

    async sendSms({ from, to, body }) {
      const messageSid = sid('SMMOCK');
      // Simulated contact replies a couple of seconds later so you can test two-way messaging.
      setTimeout(() => {
        onInboundSms({ to: from, from: to, body: `Auto-reply from ${to}: got "${String(body).slice(0, 60)}"`, sid: sid('SMMOCK') });
      }, 2500);
      return { sid: messageSid, status: 'delivered' };
    },

    voiceToken() { return null; },
    validateWebhook() { return true; },
  };
}

module.exports = { createMockProvider };
