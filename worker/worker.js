/**
 * Consideration Calendar — Cloudflare Worker (sign-in, sync and daily notifications)
 *
 * Paste this into a Worker in the Cloudflare dashboard. Nothing private belongs
 * in this file; everything specific to your setup is a binding or variable:
 *
 *   CONSIDERATION_KV   KV namespace binding. Holds accounts and encrypted data.
 *   ALLOWED_ORIGINS    Comma-separated sites allowed to call this Worker.
 *   GOOGLE_CLIENT_ID   Google OAuth client ID. Only needed for Google sign-in.
 *
 * Notifications also need a Cron Trigger that runs every 5 minutes. See README.md.
 *
 * Routes:
 *   GET  /, /ping              Health check
 *   GET  /auth/config          Google client ID for the sign-in button
 *   POST /auth/google          Verify a Google ID token, return the signing key
 *   POST /auth/register        Register a token account's signing key
 *   POST /auth/migrate         Move a token account to Google (one way)
 *   POST /auth/revokekeys      Sign a Google account out on every device
 *   GET  /storage/:id/profile  Read the encrypted copy  (signed)
 *   PUT  /storage/:id/profile  Write the encrypted copy (signed)
 *   PUT  /storage/:id/notify   Set what to notify about (signed)
 *   DELETE /storage/:id/notify Stop notifying            (signed)
 *   POST /storage/:id/test     Send a test notification  (signed)
 *
 * Account ids:
 *   google:{sub}    Google accounts
 *   c1{43 chars}    Token accounts: a fingerprint of the token, never the token
 *
 * KV keys:
 *   user:{id}:profile   Encrypted envelope
 *   key:{id}            Signing key
 *   notify:{id}         NOT encrypted, because this Worker has to act on it:
 *                       dates, time, timezone, ntfy server, topic and token.
 *                       It never holds names, reasons or kinds of reminder.
 *   sent:{id}           Day of the last notification, and the last failure
 *   migrated:{id}       Left behind when a token account moves to Google
 *   rl:{ip}, rl:{id}    Rate limits for sign-in and test notifications
 */

const HMAC_SALT      = 'consideration-hmac-v1';   // must match js/auth.js; never change after deployment
const E2E_FORMAT     = 'consideration-e2e-v1';    // must match js/app.js
const MAX_BODY       = 2 * 1024 * 1024;
const CLOCK_SKEW_MS  = 5 * 60 * 1000;
const AUTH_LIMIT     = 30;                        // sign-in requests per IP per hour
const STORAGE_LIMIT  = 120;                       // storage requests per IP per minute
const TEST_LIMIT     = 20;                        // test notifications per account per hour
const MAX_DATES      = 400;
const RETRY_MINUTES  = 60;                        // how late a missed or failed notification may still go out

const enc = new TextEncoder();

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

const isGoogleId = id => /^google:\d{10,30}$/.test(id);
const isTokenId  = id => /^c1[A-Za-z0-9_-]{43}$/.test(id);

const profileKey  = id => `user:${id}:profile`;
const signingKey  = id => `key:${id}`;
const migratedKey = id => `migrated:${id}`;
const notifyKey   = id => `notify:${id}`;
const sentKey     = id => `sent:${id}`;

// ── Rate limits ────────────────────────────────────────────────────────────

// Counted in KV, so it holds across Cloudflare locations.
async function limitHourly(kv, who, max, message) {
  const key = `rl:${who}`, now = Math.floor(Date.now() / 1000);
  let hits = [];
  try { hits = JSON.parse(await kv.get(key) || '[]').filter(t => t > now - 3600); } catch {}
  if (hits.length >= max) {
    throw new HttpError(429, message, { 'Retry-After': String(hits[0] + 3600 - now) });
  }
  hits.push(now);
  // KV refuses rapid writes to one key. That must not block a real sign-in.
  try { await kv.put(key, JSON.stringify(hits), { expirationTtl: 3600 }); } catch {}
}

// Storage: requests are signed, so this only damps floods. It is kept in memory
// to avoid spending a KV write on every sync.
const recent = new Map();
function limitStorage(ip) {
  const minute = Math.floor(Date.now() / 60000);
  const hit = recent.get(ip);
  if (hit?.minute === minute) {
    if (++hit.count > STORAGE_LIMIT) throw new HttpError(429, 'Too many requests. Try again in a minute.', { 'Retry-After': '60' });
    return;
  }
  if (recent.size > 5000) recent.clear();
  recent.set(ip, { minute, count: 1 });
}

// ── Request signing (mirrors js/auth.js) ───────────────────────────────────

async function verifySignature(request, secret, id, body) {
  const timestamp = request.headers.get('X-Timestamp') || '';
  const signature = request.headers.get('X-Signature') || '';
  if (!secret || !/^\d{1,16}$/.test(timestamp) || !signature) return false;
  if (Math.abs(Date.now() - Number(timestamp)) > CLOCK_SKEW_MS) return false;

  const hash    = hex(await crypto.subtle.digest('SHA-256', enc.encode(body)));
  const message = [request.method, new URL(request.url).pathname, id, timestamp, hash].join('\n');
  try {
    const material = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(HMAC_SALT), info: enc.encode('request-signing') },
      material, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, fromB64u(signature), enc.encode(message));
  } catch { return false; }
}

async function requireSignature(request, kv, id, body) {
  if (!await verifySignature(request, await kv.get(signingKey(id)), id, body)) throw new HttpError(401, 'Not authorized');
}

// Google accounts get a random signing key once Google has proved who they are.
// It can't be derived from the account id, which is not a secret.
async function mintKey(kv, id) {
  const existing = await kv.get(signingKey(id));
  if (existing) return existing;
  const key = hex(crypto.getRandomValues(new Uint8Array(32)));
  await kv.put(signingKey(id), key);
  return key;
}

// ── Google ID tokens (RS256) ───────────────────────────────────────────────

async function verifyGoogle(idToken, clientId) {
  const bad = new HttpError(401, 'Google sign-in was not accepted');
  if (!clientId) throw new HttpError(501, 'This Worker has no GOOGLE_CLIENT_ID');
  if (typeof idToken !== 'string') throw bad;
  const parts = idToken.split('.');
  if (parts.length !== 3) throw bad;

  let head, claims;
  try {
    [head, claims] = parts.slice(0, 2).map(p => JSON.parse(new TextDecoder().decode(fromB64u(p))));
  } catch { throw bad; }
  if (head.alg !== 'RS256' || claims.aud !== clientId) throw bad;
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw bad;
  if (!(claims.exp > Date.now() / 1000) || !isGoogleId(`google:${claims.sub}`)) throw bad;

  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs', { cf: { cacheTtl: 3600 } });
  if (!res.ok) throw new HttpError(502, 'Could not reach Google to check the sign-in');
  const jwk = (await res.json()).keys?.find(k => k.kid === head.kid);
  if (!jwk) throw bad;
  const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  let valid = false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, alg, false, ['verify']);
    valid = await crypto.subtle.verify(alg, key, fromB64u(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  } catch {}
  if (!valid) throw bad;

  return {
    id: `google:${claims.sub}`,
    profile: { name: claims.name || '', email: claims.email || '', picture: claims.picture || '' },
  };
}

// ── Bodies ─────────────────────────────────────────────────────────────────

async function readBody(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) throw new HttpError(413, 'Too large');
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'Too large');
  let data;
  try { data = JSON.parse(text); } catch {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Body must be a JSON object');
  return { text, data };
}

// Accept only an encrypted envelope, and keep only its known fields, so that
// readable entries can't end up in storage even if the app has a bug.
function cleanEnvelope(e) {
  const b64 = v => typeof v === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(v);
  const ok = e.format === E2E_FORMAT
    && /^[A-Za-z0-9_-]{8,64}$/.test(e.keyId || '')
    && Number.isFinite(e.wrapAt)
    && e.kdf?.name === 'PBKDF2-SHA256' && Number.isInteger(e.kdf.iter) && b64(e.kdf.salt)
    && b64(e.wrap?.iv) && b64(e.wrap?.ct) && b64(e.data?.iv) && b64(e.data?.ct);
  if (!ok) throw new HttpError(400, 'Only encrypted data is accepted');
  return {
    format: e.format, keyId: e.keyId, wrapAt: e.wrapAt,
    kdf: { name: e.kdf.name, iter: e.kdf.iter, salt: e.kdf.salt },
    wrap: { iv: e.wrap.iv, ct: e.wrap.ct },
    data: { iv: e.data.iv, ct: e.data.ct },
  };
}

// ── Routes ─────────────────────────────────────────────────────────────────

async function assertNotMigrated(kv, id) {
  if (await kv.get(migratedKey(id))) throw new HttpError(410, 'This account now uses Google sign-in');
}

async function handleAuth(path, request, env, kv) {
  const { text, data } = await readBody(request);

  if (path === '/auth/google') {
    const { id, profile } = await verifyGoogle(data.idToken, env.GOOGLE_CLIENT_ID);
    return { ok: true, id, profile, signingKey: await mintKey(kv, id) };
  }

  // The first registration wins. Only someone holding the token can derive
  // either value, and neither one reveals the token.
  if (path === '/auth/register') {
    const { id, signingKey: key } = data;
    if (!isTokenId(id || '') || !/^[0-9a-f]{64}$/.test(key || '')) throw new HttpError(400, 'Invalid registration');
    await assertNotMigrated(kv, id);
    const existing = await kv.get(signingKey(id));
    if (existing && existing !== key) throw new HttpError(409, 'Account already registered');
    if (!existing) await kv.put(signingKey(id), key);
    return { ok: true };
  }

  // Needs both a Google sign-in and a request signed by the token account. The
  // data moves still encrypted, so the passphrase keeps working.
  if (path === '/auth/migrate') {
    const from = data.id || '';
    if (!isTokenId(from)) throw new HttpError(400, 'Invalid account');
    await requireSignature(request, kv, from, text);
    const { id, profile } = await verifyGoogle(data.idToken, env.GOOGLE_CLIENT_ID);
    if (await kv.get(profileKey(id))) throw new HttpError(409, 'That Google account already has a calendar. Sign in with Google instead.');
    const envelope = await kv.get(profileKey(from));
    if (!envelope) throw new HttpError(404, 'Sync this account once before moving it to Google.');
    await kv.put(profileKey(id), envelope);
    const key = await mintKey(kv, id);
    await kv.put(migratedKey(from), '1');
    const notify = await kv.get(notifyKey(from)), sent = await kv.get(sentKey(from));
    if (notify) await kv.put(notifyKey(id), notify);
    if (sent) await kv.put(sentKey(id), sent);
    await kv.delete(notifyKey(from));
    await kv.delete(sentKey(from));
    await kv.delete(profileKey(from));
    await kv.delete(signingKey(from));
    return { ok: true, id, profile, signingKey: key };
  }

  if (path === '/auth/revokekeys') {
    const id = data.id || '';
    if (!isGoogleId(id)) throw new HttpError(400, 'Invalid account');
    await requireSignature(request, kv, id, text);
    await kv.delete(signingKey(id));
    return { ok: true };
  }

  throw new HttpError(404, 'Not found');
}

async function handleStorage(path, request, kv) {
  const match = path.match(/^\/storage\/([^/]+)\/(profile|notify|test)$/);
  let id = '';
  try { id = decodeURIComponent(match?.[1] || ''); } catch {}
  if (!isGoogleId(id) && !isTokenId(id)) throw new HttpError(404, 'Not found');
  if (isTokenId(id)) await assertNotMigrated(kv, id);
  if (match[2] !== 'profile') return handleNotify(match[2], id, request, kv);

  if (request.method === 'GET') {
    await requireSignature(request, kv, id, '');
    const value = await kv.get(profileKey(id));
    if (!value) throw new HttpError(404, 'Nothing synced yet');
    const notify = parse(await kv.get(notifyKey(id))), sent = parse(await kv.get(sentKey(id)));
    return { value: JSON.parse(value), notify: { rev: notify?.rev ?? '', error: sent?.error ?? '' } };
  }
  if (request.method === 'PUT') {
    const { text, data } = await readBody(request);
    await requireSignature(request, kv, id, text);
    await kv.put(profileKey(id), JSON.stringify(cleanEnvelope(data)));
    return { ok: true };
  }
  throw new HttpError(405, 'Method not allowed');
}

// ── Notifications (ntfy) ───────────────────────────────────────────────────
// The app works out the days, because only it can read the reminders. This
// Worker learns that something is due on a day, and never what.

const parse = text => { try { return JSON.parse(text); } catch { return null; } };
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

// The date and minute of the day in a timezone. Intl handles daylight saving.
function localTime(timeZone, now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}

// Keeps only the known fields, so nothing else can end up stored unencrypted.
function cleanNotify(n) {
  const bad = message => new HttpError(400, message);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(n.time || '')) throw bad('Choose a time');
  if (typeof n.tz !== 'string' || !n.tz) throw bad('Choose a timezone');
  try { localTime(n.tz, 0); } catch { throw bad('Unknown timezone'); }
  let server, url = '';
  try { server = new URL(n.server); } catch { throw bad('Enter the ntfy server’s address'); }
  if (server.protocol !== 'https:' || server.username || server.password) throw bad('The ntfy server’s address must start with https://');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(n.topic || '')) throw bad('The topic can only have letters, numbers, - and _, up to 64');
  if (typeof n.token !== 'string' || !/^[\x21-\x7e]{0,200}$/.test(n.token)) throw bad('That access token isn’t valid');
  try {
    const u = new URL(n.url);
    if (u.protocol === 'https:' || u.hostname === 'localhost') url = u.href.slice(0, 300);
  } catch { /* the notification just won't open the app */ }
  const dates = [...new Set(Array.isArray(n.dates) ? n.dates : [])].filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).sort().slice(0, MAX_DATES);
  const rev = /^[0-9a-f]{64}$/.test(n.rev || '') ? n.rev : '';
  return { time: n.time, tz: n.tz, server: (server.origin + server.pathname).replace(/\/+$/, ''), topic: n.topic, token: n.token, url, dates, rev };
}

// Resolves to '' if it was sent, or to what went wrong.
async function sendNtfy(n, message) {
  const headers = { 'Content-Type': 'application/json' };
  if (n.token) headers.Authorization = `Bearer ${n.token}`;
  const body = { topic: n.topic, title: 'Consideration', message, ...(n.url && { click: n.url }) };
  try {
    const res = await fetch(`${n.server}/`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (res.ok) return '';
    const why = parse((await res.text()).slice(0, 2000))?.error;
    return `ntfy answered with an error (HTTP ${res.status})${typeof why === 'string' ? `: ${why.slice(0, 120)}` : ''}`;
  } catch { return 'the ntfy server could not be reached'; }
}

async function handleNotify(route, id, request, kv) {
  const { method } = request;
  if (route === 'notify' && method === 'DELETE') {
    await requireSignature(request, kv, id, '');
    await kv.delete(notifyKey(id));
    await kv.delete(sentKey(id));
    return { ok: true };
  }
  if (method !== (route === 'notify' ? 'PUT' : 'POST')) throw new HttpError(405, 'Method not allowed');
  const { text, data } = await readBody(request);
  await requireSignature(request, kv, id, text);
  const next = cleanNotify(data);

  if (route === 'test') {
    await limitHourly(kv, id, TEST_LIMIT, 'Too many tests. Try again later.');
    const error = await sendNtfy(next, 'This is a test. Notifications are working.');
    if (error) throw new HttpError(502, `Not sent: ${error}`);
    return { ok: true };
  }

  // Something added for today after today's time waits for its next date. A
  // notification that was already due and failed is still tried again.
  const before = parse(await kv.get(notifyKey(id))), now = localTime(next.tz, Date.now());
  const wasDue = before && before.dates.includes(now.date) && before.skip !== now.date;
  next.skip = !wasDue && now.minute >= minutes(next.time) ? now.date : '';
  await kv.put(notifyKey(id), JSON.stringify(next));
  return { ok: true };
}

// Runs every few minutes. sent:{id} is a separate key so that this can never
// overwrite dates the app is saving at the same moment.
async function notifyAll(kv, time) {
  let cursor;
  do {
    const page = await kv.list({ prefix: 'notify:', cursor });
    for (const { name } of page.keys) {
      const id = name.slice('notify:'.length);
      try { await notifyOne(kv, id, time); } catch (e) { console.error('Notification failed:', e?.message); }
    }
    cursor = page.list_complete ? '' : page.cursor;
  } while (cursor);
}

async function notifyOne(kv, id, time) {
  const n = parse(await kv.get(notifyKey(id)));
  if (!n) return;
  const now = localTime(n.tz, time), late = now.minute - minutes(n.time);
  if (late < 0 || late >= RETRY_MINUTES || n.skip === now.date || !n.dates.includes(now.date)) return;
  const sent = parse(await kv.get(sentKey(id)));
  if (sent?.date === now.date) return;   // one a day at most
  const error = await sendNtfy(n, 'You have a reminder today.');
  await kv.put(sentKey(id), JSON.stringify(error ? { date: sent?.date ?? '', error: `${now.date}: ${error}` } : { date: now.date, error: '' }));
}

export default {
  async scheduled(event, env) {
    if (env.CONSIDERATION_KV) await notifyAll(env.CONSIDERATION_KV, event.scheduledTime);
  },

  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if ((path === '/' || path === '/ping') && request.method === 'GET') {
      return json({ ok: true, app: 'consideration-calendar' }, 200, { 'Access-Control-Allow-Origin': '*' });
    }

    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const origin  = request.headers.get('Origin') || '';
    if (!allowed.includes(origin)) return json({ error: 'Origin not allowed' }, 403, { Vary: 'Origin' });
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Timestamp, X-Signature',
      'Access-Control-Expose-Headers': 'Retry-After',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (path === '/auth/config' && request.method === 'GET') {
        return json({ googleClientId: env.GOOGLE_CLIENT_ID || '' }, 200, cors);
      }
      const kv = env.CONSIDERATION_KV;
      if (!kv) throw new HttpError(500, 'The CONSIDERATION_KV binding is missing');
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (path.startsWith('/auth/') && request.method === 'POST') {
        await limitHourly(kv, ip, AUTH_LIMIT, 'Too many sign-in attempts. Try again later.');
        return json(await handleAuth(path, request, env, kv), 200, cors);
      }
      if (path.startsWith('/storage/')) {
        limitStorage(ip);
        return json(await handleStorage(path, request, kv), 200, cors);
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status, { ...cors, ...e.extra });
      console.error('Unhandled error:', e?.message);
      return json({ error: 'Something went wrong' }, 500, cors);
    }
  },
};
