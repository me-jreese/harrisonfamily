// Recovered-facts TSVs (private review folder). Header: source_kind, source_ref, person_as_written, relation_hint, event, date_text, date_precision, place, confidence, note.
// A fact is matched to the tree by person_as_written (+ a year taken from date_text) and classified. A death is NEVER written to the tree: this is display and review only.
import { parseTsv } from "./csv.mjs";
import { splitFullName, yearOf, norm } from "./names.mjs";
import { matchPerson } from "./match.mjs";
import { IntakeError } from "./errors.mjs";

export const FACT_COLUMNS = ["source_kind", "source_ref", "person_as_written", "relation_hint", "event", "date_text", "date_precision", "place", "confidence", "note"];
export const FACT_STATUSES = ["adds-death-date", "same", "conflict", "new-person", "ambiguous", "no-match", "other-event"];

export function parseFacts(text) {
  const rows = parseTsv(text);
  if (!rows.length) return [];
  const head = rows[0].map((h) => norm(h).replace(/ /g, "_"));
  const idx = {};
  for (const c of FACT_COLUMNS) { const i = head.indexOf(c); if (i < 0 && ["person_as_written", "event", "date_text"].includes(c)) throw new IntakeError("facts_header_mismatch"); idx[c] = i; }
  return rows.slice(1).filter((r) => r.some((c) => c.trim())).map((r) => {
    const o = {};
    for (const c of FACT_COLUMNS) o[c] = idx[c] >= 0 ? String(r[idx[c]] ?? "").trim() : "";
    return o;
  });
}

/** Classifies one fact row. Returns { status, candidates:[person], treeValue }. */
export function classifyFact(tree, f) {
  const w = splitFullName(f.person_as_written);
  const ev = norm(f.event);
  const isBirth = /\b(birth|born|baptism|christening)\b/.test(ev) && !/death/.test(ev);
  const isDeath = /death|died|burial|buried/.test(ev);
  const year = yearOf(f.date_text);
  const surnames = [w.surname, ...w.alt].filter(Boolean);
  if (!w.given.length || !surnames.length) return { status: "no-match", candidates: [], treeValue: "" };
  let best = { confidence: "none", candidates: [] };
  for (const s of surnames) {
    const m = matchPerson(tree, { given: w.given.join(" "), surname: s, birthYear: isBirth ? year : null });
    if (m.confidence !== "none" && (best.confidence === "none" || m.candidates.length < best.candidates.length)) best = m;
  }
  if (best.confidence === "none") return { status: year != null ? "new-person" : "no-match", candidates: [], treeValue: "" };
  if (best.confidence === "ambiguous") return { status: "ambiguous", candidates: best.candidates, treeValue: "" };
  const p = best.candidates[0];
  if (isDeath && year != null) {
    if (p.deathYear == null) return { status: "adds-death-date", candidates: [p], treeValue: "" };
    return { status: p.deathYear === year ? "same" : "conflict", candidates: [p], treeValue: String(p.deathYear) };
  }
  if (isBirth && year != null) {
    if (p.birthYear == null) return { status: "other-event", candidates: [p], treeValue: "" };
    return { status: p.birthYear === year ? "same" : "conflict", candidates: [p], treeValue: String(p.birthYear) };
  }
  return { status: "other-event", candidates: [p], treeValue: "" };
}
