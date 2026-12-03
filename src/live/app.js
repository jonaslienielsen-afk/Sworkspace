// Live results app: pick a race, then browse start lists, results and a live
// feed of passings, with filters. Data comes through the local proxy in
// scripts/serve.mjs (/api/live/...), which holds the API key.
import {
  STATUS, clock, indexRace, filterEntries, filterOptions, sections, startList, resultList,
  passings, pointRanks, summary, entryState, favKey, formatTime, formatDiff, parseRaceRef,
} from './model.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const API = '../api/live';
const REFRESH_MS = 10000;
const SPORTS = { 1: 'Langrenn', 201: 'Skiskyting' };
const STATE_LABEL = {
  notstarted: 'Ikke startet', course: 'I løypa', finished: 'I mål', notime: 'Ingen tid',
  dns: 'DNS', dnf: 'DNF', dsq: 'DSQ', lap: 'Tatt igjen',
};
const FILTER_KEYS = ['classId', 'level', 'point', 'q', 'status', 'club', 'team', 'region', 'nation', 'favOnly'];
const MORE_KEYS = ['status', 'club', 'team', 'region', 'nation'];

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' });
const dateLabel = (d) => {
  const text = new Date(`${d}T12:00:00`).toLocaleDateString('nb-NO', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return text.charAt(0).toUpperCase() + text.slice(1);
};

async function getJson(path) {
  let res;
  try {
    res = await fetch(`${API}${path}`, { cache: 'no-store' });
  } catch {
    throw new Error('Får ikke kontakt med serveren. Sjekk at den kjører (npm start).');
  }
  const type = res.headers.get('content-type') || '';
  if (!type.includes('json')) {
    throw new Error('Denne siden trenger den lokale serveren (npm start) for å hente data. Den virker ikke fra en ren filvisning eller GitHub Pages.');
  }
  const body = await res.json();
  if (res.status === 401 && body.needCode) {
    showLogin();
    throw new Error('Skriv inn tilgangskoden for å hente data.');
  }
  if (!res.ok) throw new Error(body.error || `Feil ${res.status}`);
  return body;
}

// ---------- access code (only asked for when the server requires one) ----------
function showLogin() {
  if (!$('login').hidden) return;
  $('login').hidden = false;
  $('loginCode').focus();
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginStatus').textContent = '';
  try {
    const res = await fetch(`${API}/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: $('loginCode').value }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `Feil ${res.status}`);
    $('login').hidden = true;
    $('loginCode').value = '';
    race.id = null; // load again now that access is granted
    route();
  } catch (err) {
    $('loginStatus').textContent = err.message || 'Får ikke kontakt med serveren.';
  }
});

// ---------- favourites ----------
const favs = new Set(JSON.parse(localStorage.getItem('live-favs') || '[]'));
const saveFavs = () => localStorage.setItem('live-favs', JSON.stringify([...favs]));

// ---------- routing ----------
function parseHash() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  const params = Object.fromEntries(new URLSearchParams(query));
  return parts[0] === 'race' && /^\d+$/.test(parts[1] || '') ? { view: 'race', id: parts[1], params } : { view: 'list', params };
}

function route() {
  const r = parseHash();
  $('view-list').hidden = r.view !== 'list';
  $('view-race').hidden = r.view !== 'race';
  $('back').hidden = r.view !== 'race';
  if (r.view === 'race') openRace(r.id, r.params);
  else showList();
}
window.addEventListener('hashchange', route);

// ---------- race picker ----------
const list = { races: [], loaded: false, loading: false, error: '', oldest: null, noOlder: false, period: 'all' };

function mergeRaces(more) {
  const seen = new Set(list.races.map((r) => r.id));
  for (const r of more) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    list.races.push(r);
  }
  list.races.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name, 'nb')));
}

async function loadRaces() {
  if (list.loading) return;
  list.loading = true;
  list.error = '';
  renderRaces();
  try {
    const t = today();
    const [past, coming] = await Promise.all([getJson(`/races?to=${t}`), getJson(`/races?from=${t}&asc=1`)]);
    mergeRaces([...past, ...coming]);
    list.oldest = past.length ? past.reduce((m, r) => (r.date < m ? r.date : m), past[0].date) : null;
    list.noOlder = past.length < 40;
    list.loaded = true;
    fillRaceSelects();
  } catch (err) {
    list.error = err.message;
  } finally {
    list.loading = false;
    renderRaces();
  }
}

async function loadOlder() {
  if (!list.oldest) return;
  $('loadOlder').disabled = true;
  try {
    const before = list.races.length;
    const older = await getJson(`/races?to=${list.oldest}`);
    mergeRaces(older);
    const oldest = older.reduce((m, r) => (r.date < m ? r.date : m), list.oldest);
    // The API pages by date; step one day back when a page brings nothing new.
    if (list.races.length === before) {
      if (older.length < 40) list.noOlder = true;
      const d = new Date(`${list.oldest}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 1);
      list.oldest = d.toISOString().slice(0, 10);
    } else {
      list.oldest = oldest;
    }
    fillRaceSelects();
    renderRaces();
  } catch (err) {
    $('listStatus').textContent = err.message;
  } finally {
    $('loadOlder').disabled = false;
  }
}

function setOptions(select, values, allLabel, labelOf = (v) => v) {
  const current = select.value;
  select.innerHTML = `<option value="">${esc(allLabel)}</option>` + values.map((v) => `<option value="${esc(v)}">${esc(labelOf(v))}</option>`).join('');
  select.value = values.includes(current) ? current : '';
}

function fillRaceSelects() {
  const uniq = (f) => [...new Set(list.races.map(f).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'nb'));
  setOptions($('raceFederation'), uniq((r) => r.federation), 'Alle forbund');
  setOptions($('raceSport'), uniq((r) => r.sport), 'Alle idretter', (v) => SPORTS[v] || `Idrett ${v}`);
}

function renderRaces() {
  const t = today();
  const q = $('raceSearch').value.trim().toLowerCase();
  const fed = $('raceFederation').value;
  const sport = $('raceSport').value;
  const liveOnly = $('raceLiveOnly').checked;
  const rows = list.races.filter((r) => {
    if (list.period === 'today' && r.date !== t) return false;
    if (list.period === 'upcoming' && r.date <= t) return false;
    if (list.period === 'past' && r.date >= t) return false;
    if (fed && r.federation !== fed) return false;
    if (sport && r.sport !== sport) return false;
    if (liveOnly && !r.isLive) return false;
    if (q && !q.split(/\s+/).every((w) => `${r.name} ${r.place} ${r.organizer}`.toLowerCase().includes(w))) return false;
    return true;
  });
  if (list.period === 'upcoming') rows.reverse();

  let html = '';
  let lastDate = '';
  for (const r of rows) {
    if (r.date !== lastDate) {
      if (lastDate) html += '</ul>';
      html += `<h2 class="date${r.date === t ? ' today' : ''}">${esc(dateLabel(r.date))}${r.date === t ? ' · i dag' : ''}</h2><ul class="races">`;
      lastDate = r.date;
    }
    html += `<li><a class="race" href="#/race/${esc(r.id)}">
      <span class="name">${esc(r.name)}${r.isLive ? ' <span class="badge live">LIVE</span>' : ''}</span>
      <span class="meta">${esc([r.place, r.organizer, SPORTS[r.sport]].filter(Boolean).join(' · '))}</span>
    </a></li>`;
  }
  if (lastDate) html += '</ul>';
  $('raceList').innerHTML = html;
  $('listStatus').textContent = list.loading ? 'Henter renn …'
    : list.error ? list.error
    : rows.length ? `${rows.length} renn`
    : list.loaded ? 'Ingen renn passer filtrene. Prøv «Hent eldre renn» eller endre filtrene.' : '';
  $('retryList').hidden = !list.error || list.loading;
  $('loadOlder').hidden = !list.loaded || list.noOlder || list.period === 'upcoming' || list.period === 'today';
}

function showList() {
  stopTimer();
  document.title = 'Skirenn live';
  $('title').textContent = 'Skirenn live';
  $('subtitle').hidden = true;
  $('liveBadge').hidden = true;
  if (!list.loaded) loadRaces();
  else renderRaces();
}

for (const id of ['raceSearch', 'raceFederation', 'raceSport', 'raceLiveOnly']) $(id).addEventListener('input', renderRaces);
$('racePeriod').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  list.period = b.dataset.v;
  markSeg($('racePeriod'), list.period);
  renderRaces();
});
$('loadOlder').addEventListener('click', loadOlder);
$('retryList').addEventListener('click', loadRaces);
$('openForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const id = parseRaceRef($('openRef').value);
  if (id) location.hash = `#/race/${id}`;
  else $('listStatus').textContent = 'Fant ingen renn-ID i teksten. Skriv et tall eller lim inn en lenke som inneholder /live/<tall>.';
});

function markSeg(el, value) {
  for (const b of el.querySelectorAll('button')) {
    const on = b.dataset.v === value;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on);
  }
}
markSeg($('racePeriod'), list.period);

// ---------- one race ----------
const race = { id: null, data: null, idx: null, tab: 'start', filters: {}, open: new Set(), seen: null, fresh: new Set(), timer: null, loading: false };

function stopTimer() {
  clearInterval(race.timer);
  race.timer = null;
}

function setTimer() {
  stopTimer();
  if ($('auto').checked && race.id) race.timer = setInterval(() => { if (!document.hidden) loadRace(false); }, REFRESH_MS);
}

async function openRace(id, params) {
  const tab = ['start', 'results', 'live'].includes(params.tab) ? params.tab : null;
  const filters = {};
  for (const k of FILTER_KEYS) if (params[k]) filters[k] = k === 'favOnly' ? true : params[k];
  if (race.id === id && race.data) {
    race.tab = tab || race.tab;
    race.filters = filters;
    syncControls();
    render();
    return;
  }
  stopTimer();
  Object.assign(race, { id, data: null, idx: null, tab: tab || 'start', filters, open: new Set(), seen: null, fresh: new Set() });
  $('title').textContent = `Renn ${id}`;
  $('subtitle').hidden = true;
  $('liveBadge').hidden = true;
  $('content').innerHTML = '';
  $('summary').innerHTML = '';
  await loadRace(true);
}

async function loadRace(first) {
  if (race.loading) return;
  race.loading = true;
  const id = race.id;
  if (first) $('raceStatus').textContent = 'Henter rennet …';
  try {
    const data = await getJson(`/race/${id}`);
    if (race.id !== id) return;
    const keys = new Set(data.times.map((t) => `${t.e}|${t.ipos}`));
    race.fresh = new Set(race.seen ? [...keys].filter((k) => !race.seen.has(k)) : []);
    race.seen = keys;
    race.data = data;
    race.idx = indexRace(data);
    const r = data.race;
    document.title = `${r.name} – Skirenn live`;
    $('title').textContent = r.name;
    $('subtitle').textContent = [r.place, dateLabel(r.date)].filter(Boolean).join(' · ');
    $('subtitle').hidden = false;
    $('liveBadge').hidden = !r.isLive;
    if (first) {
      $('auto').checked = r.isLive || r.date === today();
      if (!parseHash().params.tab) race.tab = data.times.length ? (r.isLive ? 'live' : 'results') : 'start';
      setTimer();
    }
    buildFilterOptions();
    syncControls();
    render();
    $('raceStatus').textContent = `Sist hentet ${new Date().toLocaleTimeString('nb-NO')}${$('auto').checked ? ` · oppdateres hvert ${REFRESH_MS / 1000}. sekund` : ''}`;
  } catch (err) {
    if (race.id === id) $('raceStatus').textContent = race.data ? `Klarte ikke å oppdatere: ${err.message}` : err.message;
  } finally {
    race.loading = false;
  }
}

const control = (key) => document.querySelector(`[data-f="${key}"]`);

function buildFilterOptions() {
  const d = race.data;
  const o = filterOptions(d);
  setOptions(control('classId'), d.classes.map((c) => c.id), 'Alle klasser', (id) => race.idx.classById.get(id).name);
  setOptions(control('club'), o.clubs, 'Alle klubber');
  setOptions(control('team'), o.teams, 'Alle team');
  setOptions(control('region'), o.regions, 'Alle kretser');
  setOptions(control('nation'), o.nations, 'Alle nasjoner');
  setOptions(control('status'), ['notstarted', 'course', 'finished', 'dnf', 'dns', 'dsq', 'lap'], 'Alle', (v) => STATE_LABEL[v]);
  $('f-club').hidden = o.clubs.length < 2;
  $('f-team').hidden = o.teams.length < 2;
  $('f-region').hidden = o.regions.length < 2;
  $('f-nation').hidden = o.nations.length < 2;
}

// Round and timing-point choices depend on the chosen class.
function buildDependentOptions() {
  const d = race.data;
  const f = race.filters;
  const classes = f.classId ? d.classes.filter((c) => c.id === f.classId) : d.classes;
  const levels = [];
  for (const c of classes) for (const l of c.levels) if (!levels.includes(l.name)) levels.push(l.name);
  if (f.level && !levels.includes(f.level)) delete f.level;
  setOptions(control('level'), levels, 'Alle runder');
  $('f-level').hidden = levels.length < 2;

  const points = new Map(); // ipos -> name, only when every chosen round shares the names
  const segments = new Set();
  let mixed = false;
  for (const c of classes) {
    for (const l of c.levels) {
      if (f.level && l.name !== f.level) continue;
      for (const p of (d.courses[l.courseId]?.points || [])) {
        if (p.kind === 'start' || p.kind === 'finish') continue;
        if (points.has(p.ipos) && points.get(p.ipos) !== p.name) mixed = true;
        points.set(p.ipos, p.name);
        if (p.kind === 'segment') segments.add(p.ipos);
      }
    }
  }
  const values = mixed ? [] : [...points.keys()].sort((a, b) => a - b).map(String);
  if (f.point && f.point !== 'finish' && (!values.includes(f.point) || (race.tab === 'live' && segments.has(Number(f.point))))) delete f.point;
  const sel = control('point');
  const opts = (list) => list.map((v) => `<option value="${v}">${esc(points.get(Number(v)))}</option>`).join('');
  sel.innerHTML = `<option value="">${race.tab === 'live' ? 'Alle passeringer' : 'Mål'}</option>`
    + (race.tab === 'live' ? '<option value="finish">Mål</option>' : '')
    + opts(values.filter((v) => !segments.has(Number(v))))
    + (race.tab !== 'live' && segments.size ? `<optgroup label="Strekktider">${opts(values.filter((v) => segments.has(Number(v))))}</optgroup>` : '');
  sel.value = f.point || '';
  if (race.tab !== 'live' && f.point === 'finish') { delete f.point; sel.value = ''; }
  $('f-point').hidden = race.tab === 'start' || (values.length === 0 && race.tab !== 'live');
}

function syncControls() {
  const f = race.filters;
  buildDependentOptions();
  for (const k of FILTER_KEYS) {
    const el = control(k);
    if (el.type === 'checkbox') el.checked = !!f[k];
    else if (k !== 'point' && k !== 'level') {
      if (el.tagName === 'SELECT' && f[k] && ![...el.options].some((o) => o.value === f[k])) delete f[k];
      if (el.value !== (f[k] || '')) el.value = f[k] || '';
    } else el.value = f[k] || '';
  }
  for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === race.tab);
  const more = MORE_KEYS.filter((k) => f[k]).length;
  $('moreCount').textContent = more;
  $('moreCount').hidden = !more;
  if (more) $('moreFilters').open = true;
}

function writeHash() {
  const p = new URLSearchParams({ tab: race.tab });
  for (const k of FILTER_KEYS) if (race.filters[k]) p.set(k, race.filters[k] === true ? '1' : race.filters[k]);
  history.replaceState(null, '', `#/race/${race.id}?${p}`);
}

function changed() {
  syncControls();
  writeHash();
  render();
}

$('view-race').addEventListener('input', (e) => {
  const key = e.target.dataset.f;
  if (!key) return;
  const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (value) race.filters[key] = value; else delete race.filters[key];
  if (key === 'q') { writeHash(); render(); } else changed();
});
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  race.tab = b.dataset.v;
  changed();
});
$('resetFilters').addEventListener('click', () => { race.filters = {}; changed(); });
$('refresh').addEventListener('click', () => loadRace(false));
$('auto').addEventListener('change', () => {
  setTimer();
  if ($('auto').checked) loadRace(false);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && race.timer) loadRace(false); });

$('content').addEventListener('click', (e) => {
  const star = e.target.closest('[data-fav]');
  if (star) {
    const k = star.dataset.fav;
    if (favs.has(k)) favs.delete(k); else favs.add(k);
    saveFavs();
    render();
    return;
  }
  const row = e.target.closest('[data-entry]');
  if (row) {
    const id = row.dataset.entry;
    if (race.open.has(id)) race.open.delete(id); else race.open.add(id);
    render();
  }
});

// ---------- rendering ----------
function person(entry) {
  const a = race.data.athletes[entry.a];
  const k = favKey(a);
  const on = favs.has(k);
  const sub = [a.club, a.team, a.nation && a.nation !== race.data.race.nation ? a.nation : ''].filter(Boolean).join(' · ');
  return `<td class="who">
    <button class="star${on ? ' on' : ''}" data-fav="${esc(k)}" aria-pressed="${on}" aria-label="${on ? 'Fjern favoritt' : 'Legg til favoritt'}: ${esc(a.first)} ${esc(a.last)}">${on ? '★' : '☆'}</button>
    <span class="name">${esc(a.first)} ${esc(a.last)}</span>
    <span class="sub">${esc(sub)}</span>
  </td>`;
}

const sectionTitle = (s) => {
  const extra = [s.cls.levels.length > 1 ? s.level.name : '', s.cls.distance || s.level.course.name, s.cls.discipline].filter(Boolean).join(' · ');
  return `<h2 class="section">${esc(s.cls.name)} <span class="sub">${esc(extra)}</span></h2>`;
};

function renderStart(secs) {
  return secs.map((s) => `${sectionTitle(s)}
    <div class="tablewrap"><table>
      <thead><tr><th class="num">Nr</th><th>Navn</th><th class="num">Start</th><th>Status</th></tr></thead>
      <tbody>${startList(s.entries).map((e) => {
        const st = entryState(e, race.idx);
        return `<tr>
          <td class="num bib">${e.bib || ''}</td>${person(e)}
          <td class="num">${esc(clock(e.start))}</td>
          <td><span class="state ${st}">${st === 'notstarted' ? '' : esc(STATE_LABEL[st])}</span></td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`).join('');
}

function splitsRow(entry, level, cols) {
  const times = race.idx.timesByEntry.get(entry.id);
  const dec = level.cls.decimals;
  const cells = level.course.points.filter((p) => p.kind !== 'start' && p.kind !== 'segment' && times?.has(p.ipos)).map((p) => {
    const t = times.get(p.ipos);
    const r = pointRanks(race.data, level.id, p.ipos).get(entry.id);
    return `<li><span class="pt">${esc(p.name)}</span><span class="tm">${formatTime(t.ms, dec)}</span><span class="rk">${r ? `${r.rank}. ${formatDiff(r.diff, dec)}` : ''}</span></li>`;
  });
  return `<tr class="splits"><td colspan="${cols}">${cells.length ? `<ul>${cells.join('')}</ul>` : 'Ingen passeringer registrert.'}</td></tr>`;
}

function renderResults(secs) {
  const point = race.filters.point || 'finish';
  const out = [];
  for (const s of secs) {
    const res = resultList(race.data, race.idx, s.level, s.entries, point);
    if (res.ipos == null) continue;
    const dec = s.cls.decimals;
    const pointName = s.level.course.points.find((p) => p.ipos === res.ipos)?.name || '';
    const rows = res.ranked.map((r) => {
      const open = race.open.has(r.entry.id);
      const fresh = race.fresh.has(`${r.entry.id}|${res.ipos}`);
      return `<tr data-entry="${esc(r.entry.id)}" class="click${fresh ? ' fresh' : ''}" aria-expanded="${open}">
        <td class="num rank">${r.rank}</td><td class="num bib">${r.entry.bib || ''}</td>${person(r.entry)}
        <td class="num time">${formatTime(r.time.ms, dec)}</td><td class="num diff">${formatDiff(r.diff, dec)}</td>
      </tr>${open ? splitsRow(r.entry, s.level, 5) : ''}`;
    }).concat(res.others.map((o) => {
      const open = race.open.has(o.entry.id);
      return `<tr data-entry="${esc(o.entry.id)}" class="click other" aria-expanded="${open}">
        <td class="num rank"></td><td class="num bib">${o.entry.bib || ''}</td>${person(o.entry)}
        <td class="num" colspan="2"><span class="state ${o.state}">${esc(STATE_LABEL[o.state])}</span></td>
      </tr>${open ? splitsRow(o.entry, s.level, 5) : ''}`;
    }));
    out.push(`${sectionTitle(s)}
      <div class="tablewrap"><table>
        <thead><tr><th class="num">Pl</th><th class="num">Nr</th><th>Navn</th><th class="num">${esc(pointName || 'Tid')}</th><th class="num">Diff</th></tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table></div>`);
  }
  return out.length ? out.join('') + '<p class="hint">Trykk på en løper for å se alle passeringene.</p>' : '';
}

function renderLive(entries) {
  const rows = passings(race.data, race.idx, entries, { point: race.filters.point || null });
  if (!rows.length) return '';
  const ranks = new Map();
  const rankFor = (level, ipos) => {
    const k = `${level.id}|${ipos}`;
    if (!ranks.has(k)) ranks.set(k, pointRanks(race.data, level.id, ipos));
    return ranks.get(k);
  };
  return `<div class="tablewrap"><table class="feed">
    <thead><tr><th class="num">Kl.</th><th class="num">Nr</th><th>Navn</th><th>Passering</th><th class="num">Tid</th></tr></thead>
    <tbody>${rows.map((p) => {
      const dec = p.level.cls.decimals;
      const r = rankFor(p.level, p.time.ipos).get(p.entry.id);
      const fresh = race.fresh.has(`${p.entry.id}|${p.time.ipos}`);
      const round = p.level.cls.levels.length > 1 ? ` · ${p.level.name}` : '';
      return `<tr class="${fresh ? 'fresh' : ''}${p.point.kind === 'finish' ? ' fin' : ''}">
        <td class="num">${esc(clock(p.time.pass))}</td><td class="num bib">${p.entry.bib || ''}</td>${person(p.entry)}
        <td class="pt">${esc(p.point.name)}<span class="sub">${esc(p.level.cls.name + round)}</span></td>
        <td class="num time">${formatTime(p.time.ms, dec)}<span class="sub">${r ? `${r.rank}. ${formatDiff(r.diff, dec)}` : ''}</span></td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>
  <p class="hint">Viser de ${rows.length} siste passeringene, nyeste øverst.</p>`;
}

function render() {
  if (!race.data) return;
  const entries = filterEntries(race.data, race.idx, race.filters, favs);
  const s = summary(entries, race.idx);
  $('summary').innerHTML = [
    [`${s.total} ${s.total === 1 ? 'løper' : 'løpere'}`, ''], [`${s.finished} i mål`, 'finished'], [`${s.course} i løypa`, 'course'],
    [`${s.notstarted} ikke startet`, 'notstarted'], [`${s.out} DNS/DNF/DSQ`, 'out'],
  ].filter(([, k], i) => i === 0 || s[k]).map(([t, k]) => `<span class="chip ${k}">${t}</span>`).join('');

  let html = '';
  if (race.tab === 'live') html = renderLive(entries);
  else {
    const secs = sections(race.data, race.idx, entries);
    html = race.tab === 'start' ? renderStart(secs) : renderResults(secs);
  }
  if (!html) {
    const anyFilter = FILTER_KEYS.some((k) => race.filters[k]);
    html = `<p class="empty">${!entries.length
      ? (anyFilter ? 'Ingen løpere passer filtrene.' : 'Startlisten er ikke publisert ennå.')
      : race.tab === 'live' ? 'Ingen passeringer registrert ennå.' : 'Ingen tider registrert ennå for dette utvalget.'}</p>`;
  }
  $('content').innerHTML = html;
}

route();
