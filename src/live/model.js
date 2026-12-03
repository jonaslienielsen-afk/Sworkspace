// Data model for the live results app. Pure functions, shared by the local
// proxy (scripts/serve.mjs), the browser app and the unit tests.
//
// normalizeRace() turns the timing API's large "race bootstrap" document into
// a compact shape; the rest are selectors that filter and rank it.

export const STATUS = { 51: 'LAP', 71: 'RAL', 101: 'DNF', 102: 'DNS', 103: 'DSQ' };
const DONE = new Set([5, 6]);
// The API stores DNF/DNS as made-up finish times of 1400–1500 days; real times are far below this.
const PLACEHOLDER_MS = 100 * 24 * 3600 * 1000;

const POINT_KIND = (p) => (p.IsStart ? 'start' : p.IsFinnish ? 'finish' : p.TimingPointType === 1071 ? 'segment' : 'split');

// "2026-11-28T09:05:15" -> "09:05:15". Times are the organiser's local wall-clock time.
export const clock = (iso) => (typeof iso === 'string' && iso.length >= 19 && !iso.startsWith('0001') ? iso.slice(11, 19) : '');

export function normalizeRaceSummary(r) {
  return {
    id: String(r.Id),
    name: (r.Name || '').trim(),
    place: (r.Place || '').trim(),
    organizer: (r.Organizer || '').trim(),
    federation: (r.Federation || '').trim(),
    nation: r.Nation || '',
    date: r.RaceDateOnly || (r.RaceDate || '').slice(0, 10),
    sport: String(r.Sport ?? ''),
    isLive: !!r.IsLive,
    eventId: r.EventId ?? null,
  };
}

export function normalizeRace(doc) {
  const R = doc.Race || {};
  const courses = {};
  for (const c of R.Courses || []) {
    courses[c.ID] = {
      name: c.Name || '',
      points: (c.Intermediates || [])
        .filter((p) => p.IsVisible !== false)
        .map((p) => ({ ipos: p.Ipos, name: p.Name || '', km: p.Distance || 0, kind: POINT_KIND(p) }))
        .sort((a, b) => a.ipos - b.ipos),
    };
  }

  const classes = Object.values(R.Class || {})
    .map((c) => ({
      id: c.ID,
      name: (c.Name || '').trim(),
      discipline: c.Discipline || '',
      distance: c.FreeTextDistance || '',
      gender: c.Gender === '1' ? 'M' : c.Gender === '2' ? 'K' : '',
      sort: c.SortOrder ?? 0,
      decimals: c.TimeFormat === 11 ? 2 : 1,
      levels: Object.values(c.Level || {})
        .map((l) => ({
          id: l.ID,
          no: l.Level,
          name: l.Name || '',
          start: l.StartTime || '',
          sort: l.SortOrder ?? 0,
          courseId: l.CourseID,
        }))
        .sort((a, b) => a.sort - b.sort),
    }))
    .sort((a, b) => a.sort - b.sort);

  const athletes = {};
  for (const a of doc.Athletes || []) {
    athletes[a.ID] = {
      first: a.FirstName || '',
      last: a.LastName || '',
      club: (a.Club || '').trim(),
      team: (a.Team || '').trim(),
      region: (a.Region || '').trim(),
      nation: a.Nation || '',
      born: a.Birth && !a.Birth.startsWith('0001') ? Number(a.Birth.slice(0, 4)) : null,
      fis: a.FisCode || null,
    };
  }

  const entries = (doc.AthleteLevels || []).map((e) => ({
    id: e.ID,
    a: e.AthleteID,
    l: e.LevelID,
    c: e.ClassID,
    bib: e.Startno ?? 0,
    start: e.StartTime || '',
    status: e.Status ?? 0,
    sort: e.SortOrder ?? e.Startno ?? 0,
  }));

  const times = [];
  for (const [levelId, byPoint] of Object.entries(doc.Times || {})) {
    for (const list of Object.values(byPoint || {})) {
      for (const t of list || []) {
        if (!(t.RunTimeMS < PLACEHOLDER_MS)) continue;
        times.push({
          e: t.AthleteLevelID,
          l: levelId,
          ipos: t.Ipos,
          ms: t.RunTimeMS ?? 0,
          rank: t.RankClass || 0,
          so: t.SortOrderClass || (t.RunTimeMS ?? 0) * 1000,
          pass: t.PassTime || '',
        });
      }
    }
  }

  return {
    race: { ...normalizeRaceSummary(R), lastLive: R.LastLiveTimeUtc || null },
    classes,
    courses,
    athletes,
    entries,
    times,
    version: doc.Version ?? null,
    built: doc.BuiltUtc ?? null,
  };
}

// ---------- selectors ----------

// Lookup tables built once per loaded race.
export function indexRace(data) {
  const classById = new Map();
  const levelById = new Map();
  for (const c of data.classes) {
    classById.set(c.id, c);
    for (const l of c.levels) levelById.set(l.id, { ...l, cls: c, course: data.courses[l.courseId] || { name: '', points: [] } });
  }
  const timesByEntry = new Map();
  for (const t of data.times) {
    if (!timesByEntry.has(t.e)) timesByEntry.set(t.e, new Map());
    timesByEntry.get(t.e).set(t.ipos, t);
  }
  const entryById = new Map(data.entries.map((e) => [e.id, e]));
  return { classById, levelById, timesByEntry, entryById };
}

export const finishIpos = (level) => level.course.points.find((p) => p.kind === 'finish')?.ipos ?? null;

// Which timing point a filter value means for a given round: 'finish' or an ipos number.
export function resolvePoint(level, point) {
  if (point == null || point === 'finish') return finishIpos(level);
  const ipos = Number(point);
  return level.course.points.some((p) => p.ipos === ipos && p.kind !== 'start') ? ipos : null;
}

// notstarted | course | finished | dns | dnf | dsq | lap
export function entryState(entry, idx) {
  const label = STATUS[entry.status];
  if (label === 'DNS') return 'dns';
  if (label === 'DNF') return 'dnf';
  if (label === 'DSQ') return 'dsq';
  if (label === 'LAP' || label === 'RAL') return 'lap';
  const level = idx.levelById.get(entry.l);
  const times = idx.timesByEntry.get(entry.id);
  const fin = level ? finishIpos(level) : null;
  if (times && fin != null && times.has(fin)) return 'finished';
  if (times && times.size) return 'course';
  if (DONE.has(entry.status)) return 'finished';
  return entry.status === 2 ? 'course' : 'notstarted';
}

export const favKey = (ath) => (ath.fis ? `fis:${ath.fis}` : `${ath.first} ${ath.last}|${ath.club}`.toLowerCase());

const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// filters: { classId, level (round name), q, club, team, region, nation, status, favOnly }, favs: Set of favKey
export function filterEntries(data, idx, filters = {}, favs = new Set()) {
  const q = filters.q ? norm(filters.q.trim()) : '';
  return data.entries.filter((e) => {
    if (filters.classId && e.c !== filters.classId) return false;
    const level = idx.levelById.get(e.l);
    if (!level) return false;
    if (filters.level && level.name !== filters.level) return false;
    const a = data.athletes[e.a];
    if (!a) return false;
    if (filters.club && a.club !== filters.club) return false;
    if (filters.team && a.team !== filters.team) return false;
    if (filters.region && a.region !== filters.region) return false;
    if (filters.nation && a.nation !== filters.nation) return false;
    if (filters.favOnly && !favs.has(favKey(a))) return false;
    if (filters.status && entryState(e, idx) !== filters.status) return false;
    if (q) {
      const hay = norm(`${e.bib} ${a.first} ${a.last} ${a.club} ${a.team}`);
      if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

// Distinct values for the filter dropdowns, from the whole race.
export function filterOptions(data) {
  const pick = (f) => [...new Set(Object.values(data.athletes).map(f).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'nb'));
  const levels = [];
  for (const c of data.classes) for (const l of c.levels) if (!levels.includes(l.name)) levels.push(l.name);
  return {
    clubs: pick((a) => a.club),
    teams: pick((a) => a.team),
    regions: pick((a) => a.region),
    nations: pick((a) => a.nation),
    levels,
  };
}

// Groups entries into one section per class and round, in programme order.
export function sections(data, idx, entries) {
  const by = new Map();
  for (const e of entries) {
    if (!by.has(e.l)) by.set(e.l, []);
    by.get(e.l).push(e);
  }
  const out = [];
  for (const c of data.classes) {
    for (const l of c.levels) {
      if (by.has(l.id)) out.push({ cls: c, level: idx.levelById.get(l.id), entries: by.get(l.id) });
    }
  }
  return out;
}

export const startList = (entries) => [...entries].sort((a, b) => a.sort - b.sort || a.bib - b.bib);

// Rank and gap to the leader for everyone with a time at one timing point of
// a round: Map of entry id -> { rank, diff }.
export function pointRanks(data, levelId, ipos) {
  const all = data.times.filter((t) => t.l === levelId && t.ipos === ipos).sort((a, b) => a.so - b.so || a.ms - b.ms);
  const best = all.length ? all[0].ms : 0;
  const rankOf = new Map();
  all.forEach((t, i) => {
    const prev = all[i - 1];
    const computed = prev && prev.so === t.so ? rankOf.get(prev.e).rank : i + 1;
    rankOf.set(t.e, { rank: t.rank > 0 ? t.rank : computed, diff: t.ms - best });
  });
  return rankOf;
}

// Result list for one round at one timing point. Ranks and gaps always refer
// to the whole class, so they stay correct when the list is filtered.
// Returns { ipos, ranked: [{entry, time, rank, diff}], others: [{entry, state}] }
export function resultList(data, idx, level, entries, point = 'finish') {
  const ipos = resolvePoint(level, point);
  if (ipos == null) return { ipos: null, ranked: [], others: [] };

  const rankOf = pointRanks(data, level.id, ipos);

  const ranked = [];
  const others = [];
  const order = { course: 0, notime: 1, notstarted: 1, lap: 2, dnf: 3, dsq: 4, dns: 5 };
  for (const e of entries) {
    const state = entryState(e, idx);
    const time = idx.timesByEntry.get(e.id)?.get(ipos);
    if (time && !['dns', 'dsq'].includes(state)) ranked.push({ entry: e, time, ...rankOf.get(e.id) });
    else others.push({ entry: e, state: state === 'finished' ? 'notime' : state });
  }
  ranked.sort((a, b) => a.time.so - b.time.so || a.rank - b.rank);
  others.sort((a, b) => order[a.state] - order[b.state] || a.entry.bib - b.entry.bib);
  return { ipos, ranked, others };
}

// Latest passings, newest first, for the live feed.
export function passings(data, idx, entries, { point = null, limit = 150 } = {}) {
  const wanted = new Set(entries.map((e) => e.id));
  const out = [];
  for (const t of data.times) {
    if (!wanted.has(t.e) || !t.pass) continue;
    const level = idx.levelById.get(t.l);
    if (!level) continue;
    const p = level.course.points.find((x) => x.ipos === t.ipos);
    if (!p || p.kind === 'segment' || p.kind === 'start') continue;
    if (point != null && resolvePoint(level, point) !== t.ipos) continue;
    out.push({ time: t, entry: idx.entryById.get(t.e), level, point: p });
  }
  out.sort((a, b) => (a.time.pass < b.time.pass ? 1 : a.time.pass > b.time.pass ? -1 : a.time.so - b.time.so));
  return out.slice(0, limit);
}

// Counts per state for the summary chips.
export function summary(entries, idx) {
  const s = { total: entries.length, finished: 0, course: 0, notstarted: 0, out: 0 };
  for (const e of entries) {
    const st = entryState(e, idx);
    if (st in s) s[st] += 1;
    else s.out += 1;
  }
  return s;
}

// 154760 -> "2:34.8" (decimals 1) / "2:34.76" (decimals 2); hours when needed.
export function formatTime(ms, decimals = 1) {
  if (ms == null) return '';
  const neg = ms < 0;
  const unit = 10 ** (3 - decimals);
  let v = Math.floor(Math.abs(ms) / unit);
  const frac = v % 10 ** decimals;
  v = Math.floor(v / 10 ** decimals);
  const s = v % 60;
  const m = Math.floor(v / 60) % 60;
  const h = Math.floor(v / 3600);
  const tail = `${String(s).padStart(2, '0')}.${String(frac).padStart(decimals, '0')}`;
  const body = h ? `${h}:${String(m).padStart(2, '0')}:${tail}` : `${m}:${tail}`;
  return (neg ? '-' : '') + body;
}

export const formatDiff = (ms, decimals = 1) => (ms > 0 ? `+${formatTime(ms, decimals)}` : '');

// Accepts a race id or a pasted live.nsftiming.no link.
export function parseRaceRef(text) {
  const m = String(text).trim().match(/(?:\/live\/|^)(\d{1,9})(?:\D|$)/);
  return m ? m[1] : null;
}
