import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRace, indexRace, filterEntries, filterOptions, sections, startList, resultList, passings,
  pointRanks, summary, entryState, resolvePoint, formatTime, formatDiff, parseRaceRef, clock, favKey,
} from '../src/live/model.js';

// A small race in the timing API's own format: one class, one round,
// start – 2.5 km – finish, five skiers.
const point = (Ipos, Name, extra = {}) => ({ Ipos, Name, Distance: Ipos * 2.5, IsVisible: true, IsStart: false, IsFinnish: false, TimingPointType: 1001, ...extra });
const athlete = (n, FirstName, LastName, Club, extra = {}) => ({
  ID: `a${n}`, FirstName, LastName, Club, Team: '', Region: 'Oslo Skikrets', Nation: 'NOR', Birth: '2000-05-01T00:00:00', FisCode: 0, ...extra,
});
const entry = (n, Status, extra = {}) => ({
  ID: `e${n}`, AthleteID: `a${n}`, LevelID: 'L1', ClassID: 'C1', Startno: n, StartTime: `2026-01-10T10:0${n}:00`, Status, SortOrder: n, ...extra,
});
const time = (n, Ipos, RunTimeMS, PassTime, extra = {}) => ({
  AthleteLevelID: `e${n}`, Ipos, RunTimeMS, RankClass: 0, SortOrderClass: RunTimeMS * 1000, PassTime: `2026-01-10T${PassTime}`, ...extra,
});

const raw = () => ({
  Race: {
    Id: '77', Name: ' Testrennet ', Place: 'Sjusjøen', Organizer: 'Testklubben', Federation: 'Norges Skiforbund Langrenn',
    Nation: 'NOR', RaceDateOnly: '2026-01-10', Sport: '1', IsLive: true,
    Courses: [{
      ID: 'K1', Name: '5 km',
      Intermediates: [
        point(2, 'Mål', { IsFinnish: true, TimingPointType: 3 }),
        point(0, 'Start', { IsStart: true, TimingPointType: 1 }),
        point(1, '2.5 km'),
        point(900, 'Start – 2.5 km', { TimingPointType: 1071 }),
      ],
    }],
    Class: {
      C1: {
        ID: 'C1', Name: 'Menn senior', Discipline: 'Individual Start Free', FreeTextDistance: '5 km', Gender: '1', SortOrder: 1, TimeFormat: 10,
        Level: { L1: { ID: 'L1', Level: 1, Name: 'Ground', CourseID: 'K1', StartTime: '2026-01-10T10:01:00', SortOrder: 1 } },
      },
    },
  },
  Athletes: [
    athlete(1, 'Ola', 'Nordmann', 'Lyn Ski', { Team: 'Team A', FisCode: 1234 }),
    athlete(2, 'Per', 'Åsen', 'Lyn Ski'),
    athlete(3, 'Nils', 'Berg', 'Heming', { Region: 'Akershus Skikrets' }),
    athlete(4, 'Jon', 'Dal', 'Heming', { Nation: 'SWE' }),
    athlete(5, 'Kai', 'Eng', 'Njård'),
  ],
  AthleteLevels: [entry(1, 5), entry(2, 5), entry(3, 1), entry(4, 102), entry(5, 1)],
  Times: {
    L1: {
      1: [time(1, 1, 400000, '10:07:40'), time(2, 1, 390000, '10:08:30'), time(3, 1, 395000, '10:09:35')],
      2: [time(1, 2, 800500, '10:14:20'), time(2, 2, 805000, '10:15:25')],
      900: [time(1, 900, 400000, '10:07:40')],
    },
  },
  Version: 3,
  BuiltUtc: '2026-01-10T10:16:00',
});

const load = () => {
  const data = normalizeRace(raw());
  return { data, idx: indexRace(data) };
};

test('normalizeRace: compact shape with ordered timing points', () => {
  const { data } = load();
  assert.deepEqual(data.race, {
    id: '77', name: 'Testrennet', place: 'Sjusjøen', organizer: 'Testklubben', federation: 'Norges Skiforbund Langrenn',
    nation: 'NOR', date: '2026-01-10', sport: '1', isLive: true, eventId: null, lastLive: null,
  });
  assert.deepEqual(data.courses.K1.points.map((p) => [p.ipos, p.kind]), [[0, 'start'], [1, 'split'], [2, 'finish'], [900, 'segment']]);
  assert.equal(data.classes[0].gender, 'M');
  assert.equal(data.classes[0].decimals, 1);
  assert.equal(data.athletes.a1.born, 2000);
  assert.equal(data.entries.length, 5);
  assert.equal(data.times.length, 6);
});

test('entryState: derived from status and recorded times', () => {
  const { data, idx } = load();
  const state = (n) => entryState(data.entries[n - 1], idx);
  assert.equal(state(1), 'finished');
  assert.equal(state(3), 'course'); // has a split, no finish time
  assert.equal(state(4), 'dns');
  assert.equal(state(5), 'notstarted');
  assert.deepEqual(summary(data.entries, idx), { total: 5, finished: 2, course: 1, notstarted: 1, out: 1 });
});

test('resultList: finish ranking with gaps, others listed after', () => {
  const { data, idx } = load();
  const level = idx.levelById.get('L1');
  const res = resultList(data, idx, level, data.entries);
  assert.equal(res.ipos, 2);
  assert.deepEqual(res.ranked.map((r) => [r.entry.bib, r.rank, r.diff]), [[1, 1, 0], [2, 2, 4500]]);
  assert.deepEqual(res.others.map((o) => [o.entry.bib, o.state]), [[3, 'course'], [5, 'notstarted'], [4, 'dns']]);
});

test('resultList: split point, and ranks survive filtering', () => {
  const { data, idx } = load();
  const level = idx.levelById.get('L1');
  const all = resultList(data, idx, level, data.entries, '1');
  assert.deepEqual(all.ranked.map((r) => [r.entry.bib, r.rank]), [[2, 1], [3, 2], [1, 3]]);
  const heming = filterEntries(data, idx, { club: 'Heming' });
  const res = resultList(data, idx, level, heming, '1');
  assert.deepEqual(res.ranked.map((r) => [r.entry.bib, r.rank, r.diff]), [[3, 2, 5000]]);
  assert.equal(resultList(data, idx, level, data.entries, '7').ipos, null);
});

test('pointRanks: equal times share a rank, API rank wins when given', () => {
  const doc = raw();
  doc.Times.L1[1][2].RunTimeMS = 390000;
  doc.Times.L1[1][2].SortOrderClass = 390000000;
  const data = normalizeRace(doc);
  const r = pointRanks(data, 'L1', 1);
  assert.deepEqual([r.get('e2').rank, r.get('e3').rank, r.get('e1').rank], [1, 1, 3]);

  const given = raw();
  given.Times.L1[2][0].RankClass = 7;
  assert.equal(pointRanks(normalizeRace(given), 'L1', 2).get('e1').rank, 7);
});

test('normalizeRace: placeholder times for DNF/DNS are dropped', () => {
  const doc = raw();
  doc.AthleteLevels[2].Status = 101;
  doc.Times.L1[2].push(time(3, 2, 120960000000, '00:00:00'), time(4, 2, 129600000000, '00:00:00'));
  const data = normalizeRace(doc);
  const idx = indexRace(data);
  assert.equal(data.times.length, 6);
  const res = resultList(data, idx, idx.levelById.get('L1'), data.entries);
  assert.deepEqual(res.ranked.map((r) => r.entry.bib), [1, 2]);
  assert.deepEqual(res.others.map((o) => [o.entry.bib, o.state]), [[5, 'notstarted'], [3, 'dnf'], [4, 'dns']]);
});

test('filterEntries: every filter', () => {
  const { data, idx } = load();
  const bibs = (f, favs) => filterEntries(data, idx, f, favs).map((e) => e.bib);
  assert.deepEqual(bibs({}), [1, 2, 3, 4, 5]);
  assert.deepEqual(bibs({ classId: 'C1', level: 'Ground' }), [1, 2, 3, 4, 5]);
  assert.deepEqual(bibs({ classId: 'nope' }), []);
  assert.deepEqual(bibs({ level: 'Final-A' }), []);
  assert.deepEqual(bibs({ club: 'Lyn Ski' }), [1, 2]);
  assert.deepEqual(bibs({ team: 'Team A' }), [1]);
  assert.deepEqual(bibs({ region: 'Akershus Skikrets' }), [3]);
  assert.deepEqual(bibs({ nation: 'SWE' }), [4]);
  assert.deepEqual(bibs({ status: 'finished' }), [1, 2]);
  assert.deepEqual(bibs({ status: 'dns' }), [4]);
  assert.deepEqual(bibs({ q: 'asen' }), [2]); // accents ignored
  assert.deepEqual(bibs({ q: 'lyn ola' }), [1]); // all words must match
  assert.deepEqual(bibs({ q: '5' }), [5]);
  assert.deepEqual(bibs({ favOnly: true }, new Set([favKey(data.athletes.a1), favKey(data.athletes.a5)])), [1, 5]);
});

test('filterOptions, sections and startList', () => {
  const { data, idx } = load();
  assert.deepEqual(filterOptions(data), {
    clubs: ['Heming', 'Lyn Ski', 'Njård'], teams: ['Team A'], regions: ['Akershus Skikrets', 'Oslo Skikrets'], nations: ['NOR', 'SWE'], levels: ['Ground'],
  });
  const secs = sections(data, idx, data.entries);
  assert.equal(secs.length, 1);
  assert.equal(secs[0].cls.name, 'Menn senior');
  assert.deepEqual(startList([...data.entries].reverse()).map((e) => e.bib), [1, 2, 3, 4, 5]);
});

test('passings: newest first, without section times', () => {
  const { data, idx } = load();
  const feed = passings(data, idx, data.entries);
  assert.deepEqual(feed.map((p) => [p.entry.bib, p.point.name]), [[2, 'Mål'], [1, 'Mål'], [3, '2.5 km'], [2, '2.5 km'], [1, '2.5 km']]);
  assert.deepEqual(passings(data, idx, data.entries, { point: 'finish' }).map((p) => p.entry.bib), [2, 1]);
  assert.equal(passings(data, idx, data.entries, { limit: 2 }).length, 2);
});

test('resolvePoint', () => {
  const { idx } = load();
  const level = idx.levelById.get('L1');
  assert.equal(resolvePoint(level, 'finish'), 2);
  assert.equal(resolvePoint(level, '900'), 900);
  assert.equal(resolvePoint(level, '0'), null); // the start is not a result point
});

test('formatting and parsing helpers', () => {
  assert.equal(formatTime(154760, 1), '2:34.7');
  assert.equal(formatTime(154760, 2), '2:34.76');
  assert.equal(formatTime(3725000, 1), '1:02:05.0');
  assert.equal(formatDiff(4500, 1), '+0:04.5');
  assert.equal(formatDiff(0, 1), '');
  assert.equal(clock('2026-11-28T09:05:15'), '09:05:15');
  assert.equal(clock('0001-01-01T00:00:00'), '');
  assert.equal(parseRaceRef('https://live.nsftiming.no/live/2926?v=LTF8LTF8MA'), '2926');
  assert.equal(parseRaceRef(' 2926 '), '2926');
  assert.equal(parseRaceRef('gålå'), null);
});
