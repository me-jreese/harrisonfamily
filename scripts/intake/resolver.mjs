// Per-distinct-string resolution with a cache, layer-by-layer classes and counts-only telemetry (HFY-TSK-450).
// Layers: 0 = the previous classifier (kept for comparison), 1 = normalise + parse, 2 = + candidate generation (phonetic, edit, nickname/initial),
// 3 = + evidence scoring (death year, sex), 4 = + context propagation (relatives of already matched people). The response carries numbers only.
import { parseName, resolveParse, FEATURES } from "./namelayer.mjs";
import { legacyMatch } from "./match.mjs";
import { dateSig } from "./dates.mjs";

const CLASSES = ["exact", "probable", "ambiguous", "none"];
export const LAYERS = ["normalizeParse", "candidates", "scoring", "context"];

export function makeResolver(tree, { compareLegacy = false } = {}) {
  const cache = new Map();
  const T = {
    strings: 0, nonName: { placeholder: 0, "bare-year": 0, empty: 0 }, patterns: {}, layers: Object.fromEntries(LAYERS.map((l) => [l, 0])),
    features: Object.fromEntries(FEATURES.map((f) => [f, 0])), classes: Object.fromEntries(CLASSES.map((c) => [c, 0])),
    residual: { none: 0, ambiguous: 0 }, direct: { id: 0, unknownId: 0 }, relationAnchored: 0,
  };
  T.features["id:direct"] = 0;
  const matrix = {};
  // same-name rules (HFY-TSK-458), per distinct string: candidates ruled out by each rule, chosen candidates with a generation match, same-name rows told apart (by reason) or left tied
  const same = { lifeImpossible: 0, genMatch: 0, genConflict: 0, ageImplausible: 0, sameNameResolved: { years: 0, relation: 0, generation: 0 }, sameNameTies: 0 };
  let legacyExact = 0, lostExact = 0, compared = 0, rulesDemoted = 0, yearGapDropped = 0;
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };

  /** raw string -> { kind, cls, candidates:[{p,why,score,cls}], why: "a+b", key }. o: { birthYear, deathYear, hintSurnames, ctx:{rel,key}, legacy:{given,surnames} } */
  function resolve(raw, o = {}) {
    const parsed = parseName(raw);
    if (parsed.kind === "id") {
      const p = tree.people.get(parsed.id);
      const key = "id|" + parsed.id;
      if (!cache.has(key)) { T.strings++; bump(T.patterns, "gramps-id"); if (p) { T.direct.id++; T.features["id:direct"]++; T.classes.exact++; } else { T.direct.unknownId++; T.classes.none++; T.residual.none++; } cache.set(key, 1); }
      return p ? { kind: "id", cls: "exact", candidates: [{ p, why: ["id:direct"], score: 99, cls: "exact" }], why: "id:direct", key } : { kind: "id", cls: "none", candidates: [], why: "", key };
    }
    if (parsed.kind !== "ok" || !parsed.parse) {
      const label = parsed.kind === "year" ? "bare-year" : parsed.kind;
      const rk = "n|" + String(raw).trim().toLowerCase();
      if (!cache.has(rk)) { cache.set(rk, 1); T.strings++; bump(T.nonName, label); bump(T.patterns, label); }
      return { kind: parsed.kind, cls: "none", candidates: [], why: "", key: rk, nonName: true };
    }
    const parse = parsed.parse;
    if (o.quiet) { // a what-if run (date evidence off): no cache, no telemetry
      const q = resolveParse(tree, parse, { birthYear: o.birthYear ?? null, deathYear: o.deathYear ?? null, hintSurnames: o.hintSurnames || [], rel: o.ctx?.rel || [], relOf: null, dateEv: o.dateEv || null, level: 4 });
      return { kind: "ok", cls: q.cls, candidates: q.candidates, why: "", key: "quiet" };
    }
    const key = JSON.stringify([parse, o.birthYear ?? null, o.deathYear ?? null, o.hintSurnames || [], o.ctx?.key || "", o.dateEv ? [o.dateEv.event, o.dateEv.burial ? 1 : 0, dateSig(o.dateEv.date)] : null]);
    const hit = cache.get(key);
    if (hit) return hit;
    let relOf = null;
    if (parse.relation?.of) { const r = resolve(parse.relation.of, {}); if (r.cls === "exact" || r.cls === "probable") relOf = r.candidates[0].p; }
    const base = { birthYear: o.birthYear ?? null, deathYear: o.deathYear ?? null, hintSurnames: o.hintSurnames || [], rel: o.ctx?.rel || [], relOf, dateEv: o.dateEv || null };
    const at = (level) => resolveParse(tree, parse, { ...base, level });
    const lv = [1, 2, 3, 4].map(at);
    const fin = lv[3];
    const res = { kind: "ok", cls: fin.cls, candidates: fin.candidates, why: fin.candidates[0]?.why.join("+") || "", key, patterns: parsed.patterns };
    cache.set(key, res);
    T.strings++; T.classes[fin.cls]++;
    for (const pt of parsed.patterns) bump(T.patterns, pt);
    if (fin.dropped) yearGapDropped++;
    same.lifeImpossible += fin.ruled.life; same.genConflict += fin.ruled.gen; same.ageImplausible += fin.ruled.age;
    if (fin.sameNameTie) same.sameNameTies++;
    if (fin.sameNameBy) same.sameNameResolved[fin.sameNameBy]++;
    if ((fin.cls === "exact" || fin.cls === "probable") && fin.candidates[0].why.includes("gen:match")) same.genMatch++;
    // the earlier rules (initial, surname evidence, year gap) run again beside the new ones, only to count what the rule changes demoted
    let oldRes = null;
    if (compareLegacy) {
      oldRes = resolveParse(tree, parse, { ...base, level: 4, oldRules: true });
      if ((oldRes.cls === "exact" || oldRes.cls === "probable") && (fin.cls !== oldRes.cls || fin.candidates[0].p.id !== oldRes.candidates[0].p.id)) rulesDemoted++;
    }
    const prev0 = compareLegacy && o.legacy ? legacyMatch(tree, o.legacy) : null;
    const seq = prev0 ? [prev0.confidence, ...lv.map((x) => x.cls)] : [null, ...lv.map((x) => x.cls)];
    for (let i = 0; i < 4; i++) if (seq[i] != null && seq[i] !== seq[i + 1]) T.layers[LAYERS[i]]++;
    if (prev0) {
      compared++; bump(matrix, `${prev0.confidence}>${fin.cls}`);
      if (prev0.confidence === "exact") {
        legacyExact++;
        if (fin.cls !== "exact" || fin.candidates[0].p.id !== prev0.candidates[0].id) {
          const keptByOld = oldRes && oldRes.cls === "exact" && oldRes.candidates[0].p.id === prev0.candidates[0].id;
          if (!keptByOld) lostExact++; // a loss the earlier rules would have kept is a deliberate rule change, counted as rulesDemoted
        }
      }
    }
    if (fin.cls === "exact" || fin.cls === "probable") { for (const w of fin.candidates[0].why) T.features[w] = (T.features[w] || 0) + 1; if (o.ctx?.rel?.length && fin.candidates[0].why.some((w) => w.startsWith("relation:"))) T.relationAnchored++; }
    else if (fin.cls === "none") T.residual.none++; else T.residual.ambiguous++;
    return res;
  }

  /** True (and counted once per distinct string) when the string is no name: a placeholder, a bare year or empty. Used for the spouse and child cells. */
  function nonName(raw) {
    const parsed = parseName(raw);
    if (parsed.kind === "ok" && parsed.parse) return false;
    if (parsed.kind === "id") return false;
    const label = parsed.kind === "year" ? "bare-year" : parsed.kind;
    const rk = "n|" + String(raw).trim().toLowerCase();
    if (!cache.has(rk)) { cache.set(rk, 1); T.strings++; bump(T.nonName, label); bump(T.patterns, label); }
    return true;
  }

  const telemetry = () => ({
    distinctStrings: T.strings, nonName: T.nonName, classes: T.classes, patterns: T.patterns, layers: T.layers, features: T.features,
    residual: T.residual, direct: T.direct, relationAnchored: T.relationAnchored,
    yearGapDropped, ...same,
    ...(compareLegacy ? { rulesDemoted, legacy: { compared, exact: legacyExact, exactLost: lostExact, rulesDemoted, transitions: matrix } } : {}),
  });
  return { resolve, telemetry, nonName };
}
