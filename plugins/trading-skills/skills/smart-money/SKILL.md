---
name: smart-money
description: Check institutional and insider footprints on a stock - SEC Form 4 open-market insider buying (cluster score), 13D/13G filings, O'Neill-style A/D rating, heavy-volume accumulation/distribution/absorption days, monthly flow trend and the "silent build" pattern. Use when the user asks whether insiders are buying, whether institutions are accumulating or distributing, or for the "smart money" read on a ticker.
---

# Smart-money footprint

This mirrors `insider_activity.py`, `volume_intelligence.py` and
`institutional_data.py` in brownplaya239/smid-scanner.

## A. Price/volume footprint (computed)

```bash
uv run "${CLAUDE_PLUGIN_ROOT}/scripts/trading_metrics.py" TICKER
```

Read `volume_intel`:

- **A/D rating (A-E)**: over the last 65 sessions, each up day (> +0.15%) or
  down day (< -0.15%) is weighted by recency (i/65) times volume relative to
  average (capped at 3x). The score is the up share of that weight. A >= 65%
  (strong accumulation), B >= 55%, C >= 45% (neutral), D >= 35%
  (distribution), E below that.
- **Significant bars (last 90 sessions)**: volume >= 2x the trailing 20-day
  average. Classed ACCUMULATION when the close is up more than 1.5%,
  DISTRIBUTION when down more than 1.5%, otherwise ABSORPTION (heavy volume,
  flat price). Several accumulation bars and no distribution bars is the
  constructive pattern; the reverse means avoid.
- **Monthly flow**: the same up-volume share in three ~22-session slices,
  oldest first. The direction matters more than the level: Distribution
  turning into Accumulation is a regime change.
- **Silent build**: average volume over the last 20 sessions is below 85% of
  the prior 20, and closes stayed inside a 4% band. That is supply being
  absorbed without lifting price. When it is present, say so explicitly.

These are proxies from price and volume. They infer institutions; they do
not observe them. Say that.

## B. Insider buying (SEC Form 4, filed data)

Use SEC EDGAR, which is free and authoritative:

1. Look up the CIK in `https://www.sec.gov/files/company_tickers.json`.
2. List recent filings at `https://data.sec.gov/submissions/CIK##########.json`
   (10-digit, zero-padded) and keep form "4" filings in the window.
3. In each Form 4 XML, count only non-derivative transactions with
   `transactionCode` **P** (open-market purchase). Option exercises (M),
   grants (A), tax withholding (F) and sales (S, including 10b5-1 plan sales)
   are not buying signals.

SEC requires a descriptive User-Agent with contact details. Ask the user what
to send. Do not invent an address or reuse one found in a repository. Stay
under 10 requests per second (the repo uses 7).

**Cluster score** (60-day window in the scanners; the ad-hoc lookup also
shows 90 days and 12 months):

```
score = 2 x unique insiders buying
      + 3 x buys by CEO / CFO / COO / President (officer title match)
      + 5 if total $ bought >= $1M, else + 2 if >= $250K
```

A score of 5 or more counts as a cluster. In both production prompts that,
together with a risk-on regime, raises a setup one grade. One $50K director
buy gets mentioned but does not upgrade.

State the window. "No insider buying in 60 days" is not "no insider buying".
If the last buy was earlier, give its date.

## C. 13D / 13G and holders

- A 13D (activist intent, 5%+ owner) is a stronger signal than a 13G (passive
  5%+ owner). Search EDGAR full-text or the filing index for SC 13D / SC 13G
  in the last 12 months.
- Institutional ownership %: yfinance's key is `heldPercentInstitutions`.
  The script exposes it as `inst_own_pct`. If it is missing, say the feed has
  no figure. Never report it as 0%.

## D. Interpretation discipline

- Insider buying is the strongest factor the production prompts use, but this
  repo has not measured it in isolation. "Strongest" is the design premise,
  not a measured result here.
- Options flow is not smart money by default. The repo's matched-control
  scorecard put overall flow alpha at about zero to negative (see
  `edge-audit`).
- Combine sections A-C into one verdict: Accumulating / Neutral /
  Distributing. Give the two facts that carry it and the one fact against it.
