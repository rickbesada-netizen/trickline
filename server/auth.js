const crypto = require('crypto');
const { db } = require('./db');

const SESSION_DAYS = 30;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, saltHex, hashHex] = String(stored).split('$');
  if (!saltHex) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return want.length === hash.length && crypto.timingSafeEqual(want, hash);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token,user_id,expires_at) VALUES (?,?,?)')
    .run(token, userId, Date.now() + SESSION_DAYS * 864e5);
  return token;
}
function destroySession(token) { db.prepare('DELETE FROM sessions WHERE token=?').run(token); }

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setSessionCookie(req, res, token) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie',
    `tl_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`);
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'tl_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

// Attaches req.user when a valid session cookie is present.
function loadUser(req, _res, next) {
  const token = parseCookies(req.headers.cookie).tl_session;
  req.sessionToken = token;
  if (token) {
    const row = db.prepare(`SELECT u.id,u.email,u.name,u.company,u.role,u.verified,u.suspended
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?`).get(token, Date.now());
    if (row) req.user = row;
  }
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not signed in' });
    if (req.user.suspended) return res.status(403).json({ error: 'Account suspended' });
    if (role && req.user.role !== role) return res.status(403).json({ error: 'Forbidden' });
    next();
  };
}

// Blocks cross-site form posts: state-changing API calls must send JSON.
function requireJson(req, res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) {
    return res.status(415).json({ error: 'Expected JSON' });
  }
  next();
}

module.exports = {
  hashPassword, checkPassword, createSession, destroySession,
  setSessionCookie, clearSessionCookie, loadUser, requireRole, requireJson,
};
