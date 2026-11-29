// SYNTHETIC names and dates only (HFY-TSK-452): the four-part resolution key, pre-accepted resolved rows and headstone precedence.
import test from "node:test";
import assert from "node:assert/strict";
import { dateKey, parseDate } from "../dates.mjs";
import { parseCsv } from "../csv.mjs";
import { createHandler } from "../handler.mjs";
import { fakeS3, HEADER, csvOf, ENV } from "./fixtures.mjs";

const P = (id, given, surname, b, d) => ({ handle: "h" + id, grampsId: id, displayName: `${given} ${surname}`, givenName: given, surname, isLiving: d == null, birthYear: b, deathYear: d, sex: "u" });
const PEOPLE = [
  P("I0301", "Mina", "Vale", 1900, 1960), P("I0302", "Mina", "Vale", 1900, 1962),
  P("I0401", "Olin", "Brask", 1920, 1990), P("I0402", "Pia", "Brask", 1930, null), P("I0403", "Quen", "Tarn", 1940, 2000),
  P("I0501", "Tam", "Ollis", 1900, 1960), P("I0502", "Tam", "Ollis", 1900, 1960),
];
const HEAD = "source_kind\tsource_ref\tperson_as_written\trelation_hint\tevent\tdate_text\tdate_precision\tplace\tconfidence\tnote\n";
const F = (ref, who, ev, date, kind = "obit", prec = "") => [kind, ref, who, "", ev, date, prec, "", "", ""].join("\t");
const run = async (rows, extra = {}, more = {}) => {
  const s3 = fakeS3({ "intake-test/in/form.csv": csvOf([HEADER]), "intake-test/in/facts.tsv": HEAD + rows.join("\n") + "\n", ...more,
    "site-test/person/index.json": JSON.stringify({ people: PEOPLE.map(({ sex, ...r }) => r) }), "site-test/person/graph.json": JSON.stringify({ people: PEOPLE.map((p) => ({ id: p.grampsId, sex: p.sex })), unions: [] }), "config-test/config/userGrampsID.json": "{}" });
  const logs = [];
  const out = await createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) })({ action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"], ...extra });
  const table = (k) => { const [h, ...rs] = parseCsv(s3.store.get(`intake-test/out/${k}`)); return rs.map((r) => Object.fromEntries(h.map((c, i) => [c, r[i]]))); };
  return { out, s3, logs, review: table("review.csv"), amb: table("review-ambiguous.csv") };
};
const noValues = (o, logs) => { const t = JSON.stringify(o) + logs.join("\n"); for (const s of ["Mina", "Vale", "Olin", "Brask", "Pia", "Quen", "Tarn", "Ollis", "I0301", "I0401"]) assert.ok(!t.includes(s), s); };

test("dateKey: year/month/day with empty parts", () => {
  assert.equal(dateKey(parseDate("Feb 16 1899")), "1899/2/16");
  assert.equal(dateKey(parseDate("1937")), "1937//");
  assert.equal(dateKey(parseDate("March 1901")), "1901/3/");
  assert.equal(dateKey(parseDate("no date here")), "//");
  assert.equal(dateKey(parseDate("5/22/79")), "1879~1979/5/22");
});

test("rowKey column: four parts; two rows differing only in date resolve separately; the three-part key still covers both", async () => {
  const rows = [F("a", "Mina Vale", "birth", "1900"), F("a", "Mina Vale", "birth", "May 6 1900"), F("a", "Mina Vale", "birth", "1900", "obit")];
  const base = await run(rows);
  assert.equal(base.out.facts.byStatus.ambiguous, 3);
  assert.equal(base.amb.length, 2, "two distinct parsed dates are two review rows");
  assert.deepEqual(base.amb.map((r) => r.rowKey).sort(), ["facts.tsv:a|mina vale|birth|1900//", "facts.tsv:a|mina vale|birth|1900/5/6"]);
  assert.equal(base.amb.find((r) => r.rowKey.endsWith("1900//")).covers, "2");
  // a four-part key resolves only the row with that exact date
  const res = "rowKey,grampsId\r\nfacts.tsv:a|mina vale|birth|1900/5/6,I0302\r\n";
  const one = await run(rows, { resolutionsKey: "in/res.csv" }, { "intake-test/in/res.csv": res });
  assert.equal(one.out.resolutionsApplied, 1); assert.equal(one.out.resolutionsRows, 1); assert.equal(one.out.resolutionsUnknownKey, 0);
  assert.equal(one.out.facts.byStatus.ambiguous, 2); assert.equal(one.amb.length, 1);
  // a wrong date is an unknown key, not a match
  const wrong = await run(rows, { resolutionsKey: "in/res.csv" }, { "intake-test/in/res.csv": "rowKey,grampsId\r\nfacts.tsv:a|mina vale|birth|1900/5/7,I0302\r\n" });
  assert.equal(wrong.out.resolutionsApplied, 0); assert.equal(wrong.out.resolutionsUnknownKey, 1); assert.equal(wrong.out.resolutionsRows, 0);
  // the legacy three-part key matches every row of the group, string and event
  const legacy = await run(rows, { resolutionsKey: "in/res.csv" }, { "intake-test/in/res.csv": "rowKey,grampsId\r\nfacts.tsv:a|mina vale|birth,I0301\r\n" });
  assert.equal(legacy.out.resolutionsApplied, 1); assert.equal(legacy.out.resolutionsRows, 3); assert.equal(legacy.out.facts.byStatus.ambiguous, 0);
  // both: the four-part key wins for its row, the three-part key covers the rest
  const both = await run(rows, { resolutionsKey: "in/res.csv" }, { "intake-test/in/res.csv": "rowKey,grampsId\r\nfacts.tsv:a|mina vale|birth,I0301\r\nfacts.tsv:a|mina vale|birth|1900/5/6,I0302\r\n" });
  assert.equal(both.out.resolutionsApplied, 2); assert.equal(both.out.resolutionsRows, 3); assert.equal(both.out.resolutionsUnknownKey, 0);
  const ids = both.review.map((r) => r.candidate_id);
  assert.ok(ids.includes("I0302") && ids.includes("I0301"));
  noValues(both.out, both.logs);
});

test("resolved rows are pre-accepted, a conflict against the chosen person included, and counted", async () => {
  const rows = [F("b", "Mina Vale", "death", "1970"), F("c", "Mina Vale", "birth", "1900")];
  const res = "rowKey,grampsId\r\nfacts.tsv:b|mina vale|death,I0301\r\nfacts.tsv:c|mina vale|birth|1900//,none\r\n";
  const { out, review, amb } = await run(rows, { resolutionsKey: "in/res.csv" }, { "intake-test/in/res.csv": res });
  assert.equal(out.resolutionsAccepted, 2); assert.equal(out.resolutionsApplied, 2);
  assert.equal(amb.length, 0);
  assert.equal(review.length, 2);
  for (const r of review) { assert.equal(r.status, "accept"); assert.match(r.why, /resolution:accepted/); }
  assert.ok(review.some((r) => r.confidence === "conflict" && r.kind === "fact:conflict"), "the conflict label stays");
  assert.ok(review.some((r) => r.confidence === "new-person"), "none is accepted as a new person");
  const plain = await run(rows);
  assert.equal(plain.out.resolutionsAccepted, undefined);
  assert.ok(plain.review.every((r) => r.status === ""), "unresolved rows keep a blank status");
  noValues(out, []);
});

const STONE = (ref, who, ev, date, prec = "") => F(ref, who, ev, date, "cemetery", prec);

test("headstone: supersedes another source and the tree year; counted by label", async () => {
  const rows = [STONE("s1", "Olin Brask", "death", "1993"), F("o1", "Olin Brask", "death", "1987"), F("o2", "Olin Brask", "death", "1993")];
  const { out, review, logs } = await run(rows);
  assert.equal(out.headstoneSupersedes, 1); assert.equal(out.headstoneSuperseded, 1); assert.equal(out.headstoneSupersedesTree, 1);
  const stone = review.find((r) => r.source.endsWith(":1"));
  assert.equal(stone.status, "accept"); assert.match(stone.why, /headstone:supersedes\+headstone:supersedes-tree/); assert.equal(stone.confidence, "conflict", "the tree-diff label stays");
  const bad = review.find((r) => r.source.endsWith(":2"));
  assert.equal(bad.status, "reject"); assert.match(bad.why, /headstone:superseded/);
  assert.ok(!review.some((r) => r.source.endsWith(":3") && r.status), "a source that agrees with the stone is left blank");
  noValues(out, logs);
});

test("headstone: supersedes the tree year alone", async () => {
  const { out, review } = await run([STONE("s1", "Pia Brask", "birth", "1933")]);
  assert.deepEqual([out.headstoneSupersedes, out.headstoneSuperseded, out.headstoneSupersedesTree], [0, 0, 1]);
  assert.equal(review[0].status, "accept"); assert.match(review[0].why, /headstone:supersedes-tree/); assert.doesNotMatch(review[0].why, /headstone:supersedes\b(?!-)/); assert.equal(review[0].confidence, "conflict");
});

test("headstone: an unreadable stone, or one with no year, never supersedes", async () => {
  const rows = [STONE("s1", "Quen Tarn", "death", "1999", "unreadable"), STONE("s2", "Quen Tarn", "death", ""), F("o1", "Quen Tarn", "death", "2001")];
  const { out, review } = await run(rows);
  assert.deepEqual([out.headstoneSupersedes, out.headstoneSuperseded, out.headstoneSupersedesTree], [0, 0, 0]);
  assert.ok(review.every((r) => !["accept", "reject"].includes(r.status)));
});

test("headstone: an ambiguous match does not trigger; two stones that disagree do not supersede each other", async () => {
  const amb = await run([STONE("s1", "Tam Ollis", "birth", "1905"), F("o1", "Tam Ollis", "birth", "1902")]);
  assert.equal(amb.out.facts.byStatus.ambiguous, 2);
  assert.deepEqual([amb.out.headstoneSupersedes, amb.out.headstoneSuperseded, amb.out.headstoneSupersedesTree], [0, 0, 0]);
  const two = await run([STONE("s1", "Quen Tarn", "death", "1999"), STONE("s2", "Quen Tarn", "death", "2002"), F("o1", "Quen Tarn", "death", "2001")]);
  assert.deepEqual([two.out.headstoneSupersedes, two.out.headstoneSuperseded, two.out.headstoneSupersedesTree], [0, 0, 0]);
  assert.ok(two.review.every((r) => r.status === ""));
});

test("headstone: the option off", async () => {
  const rows = [STONE("s1", "Olin Brask", "death", "1991"), F("o1", "Olin Brask", "death", "1989")];
  const { out, review } = await run(rows, { headstonePrecedence: false });
  assert.deepEqual([out.headstoneSupersedes, out.headstoneSuperseded, out.headstoneSupersedesTree], [0, 0, 0]);
  assert.ok(review.every((r) => r.status === "" && !/headstone/.test(r.why)));
});
