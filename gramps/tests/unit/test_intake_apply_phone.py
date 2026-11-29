"""The intake apply and the sync add-on's phone scan (HFY-TSK-461): every free-text value the apply writes passes the add-on's own phone
detector, and --repair-holds rewrites what an earlier run left held. Two layers. The plain-Python tests (fit_text, the key helpers)
run anywhere. The tree tests run under the bundled Gramps (the outer class starts the inner suite through the shim) and build a THROWAWAY
tree in a temp directory from invented people; they never open a real tree. Every name, folder name and page here is invented."""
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

try:
    import gramps.gen.db  # noqa: F401
    HAVE_GRAMPS = True
except ImportError:
    HAVE_GRAMPS = False

_spec = importlib.util.spec_from_file_location("intake_apply_phone", os.path.join(REPO, "gramps", "scripts", "intake_apply.py"))
ia = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ia)

# Invented shapes of what the plan carried: a folder name with a date and a photo number, and file names with digit groups.
HELD_TEXTS = [
    "Hollowmere-album 08132011 203jpg",
    "Hollowmere-album 08132011 203jpg:Hollowmere-album 08132011 203jpg",
    "Oxbow ledger 8132011 12",
    "Larkspur 1913-1920 0003 0004",
    "0001 0002 0003 certificate0001pdf p1",
    "Oxbow 20130519-0001-0002",
    "Mill 05062011 07 jpg",
    "Hill 1234567890",
]
CLEAN_TEXTS = ["page-x", "Plain page 12", "Family notes", "Note 1901 p 4", "Larkspur_08132011_203jpg", "birth-certificate0001pdf p1", ""]


class FitText(unittest.TestCase):
    def test_the_scanner_holds_the_old_text_and_passes_the_new(self):
        for t in HELD_TEXTS:
            self.assertTrue(ia.phone_held(t), t)
            new = ia.fit_text(t)
            self.assertNotEqual(new, t)
            self.assertFalse(ia.phone_held(new), new)
            self.assertEqual(ia.fit_text(new), new, "idempotent")
            self.assertEqual(ia.fit_text(t), new, "deterministic")

    def test_clean_text_is_unchanged(self):
        for t in CLEAN_TEXTS:
            self.assertFalse(ia.phone_held(t), t)
            self.assertEqual(ia.fit_text(t), t)

    def test_a_valid_date_group_becomes_words_and_the_text_stays_readable(self):
        self.assertEqual(ia.fit_text("Hollowmere-album 08132011 203jpg"), "Hollowmere-album 13 Aug 2011 203jpg")
        self.assertEqual(ia.fit_text("Oxbow ledger 8132011 12"), "Oxbow ledger 13 Aug 2011 12")
        self.assertIn("19 May 2013", ia.fit_text("Oxbow 20130519-0001-0002"))

    def test_an_ambiguous_date_is_not_guessed(self):
        new = ia.fit_text("Mill 05062011 07 jpg")                  # 5 June or 6 May: stays digits, a word separates the groups
        self.assertIn("05062011", new)
        self.assertNotIn("Jun", new)
        self.assertNotIn("May", new)

    def test_the_last_resort_is_a_count_and_a_letter_hash(self):
        new = ia._counted("Hill 1234567890")
        self.assertFalse(ia.phone_held(new))
        self.assertRegex(new, r"^Hill 10-digit ref [a-p]{4}$")
        self.assertEqual(ia._counted("Hill 1234567890"), new)

    def test_a_key_hash_that_opens_with_digits_is_stored_behind_a_letter_and_read_back(self):
        held = [k for k in (ia.make_key("source", "folder-%d" % i) for i in range(3000)) if ia.phone_held(k)]
        self.assertTrue(held, "no held key in the sample")
        for k in held[:5]:
            stored = ia.stored_key(k)
            self.assertFalse(ia.phone_held(stored))
            self.assertEqual(ia.plain_key(stored), k)
        clean = next(k for k in (ia.make_key("source", "folder-%d" % i) for i in range(3000)) if not ia.phone_held(k))
        self.assertEqual(ia.stored_key(clean), clean)
        self.assertEqual(ia.plain_key(clean), clean)


@unittest.skipIf(HAVE_GRAMPS, "this is the inner run")
class PhoneRunUnderBundledGramps(unittest.TestCase):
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
    from gramps.gen.lib import (Attribute, AttributeType, Citation, Event, EventType, Name, Note, NoteType, Person, Source, SrcAttribute,
                                SrcAttributeType, Surname, Tag)

    sys.path.insert(0, HERE)
    import test_intake_apply_gramps as base  # noqa: E402
    from test_intake_apply_logic import write_plan  # noqa: E402
    TODAY = "2026-11-28"
    FOLDER = "Hollowmere-album 08132011 203jpg"
    FILE = "Larkspur 1913-1920 0003 0004"

    def held_source_key():
        """A source key whose stored hash opens with seven or more digits: the scan holds the attribute value."""
        for i in range(5000):
            sk = "Brindle-ledger %d" % i
            if ia.phone_held(ia.make_key("source", sk)):
                return sk
        raise AssertionError("no held key in the sample")

    def row(kind, etype, date, precision, sk, page, pid="I0001"):
        return {"class": "proposal-event", "kind": kind, "person_id": pid, "event_type": etype, "date_text": date, "precision": precision,
                "source_key": sk, "citation_page": page}

    class PhoneScan(unittest.TestCase):
        def setUp(self):
            self.work = tempfile.mkdtemp(prefix="hfy-intake-phone-")
            self.addCleanup(shutil.rmtree, self.work, True)
            self.tree = os.path.join(self.work, "tree")
            os.mkdir(self.tree)
            base.build_tree(self.tree)
            self.plan = os.path.join(self.work, "apply-plan.csv")
            self.backup = os.path.join(self.work, "backups")
            self.hk = held_source_key()

        def run_cli(self, *args, plan=True):
            buf = []
            argv = ["--tree-path", self.tree] + (["--plan", self.plan] if plan else []) + ["--today", TODAY] + list(args)
            code = ia.run(argv, out=buf.append)
            text = "\n".join(buf)
            for s in ("Hollowmere", "Larkspur", "Brindle", "Zeldor", "Quillfeather"):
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

        def held_fields(self, only_tagged=True):
            """How many text fields the add-on's phone scan holds across the tree (the tagged objects, by default)."""
            d = self.db()
            tag = d.get_tag_from_name(ia.DEFAULT_TAG)
            n = total = 0
            for kind, it in (("citation", d.iter_citations), ("source", d.iter_sources), ("event", d.iter_events), ("note", d.iter_notes), ("person", d.iter_people)):
                for obj in it():
                    if only_tagged and (tag is None or tag.get_handle() not in obj.get_tag_list()):
                        continue
                    for value, _setter, _k in ia._text_fields(kind, obj):
                        total += 1
                        n += ia.phone_held(value)
            d.close()
            return n, total

        def counts_of_objects(self):
            d = self.db()
            out = (d.get_number_of_sources(), d.get_number_of_citations(), d.get_number_of_events(), d.get_number_of_notes())
            d.close()
            return out

        # -------------------------------------------------------------- the apply
        def test_every_written_text_passes_the_scan_and_a_rerun_changes_nothing(self):
            write_plan(self.plan, [
                row("fact:adds-death-date", "Death", "2001-02-03", "day", FOLDER, FOLDER),
                row("fact:other-event", "Burial", "2001-02", "month", FILE, FILE + ";" + FOLDER),
                row("fact:other-event", "Residence", "1985", "year", self.hk, "page-x"),
            ])
            code, text = self.run_cli()
            self.assertEqual(code, 0, text)
            self.assertGreaterEqual(self.counts(text)["free-text values rewritten for the phone scan"], 4)
            self.assertEqual(self.held_fields()[0], 0, "a dry run writes nothing")
            code, text = self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertGreater(c["free-text values rewritten for the phone scan"], 0)
            self.assertEqual(c["rows applied"], 3)
            held, total = self.held_fields()
            self.assertEqual(held, 0)
            self.assertGreater(total, 10)
            d = self.db()
            pages = sorted(c.get_page() for c in d.iter_citations())
            self.assertIn("Hollowmere-album 13 Aug 2011 203jpg", pages)
            self.assertTrue(all(not ia.phone_held(p) for p in pages))
            d.close()
            before = self.counts_of_objects()
            code, again = self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)
            self.assertEqual(code, 0, again)
            c2 = self.counts(again)
            self.assertEqual((c2["rows applied"], c2["rows already applied"]), (0, 3))
            self.assertEqual((c2["created sources"], c2["created citations"], c2["created events"]), (0, 0, 0))
            self.assertEqual(self.counts_of_objects(), before)
            self.assertEqual(self.held_fields()[0], 0)

        # -------------------------------------------------------------- the repair
        def make_old_run(self):
            """The tree an earlier run left: tagged objects whose text the scan holds, written without the helper."""
            d = make_database("sqlite")
            d.load(self.tree)
            try:
                with DbTxn("an earlier run", d) as trans:
                    tag = Tag()
                    tag.set_name(ia.DEFAULT_TAG)
                    d.add_tag(tag, trans)
                    th = tag.get_handle()
                    src = Source()
                    src.set_title("Family notes")
                    src.set_abbreviation(FOLDER)
                    a = SrcAttribute()
                    a.set_type(SrcAttributeType((SrcAttributeType.CUSTOM, ia.KEY_ATTR)))
                    a.set_value(ia.make_key("source", self.hk))                  # the raw hash, which the scan holds
                    src.add_attribute(a)
                    src.add_tag(th)
                    d.add_source(src, trans)
                    cit = Citation()
                    cit.set_reference_handle(src.get_handle())
                    cit.set_page(FOLDER)
                    cit.add_tag(th)
                    d.add_citation(cit, trans)
                    ev = Event()
                    ev.set_type(EventType(EventType.RESIDENCE))
                    ev.set_description(FILE)
                    ea = Attribute()
                    ea.set_type(AttributeType((AttributeType.CUSTOM, ia.KEY_ATTR)))
                    ea.set_value(next(k for k in (ia.make_key("event", i) for i in range(3000)) if ia.phone_held(k)))
                    ev.add_attribute(ea)
                    ev.add_citation(cit.get_handle())
                    ev.add_tag(th)
                    d.add_event(ev, trans)
                    note = Note()
                    note.set("HFY intake: seen in " + FOLDER)
                    note.set_type(NoteType(NoteType.EVENT))
                    note.add_tag(th)
                    d.add_note(note, trans)
                    p = d.get_person_from_gramps_id("I0002")
                    alt = Name()
                    alt.set_first_name("Marimba")
                    sn = Surname()
                    sn.set_surname("Larkspur 1913-1920 0003 0004")
                    alt.add_surname(sn)
                    p.add_alternate_name(alt)
                    pa = Attribute()
                    pa.set_type(AttributeType((AttributeType.CUSTOM, "hfy-note")))
                    pa.set_value(FOLDER)
                    p.add_attribute(pa)
                    p.add_tag(th)
                    d.commit_person(p, trans)
            finally:
                d.close()

        def test_repair_holds_dry_run_apply_and_rerun(self):
            self.make_old_run()
            held, _total = self.held_fields()
            self.assertEqual(held, 8)
            before = base.sha_tree(self.tree)
            code, text = self.run_cli("--repair-holds", plan=False)
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual((c["objects repaired"], c["fields rewritten"], c["still held after repair"]), (5, 8, 0))
            self.assertEqual(base.sha_tree(self.tree), before, "a dry run does not touch the tree")
            code, text = self.run_cli("--repair-holds", "--apply", plan=False)
            self.assertEqual(code, 64)
            self.assertIn("--backup-dir", text)
            self.assertEqual(base.sha_tree(self.tree), before)
            code, text = self.run_cli("--repair-holds", "--apply", "--backup-dir", self.backup, plan=False)
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual((c["objects repaired"], c["fields rewritten"], c["still held after repair"]), (5, 8, 0))
            self.assertEqual(self.held_fields()[0], 0)
            self.assertTrue(os.path.isdir(self.backup) and os.listdir(self.backup))
            after = base.sha_tree(self.tree)
            code, text = self.run_cli("--repair-holds", "--apply", "--backup-dir", self.backup + "-2", plan=False)
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual((c["objects repaired"], c["fields rewritten"], c["still held after repair"]), (0, 0, 0))
            self.assertEqual(base.sha_tree(self.tree), after, "a second repair changes nothing")

        def test_a_repaired_key_is_still_recognized_by_the_apply(self):
            self.make_old_run()
            self.run_cli("--repair-holds", "--apply", "--backup-dir", self.backup, plan=False)
            write_plan(self.plan, [row("fact:other-event", "Residence", "1985", "year", self.hk, "page-x")])
            d = self.db()
            sources = d.get_number_of_sources()
            d.close()
            code, text = self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup + "-3")
            self.assertEqual(code, 0, text)
            self.assertEqual(self.counts(text)["created sources"], 0, "the repaired source is found by its original key")
            d = self.db()
            self.assertEqual(d.get_number_of_sources(), sources)
            d.close()
            self.assertEqual(self.held_fields()[0], 0)

        def test_repair_refuses_a_locked_tree_and_a_plan(self):
            with open(os.path.join(self.tree, "lock"), "w") as fh:
                fh.write("x")
            code, text = self.run_cli("--repair-holds", "--apply", "--backup-dir", self.backup, plan=False)
            self.assertEqual(code, 75)
            os.remove(os.path.join(self.tree, "lock"))
            write_plan(self.plan, [])
            code, text = self.run_cli("--repair-holds")
            self.assertEqual(code, 64)
            self.assertFalse(os.path.exists(self.backup))


if __name__ == "__main__":
    unittest.main()
