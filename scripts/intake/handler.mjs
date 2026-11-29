// hfy-intake: summarizes and matches the reunion form export against the rendered family data, on AWS, so no agent reads a raw cell.
// Event: { action: "summarize"|"match"|"decisions"|"plan", ... } (shapes in docs/how-to/match-the-reunion-form-without-reading-it.md).
// RESPONSE AND LOGS: numbers, ids and category labels only. Never log, throw or return a cell value, name, email, place, note or the event payload.
// Errors are fixed code strings. PII goes only into the out/ files of the intake bucket, which io reads.
import { parseCsv } from "./csv.mjs";
import { toCsv } from "./csv.mjs";
import { FIELD_NAMES, mapRow, headerLooksRight } from "./columns.mjs";
import { buildTree, parseAllowlist } from "./tree.mjs";
import { diffRespondent } from "./match.mjs";
import { parseFacts, classifyFact, parseFactDate, FACT_STATUSES } from "./facts.mjs";
import { dateSig, dateKey, hasYearEvidence, isWeak, SHAPES } from "./dates.mjs";
import { headstoneDecisions } from "./headstone.mjs";
import { makeResolver } from "./resolver.mjs";
import { findDuplicates, isDupPair } from "./dups.mjs";
import { ID_RE } from "./namelayer.mjs";
import { norm, yearOf } from "./names.mjs";
import { IntakeError, codeOf } from "./errors.mjs";
import { createS3 } from "./s3.mjs";
import { buildPlan, planCsvRows } from "./plan.mjs";

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._/=-]{0,200}$/;
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const OUT = "out/";

const dateCell = (d) => (d ? `${d.year ?? (d.alts ? d.alts.join("|") : "")}/${d.month ?? ""}/${d.day ?? ""}/${d.precision}` : "");
const yrs = (p) => `${p.birthYear ?? "-"}/${p.deathYear ?? "-"}`;
const key = (k) => { if (typeof k !== "string" || !KEY_RE.test(k) || k.includes("..") || k.includes("//")) throw new IntakeError("bad_key"); return k; };
const bucketOf = (env, name) => { const b = env[name]; if (!b) throw new IntakeError(`${name.toLowerCase()}_unset`); return b; };

function loadForm(text) {
  const recs = parseCsv(text);
  if (!recs.length) throw new IntakeError("form_empty");
  if (!headerLooksRight(recs[0])) throw new IntakeError("form_header_mismatch");
  const rows = [];
  recs.slice(1).forEach((cells, i) => { if (cells.some((c) => c.trim())) rows.push({ n: rows.length + 1, rec: mapRow(cells) }); });
  return rows;
}

function summarize(rows) {
  const filled = Object.fromEntries(FIELD_NAMES.map((f) => [f, 0]));
  for (const r of rows) for (const f of FIELD_NAMES) if (r.rec[f]) filled[f]++;
  return { rows: rows.length, filled };
}

const count = () => ({ same: 0, new: 0, conflict: 0, "adds-birth-year": 0 });

async function runMatch({ s3, env, event }) {
  const siteBucket = bucketOf(env, "SITE_BUCKET"), configBucket = bucketOf(env, "CONFIG_BUCKET"), intake = bucketOf(env, "INTAKE_BUCKET");
  const formKey = key(event.formKey);
  const factsKeys = Array.isArray(event.factsKeys) ? event.factsKeys.slice(0, 20).map(key) : [];
  const rows = loadForm(await s3.getText(intake, formKey));
  // The allowlist lives in the config bucket (the app stack's ConfigBucket), not the site bucket. A genuinely missing object is an empty allowlist, counted;
  // every other S3 error (denied, throttled) stays a code.
  let allowlistMissing = 0;
  const [idx, graph, allowRaw] = await Promise.all([
    s3.getText(siteBucket, "person/index.json"), s3.getText(siteBucket, "person/graph.json"),
    s3.getText(configBucket, "config/userGrampsID.json").catch((e) => { if (e instanceof IntakeError && e.code === "s3_not_found") { allowlistMissing = 1; return "{}"; } throw e; }),
  ]);
  const tree = buildTree(JSON.parse(idx), JSON.parse(graph));
  const allow = parseAllowlist(JSON.parse(allowRaw));

  const match = [["row", "grampsId", "confidence", "candidates"]];
  const review = [["row", "source", "kind", "form_value", "tree_value", "candidate_id", "confidence", "status", "why", "covers", "rowKey"]];
  const ambiguous = [["row", "source_group", "string", "event", "parsed_date", "candidate_ids", "candidate_names", "candidate_years", "candidate_evidence", "covers", "rowKey"]];
  const invitees = [["email", "grampsId", "display_name", "on_allowlist", "living"]];
  const gap = [["source", "relation", "as_written", "related_id", "reason"]];
  const additions = {};
  const m = { exact: 0, probable: 0, ambiguous: 0, none: 0 };
  const d = count();
  const em = { total: 0, matched: 0, alreadyOnAllowlist: 0, new: 0, allowlistMismatch: 0 };
  const seenEmail = new Set();
  let rv = 0;
  const addReview = (source, kind, fv, tv, cand, conf, why = "", covers = 1, decision = "", rowKey = "") => review.push([++rv, source, kind, fv, tv, cand, conf, decision, why, covers, rowKey]);
  const R = makeResolver(tree, { compareLegacy: event.compareLegacy === true });
  const dups = findDuplicates(tree);
  let allowlistDup = 0, spouseMarried = 0, spouseUnlinked = 0;
  // resolutions from io: rowKey -> a Gramps id or "none" (a new person). Counts only in the response.
  // rowKey, four parts: source group | normalized string | normalized event | parsed date (dateKey: year/month/day, empty parts empty, e.g. 1899/2/16, 1937//, //), all lower case.
  // The legacy three-part key (the first three parts) matches every row of that group, string and event; when both match a row, the four-part key wins.
  const RES = new Map(), usedRes = new Set();
  let resolutionsUnknownId = 0, resolutionsRows = 0;
  if (event.resolutionsKey !== undefined && event.resolutionsKey !== null) {
    const rr = parseCsv(await s3.getText(intake, key(event.resolutionsKey)));
    const hd = (rr[0] || []).map((h) => norm(h).replace(/ /g, "")), ik = hd.indexOf("rowkey"), ig = hd.indexOf("grampsid");
    if (ik < 0 || ig < 0) throw new IntakeError("resolutions_header_mismatch");
    for (const r of rr.slice(1)) {
      const k = (r[ik] ?? "").trim().toLowerCase(), g = (r[ig] ?? "").trim();
      if (!k) continue;
      if (g.toLowerCase() === "none") RES.set(k, { none: true });
      else if (ID_RE.test(g) && tree.people.has(g.toUpperCase())) RES.set(k, { id: g.toUpperCase() });
      else resolutionsUnknownId++;
    }
  }
  const addAmbiguous = (group, str, ev, dcell, cands, covers = 1, rowKey = "") => ambiguous.push([ambiguous.length, group, str, ev, dcell, cands.map((c) => c.p.id).join(";"), cands.map((c) => c.p.display).join(";"), cands.map((c) => yrs(c.p)).join(";"), cands.map((c) => c.why.join("+")).join(";"), covers, rowKey]);

  for (const { n, rec } of rows) {
    const by = Number(/\d{4}/.exec(rec.birthYear)?.[0]) || null;
    const direct = [rec.given, rec.maiden].map((x) => x.trim()).find((x) => ID_RE.test(x));
    const written = `${rec.given} ${rec.maiden}`.trim();
    const rk3 = `form|${norm(written)}|respondent`, rk = `${rk3}|${by ?? ""}//`, o4 = RES.get(rk), o3 = RES.get(rk3), ov = o4 || o3;
    if (o4) usedRes.add(rk);
    if (o3) usedRes.add(rk3);
    let r;
    if (ov) { resolutionsRows++; const op = ov.id ? tree.people.get(ov.id) : null; r = { cls: op ? "exact" : "none", candidates: op ? [{ p: op, why: ["resolution"], score: 99, cls: "exact" }] : [], why: "resolution" }; }
    else r = R.resolve(direct || written, { birthYear: by, legacy: { given: rec.given, surnames: [rec.maiden], birthYear: by } });
    const mm = { confidence: r.cls, candidates: r.candidates.map((c) => c.p) };
    m[mm.confidence]++;
    const ids = mm.candidates.map((c) => c.id);
    match.push([n, mm.confidence === "exact" || mm.confidence === "probable" ? ids[0] : "", mm.confidence, mm.confidence === "ambiguous" ? ids.join(";") : ""]);
    const matched = mm.confidence === "exact" || mm.confidence === "probable";
    const p = matched ? mm.candidates[0] : null;
    if (mm.confidence === "probable") {
      for (const c of mm.candidates) addReview(`form:${n}`, "match", written, c.display, c.id, mm.confidence, r.candidates.find((x) => x.p === c)?.why.join("+") || "", 1, "", rk);
    } else if (mm.confidence === "ambiguous") addAmbiguous("form", written, "respondent", by != null ? `${by}///year` : "", r.candidates, 1, rk);
    if (mm.confidence === "none" || mm.confidence === "ambiguous") gap.push([`form:${n}`, "respondent", `${rec.given} ${rec.maiden}`.trim(), "", mm.confidence]);
    if (p) {
      for (const it of diffRespondent(rec, p, tree, R)) {
        d[it.status]++;
        if (it.why === "alias:married-name") spouseMarried++;
        if (it.why === "spouse:in-tree-unlinked") spouseUnlinked++;
        if (it.status !== "same" || it.why) addReview(`form:${n}`, it.kind, it.formValue, it.treeValue, p.id, mm.confidence, [r.why, it.why].filter(Boolean).join("+"), 1, "", rk);
        if (it.status === "new" && ["father_name", "mother_name", "spouse", "child"].includes(it.kind)) gap.push([`form:${n}`, it.kind.replace("_name", ""), it.formValue, p.id, "not under this person in the tree"]);
      }
    }
    const email = rec.email.trim().toLowerCase();
    if (EMAIL_RE.test(email) && !seenEmail.has(email)) {
      seenEmail.add(email); em.total++;
      const onList = allow.has(email);
      if (onList) em.alreadyOnAllowlist++;
      if (matched) {
        em.matched++;
        if (!onList) { em.new++; additions[email] = p.id; }
        else if (allow.get(email) !== p.id) {
          em.allowlistMismatch++;
          const dup = isDupPair(dups, allow.get(email), p.id);
          if (dup) allowlistDup++;
          addReview(`form:${n}`, "allowlist-conflict", allow.get(email), p.id, p.id, mm.confidence, dup ? "allowlist-dup" : "");
        }
      }
      invitees.push([email, matched ? p.id : "", matched ? p.display : "", onList ? "yes" : "no", matched ? (p.living ? "yes" : "no") : ""]);
    }
  }

  const facts = Object.fromEntries(FACT_STATUSES.map((s) => [s, 0]));
  const frows = [];
  for (const fk of factsKeys) parseFacts(await s3.getText(intake, fk)).forEach((f, i) => {
    const sg = `${fk.split("/").pop()}:${norm(f.source_ref)}`;
    const rowKey = `${sg}|${norm(f.person_as_written)}|${norm(f.event)}`.toLowerCase();
    frows.push({ f, fk, i, sg, group: f.source_ref ? `${fk}|${norm(f.source_ref)}` : "", rowKey, rowKey4: `${rowKey}|${dateKey(parseFactDate(f).date)}` });
  });
  const override = (x) => { const o4 = RES.get(x.rowKey4), o3 = RES.get(x.rowKey), o = o4 || o3; if (o4) usedRes.add(x.rowKey4); if (o3) usedRes.add(x.rowKey); if (o) resolutionsRows++; return o ? { override: o } : {}; };
  // pass 1 without context; the people matched exactly in a source group then seed relation context for the group's other rows (layer E)
  const results = frows.map((x) => classifyFact(tree, x.f, R.resolve, null, true, override(x)));
  const ctxOf = new Array(frows.length).fill(null);
  const seeds = new Map();
  frows.forEach((x, j) => { if (x.group && results[j].cls === "exact") { if (!seeds.has(x.group)) seeds.set(x.group, new Map()); seeds.get(x.group).set(results[j].candidates[0].id, results[j].candidates[0]); } });
  let ctxRows = 0;
  frows.forEach((x, j) => {
    const sg = seeds.get(x.group);
    if (!sg || results[j].cls === "exact" || results[j].cls === "resolved") return;
    const mine = new Set(results[j].candidates.map((p) => p.id));
    const rel = [...sg.values()].filter((p) => !mine.has(p.id)).map((person) => ({ person, kind: "any" }));
    if (!rel.length) return;
    ctxRows++;
    ctxOf[j] = { rel, key: rel.map((r) => r.person.id).sort().join(";") };
    results[j] = classifyFact(tree, x.f, R.resolve, ctxOf[j]);
  });
  // Source-to-source checks on firm death years and burial dates, per person. A burial is compared only with other burials, never with a death row.
  // Different YEARS across sources (a person the tree holds no death year for) are conflict-source. Rows that agree on the year and differ only in month or day stay as
  // classified (the tree stores years), carry `day-differs` and are counted. A burial 0 to 14 days after a recorded death day is consistent (`burial:after-death`).
  const extra = frows.map(() => []);
  const firm = (d) => d.year != null && !d.alts && !isWeak(d);
  const dgroups = new Map(), byPerson = new Map();
  frows.forEach((x, j) => {
    const c = results[j], d = c.date;
    if (c.ev !== "death" || c.candidates.length !== 1 || !["same", "adds-death-date"].includes(c.status) || !firm(d)) return;
    const id = c.candidates[0].id, k = `${id}|${c.burial ? "burial" : "death"}`;
    if (!c.near) { if (!dgroups.has(k)) dgroups.set(k, []); dgroups.get(k).push(j); }
    if (d.precision === "day" && d.month && d.day) { if (!byPerson.has(id)) byPerson.set(id, { death: [], burial: [] }); byPerson.get(id)[c.burial ? "burial" : "death"].push([Date.UTC(d.year, d.month - 1, d.day), j]); }
  });
  let conflictSource = 0, dayDiffers = 0, burialConsistent = 0;
  for (const js of dgroups.values()) {
    if (new Set(js.map((j) => results[j].date.year)).size > 1) { for (const j of js) { results[j].status = "conflict-source"; conflictSource++; } continue; }
    const dayRows = js.filter((j) => results[j].date.precision === "day" && results[j].date.month && results[j].date.day);
    if (new Set(dayRows.map((j) => `${results[j].date.month}-${results[j].date.day}`)).size > 1) for (const j of dayRows) { extra[j].push("day-differs"); dayDiffers++; }
  }
  for (const { death, burial } of byPerson.values()) for (const [bt, j] of burial) if (death.some(([dt]) => bt - dt >= 0 && bt - dt <= 14 * 86400000)) { extra[j].push("burial:after-death"); burialConsistent++; }
  // review decisions: a row resolved through io's resolutions is pre-accepted; a headstone scrape then supersedes (accept) or is superseded (reject), see headstone.mjs.
  const decide = frows.map((x, j) => (results[j].cls === "resolved" ? { status: "accept", why: ["resolution:accepted"] } : { status: "", why: [] }));
  const hs = event.headstonePrecedence === false ? { decisions: [], supersedes: 0, superseded: 0, supersedesTree: 0 } : headstoneDecisions(tree, frows, results);
  hs.decisions.forEach((h, j) => { if (h) decide[j] = { status: h.status, why: [...decide[j].why.filter((w) => h.status === "accept" || w !== "resolution:accepted"), ...h.why] }; });
  const resolutionsAccepted = frows.filter((x, j) => results[j].cls === "resolved" && decide[j].status === "accept").length;
  // date telemetry: shape labels and counts only
  const shapes = Object.fromEntries(SHAPES.map((l) => [l, { strings: 0, rowsGainedYear: 0, ambiguousResolved: 0 }]));
  const seenDate = new Set();
  let gained = 0, resolvedByDate = 0, dateNear = 0;
  const seenReview = new Map();
  frows.forEach((x, j) => {
    const c = results[j], f = x.f, d = c.date;
    facts[c.status]++;
    const sh = shapes[d.shapeLabel];
    const dk0 = String(f.date_text).trim().toLowerCase();
    if (sh && !seenDate.has(dk0)) { seenDate.add(dk0); sh.strings++; }
    if (sh && hasYearEvidence(d) && yearOf(f.date_text) == null) { sh.rowsGainedYear++; gained++; }
    if (sh && hasYearEvidence(d) && c.cls !== "resolved" && c.status !== "ambiguous" && c.cands.length) {
      const base = classifyFact(tree, f, R.resolve, ctxOf[j], false, { noDate: true });
      if (base.status === "ambiguous") { sh.ambiguousResolved++; resolvedByDate++; }
    }
    const src = `facts:${x.fk.split("/").pop()}:${x.i + 1}`;
    const dc = decide[j];
    const ex = extra[j];
    if (c.near && c.status === "same") dateNear++;
    const dedupe = `${norm(f.person_as_written)}|${c.ev}|${dateSig(d)}|${c.status}|${c.candidates.map((p) => p.id).join(";")}|${dc.status}|${dc.why.join("+")}|${ex.join("+")}`;
    if (c.status === "ambiguous" || c.status !== "same" || dc.status || c.near || ex.some((w) => w !== "burial:after-death")) {
      const at = seenReview.get(dedupe);
      if (at !== undefined) { at.row[9]++; if (!at.row[10].split(";").includes(x.rowKey4)) at.row[10] += ";" + x.rowKey4; return; }
      if (c.status === "ambiguous") {
        addAmbiguous(x.sg, f.person_as_written, f.event, dateCell(d), c.cands, 1, x.rowKey4);
        seenReview.set(dedupe, { row: ambiguous[ambiguous.length - 1] });
      } else {
        addReview(src, `fact:${c.status}`, `${f.person_as_written} | ${f.event} | ${f.date_text}`.trim(), c.treeValue || c.candidates.map((p) => p.display).join("; "), c.candidates.map((p) => p.id).join(";"), c.status, [c.why, ...ex, ...dc.why].filter(Boolean).join("+"), 1, dc.status, x.rowKey4);
        seenReview.set(dedupe, { row: review[review.length - 1] });
      }
    }
    if (c.status === "new-person" || c.status === "no-match") gap.push([src, "fact", f.person_as_written, "", c.status]);
  });
  const factRows = frows.length;
  // manual rows (an agent's own findings, written to a file in the intake bucket by the agent): appended after the matcher rows with source "manual"
  let manualRows = 0, manualUnknownId = 0;
  if (event.manualKey !== undefined && event.manualKey !== null) {
    const mr = parseCsv(await s3.getText(intake, key(event.manualKey)));
    const hd = (mr[0] || []).map((h) => norm(h).replace(/ /g, "")), at = (c) => hd.indexOf(c);
    const [ik, ic, ir, iv, it, is, inn] = ["kind", "candidateid", "relatedid", "formvalue", "treevalue", "status", "note"].map(at);
    if (ik < 0 || ic < 0) throw new IntakeError("manual_header_mismatch");
    const cell = (r, i) => (i < 0 ? "" : String(r[i] ?? "").trim());
    for (const r of mr.slice(1)) {
      if (!r.some((c) => String(c).trim())) continue;
      const cid = cell(r, ic), rid = cell(r, ir);
      const ok = (g) => !g || (ID_RE.test(g) && tree.people.has(g.toUpperCase()));
      if (!ok(cid) || !ok(rid)) { manualUnknownId++; continue; }
      const note = cell(r, inn).replace(/\s+/g, " ");
      addReview("manual", cell(r, ik) || "manual", cell(r, iv), cell(r, it), [cid, rid].filter(Boolean).map((g) => g.toUpperCase()).join(";"), "", ["manual:agent", note].filter(Boolean).join("+"), 1, cell(r, is));
      manualRows++;
    }
  }

  await Promise.all([
    s3.putText(intake, OUT + "match.csv", toCsv(match), "text/csv"),
    s3.putText(intake, OUT + "review.csv", toCsv(review), "text/csv"),
    s3.putText(intake, OUT + "review-ambiguous.csv", toCsv(ambiguous), "text/csv"),
    s3.putText(intake, OUT + "invitees.csv", toCsv(invitees), "text/csv"),
    s3.putText(intake, OUT + "gap.csv", toCsv(gap), "text/csv"),
    s3.putText(intake, OUT + "dup-persons.csv", toCsv(dups.rows), "text/csv"),
    s3.putText(intake, OUT + "allowlist-additions.json", JSON.stringify(additions, null, 2), "application/json"),
  ]);
  const tel = R.telemetry();
  return { rows: rows.length, treePeople: tree.size, allowlistMissing, matched: m, diff: d, emails: em, facts: { rows: factRows, byStatus: facts }, headstoneSupersedes: hs.supersedes, headstoneSuperseded: hs.superseded, headstoneSupersedesTree: hs.supersedesTree, reviewRows: rv, ambiguousRows: ambiguous.length - 1, ...(RES.size || event.resolutionsKey ? { resolutionsApplied: usedRes.size, resolutionsAccepted, resolutionsUnknownKey: RES.size - usedRes.size, resolutionsUnknownId, resolutionsRows } : {}), dates: { strings: seenDate.size, gainedYear: gained, ambiguousResolved: resolvedByDate, byShape: Object.fromEntries(Object.entries(shapes).filter(([, v]) => v.strings || v.rowsGainedYear || v.ambiguousResolved)) }, gapRows: gap.length - 1, names: { ...R.telemetry(), contextRows: ctxRows, conflictSource },
    dupPersons: dups.pairs.length, allowlistDup, rules: { yearGapDropped: tel.yearGapDropped, lifeImpossible: tel.lifeImpossible, genMatch: tel.genMatch, genConflict: tel.genConflict, ageImplausible: tel.ageImplausible, sameNameResolved: tel.sameNameResolved, sameNameTies: tel.sameNameTies, dateNear, dayDiffers, burialConsistent, spouseMarriedName: spouseMarried, spouseInTreeUnlinked: spouseUnlinked },
    ...(event.compareLegacy === true ? { rulesDemoted: tel.rulesDemoted } : {}), ...(event.manualKey ? { manualRows, manualUnknownId } : {}) };
}

/** The review file: its rows (header first), the header, and the indices of the row and status columns. The one reader of review.csv: `decisions` and `plan` both use it. */
function readReview(text) {
  const rows = parseCsv(text);
  const head = rows[0] || [];
  const iRow = head.indexOf("row"), iStatus = head.indexOf("status");
  if (iRow < 0) throw new IntakeError("review_header_mismatch");
  return { rows, head, iRow, iStatus };
}

/** plan: reads the review rows whose status is "accept" and writes out/apply-plan.csv, a plan of what a later submit step would do. It changes nothing else. */
async function runPlan({ s3, env, event }) {
  const intake = bucketOf(env, "INTAKE_BUCKET");
  const reviewKey = event.reviewKey === undefined ? OUT + "review.csv" : key(event.reviewKey);
  const { rows, head } = readReview(await s3.getText(intake, reviewKey));
  const records = rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
  // invitees.csv (written by `match`) lists the respondents and whether they are on the allowlist; a missing file is counted, not an error
  let invitees = null;
  try {
    const ir = parseCsv(await s3.getText(intake, event.inviteesKey === undefined ? OUT + "invitees.csv" : key(event.inviteesKey)));
    const ih = ir[0] || [];
    if (ih.indexOf("email") < 0 || ih.indexOf("grampsId") < 0 || ih.indexOf("on_allowlist") < 0) throw new IntakeError("invitees_header_mismatch");
    invitees = ir.slice(1).map((r) => Object.fromEntries(ih.map((h, i) => [h, r[i] ?? ""])));
  } catch (e) { if (!(e instanceof IntakeError && e.code === "s3_not_found")) throw e; }
  const plan = buildPlan(records, invitees);
  await s3.putText(intake, OUT + "apply-plan.csv", toCsv(planCsvRows(plan.rows)), "text/csv");
  return { reviewRows: records.length, ...plan.summary, planRows: plan.rows.length };
}

async function runDecisions({ s3, env, event }) {
  const intake = bucketOf(env, "INTAKE_BUCKET");
  const reviewKey = event.reviewKey === undefined ? OUT + "review.csv" : key(event.reviewKey);
  const { rows, head, iRow, iStatus } = readReview(await s3.getText(intake, reviewKey));
  let wanted = null;
  if (event.acceptedRows !== undefined) {
    if (!Array.isArray(event.acceptedRows) || event.acceptedRows.length > 100000 || !event.acceptedRows.every((x) => Number.isInteger(x) && x > 0)) throw new IntakeError("bad_accepted_rows");
    wanted = new Set(event.acceptedRows);
  }
  const out = [head];
  const found = new Set();
  for (const r of rows.slice(1)) {
    const n = Number(r[iRow]);
    const ok = wanted ? wanted.has(n) : iStatus >= 0 && r[iStatus].trim().toLowerCase() === "accept";
    if (ok) { found.add(n); const c = r.slice(); if (iStatus >= 0) c[iStatus] = "accept"; out.push(c); }
  }
  await s3.putText(intake, OUT + "accepted.csv", toCsv(out), "text/csv");
  return { reviewRows: rows.length - 1, accepted: out.length - 1, unknownRows: wanted ? [...wanted].filter((x) => !found.has(x)).length : 0 };
}

export function createHandler({ s3 = createS3(), env = process.env, log = console.log } = {}) {
  return async function handler(event) {
    try {
      const action = event?.action;
      let res;
      if (action === "summarize") {
        const rows = loadForm(await s3.getText(bucketOf(env, "INTAKE_BUCKET"), key(event.formKey)));
        res = summarize(rows);
      } else if (action === "match") res = await runMatch({ s3, env, event });
      else if (action === "decisions") res = await runDecisions({ s3, env, event });
      else if (action === "plan") res = await runPlan({ s3, env, event });
      else throw new IntakeError("unknown_action");
      log(JSON.stringify({ intake: action, ...res }));
      return { ok: true, action, ...res };
    } catch (e) {
      const code = codeOf(e);
      log(JSON.stringify({ intake_error: code }));
      throw new IntakeError(code);
    }
  };
}

export const handler = createHandler();
