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
