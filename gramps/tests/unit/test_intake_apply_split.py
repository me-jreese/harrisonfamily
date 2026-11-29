"""The intake apply in two parts (HFY-TSK-460): --scope existing creates no Person and no Family and defers the rest, --propose-new
writes the review CSV of every new person, --apply-new creates only the approved ones. Same shape as test_intake_apply_gramps.py: the
outer class runs this file under the bundled Gramps, the inner class builds a THROWAWAY tree in a temp directory from invented people
and never opens a real tree. Every name, source key and page here is invented."""
import csv
import os
import shutil
import stat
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


@unittest.skipIf(HAVE_GRAMPS, "this is the inner run")
class SplitRunUnderBundledGramps(unittest.TestCase):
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
    from gramps.gen.lib import ChildRef, EventType, Family, Person

    sys.path.insert(0, HERE)
    import test_intake_apply_gramps as base  # noqa: E402
    from test_intake_apply_logic import write_plan  # noqa: E402
    ia = base.ia
    M, F = Person.MALE, Person.FEMALE
    TODAY = "2026-11-28"
    NAMES = ["Alder", "Wickerby", "Bessa", "Cobbin", "Dwell", "Fennimore", "Evenstar", "Garrow", "Fyrne", "Gwill", "Ivo", "Lisk", "Jorun", "Nettlefold",
             "Kalm", "Brannock", "Marlowe", "Pennick", "Quenna", "Prowd", "Rolf", "Zibbet", "Orsmond", "Tolly", "Hobb", "form-notes", "stone-roll", "page-x"]

    def make_family(db, trans, father, mother, children=()):
        f = Family()
        for p, setter in ((father, f.set_father_handle), (mother, f.set_mother_handle)):
            if p:
                setter(p.get_handle())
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
        return f

    def build_tree(path):
        db = make_database("sqlite")
        db.load(path)
        try:
            with DbTxn("synthetic tree", db) as trans:
                P = {}

                def mk(gid, given, surname, gender, birth=0, death=0):
                    p = base.person(db, trans, gid, given, surname, gender)
                    if birth:
                        _e, r = base.event(db, trans, p, "Birth", birth)
                        p.set_birth_ref(r)
                    if death:
                        _e, r = base.event(db, trans, p, "Death", death)
                        p.set_death_ref(r)
                    P[gid] = p
                    return p
                a, b, c = mk("I0201", "Alder", "Wickerby", M, 1950), mk("I0202", "Bessa", "Wickerby", F), mk("I0203", "Cobbin", "Wickerby", M, 1980)
                make_family(db, trans, a, b, [c])
                mk("I0204", "Dwell", "Fennimore", M, 1970)
                e = mk("I0205", "Evenstar", "Garrow", M, 1940)
                make_family(db, trans, e, mk("I0206", "Fyrne", "Garrow", F, 1942))
                make_family(db, trans, e, mk("I0207", "Gwill", "Garrow", F, 1950))
                mk("I0208", "Ivo", "Lisk", F, 1972)
                mk("I0209", "Jorun", "Nettlefold", M, 1930)
                mk("I0210", "Jorun", "Nettlefold", M)
                mk("I0211", "Kalm", "Brannock", M, 1900, 1950)
                mk("I0212", "Kalm", "Brannock", M, 1905, 1960)
                for p in P.values():
                    db.commit_person(p, trans)
        finally:
            db.close()

    def row(cls, kind, pid="", **kw):
        d = {"class": cls, "kind": kind, "person_id": pid}
        d.update(kw)
        return d

    SRC = dict(source_key="stone-roll.tsv:page-x", citation_page="page-x")
    ROWS = [
        row("proposal-event", "fact:adds-death-date", "I0201", event_type="Death", date_text="2010", precision="year", **SRC),      # 1: existing person
        row("manual-gramps", "manual:add-alias", "I0202", surname="Marlowe"),                                                       # 2: alias
        row("manual-gramps", "mother_year", "I0203", relation="mother", form_value="1952"),                                          # 3: existing parent
        row("new-relative", "child", "I0203", relation="child", given="Pennick", surname="Wickerby", birth_year="2010"),             # 4: new person and family
        row("new-relative", "spouse", "I0204", relation="spouse", given="Quenna", surname="Prowd"),                                  # 5: new person and family
        row("manual-gramps", "father_name", "I0204", relation="father", given="Rolf", surname="Fennimore", form_value="Rolf Fennimore"),   # 6
        row("manual-gramps", "father_year", "I0204", relation="father", form_value="1940"),                                          # 7: goes with row 6
        row("new-person-gramps", "fact:new-person", "", event_type="Death", date_text="1920", precision="year", given="Zibbet", surname="Orsmond", **SRC),  # 8
        row("new-person-gramps", "fact:new-person", "", event_type="Burial", date_text="2010", precision="year", given="Alder", surname="Wickerby"),       # 9: the one same-name person
        row("new-relative", "child", "I0201", relation="child", given="Tolly", surname="Wickerby"),                                  # 10: new person, existing family
        row("new-relative", "child", "I0205", relation="child", given="Hobb", surname="Garrow"),                                     # 11: unknown other parent
        row("manual-gramps", "spouse", "I0204", relation="spouse", given="Ivo", surname="Lisk", form_value="Ivo Lisk"),              # 12: new family, existing person
        row("manual-gramps", "manual:merge-duplicate-person", "I0209", related_id="I0210"),                                          # 13: merge
        row("new-person-gramps", "fact:new-person", "", event_type="Burial", date_text="1930", precision="year", given="Kalm", surname="Brannock"),   # 14: tie
        row("allowlist-add", "invitee", "I0201", email="nobody@example.org"),                                                        # 15
    ]
    DEFERRED_ROWS = 8     # rows 4, 5, 6, 7, 8, 10, 11, 12

    class Split(unittest.TestCase):
        def setUp(self):
            self.work = tempfile.mkdtemp(prefix="hfy-intake-split-")
            self.addCleanup(shutil.rmtree, self.work, True)
            self.tree = os.path.join(self.work, "tree")
            os.mkdir(self.tree)
            build_tree(self.tree)
            self.plan = os.path.join(self.work, "apply-plan.csv")
            write_plan(self.plan, ROWS)
            self.backup = os.path.join(self.work, "backups")
            self.proposals = os.path.join(self.work, "proposed-new.csv")
            self.review = os.path.join(self.work, "review.csv")

        def run_cli(self, *extra):
            buf = []
            code = ia.run(["--tree-path", self.tree, "--plan", self.plan, "--today", TODAY] + list(extra), out=buf.append)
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

        def snapshot(self):
            d = self.db()
            snap = (sorted(p.get_gramps_id() for p in d.iter_people()), sorted(f.get_handle() for f in d.iter_families()))
            d.close()
            return snap

        def propose(self):
            code, text = self.run_cli("--propose-new", self.proposals)
            self.assertEqual(code, 0, text)
            with open(self.proposals, newline="", encoding="utf-8") as fh:
                return text, list(csv.DictReader(fh))

        def decide(self, rows, decisions):
            """Writes the review file: decisions maps a given name (or 'Family') to a status; everything else stays blank."""
            with open(self.review, "w", newline="", encoding="utf-8") as fh:
                w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
                w.writeheader()
                for r in rows:
                    r = dict(r, status=decisions.get(r["given"] or r["gramps_class"], ""))
                    w.writerow(r)

        # ------------------------------------------------------------ part 1
        def test_scope_existing_creates_no_person_or_family_and_counts_the_deferred(self):
            before = self.snapshot()
            code, text = self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual(c["created persons"], 0)
            self.assertEqual(c["created families"], 0)
            self.assertEqual(c["rows deferred to part 2 (they need a new person or family)"], DEFERRED_ROWS)
            self.assertEqual(c["skipped, same-name tie"], 1)
            self.assertEqual(c["performed person merges"], 1)
            self.assertEqual(c["created alternate names"], 1)
            ids, fams = self.snapshot()
            self.assertEqual(fams, before[1])                                  # no family
            self.assertEqual(set(ids), set(before[0]) - {"I0210"})             # no person added; the approved merge removed one
            d = self.db()
            alder = d.get_person_from_gramps_id("I0201")
            self.assertEqual(d.get_event_from_handle(alder.get_death_ref().ref).get_date_object().get_year(), 2010)
            self.assertEqual(len(alder.get_event_ref_list()), 3)               # birth, the death, and the burial of the new-person row that found him
            bessa = d.get_person_from_gramps_id("I0202")
            self.assertEqual(d.get_event_from_handle(bessa.get_birth_ref().ref).get_date_object().get_year(), 1952)
            self.assertEqual([n.get_surname() for n in bessa.get_alternate_names()], ["Marlowe"])
            # a second run changes nothing
            code, again = self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)
            self.assertEqual(code, 0)
            c2 = self.counts(again)
            self.assertEqual(c2["rows applied"], 0)
            self.assertEqual(c2["rows deferred to part 2 (they need a new person or family)"], DEFERRED_ROWS)

        def test_apply_needs_a_scope_and_a_dry_run_reports_both(self):
            before = base.sha_tree(self.tree)
            code, text = self.run_cli("--apply", "--backup-dir", self.backup)
            self.assertEqual(code, 64)
            self.assertIn("--scope", text)
            code, text = self.run_cli()
            self.assertEqual(code, 0)
            self.assertEqual(base.sha_tree(self.tree), before)
            first, _, second = text.partition("scope: all")
            self.assertIn("scope: existing", first)
            self.assertEqual(self.counts(first)["would create persons"], 0)
            self.assertEqual(self.counts(first)["would create families"], 0)
            self.assertEqual(self.counts(first)["rows deferred to part 2 (they need a new person or family)"], DEFERRED_ROWS)
            s = self.counts(second)
            self.assertEqual((s["would create persons"], s["would create families"], s["rows deferred to part 2 (they need a new person or family)"]), (7, 5, 0))

        # ------------------------------------------------------------ part 2, step 1
        def test_propose_new_writes_the_review_file_and_never_edits_the_tree(self):
            before = base.sha_tree(self.tree)
            text, rows = self.propose()
            self.assertEqual(base.sha_tree(self.tree), before)
            self.assertEqual(stat.S_IMODE(os.stat(self.proposals).st_mode), 0o600)
            c = self.counts(text)
            self.assertEqual((c["proposals written"], c["proposed new people"], c["of which placeholders for an unknown parent"],
                              c["proposed new families between people already in the tree"]), (9, 8, 1, 1))
            self.assertEqual(c["proposed, same-name tie"], 1)
            by = {r["given"] or r["gramps_class"]: r for r in rows}
            self.assertEqual(list(rows[0].keys()), list(ia.REVIEW_COLUMNS))
            self.assertTrue(all(r["status"] == "" for r in rows))
            pen = by["Pennick"]
            self.assertEqual(pen["proposal_key"], ia.make_key("relative", "I0203", "child", "pennick", "wickerby", "2010"))
            self.assertEqual((pen["gramps_class"], pen["gender"], pen["is_placeholder"], pen["events"], pen["family_links"], pen["plan_rows"]),
                             ("Person", "unknown", "no", "Birth:2010:year", "child-of:I0203", "4"))
            self.assertIn("new child of I0203", pen["reason"])
            rolf = by["Rolf"]                                              # the name row and the year row make one person
            self.assertEqual((rolf["events"], rolf["plan_rows"], rolf["family_links"], rolf["gender"]), ("Birth:1940:year", "6;7", "parent-of:I0204", "male"))
            zib = by["Zibbet"]
            self.assertEqual((zib["events"], zib["citations"], zib["reason"]), ("Death:1920:year", "Cemetery headstone photograph:page-x", "no match: the name is not in the tree"))
            self.assertEqual(by["Kalm"]["reason"], "same-name tie")
            ph = [r for r in rows if r["is_placeholder"] == "yes"][0]
            hobb = by["Hobb"]
            self.assertEqual(ph["family_links"], "spouse-of:I0205;parent-of:" + hobb["proposal_key"])
            self.assertEqual(hobb["family_links"], "child-of:I0205;child-of:" + ph["proposal_key"])
            self.assertEqual(ph["plan_rows"], "11")
            fam = by["Family"]
            self.assertEqual((fam["given"], fam["family_links"], fam["plan_rows"]), ("", "father:I0204;mother:I0208", "12"))
            # the keys do not depend on the run or on part 1 having run
            _t, again = self.propose()
            self.assertEqual([r["proposal_key"] for r in again], [r["proposal_key"] for r in rows])
            self.assertEqual(open(self.proposals, newline="", encoding="utf-8").read(), self._text(rows))
            self.assertEqual(self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)[0], 0)
            _t, after = self.propose()
            self.assertEqual(sorted(r["proposal_key"] for r in after), sorted(r["proposal_key"] for r in rows))

        def _text(self, rows):
            import io
            buf = io.StringIO(newline="")
            w = csv.writer(buf)
            w.writerow(ia.REVIEW_COLUMNS)
            for r in rows:
                w.writerow([r[c] for c in ia.REVIEW_COLUMNS])
            return buf.getvalue()

        # ------------------------------------------------------------ part 2, step 2
        def approve_some(self):
            _t, rows = self.propose()
            self.decide(rows, {"Pennick": "approved", "Quenna": "Approved", "Rolf": "rejected", "Tolly": " APPROVED ", "Hobb": "approved",
                               "Kalm": "approved", "Unknown": "rejected", "Family": "rejected"})
            return rows

        def test_apply_new_creates_only_approved_and_skips_links_to_rejected(self):
            self.assertEqual(self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)[0], 0)
            rows = self.approve_some()
            before = base.sha_tree(self.tree)
            code, text = self.run_cli("--apply-new", "--review", self.review)
            self.assertEqual(code, 64)                                         # a backup folder is required
            self.assertEqual(base.sha_tree(self.tree), before)
            code, text = self.run_cli("--apply-new", "--review", self.review, "--backup-dir", self.backup + "-new")
            self.assertEqual(code, 0, text)
            self.assertEqual(len(os.listdir(self.backup + "-new")), 1)
            c = self.counts(text)
            self.assertEqual((c["review rows approved"], c["review rows rejected"], c["review rows left undecided (not applied)"]), (5, 3, 1))   # Zibbet is blank; the placeholder, Rolf and the family are rejected
            self.assertEqual(c["created persons"], 5)                           # Pennick, Quenna, Tolly, Hobb, Kalm
            self.assertEqual(c["created families"], 2)                          # Pennick's and Quenna's; Tolly joins a family that exists
            self.assertEqual(c["links skipped (the proposal is not approved)"], 1)   # Hobb's family: the placeholder is rejected
            self.assertEqual(c["families created with an unknown parent"], 0)
            d = self.db()
            tag = d.get_tag_from_name("hfy-intake")
            made = {p.get_primary_name().get_first_name(): p for p in d.iter_people() if p.get_gramps_id() not in {"I02%02d" % i for i in range(1, 13)}}
            self.assertEqual(sorted(made), ["Hobb", "Kalm", "Pennick", "Quenna", "Tolly"])
            keys = {r["given"]: r["proposal_key"] for r in rows}
            for name, p in made.items():
                self.assertIn(tag.get_handle(), p.get_tag_list())
                self.assertEqual([a.get_value() for a in p.get_attribute_list() if a.get_type().xml_str() == "hfy-intake-key"], [keys[name]])
            self.assertEqual(d.get_event_from_handle(made["Pennick"].get_birth_ref().ref).get_date_object().get_year(), 2010)
            self.assertEqual(len(made["Pennick"].get_parent_family_handle_list()), 1)
            self.assertEqual(len(made["Quenna"].get_family_handle_list()), 1)
            self.assertEqual(len(made["Tolly"].get_parent_family_handle_list()), 1)
            self.assertEqual(len(d.get_person_from_gramps_id("I0201").get_family_handle_list()), 1)    # Tolly went into the existing family
            self.assertEqual(made["Hobb"].get_parent_family_handle_list(), [])                           # the link to the rejected placeholder is skipped
            self.assertEqual(len(made["Kalm"].get_event_ref_list()), 1)       # the approved tie: its Burial
            self.assertFalse([p for p in d.iter_people() if p.get_primary_name().get_first_name() in ("Rolf", "Zibbet", "Unknown")])
            self.assertEqual(d.get_person_from_gramps_id("I0204").get_parent_family_handle_list(), [])    # Rolf, rejected: no family either
            self.assertEqual(len(d.get_person_from_gramps_id("I0208").get_family_handle_list()), 0)       # the rejected family is not made
            n_people, n_fams = len(list(d.iter_people())), len(list(d.iter_families()))
            d.close()
            # idempotent: a second run creates nothing
            code, again = self.run_cli("--apply-new", "--review", self.review, "--backup-dir", self.backup + "-new")
            self.assertEqual(code, 0)
            c2 = self.counts(again)
            for label in ("persons", "events", "citations", "sources", "families", "notes", "alternate names"):
                self.assertEqual(c2["created " + label], 0, label)
            self.assertEqual(c2["approved proposals already in the tree"], 5)
            d = self.db()
            self.assertEqual((len(list(d.iter_people())), len(list(d.iter_families()))), (n_people, n_fams))

        def test_an_approved_placeholder_is_made_only_with_its_approved_child(self):
            self.assertEqual(self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)[0], 0)
            _t, rows = self.propose()
            self.decide(rows, {"Unknown": "approved", "Hobb": "rejected"})
            code, text = self.run_cli("--apply-new", "--review", self.review, "--backup-dir", self.backup + "-new")
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual((c["created persons"], c["created families"], c["skipped, proposal not approved"]), (0, 0, 1))
            self.assertEqual(self.snapshot()[0], sorted("I02%02d" % i for i in range(1, 13) if i != 10))
            # both approved: the placeholder family is made
            self.decide(rows, {"Unknown": "approved", "Hobb": "approved"})
            code, text = self.run_cli("--apply-new", "--review", self.review, "--backup-dir", self.backup + "-new")
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual((c["created persons"], c["created families"], c["families created with an unknown parent"]), (2, 1, 1))
            d = self.db()
            ph = [p for p in d.iter_people() if any(a.get_type().xml_str() == "hfy-placeholder" for a in p.get_attribute_list())]
            self.assertEqual(len(ph), 1)

        def test_an_approved_family_between_existing_people_is_made_and_a_bad_review_file_is_refused(self):
            self.assertEqual(self.run_cli("--apply", "--scope", "existing", "--backup-dir", self.backup)[0], 0)
            _t, rows = self.propose()
            self.decide(rows, {"Family": "approved"})
            code, text = self.run_cli("--apply-new", "--review", self.review, "--backup-dir", self.backup + "-new")
            self.assertEqual(code, 0, text)
            c = self.counts(text)
            self.assertEqual((c["created persons"], c["created families"]), (0, 1))
            d = self.db()
            self.assertEqual(len(d.get_person_from_gramps_id("I0208").get_family_handle_list()), 1)
            with open(self.review, "w") as fh:
                fh.write("name,decision\nx,approved\n")
            code, text = self.run_cli("--apply-new", "--review", self.review, "--backup-dir", self.backup + "-new")
            self.assertEqual(code, 64)
            self.assertIn("review header", text)


if __name__ == "__main__":
    unittest.main()
