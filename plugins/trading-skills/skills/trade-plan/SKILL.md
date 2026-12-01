---
name: trade-plan
description: Turn a graded setup into a written trade plan - entry trigger, stop, position size from account risk, partial-profit and trailing rules, and the invalidation. Use when the user asks how to trade a setup, where to put the stop, how many shares to buy, how much to risk, or for an entry/exit plan. Pair with breakout-grade or vcp-setup for the setup itself.
---

# Trade plan

The smid-scanner repo grades setups and writes triggers and stops, but it
does not implement trade management. The management rules below are
Qullamaggie's published practice (his blog and streams), labelled as such.
The repo has not measured them.

## Inputs to collect (ask for any that are missing; never assume an account size)

- Account equity and the risk per trade as a % of equity.
- The setup: pivot/trigger, the structure low, `day_low`, `adr_pct`,
  `ma10`, `ma20`, earnings date. Run
  `uv run "${CLAUDE_PLUGIN_ROOT}/scripts/trading_metrics.py" TICKER` for
  these.

## 1. Entry

- **Breakout of a base** (`vcp-setup`): buy-stop just above the `pivot`.
  Confirm it with volume (pace for >= 1.5x the 20-day average).
- **Opening-range high** (Qullamaggie's intraday entry on breakout day): buy
  the break of the 1-, 5- or 60-minute opening-range high.
- Do not chase. If price is already more than about 1 ADR above the trigger,
  the stop gets too wide. Pass, or wait for the next tight area.

## 2. Stop

- Qullamaggie: the low of the entry day.
- Base trades: below the base low or the last contraction low.
- Sanity check: stop distance (%) <= `adr_pct`. Wider than one ADR means the
  entry is late or the base is loose.

## 3. Size (fixed-fractional; do the arithmetic, show it)

```
dollar_risk  = equity x risk_pct
per_share    = entry - stop
shares       = floor(dollar_risk / per_share)
position_pct = shares x entry / equity
```

Qullamaggie has described risking about 0.25-1% of equity per trade. Set a
maximum position size before the trade and keep to it. If `position_pct`
exceeds that cap, cut the shares; the risk then falls below plan, which is
fine.

Gap risk: a stop is not a guaranteed fill. Into earnings (`earnings.days_until`
inside the planned hold), the overnight gap can exceed the stop many times
over. Either size for the gap, exit before the print, or skip.

## 4. Management (Qullamaggie's published rules)

- After 3-5 days of follow-through, sell 1/3 to 1/2 and move the stop on
  the rest to break-even.
- Trail the remainder with a close below the 10-day MA (fast movers) or the
  20-day MA (slower ones).
- A failed breakout (close back inside the base on volume) is an exit, not a
  hope.

## 5. Write the plan as

| Field | Value |
|---|---|
| Trigger | buy-stop $X (pivot $P) on >= 1.5x volume pace |
| Stop | $S (basis: ...), risk Y% = Z ADRs |
| Size | N shares = $R risk (risk_pct of equity), position W% of equity |
| Partial | sell 1/3-1/2 after day 3-5 if +... ; stop to break-even |
| Trail | close below 10d / 20d MA |
| Invalidation | close back below $P, or event ... |
| Event risk | earnings on ... (inside / outside the hold) |

## 6. Honesty requirements

- Say that the repo's forward records for these setup families were negative
  over 5-session close-to-close holds as of 2026-11 (see `edge-audit`), and
  that stop-managed P/L, which these rules produce, has not been measured
  there. Expectancy is unknown, not positive.
- No personalized advice framing: present the arithmetic and the rules; the
  decision is the user's.
