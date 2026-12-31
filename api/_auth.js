// Sign-in check shared by the API (the underscore keeps Vercel from serving this file itself).
//
// People: /api/session (Google) or /api/sso-verify (SAR Systems Hub) proves who they are, then a random
// session token goes into an HttpOnly cookie. The database keeps only its SHA-256 hash, per environment.
// Data sync script: sends BATCH_SECRET in the x-batch-secret header, as it always has.
export const DB = 'sar-usa-ops';
// Staging and the live site read the same jobs and users from the database above. What the dashboard
// itself saves (sessions, bell status, comments) is kept apart, so trying things on staging never
// shows up on the live site.
export const STATE_DB = process.env.VERCEL_ENV === 'production' ? DB : 'sar-usa-ops-staging';
export const STATE_COLLECTIONS = new Set(['notification_state', 'shipment_comments']);
export const SESSIONS = 'api_sessions';
const COOKIE = '__Host-usa_ops_session';
const SESSION_MS = 12 * 60 * 60 * 1000;   // same 12 hours as the dashboard
const CHECK_MS = 60 * 1000;               // a sign-out or a deactivated user takes effect within a minute
const GOOGLE_CLIENT_ID = '127423832819-4on81rm4jsnttdoo10cathc1tb6giupb.apps.googleusercontent.com';
const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';

const enc = new TextEncoder();
const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async text => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const emailOf = v => String(v || '').toLowerCase().trim();

// ── Google sign-in: signature, audience, issuer, expiry, verified email ──
let certs = { keys: [], at: 0 };
async function googleKey(kid) {
  const find = () => certs.keys.find(k => k.kid === kid);
  if (!find() || Date.now() - certs.at > 6 * 60 * 60 * 1000) {
    const r = await fetch(GOOGLE_CERTS);
    if (!r.ok) throw new Error('Google keys: HTTP ' + r.status);
    certs = { keys: (await r.json()).keys || [], at: Date.now() };
  }
  return find();
}
// Returns the verified email, or null when the token is not a valid Google sign-in for this dashboard
export async function googleEmail(credential) {
  const parts = String(credential || '').split('.');
  if (parts.length !== 3) return null;
  let header, claims, signature;
  try {
    [header, claims] = parts.slice(0, 2).map(p => JSON.parse(new TextDecoder().decode(unb64(p))));
    signature = unb64(parts[2]);
  } catch (e) { return null; }
  if (!header || !claims || header.alg !== 'RS256') return null;
  const jwk = await googleKey(header.kid);
  if (!jwk) return null;
  const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, alg, false, ['verify']);
  if (!await crypto.subtle.verify(alg, key, signature, enc.encode(parts[0] + '.' + parts[1]))) return null;
  if (claims.aud !== GOOGLE_CLIENT_ID) return null;
  if (claims.iss !== 'accounts.google.com' && claims.iss !== 'https://accounts.google.com') return null;
  if (!(claims.exp > Date.now() / 1000) || claims.email_verified !== true) return null;
  return emailOf(claims.email) || null;
}

// ── Sessions ──
const sessions = client => client.db(STATE_DB).collection(SESSIONS);
const known = new Map();   // hash -> { user, expiresAt, at }
function tokenOf(req) {
  const hit = String(req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(COOKIE + '='));
  const token = hit ? hit.slice(COOKIE.length + 1) : '';
  return /^[0-9a-f]{64}$/.test(token) ? token : null;
}
function setCookie(res, token, seconds) {
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`);
}
export async function startSession(client, res, email) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32))), now = Date.now();
  await sessions(client).deleteMany({ expiresAt: { $lt: new Date(now) } });
  await sessions(client).insertOne({ _id: await sha256(token), email: emailOf(email), createdAt: new Date(now), expiresAt: new Date(now + SESSION_MS) });
  setCookie(res, token, SESSION_MS / 1000);
}
export async function sessionUser(client, req) {
  const token = tokenOf(req);
  if (!token) return null;
  const id = await sha256(token), now = Date.now(), hit = known.get(id);
  if (hit && now - hit.at < CHECK_MS && hit.expiresAt > now) return hit.user;
  known.delete(id);
  const s = await sessions(client).findOne({ _id: id });
  if (!s || !(new Date(s.expiresAt).getTime() > now)) return null;
  const user = await client.db(DB).collection('users').findOne({ email: s.email, active: true });
  if (!user) return null;
  if (known.size > 500) known.clear();
  known.set(id, { user, expiresAt: new Date(s.expiresAt).getTime(), at: now });
  return user;
}
export async function extendSession(client, req, res) {
  const token = tokenOf(req), id = await sha256(token);
  await sessions(client).updateOne({ _id: id }, { $set: { expiresAt: new Date(Date.now() + SESSION_MS) } });
  known.delete(id);
  setCookie(res, token, SESSION_MS / 1000);
}
export async function endSession(client, req, res) {
  const token = tokenOf(req);
  if (token) {
    const id = await sha256(token);
    known.delete(id);
    await sessions(client).deleteOne({ _id: id });
  }
  setCookie(res, '', 0);
}

// ── Data sync script ──
async function same(given, secret) {
  if (!given || !secret || typeof given !== 'string') return false;
  const [a, b] = await Promise.all([sha256(given), sha256(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
const isSyncScript = req => same(req.headers['x-batch-secret'], process.env.BATCH_SECRET);

// Who is calling: { user } for a signed-in person, { script: true } for the data sync,
// or null after answering 401. allowScript only where the sync writes its data.
export async function requireAccess(client, req, res, { allowScript = false } = {}) {
  if (allowScript && await isSyncScript(req)) return { script: true };
  const user = await sessionUser(client, req);
  if (user) return { user };
  // yes/no only, never a value: shows why a sync was refused
  console.warn('[auth] refused', JSON.stringify({
    path: String(req.url || '').split('?')[0],
    cookie: !!tokenOf(req),
    appsScript: /Google-Apps-Script/.test(req.headers['user-agent'] || ''),
    secretSent: !!req.headers['x-batch-secret'], secretSet: !!process.env.BATCH_SECRET,
  }));
  res.status(401).json({ error: 'Sign-in required' });
  return null;
}
