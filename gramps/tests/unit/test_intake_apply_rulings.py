"""The intake apply script's rulings (HFY-TSK-457): parent rows looked up from the anchor, other events, aliases, the family choice,
same-name people told apart, the approved person merge and the private report. Same shape as test_intake_apply_gramps.py: the outer
class runs this file under the bundled Gramps, the inner class builds a THROWAWAY tree in a temp directory from invented people and
never opens a real tree. Every name here is invented."""
import csv
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
SHIM = os.path.join(REPO, "gramps", "tests", "gramps", "gramps-shim.sh")
APP = os.environ.get("HFY_GRAMPS_APP", "/Applications/Gramps.app")
INNER = os.environ.get("HFY_INTAKE_INNER") == "1"

try:
    import gramps.gen.db  # noqa: F401
    HAVE_GRAMPS = True
except ImportError:
    HAVE_GRAMPS = False


@unittest.skipIf(HAVE_GRAMPS, "this is the inner run")
class RulingsRunUnderBundledGramps(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(os.path.join(APP, "Contents", "Resources", "gramps_launcher.py")), "no Gramps.app bundle (set HFY_GRAMPS_APP)")
    def test_inner_suite(self):
        home = os.path.expanduser("~")
        with tempfile.TemporaryDirectory() as work:
            log = os.path.join(work, "audit.log")
            env = dict(os.environ, HFY_INTAKE_INNER="1", HFY_SHIM_AUDIT_LOG=log,
                       HFY_SHIM_FORBID=":".join([os.path.join(home, "Library", "Application Support", "gramps"), os.path.join(home, ".gramps"),
                                                 os.path.join(home, "Pictures"), os.path.join(REPO, "workspace-local")]))
            open(log, "w").close()
            r = subprocess.run([SHIM, "--script", os.path.abspath(__file__)], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=900)
            self.assertEqual(r.returncode, 0, r.stdout[-1500:])
            with open(log) as fh:
                self.assertNotIn("VIOLATION", fh.read())


if HAVE_GRAMPS:
    from gramps.gen.db import DbTxn
    from gramps.gen.db.utils import make_database
    from gramps.gen.lib import ChildRef, ChildRefType, Date, Family, Person, EventType

    sys.path.insert(0, HERE)
    import test_intake_apply_gramps as base  # noqa: E402
    from test_intake_apply_logic import write_plan  # noqa: E402
    ia = base.ia
    person, event = base.person, base.event
    M, F = Person.MALE, Person.FEMALE
    HEADER = ["plan_row", "review_row", "class", "kind", "person_id", "relation", "event_type", "date_text", "precision", "source_key", "citation_page", "given",
              "surname", "birth_year", "email", "existing_value", "reason", "flags", "state", "related_id", "form_value"]
    NAMES = ["Anvel", "Garlon", "Hesta", "Brindle", "Corva", "Dorrin", "Plimsoll", "Elsin", "Fenmar", "Gorbin", "Ismera", "Jovanta", "Kest", "Lomi", "Mavi",
             "Nobel", "Ilvra", "Quill", "Dunlin", "Nibbs", "Kelp", "Zephyrine", "Rusker", "Pumbleton", "Tamskin", "Vossgrove", "Ulmerstone", "Delkwood",
             "Mookley", "Ostrander", "Roskin", "Teskin", "Marnwick", "Fenwhistle", "Pryker", "Corrowan", "Wibbleton", "Vancelot", "Gwenna", "Pell", "Orlo"]
    TODAY = "2026-11-28"

    def year_of(db, ev_handle):
        return db.get_event_from_handle(ev_handle).get_date_object().get_year()

    def fam(db, trans, father, mother, children=(), marriage=0):
        f = Family()
        if father:
            f.set_father_handle(father.get_handle())
        if mother:
            f.set_mother_handle(mother.get_handle())
        for c in children:
            cr = ChildRef()
            cr.set_reference_handle(c.get_handle())
            f.add_child_ref(cr)
        db.add_family(f, trans)
        for p in (father, mother):
            if p:
                p.add_family_handle(f.get_handle())
        for c in children:
            c.add_parent_family_handle(f.get_handle())
        if marriage:
            event(db, trans, f, EventType.MARRIAGE, marriage, role=EventRoleType_FAMILY)
            db.commit_family(f, trans)
        return f

    from gramps.gen.lib import EventRoleType
    EventRoleType_FAMILY = EventRoleType.FAMILY

    def build_tree(path):
        db = make_database("sqlite")
        db.load(path)
        try:
            with DbTxn("synthetic tree", db) as trans:
                P = {}

                def mk(gid, given, surname, gender, birth=0, death=0):
                    p = person(db, trans, gid, given, surname, gender)
                    if birth:
                        _e, r = event(db, trans, p, "Birth", birth)
                        p.set_birth_ref(r)
                    if death:
                        _e, r = event(db, trans, p, "Death", death)
                        p.set_death_ref(r)
                    P[gid] = p
                    return p
                a = mk("I0101", "Anvel", "Rusker", M, 1980)
                father = mk("I0102", "Garlon", "Rusker", M, 1950)
                mother = mk("I0103", "Hesta", "Pumbleton", F)
                fam(db, trans, father, mother, [a])
                b = mk("I0104", "Brindle", "Tamskin", F, 1985)
                m2 = mk("I0105", "Corva", "Tamskin", F, 1960)
                fam(db, trans, None, m2, [b])
                mk("I0106", "Elsin", "Vossgrove", M)
                mk("I0107", "Gwenna", "Vossgrove", F)
                g = mk("I0110", "Gorbin", "Ulmerstone", M, 1940)
                w1 = mk("I0111", "Ismera", "Delkwood", F, 1942, 1970)
                w2 = mk("I0112", "Jovanta", "Mookley", F, 1950)
                fam(db, trans, g, w1, marriage=1962)
                fam(db, trans, g, w2, marriage=1975)
                o = mk("I0114", "Pell", "Ostrander", M, 1940)
                r1 = mk("I0115", "Hallis", "Roskin", F, 1942)
                r2 = mk("I0116", "Ilvra", "Teskin", F, 1950)
                fam(db, trans, o, r1)
                fam(db, trans, o, r2)
                q = mk("I0117", "Quill", "Marnwick", M, 1940)
                s1 = mk("I0118", "Sorel", "Marnwick", F, 1942)
                s2 = mk("I0119", "Tove", "Marnwick", F, 1950)
                fam(db, trans, q, s1)
                fam(db, trans, q, s2)
                mk("I0121", "Orlo", "Fenwhistle", M, 1850, 1910)
                mk("I0122", "Orlo", "Fenwhistle", M, 1890, 1960)
                mk("I0123", "Dunlin", "Pryker", M, 1900, 1950)
                mk("I0124", "Dunlin", "Pryker", M, 1905, 1960)
                mk("I0125", "Nibbs", "Corrowan", M, 1750, 1800)
                k1 = mk("I0131", "Kelp", "Wibbleton", M, 1900)
                k2 = mk("I0132", "Kelp", "Wibbleton", M)
                event(db, trans, k2, "Residence", 1920)
                for p in P.values():
                    db.commit_person(p, trans)
        finally:
            db.close()

    def row(cls, kind, pid, **kw):
        d = {"class": cls, "kind": kind, "person_id": pid}
        d.update(kw)
        return d

    def other(pid, etype, date, **kw):
        return row("manual-gramps", "fact:other-event", pid, event_type=etype, date_text=date, precision="year", source_key="aunt-notes.tsv:r1", citation_page="r1", **kw)

    ROWS = [
        row("manual-gramps", "father_year", "I0101", relation="father", form_value="1951"),                   # competing with the tree's 1950
        row("manual-gramps", "mother_year", "I0101", relation="mother", form_value="1953"),                   # sets the mother's birth year
        row("manual-gramps", "father_name", "I0104", relation="father", given="Dorrin", surname="Tamskin", form_value="Dorrin Tamskin"),   # created in B's family
        row("manual-gramps", "mother_name", "I0104", relation="mother", given="Corva", surname="Plimsoll", form_value="Corva Plimsoll"),  # alternate name
        row("new-relative", "mother_name", "I0104", relation="mother", given="Corva", surname="Tamskin"),    # the same name: counted same
        row("manual-gramps", "father_year", "I0106", relation="father", form_value="1930"),                   # lands on the father the name row makes
        row("manual-gramps", "father_name", "I0106", relation="father", given="Fenmar", surname="Vossgrove", form_value="Fenmar Vossgrove"),
        row("manual-gramps", "mother_year", "I0107", relation="mother", form_value="1960"),                   # no parent, no name: parent not in tree
        other("I0101", "Residence", "1999"),
        other("I0110", "Census", "1940"),
        other("I0102", "Obituary", "2010"),
        row("manual-gramps", "manual:add-alias", "I0103", given="Zephyrine", flags="name-no-surname"),        # how the plan wrote a lone word
        row("manual-gramps", "manual:add-alias", "I0111", surname="Vancelot"),
        row("new-relative", "child", "I0110", relation="child", given="Kest", surname="Ulmerstone", birth_year="1978"),   # second family: marriage 1975
        row("new-relative", "child", "I0110", relation="child", given="Lomi", surname="Ulmerstone", birth_year="1965"),   # first family: marriage 1962
        row("new-relative", "child", "I0110", relation="child", given="Mavi", surname="Ulmerstone"),         # no year, no name: both fit the lone family left
        row("manual-gramps", "spouse", "I0114", relation="spouse", given="Ilvra", surname="Teskin", form_value="Ilvra Teskin"),
        row("new-relative", "child", "I0114", relation="child", given="Nobel", surname="Ostrander"),         # named spouse picks the family
        row("new-relative", "child", "I0117", relation="child", given="Pell", surname="Marnwick"),           # two families, nothing to go on
        row("proposal-event", "fact:other-event", "I0117", event_type="Marriage", date_text="1970", precision="year", flags="family-event"),
        row("new-person-gramps", "fact:new-person", "", event_type="Death", date_text="1958", precision="year", given="Orlo", surname="Fenwhistle",
            source_key="stone-notes.tsv:r2", citation_page="r2"),                                            # the one plausible same-name person
        row("new-person-gramps", "fact:new-person", "", event_type="Burial", date_text="1930", precision="year", given="Dunlin", surname="Pryker"),   # a tie
        row("new-person-gramps", "fact:new-person", "", event_type="Death", date_text="1990", precision="year", given="Nibbs", surname="Corrowan"),  # none fits: created
        row("manual-gramps", "manual:merge-duplicate-person", "I0131", related_id="I0132"),
        row("manual-gramps", "manual:merge-duplicate-person", "I0131", related_id="I0999"),                  # away person not in the tree
        row("manual-gramps", "allowlist-conflict", "I0101"),
    ]

    class Rulings(unittest.TestCase):
        def setUp(self):
            self.work = tempfile.mkdtemp(prefix="hfy-intake-rulings-")
            self.addCleanup(shutil.rmtree, self.work, True)
            self.tree = os.path.join(self.work, "tree")
            os.mkdir(self.tree)
            build_tree(self.tree)
            self.plan = os.path.join(self.work, "apply-plan.csv")
            write_plan(self.plan, ROWS, HEADER)
            self.backup = os.path.join(self.work, "backups")

        def run_cli(self, *extra):
            buf = []
            scope = [] if "--scope" in extra else ["--scope", "all"]
            code = ia.run(["--tree-path", self.tree, "--plan", self.plan, "--today", TODAY] + scope + list(extra), out=buf.append)
            text = "\n".join(buf)
            for s in NAMES:
                self.assertNotIn(s.lower(), text.lower(), "the output carries a fixture value")
            return code, text

        def counts(self, text):
            out = {}
            for line in text.splitlines():
                k, _, v = line.rpartition(": ")
                if v.isdigit():
                    out[k] = int(v)
            return out

        def db(self):
            d = make_database("sqlite")
            d.load(self.tree, mode="r")
            self.addCleanup(lambda: d.is_open() and d.close())
            return d

        def test_dry_run_counts_are_the_apply_counts(self):
            before = base.sha_tree(self.tree)
            code, dry = self.run_cli()
            self.assertEqual(code, 0)
            self.assertEqual(base.sha_tree(self.tree), before)
            code, applied = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            d, a = self.counts(dry), self.counts(applied)
            for k, v in d.items():
                if k.startswith("would create "):
                    self.assertEqual(a["created " + k[len("would create "):]], v, k)
            self.assertEqual(a["performed person merges"], d["would perform person merges"])
            for k in ("rows applied", "skipped, total", "rows with a person id still skipped", "applied to existing same-name person"):
                self.assertEqual(a[k], d[k], k)

        def test_every_ruling_on_one_apply_and_a_rerun_changes_nothing(self):
            code, text = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            c = self.counts(text)
            self.assertIn("reminder: the sync add-on holds person merges", text)
            self.assertEqual(c["skipped, competing values"], 1)                 # father year 1951 against 1950
            self.assertEqual(c["skipped, parent not in tree"], 1)
            self.assertEqual(c["skipped, ambiguous family"], 1)                 # the Marriage of the anchor with two families
            self.assertEqual(c["families created with an unknown parent"], 2)  # Mavi and Pell Marnwick
            self.assertEqual(c["skipped, same-name tie"], 1)
            self.assertEqual(c["skipped, same value already in tree"], 2)       # Corva's own name, and the spouse already a partner
            self.assertEqual(c["skipped, person id not in tree"], 1)            # the merge row whose away person is missing
            self.assertEqual(c["skipped, allowlist"], 1)
            self.assertEqual(c["applied to existing same-name person"], 1)
            self.assertEqual(c["performed person merges"], 1)
            self.assertEqual(c["new people whose name is in the tree but no same-name person fits (created, never merged)"], 1)
            db = self.db()
            byid = lambda g: db.get_person_from_gramps_id(g)           # noqa: E731
            # parent years
            mother = byid("I0103")
            self.assertEqual(year_of(db, mother.get_birth_ref().ref), 1953)
            births = [e for e in (db.get_event_from_handle(r.ref) for r in mother.get_event_ref_list()) if int(e.get_type()) == EventType.BIRTH]
            self.assertEqual([e.get_date_object().get_year() for e in births], [1953])
            fa = byid("I0102")
            self.assertEqual([db.get_event_from_handle(r.ref).get_date_object().get_year() for r in fa.get_event_ref_list() if int(db.get_event_from_handle(r.ref).get_type()) == EventType.BIRTH], [1950])
            # parent created in B's family, never a second mother; alternate name on the mother, one only
            b = byid("I0104")
            f4 = db.get_family_from_handle(b.get_parent_family_handle_list()[0])
            self.assertIsNotNone(f4.get_father_handle())
            self.assertEqual(db.get_person_from_handle(f4.get_father_handle()).get_primary_name().get_first_name(), "Dorrin")
            self.assertEqual(db.get_person_from_handle(f4.get_father_handle()).get_gender(), M)
            self.assertEqual(len(b.get_parent_family_handle_list()), 1)
            self.assertEqual([n.get_surname() for n in byid("I0105").get_alternate_names()], ["Plimsoll"])
            # C: father made from the name row, the year row then lands on him
            c6 = byid("I0106")
            f6 = db.get_family_from_handle(c6.get_parent_family_handle_list()[0])
            dad = db.get_person_from_handle(f6.get_father_handle())
            self.assertEqual([db.get_event_from_handle(r.ref).get_date_object().get_year() for r in dad.get_event_ref_list()], [1930])
            self.assertEqual(byid("I0107").get_parent_family_handle_list(), [])
            # other events
            types = lambda g: sorted(str(db.get_event_from_handle(r.ref).get_type()) for r in byid(g).get_event_ref_list())     # noqa: E731
            self.assertIn("Residence", types("I0101"))
            self.assertIn("Census", types("I0110"))
            self.assertIn("Obituary", types("I0102"))
            obit = [db.get_event_from_handle(r.ref) for r in byid("I0102").get_event_ref_list() if str(db.get_event_from_handle(r.ref).get_type()) == "Obituary"][0]
            self.assertEqual(int(obit.get_type()), EventType.CUSTOM)
            self.assertEqual(len(obit.get_citation_list()), 1)
            # aliases: Married Name, a lone word read as a surname
            self.assertEqual([(n.get_surname(), int(n.get_type())) for n in byid("I0103").get_alternate_names()], [("Zephyrine", Name_MARRIED)])
            self.assertEqual([n.get_surname() for n in byid("I0111").get_alternate_names()], ["Vancelot"])
            # family choice
            def family_of_child(first):
                kid = [p for p in db.iter_people() if p.get_primary_name().get_first_name() == first]
                self.assertEqual(len(kid), 1, first)
                return db.get_family_from_handle(kid[0].get_parent_family_handle_list()[0])
            self.assertEqual(db.get_person_from_handle(family_of_child("Kest").get_mother_handle()).get_gramps_id(), "I0112")
            self.assertEqual(db.get_person_from_handle(family_of_child("Lomi").get_mother_handle()).get_gramps_id(), "I0111")
            self.assertEqual(db.get_person_from_handle(family_of_child("Nobel").get_mother_handle()).get_gramps_id(), "I0116")
            # an unknown other parent: a new family with a marked placeholder, one per family, the child's relation to it Unknown
            holders = [p for p in db.iter_people() if p.get_primary_name().get_first_name() == "Unknown"]
            self.assertEqual(len(holders), 2)
            for h in holders:
                pairs = [(a.get_type().xml_str(), a.get_value()) for a in h.get_attribute_list()]
                self.assertIn(("hfy-placeholder", "unknown-parent"), pairs)
                self.assertIn("hfy-intake-key", [k for k, _v in pairs])
                self.assertIn(db.get_tag_from_name("hfy-intake").get_handle(), h.get_tag_list())
                self.assertEqual(db.get_note_from_handle(h.get_note_list()[0]).get(), "placeholder for an unknown parent")
                self.assertEqual(h.get_gender(), Person.UNKNOWN)
                self.assertEqual(len(h.get_family_handle_list()), 1)
            for first, anchor_id in (("Mavi", "I0110"), ("Pell", "I0117")):
                kid = [p for p in db.iter_people() if p.get_primary_name().get_first_name() == first and p.get_primary_name().get_surname() != "Ostrander"][0]
                f = db.get_family_from_handle(kid.get_parent_family_handle_list()[0])
                self.assertEqual(db.get_person_from_handle(f.get_father_handle()).get_gramps_id(), anchor_id)
                self.assertEqual(db.get_person_from_handle(f.get_mother_handle()).get_primary_name().get_first_name(), "Unknown")
                cr = f.get_child_ref_list()[0]
                self.assertEqual((int(cr.get_father_relation()), int(cr.get_mother_relation())), (ChildRefType.BIRTH, ChildRefType.UNKNOWN))
                self.assertEqual(len(byid(anchor_id).get_family_handle_list()), {"I0110": 3, "I0117": 3}[anchor_id])
            # same-name: Orlo rows went to the person with the near death year, no new Orlo
            orlos = [p for p in db.iter_people() if p.get_primary_name().get_first_name() == "Orlo"]
            self.assertEqual(len(orlos), 2)
            self.assertEqual(len([p for p in db.iter_people() if p.get_primary_name().get_first_name() == "Dunlin"]), 2)
            self.assertEqual(len([p for p in db.iter_people() if p.get_primary_name().get_first_name() == "Nibbs"]), 2)
            # merge: the away person is gone, its event moved to the kept one, a note and the tag are on the kept one
            self.assertIsNone(byid("I0132"))
            kept = byid("I0131")
            self.assertIn("Residence", types("I0131"))
            self.assertEqual(len(kept.get_note_list()), 1)
            self.assertIn(db.get_tag_from_name("hfy-intake").get_handle(), kept.get_tag_list())
            snapshot = {k: len(list(getattr(db, "iter_" + k)())) for k in ("people", "events", "citations", "families", "notes")}
            db.close()
            code, again = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            r = self.counts(again)
            self.assertEqual(r["rows applied"], 0)
            self.assertEqual(r["performed person merges"], 0)
            for label in ("persons", "events", "citations", "families", "notes", "alternate names"):
                self.assertEqual(r["created " + label], 0, label)
            db2 = self.db()
            self.assertEqual(snapshot, {k: len(list(getattr(db2, "iter_" + k)())) for k in snapshot})

        def test_report_is_private_and_holds_no_values(self):
            report = os.path.join(self.work, "report.csv")
            code, text = self.run_cli("--report", report)
            self.assertEqual(code, 0)
            self.assertEqual(oct(os.stat(report).st_mode & 0o777), "0o600")
            with open(report, encoding="utf-8") as fh:
                raw = fh.read()
            for s in NAMES:
                self.assertNotIn(s.lower(), raw.lower())
            with open(report, newline="", encoding="utf-8") as fh:
                rows = list(csv.reader(fh))
            self.assertEqual(rows[0], ["plan_row", "class", "kind", "person_id", "related_id", "action"])
            self.assertEqual(len(rows) - 1, len(ROWS))
            self.assertTrue(any(r[5] == "skipped: same-name tie" or r[5] == "skipped: same-name-tie" for r in rows))
            bad = os.path.join(REPO, "report-must-not-exist.csv")
            code, text = self.run_cli("--report", bad)
            self.assertEqual(code, 64)
            self.assertFalse(os.path.exists(bad))

    from gramps.gen.lib import NameType
    Name_MARRIED = NameType.MARRIED


if __name__ == "__main__":
    unittest.main()
