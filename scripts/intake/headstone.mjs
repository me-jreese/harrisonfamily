// Headstone precedence (HFY-TSK-452, io ruling 2026-11-28): a headstone scrape supersedes the other records of a person it probably matches.
// Pure over the classified rows. It only labels review decisions (accept / reject) and never changes the tree or a fact. Counts and labels, never a value.
import { norm } from "./names.mjs";
import { isWeak } from "./dates.mjs";

const MATCHED = new Set(["exact", "probable", "resolved"]);
const NOT_A_PERSON = new Set(["ambiguous", "new-person", "no-match"]);

const isCemetery = (f) => norm(f.source_kind) === "cemetery";
const unreadable = (f) => /unreadable|illegible/.test(`${norm(f.date_precision)} ${norm(f.date_text)}`);
/** The event type a row belongs to: birth and death as classified, marriage, else the normalized event text. */
const eventType = (c, f) => (c.ev !== "other" ? c.ev : /marri|wed/.test(norm(f.event)) ? "marriage" : norm(f.event) || "other");
/** A stone's usable year: a single firm year (not approximate, derived, a bound, or a 2-digit-year alternative) on a readable stone. */
const stoneYear = (c, f) => {
  const d = c.date;
  return !unreadable(f) && d.year != null && !d.alts && !isWeak(d) ? d.year : null;
};
/** True when a source's parsed date says a different year from `cy`. A weak or derived date has a tolerance, as the tree comparison does. */
function disagrees(d, cy) {
  if (d.alts) return !d.alts.some((y) => y === cy);
  if (d.year == null) return false;
  if (d.precision === "before") return cy > d.year;
  if (d.precision === "after") return cy < d.year;
  const diff = Math.abs(d.year - cy);
  return d.derived ? diff > 2 : isWeak(d) ? diff > 1 : diff !== 0;
}

/** rows: [{ f }], results: classified rows (same order), tree. Returns { decisions: [{ status, why:[] } | null], supersedes, superseded, supersedesTree }.
 *  Only rows matched exact, probable or resolved to one person take part; an ambiguous, new or unmatched row never triggers or is rejected. */
export function headstoneDecisions(tree, rows, results) {
  const decisions = rows.map(() => null);
  const out = { decisions, supersedes: 0, superseded: 0, supersedesTree: 0 };
  const groups = new Map();
  rows.forEach((x, j) => {
    const c = results[j];
    if (!MATCHED.has(c.cls) || NOT_A_PERSON.has(c.status) || c.candidates.length !== 1) return;
    const k = `${c.candidates[0].id}|${eventType(c, x.f)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  });
  for (const [k, js] of groups) {
    const stones = js.filter((j) => isCemetery(rows[j].f) && stoneYear(results[j], rows[j].f) != null);
    if (!stones.length) continue;
    const years = new Set(stones.map((j) => stoneYear(results[j], rows[j].f)));
    if (years.size > 1) continue; // stones that disagree with each other do not supersede anything
    const cy = [...years][0];
    const others = js.filter((j) => !isCemetery(rows[j].f) && disagrees(results[j].date, cy));
    const p = tree.people.get(k.split("|")[0]), type = k.slice(k.indexOf("|") + 1);
    const py = type === "birth" ? p?.birthYear : type === "death" ? p?.deathYear : null;
    const treeDiffers = py != null && py !== cy;
    if (!others.length && !treeDiffers) continue;
    for (const j of stones) {
      decisions[j] = { status: "accept", why: [...(others.length ? ["headstone:supersedes"] : []), ...(treeDiffers ? ["headstone:supersedes-tree"] : [])] };
      if (others.length) out.supersedes++;
      if (treeDiffers) out.supersedesTree++;
    }
    for (const j of others) { decisions[j] = { status: "reject", why: ["headstone:superseded"] }; out.superseded++; }
  }
  return out;
}
