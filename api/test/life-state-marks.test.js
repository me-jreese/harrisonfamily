// HFY-TSK-444 (HFY-ISS-031): the permanent admin marks, "confirmed living" and "confirmed deceased (year unknown)": exclusive, one at a time and in bulk,
// and what On this day does with them. Display only. Synthetic people only.
import { beforeEach, describe, expect, it } from "vitest";
import { cmds, makeApi, signToken, TABLE } from "./world.js";
import { confirmKeys, normalizeId, MAX_BULK } from "../src/life-state.js";
import { createPersonIndexReader, indexDeathMap } from "../src/life-state-index.js";
import { TYPE } from "../src/onthisday/build.js";

const T0 = Date.UTC(2027, 9, 13, 12, 0, 0);
const ADMIN = "I0099";
const MEMBER = "ITEST1";
// ITEST1..ITEST5 exist and have no death; ITEST7 and ITEST8 exist and have a recorded death. Anything else is unknown.
const PEOPLE = new Map([["ITEST1", false], ["ITEST2", false], ["ITEST3", false], ["ITEST4", false], ["ITEST5", false], ["ITEST7", true], ["ITEST8", true]]);
const index = async () => new Map([...PEOPLE].map(([id, hasDeath]) => [id, { hasDeath }]));

function world(extra = {}, flags = { lifeStateV1: true }) {
  return makeApi({ admins: [ADMIN], flags, clock: () => T0, extraDeps: { readPersonIndex: index, listMembers: async () => new Set(["ITEST1"]), ...extra } });
}
const get = (w, token) => w.call("GET", "/api/life-state", { token, ct: undefined });
const post = (w, token, path, body) => w.call("POST", `/api/life-state/${path}`, { token, body });
const stored = async (w, id) => (await w.ddb.send(new cmds.GetCommand({ TableName: TABLE, Key: confirmKeys(id) }))).Item;
const audits = async (w) => (await w.ddb.send(new cmds.QueryCommand({ TableName: TABLE, IndexName: "GSI1", KeyConditionExpression: "GSI1PK = :pk", ExpressionAttributeValues: { ":pk": "AUDIT" } }))).Items.filter((a) => a.op.startsWith("lifestate."));

describe("POST /api/life-state/mark", () => {
  let w, admin, member;
  beforeEach(async () => { w = world(); [admin, member] = await Promise.all([signToken(ADMIN), signToken(MEMBER)]); });

  it("sets a living mark, then a deceased mark replaces it in the same item (exclusive), then none removes it", async () => {
    expect((await post(w, admin, "mark", { person: "ITEST2", state: "living" })).body).toEqual({ person: "ITEST2", state: "living", at: "2027-10-13" });
    expect(await stored(w, "ITEST2")).toMatchObject({ state: "living", by: ADMIN, entity: "life-confirmed" });
    let g = (await get(w, member)).body;
    expect(g.confirmed).toEqual([{ person: "ITEST2", at: "2027-10-13" }]);
    expect(g.deceased).toEqual([]);

    expect((await post(w, admin, "mark", { person: "ITEST2", state: "deceased" })).body).toEqual({ person: "ITEST2", state: "deceased", at: "2027-10-13" });
    expect(await stored(w, "ITEST2")).toMatchObject({ state: "deceased" });
    g = (await get(w, member)).body;
    expect(g.confirmed).toEqual([]);
    expect(g.deceased).toEqual([{ person: "ITEST2", at: "2027-10-13" }]);

    expect((await post(w, admin, "mark", { person: "ITEST2", state: "living" })).body.state).toBe("living"); // only an admin's living mark changes a deceased mark
    expect((await get(w, member)).body.deceased).toEqual([]);

    expect((await post(w, admin, "mark", { person: "ITEST2", state: "none" })).body).toEqual({ person: "ITEST2", state: "none", at: null });
    expect(await stored(w, "ITEST2")).toBeUndefined();
    expect((await post(w, admin, "mark", { person: "ITEST2", state: "none" })).status).toBe(200); // idempotent
  });

  it("marks never expire: a living mark and a deceased mark from years ago are still listed", async () => {
    for (const [person, state] of [["ITEST3", "living"], ["ITEST4", "deceased"]]) {
      const at = "2015-01-01T00:00:00.000Z";
      await w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys(person), GSI1PK: "LIFECONF", GSI1SK: person, entity: "life-confirmed", person, state, at, by: ADMIN } }));
    }
    const g = (await get(w, member)).body;
    expect(g.confirmed).toEqual([{ person: "ITEST3", at: "2015-01-01" }]);
    expect(g.deceased).toEqual([{ person: "ITEST4", at: "2015-01-01" }]);
  });

  it("an old item with no state is a living mark", async () => {
    await w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys("ITEST5"), GSI1PK: "LIFECONF", GSI1SK: "ITEST5", entity: "life-confirmed", person: "ITEST5", at: "2026-01-01T00:00:00.000Z", by: ADMIN } }));
    const g = (await get(w, member)).body;
    expect(g.confirmed).toEqual([{ person: "ITEST5", at: "2026-01-01" }]);
    expect(g.deceased).toEqual([]);
    expect((await post(w, admin, "mark", { person: "ITEST5", state: "deceased" })).status).toBe(200); // replaces it
    expect((await get(w, member)).body.confirmed).toEqual([]);
  });

  it("a recorded death date: a living mark is refused (409), a deceased mark is unchanged and nothing is written", async () => {
    const live = await post(w, admin, "mark", { person: "ITEST7", state: "living" });
    expect(live.status).toBe(409);
    expect(live.body.error).toBe("has_death_date");
    const dead = await post(w, admin, "mark", { person: "ITEST7", state: "deceased" });
    expect(dead.status).toBe(200);
    expect(dead.body).toEqual({ person: "ITEST7", state: "unchanged", reason: "has_death_date" });
    expect(await stored(w, "ITEST7")).toBeUndefined();
    expect((await w.call("POST", "/api/life-state/confirm", { token: admin, body: { person: "ITEST7" } })).status).toBe(409); // the alias answers the same
    expect((await audits(w))).toEqual([]);
  });

  it("a living mark stored before the person's death was recorded is inert: not listed, nothing deleted", async () => {
    await w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys("ITEST8"), GSI1PK: "LIFECONF", GSI1SK: "ITEST8", entity: "life-confirmed", person: "ITEST8", state: "living", at: "2026-01-01T00:00:00.000Z", by: ADMIN } }));
    await w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys("ITEST7"), GSI1PK: "LIFECONF", GSI1SK: "ITEST7", entity: "life-confirmed", person: "ITEST7", state: "deceased", at: "2026-01-01T00:00:00.000Z", by: ADMIN } }));
    const g = (await get(w, member)).body;
    expect(g.confirmed).toEqual([]);
    expect(g.deceased).toEqual([{ person: "ITEST7", at: "2026-01-01" }]); // a deceased mark stays listed
    expect(await stored(w, "ITEST8")).toBeDefined();
  });

  it("an unreadable people list still answers the GET (every living mark listed) and is a 503 on a write", async () => {
    const w2 = world({ readPersonIndex: async () => { throw new Error("down"); } });
    await w2.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys("ITEST8"), GSI1PK: "LIFECONF", GSI1SK: "ITEST8", entity: "life-confirmed", person: "ITEST8", state: "living", at: "2026-01-01T00:00:00.000Z", by: ADMIN } }));
    expect((await get(w2, member)).body.confirmed).toEqual([{ person: "ITEST8", at: "2026-01-01" }]);
    expect((await post(w2, admin, "mark", { person: "ITEST1", state: "living" })).status).toBe(503);
  });

  it("unknown person is 404, a bad body is 400, a member is 403, signed out is 401", async () => {
    expect((await post(w, admin, "mark", { person: "ITESTX", state: "living" })).status).toBe(404);
    expect((await post(w, admin, "mark", { person: "ITESTX", state: "living" })).body.error).toBe("not_found");
    for (const body of [{}, { person: "ITEST1" }, { person: "ITEST1", state: "dead" }, { person: "I#1", state: "living" }, { person: 5, state: "living" }, { state: "living" }]) {
      expect((await post(w, admin, "mark", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await post(w, member, "mark", { person: "ITEST1", state: "living" })).status).toBe(403);
    expect(await stored(w, "ITEST1")).toBeUndefined();
    expect((await post(w, undefined, "mark", { person: "ITEST1", state: "living" })).status).toBe(401);
  });

  it("writes one audit entry per change, with the admin's id and no email", async () => {
    await post(w, admin, "mark", { person: "ITEST2", state: "deceased" });
    await post(w, admin, "mark", { person: "ITEST2", state: "living" });
    await post(w, admin, "mark", { person: "ITEST2", state: "none" });
    const a = await audits(w);
    expect(a.map((x) => x.op).sort()).toEqual(["lifestate.confirm", "lifestate.mark", "lifestate.unconfirm"]);
    expect(a.every((x) => x.principal === ADMIN && !JSON.stringify(x).includes("@"))).toBe(true);
    expect(a.find((x) => x.op === "lifestate.mark")).toMatchObject({ before: { state: "none" }, after: { state: "deceased" } });
    expect(a.find((x) => x.op === "lifestate.confirm")).toMatchObject({ before: { state: "deceased" }, after: { state: "living" } });
  });

  it("the old routes are aliases: confirm marks living (replacing a deceased mark), DELETE removes either mark", async () => {
    await post(w, admin, "mark", { person: "ITEST3", state: "deceased" });
    expect((await w.call("POST", "/api/life-state/confirm", { token: admin, body: { person: "ITEST3" } })).body).toEqual({ person: "ITEST3", at: "2027-10-13" });
    expect(await stored(w, "ITEST3")).toMatchObject({ state: "living" });
    await post(w, admin, "mark", { person: "ITEST3", state: "deceased" });
    expect((await w.call("DELETE", "/api/life-state/confirm/ITEST3", { token: admin, ct: undefined })).status).toBe(204);
    expect(await stored(w, "ITEST3")).toBeUndefined();
  });

  it("without a people list the existence check (personExists) still answers 404 and nobody has a death", async () => {
    const w2 = makeApi({ admins: [ADMIN], flags: { lifeStateV1: true }, clock: () => T0, extraDeps: { personExists: async (id) => id !== "ITESTX" } });
    expect((await post(w2, admin, "mark", { person: "ITESTX", state: "living" })).status).toBe(404);
    expect((await post(w2, admin, "mark", { person: "ITEST7", state: "living" })).status).toBe(200);
  });
});

describe("POST /api/life-state/bulk", () => {
  let w, admin, member;
  beforeEach(async () => { w = world(); [admin, member] = await Promise.all([signToken(ADMIN), signToken(MEMBER)]); });
  const bulk = (state, ids, token = admin) => post(w, token, "bulk", { state, ids });

  it("happy path: updated, unchanged, hasDeath, unknown and invalid, duplicates and prefix case folded", async () => {
    await post(w, admin, "mark", { person: "ITEST2", state: "living" });
    const r = await bulk("living", ["ITEST1", " itest1 ".replace("itest1", "iTEST1"), "ITEST2", "ITEST7", "ITESTX", "  ", "I#1", 12, "ITEST3"]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ updated: 2, unchanged: 1, hasDeath: 1, unknown: ["ITESTX"], invalid: ["", "I#1", "12"], total: 5 });
    expect(await stored(w, "ITEST1")).toMatchObject({ state: "living", by: ADMIN });
    expect(await stored(w, "ITEST3")).toMatchObject({ state: "living" });
    expect(await stored(w, "ITEST7")).toBeUndefined();
    expect((await get(w, member)).body.confirmed.map((x) => x.person)).toEqual(["ITEST1", "ITEST2", "ITEST3"]);
  });

  it("deceased: replaces a living mark in the same write, counts people with a death as unchanged", async () => {
    await bulk("living", ["ITEST1", "ITEST2"]);
    const r = await bulk("deceased", ["ITEST1", "ITEST3", "ITEST7", "ITEST8", "ITEST3"]);
    expect(r.body).toEqual({ updated: 2, unchanged: 2, hasDeath: 0, unknown: [], invalid: [], total: 4 });
    const g = (await get(w, member)).body;
    expect(g.confirmed).toEqual([{ person: "ITEST2", at: "2027-10-13" }]);
    expect(g.deceased.map((x) => x.person)).toEqual(["ITEST1", "ITEST3"]);
    expect((await bulk("deceased", ["ITEST1"])).body).toMatchObject({ updated: 0, unchanged: 1, total: 1 });
  });

  it("writes ONE audit entry for the request, with the count and the changed ids, and none when nothing changed", async () => {
    await bulk("living", ["ITEST1", "ITEST2", "ITEST7"]);
    await bulk("living", ["ITEST1"]);
    const a = await audits(w);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ op: "lifestate.bulk", principal: ADMIN, after: { state: "living", count: 2, ids: ["ITEST1", "ITEST2"] } });
    expect(JSON.stringify(a)).not.toContain("@");
  });

  it("limits: 500 are taken (across more than one transaction), 501 is 413, empty or not a list is 422", async () => {
    const many = Array.from({ length: MAX_BULK }, (_, i) => `IBULK${i}`);
    const big = world({ readPersonIndex: async () => new Map(many.map((id) => [id, { hasDeath: false }])) });
    const r = await post(big, admin, "bulk", { state: "deceased", ids: many });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ updated: 500, total: 500 });
    expect((await stored(big, "IBULK0")).state).toBe("deceased");
    expect((await stored(big, "IBULK499")).state).toBe("deceased");
    expect((await audits(big))[0].after.count).toBe(500);
    const over = await bulk("living", [...many, "ITEST1"]);
    expect(over.status).toBe(413);
    expect(over.body.error).toBe("too_large");
    expect((await bulk("living", [])).status).toBe(422);
    expect((await post(w, admin, "bulk", { state: "living" })).status).toBe(422);
    expect((await post(w, admin, "bulk", { state: "living", ids: "ITEST1" })).status).toBe(422);
    expect((await post(w, admin, "bulk", { state: "none", ids: ["ITEST1"] })).status).toBe(400);
    expect((await post(w, admin, "bulk", { ids: ["ITEST1"] })).status).toBe(400);
  });

  it("only invalid ids: 200 with nothing updated; duplicates collapse (total counts a person once)", async () => {
    expect((await bulk("living", ["#", "a b"])).body).toEqual({ updated: 0, unchanged: 0, hasDeath: 0, unknown: [], invalid: ["#", "a b"], total: 0 });
    expect((await bulk("living", ["ITEST1", "ITEST1", "iTEST1"])).body).toMatchObject({ updated: 1, total: 1 });
  });

  it("admin only, and an unreadable people list is a 503 with nothing written", async () => {
    expect((await bulk("living", ["ITEST1"], member)).status).toBe(403);
    expect((await post(w, undefined, "bulk", { state: "living", ids: ["ITEST1"] })).status).toBe(401);
    const w2 = world({ readPersonIndex: async () => { throw new Error("down"); } });
    expect((await post(w2, admin, "bulk", { state: "living", ids: ["ITEST1"] })).status).toBe(503);
    expect(await stored(w2, "ITEST1")).toBeUndefined();
  });

  it("normalizeId folds the prefix and rejects junk", () => {
    expect(normalizeId(" i0001 ")).toBe("I0001");
    expect(normalizeId("I0001")).toBe("I0001");
    for (const v of ["", " ", "1abc", "I 1", "I#1", 5, null, undefined, "x".repeat(65)]) expect(normalizeId(v), String(v)).toBeNull();
  });
});

describe("flag, payloads", () => {
  it("is 404 for the new routes while lifeStateV1 is off or missing", async () => {
    for (const flags of [{ lifeStateV1: false }, {}]) {
      const w = world({}, flags);
      const admin = await signToken(ADMIN);
      expect((await post(w, admin, "mark", { person: "ITEST1", state: "living" })).status).toBe(404);
      expect((await post(w, admin, "bulk", { state: "living", ids: ["ITEST1"] })).status).toBe(404);
      expect(await stored(w, "ITEST1")).toBeUndefined();
    }
  });

  it("no payload carries an email, an account id or any field beyond person and at", async () => {
    const w = world();
    const [admin, member] = await Promise.all([signToken(ADMIN), signToken(MEMBER)]);
    await post(w, admin, "bulk", { state: "living", ids: ["ITEST1", "ITEST2"] });
    await post(w, admin, "mark", { person: "ITEST3", state: "deceased" });
    const g = (await get(w, member)).body;
    expect(Object.keys(g).sort()).toEqual(["asOf", "confirmed", "deceased", "evidence"]);
    for (const row of [...g.confirmed, ...g.deceased]) expect(Object.keys(row).sort()).toEqual(["at", "person"]);
    expect(JSON.stringify(g)).not.toMatch(/@|example|by"|ADMIN|I0099/);
  });
});

describe("the published index reader", () => {
  it("hasDeath is isLiving false or a death year; unknown rows are skipped; cached for the ttl", async () => {
    const json = { people: [{ grampsId: "IA", isLiving: true }, { grampsId: "IB", isLiving: false }, { grampsId: "IC", isLiving: true, deathYear: "1990" }, { grampsId: "bad id" }, null] };
    expect([...indexDeathMap(json)]).toEqual([["IA", { hasDeath: false }], ["IB", { hasDeath: true }], ["IC", { hasDeath: true }]]);
    expect([...indexDeathMap({})]).toEqual([]);
    let t = 0; let loads = 0;
    const read = createPersonIndexReader({ load: async () => { loads += 1; return json; }, now: () => t, ttlMs: 60_000 });
    await read(); t = 59_000; await read(); expect(loads).toBe(1);
    t = 61_000; await read(); expect(loads).toBe(2);
  });
});

describe("On this day with the marks", () => {
  const person = (n, lifeState) => ({ grampsId: `ITEST${n}`, displayName: `Test Person ${String.fromCharCode(64 + n)}`, lifeState, private: false });
  const birth = (n, year) => ({ handle: `b${n}`, typeCode: TYPE.BIRTH, date: { year, modifier: 0, quality: 0 }, participants: [{ grampsId: `ITEST${n}`, role: "Primary" }], place: "", description: "", private: false });
  // 2027-10-13: ITEST1 is 100, ITEST2 is 70 (both published living; HFY-TSK-447: age decides nothing, only a mark does), ITEST3 is 100, deceased and published so.
  const ROWS = [[1, 1927, "living"], [2, 1957, "living"], [3, 1927, "deceased"]]; // (the module shows at most three lines a day, so no fourth person)
  const source = { async version() { return "e"; }, async snapshot() { return { version: "e", events: ROWS.map(([n, y]) => birth(n, y)), persons: ROWS.map(([n, , s]) => person(n, s)) }; } };
  const items = async (w, token) => (await w.call("GET", "/api/onthisday", { token, query: { date: "2027-10-13" }, ct: undefined })).body.items.map((i) => i.id).sort();
  const mk = (flags = { onThisDay: true, lifeStateV1: true }) => world({ onThisDaySource: source }, flags);
  let token, admin;
  beforeEach(async () => { [token, admin] = await Promise.all([signToken("ITEST9"), signToken(ADMIN)]); });

  it("no marks: every line stays, but nobody published living is celebrated (neutral past-tense lines, whatever the age)", async () => {
    expect(await items(mk(), token)).toEqual(["birth:ITEST1", "birth:ITEST2", "birth:ITEST3"]);
    const tone = async (w, id) => (await w.call("GET", "/api/onthisday", { token, query: { date: "2027-10-13" }, ct: undefined })).body.items.find((i) => i.id === id).tone;
    expect(await tone(mk(), "birth:ITEST1")).toBe("neutral");
    expect(await tone(mk(), "birth:ITEST2")).toBe("neutral");
  });

  it("a deceased mark leaves out the birthday line at any age; no memorial line is added", async () => {
    const w = mk();
    await post(w, admin, "mark", { person: "ITEST2", state: "deceased" });
    expect(await items(w, token)).toEqual(["birth:ITEST1", "birth:ITEST3"]);
    const body = (await w.call("GET", "/api/onthisday", { token, query: { date: "2027-10-13" }, ct: undefined })).body;
    expect(body.items.every((i) => i.kind === "birth")).toBe(true); // nothing of kind death or burial appeared
  });

  it("a living mark keeps the line whatever the age, and a deceased mark is replaced by it", async () => {
    const w = mk();
    await post(w, admin, "mark", { person: "ITEST1", state: "living" });
    expect(await items(w, token)).toEqual(["birth:ITEST1", "birth:ITEST2", "birth:ITEST3"]);
    await post(w, admin, "mark", { person: "ITEST1", state: "deceased" });
    expect(await items(w, token)).toEqual(["birth:ITEST2", "birth:ITEST3"]);
    await post(w, admin, "mark", { person: "ITEST1", state: "living" });
    expect(await items(w, token)).toContain("birth:ITEST1");
  });

  it("a person published as deceased is served as today whatever the mark", async () => {
    const w = mk();
    await w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys("ITEST3"), GSI1PK: "LIFECONF", GSI1SK: "ITEST3", entity: "life-confirmed", person: "ITEST3", state: "living", at: "2027-01-01T00:00:00.000Z", by: ADMIN } }));
    expect(await items(w, token)).toContain("birth:ITEST3");
  });

  it("flag off: byte-identical to the answer with no marks at all", async () => {
    const on = mk();
    await post(on, admin, "mark", { person: "ITEST2", state: "deceased" });
    const off = mk({ onThisDay: true });
    await off.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { ...confirmKeys("ITEST2"), GSI1PK: "LIFECONF", GSI1SK: "ITEST2", entity: "life-confirmed", person: "ITEST2", state: "deceased", at: "2027-01-01T00:00:00.000Z", by: ADMIN } }));
    const bare = mk({ onThisDay: true });
    const a = await off.call("GET", "/api/onthisday", { token, query: { date: "2027-10-13" }, ct: undefined });
    const b = await bare.call("GET", "/api/onthisday", { token, query: { date: "2027-10-13" }, ct: undefined });
    expect(JSON.stringify(a.body)).toBe(JSON.stringify(b.body));
    expect(a.body.items.map((i) => i.id).sort()).toEqual(["birth:ITEST1", "birth:ITEST2", "birth:ITEST3"]);
  });
});
