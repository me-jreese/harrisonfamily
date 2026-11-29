// Matching of a respondent (or a recovered fact) to a tree person, and the diff of a matched respondent against the tree. Outputs are labels, ids and
// small structures; the "value" fields carry strings only into the out/ files for io, never into a response or a log.
import { tokens, givenScore, surnameKeys, yearOf, norm, tokenEq } from "./names.mjs";
import { parseName, resolveParse, givenKind, surnameKind } from "./namelayer.mjs";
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
const item = (kind, formValue, treeValue, status, why = "") => ({ kind, formValue, treeValue, status, why });
const isNoName = (R, raw) => (R ? R.nonName(raw) : parseName(raw).kind !== "ok");

/** A written name against a pool of tree people (the relatives of the matched person `seed`): the best hit, or null. A given-only name leans on the relation. */
function among(tree, written, pool, { kind, seed, hint = [] }) {
  const parsed = parseName(written);
  if (parsed.kind !== "ok" || !parsed.parse || !pool.length) return null;
  const rel = parsed.parse.givenOnly ? [{ person: seed, kind }] : [];
  const r = resolveParse(tree, parsed.parse, { level: 4, hintSurnames: hint, rel }, pool);
  return r.candidates.length ? r.candidates[0].p : null;
}

function relativeItems(tree, kind, writtenName, writtenYear, candidates, seed, R) {
  const out = [];
  let w = String(writtenName ?? "").trim();
  if (w && isNoName(R, w)) w = ""; // a placeholder ("none", "n/a") is no name and produces no row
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


/** One form spouse string, on its own against the whole tree: given name + (the respondent's surname, a married name, OR the tree spouse's own surname) + a spouse link to the respondent.
 *  same (a partner of the respondent; why `alias:married-name` when only the respondent's surname was written), conflict (a genuinely different spouse is recorded in this marriage slot),
 *  new (the tree holds no such spouse). The respondent's existing tree spouse is never assumed to be the written one. */
function spouseItem(tree, written, p, slot) {
  const parsed = parseName(written);
  const shown = fullName;
  if (parsed.kind !== "ok" || !parsed.parse) return item("spouse", written, p.partners.map(shown).join("; "), "new");
  const parse = parsed.parse;
  const own = new Set(p.sKeys);
  const written_ = [...parse.surn, ...parse.flex].flat().concat(parse.alias);
  let best = null;
  for (const q of p.partners) {
    const gk = givenKind(parse.first[0] || [], parse.nick, q, 4);
    if (!gk) continue;
    let sk = null;
    for (const t of written_) { const k = surnameKind(t, q, 4); if (k && (!sk || k === "exact")) sk = k; }
    const married = !sk && written_.some((t) => own.has(t));
    const noSurname = written_.length === 0;
    if (!sk && !married && !noSurname) continue;
    const rank = (gk === "exact" ? 4 : gk === "nickname" ? 3 : gk === "initial" ? 2 : 1) * 10 + (sk === "exact" ? 3 : sk ? 2 : married ? 1 : 0);
    if (!best || rank > best.rank) best = { q, rank, married };
  }
  if (best) return item("spouse", written, shown(best.q), "same", best.married ? "alias:married-name" : "");
  // not one of this respondent's partners: the same string against the whole tree, to say whether the spouse is in the tree at all
  const wide = resolveParse(tree, parse, { level: 4 });
  const recorded = p.partners[slot];
  if (recorded) return item("spouse", written, shown(recorded), "conflict", wide.candidates.length ? "spouse:in-tree-unlinked" : "");
  return item("spouse", written, "", "new", wide.candidates.length ? "spouse:in-tree-unlinked" : "");
}

/** The diff of a form record (mapRow output) against the tree person `p`. Statuses: same | new | conflict | adds-birth-year. */
export function diffRespondent(rec, p, tree, R = null) {
  const items = [];
  const by = yearOf(rec.birthYear);
  if (by != null) items.push(item("birth_year", String(by), yearStr(p.birthYear), p.birthYear == null ? "new" : p.birthYear === by ? "same" : "conflict"));
  const father = p.parents.filter((x) => x.sex === "m"), mother = p.parents.filter((x) => x.sex === "f");
  const unk = p.parents.filter((x) => x.sex !== "m" && x.sex !== "f");
  items.push(...relativeItems(tree, "father", rec.fatherName, rec.fatherYear, father.length ? father : unk, p, R));
  items.push(...relativeItems(tree, "mother", rec.motherMaiden, rec.motherYear, mother.length ? mother : unk, p, R));
  MARRIAGE_SLOTS.forEach((n, slot) => {
    const w = String(rec[`marriage${n}Spouse`] ?? "").trim();
    if (!w || isNoName(R, w)) return;
    items.push(spouseItem(tree, w, p, slot));
  });
  const inherit = [p.surname, ...p.partners.map((s) => s.surname)].filter(Boolean);
  for (const n of CHILD_SLOTS) {
    const g = String(rec[`child${n}Given`] ?? "").trim();
    if (!g || isNoName(R, g)) continue;
    let sn = String(rec[`child${n}Surname`] ?? "").trim();
    if (sn && isNoName(R, sn)) sn = "";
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
