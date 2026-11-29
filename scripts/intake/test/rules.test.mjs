// SYNTHETIC names, ids and dates only (HFY-TSK-453): the initial rule, surname evidence, the year gap, burial vs death, placeholders, spouse rows,
// duplicate persons and manual rows. Every name below is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { buildTree } from "../tree.mjs";
import { makeResolver } from "../resolver.mjs";
import { diffRespondent } from "../match.mjs";
import { parseCsv } from "../csv.mjs";
import { createHandler } from "../handler.mjs";
import { fakeS3, HEADER, rowOf, csvOf, ENV } from "./fixtures.mjs";

const P = (id, given, surname, sex, b, d) => ({ handle: "h" + id, grampsId: id, displayName: `${given} ${surname}`, givenName: given, surname, isLiving: d == null, birthYear: b, deathYear: d, sex });
const PEOPLE = [
  P("I0601", "Jeanette L", "Marsh", "f", 1950), P("I0602", "Mary J", "Orrin", "f", 1960),
  P("I0600", "Hugh", "Ellery", "m", 1910), P("I0611", "William", "Ellery", "m", 1940), P("I0612", "Anna", "Ellery", "f", 1942), P("I0613", "Beth", "Tarn", "f", 1941),
  P("I0621", "Dara", "Voss", "f", 1950), P("I0622", "Elan", "Pryor", "m", 1930, 2000), P("I0623", "Ines", "Pryor", "f", 1940),
  P("I0631", "Hale", "Orrin", "m", 1930, 1999),
  P("I0641", "Gideon", "Johnson", "m", 1945), P("I0642", "Karen", "White", "f", 1947), P("I0643", "Lorna", "Quade", "f", 1949), P("I0644", "Mace", "Wren", "m", 1946), P("I0645", "Nora", "Fenn", "f", 1948),
  P("I0651", "Nell", "Ashby", "f", 1960), P("I0652", "Nell", "Caldwell", "f", 1960), P("I0653", "Pru", "Dane", "f", 1970), P("I0654", "Pru", "Dane", "f", 1970), P("I0655", "Rex", "Fole", "m", 1980), P("I0656", "Rex", "Fole", "m", 1980),
  P("I0657", "Sol", "Vance", "m", 1955), P("I0658", "Tia", "Roe", "f", 1958),
];
const INDEX = () => ({ people: PEOPLE.map(({ sex, ...r }) => r) });
const GRAPH = () => ({
  people: PEOPLE.map((p) => ({ id: p.grampsId, given: p.givenName, surname: p.surname, sex: p.sex })),
  unions: [
    { partners: ["I0611", "I0613"], children: [] },
    { partners: ["I0600"], children: [{ id: "I0611", rel: "birth" }, { id: "I0612", rel: "birth" }] },
    { partners: ["I0641", "I0642"], children: [] },
    { partners: ["I0644", "I0645"], children: [] },
    { partners: ["I0652", "I0657"], children: [{ id: "I0658", rel: "birth" }] },
    { partners: ["I0654", "I0658"], children: [] },
  ],
});
const tree = () => buildTree(INDEX(), GRAPH());
const ids = (r) => r.candidates.map((c) => c.p.id).join(";");
const HEAD = "source_kind\tsource_ref\tperson_as_written\trelation_hint\tevent\tdate_text\tdate_precision\tplace\tconfidence\tnote\n";
const F = (ref, who, ev, date, kind = "obit") => [kind, ref, who, "", ev, date, "", "", "", ""].join("\t");
const run = async (facts, extra = {}, more = {}) => {
  const { rows = [], allow = {}, ...ev } = extra;
  const s3 = fakeS3({ "intake-test/in/form.csv": csvOf([HEADER, ...rows.map(rowOf)]), "intake-test/in/facts.tsv": HEAD + facts.join("\n") + "\n", ...more,
    "site-test/person/index.json": JSON.stringify(INDEX()), "site-test/person/graph.json": JSON.stringify(GRAPH()), "config-test/config/userGrampsID.json": JSON.stringify(allow) });
  const logs = [];
  const out = await createHandler({ s3, env: ENV, log: (x) => logs.push(String(x)) })({ action: "match", formKey: "in/form.csv", factsKeys: ["in/facts.tsv"], ...ev });
  const table = (k) => { const [h, ...rs] = parseCsv(s3.store.get(`intake-test/out/${k}`)); return rs.map((r) => Object.fromEntries(h.map((c, i) => [c, r[i]]))); };
  return { out, s3, logs, review: table("review.csv"), dups: table("dup-persons.csv") };
};
const noValues = (o, logs) => { const t = JSON.stringify(o) + logs.join("\n"); for (const s of ["Marsh", "Orrin", "Ellery", "Voss", "Pryor", "Johnson", "Quade", "Ashby", "Caldwell", "Jeanette", "Lafayette", "I0601", "I0651"]) assert.ok(!t.includes(s), s); };

test("initial rule: only the form's own single-letter given token is an initial; a candidate's middle initial never matches", () => {
  const R = makeResolver(tree());
  assert.equal(R.resolve("Lafayette Marsh").cls, "none", "Lafayette must not match Jeanette L via the L");
  assert.equal(R.resolve("Jamaal Orrin").cls, "none", "Jamaal must not match Mary J via the J");
  const ini = R.resolve("J Marsh", { birthYear: 1950 }); assert.equal(ids(ini), "I0601"); assert.match(ini.why, /given:initial/);
  assert.equal(R.resolve("Jeanette Marsh").cls !== "none", true);
});

test("surname evidence: given name + relation alone is never a match; a given-name-only string still leans on the relation", () => {
  const t = tree(), anna = t.people.get("I0612"), beth = t.people.get("I0613");
  const R = makeResolver(t);
  const sib = { ctx: { rel: [{ person: anna, kind: "any" }], key: "a" } };
  assert.equal(R.resolve("Bill Smith", sib).cls, "none", "nickname + sibling, surname differs");
  assert.equal(ids(R.resolve("Bill", sib)), "I0611", "no surname in the string: the relation carries it");
  assert.equal(ids(R.resolve("Bill Ellery", sib)), "I0611");
  const sp = { ctx: { rel: [{ person: beth, kind: "any" }], key: "b" } };
  assert.equal(R.resolve("William Quill", sp).cls, "none", "same given + spouse may not compensate for a different surname");
  assert.equal(R.resolve("William Quill (wife of Beth Tarn)").cls, "none");
});

test("year gap: more than 15 years drops the candidate, 2 to 15 stays a conflict, exactly 1 is date:near and same; counted", async () => {
  const R = makeResolver(tree());
  assert.equal(R.resolve("Dara Voss", { birthYear: 1966 }).cls, "none");
  assert.equal(R.resolve("Dara Voss", { birthYear: 1965 }).cls, "ambiguous", "15 years is still a conflict");
  assert.equal(R.resolve("Dara Voss", { birthYear: 1952 }).cls, "ambiguous");
  assert.equal(R.telemetry().yearGapDropped, 1);
  const { out, review, logs } = await run([F("a", "Elan Pryor", "death", "2001"), F("b", "Elan Pryor", "death", "2002"), F("c", "Elan Pryor", "death", "2015"), F("d", "Elan Pryor", "death", "2018")]);
  const by = out.facts.byStatus;
  assert.equal(by.same, 1); assert.equal(by.conflict, 2); assert.equal(by["new-person"], 1);
  assert.equal(out.rules.dateNear, 1); assert.equal(out.rules.yearGapDropped, 1);
  assert.ok(review.some((r) => r.kind === "fact:same" && /date:near/.test(r.why)), "the near row carries its label");
  assert.ok(!review.some((r) => r.kind === "fact:conflict" && /2018/.test(r.form_value)));
  noValues(out, logs);
});

test("burial vs death: a burial is never compared with a death; across years only the tree-less person conflicts; day-differs is same", async () => {
  const rows = [
    F("a", "Hale Orrin", "death", "May 2 1999"), F("b", "Hale Orrin", "burial", "May 9 1999"), F("c", "Hale Orrin", "death", "May 3 1999"),
    F("a", "Hale Orrin", "burial", "Jan 4 2000"), F("z", "Hale Orrin", "death", "Dec 28 1999"),
    F("d", "Ines Pryor", "death", "1990"), F("e", "Ines Pryor", "death", "1993"), F("f", "Ines Pryor", "burial", "1991"),
  ];
  const { out, review, logs } = await run(rows);
  const by = out.facts.byStatus;
  assert.equal(by["conflict-source"], 2, "two death years for the person with no tree death; her burial is not compared with them");
  assert.equal(out.names.conflictSource, 2);
  assert.equal(out.rules.dayDiffers, 3); assert.equal(out.rules.burialConsistent, 2, "May 9 is 7 days after May 2, Jan 4 is 7 days after Dec 28");
  assert.equal(by.same, 5); assert.equal(by.conflict, 0); assert.equal(by["adds-death-date"], 1);
  const day = review.filter((r) => /day-differs/.test(r.why));
  assert.equal(day.length, 3); assert.ok(day.every((r) => r.kind === "fact:same"));
  assert.ok(review.filter((r) => r.kind === "fact:conflict-source").length === 2);
  noValues(out, logs);
});

test("placeholders: 'no', 'none', 'not married', 'n a', 'unknown', 'single', 'nobody', 'nil' are no name anywhere, and produce no rows", async () => {
  const R = makeResolver(tree());
  for (const s of ["no", "None", "Not married", "N/A", "n.a.", "Unknown", "SINGLE", "nobody", "Nil"]) assert.equal(R.resolve(s).nonName, true, s);
  assert.equal(R.telemetry().nonName.placeholder, 9);
  const row = { timestamp: "2026/01/01", email: "x@example.com", given: "Dara", maiden: "Voss", birthYear: "1950", marriage1Spouse: "Not married", marriage2Spouse: "No", child1Given: "None", child2Given: "n/a", fatherName: "Nobody", motherMaiden: "Single" };
  const { out, review, logs } = await run([F("a", "None", "death", "1990")], { rows: [row] });
  assert.deepEqual(out.diff, { same: 1, new: 0, conflict: 0, "adds-birth-year": 0 });
  assert.equal(review.filter((r) => /^form:/.test(r.source)).length, 0);
  assert.equal(out.names.nonName.placeholder, 6); assert.equal(out.facts.byStatus["no-match"], 1);
  noValues(out, logs);
});

test("spouse rows: matched on their own, with the married name; new when not in the tree; conflict only for a different recorded spouse in the slot", () => {
  const t = tree(), gid = t.people.get("I0641");
  const sp = (rec) => diffRespondent(rec, gid, t).filter((x) => x.kind === "spouse");
  const married = sp({ marriage1Spouse: "Karen Johnson" });
  assert.deepEqual(married.map((x) => [x.status, x.why]), [["same", "alias:married-name"]]);
  assert.deepEqual(sp({ marriage1Spouse: "Karen White" }).map((x) => [x.status, x.why]), [["same", ""]]);
  assert.deepEqual(sp({ marriage1Spouse: "Karen" }).map((x) => x.status), ["same"]);
  assert.deepEqual(sp({ marriage1Spouse: "Karen Johnson", marriage2Spouse: "Zia Johnson" }).map((x) => x.status), ["same", "new"], "a second marriage the tree does not hold is new");
  assert.deepEqual(sp({ marriage1Spouse: "Zia Johnson" }).map((x) => x.status), ["conflict"], "a different spouse in a slot the tree records");
  assert.equal(sp({ marriage1Spouse: "Karen Zeller" })[0].status, "conflict", "a surname that is neither the respondent's nor hers is a different person");
  const lone = diffRespondent({ marriage1Spouse: "Lorna Quade" }, t.people.get("I0643"), t);
  assert.deepEqual(lone.map((x) => x.status), ["new"]);
  const unlinked = diffRespondent({ marriage1Spouse: "Lorna Quade" }, t.people.get("I0644"), t).filter((x) => x.kind === "spouse");
  assert.deepEqual(unlinked.map((x) => [x.status, x.why]), [["conflict", "spouse:in-tree-unlinked"]], "in the tree, but not this respondent's spouse");
});

test("spouse rows through the handler: married name is counted and shown in why", async () => {
  const row = { timestamp: "2026/01/01", email: "g@example.com", given: "Gideon", maiden: "Johnson", birthYear: "1945", marriage1Spouse: "Karen Johnson" };
  const { out, review, logs } = await run([], { rows: [row] });
  assert.equal(out.matched.exact, 1); assert.equal(out.rules.spouseMarriedName, 1); assert.equal(out.diff.new, 0);
  assert.ok(review.some((r) => r.kind === "spouse" && /alias:married-name/.test(r.why) && r.status === ""));
  noValues(out, logs);
});

test("duplicate persons: same given tokens and birth year with different surnames, or one with no relatives; allowlist-dup", async () => {
  const row = { timestamp: "2026/01/01", email: "n@example.com", given: "Nell", maiden: "Caldwell", birthYear: "1960" };
  const row2 = { timestamp: "2026/01/02", email: "s@example.com", given: "Sol", maiden: "Vance", birthYear: "1955" };
  const { out, dups, review, logs, s3 } = await run([], { rows: [row, row2], allow: { "n@example.com": "I0651", "s@example.com": "I0658" } });
  assert.equal(out.dupPersons, 2);
  const pair = (a, b) => dups.find((d) => d.idA === a && d.idB === b);
  assert.equal(pair("I0651", "I0652").reason, "surname-differs+one-isolated"); assert.equal(pair("I0653", "I0654").reason, "one-isolated");
  assert.equal(pair("I0653", "I0654").partnersB, "1"); assert.equal(pair("I0653", "I0654").partnersA, "0");
  assert.ok(!dups.some((d) => d.idA === "I0655"), "two isolated records with one surname are twins, not duplicates");
  assert.match(s3.store.get("intake-test/out/dup-persons.csv"), /^idA,idB,nameA,nameB,birthA,deathA,birthB,deathB,/);
  assert.equal(out.emails.allowlistMismatch, 2); assert.equal(out.allowlistDup, 1);
  const c = review.filter((r) => r.kind === "allowlist-conflict");
  assert.equal(c.length, 2);
  assert.equal(c.find((r) => r.candidate_id === "I0652").why, "allowlist-dup"); assert.equal(c.find((r) => r.candidate_id === "I0657").why, "");
  noValues(out, logs);
});

test("manual rows: appended after the matcher rows with source manual, row numbers continue, unknown ids skipped and counted", async () => {
  const man = "kind,candidate_id,related_id,form_value,tree_value,status,note\r\n"
    + "merge,I0651,I0652,a written value,a tree value,accept,same person\r\n"
    + "other,I0653,,v2,t2,,\r\n"
    + "other,I9999,,v3,t3,accept,x\r\n"
    + "other,I0653,I8888,v4,t4,accept,y\r\n";
  const row = { timestamp: "2026/01/01", email: "n@example.com", given: "Nell", maiden: "Caldwell", birthYear: "1961" };
  const { out, review, logs } = await run([], { rows: [row], manualKey: "in/manual-rows.csv" }, { "intake-test/in/manual-rows.csv": man });
  assert.equal(out.manualRows, 2); assert.equal(out.manualUnknownId, 2);
  const m = review.filter((r) => r.source === "manual");
  assert.equal(m.length, 2);
  assert.deepEqual(m.map((r) => [r.kind, r.candidate_id, r.status, r.why]), [["merge", "I0651;I0652", "accept", "manual:agent+same person"], ["other", "I0653", "", "manual:agent"]]);
  const last = review.filter((r) => r.source !== "manual").length;
  assert.deepEqual(m.map((r) => Number(r.row)), [last + 1, last + 2], "numbering continues after the matcher rows");
  assert.equal(review.findIndex((r) => r.source === "manual"), last, "appended after every matcher row");
  const none = await run([], { rows: [row] });
  assert.equal(none.out.manualRows, undefined);
  await assert.rejects(() => run([], { rows: [row], manualKey: "in/bad.csv" }, { "intake-test/in/bad.csv": "a,b\r\n1,2\r\n" }), (e) => e.code === "manual_header_mismatch");
  noValues(out, logs);
});

test("rulesDemoted: a match the earlier rules made and the new rules refuse is counted, and the legacy exact loss stays 0", async () => {
  const f = [F("g", "Anna Ellery", "death", "1990"), F("g", "Bill Smith", "death", "1980"), F("g", "William Ellery", "birth", "1940"), F("g", "Beth Tarn", "birth", "1941")];
  const { out } = await run(f, { compareLegacy: true });
  assert.ok(out.rulesDemoted >= 1); assert.equal(out.names.legacy.exactLost, 0); assert.equal(out.names.legacy.rulesDemoted, out.rulesDemoted);
  const off = await run(f);
  assert.equal(off.out.rulesDemoted, undefined);
});
