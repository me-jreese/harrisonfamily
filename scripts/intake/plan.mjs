// The apply plan (HFY-TSK-454, HFY-PLN-005): classifies the ACCEPTED rows of out/review.csv into what a later submit step would do. It writes nothing to the tree,
// the app table or the allowlist: the only output is out/apply-plan.csv in the intake bucket, and every row of it is "planned", never "submitted".
// Pure functions over parsed rows. RESPONSE AND LOGS: counts, ids and fixed labels only. A value (name, date text, email) goes only into the plan rows, which are written to out/.
import { parseFactDate } from "./facts.mjs";
import { norm } from "./names.mjs";
import { ID_RE } from "./namelayer.mjs";

export const CLASSES = ["noop", "proposal-event", "proposal-correction", "new-relative", "new-person-gramps", "manual-gramps", "allowlist-add"];
export const PLAN_HEADER = ["plan_row", "review_row", "class", "kind", "person_id", "relation", "event_type", "date_text", "precision", "source_key", "citation_page", "given", "surname", "birth_year", "email", "existing_value", "reason", "flags", "state"];
// the documented caps (docs/reference/api.md, Editing API changes and Relationship routes)
export const CAPS = { proposalsPer24h: 50, opsPerSubmission: 50, newObjectsPerSubmission: 10, childrenPerRequest: 10 };
// conservative per-bundle model: an Event create, a Citation create per source group, and one add on the person's (or family's) event_ref_list; a Source create once per source group
const EVENT_OPS = 2, EVENT_NEW = 1, CITE_OPS = 1, CITE_NEW = 1, SRC_OPS = 1, SRC_NEW = 1;

const MANUAL_KINDS = new Set(["merge-duplicate-person", "add-alias", "new-spouse", "drop-placeholder"]);
const FORM_KINDS = new Set(["match", "birth_year", "father_name", "father_year", "mother_name", "mother_year", "spouse", "child", "allowlist-conflict"]);
const FACT_STATUS = new Set(["adds-death-date", "same", "conflict", "new-person", "ambiguous", "no-match", "other-event", "conflict-source"]);

/** A fixed label for a review kind: never a free-text value. */
export function kindLabel(kind) {
  const k = String(kind ?? "").trim();
  if (FORM_KINDS.has(k)) return k;
  if (k.startsWith("fact:") && FACT_STATUS.has(k.slice(5))) return k;
  const n = norm(k).replace(/ /g, "-");
  return MANUAL_KINDS.has(n) ? `manual:${n}` : "other";
}

const plain = (v) => (v == null ? "" : String(v));
const ids = (v) => plain(v).split(";").map((x) => x.trim()).filter(Boolean);
/** "Given Names Surname" or "Surname, Given", the trailing (year) dropped; case kept. A single token is a given name with no surname. */
function splitRaw(text) {
  let t = plain(text).replace(/\s*\(\s*\d{4}\s*\)\s*$/, "").replace(/\s+/g, " ").trim();
  if (!t) return { given: "", surname: "" };
  if (t.includes(",")) { const [s, ...g] = t.split(","); return { given: g.join(" ").trim(), surname: s.trim() }; }
  const parts = t.split(" ");
  return parts.length < 2 ? { given: t, surname: "" } : { given: parts.slice(0, -1).join(" "), surname: parts[parts.length - 1] };
}
/** The value of a fact review row, "person | event | date_text", split from the right. */
function splitFact(v) {
  let s = plain(v), date = "";
  if (s.endsWith(" |")) s = s.slice(0, -2);
  else { const i = s.lastIndexOf(" | "); if (i < 0) return null; date = s.slice(i + 3); s = s.slice(0, i); }
  const j = s.lastIndexOf(" | ");
  return j < 0 ? null : { person: s.slice(0, j), event: s.slice(j + 3), date };
}
const pad = (n) => String(n).padStart(2, "0");

/** The source groups a review row cites: the first part of each rowKey (file name, colon, normalized source_ref); a form row cites "form". */
function sourceGroups(r) {
  const out = new Set();
  for (const k of plain(r.rowKey).split(";").map((x) => x.trim()).filter(Boolean)) { const sg = k.split("|")[0]; if (sg) out.add(sg); }
  if (!out.size && plain(r.source).startsWith("form:")) out.add("form");
  return [...out].sort();
}
const fileOf = (source) => { const s = plain(source); return s.startsWith("facts:") ? s.slice(6, s.lastIndexOf(":")) : ""; };

const base = (r, cls, reason, extra = {}) => ({ review_row: r.row, cls, kind: kindLabel(r.kind), person_id: "", relation: "", event_type: "", date_text: "", precision: "", sg: [], citation_page: "", given: "", surname: "", birth_year: "", email: "", existing_value: "", reason, flags: [], ...extra });
const noop = (r, reason) => base(r, "noop", reason);
const manual = (r, reason, extra) => base(r, "manual-gramps", reason, extra);

/** A date for a proposed event, from the parser: { text, precision, flags } or { reason } when no usable date. Birth keeps the year only (dob_not_allowed). */
function plannedDate(d, type) {
  if (d.alts) return { reason: "date-ambiguous" };
  if (d.year == null) return { reason: "date-missing" };
  const flags = [];
  let precision = d.derived || d.approx ? "about" : d.precision === "none" ? "year" : d.precision;
  let text = String(d.year);
  if (type === "Birth") { if (d.month || d.day) flags.push("day-dropped"); if (["day", "month"].includes(precision)) precision = "year"; }
  else if (d.month && ["day", "month"].includes(precision)) { text += `-${pad(d.month)}`; if (d.day && precision === "day") text += `-${pad(d.day)}`; }
  if (d.derived) flags.push("age-derived");
  return { text, precision, flags };
}

function eventRow(r, person, type, cls, d, extra = {}) {
  const pd = plannedDate(d, type);
  if (pd.reason) return manual(r, pd.reason, { person_id: person });
  const sg = sourceGroups(r);
  return base(r, cls, "", {
    person_id: person, event_type: type, date_text: pd.text, precision: pd.precision, sg, flags: [...pd.flags, ...(type === "Marriage" ? ["family-event"] : [])],
    citation_page: sg.map((s) => (s === "form" ? plain(r.source) : s.slice(s.indexOf(":") + 1))).join(";"), ...extra,
  });
}

function classifyForm(r, why) {
  const kind = plain(r.kind), tv = plain(r.tree_value).trim(), fv = plain(r.form_value).trim(), cid = ids(r.candidate_id);
  const anchor = cid.length === 1 && ID_RE.test(cid[0]) ? cid[0].toUpperCase() : "";
  if (kind === "allowlist-conflict") return manual(r, why.has("allowlist-dup") ? "allowlist-dup" : "allowlist-mismatch", { person_id: anchor });
  if (!anchor) return manual(r, "candidate-missing");
  if (kind === "match") return noop(r, "respondent-match");
  if (kind === "birth_year") {
    if (tv === fv) return noop(r, "same");
    return eventRow(r, anchor, "Birth", tv ? "proposal-correction" : "proposal-event", { year: Number(fv) || null, month: null, day: null, precision: "year" }, { existing_value: tv });
  }
  if (kind === "father_name" || kind === "mother_name") {
    if (tv) return manual(r, "relative-conflict", { person_id: anchor });
    return base(r, "new-relative", "", { person_id: anchor, relation: kind === "father_name" ? "father" : "mother", ...splitRaw(fv), flags: ["birth-year-not-in-review"] });
  }
  if (kind === "father_year" || kind === "mother_year") return manual(r, "relative-id-unknown", { person_id: anchor });
  if (kind === "spouse") {
    if (why.has("alias:married-name")) return noop(r, "married-name");
    if (tv) return manual(r, "spouse-conflict", { person_id: anchor });
    if (why.has("spouse:in-tree-unlinked")) return manual(r, "spouse-in-tree-unlinked", { person_id: anchor });
    return base(r, "new-relative", "", { person_id: anchor, relation: "spouse", ...splitRaw(fv), flags: ["birth-year-not-in-review"] });
  }
  if (kind === "child") {
    const fy = /\((\d{4})\)\s*$/.exec(fv)?.[1] ?? "", ty = /\((\d{4})\)\s*$/.exec(tv)?.[1] ?? "";
    if (!tv) return base(r, "new-relative", "", { person_id: anchor, relation: "child", ...splitRaw(fv), birth_year: fy });
    return manual(r, fy && !ty ? "child-adds-birth-year" : "child-year-conflict", { person_id: anchor });
  }
  return manual(r, "unclassified", { person_id: anchor });
}

function eventTypeOf(event, pf) {
  const ev = norm(event);
  if (/baptis|christen/.test(ev)) return null;
  if (pf.burial) return "Burial";
  if (pf.event === "death") return "Death";
  if (pf.event === "birth") return "Birth";
  return /\b(marriage|married|wedding|wed)\b/.test(ev) ? "Marriage" : null;
}

function classifyFactRow(r, why) {
  const status = plain(r.kind).slice(5), cid = ids(r.candidate_id), tv = plain(r.tree_value).trim();
  if (status === "new-person") return base(r, "new-person-gramps", "", { sg: sourceGroups(r) });
  if (status === "no-match" || status === "ambiguous") return manual(r, status);
  const person = cid.length === 1 && ID_RE.test(cid[0]) ? cid[0].toUpperCase() : "";
  if (!person) return manual(r, "candidate-missing");
  if (why.has("headstone:superseded")) return manual(r, "headstone-superseded-accepted", { person_id: person });
  if (status === "same") return noop(r, "same");
  if (why.has("burial:after-death")) return noop(r, "burial-consistent");
  const f = splitFact(r.form_value);
  if (!f) return manual(r, "value-unparsed", { person_id: person });
  const pf = parseFactDate({ event: f.event, date_text: f.date, person_as_written: f.person, note: "" });
  const type = eventTypeOf(f.event, pf);
  if (!type) return manual(r, "event-type-unplanned", { person_id: person });
  const stone = why.has("headstone:supersedes") || why.has("headstone:supersedes-tree");
  if (status === "conflict" || (stone && tv)) {
    if (type === "Burial") return manual(r, "burial-vs-death", { person_id: person });
    return eventRow(r, person, type, "proposal-correction", pf.date, { existing_value: tv, flags: stone ? ["headstone"] : [] });
  }
  if (status === "adds-death-date" || status === "conflict-source") return eventRow(r, person, type, "proposal-event", pf.date, { flags: status === "conflict-source" ? ["sources-disagree"] : [] });
  if (status === "other-event") {
    if (type === "Marriage") return eventRow(r, person, type, "proposal-event", pf.date);
    if (type === "Birth" && !tv && pf.date.year != null) return eventRow(r, person, type, "proposal-event", pf.date);
    if (tv && (type === "Birth" || type === "Death")) return noop(r, "weak-date");
  }
  return manual(r, "event-type-unplanned", { person_id: person });
}

/** Greedy sequential packing of bundles { ops, nw } into submissions under the caps. Returns { submissions, oversize } (a bundle that cannot fit even alone). */
export function pack(items, caps = CAPS) {
  let n = 0, ops = 0, nw = 0, oversize = 0;
  for (const it of items) {
    if (it.ops > caps.opsPerSubmission || it.nw > caps.newObjectsPerSubmission) { oversize++; continue; }
    if (!n || ops + it.ops > caps.opsPerSubmission || nw + it.nw > caps.newObjectsPerSubmission) { n++; ops = 0; nw = 0; }
    ops += it.ops; nw += it.nw;
  }
  return { submissions: n, oversize };
}

/** Relationship requests for the new-relative rows: children by anchor (10 children, 10 new objects and 50 ops per request), one `parents` request per anchor, one `spouse` request each. */
function relationshipRequests(rows) {
  const by = new Map();
  for (const x of rows) { const k = `${x.person_id}|${x.relation === "child" ? "child" : x.relation === "spouse" ? "spouse" : "parents"}`; if (!by.has(k)) by.set(k, []); by.get(k).push(x); }
  let requests = 0, oversize = 0;
  for (const [k, xs] of by) {
    const rel = k.split("|")[1];
    if (rel === "spouse") { requests += xs.length; continue; }
    if (rel === "parents") { requests++; continue; }
    let kids = 0, nw = 1, ops = 2, open = false; // a new Family (1 object, 1 create + 1 family_list add)
    for (const x of xs) {
      const cn = 1 + (x.birth_year ? 1 : 0), co = cn + 2; // Person (+ Birth event), ChildRef add, parent_family_list add
      if (cn + 1 > CAPS.newObjectsPerSubmission || co + 2 > CAPS.opsPerSubmission) { oversize++; continue; }
      if (!open || kids + 1 > CAPS.childrenPerRequest || nw + cn > CAPS.newObjectsPerSubmission || ops + co > CAPS.opsPerSubmission) { requests++; kids = 0; nw = 1; ops = 2; open = true; }
      kids++; nw += cn; ops += co;
    }
  }
  return { requests, oversize };
}

/** records: every review row as an object by header name; invitees: rows of out/invitees.csv as objects, or null when the file does not exist.
 *  Returns { rows (plan rows, objects), summary (counts only) }. */
export function buildPlan(records, invitees) {
  const accepted = records.filter((r) => plain(r.status).trim().toLowerCase() === "accept");
  const pending = new Set();
  for (const r of records) if (plain(r.kind) === "match" && plain(r.status).trim().toLowerCase() !== "accept") for (const c of ids(r.candidate_id)) pending.add(c.toUpperCase());
  const rows = accepted.map((r) => {
    const why = new Set(plain(r.why).split("+").filter(Boolean));
    const src = plain(r.source);
    if (src.startsWith("form:")) return classifyForm(r, why);
    if (src.startsWith("facts:") && plain(r.kind).startsWith("fact:")) { const x = classifyFactRow(r, why); if (x.cls === "new-person-gramps") x.source_file = fileOf(src); return x; }
    if (src === "manual") return manual(r, kindLabel(r.kind).startsWith("manual:") ? kindLabel(r.kind) : "manual:other", { person_id: ids(r.candidate_id)[0] ?? "" });
    return manual(r, "unclassified");
  });

  // proposal groups: one planned Event per (person, event type, date, precision); sources cited by several rows merge
  const groups = new Map(), byPT = new Map();
  for (const x of rows) {
    if (x.cls !== "proposal-event" && x.cls !== "proposal-correction") continue;
    const k = [x.person_id, x.event_type, x.date_text, x.precision].join("|");
    if (!groups.has(k)) groups.set(k, { sg: new Set(), rows: [] });
    const g = groups.get(k); g.rows.push(x); x.sg.forEach((s) => g.sg.add(s));
    const pt = `${x.person_id}|${x.event_type}`;
    if (!byPT.has(pt)) byPT.set(pt, new Set());
    byPT.get(pt).add(k);
  }
  let competing = 0;
  for (const [pt, ks] of byPT) if (ks.size > 1) { competing++; for (const k of ks) for (const x of groups.get(k).rows) x.flags.push("competing"); }
  const sources = new Set();
  const bundles = [];
  let oversizeEvents = 0;
  for (const g of groups.values()) { g.sg.forEach((s) => sources.add(s)); bundles.push({ ops: EVENT_OPS + CITE_OPS * g.sg.size, nw: EVENT_NEW + CITE_NEW * g.sg.size }); }
  const eventPack = pack(bundles); oversizeEvents = eventPack.oversize;
  const srcSubs = Math.ceil(sources.size * SRC_NEW / CAPS.newObjectsPerSubmission);
  const newRel = rows.filter((x) => x.cls === "new-relative");
  const rel = relationshipRequests(newRel);
  const total = srcSubs + eventPack.submissions + rel.requests;

  const persons = new Set();
  for (const x of rows) if (["proposal-event", "proposal-correction", "new-relative"].includes(x.cls) && x.person_id) persons.add(x.person_id);

  // allowlist additions: respondents of invitees.csv not yet on the allowlist and matched to a person; a probable match not yet accepted is held
  const allow = [];
  let held = 0;
  for (const v of invitees || []) {
    const id = plain(v.grampsId).trim().toUpperCase(), email = plain(v.email).trim().toLowerCase();
    if (plain(v.on_allowlist).trim().toLowerCase() !== "no" || !email || !ID_RE.test(id)) continue;
    const isHeld = pending.has(id);
    if (isHeld) held++;
    allow.push({ review_row: "", cls: isHeld ? "allowlist-hold" : "allowlist-add", kind: "invitee", person_id: id, relation: "", event_type: "", date_text: "", precision: "", sg: [], citation_page: "", given: "", surname: "", birth_year: "", email, existing_value: "", reason: isHeld ? "match-undecided" : "new-to-allowlist", flags: [] });
  }

  const all = [...rows, ...allow];
  const byClass = Object.fromEntries([...CLASSES, "allowlist-hold"].map((c) => [c, 0]));
  const byClassKind = {};
  for (const x of all) { byClass[x.cls]++; (byClassKind[x.cls] ||= {}); byClassKind[x.cls][x.kind] = (byClassKind[x.cls][x.kind] || 0) + 1; }
  const files = {};
  const fileGroups = {};
  for (const x of rows) if (x.cls === "new-person-gramps") {
    const f = x.source_file || "unknown";
    files[f] = (files[f] || 0) + 1;
    (fileGroups[f] ||= new Set());
    x.sg.length ? x.sg.forEach((s) => fileGroups[f].add(s)) : fileGroups[f].add("");
  }
  const newPersonBySourceFile = Object.fromEntries(Object.keys(files).sort().map((f) => [f, { rows: files[f], groups: fileGroups[f].size }]));
  const summary = {
    accepted: accepted.length, byClass, byClassKind, newPersonBySourceFile, personsAffected: persons.size,
    sources: sources.size, proposalRows: rows.filter((x) => x.cls === "proposal-event" || x.cls === "proposal-correction").length, proposalEvents: groups.size, competingEvents: competing,
    newRelatives: newRel.length, relationshipRequests: rel.requests,
    caps: CAPS,
    submissions: { sources: srcSubs, events: eventPack.submissions, relationships: rel.requests, total },
    over24hCap: Math.max(0, total - CAPS.proposalsPer24h), daysAtCap: Math.ceil(total / CAPS.proposalsPer24h),
    overSubmissionCaps: oversizeEvents + rel.oversize,
    allowlist: { listed: allow.length - held, held, inviteesMissing: invitees == null ? 1 : 0 },
  };
  return { rows: all, summary };
}

/** The plan rows as CSV cells, numbered. The state column is always "planned": nothing here has been submitted. */
export function planCsvRows(rows) {
  return [PLAN_HEADER, ...rows.map((x, i) => [i + 1, x.review_row, x.cls, x.kind, x.person_id, x.relation, x.event_type, x.date_text, x.precision, (x.sg || []).join(";"), x.citation_page, x.given, x.surname, x.birth_year, x.email, x.existing_value, x.reason, [...new Set(x.flags)].join("+"), "planned"])];
}
