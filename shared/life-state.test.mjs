import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, LIFE_STATE, evidenceActive, lifeState, lifeStateDetail } from "./life-state.mjs";

const NOW = new Date("2026-06-15T12:00:00Z");
const Y = NOW.getUTCFullYear();
const ls = (o) => lifeState({ now: NOW, ...o });

test("the defaults and the states", () => {
  assert.deepEqual({ ...DEFAULTS }, { thresholdYears: 85, evidenceMonths: 24 });
  assert.deepEqual({ ...LIFE_STATE }, { deceased: "deceased", living: "living", unknown: "unknown" });
});

test("a recorded death is deceased, by flag or by year", () => {
  assert.equal(ls({ hasDeath: true }), "deceased");
  assert.equal(ls({ deathYear: 1990 }), "deceased");
  assert.equal(ls({ deathYear: "1990" }), "deceased");
  assert.equal(ls({ hasDeath: false, birthYear: Y - 10 }), "living");
});

test("a death overrides evidence", () => {
  assert.equal(ls({ hasDeath: true, evidenceAt: "2026-06-01", confirmedLivingAt: "2026-06-01", birthYear: Y - 10 }), "deceased");
  assert.equal(ls({ deathYear: 2001, evidenceAt: NOW }), "deceased");
});

test("age boundary: exactly the threshold is living, one more is unknown", () => {
  assert.equal(ls({ birthYear: Y - 85 }), "living");
  assert.equal(ls({ birthYear: Y - 86 }), "unknown");
  assert.equal(ls({ birthYear: Y }), "living");
  assert.equal(ls({ birthYear: Y - 90, thresholdYears: 90 }), "living");
  assert.equal(ls({ birthYear: Y - 91, thresholdYears: 90 }), "unknown");
});

test("no birth year and no evidence is unknown", () => {
  assert.equal(ls({}), "unknown");
  assert.equal(ls({ birthYear: null }), "unknown");
  assert.equal(ls({ birthYear: 0 }), "unknown");
  assert.equal(ls({ birthYear: "" }), "unknown");
  assert.equal(ls({ birthYear: "abc" }), "unknown");
  assert.equal(lifeState({ now: NOW, hasDeath: false }), "unknown");
});

test("a numeric string birth year works like an integer", () => {
  assert.equal(ls({ birthYear: String(Y - 85) }), "living");
  assert.equal(ls({ birthYear: String(Y - 86) }), "unknown");
  assert.equal(ls({ birthYear: ` ${Y - 20} ` }), "living");
  assert.equal(ls({ birthYear: "19.5" }), "unknown");
});

test("evidence keeps an old or undated person living", () => {
  assert.equal(ls({ birthYear: Y - 120, evidenceAt: "2026-01-01T00:00:00Z" }), "living");
  assert.equal(ls({ evidenceAt: "2025-06-15T12:00:00Z" }), "living");
  assert.equal(ls({ birthYear: Y - 120, confirmedLivingAt: NOW.getTime() }), "living");
  assert.equal(ls({ confirmedLivingAt: new Date("2025-01-01T00:00:00Z") }), "living");
});

test("evidence expires: 24 months is in, 25 months is out", () => {
  assert.equal(ls({ evidenceAt: "2024-06-15T12:00:00Z" }), "living");
  assert.equal(ls({ evidenceAt: "2024-06-15T11:59:59Z" }), "unknown");
  assert.equal(ls({ evidenceAt: "2024-05-15T12:00:00Z" }), "unknown");
  assert.equal(ls({ birthYear: Y - 100, confirmedLivingAt: "2024-05-01" }), "unknown");
  assert.equal(ls({ evidenceAt: "2024-05-15T12:00:00Z", evidenceMonths: 36 }), "living");
});

test("a future evidence date is ignored", () => {
  assert.equal(ls({ evidenceAt: "2026-06-16T12:00:00Z" }), "unknown");
  assert.equal(ls({ birthYear: Y - 120, confirmedLivingAt: "2030-01-01" }), "unknown");
  assert.equal(evidenceActive("2099-01-01", null, NOW, 24), false);
});

test("invalid dates are no evidence, and the other source still counts", () => {
  for (const bad of ["not a date", "", null, undefined, NaN, {}, true, new Date("x")]) {
    assert.equal(evidenceActive(bad, bad, NOW, 24), false, String(bad));
  }
  assert.equal(evidenceActive("junk", "2026-05-01", NOW, 24), true);
  assert.equal(ls({ evidenceAt: "junk" }), "unknown");
});

test("invalid options fall back to the defaults and the call never throws", () => {
  assert.equal(ls({ birthYear: Y - 85, thresholdYears: "x" }), "living");
  assert.equal(ls({ birthYear: Y - 86, thresholdYears: -1 }), "unknown");
  assert.equal(ls({ evidenceAt: "2025-01-01", evidenceMonths: NaN }), "living");
  assert.equal(lifeState(), "unknown");
  assert.equal(lifeState(undefined), "unknown");
  assert.ok(["living", "unknown"].includes(lifeState({ birthYear: Y - 5 })), "now defaults to the clock");
});

test("evidenceActive is pure over its arguments", () => {
  assert.equal(evidenceActive("2026-06-15T12:00:00Z", null, NOW, 0), true);
  assert.equal(evidenceActive(null, null, NOW, 24), false);
  assert.equal(evidenceActive("2026-01-31T00:00:00Z", null, new Date("2026-03-31T00:00:00Z"), 2), true);
});

// HFY-TSK-444: permanent admin marks, exclusive, with a fixed precedence.
const detail = (o) => lifeStateDetail({ now: NOW, ...o });

test("a recorded death beats every mark", () => {
  assert.deepEqual(detail({ hasDeath: true, markedLiving: true }), { state: "deceased", yearUnknown: false, reason: "death-recorded" });
  assert.deepEqual(detail({ deathYear: 1990, markedLiving: "2026-01-01", birthYear: Y - 10 }), { state: "deceased", yearUnknown: false, reason: "death-recorded" });
  assert.equal(detail({ hasDeath: true, markedDeceased: true }).yearUnknown, false); // redundant mark, harmless
});

test("a deceased mark: deceased with the year unknown, whatever the age and evidence", () => {
  assert.deepEqual(detail({ markedDeceased: true, birthYear: Y - 10, evidenceAt: NOW }), { state: "deceased", yearUnknown: true, reason: "marked-deceased" });
  assert.equal(detail({ markedDeceased: "2020-01-01" }).state, "deceased");
  assert.equal(lifeState({ now: NOW, markedDeceased: true }), "deceased");
});

test("a living mark: living whatever the age, and it never expires", () => {
  assert.deepEqual(detail({ markedLiving: true, birthYear: Y - 120 }), { state: "living", yearUnknown: false, reason: "marked-living" });
  assert.equal(detail({ markedLiving: "2016-06-15" }).state, "living"); // ten years old, no window
  assert.equal(detail({ markedLiving: "2016-06-15", birthYear: Y - 120 }).reason, "marked-living");
  assert.equal(detail({ markedLiving: new Date("1999-01-01") }).state, "living");
});

test("a deceased mark beats a living mark if both are ever supplied", () => {
  assert.equal(detail({ markedLiving: true, markedDeceased: true }).state, "deceased");
});

test("no mark: false, null, empty and an invalid date are not marks", () => {
  for (const v of [false, null, undefined, "", "not a date"]) {
    assert.equal(detail({ markedLiving: v, markedDeceased: v }).state, "unknown");
  }
});

test("without marks the old rule stands, with its reason", () => {
  assert.deepEqual(detail({ evidenceAt: "2026-06-01" }), { state: "living", yearUnknown: false, reason: "evidence" });
  assert.equal(detail({ confirmedLivingAt: "2020-01-01" }).state, "unknown"); // the legacy windowed input still expires
  assert.deepEqual(detail({ birthYear: Y - 40 }), { state: "living", yearUnknown: false, reason: "age" });
  assert.deepEqual(detail({ birthYear: Y - 90 }), { state: "unknown", yearUnknown: false, reason: "age" });
  assert.deepEqual(detail({}), { state: "unknown", yearUnknown: false, reason: "no-birth-year" });
  assert.deepEqual(lifeStateDetail(), { state: "unknown", yearUnknown: false, reason: "no-birth-year" });
});

// HFY-TSK-447 (ruling P5-R11): what a page may SAY. "living" only for a confirmed-living mark; a death only for a recorded death or the confirmed-deceased mark.
import { displayState } from "./life-state.mjs";
test("displayState: no mark and no death is 'none', whatever the age or the evidence (a missing death date never implies living)", () => {
  assert.equal(displayState({}), "none");
  assert.equal(displayState({ birthYear: 2000, evidenceAt: "2026-11-01", now: new Date("2026-11-28") }), "none");
  assert.equal(displayState({ birthYear: 1900 }), "none");
  assert.equal(displayState(null), "none");
});
test("displayState: a living mark reads living, a deceased mark or a recorded death reads deceased, with the lifeStateDetail precedence", () => {
  assert.equal(displayState({ markedLiving: true }), "living");
  assert.equal(displayState({ markedLiving: "2019-01-01" }), "living");
  assert.equal(displayState({ markedDeceased: true }), "deceased");
  assert.equal(displayState({ markedLiving: true, markedDeceased: true }), "deceased");
  assert.equal(displayState({ markedLiving: true, deathYear: 1970 }), "deceased");
  assert.equal(displayState({ hasDeath: true }), "deceased");
  assert.equal(displayState({ markedLiving: false, markedDeceased: "nope" }), "none");
});
test("displayState agrees with lifeStateDetail wherever a mark or a death decides", () => {
  for (const markedLiving of [undefined, true, "2020-01-01"]) for (const markedDeceased of [undefined, true]) for (const deathYear of [undefined, 1970]) {
    const d = lifeStateDetail({ deathYear, markedLiving, markedDeceased });
    const shown = displayState({ deathYear, markedLiving, markedDeceased });
    if (d.reason === "marked-living") assert.equal(shown, "living");
    else if (d.reason === "death-recorded" || d.reason === "marked-deceased") assert.equal(shown, "deceased");
  }
});
