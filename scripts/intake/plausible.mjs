// Same-name disambiguation (HFY-TSK-458, io's ruling 2026-11-28): first and last names were reused across generations without suffixes or middle names, so a candidate is told apart
// by its years (lifespan), its generation in the family and the age gaps of the stated relation. Pure functions over tree people and labels; nothing here carries a value.
import { isWeak } from "./dates.mjs";

export const LIFE_WINDOW = 110; // the life window used when only one of birth and death is known
export const PARENT_AGE = { min: 14, max: 60 };
export const SPOUSE_AGE_MAX = 25;
const GEN_DELTA = { child: 1, parent: -1, spouse: 0, sibling: 0 };

/** "impossible" | "plausible" | null (no year to judge by) for the row's event against a candidate's known birth and death years.
 *  ev: { event: birth|death|other, burial?, date }. A birth row's own year against the recorded birth, and a death row's against the recorded death, are the date evidence's business
 *  (a labelled conflict); here a birth row is judged only against the death, and a death row (a burial excepted) only against the birth. A burial may follow the death by one year.
 *  A weak date (about, before, after, derived) gets two years of room; a "before" or "after" date is a one-sided bound. */
export function lifeCheck(p, ev) {
  const d = ev?.date, b = p.birthYear, dy = p.deathYear;
  if (!d || (b == null && dy == null)) return null;
  const isBirth = ev.event === "birth", isDeath = ev.event === "death" && !ev.burial;
  const room = isWeak(d) ? 2 : 0;
  const impossible = (lo, hi, tolB, tolD) => {
    if (!isBirth && b != null && hi < b - tolB - room) return true; // before the birth
    if (!isDeath && dy != null && lo > dy + tolD + room) return true; // more than a year after the death
    if (!isBirth && b != null && dy == null && lo > b + LIFE_WINDOW + tolD + room) return true; // past a life window from the birth
    if (!isDeath && dy != null && b == null && hi < dy - LIFE_WINDOW - tolB - room) return true; // before a life window ending at the death
    return false;
  };
  let judged = false, bad = false;
  const years = d.alts || (d.year != null ? [d.year] : []);
  if (years.length) {
    judged = true;
    bad = years.every((y) => impossible(d.precision === "before" ? -Infinity : y, d.precision === "after" ? Infinity : y, 0, 1));
  }
  if (d.aliveYear != null) { judged = true; if (impossible(d.aliveYear, d.aliveYear, 1, 0)) bad = true; }
  return !judged ? null : bad ? "impossible" : "plausible";
}

/** "implausible" | null for a stated relation of the candidate to a relative: the parent is 14 to 60 years older than the child, spouses are within 25 years.
 *  claims: [{ person, kind }] with kind child (the candidate is the child of `person`), parent (the candidate is the parent of `person`) or spouse. */
export function ageCheck(p, claims) {
  for (const c of claims) {
    const q = c.person, a = p.birthYear, b = q?.birthYear;
    if (!q || q === p || a == null || b == null) continue;
    if (c.kind === "child" && (a - b < PARENT_AGE.min || a - b > PARENT_AGE.max)) return "implausible";
    if (c.kind === "parent" && (b - a < PARENT_AGE.min || b - a > PARENT_AGE.max)) return "implausible";
    if (c.kind === "spouse" && Math.abs(a - b) > SPOUSE_AGE_MAX) return "implausible";
  }
  return null;
}

/** "match" | "neutral" | "conflict" | null for the candidate's generation against the row's context: the stated relatives (claims: child of X is generation(X)+1, parent of X is -1,
 *  spouse and sibling the same) or, with no stated relation, the range of generations of the other people matched in the same source group (seeds). Generations compare only inside one
 *  component. A difference of 0 against a single expected generation is a match, 1 is neutral, 2 or more is a conflict; inside a wider range is neutral. */
export function genCheck(p, claims, seeds) {
  const ok = (q) => q && q !== p && q.generation != null && p.generation != null && q.component != null && q.component === p.component;
  let lo = null, hi = null;
  const see = (g) => { lo = lo == null ? g : Math.min(lo, g); hi = hi == null ? g : Math.max(hi, g); };
  if (claims.length) { for (const c of claims) if (ok(c.person) && c.kind in GEN_DELTA) see(c.person.generation + GEN_DELTA[c.kind]); }
  else for (const s of seeds) if (ok(s.person)) see(s.person.generation);
  if (lo == null) return null;
  const g = p.generation, dist = g < lo ? lo - g : g > hi ? g - hi : 0;
  return dist >= 2 ? "conflict" : dist === 0 && lo === hi ? "match" : "neutral";
}

/** The name of a tree person as the matcher sees it: given tokens and surname keys. Two people with the same key are "same-name". */
export const nameKey = (p) => `${p.gTokens.join(" ")}|${[...p.sKeys].sort().join(" ")}`;

const YEAR_LABELS = /^(birth:|death:|date:|life:)/;
const sum = (why, re, W) => why.filter((w) => re.test(w)).reduce((a, w) => a + (W[w] ?? 0), 0);
/** Why the top candidate beat one same-name rival: "years" | "relation" | "generation", from the rule that ruled it out or the evidence that outscored it. */
export function rivalReason(top, rival, W) {
  if (rival.dropped) return "years"; // a recorded year more than 15 years from the row's own year
  if (rival.ruled) return rival.ruled === "life" ? "years" : rival.ruled === "age" ? "relation" : "generation";
  const dy = sum(top.why, YEAR_LABELS, W) - sum(rival.why, YEAR_LABELS, W), dr = sum(top.why, /^relation:/, W) - sum(rival.why, /^relation:/, W), dg = sum(top.why, /^gen:/, W) - sum(rival.why, /^gen:/, W);
  const best = Math.max(dy, dr, dg);
  return best === dy ? "years" : best === dr ? "relation" : "generation";
}
