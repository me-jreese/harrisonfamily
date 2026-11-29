// HFY-TSK-446 (flag lifeStateV1): the admin "bulk edit" pages at 390 and 1280, axe clean, with a stubbed API: the settings link for admins, the chooser, both paste-list
// pages (mixed separators and the live count, the in-page confirm step, the request body exactly {state, ids}, every field of the result, the error lines with the text kept),
// the member and flag-off states and the signed-out line. Synthetic ids only.
// HFY_SITE=<dir> PW_PORT=<port> npx playwright test tests/bulk-edit.spec.mjs --workers=1
import { test, expect } from "@playwright/test";
import { axeViolations } from "./axe.mjs";

const VIEWPORTS = [["390", { width: 390, height: 844 }], ["1280", { width: 1280, height: 800 }]];
const ME = "I9003";
const FLAGS = { authV2: true, shellV2: false, personV2: false, postsV2: false, searchV2: false, notifyV2: false, navMe: true, lifeStateV1: true };

async function stub(page, { flags = {}, admin = true, session = ME, bulk = null } = {}) {
  const s = { posts: [], bundles: [], meCalls: 0 };
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.route("**/api/**", (r) => r.fulfill({ json: {} })); // first: the last route registered wins
  await page.route("**/_data/flags.json", (r) => r.fulfill({ json: { ...FLAGS, ...flags } }));
  await page.route("**/auth/session", (r) => r.fulfill({ json: session ? { authenticated: true, sub: session, grampsId: session, label: "Example" } : { authenticated: false } }));
  await page.route("**/auth/refresh", (r) => r.fulfill({ status: 401, json: { error: "no refresh" } }));
  await page.route(/\/js\/islands\/bulk-edit\./, (r) => { s.bundles.push(r.request().url()); return r.continue(); });
  await page.route("**/api/me", (r) => { s.meCalls += 1; return r.fulfill(session ? { json: { id: session, label: "Example", admin, can: {}, badges: {} } } : { status: 401, json: { error: "unauthenticated" } }); });
  await page.route("**/api/life-state/bulk", async (r) => {
    const body = JSON.parse(r.request().postData() || "{}");
    s.posts.push({ method: r.request().method(), body });
    if (bulk) { const a = await bulk(body, s); if (a) return r.fulfill(a); }
    return r.fulfill({ json: { updated: body.ids.length, unchanged: 0, hasDeath: 0, unknown: [], invalid: [], total: body.ids.length } });
  });
  await page.route("**/person/index.json", (r) => r.fulfill({ json: { people: [] } }));
  return s;
}
const go = async (page, path, opts) => { const s = await stub(page, opts); await page.goto(path, { waitUntil: "domcontentloaded" }); return s; };
const q = (page, k) => page.locator(`[data-bulk="${k}"]`);
const noScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const smallTargets = (page) => page.evaluate(() => [...document.querySelectorAll("main a[href], main button, main textarea")].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.height < 43.5 || r.width < 43.5) && !el.closest(".site-footer"); }).map((el) => el.textContent.trim().slice(0, 20)));

for (const [name, viewport] of VIEWPORTS) {
  test.describe(name, () => {
    test.use({ viewport });

    test("the settings hub shows 'bulk edit' to an admin only", async ({ page }) => {
      await go(page, "/me/");
      const link = page.locator('.hfy-settings [data-hfy-setting="bulk-edit"]');
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href", "/me/bulk-edit/");
      await expect(link.locator(".hfy-settings__label")).toHaveText("bulk edit");
    });

    test("the chooser: two big options, axe clean, 44px targets", async ({ page }) => {
      await go(page, "/me/bulk-edit/");
      await expect(page.getByRole("heading", { level: 1, name: "bulk edit" })).toBeVisible();
      const dec = page.getByRole("link", { name: /confirmed deceased, death year unknown/ });
      const liv = page.getByRole("link", { name: /^confirmed living/ });
      await expect(dec).toHaveAttribute("href", "/me/bulk-edit/deceased/");
      await expect(liv).toHaveAttribute("href", "/me/bulk-edit/living/");
      await expect(page.locator("[data-bulk-off]")).toHaveCount(0);
      expect(await smallTargets(page)).toEqual([]);
      expect(await noScroll(page)).toBe(true);
      expect(await axeViolations(page)).toEqual([]);
      await dec.click();
      await expect(page).toHaveURL(/\/me\/bulk-edit\/deceased\/$/);
      await expect(q(page, "ids")).toBeVisible();
    });

    test("living: mixed separators give the live count; submit asks first; the body is exactly {state, ids}; the result says every field", async ({ page }) => {
      const s = await go(page, "/me/bulk-edit/living/", { bulk: () => ({ json: { updated: 4, unchanged: 2, hasDeath: 1, unknown: ["I0900"], invalid: ["zz!"], total: 8 } }) });
      await expect(page.getByRole("heading", { level: 1, name: "confirmed living" })).toBeVisible();
      await expect(q(page, "does")).toContainText("permanent");
      await expect(q(page, "does")).toContainText("death date");
      await expect(q(page, "count")).toHaveText("no ids yet");
      await expect(page.getByLabel("person ids")).toBeVisible();
      await q(page, "ids").fill("i0001, I0002;I0003\n  I0004 ,,i0001\nI0900 zz!");
      await expect(q(page, "count")).toHaveText("6 ids found, 1 doesn't look like a person id");
      expect(await smallTargets(page)).toEqual([]);
      await q(page, "submit").click();
      await expect(q(page, "confirm")).toBeVisible();
      await expect(q(page, "confirm")).toContainText("mark 6 people as confirmed living?");
      expect(s.posts).toHaveLength(0); // nothing is sent before the confirm
      expect(await axeViolations(page)).toEqual([]);
      // cancel returns to the box with the text intact
      await q(page, "confirm-no").click();
      await expect(q(page, "ids")).toHaveValue(/I0004/);
      await q(page, "submit").click();
      await q(page, "confirm-yes").click();
      await expect(q(page, "result")).toBeVisible();
      expect(s.posts).toHaveLength(1);
      expect(s.posts[0]).toEqual({ method: "POST", body: { state: "living", ids: ["I0001", "I0002", "I0003", "I0004", "I0900", "Zz!"] } });
      const r = q(page, "result");
      await expect(r.locator('[data-bulk-result="updated"]')).toHaveText("4 people were marked as confirmed living.");
      await expect(r.locator('[data-bulk-result="unchanged"]')).toHaveText("2 were already marked confirmed living.");
      await expect(r.locator('[data-bulk-result="hasDeath"]')).toHaveText("1 has a death date and was skipped.");
      await expect(r.locator('[data-bulk-result="unknown"]')).toContainText("I0900");
      await expect(r.locator('[data-bulk-result="invalid"]')).toContainText("zz!");
      expect(await axeViolations(page)).toEqual([]);
      await expect(page.getByRole("link", { name: "back to bulk edit" })).toHaveAttribute("href", "/me/bulk-edit/");
      await q(page, "more").click();
      await expect(q(page, "ids")).toHaveValue("");
      await expect(q(page, "count")).toHaveText("no ids yet");
    });

    test("deceased: the body says deceased and the confirm names that choice", async ({ page }) => {
      const s = await go(page, "/me/bulk-edit/deceased/");
      await q(page, "ids").fill("I0001");
      await q(page, "submit").click();
      await expect(q(page, "confirm")).toContainText("mark 1 person as confirmed deceased, death year unknown?");
      await q(page, "confirm-yes").click();
      await expect(q(page, "result")).toContainText("1 person was marked as confirmed deceased, death year unknown.");
      expect(s.posts[0].body).toEqual({ state: "deceased", ids: ["I0001"] });
    });

    test("empty and over-500 are refused before anything is sent", async ({ page }) => {
      const s = await go(page, "/me/bulk-edit/living/");
      await q(page, "submit").click();
      await expect(q(page, "problem")).toContainText("paste at least one person id");
      await q(page, "ids").fill(Array.from({ length: 501 }, (_, i) => `I${String(i).padStart(4, "0")}`).join(","));
      await expect(q(page, "count")).toContainText("501 ids found");
      await q(page, "submit").click();
      await expect(q(page, "problem")).toContainText("at most 500 at a time");
      await expect(q(page, "confirm")).toHaveCount(0);
      expect(s.posts).toHaveLength(0);
    });

    for (const [status, words, json] of [[403, "only admins can do this", { error: "forbidden" }], [404, "isn't available yet", { error: "not_found" }], [413, "at most 500", { error: "too_large" }], [422, "no ids to send", { error: "empty" }], [500, "something went wrong", { error: "server" }]]) {
      test(`a ${status} answer gets a plain line and the text stays`, async ({ page }) => {
        const s = await go(page, "/me/bulk-edit/living/", { bulk: () => ({ status, json }) });
        await q(page, "ids").fill("I0001, I0002");
        await q(page, "submit").click();
        await q(page, "confirm-yes").click();
        await expect(q(page, "problem")).toContainText(words);
        await expect(q(page, "ids")).toHaveValue("I0001, I0002");
        await expect(q(page, "submit")).toBeVisible();
        expect(s.posts).toHaveLength(1);
      });
    }

    test("a network failure gets a plain line and the text stays", async ({ page }) => {
      await stub(page);
      await page.route("**/api/life-state/bulk", (r) => r.abort());
      await page.goto("/me/bulk-edit/deceased/", { waitUntil: "domcontentloaded" });
      await q(page, "ids").fill("I0001");
      await q(page, "submit").click();
      await q(page, "confirm-yes").click();
      await expect(q(page, "problem")).toContainText("couldn't reach the site");
      await expect(q(page, "ids")).toHaveValue("I0001");
    });

    test("a member sees 'this page is for admins', no form, and no link in settings", async ({ page }) => {
      await go(page, "/me/bulk-edit/living/", { admin: false });
      await expect(q(page, "not-admin")).toHaveText("this page is for admins.");
      await expect(page.locator("textarea")).toHaveCount(0);
      await expect(page.locator("[data-bulk-off]")).toHaveCount(0);
      expect(await axeViolations(page)).toEqual([]);
      await page.goto("/me/", { waitUntil: "domcontentloaded" });
      await expect(page.locator('.hfy-settings [data-hfy-setting="notifications"]')).toBeVisible();
      await expect(page.locator('.hfy-settings [data-hfy-setting="bulk-edit"]')).toHaveCount(0);
    });

    test("flag off: 'not available yet', no bundle, no request, no settings link", async ({ page }) => {
      const s = await go(page, "/me/bulk-edit/", { flags: { lifeStateV1: false } });
      await expect(page.locator("[data-bulk-off]")).toHaveText("bulk edit isn't available yet.");
      await page.waitForTimeout(300);
      expect(s.bundles).toEqual([]);
      expect(s.meCalls).toBe(0);
      await page.goto("/me/", { waitUntil: "domcontentloaded" });
      await expect(page.locator('.hfy-settings [data-hfy-setting="notifications"]')).toBeVisible();
      await expect(page.locator('.hfy-settings [data-hfy-setting="bulk-edit"]')).toHaveCount(0);
    });

    test("signed out: the sign-in line, no form", async ({ page }) => {
      await go(page, "/me/bulk-edit/deceased/", { session: null });
      await expect(q(page, "signin")).toContainText("sign in to use bulk edit");
      await expect(page.locator("textarea")).toHaveCount(0);
    });
  });
}
