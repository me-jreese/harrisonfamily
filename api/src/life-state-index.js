// The published person index as the life-state marks see it (HFY-TSK-444): which people exist, and which have a recorded death. READ ONLY, display only: it decides
// whether a "confirmed living" mark is inert (a death is recorded) and whether a bulk id is unknown. It never writes a death, an isLiving flag or a protection, and it is
// the only life-state file that reads the published isLiving (api/test/life-state.test.js pins that).

const PERSON_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Pure: the published person index as Map<grampsId, { hasDeath }> from person/index.json (`people` rows). hasDeath: the published isLiving is false, or a death year is present. */
export function indexDeathMap(json) {
  const map = new Map();
  for (const r of Array.isArray(json?.people) ? json.people : []) {
    if (typeof r?.grampsId !== "string" || !PERSON_RE.test(r.grampsId)) continue;
    const y = r.deathYear;
    map.set(r.grampsId, { hasDeath: r.isLiving === false || (Number.isInteger(y) && y > 0) || (typeof y === "string" && /^\d{1,4}$/.test(y.trim()) && Number(y) > 0) });
  }
  return map;
}

/** The reader of the published person index for the marks (cached `ttlMs`, 60 s; a failed read is not cached and throws). `load()` returns the parsed person/index.json. */
export function createPersonIndexReader({ load, now = () => Date.now(), ttlMs = 60_000 }) {
  let cached = { at: -Infinity, map: null };
  return async () => {
    if (cached.map && now() - cached.at < ttlMs) return cached.map;
    const map = indexDeathMap(await load());
    cached = { at: now(), map };
    return map;
  };
}
