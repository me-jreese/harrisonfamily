// The rendered family data as the matcher sees it: person/index.json (people[]), person/graph.json (people, unions) and config/userGrampsID.json.
// Shapes: docs/reference (person index rows {handle, grampsId, displayName, givenName, surname, isLiving, birthYear, deathYear}; graph v1 people
// {id, name, given, surname, sex, living, birthYear, deathYear} and unions {partners:[id], children:[{id, rel}]}; allowlist {email: grampsId | {sub, ...}}).
import { tokens, surnameKeys } from "./names.mjs";
import { IntakeError } from "./errors.mjs";

const num = (v) => (Number.isInteger(v) && v > 0 ? v : typeof v === "string" && /^\d{4}$/.test(v.trim()) ? Number(v) : null);
const md = (v) => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(typeof v === "string" ? v.trim() : ""); return m ? { month: Number(m[1]), day: Number(m[2]) } : null; };
const str = (v) => (typeof v === "string" ? v : "");

function splitDisplay(d) {
  const t = String(d ?? "").trim().split(/\s+/).filter(Boolean);
  return t.length < 2 ? { given: t.join(" "), surname: "" } : { given: t.slice(0, -1).join(" "), surname: t[t.length - 1] };
}

/** Builds the tree from parsed JSON. Throws a code only. */
export function buildTree(indexJson, graphJson) {
  const rows = Array.isArray(indexJson) ? indexJson : Array.isArray(indexJson?.people) ? indexJson.people : null;
  if (!rows) throw new IntakeError("tree_index_shape");
  const gnodes = new Map();
  for (const g of Array.isArray(graphJson?.people) ? graphJson.people : []) if (g && typeof g.id === "string") gnodes.set(g.id, g);
  const people = new Map(); // grampsId -> person
  const byHandle = new Map();
  for (const r of rows) {
    const id = str(r?.grampsId) || str(r?.id);
    if (!id) continue;
    const g = gnodes.get(id) || gnodes.get(str(r.handle)) || null;
    const sp = splitDisplay(r.displayName ?? g?.name);
    const given = str(r.givenName) || str(g?.given) || sp.given;
    const surname = str(r.surname) || str(g?.surname) || sp.surname;
    const p = {
      id, given, surname, gTokens: tokens(given), sKeys: surnameKeys(surname), display: str(r.displayName) || str(g?.name) || `${given} ${surname}`.trim(),
      living: r.isLiving !== undefined ? r.isLiving !== false : g ? g.living !== false : true,
      birthYear: num(r.birthYear) ?? num(g?.birthYear), deathYear: num(r.deathYear) ?? num(g?.deathYear), sex: g?.sex || "u", birthDate: md(r.birthDate ?? g?.birthDate), deathDate: md(r.deathDate ?? g?.deathDate),
      parents: [], partners: [], children: [],
      generation: Number.isInteger(g?.generation) ? g.generation : null, component: g?.component != null && g.component !== "" ? String(g.component) : null,
    };
    people.set(id, p);
    byHandle.set(id, p);
    if (r.handle) byHandle.set(String(r.handle), p);
  }
  const resolve = (gid) => byHandle.get(gid) || null;
  const link = (list, other) => { if (other && !list.includes(other)) list.push(other); };
  for (const u of Array.isArray(graphJson?.unions) ? graphJson.unions : []) {
    const partners = (u?.partners || []).map(resolve).filter(Boolean);
    const kids = (u?.children || []).map((c) => resolve(typeof c === "string" ? c : c?.id)).filter(Boolean);
    for (const a of partners) for (const b of partners) if (a !== b) link(a.partners, b);
    for (const k of kids) { for (const a of partners) { link(k.parents, a); link(a.children, k); } }
  }
  assignGenerations(people);
  const bySurname = new Map();
  for (const p of people.values()) for (const k of p.sKeys) { if (!bySurname.has(k)) bySurname.set(k, []); bySurname.get(k).push(p); }
  return { people, bySurname, size: people.size };
}

/** Fills a missing `generation` (the graph's is kept when it has one) from the unions: the depth below the root ancestors of each connected group, partners on one level and a
 *  married-in partner pulled to the spouse's level. A missing `component` becomes the connected group's own label (`c<n>`). Generations compare only inside one component. */
function assignGenerations(people) {
  const all = [...people.values()], group = new Map(), depth = new Map();
  let n = 0;
  for (const p of all) {
    if (group.has(p)) continue;
    const label = `c${++n}`, stack = [p];
    group.set(p, label);
    while (stack.length) {
      const x = stack.pop();
      for (const q of [...x.parents, ...x.partners, ...x.children]) if (!group.has(q)) { group.set(q, label); stack.push(q); }
    }
  }
  for (const p of all) depth.set(p, 0);
  // every constraint only raises a level: a child is one below its parents, partners share a level, and a parent is one above its child (so a married-in family lines up with the spouse)
  let settled = false;
  for (let pass = 0; !settled && pass < 400; pass++) {
    settled = true;
    for (const p of all) {
      let g = depth.get(p);
      for (const x of p.parents) g = Math.max(g, depth.get(x) + 1);
      for (const x of p.partners) g = Math.max(g, depth.get(x));
      for (const x of p.children) g = Math.max(g, depth.get(x) - 1);
      if (g !== depth.get(p)) { depth.set(p, g); settled = false; }
    }
  }
  for (const p of all) {
    // a tree whose unions contradict each other (a cycle) never settles: its computed generations are left empty rather than guessed
    if (p.generation == null) p.generation = settled ? depth.get(p) : null;
    if (p.component == null) p.component = group.get(p);
  }
}

/** The allowlist as Map<email lower-case, grampsId>. Values may be a string or an object with sub / grampsId. */
export function parseAllowlist(json) {
  const src = json && typeof json === "object" && json.entries && typeof json.entries === "object" ? json.entries : json;
  const m = new Map();
  if (!src || typeof src !== "object" || Array.isArray(src)) return m;
  for (const [email, v] of Object.entries(src)) {
    const id = typeof v === "string" ? v : str(v?.sub) || str(v?.grampsId) || str(v?.gramps_id);
    m.set(email.trim().toLowerCase(), id);
  }
  return m;
}
