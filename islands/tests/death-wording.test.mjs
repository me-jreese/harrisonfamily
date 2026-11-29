// HFY-TSK-445 (lifeStateV1, display only; io 2026-11-28): "no one's profile or feed updates should ever mention death unless there is a confirmed death date".
// Confirmed death = a recorded death date or the permanent confirmed-deceased mark. A table of person state x text: the life line, the search line, the tree label,
// the lifelines table and the life dates queue card. Synthetic data only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DECEASED_UNKNOWN_COPY, deceasedUnknownLine, isMarkedDeceased, isStatusUnknown, lifeView, mayNameDeath, unknownLine } from "../src/lib/life-state-copy.js";
import { CHANGED_EVENT, commitMark, forgetLifeState, readLifeState, withMark } from "../src/lib/life-state-client.js";
import { parseGraph } from "../src/lib/family-graph.js";
import { yearsLabel } from "../src/lib/tree-data.js";
import { markLifeState } from "../src/lib/life-state-graph.js";
import { tableOf } from "../src/lib/lifelines-model.js";
import { lineText } from "../src/lib/life-dates-model.js";
import { mapPerson } from "../src/lib/people-corpus.js";
import { ask, cardMode } from "../src/lib/life-dates-queue-model.js";

const NOW = new Date("2026-11-28T12:00:00Z");
const DEATH_WORDS = /\b(death|die[sd]?|dead|deceased|passed|memorial)\b|date of death|remembering/i;
const state = (over = {}) => readLifeState({ asOf: "2026-11-28", evidence: [], confirmed: [], deceased: [], ...over }, NOW);

// The people: one per state. `who` is what the pages know of the person; `ls` is the loaded state.
const PEOPLE = {
  living: { id: "I1", birth: 1983, ls: state({ confirmed: [{ person: "I1", at: "2021-03-04" }] }) }, // a permanent living mark, years old
  young: { id: "I2", birth: 2000, ls: state() }, // living by age
  active: { id: "I3", birth: 1920, ls: state({ evidence: [{ person: "I3", at: "2026-10-01" }] }) },
  unknown: { id: "I4", birth: 1920, ls: state() }, // no evidence, past the threshold
  nobirth: { id: "I5", birth: null, ls: state() },
  marked: { id: "I6", birth: 1920, ls: state({ deceased: [{ person: "I6", at: "2022-02-02" }] }) },
  markedNoBirth: { id: "I7", birth: null, ls: state({ deceased: [{ person: "I7", at: "2022-02-02" }] }) }
};
const who = (p) => ({ id: p.id, living: true, birthYear: p.birth });

test("the copy constant, and the helper", () => {
  assert.equal(DECEASED_UNKNOWN_COPY, "died, year unknown");
  assert.equal(deceasedUnknownLine(1920), "born 1920 · died, year unknown");
  assert.equal(deceasedUnknownLine(1920, { about: true, extra: ["Riverton"] }), "born about 1920 · Riverton · died, year unknown");
  assert.equal(deceasedUnknownLine(null), "birth year unknown · died, year unknown");
});

test("lifeView and the three questions: marks are permanent, the deceased mark beats the living mark, a recorded death beats both", () => {
  assert.equal(lifeView(null, who(PEOPLE.living)), null);
  assert.equal(lifeView({ enabled: false }, who(PEOPLE.living)), null);
  assert.equal(lifeView(PEOPLE.living.ls, { ...who(PEOPLE.living), living: false }), null, "a recorded death: the marks are inert");
  assert.equal(lifeView(PEOPLE.living.ls, { ...who(PEOPLE.living), birthYear: 1900 }).state, "living", "a living mark older than 24 months still reads living, whatever the age");
  assert.equal(isStatusUnknown(PEOPLE.unknown.ls, who(PEOPLE.unknown)), true);
  assert.equal(isMarkedDeceased(PEOPLE.marked.ls, who(PEOPLE.marked)), true);
  assert.equal(isMarkedDeceased(PEOPLE.unknown.ls, who(PEOPLE.unknown)), false);
  const both = state({ confirmed: [{ person: "I9", at: "2020-01-01" }], deceased: [{ person: "I9", at: "2021-01-01" }] });
  assert.equal(lifeView(both, { id: "I9", living: true, birthYear: 1990 }).state, "deceased");
  assert.equal(mayNameDeath(PEOPLE.living.ls, who(PEOPLE.living)), false);
  assert.equal(mayNameDeath(PEOPLE.marked.ls, who(PEOPLE.marked)), true);
  assert.equal(mayNameDeath(PEOPLE.living.ls, { ...who(PEOPLE.living), living: false }), true, "a recorded death");
  assert.equal(mayNameDeath(null, who(PEOPLE.living)), true, "flag off: today's words");
});

// The life dates line the island draws, from the state view (the same decision the island makes).
function lifeLine(p, birthRow = true) {
  const v = lifeView(p.ls, who(p));
  const birth = p.birth ? { year: p.birth, about: false, locked: false } : null;
  const shown = { birth, death: null };
  return lineText(shown, { unknown: v.state === "unknown", deceasedUnknown: v.state === "deceased" && v.yearUnknown, neutral: v.state === "living" });
}

test("table: person state x life dates line", () => {
  const rows = { living: "born 1983", young: "born 2000", active: "born 1920", unknown: "born 1920 · status unknown", nobirth: "birth year unknown", marked: "born 1920 · died, year unknown", markedNoBirth: "birth year unknown · died, year unknown" };
  assert.equal(lifeLine(PEOPLE.nobirth), "birth year unknown");
  for (const [k, want] of Object.entries(rows)) {
    if (k === "nobirth") continue;
    const got = k === "markedNoBirth" ? lifeLine(PEOPLE.markedNoBirth) : lifeLine(PEOPLE[k]);
    assert.equal(got, want, k);
  }
  // a person with no birth year and a living mark: the neutral line, no death word
  assert.equal(lineText({ birth: null, death: null }, { neutral: true }), "birth year not recorded");
  // with a recorded death, today's copy
  assert.equal(lineText({ birth: { year: 1900 }, death: { year: 1970 } }), "born 1900 · died 1970");
  assert.equal(lineText({ birth: { year: 1900 }, death: { year: null, unknown: true } }), "born 1900 · died, year unknown");
  // flag off (no option): byte-identical to today
  assert.equal(lineText({ birth: { year: 1983 }, death: null }), "born 1983 · date of death unknown");
});

test("no death word in the line of anyone without a confirmed death", () => {
  for (const k of ["living", "young", "active", "unknown", "nobirth"]) assert.doesNotMatch(lifeLine(PEOPLE[k]), DEATH_WORDS, k);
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
      { id: "I9", name: "F Example", living: false, birthYear: 1900, deathYear: null, birthPlace: null, deathPlace: null }
    ], unions: []
  });
  const ls = state({ confirmed: [{ person: "I1", at: "2021-03-04" }], deceased: [{ person: "I6", at: "2022-02-02" }, { person: "I7", at: "2022-02-02" }, { person: "I8", at: "2022-02-02" }] });
  const before = JSON.stringify(g.person("I8"));
  await markLifeState(g, async () => ls);
  assert.equal(JSON.stringify(g.person("I8")), before, "a recorded death: the mark is inert");
  const label = (id) => yearsLabel(g.person(id));
  assert.equal(label("I1"), "born 1983");
  assert.equal(label("I4"), "born 1920 · status unknown");
  assert.equal(label("I6"), "born 1920 · died, year unknown");
  assert.equal(label("I7"), "birth year unknown · died, year unknown");
  assert.equal(label("I8"), "1900 to 1970");
  assert.equal(label("I9"), "1900 to unknown", "a recorded death with no year: today's label");
  for (const id of ["I1", "I4"]) assert.doesNotMatch(label(id), DEATH_WORDS, id);
  assert.equal(g.person("I6").living, true, "the published flag is untouched");
  const t = tableOf(g, { rows: ["I1", "I4", "I6", "I8"].map((id) => ({ type: "line", id, name: g.person(id).name, person: g.person(id) })) });
  assert.deepEqual(t.map((r) => r.died), ["living", "status unknown", "year unknown", "1970"]);
  // search rows
  const row = (id, extra) => mapPerson({ grampsId: id, displayName: "Sam Example", isLiving: true, lifespanSummary: "b. 1920", ...extra }).fields;
  assert.equal(row("I1").life_deceased, false);
  const f = row("I6", { lifeDeceased: true });
  assert.equal(f.life_deceased, true);
  assert.equal(f.living, false, "not in the living filter");
  assert.equal(f.life_unknown, false);
});

test("table: life dates queue card wording by person state", () => {
  const row = { id: "I4", name: "Sam Example", kind: "death", bornYear: 1920 };
  assert.equal(cardMode(state(), row), "neutral", "no confirmed death: names no death");
  assert.equal(ask(row, "neutral"), "add what you know about Sam Example");
  assert.doesNotMatch(ask(row, "neutral"), DEATH_WORDS);
  assert.equal(cardMode(state({ deceased: [{ person: "I4", at: "2022-02-02" }] }), row), "deceased");
  assert.equal(ask(row, "deceased"), "what year did Sam Example die?");
  assert.equal(cardMode({ enabled: false }, row), "plain", "flag off");
  assert.equal(ask(row), "what year did Sam Example die?", "flag off: today's words");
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

test("flag off or a person with a recorded death: unknownLine and the helpers keep today's words", () => {
  assert.equal(unknownLine(1920), "born 1920 · status unknown");
});
