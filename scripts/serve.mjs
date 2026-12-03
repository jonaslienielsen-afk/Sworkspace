// Tiny local server: node scripts/serve.mjs [port]
// - serves dist/ (phones only allow the live camera on https:// or localhost)
// - proxies the live results app's data requests (/api/live/...) to the timing
//   API. The API needs a key and does not allow calls from other web pages, so
//   the key stays here on the server: set NSF_API_KEY before starting.
//   For offline development set LIVE_FIXTURES to a folder with saved API
//   responses (races.json, race-<id>.json).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { gzipSync } from 'node:zlib';
import { normalizeRace, normalizeRaceSummary } from '../src/live/model.js';

const dist = new URL('../dist', import.meta.url).pathname;
const port = Number(process.argv[2] || process.env.PORT || 8080);
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.csv': 'text/csv', '.gz': 'application/gzip',
  '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.json': 'application/json',
};

const API = (process.env.NSF_API_URL || 'https://live.api.nsftiming.no/api/livePG').replace(/\/+$/, '');
const KEY = process.env.NSF_API_KEY || '';
const FIXTURES = process.env.LIVE_FIXTURES || '';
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
  let res;
  try {
    res = await fetch(`${API}${path}`, { headers: { 'X-Api-Key': KEY }, signal: AbortSignal.timeout(30000) });
  } catch {
    throw new HttpError(502, 'Fikk ikke kontakt med tidtaker-API-et.');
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
      const body = await api(url);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: err instanceof HttpError ? err.message : 'Uventet feil i serveren.' }));
    }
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
}).listen(port, () => console.log(`Serving dist/ on http://localhost:${port}`));
