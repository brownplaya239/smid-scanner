---
name: edge-audit
description: Check whether a trading signal, screen or strategy actually has measured edge before presenting it as one - pull the live forward-graded records from tickerdesk.io (Trade Desk gates, momentum/setup/scan outcomes, matched-control options-flow scorecard), and apply the repo's evidence standards (clustered CIs, effective n, cost hurdle, matched controls, multiple testing). Use whenever the user asks "does this work", "what's the win rate", "is this an edge", "backtest", or before recommending a trade from any scanner.
---

# Edge audit

This is the house rule from `docs_dev/AI_TRADE_DESK.md` in
brownplaya239/smid-scanner: **no strategy family surfaces an actionable idea
unless its own measured, walk-forward-validated record says it has edge.
Abstention is the default, not a failure.**

## 1. Pull the live record (never quote the snapshot below as current)

```bash
curl -s https://tickerdesk.io/reports/trade_desk.json
```

Then read `gates` (one verdict per family) and `generated`. Other records:

| File (under https://tickerdesk.io/reports/) | What it measures |
|---|---|
| `trade_desk.json` → `gates` | family verdicts: qualified / signal_qualified / watch / degraded |
| `scan_outcomes.json` | QM Monthly and Stockbee lists, +5 sessions, long |
| `setup_outcomes.json` | swing grades A+..A- (bull) and F..G+ (bear), +5 sessions |
| `uoa_scorecard.json` | options flow vs 10 matched controls (sector, cap, momentum, vol) |
| `trade_desk_research.json` | setup-level flow research registry (champion / none) |
| `earnings_vol.json`, `earnings_ideas.json` | earnings vol and drift families |
| `report_outcomes.json` | ad-hoc memo ratings at +21 sessions |

Inside the repo, `uv run scripts/r2_sync.py pull-public` puts the same files
in `docs/reports/`.

## 2. Snapshot as of 2026-11-30 (for orientation only)

| Family | Verdict | Numbers |
|---|---|---|
| Momentum (swing A-tier) | degraded | +5d EV -0.72 pp, 47% win, n=458, CI [-1.68, +0.24] |
| QM Monthly list | negative | EV -1.17%, PF 0.77, n=828 |
| Stockbee Weekly list | negative | EV -2.88%, PF 0.50, n=770 |
| Options flow | watch, no champion | matched 5d excess -0.17 pp, n=10,044 ticker-days |
| Earnings post-report drift | degraded | EV +0.17 pp, CI [-0.73, +1.07], n=576 |
| Earnings vol_rich (sell rich implied) | signal_qualified | EV +3.09 pp, 76% win vs ~60% fair, n=278, CI [2.21, 3.84]; no executable (option P/L) validation yet |
| Earnings vol_cheap | degraded | EV -2.93 pp, n=37 |

On this record the only family with a CI clear of zero was selling earnings
volatility, and it qualified at the signal level only. Its tail is fat: the
worst event was about 2.7x the implied move, and the expected shortfall at
99% was about -19.5 pp of the stock price.

## 3. Evidence standards to apply to ANY claim

1. **Forward, point-in-time.** Ideas are frozen when issued and graded later.
   A backtest that picks its rules after seeing the data is not evidence.
2. **Right benchmark.** Raw return and return vs SPY both mix in beta and
   momentum drift. The flow scorecard's matched controls moved the headline
   from +0.49 pp (vs SPY) to -0.09 pp. Ask "vs what?".
3. **Effective n, not nominal n.** Signals on the same day are correlated.
   Cluster by date (or week x sector). The flow card's 41,887 signals were
   worth about 1,620 independent ones (26x deflation). Report CIs from
   clustered bootstrap.
4. **Clear costs.** A family qualifies only when the CI's *lower* bound
   beats the modeled round trip (0.2 pp for stocks here), not when the mean
   is positive.
5. **Stability.** Positive in most walk-forward folds and in an untouched
   holdout. Fixed flow rules flipped sign fortnight to fortnight
   (into-earnings +5.5, then -0.8, then +0.4 pp).
6. **Multiple testing.** Correct for the number of hypotheses tried
   (Benjamini-Hochberg at q=0.10 in the Hypothesis Lab: 0 of 5 published
   survivors passed).
7. **Decay.** The September 2026 "quiet golden sweeps" crowding edge
   (+0.68 pp) read -0.20 pp on the 2026-12-01 scorecard. Re-check before
   reusing any finding.
8. **Horizon and execution honesty.** Most records here are 5-session
   close-to-close on the underlying, not option P/L and not stop-managed.
   Say which one a number is.

## 4. How to answer

- Lead with the verdict: no measured edge / signal-level only / qualified.
- Give EV, win rate, n, CI and the as-of date, from the live file.
- Name the biggest gap between what was measured and what the user plans to do
  (horizon, entry, stops, options vs stock).
- If nothing qualifies, say so plainly. Do not soften "negative EV" into
  "mixed results".
