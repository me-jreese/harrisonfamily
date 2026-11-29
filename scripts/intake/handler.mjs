// hfy-intake: summarizes and matches the reunion form export against the rendered family data, on AWS, so no agent reads a raw cell.
// Event: { action: "summarize"|"match"|"decisions", ... } (shapes in docs/how-to/match-the-reunion-form-without-reading-it.md).
// RESPONSE AND LOGS: numbers, ids and category labels only. Never log, throw or return a cell value, name, email, place, note or the event payload.
// Errors are fixed code strings. PII goes only into the out/ files of the intake bucket, which io reads.
import { parseCsv } from "./csv.mjs";
import { toCsv } from "./csv.mjs";
import { FIELD_NAMES, mapRow, headerLooksRight } from "./columns.mjs";
import { buildTree, parseAllowlist } from "./tree.mjs";
import { diffRespondent } from "./match.mjs";
import { parseFacts, classifyFact, FACT_STATUSES, hasDay } from "./facts.mjs";
import { makeResolver } from "./resolver.mjs";
import { ID_RE } from "./namelayer.mjs";
import { norm } from "./names.mjs";
import { IntakeError, codeOf } from "./errors.mjs";
import { createS3 } from "./s3.mjs";

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._/=-]{0,200}$/;
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const OUT = "out/";

const yearOfText = (t) => /(1[0-9]{3}|20[0-9]{2})/.exec(String(t ?? ""))?.[1] ?? "";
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
  const review = [["row", "source", "kind", "form_value", "tree_value", "candidate_id", "confidence", "status", "why", "covers"]];
  const invitees = [["email", "grampsId", "display_name", "on_allowlist", "living"]];
  const gap = [["source", "relation", "as_written", "related_id", "reason"]];
  const additions = {};
  const m = { exact: 0, probable: 0, ambiguous: 0, none: 0 };
  const d = count();
  const em = { total: 0, matched: 0, alreadyOnAllowlist: 0, new: 0, allowlistMismatch: 0 };
  const seenEmail = new Set();
  let rv = 0;
  const addReview = (source, kind, fv, tv, cand, conf, why = "", covers = 1) => review.push([++rv, source, kind, fv, tv, cand, conf, "", why, covers]);
  const R = makeResolver(tree, { compareLegacy: event.compareLegacy === true });

  for (const { n, rec } of rows) {
    const by = Number(/\d{4}/.exec(rec.birthYear)?.[0]) || null;
    const direct = [rec.given, rec.maiden].map((x) => x.trim()).find((x) => ID_RE.test(x));
    const r = R.resolve(direct || `${rec.given} ${rec.maiden}`.trim(), { birthYear: by, legacy: { given: rec.given, surnames: [rec.maiden], birthYear: by } });
    const mm = { confidence: r.cls, candidates: r.candidates.map((c) => c.p) };
    m[mm.confidence]++;
    const ids = mm.candidates.map((c) => c.id);
    match.push([n, mm.confidence === "exact" || mm.confidence === "probable" ? ids[0] : "", mm.confidence, mm.confidence === "ambiguous" ? ids.join(";") : ""]);
    const matched = mm.confidence === "exact" || mm.confidence === "probable";
    const p = matched ? mm.candidates[0] : null;
    if (mm.confidence === "probable" || mm.confidence === "ambiguous") {
      for (const c of mm.candidates) addReview(`form:${n}`, "match", `${rec.given} ${rec.maiden}`.trim(), c.display, c.id, mm.confidence, r.candidates.find((x) => x.p === c)?.why.join("+") || "");
    }
    if (mm.confidence === "none" || mm.confidence === "ambiguous") gap.push([`form:${n}`, "respondent", `${rec.given} ${rec.maiden}`.trim(), "", mm.confidence]);
    if (p) {
      for (const it of diffRespondent(rec, p, tree)) {
        d[it.status]++;
        if (it.status !== "same") addReview(`form:${n}`, it.kind, it.formValue, it.treeValue, p.id, mm.confidence, r.why);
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
        else if (allow.get(email) !== p.id) { em.allowlistMismatch++; addReview(`form:${n}`, "allowlist-conflict", allow.get(email), p.id, p.id, mm.confidence); }
      }
      invitees.push([email, matched ? p.id : "", matched ? p.display : "", onList ? "yes" : "no", matched ? (p.living ? "yes" : "no") : ""]);
    }
  }

  const facts = Object.fromEntries(FACT_STATUSES.map((s) => [s, 0]));
  const frows = [];
  for (const fk of factsKeys) parseFacts(await s3.getText(intake, fk)).forEach((f, i) => frows.push({ f, fk, i, group: f.source_ref ? `${fk}|${norm(f.source_ref)}` : "" }));
  // pass 1 without context; the people matched exactly in a source group then seed relation context for the group's other rows (layer E)
  const results = frows.map((x) => classifyFact(tree, x.f, R.resolve));
  const seeds = new Map();
  frows.forEach((x, j) => { if (x.group && results[j].cls === "exact") { if (!seeds.has(x.group)) seeds.set(x.group, new Map()); seeds.get(x.group).set(results[j].candidates[0].id, results[j].candidates[0]); } });
  let ctxRows = 0;
  frows.forEach((x, j) => {
    const sg = seeds.get(x.group);
    if (!sg || results[j].cls === "exact") return;
    const mine = new Set(results[j].candidates.map((p) => p.id));
    const rel = [...sg.values()].filter((p) => !mine.has(p.id)).map((person) => ({ person, kind: "any" }));
    if (!rel.length) return;
    ctxRows++;
    results[j] = classifyFact(tree, x.f, R.resolve, { rel, key: rel.map((r) => r.person.id).sort().join(";") });
  });
  // two source rows that give different days of the same death year are a conflict between sources, not an addition
  const byDeath = new Map();
  frows.forEach((x, j) => {
    const c = results[j];
    if (!/death|died|burial|buried/.test(norm(x.f.event)) || c.candidates.length !== 1 || !["same", "adds-death-date"].includes(c.status) || !hasDay(x.f.date_text)) return;
    const k = `${c.candidates[0].id}|${yearOfText(x.f.date_text)}`;
    if (!byDeath.has(k)) byDeath.set(k, []);
    byDeath.get(k).push(j);
  });
  let conflictSource = 0;
  for (const js of byDeath.values()) if (new Set(js.map((j) => norm(frows[j].f.date_text))).size > 1) for (const j of js) { results[j].status = "conflict-source"; conflictSource++; }
  const seenReview = new Map();
  frows.forEach((x, j) => {
    const c = results[j], f = x.f;
    facts[c.status]++;
    const src = `facts:${x.fk.split("/").pop()}:${x.i + 1}`;
    if (c.status !== "same") {
      const dk = `${x.group || src}|${c.key}|${c.status}`;
      const at = x.group ? seenReview.get(dk) : undefined;
      if (at !== undefined) { review[at][9]++; return; }
      if (x.group) seenReview.set(dk, review.length);
      addReview(src, `fact:${c.status}`, `${f.person_as_written} | ${f.event} | ${f.date_text}`.trim(), c.treeValue || c.candidates.map((p) => p.display).join("; "), c.candidates.map((p) => p.id).join(";"), c.status, c.why);
    }
    if (c.status === "new-person" || c.status === "no-match") gap.push([src, "fact", f.person_as_written, "", c.status]);
  });
  const factRows = frows.length;

  await Promise.all([
    s3.putText(intake, OUT + "match.csv", toCsv(match), "text/csv"),
    s3.putText(intake, OUT + "review.csv", toCsv(review), "text/csv"),
    s3.putText(intake, OUT + "invitees.csv", toCsv(invitees), "text/csv"),
    s3.putText(intake, OUT + "gap.csv", toCsv(gap), "text/csv"),
    s3.putText(intake, OUT + "allowlist-additions.json", JSON.stringify(additions, null, 2), "application/json"),
  ]);
  return { rows: rows.length, treePeople: tree.size, allowlistMissing, matched: m, diff: d, emails: em, facts: { rows: factRows, byStatus: facts }, reviewRows: rv, gapRows: gap.length - 1, names: { ...R.telemetry(), contextRows: ctxRows, conflictSource } };
}

async function runDecisions({ s3, env, event }) {
  const intake = bucketOf(env, "INTAKE_BUCKET");
  const reviewKey = event.reviewKey === undefined ? OUT + "review.csv" : key(event.reviewKey);
  const rows = parseCsv(await s3.getText(intake, reviewKey));
  const head = rows[0] || [];
  const iRow = head.indexOf("row"), iStatus = head.indexOf("status");
  if (iRow < 0) throw new IntakeError("review_header_mismatch");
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
