// The words of the life-state display (HFY-TSK-427, HFY-ISS-031; rulings P5-R2, P5-R3). Pure and import-free, so the <family-navigator> bundle (which
// reaches yearsLabel in tree-data.js) takes no module from outside src/lib. The rule and the question the pages ask are in life-state-copy.js.
// 11ty/js/person-page.js carries the same strings; tests/client/person-page-life-state.test.mjs pins them equal.

// HFY-TSK-447 (io, ruling P5-R11): a profile never says "living" or names a death unless the database holds it. The words that survive are below; the old
// "status unknown", "birth year unknown" and "help fill in" lines are gone.

export const FLAG = "lifeStateV1";
/** The one word for a person with an admin "confirmed living" mark. Nobody else is ever called living. */
export const LIVING_COPY = "living";
/**
 * HFY-TSK-445 (io, 2026-11-28): the one phrase that may name a death without a recorded death date, and only for a person an admin marked "confirmed
 * deceased" (a permanent mark, exclusive with "confirmed living"). Everyone else without a recorded death reads no death word at all.
 */
export const DECEASED_UNKNOWN_COPY = "died, year unknown";
/** The admin tick boxes (edit years, lifeStateV1): admin-only form controls, not a claim about any one person. */
export const MARK_LIVING_COPY = "confirmed living";
export const MARK_DECEASED_COPY = "confirmed deceased, year unknown";

const yearOf = (v) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : typeof v === "string" && /^\d{1,4}$/.test(v.trim()) ? Number(v) : null);

/**
 * The one line of recorded years (explicit facts only). `deathYear` makes a range ("1920 to 1990", "died 1990"); with no death year the line is "born 1920"
 * (never an open range, never an age); `markedDeceased` (the confirmed-deceased mark, no death year) adds the death copy; `markedLiving` (the confirmed-living
 * mark) adds the word "living". `about` is "about " before an approximate birth year; `extra` (a place) goes between. "" when nothing is recorded.
 */
export function yearsLine({ birthYear, deathYear, about = false, markedLiving = false, markedDeceased = false, extra = [], range = "to" } = {}) {
  const b = yearOf(birthYear);
  const d = yearOf(deathYear);
  const bs = b === null ? null : `${about ? "about " : ""}${b}`;
  let years = null;
  if (bs && d !== null) years = `${bs} ${range} ${d}`;
  else if (d !== null) years = `died ${d}`;
  else if (bs) years = `born ${bs}`;
  const parts = [years, ...extra];
  if (d === null && markedDeceased) parts.push(DECEASED_UNKNOWN_COPY);
  else if (d === null && markedLiving) parts.push(LIVING_COPY);
  return parts.filter(Boolean).join(" \u00b7 ");
}

/** "born 1920 · died, year unknown" for a person with the confirmed-deceased mark and no death date; `extra` (a place) goes between. */
export function deceasedUnknownLine(birthYear, { about = false, extra = [] } = {}) {
  return yearsLine({ birthYear, about, extra, markedDeceased: true });
}
