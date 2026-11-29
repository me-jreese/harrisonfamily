// HFY-TSK-445, 447 (lifeStateV1, display only; io 2026-11-28, ruling P5-R11): "a profile must not say 'living' or 'death' unless a confirmed record of either is on database".
// Confirmed living = the permanent confirmed-living mark. Confirmed death = a recorded death date or the permanent confirmed-deceased mark. "No death date entered" never implies
// "living", and age and activity evidence never put a word on a page. A table of person state x text: the life line, the search line, the tree label, the lifelines table and
// the life dates queue card. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DECEASED_UNKNOWN_COPY, LIVING_COPY, deceasedUnknownLine, isMarkedDeceased, isMarkedLiving, lifeView, mayNameDeath, yearsLine } from "../src/lib/life-state-copy.js";
import { CHANGED_EVENT, commitMark, forgetLifeState, readLifeState, withMark } from "../src/lib/life-state-client.js";
import { parseGraph } from "../src/lib/family-graph.js";
import { yearsLabel } from "../src/lib/tree-data.js";
import { markLifeState } from "../src/lib/life-state-graph.js";
import { markOf, tableOf } from "../src/lib/lifelines-model.js";
import { lineText } from "../src/lib/life-dates-model.js";
import { mapPerson } from "../src/lib/people-corpus.js";
import { ask, cardMode } from "../src/lib/life-dates-queue-model.js";

const NOW = new Date("2026-11-28T12:00:00Z");
const DEATH_WORDS = /\b(death|die[sd]?|dead|deceased|passed|memorial)\b|date of death|remembering/i;
const STATUS_WORDS = /living|status unknown|birth year unknown|help fill in|to unknown/i;
const state = (over = {}) => readLifeState({ asOf: "2026-11-28", evidence: [], confirmed: [], deceased: [], ...over }, NOW);

// The people: one per state. `who` is what the pages know of the person; `ls` is the loaded state.
const PEOPLE = {
  living: { id: "I1", birth: 1983, ls: state({ confirmed: [{ person: "I1", at: "2021-03-04" }] }) }, // a permanent living mark, years old
  young: { id: "I2", birth: 2000, ls: state() }, // no mark
  active: { id: "I3", birth: 1920, ls: state({ evidence: [{ person: "I3", at: "2026-10-01" }] }) }, // recent activity is not a mark
  bare: { id: "I4", birth: 1920, ls: state() },
  nobirth: { id: "I5", birth: null, ls: state() },
  marked: { id: "I6", birth: 1920, ls: state({ deceased: [{ person: "I6", at: "2022-02-02" }] }) },
  markedNoBirth: { id: "I7", birth: null, ls: state({ deceased: [{ person: "I7", at: "2022-02-02" }] }) }
};
const who = (p) => ({ id: p.id, living: true, birthYear: p.birth });
const UNMARKED = ["young", "active", "bare", "nobirth"];

test("the copy constants and the helpers", () => {
  assert.equal(DECEASED_UNKNOWN_COPY, "died, year unknown");
  assert.equal(LIVING_COPY, "living");
  assert.equal(deceasedUnknownLine(1920), "born 1920 \u00b7 died, year unknown");
  assert.equal(deceasedUnknownLine(1920, { about: true, extra: ["Riverton"] }), "born about 1920 \u00b7 Riverton \u00b7 died, year unknown");
  assert.equal(deceasedUnknownLine(null), "died, year unknown");
  assert.equal(yearsLine({ birthYear: 1983 }), "born 1983", "no open range, no word");
  assert.equal(yearsLine({ birthYear: 1983, markedLiving: true }), "born 1983 \u00b7 living");
  assert.equal(yearsLine({ birthYear: 1900, deathYear: 1970, markedLiving: true }), "1900 to 1970", "a recorded death ignores the living mark");
  assert.equal(yearsLine({ deathYear: 1970 }), "died 1970");
  assert.equal(yearsLine({}), "");
});

test("lifeView and the questions: marks are permanent, the deceased mark beats the living mark, a recorded death beats both", () => {
  assert.equal(lifeView(null, who(PEOPLE.living)), null);
  assert.equal(lifeView({ enabled: false }, who(PEOPLE.living)), null);
  assert.equal(lifeView(PEOPLE.living.ls, { ...who(PEOPLE.living), living: false }), null, "a recorded death: the marks are inert");
  assert.equal(isMarkedLiving(PEOPLE.living.ls, { ...who(PEOPLE.living), birthYear: 1900 }), true, "a living mark older than 24 months still counts, whatever the age");
  for (const k of UNMARKED) assert.equal(isMarkedLiving(PEOPLE[k].ls, who(PEOPLE[k])), false, `${k}: age and activity are not a mark`);
  assert.equal(isMarkedLiving(PEOPLE.living.ls, { ...who(PEOPLE.living), living: false }), false);
  assert.equal(isMarkedDeceased(PEOPLE.marked.ls, who(PEOPLE.marked)), true);
  assert.equal(isMarkedDeceased(PEOPLE.bare.ls, who(PEOPLE.bare)), false);
  const both = state({ confirmed: [{ person: "I9", at: "2020-01-01" }], deceased: [{ person: "I9", at: "2021-01-01" }] });
  assert.equal(isMarkedLiving(both, { id: "I9", living: true }), false);
  assert.equal(isMarkedDeceased(both, { id: "I9", living: true }), true);
  assert.equal(mayNameDeath(PEOPLE.living.ls, who(PEOPLE.living)), false);
  assert.equal(mayNameDeath(PEOPLE.marked.ls, who(PEOPLE.marked)), true);
  assert.equal(mayNameDeath(PEOPLE.living.ls, { ...who(PEOPLE.living), living: false }), true, "a recorded death");
  assert.equal(mayNameDeath(null, who(PEOPLE.living)), false, "flag off: no marks, so no death word");
});

// The life dates line the island draws, from the marks (the same decision the island makes).
function lifeLine(p) {
  const v = lifeView(p.ls, who(p));
  const birth = p.birth ? { year: p.birth, about: false, locked: false } : null;
  return lineText({ birth, death: null }, { deceasedUnknown: Boolean(v) && v.state === "deceased" && v.yearUnknown });
}

test("table: person state x life dates line", () => {
  assert.equal(lifeLine(PEOPLE.living), "born 1983", "the years section lists recorded dates only, even for a confirmed-living person");
  for (const k of UNMARKED) assert.equal(lifeLine(PEOPLE[k]), PEOPLE[k].birth ? `born ${PEOPLE[k].birth}` : "birth year not recorded", k);
  assert.equal(lifeLine(PEOPLE.marked), "born 1920 \u00b7 died, year unknown");
  assert.equal(lifeLine(PEOPLE.markedNoBirth), "died, year unknown");
  assert.equal(lineText({ birth: { year: 1900 }, death: { year: 1970 } }), "born 1900 \u00b7 died 1970");
  assert.equal(lineText({ birth: { year: 1900 }, death: { year: null, unknown: true } }), "born 1900 \u00b7 died, year unknown");
  assert.equal(lineText({ birth: { year: 1983 }, death: null }), "born 1983", "no death on file: no 'date of death unknown'");
  assert.equal(lineText({ birth: null, death: null }), "birth year not recorded", "no 'no death recorded'");
});

test("no death word and no status word in the line of anyone without a confirmed death", () => {
  for (const k of ["living", ...UNMARKED]) { assert.doesNotMatch(lifeLine(PEOPLE[k]), DEATH_WORDS, k); assert.doesNotMatch(lifeLine(PEOPLE[k]), STATUS_WORDS, k); }
  for (const k of ["marked", "markedNoBirth"]) assert.match(lifeLine(PEOPLE[k]), /died, year unknown/, k);
});

test("table: person state x search line, tree label, lifelines table", async () => {
  const g = parseGraph({
    schemaVersion: 1, minor: 0, people: [
      { id: "I1", name: "A Example", living: true, birthYear: 1983, deathYear: null, birthPlace: null, deathPlace: null },
      { id: "I4", name: "B Example", living: true, birthYear: 1920, deathYear: null, birthPlace: null, deathPlace: null },
      { id: "I6", name: "C Example", living: true, birthYear: 1920, deathYear: null, birthPlace: null, deathPlace: null },
      { id: "I7", name: "D Example", living: true, birthYear: null, deathYear: null, birthPlace: null, deathPlace: null },
      { id: "I8", name: "E Example", living: false, birthYear: 1900, deathYear: 1970, birthPlace: null, deathPlace: null },
      { id: "I9", name: "F Example", living: false, birthYear: 1900, deathYear: null, birthPlace: null, deathPlace: null },
      { id: "I10", name: "G Example", living: true, birthYear: null, deathYear: null, birthPlace: null, deathPlace: null }
    ], unions: []
  });
  const ls = state({ confirmed: [{ person: "I1", at: "2021-03-04" }, { person: "I8", at: "2021-03-04" }], deceased: [{ person: "I6", at: "2022-02-02" }, { person: "I7", at: "2022-02-02" }, { person: "I8", at: "2022-02-02" }] });
  const before = JSON.stringify(g.person("I8"));
  await markLifeState(g, async () => ls);
  assert.equal(JSON.stringify(g.person("I8")), before, "a recorded death: the marks are inert");
  const label = (id) => yearsLabel(g.person(id));
  assert.equal(label("I1"), "born 1983 \u00b7 living", "a confirmed-living mark");
  assert.equal(label("I4"), "born 1920", "no mark: no 'living', no open range, no status");
  assert.equal(label("I6"), "born 1920 \u00b7 died, year unknown");
  assert.equal(label("I7"), "died, year unknown");
  assert.equal(label("I8"), "1900 to 1970");
  assert.equal(label("I9"), "born 1900", "no recorded year: never 'to unknown'");
  assert.equal(label("I10"), "years unknown");
  for (const id of ["I4", "I9", "I10"]) { assert.doesNotMatch(label(id), DEATH_WORDS, id); assert.doesNotMatch(label(id), /living|to unknown/, id); }
  assert.equal(g.person("I6").living, true, "the published flag is untouched");
  assert.equal(g.person("I4").living, true);
  const t = tableOf(g, { rows: ["I1", "I4", "I6", "I8"].map((id) => ({ type: "line", id, name: g.person(id).name, person: g.person(id) })) });
  assert.deepEqual(t.map((r) => r.died), ["living", "\u2014", "year unknown", "1970"]);
  assert.equal(markOf(g.person("I4"), 2026).ongoing, false, "no open line to today without a mark");
  assert.equal(markOf(g.person("I1"), 2026).ongoing, true);
  // search rows (the line a result shows is built from recorded years)
  const row = (id, extra, summary = "b. 1920") => mapPerson({ grampsId: id, displayName: "Sam Example", isLiving: true, lifespanSummary: summary, ...extra }).fields;
  assert.equal(row("I4").lifespan, "born 1920");
  assert.equal(row("I4", {}, "1920 -").lifespan, "born 1920", "an open range in the published summary is not shown");
  assert.equal(row("I4").living, false, "no mark: not in the living filter");
  assert.equal(row("I1", { lifeLiving: true }).living, true);
  assert.equal(row("I1", { lifeLiving: true }).lifespan, "born 1920 \u00b7 living");
  const f = row("I6", { lifeDeceased: true });
  assert.equal(f.life_deceased, true);
  assert.equal(f.living, false, "not in the living filter");
  assert.equal(f.lifespan, "born 1920 \u00b7 died, year unknown");
  const dead = mapPerson({ grampsId: "I8", displayName: "Old Example", isLiving: false, lifespanSummary: "1900 - 1970" }).fields;
  assert.equal(dead.lifespan, "1900 \u2013 1970");
  assert.doesNotMatch(row("I4").lifespan, STATUS_WORDS);
});

test("table: life dates queue card wording by person state", () => {
  const row = { id: "I4", name: "Sam Example", kind: "death", bornYear: 1920 };
  assert.equal(cardMode(state(), row), "neutral", "no confirmed death: names no death");
  assert.equal(ask(row, "neutral"), "what do you know about Sam Example's dates?");
  assert.doesNotMatch(ask(row, "neutral"), DEATH_WORDS);
  assert.equal(cardMode(state({ deceased: [{ person: "I4", at: "2022-02-02" }] }), row), "deceased");
  assert.equal(ask(row, "deceased"), "what year did Sam Example die?");
  assert.equal(cardMode({ enabled: false }, row), "neutral", "flag off: still no death word");
  assert.equal(cardMode(null, row), "neutral");
  assert.equal(cardMode(state(), { ...row, kind: "birth" }), "plain");
  assert.equal(ask({ ...row, kind: "birth" }, "plain"), "what year was Sam Example born?");
});

test("the client read and the marks: deceased is read, withMark keeps the marks exclusive, commitMark tells the page", async () => {
  const ls = readLifeState({ evidence: [], confirmed: [{ person: "I1", at: "2021-01-01" }], deceased: [{ person: "I2", at: "2022-01-01" }, { person: "bad" }] }, NOW);
  assert.deepEqual(ls.confirmed, { I1: "2021-01-01" });
  assert.deepEqual(ls.deceased, { I2: "2022-01-01" });
  assert.deepEqual(readLifeState(null, NOW).deceased, {});
  const a = withMark(ls, "I1", "deceased", "2026-11-28");
  assert.deepEqual([a.confirmed, a.deceased], [{}, { I2: "2022-01-01", I1: "2026-11-28" }]);
  const b = withMark(a, "I1", "living", "2026-11-28");
  assert.deepEqual([b.confirmed, b.deceased], [{ I1: "2026-11-28" }, { I2: "2022-01-01" }]);
  const c = withMark(b, "I1", "none");
  assert.deepEqual([c.confirmed, c.deceased], [{}, { I2: "2022-01-01" }]);
  assert.deepEqual(ls.confirmed, { I1: "2021-01-01" }, "pure");
  // commitMark (no window here: the memo changes, nothing else)
  forgetLifeState();
  const next = await commitMark("I3", "deceased", "2026-11-28", { load: async () => ls });
  assert.deepEqual(next.deceased, { I2: "2022-01-01", I3: "2026-11-28" });
  assert.equal(CHANGED_EVENT, "hfy:life-state-changed");
  forgetLifeState();
});

test("the retired lines are gone: no 'status unknown', no 'birth year unknown' helper", async () => {
  const copy = await import("../src/lib/life-state-copy.js");
  for (const gone of ["unknownLine", "isStatusUnknown", "STATUS_UNKNOWN_COPY", "NO_BIRTH_YEAR_COPY", "HELP_FILL_IN_COPY", "HELP_FILL_IN_HREF"]) assert.equal(gone in copy, false, gone);
});
