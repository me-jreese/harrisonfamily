// Life dates rapid-entry queue (HFY-TSK-388-0E, flag lifeDatesV1; BRD 5.7, D-17..D-28, D-26, board B6; rulings P4-R2, P4-R20, P4-R28). Pure: no DOM, no CSS.
// Source: the published people list the person pages use (/person/index.json, `lifespanSummary` and `birthYear`). The cutoff is rolling now minus 100
// years (P4-R20). It orders the queue and unlocks 'died, year unknown'; it never marks anyone. Rows, in this order: people born before the cutoff with
// no death on file (oldest birth first, a 'death' card), then people with no birth year (a separate 'birth' card). Born after the cutoff with no death
// is not asked about (likely living). The words "event", "life event", "role", "MediaRef" and "region" never appear in anything the member reads.
import { lifeView } from "./life-state-copy.js";
import { COPY as LD, buildBody, errorText, readReply, sureText, validate } from "./life-dates-model.js";

export { errorText, readReply, sureText };
export const CUTOFF_YEARS = 100;
export const cutoffYear = (now = new Date()) => now.getFullYear() - CUTOFF_YEARS;

export const COPY = Object.freeze({
  title: "help fill in dates",
  lede: "add the years you know. skip anyone you aren't sure about.",
  save: "save and next",
  saving: "saving",
  skip: "skip",
  dontKnow: "i don't know",
  unknownDeath: "died, year unknown",
  unknownNote: "an admin will look at this before anything changes.",
  enterYear: "enter a year, like 1890.",
  yes: LD.sureYes,
  no: LD.sureNo,
  finding: "finding the next person",
  loading: "loading the people",
  loadFailed: "couldn't load the list of people. try again in a moment.",
  retry: "try again",
  signIn: "sign in to help fill in dates.",
  signInLink: "sign in",
  off: "help fill in dates isn't available yet.",
  emptyTitle: "nothing missing here.",
  emptyBody: "everyone we can ask about has their years. thank you.",
  doneTitle: "that's everyone in this branch. thank you.",
  pendingNote: "pending review"
});

/** HFY-TSK-445: how a card talks about a person with no death on file. "plain" is today's wording (lifeStateV1 off, or a birth card); "neutral" names no death
 *  (the person has no confirmed death); "deceased" is the person an admin marked confirmed deceased, who may be asked the year.
 *  HFY-TSK-447 note: with the flag off the queue (itself behind lifeDatesV1) still asks "what year did <name> die?"; that is the one conflict with ruling P5-R11 left for io. */
export function cardMode(ls, row) {
  if (row.kind !== "death") return "plain";
  const v = lifeView(ls, { id: row.id, living: true, birthYear: row.bornYear });
  if (!v) return "plain";
  return v.state === "deceased" ? "deceased" : "neutral";
}
export const ask = (row, mode = "plain") => (row.kind === "birth" ? `what year was ${row.name} born?` : mode === "neutral" ? `add what you know about ${row.name}` : `what year did ${row.name} die?`);
export const knownLine = (row) => (row.kind === "death" ? `born ${row.bornYear}` : "birth year not recorded");
export const progressText = (n, total) => `${n} of ${total} people in this branch`;
export const addedText = (n) => `you've added ${n}`;
export const sentText = (next) => (next ? `sent for review. next: ${next}.` : "sent for review.");
export const askKey = (row) => (row.kind === "birth" ? "birth" : "death");

const yearsIn = (s) => { const out = []; const re = /(\d{4})/g; let m; while ((m = re.exec(s))) out.push(Number(m[1])); return out; };
const deathOnly = (s) => /^\s*(d\.|died\b|[-–—])/i.test(s);
const byId = (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true });

/** The queue rows from the published people list: [{id, name, kind: "death"|"birth", bornYear}]. */
export function candidatesFrom(manifest, now = new Date()) {
  const list = Array.isArray(manifest && manifest.people) ? manifest.people : Array.isArray(manifest) ? manifest : [];
  const cutoff = cutoffYear(now);
  const death = [];
  const birth = [];
  const seen = new Set();
  for (const p of list) {
    if (!p || typeof p.grampsId !== "string" || !/^I\d+$/.test(p.grampsId) || seen.has(p.grampsId)) continue;
    const name = String(p.displayName || "").trim();
    if (!name) continue;
    seen.add(p.grampsId);
    const summary = String(p.lifespanSummary || "");
    const ys = yearsIn(summary);
    const donly = deathOnly(summary);
    const born = typeof p.birthYear === "number" && p.birthYear > 0 ? p.birthYear : donly ? null : ys[0] ?? null;
    const hasDeath = donly ? ys.length > 0 : ys.length > 1;
    if (born === null) birth.push({ id: p.grampsId, name, kind: "birth", bornYear: null });
    else if (!hasDeath && !donly && born < cutoff) death.push({ id: p.grampsId, name, kind: "death", bornYear: born });
  }
  death.sort((a, b) => a.bornYear - b.bornYear || byId(a, b));
  birth.sort(byId);
  return [...death, ...birth];
}

/** True when the date asked about is empty and not shared: a precise date, a shared date, or a year already on file skips the person. */
export function eligible(row, classes) {
  const c = classes && classes[askKey(row)];
  return Boolean(c) && c.cls === "none" && c.shared !== true;
}

const blank = { year: "", about: false, unknown: false };
const cardDraft = (row, text, unknown) => (row.kind === "birth"
  ? { draft: { birth: { year: text, about: false }, death: blank }, current: { birth: null, death: null } }
  : { draft: { birth: blank, death: { year: text, about: false, unknown } }, current: { birth: { year: row.bornYear, about: false, locked: true }, death: null } });

/** { error } for a bad year, else { years, needsSure } (died >= born, 1600..this year, over 120 years asks). */
export function checkCard(row, text, now = new Date()) {
  const { draft, current } = cardDraft(row, String(text).trim(), false);
  const v = validate(draft, current, now);
  const error = v.errors[askKey(row)];
  return error ? { error } : { years: v.years, needsSure: v.needsSure };
}

/** The body for POST /api/life-dates: only the asked year (or {unknown: true}); null when there is nothing to send. */
export function cardBody(handle, row, text, { confirm = false, unknown = false } = {}) {
  const { draft, current } = cardDraft(row, String(text).trim(), unknown && row.kind === "death");
  return buildBody(handle, draft, current, { confirm });
}

const pendingKey = (id) => `hfy:lifedates:pending:${id}`;
/** What this browser already sent for a person this session (the person page shows it as 'pending review' to the sender only). */
export function readPending(storage, id) {
  try { return JSON.parse(storage.getItem(pendingKey(id)) || "null") || {}; } catch { return {}; }
}
export function addPending(storage, id, saved) {
  try { storage.setItem(pendingKey(id), JSON.stringify({ ...readPending(storage, id), ...saved })); } catch { /* the queue still moves on */ }
}
export const alreadySent = (storage, row) => Boolean(readPending(storage, row.id)[askKey(row)]);

// ---- queue timing (HFY-TSK-400, objective O-9) --------------------------------------------------------------------------------------------------------
// How long a member spends on a card, shown until saved or skipped. In memory only: the last STATS_WINDOW durations (seconds), no person, no id, no storage and
// no network. Members never see it. The only read is the debug hook: window.__hfyQueueStats?.() returns {cards, medianSeconds}, installed only when the page URL
// has ?hfy_debug=1 (see debugOn). Documented in docs/reference/front-end.md.
export const STATS_WINDOW = 50;

/** The median of a list of durations in seconds (the mean of the middle two for an even count); null when there is none. Ignores anything that is not a finite number >= 0. */
export function medianSeconds(durations) {
  const xs = (Array.isArray(durations) ? durations : []).filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = xs.length >> 1;
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

/** Is the debug hook on for this page? `search` is location.search; only ?hfy_debug=1 turns it on. */
export const debugOn = (search) => { try { return new URLSearchParams(String(search || "")).get("hfy_debug") === "1"; } catch { return false; } };

/**
 * Per-card timer. `start()` when a card is shown, `stop()` when it is saved or skipped (returns the seconds, or null when no card was open). `now` is a clock in
 * milliseconds (injectable for tests). Keeps the last `limit` durations; `stats()` is {cards, medianSeconds} over them (medianSeconds to one decimal, null with none).
 */
export function createTimingRecorder({ now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()), limit = STATS_WINDOW } = {}) {
  let shownAt = null;
  const durations = [];
  return {
    start() { shownAt = now(); },
    stop() {
      if (shownAt === null) return null;
      const seconds = Math.max(0, (now() - shownAt) / 1000);
      shownAt = null;
      durations.push(seconds);
      while (durations.length > limit) durations.shift();
      return seconds;
    },
    durations: () => durations.slice(),
    stats() {
      const m = medianSeconds(durations);
      return { cards: durations.length, medianSeconds: m === null ? null : Math.round(m * 10) / 10 };
    }
  };
}
