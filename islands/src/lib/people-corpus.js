// HFY-TSK-065: CorpusSource for the family index (local-only tier of @io-kit/search 1.0). No server search, no hybrid.
// Seeded from the signed-session assets /person/index.json (manifest) + /person/search-index.json. The old Lunr page is gone (HFY-TSK-317).
import { createLocalEngine } from "@io-kit/search";
import { cleanText } from "../../../shared/validate.mjs"; // repo-root shared/ (pure ESM, also staged into the api and auth zips)
import { personPath } from "./person-name.js";
import { isMarkedDeceased, isMarkedLiving, yearsLine } from "./life-state-copy.js";
import { loadLifeState } from "./life-state-client.js";

const MANIFEST_URL = "/person/index.json";
const INDEX_URL = "/person/search-index.json";

// DS Voice: errors say what happened and who to text. The search island shows the corpus error in its banner as-is, so the message
// is the family-facing line; the technical detail rides on `cause` for the console.
export const SEARCH_COPY = {
  failed: "that didn't work. try again, or text J.",
  signedOut: "this page is family-only. sign in to see it.",
};
const fail = (message, cause) => Object.assign(new Error(message), { cause });

/** The io_id cookie is the credential at the edge data gate (HFY-TSK-080); a gate 401 is refreshed and retried by getJson. */
const authInit = async () => ({ credentials: "same-origin" });

/** HFY-R66: a lapsed edge session is refreshed and a gate 401 retried once before the visitor is sent to sign in. */
async function getJson(url, init) {
  const flags = window.HFYFeatureFlags;
  let res;
  try {
    res = await (flags && flags.dataFetch ? flags.dataFetch(url, init) : fetch(url, init));
  } catch (e) {
    if (e && e.name === "AbortError") throw e;
    throw fail(SEARCH_COPY.failed, e);
  }
  const why = new Error("Could not load " + url + " (" + res.status + ")");
  if (res.status === 401 || res.status === 403) throw fail(SEARCH_COPY.signedOut, why);
  if (!res.ok) throw fail(SEARCH_COPY.failed, why);
  try { return await res.json(); } catch (e) { throw fail(SEARCH_COPY.failed, e); }
}

const year = (s) => { const m = /(\d{4})/g; const out = []; let x; while ((x = m.exec(s || ""))) out.push(Number(x[1])); return out; };

// A summary that starts with "d." or a dash is death-only ("d. 1980", "– 1980"): its first year is the death year, not a birth year.
const deathOnly = (s) => /^\s*(d\.|died\b|[-\u2013\u2014])/i.test(s || "");
const birthYearOf = (s) => (deathOnly(s) ? null : (year(s)[0] ?? null));

function splitName(displayName) {
  const name = cleanText(displayName);
  if (name.includes(",")) { const [surname, given] = name.split(",").map((p) => p.trim()); return { surname, given: given || "" }; }
  const parts = name.split(/\s+/);
  return { surname: parts.length > 1 ? parts[parts.length - 1] : name, given: parts.slice(0, -1).join(" ") };
}

/** The who of a published row for the mark questions (the birth year from the row's own field, else its summary). */
function whoOf(p) {
  return { id: String(p.grampsId), living: p.isLiving === true, birthYear: typeof p.birthYear === "number" ? p.birthYear : birthYearOf(p.lifespanSummary) };
}
/** HFY-TSK-447: the confirmed-living mark on a person with no recorded death. */
function markLiving(ls, p) {
  return Boolean(p && p.grampsId) && isMarkedLiving(ls, whoOf(p));
}
/** HFY-TSK-445: the confirmed-deceased mark on a person with no recorded death. */
function markDeceased(ls, p) {
  return Boolean(p && p.grampsId) && isMarkedDeceased(ls, whoOf(p));
}

export function mapPerson(raw) {
  if (!raw || !raw.grampsId) return null;
  const { surname, given } = splitName(raw.displayName);
  const years = year(raw.lifespanSummary);
  // Explicit facts only (HFY-TSK-447): `lifeLiving` (a confirmed-living mark) and `lifeDeceased` (a confirmed-deceased mark) are set by the seed (below). Only a
  // marked person is "living" to the filter and the result line; the published isLiving is not touched: the death year below still follows it exactly as before.
  const living = Boolean(raw.isLiving);
  const livingMark = raw.lifeLiving === true;
  const deceasedMark = raw.lifeDeceased === true; // HFY-TSK-445: confirmed deceased, year unknown (the published isLiving is not touched)
  return {
    id: raw.grampsId,
    type: "person",
    title: raw.displayName || raw.grampsId,
    text: raw.searchText || "",
    fields: {
      surname, given,
      birth_year: birthYearOf(raw.lifespanSummary),
      death_year: !living && years.length > 1 ? years[years.length - 1] : null,
      living: livingMark && !deceasedMark,
      life_deceased: deceasedMark,
      has_photo: Boolean(raw.primaryPhoto),
      has_birth_year: typeof raw.birthYear === "number" || birthYearOf(raw.lifespanSummary) !== null,
      lifespan: yearsLine({ birthYear: birthYearOf(raw.lifespanSummary), deathYear: living ? null : deathOnly(raw.lifespanSummary) ? years[0] ?? null : years.length > 1 ? years[years.length - 1] : null, markedLiving: livingMark && !deceasedMark, markedDeceased: deceasedMark, range: "\u2013" }),
      photo: raw.primaryPhoto || ""
    }
  };
}

let namesPromise = null;
/**
 * HFY-TSK-186: `Map<grampsId, displayName>` from the family manifest alone (one GET /person/index.json, shared by every caller on the
 * page). The "pages you follow" list resolves its names here. A failed load is forgotten so the next call retries and rejects with the
 * family-facing line.
 */
export function personNames() {
  if (!namesPromise) {
    namesPromise = (async () => {
      const manifest = await getJson(MANIFEST_URL, await authInit());
      const people = Array.isArray(manifest && manifest.people) ? manifest.people : Array.isArray(manifest) ? manifest : [];
      const names = new Map();
      for (const p of people) if (p && p.grampsId) names.set(String(p.grampsId), String(p.displayName || ""));
      return names;
    })().catch((e) => { namesPromise = null; throw e; });
  }
  return namesPromise;
}

export const peopleSource = {
  id: "hfy-people",
  seqSpaces: [],
  async *seed({ signal } = {}) {
    const init = { ...(await authInit()), signal };
    const [manifest, index] = await Promise.all([getJson(MANIFEST_URL, init), getJson(INDEX_URL, init)]);
    const people = Array.isArray(manifest && manifest.people) ? manifest.people : Array.isArray(manifest) ? manifest : [];
    const text = new Map((Array.isArray(index && index.documents) ? index.documents : []).map((d) => [d.grampsId || d.id, d.searchText || ""]));
    const ls = await loadLifeState().catch(() => null); // {enabled: false} with lifeStateV1 off: no request, nothing marked
    yield { rows: people.map((p) => ({ ...p, searchText: text.get(p.grampsId) || "", ...(markDeceased(ls, p) ? { lifeDeceased: true } : markLiving(ls, p) ? { lifeLiving: true } : {}) })) };
  },
  // Local-only: the corpus is a static snapshot, nothing to heal.
  async since(cursors) { return { upserts: [], deletes: [], cursors: cursors || {} }; },
  mapRow: mapPerson
};

// Filter labels in the house style (lowercase; the filter pills and the filter sheet show them).
export const peopleProperties = [
  { key: "surname", label: "last name", type: "string" },
  { key: "given", label: "first name", type: "string" },
  { key: "birth_year", label: "born", type: "number" },
  { key: "death_year", label: "died", type: "number" },
  { key: "living", label: "living", type: "bool" },
  { key: "has_photo", label: "has a photo", type: "bool" },
  { key: "has_birth_year", label: "has a birth year", type: "bool" }
];

/**
 * The search URL contract (HFY-TSK-136): `has_photo`, `has_birth_year` and `living` accept true|false and seed one filter token each,
 * which the filter pills show and the visitor can remove. Any other value, and any other param, is ignored.
 */
export const FILTER_PARAMS = ["has_photo", "has_birth_year", "living"];
export function filterTokensFromParams(params) {
  const tokens = [];
  for (const key of FILTER_PARAMS) {
    const v = (params.get(key) || "").trim().toLowerCase();
    if (v === "true" || v === "false") tokens.push({ propertyKey: key, operator: "=", value: v });
  }
  return tokens;
}

let enginePromise = null;
function engine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const rows = [];
      for await (const page of peopleSource.seed({})) for (const raw of page.rows) { const r = mapPerson(raw); if (r) rows.push(r); }
      return createLocalEngine(rows, peopleProperties);
    })().catch((e) => { enginePromise = null; throw e; });
  }
  return enginePromise;
}

/** SearchLauncher `suggest`: instant local suggestions linking straight to /person/?id=. */
export async function suggestPeople(text) {
  const eng = await engine();
  return eng.suggest(text, 6).map((r) => ({ id: r.id, title: r.title, subtitle: r.fields.lifespan || undefined, href: personPath(r.id) }));
}

/**
 * The relationship wizard's person search (HFY-TSK-158): the same local engine as `suggestPeople`, but each row carries what a big row shows:
 * the name, the lifespan the site already shows members and the small photo's URL ("" when there is none). Rows are family-index rows, so
 * `id` is a Gramps id; the records API turns it into the handle the intent names.
 */
export async function findPeople(text, limit = 6) {
  const eng = await engine();
  return eng.suggest(text, limit).map((r) => ({ id: r.id, title: r.title, lifespan: r.fields.lifespan || "", photo: r.fields.photo || "" }));
}

/**
 * The tag picker's search (HFY-TSK-388-0G): the same local engine over the family index, every member in it, living or deceased (P4-R37). `photo` is the small
 * photo's URL, "" when there is none.
 */
export async function findTaggablePeople(text, limit = 6) {
  const eng = await engine();
  return eng.suggest(text, limit).map((r) => ({ id: r.id, title: r.title, lifespan: r.fields.lifespan || "", photo: r.fields.photo || "" }));
}
