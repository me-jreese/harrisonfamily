// Life state on the pages (HFY-TSK-427, HFY-ISS-031, rulings P5-R2 to P5-R5; flag lifeStateV1, default false). Pure: no DOM, no fetch.
// The rule is shared/life-state.mjs (deceased | living | unknown); this file is the copy and the one question the pages ask:
// "does this page say 'status unknown' for this person?". Display only (P5-R5): it never changes what is hidden for privacy, never
// reads or writes the published isLiving flag beyond "the data says no death", and never writes a death.
// 11ty/js/person-page.js is a classic script that cannot import this file: it carries the same strings and the same 12-line rule,
// and tests/client/person-page-life-state.test.mjs pins its copies equal to these (and to shared/life-state.mjs).
import { lifeStateDetail, LIFE_STATE } from "../../../shared/life-state.mjs";

import { FLAG, STATUS_UNKNOWN_COPY, NO_BIRTH_YEAR_COPY, HELP_FILL_IN_COPY, HELP_FILL_IN_HREF, DECEASED_UNKNOWN_COPY, MARK_LIVING_COPY, MARK_DECEASED_COPY, unknownLine, deceasedUnknownLine } from "./life-state-words.js";

export { FLAG, STATUS_UNKNOWN_COPY, NO_BIRTH_YEAR_COPY, HELP_FILL_IN_COPY, HELP_FILL_IN_HREF, DECEASED_UNKNOWN_COPY, MARK_LIVING_COPY, MARK_DECEASED_COPY, unknownLine, deceasedUnknownLine };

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

/**
 * Is this person shown as "status unknown"? `ls` is the loaded state ({enabled, evidence, confirmed, deceased, now}) or null/undefined. Always false with
 * the flag off, and for anyone the published data does not call living (`living` must be exactly true: a person with a recorded death, or with no flag
 * at all, keeps today's words).
 */
export function isStatusUnknown(ls, who = {}) {
  const v = lifeView(ls, who);
  return Boolean(v) && v.state === LIFE_STATE.unknown;
}

/** Does this person carry the confirmed-deceased mark with no death date ("born 1920 \u00b7 died, year unknown")? Only for a person with no recorded death. */
export function isMarkedDeceased(ls, who = {}) {
  const v = lifeView(ls, who);
  return Boolean(v) && v.state === LIFE_STATE.deceased && v.yearUnknown === true;
}

/** HFY-TSK-445: with lifeStateV1 on, may a text about this person name a death? Only with a recorded death or the confirmed-deceased mark. true with the flag off (today's words). */
export function mayNameDeath(ls, who = {}) {
  const v = lifeView(ls, who);
  return !v || (v.state === LIFE_STATE.deceased);
}
