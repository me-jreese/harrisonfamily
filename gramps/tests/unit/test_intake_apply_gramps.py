"""The intake apply script against a THROWAWAY Gramps tree built inside the test (HFY-TSK-455).

Gramps is not importable in CI or under a plain python3, so the outer test class runs this same file under the bundled Gramps
(gramps/tests/gramps/gramps-shim.sh, a throwaway GRAMPSHOME and HOME, the audit hook forbidding the real Gramps folders) and
skips when that bundle is missing. The inner class does the work and runs where `import gramps` works. Every name, source key and
page here is invented. The tree lives in a temp directory; nothing under ~/.gramps or a real tree is opened.
"""
import hashlib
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
    import gramps.gen.db  # noqa: F401  (a plain python3 may hold a gramps package that lacks its Gtk bindings: then it does not count)
    HAVE_GRAMPS = True
except ImportError:
    HAVE_GRAMPS = False


@unittest.skipIf(HAVE_GRAMPS, "this is the inner run")
class RunsUnderBundledGramps(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(os.path.join(APP, "Contents", "Resources", "gramps_launcher.py")), "no Gramps.app bundle (set HFY_GRAMPS_APP)")
    def test_inner_suite(self):
        home = os.path.expanduser("~")
        with tempfile.TemporaryDirectory() as work:
            log = os.path.join(work, "audit.log")
            env = dict(os.environ, HFY_INTAKE_INNER="1", HFY_SHIM_AUDIT_LOG=log,
                       HFY_SHIM_FORBID=":".join([os.path.join(home, "Library", "Application Support", "gramps"), os.path.join(home, ".gramps"),
                                                 os.path.join(home, "Pictures"), os.path.join(REPO, "workspace-local")]))
            open(log, "w").close()
            r = subprocess.run([SHIM, "--script", os.path.abspath(__file__)], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=600)
            tail = r.stdout[-1500:]
            self.assertEqual(r.returncode, 0, tail)
            self.assertNotIn("VIOLATION", open(log).read())


if HAVE_GRAMPS:
    from gramps.gen.db import DbTxn
    from gramps.gen.db.utils import make_database
    from gramps.gen.lib import ChildRef, Date, Event, EventRef, EventRoleType, EventType, Family, Name, Person, Surname

    spec = importlib.util.spec_from_file_location("intake_apply", os.path.join(REPO, "gramps", "scripts", "intake_apply.py"))
    ia = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ia)
    sys.path.insert(0, HERE)
    from test_intake_apply_logic import write_plan  # noqa: E402

    # Invented values. The output must never contain one of these.
    FIXTURE_STRINGS = ["Zeldor", "Marimba", "Quillfeather", "Orlo", "Fenwhistle", "Wumbo", "Thistledown", "Brax", "Tilda", "Nimble", "Zephyrine",
                       "stone-photos", "death-index", "aunt-letters", "page-seven", "row-nine", "spring of the old year"]
    TODAY = "2026-11-28"

    def sha_tree(path):
        out = {}
        for name in sorted(os.listdir(path)):
            with open(os.path.join(path, name), "rb") as fh:
                out[name] = hashlib.sha256(fh.read()).hexdigest()
        return out

    def person(db, trans, gid, given, surname, gender):
        p = Person()
        p.set_gramps_id(gid)
        n = Name()
        n.set_first_name(given)
        s = Surname()
        s.set_surname(surname)
        n.add_surname(s)
        p.set_primary_name(n)
        p.set_gender(gender)
        db.add_person(p, trans)
        return p

    def event(db, trans, owner, etype, year, month=0, day=0, role=EventRoleType.PRIMARY):
        e = Event()
        e.set_type(EventType(etype))
        d = Date()
        d.set_yr_mon_day(year, month, day)
        e.set_date_object(d)
        db.add_event(e, trans)
        r = EventRef()
        r.set_reference_handle(e.get_handle())
        r.set_role(EventRoleType(role))
        owner.add_event_ref(r)
        return e, r

    def build_tree(path):
        """Four invented people, one family, a death for Orlo. Returns nothing; the ids are I0001.. in creation order."""
        db = make_database("sqlite")
        db.load(path)
        try:
            with DbTxn("synthetic tree", db) as trans:
                zel = person(db, trans, "I0001", "Zeldor", "Quillfeather", Person.MALE)       # I0001
                mar = person(db, trans, "I0002", "Marimba", "Quillfeather", Person.FEMALE)    # I0002
                pip = person(db, trans, "I0003", "Pip", "Quillfeather", Person.MALE)          # I0003
                orl = person(db, trans, "I0004", "Orlo", "Fenwhistle", Person.MALE)           # I0004
                e, r = event(db, trans, orl, "Death", 1970)
                orl.set_death_ref(r)
                e2, r2 = event(db, trans, orl, "Birth", 1900)
                orl.set_birth_ref(r2)
                fam = Family()
                fam.set_father_handle(zel.get_handle())
                fam.set_mother_handle(mar.get_handle())
                cr = ChildRef()
                cr.set_reference_handle(pip.get_handle())
                fam.add_child_ref(cr)
                db.add_family(fam, trans)
                zel.add_family_handle(fam.get_handle())
                mar.add_family_handle(fam.get_handle())
                pip.add_parent_family_handle(fam.get_handle())
                for p in (zel, mar, pip, orl):
                    db.commit_person(p, trans)
        finally:
            db.close()

    ROWS = [
        dict(**{"class": "proposal-event", "kind": "fact:adds-death-date"}, person_id="I0001", event_type="Death", date_text="2001-02-03", precision="day",
             source_key="stone-photos.tsv:page-seven", citation_page="page-seven"),
        dict(**{"class": "proposal-event", "kind": "fact:other-event"}, person_id="I0001", event_type="Burial", date_text="2001-02", precision="month",
             source_key="stone-photos.tsv:page-seven", citation_page="page-seven"),
        dict(**{"class": "proposal-event", "kind": "fact:other-event"}, person_id="I0001", event_type="Marriage", date_text="1985", precision="year",
             source_key="aunt-letters.tsv:row-nine", citation_page="row-nine", flags="family-event"),
        dict(**{"class": "proposal-event", "kind": "fact:other-event"}, person_id="I0002", event_type="Birth", date_text="1955-04-05", precision="day",
             source_key="death-index.tsv:row-nine", citation_page="row-nine"),
        dict(**{"class": "proposal-event", "kind": "fact:other-event"}, person_id="I0003", event_type="Residence", date_text="spring of the old year", precision="year",
             source_key="aunt-letters.tsv:row-nine", citation_page="row-nine"),
        dict(**{"class": "proposal-correction", "kind": "fact:conflict"}, person_id="I0004", event_type="Death", date_text="1971-05-06", precision="day",
             source_key="stone-photos.tsv:page-seven", citation_page="page-seven", existing_value="1970", flags="headstone"),
        dict(**{"class": "new-relative", "kind": "child"}, person_id="I0003", relation="child", given="Nimble", surname="Quillfeather", birth_year="2015"),
        dict(**{"class": "new-relative", "kind": "father_name"}, person_id="I0004", relation="father", given="Brax", surname="Fenwhistle"),
        dict(**{"class": "new-relative", "kind": "spouse"}, person_id="I0004", relation="spouse", given="Tilda", surname="Fenwhistle"),
        dict(**{"class": "new-person-gramps", "kind": "fact:new-person"}, event_type="Death", date_text="1950", precision="year", given="Wumbo", surname="Thistledown",
             source_key="stone-photos.tsv:page-seven", citation_page="page-seven"),
        dict(**{"class": "new-person-gramps", "kind": "fact:new-person"}, event_type="Death", date_text="1950", precision="year", given="WUMBO", surname="Thistledown",
             source_key="death-index.tsv:row-nine", citation_page="row-nine"),
        dict(**{"class": "new-person-gramps", "kind": "fact:new-person"}, event_type="Death", date_text="1950", precision="year"),   # no name: unclassifiable
        dict(**{"class": "manual-gramps", "kind": "manual:add-alias"}, person_id="I0002", surname="Zephyrine"),
        dict(**{"class": "manual-gramps", "kind": "manual:merge-duplicate-person"}, person_id="I0002", related_id="I0003"),   # parent and child: Gramps refuses
        dict(**{"class": "manual-gramps", "kind": "manual:drop-placeholder"}, person_id="I0002"),
        dict(**{"class": "allowlist-add", "kind": "invitee"}, person_id="I0001", email="nobody@example.org"),
        dict(**{"class": "allowlist-hold", "kind": "invitee"}, person_id="I0002", email="nobody@example.org"),
        dict(**{"class": "noop", "kind": "match"}, person_id="I0001"),
        dict(**{"class": "proposal-event", "kind": "fact:other-event"}, person_id="I9999", event_type="Death", date_text="1999", precision="year",
             source_key="stone-photos.tsv:page-seven", citation_page="page-seven"),
        dict(**{"class": "mystery", "kind": "x"}, person_id="I0001"),
    ]

    class IntakeApply(unittest.TestCase):
        def setUp(self):
            self.work = tempfile.mkdtemp(prefix="hfy-intake-test-")
            self.addCleanup(shutil.rmtree, self.work, True)
            self.tree = os.path.join(self.work, "tree")
            os.mkdir(self.tree)
            build_tree(self.tree)
            self.plan = os.path.join(self.work, "apply-plan.csv")
            write_plan(self.plan, ROWS)
            self.backup = os.path.join(self.work, "backups")

        def run_cli(self, *extra):
            buf = []
            scope = [] if "--scope" in extra else ["--scope", "all"]
            code = ia.run(["--tree-path", self.tree, "--plan", self.plan, "--today", TODAY] + scope + list(extra), out=buf.append)
            text = "\n".join(buf)
            for s in FIXTURE_STRINGS:
                self.assertNotIn(s.lower(), text.lower(), "the output carries a fixture value")
            return code, text

        def counts(self, text):
            out = {}
            for line in text.splitlines():
                if ": " in line:
                    k, _, v = line.rpartition(": ")
                    if v.isdigit():
                        out[k] = int(v)
            return out

        def open_db(self):
            db = make_database("sqlite")
            db.load(self.tree, mode="r")
            self.addCleanup(lambda: db.is_open() and db.close())
            return db

        def test_dry_run_changes_nothing_and_counts_match_apply(self):
            before = sha_tree(self.tree)
            code, dry = self.run_cli()
            self.assertEqual(code, 0)
            self.assertEqual(sha_tree(self.tree), before)
            self.assertFalse(os.path.exists(os.path.join(self.tree, "lock")))
            c = self.counts(dry)
            self.assertEqual(c["rows read"], len(ROWS))
            self.assertEqual(c["would create persons"], 4)      # child, father, spouse, one grouped new person (two rows)
            self.assertEqual(c["would create tags"], 1)
            self.assertEqual(c["would create families"], 3)
            self.assertEqual(c["would create sources"], 3)
            self.assertEqual(c["skipped, merge refused by Gramps"], 1)
            self.assertEqual(c["skipped, allowlist"], 2)
            self.assertEqual(c["skipped, person id not in tree"], 1)
            self.assertEqual(c["skipped, manual kind not applied here"], 1)
            self.assertEqual(c["rows with an unknown class"], 1)
            self.assertEqual(c["dates kept as text only"], 1)
            self.assertEqual(c["birth dates cut to the year"], 1)
            self.assertEqual(c["would edit events"], 1)
            code, text = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            a = self.counts(text)
            for k, v in c.items():
                if k.startswith("would create "):
                    self.assertEqual(a["created " + k[len("would create "):]], v, k)
            self.assertEqual(a["edited events"], 1)

        def test_apply_creates_objects_tags_backup_and_is_idempotent(self):
            code, text = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            self.assertRegex(text, r"backup written: hfy-intake-backup-\d{8}-\d{6}\.gramps \(\d+ bytes\)")
            files = os.listdir(self.backup)
            self.assertEqual(len(files), 1)
            self.assertGreater(os.path.getsize(os.path.join(self.backup, files[0])), 100)
            self.assertIn("Website sync", text)
            db = self.open_db()
            tag = db.get_tag_from_name("hfy-intake")
            self.assertIsNotNone(tag)
            persons = list(db.iter_people())
            self.assertEqual(len(persons), 4 + 4)
            tagged = {k: sum(1 for o in getattr(db, "iter_" + k)() if tag.get_handle() in o.get_tag_list())
                      for k in ("people", "events", "citations", "sources", "families", "notes")}
            self.assertEqual(tagged["sources"], len(list(db.iter_sources())))
            self.assertEqual(tagged["citations"], len(list(db.iter_citations())))
            self.assertEqual(tagged["notes"], len(list(db.iter_notes())))
            self.assertEqual(len(list(db.iter_families())), 1 + 3)      # three created: the child's, the father's and the spouse's
            self.assertEqual(tagged["families"], 1 + 3)                 # plus the existing one, tagged because its marriage was added
            self.assertGreaterEqual(tagged["people"], 4 + 4)       # new people plus edited anchors (I0001..I0004 all touched)
            # Zeldor's death is added, set as the death reference, dated to the day and cited once per source row
            p1 = db.get_person_from_gramps_id("I0001")
            self.assertIsNotNone(p1.get_death_ref())
            death = db.get_event_from_handle(p1.get_death_ref().ref)
            self.assertEqual((death.get_date_object().get_year(), death.get_date_object().get_month(), death.get_date_object().get_day()), (2001, 2, 3))
            self.assertEqual(len(death.get_citation_list()), 1)
            # the marriage sits on the family with a Family role
            fam = db.get_family_from_handle(p1.get_family_handle_list()[0])
            marr = [db.get_event_from_handle(r.ref) for r in fam.get_event_ref_list()]
            self.assertEqual([int(e.get_type()) for e in marr], [EventType.MARRIAGE])
            # a living person's birth keeps the year only
            bd = db.get_event_from_handle(db.get_person_from_gramps_id("I0002").get_birth_ref().ref).get_date_object()
            self.assertEqual((bd.get_year(), bd.get_month(), bd.get_day()), (1955, 0, 0))
            # correction: date replaced, a note with old and new, a citation
            p4 = db.get_person_from_gramps_id("I0004")
            d4 = db.get_event_from_handle(p4.get_death_ref().ref)
            self.assertEqual((d4.get_date_object().get_year(), d4.get_date_object().get_month(), d4.get_date_object().get_day()), (1971, 5, 6))
            self.assertEqual(len(d4.get_note_list()), 1)
            note = db.get_note_from_handle(d4.get_note_list()[0]).get()
            self.assertIn("1970", note)
            self.assertIn("1971", note)
            self.assertEqual(len(d4.get_citation_list()), 1)
            # one grouped new person with one death event and two citations
            wumbo = [p for p in persons if p.get_primary_name().get_first_name().lower() == "wumbo"]
            self.assertEqual(len(wumbo), 1)
            self.assertEqual(len(wumbo[0].get_event_ref_list()), 1)
            self.assertEqual(len(db.get_event_from_handle(wumbo[0].get_event_ref_list()[0].ref).get_citation_list()), 2)
            # alias, text date, new relatives wired up
            self.assertEqual([n.get_surname() for n in db.get_person_from_gramps_id("I0002").get_alternate_names()], ["Zephyrine"])
            p3 = db.get_person_from_gramps_id("I0003")
            kids = [db.get_family_from_handle(h) for h in p3.get_family_handle_list()]
            self.assertEqual(len(kids), 1)
            self.assertEqual(kids[0].get_father_handle(), p3.get_handle())
            self.assertEqual(len(kids[0].get_child_ref_list()), 1)
            res = [e for e in db.iter_events() if int(e.get_type()) == EventType.RESIDENCE]
            self.assertTrue(res[0].get_date_object().get_modifier() == Date.MOD_TEXTONLY)
            self.assertEqual(len(p4.get_parent_family_handle_list()), 1)
            self.assertEqual(len(p4.get_family_handle_list()), 1)
            before = {k: len(list(getattr(db, "iter_" + k)())) for k in ("people", "events", "citations", "sources", "families", "notes", "tags")}
            db.close()
            self.assertFalse(os.path.exists(os.path.join(self.tree, "lock")))
            code, again = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            c = self.counts(again)
            for label in ("persons", "events", "citations", "sources", "families", "tags", "notes", "alternate names"):
                self.assertEqual(c["created " + label], 0, label)
            self.assertEqual(c["edited events"], 0)
            self.assertEqual(c["rows applied"], 0)
            self.assertGreater(c["rows already applied"], 0)
            db2 = make_database("sqlite")
            db2.load(self.tree, mode="r")
            self.addCleanup(lambda: db2.is_open() and db2.close())
            after = {k: len(list(getattr(db2, "iter_" + k)())) for k in before}
            self.assertEqual(before, after)

        def test_locked_tree_is_refused_by_the_gramps_lock_file(self):
            db = make_database("sqlite")
            db.load(self.tree)                      # a writable open writes the lock file, as the Gramps window does
            try:
                code, text = self.run_cli()
                self.assertEqual(code, 75)
            finally:
                db.close()
            self.assertEqual(self.run_cli()[0], 0)

        def test_tree_by_manager_name(self):
            """--tree finds the tree in the Family Trees manager of the throwaway GRAMPSHOME (the shim's, never the real one)."""
            from gramps.cli.clidbman import CLIDbManager
            from gramps.gen.dbstate import DbState
            home = os.environ.get("GRAMPSHOME", "")
            self.assertTrue(home and "hfy" in home and os.path.realpath(home).startswith(os.path.realpath(tempfile.gettempdir())), "not a throwaway GRAMPSHOME")
            path, _name = CLIDbManager(DbState()).create_new_db_cli("Invented Test Tree", dbid="sqlite")
            self.addCleanup(shutil.rmtree, path, True)
            buf = []
            code = ia.run(["--tree", "Invented Test Tree", "--plan", self.plan], out=buf.append)
            self.assertEqual(code, 0, buf[-1:])
            self.assertEqual(ia.run(["--tree", "No Such Invented Tree", "--plan", self.plan], out=buf.append), 64)

        def test_apply_needs_a_backup_dir(self):
            before = sha_tree(self.tree)
            code, _ = self.run_cli("--apply")
            self.assertEqual(code, 64)
            self.assertEqual(sha_tree(self.tree), before)


if __name__ == "__main__":
    unittest.main()
