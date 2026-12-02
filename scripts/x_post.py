#!/usr/bin/env python3
"""x_post.py — publish a TickerDesk card to X.

    python scripts/x_post.py KIND [--date YYYY-MM-DD] [--dry-run]
                                  [--scheduled] [--bundle-out F | --bundle F]

KIND: callouts flow earnings_week earnings_preview earnings_receipt
      stockbee qm levels weekly_recap

Builds the card (social_cards.py) and caption from the site's own JSON,
then posts image + caption + alt text to X via the API (OAuth 1.0a user
context, credentials from env: X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN,
X_ACCESS_SECRET).

Two-step use (what the workflow does, so a reviewer approves exactly
what gets posted):
    --dry-run --bundle-out post.json   render + caption + gate, no post
    --bundle post.json                 post that exact bundle

Publishing gate (every run):
  BLOCK  (never posts)  empty card, stale source data on a scheduled
         run, not a trading session, identical caption already posted
  REVIEW (shown in Slack) unusual but real numbers: huge prints, 20%+
         priced moves, a high expected move. Posts on the timer in auto
         mode.
  HOLD   (needs a human) the numbers may be wrong or the post repeats a
         recent one: 1000%+ peaks, penny entries, split-sized moves,
         stale data on a manual run, a caption that reads almost like a
         recent post. Waits for Approve even in auto mode.
  With SOCIAL_AUTO != 1 every post waits for Approve.

Built for how X ranks posts:
  - the link goes in a reply under the post, not in the post: a link
    click scores below a plain click and sends readers off X
  - SOCIAL_AUTO=1: a draft with nothing on hold posts by itself
    SOCIAL_VETO_MIN (30) minutes after it lands in Slack unless someone
    rejects it
  - posts go out at least SOCIAL_GAP_MIN (60) minutes apart: each extra
    post from one account in the same feed load scores half. Approving
    several drafts at once queues them instead of posting them together.

Safety:
  - identity check: the credentials must belong to X_EXPECTED_HANDLE
    (default tickerdeskio) or nothing is posted
  - one post per (kind, date): data/social_posts/ holds one record per
    post (older posts: data/social_log.jsonl)
  - SOCIAL_PAUSE=1 (repo variable) stops all posting
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.parse
from datetime import UTC, datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
_BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _BASE)
from social_cards import (
    KINDS,
    SOCIAL_POSTS,
    _day_label,
    _pct,
    social_log_rows,
)

import earnings_move_math as EM

EXPECTED = os.environ.get("X_EXPECTED_HANDLE", "tickerdeskio").lower()

# A draft approved this long after it was rendered is not posted: the
# numbers are a session old. 14h lets an evening draft (8:15 PM) be
# approved the next morning (by ~10:15 AM); four Oct 6-7 approvals made
# the morning after were lost to the old 12h window.
BUNDLE_MAX_H = 14


def _env_int(name, default):
    try:
        return int(os.environ.get(name) or default)
    except ValueError:
        return default


# Auto mode (SOCIAL_AUTO=1): a draft with no HOLD note posts this many minutes after
# it lands in Slack unless someone rejects it ("Post now" skips the wait).
VETO_MIN = _env_int("SOCIAL_VETO_MIN", 30)
# Minimum time between two TickerDesk posts. X halves the score of each
# extra post from the same account in one feed load, so drafts approved
# together go out one per gap instead of seconds apart (Oct 23: two posts
# 4s apart). A post that would wait longer than MAX_QUEUE_MIN is dropped.
GAP_MIN = _env_int("SOCIAL_GAP_MIN", 60)
MAX_QUEUE_MIN = 180
CLAIMS = "social_claims/"  # R2: <epoch>_<run>.json, one per post sent
# A caption this similar (3-word shingles) to a post from the last 30
# days needs a human look: X's spam filters group near-duplicate posts.
# Normal day-to-day drafts of one kind scored at most 0.51 (Oct-Dec 2026).
NEAR_DUP = 0.6


def _plus_min(iso, minutes):
    """ISO time `minutes` after `iso` (after now if iso is missing/bad)."""
    try:
        dt = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        dt = datetime.now(UTC)
    return (dt + timedelta(minutes=minutes)).isoformat(timespec="seconds")


def _et_clock(iso):
    """'9:15 PM ET' for an ISO time (Slack status lines)."""
    try:
        from zoneinfo import ZoneInfo

        dt = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        return f"{dt.astimezone(ZoneInfo('America/New_York')):%I:%M %p}".lstrip("0") + " ET"
    except Exception:
        return str(iso)


def approve_by(rendered_iso):
    """Deadline for approving a draft, as ET text for the Slack message."""
    try:
        from zoneinfo import ZoneInfo

        dt = datetime.fromisoformat(rendered_iso.replace("Z", "+00:00"))
        dt = (dt + timedelta(hours=BUNDLE_MAX_H)).astimezone(ZoneInfo("America/New_York"))
        return f"{dt:%I:%M %p %a}".lstrip("0") + " ET"
    except Exception:
        return f"{BUNDLE_MAX_H}h after render"


ET = timezone(timedelta(hours=-4))

# Where each post sends people. api.tickerdesk.io/go/<kind> 302s to the
# matching tab with UTM tags (worker.js), so clicks are attributable per
# content type and the link in the post stays short and readable.
LINK = "api.tickerdesk.io/go/{kind}"


def link(kind):
    return LINK.format(kind=kind)


def _now_et():
    # ET offset via zoneinfo when available (handles EST in winter).
    try:
        from zoneinfo import ZoneInfo

        return datetime.now(ZoneInfo("America/New_York"))
    except Exception:
        return datetime.now(ET)


def _log_rows():
    return social_log_rows()


def _posted(kind, date):
    for r in _log_rows():
        if r.get("kind") == kind and r.get("date") == date and r.get("tweet_id"):
            return r
    return None


# ----------------------------------------------------------- length

_URL = re.compile(r"(https?://\S+|\b[\w.-]+\.(?:io|com)(?:/\S*)?)")


def x_len(text):
    """Length as X counts it: every link is 23 characters."""
    return len(_URL.sub("x" * 23, text))


# X rejects posts with more than one cashtag (HTTP 403, "Posts are
# limited to a maximum of one cashtag"). A cashtag is $ + letters —
# $14.6M / $1070C start with a digit and are left alone.
_CASHTAG = re.compile(r"\$([A-Za-z][A-Za-z.]{0,5})(?![A-Za-z0-9])")


def cashtags(text):
    return _CASHTAG.findall(text)


def limit_cashtags(text, keep=1):
    """Keep the $ on the first `keep` cashtags, plain ticker after."""
    n = [0]

    def sub(m):
        n[0] += 1
        return m.group(0) if n[0] <= keep else m.group(1)

    return _CASHTAG.sub(sub, text)


def _fit(head, items, tail):
    """head + as many item lines as fit in 280 (X-weighted) + tail."""
    keep = list(items)
    while keep:
        text = "\n".join(head + keep + tail)
        if x_len(text) <= 280:
            return text
        keep.pop()
    return "\n".join(head + tail)


def _tags(tickers, text, n=1):
    tags = []
    for t in tickers:
        tag = "$" + t
        if tag not in tags and tag not in text:
            tags.append(tag)
    tagline = " ".join(tags[:n])
    if tagline and x_len(text) + 2 + len(tagline) <= 280:
        return text + "\n\n" + tagline
    return text


# ----------------------------------------------------------- captions


def callouts_caption(f):
    day, top = f["day"], f["top"]
    head = [f"Options callouts: how they did ({_day_label(day['date'])})", ""]
    items = [
        f"{t['label']}: ${t['entry']:.2f} → ${t['peak']:.2f} ({_pct(t['peak_pct'])})"
        for t in top[:3]
    ]
    # hit counts are out of callouts with an entry price; "latest" is the
    # median close of callouts still being tracked (finished ones differ)
    tracked = day.get("tracked", day["n"])
    latest = day.get("median_latest_pct", day.get("median_last_pct"))
    tail = [
        "",
        (
            f"{day['hit_100']} of {tracked} hit +100% at peak. Median "
            f"peak {_pct(day['median_peak_pct'])}, median latest close "
            f"{_pct(latest)}."
        ),
    ]
    text = _fit(head, items, tail)
    return _tags([t["ticker"] for t in top], text)


def flow_caption(f):
    head = [
        f"Unusual options activity, midday {_day_label(f['day'])}",
        "",
        "Biggest premium with volume 2x+ open interest:",
    ]
    calls = [b for b in f["body"] if b[1] == "Calls"]
    puts = [b for b in f["body"] if b[1] == "Puts"]
    order = [b for pair in zip(calls, puts) for b in pair]
    order += [b for b in calls + puts if b not in order]
    items = [f"${b[0]}: {b[2]} ({b[4]} OI)" for b in order]
    tail = ["", "Buy/sell side not classified: size + newness, not direction."]
    return _fit(head, items, tail)


def earnings_week_caption(f):
    by_day = {}
    for b in f["body"]:
        by_day.setdefault(b[1].split()[0], []).append("$" + b[0])
    head = [f"Earnings this week (week of {_day_label(f['week_of'])})", ""]
    items = [f"{d}: {' '.join(t)}" for d, t in by_day.items()]
    return _fit(
        head,
        items,
        ["", "Card: priced move vs each stock's typical past move, plus 1M/YTD/1Y."],
    )


def _preview_lead(names):
    # The site's comparison: event-only priced move vs MEAN past move.
    calls = [c["call"] for c in map(EM.priced_vs_typical, names) if c]
    rich = calls.count("rich")
    cheap = calls.count("cheap")
    if rich >= max(2, len(calls) // 2):
        return "Options are pricing bigger-than-usual earnings moves."
    if cheap >= max(2, len(calls) // 2):
        return "Options are pricing smaller moves than these stocks typically make on earnings."
    return "Priced move vs typical past move for these reports."


def earnings_preview_caption(f):
    head = [_preview_lead(f["names"]), ""]

    def when(n):
        dt = datetime.strptime(n["date"], "%Y-%m-%d")
        return f"{dt:%a} {n.get('session') or ''}".strip()

    items = [
        f"${n['t']} ({when(n)}): ±{c['priced']:.1f}% priced vs ±{c['typical']:.1f}% typical"
        for n in f["names"]
        if (c := EM.priced_vs_typical(n))
    ]
    # A real question people can answer with a call of their own: X weighs
    # a reply about 5x a repost, and a like barely at all.
    return _fit(
        head,
        items,
        ["", "Which one moves more than priced? We'll post the actual moves after they report."],
    )


def earnings_receipt_caption(f):
    n = len(f["body"])
    head = [f"Earnings receipts: {f['beat']} of {n} moved more than options priced.", ""]
    items = [f"${b[0]}: priced {b[2]}, moved {b[4]}" for b in f["body"]]
    return _fit(head, items, ["", "Every preview gets a receipt, hits and misses."])


def momentum_caption(f):
    title = {"stockbee": "Biggest 5-day gainers", "qm": "Strongest 1-month gainers"}[f["which"]]
    new = f.get("new") or []
    head = [
        f"{title} ({_day_label(f['date'])})",
        f"{f['count']} names on the list, {len(new)} new this week.",
        "",
    ]
    items = [
        f"${b[0].replace('  NEW', '')} {b[2]}" + (" (new)" if b[0].endswith("NEW") else "")
        for b in f["body"][:8]
    ]
    return _fit(head, items, ["", "Past strength, not picks."])


def levels_caption(f):
    base = datetime.strptime(f["base"], "%Y-%m-%d")
    head = [
        f"SPY & QQQ trading roadmap for {_day_label(f['day'])}",
        f"Based on {base:%A}'s close:",
        "",
    ]
    items = []
    for b in f["body"]:
        items.append(
            f"${b[0]} {b[1].lstrip('$')} · expected move "
            f"{b[2].split(' ')[0]} ({b[3]}) · walls {b[4]}"
        )
    gam = sorted({b[6].lower() for b in f["body"]})
    tail = [
        "",
        "Estimated dealer gamma: "
        + "/".join(gam)
        + (
            " (tends to dampen moves)"
            if gam == ["positive"]
            else " (tends to amplify moves)"
            if gam == ["negative"]
            else ""
        ),
    ]
    if f.get("check"):
        tail.append(f"{base:%a} check: " + "; ".join(f["check"]))
    return _fit(head, items, tail)


def weekly_recap_caption(f):
    best = sorted((t for d in f["days"] for t in d.get("top") or []), key=lambda t: -t["peak_pct"])[
        :3
    ]
    head = [
        f"This week's options callouts, all {f['n']} of them:",
        "",
        f"{f['hit_50']} hit +50% at peak",
        f"{f['hit_100']} hit +100% at peak",
        "",
    ]
    items = [f"{t['label']} {_pct(t['peak_pct'])}" for t in best]
    return _fit(
        head,
        ["Best:"] + items if items else [],
        ["", "Peak = best exit available, not typical."],
    )


# ------------------------------------------------------------- replies
# The site link goes in a reply under the post, not in the post itself:
# in X's ranking a link click scores 0.2 (below a plain click or dwell)
# and sends the reader off X before they reply or quote. Each reply names
# its day so no two replies read the same (X groups repeated text as spam).


def _d(iso):
    return _day_label(iso) if iso else "today"


REPLIES = {
    "callouts": lambda f: (
        f"All {f['day']['n']} callouts from {_d(f['day']['date'])}, "
        f"winners and losers: {link('callouts')}"
    ),
    "flow": lambda f: (
        f"Every flagged print from {_d(f.get('day'))}, calls and puts: {link('flow')}"
    ),
    "earnings_week": lambda f: (
        f"Priced vs typical moves for the week of {_d(f.get('week_of'))}: {link('earnings_week')}"
    ),
    "earnings_preview": lambda f: (
        f"Priced vs typical moves for every upcoming report ({_d(f.get('date'))}): "
        f"{link('earnings_preview')}"
    ),
    "earnings_receipt": lambda f: (
        f"All receipts next to their previews ({_d(f.get('date'))}): {link('earnings_receipt')}"
    ),
    "stockbee": lambda f: (
        f"All {f['count']} names on the {_d(f.get('date'))} list: {link('stockbee')}"
    ),
    "qm": lambda f: f"All {f['count']} names on the {_d(f.get('date'))} list: {link('qm')}",
    "levels": lambda f: f"Full SPY & QQQ roadmap for {_d(f.get('day'))}: {link('levels')}",
    "weekly_recap": lambda f: (
        f"All {f['n']} callouts from the week ending {_d(f.get('date'))}, "
        f"winners and losers: {link('weekly_recap')}"
    ),
}


def reply_text(kind, f):
    """The reply that carries the site link. Never fails the render: a
    missing field falls back to a plain link line."""
    try:
        return REPLIES[kind](f)
    except KeyError, TypeError, ValueError:
        return f"Full list: {link(kind)}"


CAPTIONS = {
    "callouts": callouts_caption,
    "flow": flow_caption,
    "earnings_week": earnings_week_caption,
    "earnings_preview": earnings_preview_caption,
    "earnings_receipt": earnings_receipt_caption,
    "stockbee": momentum_caption,
    "qm": momentum_caption,
    "levels": levels_caption,
    "weekly_recap": weekly_recap_caption,
}


def _post_date(kind, f):
    if kind == "callouts":
        return f.get("day", {}).get("date")
    return f.get("date") or f.get("day") or f.get("week_of")


# What each kind stores in the post log beyond the basics — the
# follow-up posts (receipts, levels check) read these back.
def _log_extra(kind, f):
    if kind == "earnings_preview":
        return {
            "names": [
                {
                    k: n.get(k)
                    for k in (
                        "t",
                        "date",
                        "session",
                        "implied",
                        "implied_event",
                        "fair_move",
                        "fair_move_dominated",
                        "realized_med",
                        "n_reports",
                    )
                }
                for n in f["names"]
            ]
        }
    if kind == "earnings_receipt":
        return {"keys": f["keys"]}
    if kind == "levels":
        return {"em": f["em"], "base": f["base"]}
    return {}


# ------------------------------------------------------------- gate

SESSION_KINDS = {
    "callouts",
    "flow",
    "levels",
    "stockbee",
    "qm",
    "earnings_receipt",
    "earnings_preview",
    "weekly_recap",
}


def _age_h(iso):
    try:
        dt = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        return (datetime.now(UTC) - dt).total_seconds() / 3600
    except Exception:
        return None


def _money(s):
    """'$12.3M' -> 12.3e6 (card strings back to numbers)."""
    m = re.match(r"\$([\d.]+)([KMB]?)", s or "")
    if not m:
        return 0
    return float(m.group(1)) * {"": 1, "K": 1e3, "M": 1e6, "B": 1e9}[m.group(2)]


def _shingles(text, k=3):
    w = re.findall(r"[a-z0-9$%.+±→/-]+", text.lower())
    return {tuple(w[i : i + k]) for i in range(max(1, len(w) - k + 1))}


def similarity(a, b):
    """Share of 3-word runs two captions have in common (0..1)."""
    sa, sb = _shingles(a), _shingles(b)
    return len(sa & sb) / max(1, len(sa | sb))


def near_duplicate(text, rows, days=30):
    """The most similar post from the last `days` days, if it is at least
    NEAR_DUP alike: (score, row). Post records keep their text since
    2026-12; older ones only have a hash and are skipped."""
    best = None
    for r in rows:
        age = _age_h(r.get("ts"))
        if not r.get("text") or age is None or age > days * 24:
            continue
        s = similarity(text, r["text"])
        if s >= NEAR_DUP and (best is None or s > best[0]):
            best = (s, r)
    return best


def gate(kind, f, text, scheduled, reply=""):
    """(blocks, review, hold). blocks stop the post. review notes flag
    something unusual but real; in auto mode the draft still posts on
    the timer. hold notes (also listed in review) mean the numbers may
    be wrong or the post repeats a recent one: those drafts wait for a
    person even in auto mode."""
    blocks, review, hold = [], [], []
    today = _now_et().date()
    try:
        import exchange_calendar as xc

        session_today = xc.is_session(today)
    except Exception:
        session_today = today.weekday() < 5
    body = f.get("body") or f.get("top") or f.get("days")
    if not body:
        blocks.append("card has no rows")
    if kind in SESSION_KINDS and not session_today and scheduled:
        blocks.append(f"{today} is not a trading session")

    # freshness — strict on scheduled runs, advisory on manual ones
    stale = []
    t = today.isoformat()
    if kind == "flow":
        if f.get("day") != t:
            stale.append(f"flow list is for {f.get('day')}, not {t}")
        a = _age_h(f.get("generated"))
        if a is not None and a > 2:
            stale.append(f"flow list is {a:.1f}h old")
    elif kind == "callouts" and f["day"]["date"] != t:
        stale.append(f"latest callout day is {f['day']['date']}, not {t}")
    elif kind in ("stockbee", "qm") and f.get("date") != t:
        stale.append(f"latest {kind} run is {f.get('date')}, not {t}")
    elif kind == "levels":
        try:
            import exchange_calendar as xc

            want = xc.previous_session(today).isoformat()
        except Exception:
            want = None
        if want and f.get("base") != want:
            stale.append(f"prices are from {f.get('base')}, expected {want}")
        if any(b[2] == "—" for b in f["body"]):
            stale.append("expected move missing")
    elif kind == "weekly_recap" and f.get("date") != t:
        stale.append(f"latest callout day is {f.get('date')}, not {t}")
    elif kind == "earnings_preview":
        if min(n["date"] for n in f["names"]) <= t:
            stale.append("preview includes names already reporting today")
    (blocks if scheduled else hold).extend(stale)

    # outliers worth a human look before they go out under the brand
    if kind == "flow":
        for b in f["body"]:
            if _money(b[2]) >= 50e6:
                review.append(
                    f"{b[0]} {b[2]} premium — check it isn't a "
                    "spread, roll or hedge before calling it "
                    "unusual"
                )
    if kind in ("callouts", "weekly_recap"):
        tops = (
            f["top"][:3]
            if kind == "callouts"
            else sorted(
                (t for d in f["days"] for t in d.get("top") or []), key=lambda t: -t["peak_pct"]
            )[:3]
        )
        for tp in tops:
            if tp["peak_pct"] >= 1000:
                hold.append(f"{tp['label']} peak {tp['peak_pct']:.0f}%")
            if tp["entry"] < 0.10:
                hold.append(
                    f"{tp['label']} entry ${tp['entry']:.2f} (penny option: % gains overstate)"
                )
    if kind == "earnings_preview":
        for n in f["names"]:
            c = EM.priced_vs_typical(n)
            if c and (c["priced"] >= 20 or c["ratio"] >= 3):
                review.append(
                    f"{n['t']} priced move ±{c['priced']:.1f}% vs "
                    f"±{c['typical']:.1f}% typical past move"
                )
    if kind == "earnings_receipt":
        for b in f["body"]:
            if abs(float(b[4].rstrip("%"))) >= 25:
                hold.append(f"{b[0]} moved {b[4]} — confirm no split/bad print")
    if kind in ("stockbee", "qm"):
        for b in f["body"]:
            if float(b[2].strip("+%")) >= 300:
                hold.append(f"{b[0]} {b[2]} — confirm no split/reverse split")
    if kind == "levels":
        for b, pct in zip(f["body"], f["em"].values()):
            if pct and pct > 2:
                review.append(f"{b[0]} expected move {pct}% looks high")

    # identical caption already posted (any kind, any date)
    rows = _log_rows()
    h = hashlib.sha1(text.encode("utf-8")).hexdigest()
    if any(r.get("text_sha1") == h for r in rows):
        blocks.append("identical caption already posted")
    else:
        dup = near_duplicate(text, rows)
        if dup:
            hold.append(
                f"reads {dup[0]:.0%} like the {dup[1].get('kind')} post from "
                f"{dup[1].get('date')} (X groups near-duplicate posts as spam)"
            )
    if x_len(text) > 280:
        blocks.append(f"caption too long ({x_len(text)})")
    if x_len(reply) > 280:
        blocks.append(f"link reply too long ({x_len(reply)})")
    return blocks, hold + review, hold


# ----------------------------------------------------------- posting


def _clients():
    import tweepy

    keys = [
        os.environ.get(k, "")
        for k in ("X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET")
    ]
    if not all(keys):
        return None, None
    client = tweepy.Client(
        consumer_key=keys[0],
        consumer_secret=keys[1],
        access_token=keys[2],
        access_token_secret=keys[3],
    )
    auth = tweepy.OAuth1UserHandler(keys[0], keys[1], keys[2], keys[3])
    return client, tweepy.API(auth)


def _gh_out(**kv):
    p = os.environ.get("GITHUB_OUTPUT")
    if p:
        with open(p, "a", encoding="utf-8") as f:
            f.writelines(f"{k}={v}\n" for k, v in kv.items())


def _summary(md):
    p = os.environ.get("GITHUB_STEP_SUMMARY")
    if p:
        with open(p, "a", encoding="utf-8") as f:
            f.write(md + "\n")


def _card_url(path):
    """Upload the card to R2 (cards/<run>_<name>.png) so Slack and the
    run summary can show it inline via api.tickerdesk.io/cards/. The run
    id in the name keeps every uploaded card immutable (no stale cache
    when a card is re-rendered). Best effort: None if it can't upload."""
    run = os.environ.get("GITHUB_RUN_ID")
    if not (run and os.environ.get("CLOUDFLARE_API_TOKEN")):
        return None
    try:
        import r2_sync

        name = f"{run}_{os.path.basename(path)}"
        _, err = r2_sync.put_key(path, "cards/" + name)
        if err:
            print("card upload failed:", err)
            return None
        return "https://api.tickerdesk.io/cards/" + name
    except Exception as e:
        print("card upload failed:", str(e)[:120])
        return None


def _slack_esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _run_url():
    return (
        f"{os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/"
        f"{os.environ.get('GITHUB_REPOSITORY', '')}/actions/runs/"
        f"{os.environ.get('GITHUB_RUN_ID', '')}"
    )


def review_blocks(rec, buttons, footer=None):
    """Slack blocks for a review draft. Same layout as reviewBlocks() in
    worker.js (which re-renders it after clicks) — keep the two in step."""
    blocks = [
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": f"*{rec['kind']}* · {rec['date']}: {rec['status_line']}",
            },
        }
    ]
    if rec.get("review"):
        blocks.append(
            {
                "type": "section",
                "text": {
                    "type": "mrkdwn",
                    "text": (
                        "*Unusual, but posting unless you reject:*\n"
                        if rec.get("mode") == "veto"
                        else "*Check before approving:*\n"
                    )
                    + "\n".join(f"• {_slack_esc(m)}" for m in rec["review"]),
                },
            }
        )
    edited = (
        f"\n_Edited by <@{rec['edited_by']}> · {x_len(rec['text'])}/280_"
        if rec.get("edited_by")
        else ""
    )
    blocks.append(
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": "```" + _slack_esc(rec["text"]) + "```" + edited},
        }
    )
    if rec.get("reply"):
        blocks.append(
            {
                "type": "section",
                "text": {
                    "type": "mrkdwn",
                    "text": "*Reply under it, with the link:*\n```"
                    + _slack_esc(rec["reply"])
                    + "```",
                },
            }
        )
    if rec.get("card_url"):
        blocks.append(
            {
                "type": "image",
                "image_url": rec["card_url"],
                "alt_text": (rec.get("alt") or rec["kind"])[:1900],
            }
        )
    if buttons:
        blocks.append(
            {
                "type": "actions",
                "elements": [
                    {
                        "type": "button",
                        "action_id": "td_approve",
                        "style": "primary",
                        "text": {
                            "type": "plain_text",
                            "text": "Post now" if rec.get("mode") == "veto" else "Approve Post",
                        },
                        "value": rec["run_id"],
                    },
                    {
                        "type": "button",
                        "action_id": "td_edit",
                        "text": {"type": "plain_text", "text": "Edit Caption"},
                        "value": rec["run_id"],
                    },
                    {
                        "type": "button",
                        "action_id": "td_reject",
                        "style": "danger",
                        "text": {"type": "plain_text", "text": "Reject"},
                        "value": rec["run_id"],
                    },
                ],
            }
        )
    ctx = ([footer] if footer else []) + [f"<{rec['run_url']}|Open the run>"]
    blocks.append({"type": "context", "elements": [{"type": "mrkdwn", "text": "  ·  ".join(ctx)}]})
    return blocks


def _slack_api(method, body):
    """Slack Web API with the TickerDesk Preview bot token. Best effort."""
    tok = os.environ.get("SLACK_BOT_TOKEN")
    if not tok:
        return None
    import urllib.request

    req = urllib.request.Request(
        "https://slack.com/api/" + method,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": "Bearer " + tok,
            "Content-Type": "application/json; charset=utf-8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            j = json.loads(r.read())
        if not j.get("ok"):
            print(f"slack {method} failed:", j.get("error"))
        return j
    except Exception as e:
        print(f"slack {method} failed:", str(e)[:120])
        return None


REVIEW_KEY = "social_reviews/{run}.json"


def slack_review(b, card_url):
    """Interactive draft in #social-review-tickerdesk: Approve Post / Edit
    Caption / Reject (handled by the worker's /slack/interact). Saves the
    review record to R2 so the worker can update it and the post job can
    pick up an edited caption. Returns False if the bot isn't set up (the
    caller then falls back to the one-way webhook preview)."""
    channel = os.environ.get("SLACK_REVIEW_CHANNEL")
    run = os.environ.get("GITHUB_RUN_ID")
    if not (os.environ.get("SLACK_BOT_TOKEN") and channel and run):
        return False
    if b["blocks"]:
        _slack_api(
            "chat.postMessage",
            {
                "channel": channel,
                "text": f"Not posting {b['kind']} {b['date']}",
                "blocks": [
                    {
                        "type": "section",
                        "text": {
                            "type": "mrkdwn",
                            "text": f"Not posting *{b['kind']}* · {b['date']} (publishing "
                            "gate):\n" + "\n".join(f"• {_slack_esc(m)}" for m in b["blocks"]),
                        },
                    },
                    {
                        "type": "context",
                        "elements": [{"type": "mrkdwn", "text": f"<{_run_url()}|Open the run>"}],
                    },
                ],
            },
        )
        return True
    dry = os.environ.get("SOCIAL_DRY_RUN") == "true"
    auto = os.environ.get("SOCIAL_AUTO") == "1" and not b.get("hold") and not dry
    post_at = None
    if dry:
        status, line = "dry_run", "DRY RUN (preview only, won't post)"
    elif auto:
        # Clean draft in auto mode: the post job waits until post_at, then
        # posts unless the record says rejected (worker.js rejectFlow).
        post_at = _plus_min(b.get("rendered"), VETO_MIN)
        status, line = "pending", f"posts at {_et_clock(post_at)} unless you reject it"
    else:
        status = "pending"
        line = "waiting for your approval · approve by " + approve_by(b.get("rendered"))
    rec = {
        "run_id": run,
        "kind": b["kind"],
        "date": b["date"],
        "text": b["text"],
        "reply": b.get("reply"),
        "alt": b["alt"],
        "review": b["review"],
        "card_url": card_url,
        "run_url": _run_url(),
        "channel": channel,
        "rendered": b.get("rendered"),
        "mode": "veto" if auto else "approve",
        "post_at": post_at,
        "status": status,
        "status_line": line,
    }
    j = _slack_api(
        "chat.postMessage",
        {
            "channel": channel,
            "text": f"{b['kind']} {b['date']}: {rec['status_line']}",
            "blocks": review_blocks(rec, buttons=rec["status"] == "pending"),
        },
    )
    if not (j and j.get("ok")):
        return False
    rec["channel"], rec["ts"] = j["channel"], j["ts"]
    try:
        import r2_sync

        r2_sync.put_json(REVIEW_KEY.format(run=run), rec)
    except Exception as e:
        print("review record not saved:", str(e)[:120])
    print("slack review posted")
    if rec["status"] == "pending":
        supersede_older(b["kind"], run)
    return True


def supersede_older(kind, run):
    """A newer draft of the same kind replaces older undecided ones, and a
    draft of any kind past BUNDLE_MAX_H is closed as expired: cancel their
    waiting runs and mark their Slack drafts. Without this an unanswered
    draft would sit open with live buttons (GitHub keeps approvals 30
    days; a weekly kind is only superseded a week later)."""
    tok = os.environ.get("GITHUB_TOKEN")
    repo = os.environ.get("GITHUB_REPOSITORY")
    if not (tok and repo and os.environ.get("CLOUDFLARE_API_TOKEN")):
        return
    import urllib.request

    import r2_sync

    try:
        keys = r2_sync.list_keys("social_reviews/")
    except Exception as e:
        print("supersede: can't list drafts:", str(e)[:120])
        return
    for key in keys:
        try:
            rec = r2_sync.get_json(key)
        except Exception:
            continue
        if not rec or rec.get("status") != "pending" or str(rec.get("run_id")) == str(run):
            continue
        age = _age_h(rec.get("rendered")) if rec.get("rendered") else None
        expired = age is not None and age > BUNDLE_MAX_H
        if rec.get("kind") != kind and not expired:
            continue
        req = urllib.request.Request(
            f"https://api.github.com/repos/{repo}/actions/runs/{rec['run_id']}/cancel",
            method="POST",
            headers={
                "Authorization": "Bearer " + tok,
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                r.read()
        except Exception as e:  # 409 = already finished: fine
            print(f"supersede: cancel {rec['run_id']}:", str(e)[:80])
        rec["status"] = "expired" if expired and rec.get("kind") != kind else "superseded"
        try:
            r2_sync.put_json(key, rec)
        except Exception:
            pass
        foot = (
            f"Expired: not approved within {BUNDLE_MAX_H}h · not posted"
            if rec["status"] == "expired"
            else "Superseded by a newer draft · not posted"
        )
        rec["status_line"] = foot
        _slack_api(
            "chat.update",
            {
                "channel": rec["channel"],
                "ts": rec["ts"],
                "text": foot,
                "blocks": review_blocks(rec, False, foot),
            },
        )
        print("superseded draft", rec["run_id"])


def _read_review():
    """(record, ok). ok is False when R2 could not be read, which is not
    the same as "no record" (bot not set up): auto mode must not post a
    draft it can't confirm was not rejected."""
    run = os.environ.get("GITHUB_RUN_ID")
    if not (run and os.environ.get("CLOUDFLARE_API_TOKEN")):
        return None, True
    try:
        import r2_sync

        return r2_sync.get_json(REVIEW_KEY.format(run=run)), True
    except Exception as e:
        print("review record unavailable:", str(e)[:120])
        return None, False


def _review_record():
    return _read_review()[0]


def _save_review(rec):
    try:
        import r2_sync

        r2_sync.put_json(REVIEW_KEY.format(run=rec["run_id"]), rec)
    except Exception as e:
        print("review record not saved:", str(e)[:120])


def _review_update(rec, footer, buttons=False):
    if rec and rec.get("ts"):
        _slack_api(
            "chat.update",
            {
                "channel": rec["channel"],
                "ts": rec["ts"],
                "text": footer,
                "blocks": review_blocks(rec, buttons, footer),
            },
        )


def _review_done(rec, footer, thread_text, status=None):
    """After the post job: close out the Slack draft + reply in thread.
    `status` is saved to the record so later clicks get "Already ..."."""
    if not rec:
        return
    rec["status_line"] = footer
    if status and rec.get("run_id"):
        rec["status"] = status
        _save_review(rec)
    if not rec.get("ts"):
        return
    _review_update(rec, footer)
    if thread_text:
        _slack_api(
            "chat.postMessage",
            {"channel": rec["channel"], "thread_ts": rec["ts"], "text": thread_text},
        )


def _ts(iso):
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def wait_for_veto(rec, read=_read_review, sleep=time.sleep, clock=time.time):
    """Auto mode: hold a clean draft until rec['post_at'] so the reviewer
    can reject it in Slack. Returns (record, outcome): "approved" ("Post
    now" clicked), "timeout" (window over, no objection), a final status
    ("rejected", "superseded", "expired"), or "unreadable" (R2 down at
    the deadline: don't post)."""
    deadline = _ts(rec.get("post_at")) or clock()
    ok = True
    while True:
        st = rec.get("status")
        if st == "approved":
            return rec, "approved"
        if st not in ("pending", None):
            return rec, st
        if clock() >= deadline:
            return rec, ("timeout" if ok else "unreadable")
        sleep(max(1, min(30, deadline - clock())))
        fresh, ok = read()
        if fresh:
            rec = fresh


def _claims(r2, run, now, gap_s):
    """Posts sent (or about to be) by other runs, as (epoch, run), from
    R2 social_claims/<epoch>_<run>.json. Prunes claims older than a day."""
    out = []
    for key in r2.list_keys(CLAIMS):
        m = re.match(re.escape(CLAIMS) + r"(\d+)_([\w-]+)\.json$", key)
        if not m:
            continue
        at, who = int(m.group(1)), m.group(2)
        if now - at > 86400:
            r2.delete(key)
        elif who != str(run):
            out.append((at, who))
    return out


def wait_for_turn(run, rows=(), on_queue=None, sleep=time.sleep, clock=time.time):
    """Keep TickerDesk posts GAP_MIN apart. The last post time comes from
    claims in R2 (written just before each post) and the post log. Two
    jobs approved together both write a claim and re-read: the earlier
    (time, run) goes first, the other waits a gap. Returns the claim key
    to post under, or None if the wait would pass MAX_QUEUE_MIN."""
    import r2_sync

    gap = GAP_MIN * 60
    start = clock()
    logged = [t for t in (_ts(r.get("ts")) for r in rows) if t]
    while True:
        now = clock()
        others = _claims(r2_sync, run, now, gap)
        busy = max([at for at, _ in others] + logged, default=None)
        if busy is None or now - busy >= gap:
            mine = f"{CLAIMS}{int(now)}_{run}.json"
            r2_sync.put_json(mine, {"run": str(run), "at": int(now)})
            rivals = _claims(r2_sync, run, now, gap)
            if not any(
                abs(at - int(now)) < gap and (at, who) < (int(now), str(run)) for at, who in rivals
            ):
                return mine
            r2_sync.delete(mine)  # lost a same-moment race: wait behind it
            continue
        go_at = busy + gap
        if go_at - start > MAX_QUEUE_MIN * 60:
            return None
        if on_queue:
            on_queue(go_at)
            on_queue = None
        sleep(max(1, min(60, go_at - now)))


def founder_links(url, tid):
    """Slack links that open X's composer from the reviewer's own account:
    X discounts reach outside the follower graph, and a reply between
    accounts that follow each other gets the biggest bonus in its ranking."""
    reply = f"https://x.com/intent/tweet?in_reply_to={tid}"
    quote = "https://x.com/intent/tweet?url=" + urllib.parse.quote(url, safe="")
    return f"<{reply}|Reply from your account> · <{quote}|Quote it>"


def slack_preview(b, card_url):
    """Post the review preview to #social-review-tickerdesk (incoming
    webhook in SLACK_WEBHOOK_URL). The GitHub app posts the Approve /
    Reject buttons for the same run in that channel. Best effort."""
    hook = os.environ.get("SLACK_WEBHOOK_URL")
    if not hook:
        return
    run_url = (
        f"{os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/"
        f"{os.environ.get('GITHUB_REPOSITORY', '')}/actions/runs/"
        f"{os.environ.get('GITHUB_RUN_ID', '')}"
    )
    kind = f"*{b['kind']}* · {b['date']}"
    if b["blocks"]:
        text = f"Not posting {kind} (publishing gate):\n" + "\n".join(
            f"• {_slack_esc(m)}" for m in b["blocks"]
        )
        blocks = [{"type": "section", "text": {"type": "mrkdwn", "text": text}}]
    else:
        if os.environ.get("SOCIAL_DRY_RUN") == "true":
            status = "DRY RUN (preview only, won't post)"
        elif os.environ.get("SOCIAL_AUTO") == "1" and not b.get("hold"):
            status = "auto-posting (no review flags)"
        else:
            status = "waiting for your approval"
        text = f"{kind}: {status}"
        blocks = [{"type": "section", "text": {"type": "mrkdwn", "text": text}}]
        if b["review"]:
            blocks.append(
                {
                    "type": "section",
                    "text": {
                        "type": "mrkdwn",
                        "text": "*Check before approving:*\n"
                        + "\n".join(f"• {_slack_esc(m)}" for m in b["review"]),
                    },
                }
            )
        blocks.append(
            {
                "type": "section",
                "text": {"type": "mrkdwn", "text": "```" + _slack_esc(b["text"]) + "```"},
            }
        )
        if b.get("reply"):
            blocks.append(
                {
                    "type": "section",
                    "text": {
                        "type": "mrkdwn",
                        "text": "*Reply under it, with the link:*\n```"
                        + _slack_esc(b["reply"])
                        + "```",
                    },
                }
            )
        if card_url:
            blocks.append({"type": "image", "image_url": card_url, "alt_text": b["alt"][:1900]})
    blocks.append(
        {"type": "context", "elements": [{"type": "mrkdwn", "text": f"<{run_url}|Open the run>"}]}
    )
    body = json.dumps({"text": text, "blocks": blocks}).encode("utf-8")
    try:
        import urllib.request

        req = urllib.request.Request(hook, data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as r:
            r.read()
        print("slack preview sent")
    except Exception as e:
        print("slack preview failed:", str(e)[:120])


def render(a):
    path, alt, facts = KINDS[a.kind](a)
    date = _post_date(a.kind, facts)
    text = limit_cashtags(CAPTIONS[a.kind](facts))
    reply = reply_text(a.kind, facts)
    blocks, review, hold = gate(a.kind, facts, text, a.scheduled, reply)
    return {
        "kind": a.kind,
        "date": date,
        "card": path,
        "alt": alt,
        "text": text,
        "reply": reply,
        "blocks": blocks,
        "review": review,
        "hold": hold,
        "extra": _log_extra(a.kind, facts),
        "rendered": datetime.now(UTC).isoformat(timespec="seconds"),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("kind", nargs="?", choices=list(CAPTIONS))
    ap.add_argument("--date")
    ap.add_argument("--source", choices=["posted", "site"])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument(
        "--scheduled", action="store_true", help="strict freshness: stale data blocks the post"
    )
    ap.add_argument("--bundle-out", help="write the rendered post here")
    ap.add_argument("--bundle", help="post this pre-rendered bundle")
    a = ap.parse_args()
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    review = None
    if a.bundle:
        with open(a.bundle, encoding="utf-8") as f:
            b = json.load(f)
        review = _review_record()
        if review and review.get("mode") == "veto" and review.get("status") == "pending":
            print(f"auto mode: posts at {review.get('post_at')} unless rejected in Slack")
            review, outcome = wait_for_veto(review)
            if outcome not in ("approved", "timeout"):
                why = (
                    "couldn't read the Slack decision, so not posting"
                    if outcome == "unreadable"
                    else f"draft {outcome} in Slack"
                )
                print("not posting:", why)
                _summary(f"### {b['kind']} · {b['date']}: not posted\n\n{why}")
                if outcome == "unreadable":
                    _review_done(review, f"Not posted: {why}", None, status="failed")
                return
            # Still "pending" on purpose: Reject keeps working while the
            # post waits its turn (_last_look reads it again before posting).
        if _expired(b, review):
            return
        why = _use_edit(b, review)
        if why:
            _review_done(review, f"Not posted: {why}", f"Not posted: {why}.", status="failed")
            sys.exit("edited caption rejected: " + why)
    else:
        if not a.kind:
            ap.error("kind is required unless --bundle is given")
        try:
            b = render(a)
        except SystemExit as e:
            # Cards raise SystemExit("...") when there's nothing to post
            # (no receipts due, no callout days yet). That's a skip, not
            # a failure — scheduled runs shouldn't page anyone for it.
            if not isinstance(e.code, str):
                raise
            print("nothing to post:", e.code)
            _gh_out(blocked="1", review="0")
            _summary(f"### {a.kind}: nothing to post\n\n{e.code}")
            return
    print("card:", b["card"])
    print("caption (%d chars as X counts):\n%s\n" % (x_len(b["text"]), b["text"]))
    if b.get("reply"):
        print("reply:", b["reply"])
    for m in b["blocks"]:
        print("BLOCK:", m)
    for m in b["review"]:
        print("REVIEW:", m)
    if a.bundle_out:
        with open(a.bundle_out, "w", encoding="utf-8") as f:
            json.dump(b, f, indent=1)
        # review=1 sends the post job to the approval environment (auto
        # mode only skips it for drafts with nothing on hold)
        _gh_out(blocked="1" if b["blocks"] else "0", review="1" if b.get("hold") else "0")
        card_url = None if b["blocks"] else _card_url(b["card"])
        _summary(
            f"### {b['kind']} · {b['date']}\n\n```\n{b['text']}\n```\n"
            + (f"\nReply with the link: `{b['reply']}`\n" if b.get("reply") else "")
            + "".join(f"\n- **BLOCK** {m}" for m in b["blocks"])
            + "".join(f"\n- **REVIEW** {m}" for m in b["review"])
            + (f"\n\n![card]({card_url})" if card_url else "")
        )
        if not slack_review(b, card_url):
            slack_preview(b, card_url)

    if os.environ.get("SOCIAL_PAUSE") == "1":
        print("SOCIAL_PAUSE=1 — posting disabled.")
        return
    if b["blocks"]:
        print("blocked by the publishing gate — not posting.")
        return
    prior = _posted(b["kind"], b["date"])
    if prior and not a.dry_run:
        print(f"already posted {b['kind']} {b['date']}: {prior.get('url')}")
        return

    client, api = _clients()
    if client is None:
        print("X credentials not set — dry run only.")
        return
    me = client.get_me(user_auth=True).data
    handle = (me.username or "").lower()
    print(f"credentials belong to @{me.username}")
    if handle != EXPECTED:
        sys.exit(f"REFUSING to post: keys are for @{me.username}, expected @{EXPECTED}")
    if a.dry_run:
        print("dry run — identity OK, nothing posted.")
        return
    claim = None
    if a.bundle:
        claim = _take_turn(b, review)
        if claim is False or _expired(b, review) or not _last_look(b, review, claim):
            if claim:
                _drop_claim(claim)
            return

    media = api.media_upload(filename=b["card"])
    try:
        api.create_media_metadata(media.media_id, b["alt"][:1000])
    except Exception as e:  # alt text is best-effort
        print("alt text not set:", str(e)[:100])
    import tweepy

    try:
        resp = client.create_tweet(text=b["text"], media_ids=[media.media_id], user_auth=True)
    except tweepy.errors.HTTPException as e:
        # X explains billing/permission refusals in the body (e.g. 402:
        # no credits / plan not attached to this app's project).
        body = ""
        try:
            body = e.response.text[:600]
        except Exception:
            pass
        if claim:
            _drop_claim(claim)  # nothing went out: don't hold the next post back
        if a.bundle:
            _review_done(
                review,
                "X refused the post",
                f"X refused the post: HTTP {e.response.status_code} {body[:300]}",
                status="failed",
            )
        sys.exit(f"X refused the post: HTTP {e.response.status_code} {body}")
    tid = resp.data["id"]
    url = f"https://x.com/{me.username}/status/{tid}"
    # The site link goes in a reply under the post (see REPLIES). Best
    # effort: the post is already up, so a failed reply is only reported.
    reply_id = None
    if b.get("reply"):
        try:
            r = client.create_tweet(text=b["reply"], in_reply_to_tweet_id=tid, user_auth=True)
            reply_id = r.data["id"]
        except Exception as e:
            print("link reply failed:", str(e)[:200])
    ts = datetime.now(UTC).isoformat(timespec="seconds")
    os.makedirs(SOCIAL_POSTS, exist_ok=True)
    rec = os.path.join(SOCIAL_POSTS, f"{ts[:19].replace(':', '')}_{b['kind']}_{tid}.json")
    with open(rec, "w", encoding="utf-8") as f:
        json.dump(
            {
                "ts": ts,
                "kind": b["kind"],
                "date": b["date"],
                "tweet_id": tid,
                "url": url,
                "handle": me.username,
                "text_sha1": hashlib.sha1(b["text"].encode("utf-8")).hexdigest(),
                # kept for the near-duplicate check (gate)
                "text": b["text"],
                "reply": b.get("reply"),
                "reply_id": reply_id,
                # pyrefly: ignore[invalid-argument]  bundle['extra'] is always a dict (built in render)
                **b["extra"],
            },
            f,
        )
    print("POSTED:", url)
    if a.bundle:
        missed = (
            f"\nThe link reply didn't go out. Add it by hand: {b['reply']}"
            if b.get("reply") and not reply_id
            else ""
        )
        _review_done(
            review,
            f"Posted to X · <{url}|view post>",
            f"Posted: {url}{missed}\nGive it a head start from your own account: "
            f"{founder_links(url, tid)}. In X's ranking a reply or quote counts about "
            "5x a repost; a like barely counts.",
            status="posted",
        )


def _expired(b, review):
    """Skip (not fail) a bundle older than BUNDLE_MAX_H: mark the Slack
    draft expired and say why in the run summary."""
    age = _age_h(b["rendered"])
    if age is None or age <= BUNDLE_MAX_H:
        return False
    why = f"{age:.1f}h after render; drafts expire after {BUNDLE_MAX_H}h"
    _review_done(
        review,
        "Expired: not posted (" + why + ")",
        "Too old to post: " + why + ". A fresh draft comes with the next scheduled slot.",
        status="expired",
    )
    print("not posting:", why)
    _summary(f"### {b['kind']} · {b['date']}: expired\n\n{why}")
    return True


def _use_edit(b, review):
    """Caption edited in Slack: post the edited text, but it must still
    pass the checks that depend on the text itself. Returns why the edit
    can't be used, or None (edit applied to the bundle, or no edit)."""
    if not (review and review.get("text") and review["text"] != b["text"]):
        return None
    n = x_len(review["text"])
    dup = hashlib.sha1(review["text"].encode("utf-8")).hexdigest()
    if n > 280:
        return f"edited caption is {n}/280"
    if any(r.get("text_sha1") == dup for r in _log_rows()):
        return "edited caption was already posted"
    print("using caption edited in Slack")
    review["text"] = limit_cashtags(review["text"])
    b["text"] = review["text"]
    b["extra"]["edited_in_slack"] = True
    return None


def _last_look(b, review, claim, read=_read_review):
    """Auto mode: the draft stays rejectable (and editable) while it waits
    its turn, so read the Slack decision once more right before posting.
    Then mark it approved so later clicks get "Already approved"."""
    if not (review and review.get("mode") == "veto"):
        return True
    fresh, ok = read()
    st = (fresh or {}).get("status")
    if not ok or st not in (None, "pending", "approved"):
        why = "couldn't read the Slack decision" if not ok else f"draft {st} in Slack"
        print("not posting:", why)
        _summary(f"### {b['kind']} · {b['date']}: not posted\n\n{why}")
        if not ok:
            _review_done(review, f"Not posted: {why}", None, status="failed")
        return False
    if fresh:
        review.clear()
        review.update(fresh)
    why = _use_edit(b, review)
    if why:
        _review_done(review, f"Not posted: {why}", f"Not posted: {why}.", status="failed")
        return False
    review["status"] = "approved"
    _save_review(review)
    return True


def _take_turn(b, review):
    """Wait for this post's turn (GAP_MIN after the previous one). Returns
    the R2 claim key, None when spacing is unavailable (post anyway), or
    False when the queue is too long (not posted)."""
    run = os.environ.get("GITHUB_RUN_ID")
    if not (run and os.environ.get("CLOUDFLARE_API_TOKEN")):
        return None

    veto = bool(review and review.get("mode") == "veto")

    def queued(go_at):
        line = (
            f"Queued: goes out at {_et_clock(datetime.fromtimestamp(go_at, UTC).isoformat())}, "
            f"{GAP_MIN} min after the previous post" + (". Reject still stops it" if veto else "")
        )
        print(line)
        if review:
            review["status_line"] = line
            # Slack only: saving the record here could undo a Reject click
            _review_update(review, line, buttons=veto)

    try:
        claim = wait_for_turn(run, _log_rows(), on_queue=queued)
    except Exception as e:
        print("post spacing unavailable, posting now:", str(e)[:120])
        return None
    if claim is None:
        why = f"more than {MAX_QUEUE_MIN} min of posts were queued ahead of it"
        _review_done(review, f"Not posted: {why}", f"Not posted: {why}.", status="dropped")
        _summary(f"### {b['kind']} · {b['date']}: not posted\n\n{why}")
        return False
    return claim


def _drop_claim(key):
    try:
        import r2_sync

        r2_sync.delete(key)
    except Exception:
        pass


if __name__ == "__main__":
    main()
