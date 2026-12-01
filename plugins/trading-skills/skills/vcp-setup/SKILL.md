---
name: vcp-setup
description: Score a pre-breakout volatility-contraction (VCP) base with the smid-scanner setup-builder rules (Stage 2, volume dry-up, tight 20-day base, within 8% of pivot), then write a trigger, stop and target. Use when the user asks for a watchlist of setups "before the breakout", whether a base is tight enough, where the pivot is, or how to set an alert. Not for stocks already breaking out today (use breakout-grade).
---

# VCP setup (pre-breakout watchlist)

This mirrors `setup_builder.py` in brownplaya239/smid-scanner:
`fetch_setup_data()` (filters), `score_setups()` (points) and
`SETUP_BUILDER_STATIC_PROMPT` (grading). The breakout has NOT happened. The
job is to judge coil quality and how close the trigger is.

## 1. Compute

```bash
uv run "${CLAUDE_PLUGIN_ROOT}/scripts/trading_metrics.py" TICKER [TICKER ...] --regime
```

Use the `setup` block. Run this after the close: the setup builder is an EOD
tool, and intraday volume makes the dry-up test noisy.

## 2. Filters (all must pass; the script lists failures in `filter_fails`)

| Rule | Threshold |
|---|---|
| Stage 2 | close >= 50-day MA |
| Market cap | > 0 and <= $8B |
| Float | > 0 and <= 150M |
| Near highs | `prox_52w` >= 80 |
| Volume dry-up (soft) | mean volume of the last 5 sessions < mean of sessions 11-20 |
| Near trigger | `pct_to_pivot` <= 8% |

Definitions:
- `pivot` = highest intraday high of the last 20 sessions (the trigger).
- `base_tight_20d` = 20-session close range / mean 20-session High-Low range.
- `vol_dryup_strict` = a perfect stair-step: days 1-5 < days 6-10 < days 11-20.
- `days_in_base` = sessions in the last 20 that closed within 10% of the 20-day high close.

## 3. Setup score (max 145; the script computes `setup_score`)

| Component | Points |
|---|---|
| Volume dry-up | strict 30, soft 15 |
| `base_tight_20d` | < 1.5: 25, < 2.0: 15, < 2.5: 5 |
| `prox_52w` | >= 97: 20, >= 92: 15, >= 85: 8 |
| `rs_vs_spy_12w` | >= 20: 15, >= 10: 10, >= 0: 5 |
| RS line at new high | 15 |
| `pct_to_pivot` | <= 1: 10, <= 3: 7, <= 5: 3 |
| Earnings in 1-5 days | 10 |
| Above 200-day MA | 5 |

The production watchlist keeps the top 12 by score.

## 4. Grade

- **A - Prime Setup**: strict stair-step dry-up, RS line at a new high, pivot
  within 3%, `base_tight_20d` < 2.0, and an institutional-quality catalyst
  within about 2 weeks.
- **B - Building Setup**: most criteria met, catalyst developing, 1-3 weeks
  from a trigger (for example a soft dry-up, base_tight around 2.1-2.3, pivot
  about 5% away).
- **C - Monitoring**: early (loose base above 3, `prox_52w` in the low 80s,
  RS flat, or no catalyst in sight).

Insider rule: cluster score >= 5 and a risk-on regime raises one tier (B to A,
C to B). One small director buy is mentioned but does not upgrade.

A clean coil with no identifiable forward catalyst is a watch, not a buy.

## 5. Output per name

- **triggerCondition**: "Close above $`pivot` on volume > 150% of the 20-day
  average." (The production prompt leaves the volume multiple to the analyst;
  1.5x matches the breakout scanner's volume floor.)
- **stopLevel**: below the base low (`base_low_20d`), or a tighter
  structure low. State the basis and the percent risk from the pivot.
- **watchTarget**: a measured move with its basis, e.g. pivot + base depth.
  Call it a reference level, not a forecast.
- **keyRisk**: a specific invalidation price or event.
- Strongest disconfirming argument, then `Conviction: High/Medium/Low`.

## 6. What this filter is NOT

Minervini's VCP counts successively shallower pullbacks (for example 25%,
15%, 8%) with volume drying up into each one, and his Trend Template requires
price above the 150- and 200-day MAs, a rising 200-day MA, 50 > 150 > 200, at
least 30% above the 52-week low and within 25% of the high. The smid-scanner
filter is a simpler proxy: one volume stair-step and one tightness ratio,
with no count of contractions. If the user is asking about Minervini's
method specifically, say the proxy is looser and check the contractions on
the chart.

## 7. Evidence

The repo grades its swing setups forward (`setup_outcomes.py`, top 5 names
per grade, +5 sessions close to close). As of 2026-11-30 every bull grade had
a negative average: A+ -0.9%, A -0.6%, A- -0.8% (n of about 220-270 each, win
rates 44-48%). Fetch `https://tickerdesk.io/reports/setup_outcomes.json` for
current figures and run `edge-audit` before calling any of this an edge.
Those swing grades come from `swing_report.py`, a sibling of the setup
builder rather than its A/B/C output, so treat them as the closest available
evidence, not a direct test.
