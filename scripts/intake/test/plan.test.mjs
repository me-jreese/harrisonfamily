import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv } from "../csv.mjs";
import { createHandler } from "../handler.mjs";
import { pack, CAPS } from "../plan.mjs";
import { seeded, ENV, csvOf, secretStrings } from "./fixtures.mjs";

// SYNTHETIC rows only. Every name, id, date and source below is invented.
const HEAD = ["row", "source", "kind", "form_value", "tree_value", "candidate_id", "confidence", "status", "why", "covers", "rowKey"];
let n = 0;
const R = (source, kind, fv, tv, cid, status, why = "", rowKey = "") => [String(++n), source, kind, fv, tv, cid, "exact", status, why, "1", rowKey];
const A = "accept";
const REVIEW = [
  R("form:1", "match", "Pat Sample", "Pat Sample", "I0001", A),
  R("form:1", "birth_year", "1950", "", "I0001", A),
  R("form:1", "birth_year", "1951", "1950", "I0001", A),
  R("form:1", "father_name", "Carl Sample", "", "I0001", A),
  R("form:1", "mother_name", "Dora Hill", "Dora Hill Jr", "I0001", A),
  R("form:1", "father_year", "1921", "", "I0001", A),
  R("form:1", "spouse", "Evan Example", "", "I0001", A),
  R("form:1", "spouse", "Evan Example", "", "I0001", A, "spouse:in-tree-unlinked"),
  R("form:1", "spouse", "Sam Sample", "Sam Sample", "I0001", A, "alias:married-name"),
  R("form:1", "child", "Finn Example (1975)", "", "I0001", A),
  R("form:1", "child", "Gwen Example (1979)", "Gwen Example", "I0001", A),
  R("form:1", "allowlist-conflict", "I0002", "I0001", "I0001", A),
  R("form:2", "child", "Kid One (1990)", "", "I0004", A), R("form:2", "child", "Kid Two (1991)", "", "I0004", A), R("form:2", "child", "Kid Three (1992)", "", "I0004", A),
  R("form:2", "child", "Kid Four (1993)", "", "I0004", A), R("form:2", "child", "Kid Five (1994)", "", "I0004", A),
  R("facts:f1.tsv:1", "fact:adds-death-date", "Pat Sample | death | 12 May 1999", "", "I0001", A, "", "f1.tsv:r1|pat sample|death|1999/5/12"),
  R("facts:f1.tsv:2", "fact:adds-death-date", "Pat Sample | burial | 15 May 1999", "", "I0001", A, "", "f1.tsv:r2|pat sample|burial|1999/5/15"),
  R("facts:f1.tsv:3", "fact:other-event", "Pat Sample | burial | 15 May 1999", "1999", "I0001", A, "burial:after-death", "f1.tsv:r3|pat sample|burial|1999/5/15"),
  R("facts:f1.tsv:4", "fact:conflict", "Dee Hill | death | 1980", "1985", "I0003", A, "headstone:supersedes-tree", "f1.tsv:r4|dee hill|death|1980//"),
  R("facts:f1.tsv:5", "fact:conflict", "Dee Hill | death | 1983", "1985", "I0003", A, "headstone:superseded", "f2.tsv:r5|dee hill|death|1983//"),
  R("facts:f1.tsv:6", "fact:same", "Dee Hill | death | 1985", "1985", "I0003", A, "date:near"),
  R("facts:f1.tsv:7", "fact:other-event", "Pat Sample | birth | 1950", "", "I0001", A, "", "f1.tsv:r7|pat sample|birth|1950//"),
  R("facts:f1.tsv:8", "fact:other-event", "Pat Sample | marriage | 1972", "", "I0001", A, "", "f1.tsv:r8|pat sample|marriage|1972//"),
  R("facts:f1.tsv:9", "fact:other-event", "Pat Sample | residence | 1930", "", "I0001", A, "", "f1.tsv:r9|pat sample|residence|1930//"),
  R("facts:f1.tsv:10", "fact:new-person", "New Person | death | 1901", "", "", A, "", "f1.tsv:r10|new person|death|1901//"),
  R("facts:f1.tsv:11", "fact:new-person", "Other Person | death | 1902", "", "", A, "", "f1.tsv:r10|other person|death|1902//"),
  R("facts:f2.tsv:1", "fact:new-person", "Third Person | birth | 1903", "", "", A, "", "f2.tsv:r1|third person|birth|1903//"),
  R("facts:f2.tsv:2", "fact:no-match", "Nobody | death | ", "", "", A, "", "f2.tsv:r2|nobody|death|//"),
  R("manual", "merge-duplicate-person", "", "", "I0001;I0002", A, "manual:agent"),
  R("manual", "something free text", "", "", "I0001", A, "manual:agent"),
  R("form:3", "child", "Rejected Kid (2000)", "", "I0004", "reject"),
  R("form:3", "match", "Zed Zed", "", "I0009", ""),
];
const INVITEES = csvOf([["email", "grampsId", "display_name", "on_allowlist", "living"], ["a@example.com", "I0001", "Pat", "no", "yes"], ["b@example.com", "I0009", "Zed", "no", "yes"], ["c@example.com", "I0004", "Evan", "yes", "no"], ["d@example.com", "", "", "no", ""]]);

async function runPlan(extra = {}) {
  const s3 = seeded();
  s3.store.set("intake-test/out/review.csv", csvOf([HEAD, ...REVIEW]));
  s3.store.set("intake-test/out/invitees.csv", INVITEES);
  const logs = [];
  const res = await createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) })({ action: "plan", reviewKey: "out/review.csv", ...extra });
  return { s3, res, logs };
}

test("plan: classes, kinds and counts over synthetic review rows", async () => {
  const { res } = await runPlan();
  assert.equal(res.reviewRows, REVIEW.length);
  assert.equal(res.accepted, REVIEW.length - 2);
  assert.deepEqual(res.byClass, { noop: 4, "proposal-event": 5, "proposal-correction": 2, "new-relative": 8, "new-person-gramps": 3, "manual-gramps": 10, "allowlist-add": 1, "allowlist-hold": 1 });
  assert.equal(res.byClassKind["new-person-gramps"]["fact:new-person"], 3);
  assert.equal(res.byClassKind["new-relative"].child, 6);
  assert.equal(res.byClassKind["new-relative"].father_name, 1);
  assert.equal(res.byClassKind["new-relative"].spouse, 1);
  assert.deepEqual(res.newPersonBySourceFile, { "f1.tsv": { rows: 2, groups: 1 }, "f2.tsv": { rows: 1, groups: 1 } });
  assert.deepEqual(res.allowlist, { listed: 1, held: 1, inviteesMissing: 0 });
  assert.equal(res.planRows, res.accepted + 2);
});

test("plan: cap arithmetic", async () => {
  const { res } = await runPlan();
  assert.equal(res.proposalRows, 7);
  assert.equal(res.proposalEvents, 6, "the form's birth year and the fact's birth year are one planned Event with two citations");
  assert.equal(res.competingEvents, 1, "a birth of 1950 and a correction to 1951 for one person");
  assert.equal(res.sources, 6);
  assert.equal(res.submissions.sources, 1);
  assert.equal(res.submissions.events, 2, "13 new objects over a cap of 10 per submission");
  assert.equal(res.submissions.relationships, 5, "one parents, one spouse, one children request for the first anchor; five dated children need 2 requests (a Family plus 2 objects each, 10 at most)");
  assert.equal(res.submissions.total, 8);
  assert.deepEqual(res.caps, CAPS);
  assert.equal(res.over24hCap, Math.max(0, res.submissions.total - 50));
  assert.equal(res.daysAtCap, 1);
});

test("plan: pack respects ops and new-object caps", () => {
  assert.equal(pack(Array(5).fill({ ops: 3, nw: 2 })).submissions, 1);
  assert.equal(pack(Array(6).fill({ ops: 3, nw: 2 })).submissions, 2);
  assert.equal(pack(Array(20).fill({ ops: 30, nw: 1 })).submissions, 20);
  assert.deepEqual(pack([{ ops: 60, nw: 1 }, { ops: 1, nw: 11 }]), { submissions: 0, oversize: 2 });
});

test("plan: apply-plan.csv has planned rows only and the response carries no value", async () => {
  const { s3, res, logs } = await runPlan();
  const out = parseCsv(s3.store.get("intake-test/out/apply-plan.csv"));
  const col = (n) => out[0].indexOf(n);
  assert.equal(out.length - 1, res.planRows);
  assert.ok(out.slice(1).every((r) => r[col("state")] === "planned"));
  const by = (cls, kind) => out.slice(1).filter((r) => r[col("class")] === cls && (!kind || r[col("kind")] === kind));
  const birth = by("proposal-event", "birth_year")[0];
  assert.equal(birth[col("event_type")], "Birth"); assert.equal(birth[col("date_text")], "1950"); assert.equal(birth[col("precision")], "year");
  const death = by("proposal-event", "fact:adds-death-date").find((r) => r[col("event_type")] === "Death");
  assert.equal(death[col("date_text")], "1999-05-12"); assert.equal(death[col("precision")], "day"); assert.equal(death[col("source_key")], "f1.tsv:r1"); assert.equal(death[col("citation_page")], "r1");
  assert.ok(by("proposal-event", "fact:adds-death-date").some((r) => r[col("event_type")] === "Burial"));
  assert.ok(by("proposal-correction", "fact:conflict").some((r) => r[col("flags")].includes("headstone")));
  assert.equal(by("proposal-correction", "birth_year")[0][col("existing_value")], "1950");
  const kid = by("new-relative", "child")[0];
  assert.deepEqual([kid[col("person_id")], kid[col("relation")], kid[col("given")], kid[col("surname")], kid[col("birth_year")]], ["I0001", "child", "Finn", "Example", "1975"]);
  assert.equal(by("allowlist-add")[0][col("email")], "a@example.com");
  assert.equal(by("allowlist-hold")[0][col("reason")], "match-undecided");
  assert.ok(by("manual-gramps").some((r) => r[col("reason")] === "headstone-superseded-accepted"));
  assert.ok(by("manual-gramps").some((r) => r[col("reason")] === "manual:other"));
  assert.ok(by("noop").some((r) => r[col("reason")] === "burial-consistent"));
  // counts and labels only: no fixture name, id or email in the response or the logs
  const text = JSON.stringify(res) + logs.join("\n");
  for (const s of [...secretStrings(), "Pat", "Finn", "Kid", "Evan", "example.com", "Dee", "I0001", "I0004"]) assert.ok(!text.includes(s), `leaked fixture string of length ${s.length}`);
});

test("plan: writes only out/apply-plan.csv, never the site or config buckets", async () => {
  const { s3 } = await runPlan();
  const before = seeded();
  const written = [...s3.store.keys()].filter((k) => !before.store.has(k) && !["intake-test/out/review.csv", "intake-test/out/invitees.csv"].includes(k));
  assert.deepEqual(written, ["intake-test/out/apply-plan.csv"]);
  for (const k of before.store.keys()) if (/^(site|config)-test\//.test(k)) assert.equal(s3.store.get(k), before.store.get(k));
});

test("plan: a missing invitees file is counted, a bad key and a bad header are codes", async () => {
  const s3 = seeded();
  s3.store.set("intake-test/out/review.csv", csvOf([HEAD, ...REVIEW]));
  const h = createHandler({ s3, env: ENV, log: () => {} });
  const res = await h({ action: "plan" });
  assert.deepEqual(res.allowlist, { listed: 0, held: 0, inviteesMissing: 1 });
  await assert.rejects(h({ action: "plan", reviewKey: "../x" }), (e) => e.code === "bad_key");
  s3.store.set("intake-test/out/review.csv", "a,b\n1,2\n");
  await assert.rejects(h({ action: "plan" }), (e) => e.code === "review_header_mismatch");
});

// ---- plan columns (HFY-TSK-456): given, surname, event_type, date_text, precision, source_key and citation_page on every planned row. SYNTHETIC names only.
import { nameParts } from "../plan.mjs";

test("nameParts: surname-first, parenthesized maiden, all-caps, chains, honorifics, suffix, placeholder", () => {
  const p = (s) => { const { given, surname } = nameParts(s); return [given, surname]; };
  assert.deepEqual(p("Zeta, Alma Rose"), ["Alma Rose", "Zeta"]);
  assert.deepEqual(p("Alma Rose Zeta"), ["Alma Rose", "Zeta"]);
  assert.deepEqual(p("Alma (Quill) Zeta"), ["Alma", "Zeta"]);
  assert.deepEqual(p("Alma Zeta (Quill)"), ["Alma", "Zeta"]);
  assert.deepEqual(p("ALMA ROSE ZETA"), ["Alma Rose", "Zeta"]);
  assert.deepEqual(p("ZETA, ALMA"), ["Alma", "Zeta"]);
  assert.deepEqual(p("Zeta Quill, Alma"), ["Alma", "Zeta Quill"]);
  assert.deepEqual(p("Alma Zeta-Quill"), ["Alma", "Zeta-Quill"]);
  assert.deepEqual(p("Dr. Alma Zeta Jr."), ["Alma", "Zeta"]);
  assert.deepEqual(p("Zeta, Alma Jr"), ["Alma", "Zeta"]);
  assert.deepEqual(p("Alma O'Quill"), ["Alma", "O'Quill"]);
  assert.deepEqual(p("Alma Zeta (1950)"), ["Alma", "Zeta"]);
  assert.deepEqual(p("Alma"), ["Alma", ""]);
  assert.deepEqual(nameParts("Alma (Quill) Zeta").flags, ["name-alias"]);
  assert.ok(nameParts("Dr. Alma Zeta Jr.").flags.includes("name-suffix"));
  assert.deepEqual(p("none"), ["", ""]);
  assert.deepEqual(p(""), ["", ""]);
  assert.deepEqual(p("1950"), ["", ""]);
});

test("plan: new-person-gramps rows carry name, event, date text as written, precision and source for every shape", async () => {
  n = 1000;
  const NP = (str, ev, date, key) => R("facts:np.tsv:" + n, "fact:new-person", `${str} | ${ev} | ${date}`.trim(), "", "", A, "", key);
  const rows = [
    NP("Zeta, Alma Rose", "death", "12 May 1999", "np.tsv:r1|zeta alma rose|death|1999/5/12"),
    NP("Alma (Quill) Zeta", "born", "about 1901", "np.tsv:r2|alma quill zeta|born|1901//"),
    NP("BERT NOVA", "buried", "1902", "np.tsv:r3|bert nova|buried|1902//"),
    NP("Cora Vale", "marriage", "1930", "np.tsv:r4|cora vale|marriage|1930//"),
    NP("Dan Vale", "baptism", "1905", "np.tsv:r5|dan vale|baptism|1905//"),
    NP("Eli Wren", "death", "before 1950", "np.tsv:r6|eli wren|death|1950//"),
    NP("Fay Wren", "death", "1990", "np.tsv:r7|fay wren|death|1990//;np.tsv:r8|fay wren|death|1990//"),
  ];
  const s3 = seeded();
  s3.store.set("intake-test/out/review.csv", csvOf([HEAD, ...rows]));
  const res = await createHandler({ s3, env: ENV, log: () => {} })({ action: "plan", reviewKey: "out/review.csv" });
  const out = parseCsv(s3.store.get("intake-test/out/apply-plan.csv"));
  const col = (c) => out[0].indexOf(c);
  const get = (r, ...cs) => cs.map((c) => r[col(c)]);
  const r = out.slice(1);
  assert.equal(r.length, 7);
  assert.deepEqual(get(r[0], "class", "given", "surname", "event_type", "date_text", "precision", "source_key", "citation_page"), ["new-person-gramps", "Alma Rose", "Zeta", "Death", "12 May 1999", "day", "np.tsv:r1", "r1"]);
  assert.deepEqual(get(r[1], "given", "surname", "event_type", "date_text", "precision"), ["Alma", "Zeta", "Birth", "about 1901", "about"]);
  assert.ok(r[1][col("flags")].includes("name-alias"));
  assert.deepEqual(get(r[2], "given", "surname", "event_type", "date_text"), ["Bert", "Nova", "Burial", "1902"]);
  assert.deepEqual(get(r[3], "event_type", "precision"), ["Marriage", "year"]);
  assert.deepEqual(get(r[4], "event_type"), ["Other"]);
  assert.ok(r[4][col("flags")].includes("event-other"));
  assert.deepEqual(get(r[5], "date_text", "precision"), ["before 1950", "before"]);
  assert.deepEqual(get(r[6], "source_key", "citation_page"), ["np.tsv:r7;np.tsv:r8", "r7;r8"]);
  const g = res.planGaps["new-person-gramps"];
  assert.deepEqual(g, { rows: 7, given: 0, surname: 0, eventType: 0, dateText: 0 });
  const text = JSON.stringify(res);
  for (const x of ["Zeta", "Alma", "Nova", "Wren", "Vale"]) assert.ok(!text.includes(x), "response carries a name");
});

test("plan: proposal rows and relatives carry names, event, date and source; planGaps counts what is still empty", async () => {
  const { s3, res } = await runPlan();
  const out = parseCsv(s3.store.get("intake-test/out/apply-plan.csv"));
  const col = (c) => out[0].indexOf(c);
  const rows = out.slice(1);
  const death = rows.find((r) => r[col("kind")] === "fact:adds-death-date" && r[col("event_type")] === "Death");
  assert.deepEqual([death[col("given")], death[col("surname")]], ["Pat", "Sample"]);
  const dad = rows.find((r) => r[col("kind")] === "father_name");
  assert.deepEqual([dad[col("given")], dad[col("surname")], dad[col("source_key")], dad[col("citation_page")]], ["Carl", "Sample", "form", "form:1"]);
  assert.deepEqual(Object.keys(res.planGaps).sort(), Object.keys(res.byClass).sort());
  assert.equal(res.planGaps["new-relative"].given, 0);
  assert.equal(res.planGaps["new-relative"].surname, 0);
  assert.equal(res.planGaps["proposal-event"].eventType, 0);
  assert.equal(res.planGaps["proposal-event"].dateText, 0);
  assert.equal(res.planGaps["new-person-gramps"].rows, 3);
  assert.equal(res.planGaps["new-person-gramps"].given + res.planGaps["new-person-gramps"].surname + res.planGaps["new-person-gramps"].eventType + res.planGaps["new-person-gramps"].dateText, 0);
});

test("plan: a surname-first relative and a lone-token name", async () => {
  n = 2000;
  const rows = [R("form:9", "child", "Quill, Lena (1980)", "", "I0007", A), R("form:9", "spouse", "Moss", "", "I0007", A), R("form:9", "father_name", "MAX QUILL", "", "I0007", A)];
  const s3 = seeded();
  s3.store.set("intake-test/out/review.csv", csvOf([HEAD, ...rows]));
  const res = await createHandler({ s3, env: ENV, log: () => {} })({ action: "plan", reviewKey: "out/review.csv" });
  const out = parseCsv(s3.store.get("intake-test/out/apply-plan.csv"));
  const col = (c) => out[0].indexOf(c);
  assert.deepEqual(out.slice(1).map((r) => [r[col("given")], r[col("surname")], r[col("birth_year")]]), [["Lena", "Quill", "1980"], ["Moss", "", ""], ["Max", "Quill", ""]]);
  assert.equal(res.planGaps["new-relative"].surname, 1);
});

test("plan: manual rows carry the value the local apply step needs (related id, form value, other events, lone-word alias)", async () => {
  const { buildPlan: build, otherEventType, planCsvRows } = await import("../plan.mjs");
  const rec = (o) => ({ row: "1", status: "accept", why: "", rowKey: "", tree_value: "", form_value: "", candidate_id: "", source: "form:9", kind: "", ...o });
  const { rows } = build([
    rec({ source: "manual", kind: "merge-duplicate-person", candidate_id: "I0001;I0002" }),
    rec({ source: "manual", kind: "add-alias", candidate_id: "I0003", form_value: "Zorble" }),
    rec({ kind: "father_year", candidate_id: "I0004", form_value: "1931" }),
    rec({ kind: "mother_name", candidate_id: "I0005", tree_value: "Some Other", form_value: "Quilla Nomad" }),
    rec({ source: "facts:f.tsv:r1", kind: "fact:other-event", candidate_id: "I0006", form_value: "Pat Example | residence | 1940", rowKey: "f.tsv:r1|x" }),
  ], null);
  const by = (k) => rows.find((r) => r.kind === k);
  const merge = by("manual:merge-duplicate-person");
  assert.deepEqual([merge.person_id, merge.related_id], ["I0001", "I0002"]);
  const alias = by("manual:add-alias");
  assert.deepEqual([alias.given, alias.surname], ["", "Zorble"]);
  const fy = by("father_year");
  assert.deepEqual([fy.person_id, fy.relation, fy.form_value], ["I0004", "father", "1931"]);
  const mn = by("mother_name");
  assert.deepEqual([mn.cls, mn.relation, mn.given, mn.surname], ["manual-gramps", "mother", "Quilla", "Nomad"]);
  const ev = by("fact:other-event");
  assert.deepEqual([ev.cls, ev.person_id, ev.event_type, ev.date_text], ["manual-gramps", "I0006", "Residence", "1940"]);
  assert.equal(otherEventType("Census of 1940"), "Census");
  assert.equal(otherEventType("something odd"), "Other");
  const cells = planCsvRows(rows);
  assert.deepEqual(cells[0].slice(-2), ["related_id", "form_value"]);
});
