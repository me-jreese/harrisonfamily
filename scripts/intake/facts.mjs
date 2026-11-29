// Recovered-facts TSVs (private review folder). Header: source_kind, source_ref, person_as_written, relation_hint, event, date_text, date_precision, place, confidence, note.
// A fact is matched to the tree by person_as_written (+ a year taken from date_text) and classified. A death is NEVER written to the tree: this is display and review only.
import { parseTsv } from "./csv.mjs";
import { splitFullName, yearOf, norm } from "./names.mjs";
import { IntakeError } from "./errors.mjs";

export const FACT_COLUMNS = ["source_kind", "source_ref", "person_as_written", "relation_hint", "event", "date_text", "date_precision", "place", "confidence", "note"];
export const FACT_STATUSES = ["adds-death-date", "same", "conflict", "new-person", "ambiguous", "no-match", "other-event", "conflict-source"];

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

/** Classifies one fact row through the name layer. `resolve` is the resolver's function, `ctx` the source group's relation context ({rel, key}) or null.
 *  Returns { status, candidates:[person], treeValue, why, cls }. A person matched by id never becomes new-person; a bare year, a placeholder or a lone token is no-match. */
export function classifyFact(tree, f, resolve, ctx = null, legacy = true) {
  const ev = norm(f.event);
  const isBirth = /\b(birth|born|baptism|christening)\b/.test(ev) && !/death/.test(ev);
  const isDeath = /death|died|burial|buried/.test(ev);
  const year = yearOf(f.date_text);
  const w = splitFullName(f.person_as_written);
  const r = resolve(f.person_as_written, {
    birthYear: isBirth ? year : null, deathYear: isDeath ? year : null, ctx: ctx && ctx.rel.length ? ctx : null,
    legacy: legacy && w.given.length ? { given: w.given.join(" "), surnames: [w.surname, ...w.alt].filter(Boolean), birthYear: isBirth ? year : null } : null,
  });
  const base = { why: r.why, cls: r.cls, key: r.key };
  if (r.nonName) return { ...base, status: "no-match", candidates: [], treeValue: "" };
  if (r.cls === "none") return { ...base, status: year != null && r.kind === "ok" ? "new-person" : "no-match", candidates: [], treeValue: "" };
  if (r.cls === "ambiguous") return { ...base, status: "ambiguous", candidates: r.candidates.map((c) => c.p), treeValue: "" };
  const p = r.candidates[0].p;
  if (isDeath && year != null) {
    if (p.deathYear == null) return { ...base, status: "adds-death-date", candidates: [p], treeValue: "" };
    return { ...base, status: p.deathYear === year ? "same" : "conflict", candidates: [p], treeValue: String(p.deathYear) };
  }
  if (isBirth && year != null) {
    if (p.birthYear == null) return { ...base, status: "other-event", candidates: [p], treeValue: "" };
    return { ...base, status: p.birthYear === year ? "same" : "conflict", candidates: [p], treeValue: String(p.birthYear) };
  }
  return { ...base, status: "other-event", candidates: [p], treeValue: "" };
}

/** True when a date text names a day (not only a year). */
export const hasDay = (t) => /\b\d{1,2}\b/.test(String(t ?? "").replace(/\b(1[0-9]{3}|20[0-9]{2})\b/g, " ")) || /\b(1[0-9]{3}|20[0-9]{2})-\d{1,2}-\d{1,2}\b/.test(String(t ?? ""));
