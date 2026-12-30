// The grind page: one week in the holidays with ten hours of active immersion a day. Only GRIND.a
// counts, every day starts at zero (a weak day is not carried over), and once the week is over
// the page and its tab are gone. Everything comes from the logs, so nothing extra is stored.

import { addDays, diffDays, eachDay } from './util.js?v=2.10.0';

export const GRIND = { a: 'Immersion', m: 600, from: '2026-12-28', to: '2027-01-03', block: 20 };

export const grindOn = (today, g = GRIND) => today >= g.from && today <= g.to;

/**
 * Today against the goal, `blocks` (how full each 20-minute block is, 0..1) and the week's days
 * with their state: done (goal reached, today too), today, past or future.
 */
export function grindInfo(dm, today, g = GRIND) {
  const amount = (d) => dm.get(d)?.by[g.a] || 0;
  const done = amount(today);
  const days = [...eachDay(g.from, g.to)].map((d) => {
    const m = amount(d);
    return { d, m, state: m >= g.m ? 'done' : d === today ? 'today' : d < today ? 'past' : 'future' };
  });
  return {
    done, goal: g.m, left: Math.max(0, g.m - done), over: Math.max(0, done - g.m), complete: done >= g.m,
    blocks: Array.from({ length: Math.ceil(g.m / g.block) }, (_, i) => Math.max(0, Math.min(1, (done - i * g.block) / g.block))),
    days, total: days.reduce((s, x) => s + x.m, 0), daysLeft: diffDays(today, addDays(g.to, 1)),
  };
}

/**
 * The next `n` episodes, one per series in the picks' own order, without radio. Opened ones make
 * room for the series' next episode, except a Netflix or TVer title to keep watching (`grind:…`),
 * which stands for the whole series. When everything was opened, the opened ones come back.
 */
export function nextPicks(picks, { started = [], n = 3, now = Date.now() } = {}) {
  const opened = new Set(started);
  const list = (picks || []).filter((p) => p.source !== 'radio' && !(p.until && p.until * 1000 <= now));
  const fresh = list.filter((p) => p.id.startsWith('grind:') || !opened.has(p.id));
  const seen = new Set();
  return (fresh.length ? fresh : list).filter((p) => {
    const s = p.series || p.title;
    return !seen.has(s) && seen.add(s);
  }).slice(0, n);
}
