// GET /api/addon-proxy?url=<addon json url>
// Fallback for addons whose server does not allow browsers to read it (no CORS) or only speaks http.
// Only for logged-in users. The server fetches the JSON and hands it back.
// It never talks to private / internal addresses, only reads small JSON files, and is rate limited.
const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const auth = require('./_lib/auth');

const MAX_BYTES = 4 * 1024 * 1024;   // an addon answer is a small JSON; this is already generous
const TIMEOUT_MS = 8000;             // the whole request, including redirects
const MAX_REDIRECTS = 3;
const BAD_PORTS = new Set([21, 22, 23, 25, 110, 111, 135, 137, 139, 143, 445, 465, 587, 993, 995, 1433, 2049, 3306, 3389, 5432, 5900, 6379, 9200, 11211, 27017]);

/* ---------- never reach into a private network ---------- */
const blocked = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
 ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]
  .forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
[['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]
  .forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));
// (an IPv4 address written the IPv6 way, ::ffff:a.b.c.d, is checked against the IPv4 rules by Node itself)
const isBlockedIp = (ip, family) => blocked.check(ip, family === 6 ? 'ipv6' : 'ipv4');

class Reject extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// the checked address is the one the connection really uses (so a DNS trick after the check cannot swap it)
async function resolvePublic(hostname, allowPrivate) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || /(^|\.)(localhost|local|internal|localdomain|home|lan)$/.test(host)) { if (!allowPrivate) throw new Reject(400, 'That address is not allowed.'); }
  const fam = net.isIP(host);
  const list = fam ? [{ address: host, family: fam }] : await dns.lookup(host, { all: true, verbatim: true }).catch(() => { throw new Reject(502, 'The proxy could not find that server.'); });
  if (!list.length) throw new Reject(502, 'The proxy could not find that server.');
  if (!allowPrivate && list.some(a => isBlockedIp(a.address, a.family))) throw new Reject(400, 'That address is not allowed.');
  return list.find(a => a.family === 4) || list[0];
}

function checkUrl(u, { mustBeJson }) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Reject(400, 'Only http and https links are allowed.');
  if (u.username || u.password) throw new Reject(400, 'Links with a login inside are not allowed.');
  if (u.port && BAD_PORTS.has(Number(u.port))) throw new Reject(400, 'That port is not allowed.');
  if (mustBeJson && !/\.json$/i.test(u.pathname)) throw new Reject(400, 'Only .json addon files can be fetched.');
}

function requestOnce(url, addr, deadline, maxBytes) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const left = deadline - Date.now();
    if (left <= 0) return reject(new Reject(504, 'The addon took too long to respond.'));
    const isIp = !!net.isIP(url.hostname.replace(/^\[|\]$/g, ''));
    const req = lib.request({
      hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search, method: 'GET',
      headers: { 'User-Agent': 'OpenStream/1.0 (addon proxy)', Accept: 'application/json, */*;q=0.5', 'Accept-Encoding': 'gzip, deflate, br' },
      servername: isIp ? undefined : url.hostname,
      lookup: (h, o, cb) => (o && o.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)),
    }, res => {
      let stream = res;
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = []; let size = 0;
      stream.on('data', c => { size += c.length; if (size > maxBytes) { req.destroy(new Reject(502, 'The addon answer is too large.')); return; } chunks.push(c); });
      stream.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      stream.on('error', e => reject(e instanceof Reject ? e : new Reject(502, 'The addon sent an unreadable answer.')));
    });
    req.setTimeout(left, () => req.destroy(new Reject(504, 'The addon took too long to respond.')));
    req.on('error', e => reject(e instanceof Reject ? e : new Reject(e && e.code === 'ECONNRESET' && Date.now() >= deadline ? 504 : 502, 'The proxy could not reach the addon either.')));
    req.end();
  });
}

async function fetchUpstream(urlStr, { allowPrivate = false, maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  let url;
  try { url = new URL(urlStr); } catch (_) { throw new Reject(400, 'That is not a valid link.'); }
  checkUrl(url, { mustBeJson: true });
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const addr = await resolvePublic(url.hostname, allowPrivate);
    const res = await requestOnce(url, addr, deadline, maxBytes);
    const loc = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
      try { url = new URL(loc, url); } catch (_) { throw new Reject(502, 'The addon redirected to a bad link.'); }
      checkUrl(url, { mustBeJson: false }); // every hop is checked again, address included
      continue;
    }
    return res;
  }
  throw new Reject(502, 'The addon redirected too many times.');
}

function makeHandler({ allowPrivate = false } = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const fail = (code, msg) => res.status(code).json({ error: msg });
    if (req.method !== 'GET') return fail(405, 'Use GET.');
    if (!auth.ready()) return fail(503, 'Accounts are not set up yet.');
    try {
      const user = await auth.verifyBearer(req.headers.authorization);
      if (!user) return fail(401, 'Please log in again.');
      if (!(await auth.allow('rl:proxy:' + user, 400, 600))) return fail(429, 'Too many addon requests. Wait a few minutes.');
      const raw = String((req.query && req.query.url) || '');
      if (!raw || raw.length > 3000) return fail(400, 'Missing or too long link.');
      const up = await fetchUpstream(raw, { allowPrivate });
      if (up.status >= 400) return fail(up.status === 404 ? 404 : 502, 'The addon answered HTTP ' + up.status + '.');
      const text = up.body.toString('utf8');
      try { JSON.parse(text); } catch (_) { return fail(502, 'The addon did not return JSON.'); }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(200).send(text);
    } catch (e) {
      if (e instanceof Reject) return fail(e.status, e.message);
      console.error('addon-proxy error:', e && e.message);
      return fail(500, 'Something went wrong on the server.');
    }
  };
}
module.exports = makeHandler();
module.exports.makeHandler = makeHandler;
module.exports._internals = { isBlockedIp, fetchUpstream, resolvePublic, checkUrl, Reject };
