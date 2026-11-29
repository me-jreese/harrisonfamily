"""The unknown-parent placeholder (HFY-TSK-459, io's ruling of 2026-11-28): a person that exists in the Gramps tree only so a family can have two
parents, and that no rendered output ever shows.

When a second parent cannot be determined for someone with several families, the tree holds a NEW family whose other parent is a person named
``Unknown Unknown``. That person carries the Gramps attribute ``hfy-placeholder`` = ``unknown-parent`` (a custom-typed attribute in the person's
``attribute_list``; the desktop sync pushes the object as it is). The site only shows the known parent: the placeholder has no page, no index
entry, no search entry, no media tag, and the family it belongs to lists the known parent alone, with the children still tied to that parent.

A person is a placeholder when

1. it has the attribute (the primary rule; a private flag on the attribute does not matter), or
2. (fallback) its given name and its surname are both exactly ``Unknown``, it has no event, no parent family, and at most one family of its own.

``hide_placeholders`` is applied to the renderer's tables before anything is built from them, so every output (people, families, indexes, search,
media regions) is derived from a store view that never held the placeholder. The JavaScript twin is ``shared/placeholder.mjs``; the two must agree.
"""

from __future__ import annotations

from typing import Any, Dict, Mapping, Set

from .labels import attribute_type

ATTRIBUTE_NAME = "hfy-placeholder"
ATTRIBUTE_VALUE = "unknown-parent"
FALLBACK_NAME = "Unknown"


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def has_placeholder_attribute(person: Mapping[str, Any]) -> bool:
    for attribute in person.get("attribute_list") or []:
        if not isinstance(attribute, Mapping):
            continue
        name = attribute_type(attribute.get("type")).get("string")
        if _text(name).lower() == ATTRIBUTE_NAME and _text(attribute.get("value")).lower() == ATTRIBUTE_VALUE:
            return True
    return False


def _surname(name: Mapping[str, Any]) -> str:
    surnames = [s for s in (name.get("surname_list") or []) if isinstance(s, Mapping)]
    chosen = next((s for s in surnames if s.get("primary") is True), surnames[0] if surnames else {})
    return _text(chosen.get("surname"))


def is_placeholder_person(person: Mapping[str, Any]) -> bool:
    """The attribute rule, else the ``Unknown Unknown`` fallback (see the module text)."""

    if has_placeholder_attribute(person):
        return True
    name = person.get("primary_name")
    if not isinstance(name, Mapping):
        return False
    if _text(name.get("first_name")) != FALLBACK_NAME or _surname(name) != FALLBACK_NAME:
        return False
    return not (person.get("event_ref_list") or person.get("parent_family_list") or len(person.get("family_list") or []) > 1)


def hide_placeholders(persons: Dict[str, Dict[str, Any]], families: Dict[str, Dict[str, Any]]) -> int:
    """Remove every placeholder from ``persons`` (``{handle: object}``, edited in place) and from what points at it. Returns how many were hidden.

    A family keeps its other parent and its children (a one-partner union); a child who is a placeholder is dropped from ``child_ref_list``;
    another person's association (``person_ref_list``) to a placeholder is dropped."""

    hidden: Set[str] = {handle for handle, person in persons.items() if is_placeholder_person(person)}
    if not hidden:
        return 0
    for handle in hidden:
        del persons[handle]
    for family in families.values():
        for field in ("father_handle", "mother_handle"):
            if family.get(field) in hidden:
                family[field] = None
        if isinstance(family.get("child_ref_list"), list):
            family["child_ref_list"] = [
                ref for ref in family["child_ref_list"] if not (isinstance(ref, Mapping) and ref.get("ref") in hidden)
            ]
    for person in persons.values():
        if isinstance(person.get("person_ref_list"), list):
            person["person_ref_list"] = [
                ref for ref in person["person_ref_list"] if not (isinstance(ref, Mapping) and ref.get("ref") in hidden)
            ]
    return len(hidden)
