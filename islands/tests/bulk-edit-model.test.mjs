// HFY-TSK-446: the pure model of the admin bulk-edit pages (src/lib/bulk-edit-model.js). Synthetic ids only.
// Run: node --test tests/bulk-edit-model.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHOICES, MAX_IDS, bulkBody, confirmQuestion, countLine, errorText, listProblem, liveLine, parseIds, resultLines, viewForPath } from "../src/lib/bulk-edit-model.js";

test("parseIds: commas, spaces, semicolons and line breaks all separate; empties are dropped", () => {
  const p = parseIds("I0001, I0002;I0003\nI0004\r\n\tI0005 ,,  ; \n");
  assert.deepEqual(p.ids, ["I0001", "I0002", "I0003", "I0004", "I0005"]);
  assert.equal(p.count, 5);
  assert.deepEqual(p.odd, []);
  assert.equal(p.tooMany, false);
});

test("parseIds: lower case is tolerated and read as the same id; duplicates collapse in order", () => {
  assert.deepEqual(parseIds("i0001, I0001 i0002,i0001").ids, ["I0001", "I0002"]);
});

test("parseIds: empty and non-string input is no ids", () => {
  for (const v of ["", "   \n ", ",;,", null, undefined]) assert.deepEqual(parseIds(v), { ids: [], count: 0, odd: [], tooMany: false });
});

test("parseIds: entries that cannot be a person id are flagged but kept (the server lists them as not valid)", () => {
  const p = parseIds("I0001, 12, I00 01, #!, I0002");
  assert.deepEqual(p.ids, ["I0001", "12", "I00", "01", "#!", "I0002"]);
  assert.deepEqual(p.odd, ["12", "01", "#!"]);
});

test("parseIds: 500 is fine, 501 is too many", () => {
  const make = (n) => Array.from({ length: n }, (_, i) => `I${String(i).padStart(4, "0")}`).join(",");
  assert.equal(parseIds(make(MAX_IDS)).tooMany, false);
  const over = parseIds(make(MAX_IDS + 1));
  assert.equal(over.tooMany, true);
  assert.equal(over.count, 501);
  assert.match(listProblem(over), /501 ids\. at most 500 at a time/);
  assert.equal(listProblem(parseIds(make(MAX_IDS))), "");
  assert.match(listProblem(parseIds("")), /at least one/);
});

test("the live line: the count, with notes for odd entries and too many", () => {
  assert.equal(countLine(0), "no ids yet");
  assert.equal(countLine(1), "1 id found");
  assert.equal(countLine(12), "12 ids found");
  assert.equal(liveLine(parseIds("I0001, x!")), "2 ids found, 1 doesn't look like a person id");
  assert.equal(liveLine(parseIds("I0001,I0002,12,13")), "4 ids found, 2 don't look like a person id");
});

test("the body is exactly {state, ids}", () => {
  assert.deepEqual(Object.keys(bulkBody("living", ["I0001"])), ["state", "ids"]);
  assert.deepEqual(bulkBody("deceased", ["I0001", "I0002"]), { state: "deceased", ids: ["I0001", "I0002"] });
});

test("the confirm question names the count and the choice", () => {
  assert.equal(confirmQuestion("living", 12), "mark 12 people as confirmed living?");
  assert.equal(confirmQuestion("living", 1), "mark 1 person as confirmed living?");
  assert.equal(confirmQuestion("deceased", 3), "mark 3 people as confirmed deceased, death year unknown?");
});

test("the result lines: only the ones that apply; unknown and invalid list their ids", () => {
  const res = { updated: 12, unchanged: 3, hasDeath: 2, unknown: ["I0900"], invalid: ["zz!", "12"], total: 18 };
  const lines = resultLines("living", res);
  assert.deepEqual(lines.map((l) => l.key), ["updated", "unchanged", "hasDeath", "unknown", "invalid"]);
  assert.equal(lines[0].text, "12 people were marked as confirmed living.");
  assert.equal(lines[1].text, "3 were already marked confirmed living.");
  assert.equal(lines[2].text, "2 have a death date and were skipped.");
  assert.deepEqual(lines[3].ids, ["I0900"]);
  assert.deepEqual(lines[4].ids, ["zz!", "12"]);
  const one = resultLines("deceased", { updated: 1, unchanged: 1, hasDeath: 0, unknown: [], invalid: [] });
  assert.deepEqual(one.map((l) => l.text), ["1 person was marked as confirmed deceased, death year unknown.", "1 was already marked, or already has a death date."]);
  assert.deepEqual(resultLines("living", { updated: 0 }).map((l) => l.text), ["no one was newly marked."]);
  assert.equal(resultLines("living", null).length, 1);
});

test("error lines: every status gets a plain line; the list-keeping ones say so", () => {
  for (const s of [0, 401, 403, 404, 413, 422, 503, 500, undefined]) assert.match(errorText({ status: s }), /\S/);
  assert.match(errorText({ status: 0 }), /still here/);
  assert.match(errorText({ status: 403 }), /only admins/);
  assert.match(errorText({ status: 404 }), /isn't available yet/);
  assert.match(errorText({ status: 413 }), /at most 500/);
  assert.match(errorText({ status: 422 }), /no ids/);
  assert.match(errorText(new Error("x")), /something went wrong/);
});

test("paths and the choices", () => {
  assert.equal(viewForPath("/me/bulk-edit/"), "chooser");
  assert.equal(viewForPath("/me/bulk-edit/index.html"), "chooser");
  assert.equal(viewForPath("/me/bulk-edit/deceased/"), "deceased");
  assert.equal(viewForPath("/me/bulk-edit/living/index.html"), "living");
  assert.equal(viewForPath("/me/moderation/"), null);
  assert.deepEqual(CHOICES.map((c) => c.label), ["confirmed deceased, death year unknown", "confirmed living"]);
  assert.deepEqual(CHOICES.map((c) => c.href), ["/me/bulk-edit/deceased/", "/me/bulk-edit/living/"]);
});
