"""Social post pipeline: X length counting, caption fitting, and the
publishing gate. Placeholder tickers only (AAA/BBB)."""

import itertools
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "scripts"))
import x_post


class XLength(unittest.TestCase):
    def test_links_count_23(self):
        self.assertEqual(x_post.x_len("api.tickerdesk.io/go/flow"), 23)
        self.assertEqual(x_post.x_len("see https://example.com/a?b=c"), 4 + 23)

    def test_plain_text(self):
        self.assertEqual(x_post.x_len("$AAA +12%"), 9)

    def test_fit_drops_items_not_tail(self):
        head, tail = ["H"], ["", x_post.link("flow")]
        items = ["x" * 100] * 5
        out = x_post._fit(head, items, tail)
        self.assertLessEqual(x_post.x_len(out), 280)
        self.assertTrue(out.endswith(x_post.link("flow")))


class Cashtags(unittest.TestCase):
    """X rejects posts with more than one cashtag (HTTP 403)."""

    def test_keeps_first_cashtag_only(self):
        t = "$AAA Oct 2 $1070C: $14.6M\n$BBB Dec 18 $720P: $54.2M\n\n$CCC $DD.B"
        out = x_post.limit_cashtags(t)
        self.assertEqual(x_post.cashtags(out), ["AAA"])
        self.assertIn("BBB Dec 18 $720P: $54.2M", out)  # $ amounts kept
        self.assertIn("CCC DD.B", out)

    def test_every_caption_kind_has_at_most_one(self):
        f = {
            "day": "2026-09-28",
            "body": [
                ["AAA Oct 2 $10C", "Calls", "$9.0M", "3", "5x"],
                ["BBB Oct 2 $9P", "Puts", "$7.0M", "3", "3x"],
            ],
        }
        self.assertLessEqual(len(x_post.cashtags(x_post.limit_cashtags(x_post.flow_caption(f)))), 1)


class ApprovalWindow(unittest.TestCase):
    def test_evening_draft_can_be_approved_next_morning(self):
        # 8:15 PM ET render (00:15Z next day in EDT) -> deadline 10:15 AM
        self.assertEqual(x_post.approve_by("2026-10-08T00:15:00+00:00"), "10:15 AM Thu ET")
        self.assertGreaterEqual(x_post.BUNDLE_MAX_H, 14)

    def test_bad_timestamp_still_gives_text(self):
        self.assertIn("after render", x_post.approve_by("garbage"))


class Captions(unittest.TestCase):
    def test_flow_interleaves_calls_and_puts(self):
        f = {
            "day": "2026-09-28",
            "body": [
                ["AAA Oct 2 $10C", "Calls", "$9.0M", "3", "5x"],
                ["BBB Oct 2 $20C", "Calls", "$8.0M", "3", "4x"],
                ["AAA Oct 2 $9P", "Puts", "$7.0M", "3", "3x"],
            ],
        }
        text = x_post.flow_caption(f)
        self.assertLess(text.index("$AAA Oct 2 $9P"), text.index("$BBB Oct 2 $20C"))
        self.assertIn("not classified", text)

    def test_preview_lead_is_observation(self):
        rich = [{"implied_event": 6, "fair_move": 3}] * 3
        self.assertIn("bigger-than-usual", x_post._preview_lead(rich))
        cheap = [{"implied_event": 2, "fair_move": 4}] * 3
        self.assertIn("smaller", x_post._preview_lead(cheap))

    def test_preview_compares_event_move_with_mean_not_raw_with_median(self):
        # Raw straddle 8% vs a 4% median looks 2x rich; the report-day
        # move (6%) vs the 5.5% average reaction is fairly priced.
        n = {
            "t": "AAA",
            "date": "2026-11-18",
            "session": "AMC",
            "implied": 8.0,
            "realized_med": 4.0,
            "implied_event": 6.0,
            "fair_move": 5.5,
        }
        self.assertNotIn("bigger-than-usual", x_post._preview_lead([n] * 3))
        text = x_post.earnings_preview_caption({"names": [n]})
        self.assertIn("±6.0% priced vs ±5.5% typical", text)
        self.assertNotIn("8.0", text)
        f = {"names": [n], "date": "2026-11-18", "body": [["AAA"]]}
        self.assertEqual(x_post._log_extra("earnings_preview", f)["names"][0]["implied_event"], 6.0)

    def test_preview_review_flag_uses_event_move(self):
        n = {
            "t": "AAA",
            "date": "2099-01-02",
            "implied": 25.0,
            "implied_event": 9.0,
            "fair_move": 8.0,
        }
        f = {"names": [n], "date": x_post._now_et().date().isoformat(), "body": [["AAA"]]}
        with mock.patch.object(x_post, "_log_rows", return_value=[]):
            _, review, _ = x_post.gate("earnings_preview", f, "t", False)
            self.assertFalse([r for r in review if "AAA" in r], review)
            n2 = dict(n, implied_event=24.0)
            _, review, _ = x_post.gate("earnings_preview", dict(f, names=[n2]), "t", False)
            self.assertTrue([r for r in review if "AAA priced move" in r], review)


class Gate(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(x_post, "_log_rows", return_value=[])
        p.start()
        self.addCleanup(p.stop)

    def _mom(self, chg="+40%", date=None):
        return {
            "which": "stockbee",
            "count": 1,
            "new": [],
            "date": date or x_post._now_et().date().isoformat(),
            "body": [["AAA", "$10.00", chg, "6.0%", "$120M", "—"]],
        }

    def test_empty_card_blocks(self):
        blocks, _, _ = x_post.gate("stockbee", {"body": [], "date": "x"}, "t", False)
        self.assertIn("card has no rows", blocks)

    def test_stale_blocks_only_when_scheduled(self):
        f = self._mom(date="2000-01-03")
        blocks, review, _ = x_post.gate("stockbee", f, "t", False)
        self.assertTrue(any("run is 2000-01-03" in r for r in review))
        blocks, _, _ = x_post.gate("stockbee", f, "t", True)
        self.assertTrue(any("run is 2000-01-03" in b for b in blocks))

    def test_extreme_momentum_is_held_for_a_person(self):
        # a split can fake a +450% week: wrong numbers wait even in auto mode
        _, review, hold = x_post.gate("stockbee", self._mom("+450%"), "t", False)
        self.assertTrue(any("split" in r for r in hold))
        self.assertTrue(set(hold) <= set(review))  # still shown in Slack

    def test_stale_manual_run_is_held(self):
        _, _, hold = x_post.gate("stockbee", self._mom(date="2000-01-03"), "t", False)
        self.assertTrue(any("run is 2000-01-03" in h for h in hold))

    def test_duplicate_caption_blocks(self):
        import hashlib

        h = hashlib.sha1(b"same").hexdigest()
        with mock.patch.object(x_post, "_log_rows", return_value=[{"text_sha1": h}]):
            blocks, _, _ = x_post.gate("stockbee", self._mom(), "same", False)
        self.assertIn("identical caption already posted", blocks)

    def test_big_print_needs_review(self):
        f = {
            "day": x_post._now_et().date().isoformat(),
            "generated": None,
            "body": [["AAA Oct 2 $9P", "Puts", "$210.0M", "2", "3x"]],
        }
        _, review, hold = x_post.gate("flow", f, "t", False)
        self.assertTrue(any("hedge" in r for r in review))
        self.assertEqual(hold, [])  # unusual but real: posts on the timer


class SlackPreview(unittest.TestCase):
    def _send(self, b, env, card=None):
        sent = {}

        class R:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b"ok"

        def fake(req, timeout=0):
            sent["body"] = json.loads(req.data)
            return R()

        env = {"SLACK_WEBHOOK_URL": "https://hooks.example/x", "GITHUB_RUN_ID": "7", **env}
        with (
            mock.patch.dict(os.environ, env, clear=False),
            mock.patch("urllib.request.urlopen", fake),
        ):
            x_post.slack_preview(b, card)
        return sent.get("body")

    def _b(self, **kw):
        b = {
            "kind": "flow",
            "date": "2026-09-28",
            "text": "$AAA <x> & y",
            "alt": "alt",
            "blocks": [],
            "review": [],
        }
        b.update(kw)
        return b

    def test_waiting_preview_has_caption_image_and_link(self):
        body = self._send(
            self._b(), {"SOCIAL_DRY_RUN": "false"}, "https://api.tickerdesk.io/cards/7_a.png"
        )
        types = [bl["type"] for bl in body["blocks"]]
        self.assertIn("image", types)
        self.assertIn("waiting for your approval", body["text"])
        dump = json.dumps(body)
        self.assertIn("&lt;x&gt; &amp; y", dump)  # escaped
        self.assertIn("actions/runs/7", dump)

    def test_review_flags_listed(self):
        body = self._send(self._b(review=["AAA $210M premium"]), {"SOCIAL_DRY_RUN": "false"})
        self.assertIn("Check before approving", json.dumps(body))

    def test_blocked_says_not_posting_without_image(self):
        body = self._send(self._b(blocks=["stale data"]), {"SOCIAL_DRY_RUN": "false"})
        self.assertIn("Not posting", body["text"])
        self.assertNotIn("image", [bl["type"] for bl in body["blocks"]])

    def test_dry_run_labelled(self):
        body = self._send(self._b(), {"SOCIAL_DRY_RUN": "true"})
        self.assertIn("DRY RUN", body["text"])

    def test_no_webhook_no_call(self):
        with (
            mock.patch.dict(os.environ, {"SLACK_WEBHOOK_URL": ""}),
            mock.patch("urllib.request.urlopen") as u,
        ):
            x_post.slack_preview(self._b(), None)
        u.assert_not_called()


class SlackReview(unittest.TestCase):
    def _b(self, **kw):
        b = {
            "kind": "flow",
            "date": "2026-09-28",
            "text": "$AAA draft",
            "alt": "alt",
            "blocks": [],
            "review": [],
        }
        b.update(kw)
        return b

    def _run(self, b, env):
        posted, saved = [], []

        def api(method, body):
            posted.append((method, body))
            return {"ok": True, "channel": "C1", "ts": "1.2"}

        env = {"SLACK_BOT_TOKEN": "x", "SLACK_REVIEW_CHANNEL": "C1", "GITHUB_RUN_ID": "7", **env}
        import r2_sync

        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(x_post, "_slack_api", api),
            mock.patch.object(r2_sync, "put_json", lambda k, o: saved.append((k, o))),
        ):
            ok = x_post.slack_review(b, "https://api.tickerdesk.io/cards/7.png")
        return ok, posted, saved

    def test_pending_draft_has_three_buttons_and_record(self):
        ok, posted, saved = self._run(self._b(), {"SOCIAL_DRY_RUN": "false"})
        self.assertTrue(ok)
        acts = [bl for bl in posted[0][1]["blocks"] if bl["type"] == "actions"]
        self.assertEqual(
            [e["action_id"] for e in acts[0]["elements"]], ["td_approve", "td_edit", "td_reject"]
        )
        key, rec = saved[0]
        self.assertEqual(key, "social_reviews/7.json")
        self.assertEqual((rec["status"], rec["ts"]), ("pending", "1.2"))

    def test_dry_run_has_no_buttons(self):
        _, posted, _ = self._run(self._b(), {"SOCIAL_DRY_RUN": "true"})
        self.assertFalse(any(bl["type"] == "actions" for bl in posted[0][1]["blocks"]))

    def test_auto_draft_posts_unless_rejected(self):
        b = self._b(rendered="2026-12-02T17:30:00+00:00", reply="Every print: x")
        with mock.patch.object(x_post, "supersede_older"):
            _, posted, saved = self._run(b, {"SOCIAL_DRY_RUN": "false", "SOCIAL_AUTO": "1"})
        rec = saved[0][1]
        self.assertEqual((rec["mode"], rec["status"]), ("veto", "pending"))
        self.assertEqual(rec["post_at"], "2026-12-02T18:00:00+00:00")
        self.assertIn("posts at 1:00 PM ET unless you reject it", rec["status_line"])
        dump = json.dumps(posted[0][1]["blocks"])
        self.assertIn("Post now", dump)
        self.assertIn("Every print: x", dump)  # the link reply is shown too

    def test_auto_mode_holds_only_possibly_wrong_numbers(self):
        env = {"SOCIAL_DRY_RUN": "false", "SOCIAL_AUTO": "1"}
        unusual = self._b(review=["AAA $210M premium"], hold=[])
        held = self._b(
            review=["AAA +450% — confirm no split"], hold=["AAA +450% — confirm no split"]
        )
        with mock.patch.object(x_post, "supersede_older"):
            _, posted, saved = self._run(unusual, env)
            self.assertEqual(saved[0][1]["mode"], "veto")
            self.assertIn("posting unless you reject", json.dumps(posted[0][1]["blocks"]))
            _, posted, saved = self._run(held, env)
        self.assertEqual(saved[0][1]["mode"], "approve")
        dump = json.dumps(posted[0][1]["blocks"])
        self.assertIn("Approve Post", dump)
        self.assertIn("Check before approving", dump)

    def test_blocked_posts_note_without_record(self):
        _, posted, saved = self._run(self._b(blocks=["stale"]), {"SOCIAL_DRY_RUN": "false"})
        self.assertIn("Not posting", posted[0][1]["text"])
        self.assertEqual(saved, [])

    def test_without_bot_falls_back(self):
        with mock.patch.dict(os.environ, {"SLACK_BOT_TOKEN": ""}):
            self.assertFalse(x_post.slack_review(self._b(), None))

    def test_newer_draft_supersedes_older_same_kind_only(self):
        import r2_sync

        recs = {
            "social_reviews/1.json": {
                "run_id": "1",
                "kind": "flow",
                "status": "pending",
                "channel": "C1",
                "ts": "1.1",
                "date": "d",
                "text": "t",
                "status_line": "w",
                "run_url": "u",
            },
            "social_reviews/2.json": {"run_id": "2", "kind": "levels", "status": "pending"},
            "social_reviews/3.json": {"run_id": "3", "kind": "flow", "status": "rejected"},
            "social_reviews/9.json": {"run_id": "9", "kind": "flow", "status": "pending"},
        }
        cancelled, updated = [], []

        class R:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b""

        def urlopen(req, timeout=0):
            cancelled.append(req.full_url)
            return R()

        env = {"GITHUB_TOKEN": "t", "GITHUB_REPOSITORY": "o/r", "CLOUDFLARE_API_TOKEN": "c"}
        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(r2_sync, "list_keys", lambda p: list(recs)),
            mock.patch.object(r2_sync, "get_json", lambda k: dict(recs[k])),
            mock.patch.object(r2_sync, "put_json", lambda k, o: updated.append((k, o["status"]))),
            mock.patch("urllib.request.urlopen", urlopen),
            mock.patch.object(x_post, "_slack_api", lambda m, b: {"ok": True}),
        ):
            x_post.supersede_older("flow", "9")
        self.assertEqual(cancelled, ["https://api.github.com/repos/o/r/actions/runs/1/cancel"])
        self.assertEqual(updated, [("social_reviews/1.json", "superseded")])

    def test_edited_draft_shows_editor_and_length(self):
        rec = {
            "run_id": "7",
            "kind": "flow",
            "date": "d",
            "text": "$AAA new",
            "status_line": "waiting",
            "run_url": "u",
            "edited_by": "U1",
        }
        txt = json.dumps(x_post.review_blocks(rec, True))
        self.assertIn("Edited by <@U1>", txt)
        self.assertIn("/280", txt)

    def test_stale_draft_of_any_kind_expires(self):
        import r2_sync

        old = "2000-01-01T00:00:00+00:00"
        recs = {
            "social_reviews/4.json": {
                "run_id": "4",
                "kind": "levels",
                "status": "pending",
                "rendered": old,
                "channel": "C1",
                "ts": "1.4",
                "date": "d",
                "text": "t",
                "status_line": "w",
                "run_url": "u",
            },
            # no render time: never expired by age
            "social_reviews/5.json": {"run_id": "5", "kind": "qm", "status": "pending"},
        }
        updated = []
        env = {"GITHUB_TOKEN": "t", "GITHUB_REPOSITORY": "o/r", "CLOUDFLARE_API_TOKEN": "c"}
        with (
            mock.patch.dict(os.environ, env),
            mock.patch.object(r2_sync, "list_keys", lambda p: list(recs)),
            mock.patch.object(r2_sync, "get_json", lambda k: dict(recs[k])),
            mock.patch.object(r2_sync, "put_json", lambda k, o: updated.append((k, o["status"]))),
            mock.patch("urllib.request.urlopen", mock.MagicMock()),
            mock.patch.object(x_post, "_slack_api", lambda m, b: {"ok": True}),
        ):
            x_post.supersede_older("flow", "9")
        self.assertEqual(updated, [("social_reviews/4.json", "expired")])


class LinkReply(unittest.TestCase):
    """The site link goes in a reply under the post: in X's ranking a link
    click scores below a plain click and takes the reader off X."""

    FLOW = {
        "day": "2026-12-02",
        "body": [
            ["AAA Oct 2 $10C", "Calls", "$9.0M", "3", "5x"],
            ["BBB Oct 2 $9P", "Puts", "$7.0M", "3", "3x"],
        ],
    }
    MOM = {
        "which": "stockbee",
        "count": 12,
        "new": [],
        "date": "2026-12-02",
        "body": [["AAA", "$10.00", "+40%", "6.0%", "$120M", "—"]],
    }

    def test_captions_carry_no_link(self):
        for text in (
            x_post.flow_caption(self.FLOW),
            x_post.momentum_caption(self.MOM),
            x_post.weekly_recap_caption(
                {"n": 40, "hit_50": 9, "hit_100": 4, "days": [], "date": "2026-12-04"}
            ),
        ):
            self.assertNotIn("tickerdesk.io", text)

    def test_replies_carry_link_and_name_the_day(self):
        cases = {
            "flow": self.FLOW,
            "stockbee": self.MOM,
            "qm": dict(self.MOM, which="qm"),
            "levels": {"day": "2026-12-02"},
            "earnings_week": {"week_of": "2026-11-30"},
            "earnings_preview": {"date": "2026-12-02"},
            "earnings_receipt": {"date": "2026-12-02"},
            "callouts": {"day": {"n": 67, "date": "2026-12-01"}},
            "weekly_recap": {"n": 40, "date": "2026-12-04"},
        }
        seen = set()
        for kind, f in cases.items():
            r = x_post.reply_text(kind, f)
            self.assertIn(x_post.link(kind), r, kind)
            self.assertRegex(r, r"(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Nov|Dec) \d", kind)
            self.assertLessEqual(x_post.x_len(r), 280, kind)
            seen.add(r)
        self.assertEqual(len(seen), len(cases))  # no two replies alike
        # same kind, another day: different text (not copypasta)
        other = dict(self.FLOW, day="2026-12-03")
        self.assertNotEqual(x_post.reply_text("flow", self.FLOW), x_post.reply_text("flow", other))

    def test_reply_falls_back_on_missing_fields(self):
        self.assertEqual(x_post.reply_text("callouts", {}), "Full list: " + x_post.link("callouts"))

    def test_long_reply_blocks(self):
        f = {"body": [["x"]], "date": "2026-12-02"}
        with mock.patch.object(x_post, "_log_rows", return_value=[]):
            blocks, _, _ = x_post.gate("earnings_week", f, "t", False, "x" * 281)
        self.assertTrue(any("link reply too long" in b for b in blocks), blocks)


class NearDuplicate(unittest.TestCase):
    def _row(self, text, hours=5):
        ts = (x_post.datetime.now(x_post.UTC) - x_post.timedelta(hours=hours)).isoformat()
        return {"text": text, "ts": ts, "kind": "stockbee", "date": "2026-12-01"}

    def test_flags_a_near_copy_but_not_new_data(self):
        f = LinkReply.MOM
        a = x_post.momentum_caption(f)
        b = x_post.momentum_caption(dict(f, body=[["AAA", "$10.00", "+41%", "6%", "$1M", "—"]]))
        fresh = x_post.momentum_caption(
            dict(f, count=30, date="2026-12-09", body=[["CCC", "$5", "+90%", "9%", "$9M", "—"]])
        )
        with mock.patch.object(x_post, "_log_rows", return_value=[self._row(a)]):
            _, _, hold = x_post.gate("stockbee", dict(f, body=[["AAA", "", "+41%"]]), b, False)
            self.assertTrue(any("X groups near-duplicate" in r for r in hold), hold)
            _, review, _ = x_post.gate(
                "stockbee", dict(f, body=[["CCC", "", "+90%"]]), fresh, False
            )
            self.assertFalse(any("near-duplicate" in r for r in review), review)

    def test_old_posts_and_hash_only_rows_are_ignored(self):
        t = "Biggest 5-day gainers (Tue Dec 1) 12 names on the list"
        self.assertIsNone(x_post.near_duplicate(t, [self._row(t, hours=24 * 40)]))
        self.assertIsNone(x_post.near_duplicate(t, [{"text_sha1": "x", "ts": "2026-12-01"}]))


class Clock:
    """Fake time for the waiting loops: sleep() moves the clock."""

    def __init__(self, t=1_000_000.0):
        self.t = t

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.t += s


class VetoWindow(unittest.TestCase):
    def _rec(self, clock, **kw):
        at = x_post.datetime.fromtimestamp(clock() + 600, x_post.UTC).isoformat()
        return {"status": "pending", "post_at": at, **kw}

    def test_posts_after_the_window(self):
        c = Clock()
        rec = self._rec(c)
        out, why = x_post.wait_for_veto(rec, read=lambda: (rec, True), sleep=c.sleep, clock=c)
        self.assertEqual(why, "timeout")
        self.assertGreaterEqual(c(), 1_000_600)

    def test_reject_stops_it_and_post_now_skips_the_wait(self):
        for status, want in (("rejected", "rejected"), ("approved", "approved")):
            c = Clock()
            rec = self._rec(c)
            _, why = x_post.wait_for_veto(
                rec, read=lambda s=status: ({"status": s}, True), sleep=c.sleep, clock=c
            )
            self.assertEqual(why, want)
            self.assertLess(c(), 1_000_600)

    def test_unreadable_decision_does_not_post(self):
        c = Clock()
        rec = self._rec(c)
        _, why = x_post.wait_for_veto(rec, read=lambda: (None, False), sleep=c.sleep, clock=c)
        self.assertEqual(why, "unreadable")

    def test_last_look_catches_a_reject_during_the_queue(self):
        b = {"kind": "flow", "date": "d", "text": "t", "extra": {}}
        rec = {"mode": "veto", "status": "pending", "text": "t", "run_id": "7"}
        with (
            mock.patch.object(x_post, "_summary"),
            mock.patch.object(x_post, "_save_review") as save,
        ):
            ok = x_post._last_look(b, dict(rec), "k", read=lambda: ({"status": "rejected"}, True))
            self.assertFalse(ok)
            save.assert_not_called()
            r = dict(rec)
            fresh = dict(rec, text="t edited")
            with mock.patch.object(x_post, "_log_rows", return_value=[]):
                ok = x_post._last_look(b, r, "k", read=lambda: (dict(fresh), True))
        self.assertTrue(ok)
        self.assertEqual((r["status"], b["text"]), ("approved", "t edited"))

    def test_last_look_skipped_when_approved_by_hand(self):
        b = {"kind": "flow", "date": "d", "text": "t", "extra": {}}
        read = mock.Mock()
        self.assertTrue(x_post._last_look(b, {"mode": "approve"}, None, read=read))
        read.assert_not_called()


class PostSpacing(unittest.TestCase):
    """Posts go out GAP_MIN apart: X halves the score of each extra post
    from one account in the same feed load."""

    def _r2(self, keys):
        import r2_sync

        store = set(keys)
        return store, (
            mock.patch.object(r2_sync, "list_keys", lambda p: sorted(store)),
            mock.patch.object(r2_sync, "put_json", lambda k, o: store.add(k)),
            mock.patch.object(r2_sync, "delete", lambda k: store.discard(k)),
        )

    def _wait(self, keys, rows=(), run="9"):
        c = Clock()
        store, patches = self._r2(keys(c) if callable(keys) else keys)
        queued = []
        with patches[0], patches[1], patches[2]:
            got = x_post.wait_for_turn(run, rows, queued.append, sleep=c.sleep, clock=c)
        return got, c, store, queued

    def test_free_slot_posts_now(self):
        got, c, store, queued = self._wait([])
        self.assertEqual(got, f"social_claims/{int(c())}_9.json")
        self.assertIn(got, store)
        self.assertEqual(queued, [])

    def test_waits_a_gap_after_the_last_post(self):
        gap = x_post.GAP_MIN * 60
        got, c, _, queued = self._wait(lambda c: [f"social_claims/{int(c()) - 600}_5.json"])
        self.assertEqual(queued, [1_000_000 - 600 + gap])
        self.assertGreaterEqual(c(), 1_000_000 - 600 + gap)
        self.assertTrue(got.endswith("_9.json"))

    def test_post_log_counts_too(self):
        ts = x_post.datetime.fromtimestamp(1_000_000 - 60, x_post.UTC).isoformat()
        _, c, _, queued = self._wait([], rows=[{"ts": ts}])
        self.assertEqual(len(queued), 1)

    def test_same_moment_race_goes_to_the_earlier_claim(self):
        # a rival claimed the same second; its run id sorts first
        got, c, store, _ = self._wait(lambda c: [f"social_claims/{int(c())}_1.json"], run="9")
        self.assertGreaterEqual(c(), 1_000_000 + x_post.GAP_MIN * 60)
        self.assertTrue(got.endswith("_9.json"))

    def test_too_long_a_queue_drops_the_post(self):
        far = 1_000_000 + x_post.MAX_QUEUE_MIN * 60
        got, c, store, _ = self._wait([f"social_claims/{far}_5.json"])
        self.assertIsNone(got)
        self.assertEqual(c(), 1_000_000)  # gave up without waiting

    def test_schedule_slots_are_an_hour_apart(self):
        import re

        here = os.path.dirname(os.path.abspath(__file__))
        with open(os.path.join(here, "cloudflare-worker", "worker.js"), encoding="utf-8") as fh:
            js = fh.read()
        table = js[js.index("const SOCIAL_SCHEDULE") :]
        table = table[: table.index("];")]
        slots = re.findall(r'at: "(\d\d):(\d\d)", days: \[([\d, ]+)\]', table)
        self.assertGreaterEqual(len(slots), 9)
        for day in range(1, 6):
            mins = sorted(
                int(h) * 60 + int(m)
                for h, m, ds in slots
                if str(day) in ds.replace(" ", "").split(",")
            )
            gaps = [b - a for a, b in itertools.pairwise(mins)]
            self.assertTrue(all(g >= 60 for g in gaps), (day, mins))


class EarningsCards(unittest.TestCase):
    """The earnings cards use the site's comparison: the report-day priced
    move (implied_event) vs the average past move (fair_move)."""

    EDGE = {
        "names": [
            # raw 8 vs median 4 looks rich; event 6 vs mean 5.5 is fair
            {
                "t": "AAA",
                "date": "2099-01-05",
                "session": "AMC",
                "implied": 8.0,
                "realized_med": 4.0,
                "implied_event": 6.0,
                "fair_move": 5.5,
                "n_reports": 8,
            },
            {
                "t": "BBB",
                "date": "2099-01-05",
                "session": "BMO",
                "implied": 5.0,
                "realized_med": 4.5,
                "implied_event": 4.0,
                "fair_move": 2.0,
                "n_reports": 8,
            },
            # one report dominates the average: no rich/cheap call
            {
                "t": "CCC",
                "date": "2099-01-05",
                "session": "BMO",
                "implied_event": 9.0,
                "fair_move": 3.0,
                "fair_move_dominated": True,
            },
            # no event-only read: left off
            {"t": "DDD", "date": "2099-01-05", "implied": 7.0, "realized_med": 2.0},
        ]
    }

    def _cards(self):
        import social_cards

        return social_cards

    def test_preview_card_ranks_by_event_vs_mean(self):
        sc = self._cards()
        seen = {}

        def fake_table(fname, kicker, title, subtitle, cols, rows, footer, colors=None):
            seen.update(title=title, subtitle=subtitle, rows=rows, cols=cols)
            return "x.png"

        with (
            mock.patch.object(sc, "_load", return_value=self.EDGE),
            mock.patch.object(sc, "table_card", side_effect=fake_table),
        ):
            _, alt, meta = sc.earnings_preview_card("2099-01-01")
        self.assertEqual([r[0] for r in seen["rows"]], ["BBB", "AAA"])
        self.assertEqual(seen["rows"][0][2:5], ["±4.0%", "±2.0%", "2.0x"])
        self.assertEqual(seen["rows"][1][2:5], ["±6.0%", "±5.5%", "1.1x"])
        self.assertIn("average move", seen["subtitle"])
        self.assertIn("typical past move", alt)
        self.assertNotIn("_cmp", meta["names"][0])

    def test_receipt_grades_against_event_move_and_skips_legacy(self):
        import pandas as pd

        sc = self._cards()
        posted = [
            {
                "t": "AAA",
                "date": "2099-01-05",
                "session": "BMO",
                "implied_event": 6.0,
                "fair_move": 5.5,
                "implied": 8.0,
                "realized_med": 4.0,
            },
            # legacy preview: raw read only, not graded
            {
                "t": "BBB",
                "date": "2099-01-05",
                "session": "BMO",
                "implied": 8.0,
                "realized_med": 4.0,
            },
        ]
        idx = pd.to_datetime(["2099-01-02", "2099-01-05"])
        px = pd.DataFrame(
            {("Close", "AAA"): [100.0, 107.0], ("Close", "BBB"): [50.0, 60.0]}, index=idx
        )
        seen = {}

        def fake_table(fname, kicker, title, subtitle, cols, rows, footer, colors=None):
            seen["rows"] = rows
            return "x.png"

        fake_yf = mock.MagicMock()
        fake_yf.download.return_value = px
        with (
            mock.patch.object(sc, "_social_log", return_value=[]),
            mock.patch.object(sc, "_posted_previews", return_value=posted),
            mock.patch.object(sc, "_load", return_value={"names": []}),
            mock.patch.object(sc, "table_card", side_effect=fake_table),
            mock.patch.dict(sys.modules, {"yfinance": fake_yf}),
        ):
            _, _, meta = sc.receipt_card()
        self.assertEqual([r[0] for r in seen["rows"]], ["AAA"])
        # +7% vs a ±6% report-day priced move (the raw ±8% would say "inside")
        self.assertEqual(seen["rows"][0][2:6], ["±6.0%", "±5.5%", "+7.0%", "Bigger than priced"])
        self.assertEqual(meta["beat"], 1)


if __name__ == "__main__":
    unittest.main()
