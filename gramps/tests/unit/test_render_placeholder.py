"""The unknown-parent placeholder is never rendered (HFY-TSK-459). Synthetic objects only: no real person, no real ID."""

import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
GRAMPS = os.path.dirname(os.path.dirname(HERE))
if GRAMPS not in sys.path:
    sys.path.insert(0, GRAMPS)

from hfygramps.render import render, render_site  # noqa: E402
from hfygramps.render.placeholder import hide_placeholders, is_placeholder_person  # noqa: E402

AT = "2000-01-01T00:00:00.000Z"
PLACEHOLDER_ATTR = {"_class": "Attribute", "type": {"_class": "AttributeType", "value": 0, "string": "hfy-placeholder"}, "value": "unknown-parent"}


def person(handle, gid, first, last, *, families=(), parents=(), attrs=(), events=(), gender=1):
    return {
        "_class": "Person", "handle": handle, "gramps_id": gid, "private": False, "gender": gender,
        "primary_name": {"_class": "Name", "first_name": first, "surname_list": [{"_class": "Surname", "surname": last, "primary": True}]},
        "event_ref_list": list(events), "birth_ref_index": -1, "death_ref_index": -1,
        "family_list": list(families), "parent_family_list": list(parents), "attribute_list": list(attrs),
        "media_list": [], "note_list": [], "alternate_names": [], "person_ref_list": [],
    }


def family(handle, gid, father, mother, children):
    return {
        "_class": "Family", "handle": handle, "gramps_id": gid, "private": False, "father_handle": father, "mother_handle": mother,
        "child_ref_list": [{"_class": "ChildRef", "ref": c, "frel": {"value": 1}, "mrel": {"value": 1}} for c in children],
        "event_ref_list": [], "media_list": [], "note_list": [], "type": {"value": 0},
    }


def store(*, attr=True):
    """Pat Aster (parent, two families: one with Quin Birch, one with a placeholder) and the children of each."""
    marker = [PLACEHOLDER_ATTR] if attr else []
    placeholder = person("hph000000000000000001", "I9001", "Unknown", "Unknown", families=["hf2"], attrs=marker)
    return [
        person("hpat00000000000000001", "I0001", "Pat", "Aster", families=["hf1", "hf2"]),
        person("hqui00000000000000001", "I0002", "Quin", "Birch", families=["hf1"], gender=0),
        placeholder,
        person("hkid00000000000000001", "I0003", "Kai", "Aster", parents=["hf1"]),
        person("hkid00000000000000002", "I0004", "Lee", "Aster", parents=["hf2"]),
        family("hf1", "F0001", "hpat00000000000000001", "hqui00000000000000001", ["hkid00000000000000001"]),
        family("hf2", "F0002", "hpat00000000000000001", "hph000000000000000001", ["hkid00000000000000002"]),
    ]


def keys_text(files):
    return json.dumps({k: files[k].decode("utf-8") for k in sorted(files)})


class Hidden(unittest.TestCase):
    def setUp(self):
        self.result = render(store(), generated_at=AT)
        self.files = self.result.files

    def test_no_file_or_text_names_the_placeholder(self):
        self.assertNotIn("person/I9001.json", self.files)
        blob = keys_text(self.files)
        self.assertNotIn("Unknown", blob)
        self.assertNotIn("I9001", blob)
        self.assertNotIn("hph000000000000000001", blob)

    def test_index_and_search_hold_the_real_people_only(self):
        index = json.loads(self.files["person/index.json"])
        text = json.dumps(index)
        for gid in ("I0001", "I0002", "I0003", "I0004"):
            self.assertIn(gid, text)
        self.assertNotIn("I9001", text)
        self.assertNotIn("I9001", self.files["person/search-index.json"].decode("utf-8"))

    def test_the_family_shows_the_known_parent_alone_and_the_child_keeps_that_parent(self):
        fam = json.loads(self.files["family/hf2.json"])
        self.assertEqual(fam["father"]["grampsId"], "I0001")
        self.assertIsNone(fam["mother"])
        self.assertEqual([c["grampsId"] for c in fam["children"]], ["I0004"])
        child = json.loads(self.files["person/I0004.json"])
        parents = child["familyTree"]["parentFamilies"]
        self.assertEqual([f["father"]["grampsId"] for f in parents], ["I0001"])
        self.assertEqual([f["mother"] for f in parents], [None])

    def test_the_known_parent_keeps_both_families_and_only_the_real_spouse(self):
        pat = json.loads(self.files["person/I0001.json"])
        spouse_families = pat["familyTree"]["spouseFamilies"]
        self.assertEqual(len(spouse_families), 2)
        mothers = [(f["mother"] or {}).get("grampsId") for f in spouse_families]
        self.assertEqual(sorted(m for m in mothers if m), ["I0002"])
        self.assertEqual(sum(1 for m in mothers if m is None), 1)

    def test_the_report_counts_the_hidden_placeholder(self):
        self.assertEqual(self.result.report.placeholders_hidden, 1)
        self.assertEqual(self.result.report.persons_skipped_no_id, 0)

    def test_the_caller_objects_are_untouched(self):
        objects = store()
        before = json.dumps(objects, sort_keys=True)
        render_site(objects, generated_at=AT)
        self.assertEqual(json.dumps(objects, sort_keys=True), before)


class Unchanged(unittest.TestCase):
    def test_a_store_without_a_placeholder_renders_as_before(self):
        plain = [o for o in store() if o["handle"] != "hph000000000000000001"]
        for o in plain:
            if o["_class"] == "Family" and o["handle"] == "hf2":
                o["mother_handle"] = None
        with_marker = render(store(), generated_at=AT)
        without = render(plain, generated_at=AT)
        self.assertEqual(without.report.placeholders_hidden, 0)
        self.assertEqual(without.files, with_marker.files)


class Rule(unittest.TestCase):
    def test_the_attribute_is_the_primary_rule(self):
        p = person("h1", "I1", "Real", "Name", families=["a", "b", "c"], attrs=[PLACEHOLDER_ATTR])
        self.assertTrue(is_placeholder_person(p))

    def test_the_attribute_needs_name_and_value(self):
        wrong_value = dict(PLACEHOLDER_ATTR, value="other")
        wrong_name = dict(PLACEHOLDER_ATTR, type={"value": 0, "string": "something-else"})
        self.assertFalse(is_placeholder_person(person("h1", "I1", "Real", "Name", attrs=[wrong_value, wrong_name])))

    def test_the_attribute_counts_even_when_marked_private(self):
        self.assertTrue(is_placeholder_person(person("h1", "I1", "A", "B", attrs=[dict(PLACEHOLDER_ATTR, private=True)])))

    def test_the_fallback_is_exactly_unknown_unknown_with_no_events_and_no_other_family(self):
        self.assertTrue(is_placeholder_person(person("h1", "I1", "Unknown", "Unknown", families=["f"])))
        self.assertFalse(is_placeholder_person(person("h1", "I1", "Unknown", "Unknowns", families=["f"])))
        self.assertFalse(is_placeholder_person(person("h1", "I1", "unknown", "Unknown", families=["f"])))
        self.assertFalse(is_placeholder_person(person("h1", "I1", "Unknown", "Unknown", families=["f"], events=[{"ref": "e"}])))
        self.assertFalse(is_placeholder_person(person("h1", "I1", "Unknown", "Unknown", families=["f"], parents=["g"])))
        self.assertFalse(is_placeholder_person(person("h1", "I1", "Unknown", "Unknown", families=["f", "g"])))

    def test_the_fallback_hides_an_unmarked_placeholder_in_the_render(self):
        files = render(store(attr=False), generated_at=AT).files
        self.assertNotIn("I9001", keys_text(files))

    def test_hide_placeholders_repoints_a_child_and_an_association(self):
        persons = {"p": person("p", "I1", "Pat", "Aster"), "x": person("x", "I2", "Z", "Z", attrs=[PLACEHOLDER_ATTR])}
        persons["p"]["person_ref_list"] = [{"ref": "x"}]
        families = {"f": family("f", "F1", "p", "x", ["x"])}
        self.assertEqual(hide_placeholders(persons, families), 1)
        self.assertEqual(list(persons), ["p"])
        self.assertIsNone(families["f"]["mother_handle"])
        self.assertEqual(families["f"]["child_ref_list"], [])
        self.assertEqual(persons["p"]["person_ref_list"], [])


if __name__ == "__main__":
    unittest.main()
