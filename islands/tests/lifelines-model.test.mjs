// HFY-TSK-269 (viz-v2-time) AC2 and AC3: the lifelines model (lib/lifelines-model.js) in node, on synthetic graphs only. Union years, the fades,
// the dot, the living line, the 40-line cap with its "+N more" rows, and decades only (no era band in the model's output).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_LINES, axisOf, branchesOf, buildLifelines, tableOf, fadeWidth, markOf, unionYear, xOf } from "../src/lib/lifelines-model.js";
import { parseGraph } from "../src/lib/family-graph.js";
import { synthGraph } from "./fixtures/graph-synth.mjs";

// I8031 is the fixture's living person; HFY-TSK-447: an open line to today and the word "living" need a confirmed-living mark (what markLifeState sets), so the fixture marks them.
const fixture = ({ marked = true } = {}) => {
  const g = parseGraph(readFileSync(new URL("./fixtures/lifelines-graph.json", import.meta.url), "utf8"));
  if (marked) g.person("I8031").lifeLiving = true;
  return g;
};
const TODAY = 2026;
const row = (m, id) => m.rows.find((r) => r.id === id);
const idx = (m, id) => m.rows.findIndex((r) => r.id === id);

test("markOf: a line, a dot for one known year, a living line to today, an approximate year fades, nothing known is none", () => {
  assert.deepEqual(markOf({ birthYear: 1880, deathYear: 1950, living: false, yearApprox: false }, TODAY), { kind: "line", start: 1880, end: 1950, ongoing: false, fuzzy: false });
  assert.equal(markOf({ birthYear: 1880, deathYear: 1950, living: false, yearApprox: true }, TODAY).fuzzy, true);
  assert.deepEqual(markOf({ birthYear: 1932, deathYear: null, living: false }, TODAY), { kind: "dot", start: 1932, end: 1932, ongoing: false, fuzzy: false });
  assert.deepEqual(markOf({ birthYear: null, deathYear: 1990, living: false }, TODAY), { kind: "dot", start: 1990, end: 1990, ongoing: false, fuzzy: false });
  // HFY-TSK-447: an open line to today means "still alive": only a confirmed-living mark draws it; a published-living person with no mark is a dot at the birth year
  assert.deepEqual(markOf({ birthYear: 1990, deathYear: null, living: true, lifeLiving: true }, TODAY), { kind: "line", start: 1990, end: TODAY, ongoing: true, fuzzy: false });
  assert.deepEqual(markOf({ birthYear: 1990, deathYear: null, living: true }, TODAY), { kind: "dot", start: 1990, end: 1990, ongoing: false, fuzzy: false });
  // a living person's death year is never read
  assert.equal(markOf({ birthYear: 1990, deathYear: 2001, living: true, lifeLiving: true }, TODAY).end, TODAY);
  assert.equal(markOf({ birthYear: 1990, deathYear: 2001, living: true }, TODAY).end, 1990);
  assert.equal(markOf({ birthYear: null, deathYear: null, living: true }, TODAY).kind, "none");
  assert.equal(markOf({ birthYear: null, deathYear: null, living: false }, TODAY).kind, "none");
  // a death year that is not after the birth year is a dot, never a backwards line
  assert.equal(markOf({ birthYear: 1900, deathYear: 1899, living: false }, TODAY).kind, "dot");
});

test("a person in two unions: each union converges at its own first child; an undated union draws no convergence", () => {
  const g = fixture();
  const m = buildLifelines(g, "I8010", { today: TODAY });
  const byKey = Object.fromEntries(m.unions.map((u) => [u.key, u]));
  assert.equal(byKey.F8010.year, 1932);
  assert.equal(byKey.F8011.year, 1950);
  assert.equal(byKey.F8012, undefined, "no dated child: partners do not converge");
  // the parents' union converges at the first child's birth year too (the focus person or a sibling)
  assert.equal(byKey.F8001.year, 1908);
  // each union connects the focus row to its partner row and its children
  const focus = idx(m, "I8010");
  assert.ok(byKey.F8010.nodes.includes(focus) && byKey.F8010.nodes.includes(idx(m, "I8020")));
  assert.deepEqual(byKey.F8010.kids.map((k) => m.rows[k].id), ["I8030", "I8031"]);
  assert.ok(byKey.F8011.nodes.includes(idx(m, "I8021")));
  // the marriage-year rule is not used: unionYear reads children only
  assert.equal(unionYear(g, { children: [{ id: "I8032" }, { id: "I8031" }] }), 1935);
  assert.equal(unionYear(g, { children: [{ id: "I8033" }] }), null);
  assert.equal(unionYear(g, { children: [] }), null);
});

test("rows: parents first, the focus, then each union's partner and children; marks follow the data", () => {
  const m = buildLifelines(fixture(), "I8010", { today: TODAY });
  assert.deepEqual(m.rows.map((r) => r.id), ["I8001", "I8002", "I8010", "I8020", "I8030", "I8031", "I8021", "I8032", "I8022", "I8033"]);
  assert.equal(row(m, "I8001").depth, 0);
  assert.equal(row(m, "I8010").depth, 1);
  assert.equal(row(m, "I8030").depth, 2);
  assert.equal(row(m, "I8030").mark.kind, "dot");
  assert.equal(row(m, "I8031").mark.ongoing, true);
  assert.equal(row(m, "I8020").mark.fuzzy, true);
  assert.equal(row(m, "I8033").mark.kind, "none");
  assert.equal(m.lineCount, 10);
});

test("the axis is whole decades and the one linear scale maps them inside the lane", () => {
  const m = buildLifelines(fixture(), "I8010", { today: TODAY });
  assert.equal(m.axis.min, 1880);
  assert.equal(m.axis.max, 2030);
  assert.ok(m.axis.ticks.every((t) => t.year % 10 === 0));
  assert.equal(m.axis.ticks.length, (m.axis.max - m.axis.min) / 10 + 1);
  assert.ok(m.axis.ticks.filter((t) => t.label).length <= 12);
  assert.ok(xOf(m.axis, m.axis.min) > 0 && xOf(m.axis, m.axis.max) < 100);
  assert.ok(xOf(m.axis, 1950) > xOf(m.axis, 1900));
  assert.equal(axisOf([], [], TODAY), null);
  // a fade never exceeds a decade or a third of the line
  const f = fadeWidth(m.axis, { start: 1912, end: 1980 });
  assert.ok(f > 0 && f <= xOf(m.axis, 1990) - xOf(m.axis, 1980) + 1e-9);
});

test("decades only: nothing in the model is an era band", () => {
  const m = buildLifelines(fixture(), "I8010", { today: TODAY });
  const text = JSON.stringify({ ...m, rows: m.rows.map(({ person, ...r }) => r) });
  assert.doesNotMatch(text, /\bera\b|band|chapter/i);
  assert.deepEqual(Object.keys(m).sort(), ["axis", "focus", "lineCount", "rows", "unions"]);
});

test("at most 40 lines for a 2,000-person graph, and what does not fit collapses into '+N more' rows", () => {
  const g = parseGraph(JSON.stringify(synthGraph(2000)));
  const focus = g.defaultFocus();
  assert.ok(g.descendantCount(focus) > 40, "the synthetic founder has more than 40 descendants");
  const m = buildLifelines(g, focus, { today: TODAY });
  assert.equal(MAX_LINES, 40);
  assert.ok(m.lineCount <= 40 && m.lineCount === m.rows.filter((r) => r.type === "line").length);
  assert.ok(m.lineCount >= 30, "the budget is used");
  const more = m.rows.filter((r) => r.type === "more");
  assert.ok(more.length >= 1);
  for (const r of more) assert.ok(r.count >= 1 && g.has(r.id) && m.rows.some((x) => x.type === "line" && x.id === r.id));
  // a smaller cap shows fewer lines and still never drops a family silently
  const small = buildLifelines(g, focus, { maxLines: 5, today: TODAY });
  assert.ok(small.lineCount <= 5);
  assert.ok(small.rows.some((r) => r.type === "more"));
});

test("the shown lines plus every '+N more' are exactly the people reachable from the focus", () => {
  const g = parseGraph(JSON.stringify(synthGraph(2000)));
  const focus = g.defaultFocus();
  const reach = new Set([...g.parents(focus).slice(0, 2).map((p) => p.id), focus]);
  const stack = [focus];
  while (stack.length) {
    const id = stack.pop();
    for (const u of g.unionsOf(id)) for (const x of [u.partner, ...u.children.map((c) => c.id)]) if (x && !reach.has(x)) { reach.add(x); stack.push(x); }
  }
  for (const maxLines of [40, 12, 5]) {
    const m = buildLifelines(g, focus, { maxLines, today: TODAY });
    const more = m.rows.filter((r) => r.type === "more").reduce((n, r) => n + r.count, 0);
    assert.equal(m.lineCount + more, reach.size, `maxLines ${maxLines}`);
  }
});

test("a focus not in the graph is empty; every person appears once", () => {
  const g = fixture();
  assert.deepEqual(buildLifelines(g, "I0", { today: TODAY }).rows, []);
  const m = buildLifelines(g, "I8001", { today: TODAY });
  const ids = m.rows.filter((r) => r.type === "line").map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

// HFY-TSK-305 (viz-v2-time-phone): branches for the phone panels, and the table equivalent.
test("branchesOf: parents and the focus, then one panel per partner family and per child; every row lands in exactly one panel", () => {
  const g = fixture();
  const m = buildLifelines(g, "I8010", { today: TODAY });
  const b = branchesOf(m);
  assert.ok(b.length > 1);
  assert.deepEqual(b[0].rows.map((r) => r.id), ["I8001", "I8002", "I8010"], "panel 0: the parents and the focus person");
  assert.equal(b[0].title, "Rowan Thistle");
  // contiguous, complete and disjoint
  assert.deepEqual(b.flatMap((x) => x.rows.map((r) => r.at)), m.rows.map((_, i) => i));
  // a partner opens a branch and the union's first child stays with the partner
  const partner = b.find((x) => x.rows[0].id === "I8020");
  assert.ok(partner && partner.rows.some((r) => r.id === "I8030"));
  // unions are re-indexed to the panel's own rows
  for (const x of b) for (const u of x.unions) for (const i of [...u.nodes, ...u.kids, u.from, u.to]) assert.ok(i >= 0 && i < x.rows.length);
});

test("branchesOf: several unions, and a partner row with no children after it, each open their own panel", () => {
  const g = fixture();
  const m = buildLifelines(g, "I8010", { today: TODAY });
  const b = branchesOf(m);
  const partners = ["I8020", "I8021", "I8022"].filter((id) => idx(m, id) >= 0);
  assert.ok(partners.length >= 2, "the fixture has several partners of the focus person");
  for (const id of partners) assert.equal(b.filter((x) => x.rows[0].id === id).length, 1, `${id} opens exactly one panel`);
  // a partner whose union has no children is still a panel of its own, and the next partner starts a new one (panels are contiguous)
  assert.deepEqual(b.flatMap((x) => x.rows.map((r) => r.at)), m.rows.map((_, i) => i));
});

test("branchesOf: a lone person is one panel, and an empty model has none", () => {
  const g = fixture();
  assert.deepEqual(branchesOf(buildLifelines(g, "nobody", { today: TODAY })), []);
  const lone = branchesOf(buildLifelines(g, "I8033", { today: TODAY }));
  assert.equal(lone.length, 1);
});

test("branchesOf on a capped 2,000-person graph: the panels hold the shown rows and every '+N more' row", () => {
  const m = buildLifelines(parseGraph(JSON.stringify(synthGraph(2000))), "I99999", { today: TODAY });
  const b = branchesOf(m);
  assert.equal(b.reduce((n, x) => n + x.rows.length, 0), m.rows.length);
  assert.equal(b.flatMap((x) => x.rows).filter((r) => r.type === "line").length, m.lineCount);
});

test("tableOf lists the same people as the lifelines, in order, with born, died and events in words", () => {
  const raw = JSON.parse(readFileSync(new URL("./fixtures/lifelines-graph.json", import.meta.url), "utf8"));
  raw.places = [{ id: "P1", name: "Exampleton", parent: "P2" }, { id: "P2", name: "Sampleshire", parent: null }];
  raw.people.find((p) => p.id === "I8010").birthPlace = "P1";
  raw.people.find((p) => p.id === "I8010").deathPlace = "P2";
  raw.people.find((p) => p.id === "I8031").birthPlace = "P1";
  raw.people.find((p) => p.id === "I8031").deathPlace = "P2";
  const g = parseGraph(JSON.stringify(raw));
  g.person("I8031").lifeLiving = true;
  const m = buildLifelines(g, "I8010", { today: TODAY });
  const t = tableOf(g, m);
  assert.deepEqual(t.map((r) => r.id), m.rows.filter((r) => r.type === "line").map((r) => r.id));
  const focus = t.find((r) => r.id === "I8010");
  assert.equal(focus.born, "1908");
  assert.equal(focus.died, "1985");
  assert.ok(focus.events.includes("born in Exampleton, Sampleshire"), "a place id resolves to its chain, never the raw id");
  assert.ok(focus.events.includes("died in Sampleshire"));
  assert.ok(!focus.events.some((e) => /P1|P2/.test(e)));
  assert.ok(focus.events.some((e) => e === "family with Wren Alder from about 1932, 2 children"));
  assert.ok(focus.events.some((e) => e === "family with Linnet Hollin, 1 child"), "an undated union has no year");
  const living = t.find((r) => r.id === "I8031");
  assert.equal(living.died, "living", "a confirmed-living mark");
  // HFY-TSK-447: the same person with no mark: no open line to today, no "living" word, no death word
  const bare = parseGraph(JSON.stringify(raw));
  const unmarked = tableOf(bare, buildLifelines(bare, "I8010", { today: TODAY })).find((r) => r.id === "I8031");
  assert.equal(unmarked.died, "\u2014", "a missing death year is a dash, never a word");
  assert.equal(row(buildLifelines(fixture({ marked: false }), "I8010", { today: TODAY }), "I8031").mark.ongoing, false);
  assert.ok(!living.events.some((e) => /^(born|died) in /.test(e)), "a living person gets no place event");
  assert.equal(t.find((r) => r.id === "I8033").born, "unknown");
});
