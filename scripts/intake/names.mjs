// Name normalisation and comparison. Pure functions over strings; they return strings, booleans and numbers.

const GROUPS = [
  "william bill billy will willie liam", "robert bob bobby rob robbie bert", "richard dick rick richie rich", "james jim jimmy jamie",
  "john jack johnny jon", "elizabeth liz lizzie beth betty eliza betsy libby", "margaret maggie peggy meg marge margie", "katherine catherine kate katie kathy cathy kitty",
  "charles charlie chuck chas", "edward ed eddie ted teddy ned", "thomas tom tommy", "joseph joe joey", "michael mike mickey", "daniel dan danny", "david dave davey",
  "susan sue susie suzanne", "patricia pat patty trish", "barbara barb barbie", "dorothy dot dottie", "jennifer jen jenny", "deborah debbie deb debra",
  "stephen steven steve", "christopher chris", "anthony tony", "donald don donnie", "ronald ron ronnie", "kenneth ken kenny", "lawrence larry",
  "frederick fred freddie", "henry hank harry", "samuel sam sammy", "alexander alex", "benjamin ben", "nicholas nick", "theodore ted theo",
  "rebecca becky becca", "abigail abby", "victoria vicky", "virginia ginny", "mary molly polly", "gerald gerry jerry", "raymond ray", "walter walt wally",
];
const CANON = new Map();
GROUPS.forEach((g, i) => { for (const w of g.split(" ")) { if (!CANON.has(w)) CANON.set(w, new Set()); CANON.get(w).add(i); } });

/** Lower-case, strip diacritics and punctuation (hyphens become spaces), collapse spaces. */
export function norm(s) {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/['’`.]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}
export const tokens = (s) => { const n = norm(s); return n ? n.split(" ") : []; };

/** Two given-name tokens are the same: equal, an initial of the other, or in one nickname group. */
export function tokenEq(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if ((a.length === 1 && b.startsWith(a)) || (b.length === 1 && a.startsWith(b))) return true;
  const A = CANON.get(a), B = CANON.get(b);
  if (A && B) for (const x of A) if (B.has(x)) return true;
  return false;
}

/** "full" when every token of the shorter given-name list has a partner in the longer (two or more tokens, or equal one-token lists); "first" when only the first tokens agree; else "none". */
export function givenScore(a, b) {
  const A = Array.isArray(a) ? a : tokens(a), B = Array.isArray(b) ? b : tokens(b);
  if (!A.length || !B.length || !tokenEq(A[0], B[0])) return "none";
  const [s, l] = A.length <= B.length ? [A, B] : [B, A];
  if (s.length >= 2 || A.length === B.length) if (s.every((t) => l.some((u) => tokenEq(t, u)))) return "full";
  return "first";
}

/** Keys that identify a surname: the whole normalised string and its last token. */
export function surnameKeys(s) {
  const t = tokens(s);
  if (!t.length) return [];
  return [...new Set([t.join(" "), t[t.length - 1]])];
}
export const surnameEq = (a, b) => { const k = new Set(surnameKeys(a)); return surnameKeys(b).some((x) => k.has(x)); };

/** Splits a free-form full name into {given:[tokens], surname:[tokens]}; "(maiden)" is kept as `alt`. The last token is the surname when there are two or more. */
export function splitFullName(s) {
  const raw = String(s ?? "");
  const alt = [...raw.matchAll(/\(([^)]*)\)/g)].map((m) => norm(m[1])).filter(Boolean);
  const t = tokens(raw.replace(/\([^)]*\)/g, " ").replace(/\b(jr|sr|ii|iii|iv)\b\.?/gi, " "));
  if (t.length < 2) return { given: t, surname: "", alt };
  return { given: t.slice(0, -1), surname: t[t.length - 1], alt };
}

/** A free-form name as written (one or more words) against a tree person's given and surname: compatible when the first given token agrees and, with two or more words, the surname (or a bracketed maiden name) agrees. */
export function nameCompatible(written, treeGiven, treeSurname) {
  const w = splitFullName(written);
  if (!w.given.length) return false;
  if (givenScore(w.given, tokens(treeGiven)) === "none") return false;
  if (!w.surname) return true;
  return surnameEq(w.surname, treeSurname) || w.alt.some((a) => surnameEq(a, treeSurname));
}

/** The first four-digit year (1000..2099) in a string, or null. */
export function yearOf(s) {
  const m = /(?:^|[^0-9])(1[0-9]{3}|20[0-9]{2})(?![0-9])/.exec(String(s ?? ""));
  return m ? Number(m[1]) : null;
}
