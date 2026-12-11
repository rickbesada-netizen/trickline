// Twilio webhooks: inbound SMS, delivery status, inbound/outbound voice.
const express = require('express');
const { db } = require('../db');
const core = require('../core');

module.exports = function webhookRoutes(provider) {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false }));
  r.use((req, res, next) => {
    if (provider.name !== 'twilio') return res.status(404).end();
    if (!provider.validateWebhook(req)) return res.status(403).send('Invalid signature');
    next();
  });
  const xml = (res, twiml) => res.type('text/xml').send(twiml.toString());
  const VoiceResponse = () => new provider.twiml.VoiceResponse();

  r.post('/twilio/sms', (req, res) => {
    const { From, To, Body, MessageSid } = req.body;
    core.recordInboundSms({ to: To, from: From, body: Body, sid: MessageSid });
    xml(res, new provider.twiml.MessagingResponse());
  });

  r.post('/twilio/sms/status', (req, res) => {
    const { MessageSid, MessageStatus } = req.body;
    db.prepare('UPDATE messages SET status=? WHERE provider_sid=?').run(MessageStatus, MessageSid);
    res.status(204).end();
  });

  // Someone rings one of your numbers -> ring the client's browser/app.
  r.post('/twilio/voice/incoming', (req, res) => {
    const { To, From, CallSid } = req.body;
    const vr = VoiceResponse();
    const n = db.prepare("SELECT * FROM numbers WHERE e164=? AND status='assigned'").get(To);
    if (!n) { vr.say('The number you have called is not in service.'); return xml(res, vr); }
    const call = core.recordCall({ numberId: n.id, direction: 'in', peer: From, status: 'ringing', sid: CallSid });
    core.push(n.client_id, 'incoming_call', call);
    const dial = vr.dial({ timeout: 25, action: `/webhooks/twilio/voice/dial-done?callId=${call.id}` });
    dial.client(`client_${n.client_id}`);
    xml(res, vr);
  });

  // Client presses Call in the app -> TwiML App hits this URL.
  r.post('/twilio/voice/outgoing', (req, res) => {
    const vr = VoiceResponse();
    const identity = String(req.body.From || req.body.Caller || '').replace(/^client:/, '');
    const userId = +identity.replace(/^client_/, '');
    const n = db.prepare("SELECT * FROM numbers WHERE id=? AND client_id=? AND status='assigned'").get(+req.body.NumberId, userId);
    const user = db.prepare('SELECT suspended FROM users WHERE id=?').get(userId);
    if (!n || !user || user.suspended) { vr.say('This line is not available.'); return xml(res, vr); }
    if (core.isEmergency(req.body.To)) {
      vr.say('Emergency calls are not supported on this line. Please hang up and use a mobile or landline phone.');
      return xml(res, vr);
    }
    const to = core.normalize(req.body.To, n.country);
    if (!to) { vr.say('That number could not be dialled.'); return xml(res, vr); }
    const call = core.recordCall({ numberId: n.id, direction: 'out', peer: to, status: 'in-progress', sid: req.body.CallSid });
    const dial = vr.dial({ callerId: n.e164, action: `/webhooks/twilio/voice/dial-done?callId=${call.id}` });
    dial.number(to);
    xml(res, vr);
  });

  r.post('/twilio/voice/dial-done', (req, res) => {
    const { DialCallStatus, DialCallDuration } = req.body;
    const callId = +req.query.callId;
    const call = db.prepare('SELECT * FROM calls WHERE id=?').get(callId);
    const vr = VoiceResponse();
    if (call) {
      const missed = ['no-answer', 'busy', 'failed', 'canceled'].includes(DialCallStatus);
      core.finishCall(callId, { status: missed ? (call.direction === 'in' ? 'missed' : DialCallStatus) : 'completed', durationSec: +DialCallDuration || 0 });
      if (missed && call.direction === 'in') vr.say('The person you are calling is unavailable. Please try again later.');
    }
    xml(res, vr);
  });

  r.post('/twilio/voice/status', (_req, res) => res.status(204).end());

  return r;
};
