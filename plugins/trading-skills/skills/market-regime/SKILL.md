---
name: market-regime
description: Classify the current US equity regime (Risk-On Broad / Small-Cap Leadership / Large-Cap Leadership / Mixed / Risk-Off / Stress) from VIX, SPY's 20-day trend and IWM-vs-SPY relative strength, plus sector leadership vs SPY. Use when the user asks about the market backdrop, whether it is a good tape for breakouts, risk-on vs risk-off, or which sectors are leading.
---

# Market regime

This mirrors `macro_context.py` in brownplaya239/smid-scanner. The scanner
and setup builder feed this label to every grade.

## Compute

```bash
uv run "${CLAUDE_PLUGIN_ROOT}/scripts/trading_metrics.py" --regime
```

Inputs: VIX close; SPY 20-session % change; IWM/SPY ratio change over 20
sessions (`iwm_vs_spy_20d_pct`, small-cap leadership); and the 11 SPDR sector
ETFs' 20-session return minus SPY's.

## Rules (evaluated in this order)

| Regime | Condition | Meaning for breakouts |
|---|---|---|
| Risk-On (Broad) | VIX < 16, SPY20 > +1%, IWM leading | best environment |
| Risk-On (Small-Cap Leadership) | VIX < 18, SPY20 > 0, IWM leading | SMID tailwind |
| Risk-On (Large-Cap Leadership) | VIX < 18, SPY20 > 0, IWM lagging | crosswind; be selective |
| Risk-Off (Stress) | VIX > 25 or SPY20 < -6% | wait |
| Risk-Off | VIX > 22 or SPY20 < -3% | most breakouts fail; cut conviction |
| Mixed / Transitional | anything else | reduced conviction |

Production checks "Risk-Off" before "Stress", so its Stress label can never
fire. The script checks Stress first. If you compare with the published
tickerdesk.io label, that ordering explains any disagreement.

## How to report

1. The label, then the three numbers behind it, with the bar date.
2. The top 3 and bottom 3 sectors vs SPY.
3. What it implies for the method the user is running (table above).
4. How close it is to the nearest boundary. A VIX of 21.9 is one tick from
   Risk-Off, so call the label fragile.

## Evidence caveat

These thresholds are design choices, not fitted or validated. The repo's
Trade Desk found that its earlier regime filter "could not be reproduced":
by 2026-11 risk-on was the *worst* regime for options-flow signals, and the
desk now derives regime blocks only from measured cells with clustered
confidence intervals. Treat the label as context, not as a forecast.
