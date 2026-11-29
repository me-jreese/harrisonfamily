// Matching of a respondent (or a recovered fact) to a tree person, and the diff of a matched respondent against the tree. Outputs are labels, ids and
// small structures; the "value" fields carry strings only into the out/ files for io, never into a response or a log.
import { tokens, givenScore, surnameKeys, yearOf, norm, tokenEq } from "./names.mjs";
import { parseName, resolveParse } from "./namelayer.mjs";
import { CHILD_SLOTS, MARRIAGE_SLOTS } from "./columns.mjs";

const TIER = { full: { eq: 4, near: 3, unk: 3, diff: 2 }, first: { eq: 3, near: 2, unk: 2, diff: 1 } };
const yearRel = (a, b) => (a == null || b == null ? "unk" : a === b ? "eq" : Math.abs(a - b) <= 1 ? "near" : "diff");

/** Candidates for given tokens + surname (+ birth year): returns { confidence: exact|probable|ambiguous|none, candidates: [person] }. */
export function matchPerson(tree, { given, surname, birthYear }) {
  const gT = tokens(given);
  const pool = new Map();
  for (const k of surnameKeys(surname)) for (const p of tree.bySurname.get(k) || []) pool.set(p.id, p);
  const scored = [];
  for (const p of pool.values()) {
    const gs = givenScore(gT, p.gTokens);
    if (gs === "none") continue;
    const t = TIER[gs][yearRel(birthYear ?? null, p.birthYear)];
    if (t >= 2) scored.push({ p, t });
  }
  if (!scored.length) return { confidence: "none", candidates: [] };
  const top = Math.max(...scored.map((s) => s.t));
  const best = scored.filter((s) => s.t === top).map((s) => s.p).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (best.length === 1 && top >= 3) return { confidence: top === 4 ? "exact" : "probable", candidates: best };
  return { confidence: "ambiguous", candidates: best };
}

/** The previous classifier over {given, surnames[], birthYear}, kept for the old-vs-new comparison. */
export function legacyMatch(tree, { given, surnames, birthYear }) {
  let best = { confidence: "none", candidates: [] };
  for (const s of surnames) {
    const m = matchPerson(tree, { given, surname: s, birthYear });
    if (m.confidence !== "none" && (best.confidence === "none" || m.candidates.length < best.candidates.length)) best = m;
  }
  return best;
}

const fullName = (p) => `${p.given} ${p.surname}`.trim();
const yearStr = (y) => (y == null ? "" : String(y));

/** One diff item. status: same | new | conflict. */
const item = (kind, formValue, treeValue, status) => ({ kind, formValue, treeValue, status });

/** A written name against a pool of tree people (the relatives of the matched person `seed`): the best hit, or null. A given-only name leans on the relation. */
function among(tree, written, pool, { kind, seed, hint = [] }) {
  const parsed = parseName(written);
  if (parsed.kind !== "ok" || !parsed.parse || !pool.length) return null;
  const rel = parsed.parse.givenOnly ? [{ person: seed, kind }] : [];
  const r = resolveParse(tree, parsed.parse, { level: 4, hintSurnames: hint, rel }, pool);
  return r.candidates.length ? r.candidates[0].p : null;
}

function relativeItems(tree, kind, writtenName, writtenYear, candidates, seed) {
  const out = [];
  const w = String(writtenName ?? "").trim();
  const y = yearOf(writtenYear);
  if (!w && y == null) return out;
  const hit = w ? among(tree, w, candidates, { kind: "parent", seed }) : null;
  if (w) out.push(hit ? item(`${kind}_name`, w, fullName(hit), "same") : item(`${kind}_name`, w, candidates.map(fullName).join("; "), candidates.length ? "conflict" : "new"));
  if (y != null) {
    const ref = hit || (!w && candidates.length === 1 ? candidates[0] : null);
    if (ref) out.push(item(`${kind}_year`, String(y), yearStr(ref.birthYear), ref.birthYear == null ? "new" : ref.birthYear === y ? "same" : "conflict"));
    else if (!w) out.push(item(`${kind}_year`, String(y), "", candidates.length ? "conflict" : "new"));
  }
  return out;
}

/** The diff of a form record (mapRow output) against the tree person `p`. Statuses: same | new | conflict | adds-birth-year. */
export function diffRespondent(rec, p, tree) {
  const items = [];
  const by = yearOf(rec.birthYear);
  if (by != null) items.push(item("birth_year", String(by), yearStr(p.birthYear), p.birthYear == null ? "new" : p.birthYear === by ? "same" : "conflict"));
  const father = p.parents.filter((x) => x.sex === "m"), mother = p.parents.filter((x) => x.sex === "f");
  const unk = p.parents.filter((x) => x.sex !== "m" && x.sex !== "f");
  items.push(...relativeItems(tree, "father", rec.fatherName, rec.fatherYear, father.length ? father : unk, p));
  items.push(...relativeItems(tree, "mother", rec.motherMaiden, rec.motherYear, mother.length ? mother : unk, p));
  for (const n of MARRIAGE_SLOTS) {
    const w = rec[`marriage${n}Spouse`];
    if (!w) continue;
    const hit = among(tree, w, p.partners, { kind: "spouse", seed: p });
    items.push(hit ? item("spouse", w, fullName(hit), "same") : item("spouse", w, p.partners.map(fullName).join("; "), "new"));
  }
  const inherit = [p.surname, ...p.partners.map((s) => s.surname)].filter(Boolean);
  for (const n of CHILD_SLOTS) {
    const g = rec[`child${n}Given`];
    if (!g) continue;
    const sn = rec[`child${n}Surname`];
    const y = yearOf(rec[`child${n}Year`]);
    const written = sn ? `${g} ${sn}` : g;
    const shown = `${written}${y != null ? ` (${y})` : ""}`;
    const parsed = parseName(written);
    const r = parsed.kind === "ok" && parsed.parse && p.children.length
      ? resolveParse(tree, parsed.parse, { level: 4, birthYear: y, hintSurnames: sn ? [sn.toLowerCase()] : inherit.map((x) => x.toLowerCase()), rel: [{ person: p, kind: "child" }] }, p.children) : { candidates: [] };
    const hit = r.candidates[0]?.p;
    if (!hit) { items.push(item("child", shown, "", "new")); continue; }
    const st = y == null || hit.birthYear === y ? "same" : hit.birthYear == null ? "adds-birth-year" : "conflict";
    items.push(item("child", shown, `${fullName(hit)}${hit.birthYear != null ? ` (${hit.birthYear})` : ""}`, st));
  }
  return items;
}

export { norm, tokenEq };
