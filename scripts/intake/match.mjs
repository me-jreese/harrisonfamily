// Matching of a respondent (or a recovered fact) to a tree person, and the diff of a matched respondent against the tree. Outputs are labels, ids and
// small structures; the "value" fields carry strings only into the out/ files for io, never into a response or a log.
import { tokens, givenScore, surnameKeys, nameCompatible, yearOf, norm, tokenEq, splitFullName, surnameEq } from "./names.mjs";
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

const fullName = (p) => `${p.given} ${p.surname}`.trim();
const yearStr = (y) => (y == null ? "" : String(y));

/** One diff item. status: same | new | conflict. */
const item = (kind, formValue, treeValue, status) => ({ kind, formValue, treeValue, status });

function relativeItems(kind, writtenName, writtenYear, candidates) {
  const out = [];
  const w = String(writtenName ?? "").trim();
  const y = yearOf(writtenYear);
  if (!w && y == null) return out;
  const hit = w ? candidates.find((c) => nameCompatible(w, c.given, c.surname)) : null;
  if (w) out.push(hit ? item(`${kind}_name`, w, fullName(hit), "same") : item(`${kind}_name`, w, candidates.map(fullName).join("; "), candidates.length ? "conflict" : "new"));
  if (y != null) {
    const ref = hit || (!w && candidates.length === 1 ? candidates[0] : null);
    if (ref) out.push(item(`${kind}_year`, String(y), yearStr(ref.birthYear), ref.birthYear == null ? "new" : ref.birthYear === y ? "same" : "conflict"));
    else if (!w) out.push(item(`${kind}_year`, String(y), "", candidates.length ? "conflict" : "new"));
  }
  return out;
}

/** The diff of a form record (mapRow output) against the tree person `p`. */
export function diffRespondent(rec, p) {
  const items = [];
  const by = yearOf(rec.birthYear);
  if (by != null) items.push(item("birth_year", String(by), yearStr(p.birthYear), p.birthYear == null ? "new" : p.birthYear === by ? "same" : "conflict"));
  const father = p.parents.filter((x) => x.sex === "m"), mother = p.parents.filter((x) => x.sex === "f");
  const unk = p.parents.filter((x) => x.sex !== "m" && x.sex !== "f");
  items.push(...relativeItems("father", rec.fatherName, rec.fatherYear, father.length ? father : unk));
  items.push(...relativeItems("mother", rec.motherMaiden, rec.motherYear, mother.length ? mother : unk));
  for (const n of MARRIAGE_SLOTS) {
    const w = rec[`marriage${n}Spouse`];
    if (!w) continue;
    const hit = p.partners.find((s) => nameCompatible(w, s.given, s.surname) || (splitFullName(w).alt.some((a) => surnameEq(a, s.surname)) && nameCompatible(w.replace(/\([^)]*\)/g, " "), s.given, s.surname)));
    items.push(hit ? item("spouse", w, fullName(hit), "same") : item("spouse", w, p.partners.map(fullName).join("; "), "new"));
  }
  for (const n of CHILD_SLOTS) {
    const g = rec[`child${n}Given`];
    if (!g) continue;
    const sn = rec[`child${n}Surname`];
    const y = yearOf(rec[`child${n}Year`]);
    const written = sn ? `${g} ${sn}` : g;
    const hit = p.children.find((c) => givenScore(tokens(g), c.gTokens) !== "none" && (!sn || surnameEq(sn, c.surname)));
    if (!hit) { items.push(item("child", `${written}${y != null ? ` (${y})` : ""}`, "", "new")); continue; }
    const st = y == null || hit.birthYear == null || hit.birthYear === y ? "same" : "conflict";
    items.push(item("child", `${written}${y != null ? ` (${y})` : ""}`, `${fullName(hit)}${hit.birthYear != null ? ` (${hit.birthYear})` : ""}`, st));
  }
  return items;
}

export { norm, tokenEq };
