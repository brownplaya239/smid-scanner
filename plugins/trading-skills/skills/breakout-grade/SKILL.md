---
name: breakout-grade
description: Grade a live momentum breakout A/B/C with the smid-scanner Qullamaggie rules (volume surge, green day, near 52-week high, RS line at a new high, tight base). Use when the user asks whether a stock "is breaking out", wants a breakout graded, or names a ticker that is up big on volume today. Not for pre-breakout bases (use vcp-setup) or for ranking a whole market (use momentum-leaders).
---

# Breakout grade (Qullamaggie live breakout)

This mirrors `scanner.py` in brownplaya239/smid-scanner: `pre_filter()`, the
metric definitions in `fetch_yfinance_data()` and the grading rubric in
`SCANNER_STATIC_PROMPT`. The metrics are computed; only the catalyst and the
grade call are judgment.

## 1. Get the numbers. Never estimate them.

```bash
uv run "${CLAUDE_PLUGIN_ROOT}/scripts/trading_metrics.py" TICKER [TICKER ...] --regime
```

Read the `breakout`, `earnings`, `volume_intel` and `regime` blocks. If the
script fails (Yahoo rate-limits datacenter IPs), say the data is unavailable.
Do not fill in numbers from memory. When `intraday_volume_projection` is set,
the session is in progress and `vol_ratio` is today's partial volume scaled
to a full day (partial / fraction elapsed). Say that the figure is projected.

## 2. Hard pre-filter (all five must pass, or it is not a breakout candidate)

| Rule | Threshold |
|---|---|
| Market cap | > 0 and < $10B |
| Float | > 0 and < 150M shares |
| Trend | close above the 20-day MA |
| Volume | `vol_ratio` >= 1.5x the prior 20-session average |
| Day | green (change >= 0%) |

The script reports these as `prefilter_pass` / `prefilter_fails`. A large cap
can still be graded on its technicals, but say it sits outside the SMID
universe this method was built for.

## 3. Metric definitions (so you can explain them correctly)

- `prox_52w` = price / 52-week high x 100. Above 85 is the breakout zone.
- `rs_vs_spy_12w` = stock 63-session return minus SPY 63-session return, in points.
- `rs_line_new_high` = stock/SPY ratio within 2% of its 252-session high.
  The scanner treats this as the main early-leadership tell.
- `base_tight_10d` = (max close - min close over 10 sessions) / mean daily
  High-Low range over 20 sessions. Below 2.0 is VCP-tight; below 1.5 is a
  textbook coil. The "ATR" here is the mean High-Low range, not Wilder's true
  range, so do not compare it with a charting platform's ATR.

## 4. Grade

- **A - Breakout**: 4 or more of these 6: `vol_ratio` > 2.0, `prox_52w` > 85,
  `rs_line_new_high`, `rs_vs_spy_12w` > +10, `base_tight_10d` < 2.0, and a
  durable catalyst. The script counts the five technical ones in
  `a_grade_technical_count`; you judge the catalyst. A clean technical
  breakout with the RS line at a high plus a volume surge is a valid A with no
  news.
- **B - Strong**: `vol_ratio` > 1.5, `prox_52w` > 75, `rs_vs_spy_12w` > 0,
  above both the 20- and 50-day MAs.
- **C - Watch**: elevated volume, above the 20-day MA, RS positive or turning.
  Extended (about 15% or more above the base on one headline) is C regardless
  of volume.

**Insider upgrade rule**: if the Form 4 cluster score is 5 or more and the
regime is risk-on, raise the grade one tier and say so. The `smart-money`
skill has the score definition.

## 5. Write-up (A and B; C gets two lines)

1. **Catalyst**: what drove today's move and, more important, the forward
   catalyst path over weeks to months: the next earnings date (from
   `earnings.next_date` only, never from memory), FDA/PDUFA dates, contract
   decisions, index rebalances, lockups. Tag each one Earnings / Corporate /
   Industry / Macro and High / Med / Low impact. A breakout that has already
   priced in its only catalyst is exhausted. Say which this is.
2. **Institutional footprint**: always cite `ad_rating` and the
   `monthly_flow` direction. Distribution turning into accumulation is a
   regime change worth flagging.
3. **Crowding**: `inst_own_pct`, `short_pct_float` and `short_ratio_days`.
   Above about 90% institutional ownership leaves little incremental buyer.
   High short interest with low days-to-cover is squeeze fuel.
4. **Signal**: an exact trigger, e.g. "close above $X.XX on volume > 150% of
   the 20-day average".
5. **Invalidation**: a testable level, e.g. "a close back below the $X.XX
   pivot, or below today's low $`day_low`". A risk that cannot be disproven
   is not a risk.
6. **Strongest disconfirming evidence**, then `Conviction: High/Medium/Low`.

## 6. Guardrails

- Keep the ticker exactly as given. Take earnings dates only from the script.
- A negative P/E is not a valuation signal. Use price/sales or say "pre-profit".
- A missing ownership field means the data is unavailable, not 0%.
- Check the regime. The scanner treats risk-off as "most breakouts fail".

## 7. Evidence: what the repo's own record says

A grade is a description of the chart, not a forecast. The smid-scanner
measures its picks forward, and as of 2026-11-30 none of the momentum families
had cleared its own gate. The Trade Desk momentum family was `degraded`: +5
session EV -0.72 pp, 47% wins, n=458, 95% CI [-1.68, +0.24]. Before presenting
any grade as an edge, run the `edge-audit` skill or fetch
`https://tickerdesk.io/reports/trade_desk.json` (`gates.momentum`) for the
current number. Those records score close-to-close 5-session holds, not
Qullamaggie's stop-managed entries (see `trade-plan`). That is the strongest
argument that the record understates the method, and it is untested.
