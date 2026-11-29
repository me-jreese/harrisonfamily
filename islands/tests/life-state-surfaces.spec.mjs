// HFY-TSK-447 (flag lifeStateV1, display only; explicit facts only, P5-R11): no surface says "living", an age, an open range, a death word or a status line unless the
// database holds it, at 390 and 1280. Three synthetic people: OLD (no death, born 1920, no mark), NOBIRTH (no death, no birth year, no mark) and ACTIVE (born 1920,
// an admin's confirmed-living mark). /auth, /api, the flags file, the person JSON, the search corpus and graph.json are stubbed.
// Run: PW_PORT=<port> npx playwright test tests/life-state-surfaces.spec.mjs --workers=1
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { axeViolations } from "./axe.mjs";

const BASE = JSON.parse(readFileSync(new URL("./fixtures/person-legacy.json", import.meta.url), "utf8"));
const OLD = "I9101", NOBIRTH = "I9102", ACTIVE = "I9103", GONE = "I9104";
const recent = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
const EVIDENCE = { asOf: recent, evidence: [{ person: OLD, at: recent }], confirmed: [{ person: ACTIVE, at: "2021-03-04" }], deceased: [] }; // OLD was active lately: still no word
const rel = (id, name, birth, isLiving = true) => ({ handle: `h${id}`, grampsId: id, displayName: name, isLiving, lifespan: { birth: birth ? { year: birth } : {}, death: {} } });
const PERSON = {
  ...BASE, grampsId: OLD, handle: `h${OLD}`, displayName: "Old Example", isLiving: true, lifespan: { birth: { year: 1920 }, death: {} }, notes: [],
  familyTree: { parentFamilies: [], spouseFamilies: [{ father: rel(NOBIRTH, "Nobirth Example", null), mother: rel(ACTIVE, "Active Example", 1920), children: [] }] }
};
const MANIFEST = { people: [
  { grampsId: OLD, displayName: "Old Example", isLiving: true, lifespanSummary: "b. 1920", primaryPhoto: null },
  { grampsId: NOBIRTH, displayName: "Nobirth Example", isLiving: true, lifespanSummary: "", primaryPhoto: null },
  { grampsId: ACTIVE, displayName: "Active Example", isLiving: true, lifespanSummary: "b. 1920", primaryPhoto: null },
  { grampsId: GONE, displayName: "Gone Example", isLiving: false, lifespanSummary: "1850 – 1920", primaryPhoto: null }
] };
const gp = (id, name, living, birthYear, deathYear) => ({ id, name, given: name.split(" ")[0], surname: "Example", sex: "f", living, birthYear, deathYear, yearApprox: false, birthPlace: null, deathPlace: null, generation: 0, component: 0, face: null });
const GRAPH = { schemaVersion: 1, minor: 0, generatedAt: "2026-01-01T00:00:00Z", counts: { people: 4 }, people: [
  gp(OLD, "Old Example", true, 1920, null), gp(NOBIRTH, "Nobirth Example", true, null, null), gp(ACTIVE, "Active Example", true, 1920, null), gp(GONE, "Gone Example", false, 1850, 1920)
], unions: [], edges: [], generations: [] };
const VIEWPORTS = [["390", { width: 390, height: 844 }], ["1280", { width: 1280, height: 800 }]];

async function stub(page, { on = true, evidence = EVIDENCE, lifeStatus = 200 } = {}) {
  const seen = { lifeState: 0 };
  await page.route(/accounts\.google\.com|googleapis|gstatic/, (r) => r.abort());
  await page.route("**/_data/flags.json", (r) => r.fulfill({ json: { authV2: true, shellV2: false, personV2: false, postsV2: false, notifyV2: false, navMe: false, aboutCta: false, photoTags: false, profileLinks: false, familyViz: true, lifeDatesV1: true, lifeStateV1: on } }));
  await page.route("**/auth/session", (r) => r.fulfill({ json: { authenticated: true, sub: "I9999", grampsId: "I9999", label: "Sam Example" } }));
  await page.route("**/auth/refresh", (r) => r.fulfill({ status: 401, json: { error: "no refresh" } }));
  await page.route("**/api/me", (r) => r.fulfill({ json: { id: "I9999", label: "Sam Example", admin: false, can: {} } }));
  await page.route("**/api/life-state", (r) => { seen.lifeState += 1; return r.fulfill({ status: lifeStatus, json: lifeStatus === 200 ? evidence : { error: "boom" } }); });
  await page.route("**/api/records/Person/by-id/*", (r) => r.fulfill({ json: { handle: `h${OLD}` } }));
  await page.route(/\/api\/life-dates(\?|$)/, (r) => r.fulfill({ json: { birth: { class: "year", year: 1920 }, death: { class: "none", year: null }, livingByRule: true, sharedEvent: { birth: false, death: false } } }));
  await page.route(`**/person/${OLD}.json`, (r) => r.fulfill({ json: PERSON }));
  await page.route("**/person/index.json", (r) => r.fulfill({ json: MANIFEST }));
  await page.route("**/person/search-index.json", (r) => r.fulfill({ json: { documents: MANIFEST.people.map((p) => ({ grampsId: p.grampsId, searchText: p.displayName.toLowerCase() })) } }));
  await page.route("**/person/graph.json", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify(GRAPH) }));
  await page.route("**/media/tree_I9001.svg", (r) => r.fulfill({ contentType: "image/svg+xml", body: readFileSync(new URL("./fixtures/tree-synthetic.svg", import.meta.url), "utf8") }));
  return seen;
}
const noSideways = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
const meta = (page, name) => page.locator(".hfy-search__row", { hasText: name }).locator(".hfy-search__meta");

const SILENT = /living|status unknown|birth year unknown|help fill in|died|death|deceased|remembering| to unknown/i;

for (const [name, viewport] of VIEWPORTS) {
  test.describe(`${name}px`, () => {
    test.use({ viewport });

    test("person page: header, family list and years line show recorded facts only; a confirmed-living mark says living; axe and scroll clean", async ({ page }) => {
      const seen = await stub(page);
      await page.goto(`/person/?id=${OLD}`, { waitUntil: "domcontentloaded" });
      const header = page.locator("#person-hero .person-lifespan");
      await expect(header).toHaveText("born 1920");
      await expect(header.getByRole("link")).toHaveCount(0);
      const items = page.locator("#person-family-data .family-member");
      await expect(items.filter({ hasText: "Active Example" })).toContainText("living");
      await expect(items.filter({ hasText: "Nobirth Example" })).not.toContainText("living");
      await expect(page.locator("#person-family-data")).not.toContainText(/status unknown|birth year unknown/);
      await expect(page.locator('#person-hero [data-ld="line"]')).toHaveText("born 1920");
      expect(await page.locator("#person-hero").innerText()).not.toMatch(SILENT);
      expect(seen.lifeState, "one read of the marks per page load").toBe(1);
      await noSideways(page);
      expect(await axeViolations(page)).toEqual([]);
    });

    test("person page: flag off reads no 'living' either and asks for nothing", async ({ page }) => {
      const seen = await stub(page, { on: false });
      await page.goto(`/person/?id=${OLD}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("#person-hero .person-lifespan")).toHaveText("born 1920");
      await expect(page.locator("#person-family-data .family-member").filter({ hasText: "Active Example" })).not.toContainText("living");
      await expect(page.locator('#person-hero [data-ld="line"]')).toHaveText("born 1920");
      expect(await page.locator("body").innerText()).not.toMatch(/status unknown|help fill in/);
      expect(seen.lifeState).toBe(0);
    });

    test("person page: a failed read fails closed to no marks, never 'living'", async ({ page }) => {
      await stub(page, { lifeStatus: 500 });
      await page.goto(`/person/?id=${OLD}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("#person-hero .person-lifespan")).toHaveText("born 1920");
    });

    test("search: result lines show recorded years, 'living' only after a confirmed-living mark, and the living filter means that mark; axe clean", async ({ page }) => {
      const seen = await stub(page);
      await page.goto("/search/?q=Example&hfy_flags=searchV2", { waitUntil: "domcontentloaded" });
      const root = page.locator("#hfy-search-v2");
      await expect(meta(page, "Old Example")).toHaveText("born 1920");
      await expect(meta(page, "Nobirth Example")).toHaveCount(0);
      await expect(meta(page, "Active Example")).toHaveText("born 1920 \u00b7 living");
      await expect(meta(page, "Gone Example")).toHaveText("1850 – 1920");
      expect(seen.lifeState).toBe(1);
      await noSideways(page);
      expect(await axeViolations(page)).toEqual([]);
      await page.goto("/search/?q=Example&living=true&hfy_flags=searchV2", { waitUntil: "domcontentloaded" });
      await expect(root.getByRole("link", { name: /Active Example/ })).toBeVisible();
      await expect(root.getByRole("link", { name: /Old Example/ })).toHaveCount(0);
      await expect(root.getByRole("link", { name: /Nobirth Example/ })).toHaveCount(0);
    });

    test("search: flag off reads no 'living' and no open range", async ({ page }) => {
      const seen = await stub(page, { on: false });
      await page.goto("/search/?q=Example&hfy_flags=searchV2", { waitUntil: "domcontentloaded" });
      await expect(meta(page, "Old Example")).toHaveText("born 1920");
      await expect(meta(page, "Active Example")).toHaveText("born 1920");
      expect(seen.lifeState).toBe(0);
    });

    test("tree: the focus line shows recorded facts only; a confirmed-living mark adds 'living'", async ({ page }) => {
      await stub(page);
      const dim = () => page.locator("[data-tree-focus] .hfy-tree__dim").first();
      await page.goto(`/tree/?focus=${OLD}`, { waitUntil: "domcontentloaded" });
      await expect(dim()).toContainText("born 1920");
      await expect(dim()).not.toContainText(SILENT);
      await page.goto(`/tree/?focus=${ACTIVE}`, { waitUntil: "domcontentloaded" });
      await expect(dim()).toContainText("born 1920 \u00b7 living");
      await page.goto(`/tree/?focus=${NOBIRTH}`, { waitUntil: "domcontentloaded" });
      await expect(dim()).toContainText("years unknown");
      await noSideways(page);
      expect(await axeViolations(page)).toEqual([]);
    });

    test("tree: flag off", async ({ page }) => {
      const seen = await stub(page, { on: false });
      await page.goto(`/tree/?focus=${ACTIVE}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-tree-focus] .hfy-tree__dim").first()).toContainText("born 1920");
      await expect(page.locator("[data-tree-focus] .hfy-tree__dim").first()).not.toContainText(/living|status unknown/);
      expect(seen.lifeState).toBe(0);
    });
  });
}
