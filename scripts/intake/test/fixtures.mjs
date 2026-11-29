// SYNTHETIC fixtures only: invented people, example.com emails, invented places. No real person, email, Gramps ID or bucket.
import { FIELDS } from "../columns.mjs";

export const COLS = 104;
const HEADER = Array.from({ length: COLS }, (_, i) => `col${i}`);
Object.assign(HEADER, { 0: "Timestamp", 1: "Email Address", 6: "In what year were you born?", 62: "What is your gender?", 89: "Event 1", 100: "Personal Notes" });
export { HEADER };

/** A form row as cells, from { field: value } using the first index of each field. */
export function rowOf(values) {
  const cells = Array(COLS).fill("");
  for (const [f, v] of Object.entries(values)) cells[FIELDS[f][0]] = v;
  return cells;
}
export function csvOf(rows) {
  return rows.map((r) => r.map((c) => (/[",\r\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c)).join(",")).join("\r\n") + "\r\n";
}

export const FORM_ROWS = [
  { timestamp: "2026/01/01 10:00:00", email: "Ada.Sample@example.com", given: "Ada Marie", maiden: "Sample", birthYear: "1950", birthPlace: "Springfield, Exampleland",
    fatherName: "Carl Sample", fatherYear: "1921", motherMaiden: "Dora Hill", motherYear: "1925", marriage1Spouse: "Evan Example", marriage1Year: "1972",
    child1Given: "Finn", child1Surname: "Example", child1Year: "1975", child2Given: "Gwen", child2Surname: "Example", child2Year: "1979",
    child3Given: "Hana", child3Surname: "Example", child3Year: "1982", notes: "Ada's invented note, with a comma", event1: "Reunion at the invented lake" },
  { timestamp: "2026/01/02", email: "rob@example.com", given: "Rob", maiden: "Twain", birthYear: "1960" },
  { timestamp: "2026/01/03", email: "zed@example.com", given: "Zed", maiden: "Nobody", birthYear: "1970" },
  { timestamp: "2026/01/04", email: "ivy@example.com", given: "Ivy", maiden: "Lane" },
  { timestamp: "2026/01/05", email: "not-an-email", given: "Jo", maiden: "Lane", birthYear: "1981" },
];
export const formCsv = () => csvOf([HEADER, ...FORM_ROWS.map(rowOf)]);

const P = (id, given, surname, sex, b, d, living) => ({ handle: "h" + id, grampsId: id, displayName: `${given} ${surname}`, givenName: given, surname, isLiving: living, birthYear: b, deathYear: d, sex });
const PEOPLE = [
  P("I0001", "Ada Marie", "Sample", "f", 1950, null, true), P("I0002", "Carl", "Sample", "m", 1920, null, false), P("I0003", "Dora", "Hill", "f", 1925, 2001, false),
  P("I0004", "Evan", "Example", "m", 1948, 2004, false), P("I0005", "Finn", "Example", "m", 1975, null, true), P("I0006", "Gwen", "Example", "f", 1978, null, true),
  P("I0007", "Robert", "Twain", "m", 1960, null, true), P("I0008", "Robert", "Twain", "m", 1960, null, true), P("I0009", "Ivy", "Lane", "f", 1980, null, true),
];
export const indexJson = () => JSON.stringify({ people: PEOPLE.map(({ sex, ...r }) => r) });
export const graphJson = () => JSON.stringify({
  people: PEOPLE.map((p) => ({ id: p.grampsId, name: p.displayName, given: p.givenName, surname: p.surname, sex: p.sex, living: p.isLiving, birthYear: p.birthYear, deathYear: p.deathYear })),
  unions: [{ id: "U1", partners: ["I0002", "I0003"], children: [{ id: "I0001", rel: "birth" }] }, { id: "U2", partners: ["I0001", "I0004"], children: [{ id: "I0005", rel: "birth" }, { id: "I0006", rel: "birth" }] }],
});
export const allowJson = () => JSON.stringify({ "ivy@example.com": "I0009", "old@example.com": { sub: "I0099" } });

export const FACTS_TSV = [
  "source_kind\tsource_ref\tperson_as_written\trelation_hint\tevent\tdate_text\tdate_precision\tplace\tconfidence\tnote",
  "obit\tr1\tCarl Sample\t\tdeath\t12 May 1999\tday\tNowhere\thigh\t",
  "obit\tr2\tDora Hill\t\tdeath\t2001\tyear\t\thigh\t",
  "obit\tr3\tEvan Example\t\tdeath\t2005\tyear\t\tmedium\t",
  "obit\tr4\tRob Twain\t\tdeath\t1990\tyear\t\tlow\t",
  "obit\tr5\tZora Unknown\t\tbirth\t1900\tyear\t\tlow\t",
  "obit\tr6\tNobody\t\tdeath\t\t\t\tlow\t",
  "obit\tr7\tAda Marie Sample\t\tmarriage\t1972\tyear\t\thigh\t",
].join("\n") + "\n";

export function fakeS3(initial = {}) {
  const store = new Map(Object.entries(initial)); // "bucket/key" -> text
  return { store, async getText(b, k) { const v = store.get(`${b}/${k}`); if (v === undefined) { const { IntakeError } = await import("../errors.mjs"); throw new IntakeError("s3_not_found"); } return v; }, async putText(b, k, body) { store.set(`${b}/${k}`, body); } };
}
export const ENV = { INTAKE_BUCKET: "intake-test", SITE_BUCKET: "site-test", CONFIG_BUCKET: "config-test" };
export const seeded = () => fakeS3({
  "intake-test/in/form.csv": formCsv(), "intake-test/in/facts.tsv": FACTS_TSV,
  "site-test/person/index.json": indexJson(), "site-test/person/graph.json": graphJson(), "config-test/config/userGrampsID.json": allowJson(),
});

/** Every fixture string that must never reach a log or a response. */
export function secretStrings() {
  const s = new Set();
  for (const r of FORM_ROWS) for (const v of Object.values(r)) if (v && !/^[\d/: ]+$/.test(v)) s.add(v);
  for (const w of ["Sample", "Example", "Hill", "Nobody", "Zora", "Ada", "Carl", "Dora", "Evan", "Finn", "Gwen", "Hana", "Springfield", "invented", "example.com", "I0001", "I0009"]) s.add(w);
  return [...s];
}
