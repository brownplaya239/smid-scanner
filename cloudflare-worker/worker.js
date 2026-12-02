/**
 * Cloudflare Worker — Ad-hoc ticker lookup endpoint
 *
 * Receives a POST {ticker} from the GitHub Pages web form, validates it,
 * and triggers the ticker-lookup.yml GitHub Actions workflow. The workflow
 * generates the research PDF and archives it to the GitHub Pages report site.
 *
 * Also serves GET ?quotes=SPY,QQQ,... — a CORS-enabled proxy returning
 * live-ish Yahoo Finance quotes for the dashboard's market ticker tape.
 * The fetch is done server-side here because Yahoo's endpoints send no
 * CORS headers, so a browser cannot call them directly. Responses are
 * edge-cached ~30s so rapid polling doesn't hammer Yahoo.
 *
 * Required environment variable (Cloudflare dashboard → Settings → Variables):
 *   PAT  — GitHub fine-grained PAT with Actions: read/write on the repo
 *
 * REPO is hardcoded below — it is not secret, and hardcoding eliminates the
 * "REPO secret missing/wrong -> 404" failure mode.
 */

import { haikuBody, claudeText } from "./claude.mjs";

const REPO = "brownplaya239/smid-scanner";

/** One Yahoo Finance quote — current price, % change vs the prior close, and
 *  the intraday 5-min OHLC bars for the dashboard's candlestick cards. */
// ── Polygon snapshot (Stocks Starter tier) ─────────────────────────────
// Hits /v2/snapshot/locale/us/markets/stocks/tickers/{ticker} for the
// last-trade price + yesterday's official close. Same 15-min OPRA
// delay as Yahoo's passthrough but cleaner data — no stale-cache
// chartPreviousClose bug, deterministic timestamps, single source of
// truth on the previous-day close.
//
// Returned shape mirrors fetchYahooQuote so the call site can merge
// or pick the fresher of the two by last_trade_ts.
async function fetchPolygonSnapshot(sym, env) {
  if (!env || !env.POLYGON_API_KEY) return null;
  try {
    const r = await fetch(
      "https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers/" +
        encodeURIComponent(sym) + "?apiKey=" + env.POLYGON_API_KEY,
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return null;
    const j = await r.json();
    const t = j && j.ticker;
    if (!t) return null;
    const lastTrade = t.lastTrade || {};
    const prevDay   = t.prevDay   || {};
    const day       = t.day       || {};
    // Last-trade price; fall back to the day's most recent VWAP / close
    // if the lastTrade field is empty (illiquid names mid-session).
    const price = lastTrade.p != null ? lastTrade.p
                : day.c       != null ? day.c
                : day.vw      != null ? day.vw : null;
    const prev = prevDay.c != null ? prevDay.c : null;
    // sip_timestamp / .t — nanoseconds since epoch
    const tradeNs = lastTrade.t || 0;
    const lastTradeMs = tradeNs ? Math.round(tradeNs / 1e6) : null;
    const change = (price != null && prev != null && prev > 0)
      ? Math.round((price / prev - 1) * 10000) / 100 : null;
    return {
      symbol:        sym,
      price:         price,
      prevClose:     prev,
      change:        change,
      last_trade_ts: lastTradeMs
                       ? new Date(lastTradeMs).toISOString() : null,
      last_trade_ms: lastTradeMs,
      source:        "polygon",
    };
  } catch (_) { return null; }
}

// Current US-equity market phase from the ET wall clock (handles EDT/EST
// via Intl; Yahoo's chart-endpoint meta omits marketState, so we can't
// rely on it). pre = 04:00–09:30, regular = 09:30–16:00, post =
// 16:00–20:00, else closed. Weekends = closed.
function etMarketPhase() {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hour12: false,
      weekday: "short", hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date());
    const get = function (t) {
      return (parts.find(function (x) { return x.type === t; }) || {}).value;
    };
    const wd = get("weekday");
    if (wd === "Sat" || wd === "Sun") return "closed";
    let hh = parseInt(get("hour"), 10);
    if (hh === 24) hh = 0;                       // hour12:false midnight edge
    const t = hh * 60 + parseInt(get("minute"), 10);
    if (t >= 240 && t < 570)  return "pre";      // 04:00–09:30
    if (t >= 570 && t < 960)  return "regular";  // 09:30–16:00
    if (t >= 960 && t < 1200) return "post";     // 16:00–20:00
    return "closed";
  } catch (_) { return "regular"; }              // safe default = RTH behavior
}

// ── Social post review in Slack (#social-review-tickerdesk) ───────────
// The social_post.yml render job posts each draft (card, caption, gate
// flags) with three buttons and saves a review record to R2
// (social_reviews/<run_id>.json). Clicks land here:
//   Approve Post  -> approves the run's pending "social-review" deployment
//                    via the GitHub API; the post job then posts to X and
//                    replies in the thread with the link
//   Edit Caption  -> modal with the draft; the submitted caption is
//                    length-checked (X weighting, links = 23) and saved to
//                    the record, which the post job uses instead
//   Reject        -> modal for an optional reason; rejects the deployment
// Auto mode (rec.mode "veto", SOCIAL_AUTO=1, nothing on hold): nothing waits
// on a deployment. The post job polls the record and posts at rec.post_at
// unless it reads "rejected"; "Post now" sets "approved" to skip the wait.
// Every request is verified against SLACK_SIGNING_SECRET, and only Slack
// users listed in SLACK_APPROVERS can decide. Secrets: SLACK_BOT_TOKEN,
// SLACK_SIGNING_SECRET (worker secrets); GitHub calls reuse env.PAT.
const SOCIAL_REVIEW_ENV = "social-review";

function xLen(text) {
  // X counts every link as 23 characters (same rule as x_post.x_len).
  const t = String(text).replace(
    /(https?:\/\/\S+|\b[\w.-]+\.(?:io|com)(?:\/\S*)?)/g, "x".repeat(23));
  return Array.from(t).length;
}

function slackEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Why the last Slack request passed/failed — never the secret itself.
// Readable at GET /slack/interact (booleans + reason only).
let SLACK_LAST = null;

async function slackVerify(request, env, raw) {
  const ts = request.headers.get("X-Slack-Request-Timestamp");
  const sig = request.headers.get("X-Slack-Signature") || "";
  // Trim: a secret pasted into the dashboard can pick up a newline.
  const secret = String(env.SLACK_SIGNING_SECRET || "").trim();
  const note = function (reason) {
    SLACK_LAST = { at: new Date().toISOString(), reason: reason,
      has_timestamp: !!ts, has_signature: !!sig,
      skew_s: ts ? Math.round(Date.now() / 1000 - Number(ts)) : null };
    return reason === "ok";
  };
  if (!secret) return note("SLACK_SIGNING_SECRET not set on the worker");
  if (!ts || !sig) return note("request has no Slack signature headers");
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
    return note("timestamp too old (replay window)");
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key,
    enc.encode("v0:" + ts + ":" + raw));
  const hex = "v0=" + Array.from(new Uint8Array(mac))
    .map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  if (hex.length !== sig.length) {
    return note("signature mismatch (wrong signing secret?)");
  }
  let diff = 0;                                   // constant-time compare
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ sig.charCodeAt(i);
  return note(diff === 0 ? "ok" : "signature mismatch (wrong signing secret?)");
}

async function slackApi(env, method, body) {
  try {
    const r = await fetch("https://slack.com/api/" + method, {
      method: "POST",
      headers: { "Authorization": "Bearer " + env.SLACK_BOT_TOKEN,
                 "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!j.ok) console.log("[slack] " + method + " failed: " + j.error);
    return j;
  } catch (e) {
    console.log("[slack] " + method + " error: " + e.message);
    return { ok: false, error: e.message };
  }
}

async function ghRepoApi(env, method, path, body) {
  const r = await fetch("https://api.github.com/repos/" +
    (env.REPO || "brownplaya239/smid-scanner") + path, {
    method: method,
    headers: { "Authorization": "Bearer " + env.PAT,
               "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28",
               "User-Agent": "tickerdesk-slack-review",
               "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null;
  try { j = await r.json(); } catch (_) { /* 204 etc */ }
  return { status: r.status, ok: r.ok, body: j };
}

async function reviewGet(env, run) {
  const o = await env.DATA.get("social_reviews/" + run + ".json");
  return o ? await o.json() : null;
}

async function reviewPut(env, rec) {
  await env.DATA.put("social_reviews/" + rec.run_id + ".json",
    JSON.stringify(rec), { httpMetadata: { contentType: "application/json" } });
}

// Same layout as x_post.review_blocks() — keep the two in step.
function reviewBlocks(rec, withButtons, footer) {
  const blocks = [{ type: "section", text: { type: "mrkdwn",
    text: "*" + rec.kind + "* · " + rec.date + ": " + rec.status_line } }];
  if (rec.review && rec.review.length) {
    blocks.push({ type: "section", text: { type: "mrkdwn",
      text: (rec.mode === "veto" ? "*Unusual, but posting unless you reject:*\n"
        : "*Check before approving:*\n") + rec.review.map(function (m) {
        return "• " + slackEsc(m); }).join("\n") } });
  }
  blocks.push({ type: "section", text: { type: "mrkdwn",
    text: "```" + slackEsc(rec.text) + "```" +
      (rec.edited_by ? "\n_Edited by <@" + rec.edited_by + "> · " +
        xLen(rec.text) + "/280_" : "") } });
  if (rec.reply) {
    blocks.push({ type: "section", text: { type: "mrkdwn",
      text: "*Reply under it, with the link:*\n```" + slackEsc(rec.reply) + "```" } });
  }
  if (rec.card_url) {
    blocks.push({ type: "image", image_url: rec.card_url,
                  alt_text: String(rec.alt || rec.kind).slice(0, 1900) });
  }
  if (withButtons) {
    blocks.push({ type: "actions", elements: [
      { type: "button", action_id: "td_approve", style: "primary",
        text: { type: "plain_text",
                text: rec.mode === "veto" ? "Post now" : "Approve Post" },
        value: rec.run_id },
      { type: "button", action_id: "td_edit",
        text: { type: "plain_text", text: "Edit Caption" }, value: rec.run_id },
      { type: "button", action_id: "td_reject", style: "danger",
        text: { type: "plain_text", text: "Reject" }, value: rec.run_id },
    ] });
  }
  const ctxLines = [];
  if (footer) ctxLines.push(footer);
  ctxLines.push("<" + rec.run_url + "|Open the run>");
  blocks.push({ type: "context", elements: [{ type: "mrkdwn",
    text: ctxLines.join("  ·  ") }] });
  return blocks;
}

async function reviewUpdate(env, rec, withButtons, footer) {
  return slackApi(env, "chat.update", {
    channel: rec.channel, ts: rec.ts,
    text: rec.kind + " " + rec.date + ": " + (footer || rec.status_line),
    blocks: reviewBlocks(rec, withButtons, footer) });
}

async function reviewThread(env, rec, text) {
  return slackApi(env, "chat.postMessage",
    { channel: rec.channel, thread_ts: rec.ts, text: text });
}

// Approve/reject the run's pending social-review deployment. The post job
// only starts waiting once the render job finishes (a few seconds after
// the draft lands in Slack), so a quick click is retried for ~20s.
async function decideDeployment(env, run, state, comment) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const p = await ghRepoApi(env, "GET",
      "/actions/runs/" + run + "/pending_deployments");
    if (!p.ok) return "GitHub HTTP " + p.status + " reading the pending post" +
      (p.status === 403 || p.status === 404
        ? " (the worker's GitHub token needs Actions + Deployments access)" : "");
    const ids = (p.body || []).filter(function (d) {
      return d.environment && d.environment.name === SOCIAL_REVIEW_ENV;
    }).map(function (d) { return d.environment.id; });
    if (ids.length) {
      const r = await ghRepoApi(env, "POST",
        "/actions/runs/" + run + "/pending_deployments",
        { environment_ids: ids, state: state, comment: comment });
      if (r.ok) return null;
      return "GitHub refused (HTTP " + r.status +
        (r.body && r.body.message ? ": " + r.body.message : "") + ")";
    }
    await new Promise(function (res) { setTimeout(res, 4000); });
  }
  return "nothing is waiting for approval on this run — it was already " +
    "decided, expired, or blocked";
}

async function approveFlow(env, run, user) {
  const rec = await reviewGet(env, run);
  if (!rec) return;
  if (rec.status !== "pending") {
    await reviewThread(env, rec, "Already " + rec.status + ".");
    return;
  }
  // auto mode: no deployment waits; the post job reads the record
  const err = rec.mode === "veto" ? null : await decideDeployment(env, run,
    "approved", "Approved in Slack" + (rec.edited_by ? " (caption edited)" : ""));
  if (err) {
    await reviewThread(env, rec, "Couldn't approve: " + err);
    return;
  }
  rec.status = "approved";
  rec.approved_by = user;
  await reviewPut(env, rec);
  await reviewUpdate(env, rec, false,
    "Approved by <@" + user + "> · posting to X…");
}

async function rejectFlow(env, run, user, reason) {
  const rec = await reviewGet(env, run);
  if (!rec || rec.status !== "pending") return;
  const err = rec.mode === "veto" ? null : await decideDeployment(env, run,
    "rejected", "Rejected in Slack" + (reason ? ": " + reason : ""));
  if (err) {
    await reviewThread(env, rec, "Couldn't reject: " + err);
    return;
  }
  rec.status = "rejected";
  rec.rejected_by = user;
  rec.reject_reason = reason || "";
  await reviewPut(env, rec);
  await reviewUpdate(env, rec, false, "Rejected by <@" + user + ">" +
    (reason ? ": " + slackEsc(reason) : ""));
}

async function editFlow(env, run, user, text) {
  const rec = await reviewGet(env, run);
  if (!rec || rec.status !== "pending") return;
  if (!rec.original_text) rec.original_text = rec.text;
  rec.text = text;
  rec.edited_by = user;
  rec.edits = (rec.edits || 0) + 1;
  await reviewPut(env, rec);
  await reviewUpdate(env, rec, true, null);
}

function editView(rec) {
  return {
    type: "modal", callback_id: "td_edit_submit",
    private_metadata: rec.run_id,
    title: { type: "plain_text", text: "Edit caption" },
    submit: { type: "plain_text", text: "Save caption" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      { type: "input", block_id: "caption",
        label: { type: "plain_text", text: rec.kind + " · " + rec.date },
        hint: { type: "plain_text", text: "280 max as X counts it (every " +
          "link = 23). Numbers must match the card; saved text is what " +
          "gets posted when you approve." },
        element: { type: "plain_text_input", action_id: "text",
                   multiline: true, initial_value: rec.text } },
    ],
  };
}

function rejectView(rec) {
  return {
    type: "modal", callback_id: "td_reject_submit",
    private_metadata: rec.run_id,
    title: { type: "plain_text", text: "Reject post" },
    submit: { type: "plain_text", text: "Reject" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      { type: "input", block_id: "reason", optional: true,
        label: { type: "plain_text", text: "Why? (optional, kept in the log)" },
        element: { type: "plain_text_input", action_id: "text",
                   multiline: true } },
    ],
  };
}

async function handleSlackInteract(request, env, ctx) {
  const raw = await request.text();
  const verified = await slackVerify(request, env, raw);
  // Persist the outcome (no secrets, no payload) so GET /slack/interact
  // can show it from any worker instance — in-memory state is per-isolate.
  const saveLast = function () {
    if (!env.DATA || !SLACK_LAST) return Promise.resolve();
    return env.DATA.put("diag/slack_last.json", JSON.stringify(SLACK_LAST),
      { httpMetadata: { contentType: "application/json" } }).catch(function () {});
  };
  if (!verified) {
    ctx.waitUntil(saveLast());
    return new Response("bad signature", { status: 401 });
  }
  let payload = {};
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") || "{}");
  } catch (_) {
    return new Response("", { status: 400 });
  }
  const user = (payload.user || {}).id;
  const allowed = String(env.SLACK_APPROVERS || "").split(",")
    .map(function (s) { return s.trim(); }).filter(Boolean);
  if (SLACK_LAST) {
    SLACK_LAST.type = payload.type || null;
    SLACK_LAST.action = ((payload.actions || [])[0] || {}).action_id ||
      ((payload.view || {}).callback_id) || null;
  }
  ctx.waitUntil(saveLast());
  if (allowed.indexOf(user) < 0) {
    if (SLACK_LAST) SLACK_LAST.reason = "clicked by " + user +
      ", who is not in SLACK_APPROVERS";
    ctx.waitUntil(saveLast());
    if (payload.response_url) {
      ctx.waitUntil(fetch(payload.response_url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response_type: "ephemeral",
          replace_original: false,
          text: "Only the TickerDesk reviewer can decide posts." }) }));
    }
    return new Response("", { status: 200 });
  }

  if (payload.type === "block_actions") {
    const a = (payload.actions || [])[0] || {};
    const run = a.value;
    if (a.action_id === "td_approve") {
      ctx.waitUntil(approveFlow(env, run, user));
      return new Response("", { status: 200 });
    }
    if (a.action_id === "td_edit" || a.action_id === "td_reject") {
      // views.open must happen within Slack's 3s trigger window.
      const rec = await reviewGet(env, run);
      if (rec && rec.status === "pending") {
        const o = await slackApi(env, "views.open", {
          trigger_id: payload.trigger_id,
          view: a.action_id === "td_edit" ? editView(rec) : rejectView(rec) });
        if (SLACK_LAST && !o.ok) SLACK_LAST.slack_error = o.error;
      } else if (SLACK_LAST) {
        SLACK_LAST.note = rec ? "draft already " + rec.status
                              : "no review record for run " + run;
      }
      return new Response("", { status: 200 });
    }
    return new Response("", { status: 200 });
  }

  if (payload.type === "view_submission") {
    const v = payload.view || {};
    const run = v.private_metadata;
    const vals = (v.state || {}).values || {};
    if (v.callback_id === "td_edit_submit") {
      const text = ((vals.caption || {}).text || {}).value || "";
      const n = xLen(text);
      if (!text.trim()) {
        return Response.json({ response_action: "errors",
          errors: { caption: "Caption can't be empty." } });
      }
      if (n > 280) {
        return Response.json({ response_action: "errors",
          errors: { caption: n + "/280 as X counts it (links = 23). Trim " +
            (n - 280) + "." } });
      }
      // X rejects posts with more than one cashtag (HTTP 403). $14.6M /
      // $1070C start with a digit and aren't cashtags.
      const tags = text.match(/\$[A-Za-z][A-Za-z.]{0,5}(?![A-Za-z0-9])/g) || [];
      if (tags.length > 1) {
        return Response.json({ response_action: "errors",
          errors: { caption: "X allows one $cashtag per post (found " +
            tags.join(" ") + "). Keep the $ on one ticker only." } });
      }
      ctx.waitUntil(editFlow(env, run, user, text));
      return new Response("", { status: 200 });     // closes the modal
    }
    if (v.callback_id === "td_reject_submit") {
      const reason = ((vals.reason || {}).text || {}).value || "";
      ctx.waitUntil(rejectFlow(env, run, user, reason.trim()));
      return new Response("", { status: 200 });
    }
  }
  return new Response("", { status: 200 });
}

// Social post kind -> site tab its link opens (see /go/<kind>).
const SOCIAL_LINKS = {
  callouts: "uoa", weekly_recap: "uoa", flow: "uoa",
  earnings_week: "/earnings", earnings_preview: "/earnings",
  earnings_receipt: "/earnings",            // path-routed tab, not a fragment
  stockbee: "stockbee-weekly", qm: "qm-monthly", levels: "charts",
};

// Posting schedule, ET wall clock (DST-proof: matched against Intl ET
// time, not UTC). The */15 social crons fire every quarter hour; a slot
// dispatches social_post.yml for each kind due then. The workflow's
// publishing gate blocks stale/holiday/duplicate posts, so an early or
// double fire can't publish bad data. Days: 1=Mon .. 5=Fri.
// Slots on the same day sit at least 60 min apart (test_social.py checks):
// X halves the score of each extra post from one account in the same feed
// load. Until 2026-12 some were 15 min apart (levels/earnings_week,
// stockbee/qm). x_post.py also holds any post until 60 min after the last.
const SOCIAL_SCHEDULE = [
  { at: "07:15", days: [1],             kind: "earnings_week" },
  { at: "08:15", days: [1, 2, 3, 4, 5], kind: "levels" },
  { at: "12:30", days: [1, 2, 3, 4, 5], kind: "flow" },
  { at: "16:45", days: [2, 3, 4, 5],    kind: "earnings_receipt" },
  { at: "17:45", days: [1, 2, 3, 4],    kind: "earnings_preview" },
  { at: "18:45", days: [1, 5],          kind: "stockbee" },
  { at: "19:45", days: [1, 5],          kind: "qm" },
  { at: "20:45", days: [1, 2, 3, 4, 5], kind: "callouts" },
  { at: "21:45", days: [5],             kind: "weekly_recap" },
];

// Evening jobs the worker starts on time. GitHub's own schedule runs
// them ~2h late (scorecard 7:30 PM -> ~9:40 PM, earnings vol 6:45 PM ->
// ~8:50 PM), so the 8:15 PM callouts post found no results for the day.
// Their GitHub crons stay as a backstop; a second run is harmless (the
// scorecard freezes assignments, the callout tracker is idempotent).
// The pre-open Daily Brief too: GitHub's 8:47 AM cron has been landing
// 5-7 hours late (Mon 3:49 PM, Fri 1:32 PM). Sends are idempotent per
// subscriber per day, so the late GitHub run can't double-send.
// Intraday UOA scans and the post-close EOD jobs run on the ET clock via
// the */15 crons (DST-safe). Until 2026-11 they were literal-UTC crons
// tuned for EDT, so in EST every fire landed an hour early: the first scan
// at 8:50 AM (pre-open), the last at 2:50 PM (the final trading hour was
// never scanned) and the "4:40 PM" EOD dispatch at 3:40 PM, before the
// close.
const WEEKDAYS = [1, 2, 3, 4, 5];
const UOA_SLOTS = ["09:45", "10:15", "10:45", "11:15", "11:45", "12:15",
                   "12:45", "13:15", "13:45", "14:15", "14:45", "15:15",
                   "15:45"];
const UOA_MONITOR_SLOTS = ["12:15", "15:45"];
const EOD_SLOT = "16:45";

// Breakout scans (scanner.yml, mode=breakout) on the ET clock. GitHub's
// own cron for them starts 5-7 hours late, so after 2026-11-09 no
// breakout scan ran at all. Each dispatch names its slot (slotId()), and
// scanner.yml skips a slot that has a completion record in R2
// scan_runs/<date>.json (scan_slot.py), so its late GitHub backstop is a
// no-op.
const BREAKOUT_SLOTS = ["10:00", "11:30", "15:00"];
// How long after a slot to look for its report before alerting Slack.
const BREAKOUT_ALERT_DELAY_MIN = 45;

// Full-day market closures and 13:00 ET half days. Mirrors HOLIDAYS /
// HALF_DAYS in exchange_calendar.py (test_scan_slot.py checks they match).
// A year missing here is treated as all-sessions (weekdays still skip).
const MARKET_HOLIDAYS = [
  "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18",
  "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27",
  "2025-12-25",
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
];
const MARKET_HALF_DAYS = [
  "2025-07-03", "2025-11-28", "2025-12-24",
  "2026-11-27", "2026-12-24",
  "2027-11-26",
];

function _hhmmToMin(s) {
  return parseInt(s.slice(0, 2), 10) * 60 + parseInt(s.slice(3, 5), 10);
}

// What the breakout schedule wants at this ET quarter hour. `dow` 0=Sun,
// `date` YYYY-MM-DD, `hhmm` the quarter-hour clock from etClock().
// Returns { dispatch: bool, check: "HH:MM" slot whose report should
// exist by now, or null }. Pure, so test_scan_slot.py can run it in Node.
function breakoutDue(dow, date, hhmm) {
  const out = { dispatch: false, check: null };
  if (dow < 1 || dow > 5 || MARKET_HOLIDAYS.indexOf(date) >= 0) return out;
  // a half day closes at 13:00: the 15:00 slot has no session to scan
  const closeMin = MARKET_HALF_DAYS.indexOf(date) >= 0 ? 13 * 60 : 16 * 60;
  const now = _hhmmToMin(hhmm);
  BREAKOUT_SLOTS.forEach(function (slot) {
    const m = _hhmmToMin(slot);
    if (m >= closeMin) return;
    if (m === now) out.dispatch = true;
    if (m + BREAKOUT_ALERT_DELAY_MIN === now) out.check = slot;
  });
  return out;
}

// What the intraday flow schedule wants at this ET quarter hour: a
// uoa.yml scan, and at UOA_MONITOR_SLOTS the freshness monitor too.
// Nothing on weekends or market holidays, and nothing at or after a half
// day's 13:00 close. Until 2026-11-26 both ran on holidays: Thanksgiving
// got 13 empty scans, an "upstream empty" email and a red monitor run.
// Pure, so test_scan_slot.py can run it in Node.
function uoaDue(dow, date, hhmm) {
  const out = { scan: false, monitor: false };
  if (dow < 1 || dow > 5 || MARKET_HOLIDAYS.indexOf(date) >= 0) return out;
  const closeMin = MARKET_HALF_DAYS.indexOf(date) >= 0 ? 13 * 60 : 16 * 60;
  if (UOA_SLOTS.indexOf(hhmm) < 0 || _hhmmToMin(hhmm) >= closeMin) return out;
  out.scan = true;
  out.monitor = UOA_MONITOR_SLOTS.indexOf(hhmm) >= 0;
  return out;
}

// "2026-11-17T10:00ET": the id scan_slot.py keys completion records by.
function slotId(date, hhmm) {
  return date + "T" + hhmm + "ET";
}

// Universes ("smid", "iwm") with no completion record for this slot in
// the day's R2 scan_runs/<date>.json object (written by scan_slot.py
// record after each clean scan + publish, including scans that found no
// candidates and so archived no PDF).
function missingFromRecord(doc, sid) {
  const done = (doc && doc.slots && doc.slots[sid]) || {};
  return ["smid", "iwm"].filter(function (u) { return !done[u]; });
}

// Fallback when the record can't be read: archived scanner PDFs are named
// <universe>_scanner_YYYY-MM-DD_HHMM.pdf (ET). Universes with no breakout
// report stamped at/after `slot` today.
function missingBreakoutReports(manifest, date, slot) {
  const since = slot.replace(":", "");
  const reports = (manifest && manifest.reports) || {};
  return ["smid-scanner", "iwm-scanner"].filter(function (key) {
    return !(reports[key] || []).some(function (r) {
      const m = /_(\d{4}-\d{2}-\d{2})_(\d{4})\.pdf$/.exec((r && r.file) || "");
      return !!m && m[1] === date && m[2] >= since;
    });
  });
}

function etDateISO(d) {
  return (d || new Date()).toLocaleDateString("en-CA",
    { timeZone: "America/New_York" });
}

// ~45 min after a breakout slot: if the slot's completion record lacks a
// universe, say so in Slack (SLACK_ALERT_CHANNEL; off when unset). A
// clean scan with no candidates has a record, so it does not alert.
async function checkBreakoutReport(env, slot, date) {
  date = date || etDateISO();
  const sid = slotId(date, slot);
  let missing = null, how = "";
  try {
    if (!env.DATA) throw new Error("no DATA binding");
    const o = await env.DATA.get("scan_runs/" + date + ".json");
    missing = missingFromRecord(o ? await o.json() : null, sid);
  } catch (e) {
    console.log("[cron] breakout check: record read failed: " + e.message);
  }
  if (missing === null) {
    // record unreadable: fall back to the report list the Breakout tab
    // shows (manifest.json is git-only, served by GitHub Pages)
    how = " (completion record unreadable; checked the report list)";
    try {
      const r = await fetch("https://tickerdesk.io/reports/manifest.json?cb=" +
        Date.now(), { signal: AbortSignal.timeout(10000),
                      headers: { "User-Agent": "tickerdesk-cron-backstop" } });
      if (r.ok) {
        missing = missingBreakoutReports(await r.json(), date, slot)
          .map(function (k) { return k.split("-")[0]; });
      }
    } catch (e) {
      console.log("[cron] breakout check: manifest read failed: " + e.message);
    }
    if (missing === null) {
      missing = ["smid", "iwm"];
      how = " (completion record and report list both unreadable)";
    }
  }
  if (!missing.length) {
    console.log("[cron] breakout " + sid + " completed");
    return;
  }
  const h = parseInt(slot.slice(0, 2), 10);
  const label = (h > 12 ? h - 12 : h) + slot.slice(2) + (h >= 12 ? " PM" : " AM");
  const text = ":warning: Breakout scan missing: " +
    missing.map(function (k) { return k.toUpperCase(); }).join(" and ") +
    " did not finish the " + label + " ET slot (" + date + ") " +
    BREAKOUT_ALERT_DELAY_MIN + " minutes later" + how +
    ". Runs: https://github.com/" + (env.REPO || "brownplaya239/smid-scanner") +
    "/actions/workflows/scanner.yml";
  console.log("[cron] " + text);
  if (!env.SLACK_ALERT_CHANNEL || !env.SLACK_BOT_TOKEN) return;
  await slackApi(env, "chat.postMessage",
    { channel: env.SLACK_ALERT_CHANNEL, text: text });
}

const JOB_SCHEDULE = [
  // Monday: roll the economic calendar to the new week before the brief
  // (its weekday refresh only runs at 4:30 PM ET inside Momentum Scans)
  { at: "08:00", days: [1],             workflow: "economic_calendar.yml" },
  { at: "08:45", days: [1, 2, 3, 4, 5], workflow: "daily_brief.yml" },
  { at: "18:45", days: [1, 2, 3, 4, 5], workflow: "earnings_vol.yml" },
  { at: "19:30", days: [1, 2, 3, 4, 5], workflow: "uoa_scorecard.yml" },
];

function etClock() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false, weekday: "short",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date());
  const get = function (t) {
    return (parts.find(function (x) { return x.type === t; }) || {}).value;
  };
  let hh = parseInt(get("hour"), 10);
  if (hh === 24) hh = 0;
  const mm = parseInt(get("minute"), 10);
  // round down to the quarter hour: a cron that fires a few seconds
  // late still lands in its slot
  const q = mm - (mm % 15);
  return {
    dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
    hhmm: String(hh).padStart(2, "0") + ":" + String(q).padStart(2, "0"),
  };
}

// ET calendar date of the first expiry still trading: today's ET date
// during/before the session, tomorrow's after the 16:00 ET close.
function etFirstLiveExpiryDate() {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hour12: false, year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit",
    }).formatToParts(new Date());
    const get = function (t) {
      return (parts.find(function (x) { return x.type === t; }) || {}).value;
    };
    let hh = parseInt(get("hour"), 10);
    if (hh === 24) hh = 0;
    const d = new Date(Date.UTC(+get("year"), +get("month") - 1, +get("day")));
    if (hh >= 16) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  } catch (_) { return new Date().toISOString().slice(0, 10); }
}

// ── Index Levels (0DTE tool) data ─────────────────────────────────────
// HONESTY: Polygon Options Starter is 15-min DELAYED and open interest is
// prior-session OCC-settled. Everything below is a *delayed snapshot* —
// the client labels it as such. GEX here is the standard dealer-gamma
// approximation (calls +, puts −, per 1% move), computed from delayed
// greeks × settled OI. Levels move slowly enough intraday that a delayed
// map is still useful — but it is a map, not a live tape.
const ZDTE_SYMS = { SPY: 1, QQQ: 1, IWM: 1 };

async function fetchChain0(sym, env) {
  const cached = memGet("chain0:" + sym, 60_000);
  if (cached) return cached;
  // 1) spot from the stocks snapshot (15-min delayed)
  const snap = await fetchPolygonSnapshot(sym, env);
  // Pre-market and the first ~15 min (delayed feed), Polygon's day bar is
  // all zeros and Starter has no lastTrade, so price reads 0. The prior
  // close is the right anchor then (the 8:15 AM roadmap post needs it).
  const spot = snap && (snap.price || snap.prevClose);
  if (!spot) return { error: "no spot for " + sym };
  // 2) chain: nearest expiries, ±$27 window (≈ ±25 one-dollar strikes).
  //    After the 4 PM ET close today's expiry is dead (its straddle is
  //    ~0, IV garbage), so start from the next day: the nightly
  //    expected-move snapshot must price the NEXT session.
  const today = etFirstLiveExpiryDate();
  const lte = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  const url = "https://api.polygon.io/v3/snapshot/options/" + sym +
    "?limit=250&expiration_date.gte=" + today +
    "&expiration_date.lte=" + lte +
    "&strike_price.gte=" + Math.floor(spot - 27) +
    "&strike_price.lte=" + Math.ceil(spot + 27) +
    "&apiKey=" + env.POLYGON_API_KEY;
  let j;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000),
                                 cf: { cacheTtl: 45 } });
    if (!r.ok) return { error: "chain HTTP " + r.status };
    j = await r.json();
  } catch (e) { return { error: "chain fetch failed" }; }
  const raw = (j && j.results) || [];
  // first two distinct expiries, ascending
  const exps = Array.from(new Set(raw.map(function (c) {
    return c.details && c.details.expiration_date; }).filter(Boolean))).sort();
  const use = exps.slice(0, 2);
  const rows = [];
  raw.forEach(function (c) {
    const d = c.details || {};
    if (use.indexOf(d.expiration_date) < 0) return;
    const g = c.greeks || {};
    rows.push({
      e: d.expiration_date,
      t: d.contract_type,                       // "call" | "put"
      k: d.strike_price,
      // Pre-market Polygon has reset `day` (no close yet) and Starter has
      // no last_trade, so fall back to the prior session's close — the
      // 8:15 AM roadmap post prices today's expiry off it.
      last: (c.last_trade && c.last_trade.price) != null
              ? c.last_trade.price
              : (c.day && c.day.close) != null ? c.day.close
              : (c.day && c.day.previous_close) != null
                ? c.day.previous_close : null,
      vol: (c.day && c.day.volume) || 0,
      oi:  c.open_interest || 0,
      iv:  c.implied_volatility != null
             ? Math.round(c.implied_volatility * 1000) / 10 : null,
      delta: g.delta != null ? Math.round(g.delta * 100) / 100 : null,
      gamma: g.gamma != null ? g.gamma : null,
    });
  });
  // 3) dealer-gamma per strike (both expiries; 0DTE dominates anyway)
  const gexByK = {};
  rows.forEach(function (r) {
    if (r.gamma == null || !r.oi) return;
    // $ gamma exposure per 1% underlying move; calls +, puts −
    const gex = r.gamma * r.oi * 100 * spot * spot * 0.0001 *
                (r.t === "call" ? 1 : -1);
    gexByK[r.k] = (gexByK[r.k] || 0) + gex;
  });
  const ks = Object.keys(gexByK).map(Number).sort(function (a, b) { return a - b; });
  let callWall = null, putWall = null, largest = null, flip = null;
  let maxPos = 0, maxNeg = 0, maxAbs = 0, cum = 0, prevCum = 0;
  ks.forEach(function (k) {
    const v = gexByK[k];
    if (v > maxPos) { maxPos = v; callWall = k; }
    if (v < maxNeg) { maxNeg = v; putWall = k; }
    if (Math.abs(v) > maxAbs) { maxAbs = Math.abs(v); largest = k; }
    prevCum = cum; cum += v;
    if (flip == null && prevCum < 0 && cum >= 0) flip = k;
  });
  // 4) expected move: nearest-expiry ATM straddle (indicative — last
  //    prices, Starter often has no live bid/ask)
  let em = null;
  if (use.length) {
    const near = rows.filter(function (r) { return r.e === use[0]; });
    let atmK = null, best = 1e9;
    near.forEach(function (r) {
      if (Math.abs(r.k - spot) < best) { best = Math.abs(r.k - spot); atmK = r.k; }
    });
    const c0 = near.find(function (r) { return r.k === atmK && r.t === "call"; });
    const p0 = near.find(function (r) { return r.k === atmK && r.t === "put"; });
    if (c0 && p0 && c0.last != null && p0.last != null) {
      const usd = c0.last + p0.last;
      em = { strike: atmK, usd: Math.round(usd * 100) / 100,
             pct: Math.round(usd / spot * 10000) / 100, expiry: use[0] };
    }
  }
  const out = {
    sym: sym, spot: spot, expiries: use, rows: rows,
    gex: {
      call_wall: callWall, put_wall: putWall, largest: largest, flip: flip,
      per_strike: ks.map(function (k) {
        return { k: k, gex: Math.round(gexByK[k] / 1e6) }; }),  // $M per 1%
      note: "dealer-gamma approximation from DELAYED greeks × prior-session OI",
    },
    expected_move: em,
    delay_minutes: 15,
    oi_note: "OI is prior-session OCC-settled; quotes/greeks 15-min delayed",
    fetched_at: new Date().toISOString(),
  };
  memPut("chain0:" + sym, out);
  return out;
}

/* sanitizeWicks — kill Yahoo's orphan bad-tick wicks in intraday bars.
 *
 * Observed 2026-07-21 on the dashboard's market cards: SPY printed a bar
 * with o=748.00 c=748.00 but l=696.82 (-6.8% wick) while the median bar
 * range that session was 0.042%; GLD printed h=399.61 AND l=359.80 around
 * an o/c of ~374. These are erroneous prints captured in Yahoo's
 * high/low aggregation — the open/close series is clean.
 *
 * The discriminator is ORPHANHOOD, not size: a genuine fast move shows
 * up in the open/close of that bar or its neighbours, whereas a bad tick
 * leaves a spike that no o/c anywhere near it corroborates. So we clamp
 * h/l to the local o/c envelope (+/- a tolerance), never touching o/c
 * and never dropping bars. Real volatility survives; orphan spikes do not.
 *
 * Returns the number of bars clamped so the payload can disclose it. */
function sanitizeWicks(bars) {
  if (!Array.isArray(bars) || bars.length < 8) return 0;
  // median bar range as the scale of "normal" movement for this symbol
  const ranges = bars.map(function (b) { return b.h - b.l; })
                     .filter(function (x) { return x >= 0; })
                     .sort(function (a, b) { return a - b; });
  if (!ranges.length) return 0;
  const medRange = ranges[Math.floor(ranges.length / 2)];
  const ref = bars[bars.length - 1].c || bars[0].c || 1;
  // tolerance: generous vs typical movement, tiny vs a bad tick
  const tol = Math.max(medRange * 6, Math.abs(ref) * 0.004);
  const W = 3;                      // local window of corroborating bars
  let fixed = 0;
  for (let i = 0; i < bars.length; i++) {
    let lo = Infinity, hi = -Infinity;
    for (let j = Math.max(0, i - W); j <= Math.min(bars.length - 1, i + W); j++) {
      lo = Math.min(lo, bars[j].o, bars[j].c);
      hi = Math.max(hi, bars[j].o, bars[j].c);
    }
    const capHi = hi + tol, capLo = lo - tol;
    let touched = false;
    if (bars[i].h > capHi) { bars[i].h = Math.round(capHi * 100) / 100; touched = true; }
    if (bars[i].l < capLo) { bars[i].l = Math.round(capLo * 100) / 100; touched = true; }
    // keep OHLC internally consistent after clamping
    const b = bars[i];
    b.h = Math.max(b.h, b.o, b.c);
    b.l = Math.min(b.l, b.o, b.c);
    if (touched) fixed++;
  }
  return fixed;
}

async function fetchBars0(sym, iv) {
  iv = { "1": "1m", "2": "2m", "5": "5m" }[String(iv)] || "5m";
  const key = "bars0:" + sym + ":" + iv;
  const cached = memGet(key, 60_000);
  if (cached) return cached;
  const u = "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(sym) + "?range=5d&interval=" + iv +
    "&includePrePost=true";
  const headers = { "User-Agent": "Mozilla/5.0" };
  let r;
  try { r = await fetch(u, { headers: headers, cf: { cacheTtl: 45 } }); }
  catch (e) { r = null; }
  if (!r || !r.ok) {
    try { r = await fetch(u.replace("query1.", "query2."),
                          { headers: headers, cf: { cacheTtl: 45 } }); }
    catch (e) { return { error: "bars fetch failed" }; }
  }
  if (!r.ok) return { error: "bars HTTP " + r.status };
  const j = await r.json();
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  const q = res && res.indicators && res.indicators.quote &&
            res.indicators.quote[0];
  if (!res || !q) return { error: "no bars" };
  const ts = res.timestamp || [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    if (typeof q.close[i] !== "number") continue;
    bars.push({ t: ts[i], o: q.open[i], h: q.high[i], l: q.low[i],
                c: q.close[i], v: q.volume[i] || 0 });
  }
  const out = { sym: sym, interval: iv, bars: bars, delay_minutes: 15,
                fetched_at: new Date().toISOString() };
  memPut(key, out);
  return out;
}

async function fetchYahooQuote(sym) {
  const r2 = function (x) { return Math.round(x * 100) / 100; };
  // Two parallel calls so we can derive a TRUSTWORTHY previous close.
  //   1d/5m  → intraday bars + current regularMarketPrice (real-time
  //            field, drives the spark + price display).
  //   5d/1d  → 5 most-recent daily bars; bars[-2].close is yesterday's
  //            real close. Yahoo's meta.chartPreviousClose / .previousClose
  //            return stale/garbage values for some symbols (MRVL was
  //            returning $219.43 vs. today's day-low of $252 — quote
  //            engine cache out of sync). Trusting one field gave
  //            +29% daily-return chips. Derive prev from the actual
  //            daily history instead.
  const sym2 = encodeURIComponent(sym);
  const intradayUrl = "https://query1.finance.yahoo.com/v8/finance/chart/" +
    sym2 + "?range=1d&interval=5m&includePrePost=true";
  const dailyUrl    = "https://query1.finance.yahoo.com/v8/finance/chart/" +
    sym2 + "?range=5d&interval=1d";
  const headers = { "User-Agent": "Mozilla/5.0" };
  try {
    let [r, rd] = await Promise.all([
      fetch(intradayUrl, { headers: headers, cf: { cacheTtl: 30 } }),
      fetch(dailyUrl,    { headers: headers, cf: { cacheTtl: 60 } }),
    ]);
    // Yahoo rate-limits query1 from Workers IPs in intermittent bursts —
    // when that happens the desk's candle charts blank out ("No intraday
    // data") while Polygon keeps the price chips alive. query2 sits in a
    // separate rate-limit pool; one retry there rides out most bursts.
    if (!r.ok) {
      r = await fetch(intradayUrl.replace("query1.", "query2."),
                      { headers: headers, cf: { cacheTtl: 30 } });
    }
    if (!r.ok) return { symbol: sym, price: null, change: null, bars: [] };
    const j = await r.json();
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    const m = res && res.meta;
    if (!m) return { symbol: sym, price: null, change: null, bars: [] };
    const price = typeof m.regularMarketPrice === "number"
      ? m.regularMarketPrice : null;
    // Derive prev close from the daily-bars history. Take the close of
    // the bar BEFORE the most-recent one (most-recent = today's
    // partial-or-completed bar). Yahoo includes today as a bar in
    // range=5d/interval=1d once the session opens.
    let prev = null;
    try {
      if (rd.ok) {
        const jd = await rd.json();
        const resd = jd && jd.chart && jd.chart.result && jd.chart.result[0];
        const qd = resd && resd.indicators
                && resd.indicators.quote && resd.indicators.quote[0];
        const closes = (qd && Array.isArray(qd.close)) ? qd.close : null;
        const tsd = (resd && Array.isArray(resd.timestamp))
          ? resd.timestamp : null;
        if (closes && closes.length >= 2) {
          // Which bar is "previous close" depends on whether TODAY has a
          // bar yet. Yahoo only creates today's daily bar once the
          // session opens, so:
          //   during/after RTH -> bars[-1] is today  -> prev = bars[-2]
          //   PRE-market       -> bars[-1] is YESTERDAY (a completed
          //                       session) -> prev = bars[-1]
          // The old code always skipped the last bar, so every
          // pre-market quote measured against the day BEFORE the last
          // close: AMD showed -2.2% off Aug-3's 484.64 when the real
          // basis was Aug-4's 518.58 (-8.6%). Decide by comparing the
          // last bar's ET calendar date to today's.
          let last = closes.length - 1;
          while (last >= 0 &&
                 !(typeof closes[last] === "number" && closes[last] > 0)) {
            last--;
          }
          let start = closes.length - 2;          // legacy default
          if (last >= 0 && tsd && typeof tsd[last] === "number") {
            // Use Intl.DateTimeFormat + formatToParts — the same
            // pattern etMarketPhase() already relies on here. An
            // earlier attempt used toLocaleDateString(..., {timeZone}),
            // which THROWS on the Workers ICU build; the catch then
            // silently restored the buggy last-1 behaviour, so the fix
            // shipped and changed nothing.
            const etDay = function (ms) {
              const pr = new Intl.DateTimeFormat("en-US", {
                timeZone: "America/New_York", year: "numeric",
                month: "2-digit", day: "2-digit",
              }).formatToParts(new Date(ms));
              const g = function (t) {
                return (pr.find(function (x) { return x.type === t; })
                        || {}).value;
              };
              return g("year") + "-" + g("month") + "-" + g("day");
            };
            const barET = etDay(tsd[last] * 1000);
            const todayET = etDay(Date.now());
            start = (barET === todayET) ? last - 1 : last;
          }
          for (let i = start; i >= 0; i--) {
            if (typeof closes[i] === "number" && closes[i] > 0) {
              prev = closes[i]; break;
            }
          }
        }
      }
    } catch (_) { /* fall through to meta fallback below */ }
    // Fallback to meta fields if the daily call failed entirely.
    // (Better to display a possibly-stale change than a NaN chip.)
    if (prev == null) {
      prev = m.chartPreviousClose || m.previousClose || null;
    }
    // NO sanity guard on the prev close — earnings gaps of +30%+ are
    // real (MRVL +29% on a blowout print) and the daily-bars derivation
    // above is the authoritative source: bars[-2].close = yesterday's
    // settlement. Suppressing legitimate big movers would have a worse
    // failure mode than displaying them.
    const change = (price != null && prev != null)
      ? Math.round((price / prev - 1) * 10000) / 100 : null;
    let bars = [];
    const q = res.indicators && res.indicators.quote && res.indicators.quote[0];
    if (q && Array.isArray(q.close)) {
      for (let i = 0; i < q.close.length; i++) {
        const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
        if (typeof o === "number" && typeof h === "number" &&
            typeof l === "number" && typeof c === "number") {
          bars.push({ o: r2(o), h: r2(h), l: r2(l), c: r2(c) });
        }
      }
    }
    const wickFix = sanitizeWicks(bars);
    // Freshness metadata so the client can disclose the 15m delay
    // truthfully rather than implying real-time. regularMarketTime is
    // the Yahoo-reported last-trade timestamp (epoch seconds);
    // multiply ×1000 for JS ms. source flags the upstream provider
    // (Yahoo passthrough = Polygon Stocks Starter tier in practice,
    // delayed 15 min by license). delay_minutes is advisory — clients
    // should display "Delayed 15m · last trade HH:MM ET" using these.
    const lastTradeMs = (typeof m.regularMarketTime === "number"
      && m.regularMarketTime > 0)
      ? m.regularMarketTime * 1000 : null;
    // ── Extended-hours (pre/post) awareness ──────────────────────────
    // During PRE / POST sessions Yahoo's regularMarketPrice is still the
    // prior regular close, so chips looked flat pre-market. Use the
    // latest pre/post print (last non-null close in the includePrePost
    // series) and recompute change off the SAME split-adjusted prev, so
    // every quote consumer (Desk chips, Watchlist, My Desk, drilldown)
    // reflects the real extended-hours move. RTH / closed are untouched.
    let effPrice = price, effChange = change, effLastMs = lastTradeMs, effPrev = prev;
    let extended = false;
    const phase = etMarketPhase();
    // CLOSED is included: the post-market session label ends at 8 PM ET,
    // but the day's last after-hours print stays the truest price all
    // evening/overnight — without this, a +15% earnings AH move silently
    // reverted to the 4 PM close the moment the clock hit 8 (PLTR bug).
    // Guard below: in CLOSED we only adopt a print NEWER than the
    // regular-session close, so a rolled-over chart or a session with no
    // extended trades keeps the honest close.
    if (phase === "pre" || phase === "post" || phase === "closed") {
      // Prior REGULAR close basis. This used to PREFER
      // meta.chartPreviousClose, on the rationale that the daily-bar
      // derivation missed yesterday pre-open. That rationale is now
      // fixed above — and chartPreviousClose is itself wrong pre-market:
      // it means "the close before this CHART's window", and the 1d
      // intraday window already spans yesterday's session, so pre-open
      // it returns the day-before-yesterday (AMD 484.64 instead of
      // 518.58 -> every pre-market move understated). Prefer the
      // daily-bar derivation; fall back to meta only if it is missing.
      const xprev = (typeof prev === "number" && prev > 0)
        ? prev
        : ((typeof m.chartPreviousClose === "number"
            && m.chartPreviousClose > 0) ? m.chartPreviousClose : null);
      if (q && Array.isArray(q.close) && xprev) {
        const ts = Array.isArray(res.timestamp) ? res.timestamp : null;
        for (let i = q.close.length - 1; i >= 0; i--) {
          if (typeof q.close[i] === "number" && q.close[i] > 0) {
            const pMs = (ts && typeof ts[i] === "number")
              ? ts[i] * 1000 : null;
            if (phase === "closed"
                && !(pMs && lastTradeMs && pMs > lastTradeMs)) break;
            effPrice  = r2(q.close[i]);
            effPrev   = r2(xprev);
            effChange = Math.round((q.close[i] / xprev - 1) * 10000) / 100;
            if (pMs) effLastMs = pMs;
            extended  = true;
            break;
          }
        }
      }
    }
    // Stale-detection: if the last trade is older than 25 min wall
    // time AND it's a trading session, surface that so the client can
    // dim the chip. 25 min = 15-min license delay + 10-min generous
    // latency buffer. During off-hours we don't flag — quotes go
    // stale by design.
    const stale = effLastMs
      ? (Date.now() - effLastMs > 25 * 60 * 1000) : false;
    // Split the day into its two sessions so a chip can say "the stock
    // moved +6.5% in the regular session and another +0.2% after hours"
    // instead of one merged number labelled AH. POST: regular_change is
    // today's close vs prev, ext_change_pct the AH print vs that close.
    // PRE: there is no regular session yet — ext_change_pct carries the
    // whole pre-market move and regular_change is null.
    let extChangePct = null, regChange = change;
    if (extended && (phase === "post" || phase === "closed")
        && price != null && effPrice != null && price > 0) {
      extChangePct = Math.round((effPrice / price - 1) * 10000) / 100;
    } else if (extended && phase === "pre") {
      extChangePct = effChange;
      regChange = null;
    }
    return { symbol: sym, price: effPrice, change: effChange,
             regular_price: price, regular_change: regChange,
             ext_change_pct: extChangePct,
             prevClose: effPrev, bars: bars, wicks_clamped: wickFix,
             last_trade_ts: effLastMs
               ? new Date(effLastMs).toISOString() : null,
             // Wall-clock age of the last trade — lets the chip render
             // "as of 1:58 PM ET (3m ago)" or "Stale 28m" so the user
             // never confuses 15-min-delayed with real-time.
             last_trade_age_sec: effLastMs
               ? Math.max(0, Math.round((Date.now() - effLastMs) / 1000))
               : null,
             stale: stale,
             extended: extended,
             market_state: phase,
             source: extended ? "yahoo-ext" : "yahoo",
             delay_minutes: extended ? 0 : 15,
             fetched_at: new Date().toISOString() };
  } catch (e) {
    return { symbol: sym, price: null, change: null, bars: [],
             last_trade_ts: null, source: "yahoo",
             delay_minutes: 15,
             fetched_at: new Date().toISOString() };
  }
}

// ── SEC EDGAR — filings list + targeted summarization ───────────────────
//
// EDGAR requires a User-Agent identifying the requester. Set once here.
const SEC_UA = "TickerDesk Dashboard support@tickerdesk.io";

// SEC's ticker→CIK index. ~1MB JSON, refreshed by SEC weekly, mostly
// stable. We cache at the edge for 24h so the worker hits SEC once per
// region per day.
async function fetchSecTickerMap() {
  const r = await fetch(
    "https://www.sec.gov/files/company_tickers.json",
    { headers: { "User-Agent": SEC_UA }, cf: { cacheTtl: 86400 } }
  );
  if (!r.ok) return null;
  return r.json();
}
async function tickerToCIK(ticker) {
  const map = await fetchSecTickerMap();
  if (!map) return null;
  const want = ticker.toUpperCase();
  for (const k of Object.keys(map)) {
    if (map[k].ticker === want) {
      return String(map[k].cik_str).padStart(10, "0");
    }
  }
  return null;
}

/** EDGAR submissions: company's recent filings.
 *  Returns up to `count` most recent filings shaped for the dashboard,
 *  with a heuristic-derived category flag per entry (the "color dot"). */
async function fetchSecFilings(ticker, count) {
  const cik = await tickerToCIK(ticker);
  if (!cik) return { ticker: ticker, error: "Ticker not found in EDGAR index",
                     filings: [] };
  const r = await fetch(
    "https://data.sec.gov/submissions/CIK" + cik + ".json",
    { headers: { "User-Agent": SEC_UA }, cf: { cacheTtl: 300 } }
  );
  if (!r.ok) return { ticker: ticker, cik: cik, error: "edgar " + r.status,
                      filings: [] };
  const j = await r.json();
  const rec = j.filings && j.filings.recent;
  if (!rec) return { ticker: ticker, cik: cik, filings: [] };
  const out = [];
  const max = Math.min(count || 25, (rec.form || []).length);
  for (let i = 0; i < max; i++) {
    const form = rec.form[i];
    const acc = (rec.accessionNumber[i] || "").replace(/-/g, "");
    const items = (rec.items || [])[i] || "";
    const date = rec.filingDate[i];
    const primary = rec.primaryDocument[i];
    const cikInt = parseInt(cik, 10);
    out.push({
      form: form,
      filingDate: date,
      acceptedDate: rec.acceptanceDateTime ? rec.acceptanceDateTime[i] : null,
      accession: rec.accessionNumber[i],
      items: items,                            // 8-K items, comma-separated
      description: rec.primaryDocDescription ? rec.primaryDocDescription[i] : "",
      // Primary doc URL (the actual filing to read/summarize)
      url: "https://www.sec.gov/Archives/edgar/data/" + cikInt + "/" +
           acc + "/" + primary,
      filingIndexUrl: "https://www.sec.gov/cgi-bin/browse-edgar?action=" +
        "getcompany&CIK=" + cik + "&type=" + encodeURIComponent(form) +
        "&dateb=&owner=include&count=10",
      category: filingCategory(form, items),
      // Heuristic label — what we can say without LLM
      headline: filingHeadline(form, items, rec.primaryDocDescription
        ? rec.primaryDocDescription[i] : ""),
      // Whether body summarization with LLM adds material value
      needsAI: needsAISummary(form, items),
    });
  }
  return {
    ticker: ticker,
    cik: cik,
    name: j.name || ticker,
    filings: out,
  };
}

/** Classify a filing for the dashboard's color-flag system.
 *  red:  restatement / late-filer risk
 *  amber: dilution
 *  blue:  M&A / material agreement / earnings release
 *  green: insider buying (Form 4 — net direction parsed downstream)
 *  purple: activist / >5% holder
 *  gold:  10-K / 10-Q (periodic financials)
 *  gray:  routine / boilerplate */
// Form names come back inconsistently from EDGAR — "SC 13D", "SCHEDULE 13D",
// "13D" are all the same thing. Normalize so downstream checks are simple.
function is13D(form) { return /^(SC |SCHEDULE )?13D/i.test(form); }
function is13G(form) { return /^(SC |SCHEDULE )?13G/i.test(form); }

function filingCategory(form, items) {
  const it = (items || "");
  // 13D / 13G come in plain + /A variants — both stay purple; the amendment
  // is just a position-change update, not a restatement red flag.
  if (is13D(form)) return "purple";
  if (is13G(form)) return "purple";                           // passive >5%
  // Real restatement / late-filer red flags
  if (form === "NT 10-K" || form === "NT 10-Q") return "red";
  if (form === "10-K/A" || form === "10-Q/A") return "red";
  if (it.indexOf("4.02") >= 0) return "red";                  // non-reliance
  if (form === "424B5" || form === "424B4" || form === "S-3" ||
      form === "S-1") return "amber";
  if (form === "Form 4" || form === "4") return "green";
  if (it.indexOf("1.01") >= 0 || it.indexOf("2.01") >= 0 ||
      it.indexOf("2.02") >= 0) return "blue";
  if (it.indexOf("5.02") >= 0) return "blue";                 // exec changes
  if (it.indexOf("8.01") >= 0) return "blue";                 // material event
  if (form === "10-K" || form === "10-Q") return "gold";
  if (form === "DEF 14A" || form === "PRE 14A") return "gold";
  return "gray";
}

/** Heuristic, LLM-free one-liner for the filing — what we can derive
 *  from form + items alone, no body parsing. */
function filingHeadline(form, items, desc) {
  const it = (items || "").split(",").map(s => s.trim()).filter(Boolean);
  const ITEM_LABEL = {
    "1.01": "Material Agreement",
    "1.02": "Termination of Material Agreement",
    "2.01": "Acquisition / Disposition Completed",
    "2.02": "Earnings Release",
    "2.05": "Restructuring / Exit Costs",
    "2.06": "Material Impairment",
    "3.01": "NYSE/NASDAQ Listing Notice",
    "3.02": "Unregistered Equity Sale (Dilution)",
    "3.03": "Modification of Rights of Holders",
    "4.01": "Auditor Change",
    "4.02": "Non-Reliance on Prior Financials",
    "5.01": "Change in Control",
    "5.02": "Officer/Director Change",
    "5.03": "Bylaw/Charter Amendment",
    "5.07": "Submission of Matters to Holder Vote",
    "7.01": "Reg FD Disclosure",
    "8.01": "Other Material Event",
    "9.01": "Financial Statements / Exhibits",
  };
  if (form === "Form 4" || form === "4") return "Insider transaction";
  if (form === "10-K") return "Annual report (10-K)";
  if (form === "10-Q") return "Quarterly report (10-Q)";
  if (form === "10-K/A") return "Amended annual report (10-K/A)";
  if (form === "10-Q/A") return "Amended quarterly report (10-Q/A)";
  if (form === "NT 10-K") return "Late filing notice (NT 10-K)";
  if (form === "NT 10-Q") return "Late filing notice (NT 10-Q)";
  if (form === "424B5") return "Prospectus supplement / shelf takedown";
  if (form === "424B4") return "Prospectus supplement";
  if (form === "S-1") return "IPO registration (S-1)";
  if (form === "S-3") return "Shelf registration (S-3)";
  if (is13D(form)) return form.match(/\/A$/)
    ? "13D/A — activist position update"
    : "13D filed — activist / >5% holder";
  if (is13G(form)) return form.match(/\/A$/)
    ? "13G/A — passive holder position update"
    : "13G filed — passive 5%+ holder";
  if (form === "DEF 14A") return "Definitive proxy statement";
  if (form === "8-K" && it.length) {
    if (it.length === 1) return "8-K · " + (ITEM_LABEL[it[0]] || ("Item " + it[0]));
    if (it.length <= 3)  return "8-K · " + it.map(x => ITEM_LABEL[x] || x).join(" + ");
    return "8-K · " + it.length + " items";
  }
  return form + (desc ? " · " + desc : "");
}

/** Which filings benefit enough from body summarization to justify the
 *  LLM call. Most filings (Form 4, 13G, routine 8-Ks, S-8) don't. */
function needsAISummary(form, items) {
  if (/\/A$/.test(form)) return true;                          // amendments
  if (form === "NT 10-K" || form === "NT 10-Q") return true;
  if (form === "8-K") {
    const it = (items || "");
    // Items worth the LLM call: M&A, dispositions, restructuring, dilution,
    // restatements, exec changes, other material events.
    // Skip routine 2.02 (earnings — Polygon News covers it) and 9.01 (exhibits).
    return ["1.01","1.02","2.01","2.05","3.02","4.02","5.02","8.01"]
      .some(code => it.indexOf(code) >= 0);
  }
  if (is13D(form) && !/\/A$/.test(form)) return true;
  return false;
}

/** Anthropic Haiku call — concise 2-3 sentence summary of an SEC filing.
 *  Returns { summary, ok, error?, usage? }. Edge-cached by the caller. */
async function summarizeFiling(env, ticker, form, items, primaryUrl) {
  if (!env.ANTHROPIC_API_KEY) {
    return { ok: false, error: "ANTHROPIC_API_KEY not set in worker." };
  }
  // Fetch the filing's primary document, strip tags, truncate. Filings
  // are HTML; the SEC also returns large embedded tables. Aggressive
  // truncation + tag stripping keeps token cost predictable.
  let body;
  try {
    const r = await fetch(primaryUrl,
      { headers: { "User-Agent": SEC_UA }, cf: { cacheTtl: 604800 } });
    if (!r.ok) return { ok: false, error: "filing fetch " + r.status };
    body = await r.text();
  } catch (e) {
    return { ok: false, error: "filing fetch: " + String(e) };
  }
  // Strip HTML, normalize whitespace, truncate to ~12K tokens (~48K chars)
  let text = body
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#160;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > 48000) text = text.slice(0, 48000);
  // Build the prompt
  const ITEM_HINT = items
    ? "\nFiling items: " + items
    : "";
  const prompt =
    "You are summarizing an SEC " + form + " filing for ticker " + ticker +
    "." + ITEM_HINT +
    "\n\nWrite a 2-3 sentence factual summary (under 80 words) of what " +
    "happened. Lead with the most material fact. Use specific dollar " +
    "amounts, percentages, and named parties when present. Skip " +
    "boilerplate. If the filing is purely routine / procedural, return " +
    "exactly: \"Routine procedural filing — no actionable content.\"\n\n" +
    "FILING TEXT:\n" + text;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key":         env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type":      "application/json",
      },
      // Thinking off + low effort: a short factual summary, as on Haiku 4.5.
      // 300 (was 250): Haiku 5.5's tokenizer counts ~30% more tokens.
      body: JSON.stringify(haikuBody({
        maxTokens: 300, effort: "low", content: prompt })),
    });
    if (!r.ok) {
      const errText = await r.text();
      return { ok: false, error: "anthropic " + r.status + ": " +
                                  errText.slice(0, 200) };
    }
    const j = await r.json();
    const res = claudeText(j);
    if (!res.ok) return { ok: false, error: res.error };
    return {
      ok:      true,
      summary: res.text,
      usage:   j.usage || null,
      model:   j.model,
    };
  } catch (e) {
    return { ok: false, error: "anthropic call: " + String(e) };
  }
}

/** Portfolio screenshot OCR — Claude Haiku 5.5 vision.
 *  Accepts a POST body { image_b64, media_type } (media_type one of
 *  image/png|jpeg|webp|gif) and returns
 *  { ok, positions: [{ ticker, weight, name }], usage }.
 *  weight = the position's market/dollar value when visible (so the
 *  imported watchlist reflects real sizing for benchmarking), else null.
 *  Everything the model can't read confidently is simply omitted — we
 *  never invent tickers. The client shows a review list before committing. */
const OCR_MEDIA_OK = {
  "image/png": 1, "image/jpeg": 1, "image/webp": 1, "image/gif": 1,
};

/** Resolve the caller's Supabase user id from the Bearer token, or
 *  explain why not. Used to gate the endpoints that spend real money
 *  (vision OCR, LLM filing summaries) — the Origin allowlist is an
 *  embed deterrent, not an access control: any non-browser client
 *  simply omits Origin, and POSTs bypass the GET rate limiter.
 *  -> { ok:true, uid } | { ok:false, status, error, code } */
async function requireUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!bearer) {
    return { ok: false, status: 401, code: "auth_required",
             error: "Sign in to use this feature." };
  }
  if (!env.SUPABASE_URL) {
    // Fail CLOSED: without a way to verify we do not spend.
    return { ok: false, status: 503, code: "auth_unavailable",
             error: "Service temporarily unavailable." };
  }
  try {
    const r = await fetch(env.SUPABASE_URL + "/auth/v1/user", {
      headers: {
        "Authorization": "Bearer " + bearer,
        "apikey": env.SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_KEY || "",
      },
    });
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      return { ok: false, status: 401, code: "auth_expired",
               error: "Sign-in expired. Please sign in again." };
    }
    if (!r.ok) {
      // Supabase itself is failing (5xx, 429, ...): not the user's fault,
      // and not a verified identity either. Fail closed.
      console.log("requireUser: Supabase auth returned HTTP " + r.status);
      return { ok: false, status: 503, code: "auth_unavailable",
               error: "Service temporarily unavailable." };
    }
    const body = await r.json();
    const uid = body && body.id;
    if (typeof uid !== "string" || !/^[0-9a-f-]{36}$/i.test(uid)) {
      return { ok: false, status: 401, code: "auth_invalid",
               error: "Sign-in could not be verified." };
    }
    return { ok: true, uid: uid };
  } catch (e) {
    console.log("requireUser lookup failed:", e.message);
    return { ok: false, status: 503, code: "auth_unavailable",
             error: "Service temporarily unavailable." };
  }
}

/** Promo codes — POST /promo/redeem {code}. Auth-gated.
 *
 *  Codes live ONLY in the PROMO_CODES worker secret, as JSON:
 *    {"SPRING30": {"tier": "premium", "days": 30, "label": "30-day Premium"}}
 *  This repo is public, so a code table in worker.js or docs/index.html
 *  hands free plans to anyone who reads the source. That is what the old
 *  browser-side table did (TEST69 / BETAFNF were in the page source, and
 *  the browser wrote the plan itself). With no secret set, every code is
 *  rejected, which is the safe default.
 *
 *  The worker checks the code; the database function td_redeem_promo
 *  (sql/2026-11-10_lock_plans_and_report_usage.sql) applies it in one
 *  locked step: it creates a Free profile if the account has none, locks
 *  the row against a simultaneous Stripe update, refuses a code this
 *  account has EVER used (promo_redemptions, so A, B, A doesn't work),
 *  refuses while a paid plan is active, and writes the plan. Browsers
 *  can't write plan fields at all. */
const PROMO_TIER_RANK = { free: 0, pro: 1, premium: 2, beta: 3 };

function loadPromoCodes(env) {
  if (!env.PROMO_CODES) return {};
  let raw;
  try { raw = JSON.parse(env.PROMO_CODES); }
  catch (_) {
    console.log("PROMO_CODES secret is not valid JSON; no codes active");
    return {};
  }
  const out = {};
  for (const key of Object.keys(raw || {})) {
    const v = raw[key] || {};
    const days = Math.floor(Number(v.days));
    if (!PROMO_TIER_RANK[v.tier] || !(days >= 1 && days <= 730)) continue;
    out[String(key).trim().toUpperCase()] =
      { tier: v.tier, days: days, label: String(v.label || "") };
  }
  return out;
}

/** Call a service-role-only Postgres function through PostgREST.
 *  Returns { ok: true, data } only for HTTP 2xx with a JSON object body
 *  that has a boolean `ok`; anything else (network error, non-2xx, a
 *  different shape) is { ok: false, error }. */
async function callServiceRpc(env, fn, args) {
  let r;
  try {
    r = await fetch(env.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/rpc/" + fn, {
      method: "POST",
      headers: {
        "apikey": env.SUPABASE_SERVICE_KEY,
        "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
    });
  } catch (e) {
    return { ok: false, error: "network: " + String((e && e.message) || e) };
  }
  const text = await r.text().catch(function () { return ""; });
  if (!r.ok) {
    return { ok: false, error: "HTTP " + r.status + " " + text.slice(0, 200) };
  }
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* checked below */ }
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      typeof data.ok !== "boolean") {
    return { ok: false, error: "unexpected response: " + text.slice(0, 200) };
  }
  return { ok: true, data: data };
}

async function handlePromoRedeem(request, env, cors) {
  const fail = function (status, error, code) {
    return Response.json({ ok: false, error: error, code: code },
      { status: status, headers: cors });
  };
  const user = await requireUser(request, env);
  if (!user.ok) return fail(user.status, user.error, user.code);
  if (!env.SUPABASE_SERVICE_KEY) {
    return fail(503, "Service temporarily unavailable.", "promo_unavailable");
  }
  let code = "";
  try {
    const body = await request.json();
    code = String((body && body.code) || "").trim().toUpperCase();
  } catch (_) {
    return fail(400, "Invalid request.", "bad_request");
  }
  if (!code || code.length > 40) return fail(400, "Enter a code.", "empty");
  const promo = loadPromoCodes(env)[code];
  if (!promo) return fail(400, "Invalid promo code.", "invalid");

  const res = await callServiceRpc(env, "td_redeem_promo", {
    p_user: user.uid, p_code: code, p_tier: promo.tier, p_days: promo.days,
  });
  if (!res.ok) {
    console.log("promo redeem failed:", res.error);
    return fail(503, "Couldn't apply the code. Try again in a minute.",
      "promo_unavailable");
  }
  const d = res.data;
  if (!d.ok) {
    const cur = String(d.tier || "").toUpperCase();
    if (d.code === "already_redeemed") {
      return fail(409, "You've already redeemed " + code +
        ". Each code is valid once per account.", "already_redeemed");
    }
    if (d.code === "plan_active") {
      return fail(409, "Your " + cur + " plan is already active. Promo " +
        "codes are for free accounts and trials.", "plan_active");
    }
    if (d.code === "higher_tier") {
      return fail(409, "You're already on " + cur + ", which is a higher " +
        "tier than this promo grants. No upgrade applied.", "higher_tier");
    }
    console.log("promo redeem: unexpected result code", d.code);
    return fail(503, "Couldn't apply the code. Try again in a minute.",
      "promo_unavailable");
  }
  const expiresMs = typeof d.expires === "string" ? Date.parse(d.expires) : NaN;
  if (!Number.isFinite(expiresMs)) {
    console.log("promo redeem: result has no valid expires");
    return fail(503, "Couldn't confirm the code was applied. Refresh the " +
      "page to check your plan.", "promo_unavailable");
  }
  console.log("[promo] redeemed code=" + code + " tier=" + promo.tier +
    " days=" + promo.days);
  return Response.json({ ok: true, tier: promo.tier, days: promo.days,
    expires: new Date(expiresMs).toISOString(), label: promo.label },
    { headers: cors });
}

/** Report usage. The worker is the only writer of report_generations
 *  rows. Before starting a report it calls td_reserve_report, which (in
 *  the database, under a per-user lock) reads the plan, counts usage
 *  against the cap and records the report, all in one step. So ten
 *  requests sent at once can't all pass the check: they queue on the
 *  lock and each sees the rows the earlier ones added.
 *  A retry is not charged twice: if this user already has a reservation
 *  for the same ticker from the last 10 minutes that nobody has claimed
 *  (dispatch_state still "reserved", e.g. Supabase's reply was lost), the
 *  function returns that one instead of adding another. Two requests may
 *  get the same row back; claimReport makes sure only one starts it.
 *  Returns { ok: true, id, used, cap, tier } for a reservation,
 *  { ok: false, over: true, code, used, cap, tier } at the cap, or
 *  { ok: false, error } if no reservation could be made (the caller must
 *  then NOT start the report). */
async function reserveReport(env, uid, ticker, reportType) {
  const res = await callServiceRpc(env, "td_reserve_report", {
    p_user: uid, p_ticker: ticker, p_report_type: reportType,
  });
  if (!res.ok) return { ok: false, error: res.error };
  const d = res.data;
  if (d.ok) {
    if (typeof d.id !== "string" || !d.id) {
      return { ok: false, error: "reservation has no id" };
    }
    return { ok: true, id: d.id, used: d.used, cap: d.cap, tier: d.tier };
  }
  if (d.code === "monthly_cap" || d.code === "lifetime_cap") {
    return { ok: false, over: true, code: d.code, used: Number(d.used) || 0,
             cap: Number(d.cap) || 0, tier: String(d.tier || "free") };
  }
  return { ok: false, error: "unexpected result code " + d.code };
}

/** Claim a reservation so that exactly one request starts it.
 *  td_claim_report flips the row from "reserved" to "dispatching" and
 *  stamps it with this request's random claim token, but only if it is
 *  still "reserved", so of two requests holding the same reservation only
 *  one gets it. Returns { ok: true } for the winner, { ok: false, taken:
 *  true } if someone else already claimed it, or { ok: false, error } if
 *  the database couldn't be asked (the caller must not start the report
 *  in either failure case). */
async function claimReport(env, rowId, token) {
  const res = await callServiceRpc(env, "td_claim_report", {
    p_reservation_id: rowId, p_claim_token: token,
  });
  if (!res.ok) return { ok: false, error: res.error };
  const d = res.data;
  if (d.ok) {
    if (d.id !== rowId) return { ok: false, error: "claim returned a different id" };
    return { ok: true };
  }
  if (d.code === "not_claimable") return { ok: false, taken: true };
  return { ok: false, error: "unexpected result code " + d.code };
}

/** The PostgREST filter for "this reservation, and only while this
 *  request holds its claim". Every write after the claim uses it, so a
 *  request can never mark or delete a row another request claimed. */
function claimedRowFilter(env, uid, rowId, token) {
  return env.SUPABASE_URL.replace(/\/+$/, "") +
    "/rest/v1/report_generations?id=eq." + encodeURIComponent(rowId) +
    "&user_id=eq." + encodeURIComponent(uid) +
    "&claim_token=eq." + encodeURIComponent(token);
}

/** Undo a reservation when GitHub definitely refused to start the
 *  report (a 4xx answer), so it isn't charged against the cap. Only
 *  deletes the row while it is still "dispatching" under this request's
 *  claim. Best-effort: if it fails, the row stays "dispatching" and
 *  charged (never handed out again), and the failure is logged. */
async function releaseReport(env, uid, rowId, token) {
  try {
    const r = await fetch(claimedRowFilter(env, uid, rowId, token) +
      "&dispatch_state=eq.dispatching", {
      method: "DELETE",
      headers: {
        "apikey": env.SUPABASE_SERVICE_KEY,
        "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
        "Prefer": "return=minimal",
      },
    });
    if (!r.ok) {
      console.log("report reservation release failed: HTTP " + r.status);
    }
  } catch (e) {
    console.log("report reservation release failed:", e.message);
  }
}

/** Record what happened to a claimed reservation's GitHub start, in
 *  report_generations.dispatch_state (browsers can't write that column):
 *    "dispatched"         GitHub accepted it.
 *    "dispatch_uncertain" no clear answer (network error, timeout, 5xx):
 *                         the report may be running, so it stays charged.
 *  Only this request's own claim is updated. Best-effort: if the write
 *  fails the row stays "dispatching", which is also charged and never
 *  handed out again, so a failure here can't give anyone a free report. */
async function markReport(env, uid, rowId, token, state) {
  try {
    const r = await fetch(claimedRowFilter(env, uid, rowId, token), {
      method: "PATCH",
      headers: {
        "apikey": env.SUPABASE_SERVICE_KEY,
        "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
      },
      body: JSON.stringify({ dispatch_state: state }),
    });
    if (!r.ok) {
      console.log("report reservation mark " + state + " failed: HTTP " + r.status);
    }
  } catch (e) {
    console.log("report reservation mark " + state + " failed:", e.message);
  }
}

/** Ask TickerDesk — POST /ask-desk {question}. Auth-gated (spends LLM
 *  tokens). The model receives ONLY the published Trade Desk JSONs and
 *  a contract to answer from them: facts must trace to the payload,
 *  no invented prices/probabilities/backtests, uncertainty stated
 *  plainly. Identical questions are memory-cached 5 min per isolate. */
async function handleAskDesk(request, env, cors) {
  const user = await requireUser(request, env);
  if (!user.ok) {
    return Response.json(
      { ok: false, error: user.error, code: user.code },
      { status: user.status, headers: cors });
  }
  if (!env.ANTHROPIC_API_KEY) {
    return Response.json(
      { ok: false, error: "Ask is not configured." },
      { status: 503, headers: cors });
  }
  let q = "";
  try {
    const body = await request.json();
    q = String(body && body.question || "").trim();
  } catch (_) { /* fall through to length check */ }
  if (!q || q.length > 300) {
    return Response.json(
      { ok: false, error: "Send a question up to 300 characters." },
      { status: 400, headers: cors });
  }
  const cacheKey = "askdesk:" + q.toLowerCase();
  const hit = memGet(cacheKey, 300_000);
  if (hit) return Response.json(hit, { headers: cors });

  // Published engine output — same files the page renders. cf edge
  // cache keeps repeated asks from hammering Pages.
  let desk = null, val = null;
  try {
    const [r1, r2] = await Promise.all([
      fetch("https://tickerdesk.io/reports/trade_desk.json",
            { cf: { cacheTtl: 120 } }),
      fetch("https://tickerdesk.io/reports/trade_desk_validation.json",
            { cf: { cacheTtl: 600 } }),
    ]);
    if (r1.ok) desk = await r1.json();
    if (r2.ok) val = await r2.json();
  } catch (_) { /* handled below */ }
  if (!desk) {
    return Response.json(
      { ok: false, error: "Trade Desk data is not available right now." },
      { status: 503, headers: cors });
  }
  // Trim the validation payload to its verdict-level content — the
  // production model's full weight map is noise for Q&A.
  const valSlim = val ? {
    n_graded: val.n_graded, span: val.span, folds: (val.folds || []).map(
      function (f) { return { fold: f.fold, val: f.val, ic: f.ic,
                              cutoffs: f.cutoffs }; }),
    holdout: val.holdout, qualification: val.qualification,
    honesty: val.honesty,
  } : null;

  const system =
    "You are TickerDesk's trade-desk assistant. Answer ONLY from the " +
    "JSON payloads provided. Rules: every number you state must appear " +
    "in the payload; if the payload lacks the answer, say so plainly. " +
    "Never invent prices, probabilities, win rates, or backtest " +
    "results. Never give personalized financial advice or tell the " +
    "user to buy or sell. Distinguish FACT (from payload) from " +
    "INFERENCE (your reasoning) when you reason beyond restating data. " +
    "If zero ideas qualify, explain the measured reason honestly — " +
    "abstention is by design. Keep answers under 180 words, plain text.";
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key":         env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type":      "application/json",
      },
      // Thinking off + medium effort (Haiku 5.5's default) for grounded
      // short answers. 500 (was 400): the new tokenizer counts ~30% more.
      body: JSON.stringify(haikuBody({
        maxTokens: 500, effort: "medium", system: system, content:
          "TRADE_DESK JSON:\n" + JSON.stringify(desk) +
          (valSlim ? "\n\nVALIDATION JSON:\n" + JSON.stringify(valSlim)
                   : "") +
          "\n\nQUESTION: " + q })),
    });
    if (!r.ok) {
      return Response.json(
        { ok: false, error: "Ask failed upstream (" + r.status + ")." },
        { status: 502, headers: cors });
    }
    const j = await r.json();
    const res = claudeText(j);
    if (!res.ok) {
      // Refusal or empty answer: report it, and don't cache it.
      return Response.json(
        { ok: false, error: res.reason === "refusal"
            ? "The assistant declined to answer that question."
            : "The assistant returned no answer. Please try again." },
        { status: 502, headers: cors });
    }
    const answer = res.text;
    const out = { ok: true, answer: answer,
                  as_of: desk.generated || null };
    memPut(cacheKey, out);
    return Response.json(out, { headers: cors });
  } catch (e) {
    return Response.json(
      { ok: false, error: "Ask failed: " + String(e).slice(0, 120) },
      { status: 502, headers: cors });
  }
}

async function serveReport(key, env, ctx, cors) {
  const headers = {
    ...cors,
    "Content-Type": "application/json; charset=utf-8",
    // Short TTL: batches publish every ~30 min; a minute of edge cache
    // absorbs page-load bursts without serving meaningfully stale data.
    "Cache-Control": "public, max-age=60",
  };
  // reports/index.json = names of the public report files (what
  // `r2_sync.py pull-public` fetches for local dev). Names only; the
  // files themselves are already public at /reports/<name>.
  if (key === "reports/index.json" && env.DATA) {
    const names = [];
    let cursor;
    do {
      const page = await env.DATA.list({ prefix: "reports/", cursor: cursor });
      page.objects.forEach(function (o) {
        const n = o.key.slice("reports/".length);
        if (/^[A-Za-z0-9_.\-]+\.json$/.test(n)) names.push(n);
      });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return new Response(JSON.stringify(names.sort()), { headers });
  }
  if (env.DATA) {
    try {
      const obj = await env.DATA.get(key);
      if (obj) {
        headers["X-Data-Source"] = "r2";
        if (obj.uploaded) headers["Last-Modified"] = obj.uploaded.toUTCString();
        return new Response(obj.body, { headers });
      }
    } catch (e) {
      console.log("[r2] get " + key + " failed: " + e.message);
    }
  }
  try {
    const r = await fetch("https://tickerdesk.io/" + key, {
      cf: { cacheTtl: 60 },
      headers: { "User-Agent": "tickerdesk-worker-r2-fallback" },
    });
    if (!r.ok) {
      return new Response(JSON.stringify({ error: "not found" }),
        { status: r.status === 404 ? 404 : 502, headers });
    }
    headers["X-Data-Source"] = "pages";
    return new Response(r.body, { headers });
  } catch (e) {
    return new Response(JSON.stringify({ error: "upstream unavailable" }),
      { status: 502, headers });
  }
}

async function handlePortfolioOCR(request, env, cors) {
  if (!env.ANTHROPIC_API_KEY) {
    return Response.json(
      { ok: false, error: "Vision not configured (ANTHROPIC_API_KEY unset)." },
      { status: 500, headers: cors });
  }
  // SECURITY (2026-08 audit): this endpoint bills a vision model per
  // call and previously took no caller identity — the Origin gate is
  // not auth (a script sends no Origin at all), and POSTs skip the
  // rate limiter. A signed-in user is now required so spend is
  // attributable and capped by Supabase-side auth.
  const ocrUid = await requireUser(request, env);
  if (!ocrUid.ok) {
    return Response.json(
      { ok: false, error: ocrUid.error, code: ocrUid.code },
      { status: ocrUid.status, headers: cors });
  }
  let payload;
  try { payload = await request.json(); }
  catch (e) {
    return Response.json({ ok: false, error: "Bad JSON body." },
      { status: 400, headers: cors });
  }
  let b64 = (payload && payload.image_b64) || "";
  const mediaType = (payload && payload.media_type) || "";
  // Tolerate a full data URL ("data:image/png;base64,AAAA…").
  const dataUrlMatch = /^data:([^;]+);base64,(.*)$/s.exec(b64);
  let mt = mediaType;
  if (dataUrlMatch) { mt = dataUrlMatch[1]; b64 = dataUrlMatch[2]; }
  if (!b64) {
    return Response.json({ ok: false, error: "No image provided." },
      { status: 400, headers: cors });
  }
  if (!OCR_MEDIA_OK[mt]) {
    return Response.json(
      { ok: false, error: "Unsupported image type: " + (mt || "unknown") +
        " (use PNG, JPEG, WEBP or GIF)." },
      { status: 400, headers: cors });
  }
  // Size guard — base64 inflates ~33%. ~9.3M chars ≈ 7MB decoded, and
  // Anthropic caps images at ~5MB, so reject early with a clear message.
  if (b64.length > 9_300_000) {
    return Response.json(
      { ok: false, error: "Image too large (max ~5MB). Crop or downscale it." },
      { status: 413, headers: cors });
  }
  const instr =
    "You are reading a screenshot of a stock brokerage account or " +
    "portfolio/watchlist (e.g. Interactive Brokers, Fidelity, Schwab, " +
    "Robinhood). Extract every distinct tradeable position so the user can " +
    "add the underlying tickers to a watchlist. For each, capture:\n" +
    "  - ticker: the US ticker symbol (uppercase, letters/dots/dashes, 1-6 " +
    "chars). For an OPTION line, use the UNDERLYING stock ticker only — e.g. " +
    "\"ONDS Aug21'26 9 CALL\" -> \"ONDS\", \"TE Sep18'26 12 CALL\" -> \"TE\". " +
    "ETFs (e.g. IBIT) are valid tickers, keep them. If only a company name " +
    "is shown and you are confident of its ticker, use it; otherwise omit.\n" +
    "  - weight: the position's market value / dollar value if a 'Market " +
    "Value' / 'Mkt Value' column is visible. Return it as a STRING copied " +
    "EXACTLY as displayed, keeping commas as-is (e.g. \"8,557\" or " +
    "\"$12,400\"). Commas are thousands separators, never decimals — do NOT " +
    "convert, scale, round, or divide the number. If no dollar value is " +
    "shown, use null.\n" +
    "  - name: the company name if visible, else null.\n" +
    "IGNORE cash rows (TOTAL CASH, USD CASH, EUR CASH), account totals, " +
    "subtotals, and header/summary figures (Net Liquidity, Buying Power, " +
    "P&L). Do NOT guess or hallucinate tickers you cannot read. If the same " +
    "underlying appears more than once (e.g. shares plus an option), include " +
    "it once. Return ONLY a JSON object of the exact shape " +
    "{\"positions\":[{\"ticker\":\"NVDA\",\"weight\":12000,\"name\":\"NVIDIA\"}]} " +
    "with no prose, no markdown fences.";
  let j;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key":         env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type":      "application/json",
      },
      // Thinking off + medium effort, as Haiku 4.5 ran it. 2000 (was 1500):
      // the new tokenizer counts ~30% more tokens for the same JSON.
      body: JSON.stringify(haikuBody({
        maxTokens: 2000, effort: "medium",
        content: [
          { type: "image",
            source: { type: "base64", media_type: mt, data: b64 } },
          { type: "text", text: instr },
        ],
      })),
    });
    if (!r.ok) {
      const errText = await r.text();
      return Response.json(
        { ok: false, error: "vision " + r.status + ": " + errText.slice(0, 200) },
        { status: 502, headers: cors });
    }
    j = await r.json();
  } catch (e) {
    return Response.json({ ok: false, error: "vision call: " + String(e) },
      { status: 502, headers: cors });
  }
  // Parse the model's JSON. It should be a bare object, but strip any
  // stray fences / prose defensively before JSON.parse.
  const res = claudeText(j);
  if (!res.ok) {
    return Response.json({ ok: false, error: res.error },
      { status: 502, headers: cors });
  }
  const raw = res.text;
  let positions = [];
  try {
    const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    const slice = (start >= 0 && end > start) ? cleaned.slice(start, end + 1) : cleaned;
    const parsed = JSON.parse(slice);
    const arr = Array.isArray(parsed) ? parsed : (parsed.positions || []);
    for (const p of arr) {
      if (!p || typeof p !== "object") continue;
      const tk = String(p.ticker || "").toUpperCase().trim();
      if (!/^[A-Z][A-Z.\-]{0,5}$/.test(tk)) continue;
      let wt = null;
      if (p.weight != null && p.weight !== "") {
        const n = parseFloat(String(p.weight).replace(/[$,\s]/g, ""));
        if (isFinite(n) && n > 0) wt = n;
      }
      positions.push({ ticker: tk,
        weight: wt,
        name: p.name ? String(p.name).slice(0, 60) : null });
    }
  } catch (e) {
    return Response.json(
      { ok: false, error: "Could not parse positions from the image.",
        raw: raw.slice(0, 300) },
      { status: 502, headers: cors });
  }
  // Dedupe by ticker (keep first / largest weight seen).
  const byTk = {};
  for (const p of positions) {
    const cur = byTk[p.ticker];
    if (!cur) { byTk[p.ticker] = p; }
    else if ((p.weight || 0) > (cur.weight || 0)) { byTk[p.ticker] = p; }
  }
  return Response.json(
    { ok: true, positions: Object.values(byTk), usage: j.usage || null },
    { headers: cors });
}

/** Live UOA snapshot for a single underlying — pulls Polygon's
 *  /v3/snapshot/options/{ticker} which returns every active contract
 *  for that underlying with current day's volume, OI, last quote, IV,
 *  greeks. Filters to "interesting" flow: vol/OI > 1.5 (volume
 *  exceeding open interest, the classic UOA tell), volume >= 100, and
 *  delta-weighted notional premium >= 25k. Returns top 25 by premium.
 *
 *  This is what powers the drilldown panel's "live flow" subsection —
 *  so users see flow as of ~now, not as of the last 75-min batch.
 *  Edge cached 30s to limit Polygon hits while a user clicks around.
 */
async function fetchLiveUOA(env, ticker, debug) {
  if (!env.POLYGON_API_KEY) {
    return { error: "POLYGON_API_KEY not configured", contracts: [] };
  }
  // Polygon's options snapshot supports limit + filter params but its
  // `sort` parameter only accepts: ticker, expiration_date, strike_price,
  // contract_type. There's NO sort-by-volume — so we pull a wide
  // result set (250 contracts) with explicit expiry/strike windows and
  // do the volume ranking client-side.
  // expiration_date.gte = today  → don't get rid of today-expiring
  //                                  contracts (0DTE flow is real flow)
  const today = new Date().toISOString().slice(0, 10);
  const url = "https://api.polygon.io/v3/snapshot/options/" +
              encodeURIComponent(ticker) +
              "?limit=250" +
              "&expiration_date.gte=" + today +
              "&apiKey=" + env.POLYGON_API_KEY;
  let r;
  try {
    r = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      cf: { cacheTtl: 30 },
    });
  } catch (e) {
    return { error: "Polygon snapshot timeout", contracts: [] };
  }
  if (!r.ok) {
    let body = "";
    try { body = await r.text(); } catch (e) {}
    return { error: "Polygon snapshot HTTP " + r.status,
             body: body.slice(0, 500), contracts: [] };
  }
  const j = await r.json();
  const results = (j && j.results) || [];
  // Walk all returned contracts and rank. Track WHY each one drops so
  // we can return diagnostic counts when debug=1 (cuts down on guessing).
  const rows = [];
  let underlyingPrice = null;
  let stats = { total: results.length, no_details: 0, low_vol: 0,
                low_voi: 0, low_prem: 0, kept: 0 };
  for (const c of results) {
    const d   = c.details || {};
    const day = c.day     || {};
    const lq  = c.last_quote || {};
    const greeks = c.greeks || {};
    if (!d.contract_type || !d.strike_price || !d.expiration_date) {
      stats.no_details++; continue;
    }
    if (underlyingPrice == null && c.underlying_asset &&
        typeof c.underlying_asset.price === "number") {
      underlyingPrice = c.underlying_asset.price;
    }
    const vol = day.volume || 0;
    const oi  = c.open_interest || 0;
    if (vol < 100) { stats.low_vol++; continue; }
    const voi = oi > 0 ? vol / oi : (vol > 0 ? 999 : 0);
    if (voi < 1.5) { stats.low_voi++; continue; }
    // price_basis makes the mid-price provenance explicit. Polygon
    // Options Starter frequently returns NO bid/ask, so the "mid" can
    // fall back to last trade or the day close — label which one so the
    // UI never implies a true bid/ask midpoint when there isn't one.
    let mid, priceBasis;
    if (lq.ask && lq.bid) {
      mid = (lq.ask + lq.bid) / 2; priceBasis = "quote_mid";
    } else if (lq.last) {
      mid = lq.last; priceBasis = "last_trade";
    } else if (day.close) {
      mid = day.close; priceBasis = "day_close";
    } else {
      mid = 0; priceBasis = "none";
    }
    const premium = mid * vol * 100;
    if (premium < 25000) { stats.low_prem++; continue; }
    stats.kept++;
    const dte = (() => {
      const exp = new Date(d.expiration_date + "T16:00:00-04:00");
      return Math.max(0, Math.round((exp - Date.now()) / 86400000));
    })();
    rows.push({
      contract:    d.ticker || (d.contract_type + d.strike_price),
      type:        d.contract_type,
      strike:      d.strike_price,
      expiry:      d.expiration_date,
      dte:         dte,
      volume:      vol,
      open_interest: oi,
      vol_oi:      Math.round(voi * 10) / 10,
      premium:     Math.round(premium),
      iv:          c.implied_volatility || null,
      delta:       greeks.delta || null,
      mid:         Math.round(mid * 100) / 100,
      price_basis: priceBasis,
      bid:         lq.bid || null,
      ask:         lq.ask || null,
    });
  }
  rows.sort(function (a, b) { return b.premium - a.premium; });
  const out = {
    ticker:           ticker,
    underlying_price: underlyingPrice,
    contracts:        rows.slice(0, 25),
    total_flagged:    rows.length,
    fetched:          new Date().toISOString(),
    // Data-provenance metadata — honest about the upstream feed.
    source:           "polygon_options_starter",
    delay_minutes:    15,
    // Per-contract premium uses mid from quote when available, else
    // last trade, else day close — see each row's price_basis field.
    price_basis_note: "Per-contract mid: quote_mid > last_trade > day_close (see row.price_basis)",
  };
  if (debug) {
    out._stats = stats;
    out._polygon_status = j && j.status;
    out._polygon_msg = (j && j.message) || (j && j.error) || null;
    // Sample one raw row so we can see the actual shape
    if (results.length) {
      const s = results[0];
      out._sample = {
        details: s.details, day: s.day, oi: s.open_interest,
        underlying: s.underlying_asset, has_last_quote: !!s.last_quote,
      };
    }
  }
  return out;
}

/** ATM straddle → implied-move snapshot for a single underlying.
 *
 *  How it works:
 *    1. Pulls /v3/snapshot/options/{ticker} (same endpoint as live-UOA)
 *    2. Picks the nearest expiry (>= today) — this is the most relevant
 *       contract for earnings/event positioning. If a specific
 *       earnings-date hint is supplied via ?earningsDate=, we pick the
 *       FIRST expiry on-or-after that date instead so the user sees
 *       the move the market is pricing INTO the print.
 *    3. Walks the chain for that expiry, picks the call+put pair
 *       closest to the underlying spot (ATM).
 *    4. implied_move_pct = (atm_call_mid + atm_put_mid) / spot * 100
 *       — the classic ATM-straddle "expected move": the market's price
 *       for the AVERAGE absolute move to expiry (about 0.8 x a 1-sigma
 *       move), including any non-event days before expiry.
 *    5. iv_pct = avg of the call+put implied vols from the snapshot
 *       (Polygon emits per-contract IV on the snapshot).
 *
 *  Why "IV level" not "IV rank":
 *  IV rank requires 52-week IV history per ticker which Polygon Starter
 *  doesn't ship and which our cache doesn't yet backfill. So we report
 *  raw IV ("47%") plus a coarse Low/Normal/High label keyed off the
 *  absolute level. When we accumulate enough daily snapshots to build a
 *  true rank, the endpoint can swap in a percentile.
 *
 *  Edge cached 5 min — IV doesn't move that fast and this is called
 *  from earnings cards (potentially dozens per page load).
 */
async function fetchIvSnapshot(env, ticker, earningsDate) {
  if (!env.POLYGON_API_KEY) {
    return { error: "POLYGON_API_KEY not configured", ticker: ticker };
  }
  const today = new Date().toISOString().slice(0, 10);
  const url = "https://api.polygon.io/v3/snapshot/options/" +
              encodeURIComponent(ticker) +
              "?limit=250" +
              "&expiration_date.gte=" + today +
              "&apiKey=" + env.POLYGON_API_KEY;
  let r;
  try {
    r = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      cf: { cacheTtl: 300 },
    });
  } catch (e) {
    return { error: "Polygon snapshot timeout", ticker: ticker };
  }
  if (!r.ok) {
    let body = "";
    try { body = await r.text(); } catch (e) {}
    return { error: "Polygon snapshot HTTP " + r.status,
             body: body.slice(0, 200), ticker: ticker };
  }
  const j = await r.json();
  const results = (j && j.results) || [];
  if (!results.length) {
    return { ticker: ticker, error: "No active options chain",
             fetched: new Date().toISOString() };
  }
  // Underlying spot
  let spot = null;
  for (const c of results) {
    if (c.underlying_asset && typeof c.underlying_asset.price === "number") {
      spot = c.underlying_asset.price; break;
    }
  }
  if (!spot) {
    return { ticker: ticker, error: "Underlying price unavailable",
             fetched: new Date().toISOString() };
  }
  // Group by expiry
  const byExpiry = {};
  for (const c of results) {
    const d = c.details || {};
    if (!d.expiration_date || !d.strike_price || !d.contract_type) continue;
    const e = d.expiration_date;
    (byExpiry[e] = byExpiry[e] || []).push(c);
  }
  // Choose the target expiry
  const expiries = Object.keys(byExpiry).sort();
  if (!expiries.length) {
    return { ticker: ticker, error: "No usable expiries", spot: spot };
  }
  let pick = expiries[0];
  if (earningsDate) {
    const later = expiries.find(function (e) { return e >= earningsDate; });
    if (later) pick = later;
  }
  const chain = byExpiry[pick];
  // Find ATM call + ATM put
  const closest = function (typ) {
    let best = null, bestDist = Infinity;
    for (const c of chain) {
      const d = c.details || {};
      if (d.contract_type !== typ) continue;
      const dist = Math.abs((d.strike_price || 0) - spot);
      if (dist < bestDist) { best = c; bestDist = dist; }
    }
    return best;
  };
  const call = closest("call");
  const put  = closest("put");
  if (!call || !put) {
    return { ticker: ticker, error: "No ATM straddle on " + pick,
             spot: spot, expiry: pick };
  }
  // Returns {mid, basis} so we can disclose how each leg was priced.
  // Polygon Starter often omits bid/ask, so the straddle mid can fall
  // back to day close or last trade — surface which.
  const midOf = function (c) {
    const lq = c.last_quote || {};
    if (lq.ask && lq.bid && lq.ask + lq.bid > 0) {
      return { mid: (lq.ask + lq.bid) / 2, basis: "quote_mid" };
    }
    const dy = c.day || {};
    if (dy.close) return { mid: dy.close, basis: "day_close" };
    if (lq.last) return { mid: lq.last, basis: "last_trade" };
    return { mid: 0, basis: "none" };
  };
  const callPx = midOf(call), putPx = midOf(put);
  const callMid = callPx.mid, putMid = putPx.mid;
  // Combined basis: if both legs used a true quote mid, report quote_mid;
  // otherwise report the weaker leg's basis so the user isn't misled.
  const BASIS_RANK = { quote_mid: 0, last_trade: 1, day_close: 2, none: 3 };
  const priceBasis = (BASIS_RANK[callPx.basis] >= BASIS_RANK[putPx.basis])
    ? callPx.basis : putPx.basis;
  const straddle = callMid + putMid;
  const impliedMovePct = spot > 0 ? (straddle / spot) * 100 : null;
  const ivCall = (typeof call.implied_volatility === "number")
    ? call.implied_volatility : null;
  const ivPut  = (typeof put.implied_volatility === "number")
    ? put.implied_volatility  : null;
  const ivs = [ivCall, ivPut].filter(function (v) { return v != null; });
  const ivPct = ivs.length
    ? (ivs.reduce(function (s, v) { return s + v; }, 0) / ivs.length) * 100
    : null;
  // Coarse level label keyed off absolute IV (NOT rank — we don't have
  // 52w history yet). Thresholds chosen for liquid US single-name
  // equity options where 30% IV is roughly average. Reset these once
  // we have ticker-specific history.
  const ivLevel = ivPct == null ? null
    : ivPct >= 70 ? "high"
    : ivPct >= 40 ? "elevated"
    : ivPct >= 20 ? "normal"
    : "low";
  // DTE for the picked expiry — helps the UI label "weekly" vs "monthly"
  const expMs = Date.parse(pick + "T16:00:00-04:00");
  const dte = expMs ? Math.max(0, Math.round(
    (expMs - Date.now()) / 86400000)) : null;
  return {
    ticker:           ticker,
    spot:             Math.round(spot * 100) / 100,
    expiry:           pick,
    dte:              dte,
    atm_call_strike:  call.details.strike_price,
    atm_put_strike:   put.details.strike_price,
    call_mid:         Math.round(callMid * 100) / 100,
    put_mid:          Math.round(putMid  * 100) / 100,
    straddle:         Math.round(straddle * 100) / 100,
    implied_move_pct: impliedMovePct == null ? null
                      : Math.round(impliedMovePct * 10) / 10,
    iv_pct:           ivPct == null ? null
                      : Math.round(ivPct * 10) / 10,
    iv_level:         ivLevel,
    // Honest disclosure of how the IV level is bucketed — keeps the
    // client copy from over-claiming IV-rank semantics. Static while
    // we lack history.
    iv_level_method:  "absolute (Low <20 · Normal 20-40 · Elevated 40-70 · High ≥70)",
    fetched:          new Date().toISOString(),
    // Data-provenance metadata — honest about the upstream feed +
    // how the straddle mid was priced (quote_mid / day_close /
    // last_trade — Polygon Starter often lacks bid/ask).
    source:           "polygon_options_starter",
    delay_minutes:    15,
    price_basis:      priceBasis,
  };
}

/** Live Flow feed — polled "notable flow" across a curated universe.
 *
 *  Fans out to /v3/snapshot/options/{TICKER} for the top liquid options
 *  underlyings (default list below; can be augmented via ?tickers=).
 *  Filters each chain to contracts whose aggregate-day premium >=
 *  min_premium (default $1M) and whose last trade landed within
 *  freshness_min minutes. Returns ranked-most-recent-first list of
 *  matching contracts, each tagged with its last-trade ET timestamp.
 *
 *  Important honesty disclosure: this is NOT true real-time. Polygon
 *  Options Starter delivers 15-min-delayed quotes/trades. The endpoint
 *  itself runs every poll (no caching of "since X" state), but the
 *  underlying data lags the tape. For true real-time the worker would
 *  need WebSocket via Polygon Advanced tier — separate roadmap.
 *
 *  Edge cached 30s so multiple concurrent users sharing the universe
 *  don't multiply Polygon API calls. Per-poll cost = ~50 snapshots.
 */
// Live Flow universe — ~180 names. Mega-caps for context (NVDA-sized
// $1M+ sweeps), PLUS the SMID/high-beta names where UOA actually has
// edge (a $200K bet on a $3B mcap is unusual; the same notional on
// NVDA is rounding). Aim for the cohort the batch UOA scanner finds
// signal in. Capped well below Polygon's per-poll throughput so a
// 60-sec cadence doesn't hit rate limits.
const LF_DEFAULT_UNIVERSE = [
  // Mega-cap indices + leaders
  "SPY","QQQ","IWM","DIA",
  // Recent high-volume listings (added on request — covered for live flow
  // immediately; swing/momentum grades lag until ~50 sessions of history).
  "SPCX",
  // Mag 7 / AI bellwethers
  "NVDA","AAPL","MSFT","GOOGL","AMZN","META","TSLA",
  // Semis + AI infra
  "AMD","AVGO","MU","MRVL","INTC","TSM","ASML","LRCX","AMAT","KLAC",
  "ARM","SMCI","COHR","ANET","CRWV","ALAB","NBIS","AEVA","NVTS",
  "ONTO","ENTG","WOLF","NXPI","ON","TXN","ADI","MCHP","QCOM","SWKS",
  // Software / cloud / data
  "ORCL","CRM","SNOW","PLTR","NOW","DDOG","NET","CRWD","PANW","ZS",
  "MDB","S","ESTC","HUBS","TEAM","WDAY","INTU","ADBE","SHOP","FROG",
  "GTLB","DOCN","BOX","AI","BBAI","SOUN","PATH","UPST","APP","RDDT",
  // Hardware / connectivity
  "DELL","HPE","CSCO","NTAP","STX","WDC","PSTG","JNPR",
  // Megacap finance + brokerage
  "JPM","BAC","GS","MS","WFC","C","SCHW","V","MA","AXP","BLK","COIN",
  "HOOD","SOFI","NU","UPST","AFRM","SQ","PYPL",
  // Energy + miners (high-beta UOA targets)
  "XOM","CVX","COP","SLB","OXY","DVN","FANG","EOG","HAL","BKR",
  "MRO","CLR","CCJ","UEC","UUUU","LEU","NXE",
  // Healthcare / pharma / biotech high-beta
  "LLY","UNH","JNJ","NVO","PFE","MRK","BMY","GILD","AMGN","REGN",
  "VRTX","BIIB","MRNA","BNTX","CRSP","BEAM","NTLA","EDIT","RNA",
  // Retail / consumer / discretionary
  "WMT","COST","HD","NKE","SBUX","MCD","DIS","TGT","LOW","TJX",
  "ULTA","CMG","DASH","ABNB","UBER","LYFT","CVNA","CHWY","DKNG",
  "MELI","BABA","JD","PDD","NIO","XPEV","LI","RIVN","LCID",
  // Crypto / blockchain proxies (high vol/oi spikes common)
  "MSTR","RIOT","MARA","CLSK","WULF","HUT","IREN","BITF","CIFR",
  "BITX","IBIT","ETHA",
  // Quantum / space / defense (smaller mcap, UOA-prone)
  "RKLB","ASTS","JOBY","ACHR","BLDE","RGTI","IONQ","QUBT","QBTS",
  "BA","LMT","RTX","NOC","GD","LHX","HII","KTOS","LDOS","AVAV","RKT",
  // Nuclear / power / clean energy momentum
  "OKLO","SMR","NXT","FSLR","ENPH","RUN","SEDG","TSLR","VST","CEG",
  "TLN","NRG","NEE","BE",
  // Healthcare / wellness consumer (UOA targets)
  "HIMS","LFMD","OSCR","RDDT","NU",
  // Other high-beta single names that show up in batch UOA frequently
  "GME","BBBY","AMC","RBLX","NFLX","ROKU","SPOT","SNAP","PINS","ETSY",
  "TWLO","ZM","DOCN","FROG","WOLF","ENVX","JOBY","NKLA","FUBO","OPEN",
];

// Bounded-concurrency map: run fn over items with at most `limit` in
// flight. Firing all ~180 option-snapshot calls at once made Polygon
// throttle the burst, and Promise.all waits for the slowest — so one
// rate-limited straggler dragged the whole /live-flow response to the
// 8s timeout. Pacing to ~20 keeps us under the rate limit while still
// finishing in a few waves. Order preserved; per-item errors isolated.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}
async function fetchLiveFlow(env, opts) {
  opts = opts || {};
  // Universe — default to LF_DEFAULT_UNIVERSE (~180 names), capped at
  // 200 to keep per-poll cost bounded. Watchlist additions append to
  // the front (passed via opts.tickers) so user names are never dropped.
  const tickers = (opts.tickers && opts.tickers.length
    ? opts.tickers : LF_DEFAULT_UNIVERSE).slice(0, 200);
  // EITHER-OR filter: pass a contract if its premium clears minPrem OR
  // its volume / open-interest ratio clears minVolOi. The vol/oi gate
  // is what catches small-cap UOA — a $80K premium fill that's also
  // 12× the existing open interest is a textbook "someone knows
  // something" signal. The legacy code required premium-only, which
  // silently dropped every small-cap UOA print.
  const minPrem  = Math.max(0, +(opts.minPremium || 100_000));
  const minVolOi = Math.max(0, +(opts.minVolOi   || 2.0));
  const freshnessMin = Math.max(1, +(opts.freshnessMin || 90));
  const limit = Math.min(200, Math.max(10, +(opts.limit || 100)));
  if (!env.POLYGON_API_KEY) {
    return { error: "POLYGON_API_KEY not configured", flows: [] };
  }
  const today = new Date().toISOString().slice(0, 10);
  const freshnessCutoff = Date.now() - freshnessMin * 60 * 1000;
  // Fan out to Polygon snapshots. Concurrent fetches handled by the
  // Workers runtime (no manual queue needed for ~50 parallel HTTP calls).
  // Per-ticker errors don't fail the whole batch — just contribute zero
  // contracts to the feed.
  // Polygon returns the chain nearest-expiry first, 250 per page. One
  // page covered only the first few expiries of a liquid name (the 2026-11
  // audit found every SPY/QQQ row was 0-3 DTE), so follow next_url for up
  // to LF_MAX_PAGES pages and report which names were still truncated.
  const LF_MAX_PAGES = 3;
  let truncated = 0;
  async function snap(tk) {
    const out = [];
    let url = "https://api.polygon.io/v3/snapshot/options/" +
      encodeURIComponent(tk) +
      "?limit=250&expiration_date.gte=" + today +
      "&apiKey=" + env.POLYGON_API_KEY;
    for (let page = 0; page < LF_MAX_PAGES && url; page++) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
        if (!r.ok) { url = null; break; }
        const j = await r.json();
        for (const c of (j.results || [])) out.push([tk, c]);
        url = j.next_url
          ? j.next_url + (j.next_url.indexOf("?") >= 0 ? "&" : "?") +
            "apiKey=" + env.POLYGON_API_KEY
          : null;
      } catch (_) { url = null; break; }
    }
    if (url) truncated++;
    return out;
  }
  // Paced fan-out (≤20 concurrent) instead of all-at-once — avoids the
  // Polygon throttle that was pinning latency at the 8s timeout.
  const allArrays = await mapPool(tickers, 20, snap);
  const all = [].concat.apply([], allArrays);
  // Per-contract filter + transform to the feed-friendly shape.
  const flows = [];
  for (const [tk, c] of all) {
    const d = c.details || {};
    const day = c.day || {};
    const lq = c.last_quote || {};
    const lt = c.last_trade || {};
    if (!d.contract_type || !d.strike_price || !d.expiration_date) continue;
    const vol = day.volume || 0;
    const oi  = c.open_interest || 0;
    // Liquidity floor — drop true noise (~10 lots / no chain). 200 is
    // the same floor uoa_scanner.py uses for its batch screen so the
    // live + batch surfaces are visually consistent.
    if (vol < 200 || oi < 10) continue;
    const last = lt.price || day.close || 0;
    // Day premium = day volume x the day's VWAP (the average price paid),
    // matching the batch scanner. volume x LAST price mis-stated it
    // whenever the last print was away from the day's average.
    const px = day.vwap || last;
    const premium = vol * px * 100;
    const voi = oi > 0 ? vol / oi : 0;
    // EITHER threshold passes the contract through. Drops only if both
    // gates fail — i.e., the contract is small-premium AND
    // small-vol/oi (which is just non-event flow).
    if (premium < minPrem && voi < minVolOi) continue;
    // Use sip_timestamp (nanoseconds since epoch) for last-trade time.
    // Polygon Options Starter clamps this to 15-min-delayed, but the
    // RELATIVE recency between rows is still meaningful — newer last
    // trades show as more recent in the feed.
    const sip = lt.sip_timestamp;
    const tradeMs = sip ? Math.round(sip / 1e6) : null;
    if (tradeMs && tradeMs < freshnessCutoff) continue;
    // Direction inference — combine type + bid/ask context. Without a
    // quote (always, on Options Starter) the side is UNKNOWN; the value
    // then only says call vs put, and direction_basis says so.
    let direction = "mixed";
    let directionBasis = "quote";
    if (lq.bid && lq.ask && (lq.bid + lq.ask) > 0) {
      const mid = (lq.bid + lq.ask) / 2;
      // last price >= mid → ask-side aggression = bull on call, bear on put
      const askSide = last >= mid;
      if (d.contract_type === "call") {
        direction = askSide ? "bullish" : "bearish";
      } else if (d.contract_type === "put") {
        direction = askSide ? "bearish" : "bullish";
      }
    } else {
      // No quote — only the contract type is known, not who bought.
      direction = (d.contract_type === "call") ? "bullish" : "bearish";
      directionBasis = "contract_type";
    }
    const dte = (function () {
      const exp = new Date(d.expiration_date + "T16:00:00-04:00");
      return Math.max(0, Math.round((exp - Date.now()) / 86400000));
    })();
    // voi computed above for the threshold gate; reused for the tier.
    //
    // Tier — what KIND of unusual is this? Order matters: each row
    // gets the strongest tier it qualifies for.
    //   hot     : premium >= $250K AND vol/oi >= 5 AND dte <= 45
    //             — real money + new positioning + near enough to act.
    //             (Called "golden" until 2026-11; renamed because this
    //             feed has no sweep data and it is NOT a Golden Sweep.)
    //   big     : premium >= $1M — classic "mega-cap institutional sweep"
    //             (used to be the only thing the live feed surfaced;
    //             still useful but not the only signal).
    //   unusual : vol/oi >= 5 — small-cap edge. The whole reason this
    //             feed exists: a $120K fill on a $3B mcap that's 14×
    //             the contract's existing OI = someone has conviction.
    //   active  : passed the EITHER gate but didn't hit any above. Day
    //             flow worth a glance.
    let tier = "active";
    if (premium >= 250_000 && voi >= 5 && dte <= 45) tier = "hot";
    else if (premium >= 1_000_000)                   tier = "big";
    else if (voi >= 5)                                tier = "unusual";
    flows.push({
      ticker:        tk,
      contract:      d.ticker || "",
      type:          d.contract_type,
      strike:        d.strike_price,
      expiry:        d.expiration_date,
      dte:           dte,
      volume:        vol,
      open_interest: oi,
      vol_oi:        Math.round(voi * 10) / 10,
      premium:       Math.round(premium),
      last_price:    last,
      vwap:          day.vwap || null,
      bid:           lq.bid || null,
      ask:           lq.ask || null,
      iv:            c.implied_volatility || null,
      direction:     direction,
      direction_basis: directionBasis,
      last_trade_ts: tradeMs,
      tier:          tier,
      // Flag types — sweep / golden / earnings-positioned aren't known
      // at this endpoint level (no flow analysis here). The client can
      // cross-ref against uoa_latest.json on its end.
      spot:          (c.underlying_asset && c.underlying_asset.price) || null,
    });
  }
  // Newest fills first; tie-break by premium descending.
  flows.sort(function (a, b) {
    if (b.last_trade_ts !== a.last_trade_ts) {
      return (b.last_trade_ts || 0) - (a.last_trade_ts || 0);
    }
    return (b.premium || 0) - (a.premium || 0);
  });
  return {
    fetched:        new Date().toISOString(),
    // Provenance metadata — present even when flows is empty, so the
    // client can always disclose the feed's source + delay honestly.
    source:         "polygon_options_starter",
    delay_minutes:  15,
    price_basis:    "day_vwap",
    universe_size:  tickers.length,
    scanned:        all.length,
    max_contracts_per_ticker: LF_MAX_PAGES * 250,
    truncated_tickers: truncated,
    min_premium:    minPrem,
    min_vol_oi:     minVolOi,
    freshness_min:  freshnessMin,
    // Per-tier counts so the UI can show "12 golden / 4 big / 31 unusual"
    // without re-iterating client-side.
    tier_counts: flows.reduce(function (acc, f) {
      acc[f.tier] = (acc[f.tier] || 0) + 1; return acc;
    }, {}),
    license_note:   "Polygon Options Starter — quotes delayed 15 min. " +
                    "True real-time requires Advanced tier upgrade.",
    flows:          flows.slice(0, limit),
  };
}

/** Strip a Polygon news article down to just the fields the dashboard
 *  renders — drops large fields like the full article body and trims
 *  the response from Polygon (~3KB per article) to ~600 bytes. */
function simplifyArticle(a) {
  if (!a) return null;
  return {
    id:        a.id,
    title:     a.title || "",
    url:       a.article_url || "",
    publisher: a.publisher ? (a.publisher.name || "") : "",
    favicon:   a.publisher ? (a.publisher.favicon_url || "") : "",
    published: a.published_utc || "",
    tickers:   a.tickers || [],
    description: a.description ? String(a.description).slice(0, 400) : "",
    keywords:  a.keywords || [],
    image:     a.image_url || "",
    insights: (a.insights || []).map(function (ins) {
      return {
        ticker:    ins.ticker,
        sentiment: ins.sentiment,                 // positive | negative | neutral
        reasoning: ins.sentiment_reasoning
          ? String(ins.sentiment_reasoning).slice(0, 300)
          : "",
      };
    }),
  };
}

/** News headlines via the Polygon News API. `ticker` either a specific
 *  symbol or "general" for the firehose. Cached at the edge for 5 minutes
 *  since news cadence is well under that. */
/** Macro/market wire — Finnhub's general-news category. Polygon's news
 *  product is company-press-release coverage indexed by equity ticker;
 *  it carries no commodities, Fed, or geopolitics tape, which is why
 *  headlines like an oil selloff never reached the site. Finnhub's
 *  general feed (Reuters/CNBC/MarketWatch-sourced) fills that hole.
 *  Articles are mapped to the same simplified shape the Polygon feed
 *  uses so every consumer (tape, brief, badges) works unchanged. */
async function fetchFinnhubMacroNews(env, limit) {
  if (!env.FINNHUB_API_KEY) {
    return { error: "macro feed unavailable", articles: [] };
  }
  try {
    // Header auth + explicit UA: Finnhub 401s bare fetches from edge
    // runtimes that pass the token only in the query string.
    const key = String(env.FINNHUB_API_KEY).trim();
    const r = await fetch(
      "https://finnhub.io/api/v1/news?category=general",
      {
        headers: {
          "X-Finnhub-Token": key,
          "User-Agent": "TickerDesk/1.0 (+https://tickerdesk.io)",
          "Accept": "application/json",
        },
        cf: { cacheTtl: 60 },
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!r.ok) {
      // Generic message only: this response is public, so nothing about the
      // key (not even its length) goes in it. The status stays in the logs.
      console.log("[news] finnhub macro HTTP " + r.status);
      return { error: "macro feed unavailable", articles: [] };
    }
    const j = await r.json();
    const lim = Math.min(Math.max(parseInt(limit) || 60, 1), 200);
    const articles = (Array.isArray(j) ? j : []).slice(0, lim)
      .map(function (a) {
        if (!a || !a.headline) return null;
        return {
          id:        "fh-" + (a.id || a.datetime || a.url || ""),
          title:     a.headline || "",
          url:       a.url || "",
          publisher: a.source || "Finnhub",
          favicon:   "",
          published: a.datetime
            ? new Date(a.datetime * 1000).toISOString() : "",
          tickers:   a.related
            ? String(a.related).split(",").filter(Boolean).slice(0, 6)
            : [],
          description: a.summary ? String(a.summary).slice(0, 400) : "",
          keywords:  [a.category || "general", "macro"],
          image:     a.image || "",
          insights:  [],
          macro:     true,
        };
      }).filter(Boolean);
    return { count: articles.length, articles: articles, source: "finnhub" };
  } catch (e) {
    console.log("[news] finnhub macro failed: " + ((e && e.name) || e));
    return { error: "macro feed unavailable", articles: [] };
  }
}

async function fetchPolygonNews(env, ticker, limit) {
  if (!env.POLYGON_API_KEY) {
    return { error: "POLYGON_API_KEY not configured in worker environment.",
             articles: [] };
  }
  const params = new URLSearchParams({
    limit: String(Math.min(Math.max(parseInt(limit) || 50, 1), 1000)),
    order: "desc",
    sort:  "published_utc",
    apiKey: env.POLYGON_API_KEY,
  });
  if (ticker && ticker !== "general") {
    params.set("ticker", ticker.toUpperCase());
  }
  try {
    const r = await fetch(
      "https://api.polygon.io/v2/reference/news?" + params.toString(),
      {
        cf: { cacheTtl: 300 },
        signal: AbortSignal.timeout(8000),    // 8s — Polygon News has
                                              // had upstream outages
      }
    );
    if (!r.ok) {
      return { error: "polygon " + r.status, status: r.status, articles: [] };
    }
    const j = await r.json();
    const articles = (j.results || []).map(simplifyArticle).filter(Boolean);
    return { count: articles.length, articles: articles };
  } catch (e) {
    const msg = e && e.name === "TimeoutError"
      ? "Polygon News upstream timeout (their endpoint is slow/down)"
      : String(e);
    return { error: msg, articles: [] };
  }
}

/** Daily OHLC candles for a single ticker — used by the universal ticker
 *  drilldown panel. `range` accepts Yahoo values (1mo, 3mo, 6mo, 1y, 2y, 5y);
 *  `interval` accepts 1d / 1wk / 1mo. Cached at the edge for 5 minutes since
 *  daily bars only change once per session. */
async function fetchYahooCandles(sym, range, interval) {
  const r2 = function (x) { return Math.round(x * 100) / 100; };
  const allowedRange = new Set(["1mo","3mo","6mo","1y","2y","5y","ytd","max"]);
  const allowedInt   = new Set(["1d","1wk","1mo"]);
  range    = allowedRange.has(range)   ? range    : "3mo";
  interval = allowedInt.has(interval)  ? interval : "1d";
  try {
    const r = await fetch(
      "https://query1.finance.yahoo.com/v8/finance/chart/" +
        encodeURIComponent(sym) +
        "?range=" + range + "&interval=" + interval,
      { headers: { "User-Agent": "Mozilla/5.0" }, cf: { cacheTtl: 300 } }
    );
    if (!r.ok) return { symbol: sym, bars: [], error: "yahoo " + r.status };
    const j = await r.json();
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    if (!res) return { symbol: sym, bars: [], error: "no chart result" };
    const m = res.meta || {};
    const ts = res.timestamp || [];
    const q = res.indicators && res.indicators.quote && res.indicators.quote[0];
    const out = [];
    if (q && Array.isArray(q.close)) {
      for (let i = 0; i < q.close.length; i++) {
        const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
        if (typeof o === "number" && typeof h === "number" &&
            typeof l === "number" && typeof c === "number") {
          out.push({
            t: ts[i] || null,                       // epoch seconds
            o: r2(o), h: r2(h), l: r2(l), c: r2(c),
            v: (q.volume && q.volume[i]) || 0,
          });
        }
      }
    }
    // ── Prior-session resolution (trading-grade) ──────────────────────
    // Yahoo's meta.chartPreviousClose is the close at the START of the
    // requested range (≈733 for range=5d, ≈617 for range=1y on the SAME
    // day) — NOT yesterday's close — and meta.previousClose /
    // regularMarketPreviousClose are absent from chart meta. So the only
    // reliable prior close is the bar series: if the last bar is today's
    // (forming) session, the prior session is the bar before it; if the
    // last bar is already a completed prior day (e.g. pre-market before
    // today's daily bar prints), it IS the prior session. ET-date compare
    // is DST-safe via Intl.
    const etDate = function (tsec) {
      if (!tsec) return null;
      try {
        return new Date(tsec * 1000)
          .toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      } catch (_) { return null; }
    };
    let todayET = null;
    try {
      todayET = new Date()
        .toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    } catch (_) {}
    let todaySession = null, priorSession = null;
    if (out.length >= 1) {
      const last = out[out.length - 1];
      const lastIsToday = !!(last.t && todayET && etDate(last.t) === todayET);
      todaySession = lastIsToday ? last : null;
      priorSession = lastIsToday
        ? (out.length >= 2 ? out[out.length - 2] : null)
        : last;
    }
    const prevClose = priorSession ? priorSession.c : null;
    return {
      symbol:   sym,
      bars:     out,
      price:    typeof m.regularMarketPrice === "number" ? m.regularMarketPrice : null,
      prevClose: prevClose,          // true prior-session close (not range-relative)
      priorSession: priorSession,    // {t,o,h,l,c,v} of the last completed session
      todaySession: todaySession,    // {t,o,h,l,c,v} of the current (forming) session, or null
      currency: m.currency || null,
    };
  } catch (e) {
    return { symbol: sym, bars: [], error: String(e) };
  }
}

// ── Stripe Checkout integration ───────────────────────────────────
// Creates a Stripe Checkout Session for a Pro or Premium subscription
// and returns the hosted-checkout URL. The frontend redirects the
// browser there; Stripe handles all card collection + PCI.
//
// Required env (Cloudflare worker secrets):
//   STRIPE_SECRET_KEY       sk_live_... or sk_test_...
//   STRIPE_PRO_PRICE_ID     price_... for Pro $29/mo
//   STRIPE_PREMIUM_PRICE_ID price_... for Premium $99/mo
//   STRIPE_WEBHOOK_SECRET   whsec_... for signature verification
//
// On success (post-checkout), Stripe fires customer.subscription.created
// to /stripe/webhook which updates profiles.subscription_tier.

async function handleStripeCheckout(request, env, cors) {
  if (!env.STRIPE_SECRET_KEY) {
    return Response.json(
      { ok: false, error: "Stripe not configured (STRIPE_SECRET_KEY missing in worker secrets)" },
      { status: 500, headers: cors }
    );
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON" },
                         { status: 400, headers: cors });
  }
  const plan = String(body.plan || "").toLowerCase();
  const userIdClaim = String(body.user_id || "");
  const email = String(body.email || "");
  if (!plan || !userIdClaim) {
    return Response.json(
      { ok: false, error: "plan and user_id are required" },
      { status: 400, headers: cors }
    );
  }
  // Validate that the caller actually owns the user_id they're claiming.
  // Without this, anyone could POST a checkout session pointing at
  // someone else's user_id and (if they paid) effectively "donate" a
  // subscription to a stranger. Require a Bearer token from the
  // Authorization header, validate it via Supabase /auth/v1/user, and
  // ensure the validated user.id matches body.user_id.
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!bearer || !env.SUPABASE_URL) {
    return Response.json(
      { ok: false, error: "Sign in required to start checkout." },
      { status: 401, headers: cors }
    );
  }
  let userId = userIdClaim;
  try {
    const userResp = await fetch(
      env.SUPABASE_URL + "/auth/v1/user",
      { headers: {
          "Authorization": "Bearer " + bearer,
          "apikey": env.SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_KEY || "",
      }}
    );
    if (!userResp.ok) {
      return Response.json(
        { ok: false, error: "Sign-in expired. Please sign in again." },
        { status: 401, headers: cors }
      );
    }
    const userBody = await userResp.json();
    if (!userBody || !userBody.id || userBody.id !== userIdClaim) {
      return Response.json(
        { ok: false, error: "Auth mismatch — user_id does not match signed-in user." },
        { status: 403, headers: cors }
      );
    }
    userId = userBody.id;
  } catch (e) {
    return Response.json(
      { ok: false, error: "Auth validation failed: " + e.message },
      { status: 502, headers: cors }
    );
  }
  const priceId = plan === "pro" ? env.STRIPE_PRO_PRICE_ID
                : plan === "premium" ? env.STRIPE_PREMIUM_PRICE_ID
                : null;
  if (!priceId) {
    return Response.json(
      { ok: false, error: `Unknown plan: "${plan}". Use "pro" or "premium".` },
      { status: 400, headers: cors }
    );
  }
  // Build form-urlencoded body for Stripe API (it expects this, not JSON)
  const params = new URLSearchParams();
  params.set("mode", "subscription");
  params.set("line_items[0][price]", priceId);
  params.set("line_items[0][quantity]", "1");
  params.set("client_reference_id", userId);
  if (email) params.set("customer_email", email);
  params.set("success_url",
    "https://tickerdesk.io/?subscribed=1&plan=" + plan);
  params.set("cancel_url", "https://tickerdesk.io/?subscribe_cancel=1");
  // Allow promotion codes so we can run discounts later
  params.set("allow_promotion_codes", "true");
  // Store plan + user_id in metadata so the webhook can update Supabase
  params.set("metadata[user_id]", userId);
  params.set("metadata[plan]", plan);
  params.set("subscription_data[metadata][user_id]", userId);
  params.set("subscription_data[metadata][plan]", plan);

  try {
    const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + env.STRIPE_SECRET_KEY,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });
    if (!r.ok) {
      const txt = await r.text();
      return Response.json(
        { ok: false, error: "Stripe API error: " + txt.slice(0, 500) },
        { status: 502, headers: cors }
      );
    }
    const session = await r.json();
    return Response.json(
      { ok: true, url: session.url, session_id: session.id },
      { headers: cors }
    );
  } catch (e) {
    return Response.json(
      { ok: false, error: "Stripe call failed: " + String(e) },
      { status: 502, headers: cors }
    );
  }
}

// ── Profile writes from billing (portal backfill) ─────────────────
// Every billing write to public.profiles creates the row when it is
// missing. Before 2026-11-16 these were PATCHes, and the signup trigger
// that creates profile rows had never been installed, so for most
// accounts the PATCH matched no row, changed nothing and reported
// success: a new customer was charged and stayed on Free.
// (sql/2026-11-16_profiles_for_every_account.sql installs the trigger.)
// The Stripe webhook's plan writes go through td_apply_stripe_state()
// instead (see syncStripePlan below); this upsert is only used by the
// portal to cache stripe_customer_id, never for a plan field.
//
// Runs with the service key, so PR #8's guard trigger
// (td_guard_profile_plan_fields) lets it through.
// Returns { ok, status, rows, error }. ok means Supabase confirmed a
// row now holds the values (at least one row came back).
async function upsertProfileFields(env, userId, fields) {
  const url = env.SUPABASE_URL.replace(/\/+$/, "") +
    "/rest/v1/profiles?on_conflict=id&select=id,subscription_tier";
  let r;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: {
        "apikey": env.SUPABASE_SERVICE_KEY,
        "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
        "Content-Type": "application/json",
        "Prefer": "resolution=merge-duplicates,return=representation",
      },
      body: JSON.stringify({ id: userId, ...fields }),
    });
  } catch (e) {
    return { ok: false, status: 0, rows: 0,
             error: "network: " + String((e && e.message) || e) };
  }
  const text = await r.text().catch(function () { return ""; });
  if (!r.ok) {
    return { ok: false, status: r.status, rows: 0,
             error: "HTTP " + r.status + " " + text.slice(0, 200) };
  }
  let rows = null;
  try { rows = JSON.parse(text); } catch (_) { /* handled below */ }
  const n = Array.isArray(rows) ? rows.length : 0;
  if (n === 0) {
    return { ok: false, status: r.status, rows: 0,
             error: "Supabase returned no row" };
  }
  return { ok: true, status: r.status, rows: n, error: null };
}

// Post a one-line ops alert to Slack. Needs SLACK_BOT_TOKEN (already a
// worker secret) and SLACK_ALERT_CHANNEL (a channel id the bot has been
// invited to). Without the channel it only logs, so a missing setting
// never breaks the caller.
async function alertOps(env, text) {
  console.error("[ops-alert] " + text);
  if (!env.SLACK_BOT_TOKEN || !env.SLACK_ALERT_CHANNEL) return;
  await slackApi(env, "chat.postMessage",
    { channel: env.SLACK_ALERT_CHANNEL, text: text });
}

// ── Stripe → plan sync (webhook) ──────────────────────────────────
// Subscription statuses that count as paying. `past_due` keeps access
// while Stripe retries a failed card (its dunning period); Stripe then
// moves the subscription to canceled/unpaid, which reads as Free.
// `incomplete` (checkout not paid yet) does NOT count: the follow-up
// event when it turns `active` sets the plan.
const STRIPE_PAID_STATUSES = ["active", "trialing", "past_due"];
const STRIPE_TIER_RANK = { free: 0, pro: 1, premium: 2 };

function stripePlanFromPriceId(env, id) {
  if (id && id === env.STRIPE_PRO_PRICE_ID) return "pro";
  if (id && id === env.STRIPE_PREMIUM_PRICE_ID) return "premium";
  return null;
}

function supabaseServiceHeaders(env, extra) {
  return {
    "apikey": env.SUPABASE_SERVICE_KEY,
    "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
    ...(extra || {}),
  };
}

// A Supabase REST call with the service key that never hides an error:
// returns {ok:true, data} or {ok:false, error}. Every caller in the Stripe
// sync treats an error as "try again later", never as "nothing there".
async function supabaseServiceCall(env, path, init) {
  let r;
  try {
    r = await fetch(env.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/" + path, {
      ...(init || {}),
      headers: supabaseServiceHeaders(env, {
        "Content-Type": "application/json",
        ...((init && init.headers) || {}),
      }),
    });
  } catch (e) {
    return { ok: false,
             error: "Supabase network: " + String((e && e.message) || e) };
  }
  const text = await r.text().catch(function () { return ""; });
  if (!r.ok) {
    return { ok: false,
             error: "Supabase HTTP " + r.status + " " + text.slice(0, 200) };
  }
  if (!text) return { ok: true, data: null };
  try { return { ok: true, data: JSON.parse(text) }; }
  catch (_) { return { ok: false, error: "Supabase returned no result" }; }
}

// Has stripe_webhook_events already saved this event id? {ok, seen}.
async function stripeEventAlreadyApplied(env, eventId) {
  const r = await supabaseServiceCall(env,
    "stripe_webhook_events?select=event_id&event_id=eq." +
    encodeURIComponent(eventId));
  if (!r.ok) return r;
  if (!Array.isArray(r.data)) {
    return { ok: false, error: "Supabase returned no result" };
  }
  return { ok: true, seen: r.data.length > 0 };
}

// Remember that this Stripe customer belongs to this account
// (stripe_customers; an existing pair is left as is).
async function recordStripeCustomer(env, userId, customerId) {
  const r = await supabaseServiceCall(env, "stripe_customers", {
    method: "POST",
    headers: { "Prefer": "resolution=ignore-duplicates,return=minimal" },
    body: JSON.stringify({ user_id: userId, customer_id: customerId }),
  });
  return r.ok ? { ok: true } : r;
}

// Every Stripe customer id known for the account: stripe_customers plus
// the one cached on the profile. {ok, ids} or {ok:false, error}.
async function knownStripeCustomers(env, userId) {
  const uid = encodeURIComponent(userId);
  const a = await supabaseServiceCall(env,
    "stripe_customers?select=customer_id&user_id=eq." + uid);
  if (!a.ok) return a;
  const b = await supabaseServiceCall(env,
    "profiles?select=stripe_customer_id&id=eq." + uid);
  if (!b.ok) return b;
  if (!Array.isArray(a.data) || !Array.isArray(b.data)) {
    return { ok: false, error: "Supabase returned no result" };
  }
  const ids = [];
  for (const row of a.data.concat(b.data)) {
    const id = row && (row.customer_id || row.stripe_customer_id);
    if (id && ids.indexOf(id) < 0) ids.push(String(id));
  }
  return { ok: true, ids: ids };
}

// The per-account lease (td_acquire_reconcile_lease): only one Stripe sync
// per account reads Stripe and saves at a time. {ok, held}.
async function acquireStripeLease(env, userId, token) {
  const r = await supabaseServiceCall(env, "rpc/td_acquire_reconcile_lease", {
    method: "POST",
    body: JSON.stringify({ p_user: userId, p_token: token,
                           p_ttl_seconds: STRIPE_LEASE_TTL_SECONDS }),
  });
  if (!r.ok) return r;
  if (typeof r.data !== "boolean") {
    return { ok: false, error: "Supabase returned no result" };
  }
  return { ok: true, held: r.data };
}

async function releaseStripeLease(env, userId, token) {
  return supabaseServiceCall(env, "rpc/td_release_reconcile_lease", {
    method: "POST",
    body: JSON.stringify({ p_user: userId, p_token: token }),
  });
}

// All of one Stripe customer's current (not canceled) subscriptions,
// following Stripe's pages. {ok, subs} or {ok:false, error}.
async function stripeSubscriptionsFor(env, customerId) {
  const subs = [];
  let after = null;
  for (let page = 0; page < STRIPE_MAX_PAGES; page++) {
    let r;
    try {
      r = await fetch("https://api.stripe.com/v1/subscriptions?limit=100" +
        "&customer=" + encodeURIComponent(customerId) +
        (after ? "&starting_after=" + encodeURIComponent(after) : ""), {
        headers: { "Authorization": "Bearer " + env.STRIPE_SECRET_KEY },
      });
    } catch (e) {
      return { ok: false,
               error: "Stripe network: " + String((e && e.message) || e) };
    }
    if (!r.ok) {
      const t = await r.text().catch(function () { return ""; });
      return { ok: false,
               error: "Stripe HTTP " + r.status + " " + t.slice(0, 200) };
    }
    const j = await r.json().catch(function () { return null; });
    if (!j || !Array.isArray(j.data)) {
      return { ok: false, error: "Stripe returned no subscription list" };
    }
    for (const s of j.data) subs.push(s);
    if (!j.has_more) return { ok: true, subs: subs };
    const last = j.data[j.data.length - 1];
    if (!last || !last.id) {
      return { ok: false, error: "Stripe said there is more but sent no page" };
    }
    after = last.id;
  }
  return { ok: false, error: "Stripe customer " + customerId +
    " has more than " + (STRIPE_MAX_PAGES * 100) + " subscriptions" };
}

// Read every known customer's subscriptions and work out the plan the
// account pays for right now. Returns {ok, tier, customerId} or
// {ok:false, error}. Fails (so nothing is saved) when any paying
// subscription has a price this worker doesn't recognise: it never saves
// a plan while that one is unexplained.
async function currentStripePlan(env, userId, customerIds) {
  let best = { tier: "free", customerId: null };
  const unknown = [];
  for (const cus of customerIds) {
    const list = await stripeSubscriptionsFor(env, cus);
    if (!list.ok) return list;
    for (const sub of list.subs) {
      if (STRIPE_PAID_STATUSES.indexOf(sub.status) < 0) continue;
      // A subscription bought for a different account is not this user's.
      const owner = sub.metadata && sub.metadata.user_id;
      if (owner && owner !== userId) continue;
      const items = (sub.items && sub.items.data) || [];
      let tier = null;
      let unknownItem = items.length === 0;
      for (const it of items) {
        const t = stripePlanFromPriceId(env, it && it.price && it.price.id);
        if (!t) { unknownItem = true; continue; }
        if (!tier || STRIPE_TIER_RANK[t] > STRIPE_TIER_RANK[tier]) tier = t;
      }
      if (unknownItem) { unknown.push(sub.id || "?"); continue; }
      if (STRIPE_TIER_RANK[tier] > STRIPE_TIER_RANK[best.tier]) {
        best = { tier: tier, customerId: cus };
      }
    }
  }
  if (unknown.length) {
    // Paying for a price this worker doesn't know: most likely
    // STRIPE_PRO_PRICE_ID / STRIPE_PREMIUM_PRICE_ID is out of date. Saving
    // anything now could downgrade a paying customer, so save nothing:
    // Sum is alerted and Stripe retries.
    return { ok: false, error: "paying subscription with an unknown price " +
      "id (" + unknown.join(", ") + "; check STRIPE_PRO_PRICE_ID / " +
      "STRIPE_PREMIUM_PRICE_ID)" };
  }
  return { ok: true, tier: best.tier, customerId: best.customerId };
}

const STRIPE_LEASE_TTL_SECONDS = 60;
const STRIPE_LEASE_ATTEMPTS = 4;      // waits 0.25 s, 0.5 s, 0.75 s between
const STRIPE_LEASE_WAIT_MS = 250;
const STRIPE_MAX_PAGES = 20;

// syncStripePlan — bring one account's plan in line with Stripe.
//   1. remember the event's Stripe customer for this account;
//   2. take the account's lease, so no other sync for it runs meanwhile
//      (waiting briefly: checkout and "subscription created" usually
//      arrive together). Still busy → {ok:false, busy:true}: the webhook
//      answers 409 and Stripe retries later, after this sync has saved, so
//      the retry reads newer truth;
//   3. read every known customer's current subscriptions from Stripe;
//   4. save through td_apply_stripe_state(), which refuses unless this
//      lease is still held (sql/2026-11-16_profiles_for_every_account.sql);
//   5. give the lease back (if that fails, it expires on its own).
// Any error at any step returns {ok:false}; nothing is saved, and an error
// is never read as "no subscription".
async function syncStripePlan(env, opts) {
  const userId = opts.userId;
  if (opts.customerId) {
    const rec = await recordStripeCustomer(env, userId, opts.customerId);
    if (!rec.ok) return { ok: false, error: "saving the Stripe customer: " + rec.error };
  }
  const token = crypto.randomUUID();
  let held = false;
  for (let i = 0; i < STRIPE_LEASE_ATTEMPTS && !held; i++) {
    if (i) await new Promise(function (r) { setTimeout(r, STRIPE_LEASE_WAIT_MS * i); });
    const a = await acquireStripeLease(env, userId, token);
    if (!a.ok) return { ok: false, error: "taking the sync lease: " + a.error };
    held = a.held;
  }
  if (!held) {
    return { ok: false, busy: true,
             error: "another Stripe sync for this account is running" };
  }
  try {
    const known = await knownStripeCustomers(env, userId);
    if (!known.ok) return { ok: false, error: "reading Stripe customers: " + known.error };
    const customers = known.ids.slice();
    if (opts.customerId && customers.indexOf(opts.customerId) < 0) {
      customers.unshift(opts.customerId);
    }
    if (!customers.length) {
      return { ok: false, error: "no Stripe customer id known for this account" };
    }
    const plan = await currentStripePlan(env, userId, customers);
    if (!plan.ok) return plan;
    const r = await supabaseServiceCall(env, "rpc/td_apply_stripe_state", {
      method: "POST",
      body: JSON.stringify({
        p_user: userId,
        p_tier: plan.tier,
        p_customer: plan.customerId || opts.customerId || null,
        p_lease_token: token,
        p_event_id: opts.eventId,
        p_event_type: opts.eventType,
      }),
    });
    if (!r.ok) return r;
    const out = r.data;
    if (!out || typeof out !== "object" || typeof out.applied !== "boolean") {
      return { ok: false, error: "Supabase returned no result" };
    }
    if (!out.applied) {
      // Our lease ran out before the save (a very slow Stripe read) and
      // another sync may have taken over: retry later rather than save.
      return { ok: false, busy: true, error: "sync lease expired before saving" };
    }
    return { ok: true, tier: out.tier || plan.tier, applied: true,
             reason: out.reason || null };
  } finally {
    const rel = await releaseStripeLease(env, userId, token);
    if (!rel.ok) {
      console.error("Stripe sync lease release failed (it expires in " +
        STRIPE_LEASE_TTL_SECONDS + "s) · user_id=" + userId + " · " + rel.error);
    }
  }
}

// ── Stripe Customer Portal ────────────────────────────────────────
// Self-serve billing management for subscribers: cancel, change card,
// update payment method, view invoices, switch plans. Creates a
// billing_portal.Session and returns the URL for the frontend to
// redirect to. Stripe handles the entire portal UI.
//
// Auth: requires a Supabase Bearer JWT (Authorization header) so we
// can confidently tie this request to a specific user. We then trust
// the user_id from /auth/v1/user — body.email is optional, only used
// as a fallback search hint if profiles.stripe_customer_id is null.
//
// Lookup chain to find the customer:
//   1. Read profiles.stripe_customer_id (cached on first checkout via
//      the webhook handler below). One DB hit, zero Stripe API calls.
//   2. If null, fall back to Stripe customers/search by email AND
//      write the resolved id back to profiles so the next portal
//      open is fast + correct.
//   3. If both fail, return 404 with a helpful message — most likely
//      the user is on a promo/trial path and has no Stripe customer
//      record yet (nothing to manage in the portal).
async function handleStripePortal(request, env, cors) {
  if (!env.STRIPE_SECRET_KEY) {
    return Response.json(
      { ok: false, error: "Stripe not configured" },
      { status: 500, headers: cors }
    );
  }
  let body;
  try { body = await request.json(); }
  catch { return Response.json({ ok: false, error: "Invalid JSON" },
                                { status: 400, headers: cors }); }
  // JWT-required: this opens billing UI for a real account, so we
  // refuse to look up customers without a verified sign-in.
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!bearer || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return Response.json(
      { ok: false, error: "Sign in required to manage billing." },
      { status: 401, headers: cors }
    );
  }
  let userId = null;
  let userEmail = String(body.email || "").trim();
  try {
    const userResp = await fetch(
      env.SUPABASE_URL + "/auth/v1/user",
      { headers: {
          "Authorization": "Bearer " + bearer,
          "apikey": env.SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_KEY || "",
      }}
    );
    if (!userResp.ok) {
      return Response.json(
        { ok: false, error: "Sign-in expired. Please sign in again." },
        { status: 401, headers: cors }
      );
    }
    const userBody = await userResp.json();
    if (!userBody || !userBody.id) {
      return Response.json(
        { ok: false, error: "Auth validation failed (no user id)." },
        { status: 401, headers: cors }
      );
    }
    userId = userBody.id;
    // Prefer the verified email from the JWT over whatever the
    // client sent in the body (which could be stale).
    if (userBody.email) userEmail = String(userBody.email);
  } catch (e) {
    return Response.json(
      { ok: false, error: "Auth validation failed: " + String(e) },
      { status: 502, headers: cors }
    );
  }

  // 1. Try cached stripe_customer_id on profiles
  let customerId = null;
  const profilesBase = env.SUPABASE_URL.replace(/\/+$/, "") +
    "/rest/v1/profiles";
  try {
    const pr = await fetch(
      profilesBase + "?id=eq." + encodeURIComponent(userId) +
        "&select=stripe_customer_id",
      { headers: {
          "apikey": env.SUPABASE_SERVICE_KEY,
          "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
      }}
    );
    if (pr.ok) {
      const rows = await pr.json();
      if (rows && rows[0] && rows[0].stripe_customer_id) {
        customerId = String(rows[0].stripe_customer_id);
      }
    }
  } catch (_) { /* fall through to email lookup */ }

  // 2. Fallback: Stripe customers/search by email
  if (!customerId && userEmail) {
    try {
      const sr = await fetch(
        "https://api.stripe.com/v1/customers/search?query=" +
          encodeURIComponent('email:"' + userEmail + '"') + "&limit=1",
        {
          headers: {
            "Authorization": "Bearer " + env.STRIPE_SECRET_KEY,
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );
      if (sr.ok) {
        const sd = await sr.json();
        if (sd.data && sd.data.length) customerId = sd.data[0].id;
      }
    } catch (e) {
      return Response.json(
        { ok: false, error: "Customer lookup failed: " + String(e) },
        { status: 502, headers: cors }
      );
    }
    // Back-fill profiles.stripe_customer_id so future calls hit the
    // fast path. Upsert, so an account with no profile row gets one.
    // Best-effort — don't block portal open on failure.
    if (customerId) {
      const res = await upsertProfileFields(env, userId,
        { stripe_customer_id: customerId });
      if (!res.ok) {
        console.log("portal customer-id backfill failed · user_id=" +
          userId + " · " + res.error);
      }
      // ...and remember it for the Stripe plan sync, which checks every
      // customer an account has had.
      const rec = await recordStripeCustomer(env, userId, customerId);
      if (!rec.ok) {
        console.log("portal stripe_customers insert failed · user_id=" +
          userId + " · " + rec.error);
      }
    }
  }

  if (!customerId) {
    return Response.json(
      { ok: false,
        error: "No Stripe customer record yet — you're either on a " +
          "promo/trial plan or haven't completed a paid checkout. " +
          "There's nothing to manage in the billing portal until your " +
          "first paid subscription." },
      { status: 404, headers: cors }
    );
  }
  // Create portal session
  const params = new URLSearchParams();
  params.set("customer", customerId);
  params.set("return_url", "https://tickerdesk.io/?portal_returned=1");
  try {
    const r = await fetch(
      "https://api.stripe.com/v1/billing_portal/sessions",
      {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + env.STRIPE_SECRET_KEY,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: params.toString(),
      }
    );
    if (!r.ok) {
      const txt = await r.text();
      return Response.json(
        { ok: false, error: "Portal create failed: " + txt.slice(0, 400) },
        { status: 502, headers: cors }
      );
    }
    const session = await r.json();
    return Response.json(
      { ok: true, url: session.url },
      { headers: cors }
    );
  } catch (e) {
    return Response.json(
      { ok: false, error: "Portal call failed: " + String(e) },
      { status: 502, headers: cors }
    );
  }
}

async function handleStripeWebhook(request, env, cors, ctx) {
  // Diagnostic logging so failures show up in `wrangler tail` and the
  // Cloudflare dashboard Logs tab. Never logs the secret itself.
  const has = {
    STRIPE_SECRET_KEY: !!env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: !!env.STRIPE_WEBHOOK_SECRET,
    SUPABASE_URL: !!env.SUPABASE_URL,
    SUPABASE_SERVICE_KEY: !!env.SUPABASE_SERVICE_KEY,
  };
  console.log("Stripe webhook hit · env present:", JSON.stringify(has));
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET ||
      !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    console.error("Webhook misconfigured — missing env vars:", JSON.stringify(has));
    return new Response("Webhook misconfigured: " + JSON.stringify(has),
      { status: 500 });
  }
  const sig = request.headers.get("stripe-signature");
  if (!sig) {
    console.error("No stripe-signature header on request");
    return new Response("Missing signature", { status: 400 });
  }
  const bodyText = await request.text();
  // Verify signature (HMAC-SHA256 with whsec)
  const ok = await verifyStripeSig(bodyText, sig, env.STRIPE_WEBHOOK_SECRET);
  if (!ok) {
    // Helpful diagnostic without leaking the secret: show the first few
    // chars of the WHSEC we're using + the t/v1 of the incoming signature
    // so we can tell at a glance whether we have the wrong secret.
    const whsecPrefix = env.STRIPE_WEBHOOK_SECRET.slice(0, 10);
    const sigParts = sig.split(",").reduce(function (acc, p) {
      const [k, v] = p.split("=", 2);
      acc[k] = v;
      return acc;
    }, {});
    console.error("Signature verification FAILED · " +
      "configured secret prefix: " + whsecPrefix + "... · " +
      "incoming sig t=" + sigParts.t + " v1=" +
      (sigParts.v1 || "").slice(0, 12) + "...");
    return new Response("Invalid signature", { status: 400 });
  }
  console.log("Signature verified · processing event");
  let evt;
  try { evt = JSON.parse(bodyText); }
  catch { return new Response("Invalid JSON", { status: 400 }); }

  // The event only tells us WHO changed (the user id and Stripe customer
  // id). It does not decide the plan: Stripe can deliver events late, out
  // of order, and retries an event we answered 500 to for up to 3 days,
  // so an old event's payload can describe a plan the customer no longer
  // has. Instead, every event re-reads the customer's CURRENT
  // subscriptions from the Stripe API and saves that (syncStripePlan).

  const type = evt.type;
  const obj = (evt.data && evt.data.object) || {};
  console.log("Event type: " + type + " · obj id: " + (obj && obj.id));
  let userId = null;
  let customerId = null;
  if (type === "checkout.session.completed") {
    userId = obj.client_reference_id || (obj.metadata && obj.metadata.user_id);
    customerId = obj.customer || null;
  } else if (type === "customer.subscription.created" ||
             type === "customer.subscription.updated" ||
             type === "customer.subscription.deleted") {
    userId = obj.metadata && obj.metadata.user_id;
    customerId = obj.customer || null;
  } else {
    console.log("Ignored event type: " + type);
    return stripeWebhookReply(cors, 200, { received: true });
  }
  if (!userId) {
    console.log(type + " has no user_id · nothing to update");
    return stripeWebhookReply(cors, 200, { received: true });
  }
  // Exact duplicate of an event we already applied: nothing to do.
  let res = null;
  if (evt.id) {
    const seen = await stripeEventAlreadyApplied(env, evt.id);
    if (!seen.ok) {
      res = { ok: false, error: "checking for a duplicate: " + seen.error };
    } else if (seen.seen) {
      console.log("duplicate event " + evt.id + " · already applied");
      return stripeWebhookReply(cors, 200, { received: true, duplicate: true });
    }
  }
  if (!res) {
    res = await syncStripePlan(env, {
      userId: userId, customerId: customerId,
      eventId: evt.id || null, eventType: type,
    });
  }
  if (!res.ok && res.busy) {
    // Another sync for this account holds the lease. Nothing was saved;
    // Stripe retries this event later, and that retry reads the newer
    // Stripe state. Normal when several events arrive together: no alert.
    console.log("Stripe " + type + " (" + (evt.id || "no event id") +
      ") for user " + userId + " deferred: " + res.error);
    return stripeWebhookReply(cors, 409,
      { received: false, error: "busy, retry later" });
  }
  if (!res.ok) {
    // The customer's plan did NOT change in our database. Tell Sum, and
    // answer 500 so Stripe retries. A retry is safe: it re-reads the
    // current Stripe state, so it can never bring back an old plan.
    await alertOps(env, ":rotating_light: Stripe " + type + " (" +
      (evt.id || "no event id") + ") could not update the profile of user " +
      userId + ". " + res.error +
      ". Stripe will retry; if this repeats, fix the row in Supabase.");
    return stripeWebhookReply(cors, 500,
      { received: false, error: "profile update failed" });
  }
  console.log("profile synced · user_id=" + userId + " tier=" + res.tier +
    " applied=" + res.applied + (res.reason ? " (" + res.reason + ")" : ""));
  // Analytics (subscribed / cancelled): only after the plan was saved.
  // Fire-and-forget, never throws, does nothing without env.POSTHOG_KEY.
  posthogStripeEvent(env, ctx, evt);
  return stripeWebhookReply(cors, 200, { received: true });
}

function stripeWebhookReply(cors, status, body) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

// ── Product analytics: Stripe outcomes to PostHog ─────────────────────
// Sends `subscribed` (checkout.session.completed for a subscription) and
// `cancelled` (customer.subscription.deleted, when access ends) to
// PostHog's capture API, keyed by the Supabase user id that Stripe carries
// (client_reference_id / metadata.user_id). The browser identifies the
// same user with that id, so these join the visitor's funnel.
// OFF unless env.POSTHOG_KEY is set (the public phc_ project key). Never
// awaited by the webhook, never throws, gives up after 5 s: analytics
// must not break or slow down a payment. No email or name is sent.
const POSTHOG_STRIPE_EVENTS = {
  "checkout.session.completed": "subscribed",
  "customer.subscription.deleted": "cancelled",
};
// Deterministic RFC-4122-shaped id from a Stripe event id (FNV-1a based,
// no crypto needed): the same evt.id always gives the same uuid.
function stripeEventUuid(id) {
  const s = String(id || "");
  let hex = "";
  for (let round = 0; round < 4; round++) {
    let h = 0x811c9dc5 ^ round;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    hex += ("00000000" + h.toString(16)).slice(-8);
  }
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-4" + hex.slice(13, 16) + "-" +
    ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20) + "-" + hex.slice(20, 32);
}

function posthogStripeEvent(env, ctx, evt) {
  try {
    if (!env || !env.POSTHOG_KEY || !evt) return;
    const name = POSTHOG_STRIPE_EVENTS[evt.type];
    if (!name) return;
    const obj = (evt.data && evt.data.object) || {};
    if (evt.type === "checkout.session.completed" && obj.mode &&
        obj.mode !== "subscription") return;
    const meta = obj.metadata || {};
    const userId = obj.client_reference_id || meta.user_id;
    if (!userId) return;
    const item = obj.items && obj.items.data && obj.items.data[0];
    const priceId = item && item.price && item.price.id;
    const plan = meta.plan ||
      (priceId && priceId === env.STRIPE_PRO_PRICE_ID ? "pro"
        : priceId && priceId === env.STRIPE_PREMIUM_PRICE_ID ? "premium" : null);
    const host = String(env.POSTHOG_HOST || "https://us.i.posthog.com").replace(/\/+$/, "");
    const body = JSON.stringify({
      api_key: String(env.POSTHOG_KEY),
      event: name,
      distinct_id: String(userId),
      // Stripe re-sends events; a uuid derived from the event id lets
      // PostHog drop the duplicate instead of counting it twice.
      uuid: stripeEventUuid(evt.id),
      timestamp: evt.created ? new Date(evt.created * 1000).toISOString() : undefined,
      properties: { plan: plan, source: "stripe_webhook", stripe_event: evt.type },
    });
    const ctl = new AbortController();
    const timer = setTimeout(function () { ctl.abort(); }, 5000);
    const sent = Promise.resolve()
      .then(function () {
        return fetch(host + "/i/v0/e/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: body,
          signal: ctl.signal,
        });
      })
      .catch(function (e) { console.warn("PostHog capture failed (ignored):", String(e)); })
      .finally(function () { clearTimeout(timer); });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sent);
  } catch (e) {
    try { console.warn("PostHog capture skipped (ignored):", String(e)); } catch (_) {}
  }
}

// Stripe webhook signature verification (HMAC-SHA256), as Stripe's own
// libraries do it: any of the v1 signatures may match (Stripe sends two
// while a signing secret is being rolled), and the signed timestamp must be
// within 5 minutes of now, so a captured request can't be replayed later.
// Uses WebCrypto since the Cloudflare Worker runtime supports it.
const STRIPE_SIG_TOLERANCE_SECONDS = 300;
async function verifyStripeSig(payload, sig, secret, nowMs) {
  try {
    let ts = null;
    const v1s = [];
    sig.split(",").forEach(function (p) {
      const i = p.indexOf("=");
      if (i < 0) return;
      const k = p.slice(0, i).trim();
      const v = p.slice(i + 1).trim();
      if (k === "t") ts = v;
      if (k === "v1" && v) v1s.push(v);
    });
    if (!ts || !/^\d+$/.test(ts) || !v1s.length) return false;
    const now = Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000);
    if (Math.abs(now - Number(ts)) > STRIPE_SIG_TOLERANCE_SECONDS) return false;
    const signed = ts + "." + payload;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw", enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const buf = await crypto.subtle.sign("HMAC", key, enc.encode(signed));
    const expected = Array.from(new Uint8Array(buf))
      .map(b => b.toString(16).padStart(2, "0")).join("");
    let match = false;
    for (const v1 of v1s) {
      // Timing-safe compare
      if (expected.length !== v1.length) continue;
      let diff = 0;
      for (let i = 0; i < expected.length; i++) {
        diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i);
      }
      if (diff === 0) match = true;
    }
    return match;
  } catch (e) { return false; }
}

// ── Pre-Market Buzz ─────────────────────────────────────────────────
// Top gainers + losers with a one-line catalyst per name. EVERYTHING is
// real upstream data — no fabricated movers or reasons:
//   • DISCOVERY (which names are moving): Polygon's gainers/losers
//     snapshot — the only free "what's moving" list. 15-min delayed by
//     license, so a name that JUST started moving may lag ~15m.
//   • % + price (what's displayed): re-fetched per surfaced name from
//     Yahoo extended-hours (includePrePost) so pre/post-market moves are
//     near-real-time and on the correct (split-adjusted) prior close —
//     Polygon's delayed snapshot materially understated fast low-float
//     movers (e.g. STI showed +247% when it was live +334%) and its
//     prior-close basis could be split-distorted. Falls back to the
//     Polygon snapshot number per-name if Yahoo doesn't answer.
//   • catalyst: the single most-recent Polygon news headline for that
//     ticker, used VERBATIM, and ONLY if published within ~36h. If no
//     recent article exists we emit no catalyst rather than invent one.
//   • company name: from the cached SEC ticker→title map.
// Filters out sub-$1 pennies, sub-$100M micro-caps + leveraged/inverse
// ETFs so the board reads like real single-name catalysts (the way a
// desk scans it).
const PMB_EXCLUDE = new Set([
  "SPY","QQQ","IWM","DIA","TQQQ","SQQQ","SOXL","SOXS","TNA","TZA",
  "SPXL","SPXS","UPRO","SPXU","UVXY","SVXY","VXX","UDOW","SDOW",
  "TMF","TMV","LABU","LABD","FAS","FAZ","NUGT","DUST","YINN","YANG",
  "BOIL","KOLD","GUSH","DRIP","JNUG","JDST","NVDL","NVDU","TSLL","TSLQ",
  "MSTU","MSTX","MSTZ","CONL","BITX","ETHU","USD","ERX","ERY","WEBL",
]);
// Most-recent material SEC filing for a ticker, within the last 4 days,
// used as a catalyst fallback when Polygon news has nothing fresh.
// Skips insider Forms 3/4/5 (rarely THE catalyst) and returns the
// already-human filing headline + the doc URL. Reuses fetchSecFilings
// (CIK map cached 24h, submissions cached 5 min).
// Can this filing explain a big one-day move? Only event filings can:
// 8-K / 6-K current reports (except exhibits-only and holder-vote items),
// 13D stakes and their amendments (an activist adding or cutting), priced
// offerings (424B1/4/5; 424B3/7 for small caps; S-1 / F-1), late-filing
// notices (NT 10-K / NT 10-Q), tender offers and merger filings. Item 5.03
// counts: charter amendments include reverse splits.
// Routine paperwork never counts: passive 13G / 13G-A holders, Form 144
// sale notices, insider Forms 3/4/5, S-8 plan shares, S-3 / F-3 shelf
// registrations, 10-Q / 10-K, proxies. Showing "13G/A" as the reason HUBS
// rose 6% was wrong.
const ROUTINE_8K_ITEMS = ["9.01", "5.07"];
// 424B prospectuses are not all share sales. 424B1 / 424B4 / 424B5 are
// priced offerings: always a catalyst. 424B3 / 424B7 are resale and
// shelf-update prospectuses, which matter for a small company but are
// routine for a big one, so they only count under PMB_SMALL_CAP. 424B2
// (bank structured notes; a big bank files dozens a day) and 424B8 (a late
// copy of another prospectus) never count.
const PMB_SMALL_CAP = 2_000_000_000;
// 0 = not a catalyst, 1 = weak (counts only if no strong filing is in the
// window), 2 = strong. marketCap is in $; null/undefined = unknown.
function catalystRank(form, items, marketCap) {
  const f = String(form || "").toUpperCase().trim();
  if (f === "8-K" || f === "8-K/A" || f === "6-K") {
    const it = String(items || "").split(",").map(function (x) {
      return x.trim(); }).filter(Boolean);
    if (!it.length) return 2;      // items not listed: can't rule it out
    return it.some(function (x) { return ROUTINE_8K_ITEMS.indexOf(x) < 0; })
      ? 2 : 0;
  }
  if (is13D(f)) return 2;
  if (/^424B[145]$/.test(f)) return 2;                  // priced offering
  if (/^424B[37]$/.test(f)) {                           // resale / shelf update
    const big = typeof marketCap === "number" && marketCap >= PMB_SMALL_CAP;
    return big ? 0 : 1;
  }
  if (/^424B/.test(f)) return 0;                        // 424B2 notes, 424B8
  if (/^NT 10-[KQ]\b/.test(f)) return 2;             // late filer
  if (/^[SF]-1(\/A)?$/.test(f)) return 2;              // registration
  return /^(SC TO-T|SC TO-I|SC 14D9|DEFM14A|PREM14A|425)\b/.test(f) ? 2 : 0;
}
function isCatalystFiling(form, items, marketCap) {
  return catalystRank(form, items, marketCap) > 0;
}
// Pick the reason from the last 4 days of filings: the newest strong filing
// (8-K, 13D, priced offering...) wins over any weak one (424B3 / 424B7).
// Reads up to 100 filings, so a bank's daily 424B2 notes can't push its
// real 8-K out of the window.
function pickCatalystFiling(filings, marketCap, now) {
  let weak = null;
  for (const f of filings || []) {     // EDGAR order = most-recent-first
    const d = Date.parse(f.acceptedDate || f.filingDate || "");
    if (isNaN(d)) continue;
    if ((now - d) / 3600000 > 96) break;        // older than 4 days → stop
    const rank = catalystRank(f.form, f.items, marketCap);
    if (rank === 2) return f;
    if (rank === 1 && !weak) weak = f;
  }
  return weak;
}
async function latest8KCatalyst(ticker, marketCap) {
  const res = await fetchSecFilings(ticker, 100);
  const f = pickCatalystFiling((res && res.filings) || [], marketCap,
    Date.now());
  return f ? { label: f.headline || (f.form + " filing"), url: f.url } : null;
}
// Live extended-hours quote for one ticker via Yahoo (includePrePost).
// Returns the latest pre/post/regular print + the true (split-adjusted)
// prior close, so % reflects actual extended-hours trading rather than
// Polygon's 15-min-delayed snapshot. null on any failure (caller keeps
// the Polygon value). Edge-cached 30s.
async function fetchYahooExt(sym) {
  try {
    const url = "https://query1.finance.yahoo.com/v8/finance/chart/" +
      encodeURIComponent(sym) + "?interval=2m&range=1d&includePrePost=true";
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      cf: { cacheTtl: 30 },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    const m = res && res.meta;
    if (!m) return null;
    const prev = (typeof m.chartPreviousClose === "number" && m.chartPreviousClose > 0)
      ? m.chartPreviousClose
      : (typeof m.previousClose === "number" && m.previousClose > 0
          ? m.previousClose : null);
    if (!prev) return null;
    // Latest extended-hours print = last non-null close across the
    // prePost-inclusive series; fall back to regularMarketPrice.
    let last = null;
    const q = res.indicators && res.indicators.quote && res.indicators.quote[0];
    const closes = q && Array.isArray(q.close) ? q.close : null;
    if (closes) {
      for (let i = closes.length - 1; i >= 0; i--) {
        if (typeof closes[i] === "number" && closes[i] > 0) { last = closes[i]; break; }
      }
    }
    if (last == null && typeof m.regularMarketPrice === "number") {
      last = m.regularMarketPrice;
    }
    if (last == null) return null;
    return { price: last, prevClose: prev, pct: (last / prev - 1) * 100 };
  } catch (_) { return null; }
}
// Market Buzz drops sub-$100M names — micro-cap pop-and-drop pumps that
// aren't tradable "buzz".
const PMB_CAP_FLOOR = 100_000_000;
// Current market cap for one ticker via Polygon's reference endpoint
// (has caps for essentially every listed name, incl. nano-caps our own
// universes lack). Shares the 24h "mc:" mem-cache with the /?mktcap=
// handler. Returns the cap in $, 0 if Polygon answered but reported no
// cap (a junk signal — the caller drops these), or null if the lookup
// itself failed (the caller keeps these — fail open on transient errors).
async function fetchMktCap(ticker, key) {
  const cached = memGet("mc:" + ticker, 86_400_000);   // 24h
  if (cached !== null) return cached;
  let mc = null;
  try {
    const r = await fetch("https://api.polygon.io/v3/reference/tickers/" +
      encodeURIComponent(ticker) + "?apiKey=" + key,
      { signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const j = await r.json();
      const v = j && j.results && j.results.market_cap;
      mc = (typeof v === "number") ? v : 0;   // 0 = looked up, none reported
    }
  } catch (_) { mc = null; }
  if (mc !== null) memPut("mc:" + ticker, mc);
  return mc;
}
// Day movers ≥ a % threshold, with today's cumulative volume — the raw
// material for the desk's recent-IPO runner scan. Deliberately dumb: it
// returns every liquid name above the threshold and lets the client join
// against the published IPO universe + average-volume table, so the
// universe definition lives in one place (ipo_universe.py) instead of
// being duplicated here. Full-market snapshot = one Polygon call.
async function fetchDayMovers(env, minPct) {
  if (!env.POLYGON_API_KEY) {
    return { error: "POLYGON_API_KEY not configured", movers: [] };
  }
  try {
    const r = await fetch(
      "https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers?apiKey=" +
      env.POLYGON_API_KEY, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) return { error: "snapshot " + r.status, movers: [] };
    const j = await r.json();
    const all = Array.isArray(j.tickers) ? j.tickers : [];
    const out = [], dn = [];
    for (const t of all) {
      const pct = t.todaysChangePerc;
      if (pct == null || Math.abs(pct) < minPct) continue;
      const tk = (t.ticker || "").toUpperCase();
      if (!tk || /[.\-]/.test(tk)) continue;
      const px = (t.day && t.day.c) || (t.lastTrade && t.lastTrade.p) ||
                 (t.prevDay && t.prevDay.c) || null;
      if (px == null || px < 2) continue;          // no sub-$2 pennies
      const vol = (t.day && t.day.v) || 0;
      const row = { t: tk, pct: Math.round(pct * 10) / 10,
                    px: Math.round(px * 100) / 100, vol: vol };
      (pct > 0 ? out : dn).push(row);
    }
    out.sort(function (a, b) { return b.pct - a.pct; });
    dn.sort(function (a, b) { return a.pct - b.pct; });
    return {
      generated: new Date().toISOString(),
      min_pct: minPct,
      scanned: all.length,
      count: out.length,
      movers: out.slice(0, 400),          // up-side (back-compat field)
      losers: dn.slice(0, 400),           // down-side, most-negative first
      delay_minutes: 15,
      note: ("Polygon full-market snapshot (15-min delayed). vol = today's " +
             "cumulative regular-session volume. movers = up >= min%, " +
             "losers = down >= min%."),
    };
  } catch (e) {
    return { error: String(e), movers: [] };
  }
}
async function fetchPremarketBuzz(env) {
  if (!env.POLYGON_API_KEY) {
    return { error: "POLYGON_API_KEY not configured", gainers: [], losers: [] };
  }
  const key = env.POLYGON_API_KEY;
  async function snap(dir) {
    try {
      const r = await fetch(
        "https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/" +
          dir + "?apiKey=" + key,
        { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return [];
      const j = await r.json();
      return j.tickers || [];
    } catch (_) { return []; }
  }
  // Full-market snapshot — ALL ~11k US tickers in one call. Polygon's
  // gainers/losers snapshot only returns ~20 names sorted purely by %, so
  // it's dominated by micro-cap pumps and the liquid ≥$100M movers we want
  // never appear. Scanning the whole market lets us apply a liquidity gate
  // first, THEN sort by % — surfacing real tradable movers. Gated behind
  // env.PMB_FULL_SCAN because parsing this ~6MB payload needs the Workers
  // Paid CPU budget (the free plan's 10ms limit would kill it). Returns
  // null on any failure so the caller falls back to gainers/losers.
  async function allTickersSnapshot() {
    try {
      const r = await fetch(
        "https://api.polygon.io/v2/snapshot/locale/us/markets/stocks/tickers?apiKey=" + key,
        { signal: AbortSignal.timeout(12000) });
      if (!r.ok) return null;
      const j = await r.json();
      return Array.isArray(j.tickers) ? j.tickers : null;
    } catch (_) { return null; }
  }
  // Liquidity gate — strip pennies + illiquid names so the %-sort isn't
  // swamped by micro-cap pumps (real ≥$100M movers clear these easily). The
  // definitive ≥$100M check still happens later via market cap; this just
  // narrows ~11k names to the top liquid movers per side worth cap-checking.
  const PRICE_FLOOR = 3;         // $ — skip sub-$3 pennies
  const DOLLARVOL_FLOOR = 15e6;  // $ — day volume × price; real liquidity
  function snapPx(t) {
    return (t.day && t.day.c) || (t.lastTrade && t.lastTrade.p) ||
           (t.prevDay && t.prevDay.c) || null;
  }
  function liquidMovers(all, dir) {
    const out = [];
    for (const t of all) {
      const pct = t.todaysChangePerc;
      if (pct == null) continue;
      if (dir === "up" ? pct <= 0 : pct >= 0) continue;
      const px = snapPx(t);
      if (px == null || px < PRICE_FLOOR) continue;
      // Liquidity = "is this a real, tradable name", so measure it on
      // TODAY's dollar volume OR yesterday's — whichever is larger.
      // day.v is 0 until the opening bell, so gating on it alone
      // emptied the entire board pre-market (the pane's whole purpose)
      // and starved it through the first minutes of RTH while volume
      // ramped. prevDay volume is a fine liquidity proxy at those hours;
      // micro-cap pumps still fail both legs.
      const dayDV = px * ((t.day && t.day.v) || 0);
      const prevDV = (((t.prevDay && t.prevDay.c) || px) *
                      ((t.prevDay && t.prevDay.v) || 0));
      if (Math.max(dayDV, prevDV) < DOLLARVOL_FLOOR) continue;
      out.push(t);
    }
    out.sort(function (a, b) {
      return dir === "up"
        ? b.todaysChangePerc - a.todaysChangePerc
        : a.todaysChangePerc - b.todaysChangePerc;
    });
    return out.slice(0, 60);   // top 60 liquid movers per side (pre-cap-check)
  }
  // Name lookup from the cached SEC ticker map (one fetch, 24h edge cache).
  let nameByTk = {};
  try {
    const secMap = await fetchSecTickerMap();
    if (secMap) {
      Object.keys(secMap).forEach(function (k) {
        const o = secMap[k];
        if (o && o.ticker) nameByTk[String(o.ticker).toUpperCase()] = o.title;
      });
    }
  } catch (_) {}
  // Full-market scan is OFF unless env.PMB_FULL_SCAN==="1" (needs Workers
  // Paid — see allTickersSnapshot). Until then, and on any snapshot
  // failure, fall back to the ~20-name gainers/losers snapshot so the
  // endpoint stays safe on the free plan.
  let gRaw, lRaw, moverSource;
  const all = env.PMB_FULL_SCAN === "1" ? await allTickersSnapshot() : null;
  if (all && all.length) {
    gRaw = liquidMovers(all, "up");
    lRaw = liquidMovers(all, "down");
    moverSource = "full-snapshot";
  } else {
    [gRaw, lRaw] = await Promise.all([snap("gainers"), snap("losers")]);
    moverSource = "gainers-losers";
  }
  function shape(arr) {
    const out = [];
    for (const t of arr) {
      const tk = (t.ticker || "").toUpperCase();
      const pct = t.todaysChangePerc;
      if (!tk || pct == null || PMB_EXCLUDE.has(tk)) continue;
      if (/[.\-]/.test(tk)) continue;             // skip pref/warrant/unit classes
      // REQUIRE a real SEC operating-company name — the single cleanest
      // filter. Leveraged ETNs / inverse notes / structured products
      // (ONDL, XNDX, LUNL, etc.) that flood the raw gainers/losers feed
      // aren't SEC-registered operating companies, so they're absent
      // from company_tickers.json and drop out here — leaving a board of
      // real single-name movers the way a desk actually scans it.
      const name = nameByTk[tk];
      if (!name) continue;
      const price = (t.day && t.day.c) ||
                    (t.lastTrade && t.lastTrade.p) ||
                    (t.prevDay && t.prevDay.c) || null;
      if (price != null && price < 1) continue;   // drop sub-$1 pennies
      out.push({
        ticker: tk,
        name:   name,
        pct:    Math.round(pct * 10) / 10,
        price:  price != null ? Math.round(price * 100) / 100 : null,
      });
      if (out.length >= 40) break;   // deep candidate pool (pre-filter)
    }
    return out;
  }
  // Candidate pools (up to 40 each), then attach catalysts, then keep
  // the names that read like real desk "buzz": ones with a genuine
  // recent news catalyst OR liquid enough (≥ $5) to be a real mover —
  // dropping the unexplained sub-$5 micro-cap pumps that otherwise
  // dominate the raw %-feed. %-ranked within each column like a desk
  // board. Falls back to top movers if a quiet session yields too few.
  const gCand = shape(gRaw);
  const lCand = shape(lRaw);
  // ── Market-cap floor ($100M) FIRST ───────────────────────────────
  // The raw feed is topped by micro-cap pumps, so scan a DEEP pool (above)
  // and drop everything sub-$100M up front — cheaply, since fetchMktCap is
  // 24h-cached — leaving a fuller board of tradable names further down the
  // list that the old top-16 cut off. Doing it here (before the pricier
  // Yahoo re-pricing) also means Yahoo only runs on the survivors. Cases:
  //   • number ≥ floor → keep. number < floor → drop (real micro-cap).
  //   • 0 (Polygon answered 200 but reported NO market cap) → drop — a
  //     junk signal (SPAC warrants / shells / oddball symbols).
  //   • null (the lookup itself failed) → KEEP (fail open) so a transient
  //     Polygon hiccup never blanks the board.
  await Promise.all(gCand.concat(lCand).map(async function (r) {
    r.market_cap = await fetchMktCap(r.ticker, key);
  }));
  function aboveCapFloor(r) {
    if (r.market_cap == null) return true;   // lookup failed → fail open
    return r.market_cap >= PMB_CAP_FLOOR;     // 0 (no cap reported) → drop
  }
  const gCap = gCand.filter(aboveCapFloor);
  const lCap = lCand.filter(aboveCapFloor);
  // ── Live re-pricing ──────────────────────────────────────────────
  // Overwrite each survivor's pct + price with Yahoo extended-hours so the
  // displayed number is the true near-real-time move on a split-adjusted
  // basis. Per name: keep Polygon's value only if Yahoo doesn't answer.
  await Promise.all(gCap.concat(lCap).map(async function (row) {
    const y = await fetchYahooExt(row.ticker);
    if (y && y.pct != null && isFinite(y.pct) && y.price != null) {
      row.pct         = Math.round(y.pct * 10) / 10;
      row.price       = Math.round(y.price * 100) / 100;
      row.prev_close  = Math.round(y.prevClose * 100) / 100;
      row.price_basis = "yahoo-ext";
    }
  }));
  // Re-rank with the corrected numbers: gainers must be up, losers down,
  // price >= $1, sorted by magnitude. Drops the Polygon sign-flips and
  // stale prints that Yahoo reveals as actually flat.
  function liveRank(arr, dir) {
    return arr
      .filter(function (r) { return r.price == null || r.price >= 1; })
      .filter(function (r) { return dir === "up" ? r.pct > 0 : r.pct < 0; })
      .sort(function (a, b) { return dir === "up" ? b.pct - a.pct : a.pct - b.pct; });
  }
  const gRank = liveRank(gCap, "up");
  const lRank = liveRank(lCap, "down");
  async function attachCatalyst(row) {
    try {
      const nr = await fetch(
        "https://api.polygon.io/v2/reference/news?ticker=" + row.ticker +
          "&limit=1&order=desc&sort=published_utc&apiKey=" + key,
        { signal: AbortSignal.timeout(6000) });
      if (!nr.ok) return;
      const nj = await nr.json();
      const a = (nj.results || [])[0];
      if (a && a.title && a.published_utc) {
        const ageH = (Date.now() - new Date(a.published_utc).getTime()) / 3600000;
        if (ageH <= 36) {
          row.catalyst = a.title;
          row.catalyst_url = a.article_url || null;
        }
      }
    } catch (_) {}
  }
  await Promise.all(gRank.concat(lRank).map(attachCatalyst));
  // EDGAR 8-K fallback — Polygon's news tier doesn't carry the fresh
  // micro-cap press releases that drive these pops (verified: no XOS
  // article on its +172% day). But the catalyst is almost always filed
  // as an 8-K/424B5/13D within minutes. For any mover STILL without a
  // catalyst, pull its most recent non-insider filing inside 4 days and
  // use the human filing headline ("8-K · Material Agreement",
  // "Prospectus supplement / shelf takedown", etc.) as the why. Bounded
  // to the names that need it.
  const needEdgar = gRank.concat(lRank)
    .filter(function (r) { return !r.catalyst; }).slice(0, 14);
  await Promise.all(needEdgar.map(async function (row) {
    try {
      const f = await latest8KCatalyst(row.ticker, row.market_cap);
      if (f) {
        row.catalyst = f.label;
        row.catalyst_url = f.url;
        row.catalyst_src = "edgar";
      }
    } catch (_) {}
  }));
  // Buzz filter: catalyst OR price ≥ $5. If that leaves < 4 in a column
  // (quiet pre-market), fall back to the raw top movers so the pane is
  // never misleadingly empty.
  function buzzPick(cand) {
    const buzz = cand.filter(function (r) {
      return r.catalyst || (r.price != null && r.price >= 5);
    });
    const picked = (buzz.length >= 4 ? buzz : cand).slice(0, 12);
    return picked;
  }
  const gainers = buzzPick(gRank);
  const losers  = buzzPick(lRank);
  // How many displayed rows got the live Yahoo number vs fell back to
  // the Polygon snapshot — surfaces pricing-source health for QA.
  const allShown = gainers.concat(losers);
  const livePriced = allShown.filter(function (r) {
    return r.price_basis === "yahoo-ext";
  }).length;
  return {
    generated:     new Date().toISOString(),
    total:         gainers.length + losers.length,
    up:            gainers.length,
    down:          losers.length,
    top_ticker:    gainers[0] ? gainers[0].ticker : null,
    top_pct:       gainers[0] ? gainers[0].pct : null,
    gainers:       gainers,
    losers:        losers,
    source:        "polygon+yahoo",
    mover_source:  moverSource,
    price_basis:   "yahoo-extended",
    live_priced:   livePriced,
    priced_total:  allShown.length,
    // Pricing is near-real-time extended-hours; the LIST of names is
    // discovered from Polygon's 15-min-delayed snapshot, so a brand-new
    // mover can take ~15m to appear.
    delay_minutes: 0,
    discovery:     "polygon-snapshot-15m",
  };
}

// ── In-memory micro-cache ────────────────────────────────────────────────
// The Cache API (caches.default) is INERT on *.workers.dev domains but LIVE on
// the custom domain (api.tickerdesk.io) that production traffic now uses — so
// the edge cache in the handlers below is real for users, and this in-memory
// layer is a second-tier fallback (covers *.workers.dev hits + cross-POP
// misses). Before the custom-domain cutover the edge cache never hit and
// every poll re-ran the full Polygon fan-out (live-flow
// measured 5-7s, and N× the upstream load under concurrent pollers, the kind
// of burst that can trip the Polygon Starter rate limit). This module-global
// TTL cache lives on the warm isolate and works regardless of domain, so
// repeat polls within the TTL return instantly and share one upstream batch.
// Bounded to cap memory. (The Cache API calls stay — they start working for
// free if the worker ever moves behind a custom domain / route.)
const MEM_CACHE = new Map();   // key -> { ts, data }
function memGet(key, ttlMs) {
  const e = MEM_CACHE.get(key);
  if (e && (Date.now() - e.ts) < ttlMs) return e.data;
  if (e) MEM_CACHE.delete(key);
  return null;
}
function memPut(key, data) {
  MEM_CACHE.set(key, { ts: Date.now(), data });
  if (MEM_CACHE.size > 64) MEM_CACHE.delete(MEM_CACHE.keys().next().value);
}

/** Live US economic calendar for the desk. Primary source is Nasdaq's
 *  economic-events API, which carries the ACTUAL column (like Finviz) and
 *  fills in through the day. Falls back to the ForexFactory weekly XML
 *  (schedule + impact, no actuals) if Nasdaq is unreachable. */
const _EC_HI = /(non-?farm|payroll|\bnfp\b|\bcpi\b|consumer price|\bpce\b|\bfomc\b|fed interest|federal funds|interest rate|\bgdp\b|ism manufacturing|ism services|ism non|retail sales|unemployment rate|(initial|jobless) claims|\bppi\b|producer price|powell|jackson hole)/i;
const _EC_MED = /(\bjolts\b|\badp\b|consumer confidence|consumer sentiment|durable goods|housing starts|building permits|chicago pmi|philly|empire|trade balance|factory orders|construction spending|pending home|(new|existing) home|industrial production|manufacturing pmi|services pmi)/i;
function _ecImpact(title) {
  if (_EC_HI.test(title)) return "High";
  if (_EC_MED.test(title)) return "Medium";
  return "Low";
}
function _ecTime(t) {
  t = (t || "").trim();
  if (!t || /[ap]m$/i.test(t)) return t;      // already 12h, or "All Day"
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);    // Nasdaq gives 24h ET clock
  if (!m) return t;
  let h = parseInt(m[1], 10); const mm = m[2];
  const ap = h >= 12 ? "pm" : "am";
  h = h % 12; if (h === 0) h = 12;
  return h + ":" + mm + ap;
}
async function _econNasdaqRows(dateISO) {
  const r = await fetch(
    "https://api.nasdaq.com/api/calendar/economicevents?date=" + dateISO,
    { headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        "Accept": "application/json",
        "Accept-Language": "en-US,en;q=0.9",
      } });
  if (!r.ok) throw new Error("nasdaq " + r.status);
  const j = await r.json();
  return (j && j.data && j.data.rows) || [];
}

// Weekly US releases that land on the same weekday (1=Mon) in a normal
// week. They tell us which calendar day a Nasdaq response really covers.
// Holidays move them (a Monday holiday pushes the bill auctions to
// Tuesday), so samples from holiday weeks are not counted (econDateShift).
const ECON_WEEKDAY_ANCHORS = [
  [/^3-month bill auction/i, 1],
  [/^6-month bill auction/i, 1],
  [/^redbook/i, 2],
  [/mba mortgage applications/i, 3],
  [/crude oil inventories/i, 3],
  [/initial jobless claims/i, 4],
  [/natural gas storage/i, 4],
  [/baker hughes/i, 5],
];

// Federal holidays the stock market trades through but Treasury auctions
// and agency releases do not (Columbus Day, Veterans Day). With
// MARKET_HOLIDAYS they mark the weeks whose release days may move.
const FEDERAL_ONLY_HOLIDAYS = [
  "2025-10-13", "2025-11-11",
  "2026-10-12", "2026-11-11",
  "2027-10-11", "2027-11-11",
];

// True when the Mon-Fri week containing `iso` has a market or federal
// holiday, or `iso` is in a year the tables don't cover.
function _econHolidayWeek(iso) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);   // its Monday
  const year = iso.slice(0, 4);
  if (!MARKET_HOLIDAYS.some(function (h) { return h.slice(0, 4) === year; }))
    return true;                                  // unknown year: no trust
  for (let i = 0; i < 5; i++) {
    const day = d.toISOString().slice(0, 10);
    if (MARKET_HOLIDAYS.indexOf(day) >= 0 ||
        FEDERAL_ONLY_HOLIDAYS.indexOf(day) >= 0) return true;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return false;
}

function _isoAddDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Nasdaq's ?date=D has, since about 2026-11, returned the US releases of
// the day BEFORE D (date=2026-11-17 held Monday 11-16's Empire State
// print; date=2026-11-16 held only Sunday-evening Asia releases), so the
// desk's live call came back empty. Vote with the fixed-weekday releases:
// returns the day offset to ADD to the wanted date when querying (1 when
// Nasdaq lags a day, 0 when it is right), null without clear evidence, or
// ECON_SHIFT_CONFLICT when the counted anchors disagree with each other.
// The caller may fall back to older samples on null, never on a conflict:
// current disagreement beats last week's evidence.
// `samples` = [{ query: "YYYY-MM-DD", titles: [US event names] }].
// Rules, so a correctly dated feed is never shifted:
//   * an anchor is not counted when the queried day's week, or the week
//     of the day the anchor points to, has a holiday: releases and
//     auctions move in those weeks (a correct Tuesday bill auction after
//     a Monday holiday would otherwise vote for a one-day lag);
//   * every counted anchor must agree (any disagreement -> conflict);
//   * a nonzero shift needs at least two different anchors behind it.
const ECON_SHIFT_CONFLICT = "conflict";
function econDateShift(samples) {
  const votes = {};
  (samples || []).forEach(function (sm) {
    if (_econHolidayWeek(sm.query)) return;
    const qdow = new Date(sm.query + "T12:00:00Z").getUTCDay();
    const seen = {};
    (sm.titles || []).forEach(function (t) {
      ECON_WEEKDAY_ANCHORS.forEach(function (a, ai) {
        if (!a[0].test(String(t || "").trim()) || seen[ai]) return;
        seen[ai] = 1;
        // the response is for weekday a[1]; query = that day + shift
        let sh = ((qdow - a[1]) % 7 + 7) % 7;
        if (sh === 6) sh = -1;
        if (sh > 1) sh = 99;               // no plausible shift: disagrees
        else if (_econHolidayWeek(_isoAddDays(sm.query, -sh))) return;
        votes[sh] = votes[sh] || {};
        votes[sh][ai] = 1;
      });
    });
  });
  const keys = Object.keys(votes);
  if (!keys.length) return null;
  if (keys.length > 1 || keys[0] === "99") return ECON_SHIFT_CONFLICT;
  const shift = parseInt(keys[0], 10);
  const anchors = Object.keys(votes[keys[0]]).length;
  if (shift !== 0 && anchors < 2) return null;
  return shift;
}

function _econUsTitles(rows) {
  return rows.filter(function (r) {
    return String(r.country || "").toLowerCase() === "united states";
  }).map(function (r) { return r.eventName; });
}

async function _econFromNasdaq(dateISO) {
  // the offset is learned from the data and kept for 6h; with no
  // evidence yet, look at the wanted day and the next one. No evidence
  // there (a holiday week, a thin day): learn it from the same two days
  // a week earlier, which are usually a normal week. If this week's
  // anchors DISAGREE, use no shift and do not consult last week: an old
  // +1 would put Tuesday's releases on Monday.
  let shift = memGet("econshift", 6 * 3600_000);
  const got = {};
  if (shift === null) {
    const sample = async function (qs, keep) {
      const res = await Promise.all(qs.map(_econNasdaqRows));
      if (keep) qs.forEach(function (q, i) { got[q] = res[i]; });
      return econDateShift(qs.map(function (q, i) {
        return { query: q, titles: _econUsTitles(res[i]) };
      }));
    };
    shift = await sample([dateISO, _isoAddDays(dateISO, 1)], true);
    if (shift === null) {
      shift = await sample([_isoAddDays(dateISO, -7), _isoAddDays(dateISO, -6)],
                           false).catch(function () { return null; });
    }
    if (typeof shift === "number") memPut("econshift", shift);
    else shift = 0;                     // no evidence, or a conflict
  }
  const q = _isoAddDays(dateISO, shift);
  const rows = got[q] || await _econNasdaqRows(q);
  const p = dateISO.split("-");                    // YYYY-MM-DD
  const ffDate = p[1] + "-" + p[2] + "-" + p[0];   // MM-DD-YYYY (frontend fmt)
  const events = [];
  for (const row of rows) {
    if (String(row.country || "").toLowerCase() !== "united states") continue;
    const title = String(row.eventName || "").trim();
    if (!title) continue;
    events.push({
      date:     ffDate,
      time:     _ecTime(row.gmt),
      title:    title,
      impact:   _ecImpact(title),
      forecast: String(row.consensus || "").trim(),
      previous: String(row.previous || "").trim(),
      // Nasdaq fills "no number" (speeches) with a literal &nbsp;
      actual:   String(row.actual || "").replace(/&nbsp;/g, " ").trim(),
    });
  }
  // Nasdaq lists sub-indices under identical generic names (e.g. "House
  // Price Index" ×3, "S&P/CS HPI Composite - 20 n.s.a." ×2). Collapse rows
  // that share a time+title to the single most COMPLETE one (most of
  // actual/forecast/previous populated), preserving chronological order.
  const _score = function (e) {
    return (e.actual ? 1 : 0) + (e.forecast ? 1 : 0) + (e.previous ? 1 : 0);
  };
  const order = [], best = {};
  for (const e of events) {
    const k = e.time + "|" + e.title.toLowerCase();
    if (!(k in best)) { order.push(k); best[k] = e; }
    else if (_score(e) > _score(best[k])) best[k] = e;
  }
  return order.map(function (k) { return best[k]; });
}
function _ffTag(block, tag) {
  const m = new RegExp("<" + tag +
    ">(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</" + tag + ">", "i").exec(block);
  return m ? m[1].trim() : "";
}
async function _econFromFF() {
  const r = await fetch(
    "https://nfs.faireconomy.media/ff_calendar_thisweek.xml",
    { headers: { "User-Agent": "Mozilla/5.0" }, cf: { cacheTtl: 120 } });
  if (!r.ok) throw new Error("ff " + r.status);
  const xml = await r.text();
  const events = [];
  const parts = xml.split(/<event>/i).slice(1);
  for (const p of parts) {
    const block = p.split(/<\/event>/i)[0];
    if (_ffTag(block, "country") !== "USD") continue;
    events.push({
      date:     _ffTag(block, "date"),
      time:     _ffTag(block, "time"),
      title:    _ffTag(block, "title"),
      impact:   _ffTag(block, "impact"),
      forecast: _ffTag(block, "forecast"),
      previous: _ffTag(block, "previous"),
      actual:   _ffTag(block, "actual"),
    });
  }
  return events;
}
async function fetchEconCalendar() {
  const etDate = new Date()
    .toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  try {
    // A successful Nasdaq response with zero events is the truth on
    // weekends/holidays — return it. Falling through to ForexFactory
    // only swapped a correct empty day for FF's 429s on Cloudflare IPs
    // (502 all weekend, found 2026-09-27). FF is for Nasdaq ERRORS only.
    const events = await _econFromNasdaq(etDate);   // has Actual
    // `date` + `scope`: this is ONE day's list, so an empty one means a
    // quiet day, not an out-of-date calendar (the site checks both)
    return { updated: new Date().toISOString(), tz: "America/New_York",
      source: "nasdaq-live", date: etDate, scope: "day", events };
  } catch (e) { /* Nasdaq unreachable: fall through to FF */ }
  const events = await _econFromFF();               // schedule only, no actuals
  return { updated: new Date().toISOString(), tz: "America/New_York",
    source: "forexfactory-live", date: etDate, scope: "week", events };
}

/** My Reports — GET /my-reports (Bearer JWT). Lists the signed-in user's
 *  own ad-hoc/alt-data reports from report_generations and mints short-lived
 *  signed URLs to the private user-reports bucket. Storage access stays
 *  server-side (service key); the client only ever sees its own signed URLs.
 *  Optional ?ticker=X to fetch just that name (used by the generate poll). */
async function handleMyReports(request, env, cors) {
  const url = new URL(request.url);
  const tf = (url.searchParams.get("ticker") || "").toUpperCase().trim();
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!bearer || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return Response.json({ ok: false, error: "Sign in required." },
      { status: 401, headers: cors });
  }
  let uid = "";
  try {
    const ur = await fetch(env.SUPABASE_URL + "/auth/v1/user", {
      headers: { "Authorization": "Bearer " + bearer,
                 "apikey": env.SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_KEY } });
    if (!ur.ok) return Response.json({ ok: false, error: "Sign-in expired." },
      { status: 401, headers: cors });
    const ub = await ur.json();
    uid = ub && ub.id;
  } catch (e) {
    return Response.json({ ok: false, error: "auth: " + String(e) },
      { status: 502, headers: cors });
  }
  if (!uid) return Response.json({ ok: false, error: "No user." },
    { status: 401, headers: cors });

  let rows = [];
  try {
    let q = env.SUPABASE_URL + "/rest/v1/report_generations?user_id=eq." +
      encodeURIComponent(uid) + "&storage_path=not.is.null" +
      "&select=ticker,kind,report_type,created_at,completed_at,storage_path" +
      "&order=created_at.desc&limit=50";
    if (tf && /^[A-Z.\-]{1,8}$/.test(tf)) q += "&ticker=eq." + encodeURIComponent(tf);
    const r = await fetch(q, { headers: {
      "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
      "apikey": env.SUPABASE_SERVICE_KEY } });
    rows = r.ok ? await r.json() : [];
  } catch (e) { rows = []; }

  // 6h reading window (was 600s — a 10-minute link meant anyone opening
  // a report from a list rendered earlier hit Supabase's raw InvalidJWT
  // "exp claim timestamp check failed" JSON where the PDF should be).
  // The client ALSO re-fetches a fresh URL at click time now, so this is
  // belt-and-braces, not the only guard.
  const sign = async (path) => {
    try {
      const sr = await fetch(env.SUPABASE_URL +
        "/storage/v1/object/sign/user-reports/" + path, {
        method: "POST",
        headers: { "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
                   "apikey": env.SUPABASE_SERVICE_KEY,
                   "Content-Type": "application/json" },
        body: JSON.stringify({ expiresIn: 21600 }) });
      if (!sr.ok) return null;
      const sj = await sr.json();
      const rel = sj.signedURL || sj.signedUrl || "";
      return rel ? env.SUPABASE_URL + "/storage/v1" + rel : null;
    } catch (e) { return null; }
  };

  // Rows linked before the sidecar fix point AT an appendix file and
  // duplicate their report's row — drop them from the listing so the
  // history shows one entry per report retroactively.
  rows = rows.filter((r) => !/_appendix\.pdf$/i.test(r.storage_path || ""));

  const out = [];
  for (const row of rows) {
    const signedUrl = await sign(row.storage_path);
    // v4 ships an evidence appendix beside the core under the same stem
    // (<stem>_appendix.pdf). It is deliberately NOT its own
    // report_generations row — that produced two identical ticker
    // entries with the appendix on top — so surface it here as a
    // secondary link on the report's row. Signing an absent object just
    // returns null, which older (v3-era) rows hit harmlessly.
    let appendixUrl = null;
    if (/\.pdf$/i.test(row.storage_path) &&
        !/_appendix\.pdf$/i.test(row.storage_path)) {
      appendixUrl = await sign(
        row.storage_path.replace(/\.pdf$/i, "_appendix.pdf"));
    }
    out.push({ ticker: row.ticker, kind: row.kind || row.report_type,
      created_at: row.completed_at || row.created_at, url: signedUrl,
      appendix_url: appendixUrl });
  }
  return Response.json({ ok: true, reports: out }, { headers: cors });
}

// ── One-click email unsubscribe (RFC 8058) ───────────────────────────
// The Daily Brief email carries a List-Unsubscribe header + footer link
// pointing here with ?u=<user_id>&t=<sig>, where sig = first 40 hex of
// HMAC-SHA256(SUPABASE_SERVICE_KEY, user_id); email-list links carry
// ?e=<email> signed over "brief-unsub:<email>". We recompute the HMAC with
// the same shared service key and, on match, call brief_unsubscribe, which
// stops the brief for that address on the account AND the email list —
// no login required. Handles both
// GET (a human clicking the footer link → HTML confirmation) and POST
// (the mail client's one-click List-Unsubscribe-Post → 200).
function _timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}
// First 40 hex of HMAC-SHA256(SUPABASE_SERVICE_KEY, msg). daily_brief.py
// computes the same digest (`_hmac40`), so the two must stay in step.
async function _hmac40(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)]
    .map(function (b) { return b.toString(16).padStart(2, "0"); })
    .join("").slice(0, 40);
}
const _BRIEF_HTML_HDR = { "Content-Type": "text/html; charset=utf-8",
                          "X-Content-Type-Options": "nosniff" };
// Callers pass only fixed strings (never user input) as title / msg.
function _briefPage(title, msg, status) {
  return new Response(
    '<!doctype html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + '</title>' +
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,' +
    'sans-serif;max-width:460px;margin:64px auto;padding:0 20px;text-align:center;">' +
    '<h2 style="margin:0 0 10px;color:#1a1a1a;">' + title + '</h2>' +
    '<p style="color:#555;line-height:1.6;">' + msg + '</p>' +
    '<p style="margin-top:22px;"><a href="https://tickerdesk.io" ' +
    'style="color:#c8891a;text-decoration:none;font-weight:600;">' +
    'Return to TickerDesk &rarr;</a></p></div>',
    { status: status || 200, headers: _BRIEF_HTML_HDR });
}
// Service-role call to Supabase REST (bypasses RLS; worker-only key).
function _svcFetch(env, path, init) {
  const opt = init || {};
  return fetch(env.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/" + path, {
    method: opt.method || "GET",
    headers: Object.assign({
      "apikey": env.SUPABASE_SERVICE_KEY,
      "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
      "Content-Type": "application/json",
    }, opt.headers || {}),
    body: opt.body,
  });
}

// The "code" field of a PostgREST / Postgres JSON error body, or "" when
// the body isn't such an error (HTML error pages, proxies, empty bodies).
function _pgrstCode(text) {
  try {
    const j = JSON.parse(text);
    return j && typeof j === "object" && typeof j.code === "string" ? j.code : "";
  } catch (e) {
    return "";
  }
}

// Calls one of the Daily Brief SQL functions (sql/2026-11-16_brief_signups.sql)
// through PostgREST. Returns the parsed result; throws on any failure so
// callers never act on a write that didn't happen.
async function _briefRpc(env, fn, args) {
  const r = await _svcFetch(env, "rpc/" + fn, {
    method: "POST", body: JSON.stringify(args) });
  if (!r.ok) {
    const raw = await r.text();
    const err = new Error("rpc " + fn + " " + r.status + " " + raw.slice(0, 200));
    // Only PostgREST's structured "function not found" error (JSON
    // code PGRST202, sent when the SQL file hasn't been run yet) counts
    // as a missing function. Any other failure, including an unrelated
    // 404 or an error that merely mentions that code, stays a failure.
    err.missingFn = _pgrstCode(raw) === "PGRST202";
    throw err;
  }
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

// Unsubscribing must work even if this worker is deployed before
// sql/2026-11-16_brief_signups.sql has been run (unsubscribe is a legal
// requirement, so it can never depend on rollout order). Without the
// brief_unsubscribe function, do what the worker did before it existed:
// switch the account's brief off directly, and mark an email-list row
// unsubscribed if the table already has that column. Throws on failure.
async function _unsubscribeDirect(env, uid, em) {
  const patch = async function (path, body) {
    const r = await _svcFetch(env, path, { method: "PATCH",
      headers: { "Prefer": "return=minimal" }, body: JSON.stringify(body) });
    const text = r.ok ? "" : await r.text();
    return { ok: r.ok, status: r.status, code: _pgrstCode(text), text: text.slice(0, 200) };
  };
  if (uid) {
    const r = await patch("profiles?id=eq." + encodeURIComponent(uid),
      { daily_brief_enabled: false });
    if (!r.ok) throw new Error("profiles " + r.status + " " + r.text);
    return;
  }
  const r = await patch("email_signups?email=eq." + encodeURIComponent(em),
    { unsubscribed_at: new Date().toISOString() });
  if (r.ok) return;
  // No unsubscribed_at column yet means the email-list brief can't be
  // running either (it needs the same SQL), so there is nothing to stop.
  if (r.code === "PGRST204" || r.code === "42703") {
    console.warn("[unsubscribe] email_signups has no unsubscribed_at column yet; " +
      "nothing to stop for a list link");
    return;
  }
  throw new Error("email_signups " + r.status + " " + r.text);
}
const _UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function handleUnsubscribe(request, env) {
  const url = new URL(request.url);
  // Account links carry ?u=<user id>; email-list links carry ?e=<email>.
  // An account link never uses ?e=: its address is looked up server-side.
  const uid = (url.searchParams.get("u") || "").trim().toLowerCase();
  const em = uid ? "" : _normEmail(url.searchParams.get("e") || "");
  const tok = (url.searchParams.get("t") || "").toLowerCase();
  if ((!uid && !em) || !tok || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return new Response("Bad request", { status: 400, headers: _BRIEF_HTML_HDR });
  }
  let expected = "";
  try {
    // The "brief-unsub:" prefix keeps an email token from ever being
    // valid as a user-id token (and vice versa).
    expected = await _hmac40(env.SUPABASE_SERVICE_KEY,
      uid ? uid : "brief-unsub:" + em);
  } catch (e) {
    return new Response("Server error", { status: 500, headers: _BRIEF_HTML_HDR });
  }
  if (!_timingSafeEq(tok, expected) || (uid && !_UUID_RE.test(uid))) {
    return _briefPage("Link expired",
      "This unsubscribe link is invalid or has expired. You can manage " +
      "email preferences from your account on TickerDesk.");
  }
  try {
    // One call stops the brief for the address on both paths: the email
    // list and any account with that address (see brief_unsubscribe).
    try {
      await _briefRpc(env, "brief_unsubscribe",
        uid ? { p_user_id: uid, p_email: null } : { p_user_id: null, p_email: em });
    } catch (e) {
      if (!(e && e.missingFn)) throw e;
      console.warn("[unsubscribe] brief_unsubscribe missing; using direct update");
      await _unsubscribeDirect(env, uid, em);
    }
  } catch (e) {
    console.error("[unsubscribe] " + (e && e.message));
    return new Response("Server error", { status: 500, headers: _BRIEF_HTML_HDR });
  }
  // RFC 8058 one-click POST expects a plain 200 (no body needed).
  if (request.method === "POST") {
    return new Response("Unsubscribed", { status: 200, headers: _BRIEF_HTML_HDR });
  }
  return _briefPage("You're unsubscribed",
    "You won't receive any more TickerDesk Daily Brief emails at this address. " +
    "You can sign up again anytime at tickerdesk.io, or turn the brief back " +
    "on from your Watchlist settings if you have an account.");
}

// ── Daily Brief email list (no account needed) ───────────────────────
// POST /brief/subscribe {email, source} asks the database to record the
// sign-up and claim the right to send ONE double opt-in email
// (brief_signup_claim: per-address 15-minute cooldown, shared per-network
// and site-wide limits, all atomic). Only the request that wins the claim
// sends. The email carries a random one-time token that expires in 7
// days; the database stores only its SHA-256. GET /brief/confirm?token=…
// uses it (brief_confirm). daily_brief.py then mails the market-wide
// brief to confirmed, not-unsubscribed addresses. SQL:
// sql/2026-11-16_brief_signups.sql.
const BRIEF_FROM_DEFAULT = "TickerDesk <brief@tickerdesk.io>";
const BRIEF_ARRIVAL = "shortly before 9:00 AM ET on market days";
function _normEmail(s) { return String(s || "").trim().toLowerCase(); }
function _validEmail(e) {
  if (!e || e.length > 254) return false;
  const at = e.lastIndexOf("@");
  if (at < 1 || at > 64) return false;
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(e.slice(0, at)) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(e.slice(at + 1));
}
function _hex(buf) {
  return [...new Uint8Array(buf)]
    .map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
}
async function _sha256Hex(s) {
  return _hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

// The network a visitor's address belongs to, for the sign-up limits.
// IPv4: the full address. IPv6: its /64 prefix, because one home or
// server is normally handed a whole /64 and could otherwise rotate
// through billions of addresses to dodge a per-address limit. An IPv4
// address written in IPv6 form (::ffff:1.2.3.4 or 0:0:0:0:0:ffff:102:304)
// is plain IPv4. Anything that doesn't parse shares one key, "invalid",
// so odd spellings can't each get a fresh limit.
const _IP_INVALID = "invalid";
function _ipv4Octets(s) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return null;
  const o = s.split(".").map(Number);
  return o.every(function (x) { return x <= 255; }) ? o : null;
}
function _ipNetwork(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (s.indexOf(":") < 0) {
    const o = _ipv4Octets(s);
    return o ? o.join(".") : _IP_INVALID;
  }
  const halves = s.split("::");
  if (halves.length > 2) return _IP_INVALID;
  const split = function (h) { return h ? h.split(":") : []; };
  const head = split(halves[0]);
  const tail = split(halves.length === 2 ? halves[1] : "");
  // a dotted IPv4 may only appear as the very last part
  const last = halves.length === 2 ? tail : head;
  let v4 = null;
  if (last.length && last[last.length - 1].indexOf(".") >= 0) {
    v4 = _ipv4Octets(last.pop());
    if (!v4) return _IP_INVALID;
  }
  const want = v4 ? 6 : 8;
  let groups = head;
  if (halves.length === 2) {
    const fill = want - head.length - tail.length;
    if (fill < 1) return _IP_INVALID;
    groups = head.concat(new Array(fill).fill("0"), tail);
  }
  if (groups.length !== want ||
      !groups.every(function (g) { return /^[0-9a-f]{1,4}$/.test(g); })) {
    return _IP_INVALID;
  }
  const n = groups.map(function (g) { return parseInt(g, 16); });
  if (v4) n.push(v4[0] * 256 + v4[1], v4[2] * 256 + v4[3]);
  const zeros5 = n.slice(0, 5).every(function (x) { return x === 0; });
  // IPv4-mapped (::ffff:a.b.c.d, in dotted or hex form), or the old
  // IPv4-compatible dotted form (::a.b.c.d)
  if (zeros5 && (n[5] === 0xffff || (v4 && n[5] === 0))) {
    return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join(".");
  }
  return n.slice(0, 4).map(function (x) { return x.toString(16); }).join(":") + "::/64";
}

async function handleBriefSubscribe(request, env, cors) {
  // The site's forms post JSON from JS. A plain HTML form post (browser
  // with JS off) gets the same answer as a small HTML page instead.
  const isForm = /application\/x-www-form-urlencoded/i
    .test(request.headers.get("Content-Type") || "");
  const reply = function (status, obj) {
    if (isForm) {
      const title = !obj.ok ? "Sign-up didn't go through"
        : obj.status === "already_subscribed" ? "You're already subscribed"
        : "Check your inbox";
      return _briefPage(title, obj.message || obj.error, status);
    }
    return new Response(JSON.stringify(obj), { status: status, headers: cors });
  };
  const saveFailed = { ok: false,
    error: "We couldn't save your sign-up. Please try again in a few minutes." };
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return reply(503, { ok: false,
      error: "Sign-ups are temporarily unavailable. Please try again later." });
  }
  let body = {};
  try {
    const raw = await request.text();
    if (raw.length > 4000) throw new Error("too large");
    body = isForm ? Object.fromEntries(new URLSearchParams(raw))
                  : (JSON.parse(raw || "{}") || {});
  } catch (_) {
    return reply(400, { ok: false, error: "Bad request." });
  }
  // Honeypot: a hidden field real visitors never fill in. Bots that do
  // get a normal-looking success and nothing is saved or sent.
  if (body.website) {
    return reply(200, { ok: true, status: "pending",
      message: "Check your inbox to confirm your subscription." });
  }
  const email = _normEmail(body.email);
  if (!_validEmail(email)) {
    return reply(400, { ok: false, error: "Please enter a valid email address." });
  }
  if (!env.RESEND_API_KEY) {
    console.error("[brief/subscribe] RESEND_API_KEY not set on the worker");
    return reply(503, { ok: false,
      error: "We couldn't send the confirmation email right now. Please try again later." });
  }
  const source = String(body.source || "site").toLowerCase()
    .replace(/[^a-z0-9_-]/g, "").slice(0, 40) || "site";

  // A fresh random token for this attempt. Only its hash is stored.
  const token = _hex(crypto.getRandomValues(new Uint8Array(32)));
  let tokenHash = "";
  let claim = "";
  try {
    tokenHash = await _sha256Hex(token);
    // Raw IPs are never stored: the database sees a keyed hash.
    const ipHash = await _hmac40(env.SUPABASE_SERVICE_KEY,
      "brief-ip:" + _ipNetwork(request.headers.get("CF-Connecting-IP") || "?"));
    claim = await _briefRpc(env, "brief_signup_claim", {
      p_email: email, p_source: source, p_ip_hash: ipHash, p_token_hash: tokenHash });
  } catch (e) {
    console.error("[brief/subscribe] " + (e && e.message));
    return reply(502, saveFailed);
  }
  const pending = { ok: true, status: "pending",
    message: "Check your inbox to confirm your subscription." };
  if (claim === "already_subscribed") {
    return reply(200, { ok: true, status: "already_subscribed",
      message: "You're already subscribed. The brief arrives " + BRIEF_ARRIVAL + "." });
  }
  if (claim === "pending") return reply(200, pending);   // one is already on its way
  if (claim === "rate_limited") {
    return reply(429, { ok: false,
      error: "Too many sign-up attempts. Please try again in a few minutes." });
  }
  if (claim === "invalid") {
    return reply(400, { ok: false, error: "Please enter a valid email address." });
  }
  if (claim !== "send") {
    console.error("[brief/subscribe] unexpected claim result " + JSON.stringify(claim));
    return reply(502, saveFailed);
  }

  // This request won the claim: it alone sends the confirmation.
  const link = new URL(request.url).origin + "/brief/confirm?token=" + token;
  const text =
    "Please confirm you want the TickerDesk Daily Brief.\n\n" +
    "Confirm: " + link + "\n\n" +
    "This link works once and expires in 7 days. The brief arrives " +
    BRIEF_ARRIVAL + ". Every email has a one-click unsubscribe link.\n\n" +
    "If you didn't ask for this, ignore this email and you won't hear " +
    "from us again.\n\nTickerDesk · tickerdesk.io";
  const html =
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,' +
    'sans-serif;max-width:480px;margin:0 auto;padding:24px 16px;color:#1a1a1a;">' +
    '<h2 style="margin:0 0 12px;">Confirm your Daily Brief subscription</h2>' +
    '<p style="line-height:1.6;color:#444;">Click below to start getting the ' +
    'TickerDesk Daily Brief. It arrives ' + BRIEF_ARRIVAL + '.</p>' +
    '<p style="margin:22px 0;"><a href="' + link + '" style="display:inline-block;' +
    'padding:12px 24px;background:#c8891a;color:#fff;font-weight:700;' +
    'text-decoration:none;border-radius:8px;">Confirm subscription</a></p>' +
    '<p style="font-size:13px;line-height:1.6;color:#777;">This link works once ' +
    "and expires in 7 days. If you didn't ask for this, ignore this email and " +
    "you won't hear from us again.</p>" +
    '<p style="font-size:12px;color:#999;">TickerDesk &middot; tickerdesk.io</p></div>';
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": "Bearer " + env.RESEND_API_KEY,
                 "Content-Type": "application/json",
                 // a retried request for this claim can never send twice
                 "Idempotency-Key": "brief-confirm/" + tokenHash.slice(0, 48) },
      body: JSON.stringify({
        from: env.FROM_EMAIL || BRIEF_FROM_DEFAULT, to: [email],
        subject: "Confirm your TickerDesk Daily Brief subscription",
        html: html, text: text }) });
    if (!r.ok) throw new Error("resend " + r.status + " " + (await r.text()).slice(0, 200));
  } catch (e) {
    console.error("[brief/subscribe] " + (e && e.message));
    // Free the address so the person can retry now (best effort: if this
    // fails too, the 15-minute cooldown simply runs out).
    try {
      await _briefRpc(env, "brief_signup_release", { p_email: email, p_token_hash: tokenHash });
    } catch (e2) { console.error("[brief/subscribe] release " + (e2 && e2.message)); }
    return reply(502, { ok: false,
      error: "We couldn't send the confirmation email. Please try again in a few minutes." });
  }
  return reply(200, pending);
}

async function handleBriefConfirm(request, env) {
  const token = (new URL(request.url).searchParams.get("token") || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(token) || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return _briefPage("Link not valid",
      "This confirmation link is incomplete. Please sign up again at tickerdesk.io.", 400);
  }
  let email = null;
  try {
    // Atomic and single-use: the token is cleared as it is used.
    email = await _briefRpc(env, "brief_confirm", { p_token_hash: await _sha256Hex(token) });
  } catch (e) {
    console.error("[brief/confirm] " + (e && e.message));
    return _briefPage("Something went wrong",
      "We couldn't confirm your subscription just now. Please try the link again in a few minutes.",
      500);
  }
  if (!email) {
    return _briefPage("Link expired or already used",
      "This confirmation link has expired, was already used, or was replaced " +
      "by a newer one. If you already confirmed, you're subscribed. Otherwise, " +
      "sign up again at tickerdesk.io for a fresh link.", 410);
  }
  return _briefPage("You're subscribed",
    "Thanks for confirming. The TickerDesk Daily Brief arrives " + BRIEF_ARRIVAL +
    ". Every email has a one-click unsubscribe link.");
}

// ── Abuse guards (audit item: unauthenticated market-data proxy) ────
// 1) Origin gate — CSRF-style. Browsers attach an Origin header to
//    cross-site fetch; a request carrying a foreign Origin means some
//    OTHER website is embedding this API in its frontend, and gets a
//    403. Requests with NO Origin (same-origin loads, curl, CI
//    graders, Stripe webhooks, mail-provider unsubscribe POSTs) pass:
//    this is an embed gate, not an auth wall — the site stays free to
//    use while third-party frontends can't ride the Polygon license.
const ALLOWED_ORIGINS = new Set([
  "https://tickerdesk.io",
  "https://www.tickerdesk.io",
  "https://brownplaya239.github.io",   // Pages origin behind the domain
]);
function originBlocked(request) {
  const o = request.headers.get("Origin");
  if (!o) return false;                              // no Origin → pass
  if (ALLOWED_ORIGINS.has(o)) return false;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) return false;
  return true;
}

// 2) Per-IP rate limit — in-memory token window per isolate. This is
//    a soft cap on hammering (isolate memory resets on recycle and is
//    per-POP), not a billing wall; 300 GET/min/IP is ~10× the app's
//    heaviest real polling. Fail-open on any error.
const RL_WINDOW_MS = 60000;
const RL_MAX_GETS  = 300;
const RL_BUCKETS   = new Map();
function rateLimited(request) {
  try {
    if (request.method !== "GET") return false;      // POSTs are few + authed
    const ip = request.headers.get("CF-Connecting-IP") || "?";
    const now = Date.now();
    let b = RL_BUCKETS.get(ip);
    if (!b || now - b.start >= RL_WINDOW_MS) {
      b = { start: now, n: 0 };
      RL_BUCKETS.set(ip, b);
    }
    b.n++;
    if (RL_BUCKETS.size > 5000) {                    // bound the map
      for (const [k, v] of RL_BUCKETS) {
        if (now - v.start >= RL_WINDOW_MS) RL_BUCKETS.delete(k);
      }
    }
    return b.n > RL_MAX_GETS;
  } catch (_) { return false; }
}

// ── Signal share cards (OG unfurl + redirect) ──────────────────────────────
const APP_ORIGIN = "https://tickerdesk.io";

function _xmlEsc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function _shareFacts(url) {
  const q = url.searchParams;
  const tk = (q.get("tk") || "").toUpperCase().slice(0, 8);
  const ty = q.get("ty") === "put" ? "PUT" : "CALL";
  const st = q.get("st") || "";
  const ex = q.get("ex") || "";
  const sig = q.get("sig") || [q.get("tk"), q.get("ty"), st, ex].join("-");
  const contract = tk + " " + ty + (st ? " $" + st : "");
  // Optional richer fields for the description / card.
  const prem = q.get("pr");          // premium (already formatted, e.g. 1.2M)
  const score = q.get("sc");         // trade score
  const tier = q.get("ti");          // tier label
  const side = q.get("si");          // bullish / bearish
  const bits = [];
  if (side) bits.push(side);
  if (prem) bits.push("$" + prem + " premium");
  if (score) bits.push("score " + score + (tier ? " (" + tier + ")" : ""));
  const desc = (bits.length ? bits.join(" · ") + " · " : "") +
    "Unusual options flow tracked and graded on TickerDesk. Data 15-min " +
    "delayed. Educational, not advice.";
  return { tk, ty, st, ex, sig, contract, prem, score, tier, side, desc };
}

function handleShareSignal(request) {
  const url = new URL(request.url);
  const f = _shareFacts(url);
  const appUrl = APP_ORIGIN + "/#uoa/sig/" + encodeURIComponent(f.sig);
  const title = f.contract + (f.ex ? " · exp " + f.ex : "") +
    " — Options Flow | TickerDesk";
  const cardUrl = "https://api.tickerdesk.io/s/card.svg?" +
    url.searchParams.toString();
  const html = "<!DOCTYPE html><html lang=\"en\"><head>" +
    "<meta charset=\"UTF-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + _xmlEsc(title) + "</title>" +
    "<meta name=\"description\" content=\"" + _xmlEsc(f.desc) + "\">" +
    "<meta property=\"og:type\" content=\"article\">" +
    "<meta property=\"og:site_name\" content=\"TickerDesk\">" +
    "<meta property=\"og:title\" content=\"" + _xmlEsc(title) + "\">" +
    "<meta property=\"og:description\" content=\"" + _xmlEsc(f.desc) + "\">" +
    "<meta property=\"og:url\" content=\"" + _xmlEsc(appUrl) + "\">" +
    "<meta property=\"og:image\" content=\"" + _xmlEsc(cardUrl) + "\">" +
    "<meta name=\"twitter:card\" content=\"summary_large_image\">" +
    "<meta name=\"twitter:title\" content=\"" + _xmlEsc(title) + "\">" +
    "<meta name=\"twitter:description\" content=\"" + _xmlEsc(f.desc) + "\">" +
    "<meta name=\"twitter:image\" content=\"" + _xmlEsc(cardUrl) + "\">" +
    "<link rel=\"canonical\" href=\"" + _xmlEsc(appUrl) + "\">" +
    "<meta http-equiv=\"refresh\" content=\"0; url=" + _xmlEsc(appUrl) + "\">" +
    "</head><body style=\"background:#000;color:#e8e8e8;font-family:" +
    "-apple-system,Segoe UI,Helvetica,Arial,sans-serif;text-align:center;" +
    "padding:60px 20px\">" +
    "<p>Opening " + _xmlEsc(f.contract) + " on TickerDesk…</p>" +
    "<p><a href=\"" + _xmlEsc(appUrl) + "\" style=\"color:#ff9e1b\">" +
    "Continue to the app →</a></p>" +
    "<script>location.replace(" + JSON.stringify(appUrl) + ")</script>" +
    "</body></html>";
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function handleShareCard(request) {
  const url = new URL(request.url);
  const f = _shareFacts(url);
  const isCall = f.ty === "CALL";
  const accent = isCall ? "#1fb363" : "#ff5b5b";
  const rows = [];
  if (f.ex) rows.push(["Expiry", f.ex]);
  if (f.prem) rows.push(["Premium", "$" + f.prem]);
  if (f.score) rows.push(["Score", f.score + (f.tier ? "  (" + f.tier + ")" : "")]);
  if (f.side) rows.push(["Bias", f.side]);
  let y = 300;
  const rowSvg = rows.slice(0, 4).map(function (r) {
    const line = '<text x="80" y="' + y + '" fill="#8a8a8a" ' +
      'font-size="26">' + _xmlEsc(r[0]) + '</text>' +
      '<text x="1120" y="' + y + '" fill="#e8e8e8" font-size="30" ' +
      'font-weight="700" text-anchor="end">' + _xmlEsc(r[1]) + '</text>';
    y += 62;
    return line;
  }).join("");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" ' +
    'height="630" viewBox="0 0 1200 630">' +
    '<rect width="1200" height="630" fill="#000"/>' +
    '<rect x="0" y="0" width="12" height="630" fill="' + accent + '"/>' +
    '<text x="80" y="110" fill="#ff9e1b" font-size="30" ' +
    'font-weight="700" font-family="Segoe UI,Helvetica,Arial">TickerDesk' +
    '</text>' +
    '<text x="80" y="210" fill="#e8e8e8" font-size="72" ' +
    'font-weight="800" font-family="Segoe UI,Helvetica,Arial">' +
    _xmlEsc(f.contract) + '</text>' +
    '<text x="80" y="255" fill="' + accent + '" font-size="30" ' +
    'font-weight="700">' + _xmlEsc(f.ty) + ' FLOW</text>' +
    rowSvg +
    '<text x="80" y="590" fill="#6a6a6a" font-size="22" ' +
    'font-family="Segoe UI,Helvetica,Arial">Options flow, self-graded ' +
    '· 15-min delayed · not advice</text>' +
    '</svg>';
  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=600",
    },
  });
}

// ── News wire: Alpaca REST poll + stall alert (2026-11-16) ─────────────
// The Railway websocket ingestor (news-ingestor/) is the only thing that
// wrote Benzinga headlines into Supabase news_live, and its newest row is
// from 2026-07-31: it died without anyone noticing. This cron-driven poller
// is the backstop: every minute from 4 AM to 8 PM ET on weekdays (every 15
// minutes otherwise) it reads Alpaca's REST news API forward from a saved
// bookmark (R2 NEWS_CURSOR_KEY), page by page, and upserts into news_live,
// deduped on the same article id the ingestor uses, so the two can run side
// by side and a burst or an outage never drops headlines. It also prunes
// rows older than 3 days (the ingestor's other job) and alerts when the
// newest headline is 20+ minutes old during market hours, at most once an
// hour (an atomic claim on the ops_alert_throttle row, see
// sql/2026-11-16_news_alert_throttle.sql).
// Needs worker secrets ALPACA_KEY + ALPACA_SECRET (poll) and
// SUPABASE_SERVICE_KEY (write/prune/throttle); SLACK_BOT_TOKEN + the
// SLACK_ALERT_CHANNEL var to post the alert (empty = log only). Anything
// missing just skips that part.
const NEWS_CRON = "* * * * *";
const NEWS_STALL_MIN = 20;               // alert threshold, market hours
const NEWS_ALERT_EVERY_MS = 3600000;     // at most one alert an hour
const NEWS_THROTTLE_KEY = "news_stall";  // row in ops_alert_throttle
const NEWS_CURSOR_KEY = "diag/news_wire_cursor.json";  // R2 poll bookmark
const NEWS_PAGE_LIMIT = 50;              // Alpaca's max page size
const NEWS_MAX_PAGES = 6;                // per run: up to 300 headlines
const NEWS_OVERLAP_MS = 300000;          // re-read 5 min before the bookmark
const NEWS_FIRST_LOOKBACK_MS = 7200000;  // no bookmark yet: the last 2 h
const NEWS_KEEP_MS = 3 * 86400000;       // prune window; never read older

// ET weekday (0 = Sun) and minute-of-day for a timestamp.
function newsEtParts(ms) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false, weekday: "short",
    hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(ms));
  const get = function (t) {
    return (parts.find(function (x) { return x.type === t; }) || {}).value;
  };
  let hh = parseInt(get("hour"), 10);
  if (hh === 24) hh = 0;
  return {
    dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
    min: hh * 60 + parseInt(get("minute"), 10),
  };
}

// Poll every minute 04:00-20:00 ET on weekdays, every 15 minutes otherwise.
function newsPollDue(ms) {
  const p = newsEtParts(ms);
  const busy = p.dow >= 1 && p.dow <= 5 && p.min >= 240 && p.min < 1200;
  return busy || p.min % 15 === 0;
}

// Regular session, 09:30-16:00 ET on weekdays (holidays not modelled:
// Benzinga still publishes on market holidays).
function newsMarketHours(ms) {
  const p = newsEtParts(ms);
  return p.dow >= 1 && p.dow <= 5 && p.min >= 570 && p.min < 960;
}

// Is the wire stalled? newestMs = publish time of the newest headline in
// news_live (0 if none). Judged on published_at, the same field the site
// labels use, so a late insert of old stories can't hide a dead wire.
// Market holidays and early closes are not modelled (the worker has no
// exchange calendar): Benzinga still publishes on those days, so a false
// alert is unlikely, and it is capped at one an hour.
function newsStallAlertDue(nowMs, newestMs) {
  if (!newsMarketHours(nowMs)) return false;
  return !(newestMs && nowMs - newestMs < NEWS_STALL_MIN * 60000);
}

// Text saved as UTF-8 but read back as Windows-1252 turns "Fed’s" into
// "Fedâ€™s" and "·" into "Â·". Undo it when the whole string round-trips;
// leave anything else untouched. (Same logic as tdFixMojibake in
// docs/index.html and fix_mojibake in macro_news_relay.py.)
const CP1252_BYTE = { 0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84,
  0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89,
  0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91,
  0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96,
  0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B,
  0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F };
function fixMojibake(s) {
  s = String(s == null ? "" : s);
  if (!/[Â-ô][\u0080-¿Œ-™]/.test(s)) return s;
  const bytes = [];
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 0x100) bytes.push(c);
    else if (CP1252_BYTE[c] !== undefined) bytes.push(CP1252_BYTE[c]);
    else return s;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true })
      .decode(new Uint8Array(bytes));
  } catch (_) { return s; }
}

// Benzinga text arrives HTML-entity-encoded ("What&#39;s"); &amp; last so
// nothing is decoded twice. Mirrors decodeEntities in news-ingestor.
function decodeNewsText(s) {
  if (!s) return "";
  return fixMojibake(String(s)
    .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(+d); })
    .replace(/&#x([0-9a-fA-F]+);/g,
      function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&"));
}

// One Alpaca REST news item -> a news_live row (same shape and id as the
// websocket ingestor writes, so the two dedupe against each other).
function alpacaToNewsRow(n) {
  if (!n || n.id == null) return null;
  const headline = decodeNewsText(n.headline).slice(0, 500);
  if (!headline) return null;
  return {
    id:           String(n.id),
    headline:     headline,
    summary:      decodeNewsText(n.summary).slice(0, 1000),
    source:       String(n.source || "benzinga").slice(0, 100),
    url:          String(n.url || "").slice(0, 1000),
    symbols:      Array.isArray(n.symbols) ? n.symbols.slice(0, 20) : [],
    published_at: n.created_at || n.updated_at || new Date().toISOString(),
  };
}

function newsSupaHeaders(env, extra) {
  return Object.assign({
    "apikey": env.SUPABASE_SERVICE_KEY,
    "Authorization": "Bearer " + env.SUPABASE_SERVICE_KEY,
    "Content-Type": "application/json",
  }, extra || {});
}

// The bookmark in R2 (NEWS_CURSOR_KEY):
//   watermark_ts, watermark_id  the newest story saved so far, as
//                               (published_at, id); ties on time go by id
//   pass_start                  the `start` the current pass was opened with
//   next_page_token             where the current pass stopped (null when no
//                               pass is open); resumed as-is next run
//   polled_at                   the last poll that saved a page (alert text)
// A "pass" reads Alpaca oldest-first from one `start` to the end. Only a new
// pass re-reads the 5 minutes before the watermark (stories Alpaca indexes
// late); a pass the page cap cut short resumes from its saved page token.

// Where a new pass starts reading: a few minutes before the watermark,
// never older than the prune window, and the last 2 hours when there is no
// bookmark at all yet.
function newsPollStart(nowMs, cursor) {
  const saved = cursor ? Date.parse(cursor.watermark_ts || "") : NaN;
  const start = isNaN(saved) ? nowMs - NEWS_FIRST_LOOKBACK_MS
    : saved - NEWS_OVERLAP_MS;
  return Math.max(start, nowMs - NEWS_KEEP_MS);
}

// -1 / 0 / 1 ordering of two (time ms, id) keys; numeric ids compare as
// numbers.
function newsKeyCmp(aMs, aId, bMs, bId) {
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  const an = Number(aId), bn = Number(bId);
  if (!isNaN(an) && !isNaN(bn) && an !== bn) return an < bn ? -1 : 1;
  const as = String(aId == null ? "" : aId), bs = String(bId == null ? "" : bId);
  return as === bs ? 0 : (as < bs ? -1 : 1);
}

// The bookmark after a page of rows was saved: the watermark moves to the
// newest (published_at, id) seen, never into the future (a mis-dated story
// must not make the next pass skip real ones). Other fields are kept.
function newsCursorAfter(prev, rows, nowMs) {
  const next = Object.assign({ watermark_ts: null, watermark_id: null,
    pass_start: null, next_page_token: null }, prev || {});
  let bestMs = Date.parse(next.watermark_ts || "") || 0;
  let bestId = next.watermark_id;
  rows.forEach(function (r) {
    const t = Math.min(Date.parse(r.published_at || "") || 0, nowMs);
    if (t && newsKeyCmp(t, r.id, bestMs, bestId) > 0) { bestMs = t; bestId = r.id; }
  });
  next.watermark_ts = bestMs ? new Date(bestMs).toISOString() : null;
  next.watermark_id = bestMs ? bestId : null;
  next.polled_at = new Date(nowMs).toISOString();
  return next;
}

// fetch that retries network errors, 429 and 5xx with backoff
// (sleepMs, then 2x). Other HTTP errors come straight back to the caller.
async function newsFetchRetry(url, init, sleepMs) {
  let last = null;
  for (let i = 0; i < 3; i++) {
    if (i) {
      await new Promise(function (res) {
        setTimeout(res, sleepMs * Math.pow(2, i - 1));
      });
    }
    try {
      const r = await fetch(url, Object.assign(
        { signal: AbortSignal.timeout(10000) }, init));
      if (r.ok || (r.status !== 429 && r.status < 500)) return r;
      last = new Error("HTTP " + r.status);
    } catch (e) { last = e; }
  }
  throw last;
}

// The saved bookmark, or null when there is none yet (or no R2 binding).
// A failed read THROWS: treating it as "no bookmark" would restart from 2
// hours ago and overwrite the real bookmark, skipping the backlog.
async function readNewsCursor(env) {
  if (!env.DATA) return null;
  const o = await env.DATA.get(NEWS_CURSOR_KEY);
  return o ? await o.json() : null;
}

async function writeNewsCursor(env, cursor) {
  if (!env.DATA) return;
  try {
    await env.DATA.put(NEWS_CURSOR_KEY, JSON.stringify(cursor),
      { httpMetadata: { contentType: "application/json" } });
  } catch (e) {
    // next run resumes from the older bookmark; upserts ignore duplicates
    console.log("[news] bookmark write failed: " + ((e && e.message) || e));
  }
}

// Read Alpaca news oldest-first, up to NEWS_MAX_PAGES pages per run,
// upserting each page before the bookmark moves past it. A pass the page
// cap cuts short saves its page token and the next run carries on from it,
// so a backlog of any size (even hundreds of stories with the same
// timestamp) drains a few hundred a run. If Alpaca rejects a saved token
// (expired), a new pass starts from the watermark. Any failure stops the
// run with the bookmark at the last saved page; if the bookmark can't be
// read at all, the run does nothing.
async function pollAlpacaNews(env, nowMs, sleepMs) {
  let cursor;
  try {
    cursor = await readNewsCursor(env);
  } catch (e) {
    console.log("[news] bookmark read failed; skipping this run: " +
      ((e && e.message) || e));
    return { pages: 0, wrote: 0, aborted: true };
  }
  const alpacaHdrs = { "APCA-API-KEY-ID": String(env.ALPACA_KEY).trim(),
                       "APCA-API-SECRET-KEY": String(env.ALPACA_SECRET).trim(),
                       "Accept": "application/json" };
  const upsertUrl = env.SUPABASE_URL.replace(/\/+$/, "") +
    "/rest/v1/news_live?on_conflict=id";
  let mark = cursor;
  let token = cursor && cursor.next_page_token && cursor.pass_start
    ? cursor.next_page_token : null;
  let start = token ? cursor.pass_start
    : new Date(newsPollStart(nowMs, cursor)).toISOString();
  let pages = 0, wrote = 0, restarted = false;
  while (pages < NEWS_MAX_PAGES) {
    const r = await newsFetchRetry("https://data.alpaca.markets/v1beta1/news" +
        "?sort=asc&limit=" + NEWS_PAGE_LIMIT +
        "&start=" + encodeURIComponent(start) +
        (token ? "&page_token=" + encodeURIComponent(token) : ""),
      { headers: alpacaHdrs }, sleepMs);
    if (!r.ok) {
      if (token && !restarted && r.status >= 400 && r.status < 500) {
        // a saved token Alpaca no longer accepts: new pass from the watermark
        console.log("[news] alpaca rejected the saved page token (HTTP " +
          r.status + "); starting a new pass");
        restarted = true;
        token = null;
        start = new Date(newsPollStart(nowMs, mark)).toISOString();
        continue;
      }
      console.log("[news] alpaca HTTP " + r.status);
      break;
    }
    const j = await r.json();
    pages++;
    const rows = ((j && j.news) || []).map(alpacaToNewsRow).filter(Boolean);
    if (rows.length) {
      const w = await newsFetchRetry(upsertUrl,
        { method: "POST", body: JSON.stringify(rows),
          headers: newsSupaHeaders(env,
            { "Prefer": "resolution=ignore-duplicates,return=minimal" }) },
        sleepMs);
      if (!w.ok) {
        console.log("[news] upsert HTTP " + w.status);
        break;
      }
      wrote += rows.length;
    }
    // only after the page is safely in news_live
    token = (j && j.next_page_token) || null;
    mark = newsCursorAfter(mark, rows, nowMs);
    mark.pass_start = token ? start : null;      // pass still open?
    mark.next_page_token = token;
    await writeNewsCursor(env, mark);
    if (!token) break;
  }
  return { pages: pages, wrote: wrote, cursor: mark };
}

async function pruneNewsLive(env) {
  const cutoff = new Date(Date.now() - NEWS_KEEP_MS).toISOString();
  const r = await fetch(env.SUPABASE_URL.replace(/\/+$/, "") +
      "/rest/v1/news_live?published_at=lt." + encodeURIComponent(cutoff),
    { method: "DELETE",
      headers: newsSupaHeaders(env, { "Prefer": "return=minimal" }),
      signal: AbortSignal.timeout(10000) });
  if (!r.ok) console.log("[news] prune HTTP " + r.status);
}

// "May I post the alert?" as ONE conditional UPDATE in Postgres: it only
// matches while last_alert_at is over an hour old, so when two runs overlap
// exactly one gets the row back. Any storage problem (table not created
// yet, network, auth) means no post; the alert was already logged.
async function claimNewsAlert(env, nowMs) {
  if (!env.SUPABASE_SERVICE_KEY) {
    console.log("[news] alert throttle needs SUPABASE_SERVICE_KEY; not posting");
    return false;
  }
  const cutoff = new Date(nowMs - NEWS_ALERT_EVERY_MS).toISOString();
  try {
    const r = await fetch(env.SUPABASE_URL.replace(/\/+$/, "") +
        "/rest/v1/ops_alert_throttle?key=eq." + NEWS_THROTTLE_KEY +
        "&last_alert_at=lt." + encodeURIComponent(cutoff),
      { method: "PATCH",
        body: JSON.stringify({ last_alert_at: new Date(nowMs).toISOString() }),
        headers: newsSupaHeaders(env, { "Prefer": "return=representation" }),
        signal: AbortSignal.timeout(10000) });
    if (!r.ok) {
      console.log("[news] alert throttle HTTP " + r.status +
        " (has sql/2026-11-16_news_alert_throttle.sql been run?); not posting");
      return false;
    }
    const rows = await r.json();
    return Array.isArray(rows) && rows.length === 1;
  } catch (e) {
    console.log("[news] alert throttle failed: " + ((e && e.message) || e) +
      "; not posting");
    return false;
  }
}

// Returns what it did, for the logs and tests: "closed", "error", "fresh",
// "log-only", "throttled", "posted" or "post-failed".
async function checkNewsStall(env, nowMs) {
  if (!newsMarketHours(nowMs)) return "closed";
  const key = env.SUPABASE_SERVICE_KEY || env.SUPABASE_ANON_KEY;
  // newest by publish time; ignore mis-dated rows from the future
  const ceiling = new Date(nowMs + 300000).toISOString();
  const r = await fetch(env.SUPABASE_URL.replace(/\/+$/, "") +
      "/rest/v1/news_live?select=published_at&published_at=lte." +
      encodeURIComponent(ceiling) + "&order=published_at.desc&limit=1",
    { headers: { "apikey": key, "Authorization": "Bearer " + key },
      signal: AbortSignal.timeout(10000) });
  if (!r.ok) {
    console.log("[news] stall check HTTP " + r.status);
    return "error";
  }
  const rows = await r.json();
  const newestMs = Date.parse((rows && rows[0] && rows[0].published_at) || "") || 0;
  if (!newsStallAlertDue(nowMs, newestMs)) return "fresh";
  const mins = newestMs ? Math.round((nowMs - newestMs) / 60000) : null;
  const etFmt = function (ms) {
    return new Date(ms).toLocaleString("en-US",
      { timeZone: "America/New_York", weekday: "short", month: "short",
        day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
  };
  let cursor = null;
  try { cursor = await readNewsCursor(env); } catch (_) { /* text only */ }
  const polledMs = cursor ? Date.parse(cursor.polled_at || "") || 0 : 0;
  const feeder = !(env.ALPACA_KEY && env.ALPACA_SECRET)
    ? "NOT configured (ALPACA_KEY / ALPACA_SECRET missing)"
    : polledMs ? "last succeeded " + etFmt(polledMs) : "has not succeeded yet";
  const text = ":rotating_light: TickerDesk news wire is silent: newest " +
    "headline in news_live was published " +
    (mins == null ? "never" : mins + " min ago (" + etFmt(newestMs) + ")") +
    ". The site shows \"Last headline\" instead of \"Live\" until it " +
    "recovers. Worker Alpaca poll: " + feeder +
    ". Check the worker logs and the Railway news-ingestor.";
  console.log("[news] " + text);
  if (!env.SLACK_BOT_TOKEN || !env.SLACK_ALERT_CHANNEL) return "log-only";
  if (!(await claimNewsAlert(env, nowMs))) return "throttled";
  const j = await slackApi(env, "chat.postMessage",
    { channel: env.SLACK_ALERT_CHANNEL, text: text });
  return j && j.ok ? "posted" : "post-failed";
}

// Called from scheduled() for NEWS_CRON. Each part fails on its own.
async function newsCronTick(env) {
  const now = Date.now();
  if (!env.SUPABASE_URL) return;
  const canWrite = !!env.SUPABASE_SERVICE_KEY;
  const run = async function (job) {
    try { await job(); } catch (e) {
      console.log("[news] " + ((e && e.message) || e));
    }
  };
  if (canWrite && env.ALPACA_KEY && env.ALPACA_SECRET && newsPollDue(now)) {
    await run(function () { return pollAlpacaNews(env, now, 500); });
  }
  // after the poll, so headlines it just wrote count as "new"
  await run(function () { return checkNewsStall(env, now); });
  if (canWrite && newsEtParts(now).min % 60 === 7) {
    await run(function () { return pruneNewsLive(env); });
  }
}

export default {
  async fetch(request, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin":  "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      // charset=utf-8 so the Unicode in our JSON bodies (· — ≥ ★ etc.
      // in license/freshness notes) renders correctly in every client.
      // Response.json defaults to bare "application/json"; this explicit
      // value in the spread headers wins. Harmless on the null-body
      // OPTIONS preflight below.
      "Content-Type": "application/json; charset=utf-8",
      // Defense-in-depth: stop browsers MIME-sniffing our JSON responses.
      "X-Content-Type-Options": "nosniff",
    };

    // CORS preflight — null body, so the content-type above is ignored
    // by browsers; we keep cors as-is for simplicity.
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    // ── Published data from R2 (2026-09-27 git -> R2 migration) ──────
    // GET /reports/<file>.json -> R2 object "reports/<file>.json" when the
    // DATA binding holds it, else the same file from the Pages site. The
    // fallback keeps the site working while files move over and makes the
    // switch reversible. Only the reports/ prefix is public — internal
    // ledgers under data/ are never served. Placed before the per-IP
    // rate limiter: these are the page's own data loads (edge-cached).
    {
      const rp = new URL(request.url).pathname;
      if (request.method === "GET" &&
          /^\/reports\/[A-Za-z0-9_.\-]+\.json$/.test(rp)) {
        return serveReport(rp.slice(1), env, ctx, cors);
      }
      // GET /go/<kind> — short link used in social posts. 302s to the tab
      // that post is about, tagged utm_source=x / utm_campaign=<kind> so
      // visits are attributable per content type once analytics is on.
      // The log line doubles as a click count in Workers observability.
      // GET /cards/<name>.png — rendered social cards (R2 "cards/"), so the
      // Slack review preview and the run summary can show the image
      // inline. Names carry the run id, so a card is immutable once up.
      const cm = request.method === "GET" &&
        rp.match(/^\/cards\/([A-Za-z0-9_.\-]+\.png)$/);
      if (cm && env.DATA) {
        const obj = await env.DATA.get("cards/" + cm[1]);
        if (!obj) return new Response("not found", { status: 404 });
        return new Response(obj.body, { headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400, immutable" } });
      }
      // POST /slack/interact — Approve / Edit / Reject clicks from the
      // social review channel (signature-verified in handleSlackInteract).
      if (request.method === "POST" && rp === "/slack/interact") {
        return handleSlackInteract(request, env, ctx);
      }
      if (request.method === "GET" && rp === "/slack/interact") {
        // Setup check: which pieces exist (booleans only) + why the last
        // Slack click passed or failed on this worker instance.
        let last = SLACK_LAST;
        try {
          const o = env.DATA && await env.DATA.get("diag/slack_last.json");
          if (o) last = await o.json();
        } catch (_) { /* keep in-memory */ }
        // auth.test proves the bot token works (returns names only).
        let bot = null;
        if (env.SLACK_BOT_TOKEN) {
          const a = await slackApi(env, "auth.test", {});
          bot = a.ok ? { ok: true, team: a.team, bot_user: a.user }
                     : { ok: false, error: a.error };
        }
        return Response.json({
          signing_secret_set: !!String(env.SLACK_SIGNING_SECRET || "").trim(),
          bot_token_set: !!env.SLACK_BOT_TOKEN,
          bot_token_check: bot,
          approvers_set: !!String(env.SLACK_APPROVERS || "").trim(),
          github_token_set: !!env.PAT,
          last_request: last,
        });
      }
      const gm = request.method === "GET" && rp.match(/^\/go\/([a-z_]+)$/);
      if (gm && SOCIAL_LINKS[gm[1]]) {
        const src = new URL(request.url).searchParams.get("s") || "x";
        console.log("[go] " + gm[1] + " src=" + src);
        const dest = SOCIAL_LINKS[gm[1]];
        const utm = "utm_source=" + encodeURIComponent(src) +
          "&utm_medium=social&utm_campaign=" + gm[1];
        return Response.redirect(dest.charAt(0) === "/"
          ? "https://tickerdesk.io" + dest + "?" + utm
          : "https://tickerdesk.io/?" + utm + "#" + dest, 302);
      }
    }

    // ── Abuse guards (defined above export) ──
    if (originBlocked(request)) {
      return new Response(JSON.stringify({ error: "origin not allowed" }),
        { status: 403, headers: cors });
    }
    if (rateLimited(request)) {
      return new Response(JSON.stringify(
        { error: "rate limited", retry_after_sec: 60 }),
        { status: 429, headers: { ...cors, "Retry-After": "60" } });
    }

    // ── Stripe Checkout + webhook routing ─────────────────────────
    // Path-based: /stripe/checkout (POST) and /stripe/webhook (POST).
    // The webhook ingests subscription events and updates
    // public.profiles.subscription_tier so the entitlement layer
    // in the client picks up the new plan immediately.
    const urlPath = new URL(request.url).pathname;
    if (urlPath === "/stripe/checkout" && request.method === "POST") {
      return handleStripeCheckout(request, env, cors);
    }
    if (urlPath === "/stripe/webhook" && request.method === "POST") {
      return handleStripeWebhook(request, env, cors, ctx);
    }
    if (urlPath === "/stripe/portal" && request.method === "POST") {
      return handleStripePortal(request, env, cors);
    }
    if (urlPath === "/promo/redeem" && request.method === "POST") {
      return handlePromoRedeem(request, env, cors);
    }
    // Portfolio screenshot OCR — vision extract of tickers/weights.
    if (urlPath === "/portfolio-ocr" && request.method === "POST") {
      return handlePortfolioOCR(request, env, cors);
    }
    // Ask TickerDesk — auth-gated Q&A over the structured Trade Desk
    // payload. The model reasons over published JSON only; it cannot
    // introduce prices, probabilities, or backtest numbers of its own.
    if (urlPath === "/ask-desk" && request.method === "POST") {
      return handleAskDesk(request, env, cors);
    }
    // Signal share card — /s?sig=<id>&tk=..&ty=..&st=..&ex=.. renders an
    // OG unfurl (rich title/description + SVG card) for a flow signal and
    // redirects humans into the app permalink. Static Pages can't do
    // per-signal OG, so the worker is the SSR surface.
    if (urlPath === "/s" && request.method === "GET") {
      return handleShareSignal(request);
    }
    if (urlPath === "/s/card.svg" && request.method === "GET") {
      return handleShareCard(request);
    }
    // My Reports — the signed-in user's private report history + signed URLs.
    if (urlPath === "/my-reports" && request.method === "GET") {
      return handleMyReports(request, env, cors);
    }
    // One-click email unsubscribe (GET link + RFC 8058 POST). Signed token.
    if (urlPath === "/unsubscribe" &&
        (request.method === "GET" || request.method === "POST")) {
      return handleUnsubscribe(request, env);
    }
    // Daily Brief email list: sign-up (double opt-in) + confirm link.
    if (urlPath === "/brief/subscribe" && request.method === "POST") {
      return handleBriefSubscribe(request, env, cors);
    }
    if (urlPath === "/brief/confirm" && request.method === "GET") {
      return handleBriefConfirm(request, env);
    }

    // GET — market-quote proxy (?quotes=SPY,QQQ,...), daily-candle proxy
    // (?candles=NVDA&range=3mo&interval=1d), or health check
    if (request.method === "GET") {
      const url = new URL(request.url);
      const quotesParam  = url.searchParams.get("quotes");
      const candlesParam = url.searchParams.get("candles");
      if (quotesParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const syms = quotesParam.split(",")
          .map(function (s) { return s.trim(); })
          .filter(Boolean).slice(0, 12);
        // Hit both Yahoo (full chart + intraday bars + sparkline data)
        // AND Polygon snapshot (cleaner last-trade timestamp + prevDay
        // close from the broker-grade feed). Then for each symbol,
        // pick the fresher last-trade source for the live price /
        // change chip and merge Yahoo's bars in for the sparkline.
        const quotes = await Promise.all(syms.map(async function (sym) {
          const [y, p] = await Promise.all([
            fetchYahooQuote(sym),
            fetchPolygonSnapshot(sym, env),
          ]);
          // Pre/post: trust Yahoo extended-hours outright. Polygon's
          // snapshot is 15m-delayed and not reliably pre/post-aware, so
          // letting it override would re-introduce the stale number.
          if (y && y.extended) {
            return Object.assign({}, y, {
              polygon_prev_close: p ? p.prevClose : null,
            });
          }
          // No Polygon → just return Yahoo as-is.
          if (!p || p.price == null) return y;
          // No Yahoo → return Polygon shape (no bars, but at least live
          // price + change). Falls back from a Yahoo outage.
          if (!y || y.price == null) {
            return {
              symbol:        sym,
              price:         p.price,
              change:        p.change,
              prevClose:     p.prevClose,
              bars:          [],
              last_trade_ts: p.last_trade_ts,
              last_trade_age_sec: p.last_trade_ms
                ? Math.max(0, Math.round((Date.now() - p.last_trade_ms) / 1000))
                : null,
              source:        "polygon",
              delay_minutes: 15,
              fetched_at:    new Date().toISOString(),
            };
          }
          // Both populated → keep Yahoo's bars (for the sparkline), and
          // pick the fresher last-trade timestamp for price/change. If
          // Polygon is fresher by >5 seconds OR Yahoo's prev is missing,
          // override.
          const yTs = y.last_trade_ts ? Date.parse(y.last_trade_ts) : 0;
          const pTs = p.last_trade_ts ? Date.parse(p.last_trade_ts) : 0;
          const useP = (pTs > yTs + 5000) || y.prevClose == null;
          if (useP) {
            return Object.assign({}, y, {
              price:         p.price,
              change:        p.change,
              prevClose:     p.prevClose != null ? p.prevClose : y.prevClose,
              last_trade_ts: p.last_trade_ts,
              last_trade_age_sec: p.last_trade_ms
                ? Math.max(0, Math.round((Date.now() - p.last_trade_ms) / 1000))
                : y.last_trade_age_sec,
              source:        "polygon+yahoo",
            });
          }
          // Yahoo is the fresher source — keep it but expose Polygon's
          // prev close as a cross-check (helps detect Yahoo cache bugs).
          return Object.assign({}, y, {
            polygon_prev_close: p.prevClose,
            polygon_price:      p.price,
            source:             "yahoo+polygon",
          });
        }));
        // Last-good bar retention: when Yahoo drops out entirely (both
        // query hosts rate-limited) the Polygon fallback carries price +
        // change but no intraday bars — which used to blank the desk
        // candle charts. Serve the isolate's last-good bars (≤30 min old,
        // stamped bars_stale so the client can disclose it) instead of
        // an empty chart. Fresh bars always overwrite the stash.
        quotes.forEach(function (q) {
          if (!q || !q.symbol) return;
          if (q.bars && q.bars.length) {
            memPut("bars:" + q.symbol, q.bars);
          } else {
            const stash = memGet("bars:" + q.symbol, 1_800_000);
            if (stash && stash.length) {
              q.bars = stash;
              q.bars_stale = true;
            }
          }
        });
        // Edge cache 15s (was 30s) — concurrent users share one fan-out
        // but each user gets a near-fresh price within 15s of the last
        // upstream call. Upstream (Yahoo + Polygon) is already 15-min
        // delayed by license, so dropping below 15s of edge cache buys
        // nothing — that's the floor on freshness.
        const resp = Response.json({ quotes: quotes }, {
          headers: { ...cors, "Cache-Control": "public, max-age=15" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      if (candlesParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const sym = candlesParam.trim().toUpperCase();
        if (!sym || !/^[A-Z.\-]{1,8}$/.test(sym)) {
          return Response.json(
            { error: `Invalid ticker: "${sym}"` },
            { status: 400, headers: cors });
        }
        const data = await fetchYahooCandles(
          sym,
          url.searchParams.get("range")    || "3mo",
          url.searchParams.get("interval") || "1d"
        );
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=300" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      // SEC filings list — ?filings=TICKER returns the last ~25 filings
      // with form, date, items, primary doc URL, and a heuristic
      // category flag the dashboard uses to color-code each row.
      // ── Index Levels (0DTE tool): chain+GEX and intraday bars ──
      const chain0Param = url.searchParams.get("chain0");
      if (chain0Param) {
        const s = chain0Param.trim().toUpperCase();
        if (!ZDTE_SYMS[s]) {
          return Response.json({ error: "chain0 supports SPY, QQQ, IWM only" },
                               { status: 400, headers: cors });
        }
        const data = await fetchChain0(s, env);
        return Response.json(data, { headers: { ...cors,
          "Cache-Control": "public, max-age=60" } });
      }
      const bars0Param = url.searchParams.get("bars0");
      if (bars0Param) {
        const s = bars0Param.trim().toUpperCase();
        if (!ZDTE_SYMS[s]) {
          return Response.json({ error: "bars0 supports SPY, QQQ, IWM only" },
                               { status: 400, headers: cors });
        }
        const data = await fetchBars0(s, url.searchParams.get("i"));
        return Response.json(data, { headers: { ...cors,
          "Cache-Control": "public, max-age=60" } });
      }
      const filingsParam = url.searchParams.get("filings");
      if (filingsParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const tk = filingsParam.trim().toUpperCase();
        if (!tk || !/^[A-Z.\-]{1,8}$/.test(tk)) {
          return Response.json(
            { error: `Invalid ticker: "${tk}"`, filings: [] },
            { status: 400, headers: cors });
        }
        const count = Math.min(
          Math.max(parseInt(url.searchParams.get("limit") || 25, 10), 1), 50);
        const data = await fetchSecFilings(tk, count);
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=300" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      // SEC filing summary — ?filing-summary=ACCESSION&ticker=T&form=F
      //   &items=ITEMS&url=PRIMARY_URL
      // Calls Anthropic Haiku on the body text. Edge-cached for 7 days
      // (filings are immutable post-publish, so summary is too).
      // Caller is expected to gate this by checking needsAISummary first.
      const summaryParam = url.searchParams.get("filing-summary");
      if (summaryParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const tk    = (url.searchParams.get("ticker") || "").toUpperCase();
        const form  = url.searchParams.get("form")  || "";
        const items = url.searchParams.get("items") || "";
        const prim  = url.searchParams.get("url")   || "";
        if (!tk || !form || !prim) {
          return Response.json(
            { ok: false, error: "Missing ticker, form, or url param" },
            { status: 400, headers: cors });
        }
        // SECURITY (2026-08 audit): `url` was fetched verbatim. That made
        // this an open SSRF proxy (arbitrary host, fetched from Cloudflare
        // egress with our UA) AND an unauthenticated LLM proxy — the body
        // becomes the prompt, so an attacker could put ~12K tokens of
        // their own text through our Anthropic key and have the reply
        // served, edge-cached 7 days, from api.tickerdesk.io. Only SEC
        // hosts are summarizable; `form` is also attacker-controlled and
        // feeds needsAISummary(), so the host check is the real gate.
        const SEC_HOSTS = { "www.sec.gov": 1, "sec.gov": 1, "data.sec.gov": 1 };
        let primUrl = null;
        try { primUrl = new URL(prim); } catch (_) { primUrl = null; }
        if (!primUrl || primUrl.protocol !== "https:" ||
            !SEC_HOSTS[primUrl.hostname.toLowerCase()]) {
          return Response.json(
            { ok: false, error: "Only sec.gov filing URLs can be summarized." },
            { status: 400, headers: cors });
        }
        // Defence in depth: only call Anthropic for forms we expect to need it
        if (!needsAISummary(form, items)) {
          return Response.json(
            { ok: false, error: "Filing type not eligible for AI summary",
              form: form, items: items },
            { headers: cors });
        }
        const data = await summarizeFiling(env, tk, form, items, prim);
        // Only cache successful results (so failures don't poison the cache)
        if (data.ok) {
          const resp = Response.json(data, {
            headers: { ...cors, "Cache-Control": "public, max-age=604800" },
          });
          ctx.waitUntil(cache.put(request, resp.clone()));
          return resp;
        }
        return Response.json(data, { headers: cors });
      }
      // Live UOA flash — ?uoa-flash=NVDA returns top 25 unusual contracts
      // for that underlying as of <30 sec ago, sourced from Polygon's
      // options snapshot endpoint. Used by the ticker drilldown panel to
      // show what's flowing RIGHT NOW vs the latest 75-min batch.
      const uoaFlashParam = url.searchParams.get("uoa-flash");
      if (uoaFlashParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const tk = uoaFlashParam.trim().toUpperCase();
        if (!tk || !/^[A-Z.\-]{1,8}$/.test(tk)) {
          return Response.json(
            { error: `Invalid ticker: "${tk}"`, contracts: [] },
            { status: 400, headers: cors });
        }
        const debug = url.searchParams.get("debug") === "1";
        const data = await fetchLiveUOA(env, tk, debug);
        const resp = Response.json(data, {
          headers: {
            ...cors,
            // Skip caching when debug=1 so we get a fresh diagnostic
            "Cache-Control": debug
              ? "no-store"
              : "public, max-age=30",
          },
        });
        if (!debug) ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      // ATM-straddle implied move + IV snapshot for a single ticker.
      // `?iv=AAPL` returns { spot, expiry, dte, implied_move_pct, iv_pct,
      // iv_level }. Optional `?earningsDate=YYYY-MM-DD` picks the first
      // expiry on-or-after that date (so the badge reflects move INTO
      // the print, not the closest weekly). Used by the Earnings cards.
      const ivParam = url.searchParams.get("iv");
      if (ivParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const tk = ivParam.trim().toUpperCase();
        if (!tk || !/^[A-Z.\-]{1,8}$/.test(tk)) {
          return Response.json(
            { error: `Invalid ticker: "${tk}"` },
            { status: 400, headers: cors });
        }
        const ed = (url.searchParams.get("earningsDate") || "").trim();
        const validED = /^\d{4}-\d{2}-\d{2}$/.test(ed) ? ed : null;
        const data = await fetchIvSnapshot(env, tk, validED);
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=300" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      // Live Flow feed — ?live-flow=1 returns notable options flow across
      // the default ~180-name universe (mega-caps for context PLUS SMID
      // / high-beta where UOA edge lives), augmented with the optional
      // ?tickers=A,B,C list (e.g. user watchlist — never excluded).
      // The screen uses an EITHER-OR gate: a contract passes if its
      // premium clears min_premium OR its volume / open-interest ratio
      // clears min_vol_oi. Defaults ($100K, 2.0×) mirror the batch
      // uoa_scanner.py thresholds so live + batch surface the same kind
      // of signal. Edge cached 30s so concurrent users share one batch.
      if (url.searchParams.get("live-flow")) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const extra = (url.searchParams.get("tickers") || "")
          .toUpperCase().split(",").map(function (s) { return s.trim(); })
          .filter(function (s) { return /^[A-Z.\-]{1,8}$/.test(s); });
        const uni = Array.from(new Set(
          (extra.length ? extra.concat(LF_DEFAULT_UNIVERSE)
                        : LF_DEFAULT_UNIVERSE)));
        const opts = {
          tickers:      uni,
          minPremium:   +url.searchParams.get("min_premium")   || 100_000,
          minVolOi:     +url.searchParams.get("min_vol_oi")    || 2.0,
          freshnessMin: +url.searchParams.get("freshness_min") || 90,
          limit:        +url.searchParams.get("limit")         || 100,
        };
        // In-memory fallback cache (the Cache API above is inert on
        // *.workers.dev). Key on the variable inputs only — the default
        // universe is constant, so every default poller shares one 60s batch
        // instead of each re-running the 5-7s Polygon fan-out.
        const memKey = "lf:" + extra.slice().sort().join(",") + ":" +
          opts.minPremium + ":" + opts.minVolOi + ":" +
          opts.freshnessMin + ":" + opts.limit;
        let data = memGet(memKey, 60_000);
        if (!data) { data = await fetchLiveFlow(env, opts); memPut(memKey, data); }
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=60" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      // Pre-Market Buzz — ?premarket=1 returns top gainers/losers with a
      // verbatim news catalyst per name. Edge-cached 5 min: the movers
      // shift slowly and this fans out to ~20 Polygon news calls, so
      // sharing one upstream batch across users keeps it cheap.
      // Market-cap lookup — ?mktcap=NVDA,GMEX,... returns { ticker: cap }.
      // Powers the news wire's nano-cap gate: the client only asks for
      // tickers it doesn't already know (few per poll), and each is cached
      // 24h (caps barely move). Polygon reference endpoint has caps for
      // essentially every listed name, incl. nano-caps like GMEX ($500K),
      // which our own universes lack — that's the whole point.
      if (url.searchParams.get("mktcap")) {
        if (!env.POLYGON_API_KEY) {
          return Response.json({ ok: false, error: "no polygon key", mcap: {} },
            { headers: cors });
        }
        const syms = (url.searchParams.get("mktcap") || "").split(",")
          .map(function (s) { return s.trim().toUpperCase(); })
          .filter(function (s) { return /^[A-Z][A-Z.\-]{0,8}$/.test(s); })
          .slice(0, 40);
        const out = {};
        const need = [];
        for (const s of syms) {
          const c = memGet("mc:" + s, 86_400_000);   // 24h
          if (c !== null) out[s] = c; else need.push(s);
        }
        await Promise.all(need.map(async function (s) {
          let mc = null;
          try {
            const r = await fetch("https://api.polygon.io/v3/reference/tickers/" +
              encodeURIComponent(s) + "?apiKey=" + env.POLYGON_API_KEY);
            if (r.ok) {
              const j = await r.json();
              const v = j && j.results && j.results.market_cap;
              mc = (typeof v === "number") ? v : 0;   // 0 = looked up, none reported
            }
          } catch (e) { mc = null; }
          if (mc !== null) memPut("mc:" + s, mc);
          out[s] = mc;
        }));
        return Response.json({ ok: true, mcap: out },
          { headers: { ...cors, "Cache-Control": "public, max-age=3600" } });
      }
      // Day movers — ?daymovers=1[&min=4] returns every liquid name up at
      // least `min`% today with its cumulative volume. Edge- + mem-cached
      // 90s: one upstream snapshot serves every viewer, and the feed is
      // 15-min delayed anyway so sub-minute polling would buy nothing.
      if (url.searchParams.get("daymovers")) {
        const minPct = Math.max(1, Math.min(50,
          parseFloat(url.searchParams.get("min") || "4") || 4));
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const mk = "dm:" + minPct;
        let data = memGet(mk, 90_000);
        if (!data) { data = await fetchDayMovers(env, minPct); memPut(mk, data); }
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=90" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      if (url.searchParams.get("premarket")) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        // In-memory fallback (Cache API inert on *.workers.dev) — share one
        // 5-min batch across pollers instead of re-running ~20 Polygon news
        // calls each time.
        let data = memGet("pm", 300_000);
        if (!data) { data = await fetchPremarketBuzz(env); memPut("pm", data); }
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=300" },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      // Live economic calendar — ?econ-calendar=1 proxies ForexFactory so
      // the Actual column fills in through the day. 5-min in-memory cache
      // shares one upstream fetch across all pollers.
      if (url.searchParams.get("econ-calendar")) {
        let data = memGet("econcal", 300_000);
        if (!data) {
          try {
            data = await fetchEconCalendar();
            memPut("econcal", data);
          } catch (e) {
            return Response.json(
              { error: "calendar feed: " + String(e), events: [] },
              { status: 502, headers: cors });
          }
        }
        return Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=120" },
        });
      }
      // Earnings calendar proxy — ?earnings-calendar=YYYY-MM-DD returns
      // Nasdaq's public earnings calendar for that day verbatim (the JSON
      // behind nasdaq.com/market-activity/earnings). earnings_anticipated.py
      // in CI tries api.nasdaq.com directly and comes here when Akamai
      // refuses the GitHub runner's address; Cloudflare egress is accepted
      // (the econ calendar above has fetched Nasdaq from here since
      // 2026-07). 10-min in-memory cache per date.
      const earnDate = url.searchParams.get("earnings-calendar");
      if (earnDate) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(earnDate)) {
          return Response.json({ error: "earnings-calendar wants YYYY-MM-DD" },
            { status: 400, headers: cors });
        }
        const ekey = "earncal:" + earnDate;
        let edata = memGet(ekey, 600_000);
        if (!edata) {
          try {
            const r = await fetch(
              "https://api.nasdaq.com/api/calendar/earnings?date=" + earnDate,
              { headers: {
                  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
                  "Accept": "application/json",
                  "Accept-Language": "en-US,en;q=0.9",
                } });
            if (!r.ok) throw new Error("nasdaq " + r.status);
            edata = await r.json();
            memPut(ekey, edata);
          } catch (e) {
            return Response.json(
              { error: "earnings calendar feed: " + String(e) },
              { status: 502, headers: cors });
          }
        }
        return Response.json(edata, {
          headers: { ...cors, "Cache-Control": "public, max-age=600" },
        });
      }
      // News headlines — ?news=general for firehose or ?news=AAPL for a
      // specific ticker. Optional ?limit=N (1..1000, default 50/200).
      const newsParam = url.searchParams.get("news");
      if (newsParam) {
        const cache = caches.default;
        const hit = await cache.match(request);
        if (hit) return hit;
        const tk = newsParam.trim();
        // ?news=macro — the Finnhub macro/market wire (commodities,
        // Fed, geopolitics). Cached ~60s: Finnhub free tier allows
        // 60 req/min and the in-memory cache shares one batch.
        if (tk.toLowerCase() === "macro") {
          const mlim = url.searchParams.get("limit") || 60;
          const mkey = "news:macro:" + mlim;
          let mdata = memGet(mkey, 60_000);
          if (!mdata) {
            mdata = await fetchFinnhubMacroNews(env, mlim);
            memPut(mkey, mdata);
          }
          const mresp = Response.json(mdata, {
            headers: { ...cors, "Cache-Control": "public, max-age=60" },
          });
          ctx.waitUntil(cache.put(request, mresp.clone()));
          return mresp;
        }
        if (tk !== "general" && !/^[A-Z.\-]{1,8}$/i.test(tk)) {
          return Response.json(
            { error: `Invalid ticker: "${tk}"`, articles: [] },
            { status: 400, headers: cors });
        }
        const defaultLimit = tk === "general" ? 200 : 50;
        const lim = url.searchParams.get("limit") || defaultLimit;
        // The general firehose backs a live headline tape, so refresh it on a
        // ~30s cadence; per-ticker lookups change slowly, keep 5 min. In-memory
        // cache (Cache API inert on *.workers.dev) shares one batch across all
        // pollers, so a 30s tape ≠ N× Polygon calls.
        const isFirehose = tk === "general";
        const ttlMs = isFirehose ? 30_000 : 300_000;
        const ccMax = isFirehose ? 30 : 300;
        const nkey = "news:" + tk + ":" + lim;
        let data = memGet(nkey, ttlMs);
        if (!data) { data = await fetchPolygonNews(env, tk, lim); memPut(nkey, data); }
        const resp = Response.json(data, {
          headers: { ...cors, "Cache-Control": "public, max-age=" + ccMax },
        });
        ctx.waitUntil(cache.put(request, resp.clone()));
        return resp;
      }
      return new Response(
        "OK - ad-hoc ticker worker alive. POST {\"ticker\":\"NVDA\"} to trigger a lookup.",
        { headers: { ...cors, "Content-Type": "text/plain" } }
      );
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: cors });
    }

    // Parse + validate ticker; pick the workflow by report type
    let ticker = "", report = "adhoc", reqUserId = "";
    try {
      const data = await request.json();
      ticker = String(data.ticker || "").toUpperCase().trim();
      report = String(data.report || "adhoc").toLowerCase();
    } catch {
      return Response.json({ ok: false, error: "Invalid JSON body" },
                           { status: 400, headers: cors });
    }
    if (!ticker || !/^[A-Z.\-]{1,8}$/.test(ticker)) {
      return Response.json({ ok: false, error: `Invalid ticker symbol: "${ticker}"` },
                           { status: 400, headers: cors });
    }
    const WORKFLOWS = { adhoc: "ticker-lookup.yml", altdata: "alt-data.yml" };
    const workflow = WORKFLOWS[report] || WORKFLOWS.adhoc;

    if (!env.PAT) {
      return Response.json(
        { ok: false, error: "Worker misconfigured: PAT secret is not set in Cloudflare." },
        { status: 500, headers: cors });
    }

    // ── Server-side report limit (QA-08) ─────────────────────────────
    // The client pre-flights tdCanGenerateReport() before this call,
    // but a devtools user can disable the button and POST anyway. So
    // the worker enforces the limit itself, and FAILS CLOSED: a report
    // (which costs Claude credits) only starts when all three succeed:
    //   1. the Supabase access token is verified (requireUser),
    //   2. the plan is read, and
    //   3. a usage row is reserved under the cap (td_reserve_report does
    //      2 + 3 in one locked database step; see reserveReport), and
    //   4. this request wins the claim on that row (td_claim_report), so
    //      two requests holding the same reservation can't both start it.
    // Any failure there answers 401 / 409 / 429 / 503 and dispatches
    // nothing.
    //
    // SECURITY (2026-08 audit): anonymous POSTs used to skip every check.
    // SECURITY (2026-11, PR #8): the cap check and the usage write used
    // to be separate steps with a Yahoo request in between, so parallel
    // requests could all pass; and a failed lookup counted as zero.
    //
    // Caps live in td_reserve_report (sql/2026-11-10_lock_plans_and_
    // report_usage.sql) and mirror PLAN_LIMITS in docs/index.html:
    // free 3 lifetime, pro 10 / premium 100 / beta 50 per 30 days.
    const authHeader = request.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ") || authHeader.length <= 7) {
      return Response.json(
        { ok: false, error: "Sign in to generate a report.",
          code: "auth_required" },
        { status: 401, headers: cors });
    }
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
      return Response.json(
        { ok: false, error: "Report service temporarily unavailable.",
          code: "quota_unavailable" },
        { status: 503, headers: cors });
    }
    const reqUser = await requireUser(request, env);
    if (!reqUser.ok) {
      return Response.json(
        { ok: false, error: reqUser.status === 401
            ? "Sign-in expired. Please sign in again."
            : "Report service temporarily unavailable.",
          code: reqUser.status === 401 ? reqUser.code : "quota_unavailable" },
        { status: reqUser.status === 401 ? 401 : 503, headers: cors });
    }
    // Route the generated report to this user's private storage.
    reqUserId = reqUser.uid;

    // Best-effort fast validity check — reject obviously-invalid tickers
    // instantly, before spending a GitHub Actions run. If the probe itself
    // fails (Yahoo blocks the edge IP), fall through — scanner.py still
    // produces a clean "ticker not found" report as the backstop.
    try {
      const probe = await fetch(
        "https://query1.finance.yahoo.com/v8/finance/chart/" +
          encodeURIComponent(ticker) + "?range=5d&interval=1d",
        { headers: { "User-Agent": "Mozilla/5.0" } }
      );
      if (probe.ok) {
        const pj = await probe.json();
        const res = pj && pj.chart && pj.chart.result;
        const hasData = res && res[0] && res[0].timestamp && res[0].timestamp.length > 0;
        if (!hasData) {
          return Response.json(
            { ok: false, error: `"${ticker}" is not a valid ticker — no price ` +
              `data found. Check the symbol and try again.` },
            { status: 400, headers: cors });
        }
      }
    } catch (e) {
      // probe failed — proceed; the workflow handles invalid tickers too
    }

    // Reserve the report under the user's cap BEFORE starting it (see
    // reserveReport). No reservation id, no report.
    const reservation = await reserveReport(env, reqUserId, ticker,
      WORKFLOWS[report] ? report : "adhoc");
    if (!reservation.ok) {
      if (reservation.over) {
        const msg = reservation.code === "lifetime_cap"
          ? "Free-tier lifetime cap reached (" + reservation.used + " of " +
            reservation.cap + " reports). Upgrade for more."
          : "Monthly report limit reached for " + reservation.tier +
            " tier (" + reservation.used + " of " + reservation.cap +
            " used). Upgrade to keep researching.";
        return Response.json(
          { ok: false, error: msg, code: reservation.code,
            used: reservation.used, cap: reservation.cap,
            tier: reservation.tier },
          { status: 429, headers: cors });
      }
      console.log("report reservation failed (fail-closed):", reservation.error);
      return Response.json(
        { ok: false, error: "Report service temporarily unavailable. " +
            "Try again in a minute.", code: "quota_unavailable" },
        { status: 503, headers: cors });
    }

    // Claim the reservation with a fresh random token. Only the winner
    // asks GitHub; everything written afterwards is scoped to the token.
    const claimToken = crypto.randomUUID();
    const claim = await claimReport(env, reservation.id, claimToken);
    if (!claim.ok) {
      if (claim.taken) {
        return Response.json(
          { ok: false, code: "already_starting",
            error: "This report is already being started. Check My " +
              "Reports in a few minutes." },
          { status: 409, headers: cors });
      }
      console.log("report claim failed (fail-closed):", claim.error);
      return Response.json(
        { ok: false, error: "Report service temporarily unavailable. " +
            "Try again in a minute.", code: "quota_unavailable" },
        { status: 503, headers: cors });
    }

    // Trigger the GitHub workflow_dispatch — ref is "master" (this repo's branch).
    // Only a clear refusal (4xx) un-charges the reservation. With no clear
    // answer (network error, timeout, 5xx) GitHub may already have started
    // the report, so it stays charged and the user is told to check My
    // Reports; refunding it would let the report run uncounted and a retry
    // start a second one.
    const uncertain = function (why) {
      console.log("report dispatch uncertain (kept charged): " + why);
      return markReport(env, reqUserId, reservation.id, claimToken,
        "dispatch_uncertain")
        .then(function () {
          return Response.json(
            { ok: false, code: "dispatch_uncertain",
              error: "Your report may still be on its way. Check My Reports " +
                "in a few minutes before trying again." },
            { status: 202, headers: cors });
        });
    };
    let ghResp;
    try {
      ghResp = await fetch(
        `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`,
        {
          method: "POST",
          headers: {
            "Authorization":        `Bearer ${env.PAT}`,
            "Accept":               "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent":           "smid-scanner-adhoc-web",
            "Content-Type":         "application/json",
          },
          body: JSON.stringify({ ref: "master",
            inputs: { ticker, user_id: reqUserId } }),
          signal: AbortSignal.timeout(15000),
        }
      );
    } catch (e) {
      return uncertain(e && e.message || "fetch failed");
    }

    if (ghResp.ok) {
      await markReport(env, reqUserId, reservation.id, claimToken,
        "dispatched");
      return Response.json({ ok: true, ticker }, { headers: cors });
    }
    if (ghResp.status < 400 || ghResp.status >= 500) {
      return uncertain("GitHub HTTP " + ghResp.status);
    }
    // GitHub refused it (4xx), so the report never started: un-charge it.
    await releaseReport(env, reqUserId, reservation.id, claimToken);
    const detail = await ghResp.text();
    let hint = "";
    if (ghResp.status === 404) {
      hint = " — 404 means the PAT cannot access the repo or lacks Actions:write. " +
             "Regenerate a fine-grained PAT scoped to smid-scanner with Actions: Read and write.";
    } else if (ghResp.status === 401) {
      hint = " — 401 means the PAT value is wrong or expired.";
    }
    return Response.json(
      { ok: false, error: `GitHub dispatch failed (${ghResp.status})${hint}` },
      { status: 502, headers: cors }
    );
  },

  // ── Scheduled cron backstop ──────────────────────────────────────
  // GitHub's own `schedule:` cron is best-effort and routinely drops
  // fires under platform load — observed 2026-06-03 when NONE of the
  // five scheduled workflows fired all morning (only manual + chained
  // runs), stranding the desk on the prior evening's scans.
  //
  // Cloudflare Cron Triggers are far more reliable, so the worker now
  // *also* pokes the scans on schedule via workflow_dispatch (the same
  // GitHub API + reused env.PAT the ad-hoc report trigger uses — no new
  // secret). The GitHub-native schedules stay in place as primary; this
  // is belt-and-suspenders. If both fire, the scanner's emit_latest
  // dedups by timestamp so a double-run is harmless.
  //
  // Every job runs from the */15 crons on the ET clock (see wrangler.toml
  // [triggers]): UOA_SLOTS -> uoa.yml, BREAKOUT_SLOTS -> scanner.yml
  // (mode=breakout, plus a missing-report check 45 min later), EOD_SLOT
  // -> scanner.yml + momentum.yml, JOB_SCHEDULE, SOCIAL_SCHEDULE.
  async scheduled(event, env, ctx) {
    // News wire poll + stall alert: its own every-minute cron, needs no PAT
    // and runs on weekends too (see newsCronTick).
    if (event.cron === NEWS_CRON) { ctx.waitUntil(newsCronTick(env)); return; }
    if (!env.PAT) {
      console.log("[cron] env.PAT not set — backstop skipped");
      return;
    }
    const repo = (env.REPO || "brownplaya239/smid-scanner");
    const dispatch = async function (workflow, inputs) {
      try {
        const r = await fetch(
          "https://api.github.com/repos/" + repo +
            "/actions/workflows/" + workflow + "/dispatches",
          { method: "POST",
            headers: {
              "Authorization":        "Bearer " + env.PAT,
              "Accept":               "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent":           "tickerdesk-cron-backstop",
              "Content-Type":         "application/json",
            },
            body: JSON.stringify(inputs ? { ref: "master", inputs: inputs }
                                        : { ref: "master" }),
          }
        );
        console.log("[cron] dispatch " + workflow +
          (inputs ? " " + JSON.stringify(inputs) : "") + " -> HTTP " + r.status);
      } catch (e) {
        console.log("[cron] dispatch " + workflow + " failed: " + e.message);
      }
    };
    // ── Publish-freshness self-heal ──────────────────────────────────
    // Catches the OTHER failure class, observed 2026-06-10: scans ran and
    // committed fresh JSON, but the PUBLISHED site stayed frozen. On every
    // cron fire, check the age of the DEPLOYED uoa_latest.json; if it's >3h
    // stale, dispatch the pages.yml DEPLOY workflow via the PAT.
    //   • Pages is now build_type=workflow (serialized pages.yml), so the
    //     legacy POST /pages/builds no longer applies — a workflow_dispatch
    //     of pages.yml is what rebuilds + deploys current master.
    //   • Dispatching with the PAT (not GITHUB_TOKEN) is exactly what
    //     sidesteps the anti-recursion trap that froze the site on 6/10:
    //     GITHUB_TOKEN commits can't trigger workflow deploys, but a
    //     PAT-authenticated dispatch can.
    //   • Rides Cloudflare cron (reliable), so it can't be blinded by the
    //     GitHub-schedule drops that silenced the Actions-side watchdog.
    const healPublish = async function () {
      try {
        const r = await fetch(
          "https://tickerdesk.io/reports/uoa_latest.json?cb=" + Date.now(),
          { signal: AbortSignal.timeout(10000),
            headers: { "User-Agent": "tickerdesk-cron-backstop" } });
        if (!r.ok) return;
        const d = await r.json();
        const gen = Date.parse(d && d.generated || "");
        if (isNaN(gen)) return;
        const ageH = (Date.now() - gen) / 3600000;
        if (ageH <= 3) return;                 // published data is current
        const b = await fetch(
          "https://api.github.com/repos/" + repo +
            "/actions/workflows/pages.yml/dispatches",
          { method: "POST",
            headers: {
              "Authorization":        "Bearer " + env.PAT,
              "Accept":               "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent":           "tickerdesk-cron-backstop",
              "Content-Type":         "application/json",
            },
            body: JSON.stringify({ ref: "master" }),
          });
        console.log("[cron] published uoa stale " + ageH.toFixed(1) +
          "h -> dispatched pages.yml deploy, HTTP " + b.status);
      } catch (e) {
        console.log("[cron] healPublish failed: " + e.message);
      }
    };
    // Weekday guard: Cloudflare numbers day-of-week 1=SUNDAY, so the old
    // "1-5" crons fired Sun-Thu (13 Sunday batches on 2026-09-27, no
    // Friday backstops). Crons now say MON-FRI; this check makes a
    // mis-typed schedule harmless too.
    const etDow = new Intl.DateTimeFormat("en-US",
      { timeZone: "America/New_York", weekday: "short" }).format(new Date());
    if (etDow === "Sat" || etDow === "Sun") {
      console.log("[cron] weekend (" + etDow + " ET) — skipped");
      return;
    }
    // Social posting crons (*/15) never touch the scan pipeline.
    if (event.cron.indexOf("*/15") === 0) {
      const c = etClock();
      const isDue = function (x) {
        return x.at === c.hhmm && x.days.indexOf(c.dow) >= 0;
      };
      const jobs = JOB_SCHEDULE.filter(isDue).map(function (x) {
        return dispatch(x.workflow);
      });
      const weekday = WEEKDAYS.indexOf(c.dow) >= 0;
      const today = etDateISO();
      const uoa = uoaDue(c.dow, today, c.hhmm);
      if (uoa.scan) {
        jobs.push(dispatch("uoa.yml"), healPublish());
        // Monitor backstop (2026-09-21): GitHub's scheduler dropped EVERY
        // cron for a full session, so midday + pre-close fires also
        // dispatch the freshness monitor (exits green in seconds when
        // data is fresh).
        if (uoa.monitor) jobs.push(dispatch("uoa_monitor.yml"));
      }
      const brk = breakoutDue(c.dow, today, c.hhmm);
      if (brk.dispatch) {
        jobs.push(dispatch("scanner.yml",
          { mode: "breakout", slot: slotId(today, c.hhmm) }));
      }
      if (brk.check) jobs.push(checkBreakoutReport(env, brk.check, today));
      if (weekday && c.hhmm === EOD_SLOT) {
        // the setup build's slot is <date>T16:00ET (scan_slot.SETUP_FROM)
        jobs.push(dispatch("scanner.yml",
                    { mode: "setup", slot: slotId(today, "16:00") }),
                  dispatch("momentum.yml"), healPublish());
      }
      if (env.SOCIAL_SCHEDULE === "1") {              // social off switch
        SOCIAL_SCHEDULE.filter(isDue).forEach(function (x) {
          jobs.push(dispatch("social_post.yml",
            { kind: x.kind, dry_run: "false", scheduled: "true" }));
        });
      }
      if (jobs.length) ctx.waitUntil(Promise.all(jobs));
      return;
    }
    // Every scan/EOD dispatch now runs from the ET-clock branch above;
    // any other cron is a leftover from the old literal-UTC schedule.
    console.log("[cron] unrouted cron " + event.cron + " — ignored");
  },
};
