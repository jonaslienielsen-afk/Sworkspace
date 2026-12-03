// Tiny local server: node scripts/serve.mjs [port]
// - serves dist/ (phones only allow the live camera on https:// or localhost)
// - proxies the live results app's data requests (/api/live/...) to the timing
//   API. The API needs a key and does not allow calls from other web pages, so
//   the key stays here on the server: set NSF_API_KEY before starting.
//   For offline development set LIVE_FIXTURES to a folder with saved API
//   responses (races.json, race-<id>.json).
// - when ACCESS_CODE is set (use this whenever the server is reachable from
//   the internet), the data requests only work after the visitor has typed
//   that code once; it is remembered in a cookie.
// - HOME_PATH (e.g. /live/) makes the site's front page open that app instead
//   of the serial scanner, for a deployment that exists for one of the apps.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeRace, normalizeRaceSummary } from '../src/live/model.js';

const dist = new URL('../dist', import.meta.url).pathname;
const port = Number(process.argv[2] || process.env.PORT || 8080);
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.csv': 'text/csv', '.gz': 'application/gzip',
  '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.json': 'application/json',
};

const API = (process.env.NSF_API_URL || 'https://live.api.nsftiming.no/api/livePG').replace(/\/+$/, '');
const KEY = (process.env.NSF_API_KEY || '').trim();
// A key pasted with a line break, a space or another stray character cannot be sent as a header.
const KEY_OK = /^[\x21-\x7e]*$/.test(KEY);
const FIXTURES = process.env.LIVE_FIXTURES || '';
const ACCESS = process.env.ACCESS_CODE || '';
const HOME = /^\/[\w-]+\/$/.test(process.env.HOME_PATH || '') ? process.env.HOME_PATH : '';
// With HOME_PATH the scanner's offline cache would keep showing the scanner on
// the front page of phones that opened it before, so its service worker is
// replaced by one that clears the cache and removes itself.
const RETIRE_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  for (const key of await caches.keys()) await caches.delete(key);
  await self.registration.unregister();
  for (const client of await self.clients.matchAll({ type: 'window' })) client.navigate(client.url);
})()));
`;
const cache = new Map(); // path -> { at, ttl, body } or { pending }

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function upstream(path, fixture) {
  if (FIXTURES) {
    try {
      return JSON.parse(await readFile(join(FIXTURES, fixture), 'utf8'));
    } catch {
      throw new HttpError(404, 'Fant ikke rennet i de lagrede testdataene.');
    }
  }
  if (!KEY) throw new HttpError(503, 'API-nøkkel mangler. Start serveren med NSF_API_KEY satt.');
  if (!KEY_OK) throw new HttpError(503, 'API-nøkkelen (NSF_API_KEY) inneholder mellomrom, linjeskift eller andre ugyldige tegn. Lim den inn på nytt.');
  let res;
  try {
    res = await fetch(`${API}${path}`, { headers: { 'X-Api-Key': KEY }, signal: AbortSignal.timeout(30000) });
  } catch (err) {
    // Say why, in the log and to the user, so a blocked or slow connection can be told apart.
    const code = err.cause?.code || err.name || 'ukjent feil';
    console.error(`Timing API request failed: ${path}: ${code}: ${err.cause?.message || err.message}`);
    throw new HttpError(502, `Fikk ikke kontakt med tidtaker-API-et (${code}).`);
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(502, 'Tidtaker-API-et avviste nøkkelen.');
  if (res.status === 404) throw new HttpError(404, 'Fant ikke rennet.');
  if (!res.ok) throw new HttpError(502, `Tidtaker-API-et svarte ${res.status}.`);
  return res.json();
}

// Serves one cached copy to everyone and refreshes it at most once per ttl.
async function cached(key, ttlFor, load) {
  const hit = cache.get(key);
  if (hit?.body && Date.now() - hit.at < hit.ttl) return hit.body;
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    const value = await load();
    const body = gzipSync(JSON.stringify(value));
    cache.set(key, { at: Date.now(), ttl: ttlFor(value), body });
    if (cache.size > 200) cache.delete(cache.keys().next().value);
    return body;
  })();
  cache.set(key, { ...hit, pending });
  try {
    return await pending;
  } catch (err) {
    if (hit?.body) cache.set(key, hit); else cache.delete(key);
    throw err;
  }
}

// ---------- access code ----------
const sign = (text) => createHmac('sha256', ACCESS).update(text).digest('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const COOKIE = 'live_access';
const failures = new Map(); // client address -> { count, since }
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

const clientOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

function hasAccess(req) {
  if (!ACCESS) return true;
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`));
  return !!m && same(m[1], sign('cookie'));
}

async function login(req, res) {
  const client = clientOf(req);
  const f = failures.get(client);
  if (f && Date.now() - f.since > FAILURE_WINDOW_MS) failures.delete(client);
  if ((failures.get(client)?.count || 0) >= MAX_FAILURES) throw new HttpError(429, 'For mange forsøk. Vent ti minutter og prøv igjen.');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1000) throw new HttpError(400, 'Ugyldig forespørsel.');
  }
  let code = '';
  try { code = String(JSON.parse(text).code ?? ''); } catch { throw new HttpError(400, 'Ugyldig forespørsel.'); }
  // Compare digests so the check takes the same time whatever was typed.
  if (!ACCESS || !same(sign(`code:${code}`), sign(`code:${ACCESS}`))) {
    const cur = failures.get(client) || { count: 0, since: Date.now() };
    failures.set(client, { count: cur.count + 1, since: cur.since });
    if (failures.size > 5000) failures.delete(failures.keys().next().value);
    throw new HttpError(401, 'Feil kode.');
  }
  failures.delete(client);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.writeHead(200, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'Set-Cookie': `${COOKIE}=${sign('cookie')}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`,
  });
  res.end('{"ok":true}');
}

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' });
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

async function api(url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(2); // after /api/live
  if (parts[0] === 'races' && parts.length === 1) {
    const q = new URLSearchParams();
    if (isDate(url.searchParams.get('to'))) q.set('ToDate', url.searchParams.get('to'));
    if (isDate(url.searchParams.get('from'))) q.set('FromDate', url.searchParams.get('from'));
    if (url.searchParams.get('asc')) q.set('order', 'asc');
    const path = `/GetRaces?${q}`;
    return cached(path, () => 60000, async () => {
      const list = await upstream(path, 'races.json');
      return (Array.isArray(list) ? list : []).filter((r) => r.RaceVisible !== false).map(normalizeRaceSummary);
    });
  }
  if (parts[0] === 'race' && parts.length === 2 && /^\d{1,9}$/.test(parts[1])) {
    const path = `/GetRaceBootstrap/${parts[1]}`;
    // Poll often while a race is on, rarely for old or future ones.
    const ttl = (d) => (d.race.isLive || d.race.date === today() ? 5000 : 120000);
    return cached(path, ttl, async () => {
      const doc = await upstream(path, `race-${parts[1]}.json`);
      if (!doc?.Race) throw new HttpError(404, 'Fant ikke rennet.');
      return normalizeRace(doc);
    });
  }
  throw new HttpError(404, 'Ukjent adresse.');
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/live/')) {
    try {
      if (url.pathname === '/api/live/login' && req.method === 'POST') return await login(req, res);
      if (req.method !== 'GET') throw new HttpError(405, 'Ikke støttet.');
      if (!hasAccess(req)) throw new HttpError(401, 'Tilgangskode kreves.');
      const body = await api(url);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: err instanceof HttpError ? err.message : 'Uventet feil i serveren.', needCode: status === 401 }));
    }
    return;
  }
  if (HOME && url.pathname === '/') {
    res.writeHead(302, { Location: HOME, 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (HOME && url.pathname === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }).end(RETIRE_SW);
    return;
  }
  let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  if (path.endsWith('/')) path += 'index.html';
  try {
    const body = await readFile(join(dist, path));
    res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(port, () => {
  console.log(`Serving dist/ on http://localhost:${port}`);
  if (!KEY_OK) console.error('NSF_API_KEY contains whitespace or other characters that cannot be sent; paste it again.');
  if (KEY && !ACCESS) console.log('Note: ACCESS_CODE is not set, so anyone who can reach this server can use the API key through it.');
});
