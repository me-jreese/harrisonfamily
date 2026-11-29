// SYNTHETIC names only (HFY-TSK-450). The tree below is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { parseName } from "../namelayer.mjs";
import { buildTree } from "../tree.mjs";
import { makeResolver } from "../resolver.mjs";
import { diffRespondent } from "../match.mjs";
import { createHandler } from "../handler.mjs";
import { fakeS3, HEADER, rowOf, csvOf, ENV } from "./fixtures.mjs";

const P = (id, given, surname, sex, b, d) => ({ handle: "h" + id, grampsId: id, displayName: `${given} ${surname}`, givenName: given, surname, isLiving: d == null, birthYear: b, deathYear: d, sex });
const PEOPLE = [
  P("I0001", "Ada Marie", "Example", "f", 1950), P("I0002", "Evan", "Example", "m", 1948, 2004), P("I0003", "Kitty", "Dunn", "f", 1930), P("I0004", "Oliver", "Dunn", "m", 1928, 1999),
  P("I0005", "Finn", "Example", "m", null), P("I0006", "Gwen", "Example", "f", 1978), P("I0007", "Emmett", "Torrence", "m", 1900, 1970), P("I0008", "Nancy", "Harrison", "f", 1940),
  P("I0009", "Kathy Lynn", "Norwood", "f", 1960), P("I0010", "Ernest David", "Example", "m", 1925), P("I0011", "Robert", "Twin", "m", 1960), P("I0012", "Robert", "Twin", "m", 1960),
];
const INDEX = () => ({ people: PEOPLE.map(({ sex, ...r }) => r) });
const GRAPH = () => ({
  people: PEOPLE.map((p) => ({ id: p.grampsId, given: p.givenName, surname: p.surname, sex: p.sex })),
  unions: [{ partners: ["I0001", "I0002"], children: [{ id: "I0005", rel: "birth" }, { id: "I0006", rel: "birth" }] }, { partners: ["I0003", "I0004"], children: [] }],
});
const tree = () => buildTree(INDEX(), GRAPH());
const res = (s, o) => makeResolver(tree()).resolve(s, o);
const ids = (r) => r.candidates.map((c) => c.p.id).join(";");

test("parse: each pattern is recognised", () => {
  const pats = (s) => parseName(s).patterns;
  assert.ok(pats("Example, Ada Marie (Sr)").includes("surname-first") && pats("Example, Ada Marie (Sr)").includes("suffix"));
  assert.ok(pats("Ada Example (1978)").includes("paren-year") && parseName("Ada Example (1978)").parse.birthYear === 1978);
  assert.deepEqual(parseName("Marshall (Harrison), David").parse.alias, ["harrison"]);
  assert.deepEqual(parseName("Kitty (Mercer) Dunn").parse.alias, ["mercer"]);
  const rel = parseName("Amy (wife of Louis Watson)").parse;
  assert.deepEqual(rel.relation, { kind: "spouse", of: "louis watson" }); assert.equal(rel.sex, "f");
  assert.equal(parseName("Emma (spouse of Jake Torrence Jr.)").parse.relation.kind, "spouse");
  assert.equal(parseName("Louis (husband of Amy Watson)").parse.sex, "m");
  for (const note of ["(he)", "(her)", "(uncertain)"]) assert.ok(pats(`Ada Example ${note}`).includes("paren-note"));
  assert.ok(parseName("Oliver Dunn (Doc)").parse.nick.includes("doc"));
  assert.ok(pats("Nancy Torrence Harrison").includes("surname-chain"));
  assert.deepEqual(parseName("Mary Torrance/Torrence").parse.surn, [["torrance", "torrence"]]);
  assert.equal(parseName("ADA EXAMPLE").parse.first[0][0], "ada");
  assert.ok(pats("Kathy Lynn Norwood Norwood").includes("doubled-token"));
  assert.ok(pats("Jana Michelle Jana Michelle (1981)").includes("doubled-run"));
  for (const x of ["n/a", "na", "No", "----"]) assert.equal(parseName(x).kind, "placeholder");
  assert.ok(pats("Ada Example N/A").includes("trailing-placeholder"));
  assert.equal(parseName("I0042").kind, "id"); assert.equal(parseName("1978").kind, "year");
  assert.deepEqual(parseName("Joenathan \"None\" Example").parse.nick, ["none"]);
  const ini = parseName("P. B. Example"); assert.ok(ini.patterns.includes("initials")); assert.equal(ini.parse.first[0][0], "p");
  assert.ok(pats("Rev. Dr. Ada Example III").includes("honorific"));
  assert.equal(parseName("Ada (1961)").parse.givenOnly, true);
});

test("resolve: forms of one person land on the same id, with labelled evidence", () => {
  for (const s of ["Example, Ada Marie (Sr)", "ADA MARIE EXAMPLE", "Ada Marie Example Example", "Ada Marie Example Ada Marie Example"]) {
    const r = res(s, { birthYear: 1950 });
    assert.equal(r.cls, "exact", s); assert.equal(ids(r), "I0001");
    assert.match(r.why, /surname:exact\+given:exact\+birth:equal/);
  }
  assert.equal(res("Kitty (Mercer) Dunn").cls, "probable");
  const alias = res("Kitty (Dunn) Sample"); assert.equal(ids(alias), "I0003"); assert.match(alias.why, /surname:alias/);
  assert.equal(ids(res("Kitty Sample (Mercer) Dunn")), "I0003");
  assert.equal(ids(res("Nancy Torrence Harrison")), "I0008");
  assert.equal(ids(res("Emmett Torrance/Torrence")), "I0007");
  const sp = res("Emmitt Tarence (1900)"); assert.equal(sp.cls, "probable"); assert.match(sp.why, /surname:phonetic\+given:fuzzy\+birth:equal/);
  assert.equal(res("Kathy Lynn Norwood Norwood (1960)").cls, "exact");
  const ini = res("E D Example", { birthYear: 1925 }); assert.equal(ids(ini), "I0010"); assert.match(ini.why, /given:initial/);
  assert.equal(res("Ada Example (1960)").cls, "ambiguous", "a year conflict (2 to 15 years) is never an exact match");
  assert.equal(res("Ada Example (1990)").cls, "none", "more than 15 years apart drops the candidate");
});

test("resolve: never on a surname alone, ids are direct, a year or placeholder is no name", () => {
  for (const s of ["Example", "Example Example", "Greene", "(1978)"]) assert.equal(res(s).cls, "none", s);
  const d = res("i0003"); assert.equal(d.cls, "exact"); assert.equal(d.why, "id:direct"); assert.equal(ids(d), "I0003");
  assert.equal(res("1978").nonName, true); assert.equal(res("n/a").nonName, true);
  assert.equal(res("Robert Twin (1960)").cls, "ambiguous");
});

test("context: given-only names resolve through the surname column, the parent and a relation phrase", () => {
  const t = tree();
  const R = makeResolver(t);
  assert.equal(R.resolve("Gwen (1978)").cls, "none", "no surname and no context: nothing to match on");
  assert.equal(ids(R.resolve("Gwen (1978)", { hintSurnames: ["example"] })), "I0006");
  const ada = t.people.get("I0001");
  const viaCtx = R.resolve("Gwen", { ctx: { rel: [{ person: ada, kind: "child" }], key: "I0001" } });
  assert.equal(ids(viaCtx), "I0006"); assert.match(viaCtx.why, /relation:child/);
  const rel = R.resolve("Ada (wife of Evan Example)"); assert.equal(ids(rel), "I0001"); assert.match(rel.why, /relation:spouse/);
});

test("diff: a child matching a tree child with no birth year adds a year; given-only inherits the parents' surnames", () => {
  const t = tree(), ada = t.people.get("I0001");
  const items = diffRespondent({ child1Given: "Finn", child1Year: "1975", child2Given: "Gwen", child2Surname: "Other", child2Year: "1978", child3Given: "Hana", child3Year: "1982", marriage1Spouse: "Evan (Mercer) Example" }, ada, t);
  const kids = items.filter((x) => x.kind === "child").map((x) => x.status);
  assert.deepEqual(kids, ["adds-birth-year", "new", "new"], "given name + relation alone never matches a written surname that differs");
  assert.equal(items.find((x) => x.kind === "spouse").status, "same");
});

const run = async (facts, extra = {}) => {
  const s3 = fakeS3({ "intake-test/in/form.csv": csvOf([HEADER, ...(extra.rows || []).map(rowOf)]), "intake-test/in/facts.tsv": facts,
    "site-test/person/index.json": JSON.stringify(INDEX()), "site-test/person/graph.json": JSON.stringify(GRAPH()), "config-test/config/userGrampsID.json": "{}" });
  const logs = [];
  const out = await createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) })({ action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"], compareLegacy: extra.compareLegacy });
  return { out, s3, logs };
};
const HEAD = "source_kind\tsource_ref\tperson_as_written\trelation_hint\tevent\tdate_text\tdate_precision\tplace\tconfidence\tnote\n";
const tsv = (...r) => HEAD + r.map((x) => x.join("\t")).join("\n") + "\n";
const F = (ref, who, ev, date) => ["obit", ref, who, "", ev, date, "", "", "", ""];

test("facts: same death year is same, different days of it are same with day-differs; a matched person is never new-person", async () => {
  const f = tsv(F("r1", "Oliver Dunn (Doc)", "death", "12 May 1999"), F("r2", "DUNN, OLIVER", "death", "14 May 1999"), F("r3", "Evan Example", "death", "2004"),
    F("r4", "I0003", "death", "1990"), F("r5", "1978", "death", "1990"), F("r6", "Zed Sample", "death", "1990"), F("r7", "n/a", "death", "1990"));
  const { out, s3, logs } = await run(f, { compareLegacy: true });
  const by = out.facts.byStatus;
  assert.equal(by["conflict-source"], 0); assert.equal(by.same, 3); assert.equal(by["adds-death-date"], 1, "the person matched by id adds a death year");
  assert.equal(by["new-person"], 1); assert.equal(by["no-match"], 2);
  assert.equal(out.names.conflictSource, 0); assert.equal(out.rules.dayDiffers, 2);
  const review = s3.store.get("intake-test/out/review.csv");
  assert.match(review, /^row,source,kind,form_value,tree_value,candidate_id,confidence,status,why,covers,rowKey\r\n/);
  assert.match(review, /fact:same[^\n]*I0004,same,,surname:[^\n]*day-differs/);
  const tel = out.names;
  for (const k of ["distinctStrings", "classes", "patterns", "layers", "features", "residual", "nonName", "legacy"]) assert.ok(k in tel, k);
  assert.equal(tel.legacy.exactLost, 0);
  assert.deepEqual(Object.keys(tel.layers), ["normalizeParse", "candidates", "scoring", "context"]);
  assert.ok(tel.patterns["surname-first"] >= 1 && tel.features["id:direct"] === 1 && tel.nonName.placeholder === 1 && tel.nonName["bare-year"] === 1);
  const text = JSON.stringify(out) + logs.join("\n");
  for (const s of ["Oliver", "Dunn", "Evan", "Zed", "Sample", "Example", "I0003"]) assert.ok(!text.includes(s), s);
});

test("facts: a source group seeds relation context for a given-only row; duplicates fan out from one review row", async () => {
  const f = tsv(F("g1", "Ada Marie Example", "birth", "1950"), F("g1", "Finn", "birth", "1975"), F("g2", "Zed Sample", "death", "1990"), F("g2", "Zed Sample", "death", "1990"), F("g2", "ZED SAMPLE", "death", "1990"));
  const { out, s3 } = await run(f);
  assert.equal(out.names.contextRows, 1);
  assert.equal(out.facts.byStatus.same, 1); assert.equal(out.facts.byStatus["other-event"], 1); assert.equal(out.facts.byStatus["new-person"], 3);
  const rv = s3.store.get("intake-test/out/review.csv").split("\r\n").filter((l) => /new-person/.test(l));
  assert.equal(rv.length, 1); assert.match(rv[0], /,3,[^,]+$/);
});

test("form rows: a Gramps id cell is a direct reference", async () => {
  const { out } = await run(tsv(), { rows: [{ timestamp: "2026/01/01", email: "a@example.com", given: "Ada", maiden: "I0001", birthYear: "1950" }] });
  assert.equal(out.matched.exact, 1);
});
