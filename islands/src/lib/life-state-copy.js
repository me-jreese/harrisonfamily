// Life state on the pages (HFY-TSK-427, HFY-ISS-031; explicit facts only since HFY-TSK-447, ruling P5-R11; flag lifeStateV1). Pure: no DOM, no fetch.
// The precedence engine is shared/life-state.mjs (admin logic: deceased | living | unknown). The DISPLAY asks only two questions of it: "is there a confirmed-living
// mark?" and "is there a confirmed-deceased mark?". Evidence and age never put a word on a page. Display only: it never changes what is hidden for privacy,
// never reads or writes the published isLiving flag beyond "the data says no death", and never writes a death.
// 11ty/js/person-page.js is a classic script that cannot import this file: it carries the same strings and the same rule,
// and tests/client/person-page-life-state.test.mjs pins its copies equal to these (and to shared/life-state.mjs).
import { lifeStateDetail, LIFE_STATE } from "../../../shared/life-state.mjs";

import { FLAG, LIVING_COPY, DECEASED_UNKNOWN_COPY, MARK_LIVING_COPY, MARK_DECEASED_COPY, deceasedUnknownLine, yearsLine } from "./life-state-words.js";

export { FLAG, LIVING_COPY, DECEASED_UNKNOWN_COPY, MARK_LIVING_COPY, MARK_DECEASED_COPY, deceasedUnknownLine, yearsLine };

/**
 * The display state of a person the published data calls living (no death recorded), with lifeStateV1 on: { state, yearUnknown, reason } from
 * shared/life-state.mjs, with the permanent marks (`ls.confirmed` living, `ls.deceased` deceased) and the evidence. null with the flag off, with no
 * loaded state, or when `living` is not exactly true (a person with a recorded death keeps today's words and every mark is inert).
 */
export function lifeView(ls, { id, living, birthYear, deathYear } = {}) {
  if (!ls || ls.enabled !== true || living !== true) return null;
  return lifeStateDetail({
    hasDeath: false, deathYear, birthYear, now: ls.now,
    evidenceAt: ls.evidence && id ? ls.evidence[id] : undefined,
    markedLiving: ls.confirmed && id ? ls.confirmed[id] || undefined : undefined,
    markedDeceased: ls.deceased && id ? ls.deceased[id] || undefined : undefined
  });
}

/** HFY-TSK-447: does this person carry a confirmed-living mark (and no recorded death, and no deceased mark)? The only way a page may say "living". */
export function isMarkedLiving(ls, who = {}) {
  const v = lifeView(ls, who);
  return Boolean(v) && v.state === LIFE_STATE.living && v.reason === "marked-living";
}

/** Does this person carry the confirmed-deceased mark with no death date ("born 1920 \u00b7 died, year unknown")? Only for a person with no recorded death. */
export function isMarkedDeceased(ls, who = {}) {
  const v = lifeView(ls, who);
  return Boolean(v) && v.state === LIFE_STATE.deceased && v.yearUnknown === true;
}

/** May a text about this person name a death? Only with a recorded death (`deathYear`) or the confirmed-deceased mark. */
export function mayNameDeath(ls, who = {}) {
  const v = lifeView(ls, who);
  return Boolean(who && who.living !== true) || Boolean(v && v.state === LIFE_STATE.deceased);
}
