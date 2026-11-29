// SYNTHETIC names, ids and years only (HFY-TSK-458). The tree: three generations of one family reusing the full name "Sam Marlow" with no suffix or middle name.
import test from "node:test";
import assert from "node:assert/strict";
import { buildTree } from "../tree.mjs";
import { makeResolver } from "../resolver.mjs";
import { classifyFact } from "../facts.mjs";
import { lifeCheck, ageCheck } from "../plausible.mjs";
import { parseDate } from "../dates.mjs";
import { createHandler } from "../handler.mjs";
import { fakeS3, HEADER, csvOf, ENV } from "./fixtures.mjs";

const P = (id, given, surname, sex, b, d) => ({ handle: "h" + id, grampsId: id, displayName: `${given} ${surname}`, givenName: given, surname, isLiving: d == null, birthYear: b, deathYear: d, sex });
const PEOPLE = [
  P("I1", "Sam", "Marlow", "m", 1850, 1920), P("I2", "Ruth", "Quill", "f", 1855, 1930), // generation 0
  P("I3", "Sam", "Marlow", "m", 1880, 1950), P("I4", "Edna", "Vale", "f", 1884, 1950), // generation 1
  P("I5", "Sam", "Marlow", "m", 1910, 1990), P("I6", "Lena", "Hart", "f", 1912, 2000), P("I7", "Tom", "Marlow", "m", 1913, 1980), // generation 2
  P("I8", "Ira", "Hart", "m", 1885, 1960), P("I9", "May", "Hart", "f", 1915, 2001), // Lena's father, Lena's sister
  P("I10", "Pat", "Orme", "m", 1890, 1960), P("I11", "Lou", "Orme", "m", 1895, 1937), P("I12", "Lou", "Orme", "m", 1915, 1937), // a second, unrelated family
];
const INDEX = () => ({ people: PEOPLE.map(({ sex, ...r }) => r) });
const GRAPH = (withGen) => ({
  people: PEOPLE.map((p) => ({ id: p.grampsId, given: p.givenName, surname: p.surname, sex: p.sex, ...(withGen && p.grampsId === "I5" ? { generation: 7, component: "A" } : {}) })),
  unions: [
    { partners: ["I1", "I2"], children: [{ id: "I3", rel: "birth" }] }, { partners: ["I3", "I4"], children: [{ id: "I5", rel: "birth" }, { id: "I7", rel: "birth" }] },
    { partners: ["I5", "I6"], children: [] }, { partners: ["I8"], children: [{ id: "I6", rel: "birth" }, { id: "I9", rel: "birth" }] },
  ],
});
const tree = (withGen = false) => buildTree(INDEX(), GRAPH(withGen));
const ids = (r) => r.candidates.map((c) => c.p.id).join(";");
const fact = (who, event, date, note = "") => ({ source_kind: "obit", source_ref: "r", person_as_written: who, relation_hint: "", event, date_text: date, date_precision: "", place: "", confidence: "", note });
const classify = (t, R, who, event, date) => classifyFact(t, fact(who, event, date), R.resolve);
const dateOf = (text, event) => ({ event, date: parseDate(text, { person: "x", noteYear: null, event }) });

test("generation: the graph's value is kept, a missing one is computed from the unions and a married-in family lines up with the spouse", () => {
  const t = tree(), g = (id) => t.people.get(id).generation;
  assert.deepEqual(["I1", "I3", "I5", "I6", "I7", "I8", "I9"].map(g), [0, 1, 2, 2, 2, 1, 2]);
  assert.equal(t.people.get("I1").component, t.people.get("I9").component);
  assert.notEqual(t.people.get("I1").component, t.people.get("I10").component, "unrelated families are different components");
  const kept = tree(true).people.get("I5");
  assert.equal(kept.generation, 7); assert.equal(kept.component, "A");
});

test("lifeCheck: lifespan windows, a burial may follow the death by one year, a death row is judged against the birth only", () => {
  const p = { birthYear: 1880, deathYear: 1950 }, only = (b, d) => ({ birthYear: b, deathYear: d });
  const L = (who, e, text) => lifeCheck(who, dateOf(text, e));
  assert.equal(L(p, "other", "1879"), "impossible"); assert.equal(L(p, "other", "1900"), "plausible"); assert.equal(L(p, "other", "1951"), "plausible", "a year after the death is allowed"); assert.equal(L(p, "other", "1952"), "impossible");
  const burial = (text) => lifeCheck(p, { ...dateOf(text, "death"), burial: true });
  assert.equal(burial("March 1951"), "plausible", "a burial a few months after the death, in the next year");
  assert.equal(burial("1952"), "impossible"); assert.equal(burial("1950"), "plausible");
  assert.equal(L(p, "death", "1952"), "plausible", "a death year that differs from the recorded death is a date conflict, not an impossible life");
  assert.equal(L(p, "death", "1879"), "impossible");
  assert.equal(L(p, "birth", "1952"), "impossible", "born after the recorded death"); assert.equal(L(p, "birth", "1885"), "plausible", "a birth year off the recorded birth is date evidence");
  assert.equal(L(only(1880, null), "other", "1995"), "impossible", "110-year window from the birth"); assert.equal(L(only(1880, null), "other", "1985"), "plausible");
  assert.equal(L(only(1880, null), "other", "1960"), "plausible");
  assert.equal(L(only(null, 1950), "other", "1830"), "impossible", "110-year window ending at the death"); assert.equal(L(only(null, 1950), "other", "1900"), "plausible");
  assert.equal(L(only(null, null), "other", "1900"), null);
  assert.equal(L(p, "other", "about 1952"), "plausible", "a weak date gets two years of room");
});

test("ageCheck: a parent is 14 to 60 years older than the child, spouses are within 25 years", () => {
  const q = { birthYear: 1890 };
  assert.equal(ageCheck({ birthYear: 1895 }, [{ person: q, kind: "child" }]), "implausible");
  assert.equal(ageCheck({ birthYear: 1915 }, [{ person: q, kind: "child" }]), null);
  assert.equal(ageCheck({ birthYear: 1951 }, [{ person: q, kind: "child" }]), "implausible");
  assert.equal(ageCheck({ birthYear: 1880 }, [{ person: q, kind: "parent" }]), "implausible");
  assert.equal(ageCheck({ birthYear: 1860 }, [{ person: q, kind: "parent" }]), null);
  assert.equal(ageCheck({ birthYear: 1912 }, [{ person: q, kind: "spouse" }]), null); assert.equal(ageCheck({ birthYear: 1916 }, [{ person: q, kind: "spouse" }]), "implausible");
  assert.equal(ageCheck({ birthYear: null }, [{ person: q, kind: "child" }]), null);
});

test("same name told apart by years: only one of three Sam Marlow can have lived into 1960", () => {
  const t = tree(), R = makeResolver(t);
  const c = classify(t, R, "Sam Marlow", "marriage", "1960");
  assert.equal(c.status, "other-event"); assert.deepEqual(c.candidates.map((p) => p.id), ["I5"]);
  assert.match(c.why, /life:plausible/); assert.match(c.why, /sameName:resolved-by-years/);
  const tel = R.telemetry();
  assert.equal(tel.lifeImpossible, 2); assert.deepEqual(tel.sameNameResolved, { years: 1, relation: 0, generation: 0 }); assert.equal(tel.sameNameTies, 0);
});

test("same name told apart by a stated relation: the child of the grandfather is the father", () => {
  const t = tree(), R = makeResolver(t);
  const r = R.resolve("Sam Marlow", { ctx: { rel: [{ person: t.people.get("I1"), kind: "child" }], key: "I1" } });
  assert.equal(ids(r), "I3"); assert.match(r.why, /relation:child/); assert.match(r.why, /gen:match/); assert.match(r.why, /sameName:resolved-by-relation/);
  assert.equal(R.telemetry().sameNameResolved.relation, 1); assert.equal(R.telemetry().genMatch, 1);
});

test("same name told apart by generation: a person of generation 2 in the same source group rules out the grandfather", () => {
  const t = tree(), R = makeResolver(t);
  const r = R.resolve("Sam Marlow", { ctx: { rel: [{ person: t.people.get("I9"), kind: "any" }], key: "I9" } });
  assert.equal(ids(r), "I5"); assert.match(r.why, /gen:match/); assert.match(r.why, /sameName:resolved-by-generation/);
  assert.doesNotMatch(r.why, /relation:/, "the seed is no relative of any Sam Marlow, so only the generation speaks");
  const tel = R.telemetry();
  assert.equal(tel.genConflict, 1, "the grandfather, two generations away"); assert.equal(tel.genMatch, 1); assert.equal(tel.sameNameResolved.generation, 1);
});

test("same name tie: two survivors with equal evidence stay ambiguous and are counted", () => {
  const t = tree(), R = makeResolver(t);
  const c = classify(t, R, "Sam Marlow", "marriage", "1930");
  assert.equal(c.status, "ambiguous"); assert.deepEqual(c.candidates.map((p) => p.id).sort(), ["I3", "I5"], "the grandfather died in 1920");
  const tel = R.telemetry();
  assert.equal(tel.sameNameTies, 1); assert.equal(tel.lifeImpossible, 1); assert.equal(tel.classes.ambiguous, 1);
  assert.equal(R.resolve("Sam Marlow").cls, "ambiguous", "no context at all: three equal candidates");
});

test("a burial a few months after the death is plausible; a burial years later rules the person out", () => {
  const t = tree(), R = makeResolver(t);
  const ok = classify(t, R, "Edna Vale", "burial", "January 1951");
  assert.deepEqual(ok.candidates.map((p) => p.id), ["I4"]); assert.match(ok.why, /life:plausible/);
  const late = classify(t, R, "Edna Vale", "burial", "1954");
  assert.deepEqual(late.candidates, []); assert.equal(late.status, "new-person"); assert.equal(R.telemetry().lifeImpossible, 1);
});

test("age gap: a 1937 death of a child of a parent born 1890 is not the Lou born in 1895", () => {
  const t = tree(), R = makeResolver(t);
  const c = classify(t, R, "Lou Orme (son of Pat Orme)", "death", "1937");
  assert.deepEqual(c.candidates.map((p) => p.id), ["I12"]); assert.match(c.why, /sameName:resolved-by-relation/);
  assert.equal(R.telemetry().ageImplausible, 1);
  const plain = classify(t, makeResolver(t), "Lou Orme", "death", "1937");
  assert.equal(plain.status, "ambiguous", "without the stated relation both Lou Orme died in 1937");
});

test("legacy comparison: an exact match lost only to the new rules is rulesDemoted, never a lost exact", () => {
  const t = tree(), R = makeResolver(t, { compareLegacy: true });
  const r = R.resolve("Edna Vale", { birthYear: 1884, dateEv: dateOf("1953", "other"), legacy: { given: "Edna", surnames: ["Vale"], birthYear: 1884 } });
  assert.equal(r.cls, "none");
  const tel = R.telemetry();
  assert.equal(tel.rulesDemoted, 1); assert.equal(tel.legacy.exact, 1); assert.equal(tel.legacy.exactLost, 0); assert.equal(tel.legacy.transitions["exact>none"], 1);
});

test("handler: the response carries the new counts and no value", async () => {
  const HEAD = "source_kind\tsource_ref\tperson_as_written\trelation_hint\tevent\tdate_text\tdate_precision\tplace\tconfidence\tnote\n";
  const facts = HEAD + [["r1", "Sam Marlow", "marriage", "1960"], ["r2", "Sam Marlow", "marriage", "1930"]].map(([r, w, e, d]) => ["obit", r, w, "", e, d, "", "", "", ""].join("\t")).join("\n") + "\n";
  const s3 = fakeS3({ "intake-test/in/form.csv": csvOf([HEADER]), "intake-test/in/facts.tsv": facts, "site-test/person/index.json": JSON.stringify(INDEX()), "site-test/person/graph.json": JSON.stringify(GRAPH(false)), "config-test/config/userGrampsID.json": "{}" });
  const logs = [];
  const out = await createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) })({ action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"], compareLegacy: true });
  assert.equal(out.rules.lifeImpossible, 3); assert.deepEqual(out.rules.sameNameResolved, { years: 1, relation: 0, generation: 0 }); assert.equal(out.rules.sameNameTies, 1);
  for (const k of ["genMatch", "genConflict", "ageImplausible", "yearGapDropped"]) assert.equal(typeof out.rules[k], "number", k);
  assert.equal(out.names.sameNameTies, 1); assert.equal(typeof out.rulesDemoted, "number");
  const text = JSON.stringify(out) + logs.join("\n");
  for (const s of ["Sam", "Marlow", "Edna", "Vale", "I5"]) assert.ok(!text.includes(s), s);
});
