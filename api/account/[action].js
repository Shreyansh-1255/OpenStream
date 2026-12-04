// OpenStream accounts: username + password (no email). One serverless function for every /api/account/<action>.
// Storage: Upstash Redis (REST). Needed environment variables on Vercel:
//   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN   (or KV_REST_API_URL + KV_REST_API_TOKEN, set by the Upstash integration)
//   ACCOUNT_SECRET  (a long random string; signs the login tokens)
const crypto = require('crypto');

const RURL = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
const RTOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const SECRET = process.env.ACCOUNT_SECRET || '';

const USER_RE = /^[a-z0-9_.-]{3,20}$/;
// a profile picture is just a link (https, no login inside it, no spaces); '' means "no picture"
function cleanAvatar(v) {
  v = String(v == null ? '' : v).trim();
  if (!v || v.length > 500 || /\s/.test(v)) return '';
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && u.hostname.includes('.') && u.href.length <= 500 ? u.href : ''; }
  catch (_) { return ''; }
}
const TOKEN_DAYS = 90;
const MAX_DATA_BYTES = 200 * 1024;

/* ---------------- Redis (Upstash REST) ---------------- */
async function redis(...cmd) {
  const r = await fetch(RURL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RTOK, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd.map(String)),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error('redis: ' + (j.error || r.status));
  return j.result;
}
async function pipeline(cmds) {
  const r = await fetch(RURL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RTOK, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds.map(c => c.map(String))),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(j)) throw new Error('redis pipeline: ' + r.status);
  return j.map(x => { if (x.error) throw new Error('redis: ' + x.error); return x.result; });
}
// at most `max` tries per `windowSec` for this key (the key always gets an expiry, so nobody is locked out forever)
async function allow(key, max, windowSec) {
  const [, n] = await pipeline([['SET', key, '0', 'EX', windowSec, 'NX'], ['INCR', key]]);
  return n <= max;
}

/* ---------------- passwords + tokens ---------------- */
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? no(e) : ok(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return 'scrypt$' + salt.toString('base64') + '$' + (await scrypt(pw, salt)).toString('base64');
}
async function checkPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') { await scrypt(pw, Buffer.alloc(16)); return false; } // same work for unknown users
  const want = Buffer.from(parts[2], 'base64');
  const got = await scrypt(pw, Buffer.from(parts[1], 'base64'));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
const b64u = b => Buffer.from(b).toString('base64url');
const hmac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
function signToken(username, tv) {
  const body = b64u(JSON.stringify({ u: username, v: tv, e: Date.now() + TOKEN_DAYS * 864e5 }));
  return body + '.' + hmac(body);
}
function readToken(h) {
  const m = /^Bearer ([\w-]+\.[\w-]+)$/.exec(String(h || ''));
  if (!m) return null;
  const [body, sig] = m[1].split('.');
  const good = hmac(body);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const t = JSON.parse(Buffer.from(body, 'base64url').toString()); return t && USER_RE.test(t.u) && t.e > Date.now() ? t : null; }
  catch (_) { return null; }
}

/* ---------------- cloud data: never trust the client, keep only known fields ---------------- */
function cleanData(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const str = (v, n) => (typeof v === 'string' || typeof v === 'number') ? String(v).slice(0, n || 500) : '';
  const watchlist = (Array.isArray(d.watchlist) ? d.watchlist : []).slice(0, 1000).map(x => {
    if (!x || typeof x.id !== 'string' || !/^[\w:.-]{1,80}$/.test(x.id) || (x.type !== 'movie' && x.type !== 'series')) return null;
    return { id: x.id, type: x.type, name: str(x.name), poster: /^https?:\/\//i.test(x.poster || '') ? str(x.poster, 800) : '', year: str(x.year, 20), rating: str(x.rating, 10), savedAt: str(x.savedAt, 40) };
  }).filter(Boolean);
  const arr = v => Array.isArray(v) ? v.filter(s => typeof s === 'string').slice(0, 20).map(s => s.slice(0, 40)) : null;
  const addons = (Array.isArray(d.addons) ? d.addons : []).slice(0, 50).map(a => {
    if (!a || typeof a.base !== 'string' || !/^https?:\/\/[^\s]{1,1000}$/i.test(a.base)) return null;
    const q = typeof a.query === 'string' && a.query.length <= 1000 && (a.query === '' || a.query[0] === '?') ? a.query : '';
    return { name: str(a.name, 60) || 'Addon', base: a.base, query: q, types: arr(a.types), idPrefixes: arr(a.idPrefixes), addedAt: Number.isFinite(+a.addedAt) ? +a.addedAt : 0 };
  }).filter(Boolean);
  const deleted = {};
  Object.entries(d.deleted && typeof d.deleted === 'object' ? d.deleted : {}).slice(0, 500).forEach(([k, v]) => {
    if (/^[wa]\|.{1,600}$/.test(k) && Number.isFinite(+v) && +v > 0) deleted[k] = +v;
  });
  const s = d.settings && typeof d.settings === 'object' ? d.settings : {};
  const player = {}; // chosen player per kind of device, e.g. { android: 'mpv', ios: 'outplayer' }
  Object.entries(s.player && typeof s.player === 'object' ? s.player : {}).slice(0, 5).forEach(([k, v]) => {
    if (/^[a-z]{2,10}$/.test(k) && typeof v === 'string' && /^[a-z0-9_-]{1,20}$/.test(v)) player[k] = v;
  });
  const recent = (Array.isArray(d.recent) ? d.recent : []).filter(x => typeof x === 'string' && x.trim()).slice(0, 10).map(x => x.slice(0, 100));
  return {
    watchlist, addons, deleted,
    settings: { playableOnly: typeof s.playableOnly === 'boolean' ? s.playableOnly : true, player },
    settingsAt: Number.isFinite(+d.settingsAt) ? +d.settingsAt : 0,
    recent, recentAt: Number.isFinite(+d.recentAt) ? +d.recentAt : 0,
  };
}

// compare-and-set: write only if the stored version is still the one the client started from
const PUT_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1, 0} end
local cur = tonumber(redis.call('HGET', KEYS[1], 'version') or '0') or 0
if cur ~= tonumber(ARGV[1]) then return {0, cur} end
redis.call('HSET', KEYS[1], 'data', ARGV[2], 'version', cur + 1)
return {1, cur + 1}`;

/* ---------------- the handler ---------------- */
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const send = (code, obj) => res.status(code).json(obj);
  const fail = (code, msg) => send(code, { error: msg });
  const action = String((req.query && req.query.action) || '');
  const method = req.method;
  const ready = !!(RURL && RTOK && SECRET.length >= 16);

  if (action === 'status') {
    if (method !== 'GET') return fail(405, 'Use GET.');
    return ready ? send(200, { ok: true }) : fail(503, 'Accounts are not set up yet.');
  }
  if (!ready) return fail(503, 'Accounts are not set up yet.');
  if (!(action === 'data' ? (method === 'GET' || method === 'PUT') : method === 'POST')) return fail(405, 'Wrong request method.');

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
  if (!body || typeof body !== 'object') body = {};
  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown').split(',')[0].trim();

  try {
    /* ---- signup ---- */
    if (action === 'signup') {
      const u = String(body.username || '').trim().toLowerCase(), p = body.password;
      if (!USER_RE.test(u)) return fail(400, 'Username: 3 to 20 characters, using letters, numbers, dot, underscore or dash.');
      if (typeof p !== 'string' || p.length < 8 || p.length > 128) return fail(400, 'The password needs 8 to 128 characters.');
      if (!(await allow('rl:signup:' + ip, 8, 3600))) return fail(429, 'Too many new accounts from this network. Try again in an hour.');
      const made = await redis('HSETNX', 'user:' + u, 'pw', await hashPassword(p));
      if (Number(made) !== 1) return fail(409, 'That username is taken. Try another one.');
      const avatar = cleanAvatar(body.avatar);
      await redis('HSET', 'user:' + u, 'avatar', avatar, 'version', 0, 'tv', 1, 'created', Date.now(), 'data', '');
      return send(200, { token: signToken(u, 1), username: u, avatar });
    }

    /* ---- login ---- */
    if (action === 'login') {
      const u = String(body.username || '').trim().toLowerCase(), p = body.password;
      if (!USER_RE.test(u) || typeof p !== 'string' || !p || p.length > 128) return fail(403, 'Wrong username or password.');
      if (!(await allow('rl:login:' + ip, 60, 600)) || !(await allow('rl:login:' + ip + ':' + u, 10, 600))) return fail(429, 'Too many tries. Wait a few minutes and try again.');
      const [pw, avatar, tv] = await redis('HMGET', 'user:' + u, 'pw', 'avatar', 'tv');
      if (!(await checkPassword(p, pw))) return fail(403, 'Wrong username or password.');
      await redis('DEL', 'rl:login:' + ip + ':' + u);
      return send(200, { token: signToken(u, Number(tv) || 1), username: u, avatar: avatar || '' });
    }

    /* ---- everything below needs a valid login ---- */
    const tok = readToken(req.headers.authorization);
    if (!tok) return fail(401, 'Please log in again.');
    const key = 'user:' + tok.u;
    const [pw, tv, avatar] = await redis('HMGET', key, 'pw', 'tv', 'avatar');
    if (!pw || (Number(tv) || 1) !== tok.v) return fail(401, 'Please log in again.');

    if (action === 'data' && method === 'GET') {
      const [raw, version] = await redis('HMGET', key, 'data', 'version');
      let data = null; try { data = raw ? JSON.parse(raw) : null; } catch (_) {}
      return send(200, { version: Number(version) || 0, data, avatar: avatar || '' });
    }
    if (action === 'data' && method === 'PUT') {
      const data = cleanData(body.data);
      if (!data) return fail(400, 'That data is not valid.');
      const json = JSON.stringify(data);
      if (Buffer.byteLength(json) > MAX_DATA_BYTES) return fail(413, 'There is too much data to sync.');
      const [state, ver] = (await redis('EVAL', PUT_LUA, 1, key, Number(body.baseVersion) || 0, json)).map(Number);
      if (state === -1) return fail(401, 'Please log in again.');
      if (state === 0) return send(409, { error: 'conflict', version: ver });
      return send(200, { version: ver });
    }
    if (action === 'avatar') {
      const av = cleanAvatar(body.avatar);
      if (body.avatar !== '' && !av) return fail(400, 'That picture link is not valid. It must start with https://');
      await redis('HSET', key, 'avatar', av);
      return send(200, { avatar: av });
    }
    if (action === 'password') {
      if (!(await allow('rl:pw:' + tok.u, 10, 600))) return fail(429, 'Too many tries. Wait a few minutes and try again.');
      if (typeof body.current !== 'string' || !(await checkPassword(body.current, pw))) return fail(403, 'Your current password is wrong.');
      const next = body.next;
      if (typeof next !== 'string' || next.length < 8 || next.length > 128) return fail(400, 'The new password needs 8 to 128 characters.');
      await redis('HSET', key, 'pw', await hashPassword(next));
      const v = Number(await redis('HINCRBY', key, 'tv', 1)); // every other device is logged out
      return send(200, { token: signToken(tok.u, v) });
    }
    if (action === 'logout-all') {
      await redis('HINCRBY', key, 'tv', 1);
      return send(200, { ok: true });
    }
    if (action === 'delete') {
      if (!(await allow('rl:del:' + tok.u, 10, 600))) return fail(429, 'Too many tries. Wait a few minutes and try again.');
      if (typeof body.password !== 'string' || !(await checkPassword(body.password, pw))) return fail(403, 'Wrong password.');
      await redis('DEL', key);
      return send(200, { ok: true });
    }
    return fail(404, 'Unknown request.');
  } catch (e) {
    console.error('account error:', e && e.message);
    return fail(500, 'Something went wrong on the server. Please try again.');
  }
};
