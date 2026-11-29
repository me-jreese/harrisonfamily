// HFY-TSK-447 (display only, ruling P5-R11, explicit facts only; earlier HFY-TSK-426, 444): a "turns n this year" celebration is served only for a person with an admin
// "confirmed living" mark. A person published as living with no mark keeps the neutral past-tense line ("was born n years ago"), whatever the age, the activity and the flag; a
// "confirmed deceased" mark leaves the line out; a person published as deceased is untouched. Synthetic data only.
import { beforeEach, describe, expect, it } from "vitest";
import { cmds, createUlidFactory, makeApi, signToken, TABLE } from "./world.js";
import { TYPE, buildIndex } from "../src/onthisday/build.js";
import { selectOnThisDay } from "../src/onthisday/select.js";
import { yearOnly, withLifeState } from "../src/onthisday/service.js";
import { buildEvent } from "../src/contrib.js";

const T0 = Date.UTC(2027, 9, 13, 12, 0, 0);
const ADMIN = "I0099";
const ulid = createUlidFactory();
const person = (n, lifeState) => ({ grampsId: `ITEST${n}`, displayName: `Test Person ${String.fromCharCode(64 + n)}`, lifeState, private: false });
const birth = (n, year) => ({ handle: `b${n}`, typeCode: TYPE.BIRTH, date: { year, modifier: 0, quality: 0 }, participants: [{ grampsId: `ITEST${n}`, role: "Primary" }], place: "", description: "", private: false });
// 2027: born 1927 is 100 (over the 85 year threshold, still celebrated today), born 1957 is 70.
const source = (rows) => ({
  async version() { return "etag-1"; },
  async snapshot() { return { version: "etag-1", events: rows.map(([n, y]) => birth(n, y)), persons: rows.map(([n, , s]) => person(n, s)) }; },
});
const DATE = "2027-10-13";

function world({ rows, flags = { onThisDay: true, lifeStateV1: true }, intercept, members = ["ITEST1", "ITEST2", "ITEST3"] }) {
  return makeApi({ admins: [ADMIN], flags, clock: () => T0, intercept, extraDeps: { onThisDaySource: source(rows), listMembers: async () => new Set(members) } });
}
const items = async (w, token) => (await w.call("GET", "/api/onthisday", { token, query: { date: DATE }, ct: undefined })).body.items;
const ids = async (w, token) => (await items(w, token)).map((i) => i.id).sort();
const toneOf = async (w, token, id) => (await items(w, token)).find((i) => i.id === id)?.tone;
const event = (w, who, at) => w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: buildEvent({ actor: { id: who }, kind: "post", ref: { type: "post", id: "p1" }, at, id: ulid(Date.parse(at)) }) }));
const confirm = async (w, person) => expect((await w.call("POST", "/api/life-state/confirm", { token: await signToken(ADMIN), body: { person } })).status).toBe(200);

describe("On this day, explicit facts only", () => {
  let token;
  beforeEach(async () => { token = await signToken("ITEST9"); });
  // ITEST1 is 100 and published as living, ITEST2 is 70 and published as living, ITEST3 is 100 and deceased.
  const ROWS = [[1, 1927, "living"], [2, 1957, "living"]];

  it("no mark, flag off or on: both birth lines keep their place but are neutral (no celebration, no age claim)", async () => {
    for (const flags of [{ onThisDay: true }, { onThisDay: true, lifeStateV1: false }, { onThisDay: true, lifeStateV1: true }]) {
      const r = await world({ rows: ROWS, flags }).call("GET", "/api/onthisday", { token, query: { date: DATE }, ct: undefined });
      const sorted = [...r.body.items].sort((a, b) => (a.id < b.id ? -1 : 1));
      expect(sorted).toEqual([
        { id: "birth:ITEST1", kind: "birth", tone: "neutral", when: "year", n: 100, year: 1927, people: [{ grampsId: "ITEST1", name: "Test Person A", lifeState: "living" }] },
        { id: "birth:ITEST2", kind: "birth", tone: "neutral", when: "year", n: 70, year: 1957, people: [{ grampsId: "ITEST2", name: "Test Person B", lifeState: "living" }] },
      ]);
      expect(r.body).toMatchObject({ date: DATE, tier: "year", posts: [], prompt: null, stale: false });
    }
  });

  it("activity evidence decides nothing: a recent contribution does not celebrate", async () => {
    const w = world({ rows: ROWS });
    await event(w, "ITEST1", "2026-03-01T00:00:00Z");
    expect(await toneOf(w, token, "birth:ITEST1")).toBe("neutral");
  });

  it("a confirmed-living mark celebrates (the line stays as before), and removing it demotes the line again", async () => {
    const w = world({ rows: ROWS });
    await confirm(w, "ITEST1");
    expect(await toneOf(w, token, "birth:ITEST1")).toBe("celebrate");
    expect(await toneOf(w, token, "birth:ITEST2")).toBe("neutral");
    expect((await w.call("DELETE", "/api/life-state/confirm/ITEST1", { token: await signToken(ADMIN), ct: undefined })).status).toBe(204);
    expect(await toneOf(w, token, "birth:ITEST1")).toBe("neutral");
  });

  it("with the flag off the marks are not read: nobody is celebrated", async () => {
    const w = world({ rows: ROWS, flags: { onThisDay: true } });
    await w.ddb.send(new cmds.PutCommand({ TableName: TABLE, Item: { PK: "LIFECONF#ITEST1", SK: "META", state: "living", at: "2020-01-01" } }));
    expect(await toneOf(w, token, "birth:ITEST1")).toBe("neutral");
  });

  it("a deceased person's line is exactly as today, under any flag", async () => {
    const rows = [[1, 1927, "living"], [3, 1927, "deceased"]];
    const off = await world({ rows, flags: { onThisDay: true } }).call("GET", "/api/onthisday", { token, query: { date: DATE }, ct: undefined });
    const on = await world({ rows }).call("GET", "/api/onthisday", { token, query: { date: DATE }, ct: undefined });
    const memorial = (r) => r.body.items.find((i) => i.id === "birth:ITEST3");
    expect(memorial(on)).toBeTruthy();
    expect(memorial(on)).toEqual(memorial(off));
  });

  it("an unreadable marks source means no marks (a plain line, never a celebration)", async () => {
    const w = world({ rows: ROWS, intercept: (c) => { if (c.input?.ExpressionAttributeValues?.[":pk"] === "CONTRIBS") throw new Error("down"); } });
    expect(await ids(w, token)).toEqual(["birth:ITEST1", "birth:ITEST2"]);
    expect(await toneOf(w, token, "birth:ITEST1")).toBe("neutral");
  });

  it("withLifeState: asks for marks for a birth line of a person not published as deceased, never edits the index, demotes a celebration without a mark, drops a deceased mark", () => {
    const idx = { year: [{ id: "birth:IA", kind: "birth", year: 1957, tone: "neutral", people: [{ grampsId: "IA", lifeState: "unknown" }] }, { id: "evt:m", kind: "marriage", year: 1900, people: [{ grampsId: "IB" }, { grampsId: "IC" }] }] };
    const asked = [];
    expect(withLifeState(idx, { evidence: (id) => { asked.push(id); } })).toBe(idx);
    expect(asked).toEqual(["IA"]);
    const old = { year: [...idx.year, { id: "birth:ID", kind: "birth", year: 1920, tone: "celebrate", people: [{ grampsId: "ID", lifeState: "living" }] }, { id: "birth:IE", kind: "birth", year: 1920, tone: "celebrate", people: [{ grampsId: "IE", lifeState: "living" }] }, { id: "birth:IF", kind: "birth", year: 1920, tone: "celebrate", people: [{ grampsId: "IF", lifeState: "living" }] }] };
    const marks = { IE: { markedLiving: "2020-01-01" }, IF: { markedDeceased: "2020-01-01" } };
    const out = withLifeState(old, { evidence: (id) => marks[id] });
    expect(out.year.map((i) => [i.id, i.tone])).toEqual([["birth:IA", "neutral"], ["evt:m", undefined], ["birth:ID", "neutral"], ["birth:IE", "celebrate"]]);
    expect(old.year).toHaveLength(5);
    expect(old.year[2].tone).toBe("celebrate");
  });

  describe("burial rows (a burial record alone does not say the person died)", () => {
    const burialEvent = (n) => ({ handle: `u${n}`, typeCode: TYPE.BURIAL, date: { year: 2017, month: 10, day: 13, modifier: 0, quality: 0 }, participants: [{ grampsId: `ITEST${n}`, role: "Primary" }], place: "", description: "", private: false });
    const bsource = { async version() { return "etag-1"; }, async snapshot() { return { version: "etag-1", events: [burialEvent(4)], persons: [person(4, "living")] }; } };
    const bw = (flags = { onThisDay: true, onThisDayDays: true, lifeStateV1: true }) => makeApi({ admins: [ADMIN], flags, clock: () => T0, extraDeps: { onThisDaySource: bsource, listMembers: async () => new Set(["ITEST4"]) } });

    it("no mark, any flag: the burial row is suppressed (no 'remembering', no 'laid to rest' row)", async () => {
      for (const flags of [{ onThisDay: true, onThisDayDays: true }, { onThisDay: true, onThisDayDays: true, lifeStateV1: true }, { onThisDay: true }]) {
        expect((await items(bw(flags), token)).filter((i) => i.kind === "burial")).toEqual([]);
      }
    });

    it("a confirmed-deceased mark brings the burial row back", async () => {
      const w = bw();
      expect((await w.call("POST", "/api/life-state/mark", { token: await signToken(ADMIN), body: { person: "ITEST4", state: "deceased" } })).status).toBe(200);
      expect((await items(w, token)).filter((i) => i.kind === "burial").map((i) => i.id)).toEqual(["evt:u4"]);
    });

    it("withLifeState drops a burial item from the year, day and month lists unless the person has the deceased mark, and never edits the index", () => {
      const b = (id, p) => ({ id, kind: "burial", year: 2017, month: 10, day: 13, tone: "remember", people: [{ grampsId: p, lifeState: "living" }] });
      const idx = { year: [b("evt:1", "IA"), b("evt:2", "IB")], day: { "10-13": [b("evt:1", "IA"), b("evt:2", "IB")] }, month: { "10": [b("evt:1", "IA"), b("evt:2", "IB")] } };
      const out = withLifeState(idx, { evidence: (id) => (id === "IB" ? { markedDeceased: "2020-01-01" } : undefined) });
      expect(out.year.map((i) => i.id)).toEqual(["evt:2"]);
      expect(out.day["10-13"].map((i) => i.id)).toEqual(["evt:2"]);
      expect(out.month["10"].map((i) => i.id)).toEqual(["evt:2"]);
      expect(idx.year).toHaveLength(2);
    });
  });
});
