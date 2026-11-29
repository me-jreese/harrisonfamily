// Duplicate persons in the tree (HFY-TSK-453): two records with the same given-name tokens and the same birth year (both present) that either carry different surnames
// or differ in connectedness (one has no parents, spouse or child while the other has relatives). Labels, ids and counts only; the names go to out/dup-persons.csv.
const rels = (p) => p.parents.length + p.partners.length + p.children.length;
const label = (p) => `${p.given} ${p.surname}`.trim();

export const DUP_HEADER = ["idA", "idB", "nameA", "nameB", "birthA", "deathA", "birthB", "deathB", "parentsA", "partnersA", "childrenA", "parentsB", "partnersB", "childrenB", "reason"];

/** Returns { pairs: [{a, b, reasons[]}], rows: [header, ...], lookup: Set of "idA|idB" (sorted ids) }. */
export function findDuplicates(tree) {
  const groups = new Map();
  for (const p of tree.people.values()) {
    if (!p.gTokens.length || p.birthYear == null) continue;
    const k = `${p.gTokens.join(" ")}|${p.birthYear}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const pairs = [], lookup = new Set();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((x, y) => (x.id < y.id ? -1 : 1));
    for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
      const a = g[i], b = g[j], reasons = [];
      if (a.sKeys.join(" ") !== b.sKeys.join(" ")) reasons.push("surname-differs");
      if ((rels(a) === 0) !== (rels(b) === 0)) reasons.push("one-isolated");
      if (!reasons.length) continue;
      pairs.push({ a, b, reasons });
      lookup.add(`${a.id}|${b.id}`);
    }
  }
  const rows = [DUP_HEADER, ...pairs.map(({ a, b, reasons }) => [a.id, b.id, label(a), label(b), a.birthYear ?? "", a.deathYear ?? "", b.birthYear ?? "", b.deathYear ?? "",
    a.parents.length, a.partners.length, a.children.length, b.parents.length, b.partners.length, b.children.length, reasons.join("+")])];
  return { pairs, rows, lookup };
}
export const isDupPair = (dups, x, y) => !!x && !!y && dups.lookup.has(x < y ? `${x}|${y}` : `${y}|${x}`);
