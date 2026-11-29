// The unknown-parent placeholder (HFY-TSK-459, io's ruling of 2026-11-28): a person that exists in the Gramps tree only so a family can have two
// parents, and that no rendered output ever shows. The Python twin is gramps/hfygramps/render/placeholder.py; the two must agree.
//
// A person is a placeholder when
//   1. it has the attribute `hfy-placeholder` = `unknown-parent` in its attribute_list (a custom-typed Attribute; a private flag does not matter), or
//   2. (fallback) its given name and its surname are both exactly `Unknown`, it has no event, no parent family, and at most one family of its own.
// A family keeps its other parent and its children (a one-partner union); the placeholder leaves child lists and person_ref_list too.

export const PLACEHOLDER_ATTRIBUTE = 'hfy-placeholder';
export const PLACEHOLDER_VALUE = 'unknown-parent';
const FALLBACK_NAME = 'Unknown';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const text = (v) => (typeof v === 'string' ? v.trim() : '');

function attributeName(type) {
  if (typeof type === 'string') return text(type);
  if (!isObj(type)) return '';
  for (const key of ['string', '_string', 'custom']) {
    const t = text(type[key]);
    if (t) return t;
  }
  return '';
}

export function hasPlaceholderAttribute(person) {
  return arr(person?.attribute_list).some(
    (a) => isObj(a) && attributeName(a.type).toLowerCase() === PLACEHOLDER_ATTRIBUTE && text(a.value).toLowerCase() === PLACEHOLDER_VALUE,
  );
}

function surnameOf(name) {
  const list = arr(name.surname_list).filter(isObj);
  const chosen = list.find((s) => s.primary === true) ?? list[0];
  return text(chosen?.surname);
}

/** The attribute rule, else the `Unknown Unknown` fallback (see the top of this file). */
export function isPlaceholderPerson(person) {
  if (!isObj(person)) return false;
  if (hasPlaceholderAttribute(person)) return true;
  const name = person.primary_name;
  if (!isObj(name) || text(name.first_name) !== FALLBACK_NAME || surnameOf(name) !== FALLBACK_NAME) return false;
  return !(arr(person.event_ref_list).length > 0 || arr(person.parent_family_list).length > 0 || arr(person.family_list).length > 1);
}

/** The handles of the placeholder persons among `persons` (any iterable of Person objects). */
export function placeholderHandles(persons) {
  const out = new Set();
  for (const p of persons) if (isPlaceholderPerson(p) && typeof p.handle === 'string' && p.handle) out.add(p.handle);
  return out;
}

/**
 * `objects` (class-tagged Gramps objects, any order) without the placeholder persons, and with what pointed at them re-pointed: a family's
 * father/mother becomes null, and the child and association lists lose the reference. Nothing is mutated; touched objects are copies.
 * Returns { objects, hidden } where hidden is the number of placeholders removed (a count only).
 */
export function stripPlaceholders(objects) {
  const hidden = placeholderHandles(objects.filter((o) => isObj(o) && o._class === 'Person'));
  if (hidden.size === 0) return { objects, hidden: 0 };
  const out = [];
  for (const o of objects) {
    if (!isObj(o)) {
      out.push(o);
      continue;
    }
    if (o._class === 'Person') {
      if (hidden.has(o.handle)) continue;
      out.push(Array.isArray(o.person_ref_list) && o.person_ref_list.some((r) => isObj(r) && hidden.has(r.ref))
        ? { ...o, person_ref_list: o.person_ref_list.filter((r) => !(isObj(r) && hidden.has(r.ref))) }
        : o);
    } else if (o._class === 'Family') {
      const f = { ...o };
      if (hidden.has(f.father_handle)) f.father_handle = null;
      if (hidden.has(f.mother_handle)) f.mother_handle = null;
      if (Array.isArray(f.child_ref_list)) f.child_ref_list = f.child_ref_list.filter((r) => !(isObj(r) && hidden.has(r.ref)));
      out.push(f);
    } else {
      out.push(o);
    }
  }
  return { objects: out, hidden: hidden.size };
}
