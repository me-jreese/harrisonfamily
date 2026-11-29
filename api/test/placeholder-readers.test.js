// HFY-TSK-459: the unknown-parent placeholder in the hfy-api store readers and the write gate. Synthetic people and ids only.
import { beforeEach, describe, expect, it } from "vitest";
import { createFakeDdb, cmds } from "./world.js";
import { applyBatch } from "../src/sync/apply.js";
import { headKey } from "../src/sync/store.js";
import { recordGet, recordByGrampsId } from "../src/records/read.js";
import { buildBundle } from "../src/records/edit-bundle.js";
import { buildCatalog } from "../src/media-browser.js";
import { peopleReached } from "../src/record-change-fanout.js";
import { StoreView, storeView } from "../src/records/index.js";

const h = (n) => n.toString(16).padStart(28, "0");
const typ = (cls, value, string = "") => ({ _class: cls, value, string });
const MARK = { _class: "Attribute", type: typ("AttributeType", 0, "hfy-placeholder"), value: "unknown-parent" };
const name = (first, surname) => ({ _class: "Name", first_name: first, surname_list: [{ _class: "Surname", surname, primary: true }] });
const person = (n, first, last, extra = {}) => ({ _class: "Person", handle: h(n), gramps_id: `ITEST${n}`, change: 1, private: false, gender: 1, primary_name: name(first, last), event_ref_list: [], family_list: [], parent_family_list: [], attribute_list: [], media_list: [], note_list: [], birth_ref_index: -1, death_ref_index: -1, ...extra });
const family = (n, extra = {}) => ({ _class: "Family", handle: h(1000 + n), gramps_id: `FTEST${n}`, change: 1, private: false, father_handle: null, mother_handle: null, child_ref_list: [], event_ref_list: [], type: typ("FamilyRelType", 0), ...extra });
const create = (obj) => ({ op: "create", class: obj._class, handle: obj.handle, base_version: null, obj });

const NOW = Date.UTC(2027, 9, 13, 12, 0, 0);
function world() {
  const ddb = createFakeDdb();
  ddb.rows.set("SYNC#HEAD\u0000META", { ...headKey(), seq: 0, seeded: true, writes_enabled: true });
  const ctx = { ddb, cmds, table: "hfy-app", now: () => NOW, uid: (() => { let u = 0; return () => `u${++u}`; })(), unsafeNoValidate: true, log: { warn() {}, error() {} }, txnOpts: { sleep: async () => {} } };
  let k = 0;
  const apply = (ops, origin = "desktop") => applyBatch(ctx, { principal: "svc-test", origin, idempotencyKey: `k${++k}`, ops });
  return { ddb, ctx, apply };
}

const PAT = person(1, "Pat", "Aster", { family_list: [h(1001), h(1002)] });
const QUIN = person(2, "Quin", "Birch", { family_list: [h(1001)] });
const GHOST = person(3, "Unknown", "Unknown", { family_list: [h(1002)], attribute_list: [MARK] });
const KAI = person(4, "Kai", "Aster", { parent_family_list: [h(1001)] });
const LEE = person(5, "Lee", "Aster", { parent_family_list: [h(1002)] });
const TREE = () => [
  PAT, QUIN, GHOST, KAI, LEE,
  family(1, { father_handle: h(1), mother_handle: h(2), child_ref_list: [{ _class: "ChildRef", ref: h(4) }] }),
  family(2, { father_handle: h(1), mother_handle: h(3), child_ref_list: [{ _class: "ChildRef", ref: h(5) }] }),
];
const member = { id: "ITEST4" };
const admin = { id: "ITEST1", admin: true };
const body = (r) => (typeof r.body === "string" ? JSON.parse(r.body) : r.body);

describe("reads: the placeholder is not found, a family shows the known parent only", () => {
  let w;
  beforeEach(async () => { w = world(); await w.apply(TREE().map(create)); });

  it("GET /api/records/Person/:handle answers 404 for a member and for an admin, and a real person 200", async () => {
    for (const actor of [member, admin]) {
      await expect(recordGet({ store: w.ctx, actor, params: { class: "Person", handle: h(3) } })).rejects.toMatchObject({ status: 404 });
    }
    expect(body(await recordGet({ store: w.ctx, actor: member, params: { class: "Person", handle: h(1) } })).gramps_id).toBe("ITEST1");
  });

  it("GET /api/records/Person/by-id/:gramps_id answers 404 for the placeholder", async () => {
    for (const actor of [member, admin]) {
      await expect(recordByGrampsId({ store: w.ctx, actor, params: { gramps_id: "ITEST3" } })).rejects.toMatchObject({ status: 404 });
    }
  });

  it("a family with the placeholder shows the known parent only; the ordinary family is unchanged", async () => {
    const one = body(await recordGet({ store: w.ctx, actor: member, params: { class: "Family", handle: h(1002) } }));
    expect(one.obj.father_handle).toBe(h(1));
    expect(one.obj.mother_handle).toBeNull();
    expect(one.obj.child_ref_list.map((c) => c.ref)).toEqual([h(5)]);
    const two = body(await recordGet({ store: w.ctx, actor: member, params: { class: "Family", handle: h(1001) } }));
    expect(two.obj.mother_handle).toBe(h(2));
  });

  it("the edit bundle of the placeholder is hidden, and a family bundle neither shows nor stubs it", async () => {
    expect(await buildBundle(w.ctx, admin, "Person", h(3))).toBeNull();
    const b = await buildBundle(w.ctx, member, "Family", h(1002));
    expect(b.obj.mother_handle).toBeNull();
    expect(Object.keys(b.related)).not.toContain(`Person:${h(3)}`);
    expect(JSON.stringify(b)).not.toContain("Unknown");
  });

  it("the Unknown Unknown fallback hides an unmarked placeholder too", async () => {
    const w2 = world();
    await w2.apply([create(person(3, "Unknown", "Unknown", { family_list: [h(1002)] }))]);
    await expect(recordGet({ store: w2.ctx, actor: member, params: { class: "Person", handle: h(3) } })).rejects.toMatchObject({ status: 404 });
  });
});

describe("lists and fan-out never include the placeholder", () => {
  it("the media browser catalogue holds no placeholder person or tag", () => {
    const media = { _class: "Media", handle: h(900), gramps_id: "OTEST1", private: false, path: "x.jpg", mime: "image/jpeg", desc: "a photo" };
    const ref = { _class: "MediaRef", ref: h(900), rect: null, private: false };
    const heads = [
      { class: "Person", handle: h(1), gramps_id: "ITEST1", version: 1, obj: person(1, "Pat", "Aster", { media_list: [ref] }) },
      { class: "Person", handle: h(3), gramps_id: "ITEST3", version: 1, obj: person(3, "Unknown", "Unknown", { attribute_list: [MARK], media_list: [ref] }) },
      { class: "Media", handle: h(900), gramps_id: "OTEST1", version: 1, obj: media },
    ];
    const cat = buildCatalog({ heads, index: new Map([[h(900), { handle: h(900), s3Key: `media/${h(900)}.jpg`, missing: false }]]), posts: [], hidden: new Set(), viewer: { id: "ITEST4" }, base: "https://example.invalid" });
    const text = JSON.stringify(cat);
    expect(text).toContain("ITEST1");
    expect(text).not.toContain("ITEST3");
    expect(text).not.toContain("Unknown");
  });

  it("a change to a family reaches the real people, never the placeholder", async () => {
    const w = world();
    await w.apply(TREE().map(create));
    const view = await storeView(w.ctx);
    const reached = peopleReached(view, [`Family:${h(1002)}`]);
    expect([...reached].sort()).toEqual(["ITEST1", "ITEST5"]);
  });
});

describe("writes: the web never creates or edits the placeholder", () => {
  let w;
  beforeEach(async () => { w = world(); await w.apply(TREE().map(create)); });

  it("the desktop may create and edit it", async () => {
    await w.apply([create(person(6, "Unknown", "Unknown", { attribute_list: [MARK] }))]);
    const v = await storeView(w.ctx);
    expect(v.heads.get(`Person:${h(3)}`).version).toBe(1);
  });

  for (const origin of ["self", "admin", "proposal", "graduation", "tag", "moderation"]) {
    it(`origin ${origin}: creating a placeholder, marking a person, and editing or deleting the placeholder are all refused`, async () => {
      const refused = async (ops) => expect(w.apply(ops, origin)).rejects.toMatchObject({ status: 403, code: "placeholder_desktop_only" });
      await refused([create(person(7, "Real", "Name", { attribute_list: [MARK] }))]);
      await refused([{ op: "update", class: "Person", handle: h(1), base_version: 1, obj: { ...PAT, attribute_list: [MARK] } }]);
      await refused([{ op: "update", class: "Person", handle: h(3), base_version: 1, obj: { ...GHOST, gender: 0 } }]);
      await refused([{ op: "delete", class: "Person", handle: h(3), base_version: 1, reason: "delete" }]);
    });
  }

  it("a web write to an ordinary person is not affected by the gate", async () => {
    const res = await w.apply([{ op: "update", class: "Person", handle: h(1), base_version: 1, obj: { ...PAT, gender: 0 } }], "self");
    expect(res).toBeTruthy();
  });
});
