# trading-skills (Claude Code plugin)

The smid-scanner's trading methods, packaged as Claude Code skills. Each skill
holds the exact thresholds from the production code and says which file it
mirrors. A bundled script computes every metric, so Claude reasons from
computed numbers, not from memory.

## Install

In Claude Code (2.1.275 or later):

```
/plugin install trading-skills --marketplace brownplaya239/smid-scanner
```

On older versions:

```
/plugin marketplace add brownplaya239/smid-scanner
/plugin install trading-skills@tickerdesk
```

The repository is private, so installing needs GitHub access to it.

The metrics script needs [uv](https://docs.astral.sh/uv/). It declares its own
dependencies (yfinance, pandas) inline, so `uv run` installs them on first use.

## Skills

| Skill | Use it for | Mirrors |
|---|---|---|
| `breakout-grade` | grading a live breakout A/B/C | `scanner.py` |
| `vcp-setup` | scoring a pre-breakout base; trigger, stop, target | `setup_builder.py` |
| `momentum-leaders` | QM monthly gainers, Stockbee weekly bursts, ADR% | `momentum_scanner.py` |
| `smart-money` | Form 4 insider cluster, A/D rating, volume footprint, 13D/13G | `insider_activity.py`, `volume_intelligence.py`, `institutional_data.py` |
| `market-regime` | risk-on / risk-off label, sector leadership | `macro_context.py` |
| `trade-plan` | entry, stop, size, partials, trail | Qullamaggie's published rules (not in the repo) |
| `edge-audit` | does any of this work? live forward-graded records | `docs_dev/AI_TRADE_DESK.md`, tickerdesk.io report JSONs |

## The metrics script

```bash
uv run plugins/trading-skills/scripts/trading_metrics.py CRDO RKLB --regime
```

It prints JSON with `breakout`, `setup`, `momentum`, `volume_intel` and
`earnings` blocks per ticker, plus an optional `regime` block. Data comes from
Yahoo Finance via yfinance: delayed, unofficial, and rate-limited on
datacenter IPs. It differs from production in three places:
- the 52-week high is the max daily high of 252 sessions, not Yahoo's `info`
  field (marked `DIFF` in the source);
- the regime checks "Stress" before "Risk-Off", because production's order
  makes Stress unreachable (marked `DIFF`);
- institutional ownership reads `heldPercentInstitutions`, the key yfinance
  actually returns. Production's `institutionPercentHeld` does not exist, so
  the setup builder never receives ownership data.

## Read before trading

The skills describe charts and rules; they are not a validated edge. As of
2026-11-30, the repo's own forward records showed negative 5-session
expectancy for the momentum lists and the swing grades, and no edge in
options flow vs matched controls. `edge-audit` pulls the live numbers.
