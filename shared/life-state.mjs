// Life state (DISPLAY ONLY), HFY-ISS-031, rulings P5-R3 to P5-R5. Pure, no imports, so the islands, the API and tests share one rule.
//
// The published `isLiving` flag means only "no death recorded" and stays exactly as it is: every protection that reads it (the graph
// projection, the renderer, the search index, the edit-bundle hint, access requests, on this day) is pinned by
// scripts/ci/test/life-state-pins.test.mjs and none of them may import this module. Since HFY-TSK-447 (ruling P5-R11) the pages do not print this engine's
// "living" or "unknown": a page may say "living" only for a confirmed-living mark and name a death only for a recorded death or the confirmed-deceased mark
// (displayState, below). lifeState stays for admin logic. "unknown" never writes a death and never loosens a protection.
//
// Base rule (P5-R3, P5-R4):
//   deceased  a death is recorded (hasDeath true, or a deathYear present).
//   living    no death, and either activity evidence inside the window (evidenceAt or confirmedLivingAt within evidenceMonths of
//             now) or a known birth year with now.year - birthYear <= thresholdYears.
//   unknown   no death, no evidence in the window, and either no birth year or a birth year older than the threshold.
//
// Admin marks (HFY-TSK-444, io 2026-11-28): "confirmed living" and "confirmed deceased (year unknown)" are PERMANENT (no window, unlike evidence) and exclusive
// (the store keeps one mark per person). Full precedence, first match wins:
//   1 deceased  a death is recorded: any living mark is inert (ignored), a deceased mark is redundant.
//   2 deceased  markedDeceased (true or a valid date), with yearUnknown true.
//   3 living    markedLiving (true or a valid date), whatever the age and the evidence.
//   4 living    activity evidence inside the window (24 months).
//   5 living    a known birth year within the threshold.   6 unknown  otherwise.
//
// Date handling: evidence dates are Date, epoch-ms number or ISO string; an invalid date is no evidence. A date in the FUTURE (after
// now) is ignored and counts as no evidence, because a clock-skewed or mistyped date must not keep someone "living" indefinitely.
// birthYear and deathYear are integers or numeric strings; anything else (0, negative, NaN, a non-numeric string) counts as absent.

export const LIFE_STATE = Object.freeze({ deceased: "deceased", living: "living", unknown: "unknown" });
export const DEFAULTS = Object.freeze({ thresholdYears: 85, evidenceMonths: 24 });

function toDate(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A positive integer year from an int or a string of digits, else null. */
function toYear(v) {
  if (typeof v === "number") return Number.isInteger(v) && v > 0 ? v : null;
  if (typeof v === "string" && /^\s*\d{1,4}\s*$/.test(v)) { const n = Number(v); return n > 0 ? n : null; }
  return null;
}

function posNumber(v, fallback) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** True when one date is inside the window: not in the future, and no more than `months` calendar months before `now`. */
function withinWindow(value, now, months) {
  const d = toDate(value);
  if (!d || d.getTime() > now.getTime()) return false;
  const cutoff = new Date(now.getTime());
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1); // clamp the day so 31 March minus one month is 28 February, not 3 March
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  cutoff.setUTCDate(Math.min(day, new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.getTime() >= cutoff.getTime();
}

/** Activity evidence (P5-R4): a member signed in or contributed (evidenceAt), or an admin marked "confirmed living" (confirmedLivingAt), within `months` of `now`. Future and invalid dates are ignored. */
export function evidenceActive(evidenceAt, confirmedLivingAt, now = new Date(), months = DEFAULTS.evidenceMonths) {
  const n = toDate(now) || new Date();
  const m = posNumber(months, DEFAULTS.evidenceMonths);
  return withinWindow(evidenceAt, n, m) || withinWindow(confirmedLivingAt, n, m);
}

/** A mark input: true, or a valid date (a mark is permanent, so its age and a future date do not matter). false, null, "" and an invalid date are no mark. */
function hasMark(v) {
  return v === true || (typeof v !== "boolean" && toDate(v) !== null);
}

/** The display state with the reason: { state, yearUnknown, reason }. `yearUnknown` is true only for a deceased mark with no death recorded. reason: death-recorded | marked-deceased | marked-living | evidence | age | no-birth-year. Never throws on odd input. */
export function lifeStateDetail({ hasDeath, deathYear, birthYear, evidenceAt, confirmedLivingAt, markedLiving, markedDeceased, now, thresholdYears, evidenceMonths } = {}) {
  if (hasDeath === true || toYear(deathYear) !== null) return { state: LIFE_STATE.deceased, yearUnknown: false, reason: "death-recorded" };
  if (hasMark(markedDeceased)) return { state: LIFE_STATE.deceased, yearUnknown: true, reason: "marked-deceased" };
  if (hasMark(markedLiving)) return { state: LIFE_STATE.living, yearUnknown: false, reason: "marked-living" };
  const n = toDate(now) || new Date();
  if (evidenceActive(evidenceAt, confirmedLivingAt, n, posNumber(evidenceMonths, DEFAULTS.evidenceMonths))) return { state: LIFE_STATE.living, yearUnknown: false, reason: "evidence" };
  const born = toYear(birthYear);
  if (born !== null && n.getUTCFullYear() - born <= posNumber(thresholdYears, DEFAULTS.thresholdYears)) return { state: LIFE_STATE.living, yearUnknown: false, reason: "age" };
  return { state: LIFE_STATE.unknown, yearUnknown: false, reason: born === null ? "no-birth-year" : "age" };
}

/** The display state of one person: "deceased", "living" or "unknown" (lifeStateDetail(input).state). */
export function lifeState(input = {}) {
  return lifeStateDetail(input).state;
}

/**
 * HFY-TSK-447 (io, ruling P5-R11): what a profile, a search row, a tree label, a lifeline or an On this day line may SAY about a person. A page says "living" (or an age,
 * "turns n", a birthday celebration, an open range like "1983 -") only for a confirmed-living mark, and names a death only for a recorded death or the confirmed-deceased
 * mark. "No death date entered" never implies "living", and activity evidence and age never put a word on a page: they stay admin logic in lifeState. Same precedence as
 * lifeStateDetail (a recorded death beats the deceased mark beats the living mark). Returns "deceased" | "living" | "none"; never throws on odd input.
 */
export function displayState(input = {}) {
  const { hasDeath, deathYear, markedLiving, markedDeceased } = input ?? {};
  if (hasDeath === true || toYear(deathYear) !== null) return LIFE_STATE.deceased;
  if (hasMark(markedDeceased)) return LIFE_STATE.deceased;
  if (hasMark(markedLiving)) return LIFE_STATE.living;
  return "none";
}
