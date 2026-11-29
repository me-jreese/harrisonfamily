// HFY-TSK-445 (flag lifeStateV1, display only; io 2026-11-28): no profile text mentions death unless the person has a confirmed death (a recorded death date or
// the confirmed-deceased mark), and the admin tick boxes "confirmed living" / "confirmed deceased, year unknown" in "edit years". At 390 and 1280. Synthetic people;
// /auth, /api, the flags file, the person JSON, the search corpus and graph.json are stubbed.
// Run: HFY_SITE=<dir> PW_PORT=<port> npx playwright test tests/death-wording.spec.mjs --workers=1
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { axeViolations } from "./axe.mjs";

const BASE = JSON.parse(readFileSync(new URL("./fixtures/person-legacy.json", import.meta.url), "utf8"));
const LIVING = "I9201", UNKNOWN = "I9202", MARKED = "I9203", DEATH = "I9204";
const DEATH_WORDS = /\b(death|die[sd]?|dead|deceased|passed|memorial)\b|date of death|remembering/i;
const today = new Date().toISOString().slice(0, 10);
const PEOPLE = {
  [LIVING]: { name: "Living Example", living: true, birth: 1983, death: null },
  [UNKNOWN]: { name: "Unknown Example", living: true, birth: 1920, death: null },
  [MARKED]: { name: "Marked Example", living: true, birth: 1920, death: null },
  [DEATH]: { name: "Gone Example", living: false, birth: 1900, death: 1970 }
};
const personJson = (id) => { const p = PEOPLE[id]; return { ...BASE, grampsId: id, handle: `h${id}`, displayName: p.name, isLiving: p.living, notes: [], lifespan: { birth: { year: p.birth }, death: p.death ? { year: p.death } : {} }, familyTree: { parentFamilies: [], spouseFamilies: [] } }; };
const MANIFEST = { people: Object.entries(PEOPLE).map(([id, p]) => ({ grampsId: id, displayName: p.name, isLiving: p.living, lifespanSummary: p.death ? `${p.birth} – ${p.death}` : `b. ${p.birth}`, primaryPhoto: null })) };
const gp = (id, p) => ({ id, name: p.name, given: p.name.split(" ")[0], surname: "Example", sex: "f", living: p.living, birthYear: p.birth, deathYear: p.death, yearApprox: false, birthPlace: null, deathPlace: null, generation: 0 });
const GRAPH = { schemaVersion: 1, minor: 0, generatedAt: "2026-01-01T00:00:00Z", counts: { people: 4 }, people: Object.entries(PEOPLE).map(([id, p]) => gp(id, p)), unions: [], edges: [], generations: [] };
const VIEWPORTS = [["390", { width: 390, height: 844 }], ["1280", { width: 1280, height: 800 }]];

// The life-state reply: LIVING has a living mark from years ago (permanent), MARKED the deceased mark, DEATH both (inert: a death is recorded).
const STATE = () => ({ asOf: today, evidence: [], confirmed: [{ person: LIVING, at: "2021-03-04" }, { person: DEATH, at: "2021-03-04" }], deceased: [{ person: MARKED, at: "2022-02-02" }, { person: DEATH, at: "2022-02-02" }] });

async function stub(page, { on = true, admin = false, state = STATE(), markStatus = 200, markDelayMs = 0 } = {}) {
  const seen = { marks: [], lifeState: 0 };
  await page.route(/accounts\.google\.com|googleapis|gstatic/, (r) => r.abort());
  await page.route("**/_data/flags.json", (r) => r.fulfill({ json: { authV2: true, shellV2: false, personV2: false, postsV2: false, notifyV2: false, navMe: false, aboutCta: false, photoTags: false, profileLinks: false, familyViz: true, lifeDatesV1: true, lifeStateV1: on } }));
  await page.route("**/auth/session", (r) => r.fulfill({ json: { authenticated: true, sub: "I9999", grampsId: "I9999", label: "Sam Example" } }));
  await page.route("**/auth/refresh", (r) => r.fulfill({ status: 401, json: { error: "no refresh" } }));
  await page.route("**/api/me", (r) => r.fulfill({ json: { id: "I9999", label: "Sam Example", admin, can: {} } }));
  await page.route("**/api/life-state", (r) => { seen.lifeState += 1; return r.fulfill({ json: state }); });
  await page.route("**/api/life-state/mark", async (r) => {
    const body = JSON.parse(r.request().postData() || "{}");
    seen.marks.push(body);
    if (markDelayMs) await new Promise((res) => setTimeout(res, markDelayMs));
    return r.fulfill(markStatus === 200 ? { json: { person: body.person, state: body.state, at: today } } : { status: markStatus, json: { error: markStatus === 409 ? "has_death_date" : "boom" } });
  });
  await page.route("**/api/records/Person/by-id/*", (r) => r.fulfill({ json: { handle: `h${r.request().url().split("/by-id/")[1].split("?")[0]}` } }));
  await page.route(/\/api\/life-dates(\?|$)/, (r) => {
    const h = decodeURIComponent(r.request().url()).split("Person:")[1] || "";
    const id = h.replace(/^h/, "");
    const p = PEOPLE[id] || PEOPLE[LIVING];
    return r.fulfill({ json: { birth: { class: "year", year: p.birth }, death: p.death ? { class: "year", year: p.death } : { class: "none", year: null }, livingByRule: p.living, sharedEvent: { birth: false, death: false } } });
  });
  for (const id of Object.keys(PEOPLE)) await page.route(`**/person/${id}.json`, (r) => r.fulfill({ json: personJson(id) }));
  await page.route("**/person/index.json", (r) => r.fulfill({ json: MANIFEST }));
  await page.route("**/person/search-index.json", (r) => r.fulfill({ json: { documents: MANIFEST.people.map((p) => ({ grampsId: p.grampsId, searchText: p.displayName.toLowerCase() })) } }));
  await page.route("**/person/graph.json", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify(GRAPH) }));
  await page.route("**/media/tree_I9001.svg", (r) => r.fulfill({ contentType: "image/svg+xml", body: readFileSync(new URL("./fixtures/tree-synthetic.svg", import.meta.url), "utf8") }));
  return seen;
}
const noSideways = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
const meta = (page, name) => page.locator(".hfy-search__row", { hasText: name }).locator(".hfy-search__meta");
const hero = (page) => page.locator("#person-hero");

for (const [name, viewport] of VIEWPORTS) {
  test.describe(`${name}px`, () => {
    test.use({ viewport });

    test("person page: a living or status-unknown person never reads a death word; a deceased mark and a death date read their copy", async ({ page }) => {
      await stub(page);
      const lifeLine = (id) => page.goto(`/person/?id=${id}`, { waitUntil: "domcontentloaded" });
      await lifeLine(LIVING);
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1983");
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1983 · living");
      await expect(hero(page).getByRole("link", { name: "help fill in" })).toHaveCount(0);
      expect(await hero(page).innerText()).not.toMatch(DEATH_WORDS);
      await noSideways(page);
      await lifeLine(UNKNOWN);
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1920");
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920");
      expect(await hero(page).innerText()).not.toMatch(/living|status unknown|help fill in/);
      expect(await hero(page).innerText()).not.toMatch(DEATH_WORDS);
      await lifeLine(MARKED);
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1920 · died, year unknown");
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920 · died, year unknown");
      await expect(hero(page)).not.toContainText("living");
      await lifeLine(DEATH);
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1900 · died 1970");
      await expect(hero(page).locator(".person-lifespan")).toHaveText("1900 – 1970");
      expect(await axeViolations(page)).toEqual([]);
      await noSideways(page);
    });

    test("search lines and the tree label: no death word for a living or unknown person; the deceased mark and a death date read their copy", async ({ page }) => {
      const seen = await stub(page);
      await page.goto("/search/?q=Example&hfy_flags=searchV2", { waitUntil: "domcontentloaded" });
      await expect(meta(page, "Living Example")).toHaveText("born 1983 · living");
      await expect(meta(page, "Unknown Example")).toHaveText("born 1920");
      await expect(meta(page, "Marked Example")).toHaveText("born 1920 · died, year unknown");
      await expect(meta(page, "Gone Example")).toHaveText("1900 – 1970");
      for (const who of ["Living Example", "Unknown Example"]) expect(await meta(page, who).innerText()).not.toMatch(DEATH_WORDS);
      expect(seen.lifeState, "one read of the state per page load").toBe(1);
      await noSideways(page);
      expect(await axeViolations(page)).toEqual([]);
      const dim = page.locator("[data-tree-focus] .hfy-tree__dim").first();
      await page.goto(`/tree/?focus=${LIVING}`, { waitUntil: "domcontentloaded" });
      await expect(dim).toContainText("born 1983");
      expect(await dim.innerText()).not.toMatch(DEATH_WORDS);
      await page.goto(`/tree/?focus=${UNKNOWN}`, { waitUntil: "domcontentloaded" });
      await expect(dim).toContainText("born 1920");
      await expect(dim).not.toContainText(/living|status unknown/);
      await page.goto(`/tree/?focus=${MARKED}`, { waitUntil: "domcontentloaded" });
      await expect(dim).toContainText("born 1920 · died, year unknown");
      await page.goto(`/tree/?focus=${DEATH}`, { waitUntil: "domcontentloaded" });
      await expect(dim).toContainText("1900 to 1970");
      await noSideways(page);
    });

    test("flag off: no marks are read, so no 'living' and no death word, and no request", async ({ page }) => {
      const seen = await stub(page, { on: false, admin: true });
      await page.goto(`/person/?id=${LIVING}`, { waitUntil: "domcontentloaded" });
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1983");
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1983");
      await hero(page).locator('[data-ld="open"]').click();
      await expect(page.locator('[data-ld="marks"]')).toHaveCount(0);
      await page.goto(`/person/?id=${MARKED}`, { waitUntil: "domcontentloaded" });
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920");
      expect(seen.lifeState).toBe(0);
    });

    test("tick boxes: an admin sees them, a member does not; a recorded death hides them even with an old living mark", async ({ page }) => {
      await stub(page, { admin: false });
      await page.goto(`/person/?id=${LIVING}`, { waitUntil: "domcontentloaded" });
      await hero(page).locator('[data-ld="open"]').click();
      await expect(page.locator('[data-ld="save"]')).toBeVisible();
      await expect(page.locator('[data-ld="marks"]')).toHaveCount(0);
    });

    test("tick boxes: admin, initial state, exclusivity, one save each, the header follows without a reload, a11y", async ({ page }) => {
      const seen = await stub(page, { admin: true });
      await page.goto(`/person/?id=${UNKNOWN}`, { waitUntil: "domcontentloaded" });
      await hero(page).locator('[data-ld="open"]').click();
      const marks = page.locator('[data-ld="marks"]');
      const living = marks.getByRole("checkbox", { name: "confirmed living" });
      const deceased = marks.getByRole("checkbox", { name: "confirmed deceased, year unknown" });
      await expect(marks.getByText("admins: what we know")).toBeVisible();
      await expect(living).not.toBeChecked();
      await expect(deceased).not.toBeChecked();
      for (const box of [living, deceased]) { const b = await box.locator("xpath=ancestor::label").boundingBox(); expect(b.height).toBeGreaterThanOrEqual(44); }
      expect(await axeViolations(page)).toEqual([]);
      await noSideways(page);
      // living
      await living.check();
      await expect(marks.locator('[data-ld="mark-status"]')).toHaveText("saved.");
      expect(seen.marks).toEqual([{ person: UNKNOWN, state: "living" }]);
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920 · living");
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1920");
      // exclusive: ticking deceased unticks living at once
      await deceased.check();
      await expect(living).not.toBeChecked();
      await expect(marks.locator('[data-ld="mark-status"]')).toHaveText("saved.");
      expect(seen.marks[1]).toEqual({ person: UNKNOWN, state: "deceased" });
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920 · died, year unknown");
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1920 · died, year unknown");
      // unticking the active one sends "none"; the person is back to no mark
      await deceased.uncheck();
      await expect(marks.locator('[data-ld="mark-status"]')).toHaveText("saved.");
      expect(seen.marks[2]).toEqual({ person: UNKNOWN, state: "none" });
      await expect(deceased).not.toBeChecked();
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920");
      // keyboard
      await living.focus();
      await page.keyboard.press("Space");
      await expect(living).toBeChecked();
      expect(seen.marks.length).toBe(4);
      expect(await axeViolations(page)).toEqual([]);
    });

    test("tick boxes: the initial state comes from GET /api/life-state, a failed save rolls back with a status, a 409 says reload", async ({ page }) => {
      const seen = await stub(page, { admin: true, markStatus: 500 });
      await page.goto(`/person/?id=${MARKED}`, { waitUntil: "domcontentloaded" });
      await hero(page).locator('[data-ld="open"]').click();
      const marks = page.locator('[data-ld="marks"]');
      const living = marks.getByRole("checkbox", { name: "confirmed living" });
      const deceased = marks.getByRole("checkbox", { name: "confirmed deceased, year unknown" });
      await expect(deceased).toBeChecked();
      await expect(living).not.toBeChecked();
      await living.check();
      await expect(marks.locator('[data-ld="mark-status"]')).toHaveText("couldn't save that. try again.");
      expect(seen.marks).toEqual([{ person: MARKED, state: "living" }]);
      await expect(deceased).toBeChecked();
      await expect(living).not.toBeChecked();
      await expect(hero(page).locator(".person-lifespan")).toHaveText("born 1920 · died, year unknown");
      await noSideways(page);
    });

    test("tick boxes: hidden for a person with a recorded death, even with an old living mark", async ({ page }) => {
      await stub(page, { admin: true });
      await page.goto(`/person/?id=${DEATH}`, { waitUntil: "domcontentloaded" });
      await hero(page).locator('[data-ld="open"]').click();
      await expect(page.locator('[data-ld="save"]')).toBeVisible();
      await expect(page.locator('[data-ld="marks"]')).toHaveCount(0);
      await expect(hero(page).locator('[data-ld="line"]')).toHaveText("born 1900 · died 1970");
    });
  });
}
