import { allLogs, getKV, openStore, persistent, putLogs, setKV } from './store.js?v=2.10.0';
import { canonLog, defaultMeta, mergeLists, mergeMeta, renameActivity } from './merge.js?v=2.10.0';
import { Sync } from './sync.js?v=2.10.0';
import { parseInbox } from './inbox.js?v=2.10.0';
import * as St from './stats.js?v=2.10.0';
import * as Ch from './charts.js?v=2.10.0';
import { buildExport } from './export.js?v=2.10.0';
import { zip } from './zip.js?v=2.10.0';
import { ankiTimePC, markSeenPC, PC, PC_ACTIONS, PC_REPORT, pcAvailable, refreshPC, runPC } from './pc.js?v=2.10.0';
import { choosePick, NOW_REASONS, slimPicks, streams } from './now.js?v=2.10.0';
import { ankiAutoLogs } from './anki.js?v=2.10.0';
import { GRIND, grindInfo, grindOn, nextPicks } from './grind.js?v=2.10.0';
import {
  addDays, addMonths, dayOf, diffDays, eachDay, esc, fmtClock, fmtDate, fmtH, fmtMin, fmtMinShort, fmtNum, MONTHS, MONTHS_SHORT, pad, parseDuration,
  startOfWeek, timerLogId, todayStr, uid, weekday,
} from './util.js?v=2.10.0';

const VERSION = '2.10.0';
const $ = (sel, root = document) => root.querySelector(sel);
// activity colours that read well on the dark background
const PALETTE = ['#3ee6b5', '#7aa2ff', '#ffd27a', '#ff9ec4', '#b9a6ff', '#7fd1c7', '#e9a23b', '#ff8a6b', '#8fd3ff', '#c5e478'];
// default colours of earlier designs, swapped once for the current ones (colours picked by hand stay)
const OLD_COLORS = {
  // first design
  '#34d399': '#3ee6b5', '#8fb3e8': '#7aa2ff', '#e8c170': '#ffd27a', '#f472b6': '#ff9ec4', '#a78bfa': '#b9a6ff',
  '#2dd4bf': '#7fd1c7', '#fb923c': '#e9a23b', '#f87171': '#ff8a6b', '#38bdf8': '#8fd3ff', '#a3e635': '#c5e478',
  // 和 design (2.0)
  '#165e83': '#3ee6b5', '#89c3eb': '#7aa2ff', '#d0af4c': '#ffd27a', '#e16b8c': '#ff9ec4', '#7058a3': '#b9a6ff',
  '#7ebea5': '#7fd1c7', '#c39143': '#e9a23b', '#d05a6e': '#ff8a6b', '#5b7e91': '#8fd3ff', '#93b69c': '#c5e478',
};

const S = {
  logs: new Map(),
  picks: null, // picks.json from the data repo: the PC's Anki recommendations on every device
  meta: defaultMeta(),
  device: { token: '', owner: 'Hasi-hby', repo: 'nihongo-tracker-data', name: guessDevice() },
  ui: { view: 'home', theme: 'dark', period: 'week', homeRange: 'day', anchor: null, heatYear: null, logQ: '', logA: '', logDay: '',
    logWeeks: 8, logOpen: null, logOpenNow: [], // the logs page: weeks shown, days opened by hand (null: the newest)
    nowReason: '', nowSkip: [], nowShown: null }, // the "Jetzt" card, this session only
  ver: 0,
};
let cache = { ver: -1 };
let sync;
let pendingRender = false;
let justSealed = false;
let justLogged = false; // today's minutes light up after a new log
let animateView = true; // the first render and every page change slide in
let countUp = true; // the streak counts up once per app start
let animateCard = ''; // cards whose content was just switched (Heute/Woche, statistics period) build up anew
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wide = () => matchMedia('(min-width: 860px)').matches; // the desktop layout: tabs on top, no bottom bar
const big = () => matchMedia('(min-width: 1280px)').matches; // a big screen: home and statistics in two columns
const tier = () => (big() ? 2 : wide() ? 1 : 0);
let drawnTier = -1; // the layout the page was last drawn in (home and statistics differ per tier)

function guessDevice() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'PC';
  if (/Mac/.test(ua)) return 'Mac';
  return 'Gerät';
}

// ---- Accessors ---------------------------------------------------------------

const settings = () => S.meta.settings || {};
const ws = () => settings().weekStart ?? 1;
const today = () => todayStr(settings().dayEnd || 0);
const byOrder = (a, b) => (a.o ?? 0) - (b.o ?? 0);
const acts = () => (S.meta.activities || []).filter((a) => !a.x).sort(byOrder);
const shortcuts = () => (S.meta.shortcuts || []).filter((s) => !s.x).sort(byOrder);
const quests = () => (S.meta.quests || []).filter((q) => !q.x);
const timer = () => S.meta.timer || { state: 'idle' };
const pct = (x) => Math.max(0, Math.min(100, x * 100)).toFixed(1);
const days = (n) => `${fmtNum(n)} Tag${n === 1 ? '' : 'e'}`;
const CHORUS_DEFAULTS = { on: true, a: 'phonetic training', m: 5, from: 14, until: 16 };
const chorusCfg = () => ({ ...CHORUS_DEFAULTS, ...(settings().chorus || {}) });
const TIMER_WARN_MIN = 180; // longer runs are probably a forgotten timer: ask before logging

/** ms until the current tracking day ends (midnight, or the custom day end). */
function msUntilDayEnd() {
  const now = new Date(), end = new Date(now);
  end.setHours(settings().dayEnd || 0, 0, 0, 0);
  if (end <= now) end.setDate(end.getDate() + 1);
  return end - now;
}

function colorOf(name) {
  const a = (S.meta.activities || []).find((x) => x.name === name);
  if (a) return a.color;
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** Activities in display order, including names that only appear in logs. */
function chartActs(by) {
  const known = acts().map((a) => ({ name: a.name, color: a.color }));
  const names = new Set(known.map((a) => a.name));
  const extra = Object.keys(by).filter((n) => !names.has(n)).map((n) => ({ name: n, color: colorOf(n) }));
  return [...known, ...extra];
}

/** Everything derived from the logs, recomputed only when data or the day changes. */
function D() {
  const t = today();
  if (cache.ver === S.ver && cache.today === t) return cache;
  const logs = [...S.logs.values()];
  const live = logs.filter((l) => !l.x);
  const dm = St.dayMap(live);
  const cc = chorusCfg();
  const chorus = St.chorusInfo(dm, t, { activity: cc.a, min: cc.m });
  const goals = quests().map((q) => ({ q, p: St.questProgress(q, dm, t, ws()) }));
  // the day's seal: something logged, chorus done (when on) and every daily goal met
  const sealed = (dm.get(t)?.total || 0) > 0 && (!cc.on || chorus.state === 'done')
    && goals.every(({ q, p }) => q.scope !== 'day' || p.complete);
  cache = {
    ver: S.ver, today: t, logs, live, dm, chorus, goals, sealed,
    streak: St.streakInfo(dm, t), tot: St.totals(dm), qh: St.questHistory(quests(), dm, t),
    firstDay: [...dm.keys()].sort()[0] || t,
    grind: grindOn(t) ? grindInfo(dm, t) : null, // only in the grind week
  };
  return cache;
}

function relDay(d) {
  const t = today();
  if (d === t) return 'heute';
  if (d === addDays(t, -1)) return 'gestern';
  return fmtDate(d, { weekday: true, year: d.slice(0, 4) !== t.slice(0, 4) });
}

const clock = (ms) => { const x = new Date(ms); return `${pad(x.getHours())}:${pad(x.getMinutes())}`; };

// ---- Mutations ----------------------------------------------------------------

async function saveLog(l, { desc, prevYear } = {}) {
  const c = canonLog({ ...l, u: Date.now() });
  S.logs.set(c.id, c);
  await putLogs([c]);
  sync.markYear(c.d.slice(0, 4), desc);
  if (prevYear && prevYear !== c.d.slice(0, 4)) sync.markYear(prevYear);
  S.ver++;
  sync.schedule();
  if (c.a === 'Anki' && c.src !== 'anki') syncAnki(); // a hand-made Anki log: the automatic one adapts
}

/** Many logs at once (e.g. renaming an activity): one store write and one sync mark per year. */
async function saveLogs(list, desc) {
  const c = list.map(canonLog);
  c.forEach((l) => S.logs.set(l.id, l));
  await putLogs(c);
  new Set(c.map((l) => l.d.slice(0, 4))).forEach((y) => sync.markYear(y, desc));
  S.ver++;
  sync.schedule();
}

async function addLog({ id, a, m, d, t, n, md, src = 'manual' }) {
  const before = D();
  const l = { id: id || uid(), d: d || today(), t: t || Date.now(), a, m, n, md, src };
  await saveLog(l, { desc: `+${fmtMin(m)} ${a}` });
  const after = D();
  justSealed = !before.sealed && after.sealed;
  justLogged = true;
  render();
  toast(`${fmtMin(m)} ${a} geloggt`, { label: 'Rückgängig', fn: () => deleteLog(l.id, true) });
  milestones(before, after).forEach((note) => toast(note));
  return l;
}

async function deleteLog(id, quiet = false) {
  const l = S.logs.get(id);
  if (!l || l.x) return;
  await saveLog({ ...l, x: 1 }, { desc: `−${fmtMin(l.m)} ${l.a}` });
  render();
  if (!quiet) toast('Log gelöscht', { label: 'Rückgängig', fn: () => restoreLog(id) });
  else toast('Rückgängig gemacht');
}

async function restoreLog(id) {
  const { x, ...rest } = S.logs.get(id);
  await saveLog(rest, { desc: `+${fmtMin(rest.m)} ${rest.a}` });
  render();
}

async function setMeta(mutate, desc, delay = 3000) {
  mutate(S.meta);
  await setKV('meta', S.meta);
  sync.markMeta(desc);
  S.ver++;
  sync.schedule(delay);
  render();
}

function upsertItem(list, item) {
  return (m) => {
    m[list] = m[list] || [];
    const i = m[list].findIndex((x) => x.id === item.id);
    const next = { ...(i >= 0 ? m[list][i] : {}), ...item, u: Date.now() };
    if (i >= 0) m[list][i] = next; else m[list].push(next);
  };
}

function setSettings(patch, desc) {
  return setMeta((m) => { m.settings = { ...m.settings, ...patch, u: Date.now() }; }, desc);
}

/** Swap the first design's activity colours for their 和色 counterparts. Runs once: afterwards nothing matches. */
function migrateColors() {
  const old = (S.meta.activities || []).filter((a) => OLD_COLORS[a.color?.toLowerCase()]);
  if (!old.length) return null;
  return setMeta((m) => old.forEach((a) => upsertItem('activities', { id: a.id, color: OLD_COLORS[a.color.toLowerCase()] })(m)), 'Farben');
}

// ---- Timer ----------------------------------------------------------------------

const timerElapsed = (tm = timer()) => (tm.acc || 0) + (tm.state === 'running' ? Date.now() - tm.start : 0);

function setTimer(next, desc) {
  return setMeta((m) => { m.timer = { ...next, u: Date.now() }; }, desc, 800);
}

function startTimer(a) {
  const now = Date.now();
  return setTimer({ state: 'running', a, start: now, begin: now, acc: 0 }, `Timer ${a}`);
}

async function timerAction(kind) {
  const tm = timer();
  if (kind === 'start') {
    const a = $('#timerAct')?.value || acts()[0]?.name || 'Immersion';
    return startTimer(a);
  }
  if (kind === 'pause') return setTimer({ ...tm, state: 'paused', acc: timerElapsed(tm), start: null }, 'Timer pausiert');
  if (kind === 'resume') return setTimer({ ...tm, state: 'running', start: Date.now() }, 'Timer weiter');
  if (kind === 'discard') return setTimer({ state: 'idle' }, 'Timer verworfen');
  if (kind === 'stop') {
    const ms = timerElapsed(tm), mins = Math.round(ms / 60000);
    const entry = {
      id: timerLogId(tm), a: tm.a, m: mins, d: dayOf(tm.begin || Date.now(), settings().dayEnd || 0), t: tm.begin, md: tm.md, src: 'timer',
    };
    if (mins > TIMER_WARN_MIN) {
      // paused until confirmed: cancelling the dialog loses nothing
      if (tm.state === 'running') await setTimer({ ...tm, state: 'paused', acc: ms, start: null }, 'Timer pausiert');
      return openLogModal(null, {
        ...entry,
        title: `Timer lief ${fmtMin(mins)} – stimmt das?`,
        sub: 'Falls du ihn vergessen hast, korrigiere die Dauer. Abbrechen lässt den Timer pausiert.',
        onSaved: () => setTimer({ state: 'idle' }, 'Timer gestoppt'),
      });
    }
    await setTimer({ state: 'idle' }, 'Timer gestoppt');
    if (mins < 1) { toast('Unter einer Minute, nichts geloggt'); return; }
    await addLog(entry);
  }
}

// ---- Milestones --------------------------------------------------------------------

/** Short notes for what a new log completed: the day's seal, the chorus duty, goals. */
function milestones(before, after) {
  const notes = [];
  if (after.grind?.complete && !before.grind?.complete) notes.push(`${fmtMin(after.grind.goal)} geschafft ✓`);
  if (!before.sealed && after.sealed) return [...notes, 'Tag erfüllt ✓'];
  if (chorusCfg().on && before.chorus.state !== 'done' && after.chorus.state === 'done') {
    notes.push(before.chorus.state === 'penalty' ? 'Nachgeholt, deine Chorus-Serie läuft weiter' : 'Chorus erledigt');
  }
  const was = new Map(before.goals.map(({ q, p }) => [q.id, p.complete]));
  for (const { q, p } of after.goals) if (p.complete && !was.get(q.id)) notes.push(`Ziel erreicht: ${goalName(q)}`);
  return notes;
}

function chorusLog() {
  const cc = chorusCfg();
  return openLogModal(null, { a: cc.a, m: D().chorus.need, src: 'shortcut', quick: true });
}

// ---- Toasts ---------------------------------------------------------------------------

function toast(msg, action = null) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action.label)}</button>` : ''}`;
  if (action) el.querySelector('button').onclick = () => { el.remove(); action.fn(); };
  $('#toasts').append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 220); }, action ? 6000 : 3000);
}

/** Count an element's number up from zero; `ease` maps time (0..1) to progress, `fmt` writes each step. */
function countNumber(el, target, { fmt = (v) => fmtNum(Math.round(v)), dur = 900, ease = (p) => 1 - (1 - p) ** 3 } = {}) {
  if (!el || !(target > 0)) return;
  const t0 = performance.now();
  const step = (now) => {
    if (!el.isConnected) return;
    const p = Math.min(1, (now - t0) / dur);
    el.textContent = fmt(p < 1 ? target * ease(p) : target); // the last step is exactly the rendered value
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** The streak counts up from zero, fast at first, then slowing down. */
function countTo(el) {
  const target = parseInt(el?.textContent.replace(/\D/g, ''), 10);
  if (target > 1) countNumber(el, target);
}

/** The number in a ring grows in step with the ring as it closes. */
function countRing(el) {
  countNumber(el, +el.dataset.count, { fmt: el.dataset.fmt === 'h' ? fmtH : fmtMin, dur: Ch.DRAW_MS, ease: Ch.sweptAt });
}

// ---- Views ----------------------------------------------------------------------------

const ICON_PATHS = {
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM11 1h2v3h-2zm0 19h2v3h-2zM1 11h3v2H1zm19 0h3v2h-3zM4.2 2.8l2.1 2.1-1.4 1.4-2.1-2.1zm13.4 13.4 2.1 2.1-1.4 1.4-2.1-2.1zM2.8 19.8l2.1-2.1 1.4 1.4-2.1 2.1zM16.2 6.4l2.1-2.1 1.4 1.4-2.1 2.1z',
  calendar: 'M7 2h2v2h6V2h2v2h3a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3zm-2 8v9h14v-9zm0-2h14V6H5z',
  bolt: 'M13 2 4 14h6l-1 8 9-12h-6z',
  timer: 'M9 1h6v2H9zm3 4a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 2a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm-1 2h2v5h-2z',
  target: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm0 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
  grid: 'M3 3h5v5H3zm6.5 0h5v5h-5zM16 3h5v5h-5zM3 9.5h5v5H3zm6.5 0h5v5h-5zm6.5 0h5v5h-5zM3 16h5v5H3zm6.5 0h5v5h-5zm6.5 0h5v5h-5z',
  history: 'M13 3a9 9 0 0 0-9 9H1l4 4 4-4H6a7 7 0 1 1 2.05 4.95l-1.41 1.41A9 9 0 1 0 13 3zm-1 5v5l4.25 2.52.77-1.28-3.52-2.09V8z',
  wave: 'M2 12h2l2-6 3 12 3-14 3 16 3-10 2 2h2v2h-3.2L18 13l-3 10-3-16-3 13-2.8-11L5 14H2z',
  plus: 'M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z',
  edit: 'M4 17.25V20h2.75L17.8 8.94l-2.75-2.75zM20.7 6.04a1 1 0 0 0 0-1.41l-1.34-1.34a1 1 0 0 0-1.41 0l-1.13 1.13 2.75 2.75z',
  tv: 'M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-8v2h4v2H7v-2h4v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v9h16V6z',
  close: 'M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4z',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm-1 3h2v4.6l3.7 2.2-1 1.7L11 12.7z',
  flag: 'M5 2h2v20H5zm3 1h11l-2.5 4.5L19 12H8z',
  stack: 'M4 4h4v6H4zm0 7h4v9H4zm6-7h4v10h-4zm0 11h4v5h-4zm6-11h4v3h-4zm0 4h4v12h-4z',
  play: 'M8 5v14l11-7z',
  search: 'M10 2a8 8 0 1 0 4.9 14.3l5.4 5.4 1.4-1.4-5.4-5.4A8 8 0 0 0 10 2zm0 2a6 6 0 1 1 0 12 6 6 0 0 1 0-12z',
  chevron: 'M9 6l6 6-6 6-1.4-1.4 4.6-4.6-4.6-4.6z',
  up: 'M12 7l6 6-1.4 1.4-4.6-4.6-4.6 4.6L6 13z',
  down: 'M12 17l-6-6 1.4-1.4 4.6 4.6 4.6-4.6L18 11z',
};
const icon = (name, size = 18) => `<svg class="ic" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="${ICON_PATHS[name]}"/></svg>`;

/** The glowing streak and the last seven days; on a phone also the thin line towards an average day. */
function heroBlock(d, { progress = true } = {}) {
  const s = d.streak, avg = St.avgPerDay(d.dm, d.today);
  const record = s.current > 0 && s.current >= s.longest;
  return `<section class="hero ${d.sealed ? 'done' : ''} ${d.sealed && justSealed ? 'just-done' : ''}">
      <div class="hero-num num">${fmtNum(s.current)}</div>
      <div class="hero-sub">${s.current === 1 ? 'Tag' : 'Tage'} am Stück${record ? ' · Rekord' : ''}${d.sealed ? ' · <span class="done-mark">Tag erfüllt ✓</span>' : ''}</div>
      ${progress ? todayProgress(d, avg) : ''}
      ${Ch.weekBars(d.dm, d.today, { avg })}
    </section>`;
}

/** When the chorus is due by the clock: before its hours, in them, or after (the day end then is near). */
function chorusTime(cc) {
  let hour = new Date().getHours();
  if (hour < (settings().dayEnd || 0)) hour += 24; // with a custom day end the hours after midnight still belong to the evening before
  return hour >= cc.until ? 'late' : hour >= cc.from ? 'now' : 'early';
}

/** Wide screens: today, the week, the total and the chorus side by side under the streak. */
function statStrip(d) {
  const s = d.streak, done = d.dm.get(d.today)?.total || 0;
  const week = St.sumRange(d.dm, startOfWeek(d.today, ws()), d.today);
  const avg = St.avgPerDay(d.dm, d.today);
  const ms = St.nextMilestone(d.tot.total, avg, d.today);
  const stat = (label, value, sub, id = '') => `<div class="stat" ${id}><span class="stat-label">${label}</span><b class="num">${value}</b>${sub}</div>`;
  let todaySub = '<small></small>';
  if (s.atRisk) todaySub = '<small class="warn">noch nichts, die Serie endet heute Nacht</small>';
  else if (d.sealed) todaySub = '<small class="ok">Tag erfüllt ✓</small>';
  else if (avg > 0) todaySub = done >= avg ? '<small class="ok">Schnitt erreicht ✓</small>' : `<small>noch ${fmtMin(avg - done)} bis zu deinem Schnitt</small>`;
  const when = ms.date ? `${fmtNum(ms.hours)} h etwa am ${fmtDate(ms.date, { year: ms.date.slice(0, 4) !== d.today.slice(0, 4) })}` : `noch ${fmtNum(Math.ceil(ms.leftMin / 60))} h bis ${fmtNum(ms.hours)} h`;
  let chorus = '';
  const cc = chorusCfg();
  if (cc.on) {
    const c = d.chorus, clockEl = `<span class="num" id="cqCountdown">${fmtClock(msUntilDayEnd())}</span>`;
    let sub;
    if (c.state === 'done') sub = `<small class="ok">✓ erledigt · Serie ${days(c.current)}</small>`;
    else if (c.state === 'penalty') sub = `<small class="warn">Nachholtag, noch ${clockEl}</small>`;
    else {
      const t = chorusTime(cc);
      sub = t === 'now' ? '<small class="ok">Jetzt ist Chorus-Zeit</small>'
        : t === 'late' ? `<small class="warn">noch ${clockEl}${c.current > 0 ? ', sonst Nachholtag' : ''}</small>`
          : `<small>ab ${cc.from} Uhr · Serie ${days(c.current)}</small>`;
    }
    const btn = c.state === 'done' ? '' : `<button class="line-btn ${c.state === 'penalty' ? 'warn' : ''}" data-action="chorus-log">Loggen</button>`;
    chorus = stat(`Chorus heute${btn}`, `${fmtMin(c.doneToday)} / ${fmtMin(c.need)}`, sub);
  }
  return `<section class="card stat-strip">
    ${stat('heute', `<span class="${justLogged ? 'flash' : ''}">${fmtMin(done)}</span>`, todaySub)}
    ${stat('diese Woche', fmtH(week), avg > 0 ? `<small>Ø ${fmtMinShort(avg)} am Tag zuletzt</small>` : '<small></small>')}
    ${stat('gesamt', `${fmtNum(Math.floor(d.tot.total / 60))} h`, `<small>${when}</small>`)}
    ${chorus}</section>`;
}

/** Top of the home page on a phone: the streak, then today's lines. */
function headCard(d) {
  const s = d.streak;
  const week = St.sumRange(d.dm, startOfWeek(d.today, ws()), d.today);
  const avg = St.avgPerDay(d.dm, d.today);
  const ms = St.nextMilestone(d.tot.total, avg, d.today);
  const when = ms.date ? `${SEP}<span class="nw">etwa ${fmtDate(ms.date, { year: ms.date.slice(0, 4) !== d.today.slice(0, 4) })}</span>` : '';
  return `${heroBlock(d)}
    <div class="lines">
      <div class="line"><span>heute <b class="num ${justLogged ? 'flash' : ''}">${fmtMin(d.dm.get(d.today)?.total || 0)}</b></span><span>Woche <b class="num">${fmtH(week)}</b></span></div>
      ${s.atRisk ? '<div class="line warn">Heute ist noch nichts geloggt. Ohne Log endet die Serie heute Nacht.</div>' : ''}
      <div class="line"><span class="muted"><span class="nw"><b class="num">${fmtNum(Math.floor(d.tot.total / 60))} h</b> gesamt</span>${SEP}<span class="nw">noch <b class="num">${fmtNum(Math.ceil(ms.leftMin / 60))} h</b> bis ${fmtNum(ms.hours)} h</span>${when}</span></div>
      ${chorusBlock(d)}
    </div>`;
}

/** A thin line under the streak: how far today is towards an average day (last 30 days). */
function todayProgress(d, avg) {
  if (!(avg > 0)) return '';
  const done = d.dm.get(d.today)?.total || 0;
  const reached = done >= avg;
  return `<div class="tprog ${reached ? 'reached' : ''}"><div class="tprog-bar"><i style="width:${pct(done / avg)}%"></i></div>
    <div class="tprog-txt">${reached ? `Schnitt erreicht ✓ (${fmtH(avg)} am Tag)` : `noch <b class="num">${fmtMin(avg - done)}</b> bis zu deinem Schnitt`}</div></div>`;
}

function logItem(l, { date = true } = {}) {
  return `<div class="item">
    <span class="dot" style="background:${colorOf(l.a)}"></span>
    <div class="what"><div><b>${esc(l.a)}</b> · <span class="num">${fmtMin(l.m)}</span>${l.md ? ` · ${esc(l.md)}` : ''}</div>
      ${l.n ? `<div class="note">${esc(l.n)}</div>` : ''}</div>
    <div class="right"><span class="muted small">${date ? relDay(l.d) + ' · ' : ''}${clock(l.t)}${l.src === 'anki' ? ' · auto' : ''}</span>
      <button class="link" data-action="edit-log" data-id="${esc(l.id)}" aria-label="Bearbeiten">${icon('edit', 16)}</button></div></div>`;
}

const scopeOf = (q) => St.QUEST_SCOPES.find((s) => s.id === q.scope) || St.QUEST_SCOPES[0];
const goalName = (q) => q.name || `${q.a || 'Gesamt'}: ${fmtMin(q.m)}${scopeOf(q).per}`;
const GOAL_TITLES = { day: 'Tagesziele', week: 'Wochenziele', month: 'Monatsziele' };
const WD = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
// between phrases kept whole with .nw: a wrapping line breaks after the dot, never inside a phrase
const SEP = ' · ';

/** Statistics page: chorus streak numbers and the last five weeks as a small calendar. */
function chorusCard(d) {
  const cc = chorusCfg();
  if (!cc.on) return '';
  const c = d.chorus;
  const start = addDays(startOfWeek(d.today, ws()), -28);
  const cells = [...eachDay(start, addDays(start, 34))].map((day) => {
    let st = c.marks.get(day) || '';
    if (day === d.today) st = c.state === 'done' ? 'done' : c.state === 'penalty' ? 'penalty' : 'today';
    else if (day > d.today) st = 'future';
    else if (!st && c.first && day >= c.first) st = 'missed';
    const label = { done: 'erledigt', redeemed: 'nachgeholt', missed: 'verpasst', penalty: 'heute Nachholtag', today: 'heute offen' }[st] || '';
    const m = d.dm.get(day)?.by[cc.a] || 0;
    return `<i class="cc-${st || 'none'}" title="${fmtDate(day, { weekday: true })}${label ? ` · ${label}` : ''}${m ? ` · ${fmtMin(m)}` : ''}">${+day.slice(8)}</i>`;
  }).join('');
  const wd = [...eachDay(start, addDays(start, 6))].map((x) => `<b>${WD[new Date(`${x}T12:00`).getDay()]}</b>`).join('');
  return `<div class="card"><div class="card-head"><h2>${icon('wave')} Chorus</h2><span class="sub">täglich ${fmtMin(cc.m)} ${esc(cc.a)} · verpasst = am nächsten Tag doppelt</span></div>
    <div class="cols-2">
      <div class="stat-list">
        <div class="stat-row"><span>Aktuelle Serie</span><b>${days(c.current)}</b></div>
        <div class="stat-row"><span>Längste Serie</span><b>${days(c.longest)}</b></div>
        <div class="stat-row"><span>Tage erledigt</span><b>${fmtNum(c.daysDone)}</b></div>
        <div class="stat-row"><span>Nachgeholt</span><b>${fmtNum(c.redeemedCount)}</b></div>
        <div class="stat-row"><span>Chorusing gesamt</span><b>${fmtH(c.totalMin)}</b></div>
      </div>
      <div><div class="ccal">${wd}${cells}</div>
        <div class="ccal-legend small muted"><span><i class="cc-done"></i>erledigt</span><span><i class="cc-redeemed"></i>nachgeholt</span>
          <span><i class="cc-missed"></i>verpasst</span><span><i class="cc-penalty"></i>Nachholtag</span></div></div>
    </div></div>`;
}

/** Today's chorus duty as a line, or the catch-up day after a missed one. */
function chorusBlock(d) {
  const cc = chorusCfg();
  if (!cc.on) return '';
  const c = d.chorus, need = c.need, done = c.doneToday;
  const serie = `Serie ${days(c.current)}`;
  const logBtn = `<button class="line-btn" data-action="chorus-log">Loggen</button>`;

  if (c.state === 'done') {
    return `<div class="line"><span><span class="ok">✓</span> Chorus erledigt · heute ${fmtMin(done)}</span><span class="muted small">${serie}</span></div>`;
  }
  if (c.state === 'penalty') {
    return `<div class="line warn block"><div class="line-top"><b>Nachholtag</b><span class="num" id="cqCountdown">${fmtClock(msUntilDayEnd())}</span></div>
      <div>Gestern kein Chorus. Heute <b>${fmtMin(need)}</b>, dann zählt gestern mit. Sonst endet deine Chorus-Serie von <b>${days(c.current)}</b>.</div>
      <div class="bar"><i style="width:${pct(done / need)}%"></i></div>
      <div class="line-top"><span class="num">${fmtMin(done)} / ${fmtMin(need)}</span>${logBtn}</div></div>`;
  }
  // open
  const time = chorusTime(cc);
  let hint = `ab ${cc.from} Uhr · ${serie}`, cls = '';
  if (time === 'now') { hint = `Jetzt ist Chorus-Zeit, ${fmtMin(need)} genügen`; cls = 'now'; }
  else if (time === 'late') {
    hint = c.current > 0
      ? `Noch <b class="num" id="cqCountdown">${fmtClock(msUntilDayEnd())}</b>, sonst wird morgen ein Nachholtag`
      : `Heute geht noch was: <b class="num" id="cqCountdown">${fmtClock(msUntilDayEnd())}</b>`;
    cls = 'late';
  }
  return `<div class="line block ${cls}"><div class="line-top"><span>Chorus heute <b class="num">${fmtMin(done)} / ${fmtMin(need)}</b></span>${logBtn}</div>
    <div class="line-sub">${hint}</div></div>`;
}

function shortcutsCard({ big = false } = {}) {
  return `<div class="card plain"><div class="card-head"><h2>${icon('bolt')} Schnell loggen</h2>
      <button class="btn btn-sm btn-ghost" data-action="goto-settings" data-anchor="shortcuts">${icon('edit', 14)} Bearbeiten</button></div>
    <div class="shortcuts ${big ? 'big' : ''}">${shortcuts().map((sc, i) => `<button class="sc" data-action="shortcut" data-id="${esc(sc.id)}" style="--c:${colorOf(sc.a)}">
      <b>${esc(sc.a)}</b><span class="num">${fmtMin(sc.m)}</span>${i < 9 ? `<kbd>${i + 1}</kbd>` : ''}</button>`).join('')}
      <button class="sc sc-add" data-action="new-log"><b>${icon('plus', 16)} Aktivität</b><span>frei eintragen</span><kbd>N</kbd></button></div></div>`;
}

/** "noch 11 h 5 min · 55 min vor Plan · dann 3 h 42 min / Tag bis So" for a running week or month goal. */
function paceLine(q, pace) {
  const ahead = pace.ahead >= 15;
  const off = Math.abs(pace.ahead) < 15 ? 'im Plan' : `${fmtMin(Math.abs(pace.ahead))} ${ahead ? 'vor' : 'hinter'} Plan`;
  const until = q.scope === 'week' ? WD[new Date(`${pace.end}T12:00`).getDay()] : fmtDate(pace.end, { year: false });
  const rest = pace.daysLeft > 1 ? `dann ${fmtMin(Math.ceil(pace.perDay))} / Tag bis ${until}` : 'letzter Tag';
  return `<span class="nw">noch ${fmtMin(pace.left)}</span>${SEP}<span class="nw${ahead ? ' pace-ahead' : ''}">${off}</span>${SEP}<span class="nw">${rest}</span>`;
}

/** A week or month goal's last 12 weeks (6 months) as dots: reached, nearly (80 %+) or missed. */
function goalHistoryRow(q, d) {
  const hist = St.goalHistory(q, d.dm, d.today, ws());
  if (!hist.length) return '';
  const week = q.scope === 'week';
  const label = (h) => (week ? `${fmtDate(h.start, { year: false })} – ${fmtDate(h.end, { year: false })}` : `${MONTHS[+h.start.slice(5, 7) - 1]} ${h.start.slice(0, 4)}`);
  const hits = hist.filter((h) => h.complete).length;
  return `<div class="qhist"><span class="qhist-dots">${hist.map((h) => `<i class="${h.complete ? 'ok' : h.near ? 'near' : 'miss'}"
      title="${label(h)} · ${fmtMin(h.done)} (${Math.floor(h.pct * 100)} %)"></i>`).join('')}</span>
    <span>in ${hits} der letzten ${hist.length} ${week ? 'Wochen' : 'Monate'} erreicht</span></div>`;
}

function goalsPanel(d, { glass = false } = {}) {
  const box = `card ${glass ? '' : 'plain'}`;
  const row = ({ q, p }) => {
    const pace = p.complete ? null : St.questPace(q, d.dm, d.today, ws());
    return `<button class="quest ${p.complete ? 'done' : ''}" data-action="quest-edit" data-id="${esc(q.id)}">
      <div class="quest-top"><span class="quest-name">${esc(goalName(q))}</span>
        <span class="num quest-amt">${fmtMin(p.done)} / ${fmtMin(p.target)}</span></div>
      <div class="bar ${p.complete ? 'done' : ''}"><i style="width:${pct(p.pct)}%"></i>${pace?.expected > 0 ? `<b class="pace" style="left:${pct(pace.expectedPct)}%"></b>` : ''}</div>
      <div class="quest-sub">${p.complete ? 'Erreicht' : pace ? paceLine(q, pace) : `noch ${fmtMin(p.target - p.done)}`}${q.name ? ` · ${esc(q.a || 'Gesamt')}` : ''}</div>
      ${goalHistoryRow(q, d)}</button>`;
  };
  const head = `<div class="card-head"><h2>${icon('target')} Ziele</h2>
    <button class="btn btn-sm btn-ghost" data-action="quest-new">${icon('plus', 14)} Ziel</button></div>`;
  if (!d.goals.length) {
    return `<div class="${box}">${head}
      <p class="muted small" style="margin:0 0 10px">Eigene Ziele für den Tag, die Woche oder den Monat. Oder nimm einen Vorschlag:</p>
      <div class="row">
        <button class="btn btn-sm" data-action="quest-suggest" data-scope="day" data-a="" data-m="180">Täglich 3 h gesamt</button>
        <button class="btn btn-sm" data-action="quest-suggest" data-scope="day" data-a="Anki" data-m="15">Anki 15 min / Tag</button>
        <button class="btn btn-sm" data-action="quest-suggest" data-scope="week" data-a="" data-m="1500">25 h / Woche</button>
      </div></div>`;
  }
  const groups = St.QUEST_SCOPES.map((s) => [s.id, d.goals.filter(({ q }) => q.scope === s.id)]).filter(([, l]) => l.length);
  return `<div class="${box}">${head}
    ${groups.map(([scope, list]) => `<div class="goal-group">${GOAL_TITLES[scope]}</div>${list.map(row).join('')}`).join('')}
    ${d.goals.some(({ q }) => q.scope === 'day') ? `<div class="quest-streak">Tagesziele erfüllt: <b class="num">${d.qh.streak}</b> Tage in Folge · Bestwert ${d.qh.best}</div>` : ''}
  </div>`;
}

function timerCard() {
  const tm = timer();
  if (tm.state === 'idle' || !tm.state) {
    return `<div class="card"><div class="card-head"><h2>${icon('timer')} Timer</h2><span class="sub">läuft auf allen Geräten mit</span></div>
      <div class="row"><select id="timerAct" style="flex:1;min-width:160px">${acts().map((a) => `<option>${esc(a.name)}</option>`).join('')}</select>
      <button class="btn btn-primary" data-action="timer" data-kind="start">Start</button></div></div>`;
  }
  const running = tm.state === 'running', elapsed = timerElapsed(tm);
  return `<div class="card timer-live"><div class="card-head"><h2>${icon('timer')} Timer</h2><span class="sub">${esc(tm.a)} · seit ${clock(tm.begin || Date.now())}</span></div>
    ${tm.md ? `<div class="timer-md">${esc(tm.md)}</div>` : ''}
    <div id="timerClock" class="timer-clock ${running ? 'running' : ''}">${fmtClock(elapsed)}</div>
    ${running && elapsed > TIMER_WARN_MIN * 60000 ? `<div class="timer-warn">Läuft seit über ${fmtMin(Math.floor(elapsed / 3600000) * 60)} – noch dran? Beim Stoppen kannst du die Dauer korrigieren.</div>` : ''}
    <div class="row" style="margin-top:12px">
      ${running ? '<button class="btn" data-action="timer" data-kind="pause">Pause</button>' : '<button class="btn" data-action="timer" data-kind="resume">Weiter</button>'}
      <button class="btn btn-primary" data-action="timer" data-kind="stop">Stop &amp; loggen</button>
      <span class="spacer"></span><button class="btn btn-danger btn-sm" data-action="timer" data-kind="discard">Verwerfen</button></div></div>`;
}

/** In the first three days of a week: last week in a few numbers, until tapped away (on every device). */
function weekRecapCard(d) {
  const start = addDays(startOfWeek(d.today, ws()), -7), end = addDays(start, 6);
  if (diffDays(end, d.today) > 3 || settings().recapSeen === start) return '';
  const rc = St.recap(d.dm, St.periodRange('week', start, { ws: ws() }), d.today, ws());
  if (!rc.total) return '';
  const line = (ok, what, amount) => `<div class="recap-line ${ok ? 'ok' : ''}"><span class="recap-mark">${ok ? '✓' : '–'}</span>
    <span class="recap-what">${what}</span><b class="num">${amount}</b></div>`;
  const lines = quests().filter((q) => q.scope === 'week').map((q) => {
    const p = St.questProgress(q, d.dm, end, ws());
    return line(p.complete, esc(goalName(q)), `${fmtMin(p.done)} / ${fmtMin(p.target)}`);
  });
  if (chorusCfg().on) {
    const n = [...eachDay(start, end)].filter((x) => ['done', 'redeemed'].includes(d.chorus.marks.get(x))).length;
    lines.push(line(n === 7, 'Chorus', `${n} / 7 Tage`));
  }
  return `<div class="card recap"><div class="card-head"><h2>${icon('calendar')} Letzte Woche</h2>
      <span class="sub">${fmtDate(start, { year: false })} – ${fmtDate(end, { year: false })}</span><span class="spacer"></span>
      <button class="btn btn-sm btn-ghost" data-action="recap-hide" data-start="${start}" title="Ausblenden" aria-label="Rückblick ausblenden">${icon('close', 16)}</button></div>
    ${recapTiles(rc, 'week', false)}
    ${lines.length ? `<div class="recap-lines">${lines.join('')}</div>` : ''}</div>`;
}

/** Today's (or this week's) time per activity, compared with the average of the 7 days before. */
function todayCard(d) {
  const week = S.ui.homeRange === 'week';
  const start = week ? startOfWeek(d.today, ws()) : d.today;
  const by = {};
  let total = 0, count = 0;
  for (const day of eachDay(start, d.today)) {
    const e = d.dm.get(day);
    if (!e) continue;
    total += e.total;
    count += e.count;
    for (const [a, m] of Object.entries(e.by)) by[a] = (by[a] || 0) + m;
  }
  // reference: average day (or week) over the 7 days (or 4 weeks) before
  const refDays = week ? 28 : 7, refEnd = addDays(start, -1);
  const refBy = {};
  for (const day of eachDay(addDays(start, -refDays), refEnd)) {
    const e = d.dm.get(day);
    if (e) for (const [a, m] of Object.entries(e.by)) refBy[a] = (refBy[a] || 0) + m;
  }
  const refDiv = week ? 4 : 7;
  const list = chartActs(by).filter((a) => by[a.name] > 0).sort((a, b) => by[b.name] - by[a.name]);
  const max = Math.max(1, ...list.map((a) => by[a.name]));
  const refTotal = Object.values(refBy).reduce((s, m) => s + m, 0) / refDiv;
  const rows = list.map((a) => {
    const m = by[a.name], ref = (refBy[a.name] || 0) / refDiv;
    return `<div class="tl-row" style="--c:${a.color}">
      <div class="tl-top"><span class="tl-name"><i></i>${esc(a.name)}</span>
        <span class="num"><b>${fmtMin(m)}</b> <span class="muted">${Math.round((m / total) * 100)} %</span></span></div>
      <div class="tl-bar"><i style="width:${pct(m / max)}%"></i></div>
      <div class="tl-ref">Ø ${week ? 'Woche' : 'Tag'} zuletzt: ${fmtMin(ref)}</div></div>`;
  }).join('');
  // a running day/week is shown as "share of your average", not as a (mostly negative) difference
  const share = refTotal > 0 ? Math.round((total / refTotal) * 100) : null;
  const unit = week ? 'Woche' : 'Tag';
  return `<div class="card today-card" data-swap="today"><div class="card-head"><h2>${icon(week ? 'calendar' : 'sun')} ${week ? 'Diese Woche' : 'Heute'} nach Aktivität</h2>
      <div class="seg"><button class="${week ? '' : 'active'}" data-action="home-range" data-r="day">Heute</button>
        <button class="${week ? 'active' : ''}" data-action="home-range" data-r="week">Woche</button></div></div>
    <div class="today-body">
      <div class="today-donut">${Ch.donut(list.map((a) => ({ label: a.name, value: by[a.name], color: a.color })), { size: 176, stroke: 22, center: fmtMin(total), sub: `${count} Logs`, count: { to: total, fmt: 'min' } })}
        ${share != null ? `<div class="today-share ${share >= 100 ? 'up' : ''}">${share >= 100 ? '✓ ' : ''}${share} % von deinem Ø-${unit}
          <span class="muted">(${fmtMin(refTotal)})</span></div>` : ''}</div>
      <div class="today-list">${rows || `<div class="muted">${week ? 'Diese Woche' : 'Heute'} ist noch nichts geloggt. Tippe oben auf einen Shortcut.</div>`}</div>
    </div></div>`;
}

function heatCard(d) {
  const year = S.ui.heatYear || +d.today.slice(0, 4);
  const firstYear = +d.firstDay.slice(0, 4);
  return `<div class="card"><div class="card-head"><h2>${icon('grid')} Heatmap</h2>
      <div class="row"><button class="btn btn-sm" data-action="heat" data-dir="-1" ${year <= firstYear ? 'disabled' : ''}>←</button>
      <b class="num">${year}</b><button class="btn btn-sm" data-action="heat" data-dir="1" ${year >= +d.today.slice(0, 4) ? 'disabled' : ''}>→</button></div></div>
    <div class="scroll-x" id="heatScroll">${Ch.heatmap(d.dm, year, { today: d.today })}</div>
    <div class="row small muted" style="margin-top:8px"><span class="heat-legend">weniger
      ${[0.22, 0.4, 0.6, 0.8, 1].map((o) => `<i style="opacity:${o}"></i>`).join('')} mehr (8 h+)</span>
      <span class="spacer"></span><span>Tag antippen zeigt seine Logs</span></div></div>`;
}

// ---- Anki recommendations (only on the PC, through the helper in pc.js) ----------------------

const ANKI_SOURCES = { youtube: 'YouTube', tver: 'TVer', netflix: 'Netflix' };
const WHY_LABEL = { akut: 'akut: kürzlich falsch', wackelig: 'wackelig: oft vergessen', jung: 'jung: frisch gelernt' };

function ago(iso) {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 2) return 'gerade eben';
  if (min < 60) return `vor ${min} min`;
  if (min < 24 * 60) return `vor ${Math.round(min / 60)} h`;
  return fmtDate(iso.slice(0, 10), { weekday: true, year: false });
}

/** Content in which the Anki words you struggle with come up a lot, plus buttons for a new run. */
function ankiCard() {
  const head = (sub) => `<div class="card-head"><h2>${icon('tv')} Anki-Empfehlungen</h2><span class="sub">${sub}</span></div>`;
  const hint = (sub, text) => `<div class="card anki-card" id="ankiCard">${head(sub)}
      <p class="muted small" style="margin:0">${text}</p>
      <div class="row" style="margin-top:10px"><button class="btn btn-sm" data-action="pc-check">Nochmal prüfen</button></div></div>`;
  if (PC.state === 'blocked') {
    return hint('vom Browser blockiert', `Der Browser lässt Tsuzuku nicht an den PC-Helfer. Erlauben: Schloss-Symbol links neben der Adresse →
      Website-Einstellungen → <b>Lokales Netzwerk</b> (je nach Chrome-Version „Apps auf diesem Gerät“) → Zulassen, dann neu laden.`);
  }
  if (PC.state === 'offline') {
    return hint('PC-Helfer aus', `Der PC-Helfer läuft nicht. Starten: <b>Anki-Empfehlungen.bat</b> auf dem Desktop → Taste 7.
      Fragt der Browser, ob Tsuzuku auf Apps auf diesem Gerät zugreifen darf: erlauben.`);
  }
  if (PC.state !== 'online') return '';
  const st = PC.status, data = PC.picks, picks = (data?.picks || []).filter((p) => !p.hidden && p.id);
  const running = st.running;
  const sources = Object.keys(ANKI_SOURCES).filter((k) => picks.some((p) => p.source === k));
  const src = sources.includes(S.ui.ankiSrc) ? S.ui.ankiSrc : sources[0];
  const sub = data ? `aktualisiert ${ago(data.updated)}${data.targets ? `${SEP}${fmtNum(data.targets.akut)} akute Wörter` : ''}` : 'noch keine Empfehlungen';
  const btn = (a, cls = '') => `<button class="btn btn-sm ${cls}" data-action="pc-run" data-run="${a}" ${running ? 'disabled' : ''}>${PC_ACTIONS[a]}</button>`;
  const log = () => `<div class="anki-log">${st.lines.slice(-4).map((l) => `<div>${esc(l)}</div>`).join('')}</div>`;
  const live = running
    ? `<div class="anki-live"><div class="anki-live-head"><span class="spin"></span>${esc(PC_ACTIONS[running] || running)} läuft …</div>${log()}</div>`
    : st.last && !st.last.ok
      ? `<div class="anki-live fail"><div class="anki-live-head">${esc(PC_ACTIONS[st.last.action] || st.last.action)} ist fehlgeschlagen</div>${log()}</div>`
      : '';
  const chips = (p) => p.words.slice(0, 6).map(([w, why, n]) => `<span class="aw ${why}" title="${WHY_LABEL[why] || why}">${esc(w)}<b class="num">${n}</b></span>`).join('');
  const until = (p) => (p.until ? `${SEP}bis ${fmtDate(new Date(p.until * 1000).toISOString().slice(0, 10), { year: false })}` : '');
  const seenBtn = (p, scope, label, title) => `<button class="btn btn-sm btn-ghost" data-action="pc-seen" data-id="${esc(p.id)}"
      data-scope="${scope}" title="${title}">${label}</button>`;
  const list = picks.filter((p) => p.source === src).slice(0, 5).map((p) => `<div class="anki-pick">
      <a class="anki-pick-link" href="${esc(p.url || PC_REPORT)}" target="_blank" rel="noopener">
        <div class="anki-pick-top"><span class="anki-title">${esc(p.title)}</span><span class="num muted small">${p.minutes} min</span></div>
        <div class="anki-pick-sub">${p.series && p.series !== p.title ? `${esc(p.series)}${SEP}` : ''}${p.acute} akut${SEP}${Math.round(p.coverage * 100)} % bekannt${until(p)}</div>
        <div class="anki-words">${chips(p)}</div></a>
      <div class="anki-pick-acts">${seenBtn(p, 'item', '✓ gesehen', 'Nicht mehr vorschlagen')}
        ${p.source !== 'youtube' ? seenBtn(p, 'series', 'Serie', 'Die ganze Serie nicht mehr vorschlagen') : ''}</div></div>`).join('');
  return `<div class="card anki-card" id="ankiCard">${head(sub)}${live}
    <div class="row">${btn('all-vpn', 'btn-primary')}${btn('all')}${btn('rank')}${btn('taste', 'btn-ghost')}
      <span class="spacer"></span><a class="btn btn-sm btn-ghost" href="${PC_REPORT}" target="_blank" rel="noopener">Ganzer Bericht ↗</a></div>
    ${sources.length ? `<div class="seg anki-src">${sources.map((k) => `<button class="${k === src ? 'active' : ''}" data-action="pc-src" data-src="${k}">${ANKI_SOURCES[k]}</button>`).join('')}</div>
      <div class="anki-picks">${list}</div>` : ''}</div>`;
}

/** Swaps just the card (no whole-page redraw while a run reports progress every 2 s). */
function updateAnkiCard() {
  if (S.ui.view !== 'home') return;
  const card = $('#ankiCard'), html = ankiCard();
  if (card && html) card.outerHTML = html;
  else if (!!card !== !!html) render(); // it appears or goes away
}

let pcTimer = 0;
async function pcRefresh() {
  clearTimeout(pcTimer);
  const seenAt = PC.picksAt;
  const done = await refreshPC();
  if (PC.picksAt !== seenAt) { // a new run: upload it for the other devices, and the "Jetzt" card may change
    sync.schedule(1500);
    if (['home', 'grind'].includes(S.ui.view)) render();
  }
  if (done) toast(done.ok ? `${PC_ACTIONS[done.action] || 'Anki-Empfehlungen'}: fertig` : `${PC_ACTIONS[done.action] || done.action} ist fehlgeschlagen`);
  updateAnkiCard();
  if (PC.status?.running) pcTimer = setTimeout(pcRefresh, 2000);
  else syncAnki();
}

// ---- Anki time, logged by itself (PC) ---------------------------------------------------------

let firstSync = false; // the other devices' Anki logs must be in before anything is subtracted
let ankiBusy = false;

/** Anki's study time from the helper as one log per day (Settings → "Anki-Zeit automatisch loggen"). */
async function syncAnki() {
  const set = settings();
  if (!set.ankiAuto || !firstSync || PC.state !== 'online' || ankiBusy) return;
  ankiBusy = true;
  try {
    const r = await ankiTimePC(set.dayEnd || 0);
    const list = r ? ankiAutoLogs(r.days, [...S.logs.values()], { from: set.ankiFrom }) : [];
    if (!list.length) return;
    const t = list.find((l) => l.d === today() && !l.x), had = t && S.logs.get(t.id) && !S.logs.get(t.id).x;
    await saveLogs(list, 'Anki automatisch');
    render();
    if (t) toast(had ? `Anki automatisch: jetzt ${fmtMin(t.m)}` : `Anki: ${fmtMin(t.m)} automatisch geloggt`);
  } finally {
    ankiBusy = false;
  }
}

// ---- "Jetzt 5 Minuten?" ---------------------------------------------------------------------

/** The PC's live recommendations and radio episodes, elsewhere the copy from the data repo. */
function nowPicks() {
  const p = PC.state === 'online' && PC.picks ? slimPicks(PC.picks, Date.now(), PC.radio) : S.picks;
  return [...(p?.picks || []), ...(p?.radio || [])];
}
// picks the card remembers as opened, on every device (with the radio episodes 30 were too few)
const NOW_KEEP = 60;

/** The pick on show: it stays until an excuse is tapped; turned-down ones come back once all were. */
function nowPick() {
  const picks = nowPicks(), started = settings().nowStarted || [];
  const pick = (skip) => choosePick(picks, { reason: S.ui.nowReason, skip: [...started, ...skip], shown: S.ui.nowShown });
  const p = pick(S.ui.nowSkip);
  if (p || !S.ui.nowSkip.length) return p;
  S.ui.nowSkip = [];
  return pick([]);
}

/** One prepared thing to open right away; each excuse swaps it for a smaller fit. Logging stays by hand. */
function nowCard() {
  if (['running', 'paused'].includes(timer().state)) return '';
  const p = nowPick();
  if (!p) return '';
  const radio = p.source === 'radio';
  // the radio episodes are on the phone, so the PC doesn't offer them
  const reasons = NOW_REASONS.filter((r) => r.id !== 'radio' || (!pcAvailable() && nowPicks().some((x) => x.source === 'radio')));
  const sub = [p.series && p.series !== p.title ? esc(p.series) : '', radio ? (streams(p) ? 'spielt in VLC' : 'in VLC unter Radio') : ANKI_SOURCES[p.source] || esc(p.source),
    p.minutes ? `${Math.round(p.minutes)} min` : ''];
  return `<div class="card now-card" data-swap="now"><div class="card-head"><h2>${icon('play')} Jetzt 5 Minuten?</h2></div>
    <div class="now-pick"><span class="now-title">${esc(p.title)}</span><span class="now-meta">${sub.filter(Boolean).join(SEP)}</span></div>
    <a class="btn btn-primary now-go" href="${esc(p.url)}" ${radio ? '' : 'target="_blank" rel="noopener"'} data-action="now-start" data-id="${esc(p.id)}">${icon('play', 16)} ${radio ? 'In VLC hören' : 'Ansehen'}</a>
    <div class="now-why"><span>Gerade nicht, weil …</span>${reasons.map((r) => `<button class="${S.ui.nowReason === r.id ? 'active' : ''}"
      data-action="now-reason" data-r="${r.id}">${r.label}</button>`).join('')}</div></div>`;
}

function viewHome() {
  const d = D(), t = tier();
  const recent = [...d.live].sort((a, b) => b.t - a.t).slice(0, 6);
  const welcome = !S.device.token && !d.live.length ? `<div class="card"><div class="card-head"><h2>Willkommen</h2></div>
      <p style="margin:0 0 12px">Verbinde dieses Gerät mit deinem privaten Daten-Repo, dann lädt dein kompletter Verlauf.</p>
      <button class="btn btn-primary" data-action="goto-settings" data-anchor="sync">Gerät verbinden</button></div>` : '';
  const recentCard = `<div class="card"><div class="card-head"><h2>${icon('history')} Letzte Aktivität</h2><button class="btn btn-sm btn-ghost" data-view="logs">Alle Logs →</button></div>
      <div class="list">${recent.length ? recent.map((l) => logItem(l)).join('') : '<p class="muted">Noch keine Logs.</p>'}</div></div>`;
  if (t === 2) {
    // a big screen: the same head, then what to do next on the left and where today stands on the right
    return `<div class="grid">
      <div class="home-head">${heroBlock(d, { progress: false })}${shortcutsCard({ big: true })}</div>
      ${statStrip(d)}
      <div class="cols-side">
        <div class="col">${nowCard()}${weekRecapCard(d)}${welcome}${ankiCard()}${heatCard(d)}</div>
        <div class="col">${goalsPanel(d, { glass: true })}${timerCard()}${todayCard(d)}${recentCard}</div>
      </div>
    </div>`;
  }
  if (t === 1) {
    // the streak next to big shortcut tiles, the day's numbers in one strip below
    return `<div class="grid">
      <div class="home-head">${heroBlock(d, { progress: false })}${shortcutsCard({ big: true })}</div>
      ${statStrip(d)}
      ${nowCard()}
      ${weekRecapCard(d)}
      ${welcome}
      <div class="cols-2">${goalsPanel(d, { glass: true })}${timerCard()}</div>
      ${todayCard(d)}
      ${ankiCard()}
      ${heatCard(d)}
      ${recentCard}
    </div>`;
  }
  return `<div class="grid">
    ${grindTeaser(d)}
    ${headCard(d)}
    ${nowCard()}
    ${weekRecapCard(d)}
    ${welcome}
    <div class="cols-2">${shortcutsCard()}${goalsPanel(d)}</div>
    ${todayCard(d)}
    ${timerCard()}
    ${ankiCard()}
    ${heatCard(d)}
    ${recentCard}
  </div>`;
}

// ---- Grind week (grind.js): one page for ten hours of active immersion a day ----------------------

/** Phone: the way to the grind page (wide screens have a tab), with today's progress. */
function grindTeaser(d) {
  const g = d.grind;
  if (!g) return '';
  return `<button class="card grind-teaser ${g.complete ? 'done' : ''}" data-view="grind">
    <span class="grind-teaser-top"><b>Grind</b><span class="num">${fmtMin(g.done)} / ${fmtMin(g.goal)}</span>${icon('chevron', 16)}</span>
    <span class="bar"><i style="width:${pct(g.done / g.goal)}%"></i></span></button>`;
}

function grindNext() {
  const picks = nextPicks(nowPicks(), { started: settings().nowStarted });
  const row = (p) => `<a class="grind-pick" href="${esc(p.url)}" target="_blank" rel="noopener" data-action="now-start" data-id="${esc(p.id)}">
    <span class="grind-play">${icon('play', 16)}</span>
    <span class="grind-pick-what"><b>${esc(p.series || p.title)}</b>${p.series && p.series !== p.title ? `<small>${esc(p.title)}</small>` : ''}</span>
    <span class="num muted small">${p.minutes ? fmtMin(p.minutes) : ''}</span></a>`;
  return `<div class="card"><div class="card-head"><h2>${icon('play')} Als Nächstes</h2></div>
    ${picks.length ? `<div class="grind-picks">${picks.map(row).join('')}</div>`
      : '<p class="muted small" style="margin:0">Gerade keine Vorschläge. Sie kommen vom PC, sobald Tsuzuku dort offen ist.</p>'}</div>`;
}

function grindWeek(g) {
  const max = Math.max(g.goal, ...g.days.map((x) => x.m));
  return `<div class="card"><div class="card-head"><h2>${icon('calendar')} Diese Woche</h2><span class="sub">${fmtMin(g.total)} aktiv</span></div>
    <div class="grind-days">${g.days.map((x) => `<button class="gday ${x.state} ${x.d === D().today ? 'now' : ''}" ${x.state === 'future' ? 'disabled' : `data-day="${x.d}"`}
        title="${fmtDate(x.d, { weekday: true })} · ${x.state === 'future' ? 'kommt noch' : fmtMin(x.m)}">
        <span class="gday-m num">${x.state === 'future' ? '' : x.state === 'done' ? '✓' : ''}</span>
        <span class="gday-track"><i style="height:${pct(x.m / max)}%"></i></span>
        <span class="gday-d">${WD[weekday(x.d)]}</span><span class="gday-t num">${x.m ? `${Math.floor(x.m / 60)}:${pad(Math.round(x.m) % 60)}` : '–'}</span></button>`).join('')}</div></div>`;
}

function viewGrind() {
  const d = D(), g = d.grind;
  const sub = g.complete ? `<span class="ok">${fmtMin(g.goal)} geschafft ✓</span>${g.over ? `${SEP}${fmtMin(g.over)} extra` : ''}`
    : `von ${fmtMin(g.goal)} heute${SEP}noch <b class="num">${fmtMin(g.left)}</b>`;
  return `<div class="grid"><div class="cols-side">
    <section class="card grind ${g.complete ? 'done' : ''}">
      <div class="card-head"><h2>${icon('bolt')} Grind</h2><span class="sub">${g.daysLeft === 1 ? 'letzter Tag' : `noch ${days(g.daysLeft)}, bis ${fmtDate(GRIND.to, { weekday: true, year: false })}`}</span></div>
      <div class="grind-num num ${justLogged ? 'flash' : ''}">${fmtMin(g.done)}</div>
      <div class="grind-sub">${sub}</div>
      <div class="grind-blocks" role="img" aria-label="${fmtMin(g.done)} von ${fmtMin(g.goal)}">${g.blocks.map((b) => `<i style="--f:${Math.round(b * 100)}%"></i>`).join('')}</div>
      <div class="row grind-acts"><button class="btn btn-primary" data-action="grind-log">${icon('plus', 16)} ${fmtMin(GRIND.block)}</button>
        <button class="btn" data-action="grind-log-other">Andere Dauer</button>
        <span class="muted small">1 Block = ${fmtMin(GRIND.block)} ${esc(GRIND.a)}</span></div>
    </section>
    <div class="col">${grindNext()}${grindWeek(g)}</div>
  </div></div>`;
}

const PREV = { week: 'Vorwoche', month: 'Vormonat', year: 'Vorjahr' };

/** The period's big numbers as tiles: total, average day, best day and the change (all-time: top activity). */
function recapTiles(rc, p, running) {
  const big = (m) => (m >= 6000 ? `${fmtNum(Math.round(m / 60))} h` : fmtH(m));
  const tile = (label, value, sub, cls = '') => `<div class="tile ${cls}"><span>${label}</span><b class="num">${value}</b><small>${sub}</small></div>`;
  const last = rc.pct != null
    ? tile(`ggü. ${PREV[p]}`, `${rc.pct >= 0 ? '+' : '−'}${Math.abs(rc.pct)} %`, running ? 'gleich viele Tage' : 'ganzer Zeitraum', rc.pct < 0 ? 'tile-neg' : '')
    : rc.top ? tile('Top-Aktivität', big(rc.top[1]), esc(rc.top[0])) : '';
  return `<div class="tiles">
    ${tile('Gesamt', big(rc.total), `${fmtNum(rc.active)} von ${fmtNum(rc.elapsed)} ${rc.elapsed === 1 ? 'Tag' : 'Tagen'} aktiv`)}
    ${tile('Ø pro Tag', fmtMinShort(rc.avg), `über ${days(rc.elapsed)}`)}
    ${tile('Bester Tag', rc.best ? fmtMinShort(rc.best.total) : '–', rc.best ? fmtDate(rc.best.d, { weekday: true, year: p === 'all' }) : 'noch keiner')}
    ${last}</div>`;
}

const statsRange = (d) => St.periodRange(S.ui.period, S.ui.anchor || d.today, { ws: ws(), firstDay: d.firstDay, today: d.today });
const allRange = (d) => St.periodRange('all', d.today, { ws: ws(), firstDay: d.firstDay, today: d.today });
const WD_LONG = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
const DAY_PARTS = [['morgens', 4, 12], ['nachmittags', 12, 18], ['abends', 18, 28]]; // evening runs to 4 am

/** "Ø 30 Tage: jetzt 3 h 40 min am Tag · vor 30 Tagen 4 h 30 min" under the history chart. */
function trendNote(d) {
  const now = St.avgPerDay(d.dm, d.today), before = St.avgPerDay(d.dm, addDays(d.today, -30));
  if (!now && !before) return '';
  return `<div class="trend-note"><span class="trend-key"></span><span class="nw">Ø 30 Tage: jetzt <b class="num">${fmtMin(now)}</b> am Tag</span>${SEP}<span class="nw">vor 30 Tagen ${fmtMin(before)}</span></div>`;
}

/** Minutes per clock hour in the period as 24 bars, the busiest one glowing, and the parts of the day. */
function hoursCard(d, range) {
  const g = St.hourGrid(d.live, range.start, range.end);
  const title = `<h2>${icon('clock')} Wann du lernst</h2>`;
  if (!g.total) return `<div class="card" data-swap="stats"><div class="card-head">${title}</div><p class="muted">Keine Logs in diesem Zeitraum.</p></div>`;
  const top = (arr) => arr.indexOf(Math.max(...arr));
  const h = top(g.byHour), wd = top(g.byWd), max = g.byHour[h];
  const share = (m) => Math.round((m / g.total) * 100);
  const bars = g.byHour.map((m, i) => `<i class="${i === h ? 'peak' : m ? '' : 'none'}" style="height:${m ? Math.max(4, (m / max) * 100).toFixed(1) : 3}%"
    title="${i}–${i + 1} Uhr · ${fmtMin(m)} (${share(m)} %)"></i>`).join('');
  const parts = DAY_PARTS.map(([name, a, b]) => {
    let m = 0;
    for (let x = a; x < b; x++) m += g.byHour[x % 24];
    return `<span title="${a}–${b % 24} Uhr">${name} <b class="num">${share(m)} %</b></span>`;
  });
  return `<div class="card" data-swap="stats"><div class="card-head">${title}<span class="sub">meist ${h}–${h + 1} Uhr</span></div>
    <div class="hours" role="img" aria-label="Lernzeit nach Uhrzeit, am meisten von ${h} bis ${h + 1} Uhr">${bars}</div>
    <div class="hours-axis num" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>24 Uhr</span></div>
    <div class="parts">${parts.join('')}<span>stärkster Tag <b>${WD_LONG[wd]}</b></span></div>
    <p class="muted small" style="margin:10px 0 0">geschätzt aus Log-Zeit und Dauer</p></div>`;
}

/** Each month's mix of activities over the whole history (drawn by drawShares), this month against the last. */
function sharesCard(d) {
  const agg = St.aggregate(d.dm, allRange(d));
  if (!agg.total) return '';
  const cur = agg.buckets.at(-1), prev = agg.buckets.at(-2);
  const share = (b, a) => (b?.total ? ((b.by[a] || 0) / b.total) * 100 : 0);
  const list = chartActs(agg.by).filter((a) => share(cur, a.name) || share(prev, a.name));
  const mon = (b) => MONTHS_SHORT[+b.key.slice(5, 7) - 1];
  const rows = list.map((a) => {
    const now = share(cur, a.name), diff = Math.round(now - share(prev, a.name));
    return `<div class="legend-row"><span class="sw" style="background:${a.color}"></span><span>${esc(a.name)}</span>
      <span class="num">${Math.round(now)} %</span>${prev ? `<span class="pct num">${diff > 0 ? '+' : diff < 0 ? '−' : '±'}${Math.abs(diff)}</span>` : ''}</div>`;
  }).join('');
  return `<div class="card"><div class="card-head"><h2>${icon('stack')} Anteile pro Monat</h2><span class="sub">aktiv, passiv, Anki … in Prozent der Zeit</span></div>
    <div class="scroll-x" id="shareBox"></div>
    <div class="legend share-legend"><div class="legend-row legend-head"><span></span><span></span><span>${mon(cur)}</span>${prev ? `<span class="pct">ggü. ${mon(prev)}</span>` : ''}</div>${rows}</div></div>`;
}

/** Every milestone reached (100, 250, 500, 750, 1000 h, then every 500) and the next one at the current pace. */
function milestonesCard(d) {
  const perDay = St.avgPerDay(d.dm, d.today);
  const t = St.milestoneTimeline(d.dm, d.today, perDay);
  const rows = t.reached.map((r, i) => `<div class="mtl-row"><i></i><b class="mtl-h num">${fmtNum(r.hours)} h</b><span class="mtl-d">${fmtDate(r.d)}</span>
    <span class="mtl-sub">${!i ? `${days(r.days)} ab dem ersten Log` : r.days ? `nach ${fmtNum(r.days)} Tag${r.days === 1 ? '' : 'en'}` : 'am selben Tag'}${SEP}Ø ${fmtMinShort(r.perDay)} am Tag</span></div>`);
  const n = t.next;
  rows.push(`<div class="mtl-row mtl-next"><i></i><b class="mtl-h num">${fmtNum(n.hours)} h</b><span class="mtl-d">${n.date ? `etwa ${fmtDate(n.date)}` : 'offen'}</span>
    <span class="mtl-sub">noch ${fmtNum(Math.ceil(n.leftMin / 60))} h${perDay ? `${SEP}bei Ø ${fmtMinShort(perDay)} am Tag wie in den letzten 30 Tagen` : ''}</span></div>`);
  return `<div class="card"><div class="card-head"><h2>${icon('flag')} Meilensteine</h2><span class="sub">${fmtNum(Math.floor(t.total / 60))} h seit ${fmtDate(d.firstDay)}</span></div>
    <div class="mtl">${rows.join('')}</div></div>`;
}

function viewStats() {
  const d = D(), p = S.ui.period;
  const range = statsRange(d);
  const agg = St.aggregate(d.dm, range);
  const rc = St.recap(d.dm, range, d.today, ws());
  const list = chartActs(agg.by).filter((a) => agg.by[a.name] > 0).sort((a, b) => agg.by[b.name] - agg.by[a.name]);
  const counts = {};
  for (const l of d.live) if (l.d >= range.start && l.d <= range.end) counts[l.a] = (counts[l.a] || 0) + 1;
  const isNow = range.start <= d.today && d.today <= range.end;
  // the period's total, big and glowing like the streak, against the same stretch of the period before
  const prevName = { week: 'Vorwoche', month: MONTHS[+addMonths(range.start, -1).slice(5, 7) - 1], year: String(+range.start.slice(0, 4) - 1) }[p];
  const delta = rc.pct != null
    ? `<span class="${rc.pct < 0 ? 'down' : 'up'}">${rc.pct >= 0 ? '+' : '−'}${Math.abs(rc.pct)} %</span> ggü. ${prevName}${isNow ? ' (gleich viele Tage)' : ''}`
    : p === 'all' ? `seit ${fmtDate(d.firstDay)}${SEP}${fmtNum(agg.count)} Logs` : `${fmtNum(agg.count)} Logs`;
  const share = (a) => Math.round((agg.by[a.name] / agg.total) * 100);
  const mini = (label, value, sub) => `<div><span>${label}</span><b class="num">${value}</b><small>${sub}</small></div>`;
  const history = `<div class="card" data-swap="stats"><div class="card-head"><h2>Verlauf</h2><span class="sub">Stunden pro ${p === 'week' || p === 'month' ? 'Tag' : 'Monat'} · Linie: kumuliert (rechte Achse)
        · gestrichelt: Ø 30 Tage${p === 'week' || p === 'month' ? '' : ', auf den Monat gerechnet'}</span></div>
      <div class="scroll-x" id="barsBox" data-range="1"></div>${trendNote(d)}</div>`;
  const actList = `<div class="card" data-swap="stats"><div class="card-head"><h2>Aktivitäten</h2></div><div class="list">
      ${list.map((a) => `<div class="item"><span class="dot" style="background:${a.color}"></span><div class="what"><b>${esc(a.name)}</b>
        <div class="note">${fmtNum(counts[a.name] || 0)} Logs · Ø ${fmtMin(agg.by[a.name] / (counts[a.name] || 1))} pro Log</div></div>
        <div class="right num">${fmtH(agg.by[a.name])}</div></div>`).join('') || '<p class="muted">Keine Logs.</p>'}</div></div>`;
  return `<div class="grid">
    <div class="stats-top" data-swap="stats">
      <div class="stats-nav">
        <div class="seg">${St.PERIODS.map((x) => `<button class="${x.id === p ? 'active' : ''}" data-action="period" data-p="${x.id}">${x.label}</button>`).join('')}</div>
        ${p !== 'all' ? `<div class="row">${isNow ? '' : '<button class="btn btn-sm" data-action="shift" data-dir="0">Heute</button>'}
          <button class="icon-btn" data-action="shift" data-dir="-1" aria-label="Zeitraum davor">←</button>
          <button class="icon-btn" data-action="shift" data-dir="1" ${range.end >= d.today ? 'disabled' : ''} aria-label="Zeitraum danach">→</button></div>` : ''}
      </div>
      <section class="hero stat-hero">
        <div class="stat-range">${esc(range.label)}</div>
        <div class="stat-big num" data-countup="${agg.total}">${fmtH(agg.total)}</div>
        <div class="stat-delta">${delta}</div>
      </section>
      <div class="stats-side">
        ${list.length ? `<div class="mix" role="img" aria-label="${esc(list.map((a) => `${a.name} ${share(a)} %`).join(', '))}">
            ${list.map((a) => `<i style="--c:${a.color};flex:${agg.by[a.name]}" title="${esc(a.name)} · ${fmtH(agg.by[a.name])}"></i>`).join('')}</div>
          <div class="mix-legend">${list.map((a) => `<span style="--c:${a.color}"><span class="dot"></span>${esc(a.name)} <b class="num">${share(a)} %</b></span>`).join('')}</div>`
    : '<p class="muted" style="margin:0">Keine Logs in diesem Zeitraum.</p>'}
        <div class="mini-tiles">
          ${mini('Ø pro Tag', fmtMinShort(rc.avg), `über ${days(rc.elapsed)}`)}
          ${mini('Bester Tag', rc.best ? fmtMinShort(rc.best.total) : '–', rc.best ? fmtDate(rc.best.d, { weekday: true, year: p === 'all' }) : 'noch keiner')}
          ${mini('aktiv', `${fmtNum(rc.active)} / ${fmtNum(rc.elapsed)}`, 'Tage mit Logs')}
        </div>
      </div>
    </div>
    ${tier() === 2
    // a big screen: the wide charts on the left, the narrow lists on the right
    ? `<div class="cols-side"><div class="col">${history}${sharesCard(d)}${chorusCard(d)}</div>
        <div class="col">${hoursCard(d, range)}${actList}${milestonesCard(d)}</div></div>`
    : `${hoursCard(d, range)}${history}${actList}${sharesCard(d)}${milestonesCard(d)}${chorusCard(d)}`}
  </div>`;
}

/** The statistics charts that need the measured width of their box. */
function drawStats() {
  drawBars();
  drawShares();
}

function drawBars() {
  const box = $('#barsBox');
  if (!box) return;
  const d = D(), range = statsRange(d);
  const agg = St.aggregate(d.dm, range);
  const width = Math.max(box.clientWidth, range.buckets.length * 14, 320);
  // the 30-day line starts once there are 30 days behind it and ends yesterday, like avgPerDay
  const yesterday = addDays(d.today, -1), from = addDays(d.firstDay, 29);
  const trend = St.rollingAvg(d.dm, range.start > from ? range.start : from, range.end < yesterday ? range.end : yesterday);
  box.innerHTML = Ch.historyBars(agg, chartActs(agg.by), { width, height: 270, until: d.today, trend });
  box.scrollLeft = box.scrollWidth;
}

function drawShares() {
  const box = $('#shareBox');
  if (!box) return;
  const d = D(), agg = St.aggregate(d.dm, allRange(d));
  const width = Math.max(box.clientWidth, agg.buckets.length * 14);
  box.innerHTML = Ch.shareBars(agg, chartActs(agg.by), { width, height: 190 });
  box.scrollLeft = box.scrollWidth;
}

// ---- Logs: the weeks, one line per day; a day opens to its logs --------------------------------

const LOG_WEEKS = 8; // weeks per page

function viewLogs() {
  const d = D();
  const chip = (name, color) => `<button class="chip ${S.ui.logA === name ? 'on' : ''}" data-action="log-act" data-a="${esc(name)}"
    ${color ? `style="--c:${color}"` : ''} aria-pressed="${S.ui.logA === name}">${color ? '<span class="dot"></span>' : ''}${esc(name || 'Alle')}</button>`;
  const used = chartActs(d.tot.by).filter((a) => d.tot.by[a.name] > 0);
  return `<div class="grid logs-page">
    <label class="search">${icon('search')}<input type="search" id="logQ" placeholder="Suchen (Aktivität, Notiz, Medium) …" value="${esc(S.ui.logQ)}" aria-label="Logs durchsuchen"></label>
    <div class="chips" role="group" aria-label="Nach Aktivität filtern">${chip('', '')}${used.map((a) => chip(a.name, a.color)).join('')}</div>
    ${S.ui.logDay ? `<div class="row"><button class="chip on" data-action="clear-day">${fmtDate(S.ui.logDay, { weekday: true })} ${icon('close', 14)}</button></div>` : ''}
    <div id="logList"></div></div>`;
}

/** The log lines of an opened day: time, activity (with medium and note), minutes; a tap edits. */
function logLine(l) {
  return `<button class="lline" data-action="edit-log" data-id="${esc(l.id)}" style="--c:${colorOf(l.a)}" aria-label="${esc(l.a)}, ${fmtMin(l.m)} bearbeiten">
    <span class="num muted">${clock(l.t)}</span>
    <span class="lline-what"><span class="dot"></span><span>${esc(l.a)}${l.md ? ` <span class="muted">· ${esc(l.md)}</span>` : ''}${l.n ? `<small>${esc(l.n)}</small>` : ''}</span></span>
    <span class="num">${fmtMin(l.m)}${l.src === 'anki' ? ' <span class="muted small">auto</span>' : ''}</span>${icon('edit', 14)}</button>`;
}

function renderLogList() {
  const box = $('#logList');
  if (!box) return;
  const d = D(), q = S.ui.logQ.trim().toLowerCase();
  const filtered = !!(q || S.ui.logA || S.ui.logDay);
  const rows = d.live.filter((l) => (!S.ui.logA || l.a === S.ui.logA) && (!S.ui.logDay || l.d === S.ui.logDay)
    && (!q || `${l.a} ${l.n || ''} ${l.md || ''}`.toLowerCase().includes(q)));
  const sum = rows.reduce((s, x) => s + x.m, 0);
  const head = `<div class="muted small log-sum">${fmtNum(rows.length)} Logs · ${fmtH(sum)}</div>`;
  if (!rows.length) { box.innerHTML = `${head}<p class="muted">Nichts gefunden.</p>`; return; }

  const days = new Map(); // day -> { logs, total, by }
  for (const l of rows) {
    let e = days.get(l.d);
    if (!e) days.set(l.d, (e = { logs: [], total: 0, by: {} }));
    e.logs.push(l);
    e.total += l.m;
    e.by[l.a] = (e.by[l.a] || 0) + l.m;
  }
  const keys = [...days.keys()].sort();
  const first = keys[0], last = filtered ? keys.at(-1) : (keys.at(-1) > d.today ? keys.at(-1) : d.today);
  // without a filter every day shows, so the gaps do too; with one only the days it finds
  const weeks = [];
  let s = startOfWeek(last, ws());
  for (; s >= startOfWeek(first, ws()) && weeks.length < S.ui.logWeeks; s = addDays(s, -7)) {
    const end = addDays(s, 6), list = [];
    for (let x = end < last ? end : last; x >= s; x = addDays(x, -1)) if (days.has(x) || (!filtered && x >= first)) list.push(x);
    if (list.length) weeks.push({ s, end, list });
  }
  const more = s >= startOfWeek(first, ws());
  const max = Math.max(1, ...weeks.flatMap((w) => w.list.map((x) => days.get(x)?.total || 0)));
  const open = S.ui.logOpen || new Set(q ? keys : [S.ui.logDay || keys.at(-1)]);
  S.ui.logOpenNow = [...open];
  const thisWeek = startOfWeek(d.today, ws());
  const acts = chartActs(d.tot.by);

  const dayRow = (x) => {
    const e = days.get(x), mark = `<span class="drow-d ${x === d.today ? 'today' : ''}"><b>${WD[weekday(x)]}</b> <span>${+x.slice(8)}.</span></span>`;
    if (!e) return `<div class="drow empty">${mark}<span class="drow-track"></span><b class="num">–</b><span></span></div>`;
    const segs = acts.filter((a) => e.by[a.name]).map((a) => `<i style="--c:${a.color};flex:${e.by[a.name]}"></i>`).join('');
    const isOpen = open.has(x);
    return `<button class="drow ${isOpen ? 'open' : ''}" data-action="log-day" data-day="${x}" aria-expanded="${isOpen}" title="${fmtDate(x, { weekday: true })}">
        ${mark}<span class="drow-track"><span class="drow-fill ${e.total === max ? 'best' : ''}" style="width:${pct(e.total / max)}%">${segs}</span></span>
        <b class="num">${fmtMinShort(e.total)}</b>${icon('chevron', 14)}</button>
      ${isOpen ? `<div class="drow-logs">${[...e.logs].sort((a, b) => b.t - a.t).map(logLine).join('')}</div>` : ''}`;
  };
  const weekCard = (w) => {
    const tot = w.list.reduce((t, x) => t + (days.get(x)?.total || 0), 0);
    const active = w.list.filter((x) => days.has(x)).length;
    const name = w.s === thisWeek ? 'Diese Woche' : w.s === addDays(thisWeek, -7) ? 'Letzte Woche'
      : `${fmtDate(w.s, { year: false })} – ${fmtDate(w.end, { year: w.end.slice(0, 4) !== d.today.slice(0, 4) })}`;
    return `<section class="card week-card"><div class="wk-head"><b>${name}</b>
      <span class="small muted num">${fmtMinShort(tot)}${active > 1 ? `${SEP}<span title="pro Tag mit Logs">Ø ${fmtMinShort(tot / active)}</span>` : ''}</span></div>
      ${w.list.map(dayRow).join('')}</section>`;
  };
  box.innerHTML = `${head}<div class="grid">${weeks.map(weekCard).join('')}</div>
    ${more ? `<div class="row" style="justify-content:center;margin-top:14px"><button class="btn" data-action="more-logs">Ältere Wochen</button></div>` : ''}`;
}

const HOURS = (sel) => Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === sel ? 'selected' : ''}>${h}:00 Uhr</option>`).join('');
const ACT_OPTS = (sel, withAll = false) => (withAll ? `<option value="">Gesamt (alle)</option>` : '')
  + acts().map((a) => `<option ${a.name === sel ? 'selected' : ''}>${esc(a.name)}</option>`).join('');

function syncText() {
  const s = sync.status, pend = sync.pending(), bad = sync.inboxBad();
  const last = s.lastOk ? `zuletzt ${relDay(dayOf(s.lastOk))} ${clock(s.lastOk)}` : '';
  const badTxt = bad ? ` · ⚠ ${bad} Inbox-Datei${bad > 1 ? 'en' : ''} unlesbar (liegt im Repo unter inbox/)` : '';
  return {
    local: 'Nur auf diesem Gerät gespeichert. Mit Token wird zwischen deinen Geräten gesynct.',
    idle: 'Verbunden.', syncing: 'Synchronisiere …', ok: `Synchron ✓ ${last}${badTxt}`,
    offline: `Offline, ${pend} Datei(en) warten auf Upload. Geht automatisch weiter.`,
    error: `Fehler: ${s.detail}`, auth: `Zugriff fehlgeschlagen: ${s.detail}`,
  }[s.kind] || '';
}

// the settings page's sections, in page order, for the jump bar at its top
const SETTINGS_SECTIONS = [['sync', 'Sync'], ['shortcuts', 'Shortcuts'], ['quests', 'Ziele'], ['acts', 'Aktivitäten'],
  ['chorus', 'Chorus'], ['general', 'Allgemein'], ['inbox', 'Ohne App'], ['export', 'Daten']];

/** Connected: a status line with the form folded away. Not yet: the form and the token guide open. */
function syncCard() {
  const connected = !!S.device.token;
  const form = `<div class="form-grid">
        <label class="field"><span>Gerätename</span><input type="text" id="devName" value="${esc(S.device.name)}"></label>
        <label class="field"><span>Privates Daten-Repo</span><input type="text" id="devRepo" value="${esc(`${S.device.owner}/${S.device.repo}`)}"></label>
        <label class="field full"><span>GitHub-Token (bleibt nur auf diesem Gerät)</span>
          <input type="password" id="devToken" autocomplete="off" placeholder="${connected ? 'gespeichert ✓ (zum Ändern neu einfügen)' : 'github_pat_…'}"></label>
      </div>
      <div class="row" style="margin-top:12px"><button class="btn btn-primary" data-action="sync-connect">Verbinden &amp; testen</button>
        ${connected ? '<span class="spacer"></span><button class="btn btn-danger btn-sm" data-action="sync-disconnect">Token entfernen</button>' : ''}</div>`;
  const guide = `<details class="guide" ${connected ? '' : 'open'}><summary>So erstellst du einen Token (einmal pro Gerät)</summary><ol>
        <li>Öffne <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → Fine-grained token erstellen</a> (eingeloggt als <b>Hasi-hby</b>).</li>
        <li>Name z. B. „Tsuzuku ${esc(S.device.name)}“, Ablaufdatum nach Wunsch (max. 1 Jahr oder „No expiration“).</li>
        <li><b>Repository access</b> → „Only select repositories“ → <code>nihongo-tracker-data</code>.</li>
        <li><b>Permissions</b> → Repository permissions → <b>Contents: Read and write</b>. Sonst nichts.</li>
        <li>„Generate token“, kopieren, oben einfügen und „Verbinden &amp; testen“ drücken.</li>
      </ol><p class="muted small">Ein Token pro Gerät: Geht ein Handy verloren, löschst du nur dessen Token auf GitHub.</p></details>`;
  if (!connected) {
    return `<div class="card" id="sec-sync"><div class="card-head"><h2>Sync (GitHub)</h2><span class="sub" id="syncText">${esc(syncText())}</span></div>
      ${form}<div style="margin-top:14px">${guide}</div></div>`;
  }
  return `<div class="card" id="sec-sync">
      <div class="sync-head"><span class="sync-dot" id="syncDot" data-kind="${syncState().kind}"></span><h2>Sync</h2>
        <span class="sub" id="syncText">${esc(syncText())}</span></div>
      <p class="muted small" style="margin:6px 0 12px">${esc(S.device.name)} · ${esc(S.device.owner)}/${esc(S.device.repo)} · Token gespeichert</p>
      <div class="row"><button class="btn btn-sm" data-action="sync-now">Jetzt synchronisieren</button></div>
      <details class="guide" style="margin-top:14px"><summary>Gerät, Repo oder Token ändern</summary><div style="margin-top:12px">${form}</div></details>
      <div style="margin-top:10px">${guide}</div></div>`;
}

function viewSettings() {
  const set = settings(), d = D();
  return `<div class="grid">
    <nav class="chips jump" aria-label="Abschnitte">${SETTINGS_SECTIONS.map(([id, label], i) => `<button class="chip ${i ? '' : 'on'}"
      data-action="jump" data-anchor="${id}">${label}</button>`).join('')}</nav>
    <div class="cols-xl"><div class="col">
    ${syncCard()}

    <div class="card" id="sec-shortcuts"><div class="card-head"><h2>${icon('bolt')} Shortcuts</h2><span class="sub">Standard-Dauer pro Shortcut · Tasten 1–9</span></div>
      <label class="toggle"><input type="checkbox" data-change="set-instant" ${set.instantShortcuts ? 'checked' : ''}>
        <span><b>Sofort loggen</b><br><span class="muted small">Aus: Ein Tipp öffnet den Schnell-Log, dort passt du die tatsächliche Dauer an. An: Es wird direkt die Standard-Dauer geloggt.</span></span></label>
      <div class="list">${shortcuts().map((sc, i, arr) => `<div class="sc-row" style="--c:${colorOf(sc.a)}">
        <label class="sc-row-a"><span class="dot"></span><select data-change="sc-a" data-id="${esc(sc.id)}" aria-label="Aktivität">${ACT_OPTS(sc.a)}</select></label>
        <div class="sc-row-b"><input type="number" min="1" data-change="sc-m" data-id="${esc(sc.id)}" value="${sc.m}" aria-label="Minuten"><span class="muted small">min</span>
          <span class="spacer"></span>
          <button class="link" data-action="sc-move" data-id="${esc(sc.id)}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Nach oben">${icon('up')}</button>
          <button class="link" data-action="sc-move" data-id="${esc(sc.id)}" data-dir="1" ${i === arr.length - 1 ? 'disabled' : ''} aria-label="Nach unten">${icon('down')}</button>
          <button class="link" data-action="sc-del" data-id="${esc(sc.id)}" aria-label="Löschen">${icon('close', 16)}</button></div></div>`).join('')}</div>
      <button class="btn btn-sm" data-action="sc-add" style="margin-top:10px">${icon('plus', 14)} Shortcut</button></div>

    <div class="card" id="sec-quests"><div class="card-head"><h2>Ziele</h2>
      <button class="btn btn-sm btn-primary" data-action="quest-new">${icon('plus', 14)} Neues Ziel</button></div>
      <div class="list">${quests().map((q) => `<div class="item" style="grid-template-columns:minmax(0,1fr) auto"><div class="what"><b>${esc(goalName(q))}</b>
        <div class="note">${scopeOf(q).label} · ${esc(q.a || 'Gesamt')} · ${fmtMin(q.m)} · seit ${fmtDate(q.since || d.today)}</div></div>
        <div class="right"><button class="link" data-action="quest-edit" data-id="${esc(q.id)}" aria-label="Bearbeiten">${icon('edit', 16)}</button></div></div>`).join('')
        || '<p class="muted">Noch keine Ziele. Lege mit „Neues Ziel“ dein erstes an.</p>'}</div></div>

    <div class="card" id="sec-acts"><div class="card-head"><h2>Aktivitäten</h2><span class="sub">Farbe pro Aktivität</span></div>
      <div class="list">${acts().map((a) => `<div class="item" style="grid-template-columns:auto minmax(0,1fr) auto">
        <input type="color" value="${esc(a.color)}" data-change="act-color" data-id="${esc(a.id)}" aria-label="Farbe">
        <b>${esc(a.name)}</b>
        <div class="right"><button class="link" data-action="act-rename" data-id="${esc(a.id)}" title="Umbenennen oder zusammenführen" aria-label="Umbenennen">${icon('edit', 16)}</button>
          <button class="link" data-action="act-hide" data-id="${esc(a.id)}" title="Aus Auswahllisten entfernen (Logs bleiben)">✕</button></div></div>`).join('')}</div>
      <div class="form-grid form-inline act-form">
        <label class="field"><span>Neue Aktivität</span><input type="text" id="newActName" placeholder="z. B. Lesen"></label>
        <label class="field"><span>Farbe</span><input type="color" id="newActColor" value="#5b7e91"></label>
        <button class="btn" data-action="act-add">Hinzufügen</button></div></div>
    </div><div class="col">

    <div class="card" id="sec-chorus"><div class="card-head"><h2>${icon('wave')} Chorus-Pflicht</h2><span class="sub">täglich, verpasst = Nachholtag mit doppelter Zeit</span></div>
      <label class="toggle"><input type="checkbox" data-change="ch-on" ${chorusCfg().on ? 'checked' : ''}>
        <span><b>Chorus-Pflicht aktiv</b><br><span class="muted small">Jeden Tag ein paar Minuten. Verpasst du sie, kannst du sie am nächsten Tag mit doppelter Zeit
          nachholen, dann läuft deine Chorus-Serie weiter.</span></span></label>
      <div class="form-grid">
        <label class="field"><span>Zählt als Chorusing</span><select data-change="ch-a">${ACT_OPTS(chorusCfg().a)}</select></label>
        <label class="field"><span>Minuten pro Tag</span><input type="number" min="1" max="120" data-change="ch-m" value="${chorusCfg().m}"></label>
        <label class="field"><span>Chorus-Zeit ab</span><select data-change="ch-from">${HOURS(chorusCfg().from)}</select></label>
        <label class="field"><span>bis</span><select data-change="ch-until">${HOURS(chorusCfg().until)}</select></label>
      </div></div>

    <div class="card" id="sec-general"><div class="card-head"><h2>Allgemein</h2></div><div class="form-grid">
      <label class="field"><span>Tagesende (Custom day end)</span><select data-change="set-dayend">${[0, 1, 2, 3, 4, 5, 6].map((h) => `<option value="${h}" ${(set.dayEnd || 0) === h ? 'selected' : ''}>${h === 0 ? 'Mitternacht (Standard)' : `${h}:00 Uhr nachts`}</option>`).join('')}</select></label>
      <div class="field"><span>Design</span><div class="seg">${[['dark', 'Dunkel'], ['light', 'Hell']].map(([k, l]) => `<button class="${S.ui.theme === k ? 'active' : ''}" data-action="set-theme" data-theme="${k}">${l}</button>`).join('')}</div></div>
    </div>
      <label class="toggle" style="margin-top:14px"><input type="checkbox" data-change="set-ankiauto" ${set.ankiAuto ? 'checked' : ''}>
        <span><b>Anki-Zeit automatisch loggen</b><br><span class="muted small">Am PC liest Tsuzuku deine Lernzeit aus Anki und loggt sie
          ${set.ankiAuto && set.ankiFrom ? `(seit ${fmtDate(set.ankiFrom)})` : 'ab heute'}. Was du schon von Hand als Anki geloggt hast, wird abgezogen, also zählt nichts doppelt.
          Braucht den PC-Helfer.</span></span></label></div>

    <div class="card" id="sec-inbox"><div class="card-head"><h2>${icon('bolt')} Loggen ohne App</h2><span class="sub">Siri, Widget, Apple Watch, PC</span></div>
      <p class="muted small" style="margin:0 0 12px">Alles, was eine Datei in <code>inbox/</code> im Daten-Repo ablegt, wird beim nächsten Sync ein normaler Log, auch wenn die App gerade zu ist.
        Format: <code>{"a":"Immersion","m":20,"md":"…","t":"…","src":"siri"}</code>, Pflicht sind nur <code>a</code> (Aktivität) und <code>m</code> (Minuten).</p>
      <details class="guide"><summary>iOS-Kurzbefehl einrichten</summary><ol>
        <li>Eigenen <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Fine-grained Token</a> „Tsuzuku Kurzbefehl“: nur <code>${esc(S.device.repo)}</code>, <b>Contents: Read and write</b>.</li>
        <li>Kurzbefehle-App → <b>+</b> → <b>„Nach Eingabe fragen“</b> (Zahl, „Wie viele Minuten?“). Für einen 1-Tipp-Log stattdessen eine feste Zahl nehmen.</li>
        <li><b>„Wörterbuch“</b>: <code>a</code> = Immersion, <code>m</code> = Eingabe (Zahl), <code>t</code> = Aktuelles Datum (Format ISO 8601), <code>src</code> = siri, optional <code>md</code> = Medium.</li>
        <li><b>„Base64-Codierung“</b> auf das Wörterbuch, Zeilenumbrüche: <i>Keine</i>.</li>
        <li><b>„Inhalt von URL abrufen“</b>: <code>https://api.github.com/repos/${esc(S.device.owner)}/${esc(S.device.repo)}/contents/inbox/</code> + Aktuelles Datum (Benutzerdefiniert <code>yyyyMMdd-HHmmss</code>) + <code>.json</code>.
          Methode <b>PUT</b>, Header <code>Authorization</code> = <code>Bearer &lt;Token&gt;</code>, Hauptteil <b>JSON</b>: <code>message</code> = Kurzbefehl, <code>content</code> = Base64-Text.</li>
        <li>Starten per Siri (Name des Kurzbefehls), Home-Bildschirm-Widget, Apple Watch oder NFC-Automation.</li>
      </ol></details>
      <details class="guide" style="margin-top:10px"><summary>Vom PC oder aus eigenen Skripten</summary>
        <code class="code-block">python tools/log.py Immersion 25 --md "Frieren S1E03"</code>
        <p class="muted small" style="margin:0">Legt die Datei im Daten-Klon an und pusht sie mit deinem normalen Git-Login. Aus Python: <code>from log import log</code>.</p></details>
    </div>

    <div class="card" id="sec-export"><div class="card-head"><h2>${icon('history')} Export &amp; Backup</h2><span class="sub">${fmtNum(d.live.length)} Logs · ${fmtH(d.tot.total)}${persistent() ? '' : ' · ⚠ Browser-Speicher nicht verfügbar'}</span></div>
      <div class="export-main">
        <div><b>Alles exportieren</b>
          <p class="muted small" style="margin:4px 0 0">Ein ZIP mit allem, was du für einen Wechsel brauchst:</p>
          <ul class="export-list small">
            <li><code>logs.csv</code> alle Logs für andere Tracker, Google Sheets oder Numbers</li>
            <li><code>logs_excel.csv</code> öffnet direkt in deutschem Excel</li>
            <li><code>lingotrack_activity_logs.csv</code> im LingoTrack-Format</li>
            <li><code>tage.csv</code> Minuten pro Tag und Aktivität</li>
            <li><code>tsuzuku-backup.json</code> komplettes Backup inkl. Shortcuts und Zielen</li>
          </ul></div>
        <button class="btn btn-primary btn-wide" data-action="export-all">ZIP exportieren</button>
      </div>
      <div class="row" style="margin-top:14px">
        <span class="muted small">Einzeln:</span>
        <button class="btn btn-sm" data-action="export-one" data-file="logs.csv" data-type="text/csv">Logs (CSV)</button>
        <button class="btn btn-sm" data-action="export-one" data-file="logs_excel.csv" data-type="text/csv">Excel (CSV)</button>
        <button class="btn btn-sm" data-action="export-one" data-file="tsuzuku-backup.json" data-type="application/json">Backup (JSON)</button>
        <span class="spacer"></span>
        <label class="btn btn-sm">Backup einspielen<input type="file" id="importFile" accept=".json,application/json" hidden></label></div>
      <p class="muted small">Unabhängig von dieser App liegen deine Daten als lesbare Dateien im privaten Repo <code>${esc(S.device.owner)}/${esc(S.device.repo)}</code> (mit kompletter Versionshistorie), am PC zusätzlich im Klon <code>Desktop\\nihongo-tracker-data</code> und in wöchentlichen ZIP-Backups. Einspielen führt zusammen und überschreibt nichts Neueres.</p></div>
    </div></div>

    <p class="muted small" style="text-align:center">Tsuzuku 続く ${VERSION} · ${esc(S.device.name)}</p>
  </div>`;
}

// ---- Log modal --------------------------------------------------------------------------

function openLogModal(id = null, preset = {}) {
  const l = id ? S.logs.get(id) : null;
  const quick = !l && !!preset.quick;
  const dflt = l || {
    a: preset.a || shortcuts()[0]?.a || acts()[0]?.name, m: preset.m || '', d: preset.d || today(), t: preset.t || Date.now(), md: preset.md || '',
  };
  const names = acts().map((a) => a.name);
  if (dflt.a && !names.includes(dflt.a)) names.push(dflt.a);
  const media = [...new Set(D().live.map((x) => x.md).filter(Boolean))].slice(0, 200);
  const title = l ? 'Log bearbeiten' : preset.title || (quick ? 'Wie lange wirklich?' : 'Aktivität loggen');
  const sub = quick ? `Shortcut · Standard ${fmtMin(preset.m)}` : !l && preset.sub ? preset.sub : '';
  const dlg = $('#modal');
  dlg.className = 'sheet';
  dlg.innerHTML = `<form class="modal-body" id="logForm" style="--c:${colorOf(dflt.a)}">
    <div class="modal-head"><div><h2>${esc(title)}</h2>${sub ? `<div class="muted small">${esc(sub)}</div>` : ''}</div>
      <button type="button" class="icon-btn" data-close aria-label="Schließen">✕</button></div>
    <label class="field"><span>Aktivität</span><select name="a" class="act-select">${names.map((n) => `<option ${n === dflt.a ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
    <div class="field"><span>Dauer</span>
      <div class="stepper"><button type="button" class="btn" data-step="-5" aria-label="5 Minuten weniger">−5</button>
        <input type="text" name="m" inputmode="decimal" autocomplete="off" placeholder="45 oder 1:30" value="${dflt.m || ''}" required title="Mausrad: hoch = 1 min mehr, runter = 1 min weniger">
        <button type="button" class="btn" data-step="5" aria-label="5 Minuten mehr">+5</button></div>
      <div class="quick-min">${[10, 15, 20, 30, 45, 60, 90, 120].map((m) => `<button type="button" class="btn btn-sm" data-min="${m}">${fmtMin(m)}</button>`).join('')}</div>
      <span class="muted small" id="durHint"></span></div>
    <details class="more" ${quick ? '' : 'open'}><summary>Tag, Uhrzeit, Notiz, Medium</summary>
      <div class="form-grid">
        <label class="field"><span>Tag</span><input type="date" name="d" value="${dflt.d}" max="${today()}" required></label>
        <label class="field"><span>Uhrzeit</span><input type="time" name="time" value="${clock(dflt.t)}"></label>
        <label class="field full"><span>Notiz</span><input type="text" name="n" value="${esc(l?.n || '')}" placeholder="optional"></label>
        <label class="field full"><span>Medium</span><input type="text" name="md" list="mediaList" value="${esc(dflt.md || '')}" placeholder="optional, z. B. Frieren S1"></label>
        <datalist id="mediaList">${media.map((m) => `<option value="${esc(m)}">`).join('')}</datalist>
      </div></details>
    <div class="modal-foot">${l ? '<button type="button" class="btn btn-danger" data-del>Löschen</button>' : ''}<span class="spacer"></span>
      <button type="button" class="btn" data-close>Abbrechen</button><button type="submit" class="btn btn-primary btn-wide">${l ? 'Speichern' : 'Loggen'}</button></div>
  </form>`;
  const form = $('#logForm');
  const hint = () => {
    const m = parseDuration(form.m.value);
    $('#durHint').textContent = m > 0 && !/^\d+$/.test(form.m.value.trim()) ? `= ${fmtMin(m)}` : '';
  };
  form.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  form.querySelectorAll('[data-min]').forEach((b) => { b.onclick = () => { form.m.value = b.dataset.min; hint(); }; });
  const stepBy = (n) => {
    form.m.value = Math.max(1, Math.round((parseDuration(form.m.value) || 0) + n));
    form.m.setCustomValidity('');
    hint();
  };
  form.querySelectorAll('[data-step]').forEach((b) => { b.onclick = () => stepBy(+b.dataset.step); });
  // mouse wheel over the duration, like LingoTrack: up = one minute more, down = one less.
  // A mouse notch (about 100 px or 3 lines) is one minute, a fast spin bundles several notches
  // into one event, and the small deltas of a trackpad add up.
  let wheel = 0;
  form.querySelector('.stepper').addEventListener('wheel', (e) => {
    if (!e.deltaY) return;
    e.preventDefault();
    const px = e.deltaY * ([1, 33, 100][e.deltaMode] || 1);
    if (Math.abs(px) >= 40) {
      stepBy(-Math.sign(px) * Math.max(1, Math.round(Math.abs(px) / 100)));
      wheel = 0;
      return;
    }
    wheel += px;
    if (Math.abs(wheel) >= 40) { stepBy(-Math.sign(wheel)); wheel = 0; }
  }, { passive: false });
  form.a.onchange = () => form.style.setProperty('--c', colorOf(form.a.value));
  if (l) form.querySelector('[data-del]').onclick = () => { dlg.close(); deleteLog(l.id); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const m = parseDuration(form.m.value);
    if (!(m > 0)) { form.m.setCustomValidity('Bitte eine Dauer eingeben, z. B. 45 oder 1:30'); form.m.reportValidity(); return; }
    const dayEnd = settings().dayEnd || 0;
    const [hh, mm] = (form.time.value || clock(Date.now())).split(':').map(Number);
    const dt = new Date(`${form.d.value}T00:00:00`);
    dt.setHours(hh, mm, 0, 0);
    if (hh < dayEnd) dt.setDate(dt.getDate() + 1);
    const fields = { a: form.a.value, m: Math.round(m * 100) / 100, d: form.d.value, t: dt.getTime(), n: form.n.value.trim(), md: form.md.value.trim() };
    dlg.close();
    if (l) {
      // an edited Anki auto-log is yours from now on: the automatic one leaves it alone
      await saveLog({ ...l, ...fields, ...(l.src === 'anki' && { src: 'edit' }) }, { desc: `✎ ${fields.a}`, prevYear: l.d.slice(0, 4) });
      render();
      toast('Log gespeichert');
    } else {
      await addLog({ ...fields, id: preset.id, src: preset.src || 'manual' });
      await preset.onSaved?.();
    }
  };
  form.m.oninput = () => { form.m.setCustomValidity(''); hint(); };
  form.m.onfocus = () => form.m.select();
  dlg.showModal();
  if (!l) { form.m.focus(); form.m.select(); }
}

function openQuestModal(id = null) {
  const q = id ? quests().find((x) => x.id === id) : null;
  const cur = q || { scope: 'day', a: '', m: '', name: '' };
  const chips = { day: [15, 30, 60, 120, 180, 240], week: [300, 600, 1200, 1500, 1800, 2400], month: [1200, 3000, 6000, 9000] };
  const dlg = $('#modal');
  dlg.className = 'sheet';
  dlg.innerHTML = `<form class="modal-body" id="questForm">
    <div class="modal-head"><div><h2>${q ? 'Ziel bearbeiten' : 'Neues Ziel'}</h2>
      <div class="muted small">Für den Tag, die Woche oder den Monat</div></div>
      <button type="button" class="icon-btn" data-close aria-label="Schließen">✕</button></div>
    <div class="field"><span>Zeitraum</span><div class="seg seg-full">${St.QUEST_SCOPES.map((s) => `<button type="button" data-scope="${s.id}" class="${s.id === cur.scope ? 'active' : ''}">${s.label}</button>`).join('')}</div></div>
    <label class="field"><span>Aktivität</span><select name="a">${ACT_OPTS(cur.a, true)}</select></label>
    <div class="field"><span>Ziel</span><input type="text" name="m" inputmode="decimal" autocomplete="off" placeholder="z. B. 2:00, 90 oder 25h" value="${cur.m ? (cur.m % 60 ? cur.m : `${cur.m / 60}h`) : ''}" required>
      <div class="quick-min" id="qChips"></div><span class="muted small" id="qHint"></span></div>
    <label class="field"><span>Name (optional)</span><input type="text" name="qname" maxlength="60" value="${esc(cur.name || '')}" placeholder="z. B. Morgen-Anki oder Podcast-Woche"></label>
    <div class="modal-foot">${q ? '<button type="button" class="btn btn-danger" data-del>Löschen</button>' : ''}<span class="spacer"></span>
      <button type="button" class="btn" data-close>Abbrechen</button><button type="submit" class="btn btn-primary btn-wide">Ziel speichern</button></div>
  </form>`;
  const form = $('#questForm');
  let scope = cur.scope;
  const hint = () => {
    const m = parseDuration(form.m.value);
    $('#qHint').textContent = m > 0 ? `= ${fmtMin(m)}${St.QUEST_SCOPES.find((s) => s.id === scope).per || ' pro Tag'}` : '';
  };
  const drawChips = () => {
    $('#qChips').innerHTML = chips[scope].map((m) => `<button type="button" class="btn btn-sm" data-m="${m}">${fmtMin(m)}</button>`).join('');
    $('#qChips').querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => { form.m.value = b.dataset.m % 60 ? b.dataset.m : `${b.dataset.m / 60}h`; hint(); }; });
  };
  form.querySelectorAll('[data-scope]').forEach((b) => {
    b.onclick = () => {
      scope = b.dataset.scope;
      form.querySelectorAll('[data-scope]').forEach((x) => x.classList.toggle('active', x === b));
      drawChips();
      hint();
    };
  });
  form.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  if (q) form.querySelector('[data-del]').onclick = () => { dlg.close(); setMeta(upsertItem('quests', { id: q.id, x: 1 }), 'Ziel entfernt'); toast('Ziel gelöscht'); };
  form.m.oninput = () => { form.m.setCustomValidity(''); hint(); };
  form.onsubmit = (e) => {
    e.preventDefault();
    const m = parseDuration(form.m.value);
    if (!(m > 0)) { form.m.setCustomValidity('Bitte ein Ziel eingeben, z. B. 2:00 oder 30'); form.m.reportValidity(); return; }
    dlg.close();
    setMeta(upsertItem('quests', {
      id: q?.id || uid(), scope, a: form.a.value, m: Math.round(m), name: form.elements.qname.value.trim(), since: q?.since || today(),
    }), q ? 'Ziel geändert' : 'Neues Ziel');
    toast(q ? 'Ziel gespeichert' : 'Ziel angelegt');
  };
  drawChips();
  hint();
  dlg.showModal();
}

/** Rename an activity, or merge it into another one when the new name exists already. */
function openActModal(id) {
  const act = acts().find((a) => a.id === id);
  if (!act) return;
  const count = D().live.filter((l) => l.a === act.name).length;
  const others = acts().filter((a) => a.id !== act.id);
  const dlg = $('#modal');
  dlg.className = 'sheet';
  dlg.innerHTML = `<form class="modal-body" id="actForm" style="--c:${colorOf(act.name)}">
    <div class="modal-head"><div><h2>Aktivität umbenennen</h2><div class="muted small">${esc(act.name)} · ${fmtNum(count)} Logs</div></div>
      <button type="button" class="icon-btn" data-close aria-label="Schließen">✕</button></div>
    <label class="field"><span>Neuer Name</span><input type="text" name="to" list="actNames" maxlength="60" autocomplete="off" value="${esc(act.name)}" required>
      <datalist id="actNames">${others.map((a) => `<option value="${esc(a.name)}">`).join('')}</datalist></label>
    <p class="muted small" id="actHint" style="margin:0">Den Namen einer anderen Aktivität wählen, um beide zusammenzuführen.</p>
    <div class="modal-foot"><span class="spacer"></span>
      <button type="button" class="btn" data-close>Abbrechen</button><button type="submit" class="btn btn-primary btn-wide" id="actSubmit">Umbenennen</button></div>
  </form>`;
  const form = $('#actForm');
  const targetOf = (v) => others.find((a) => a.name.toLowerCase() === v.trim().toLowerCase());
  form.to.oninput = () => {
    const t = targetOf(form.to.value);
    $('#actSubmit').textContent = t ? 'Zusammenführen' : 'Umbenennen';
    $('#actHint').innerHTML = t
      ? `<b>${fmtNum(count)} Logs</b> von „${esc(act.name)}“ wandern zu „${esc(t.name)}“. „${esc(act.name)}“ verschwindet aus den Listen. Lässt sich nicht rückgängig machen.`
      : 'Den Namen einer anderen Aktivität wählen, um beide zusammenzuführen.';
  };
  form.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const to = targetOf(form.to.value)?.name || form.to.value.trim();
    dlg.close();
    if (to && to !== act.name) await renameAct(act.name, to);
  };
  dlg.showModal();
  form.to.select();
}

async function renameAct(from, to) {
  const r = renameActivity([...S.logs.values()], S.meta, from, to, Date.now(), { chorusDefault: CHORUS_DEFAULTS.a });
  const desc = `${from} → ${to}`;
  if (r.logs.length) await saveLogs(r.logs, desc);
  if (S.ui.logA === from) S.ui.logA = to;
  await setMeta((m) => Object.assign(m, r.meta), desc, 800);
  if (r.merged) toast(`${fmtNum(r.logs.length)} Logs nach „${to}“ verschoben`);
  else toast(`Umbenannt in „${to}“`, { label: 'Rückgängig', fn: () => renameAct(to, from) });
}

function shortcutTap(sc) {
  if (settings().instantShortcuts) return addLog({ a: sc.a, m: sc.m, src: 'shortcut' });
  return openLogModal(null, { a: sc.a, m: sc.m, src: 'shortcut', quick: true });
}

// ---- Export / import ----------------------------------------------------------------------

/** Phones get the share sheet ("In Dateien sichern"), everything else a normal download. */
async function saveFile(name, blob) {
  const file = new File([blob], name, { type: blob.type });
  const phone = matchMedia('(pointer: coarse)').matches;
  if (phone && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function exportFiles() {
  return buildExport({ logs: [...S.logs.values()], meta: S.meta, version: VERSION });
}

async function exportAll() {
  await saveFile(`tsuzuku-export-${today()}.zip`, zip(exportFiles()));
  toast('Export erstellt');
}

async function exportOne(name, type) {
  const f = exportFiles().find((x) => x.name === name);
  const [base, ext] = name.split(/\.(?=[^.]+$)/);
  const stem = base.startsWith('tsuzuku') ? base : `tsuzuku-${base.replace(/_/g, '-')}`;
  await saveFile(`${stem}-${today()}.${ext}`, new Blob([f.data], { type }));
}

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    const logs = Array.isArray(data.logs) ? data.logs.filter((l) => l && l.id && l.d && l.a && l.m >= 0) : [];
    const r = mergeLists([...S.logs.values()], logs);
    if (r.toLocal.length) {
      const c = r.toLocal.map(canonLog);
      c.forEach((l) => S.logs.set(l.id, l));
      await putLogs(c);
      new Set(c.map((l) => l.d.slice(0, 4))).forEach((y) => sync.markYear(y, 'Backup eingespielt'));
    }
    if (data.meta) {
      const m = mergeMeta(S.meta, data.meta);
      if (m.localChanged) { S.meta = m.meta; await setKV('meta', S.meta); sync.markMeta('Backup eingespielt'); }
    }
    S.ver++;
    sync.schedule(500);
    render();
    toast(`${fmtNum(r.toLocal.length)} Logs übernommen`);
  } catch (e) {
    toast(`Backup nicht lesbar: ${e.message}`);
  }
}

// ---- Rendering + navigation --------------------------------------------------------------

const VIEWS = { home: viewHome, grind: viewGrind, stats: viewStats, logs: viewLogs, settings: viewSettings };

function render() {
  const active = document.activeElement;
  if (active && $('#main').contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName) && active.type !== 'file') {
    pendingRender = true; // don't wipe what the user is typing
    return;
  }
  pendingRender = false;
  const grind = grindOn(today());
  if (S.ui.view === 'grind' && !grind) { S.ui.view = 'home'; history.replaceState(null, '', '#home'); } // the week is over
  const v = VIEWS[S.ui.view] ? S.ui.view : 'home';
  $('#grindTab').hidden = !grind;
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'grind') $('.bottomnav [data-view="home"]').classList.add('active'); // on a phone the page hangs under "Heute"
  const main = $('#main');
  drawnTier = tier();
  main.innerHTML = VIEWS[v]();
  const entering = animateView && !calm();
  main.classList.toggle('view-enter', entering);
  animateView = false;
  let cards = [];
  if (animateCard && !calm()) {
    cards = [...main.querySelectorAll(`[data-swap="${animateCard}"]`)];
    cards.forEach((el) => el.classList.add('swap'));
    // drop the class afterwards, so a later redraw (e.g. resizing the chart) does not replay it
    setTimeout(() => cards.forEach((el) => el.classList.remove('swap')), 1200);
  }
  animateCard = '';
  // wherever a ring closes anew, its number counts up with it
  (entering ? [main] : cards).forEach((el) => {
    el.querySelectorAll('.donut [data-count]').forEach(countRing);
    el.querySelectorAll('[data-countup]').forEach((x) => countNumber(x, +x.dataset.countup, { fmt: fmtH }));
  });
  if (countUp && v === 'home') { countUp = false; if (!calm()) countTo($('.hero-num')); }
  justSealed = false; // the glow animation plays once
  justLogged = false;
  const td = $('#topDate');
  if (td) td.textContent = fmtDate(today(), { weekday: true, year: false });
  if (v === 'stats') drawStats();
  if (v === 'logs') renderLogList();
  if (v === 'settings') markJump();
  const hs = $('#heatScroll');
  if (hs) {
    const year = S.ui.heatYear || +today().slice(0, 4);
    if (year === +today().slice(0, 4)) {
      const col = Math.floor((Date.parse(today()) - Date.parse(`${year}-01-01`)) / 864e5 / 7);
      hs.scrollLeft = Math.max(0, 26 + col * 15 - hs.clientWidth + 80);
    }
  }
  renderSyncPill();
}

function go(view, anchor) {
  const next = VIEWS[view] ? view : 'home';
  animateView = next !== S.ui.view;
  S.ui.view = next;
  if (location.hash !== `#${S.ui.view}`) history.replaceState(null, '', `#${S.ui.view}`);
  saveUI();
  render();
  if (anchor) $(`#sec-${anchor}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  else window.scrollTo({ top: 0 });
}

/** The sync state for the pill and the settings: kind (colour) and a word or two. */
function syncState() {
  const s = sync.status, pend = sync.pending();
  if (pend && (s.kind === 'ok' || s.kind === 'idle')) return { kind: 'pending', txt: `${pend} offen` };
  return { kind: s.kind, txt: { local: 'lokal', idle: 'bereit', syncing: 'sync …', ok: 'synchron', offline: 'offline', error: 'Fehler', auth: 'Token?' }[s.kind] };
}

function renderSyncPill() {
  const pill = $('#syncPill');
  if (!pill || !sync) return;
  const { kind, txt } = syncState();
  pill.dataset.kind = kind;
  pill.querySelector('.txt').textContent = txt;
  pill.title = syncText();
  const st = $('#syncText');
  if (st) st.textContent = syncText();
  const dot = $('#syncDot');
  if (dot) dot.dataset.kind = kind;
}

/** Settings: the jump bar marks the section being read (the last one once the page ends). */
let jumpRaf = 0;
function markJump() {
  jumpRaf = 0;
  const bar = $('.jump');
  if (!bar || !bar.offsetParent) return; // hidden on a big screen, where both columns show at once
  const line = bar.getBoundingClientRect().bottom + 40; // a section counts once its head is just under the bar
  const end = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
  let cur = SETTINGS_SECTIONS[0][0];
  for (const [id] of SETTINGS_SECTIONS) if (end || ($(`#sec-${id}`)?.getBoundingClientRect().top ?? Infinity) <= line) cur = id;
  bar.querySelectorAll('.chip').forEach((c) => {
    const on = c.dataset.anchor === cur;
    if (on && !c.classList.contains('on')) bar.scrollTo({ left: c.offsetLeft - 14, behavior: calm() ? 'auto' : 'smooth' });
    c.classList.toggle('on', on);
  });
}

function applyTheme() {
  const t = S.ui.theme === 'light' ? 'light' : 'dark'; // dark unless chosen otherwise (an old 'auto' too)
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]').content = t === 'dark' ? '#050807' : '#f4f8f6';
}

function saveUI() {
  const { view, theme, period, homeRange } = S.ui;
  setKV('ui', { view, theme, period, homeRange });
}

// ---- Events --------------------------------------------------------------------------------

async function onAction(el) {
  const { action, id } = el.dataset;
  switch (action) {
    case 'new-log': return openLogModal();
    case 'edit-log': return openLogModal(id);
    case 'shortcut': {
      const sc = shortcuts().find((x) => x.id === id);
      if (sc) await shortcutTap(sc);
      return;
    }
    case 'chorus-log': return chorusLog();
    case 'recap-hide': return setSettings({ recapSeen: el.dataset.start }, 'Rückblick ausgeblendet');
    case 'now-reason': {
      const cur = nowPick();
      if (cur) { S.ui.nowSkip.push(cur.id); S.ui.nowShown = cur; }
      S.ui.nowReason = el.dataset.r;
      animateCard = 'now';
      return render();
    }
    case 'now-start':
      // the link opens the pick itself (no preventDefault anywhere); remembered, so no device offers it again
      Object.assign(S.ui, { nowReason: '', nowSkip: [], nowShown: null });
      return setSettings({ nowStarted: [...(settings().nowStarted || []).filter((x) => x !== id), id].slice(-NOW_KEEP) }, 'Vorschlag geöffnet');
    case 'grind-log': return addLog({ a: GRIND.a, m: GRIND.block, src: 'shortcut' });
    case 'grind-log-other': return openLogModal(null, { a: GRIND.a, m: GRIND.block, src: 'shortcut', quick: true });
    case 'quest-new': return openQuestModal();
    case 'quest-edit': return openQuestModal(id);
    case 'timer': return timerAction(el.dataset.kind);
    case 'heat': S.ui.heatYear = (S.ui.heatYear || +today().slice(0, 4)) + +el.dataset.dir; return render();
    case 'home-range': S.ui.homeRange = el.dataset.r; animateCard = 'today'; saveUI(); return render();
    case 'period': S.ui.period = el.dataset.p; S.ui.anchor = null; animateCard = 'stats'; saveUI(); return render();
    case 'shift':
      S.ui.anchor = +el.dataset.dir === 0 ? null : St.shiftAnchor(S.ui.period, S.ui.anchor || today(), +el.dataset.dir);
      animateCard = 'stats';
      return render();
    case 'goto-settings': return go('settings', el.dataset.anchor);
    case 'jump': return $(`#sec-${el.dataset.anchor}`)?.scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
    case 'clear-day': Object.assign(S.ui, { logDay: '', logOpen: null, logWeeks: LOG_WEEKS }); return render();
    case 'more-logs': S.ui.logWeeks += LOG_WEEKS; return renderLogList();
    case 'log-act': Object.assign(S.ui, { logA: el.dataset.a, logOpen: null, logWeeks: LOG_WEEKS }); return render();
    case 'log-day': {
      const open = new Set(S.ui.logOpenNow), day = el.dataset.day;
      if (!open.delete(day)) open.add(day);
      S.ui.logOpen = open;
      return renderLogList();
    }
    case 'theme': S.ui.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; applyTheme(); saveUI(); return render();
    case 'set-theme': S.ui.theme = el.dataset.theme; applyTheme(); saveUI(); return render();
    case 'quest-suggest':
      return setMeta(upsertItem('quests', { id: uid(), scope: el.dataset.scope, a: el.dataset.a, m: +el.dataset.m, since: today() }), 'Ziel');
    case 'sc-add': {
      const o = Math.max(-1, ...shortcuts().map((s) => s.o ?? 0)) + 1;
      return setMeta(upsertItem('shortcuts', { id: uid(), a: acts()[0]?.name || 'Immersion', m: 15, o }), 'Shortcut');
    }
    case 'sc-del': return setMeta(upsertItem('shortcuts', { id, x: 1 }), 'Shortcut entfernt');
    case 'sc-move': {
      const list = shortcuts(), i = list.findIndex((s) => s.id === id), j = i + +el.dataset.dir;
      if (j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]];
      return setMeta((m) => list.forEach((s, o) => upsertItem('shortcuts', { id: s.id, o })(m)), 'Shortcuts sortiert');
    }
    case 'act-add': {
      const name = $('#newActName').value.trim();
      if (!name) return;
      if (acts().some((a) => a.name.toLowerCase() === name.toLowerCase())) { toast('Gibt es schon'); return; }
      const o = Math.max(-1, ...acts().map((a) => a.o ?? 0)) + 1;
      // ids are the original names: a renamed activity may still own this one, a hidden one comes back
      const same = (S.meta.activities || []).find((a) => a.id === name);
      const aid = same && same.name !== name ? uid() : name;
      return setMeta(upsertItem('activities', { id: aid, name, color: $('#newActColor').value, o, x: 0 }), `Aktivität ${name}`);
    }
    case 'act-hide': return setMeta(upsertItem('activities', { id, x: 1 }), 'Aktivität ausgeblendet');
    case 'act-rename': return openActModal(id);
    case 'export-all': return exportAll();
    case 'export-one': return exportOne(el.dataset.file, el.dataset.type);
    case 'sync-now':
      if (!S.device.token) return go('settings', 'sync');
      return sync.run();
    case 'sync-connect': return connectSync();
    case 'pc-run':
      try { await runPC(el.dataset.run); } catch (e) { toast(e.message); }
      return pcRefresh();
    case 'pc-src': S.ui.ankiSrc = el.dataset.src; return updateAnkiCard();
    case 'pc-check': return pcRefresh();
    case 'pc-seen': {
      const { scope } = el.dataset;
      const seen = (undo) => markSeenPC(id, scope, undo).then(updateAnkiCard, (e) => toast(e.message));
      await seen(false);
      sync.schedule(1500); // the phone's copy of the picks loses it too
      return toast(scope === 'series' ? 'Serie wird nicht mehr vorgeschlagen' : 'Wird nicht mehr vorgeschlagen',
        { label: 'Rückgängig', fn: () => seen(true) });
    }
    case 'sync-disconnect':
      S.device.token = '';
      await setKV('device', S.device);
      sync.configure({ token: '' });
      toast('Token von diesem Gerät entfernt');
      return render();
    default:
  }
}

async function connectSync() {
  const token = $('#devToken').value.trim() || S.device.token;
  const [owner, repo] = $('#devRepo').value.trim().split('/');
  const name = $('#devName').value.trim() || guessDevice();
  if (!token) { toast('Bitte zuerst einen Token einfügen'); return; }
  if (!owner || !repo) { toast('Repo im Format besitzer/name angeben'); return; }
  sync.configure({ token, owner, repo, device: name }, false);
  try {
    const info = await sync.test();
    S.device = { token, owner, repo, name };
    await setKV('device', S.device);
    sync.configure({ token, owner, repo, device: name });
    toast(`Verbunden mit ${info.name}${info.private ? ' (privat)' : ' ⚠ öffentlich!'}`);
    $('#devToken').value = '';
    await sync.run();
    render();
  } catch (e) {
    sync.configure({ ...S.device, device: S.device.name }, false);
    toast(e.message);
    renderSyncPill();
  }
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    if (e.target.closest('dialog')) return;
    const nav = e.target.closest('[data-view]');
    if (nav) { go(nav.dataset.view); return; }
    const el = e.target.closest('[data-action]');
    if (el && !el.disabled) { onAction(el); return; }
    const day = e.target.closest('[data-day]');
    if (day && !day.classList.contains('hm-future')) {
      Object.assign(S.ui, { logDay: day.dataset.day, logQ: '', logA: '', logOpen: null, logWeeks: LOG_WEEKS });
      go('logs');
    }
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.id === 'importFile' && el.files[0]) { importBackup(el.files[0]); el.value = ''; return; }
    const key = el.dataset.change, id = el.dataset.id;
    if (!key) return;
    if (key === 'sc-a') setMeta(upsertItem('shortcuts', { id, a: el.value }), 'Shortcut');
    if (key === 'sc-m') { const m = parseDuration(el.value); if (m > 0) setMeta(upsertItem('shortcuts', { id, m }), 'Shortcut'); }
    if (key === 'act-color') setMeta(upsertItem('activities', { id, color: el.value }), 'Farbe');
    if (key === 'set-dayend') setSettings({ dayEnd: +el.value }, 'Tagesende');
    if (key === 'set-instant') setSettings({ instantShortcuts: el.checked }, 'Shortcut-Modus');
    if (key === 'set-ankiauto') setSettings(el.checked ? { ankiAuto: true, ankiFrom: today() } : { ankiAuto: false }, 'Anki automatisch').then(syncAnki);
    if (key.startsWith('ch-')) {
      const field = key.slice(3);
      const value = field === 'on' ? el.checked : field === 'a' ? el.value : +el.value;
      if (field === 'm' && !(value > 0)) return;
      setSettings({ chorus: { ...chorusCfg(), [field]: value } }, 'Chorus-Pflicht');
    }
  });

  document.addEventListener('input', (e) => {
    if (e.target.id === 'logQ') { Object.assign(S.ui, { logQ: e.target.value, logOpen: null, logWeeks: LOG_WEEKS }); renderLogList(); }
  });

  document.addEventListener('focusout', () => {
    setTimeout(() => { if (pendingRender && !$('#main').contains(document.activeElement)) render(); }, 0);
  });

  document.addEventListener('keydown', (e) => {
    if ($('#modal').open || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
    if (/^[1-9]$/.test(e.key)) {
      const sc = shortcuts()[+e.key - 1];
      if (sc) { e.preventDefault(); shortcutTap(sc); }
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      openLogModal();
    }
  });

  addEventListener('hashchange', () => {
    const v = location.hash.slice(1);
    if (v && !VIEWS[v]) { go('home'); return; } // e.g. a link to the old hunter page
    if (VIEWS[v] && v !== S.ui.view) { S.ui.view = v; animateView = true; render(); window.scrollTo({ top: 0 }); }
  });
  addEventListener('online', () => sync.run());
  addEventListener('offline', () => sync.setStatus('offline'));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { sync.run(); render(); pcRefresh(); } });
  let rt;
  const topH = () => document.documentElement.style.setProperty('--topbar-h', `${$('.topbar').offsetHeight}px`);
  topH();
  addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => {
      topH();
      // home and statistics have their own layout per screen width; render() redraws the charts too
      if (['home', 'stats'].includes(S.ui.view) && tier() !== drawnTier) render();
      else if (S.ui.view === 'stats') drawStats();
    }, 150);
  });
  addEventListener('scroll', () => { if (S.ui.view === 'settings' && !jumpRaf) jumpRaf = requestAnimationFrame(markJump); }, { passive: true });

  setInterval(() => {
    const el = $('#timerClock');
    if (el && timer().state === 'running') el.textContent = fmtClock(timerElapsed());
    const cd = $('#cqCountdown');
    if (cd) cd.textContent = fmtClock(msUntilDayEnd());
  }, 1000);
  let lastHour = new Date().getHours();
  setInterval(() => {
    const h = new Date().getHours();
    if ((cache.today && cache.today !== today()) || h !== lastHour) { lastHour = h; render(); }
  }, 60_000);
  setInterval(() => { if (document.visibilityState === 'visible') sync.run(); }, 120_000);
}

// ---- Boot --------------------------------------------------------------------------------------

async function boot() {
  await openStore();
  const [logs, meta, device, ui, picks] = await Promise.all([allLogs(), getKV('meta'), getKV('device'), getKV('ui'), getKV('picks')]);
  logs.forEach((l) => S.logs.set(l.id, l));
  if (meta) S.meta = meta;
  if (device) S.device = { ...S.device, ...device };
  if (ui) Object.assign(S.ui, ui);
  if (picks) S.picks = picks;
  const hv = location.hash.slice(1);
  if (VIEWS[hv]) S.ui.view = hv;
  if (!VIEWS[S.ui.view] || (hv && !VIEWS[hv])) { // e.g. the old hunter page
    S.ui.view = 'home';
    history.replaceState(null, '', '#home');
  }
  applyTheme();

  sync = new Sync({
    logsOfYear: (y) => [...S.logs.values()].filter((l) => l.d.startsWith(y)),
    localYears: () => [...new Set([...S.logs.values()].map((l) => l.d.slice(0, 4)))],
    applyLogs: async (list) => {
      const c = list.map(canonLog);
      c.forEach((l) => S.logs.set(l.id, l));
      await putLogs(c);
      S.ver++;
      render();
    },
    getMeta: () => S.meta,
    applyMeta: async (m) => { S.meta = m; await setKV('meta', m); S.ver++; render(); },
    localPicks: () => (PC.state === 'online' && PC.picks ? slimPicks(PC.picks, Date.now(), PC.radio) : null),
    applyPicks: async (data) => { S.picks = data; await setKV('picks', data); if (['home', 'grind'].includes(S.ui.view)) render(); },
    onStatus: () => renderSyncPill(),
    fromInbox: (name, data) => parseInbox(name, data, {
      dayEnd: settings().dayEnd || 0, actNames: (S.meta.activities || []).map((a) => a.name),
    }),
    onInbox: (logs, bad) => {
      if (logs.length === 1) {
        const [l] = logs;
        toast(`Inbox: +${fmtMin(l.m)} ${l.a}${l.src && l.src !== 'inbox' ? ` (${l.src})` : ''}`);
      } else if (logs.length) {
        toast(`Inbox: ${logs.length} Logs übernommen (${fmtMin(logs.reduce((s, l) => s + l.m, 0))})`);
      }
      if (bad.length) toast(`Inbox-Datei unlesbar (${bad[0].path.split('/').pop()}): ${bad[0].errors[0]}`);
    },
  });
  await sync.init({ token: S.device.token, owner: S.device.owner, repo: S.device.repo, device: S.device.name });

  bindEvents();
  render();
  window.__booted = true;
  pcRefresh();
  try { sessionStorage.removeItem('nh-heal'); } catch { /* storage blocked */ }
  // colours only after the first sync, so a newer remote meta is merged before anything is rewritten
  sync.run().then(() => { firstSync = true; syncAnki(); return migrateColors(); });

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

boot();
