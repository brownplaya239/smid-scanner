# /// script
# requires-python = ">=3.11"
# dependencies = ["yfinance>=0.2.50", "pandas>=2.2"]
# ///
"""trading_metrics.py: deterministic setup metrics for the trading-skills plugin.

Every number the skills reason about comes from here, never from the model's
memory. The formulas are ports of the smid-scanner production code:

  breakout block   scanner.py fetch_yfinance_data / pre_filter / add_rs_line_new_high
  setup block      setup_builder.py fetch_setup_data / score_setups
  momentum block   momentum_scanner.py _metrics_from_series
  volume block     volume_intelligence.py (A/D rating, significant bars,
                   monthly flow, silent build)
  regime           macro_context.py fetch_macro_context

Where this file differs from production it says so in a comment marked DIFF.

Usage:
  uv run trading_metrics.py NVDA CRDO            # per-ticker JSON
  uv run trading_metrics.py --regime             # market regime only
  uv run trading_metrics.py NVDA --regime        # both

Data comes from Yahoo Finance via yfinance (delayed, unofficial, rate-limited
on datacenter IPs). Treat a missing field as "unknown", never as zero.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import date, datetime
from zoneinfo import ZoneInfo

import pandas as pd
import yfinance as yf

ET = ZoneInfo("America/New_York")
HISTORY_PERIOD = "2y"  # >= 252 sessions so 52W highs, the 200MA and the RS line are real


# ── helpers ──────────────────────────────────────────────────────────────────


def _r(v, nd=2):
    """Round floats; pass None/NaN through as None."""
    if v is None:
        return None
    try:
        f = float(v)
    except Exception:  # one type: ruff (py3.14 target) would emit PEP 758 syntax
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, nd)


def trading_day_fraction(now: datetime | None = None) -> float:
    """Fraction of the 9:30-16:00 ET session elapsed, floored at 0.15.

    1.0 outside the session or on weekends (the last bar is complete).
    Port of scanner._trading_day_fraction. Exchange holidays are not modeled:
    on a holiday the last bar is the prior session's and is complete anyway,
    but the projection would wrongly scale it, so check the bar date.
    """
    now = now or datetime.now(ET)
    if now.weekday() >= 5:
        return 1.0
    open_t = now.replace(hour=9, minute=30, second=0, microsecond=0)
    close_t = now.replace(hour=16, minute=0, second=0, microsecond=0)
    if now <= open_t or now >= close_t:
        return 1.0
    return max(0.15, (now - open_t).total_seconds() / (close_t - open_t).total_seconds())


def history(ticker: str) -> pd.DataFrame | None:
    try:
        df = yf.Ticker(ticker).history(period=HISTORY_PERIOD, interval="1d", auto_adjust=True)
    except Exception:
        return None
    if df is None or df.empty:
        return None
    df = df[["Open", "High", "Low", "Close", "Volume"]].dropna(subset=["Close"])
    return df


def _info(ticker: str) -> dict:
    try:
        return yf.Ticker(ticker).info or {}
    except Exception:
        return {}


def _next_earnings(ticker: str) -> tuple[str, int | None, bool]:
    """(ISO date, days until, is_estimate) from yfinance's calendar, or ("", None, False)."""
    try:
        cal = yf.Ticker(ticker).calendar
    except Exception:
        return "", None, False
    if not isinstance(cal, dict):
        return "", None, False
    dates = cal.get("Earnings Date") or []
    if not dates:
        return "", None, False
    ed = dates[0]
    if isinstance(ed, datetime):
        ed = ed.date()
    if not isinstance(ed, date):
        return "", None, False
    estimated = len(dates) > 1 and dates[-1] != dates[0]
    return ed.isoformat(), (ed - datetime.now(ET).date()).days, estimated


# ── volume intelligence (port of volume_intelligence.py) ────────────────────


def ad_rating(h: pd.DataFrame) -> dict:
    """O'Neill-style A-E: time- and volume-weighted share of up-day volume, last 65 sessions."""
    if len(h) < 65:
        return {"grade": None, "score": None, "label": "insufficient history"}
    d = h.tail(65)
    avg_vol = float(d["Volume"].mean())
    if avg_vol <= 0:
        return {"grade": None, "score": None, "label": "no volume data"}
    up_w = down_w = 0.0
    closes, vols = d["Close"].tolist(), d["Volume"].tolist()
    for i in range(1, len(d)):
        w = (i / len(d)) * min(vols[i] / avg_vol, 3.0)
        chg = (closes[i] / closes[i - 1] - 1) * 100 if closes[i - 1] else 0
        if chg > 0.15:
            up_w += w
        elif chg < -0.15:
            down_w += w
    ratio = up_w / (up_w + down_w) if (up_w + down_w) > 0 else 0.5
    for cut, g, lab in (
        (0.65, "A", "Strong Accumulation"),
        (0.55, "B", "Accumulation"),
        (0.45, "C", "Neutral / Mixed"),
        (0.35, "D", "Distribution"),
    ):
        if ratio >= cut:
            return {"grade": g, "score": _r(ratio * 100, 1), "label": lab}
    return {"grade": "E", "score": _r(ratio * 100, 1), "label": "Heavy Distribution"}


def significant_bars(h: pd.DataFrame, lookback: int = 90, threshold: float = 2.0) -> list[dict]:
    """Days with volume >= 2x their trailing 20d average, classified by the close-to-close move."""
    if len(h) < 30:
        return []
    d = h.tail(lookback)
    avg = d["Volume"].rolling(20).mean()
    out = []
    for i in range(20, len(d)):
        a = avg.iloc[i]
        if pd.isna(a) or a <= 0:
            continue
        rel = float(d["Volume"].iloc[i]) / float(a)
        if rel < threshold:
            continue
        prev, cur = float(d["Close"].iloc[i - 1]), float(d["Close"].iloc[i])
        chg = (cur / prev - 1) * 100 if prev else 0
        cls = "ACCUMULATION" if chg > 1.5 else "DISTRIBUTION" if chg < -1.5 else "ABSORPTION"
        out.append(
            {
                "date": d.index[i].strftime("%Y-%m-%d"),
                "rel_vol": _r(rel, 1),
                "change_pct": _r(chg),
                "class": cls,
            }
        )
    out.sort(key=lambda b: b["date"], reverse=True)
    return out


def monthly_flow(h: pd.DataFrame) -> list[dict]:
    """Up-volume share in three ~22-session slices, oldest first."""
    if len(h) < 65:
        return []
    d = h.tail(66)
    overall = float(d["Volume"].mean())
    if overall <= 0:
        return []
    out = []
    for (s, e), label in zip(
        ((0, 22), (22, 44), (44, 66)), ("3 months ago", "2 months ago", "last month")
    ):
        c = d.iloc[s:e]
        if len(c) < 5:
            continue
        up = down = 0.0
        cl, vo = c["Close"].tolist(), c["Volume"].tolist()
        for j in range(1, len(c)):
            if cl[j] > cl[j - 1] * 1.0015:
                up += vo[j]
            elif cl[j] < cl[j - 1] * 0.9985:
                down += vo[j]
        ratio = up / (up + down) if (up + down) > 0 else 0.5
        trend = (
            "Strong Accumulation"
            if ratio >= 0.65
            else "Accumulation"
            if ratio >= 0.55
            else "Mixed"
            if ratio >= 0.45
            else "Distribution"
            if ratio >= 0.35
            else "Heavy Distribution"
        )
        out.append(
            {
                "period": label,
                "up_vol_pct": _r(ratio * 100, 1),
                "trend": trend,
                "price_chg_pct": _r((cl[-1] / cl[0] - 1) * 100),
            }
        )
    return out


def silent_build(h: pd.DataFrame, lookback: int = 20) -> dict:
    """Last 20 sessions: avg volume < 85% of the prior 20 AND closes inside a 4% band."""
    if len(h) < lookback + 20:
        return {"detected": None, "note": "insufficient history"}
    d = h.tail(lookback + 20)
    recent, prior = d.tail(lookback), d.iloc[:20]
    pv = float(prior["Volume"].mean())
    if pv <= 0:
        return {"detected": None, "note": "no prior volume"}
    vr = float(recent["Volume"].mean()) / pv
    hi, lo = float(recent["Close"].max()), float(recent["Close"].min())
    band = (hi / lo - 1) * 100 if lo > 0 else 999.0
    return {
        "detected": bool(vr < 0.85 and band < 4.0),
        "vol_dryup_pct": _r((1 - vr) * 100, 1),
        "close_band_pct": _r(band),
    }


# ── per-ticker metrics ──────────────────────────────────────────────────────


def ticker_metrics(ticker: str, spy: pd.DataFrame, with_info: bool = True) -> dict:
    ticker = ticker.upper().strip()
    h = history(ticker)
    if h is None or len(h) < 25:
        return {"ticker": ticker, "error": "no price history (invalid ticker or data feed down)"}

    close, high, low, vol = h["Close"], h["High"], h["Low"], h["Volume"]
    n = len(h)
    price = float(close.iloc[-1])
    last_bar = h.index[-1].date()
    today_et = datetime.now(ET).date()
    frac = trading_day_fraction() if last_bar == today_et else 1.0

    # ── breakout block (scanner.py) ──
    avg_vol20 = float(vol.iloc[-21:-1].mean())
    vol_ratio = (float(vol.iloc[-1]) / frac) / avg_vol20 if avg_vol20 > 0 else None
    change_pct = (price / float(close.iloc[-2]) - 1) * 100
    ma10 = float(close.iloc[-10:].mean())
    ma20 = float(close.iloc[-20:].mean())
    ma50 = float(close.iloc[-50:].mean()) if n >= 50 else None
    ma200 = float(close.iloc[-200:].mean()) if n >= 200 else None
    # DIFF: production reads Yahoo's info["fiftyTwoWeekHigh"]; this uses the max
    # daily high of the last 252 sessions (same quantity, no extra API call).
    high_52w = float(high.iloc[-252:].max())
    prox_52w = price / high_52w * 100 if high_52w > 0 else None

    spy_close = spy["Close"]
    spy_12w = (float(spy_close.iloc[-1]) / float(spy_close.iloc[-63]) - 1) * 100
    base_idx = -63 if n >= 63 else 0
    rs_vs_spy = (price / float(close.iloc[base_idx]) - 1) * 100 - spy_12w

    # "ATR" in production is the mean daily High-Low range (not Wilder true range).
    rng20 = float((high.iloc[-20:] - low.iloc[-20:]).mean())
    base_tight_10 = (
        (float(close.iloc[-10:].max()) - float(close.iloc[-10:].min())) / rng20
        if rng20 > 0
        else None
    )

    spy_aligned = spy_close.copy()
    spy_aligned.index = (
        spy_aligned.index.tz_localize(None) if spy_aligned.index.tz else spy_aligned.index
    )
    c_naive = close.copy()
    c_naive.index = c_naive.index.tz_localize(None) if c_naive.index.tz else c_naive.index
    rs_line = (c_naive / spy_aligned.reindex(c_naive.index, method="ffill")).dropna()
    rs_line_new_high = None
    if len(rs_line) >= 20:
        rs_hi = float(rs_line.rolling(min(252, len(rs_line))).max().iloc[-1])
        rs_line_new_high = bool(float(rs_line.iloc[-1]) >= rs_hi * 0.98)

    info = _info(ticker) if with_info else {}
    mkt_cap = info.get("marketCap") or 0
    float_sh = info.get("floatShares") or 0
    mkt_cap_b = mkt_cap / 1e9 if mkt_cap else None
    float_m = float_sh / 1e6 if float_sh else None

    fails = []
    if mkt_cap_b is None or not (0 < mkt_cap_b < 10):
        fails.append(
            f"market cap {'unknown' if mkt_cap_b is None else f'${mkt_cap_b:.1f}B'} (need < $10B)"
        )
    if float_m is None or not (0 < float_m < 150):
        fails.append(f"float {'unknown' if float_m is None else f'{float_m:.0f}M'} (need < 150M)")
    if price <= ma20:
        fails.append("below 20-day MA")
    if vol_ratio is None or vol_ratio < 1.5:
        fails.append(f"volume {_r(vol_ratio)}x avg (need >= 1.5x)")
    if change_pct < 0:
        fails.append(f"red on the day ({change_pct:.2f}%)")

    a_checks = {
        "vol_ratio > 2.0": bool(vol_ratio and vol_ratio > 2.0),
        "prox_52w > 85": bool(prox_52w and prox_52w > 85),
        "rs_line_new_high": bool(rs_line_new_high),
        "rs_vs_spy > +10": rs_vs_spy > 10,
        "base_tight_10d < 2.0": bool(base_tight_10 is not None and base_tight_10 < 2.0),
    }

    # ── setup block (setup_builder.py) ──
    v5 = float(vol.iloc[-5:].mean())
    v10 = float(vol.iloc[-10:-5].mean())
    v20 = float(vol.iloc[-20:-10].mean())
    dry_strict, dry_soft = v5 < v10 < v20, v5 < v20
    range20 = float(close.iloc[-20:].max()) - float(close.iloc[-20:].min())
    base_tight_20 = range20 / rng20 if rng20 > 0 else None
    base_high = float(close.iloc[-20:].max())
    days_in_base = int((close.iloc[-20:] >= base_high * 0.90).sum())
    pivot = float(high.iloc[-20:].max())
    pct_to_pivot = (pivot / price - 1) * 100

    e_iso, e_days, e_est = _next_earnings(ticker) if with_info else ("", None, False)

    setup_fails = []
    if ma50 is None or price < ma50:
        setup_fails.append("below 50-day MA (not Stage 2)")
    if mkt_cap_b is None or not (0 < mkt_cap_b <= 8):
        setup_fails.append("market cap unknown or > $8B")
    if float_m is None or not (0 < float_m <= 150):
        setup_fails.append("float unknown or > 150M")
    if prox_52w is None or prox_52w < 80:
        setup_fails.append(f"only {_r(prox_52w, 1)}% of 52W high (need >= 80)")
    if not dry_soft:
        setup_fails.append("no volume dry-up (last-5d avg not below days 11-20 avg)")
    if pct_to_pivot > 8:
        setup_fails.append(f"{pct_to_pivot:.1f}% below pivot (need <= 8%)")

    score = 30 if dry_strict else 15 if dry_soft else 0
    bt = base_tight_20 if base_tight_20 is not None else 99
    score += 25 if bt < 1.5 else 15 if bt < 2.0 else 5 if bt < 2.5 else 0
    p = prox_52w or 0
    score += 20 if p >= 97 else 15 if p >= 92 else 8 if p >= 85 else 0
    score += 15 if rs_vs_spy >= 20 else 10 if rs_vs_spy >= 10 else 5 if rs_vs_spy >= 0 else 0
    score += 15 if rs_line_new_high else 0
    score += 10 if pct_to_pivot <= 1 else 7 if pct_to_pivot <= 3 else 3 if pct_to_pivot <= 5 else 0
    score += 10 if (e_days is not None and 1 <= e_days <= 5) else 0
    score += 5 if (ma200 and price > ma200) else 0

    # ── momentum block (momentum_scanner.py) ──
    pairs = [(hh, ll) for hh, ll in zip(high.iloc[-20:], low.iloc[-20:]) if ll and ll > 0]
    adr_pct = (sum(hh / ll for hh, ll in pairs) / len(pairs) - 1) * 100 if pairs else None
    dollar_vol = float((close.iloc[-20:] * vol.iloc[-20:]).mean())
    chg_1mo = (price / float(close.iloc[-22]) - 1) * 100 if n >= 22 else None
    chg_1wk = (price / float(close.iloc[-6]) - 1) * 100 if n >= 6 else None

    sig = significant_bars(h)
    counts = {
        k: sum(1 for b in sig if b["class"] == k)
        for k in ("ACCUMULATION", "DISTRIBUTION", "ABSORPTION")
    }

    return {
        "ticker": ticker,
        "as_of_bar": last_bar.isoformat(),
        "intraday_volume_projection": None if frac == 1.0 else _r(frac, 3),
        "company": info.get("shortName"),
        "sector": info.get("sector"),
        "industry": info.get("industry"),
        "price": _r(price),
        "change_pct": _r(change_pct),
        "mkt_cap_b": _r(mkt_cap_b),
        "float_m": _r(float_m, 1),
        "short_pct_float": _r((info.get("shortPercentOfFloat") or 0) * 100, 1) or None,
        "short_ratio_days": _r(info.get("shortRatio"), 1),
        "inst_own_pct": _r((info.get("heldPercentInstitutions") or 0) * 100, 1) or None,
        "earnings": {"next_date": e_iso or None, "days_until": e_days, "estimated": e_est},
        "breakout": {
            "vol_ratio": _r(vol_ratio),
            "above_20ma": price > ma20,
            "above_50ma": None if ma50 is None else price > ma50,
            "above_200ma": None if ma200 is None else price > ma200,
            "ma10": _r(ma10),
            "ma20": _r(ma20),
            "ma50": _r(ma50),
            "ma200": _r(ma200),
            "high_52w": _r(high_52w),
            "prox_52w": _r(prox_52w, 1),
            "rs_vs_spy_12w": _r(rs_vs_spy, 1),
            "rs_line_new_high": rs_line_new_high,
            "base_tight_10d": _r(base_tight_10),
            "day_low": _r(float(low.iloc[-1])),
            "prefilter_pass": not fails,
            "prefilter_fails": fails,
            "a_grade_technical_checks": a_checks,
            "a_grade_technical_count": sum(a_checks.values()),
        },
        "setup": {
            "pivot": _r(pivot),
            "pct_to_pivot": _r(pct_to_pivot, 1),
            "base_tight_20d": _r(base_tight_20),
            "days_in_base": days_in_base,
            "base_low_20d": _r(float(low.iloc[-20:].min())),
            "vol_wk_avgs_k": {
                "days_1_5": _r(v5 / 1e3, 1),
                "days_6_10": _r(v10 / 1e3, 1),
                "days_11_20": _r(v20 / 1e3, 1),
            },
            "vol_dryup_strict": dry_strict,
            "vol_dryup_soft": dry_soft,
            "vol_contraction_pct": _r((1 - v5 / v20) * 100, 1) if v20 > 0 else None,
            "filter_pass": not setup_fails,
            "filter_fails": setup_fails,
            "setup_score": score,
            "setup_score_max": 145,
        },
        "momentum": {
            "adr_pct": _r(adr_pct),
            "dollar_vol_20d_m": _r(dollar_vol / 1e6, 1),
            "chg_1mo_pct": _r(chg_1mo),
            "chg_1wk_pct": _r(chg_1wk),
            "qm_liquidity_and_adr_pass": bool(adr_pct and adr_pct >= 5 and dollar_vol >= 100e6),
            "stockbee_15pct_week": bool(chg_1wk and chg_1wk >= 15 and dollar_vol >= 100e6),
            "stockbee_20pct_week": bool(chg_1wk and chg_1wk >= 20 and dollar_vol >= 100e6),
        },
        "volume_intel": {
            "ad_rating": ad_rating(h),
            "monthly_flow": monthly_flow(h),
            "significant_bars_90d_counts": counts,
            "significant_bars_recent": sig[:8],
            "silent_build": silent_build(h),
        },
    }


# ── market regime (port of macro_context.py) ────────────────────────────────


SECTOR_ETFS = {
    "Technology": "XLK",
    "Healthcare": "XLV",
    "Financials": "XLF",
    "Energy": "XLE",
    "Industrials": "XLI",
    "Materials": "XLB",
    "Communications": "XLC",
    "Consumer Disc": "XLY",
    "Consumer Staples": "XLP",
    "Utilities": "XLU",
    "Real Estate": "XLRE",
}


def market_regime(spy: pd.DataFrame) -> dict:
    out: dict = {}
    iwm, vix = history("IWM"), history("^VIX")
    s = spy["Close"]
    spy_20d = (float(s.iloc[-1]) / float(s.iloc[-20]) - 1) * 100
    out["spy_20d_pct"] = _r(spy_20d)
    iwm_lead = 0.0
    if iwm is not None and len(iwm) >= 20:
        i = iwm["Close"]
        out["iwm_20d_pct"] = _r((float(i.iloc[-1]) / float(i.iloc[-20]) - 1) * 100)
        iwm_lead = (
            (float(i.iloc[-1]) / float(s.iloc[-1])) / (float(i.iloc[-20]) / float(s.iloc[-20])) - 1
        ) * 100
        out["iwm_vs_spy_20d_pct"] = _r(iwm_lead)
    vix_now = float(vix["Close"].iloc[-1]) if vix is not None and len(vix) else 0.0
    out["vix"] = _r(vix_now)
    if vix is not None and len(vix) >= 20:
        out["vix_vs_20d_avg"] = _r(vix_now - float(vix["Close"].iloc[-20:].mean()))

    perf = []
    for name, etf in SECTOR_ETFS.items():
        e = history(etf)
        if e is not None and len(e) >= 20:
            perf.append(
                (
                    name,
                    (float(e["Close"].iloc[-1]) / float(e["Close"].iloc[-20]) - 1) * 100 - spy_20d,
                )
            )
    perf.sort(key=lambda x: x[1], reverse=True)
    out["sectors_vs_spy_20d"] = [{"sector": n_, "rel_pct": _r(r_, 1)} for n_, r_ in perf]

    # DIFF: production tests "VIX > 22 or SPY20 < -3" before the stress branch,
    # so its "Risk-Off (Stress)" label is unreachable. Stress is tested first here.
    if vix_now <= 0:
        regime = "Unknown"
    elif vix_now < 16 and spy_20d > 1 and iwm_lead > 0:
        regime = "Risk-On (Broad)"
    elif vix_now < 18 and spy_20d > 0:
        regime = (
            "Risk-On (Small-Cap Leadership)" if iwm_lead > 0 else "Risk-On (Large-Cap Leadership)"
        )
    elif vix_now > 25 or spy_20d < -6:
        regime = "Risk-Off (Stress)"
    elif vix_now > 22 or spy_20d < -3:
        regime = "Risk-Off"
    else:
        regime = "Mixed / Transitional"
    out["regime"] = regime
    out["as_of_bar"] = s.index[-1].date().isoformat()
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("tickers", nargs="*", help="symbols, e.g. NVDA CRDO")
    ap.add_argument("--regime", action="store_true", help="include the market regime block")
    ap.add_argument(
        "--no-info",
        action="store_true",
        help="skip Yahoo info/calendar calls (faster, no cap/float/earnings)",
    )
    args = ap.parse_args(argv)
    if not args.tickers and not args.regime:
        ap.print_help()
        return 2

    spy = history("SPY")
    if spy is None or len(spy) < 63:
        print(
            json.dumps({"error": "could not load SPY history; Yahoo may be rate-limiting this IP"})
        )
        return 1

    result: dict = {
        "generated_et": datetime.now(ET).strftime("%Y-%m-%d %H:%M ET"),
        "source": "yfinance",
    }
    if args.regime:
        result["regime"] = market_regime(spy)
    if args.tickers:
        result["tickers"] = [
            ticker_metrics(t, spy, with_info=not args.no_info) for t in args.tickers
        ]
    json.dump(result, sys.stdout, indent=1, default=str)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
