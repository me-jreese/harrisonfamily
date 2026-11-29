// HFY-TSK-447 (explicit facts only, ruling P5-R11; display only): 11ty/js/person-page.js says "living" only for a confirmed-living mark and names a death only for a recorded
// death year or the confirmed-deceased mark, prints no status line and no "help fill in" link, and pins its own copies (the strings, the rule) equal to
// islands/src/lib/life-state-copy.js and shared/life-state.mjs.
// Loads the real script into a vm sandbox with a stub DOM. Synthetic data only. Run: node --test tests/client/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { displayState, lifeStateDetail } from "../../shared/life-state.mjs";
import { DECEASED_UNKNOWN_COPY, LIVING_COPY } from "../../islands/src/lib/life-state-copy.js";

const SRC = readFileSync(new URL("../../11ty/js/person-page.js", import.meta.url), "utf8");
const NOW = new Date();
const yearsAgo = (n) => NOW.getUTCFullYear() - n;

function makeEl(id = "") {
  const classes = new Set(["d-none"]);
  const el = {
    id, innerHTML: "", textContent: "", className: "", hidden: false, style: {}, parentElement: null, children: [], tagName: "DIV",
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute() {}, getAttribute: () => null, appendChild(c) { return c; }, insertBefore(c) { return c; },
    insertAdjacentElement() {}, insertAdjacentHTML() {}, querySelector: () => null, querySelectorAll: () => [], remove() {},
    addEventListener() {}, removeEventListener() {},
  };
  return el;
}

// Renders `person` with the real script under `flags`; `evidence` is the GET /api/life-state reply (or a function that throws).
async function render(person, { flags = {}, evidence = { evidence: [], confirmed: [], deceased: [] }, source = SRC } = {}) {
  const els = {};
  for (const id of ["person-app", "person-loading", "person-content", "person-error", "person-hero-section", "person-hero", "person-events-section", "person-events", "hfy-person-social", "person-family-data"]) els[id] = makeEl(id);
  const panel = makeEl("panel");
  const stories = [];
  panel.insertAdjacentHTML = (where, html) => { if (html.includes("class=\"story\"")) stories.push(html); };
  els["person-stories-section"] = Object.assign(makeEl("person-stories-section"), { querySelector: (sel) => (sel === ".notes-panel" ? panel : null) });
  const handlers = {};
  const errors = [];
  const document = {
    addEventListener: (type, fn) => { handlers[type] = fn; }, dispatchEvent() {}, getElementById: (id) => els[id] || null,
    createElement: () => makeEl(), querySelector: () => null, body: makeEl("body"), title: "",
  };
  const sandbox = {
    console: { ...console, debug() {}, warn() {}, error: (...args) => errors.push(args) }, URL, URLSearchParams, CustomEvent, Promise, setTimeout, clearTimeout, setInterval, clearInterval, Date,
    document,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.location = { search: "?id=I0001", href: "https://example.test/person/?id=I0001", origin: "https://example.test", replace() {} };
  const requests = [];
  sandbox.HFYFeatureFlags = {
    resolveFlags: async () => flags,
    dataFetch: async (url) => {
      requests.push(url);
      if (url === "/api/life-state") {
        if (typeof evidence === "function") throw new Error("boom");
        return { status: 200, ok: true, json: async () => evidence };
      }
      return { status: 200, ok: true, json: async () => person };
    }
  };
  vm.runInNewContext(source, sandbox);
  handlers.DOMContentLoaded();
  for (let i = 0; i < 300 && els["person-content"].classList.contains("d-none") && !errors.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, []);
  assert.equal(els["person-content"].classList.contains("d-none"), false, "the page rendered");
  return { hero: els["person-hero"].innerHTML, family: els["person-family-data"].innerHTML, stories, requests, sandbox };
}

const rel = (name, id, birth, isLiving = true) => ({ handle: `h${id}`, grampsId: id, displayName: name, isLiving, lifespan: { birth: birth ? { year: birth } : {}, death: {} } });
const person = (over = {}) => ({
  handle: "hME", grampsId: "I0001", displayName: "Old Example", isLiving: true, lifespan: { birth: { year: yearsAgo(100) }, death: {} },
  familyTree: { parentFamilies: [{ father: rel("Dad Example", "I0002", yearsAgo(120), false), mother: rel("Mum Example", "I0003", yearsAgo(95)), children: [] }],
    spouseFamilies: [{ father: null, mother: rel("Wed Example", "I0004", null), children: [rel("Kid Example", "I0005", yearsAgo(20))] }] },
  ...over
});
const lines = (hero) => /<p class="person-lifespan"[^>]*>(.*?)<\/p>/.exec(hero)?.[1] ?? "";
const strip = (h) => h.replace(/<[^>]+>/g, "");

const BANNED = /living|status unknown|birth year unknown|help fill in|to unknown|death|died|dead|deceased|passed|memorial|remembering|in memory/i;
const flagsOn = { lifeStateV1: true, lifeDatesV1: true };
const marks = (over = {}) => ({ evidence: [], confirmed: [], deceased: [], ...over });

test("a person with a birth year, no death and no mark reads 'born 1983' only: no living, no death word, no status word, no link (flag on and off)", async () => {
  for (const flags of [{}, flagsOn]) {
    const r = await render(person(), { flags });
    assert.equal(strip(lines(r.hero)), `born ${yearsAgo(100)}`);
    assert.ok(!BANNED.test(strip(r.hero)), strip(r.hero));
    assert.ok(!r.hero.includes("person-life-help") && !r.hero.includes("person-living"));
    const metas = [...r.family.matchAll(/<span class="family-meta">([^<]*)<\/span>/g)].map((m) => m[1]);
    assert.deepEqual(metas, ["father", "mother"]); // spouse and child carry no state at all
    assert.ok(!BANNED.test(strip(r.family.replace(/Dad Example|Mum Example|Wed Example|Kid Example/g, ""))), strip(r.family));
  }
});

test("a young person and a person with no birth year read no 'living', no age and no status line either", async () => {
  let r = await render(person({ lifespan: { birth: { year: yearsAgo(30) }, death: {} } }), { flags: flagsOn });
  assert.equal(strip(lines(r.hero)), `born ${yearsAgo(30)}`);
  r = await render(person({ lifespan: { birth: {}, death: {} } }), { flags: flagsOn });
  assert.equal(lines(r.hero), "", "nothing recorded: no header line at all");
  assert.ok(!BANNED.test(strip(r.hero)));
});

test("activity evidence and age decide nothing: a recently active member reads no 'living' either", async () => {
  const r = await render(person(), { flags: flagsOn, evidence: marks({ evidence: [{ person: "I0001", at: new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10) }] }) });
  assert.equal(strip(lines(r.hero)), `born ${yearsAgo(100)}`);
});

test("a confirmed-living mark reads 'living' (header and relative list), whatever its age; one request", async () => {
  const r = await render(person(), { flags: flagsOn, evidence: marks({ confirmed: [{ person: "I0001", at: "2019-01-01" }, { person: "I0003", at: "2019-01-01" }] }) });
  assert.equal(strip(lines(r.hero)), `born ${yearsAgo(100)} \u00b7 ${LIVING_COPY}`);
  assert.equal(r.requests.filter((u) => u === "/api/life-state").length, 1);
  const metas = [...r.family.matchAll(/<span class="family-meta">([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(metas, ["father", `mother \u00b7 ${LIVING_COPY}`]);
  // flag off: the marks are not read, so nobody is called living
  const off = await render(person(), { flags: {}, evidence: marks({ confirmed: [{ person: "I0001", at: "2019-01-01" }] }) });
  assert.equal(strip(lines(off.hero)), `born ${yearsAgo(100)}`);
  assert.ok(!off.requests.includes("/api/life-state"));
});

test("a recorded death reads the range and ignores every mark; a failed read reads no 'living'", async () => {
  let r = await render(person({ isLiving: false, lifespan: { birth: { year: 1900 }, death: { year: 1970 } } }), { flags: flagsOn, evidence: marks({ confirmed: [{ person: "I0001", at: "2020-01-01" }], deceased: [{ person: "I0001", at: "2020-01-01" }] }) });
  assert.equal(strip(lines(r.hero)), "1900 – 1970");
  r = await render(person(), { flags: flagsOn, evidence: () => {} });
  assert.equal(strip(lines(r.hero)), `born ${yearsAgo(100)}`);
});

test("a confirmed-deceased mark reads 'born 1920 · died, year unknown' (header, relative list); the deceased mark beats the living mark", async () => {
  const born = yearsAgo(100);
  const r = await render(person(), { flags: flagsOn, evidence: marks({ confirmed: [{ person: "I0001", at: "2019-01-01" }], deceased: [{ person: "I0001", at: "2020-01-01" }, { person: "I0003", at: "2019-05-05" }] }) });
  assert.equal(strip(lines(r.hero)), `born ${born} \u00b7 ${DECEASED_UNKNOWN_COPY}`);
  assert.ok(!/living|status unknown/.test(strip(r.hero)));
  const metas = [...r.family.matchAll(/<span class="family-meta">([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(metas, ["father", `mother \u00b7 ${DECEASED_UNKNOWN_COPY}`]);
  const off = await render(person(), { flags: {}, evidence: marks({ deceased: [{ person: "I0001", at: "2020-01-01" }] }) });
  assert.equal(strip(lines(off.hero)), `born ${born}`, "flag off: the deceased mark is not read");
});

test("stories stay for every person (the unknown-status hiding switch is gone)", async () => {
  assert.ok(!SRC.includes("HIDE_STORIES_FOR_UNKNOWN"));
  const r = await render(person({ notes: [{ html: "<p>a synthetic story</p>", type: "Person Note" }] }), { flags: flagsOn });
  assert.ok(r.stories.length > 0, "the story is shown");
});

test("person-page.js pins: the strings and the marks rule equal the shared originals; the retired strings are gone", async () => {
  assert.ok(SRC.includes(`living: "${LIVING_COPY}"`));
  assert.ok(SRC.includes(`deceasedUnknown: "${DECEASED_UNKNOWN_COPY}"`));
  for (const gone of ["status unknown", "birth year unknown", "help fill in", "person-life-help", "LS_THRESHOLD_YEARS", "LS_EVIDENCE_MONTHS", "lifeIsUnknown"]) assert.ok(!SRC.includes(gone), gone);
  const probe = SRC.replace("  function personIdOf(person) {", "  window.__markedLiving = lifeIsMarkedLiving;\n  window.__markedDeceased = lifeIsMarkedDeceased;\n  function personIdOf(person) {");
  const r = await render(person(), { flags: {}, source: probe });
  const now = new Date("2026-11-27T12:00:00Z");
  const days = [undefined, "2026-11-27", "2019-01-01", "2027-01-01", "nope", ""];
  for (const c of days) for (const d of days) for (const deathYear of [undefined, 1970]) {
    const ls = { enabled: true, now, evidence: {}, confirmed: { I1: c }, deceased: { I1: d } };
    const living = deathYear === undefined; // the published flag: no death recorded
    const shown = displayState({ deathYear, markedLiving: c, markedDeceased: d });
    assert.equal(r.sandbox.__markedLiving(ls, { id: "I1", living }), living && shown === "living", `living mark ${c} deceased mark ${d} death ${deathYear}`);
    assert.equal(r.sandbox.__markedDeceased(ls, { id: "I1", living }), living && lifeStateDetail({ hasDeath: false, markedLiving: c, markedDeceased: d }).yearUnknown, `deceased mark ${d} living mark ${c}`);
  }
  assert.equal(r.sandbox.__markedLiving({ enabled: false }, { id: "I1", living: true }), false);
});

test("a ticked box redraws the header line from hfy:life-state-changed", async () => {
  assert.match(SRC, /document\.addEventListener\("hfy:life-state-changed"/);
  assert.match(SRC, /old\.outerHTML = markup/);
});
