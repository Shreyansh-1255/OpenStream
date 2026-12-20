// Shared by the functions that need a logged-in user. The login token is the one /api/account/* hands out.
const crypto = require('crypto');

const RURL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
const RTOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const SECRET = process.env.ACCOUNT_SECRET || '';
const USER_RE = /^[a-z0-9_.-]{3,20}$/;
const ready = () => !!(RURL && RTOK && SECRET.length >= 16);

async function pipeline(cmds) {
  const r = await fetch(RURL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RTOK, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds.map(c => c.map(String))),
    signal: AbortSignal.timeout(6000),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(j)) throw new Error('redis pipeline: ' + r.status);
  return j.map(x => { if (x.error) throw new Error('redis: ' + x.error); return x.result; });
}
const hmac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

// returns the username when the "Bearer ..." header holds a valid, still-current login; otherwise null
async function verifyBearer(header) {
  const m = /^Bearer ([\w-]+\.[\w-]+)$/.exec(String(header || ''));
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  const good = hmac(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  let t; try { t = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (_) { return null; }
  if (!t || !USER_RE.test(t.u) || !(t.e > Date.now())) return null;
  const [res] = await pipeline([['HMGET', 'user:' + t.u, 'pw', 'tv']]);
  const [pw, tv] = res || [];
  return pw && (Number(tv) || 1) === t.v ? t.u : null;
}
// at most `max` calls per `windowSec` for this key (the key always expires)
async function allow(key, max, windowSec) {
  const [, n] = await pipeline([['SET', key, '0', 'EX', windowSec, 'NX'], ['INCR', key]]);
  return n <= max;
}
module.exports = { ready, verifyBearer, allow };
