// Recovered-facts TSVs (private review folder). Header: source_kind, source_ref, person_as_written, relation_hint, event, date_text, date_precision, place, confidence, note.
// A fact is matched to the tree by person_as_written (+ a year taken from date_text) and classified. A death is NEVER written to the tree: this is display and review only.
import { parseTsv } from "./csv.mjs";
import { splitFullName, yearOf, norm } from "./names.mjs";
import { IntakeError } from "./errors.mjs";
import { parseDate, pickYear, isWeak, hasYearEvidence } from "./dates.mjs";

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

const BOUND = (d, py) => (d.precision === "before" ? py <= d.year : py >= d.year);

/** The status of a fact against the chosen tree person `p`, from the parsed date. A death is never written: this is review only. */
function statusFor(p, ev, date, hasYear) {
  const py = ev === "death" ? p.deathYear : ev === "birth" ? p.birthYear : null;
  const usable = (ev === "death" || ev === "birth") && hasYear && !(date.derived && ev === "death");
  if (!usable) return { status: "other-event", treeValue: "" };
  const y = pickYear(date, py);
  if (date.precision === "before" || date.precision === "after") return py == null ? { status: "other-event", treeValue: "" } : { status: BOUND({ ...date, year: y }, py) ? "same" : "conflict", treeValue: String(py) };
  if (py == null) return { status: ev === "death" ? "adds-death-date" : "other-event", treeValue: "" };
  const weak = isWeak(date), tol = date.derived ? 2 : 1;
  if (y === py) return { status: "same", treeValue: String(py) };
  // exactly one year apart on a firm date is date:near, treated as same (a burial in the next January, a stone cut a year off); two to fifteen stays a conflict
  if (!weak && Math.abs(y - py) === 1) return { status: "same", treeValue: String(py), near: true };
  return { status: weak ? (Math.abs(y - py) <= tol ? "same" : "other-event") : "conflict", treeValue: String(py) };
}

/** The parsed date and the event class (birth, death, other) of a fact row: the same parse classifyFact uses, so a row key can carry the date before classification. */
export function parseFactDate(f) {
  const ev = norm(f.event);
  const isBirth = /\b(birth|born|baptism|christening)\b/.test(ev) && !/death/.test(ev);
  const isDeath = /death|died|burial|buried/.test(ev);
  const event = isBirth ? "birth" : isDeath ? "death" : "other";
  return { event, burial: isDeath && /burial|buried/.test(ev) && !/death|died/.test(ev), date: parseDate(f.date_text, { person: f.person_as_written, noteYear: yearOf(f.note), event }) };
}

/** Classifies one fact row through the name layer. `resolve` is the resolver's function, `ctx` the source group's relation context ({rel, key}) or null.
 *  opts: { noDate: skip the date evidence, override: { id } | { none: true } sets the person (a resolution from io) }.
 *  Returns { status, candidates:[person], cands, treeValue, why, cls, date, ev }. A person matched by id never becomes new-person; a bare year, a placeholder or a lone token is no-match. */
export function classifyFact(tree, f, resolve, ctx = null, legacy = true, opts = {}) {
  const { event, date, burial } = parseFactDate(f);
  const isBirth = event === "birth";
  const hasYear = date.year != null || !!date.alts;
  const anyYear = date.year ?? date.alts?.[1] ?? date.aliveYear ?? date.censusYear ?? yearOf(f.date_text);
  const w = splitFullName(f.person_as_written);
  const dateEv = opts.noDate ? null : { event, date, burial };
  const common = { date, ev: event, burial, hasYearEvidence: hasYearEvidence(date) };
  if (opts.override) {
    const o = opts.override;
    if (o.none || !tree.people.get(o.id)) return { ...common, why: "resolution", cls: "resolved", key: "resolution", status: "new-person", candidates: [], cands: [], treeValue: "" };
    const p = tree.people.get(o.id);
    const st = statusFor(p, event, date, hasYear);
    return { ...common, why: st.near ? "resolution+date:near" : "resolution", cls: "resolved", key: "resolution", ...st, candidates: [p], cands: [{ p, why: ["resolution"] }] };
  }
  const r = resolve(f.person_as_written, {
    ctx: ctx && ctx.rel.length ? ctx : null, dateEv, quiet: !!opts.noDate,
    legacy: legacy && w.given.length ? { given: w.given.join(" "), surnames: [w.surname, ...w.alt].filter(Boolean), birthYear: isBirth && hasYear && !date.derived ? date.year ?? date.alts?.[1] : null } : null,
  });
  const base = { ...common, why: r.why, cls: r.cls, key: r.key, cands: r.candidates };
  if (r.nonName) return { ...base, status: "no-match", candidates: [], treeValue: "" };
  if (r.cls === "none") return { ...base, status: anyYear != null && r.kind === "ok" ? "new-person" : "no-match", candidates: [], treeValue: "" };
  if (r.cls === "ambiguous") return { ...base, status: "ambiguous", candidates: r.candidates.map((c) => c.p), treeValue: "" };
  const p = r.candidates[0].p;
  const st = statusFor(p, event, date, hasYear);
  return { ...base, ...st, ...(st.near && !String(base.why).includes("date:near") ? { why: [base.why, "date:near"].filter(Boolean).join("+") } : {}), candidates: [p] };
}

/** True when a date text names a day (not only a year). */
export const hasDay = (t) => /\b\d{1,2}\b/.test(String(t ?? "").replace(/\b(1[0-9]{3}|20[0-9]{2})\b/g, " ")) || /\b(1[0-9]{3}|20[0-9]{2})-\d{1,2}-\d{1,2}\b/.test(String(t ?? ""));
