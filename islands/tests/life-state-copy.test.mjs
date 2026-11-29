// HFY-TSK-427, 447 (lifeStateV1, display only; explicit facts only, P5-R11): the copy, the client loader and the models that say "living" only for a confirmed-living mark. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FLAG, LIVING_COPY, isMarkedLiving } from "../src/lib/life-state-copy.js";
import { EMPTY, forgetLifeState, loadLifeState, readLifeState } from "../src/lib/life-state-client.js";
import { parseGraph } from "../src/lib/family-graph.js";
import { loadGraph, yearsLabel } from "../src/lib/tree-data.js";
import { markLifeState } from "../src/lib/life-state-graph.js";
import { markOf, tableOf } from "../src/lib/lifelines-model.js";
import { lineText } from "../src/lib/life-dates-model.js";
import { mapPerson } from "../src/lib/people-corpus.js";

const NOW = new Date("2026-11-27T12:00:00Z");
const on = (evidence = [], confirmed = []) => readLifeState({ asOf: "2026-11-27", evidence, confirmed }, NOW);

test("the copy constants", () => {
  assert.equal(FLAG, "lifeStateV1");
  assert.equal(LIVING_COPY, "living");
});

test("isMarkedLiving: only a confirmed-living mark, never age or activity, never flag off or a person the data does not call living", () => {
  const old = { id: "I9001", living: true, birthYear: 1920 };
  assert.equal(isMarkedLiving(on([], [{ person: "I9001", at: "2019-06-01" }]), old), true, "confirmed living, however old the mark");
  assert.equal(isMarkedLiving(on(), old), false);
  assert.equal(isMarkedLiving(on(), { id: "I9002", living: true, birthYear: 1990 }), false, "young is not a mark");
  assert.equal(isMarkedLiving(on(), { id: "I9003", living: true, birthYear: null }), false);
  assert.equal(isMarkedLiving(on([{ person: "I9001", at: "2026-06-01" }]), old), false, "an active member is not a mark");
  assert.equal(isMarkedLiving({ enabled: false }, old), false, "flag off");
  assert.equal(isMarkedLiving(null, old), false);
  assert.equal(isMarkedLiving(on([], [{ person: "I9001", at: "2019-06-01" }]), { ...old, living: false }), false, "a recorded death");
});

test("readLifeState: newest day per person, malformed entries dropped, a bad body is no evidence", () => {
  const r = readLifeState({ evidence: [{ person: "I1", at: "2026-01-01" }, { person: "I1", at: "2026-03-01" }, { person: 7, at: "2026-03-01" }, { person: "I2", at: "soon" }], confirmed: "no" }, NOW);
  assert.deepEqual(r.evidence, { I1: "2026-03-01" });
  assert.deepEqual(r.confirmed, {});
  assert.equal(r.enabled, true);
  for (const bad of [null, undefined, [], "x", 3]) assert.deepEqual(readLifeState(bad, NOW).evidence, {});
  assert.ok(Object.isFrozen(EMPTY));
});

test("loadLifeState: flag off asks for nothing; on asks once; an error fails closed", async () => {
  let calls = 0;
  const off = await loadLifeState({ shared: false, flagOn: async () => false, get: async () => { calls += 1; return {}; } });
  assert.deepEqual(off, { enabled: false });
  assert.equal(calls, 0);
  forgetLifeState();
  const get = async (path) => { calls += 1; assert.equal(path, "/life-state"); return { evidence: [{ person: "I1", at: "2026-05-05" }], confirmed: [] }; };
  const a = loadLifeState({ flagOn: async () => true, get, now: () => NOW });
  const b = loadLifeState({ flagOn: async () => true, get, now: () => NOW });
  assert.equal(a, b, "memoised");
  assert.deepEqual((await a).evidence, { I1: "2026-05-05" });
  assert.equal(calls, 1);
  forgetLifeState();
  const failed = await loadLifeState({ flagOn: async () => true, get: async () => { throw new Error("401"); }, now: () => NOW });
  assert.equal(failed.enabled, true);
  assert.deepEqual(failed.evidence, {});
  assert.equal(isMarkedLiving(failed, { id: "I1", living: true, birthYear: 2001 }), false, "fail closed: no marks, nobody is living");
  forgetLifeState();
});

const GRAPH = () => parseGraph({
  schemaVersion: 1, minor: 0, people: [
    { id: "I1", name: "Old Example", living: true, birthYear: 1920, deathYear: null, birthPlace: null, deathPlace: null },
    { id: "I2", name: "Nobirth Example", living: true, birthYear: null, deathYear: null, birthPlace: null, deathPlace: null },
    { id: "I3", name: "Active Example", living: true, birthYear: 1920, deathYear: null, birthPlace: null, deathPlace: null },
    { id: "I4", name: "Young Example", living: true, birthYear: 2000, deathYear: null, birthPlace: null, deathPlace: null },
    { id: "I5", name: "Gone Example", living: false, birthYear: 1900, deathYear: 1970, birthPlace: null, deathPlace: null }
  ], unions: []
});

test("markLifeState and the tree labels", async () => {
  const g = GRAPH();
  const before = JSON.stringify(g.people());
  await markLifeState(g, async () => ({ enabled: false }));
  assert.equal(JSON.stringify(g.people()), before, "flag off: nothing changes");
  assert.equal(yearsLabel(g.person("I1")), "born 1920");
  await markLifeState(g, async () => on([{ person: "I3", at: "2026-09-01" }], [{ person: "I4", at: "2024-01-01" }]));
  assert.equal(g.person("I4").lifeLiving, true);
  for (const id of ["I1", "I2", "I3", "I5"]) assert.equal(g.person(id).lifeLiving, undefined, id);
  assert.equal(g.person("I1").living, true, "the published flag is untouched");
  assert.equal(yearsLabel(g.person("I1")), "born 1920", "no mark: no status word");
  assert.equal(yearsLabel(g.person("I2")), "years unknown");
  assert.equal(yearsLabel(g.person("I3")), "born 1920", "activity is not a mark");
  assert.equal(yearsLabel(g.person("I4")), "born 2000 \u00b7 living");
  assert.equal(yearsLabel(g.person("I5")), "1900 to 1970");
  await markLifeState(GRAPH(), async () => { throw new Error("boom"); }); // never rejects the load
});

test("lifelines: an open line to today and the word 'living' only for a confirmed-living mark", async () => {
  const g = GRAPH();
  await markLifeState(g, async () => on([{ person: "I3", at: "2026-09-01" }], [{ person: "I4", at: "2024-01-01" }]));
  assert.equal(markOf(g.person("I1"), 2026).kind, "dot");
  assert.equal(markOf(g.person("I1"), 2026).ongoing, false);
  assert.equal(markOf(g.person("I2"), 2026).kind, "none");
  assert.equal(markOf(g.person("I3"), 2026).ongoing, false, "an active member with no mark is a dot");
  assert.equal(markOf(g.person("I4"), 2026).ongoing, true);
  const rows = tableOf(g, { rows: ["I1", "I2", "I3", "I4"].map((id) => ({ type: "line", id, name: g.person(id).name, person: g.person(id) })) });
  assert.deepEqual(rows.map((r) => r.died), ["not recorded", "not recorded", "not recorded", "living"]);
});

test("life dates line", () => {
  const shown = { birth: { year: 1920, about: false, locked: false }, death: null };
  assert.equal(lineText(shown), "born 1920");
  assert.equal(lineText({ birth: { year: 1920, about: true }, death: null }, { deceasedUnknown: true }), "born about 1920 \u00b7 died, year unknown");
  assert.equal(lineText({ birth: null, death: null }), "birth year not recorded");
});

test("search: a person with no mark is not 'living' to the filter or the line; a confirmed-living mark is", () => {
  const raw = { grampsId: "I1", displayName: "Old Example", isLiving: true, lifespanSummary: "b. 1920" };
  assert.equal(mapPerson(raw).fields.living, false);
  assert.equal(mapPerson(raw).fields.lifespan, "born 1920");
  const u = mapPerson({ ...raw, lifeLiving: true });
  assert.equal(u.fields.living, true);
  assert.equal(u.fields.lifespan, "born 1920 \u00b7 living");
  assert.equal(u.fields.birth_year, 1920);
  assert.equal(u.fields.death_year, null);
});

test("loadGraph marks only when asked, and the navigator-facing modules import no shared/ module", async () => {
  const body = JSON.stringify({ schemaVersion: 1, minor: 0, people: [{ id: "I1", name: "Old Example", living: true, birthYear: 1920, deathYear: null }], unions: [] });
  const fetcher = async () => new Response(body, { status: 200 });
  const plain = await loadGraph(fetcher);
  assert.equal(plain.graph.person("I1").lifeLiving, undefined);
  const marked = await loadGraph(fetcher, { mark: (g) => markLifeState(g, async () => on([], [{ person: "I1", at: "2024-01-01" }])) });
  assert.equal(marked.graph.person("I1").lifeLiving, true);
  const { readFileSync } = await import("node:fs");
  for (const f of ["tree-data.js", "life-state-words.js", "lifelines-model.js", "life-dates-model.js"]) {
    assert.ok(!/from "[^"]*shared\//.test(readFileSync(new URL(`../src/lib/${f}`, import.meta.url), "utf8")), `${f} stays out of shared/`);
  }
});
