// Name-pattern layer (HFY-TSK-450): normalise (A), parse (B), candidate generation (C), evidence scoring (D). Pure functions over strings.
// Outputs are structures, labels and numbers; nothing here logs. Features are LABELS only (`why`), never values.
import { tokenEq, norm } from "./names.mjs";
import { dateEvidence, yearGap } from "./dates.mjs";
import { lifeCheck, ageCheck, genCheck, nameKey, rivalReason } from "./plausible.mjs";

const HONORIFICS = new Set(["rev", "reverend", "dr", "mr", "mrs", "ms", "miss", "sir", "hon", "capt", "col", "sgt", "lt", "pvt", "fr", "prof", "mx"]);
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv"]);
const NOTES = new Set(["he", "she", "her", "him", "his", "uncertain", "unsure", "maybe", "deceased", "dec", "living", "adopted", "step", "unknown"]);
const PLACEHOLDER = /^(n\/?a|na|no|none|nil|null|unknown|single|nobody|tbd|\?+|-+|_+|\.+)$/;
/** Whole-string placeholders (normalized: lower case, no punctuation): any name cell, a spouse or a child cell included, that says "no one". */
export const PLACEHOLDER_PHRASES = new Set(["no", "none", "not married", "n a", "na", "unknown", "single", "nobody", "nil"]);
const REL_KIND = { wife: "spouse", husband: "spouse", spouse: "spouse", widow: "spouse", widower: "spouse", partner: "spouse", son: "child", daughter: "child", child: "child", mother: "parent", father: "parent", parent: "parent", sister: "sibling", brother: "sibling", sibling: "sibling" };
const SEX_OF = { wife: "f", widow: "f", daughter: "f", mother: "f", sister: "f", husband: "m", widower: "m", son: "m", father: "m", brother: "m" };

export const ID_RE = /^[iI]\d{3,7}$/;

/** A: lower-case, no diacritics, curly quotes straightened; keeps / ( ) , " for the parser. */
export function cleanRaw(s) {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[“”„«»]/g, '"').replace(/[‘’`´]/g, "'")
    .replace(/([A-Za-z])\.(?=[A-Za-z])/g, "$1 ").replace(/\s+/g, " ").trim();
}
const lc = (w) => w.toLowerCase().replace(/[^a-z0-9/]/g, "");
const wordsOf = (s) => s.split(/[\s\-]+/).map(lc).filter(Boolean);
const alts = (w) => w.split("/").filter(Boolean);

/** Removes adjacent repeated tokens and repeated token runs (form concatenation); returns [words, longest repeated run removed (0 = none)]. */
export function collapse(ws) {
  let out = ws.slice(), changed = 0, again = true;
  while (again) {
    again = false;
    for (let L = Math.floor(out.length / 2); L >= 1 && !again; L--)
      for (let i = 0; i + 2 * L <= out.length; i++)
        if (out.slice(i, i + L).join(" ") === out.slice(i + L, i + 2 * L).join(" ")) { out.splice(i + L, L); changed = Math.max(changed, L); again = true; break; }
  }
  return [out, changed];
}

function parenKind(inner, positionInside) {
  const t = inner.trim();
  const low = t.toLowerCase().replace(/[^a-z0-9' ]/g, " ").replace(/\s+/g, " ").trim();
  if (!low) return { k: "note" };
  if (/(^|\s)(1[0-9]{3}|20[0-9]{2})(\s|$)/.test(low) && !/\b(wife|husband|spouse|child|son|daughter|of)\b/.test(low)) return { k: "year", year: Number(/(1[0-9]{3}|20[0-9]{2})/.exec(low)[1]) };
  const rel = /^(?:ex )?(wife|husband|spouse|widow|widower|partner|son|daughter|child|mother|father|parent|sister|brother|sibling)\b[^]*?\b(?:of|to)\s+(.+)$/.exec(low);
  if (rel) return { k: "relation", kind: REL_KIND[rel[1]], sex: SEX_OF[rel[1]] || null, of: rel[2] };
  if (/^(sister s|brother s|sisters|brothers|step|half|adopted|changed)\b/.test(low) || /\bchanged to\b/.test(low)) return { k: "note" };
  const ws = low.split(" ");
  if (ws.every((w) => SUFFIXES.has(w))) return { k: "suffix" };
  if (ws.every((w) => NOTES.has(w) || HONORIFICS.has(w))) return { k: "note" };
  if (ws.length <= 3 && /^[a-z' ]+$/.test(low)) return { k: "word", words: wordsOf(t) };
  return { k: "note" };
}

/** B: parse one string. Returns { kind: ok|empty|placeholder|id|year, id?, parse? , patterns:[labels] }. */
export function parseName(raw, hints = {}) {
  const pat = new Set();
  let s = cleanRaw(raw);
  if (!s) return { kind: "empty", patterns: [] };
  if (s === s.toUpperCase() && /[A-Z]{2}/.test(s)) pat.add("all-caps");
  if (PLACEHOLDER_PHRASES.has(norm(s))) return { kind: "placeholder", patterns: ["placeholder"] };
  if (ID_RE.test(s)) return { kind: "id", id: s.toUpperCase(), patterns: ["gramps-id"] };
  if (/^\(?\d{4}\)?$/.test(s)) return { kind: "year", patterns: ["bare-year"] };
  const quoted = [];
  s = s.replace(/"([^"]*)"/g, (_, q) => { const w = wordsOf(q); if (w.length) quoted.push(...w); pat.add("quoted-nickname"); return " "; }).replace(/"/g, " ");
  s = s.replace(/\(([^()]*)$/, "($1)").replace(/^([^()]*)\)/, "$1").replace(/\s+/g, " ").trim();
  const items = [];
  for (const m of s.matchAll(/\([^)]*\)|,|[^\s,()]+/g)) {
    const v = m[0];
    if (v === ",") items.push({ t: "c" });
    else if (v[0] === "(") items.push({ t: "p", v: v.slice(1, -1) });
    else for (const w of wordsOf(v)) items.push({ t: "w", v: w });
  }
  // placeholders and trailing placeholders
  while (items.length && items[items.length - 1].t === "w" && PLACEHOLDER.test(items[items.length - 1].v) && items.filter((i) => i.t === "w").length >= 1) {
    const w = items.pop(); if (items.some((i) => i.t === "w")) pat.add("trailing-placeholder"); else { items.push(w); break; }
  }
  const only = items.filter((i) => i.t === "w");
  if (!only.length || (only.length === 1 && PLACEHOLDER.test(only[0].v) && !items.some((i) => i.t === "p"))) return { kind: "placeholder", patterns: ["placeholder"] };
  const parse = { first: [], flex: [], surn: [], alias: [], birthYear: null, relation: null, nick: [...quoted], suffix: "", sex: null, givenOnly: false };
  const note = (p, _idx, hasWordsAfter, hasWordsBefore) => {
    const k = parenKind(p.v);
    if (k.k === "year") { parse.birthYear = parse.birthYear ?? k.year; pat.add("paren-year"); }
    else if (k.k === "relation") { parse.relation = { kind: k.kind, of: k.of }; if (k.sex) parse.sex = k.sex; pat.add("paren-relation"); }
    else if (k.k === "suffix") { parse.suffix = lc(p.v); pat.add("suffix"); }
    else if (k.k === "word") {
      if (hasWordsBefore && (hasWordsAfter || p.inSurname)) { parse.alias.push(...k.words); pat.add("paren-maiden"); }
      else if (hasWordsBefore) { parse.alias.push(...k.words); parse.nick.push(...k.words); pat.add("paren-maiden"); pat.add("paren-nickname"); }
      else { parse.alias.push(...k.words); pat.add("paren-maiden"); }
    } else pat.add("paren-note");
  };
  const clean = (ws) => {
    const out = ws.slice();
    while (out.length && HONORIFICS.has(out[0])) { out.shift(); pat.add("honorific"); }
    while (out.length > 1 && (SUFFIXES.has(out[out.length - 1]) || (out.length >= 3 && out[out.length - 1] === "v"))) { parse.suffix = out.pop(); pat.add("suffix"); }
    if (out.length > 1 && HONORIFICS.has(out[out.length - 1])) out.pop();
    return out;
  };
  const ci = items.findIndex((i) => i.t === "c");
  let right = ci >= 0 ? items.slice(ci + 1) : [];
  const rightWords = right.filter((i) => i.t === "w").map((i) => i.v);
  if (ci >= 0 && rightWords.length && rightWords.every((w) => SUFFIXES.has(w))) { parse.suffix = rightWords[0]; items.splice(ci, items.length - ci, ...[]); }
  const comma = items.findIndex((i) => i.t === "c");
  if (comma >= 0) {
    pat.add("surname-first");
    const L = items.slice(0, comma), R = items.slice(comma + 1);
    const lw = clean(L.filter((i) => i.t === "w").map((i) => i.v)), rw = clean(R.filter((i) => i.t === "w").map((i) => i.v));
    const [lw2, c1] = collapse(lw), [rw2, c2] = collapse(rw);
    if (c1 || c2) pat.add(Math.max(c1, c2) > 1 ? "doubled-run" : "doubled-token");
    parse.surn = lw2.map(alts); parse.first = rw2.map(alts);
    L.filter((i) => i.t === "p").forEach((p) => note({ ...p, inSurname: true }, 0, false, true));
    R.filter((i) => i.t === "p").forEach((p) => note(p, 0, false, rw2.length > 0));
    if (parse.surn.length > 1) pat.add("surname-chain");
  } else {
    const wi = items.map((it, i) => (it.t === "w" ? i : -1)).filter((i) => i >= 0);
    let ws = clean(items.filter((i) => i.t === "w").map((i) => i.v));
    const [w2, ch] = collapse(ws); if (ch) pat.add(ch > 1 ? "doubled-run" : "doubled-token"); ws = w2;
    const firstIdx = wi[0], lastIdx = wi[wi.length - 1];
    items.forEach((it, i) => { if (it.t === "p") note(it, i, i < lastIdx, i > firstIdx); });
    if (ws.length === 1) { parse.first = [alts(ws[0])]; parse.givenOnly = true; pat.add("given-only"); }
    else { parse.first = [alts(ws[0])]; parse.surn = [alts(ws[ws.length - 1])]; parse.flex = ws.slice(1, -1).map(alts); if (parse.flex.length) pat.add("surname-chain"); }
  }
  if (!parse.first.length) return { kind: parse.alias.length || parse.surn.length ? "ok" : "placeholder", parse: parse.first.length ? parse : null, patterns: [...pat, ...(parse.first.length ? [] : ["placeholder"])].filter((x, i, a) => a.indexOf(x) === i) };
  if ([...parse.first, ...parse.flex, ...parse.surn].some((a) => a.length > 1)) pat.add("slash-alt");
  if (parse.first.some((a) => a[0].length === 1)) pat.add("initials");
  if (hints.surnames?.length && parse.givenOnly) pat.add("inherited-surname");
  return { kind: "ok", parse, patterns: [...pat] };
}

// ---- C: candidate generation primitives ----
export function soundex(w) {
  w = String(w).toLowerCase().replace(/[^a-z]/g, ""); if (!w) return "";
  const m = { b: 1, f: 1, p: 1, v: 1, c: 2, g: 2, j: 2, k: 2, q: 2, s: 2, x: 2, z: 2, d: 3, t: 3, l: 4, m: 5, n: 5, r: 6 };
  let out = w[0].toUpperCase(), last = m[w[0]] || 0;
  for (let i = 1; i < w.length && out.length < 4; i++) { const c = w[i], d = m[c] || 0; if (d && d !== last) out += d; if (c !== "h" && c !== "w") last = d; }
  return (out + "000").slice(0, 4);
}
export function editDist(a, b, max = 3) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const near = (a, b) => a[0] === b[0] && editDist(a, b) <= (Math.min(a.length, b.length) >= 5 ? 2 : 1);

/** surname token vs a tree person: "exact" | "phonetic" | null. */
export function surnameKind(tok, p, level) {
  const keys = p._sk || (p._sk = [...new Set([...p.sKeys, ...(p.surname ? p.surname.toLowerCase().replace(/[^a-z ]/g, "").split(" ").filter(Boolean) : [])])]);
  if (keys.includes(tok)) return "exact";
  if (level >= 2 && tok.length >= 3) for (const k of keys) if (k.length >= 3 && (soundex(tok) === soundex(k) || near(tok, k)) && editDist(tok, k, 3) <= 3) return "phonetic";
  return null;
}
const GRANK = { exact: 4, nickname: 3, initial: 2, fuzzy: 1 };
/** given token (alternatives) vs a tree person's given tokens: best of exact|nickname|initial|fuzzy|null.
 *  The `initial` feature fires only when the FORM's own given token is a single letter; a tree person's middle initial never matches a written name (oldRules restores the earlier behaviour for the comparison). */
export function givenKind(alt, nicks, p, level, oldRules = false) {
  let best = null;
  const up = (k) => { if (!best || GRANK[k] > GRANK[best]) best = k; };
  for (const a of alt) for (const t of p.gTokens) {
    if (a === t) up("exact");
    else if (a.length === 1) { if (a[0] === t[0]) up("initial"); }
    else if (t.length === 1) { if (oldRules && a[0] === t[0]) up("initial"); }
    else if (tokenEq(a, t)) up("nickname");
    else if (level >= 2 && a.length >= 4 && t.length >= 4 && near(a, t)) up("fuzzy");
  }
  if (!best) for (const n of nicks) for (const t of p.gTokens) if (n === t || (n.length > 1 && (oldRules || t.length > 1) && tokenEq(n, t))) up("nickname");
  return best;
}

const yearRel = (a, b) => (a == null || b == null ? null : a === b ? "equal" : Math.abs(a - b) <= 1 ? "near" : "conflict");
export const YEAR_GAP_MAX = 15;
export const WEIGHT = { "surname:exact": 3, "surname:alias": 3, "surname:inherited": 2.5, "surname:phonetic": 2, "given:exact": 3, "given:nickname": 2, "given:initial": 1.5, "given:fuzzy": 1.5, "birth:equal": 3, "birth:near": 1, "birth:conflict": -3, "death:equal": 2, "relation:spouse": 3, "relation:child": 3, "relation:parent": 3, "relation:sibling": 3, sex: 0.5,
  "date:year-equal": 3, "date:day-equal": 0.5, "date:near": 1, "date:derived": 1, "date:range": 0.5, "date:alive": 1, "date:conflict": -3, "date:weak-conflict": -1, "date:none": 0,
  // same-name disambiguation (HFY-TSK-458): lifespan, generation and the reason a same-name rival lost
  "life:plausible": 0, "gen:match": 1, "sameName:resolved-by-years": 0, "sameName:resolved-by-relation": 0, "sameName:resolved-by-generation": 0 };
export const FEATURES = Object.keys(WEIGHT);

export function relationOf(p, q, kind) {
  if (!q || p === q) return null;
  const tests = { spouse: () => q.partners.includes(p), child: () => p.parents.includes(q), parent: () => p.children.includes(q), sibling: () => p.parents.some((x) => q.parents.includes(x)) };
  if (kind && kind !== "any") return tests[kind]?.() ? kind : null;
  for (const k of ["spouse", "child", "parent", "sibling"]) if (tests[k]()) return k;
  return null;
}

/** D: scores parsed `parse` against tree person p. opts: { level 1..4, birthYear, deathYear, hintSurnames[], rel:[{person, kind}] }. Returns null when not a candidate. */
export function scoreCandidate(p, parse, opts) {
  const level = opts.level ?? 4;
  const why = [];
  const gAlt = parse.first[0] || [];
  const old = opts.oldRules === true;
  const gk = givenKind(gAlt, parse.nick, p, level, old);
  if (!gk) return null;
  // surname evidence: fixed chain, flex tokens, alias (maiden), inherited
  let sk = null;
  const rank = { exact: 3, alias: 3, inherited: 2, phonetic: 1 };
  const up = (k) => { if (!sk || rank[k] > rank[sk]) sk = k; };
  for (const a of [...parse.surn, ...parse.flex]) for (const t of a) { const k = surnameKind(t, p, level); if (k) up(k); }
  for (const t of parse.alias) { const k = surnameKind(t, p, level); if (k) up(k === "exact" ? "alias" : "phonetic"); }
  for (const t of opts.hintSurnames || []) { const k = surnameKind(t, p, level); if (k) up(k === "exact" ? "inherited" : "phonetic"); }
  let rel = null;
  // the relatives the row itself states ("child of X", a relation phrase): their ages and generations judge the candidate; a bare source-group seed (kind any) states no relation
  const claims = [];
  if (level >= 4) {
    for (const r of opts.rel || []) { rel = relationOf(p, r.person, r.kind); if (rel) break; }
    if (!rel && parse.relation?.kind && opts.relOf) rel = relationOf(p, opts.relOf, parse.relation.kind === "spouse" ? "spouse" : parse.relation.kind);
    for (const r of opts.rel || []) if (r.kind && r.kind !== "any") claims.push(r);
    if (parse.relation?.kind && opts.relOf) claims.push({ person: opts.relOf, kind: parse.relation.kind });
  }
  // surname evidence is required unless the string has no surname at all (a given-name-only string leans on the relation); given + relation alone never matches
  const hasSurn = parse.surn.length > 0 || parse.flex.length > 0 || parse.alias.length > 0;
  if (!sk && !(rel && (old || !hasSurn))) return null;
  const by = parse.birthYear ?? opts.birthYear ?? null;
  const br = yearRel(by, p.birthYear);
  const dr = level >= 3 && opts.deathYear != null && p.deathYear != null && opts.deathYear === p.deathYear ? "equal" : null;
  let sexOk = null;
  if (level >= 3 && parse.sex && p.sex && p.sex !== "u") sexOk = parse.sex === p.sex;
  if (sexOk === false) return null;
  // a recorded year more than 15 years from the row's explicit (firm) year drops the candidate
  if (!old) {
    const gap = Math.max(by != null && p.birthYear != null ? Math.abs(by - p.birthYear) : 0, opts.deathYear != null && p.deathYear != null ? Math.abs(opts.deathYear - p.deathYear) : 0, opts.dateEv ? yearGap(p, opts.dateEv) : 0);
    if (gap > YEAR_GAP_MAX) return { dropped: "year-gap", p };
  }
  const strong = (sk === "exact" || sk === "alias" || sk === "inherited") && (gk === "exact" || gk === "nickname");
  // given completeness: two or more written given tokens against two or more tree tokens must agree
  const extra = [...parse.first.slice(1).map((a) => a[0]), ...parse.flex.map((a) => a[0])].filter((t) => !surnameKind(t, p, 1));
  const gAll = [gAlt[0], ...extra].filter(Boolean);
  const givenFull = !(gAll.length >= 2 && p.gTokens.length >= 2) || (gAll.length <= p.gTokens.length ? gAll : p.gTokens).every((t) => (gAll.length <= p.gTokens.length ? p.gTokens : gAll).some((u) => tokenEq(t, u)));
  // date evidence (HFY-TSK-451): a labelled comparison of the row's parsed date with the tree person's years; a conflict only lowers the score
  const dl = opts.dateEv ? dateEvidence(p, opts.dateEv) : [];
  const dateEq = dl.includes("date:year-equal"), dateNear = dl.includes("date:near");
  if (sk) why.push(`surname:${sk}`);
  why.push(`given:${gk}`);
  if (br) why.push(`birth:${br}`);
  if (dr) why.push("death:equal");
  if (rel) why.push(`relation:${rel}`);
  why.push(...dl);
  if (sexOk) why.push("sex");
  const extraHits = gAll.slice(1).filter((t) => p.gTokens.some((u) => tokenEq(t, u))).length;
  let cls;
  const yearOk = br === "equal" || dr === "equal" || dateEq;
  if (br === "conflict") cls = strong || rel ? "weak" : null;
  else if (strong && (yearOk || rel) && givenFull) cls = "exact";
  else if (strong) cls = "probable";
  else if (gk && (sk || rel) && (yearOk || br === "near" || dateNear || rel)) cls = "probable";
  else cls = null;
  if (!cls) return null;
  // same-name rules (HFY-TSK-458): lifespan, age gaps and generation. A candidate they rule out is returned as { ruled } so a same-name rival can be told apart; the earlier rules skip them.
  if (!old) {
    const life = level >= 3 && opts.dateEv ? lifeCheck(p, opts.dateEv) : null;
    const age = level >= 4 ? ageCheck(p, claims) : null;
    const gen = level >= 4 ? genCheck(p, claims, (opts.rel || []).filter((r) => r.kind === "any")) : null;
    const lbl = [];
    if (life === "impossible") lbl.push("life:impossible"); else if (life) lbl.push("life:plausible");
    if (age) lbl.push("age:implausible");
    if (gen === "match" || gen === "conflict") lbl.push(`gen:${gen}`);
    const out = why.concat(lbl);
    const score = out.reduce((a, w) => a + (WEIGHT[w] ?? 0), 0) + Math.min(extraHits, 2);
    if (life === "impossible") return { ruled: "life", p, why: out, score };
    if (age) return { ruled: "age", p, why: out, score };
    if (gen === "conflict") return { ruled: "gen", p, why: out, score };
    return { p, score, why: out, cls };
  }
  const score = why.reduce((a, w) => a + (WEIGHT[w] ?? 0), 0) + Math.min(extraHits, 2);
  return { p, score, why, cls };
}

/** Best candidates over the whole tree or a pool. Returns { cls: exact|probable|ambiguous|none, candidates:[{p,score,why,cls}] } (candidates sorted, only the contenders). */
export function resolveParse(tree, parse, opts, pool) {
  const out = [], ruledOut = [], gapped = [];
  let dropped = 0;
  for (const p of pool || tree.people.values()) { const c = scoreCandidate(p, parse, opts); if (c?.dropped) { dropped++; gapped.push(c); } else if (c?.ruled) ruledOut.push(c); else if (c) out.push(c); }
  // counts of candidates the same-name rules ruled out (life:impossible, gen:conflict, age:implausible), for the telemetry
  const ruled = { life: 0, gen: 0, age: 0 };
  for (const c of ruledOut) ruled[c.ruled]++;
  if (!out.length) return { cls: "none", candidates: [], dropped, ruled, sameNameTie: false, sameNameBy: null };
  out.sort((a, b) => b.score - a.score || (a.p.id < b.p.id ? -1 : 1));
  const top = out[0];
  const contenders = out.filter((c) => top.score - c.score < 1);
  // two or more same-name contenders with equal evidence: the row stays ambiguous, never picked
  if (contenders.length > 1 || top.cls === "weak") return { cls: "ambiguous", candidates: contenders, dropped, ruled, sameNameTie: contenders.filter((c) => nameKey(c.p) === nameKey(top.p)).length > 1, sameNameBy: null };
  // a single survivor with same-name rivals (outscored or ruled out): say by what it was told apart
  let by = null, chosen = top;
  if (opts.oldRules !== true) {
    const key = nameKey(top.p), rivals = [...out.slice(1), ...ruledOut, ...gapped.map((c) => ({ ...c, score: -1e9 }))].filter((c) => nameKey(c.p) === key).sort((a, b) => b.score - a.score);
    if (rivals.length) { by = rivalReason(top, rivals[0], WEIGHT); chosen = { ...top, why: [...top.why, `sameName:resolved-by-${by}`] }; }
  }
  return { cls: top.cls, candidates: [chosen], dropped, ruled, sameNameTie: false, sameNameBy: by };
}
