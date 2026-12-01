---
name: momentum-leaders
description: Apply the Qullamaggie biggest-monthly-gainers screen (top 2% by 1-month gain, ADR% >= 5, $100M+ 20-day dollar volume) and the Stockbee weekly-burst screen (up 15%/20%+ in 5 sessions, $100M+ dollar volume) to tickers or a universe, and explain ADR%. Use when the user asks for the market's leaders, the biggest movers this month or week, whether a name qualifies for those lists, or what ADR% is.
---

# Momentum leaders (QM Monthly + Stockbee Weekly)

This mirrors `momentum_scanner.py` in brownplaya239/smid-scanner. It is a
pure quantitative screen: no LLM judgment goes into membership.

## Definitions (`_metrics_from_series`)

- **ADR%** = mean of (daily High / daily Low) over the last 20 sessions, minus
  1, times 100. Qullamaggie's volatility floor: a name must move enough
  intraday to be worth trading.
- **20-day dollar volume** = mean of (close x volume) over 20 sessions.
- **1-month change** = close / close 21 sessions ago - 1.
- **1-week change** = close / close 5 sessions ago - 1.

## Screens

**QM Monthly (Qullamaggie biggest one-month gainers)**
1. Rank the whole liquid universe by 1-month change.
2. Keep the top 2% (at least 15 names).
3. Keep those with ADR% >= 5 and 20-day dollar volume >= $100M.
4. Sort by dollar volume.

Rank membership needs the whole universe. For one ticker, the script reports
only the ADR and liquidity half (`qm_liquidity_and_adr_pass`), so say that
the top-2% rank cannot be checked from a single name. The production universe
is the top 500 IWM holdings plus a hard-coded list of liquid large caps. Its run publishes the
list at `https://tickerdesk.io/reports/momentum_qm.json`.

**Stockbee Weekly (Pradeep Bonde's "20% in a week" list)**
- Up >= 15% over the last 5 sessions with 20-day dollar volume >= $100M.
  Production lowered this from 20% to keep the list populated in a narrow
  tape. Names >= 20% are the original Stockbee cut; report both flags
  (`stockbee_15pct_week`, `stockbee_20pct_week`).
- Near misses: the top 5 names between 10% and 15%.
- Published list: `https://tickerdesk.io/reports/momentum_stockbee.json`.

## Run it

Single names:

```bash
uv run "${CLAUDE_PLUGIN_ROOT}/scripts/trading_metrics.py" TICKER [TICKER ...] --no-info
```

Today's full lists (fastest, uses the production run):

```bash
curl -s https://tickerdesk.io/reports/momentum_qm.json
```

```bash
curl -s https://tickerdesk.io/reports/momentum_stockbee.json
```

Check the file's generation date before treating it as today's list.

## How to use the lists (and how not to)

Both lists are *where to look*, not *what to buy*. In Qullamaggie's own
process the monthly-gainers list finds the leaders. The trade comes later,
when one of them builds an orderly, tightening consolidation and breaks out
of it (hand off to `vcp-setup` and `breakout-grade`). Most names up 20-100%
are reacting to earnings, so check the earnings date before reading any move
as "momentum".

## Evidence (read this before recommending anything from these lists)

The repo grades list membership forward (`scan_outcomes.py`: long at the
close on the list date, out 5 sessions later). As of 2026-11-30:

| List | n | Win % | EV | Profit factor |
|---|---|---|---|---|
| QM Monthly | 828 | 44 | -1.17% | 0.77 |
| Stockbee Weekly | 770 | 40 | -2.88% | 0.50 |

Buying list members blind at the close has lost money on this record, and the
weekly-burst list lost more. That is consistent with short-horizon reversal
after extreme moves. It does not test the consolidate-then-break-out entry,
which is the actual method. Fetch
`https://tickerdesk.io/reports/scan_outcomes.json` for current numbers.
