"""AIF live feed: a read-only, API-key protected export of every Niveshaay
portfolio for the AIF team (holdings, buy prices, realised trades, returns).

Everything is computed on request from the same live data the dashboard uses
(portfolios, buy-price events, gains statement, smallcase index history, live
prices), cached for 5 minutes, so the feed is always current -- no exports to
re-send.

Endpoints (mounted under /wp in production):
  GET /api/aif/v1                      -- index: endpoints, dates, field notes
  GET /api/aif/v1/portfolios           -- summary + trailing returns per portfolio
  GET /api/aif/v1/holdings             -- every stock held today
  GET /api/aif/v1/realised             -- every sale with its realised return (FIFO)
  GET /api/aif/v1/monthly-returns      -- monthly + calendar-year returns
  GET /api/aif/v1/index-history        -- daily index values (portfolio + benchmark)
  GET /api/aif/v1/ipo-recommendations  -- IPO recommendation list
  GET /api/aif/v1/workbook.xlsx        -- all of the above as one Excel workbook
List endpoints take ?format=csv and (where it makes sense) ?portfolio=<key>.

Auth: header `X-API-Key: <key>` or query `?key=<key>`, compared against the
AIF_FEED_KEY environment variable. If that variable is not set the feed is
off (503) -- nothing is exposed by default.
"""
import asyncio
import csv
import hmac
import io
import os
import re
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from persistence import (
    BASKET_DISPLAY_NAMES, _load_portfolios, _load_buy_price_data, _load_historical_index,
)
from buy_price_gains import _parse_buy_events, _date_to_ts, _compute_all_gains
from common import pg_store as _pg

router = APIRouter()

FEED_VERSION = "1.0"
_PREFERRED_ORDER = ["Mid_Small_Cap", "Green_Energy", "Trends_Triology", "Make_in_India",
                    "Consumer_Trends", "IPO_Basket", "Techstack"]
_EXCLUDE = {"IPO_Recommendations"}          # a tracked list, not a weighted portfolio
_SHORT = {"Mid_Small_Cap": "MidSmall", "Green_Energy": "Green", "Trends_Triology": "Trilogy",
          "Make_in_India": "Make", "Consumer_Trends": "Consumer", "IPO_Basket": "IPO",
          "Techstack": "Techstack"}
_CACHE_TTL = 300

# Portfolio names as smallcase publishes them. The dashboard's own label for
# Trends_Triology is misspelt; the key stays as-is so consumers don't break.
_LABELS = {**BASKET_DISPLAY_NAMES, "Trends_Triology": "Trends Trilogy"}


async def _nse_names() -> dict:
    """NSE code -> company name: NSE's equity list, else the app's nse_stocks table."""
    try:
        from price_engine import _fetch_nse_symbols
        syms = await _fetch_nse_symbols()
        if syms:
            return {s["symbol"]: s["name"] for s in syms}
    except Exception as e:
        print(f"[aif_feed] NSE symbol list unavailable: {e}")
    try:
        import database

        def _from_db():
            with database.SessionLocal() as s:
                return {c: n for c, n in s.query(database.NseStock.code, database.NseStock.name) if c and n}
        return await asyncio.to_thread(_from_db)
    except Exception as e:
        print(f"[aif_feed] nse_stocks table unavailable: {e}")
    return {}


def _portfolio_keys() -> list:
    keys = [k for k in _PREFERRED_ORDER if k in BASKET_DISPLAY_NAMES]
    keys += [k for k in BASKET_DISPLAY_NAMES if k not in keys and k not in _EXCLUDE]
    return keys


# ── auth ─────────────────────────────────────────────────────────────────────
def _check_key(request: Request) -> None:
    expected = (os.environ.get("AIF_FEED_KEY") or "").strip()
    if not expected:
        raise HTTPException(503, "The AIF feed is not switched on for this server (AIF_FEED_KEY is not set).")
    got = (request.headers.get("x-api-key") or request.query_params.get("key") or "").strip()
    if not got or not hmac.compare_digest(got.encode(), expected.encode()):
        raise HTTPException(401, "Missing or invalid API key. Send it as the X-API-Key header or ?key=.")


# ── industry classification cache (Screener.in, persisted) ───────────────────
_IND_KEY = "stock_industry_cache"
_IND_FILE = Path(__file__).parent / "stock_industry_cache.json"
_ind_mem: dict | None = None
_ind_task: asyncio.Task | None = None


def _industries() -> dict:
    global _ind_mem
    if _ind_mem is None:
        _ind_mem = _pg.load_json(_IND_KEY, _IND_FILE, {}) or {}
    return _ind_mem


def _parse_screener_meta(html_text: str) -> dict | None:
    import html as _html
    bi = re.search(r'title="Broad Industry">([^<]*)<', html_text)
    ind = re.search(r'title="Industry">([^<]*)<', html_text)
    nm = re.search(r"<title>\s*(.+?) share price", html_text)
    if not (bi or ind or nm):
        return None
    return {"broad": _html.unescape(bi.group(1)) if bi else None,
            "industry": _html.unescape(ind.group(1)) if ind else None,
            "name": _html.unescape(nm.group(1)) if nm else None}


async def _fill_industries(codes: list) -> None:
    """Fetch classification for codes not cached yet (slowly, to stay polite)."""
    from price_engine import _get_via_proxies
    cache = _industries()
    changed = False
    for code in codes:
        meta = None
        for url in (f"https://www.screener.in/company/{code}/consolidated/",
                    f"https://www.screener.in/company/{code}/"):
            try:
                html_text = await _get_via_proxies(url, timeout=13.0)
            except Exception:
                html_text = None
            if html_text:
                meta = _parse_screener_meta(html_text)
                if meta and (meta.get("broad") or meta.get("industry")):
                    break
        if meta:
            cache[code] = meta
            changed = True
        await asyncio.sleep(1.0)
    if changed:
        _pg.save_json(_IND_KEY, _IND_FILE, cache)


def _ensure_industries(codes) -> None:
    global _ind_task
    cache = _industries()
    missing = sorted({c for c in codes if c and " " not in c and not c.startswith("LIQUID") and c not in cache})
    if missing and (_ind_task is None or _ind_task.done()):
        _ind_task = asyncio.create_task(_fill_industries(missing))


def _industry_of(code: str) -> dict:
    if code.startswith("LIQUID"):
        return {"broad": "Liquid ETF (cash)", "industry": "Liquid ETF (cash)"}
    return _industries().get(code) or {}


# ── helpers ──────────────────────────────────────────────────────────────────
def _d(s: str) -> date:
    return datetime.strptime(s.strip(), "%d %b %Y").date()


def _iso(x) -> str | None:
    return x.isoformat() if isinstance(x, date) else x


def _r(x, n=2):
    return None if x is None else round(float(x), n)


def _months_back(d: date, months: int) -> date:
    y, m = d.year, d.month - months
    while m <= 0:
        m += 12
        y -= 1
    import calendar
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def _value_on_or_before(series: list, d: date, idx: int):
    """series = [(date, value, bench)] ascending; last point dated <= d."""
    lo, hi, ans = 0, len(series) - 1, None
    while lo <= hi:
        mid = (lo + hi) // 2
        if series[mid][0] <= d:
            ans, lo = mid, mid + 1
        else:
            hi = mid - 1
    return None if ans is None else series[ans][idx]


def _ca_events_by_code(ca_records: list) -> dict:
    from corporate_actions import _factor
    out, seen = {}, set()
    for r in ca_records:
        if r.get("status") != "approved" or r.get("type") not in ("split", "bonus"):
            continue
        k = (r["nseCode"], r["exDate"])
        if k in seen:
            continue
        seen.add(k)
        try:
            out.setdefault(r["nseCode"], []).append((_d(r["exDate"]), _factor(r), r["type"]))
        except Exception:
            pass
    return out


# ── snapshot (all data, cached) ──────────────────────────────────────────────
_snap: dict | None = None
_snap_ts = 0.0
_snap_lock = asyncio.Lock()


async def _snapshot() -> dict:
    global _snap, _snap_ts
    async with _snap_lock:
        if _snap is not None and time.time() - _snap_ts < _CACHE_TTL:
            return _snap
        _snap = await _build_snapshot()
        _snap_ts = time.time()
        return _snap


async def _build_snapshot() -> dict:
    from price_engine import fetch_live_batch, fetch_performance_batch
    from corporate_actions import _load_ca
    from rebalance import get_rebalance_summary

    portfolios, bp_all, ih, gains = await asyncio.gather(
        asyncio.to_thread(_load_portfolios), asyncio.to_thread(_load_buy_price_data),
        asyncio.to_thread(_load_historical_index), asyncio.to_thread(_compute_all_gains))
    ca_records = _load_ca()
    ca_ev = _ca_events_by_code(ca_records)
    live = await fetch_live_batch()
    keys = _portfolio_keys()
    try:
        import smallcase_login
        sc_map = smallcase_login.BASKET_SMALLCASE_MAP
    except Exception:
        sc_map = {}

    held_codes = sorted({s["nseCode"] for k in keys for s in portfolios.get(k, []) if " " not in s["nseCode"]})
    try:
        perf = await fetch_performance_batch(held_codes)
    except Exception:
        perf = {}
    ipo_codes = [s["nseCode"] for s in portfolios.get("IPO_Recommendations", [])]
    _ensure_industries(held_codes + ipo_codes)

    # one canonical name per code (most common across baskets)
    names: dict = {}
    for k in BASKET_DISPLAY_NAMES:
        for code, det in (bp_all.get(k) or {}).items():
            sn = (det.get("securityName") or "").strip()
            if sn and sn.upper() != code.upper():      # some records store the code as the name
                names.setdefault(code, Counter())[sn] += 1
    canon = {c: sorted(cnt.items(), key=lambda x: (-x[1], len(x[0])))[0][0] for c, cnt in names.items()}
    # Some codes have no securityName in the buy-price ledger; fall back to the
    # portfolio entry, then the NSE equity list, so the feed never repeats the
    # code as the company name.
    for k in BASKET_DISPLAY_NAMES:
        for s in portfolios.get(k) or []:
            sn = (s.get("securityName") or "").strip()
            if sn and sn.upper() != str(s.get("nseCode", "")).upper() and s.get("nseCode") not in canon:
                canon[s["nseCode"]] = sn
    nse_names = await _nse_names()

    def name_of(code):
        return canon.get(code) or nse_names.get(code) or (_industry_of(code) or {}).get("name") or code

    today = datetime.now(timezone(timedelta(hours=5, minutes=30))).date()
    holdings_by_code = {k: {s["nseCode"] for s in portfolios.get(k, [])} for k in keys}

    # ---------------- holdings ----------------
    holdings = []
    for k in keys:
        bp = bp_all.get(k) or {}
        for s in sorted(portfolios.get(k, []), key=lambda s: (-(s.get("allocation") or 0), s["nseCode"])):
            code = s["nseCode"]
            det = bp.get(code) or {}
            buys = _parse_buy_events(det.get("buyEvents") or "")
            bdates = sorted((_d(x[0]) for x in buys))
            lv = live.get(code) or {}
            pf = perf.get(code) or {}
            ind = _industry_of(code)
            bp_price = s.get("buyPrice")
            cmp_ = lv.get("cmp")
            unreal = (cmp_ / bp_price - 1) * 100 if (cmp_ and bp_price) else None
            w = (s.get("allocation") or 0) * 100
            notes = []
            if " " in code:
                notes.append("Stored under the company name instead of an NSE code on the dashboard; "
                             "buy price/CMP unavailable until corrected.")
            cas = [e for e in ca_ev.get(code, []) if bdates and bdates[0] < e[0]]
            if cas:
                notes.append("Buy price adjusted for " + "; ".join(
                    f"{t} (ex-date {e:%d %b %Y})" for e, f, t in cas) + ".")
            holdings.append({
                "portfolioKey": k, "portfolio": _LABELS[k],
                "nseCode": code, "stockName": name_of(code),
                "broadIndustry": ind.get("broad"), "industry": ind.get("industry"),
                "weightPct": _r(w, 4), "avgBuyPrice": _r(bp_price, 2),
                "firstBuyDate": _iso(bdates[0]) if bdates else None,
                "lastBuyDate": _iso(bdates[-1]) if bdates else None,
                "numberOfBuys": len(bdates), "cmp": _r(cmp_, 2),
                "unrealisedReturnPct": _r(unreal, 2),
                "contributionPct": _r(w * unreal / 100, 4) if unreal is not None else None,
                "holdingDays": (today - bdates[0]).days if bdates else None,
                "marketCapCr": lv.get("marketCapCr"), "pe": lv.get("peRatio"),
                "stockReturn1MPct": _r((pf.get("1M") or 0) * 100, 2) if pf.get("1M") is not None else None,
                "stockReturn3MPct": _r((pf.get("3M") or 0) * 100, 2) if pf.get("3M") is not None else None,
                "stockReturn6MPct": _r((pf.get("6M") or 0) * 100, 2) if pf.get("6M") is not None else None,
                "stockReturn1YPct": _r((pf.get("1Y") or 0) * 100, 2) if pf.get("1Y") is not None else None,
                "alsoHeldIn": ", ".join(_SHORT.get(o, o) for o in keys if o != k and code in holdings_by_code[o]),
                "note": " ".join(notes),
            })

    # ---------------- realised (every sale) ----------------
    realised = []
    for k in keys:
        for code, st in (gains.get(k) or {}).items():
            for series in ("prevSeriesGains", "currentSeriesGains"):
                for e in st.get(series) or []:
                    lots = e.get("lots") or []
                    sd = _d(e["sellDate"])
                    sp = e.get("sellPrice")
                    # CMP comparison: put the sale price on today's share basis
                    later = [f for ex, f, _t in ca_ev.get(code, []) if sd < ex <= today]
                    sp_today = sp
                    for f in later:
                        sp_today = sp_today / f if sp_today else sp_today
                    cmp_ = (live.get(code) or {}).get("cmp")
                    lot_dates = [_d(l["buyDate"]) for l in lots]
                    missing = (sp is None) or any(l.get("buyPrice") is None for l in lots)
                    notes = []
                    if missing:
                        notes.append("Some trade prices are not available on the dashboard, so the realised return is blank or partial.")
                    if any("buyPriceAsTraded" in l for l in lots):
                        notes.append("Bought before a split/bonus and sold after it: buy price adjusted to the post-split basis.")
                    if " " in code:
                        notes.append("Stored under the company name instead of an NSE code.")
                    realised.append({
                        "portfolioKey": k, "portfolio": _LABELS[k],
                        "nseCode": code, "stockName": name_of(code) if " " not in code else (st.get("securityName") or code),
                        "sellDate": _iso(sd), "sellType": e.get("sellType"),
                        "weightSoldPct": _r(e.get("sellWeight"), 4), "sellPrice": _r(sp, 2),
                        "avgBuyPrice": _r(e.get("weightedAvgBuyPrice"), 2),
                        "realisedReturnPct": _r(e.get("weightedGainPct"), 2),
                        "firstBuyDate": _iso(min(lot_dates)) if lot_dates else None,
                        "lastBuyDate": _iso(max(lot_dates)) if lot_dates else None,
                        "holdingDays": (sd - min(lot_dates)).days if lot_dates else None,
                        "lots": "; ".join(
                            f"{l['buyDate']}: {l['weight']:g}% @ "
                            + (f"{l['buyPrice']:,.2f}" if l.get("buyPrice") is not None else "n/a")
                            for l in lots),
                        "cmp": _r(cmp_, 2),
                        "moveSinceSalePct": _r((cmp_ / sp_today - 1) * 100, 2) if (cmp_ and sp_today) else None,
                        "stillHeld": code in holdings_by_code[k],
                        "note": " ".join(notes),
                    })
    realised.sort(key=lambda r: (keys.index(r["portfolioKey"]), r["sellDate"], r["nseCode"]))

    # ---------------- index series ----------------
    series = {}
    for k in keys:
        pts = []
        for x in (ih.get(k) or {}).get("data") or []:
            try:
                pts.append((datetime.strptime(x["date"], "%Y-%m-%d").date(), x.get("value"), x.get("benchmark")))
            except Exception:
                pass
        pts.sort()
        series[k] = [p for p in pts if p[1] is not None]

    # ---------------- portfolio summary + trailing returns ----------------
    PERIODS = [("1M", 1, False), ("3M", 3, False), ("6M", 6, False), ("YTD", None, False),
               ("1Y", 12, False), ("2Y", 24, True), ("3Y", 36, True), ("5Y", 60, True)]
    summary, monthly, yearly = [], [], []
    for k in keys:
        s_ = series[k]
        if not s_:
            continue
        launch, v0, b0 = s_[0]
        last_d, last_v, last_b = s_[-1]
        days = (last_d - launch).days or 1
        si = last_v / v0 - 1
        bsi = (last_b / b0 - 1) if (last_b and b0) else None
        trailing = {}
        for lab, months, ann in PERIODS:
            start = date(last_d.year - 1, 12, 31) if lab == "YTD" else _months_back(last_d, months)
            if start < launch:
                trailing[lab] = {"portfolioPct": None, "benchmarkPct": None, "excessPct": None}
                continue
            pv, bv = _value_on_or_before(s_, start, 1), _value_on_or_before(s_, start, 2)
            yrs = months / 12 if ann else 1
            p = ((last_v / pv) ** (1 / yrs) - 1) * 100 if pv else None
            b = ((last_b / bv) ** (1 / yrs) - 1) * 100 if (bv and last_b) else None
            trailing[lab] = {"portfolioPct": _r(p), "benchmarkPct": _r(b),
                             "excessPct": _r(p - b) if (p is not None and b is not None) else None}
        hk = [h for h in holdings if h["portfolioKey"] == k]
        tw = sum(h["weightPct"] or 0 for h in hk)
        wg = [(h["weightPct"], h["unrealisedReturnPct"]) for h in hk if h["unrealisedReturnPct"] is not None]
        rk = [r for r in realised if r["portfolioKey"] == k and r["realisedReturnPct"] is not None]
        rw = sum(r["weightSoldPct"] for r in rk)
        try:
            reb = await get_rebalance_summary(k)
        except Exception:
            reb = []
        summary.append({
            "portfolioKey": k, "portfolio": _LABELS[k],
            "smallcaseName": (ih.get(k) or {}).get("label"), "smallcaseId": (sc_map.get(k) or {}).get("scid"),
            "benchmark": (ih.get(k) or {}).get("benchmark"),
            "launchDate": _iso(launch), "indexDate": _iso(last_d),
            "indexValue": _r(last_v, 4), "benchmarkValue": _r(last_b, 4),
            "sinceInceptionPct": _r(si * 100), "benchmarkSinceInceptionPct": _r(bsi * 100) if bsi is not None else None,
            "cagrPct": _r(((1 + si) ** (365 / days) - 1) * 100),
            "benchmarkCagrPct": _r(((1 + bsi) ** (365 / days) - 1) * 100) if bsi is not None else None,
            "numberOfStocks": len(hk), "totalWeightPct": _r(tw, 2),
            "lastRebalance": _iso(_d(reb[0]["date"])) if reb else None, "rebalancesToDate": len(reb),
            "wtdAvgGainCurrentHoldingsPct": _r(sum(w * g for w, g in wg) / sum(w for w, _ in wg), 2) if wg else None,
            "sellEvents": len([r for r in realised if r["portfolioKey"] == k]),
            "fullExits": len([r for r in realised if r["portfolioKey"] == k and r["sellType"] == "Full Exit"]),
            "profitableSellsPct": _r(100 * len([r for r in rk if r["realisedReturnPct"] > 0]) / len(rk), 1) if rk else None,
            "wtdAvgRealisedReturnPct": _r(sum(r["weightSoldPct"] * r["realisedReturnPct"] for r in rk) / rw, 2) if rw else None,
            "trailing": trailing,
        })
        # monthly / yearly
        def period_ret(end, start_):
            if end < launch:
                return None, None
            ev, eb = _value_on_or_before(s_, min(end, last_d), 1), _value_on_or_before(s_, min(end, last_d), 2)
            if start_ < launch:
                sv, sb = v0, b0
            else:
                sv, sb = _value_on_or_before(s_, start_, 1), _value_on_or_before(s_, start_, 2)
            p = (ev / sv - 1) * 100 if (ev and sv) else None
            b = (eb / sb - 1) * 100 if (eb and sb) else None
            return _r(p), _r(b)
        m = date(launch.year, launch.month, 1)
        while m <= last_d:
            nxt = date(m.year + m.month // 12, m.month % 12 + 1, 1)
            p, b = period_ret(nxt - timedelta(days=1), m - timedelta(days=1))
            monthly.append({"portfolioKey": k, "portfolio": _LABELS[k], "month": f"{m:%Y-%m}",
                            "portfolioPct": p, "benchmarkPct": b,
                            "excessPct": _r(p - b) if (p is not None and b is not None) else None})
            m = nxt
        for y in range(launch.year, last_d.year + 1):
            p, b = period_ret(date(y, 12, 31), date(y - 1, 12, 31))
            yearly.append({"portfolioKey": k, "portfolio": _LABELS[k], "year": y,
                           "portfolioPct": p, "benchmarkPct": b,
                           "excessPct": _r(p - b) if (p is not None and b is not None) else None,
                           "partialYear": (y == launch.year) or (y == last_d.year)})

    # ---------------- IPO recommendations ----------------
    ipo = []
    ipo_bp = bp_all.get("IPO_Recommendations") or {}
    for s in portfolios.get("IPO_Recommendations", []):
        code = s["nseCode"]
        ld = (ipo_bp.get(code) or {}).get("listingDate")
        ldd = None
        for fmt in ("%d-%b-%Y", "%d-%m-%Y"):
            try:
                ldd = datetime.strptime(ld, fmt).date(); break
            except Exception:
                pass
        lv = live.get(code) or {}
        ind = _industry_of(code)
        ipo_px = s.get("buyPrice")
        ipo.append({"code": code, "exchange": "BSE" if code.isdigit() else "NSE",
                    "company": ind.get("name") or name_of(code),
                    "broadIndustry": ind.get("broad"), "industry": ind.get("industry"),
                    "listingDate": _iso(ldd), "ipoPrice": ipo_px, "cmp": _r(lv.get("cmp"), 2),
                    "returnVsIpoPct": _r((lv["cmp"] / ipo_px - 1) * 100, 2) if (lv.get("cmp") and ipo_px) else None,
                    "marketCapCr": lv.get("marketCapCr"), "pe": lv.get("peRatio")})
    ipo.sort(key=lambda x: x["listingDate"] or "")

    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "pricesAsOf": _iso(today),
        "keys": keys, "summary": summary, "holdings": holdings, "realised": realised,
        "monthly": monthly, "yearly": yearly, "ipo": ipo,
        "series": {k: series[k] for k in keys},
        "labels": {k: _LABELS[k] for k in keys},
        "trades": _position_trades(keys, portfolios, bp_all, ca_ev, name_of),
    }


def _position_trades(keys, portfolios, bp_all, ca_ev, name_of) -> list:
    rows = []
    for k in keys:
        bp = bp_all.get(k) or {}
        for s in portfolios.get(k, []):
            code = s["nseCode"]
            det = bp.get(code) or {}
            for action, ev_field, px_field in (("Buy", "buyEvents", "buyOHLC"), ("Sell", "sellEvents", "sellOHLC")):
                for ds, w in _parse_buy_events(det.get(ev_field) or ""):
                    raw = (det.get(px_field) or {}).get(ds)
                    dd = _d(ds)
                    f, why = 1.0, []
                    for ex, fac, t in ca_ev.get(code, []):
                        if dd < ex:
                            f *= fac
                            why.append(f"{t} {ex:%d %b %Y}")
                    rows.append({"portfolioKey": k, "portfolio": _LABELS[k], "nseCode": code,
                                 "stockName": name_of(code), "date": _iso(dd), "action": action,
                                 "weightPct": w, "priceAsTraded": _r(raw, 2),
                                 "adjustedPrice": _r(raw / f, 2) if raw else None, "adjustedFor": ", ".join(why)})
    rows.sort(key=lambda r: (keys.index(r["portfolioKey"]), r["nseCode"], r["date"]))
    return rows


# ── output helpers ───────────────────────────────────────────────────────────
def _flatten_summary(rows):
    out = []
    for r in rows:
        flat = {k: v for k, v in r.items() if k != "trailing"}
        for lab, t in r["trailing"].items():
            flat[f"return{lab}Pct"] = t["portfolioPct"]
            flat[f"benchmark{lab}Pct"] = t["benchmarkPct"]
            flat[f"excess{lab}Pct"] = t["excessPct"]
        out.append(flat)
    return out


def _csv(rows: list, filename: str) -> Response:
    buf = io.StringIO()
    if rows:
        w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    return Response(buf.getvalue().encode("utf-8-sig"), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'inline; filename="{filename}"', "Cache-Control": "no-store"})


def _out(request: Request, rows: list, name: str, meta: dict):
    if (request.query_params.get("format") or "").lower() == "csv":
        return _csv(rows, f"niveshaay_{name}.csv")
    return JSONResponse({**meta, "count": len(rows), "data": rows}, headers={"Cache-Control": "no-store"})


def _filter(request: Request, rows: list) -> list:
    p = request.query_params.get("portfolio")
    if not p:
        return rows
    want = {x.strip().lower() for x in p.split(",")}
    def hit(r):
        k = r.get("portfolioKey", "")
        names = {k, r.get("portfolio", ""), BASKET_DISPLAY_NAMES.get(k, "")}   # old spelling still accepted
        return any(n.lower() in want for n in names if n)
    return [r for r in rows if hit(r)]


def _meta(snap):
    return {"source": "Niveshaay portfolio dashboard (live)", "feedVersion": FEED_VERSION,
            "generatedAt": snap["generatedAt"], "pricesAsOf": snap["pricesAsOf"],
            "indexAsOf": max((s["indexDate"] for s in snap["summary"]), default=None)}


# ── routes ───────────────────────────────────────────────────────────────────
@router.get("/api/aif/v1")
async def aif_index(request: Request):
    _check_key(request)
    snap = await _snapshot()
    base = str(request.base_url).rstrip("/") + request.url.path.rstrip("/")
    eps = ["portfolios", "holdings", "realised", "monthly-returns", "index-history", "ipo-recommendations", "workbook.xlsx"]
    return {**_meta(snap),
            "portfolios": [{"key": k, "name": snap["labels"][k]} for k in snap["keys"]],
            "endpoints": {e: f"{base}/{e}" for e in eps},
            "options": {"format=csv": "CSV instead of JSON (all list endpoints)",
                        "portfolio=<key or name>[,...]": "only these portfolios (holdings, realised, monthly-returns, index-history)"},
            "units": "Fields ending in Pct are percentages (12.5 = 12.5%). Prices in INR. Dates are YYYY-MM-DD.",
            "refresh": "Data is recomputed at most every 5 minutes. Stock prices: live during market hours. Index values: daily, as published by smallcase (about 1 trading day behind)."}


@router.get("/api/aif/v1/portfolios")
async def aif_portfolios(request: Request):
    _check_key(request)
    snap = await _snapshot()
    rows = _filter(request, snap["summary"])
    if (request.query_params.get("format") or "").lower() == "csv":
        return _csv(_flatten_summary(rows), "niveshaay_portfolios.csv")
    return JSONResponse({**_meta(snap), "count": len(rows), "data": rows}, headers={"Cache-Control": "no-store"})


@router.get("/api/aif/v1/holdings")
async def aif_holdings(request: Request):
    _check_key(request)
    snap = await _snapshot()
    return _out(request, _filter(request, snap["holdings"]), "holdings", _meta(snap))


@router.get("/api/aif/v1/realised")
async def aif_realised(request: Request):
    _check_key(request)
    snap = await _snapshot()
    return _out(request, _filter(request, snap["realised"]), "realised", _meta(snap))


@router.get("/api/aif/v1/monthly-returns")
async def aif_monthly(request: Request):
    _check_key(request)
    snap = await _snapshot()
    if (request.query_params.get("period") or "").lower() == "year":
        return _out(request, _filter(request, snap["yearly"]), "yearly_returns", _meta(snap))
    return _out(request, _filter(request, snap["monthly"]), "monthly_returns", _meta(snap))


@router.get("/api/aif/v1/index-history")
async def aif_index_history(request: Request):
    _check_key(request)
    snap = await _snapshot()
    rows = [{"portfolioKey": k, "portfolio": snap["labels"][k], "date": _iso(d), "portfolioIndex": _r(v, 4),
             "benchmarkIndex": _r(b, 4)} for k in snap["keys"] for d, v, b in snap["series"][k]]
    since = request.query_params.get("from")
    if since:
        rows = [r for r in rows if r["date"] >= since]
    return _out(request, _filter(request, rows), "index_history", _meta(snap))


@router.get("/api/aif/v1/ipo-recommendations")
async def aif_ipo(request: Request):
    _check_key(request)
    snap = await _snapshot()
    return _out(request, snap["ipo"], "ipo_recommendations", _meta(snap))


@router.get("/api/aif/v1/workbook.xlsx")
async def aif_workbook(request: Request):
    _check_key(request)
    snap = await _snapshot()
    from aif_workbook import build_workbook
    data = await asyncio.to_thread(build_workbook, snap)
    fname = f"Niveshaay Portfolios - Holdings & Returns ({snap['pricesAsOf']}).xlsx"
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{fname}"', "Cache-Control": "no-store"})
