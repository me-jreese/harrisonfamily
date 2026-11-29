// The pure model of the admin "bulk edit" pages (HFY-TSK-446; /me/bulk-edit/, /me/bulk-edit/deceased/, /me/bulk-edit/living/; flag lifeStateV1).
// No DOM, no fetch. The id parser, the copy (DS voice: lowercase, plain, no exclamation marks, gender-neutral), the request body, and the plain-words
// result and error lines for POST /api/life-state/bulk ({state, ids} -> {updated, unchanged, hasDeath, unknown, invalid, total}; HFY-TSK-444).

/** Most ids one request takes; the API answers 413 too_large above it. */
export const MAX_IDS = 500;
export const BASE = "/me/bulk-edit/";
/** The shape the API takes for a Gramps ID (api/src/life-state.js PERSON_RE). */
const ID_SHAPE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** The two choices, in the order io named them. */
export const CHOICES = [
  {
    state: "deceased", href: `${BASE}deceased/`, label: "confirmed deceased, death year unknown",
    does: "marks each person on the list as confirmed deceased, with no death year. use it when you know someone has died but not when. the mark is permanent and replaces a confirmed living mark. it never writes a death date, and a person who already has a death date recorded is left as they are.",
  },
  {
    state: "living", href: `${BASE}living/`, label: "confirmed living",
    does: "marks each person on the list as confirmed living. the mark is permanent and replaces a confirmed deceased mark. a death date that is already recorded overrides it: those people are skipped.",
  },
];
export const choiceFor = (state) => CHOICES.find((c) => c.state === state) || null;

/** Which view a path is: "chooser", "deceased" or "living" (null for any other path). */
export function viewForPath(pathname) {
  const m = /^\/me\/bulk-edit\/(?:(deceased|living)\/?)?(?:index\.html)?$/.exec(typeof pathname === "string" ? pathname : "");
  if (!m) return null;
  return m[1] || "chooser";
}

const plural = (n, one, many) => (n === 1 ? one : many);
const stateWord = (state) => (state === "living" ? "confirmed living" : "confirmed deceased, death year unknown");

export const COPY = {
  title: "bulk edit",
  chooserLead: "pick the mark to put on a list of people. you'll paste their person ids on the next page.",
  off: "bulk edit isn't available yet.",
  loading: "loading",
  signIn: "sign in to use bulk edit.",
  signInLink: "sign in",
  notAdmin: "this page is for admins.",
  label: "person ids",
  hint: "paste ids separated by commas, spaces, semicolons or line breaks. lower case is fine.",
  submit: "submit",
  confirm: "confirm",
  cancel: "cancel",
  markMore: "mark more",
  back: "back to bulk edit",
  empty: "paste at least one person id.",
  working: "sending",
};

/** What a list of ids reads like, live: "no ids yet", "1 id found", "12 ids found". */
export const countLine = (n) => (n === 0 ? "no ids yet" : `${n} ${plural(n, "id", "ids")} found`);

/**
 * The ids in pasted text: split on commas, semicolons and any whitespace, empties dropped, the first letter upper-cased (the API accepts a lower-case
 * prefix too, so this only makes the list read the same), de-duplicated in order. `odd` lists the ones that cannot be a person id. `tooMany` is true above MAX_IDS.
 */
export function parseIds(text) {
  const seen = new Set();
  const ids = [];
  for (const raw of String(text ?? "").split(/[\s,;]+/)) {
    const t = raw.trim();
    if (!t) continue;
    const id = t[0].toUpperCase() + t.slice(1);
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return { ids, count: ids.length, odd: ids.filter((id) => !ID_SHAPE.test(id)), tooMany: ids.length > MAX_IDS };
}

/** The live line under the box: the count, plus a note when some entries cannot be ids or there are too many. */
export function liveLine(parsed) {
  const bits = [countLine(parsed.count)];
  if (parsed.odd.length > 0) bits.push(`${parsed.odd.length} ${plural(parsed.odd.length, "doesn't", "don't")} look like a person id`);
  if (parsed.tooMany) bits.push(`at most ${MAX_IDS} at a time`);
  return bits.join(", ");
}

/** The problem with a list before it is sent, or "" when it can go. */
export function listProblem(parsed) {
  if (parsed.count === 0) return COPY.empty;
  if (parsed.tooMany) return `that's ${parsed.count} ids. at most ${MAX_IDS} at a time: split the list and send it in parts.`;
  return "";
}

/** The request body: exactly {state, ids}. */
export const bulkBody = (state, ids) => ({ state, ids: [...ids] });

/** The confirm question, naming the count and the choice. */
export const confirmQuestion = (state, count) => `mark ${count} ${plural(count, "person", "people")} as ${stateWord(state)}?`;

/** The result in plain words: [{key, text, ids?}]. Only the lines that apply. `ids` are the admin's own input, so they are shown. */
export function resultLines(state, res) {
  const r = res && typeof res === "object" ? res : {};
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const out = [];
  const updated = n(r.updated);
  out.push({ key: "updated", text: updated === 0 ? "no one was newly marked." : `${updated} ${plural(updated, "person was", "people were")} marked as ${stateWord(state)}.` });
  const unchanged = n(r.unchanged);
  if (unchanged > 0) {
    out.push({ key: "unchanged", text: state === "living"
      ? `${unchanged} ${plural(unchanged, "was", "were")} already marked confirmed living.`
      : `${unchanged} ${plural(unchanged, "was", "were")} already marked, or already ${plural(unchanged, "has", "have")} a death date.` });
  }
  const hasDeath = n(r.hasDeath);
  if (hasDeath > 0) out.push({ key: "hasDeath", text: `${hasDeath} ${plural(hasDeath, "has", "have")} a death date and ${plural(hasDeath, "was", "were")} skipped.` });
  const unknown = Array.isArray(r.unknown) ? r.unknown.filter((x) => typeof x === "string") : [];
  if (unknown.length > 0) out.push({ key: "unknown", text: `${unknown.length} ${plural(unknown.length, "id was", "ids were")} not found:`, ids: unknown });
  const invalid = Array.isArray(r.invalid) ? r.invalid.filter((x) => typeof x === "string") : [];
  if (invalid.length > 0) out.push({ key: "invalid", text: `${invalid.length} ${plural(invalid.length, "entry is", "entries are")} not valid ids:`, ids: invalid });
  return out;
}

/** A plain line for a failed request. The list stays in the box, so the line says so where nothing was changed. */
export function errorText(err) {
  const status = err && typeof err === "object" ? err.status : undefined;
  if (status === 0) return "couldn't reach the site. check your connection and try again. your list is still here.";
  if (status === 401) return "your sign-in has lapsed. sign in again, then try again. your list is still here.";
  if (status === 403) return "only admins can do this. nothing was changed.";
  if (status === 404) return "bulk edit isn't available yet. nothing was changed.";
  if (status === 413) return `that's too many ids. at most ${MAX_IDS} at a time: split the list. nothing was changed.`;
  if (status === 422) return "there were no ids to send. nothing was changed.";
  if (status === 503) return "the site is busy. try again in a moment. your list is still here.";
  return "something went wrong. try again. your list is still here.";
}
