import test from 'node:test';
import assert from 'node:assert/strict';
import { GRIND, grindInfo, grindOn, nextPicks } from '../js/grind.js';
import { dayMap } from '../js/stats.js';

const log = (d, m, a = 'Immersion') => ({ id: `${d}-${a}-${m}`, d, a, m, t: 0 });
const info = (logs, today) => grindInfo(dayMap(logs), today);

test('the week is Monday 28 December to Sunday 3 January, ten hours a day', () => {
  assert.deepEqual([GRIND.from, GRIND.to, GRIND.m, GRIND.a], ['2026-12-28', '2027-01-03', 600, 'Immersion']);
  assert.deepEqual(['2026-12-27', '2026-12-28', '2026-12-31', '2027-01-01', '2027-01-03', '2027-01-04'].map((d) => grindOn(d)),
    [false, true, true, true, true, false]);
});

test('only active immersion of the day counts', () => {
  const g = info([log('2026-12-30', 91), log('2026-12-30', 45, 'passive immersion'), log('2026-12-30', 4, 'Anki'), log('2026-12-29', 62)], '2026-12-30');
  assert.equal(g.done, 91);
  assert.equal(g.left, 509);
  assert.equal(g.complete, false);
  assert.equal(g.over, 0);
});

test('thirty blocks of 20 minutes fill one after the other', () => {
  const { blocks } = info([log('2026-12-30', 91)], '2026-12-30');
  assert.equal(blocks.length, 30);
  assert.deepEqual(blocks.slice(0, 6), [1, 1, 1, 1, 0.55, 0]);
  assert.ok(info([], '2026-12-30').blocks.every((b) => b === 0));
});

test('ten hours complete the day, more counts on top', () => {
  assert.equal(info([log('2026-12-30', 599)], '2026-12-30').complete, false);
  const g = info([log('2026-12-30', 600), log('2026-12-30', 35)], '2026-12-30');
  assert.deepEqual([g.complete, g.left, g.over], [true, 0, 35]);
  assert.ok(g.blocks.every((b) => b === 1) && g.blocks.length === 30);
});

test('the week lists all seven days across the new year; a weak day adds nothing to the next', () => {
  const g = info([log('2026-12-28', 610), log('2026-12-29', 62), log('2026-12-30', 91)], '2026-12-30');
  assert.deepEqual(g.days.map((x) => [x.d, x.m, x.state]), [
    ['2026-12-28', 610, 'done'], ['2026-12-29', 62, 'past'], ['2026-12-30', 91, 'today'],
    ['2026-12-31', 0, 'future'], ['2027-01-01', 0, 'future'], ['2027-01-02', 0, 'future'], ['2027-01-03', 0, 'future'],
  ]);
  assert.equal(g.total, 763);
  assert.equal(g.daysLeft, 5);
  assert.equal(g.left, 509, 'the goal stays ten hours');
  assert.equal(info([log('2027-01-03', 600)], '2027-01-03').days[6].state, 'done', 'today can be done too');
  assert.equal(info([], '2027-01-03').daysLeft, 1);
});

const NOW = Date.parse('2026-12-30T09:00:00Z');
const pick = (id, series, extra = {}) => ({ id, source: 'youtube', series, title: `T-${id}`, url: `https://x/${id}`, minutes: 30, ...extra });
const PICKS = [
  pick('a1', 'A'), pick('grind:netflix:B:2026-12-30', 'B', { source: 'netflix' }), pick('a2', 'A'),
  pick('old', 'C', { until: NOW / 1000 - 1 }), pick('radio:1', 'R', { source: 'radio' }), pick('d1', 'D'), pick('e1', 'E'),
];
const ids = (opts) => nextPicks(PICKS, { now: NOW, ...opts }).map((p) => p.id);

test('three next episodes from different series, without radio and expired ones', () => {
  assert.deepEqual(ids(), ['a1', 'grind:netflix:B:2026-12-30', 'd1']);
  assert.deepEqual(nextPicks(null), []);
});

test('an opened episode makes room for the next one, a Netflix series to keep watching stays', () => {
  assert.deepEqual(ids({ started: ['a1', 'grind:netflix:B:2026-12-30'] }), ['grind:netflix:B:2026-12-30', 'a2', 'd1']);
});

test('once everything was opened, the opened ones come back instead of an empty list', () => {
  const all = PICKS.filter((p) => p.series !== 'B');
  const started = all.map((p) => p.id);
  assert.deepEqual(nextPicks(all, { now: NOW, started }).map((p) => p.id), ['a1', 'd1', 'e1']);
});
