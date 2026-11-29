// lifeStateV1 on the graph (HFY-TSK-427, display only). Callers of tree-data's loadGraph and cachedGraph pass `markLifeState` as their `mark`, so the
// <family-navigator> bundle, which reaches tree-data.js for yearsLabel, never pulls in the rule or the evidence read.
import { isMarkedDeceased, isMarkedLiving } from "./life-state-copy.js";
import { loadLifeState } from "./life-state-client.js";

/**
 * Explicit facts only (HFY-TSK-447): sets `lifeLiving: true` on a person with a confirmed-living mark and `lifeDeceased: true` on one with a confirmed-deceased
 * mark (no death year). Everyone else carries neither, and reads no "living", no death word and no open range. `living`, the places and every other field stay
 * exactly as published. With the flag off `lifeState()` answers `{enabled: false}` and nothing is set. A failed read is "no marks". Never rejects.
 */
export async function markLifeState(graph, lifeState = loadLifeState) {
  let ls = null;
  try { ls = await lifeState(); } catch { ls = null; }
  if (!ls || ls.enabled !== true) return graph;
  for (const p of graph.people()) {
    const who = { id: p.id, living: p.living === true, birthYear: p.birthYear, deathYear: p.deathYear };
    if (isMarkedDeceased(ls, who)) p.lifeDeceased = true; // HFY-TSK-445: the confirmed-deceased mark, no year: "born 1920 · died, year unknown"
    else if (isMarkedLiving(ls, who)) p.lifeLiving = true; // HFY-TSK-447: the confirmed-living mark
  }
  return graph;
}
