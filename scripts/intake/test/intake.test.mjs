import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseTsv, toCsv } from "../csv.mjs";
import { norm, tokenEq, givenScore, splitFullName, nameCompatible, yearOf } from "../names.mjs";
import { FIELDS, headerLooksRight, mapRow } from "../columns.mjs";
import { createHandler } from "../handler.mjs";
import { formCsv, HEADER, rowOf, seeded, ENV, secretStrings, csvOf, FORM_ROWS } from "./fixtures.mjs";

function run(s3, event) {
  const logs = [];
  const h = createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) });
  return h(event).then((res) => ({ res, logs }));
}
const noSecrets = (text) => { for (const s of secretStrings()) assert.ok(!text.includes(s), `leaked fixture string of length ${s.length}`); };

test("csv: quotes, doubled quotes, embedded newlines, CRLF, BOM", () => {
  const rows = parseCsv('﻿a,"b,1","c ""q"""\r\n"x\ny",,z\r\n');
  assert.deepEqual(rows, [["a", "b,1", 'c "q"'], ["x\ny", "", "z"]]);
  assert.deepEqual(parseTsv("a\tb\n1\t\n"), [["a", "b"], ["1", ""]]);
  assert.throws(() => parseCsv('a,"b'), (e) => e.code === "csv_unterminated_quote");
  assert.equal(toCsv([["=1+1", "a,b"]]), "'=1+1,\"a,b\"\r\n");
});

test("names: normalisation, nicknames, given scores, years", () => {
  assert.equal(norm("  Zoë O'Brien-Smith. "), "zoe obrien smith");
  assert.ok(tokenEq("bob", "robert") && tokenEq("m", "marie") && !tokenEq("ada", "ana"));
  assert.equal(givenScore("Ada Marie", "Ada Marie"), "full");
  assert.equal(givenScore("Ada", "Ada Marie"), "first");
  assert.equal(givenScore("Ada", "Ana"), "none");
  assert.deepEqual(splitFullName("Ada (Sample) Q Example Jr"), { given: ["ada", "q"], surname: "example", alt: ["sample"] });
  assert.ok(nameCompatible("Evan Example", "Evan", "Example") && !nameCompatible("Evan Other", "Evan", "Example"));
  assert.equal(yearOf("c. 1950s"), 1950);
  assert.equal(yearOf("no year"), null);
});

test("columns: header anchors and by-index mapping with fallbacks", () => {
  assert.ok(headerLooksRight(HEADER));
  assert.ok(!headerLooksRight(HEADER.slice(1)));
  const cells = Array(104).fill("");
  cells[34] = ""; cells[32] = " Spouse Fallback ";
  assert.equal(mapRow(cells).marriage1Spouse, "Spouse Fallback");
  for (const idxs of Object.values(FIELDS)) for (const i of idxs) assert.ok(i >= 0 && i < 104);
});

test("summarize: rows and filled counts only", async () => {
  const { res, logs } = await run(seeded(), { action: "summarize", formKey: "in/form.csv" });
  assert.equal(res.rows, 5);
  assert.equal(res.filled.email, 5);
  assert.equal(res.filled.child3Given, 1);
  assert.equal(res.filled.fatherName, 1);
  assert.equal(res.filled.nickname, 0);
  noSecrets(JSON.stringify(res)); noSecrets(logs.join("\n"));
});

test("match: confidences, diff classes, emails, outputs", async () => {
  const s3 = seeded();
  const { res, logs } = await run(s3, { action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"] });
  assert.deepEqual(res.matched, { exact: 1, probable: 1, ambiguous: 1, none: 2 });
  // birth year same; father name same, year conflict; mother name+year same; spouse same; children: same, conflict, new
  assert.deepEqual(res.diff, { same: 6, new: 1, conflict: 2, "adds-birth-year": 0 });
  assert.deepEqual(res.emails, { total: 4, matched: 2, alreadyOnAllowlist: 1, new: 1, allowlistMismatch: 0 });
  assert.deepEqual(res.facts.byStatus, { "adds-death-date": 1, same: 2, conflict: 0, "new-person": 1, ambiguous: 1, "no-match": 1, "other-event": 1, "conflict-source": 0 });
  assert.equal(res.facts.rows, 7);
  assert.equal(res.rules.dateNear, 1, "a death one year off the tree is date:near, counted, and same");
  const out = (k) => s3.store.get(`intake-test/out/${k}`);
  const additions = JSON.parse(out("allowlist-additions.json"));
  assert.deepEqual(additions, { "ada.sample@example.com": "I0001" });
  assert.match(out("match.csv"), /^row,grampsId,confidence,candidates\r\n1,I0001,exact,/);
  assert.match(out("invitees.csv"), /ivy@example.com,I0009,Ivy Lane,yes,yes/);
  assert.match(out("review.csv"), /child,Hana Example \(1982\),,I0001,exact,\r?\n?/);
  assert.match(out("review.csv"), /fact:adds-death-date/);
  assert.match(out("gap.csv"), /Hana Example/);
  assert.ok(!/accept/.test(out("review.csv")), "review status starts empty");
  noSecrets(JSON.stringify(res)); noSecrets(logs.join("\n"));
});

test("match never writes into the site bucket", async () => {
  const s3 = seeded();
  await run(s3, { action: "match", formKey: "in/form.csv", factsKeys: [] });
  const writes = [...s3.store.keys()].filter((k) => k.startsWith("site-test/") && !/person\/(index|graph)\.json$|config\/userGrampsID\.json$/.test(k));
  assert.deepEqual(writes, []);
});

test("decisions: accepted rows by number, and by status column", async () => {
  const s3 = seeded();
  await run(s3, { action: "match", formKey: "in/form.csv", factsKeys: [] });
  const { res, logs } = await run(s3, { action: "decisions", reviewKey: "out/review.csv", acceptedRows: [1, 2, 9999] });
  assert.equal(res.accepted, 2); assert.equal(res.unknownRows, 1);
  const acc = parseCsv(s3.store.get("intake-test/out/accepted.csv"));
  assert.equal(acc.length, 3); assert.equal(acc[1][7], "accept");
  noSecrets(JSON.stringify(res)); noSecrets(logs.join("\n"));
  const edited = parseCsv(s3.store.get("intake-test/out/review.csv"));
  edited[3][7] = "Accept";
  s3.store.set("intake-test/out/review-marked.csv", csvOf(edited));
  const r2 = await run(s3, { action: "decisions", reviewKey: "out/review-marked.csv" });
  assert.equal(r2.res.accepted, 1);
});

test("errors are code strings only and carry no value", async () => {
  const s3 = seeded();
  const bad = csvOf([HEADER.slice(0, 50), rowOf(FORM_ROWS[0]).slice(0, 50)]);
  s3.store.set("intake-test/in/bad.csv", bad);
  for (const [event, code] of [
    [{ action: "summarize", formKey: "in/bad.csv" }, "form_header_mismatch"],
    [{ action: "summarize", formKey: "in/missing.csv" }, "s3_not_found"],
    [{ action: "summarize", formKey: "../etc" }, "bad_key"],
    [{ action: "nope" }, "unknown_action"],
  ]) {
    const logs = [];
    await assert.rejects(createHandler({ s3, env: ENV, log: (x) => logs.push(x) })(event), (e) => { assert.equal(e.message, code); assert.equal(e.code, code); noSecrets(String(e.stack)); return true; });
    noSecrets(logs.join(""));
  }
  const s3b = seeded(); s3b.store.set("site-test/person/index.json", "{not json " + FORM_ROWS[0].given);
  await assert.rejects(createHandler({ s3: s3b, env: ENV, log: () => {} })({ action: "match", formKey: "in/form.csv" }), (e) => { assert.equal(e.message, "internal_error"); noSecrets(e.stack); return true; });
});

test("nothing in the module writes the event or a cell to the console", async () => {
  const seen = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => seen.push(a.join(" "));
  try {
    const h = createHandler({ s3: seeded(), env: ENV });
    await h({ action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"] });
    await h({ action: "summarize", formKey: "in/form.csv" });
  } finally { Object.assign(console, orig); }
  assert.ok(seen.length >= 2);
  noSecrets(seen.join("\n"));
  assert.ok(!seen.join("\n").includes("in/form.csv"), "the event payload is not logged");
});

test("allowlist: read from the config bucket; missing is empty and counted; other errors stay codes", async () => {
  const ok = await run(seeded(), { action: "match", formKey: "in/form.csv", factsKeys: [] });
  assert.equal(ok.res.allowlistMissing, 0);
  const s3 = seeded(); s3.store.delete("config-test/config/userGrampsID.json");
  const { res, logs } = await run(s3, { action: "match", formKey: "in/form.csv", factsKeys: [] });
  assert.equal(res.allowlistMissing, 1);
  assert.deepEqual(res.emails, { total: 4, matched: 2, alreadyOnAllowlist: 0, new: 2, allowlistMismatch: 0 });
  noSecrets(JSON.stringify(res)); noSecrets(logs.join("\n"));
  const denied = seeded(); const real = denied.getText;
  denied.getText = async (b, k) => { if (b === "config-test") { const { IntakeError } = await import("../errors.mjs"); throw new IntakeError("s3_get_failed"); } return real(b, k); };
  await assert.rejects(run(denied, { action: "match", formKey: "in/form.csv", factsKeys: [] }), (e) => e.code === "s3_get_failed");
  const noEnv = createHandler({ s3: seeded(), env: { INTAKE_BUCKET: "intake-test", SITE_BUCKET: "site-test" }, log: () => {} });
  await assert.rejects(noEnv({ action: "match", formKey: "in/form.csv" }), (e) => e.code === "config_bucket_unset");
  const site = seeded();
  await run(site, { action: "match", formKey: "in/form.csv", factsKeys: [] });
  assert.ok(![...site.store.keys()].some((k) => k.startsWith("site-test/config/")), "nothing is read from or written to site config/");
});
