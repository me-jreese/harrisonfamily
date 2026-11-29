"""The intake apply script's plain-Python parts (HFY-TSK-455): dates, names, keys, the plan reader and the refusals that come before
Gramps is touched. Standard library only; no Gramps. Every name, place and id here is invented."""
import csv
import datetime
import importlib.util
import io
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "..", "scripts", "intake_apply.py")
spec = importlib.util.spec_from_file_location("intake_apply", SCRIPT)
ia = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ia)


def write_plan(path, rows, header=None):
    header = header or ["plan_row", "review_row", "class", "kind", "person_id", "relation", "event_type", "date_text", "precision", "source_key",
                        "citation_page", "given", "surname", "birth_year", "email", "existing_value", "reason", "flags", "state", "related_id", "form_value"]
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        for r in rows:
            w.writerow([r.get(h, "") for h in header])


class Dates(unittest.TestCase):
    def k(self, text, precision=""):
        return ia.parse_date(text, precision).key()

    def test_iso_and_partial(self):
        self.assertEqual(self.k("1901"), (1901, 0, 0, "none", "none", ""))
        self.assertEqual(self.k("1901-02"), (1901, 2, 0, "none", "none", ""))
        self.assertEqual(self.k("1901-02-03"), (1901, 2, 3, "none", "none", ""))

    def test_words_and_numeric(self):
        self.assertEqual(self.k("March 3, 1901"), (1901, 3, 3, "none", "none", ""))
        self.assertEqual(self.k("3 Mar 1901"), (1901, 3, 3, "none", "none", ""))
        self.assertEqual(self.k("Sept 1901"), (1901, 9, 0, "none", "none", ""))
        self.assertEqual(self.k("2/14/1901"), (1901, 2, 14, "none", "none", ""))
        self.assertEqual(self.k("14/2/1901"), (1901, 2, 14, "none", "none", ""))
        self.assertEqual(self.k("2/1901"), (1901, 2, 0, "none", "none", ""))

    def test_modifiers_and_precision(self):
        self.assertEqual(self.k("about 1901"), (1901, 0, 0, "about", "none", ""))
        self.assertEqual(self.k("abt. 1901"), (1901, 0, 0, "about", "none", ""))
        self.assertEqual(self.k("before 1901-05"), (1901, 5, 0, "before", "none", ""))
        self.assertEqual(self.k("est 1901"), (1901, 0, 0, "none", "estimated", ""))
        self.assertEqual(self.k("1901", "about"), (1901, 0, 0, "about", "none", ""))
        self.assertEqual(self.k("1901", "before"), (1901, 0, 0, "before", "none", ""))
        self.assertEqual(self.k("1901-02-03", "year"), (1901, 0, 0, "none", "none", ""))
        self.assertEqual(self.k("1901-02-03", "month"), (1901, 2, 0, "none", "none", ""))

    def test_unparseable_is_text_only(self):
        for t in ("between 1900 and 1905", "1900-1905", "1900/1901", "spring of the old year", "1901-13-40", "2/30/1901", ""):
            self.assertTrue(ia.parse_date(t).text_only, t)


class Helpers(unittest.TestCase):
    def test_norm_name(self):
        self.assertEqual(ia.norm_name("  Zed ", "O'Quill-Feather"), "zed o quill feather")

    def test_key_is_stable_and_row_number_free(self):
        self.assertEqual(ia.make_key("a", "B", 1), ia.make_key("a", " b ", "1"))
        self.assertNotEqual(ia.make_key("a", "b"), ia.make_key("a", "c"))

    def test_source_title(self):
        self.assertEqual(ia.source_title("headstone-photos.tsv:r5"), "Cemetery headstone photograph")
        self.assertEqual(ia.source_title("death-index.tsv:r5"), "Death certificate index")
        self.assertEqual(ia.source_title("aunt-letters.tsv:r5"), "Family notes")
        self.assertEqual(ia.source_title("form"), "Family form submission")

    def test_read_plan_rejects_a_foreign_csv(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.csv")
            write_plan(p, [{"a": "1"}], header=["a", "b"])
            with self.assertRaises(ValueError):
                ia.read_plan(p)


class Refusals(unittest.TestCase):
    def run_cli(self, argv):
        buf = []
        code = ia.run(argv, out=buf.append)
        return code, "\n".join(buf)

    def test_apply_without_backup_dir_is_refused_before_anything_opens(self):
        with tempfile.TemporaryDirectory() as d:
            plan = os.path.join(d, "plan.csv")
            write_plan(plan, [])
            code, out = self.run_cli(["--tree-path", d, "--plan", plan, "--apply", "--scope", "all"])
            self.assertEqual(code, 64)
            self.assertIn("--backup-dir", out)

    def test_apply_without_a_scope_is_refused(self):
        """Nothing is applied by accident: --apply names its scope, even with a backup folder."""
        with tempfile.TemporaryDirectory() as d:
            plan = os.path.join(d, "plan.csv")
            write_plan(plan, [])
            code, out = self.run_cli(["--tree-path", d, "--plan", plan, "--apply", "--backup-dir", os.path.join(d, "bk")])
            self.assertEqual(code, 64)
            self.assertIn("--scope", out)
            self.assertFalse(os.path.exists(os.path.join(d, "bk")))

    def test_part_two_flag_combinations_and_repository_paths_are_refused(self):
        with tempfile.TemporaryDirectory() as d:
            plan = os.path.join(d, "plan.csv")
            write_plan(plan, [])
            base = ["--tree-path", d, "--plan", plan]
            inside = os.path.join(os.path.dirname(SCRIPT), "..", "..", "must-not-exist.csv")
            for extra in (["--apply-new", "--backup-dir", d],                                  # no --review
                          ["--apply-new", "--review", os.path.join(d, "r.csv")],               # no --backup-dir
                          ["--apply-new", "--review", os.path.join(d, "r.csv"), "--backup-dir", d, "--scope", "all"],
                          ["--review", os.path.join(d, "r.csv")],                              # --review alone
                          ["--propose-new", os.path.join(d, "p.csv"), "--apply", "--scope", "all", "--backup-dir", d],
                          ["--propose-new", inside], ["--apply-new", "--review", inside, "--backup-dir", d]):
                code, out = self.run_cli(base + extra)
                self.assertEqual(code, 64, extra)
                self.assertFalse(os.path.exists(inside))

    def test_review_file_must_have_its_columns(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "r.csv")
            with open(p, "w") as fh:
                fh.write("proposal_key,status\nk1,approved\n")
            with self.assertRaises(ValueError):
                ia.read_review(p)
            with open(p, "w") as fh:
                fh.write("proposal_key,status,plan_rows\nk1,Approved,3;4\nk2,rejected,5\nk3,,6\nk4,approved,7\nk4,rejected,7\nk5,APPROVED ,8\n")
            approved, rows, counts = ia.read_review(p)
            self.assertEqual(approved, {"k1", "k5"})
            self.assertEqual(rows, {"3", "4", "8"})
            self.assertEqual(counts, {"approved": 2, "rejected": 2, "undecided": 1})

    def test_locked_tree_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            tree = os.path.join(d, "tree")
            os.mkdir(tree)
            with open(os.path.join(tree, "lock"), "w") as fh:
                fh.write("locked by someone")
            plan = os.path.join(d, "plan.csv")
            write_plan(plan, [])
            for extra in ([], ["--apply", "--scope", "existing", "--backup-dir", os.path.join(d, "bk")]):
                code, out = self.run_cli(["--tree-path", tree, "--plan", plan] + extra)
                self.assertEqual(code, 75)
                self.assertIn("open in Gramps", out)
            self.assertFalse(os.path.exists(os.path.join(d, "bk")))
            self.assertNotIn("someone", out)

    def test_bad_plan_and_bad_args(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(self.run_cli(["--tree-path", d, "--plan", os.path.join(d, "missing.csv")])[0], 64)
            self.assertEqual(self.run_cli(["--plan", "x.csv"])[0], 64)

    def test_report_path_inside_the_repository_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            plan = os.path.join(d, "plan.csv")
            write_plan(plan, [])
            inside = os.path.join(os.path.dirname(SCRIPT), "..", "..", "report-must-not-exist.csv")
            code, out = self.run_cli(["--tree-path", d, "--plan", plan, "--report", inside])
            self.assertEqual(code, 64)
            self.assertIn("inside the repository", out)
            self.assertFalse(os.path.exists(inside))
            self.assertTrue(ia.inside_repository(os.path.join(os.path.dirname(SCRIPT), "x.csv")))
            self.assertFalse(ia.inside_repository(os.path.join(d, "x.csv")))

    def test_event_type_names_and_same_name_rules_are_plain_data(self):
        self.assertEqual(ia.EVENT_TYPES["christening"], "Christening")
        self.assertEqual(sorted(ia.CUSTOM_EVENT_TYPES), ["Funeral", "Obituary", "Other"])
        self.assertEqual(ia.make_key("merge", "I1", "I2"), ia.make_key("merge", "i1", "I2"))


if __name__ == "__main__":
    unittest.main()
