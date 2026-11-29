"""hfy-sync-render (HFY-TSK-176): the render pass over an in-memory table and buckets.

Covers modes, the diff write, deletes, the mass-delete guard, key ownership, the cursor and the outbox, the push-session guard,
first-live verification and idempotent retries. Standard library only (no boto3). The synthetic tree is the only data.
Run: python3 -m unittest discover gramps/tests/unit
"""

import copy
import hashlib
import json
import unittest

import render_lambda_support as sup
import render_support as rs
from hfy_render import engine, errors


def head_obj(rig, cls, handle):
    return json.loads(rig.table.items[(f"REC#{cls}#{handle}", "HEAD")]["obj_json"])


def handle_of(gramps_id, cls=None):
    for o in rs.p_fixture():
        if o.get("gramps_id") == gramps_id and (cls is None or o["_class"] == cls):
            return o["handle"]
    raise KeyError(gramps_id)


def edit(rig, cls, handle, fn, **kw):
    obj = head_obj(rig, cls, handle)
    fn(obj)
    return rig.store.put(obj, **kw)


def set_note_text(text):
    def apply(obj):
        obj["text"]["string"] = text
        obj["text"]["tags"] = []
    return apply


class Modes(unittest.TestCase):
    def test_off_does_nothing_and_reads_nothing(self):
        rig = sup.Rig("off")
        out = rig.run()
        self.assertEqual(out, {"status": "noop", "mode": "off"})
        self.assertEqual((rig.sync.gets, rig.sync.puts, rig.site.puts, rig.table.reads_log_calls), ([], [], [], 0))
        self.assertEqual(rig.state(), {})

    def test_an_unknown_mode_is_refused(self):
        with self.assertRaises(errors.RenderFailed):
            sup.Rig("sideways").engine()

    def test_live_reproduces_the_golden_site(self):
        rig = sup.Rig("live")
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        files = rig.site_files()
        self.assertEqual(files, rs.rendered(), "the live site is byte-identical to render_site on P(fixture)")
        self.assertGreater(len(files), 100)
        # ...and the legacy ETL's golden differs only where expected-deltas.json says so.
        places = rs.by_gramps_id("Place")
        excluded = {places[gid]["handle"] for gid in rs.committed_deltas()["excluded_places"]}
        result = rs.deltas.compare(rs.legacy_golden(), files, excluded)
        self.assertEqual(result["unexplained"], [])
        self.assertEqual(result["only_in_render"], [])
        state = rig.state()
        self.assertEqual((state["rendered_seq"], state["mode"]), (rig.table.head_seq(), "live"))
        self.assertNotIn("last_error", state)
        self.assertEqual(rig.manifest("live"), {k: hashlib.sha256(v).hexdigest() for k, v in files.items()})

    def test_shadow_writes_the_shadow_prefix_only_and_no_outbox(self):
        rig = sup.Rig("shadow")
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        self.assertEqual(rig.site.puts, [])
        self.assertEqual({k[len("render-shadow/"):] for k in rig.sync_store if k.startswith("render-shadow/")}, set(rs.rendered()))
        self.assertIn("render/manifest-shadow.json", rig.sync_store)
        self.assertNotIn("render/manifest-live.json", rig.sync_store)
        self.assertEqual(rig.table.outbox(), {})
        self.assertEqual(rig.state()["mode"], "shadow")
        self.assertIn("render/reports/%d.json" % rig.table.head_seq(), rig.sync_store)

    def test_a_pass_with_nothing_new_writes_nothing(self):
        rig = sup.Rig("live")
        rig.run()
        puts = len(rig.site.puts)
        again = rig.run({"source": "schedule"})
        self.assertEqual(again["reason"], "current")
        self.assertEqual(len(rig.site.puts), puts)
        stream = rig.run({"Records": [{"eventSource": "aws:dynamodb"}]})
        self.assertEqual(stream["reason"], "current")

    def test_an_empty_store_renders_nothing(self):
        rig = sup.Rig("live", store=sup.FakeStore())
        self.assertEqual(rig.run()["reason"], "empty_store")

    def test_flags_count_only_when_exactly_true(self):
        self.assertFalse(engine.parse_event({"allow_mass_delete": "yes"}).allow_mass_delete)
        self.assertTrue(engine.parse_event({"allow_mass_delete": True}).allow_mass_delete)
        self.assertEqual(engine.parse_event({"Records": [{"eventSource": "aws:dynamodb"}]}).source, "stream")
        self.assertEqual(engine.parse_event({"source": "schedule"}).source, "schedule")


class DiffWrite(unittest.TestCase):
    def test_only_keys_whose_sha256_changed_are_written(self):
        rig = sup.Rig("live")
        rig.run()
        before = rig.site_files()
        edit(rig, "Note", handle_of("N0001"), set_note_text("A changed fixture sentence."))
        rig.site.puts.clear()
        out = rig.run()
        after = rig.site_files()
        changed = {k for k in after if before.get(k) != after[k]}
        self.assertTrue(changed)
        self.assertEqual(set(rig.site.puts), changed)
        self.assertEqual(len(rig.site.puts), len(changed), "no key is written twice")
        self.assertEqual(out["written"], len(changed))
        self.assertEqual(out["unchanged"], len(after) - len(changed))
        self.assertEqual(rig.site.deletes, [])

    def test_a_removed_person_deletes_only_what_left_the_desired_set(self):
        rig = sup.Rig("live")
        rig.run()
        before = rig.site_files()
        # Foreign keys: legacy files the renderer never wrote, under the data prefixes. They must survive.
        rig.site.objects["person/Z0001.json"] = b"{}"
        rig.site.objects["note/legacy-note.json"] = b"{}"
        rig.store.remove("Person", handle_of("I0026"))
        out = rig.run()
        after = rig.site_files()
        gone = {k for k in before if k not in sup.fresh_render(rig)}
        self.assertIn("person/I0026.json", gone)
        self.assertEqual(set(rig.site.deletes), gone)
        self.assertEqual(out["deleted"], len(gone))
        self.assertIn("person/Z0001.json", after)
        self.assertIn("note/legacy-note.json", after)

    def test_the_first_live_pass_reports_foreign_keys_and_deletes_none(self):
        rig = sup.Rig("live")
        rig.site.objects["person/Z0001.json"] = b"{}"
        rig.site.objects["family/legacyfam.json"] = b"{}"
        out = rig.run()
        self.assertEqual(out["foreign"], 2)
        self.assertEqual(rig.site.deletes, [])
        report = json.loads(rig.sync_store["render/reports/%d.json" % rig.table.head_seq()])
        self.assertEqual(report["foreign"], ["family/legacyfam.json", "person/Z0001.json"])
        self.assertEqual(rig.state()["foreign_keys"], 2)

    def test_prune_foreign_deletes_reviewed_foreign_keys_only(self):
        rig = sup.Rig("live")
        rig.site.objects["person/Z0001.json"] = b"{}"
        for protected in ("person/index.html", "person/graph.json", "media/aaaabbbbccccddddeeee.jpg", "media/faces/I0001-abcd1234.webp", "media/tree_I0001.svg"):
            rig.site.objects[protected] = b"x"
        rig.run()
        out = rig.run({"prune_foreign": True})
        self.assertEqual(rig.site.deletes, ["person/Z0001.json"])
        self.assertEqual(out["pruned"], 1)
        for protected in ("person/index.html", "person/graph.json", "media/aaaabbbbccccddddeeee.jpg", "media/faces/I0001-abcd1234.webp", "media/tree_I0001.svg"):
            self.assertIn(protected, rig.site.objects)

    def test_a_prefix_the_role_cannot_list_is_reported_not_fatal(self):
        rig = sup.Rig("live")
        rig.site.deny_list_prefixes = {"media"}
        rig.run()
        report = json.loads(rig.sync_store["render/reports/%d.json" % rig.table.head_seq()])
        self.assertEqual(report["foreign_unlisted_prefixes"], ["media"])

    def test_threaded_writes_give_the_same_site(self):
        rig = sup.Rig("live", workers=4)
        rig.run()
        self.assertEqual(rig.site_files(), rs.rendered())
        self.assertEqual(len(rig.site.puts), len(set(rig.site.puts)))


class KeyOwnership(unittest.TestCase):
    PROTECTED = ["person/index.html", "person/graph.json", "person/search-store.json", "media/aaaabbbbccccddddeeee.jpg",
                 "media/faces/I0001-abcd1234.webp", "media/tree_I0001.svg", "media/.staging/x/y", "uploads/posts/a/photo.jpg", "person/", "person/a/b.json"]

    def test_the_ownership_rule(self):
        from hfy_render.keys import is_owned_key

        for key in self.PROTECTED:
            self.assertFalse(is_owned_key(key), key)
        for key in ("person/I0001.json", "person/index.json", "person/search-index.json", "family/abc123.json", "event/e.json",
                    "note/n.json", "place/index.json", "place/p.json", "media/index.json", "media/abc.json"):
            self.assertTrue(is_owned_key(key), key)

    def test_a_tampered_manifest_never_gets_a_protected_key_deleted(self):
        rig = sup.Rig("live")
        rig.run()
        for key in self.PROTECTED:
            rig.site.objects[key] = b"keep"
        manifest = rig.manifest("live")
        manifest.update({k: "0" * 64 for k in self.PROTECTED})
        rig.sync_store["render/manifest-live.json"] = json.dumps({"version": 1, "mode": "live", "seq": 1, "keys": manifest}).encode()
        edit(rig, "Note", handle_of("N0001"), set_note_text("Another changed sentence."))
        rig.run()
        self.assertEqual(rig.site.deletes, [])
        for key in self.PROTECTED:
            self.assertEqual(rig.site.objects[key], b"keep")
        self.assertFalse(set(self.PROTECTED) & set(rig.manifest("live")), "the tampered keys are dropped from the manifest, not adopted")

    def test_the_writer_refuses_a_protected_key(self):
        rig = sup.Rig("live")
        eng = rig.engine()
        for key in self.PROTECTED:
            with self.assertRaises(errors.ProtectedKey):
                eng._write_one(rig.site, key, b"x", "0" * 64, False)
            with self.assertRaises(errors.ProtectedKey):
                eng._delete_one(rig.site, key)
        self.assertEqual((rig.site.puts, rig.site.deletes), ([], []))

    def test_the_site_run_never_touches_the_protected_keys(self):
        rig = sup.Rig("live")
        for key in self.PROTECTED:
            rig.site.objects[key] = b"keep"
        rig.run()
        rig.store.remove("Person", handle_of("I0026"))
        rig.run()
        self.assertFalse(set(rig.site.puts) & set(self.PROTECTED))
        self.assertFalse(set(rig.site.deletes) & set(self.PROTECTED))
        for key in self.PROTECTED:
            self.assertEqual(rig.site.objects[key], b"keep")


class MassDeleteGuard(unittest.TestCase):
    def persons_to_delete(self, n):
        ids = ["I0016", "I0017", "I0018", "I0019", "I0020", "I0021", "I0022", "I0025", "I0004", "I0005", "I0006", "I0007", "I0026"]
        return ids[:n]

    def test_more_than_the_threshold_refuses_every_delete_and_holds_the_cursor(self):
        rig = sup.Rig("live")
        rig.run()
        seq_before = rig.state()["rendered_seq"]
        manifest_size = len(rig.manifest("live"))
        for gid in self.persons_to_delete(13):
            rig.store.remove("Person", handle_of(gid))
        out = rig.run()
        self.assertEqual(out["status"], "blocked")
        self.assertGreater(out["refused_deletes"], max(10, 0.10 * manifest_size))
        self.assertEqual(rig.site.deletes, [])
        self.assertEqual(rig.metrics.count("MassDeleteGuard"), 1)
        state = rig.state()
        self.assertEqual(state["rendered_seq"], seq_before)
        self.assertEqual(state["last_error"], "RenderFailed:guard.mass_delete")
        self.assertEqual(len(rig.table.outbox()), 1, "no outbox item for the blocked range")
        self.assertEqual(len(rig.manifest("live")), manifest_size, "refused keys stay owned")
        # the next scheduled pass retries and alarms again
        again = rig.run()
        self.assertEqual(again["status"], "blocked")
        self.assertEqual(rig.metrics.count("MassDeleteGuard"), 2)

    def test_the_operator_override_deletes_and_advances(self):
        rig = sup.Rig("live")
        rig.run()
        for gid in self.persons_to_delete(13):
            rig.store.remove("Person", handle_of(gid))
        rig.run()
        out = rig.run({"allow_mass_delete": True})
        self.assertEqual(out["status"], "rendered")
        self.assertGreaterEqual(out["deleted"], 13)
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq())
        self.assertNotIn("last_error", rig.state())
        self.assertNotIn("person/I0016.json", rig.site_files())

    def test_the_threshold_is_max_10_and_10_percent_of_the_manifest(self):
        from hfy_render.view import StoreView

        eng = sup.Rig("live").engine()

        def plan(manifest_size, deletes, allow=False):
            base = {f"note/n{i:04d}.json": "a" * 64 for i in range(manifest_size)}
            desired = {k: v for k, v in list(base.items())[deletes:]}
            req = engine.Request(allow_mass_delete=allow)
            return eng._plan(req, StoreView(), {}, desired, {}, base, None, False, False, set())

        for size, limit in ((50, 10), (100, 10), (200, 20), (1000, 100)):
            ok = plan(size, limit)
            self.assertEqual((len(ok.deletes), ok.refused), (limit, []), (size, limit))
            tripped = plan(size, limit + 1)
            self.assertEqual((tripped.deletes, len(tripped.refused)), ([], limit + 1), (size, limit + 1))
            override = plan(size, limit + 1, allow=True)
            self.assertEqual((len(override.deletes), override.refused), (limit + 1, []))

    def test_withdrawn_people_are_exempt_and_rendered_with_no_override(self):
        rig = sup.Rig("live")
        rig.run()
        ids = ["I0016", "I0017", "I0018", "I0019", "I0020", "I0021", "I0022", "I0025", "I0004", "I0005", "I0006", "I0007", "I0008", "I0023", "I0024"]
        for gid in ids:
            rig.store.remove("Person", handle_of(gid), op="withdraw", reason="private", origin="admin")
        out = rig.run()
        self.assertEqual(out["status"], "rendered", "15 withdrawn people are rendered with no override")
        for gid in ids:
            self.assertNotIn(f"person/{gid}.json", rig.site_files())
        self.assertGreaterEqual(out["deleted"], 15)
        self.assertEqual(out["refused_deletes"], 0)
        self.assertGreaterEqual(out["exempt_deletes"], 15)
        self.assertEqual(rig.metrics.count("MassDeleteGuard"), 1, "the exempt deletes still alarm")
        box = rig.table.outbox()[sup.seq_key(rig.table.head_seq())]
        self.assertEqual(set(box["deleted_people"]), set(ids))
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq())

    def test_a_single_withdraw_still_alarms_below_the_threshold(self):
        rig = sup.Rig("live")
        rig.run()
        rig.store.remove("Person", handle_of("I0016"), op="withdraw", reason="private", origin="admin")
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        self.assertGreaterEqual(out["exempt_deletes"], 1)
        self.assertLessEqual(out["exempt_deletes"], 10, "well under the mass-delete threshold")
        self.assertNotIn("person/I0016.json", rig.site_files())
        self.assertEqual(rig.metrics.count("MassDeleteGuard"), 1, "an exempt delete alarms even far below the threshold")
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq(), "and the pass still advances")

    def test_a_pass_without_a_withdraw_raises_no_exempt_delete_alarm(self):
        rig = sup.Rig("live")
        rig.run()
        rig.store.remove("Person", handle_of("I0016"))
        rig.run()
        self.assertEqual(rig.metrics.count("MassDeleteGuard"), 0)

    def test_a_moderation_hide_is_exempt_too(self):
        hidden_notes = [o["handle"] for o in rs.p_fixture() if o["_class"] == "Note" and o["gramps_id"].startswith("N9") and o["gramps_id"] != "N9101"]

        class Overlay:
            hide = set()

            def apply(self, objects, hints=()):
                kept = [o for o in objects if o["handle"] not in self.hide]
                return kept, {f"note/{h}.json" for h in self.hide}

        overlay = Overlay()
        rig = sup.Rig("live", overlay=overlay)
        rig.run()
        self.assertTrue(all(f"note/{h}.json" in rig.site_files() for h in hidden_notes))
        overlay.hide = set(hidden_notes)
        rig.marker = rig.store.marker()
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        self.assertEqual(out["exempt_deletes"], len(hidden_notes))
        self.assertTrue(all(f"note/{h}.json" not in rig.site_files() for h in hidden_notes))
        self.assertEqual(rig.metrics.count("MassDeleteGuard"), 1, "a hide alarms however few")


class Cursor(unittest.TestCase):
    def test_an_abandoned_push_session_is_rendered_through_the_schedule(self):
        rig = sup.Rig("live")
        rig.run()
        edit(rig, "Note", handle_of("N0001"), set_note_text("A pushed sentence."))
        rig.store.open_session("sess1", rig.clock.now)
        rig.clock.advance(5 * 60)
        young = rig.run({"Records": [{"eventSource": "aws:dynamodb"}]})
        self.assertEqual((young["status"], young["reason"]), ("skipped", "push_session_open"))
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq() - 1, "the cursor does not move while the session is open")
        rig.clock.advance(6 * 60)  # 11 minutes old: abandoned
        out = rig.run({"source": "schedule"})
        self.assertEqual(out["status"], "rendered")
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq())

    def test_a_closed_or_expired_session_does_not_hold_the_render(self):
        for state, age in (("complete", 60), ("aborted", 60), ("open", 8 * 86400)):
            rig = sup.Rig("live")
            rig.store.open_session("s", rig.clock.now - __import__("datetime").timedelta(seconds=age), state=state)
            self.assertEqual(rig.run()["status"], "rendered", (state, age))

    def test_an_open_session_with_an_unreadable_opened_at_holds_the_render_and_alarms_until_it_is_aborted(self):
        rig = sup.Rig("live")
        rig.store.open_session("s", rig.clock.now)
        rig.table.items[("SYNC#SESSION#s", "META")]["opened_at"] = "not a time"
        for _ in range(2):
            out = rig.run()
            self.assertEqual((out["status"], out["reason"]), ("skipped", "push_session_open"))
        self.assertEqual(rig.metrics.count("RenderError"), 2)
        self.assertEqual(rig.state()["last_error"], "RenderFailed:session.opened_at_invalid")
        self.assertNotIn("rendered_seq", rig.state())
        self.assertEqual(rig.site_files(), {})
        rig.table.items[("SYNC#SESSION#s", "META")]["state"] = "aborted"  # POST /api/sync/sessions/:id/abort
        self.assertEqual(rig.run()["status"], "rendered")
        self.assertNotIn("last_error", rig.state())

    def test_an_unreadable_opened_at_falls_back_to_the_session_ttl(self):
        import datetime

        rig = sup.Rig("live")
        rig.store.open_session("s", rig.clock.now)
        item = rig.table.items[("SYNC#SESSION#s", "META")]
        item["opened_at"] = None
        item["ttl"] = int((rig.clock.now - datetime.timedelta(hours=1) + datetime.timedelta(seconds=engine.SESSION_TTL_SECONDS)).timestamp())
        self.assertEqual(rig.run()["status"], "rendered", "opened an hour ago by the ttl: abandoned")
        self.assertEqual(rig.metrics.count("RenderError"), 0)

    def test_a_missing_session_item_does_not_hold_the_render(self):
        rig = sup.Rig("live")
        rig.table.items[("SYNC#HEAD", "META")]["open_session"] = "gone"
        self.assertEqual(rig.run()["status"], "rendered")

    def test_a_failed_write_leaves_the_cursor_and_a_retry_finishes_without_repeating(self):
        rig = sup.Rig("live")
        rig.run()
        edit(rig, "Place", handle_of("P0003"), lambda o: o.update(name={**o["name"], "value": "Sample Farm Renamed"}))
        edit(rig, "Note", handle_of("N0001"), set_note_text("A retried sentence."))
        before = rig.site_files()
        rig_desired = sup.fresh_render(rig)
        rig.site.puts.clear()
        rig.site.fail_put_after = 2
        with self.assertRaises(errors.RenderFailed) as ctx:
            rig.run()
        self.assertEqual(str(ctx.exception), "pass.failed")
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq() - 2, "the cursor did not advance")
        self.assertEqual(len(rig.table.outbox()), 1, "no outbox item for the failed range")
        done = list(rig.site.puts)
        self.assertEqual(len(done), 2)
        stale = {k for k, v in rig.manifest("live").items() if v != hashlib.sha256(rig_desired[k]).hexdigest()}
        self.assertTrue(stale, "keys not yet written keep their old hash, so the next pass rewrites them")
        rig.site.fail_put_after = None
        rig.site.puts.clear()
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        self.assertFalse(set(done) & set(rig.site.puts), "the retry writes only what the first attempt did not")
        after = rig.site_files()
        self.assertEqual(set(done) | set(rig.site.puts), {k for k in after if before.get(k) != after[k]})
        self.assertEqual(len(rig.table.outbox()), 2, "exactly one outbox item for the range")
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq())
        self.assertEqual(rig.run()["reason"], "current")
        self.assertEqual(len(rig.table.outbox()), 2)

    def test_a_failed_commit_does_not_notify_and_the_retry_notifies_once(self):
        rig = sup.Rig("live")
        rig.run()
        edit(rig, "Note", handle_of("N0001"), set_note_text("Commit retry."))
        rig.table.fail_commit = True
        with self.assertRaises(errors.RenderFailed):
            rig.run()
        self.assertEqual(len(rig.table.outbox()), 1)
        rig.table.fail_commit = False
        rig.site.puts.clear()
        rig.run()
        self.assertEqual(rig.site.puts, [], "the files were already written; the retry only advances")
        self.assertEqual(len(rig.table.outbox()), 2)

    def test_a_concurrent_cursor_move_is_a_state_conflict(self):
        rig = sup.Rig("live")
        rig.run()
        edit(rig, "Note", handle_of("N0001"), set_note_text("Raced."))
        table = rig.table
        original = table.commit_pass

        def raced(expect, fields, remove, outbox):
            table.items[("SYNC#RENDER", "STATE")]["rendered_seq"] = 999  # another writer got there first
            return original(expect, fields, remove, outbox)

        table.commit_pass = raced
        with self.assertRaises(errors.RenderFailed) as ctx:
            rig.run()
        self.assertEqual(ctx.exception.rule, errors.RULE_STATE_CONFLICT)

    def test_a_time_budget_stops_the_writes_and_the_next_pass_resumes(self):
        calls = {"n": 0}

        def remaining():
            calls["n"] += 1
            return 5_000 if calls["n"] > 6 else 10 ** 9

        rig = sup.Rig("live", remaining_ms=remaining)
        with self.assertRaises(errors.RenderFailed) as ctx:
            rig.run()
        self.assertEqual(ctx.exception.rule, errors.RULE_TIMEOUT)
        written = len(rig.site.puts)
        self.assertTrue(0 < written < len(rs.rendered()))
        self.assertNotIn("rendered_seq", rig.state())
        self.assertIn("first_live_attempt", rig.state())
        first = set(rig.site.puts)
        rig.remaining_ms = None
        rig.site.puts.clear()
        rig.site.heads.clear()
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        self.assertFalse(first & set(rig.site.puts), "the first live pass resumes from its own manifest instead of starting over")
        self.assertEqual(first | set(rig.site.puts), set(rs.rendered()))
        self.assertEqual(sorted(rig.site.heads), sorted(rig.site.puts), "the resumed keys are verified too")
        self.assertEqual(rig.site_files(), rs.rendered())
        self.assertNotIn("first_live_attempt", rig.state())
        self.assertEqual(rig.state()["mode"], "live")

    def test_a_stale_first_live_attempt_in_the_manifest_is_never_trusted(self):
        rig = sup.Rig("live")
        rig.run()
        # live -> shadow -> live: the manifest of the earlier live period must not be mistaken for a resumable attempt
        rig.run(mode="shadow")
        rig.site.puts.clear()
        rig.run(mode="live")
        self.assertEqual(len(rig.site.puts), len(rs.rendered()))


class FirstLivePass(unittest.TestCase):
    def test_it_ignores_every_manifest_writes_every_key_and_verifies_each(self):
        import hashlib

        rig = sup.Rig("live")
        desired = {k: hashlib.sha256(v).hexdigest() for k, v in rs.rendered().items()}
        # a manifest that claims everything is already live (as the shadow pass or an old live period might have left it)
        for mode in ("live", "shadow"):
            rig.sync_store["render/manifest-%s.json" % mode] = json.dumps({"version": 1, "mode": mode, "seq": 1, "keys": desired}).encode()
        rig.run()
        self.assertEqual(sorted(rig.site.puts), sorted(desired))
        self.assertEqual(sorted(rig.site.heads), sorted(desired), "each written key is verified with a checksum HeadObject")
        # the second pass trusts the manifest again
        edit(rig, "Note", handle_of("N0001"), set_note_text("After the first pass."))
        rig.site.puts.clear()
        rig.site.heads.clear()
        rig.run()
        self.assertLess(len(rig.site.puts), 10)
        self.assertEqual(rig.site.heads, [])

    def test_an_unreadable_manifest_stops_a_normal_pass_but_not_the_first_live_pass(self):
        rig = sup.Rig("live")
        rig.sync_store["render/manifest-live.json"] = b"not json"
        self.assertEqual(rig.run()["status"], "rendered")
        rig.sync_store["render/manifest-live.json"] = b"{"
        edit(rig, "Note", handle_of("N0001"), set_note_text("After a bad manifest."))
        with self.assertRaises(errors.RenderFailed) as ctx:
            rig.run()
        self.assertEqual(ctx.exception.rule, "manifest.corrupt")

    def test_a_checksum_that_does_not_match_fails_the_pass(self):
        rig = sup.Rig("live")
        rig.site.lie_checksum = True
        with self.assertRaises(errors.RenderFailed) as ctx:
            rig.run()
        self.assertEqual(ctx.exception.rule, errors.RULE_CHECKSUM)
        self.assertNotIn("rendered_seq", rig.state())
        self.assertEqual(rig.state()["last_error"], "RenderFailed:write.checksum_mismatch")

    def test_manifests_are_scoped_by_mode(self):
        rig = sup.Rig("shadow")
        rig.run()
        shadow = rig.manifest("shadow")
        self.assertEqual(set(shadow), set(rs.rendered()))
        self.assertIsNone(rig.manifest("live"))
        live = sup.Rig("live", store=rig.store)
        live.sync_store.update(rig.sync_store)  # the same sync bucket, shadow manifest present
        live.table = rig.table
        live.run()
        self.assertEqual(len(live.site.puts), len(rs.rendered()), "live does not inherit the shadow pass")
        self.assertEqual(live.state()["mode"], "live")
        self.assertEqual(set(live.manifest("live")), set(rs.rendered()))
        self.assertEqual(live.manifest("shadow"), shadow, "the shadow manifest is untouched by the live pass")

    def test_going_back_to_live_after_off_is_a_first_pass_again(self):
        rig = sup.Rig("live")
        rig.run()
        rig.run(mode="shadow")
        self.assertEqual(rig.state()["mode"], "shadow")
        rig.site.puts.clear()
        rig.run(mode="live")
        self.assertEqual(len(rig.site.puts), len(rs.rendered()))


class Outbox(unittest.TestCase):
    def box(self, rig):
        return rig.table.outbox()[sup.seq_key(rig.table.head_seq())]

    def test_the_first_pass_is_a_silent_baseline(self):
        rig = sup.Rig("live")
        rig.run()
        box = self.box(rig)
        self.assertTrue(box["baseline"])
        self.assertEqual((box["changed_people"], box["deleted_people"]), ([], []))
        self.assertEqual((box["seq_from"], box["seq_to"]), (1, rig.table.head_seq()))

    def test_a_note_maps_to_the_person_who_holds_it(self):
        rig = sup.Rig("live")
        rig.run()
        edit(rig, "Note", handle_of("N0001"), set_note_text("A person note changed."), origin="self", principal="p-member")
        rig.run()
        box = self.box(rig)
        self.assertFalse(box["baseline"])
        self.assertEqual(box["changed_people"], ["I0012"])
        self.assertEqual(box["seq_from"], box["seq_to"])
        self.assertEqual((box["principals"], box["origins"]), (["p-member"], ["self"]))
        self.assertGreater(box["ttl"], 0)

    def test_a_family_note_maps_to_every_member_of_the_family(self):
        rig = sup.Rig("live")
        rig.run()
        family = handle_of("F0001")
        expected = {o["gramps_id"] for o in rs.p_fixture()  # every person that holds the family (the store's backrefs of it)
                    if o["_class"] == "Person" and family in (o.get("family_list", []) + o.get("parent_family_list", []))}
        edit(rig, "Note", handle_of("N0004"), set_note_text("A family note changed."))
        rig.run()
        self.assertEqual(set(self.box(rig)["changed_people"]), expected)
        self.assertGreaterEqual(len(expected), 7)

    def test_a_place_maps_through_its_events_to_their_people(self):
        rig = sup.Rig("live")
        rig.run()
        edit(rig, "Place", handle_of("P0003"), lambda o: o["name"].update(value="Sample Farm Two"))
        rig.run()
        self.assertEqual(set(self.box(rig)["changed_people"]), {"I0001", "I0002"})

    def test_a_deleted_person_is_listed_and_the_neighbours_are_changed(self):
        rig = sup.Rig("live")
        rig.run()
        rig.store.remove("Person", handle_of("I0026"))
        rig.run()
        box = self.box(rig)
        self.assertEqual(box["deleted_people"], ["I0026"])
        self.assertNotIn("I0026", box["changed_people"])

    def test_a_placeholder_is_never_a_changed_or_deleted_person(self):
        """HFY-TSK-459: the unknown-parent placeholder has no page, so no notification names it, and the report counts it."""
        rig = sup.Rig("live")
        rig.run()
        mark = {"_class": "Attribute", "type": {"_class": "AttributeType", "value": 0, "string": "hfy-placeholder"}, "value": "unknown-parent"}
        edit(rig, "Person", handle_of("I0026"), lambda o: o.setdefault("attribute_list", []).append(mark))
        rig.run()
        box = self.box(rig)
        self.assertNotIn("I0026", box["changed_people"])
        self.assertEqual(rig.state()["last_pass"]["placeholders_hidden"], 1)
        self.assertNotIn("person/I0026.json", rig.manifest("live"))
        rig.store.remove("Person", handle_of("I0026"))
        rig.run()
        box = self.box(rig)
        self.assertEqual(box["deleted_people"], [])
        self.assertNotIn("I0026", box["changed_people"])

    def test_a_marker_only_range_changes_nobody(self):
        rig = sup.Rig("live")
        rig.run()
        rig.store.marker()
        rig.run()
        box = self.box(rig)
        self.assertEqual((box["changed_people"], box["deleted_people"], box["entries"]), ([], [], 0))

    def test_shadow_passes_write_no_outbox(self):
        rig = sup.Rig("shadow")
        rig.run()
        edit(rig, "Note", handle_of("N0001"), set_note_text("Shadow only."))
        rig.run()
        self.assertEqual(rig.table.outbox(), {})

    def test_the_outbox_lists_are_capped(self):
        rig = sup.Rig("live")
        rig.run()
        from hfy_render import engine as eng

        old = eng.OUTBOX_LIST_CAP
        eng.OUTBOX_LIST_CAP = 1
        try:
            edit(rig, "Note", handle_of("N0004"), set_note_text("A family note, again."))
            rig.run()
        finally:
            eng.OUTBOX_LIST_CAP = old
        box = self.box(rig)
        self.assertEqual(len(box["changed_people"]), 1)
        self.assertTrue(box["truncated"])
        self.assertGreater(box["changed_count"], 1)


class NoGrampsId(unittest.TestCase):
    def test_a_person_without_an_id_gets_no_file_and_no_index_entry_until_one_is_assigned(self):
        rig = sup.Rig("live")
        obj = copy.deepcopy([o for o in rs.p_fixture() if o.get("gramps_id") == "I0026"][0])
        obj["handle"] = "feedfacefeedfacefeedface0001"
        obj["gramps_id"] = ""
        obj["primary_name"]["first_name"] = "Ivy"
        rig.store.put(obj)
        rig.run()
        files = rig.site_files()
        golden = rs.rendered()
        self.assertEqual(set(files), set(golden))
        index_files = {"person/index.json", "person/search-index.json"}  # generatedAt is the new head's time
        self.assertEqual({k: v for k, v in files.items() if k not in index_files}, {k: v for k, v in golden.items() if k not in index_files},
                         "an ID-less person changes nothing on the site")
        index = json.loads(files["person/index.json"])
        self.assertNotIn("Ivy", json.dumps(index))
        self.assertFalse([k for k in files if "feedfacefeedfacefeedface0001" in k])
        self.assertFalse([k for k in files if k.startswith("person/") and k not in golden], "no person file beyond the golden set")
        for key, body in files.items():  # absent from every index and every other output, search index included
            self.assertNotIn("Ivy", body.decode("utf-8"), key)
            self.assertNotIn("feedfacefeedfacefeedface0001", body.decode("utf-8"), key)
        obj["gramps_id"] = "I9999"
        rig.store.put(obj)
        rig.run()
        files = rig.site_files()
        self.assertIn("person/I9999.json", files)
        self.assertIn("I9999", json.dumps(json.loads(files["person/index.json"])))
        self.assertIn("I9999", json.dumps(json.loads(files["person/search-index.json"])))


class MergeAlias(unittest.TestCase):
    """merge-alias-redirect (SYNC-10): an IDALIAS item makes person/<old>.json = {"mergedInto": <new>}; deleting it removes the file."""

    OLD = "I9101"

    def alias(self, rig, old=None, new="I0001", reason="merge", gsi=True):
        old = old or self.OLD
        item = {"PK": f"IDALIAS#Person#{old}", "SK": "META", "entity": "idalias", "class": "Person", "old_gramps_id": old,
                "handle": "feedfacefeedfacefeedface", "current_gramps_id": new, "reason": reason, "batch_id": "b1", "at": "2026-10-14T12:00:00Z"}
        rig.table.items[(item["PK"], "META")] = item
        return item

    def stub(self, rig, old=None):
        raw = rig.site_files().get(f"person/{old or self.OLD}.json")
        return None if raw is None else json.loads(raw.decode())

    def test_an_alias_writes_the_stub_and_deleting_it_removes_the_file(self):
        rig = sup.Rig("live")
        rig.run()
        self.assertIsNone(self.stub(rig))
        self.alias(rig)
        rig.store.marker()
        self.assertEqual(rig.run()["status"], "rendered")
        self.assertEqual(self.stub(rig), {"mergedInto": "I0001"})
        self.assertIn(f"person/{self.OLD}.json", rig.manifest())
        del rig.table.items[(f"IDALIAS#Person#{self.OLD}", "META")]
        rig.store.marker()
        rig.run()
        self.assertIsNone(self.stub(rig))
        self.assertNotIn(f"person/{self.OLD}.json", rig.manifest())

    def test_the_stub_is_written_on_a_first_pass_and_is_stable(self):
        rig = sup.Rig("live")
        self.alias(rig)
        rig.run()
        self.assertEqual(self.stub(rig), {"mergedInto": "I0001"})
        before = len(rig.site.puts)
        rig.store.marker()
        rig.run()
        self.assertNotIn(f"person/{self.OLD}.json", rig.site.puts[before:])

    def test_a_merge_delete_in_the_view_finds_its_alias_without_the_index(self):
        rig = sup.Rig("live")
        rig.run()
        item = self.alias(rig)
        rig.table.query_aliases = lambda cls: iter(())  # the index has not caught up
        victim = rs.p_fixture()
        gone = next(o for o in victim if o["_class"] == "Person" and o["gramps_id"] == "I0005")
        item2 = self.alias(rig, old="I0005")
        rig.store.remove("Person", gone["handle"], reason="merge")
        rig.run()
        self.assertEqual(self.stub(rig, "I0005"), {"mergedInto": "I0001"})
        self.assertIsNone(self.stub(rig), "an alias the view does not name is the index's business")
        self.assertEqual(item["old_gramps_id"], self.OLD)
        self.assertEqual(item2["old_gramps_id"], "I0005")

    def test_no_stub_for_a_live_old_id_a_missing_survivor_a_self_alias_or_a_bad_id(self):
        rig = sup.Rig("live")
        self.alias(rig, old="I0002", new="I0001")  # I0002 is a live person: a stub never shadows a real page
        self.alias(rig, old="I9102", new="I9999")  # the survivor has no page
        self.alias(rig, old="I9103", new="I9103")
        self.alias(rig, old="I9104", new="../x")
        rig.run()
        files = rig.site_files()
        for old in ("I9102", "I9103", "I9104"):
            self.assertNotIn(f"person/{old}.json", files)
        self.assertNotEqual(json.loads(files["person/I0002.json"].decode()).get("mergedInto"), "I0001")

    def test_a_renumber_alias_gets_a_stub_too(self):
        rig = sup.Rig("live")
        self.alias(rig, reason="renumber")
        rig.run()
        self.assertEqual(self.stub(rig), {"mergedInto": "I0001"})

    def test_a_renumber_alias_the_index_lags_on_keeps_its_stub(self):
        rig = sup.Rig("live")
        self.alias(rig, reason="renumber")
        rig.run()
        self.assertEqual(self.stub(rig), {"mergedInto": "I0001"})
        rig.table.query_aliases = lambda cls: iter(())  # GSI1 has not shown the alias this pass
        rig.store.marker()
        rig.run()
        self.assertEqual(self.stub(rig), {"mergedInto": "I0001"}, "a lagging index must not flap the stub")
        del rig.table.items[(f"IDALIAS#Person#{self.OLD}", "META")]  # really gone: the stub leaves
        rig.store.marker()
        rig.run()
        self.assertIsNone(self.stub(rig))

    def test_no_stub_names_a_survivor_that_has_no_page(self):
        rig = sup.Rig("live")
        edit(rig, "Person", handle_of("I0003"), lambda o: o.update(private=True))
        self.alias(rig, new="I0003")
        out = rig.run()
        files = rig.site_files()
        self.assertNotIn("person/I0003.json", files, "the survivor is private: the site publishes no page for it")
        self.assertNotIn(f"person/{self.OLD}.json", files, "so the old id must not redirect to, or name, that id")
        self.assertNotIn(f"person/{self.OLD}.json", rig.manifest())
        self.assertEqual(out["blocked"], 0)
        # The survivor becomes public: the stub follows its page. It goes private again: the stub leaves with the page.
        edit(rig, "Person", handle_of("I0003"), lambda o: o.update(private=False))
        rig.run()
        self.assertEqual(self.stub(rig), {"mergedInto": "I0003"})
        edit(rig, "Person", handle_of("I0003"), lambda o: o.update(private=True))
        rig.run()
        self.assertNotIn("person/I0003.json", rig.site_files())
        self.assertIsNone(self.stub(rig))

    def test_a_chain_is_followed_to_the_last_live_survivor(self):
        rig = sup.Rig("live")
        self.alias(rig, old="I9101", new="I9102")  # I9101 was merged into I9102, which was merged into I0001
        self.alias(rig, old="I9102", new="I0001")
        rig.run()
        self.assertEqual(self.stub(rig, "I9101"), {"mergedInto": "I0001"})
        self.assertEqual(self.stub(rig, "I9102"), {"mergedInto": "I0001"})

    def test_a_chain_stops_at_a_live_person_and_is_dropped_at_a_dead_end(self):
        rig = sup.Rig("live")
        self.alias(rig, old="I9101", new="I9102")
        self.alias(rig, old="I9102", new="I0002")
        edit(rig, "Person", handle_of("I0003"), lambda o: o.update(private=True))
        self.alias(rig, old="I9111", new="I9112")  # ends at a private person: no page to go to
        self.alias(rig, old="I9112", new="I0003")
        self.alias(rig, old="I9121", new="I9122")  # a cycle
        self.alias(rig, old="I9122", new="I9121")
        self.alias(rig, old="I9131", new="I9999")  # ends at an id that nothing holds
        rig.run()
        files = rig.site_files()
        self.assertEqual(self.stub(rig, "I9101"), {"mergedInto": "I0002"})
        for old in ("I9111", "I9112", "I9121", "I9122", "I9131"):
            self.assertNotIn(f"person/{old}.json", files)

    def test_a_chain_longer_than_the_hop_cap_is_not_followed(self):
        rig = sup.Rig("live")
        ids = [f"I93{i:02d}" for i in range(engine.MAX_ALIAS_HOPS + 1)]
        for old, new in zip(ids, ids[1:] + ["I0001"]):  # MAX_ALIAS_HOPS + 1 links from ids[0] to I0001
            self.alias(rig, old=old, new=new)
        rig.run()
        self.assertIsNone(self.stub(rig, ids[0]))
        self.assertEqual(self.stub(rig, ids[1]), {"mergedInto": "I0001"}, "MAX_ALIAS_HOPS links still resolve")

    def test_a_chain_link_the_index_has_not_shown_is_read_back(self):
        rig = sup.Rig("live")
        first = self.alias(rig, old="I9101", new="I9102")
        self.alias(rig, old="I9102", new="I0001")
        rig.table.query_aliases = lambda cls: iter([copy.deepcopy(first)])  # GSI1 lags on the second link
        rig.run()
        self.assertEqual(self.stub(rig, "I9101"), {"mergedInto": "I0001"})
        self.assertEqual(self.stub(rig, "I9102"), {"mergedInto": "I0001"})

    def test_an_old_id_that_is_not_a_key_the_renderer_owns_gets_no_stub_and_blocks_nothing(self):
        rig = sup.Rig("live")
        for old in ("_X1", "-X2"):
            self.alias(rig, old=old)
        out = rig.run()
        self.assertEqual(out["blocked"], 0)
        self.assertEqual(rig.metrics.count("RenderPrivacyBlock"), 0)
        self.assertNotIn("last_error", rig.state())
        self.assertFalse([k for k in rig.site_files() if "_X1" in k or "-X2" in k])

    def test_a_stub_never_replaces_the_index_files(self):
        rig = sup.Rig("live")
        self.alias(rig, old="index")
        self.alias(rig, old="search-index")
        rig.run()
        self.assertEqual(rig.site_files(), rs.rendered())

    def alias_reads(self, rig):
        reads = []
        real = rig.table.batch_get

        def spy(keys):
            keys = list(keys)
            reads.extend(pk for pk, _sk in keys if pk.startswith("IDALIAS#"))
            return real(keys)

        rig.table.batch_get = spy
        return reads

    def test_a_pass_with_no_aliases_reads_no_alias_item(self):
        rig = sup.Rig("live")
        reads = self.alias_reads(rig)
        rig.run()
        self.assertGreater(len(rig.manifest()), 30, "the manifest holds every person file")
        rig.store.marker()
        rig.run()
        self.assertEqual(reads, [], "no alias, no merge delete: nothing to read, however many person files the manifest holds")

    def test_the_consistent_read_covers_only_stubs_the_index_did_not_show(self):
        rig = sup.Rig("live")
        self.alias(rig)
        reads = self.alias_reads(rig)
        rig.run()
        rig.store.marker()
        rig.run()
        self.assertEqual(reads, [], "GSI1 shows the alias: the stub in the manifest needs no second read")
        shown = rig.table.query_aliases
        rig.table.query_aliases = lambda cls: iter(())
        rig.store.marker()
        rig.run()
        self.assertEqual(reads, [f"IDALIAS#Person#{self.OLD}"], "the index lags: exactly the stub's own alias is read, not each person file")
        rig.table.query_aliases = shown

    def test_dynamo_query_aliases_pages_gsi1_and_decodes(self):
        from hfy_render.aws import DynamoTable
        from boto3.dynamodb.types import TypeSerializer

        ser = TypeSerializer()
        row = lambda old: {"old_gramps_id": ser.serialize(old), "current_gramps_id": ser.serialize("I0001")}
        calls = []

        class Client:
            def query(self, **kw):
                calls.append(kw)
                if "ExclusiveStartKey" not in kw:
                    return {"Items": [row("I9101")], "LastEvaluatedKey": {"PK": ser.serialize("x")}}
                return {"Items": [row("I9102")]}

        got = [i["old_gramps_id"] for i in DynamoTable(Client(), "t").query_aliases("Person")]
        self.assertEqual(got, ["I9101", "I9102"])
        self.assertEqual(calls[0]["IndexName"], "GSI1")
        self.assertEqual(calls[0]["ExpressionAttributeValues"][":pk"], {"S": "IDALIAS#Person"})


class Reconcile(unittest.TestCase):
    def test_a_matching_store_raises_nothing(self):
        rig = sup.Rig("live")
        out = rig.run()
        self.assertEqual(out["reconcile_mismatches"], 0)
        self.assertEqual(rig.metrics.count("HeadMismatch"), 0)
        self.assertIn("last_reconcile_at", rig.state())

    def test_a_head_that_differs_from_the_view_is_a_head_mismatch(self):
        rig = sup.Rig("live")
        rig.run()
        rig.clock.advance(25 * 3600)
        head = rig.table.items[(f"REC#Person#{handle_of('I0003')}", "HEAD")]
        head["hash"] = "f" * 64  # the head claims different content from the log's latest entry
        head2 = rig.table.items[(f"REC#Note#{handle_of('N0001')}", "HEAD")]
        head2["version"] += 3
        out = rig.run({"source": "schedule"})
        self.assertEqual(out["status"], "reconciled")
        self.assertEqual(out["reconcile_mismatches"], 2)
        self.assertEqual(rig.metrics.count("HeadMismatch"), 2)

    def test_it_runs_at_most_daily_unless_asked(self):
        rig = sup.Rig("live")
        rig.run()
        rig.table.items[(f"REC#Person#{handle_of('I0003')}", "HEAD")]["hash"] = "e" * 64
        rig.clock.advance(3600)
        self.assertEqual(rig.run({"source": "schedule"})["reason"], "current")
        self.assertEqual(rig.metrics.count("HeadMismatch"), 0)
        self.assertEqual(rig.run({"reconcile": True})["reconcile_mismatches"], 1)

    def test_a_head_newer_than_the_view_is_not_compared(self):
        rig = sup.Rig("live")
        rig.run()
        rig.table.items[(f"REC#Person#{handle_of('I0003')}", "HEAD")].update({"seq": rig.table.head_seq() + 5, "hash": "d" * 64})
        rig.clock.advance(25 * 3600)
        self.assertEqual(rig.run({"source": "schedule"})["reconcile_mismatches"], 0)

    def test_a_head_missing_from_the_gsi_is_confirmed_with_a_consistent_read(self):
        rig = sup.Rig("live")
        rig.run()
        rig.clock.advance(25 * 3600)
        original = rig.table.query_heads

        def lagging(cls):
            for item in original(cls):
                if item["handle"] != handle_of("I0003"):
                    yield item  # the GSI has not caught up with this head yet

        rig.table.query_heads = lagging
        self.assertEqual(rig.run({"source": "schedule"})["reconcile_mismatches"], 0, "the base-table read finds it intact")


class Trigger:
    def __init__(self, fail=False):
        self.calls = []
        self.fail = fail

    def invoke(self, payload):
        self.calls.append(payload)
        if self.fail:
            raise RuntimeError("secret detail that must not be logged")


class GraphTrigger(unittest.TestCase):
    """HFY-TSK-274: a successful live pass starts hfy-graph-render, asynchronously, with the seq it rendered."""

    def test_a_live_pass_triggers_the_graph_render_once_with_its_seq(self):
        trig = Trigger()
        rig = sup.Rig("live", graph_trigger=trig)
        out = rig.run()
        self.assertEqual(trig.calls, [{"source": "render", "seq": out["seq"]}])
        self.assertEqual(rig.run({"source": "stream"})["reason"], "current")
        self.assertEqual(len(trig.calls), 1, "a stream pass with nothing new triggers nothing")
        edit(rig, "Note", handle_of("N0001"), set_note_text("A new sentence."))
        out = rig.run()
        self.assertEqual(trig.calls[-1], {"source": "render", "seq": out["seq"]})
        self.assertEqual(len(trig.calls), 2)

    def test_a_schedule_tick_on_a_current_site_retriggers_the_graph(self):
        trig = Trigger()
        rig = sup.Rig("live", graph_trigger=trig)
        out = rig.run()
        self.assertEqual(len(trig.calls), 1)
        again = rig.run({"source": "schedule"})
        self.assertEqual(again["reason"], "current")
        self.assertEqual(trig.calls[-1], {"source": "render", "seq": out["seq"]})
        self.assertEqual(len(trig.calls), 2, "the idempotent graph function picks up a hide that moved no seq")

    def test_shadow_and_a_held_pass_never_trigger_it(self):
        trig = Trigger()
        sup.Rig("shadow", graph_trigger=trig).run()
        self.assertEqual(trig.calls, [])
        rig = sup.Rig("live", graph_trigger=trig)
        rig.run()
        trig.calls.clear()
        rig.table.items[("SYNC#HEAD", "META")]["open_session"] = "s1"
        rig.table.items[("SYNC#SESSION#s1", "META")] = {"state": "open", "opened_at": rig.clock().strftime("%Y-%m-%dT%H:%M:%SZ")}
        edit(rig, "Note", handle_of("N0001"), set_note_text("Held."))
        self.assertEqual(rig.run()["reason"], "push_session_open")
        self.assertEqual(trig.calls, [])

    def test_a_failed_invoke_does_not_fail_the_pass_but_raises_the_alarm(self):
        trig = Trigger(fail=True)
        rig = sup.Rig("live", graph_trigger=trig)
        out = rig.run()
        self.assertEqual(out["status"], "rendered")
        self.assertEqual(rig.state()["rendered_seq"], rig.table.head_seq(), "the cursor moved")
        self.assertEqual(rig.metrics.count("RenderError"), 1)

    def test_no_trigger_configured_is_a_plain_pass(self):
        rig = sup.Rig("live")
        self.assertEqual(rig.run()["status"], "rendered")
        self.assertEqual(rig.metrics.count("RenderError"), 0)


if __name__ == "__main__":
    unittest.main()
