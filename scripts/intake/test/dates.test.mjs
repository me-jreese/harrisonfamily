// SYNTHETIC dates and names only (HFY-TSK-451). Every shape the date parser recognises, plus negative cases, plus the matcher's use of the evidence.
import test from "node:test";
import assert from "node:assert/strict";
import { parseDate, dateEvidence, pickYear, isWeak, SHAPES } from "../dates.mjs";
import { createHandler } from "../handler.mjs";
import { fakeS3, HEADER, csvOf, ENV } from "./fixtures.mjs";

const pick = (d) => [d.shapeLabel, d.year, d.month, d.day, d.precision];
const CASES = [
  ["1961 (6/29)", {}, ["year-paren-md", 1961, 6, 29, "day"]],
  ["Sept 14 1848", {}, ["month-day-year", 1848, 9, 14, "day"]],
  ["June 25(?) 1937", {}, ["month-day-year", 1937, 6, 25, "day"], { approx: true }],
  ["Jan 30 1929", {}, ["month-day-year", 1929, 1, 30, "day"]],
  ["10 16 1926", {}, ["mdy-numeric", 1926, 10, 16, "day"]],
  ["Sunday, September 26, 1966, 10 a.m.", {}, ["month-day-year", 1966, 9, 26, "day"]],
  ["Tuesday, Jan. 4, 2011", {}, ["month-day-year", 2011, 1, 4, "day"]],
  ["5/22/1879", {}, ["mdy-numeric", 1879, 5, 22, "day"]],
  ["22.5.1879", {}, ["dmy-numeric", 1879, 5, 22, "day"]],
  ["1900-05-02", {}, ["ymd-iso", 1900, 5, 2, "day"]],
  ["1950 (xx/xx)", {}, ["year-unknown-md", 1950, null, null, "year"]],
  ["1953 (volume 0, page 657)", {}, ["year-register", 1953, null, null, "year"]],
  ["c. 1880", {}, ["approx-year", 1880, null, null, "about"], { approx: true }],
  ["abt 1861", {}, ["approx-year", 1861, null, null, "about"], { approx: true }],
  ["ca. 1870", {}, ["approx-year", 1870, null, null, "about"], { approx: true }],
  ["before 1900", {}, ["before-year", 1900, null, null, "before"]],
  ["after 1900", {}, ["after-year", 1900, null, null, "after"]],
  ["March 1901", {}, ["month-year", 1901, 3, null, "month"]],
  ["the 3rd of May 1901", {}, ["ordinal-day-month-year", 1901, 5, 3, "day"]],
  ["14 Sept 1848", {}, ["day-month-year", 1848, 9, 14, "day"]],
  ["MCMXXVI", {}, ["roman-year", 1926, null, null, "year"]],
  ["1950-1952", {}, ["year-range", 1950, null, null, "about"], { approx: true }],
  ["1950s", {}, ["decade", 1950, null, null, "about"], { approx: true }],
  ["1936", {}, ["year", 1936, null, null, "year"]],
];
test("parseDate: every recognised shape", () => {
  for (const [text, ctx, want, extra] of CASES) {
    const d = parseDate(text, ctx);
    assert.deepEqual(pick(d), want, text);
    for (const [k, v] of Object.entries(extra || {})) assert.equal(d[k], v, `${text} ${k}`);
    assert.ok(SHAPES.includes(d.shapeLabel));
  }
  assert.ok(new Set(CASES.map((c) => c[2][0])).size >= 17, "the rest are below");
});

test("parseDate: 2-digit years stay ambiguous, ages derive weak years, census ages belong to named people", () => {
  const two = parseDate("5/22/79");
  assert.equal(two.shapeLabel, "mdy-2digit"); assert.equal(two.year, null); assert.deepEqual(two.alts, [1879, 1979]); assert.equal(two.month, 5);
  assert.equal(pickYear(two, 1881), 1879); assert.equal(pickYear(two, 1975), 1979);
  const a = parseDate("born 1936 (73 yrs old at 2009 note)", { event: "birth" });
  assert.deepEqual([a.year, a.age, a.ageAt, a.impliedBirth, a.derived, a.shapeLabel], [1936, 73, 2009, 1936, false, "year-age"]);
  const b = parseDate("about 1919 (age ~90 in 2009)");
  assert.deepEqual([b.year, b.approx, b.age, b.impliedBirth], [1919, true, 90, 1919]);
  const c = parseDate("1958 (age 88)", { event: "death" });
  assert.deepEqual([c.year, c.age, c.impliedBirth], [1958, 88, 1870]);
  assert.equal(parseDate("about 1861 (age about 65)").year, 1861);
  const e = parseDate("unknown (age 78)", { noteYear: 2009 });
  assert.deepEqual([e.shapeLabel, e.year, e.derived, e.precision, e.impliedBirth], ["derived-age", 1931, true, "about", 1931]);
  assert.equal(parseDate("unknown (age 78)").shapeLabel, "age-only");
  const cen = parseDate("1900 census: Jack 17, Hattie 16", { person: "John Quill" });
  assert.deepEqual([cen.shapeLabel, cen.year, cen.derived, cen.censusYear, cen.aliveYear], ["census-ages", 1883, true, 1900, 1900]);
  const other = parseDate("1900 census: Jack 17, Hattie 16", { person: "Ada Quill" });
  assert.deepEqual([other.shapeLabel, other.year, other.aliveYear], ["census-year", null, 1900]);
  assert.deepEqual([parseDate("1910 census").shapeLabel, parseDate("1910 census").aliveYear], ["census-year", 1910]);
  const twins = parseDate("1900 census: Jack 17, John 40", { person: "John Quill" });
  assert.equal(twins.year, null, "two matching first names derive nothing");
  assert.ok(isWeak(cen) && isWeak(e) && !isWeak(parseDate("1936")));
});

test("parseDate: negative cases", () => {
  for (const t of ["", "   ", "unknown", "hello world", "n/a", "MIX", "census", "1a2b", "year 12"]) {
    const d = parseDate(t);
    assert.equal(d.year, null, t); assert.equal(d.alts, null, t);
  }
  assert.equal(parseDate("").shapeLabel, "empty");
  assert.equal(parseDate("hello world").shapeLabel, "unparsed");
  assert.deepEqual(pick(parseDate("13/45/1900")), ["year", 1900, null, null, "year"], "an impossible month and day leave only the year");
  assert.equal(parseDate("Smarch 4 1900").month, null);
  assert.equal(parseDate("3/4/5").year, null);
});

test("dateEvidence: equal, near, derived, conflict, alive, range, none", () => {
  const p = { birthYear: 1890, deathYear: 1950, birthDate: { month: 9, day: 14 } };
  const L = (event, text, ctx) => dateEvidence(p, { event, date: parseDate(text, { event, ...ctx }) });
  assert.deepEqual(L("birth", "Sept 14 1890"), ["date:year-equal", "date:day-equal"]);
  assert.deepEqual(L("birth", "1891"), ["date:near"]);
  assert.deepEqual(L("birth", "1920"), ["date:conflict"]);
  assert.deepEqual(L("birth", "about 1892"), ["date:near"]);
  assert.deepEqual(L("birth", "about 1900"), ["date:weak-conflict"]);
  assert.deepEqual(L("birth", "unknown (age 20)", { noteYear: 1910 }), ["date:derived"]);
  assert.deepEqual(L("birth", "unknown (age 50)", { noteYear: 1910 }), ["date:weak-conflict"]);
  assert.deepEqual(L("death", "5/22/50"), ["date:year-equal"]);
  assert.deepEqual(L("death", "1870"), ["date:conflict"], "a death before the tree birth");
  assert.deepEqual(L("death", "before 1960"), ["date:range"]);
  assert.deepEqual(L("death", "1950 (age 60)"), ["date:year-equal", "date:derived"]);
  assert.deepEqual(L("other", "1910 census"), ["date:alive"]);
  assert.deepEqual(L("other", "1960 census"), ["date:conflict"]);
  assert.deepEqual(L("death", "unknown (age 70)", { noteYear: 2000 }), ["date:weak-conflict"], "the derived year of a death is not used, its implied birth is");
  assert.deepEqual(L("death", ""), ["date:none"]);
  assert.deepEqual(dateEvidence({ birthYear: null, deathYear: null }, { event: "death", date: parseDate("1950") }), ["date:none"]);
});

// ---- the matcher ----
const P = (id, given, surname, sex, b, d) => ({ handle: "h" + id, grampsId: id, displayName: `${given} ${surname}`, givenName: given, surname, isLiving: d == null, birthYear: b, deathYear: d, sex });
const PEOPLE = [P("I0101", "Bram", "Quill", "m", 1861, 1879), P("I0102", "Bram", "Quill", "m", 1890, 1950), P("I0103", "Bram", "Quill", "m", 1919, null), P("I0104", "Bram", "Quill", "m", 1936, null)];
const HEAD = "source_kind\tsource_ref\tperson_as_written\trelation_hint\tevent\tdate_text\tdate_precision\tplace\tconfidence\tnote\n";
const F = (ref, who, ev, date, note = "") => ["obit", ref, who, "", ev, date, "", "", "", note].join("\t");
const run = async (rows, extra = {}, more = {}) => {
  const s3 = fakeS3({ "intake-test/in/form.csv": csvOf([HEADER]), "intake-test/in/facts.tsv": HEAD + rows.join("\n") + "\n", ...more,
    "site-test/person/index.json": JSON.stringify({ people: PEOPLE.map(({ sex, ...r }) => r) }), "site-test/person/graph.json": JSON.stringify({ people: PEOPLE.map((p) => ({ id: p.grampsId, sex: p.sex })), unions: [] }), "config-test/config/userGrampsID.json": "{}" });
  const logs = [];
  const out = await createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) })({ action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"], ...extra });
  return { out, s3, logs };
};
const ROWS = [
  F("a", "Bram Quill", "birth", "Sept 14 1890"), F("b", "Bram Quill", "birth", "about 1919 (age ~90 in 2009)"), F("c", "Bram Quill", "death", "unknown (age 78)"),
  F("d", "Bram Quill", "birth", "1900 census: Bram 10, Hattie 16"), F("e", "Bram Quill", "death", "5/22/79"), F("f", "Bram Quill", "death", "no date here"),
  F("g", "Zeke Nobody", "death", "1990"), F("h", "Zeke Nobody", "death", "1990"),
];

test("facts: the date settles the ambiguity when exactly one candidate fits; the rest go to review-ambiguous.csv", async () => {
  const { out, s3, logs } = await run(ROWS);
  const by = out.facts.byStatus;
  assert.equal(by.same, 4, "a, b, d (derived census birth) and e (2-digit year) each pick one person");
  assert.equal(by.ambiguous, 2, "no usable date: c (a derived death year is no death date) and f");
  assert.equal(by["new-person"], 2);
  assert.equal(out.ambiguousRows, 1, "c and f share a name and an empty parsed date: one row, two covers");
  const amb = s3.store.get("intake-test/out/review-ambiguous.csv");
  assert.match(amb, /^row,source_group,string,event,parsed_date,candidate_ids,candidate_names,candidate_years,candidate_evidence,covers,rowKey\r\n/);
  assert.match(amb, /I0101;I0102;I0103;I0104/); assert.match(amb, /1861\/1879;1890\/1950;1919\/-;1936\/-/);
  assert.match(amb, /,2,[^,\r\n]+\r?\n/);
  const review = s3.store.get("intake-test/out/review.csv");
  assert.ok(!/ambiguous/.test(review), "no ambiguous row is written to review.csv");
  assert.equal(out.reviewRows, 1, "the two identical new-person rows from two sources are one row");
  assert.match(review, /,2,[^,\r\n]+\r?\n/, "covers counts both sources");
  const dt = out.dates;
  assert.ok(dt.strings >= 6 && dt.ambiguousResolved >= 4 && dt.gainedYear >= 1);
  assert.ok(dt.byShape["census-ages"].ambiguousResolved === 1 && dt.byShape["mdy-2digit"].ambiguousResolved === 1 && dt.byShape["month-day-year"].strings === 1);
  const text = JSON.stringify(out) + logs.join("\n");
  for (const s of ["Quill", "Bram", "Zeke", "Nobody", "Hattie", "I0101", "1890"]) assert.ok(!text.includes(s), s);
});

test("resolutions: a rowKey overrides the class; unknown keys and ids are counted", async () => {
  const res = "rowKey,grampsId\r\nfacts.tsv:c|bram quill|death,I0104\r\nfacts.tsv:f|bram quill|death,none\r\nfacts.tsv:zz|nobody|death,I0101\r\nfacts.tsv:a|bram quill|birth,I9999\r\n";
  const { out, s3 } = await run(ROWS, { resolutionsKey: "in/res.csv", compareLegacy: true }, { "intake-test/in/res.csv": res });
  assert.equal(out.resolutionsApplied, 2); assert.equal(out.resolutionsUnknownKey, 1); assert.equal(out.resolutionsUnknownId, 1); assert.equal(out.resolutionsRows, 2);
  assert.equal(out.ambiguousRows, 0); assert.equal(out.facts.byStatus.ambiguous, 0);
  assert.equal(out.facts.byStatus["new-person"], 3, "none means new-person");
  assert.equal(out.names.legacy.exactLost, 0);
  assert.equal(s3.store.get("intake-test/out/review-ambiguous.csv").trim().split("\r\n").length, 1);
  const noKey = await run(ROWS);
  assert.equal(noKey.out.resolutionsApplied, undefined);
  await assert.rejects(run(ROWS, { resolutionsKey: "in/bad.csv" }, { "intake-test/in/bad.csv": "a,b\r\n1,2\r\n" }), (e) => e.code === "resolutions_header_mismatch");
});
