"""Corporate-action adjustments: stock split, bonus issue, demerger.

Every adjustment requires explicit admin approval and is stored separately
from buyEvents/buyOHLC. Approved split/bonus/demerger(parent-side) records
are applied only as a read-time overlay when computing a stock's CURRENT
weighted-average buy price (see the lazy `_ca_overlay_for` import inside
calc_buy_price / calc_all_baskets / _recalc_basket_buy_prices in
buy_price_gains.py). The overlay never mutates stored buyOHLC/buyEvents.
Realised gains (_compute_fifo_gains_for_series) adjust only lots bought
before an ex-date and SOLD on/after it; sales before the ex-date are
unchanged.
"""
import asyncio
import json
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
from _shared_http import SHARED_SSL_CONTEXT
from fastapi import APIRouter, BackgroundTasks, Body, HTTPException, Request

from persistence import (
    BASKET_DISPLAY_NAMES, _require_admin, _log_activity,
    _load_portfolios, _save_portfolios,
    _load_buy_price_data, _save_buy_price_data,
)
from common.json_store import save_json as _common_save_json
from common import pg_store as _pg
from buy_price_gains import (
    _parse_buy_events, _current_series_buy_events, _date_to_ts, _add_event,
    _recalc_basket_buy_prices,
)

router = APIRouter()

_CA_FILE = Path(__file__).parent / "corporate_actions.json"
_ca_mem: list | None = None

VALID_TYPES = {"split", "bonus", "demerger"}


def _load_ca() -> list:
    global _ca_mem
    if _ca_mem is not None:
        return _ca_mem
    _ca_mem = _pg.load_json("corporate_actions", _CA_FILE, [])
    return _ca_mem


def _save_ca(data: list) -> None:
    global _ca_mem
    _ca_mem = data
    if _pg.pg_active():
        _pg.save_json("corporate_actions", _CA_FILE, data)
    else:
        _common_save_json(str(_CA_FILE), data, f"webportal/backend/{_CA_FILE.name}", sync=False)


def _factor(record: dict) -> float:
    """Adjustment divisor for a split/bonus record's ratio (see PLAN.md formulas):
    split = old_face_value / new_face_value; bonus = (existing+bonus) / existing."""
    if record["type"] == "split":
        return record["ratio"]["old"] / record["ratio"]["new"]
    if record["type"] == "bonus":
        r = record["ratio"]
        return (r["existing"] + r["bonus"]) / r["existing"]
    raise ValueError("_factor() only applies to split/bonus records")


def _eligible_and_ineligible(basket: str, code: str, ex_date: str, bp: dict | None = None) -> tuple[list, list]:
    """Split the stock's CURRENT active-series buy events (the same set the
    existing weighted-average formula already treats as "the position") into
    those dated before the ex-date (eligible) and on/after it (ineligible).
    Reuses _current_series_buy_events -- no new sell-allocation logic.
    `bp` = the stock's buy-price record if the caller already loaded it."""
    if bp is None:
        bp = _load_buy_price_data().get(basket, {}).get(code, {})
    all_buy  = _parse_buy_events(bp.get("buyEvents")  or "")
    all_sell = _parse_buy_events(bp.get("sellEvents") or "")
    series = _current_series_buy_events(all_buy, all_sell)
    ex_ts = _date_to_ts(ex_date)
    eligible   = [(d, q) for d, q in series if _date_to_ts(d) < ex_ts]
    ineligible = [(d, q) for d, q in series if _date_to_ts(d) >= ex_ts]
    return eligible, ineligible


def _ca_overlay_for(basket: str, code: str) -> dict:
    """{date_str: adjusted_price} for every APPROVED record on this stock,
    applied only to the current active series' buy events dated before the
    record's ex-date. Never touches stored buyOHLC. Called lazily from
    buy_price_gains.py to avoid a circular import (that module is imported
    at the top of this one)."""
    overlay: dict[str, float] = {}
    # This runs for EVERY stock on every basket recalculation, and in
    # production each _load_buy_price_data() is a blocking Postgres read of the
    # whole blob -- so bail out before touching it for the (vast majority of)
    # stocks with no approved action, and load it once for the rest. Loading
    # it per stock stalled the server for seconds after each Approve click.
    recs = [r for r in _load_ca()
            if r["status"] == "approved" and r["basketKey"] == basket and r["nseCode"] == code]
    if not recs:
        return overlay
    bp = _load_buy_price_data().get(basket, {}).get(code, {})
    raw_ohlc = bp.get("buyOHLC") or {}
    for rec in recs:
        eligible, _ = _eligible_and_ineligible(basket, code, rec["exDate"], bp)
        eligible_dates = {d for d, _ in eligible}
        overrides = rec.get("priceOverrides") or {}
        if rec["type"] in ("split", "bonus"):
            factor = _factor(rec)
            for d in eligible_dates:
                if d in raw_ohlc:
                    overlay[d] = overrides[d] if d in overrides else round(raw_ohlc[d] / factor, 4)
        elif rec["type"] == "demerger":
            parent_pct = rec["demerger"]["costAllocationPct"]["parent"] / 100
            for d in eligible_dates:
                if d in raw_ohlc:
                    overlay[d] = overrides[d] if d in overrides else round(raw_ohlc[d] * parent_pct, 4)
    return overlay


# ─────────────────────────────────────────────────────────────────────────────
# Auto-detection: scan every stock actually held across baskets for splits /
# bonus issues using SEVERAL independent sources, so one website being down,
# blocking this server, or simply lagging never makes the scan miss an action
# (Yahoo alone missed SBCL's 2:1 bonus of 24 Dec 2026 -- its splits feed never
# listed it). Sources, all queried every scan:
#   1. NSE corporate-actions API   -- official; exact type + ratio (may 403 on
#                                     some servers, hence the others)
#   2. BSE corporate-actions API   -- official; exact type + ratio
#   3. NSE daily bhavcopy archive  -- on an ex-date the stock OPENS at roughly
#                                     prior close / share ratio (e.g. SPAL 984 ->
#                                     197.9 on its 5:1 split), a gap price bands
#                                     rule out for ordinary trading; reachable
#                                     from servers where NSE's API is blocked
#                                     (only after the ex-date's file is out)
#   4. Yahoo Finance splits feed   -- the original source, kept as a backup
# Results are merged per (stock, ex-date); the record notes which sources
# agreed. Demergers still aren't auto-detected (the cost-allocation % they
# need isn't in any of these feeds) -- enter those by hand.
# Nothing is ever auto-approved: every detection lands as pending_review.
import csv as _csv
import io as _io
import re as _re
from fractions import Fraction as _Fraction

_YF_SCAN_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "application/json",
}
_BROWSER_UA = _YF_SCAN_HEADERS["User-Agent"]
_IST = timezone(timedelta(hours=5, minutes=30))
SCAN_BASKETS = [k for k in BASKET_DISPLAY_NAMES if k != "IPO_Recommendations"]
_SCAN_LOOKBACK_DAYS = 180    # same 6-month window the Yahoo-only scan used
_SCAN_AHEAD_DAYS = 45        # announced-but-upcoming actions are drafted too
_BHAV_LOOKBACK_DAYS = 30     # price-gap check: last ~30 days of NSE files
_SOURCE_PRIORITY = ["NSE", "BSE", "Yahoo Finance", "NSE bhavcopy"]   # exact ratios first; the price gap is approximate


def _ist_today():
    return datetime.now(_IST).date()


def _parse_ca_subject(text: str) -> dict | None:
    """NSE/BSE purpose text -> {type, ratio} for a bonus or face-value split.
    'Bonus 2:1' / 'Bonus issue 2:1' = 2 new shares for every 1 held.
    'Face Value Split (Sub-Division) - From Rs 10/- Per Share To Re 1/- Per Share'
    / 'Stock  Split From Rs.10/- to Rs.1/-' = face value 10 -> 1."""
    t = " ".join(str(text or "").split())
    if _re.search(r"ncrps|preference|debenture|warrant", t, _re.I):
        return None   # bonus preference shares/debentures don't change the equity share count
    m = _re.search(r"\bbonus(?:\s+issue)?\s*(\d+)\s*:\s*(\d+)", t, _re.I)
    if m:
        new, held = int(m.group(1)), int(m.group(2))
        if new > 0 and held > 0:
            return {"type": "bonus", "ratio": {"existing": held, "bonus": new}}
    m = _re.search(r"(?:split|sub-?division).*?from\s*r[se]\.?\s*(\d+(?:\.\d+)?)"
                   r".*?to\s*r[se]\.?\s*(\d+(?:\.\d+)?)", t, _re.I)
    if m:
        old, new = float(m.group(1)), float(m.group(2))
        if old > new > 0:
            return {"type": "split", "ratio": {"old": old, "new": new}}
    return None


def _factor_of(det: dict) -> float:
    return _factor({"type": det["type"], "ratio": det["ratio"]})


def _ddmonyyyy(d) -> str:
    return d.strftime("%d %b %Y")


async def _src_nse(client: httpx.AsyncClient, codes: set, frm, to) -> list[dict]:
    headers = {"User-Agent": _BROWSER_UA, "Referer": "https://www.nseindia.com/", "Accept": "*/*",
               "Accept-Language": "en-US,en;q=0.9"}
    await client.get("https://www.nseindia.com/", headers=headers)   # cookie warm-up
    r = await client.get("https://www.nseindia.com/api/corporates-corporateActions", headers=headers,
                         params={"index": "equities", "from_date": frm.strftime("%d-%m-%Y"),
                                 "to_date": to.strftime("%d-%m-%Y")})
    r.raise_for_status()
    out = []
    for it in r.json():
        code = str(it.get("symbol", "")).strip().upper()
        if code not in codes:
            continue
        p = _parse_ca_subject(it.get("subject"))
        if not p:
            continue
        try:
            ex = datetime.strptime(str(it.get("exDate", "")).strip(), "%d-%b-%Y").date()
        except ValueError:
            continue
        rec = str(it.get("recDate") or "").strip()
        try:
            rec = _ddmonyyyy(datetime.strptime(rec, "%d-%b-%Y"))
        except ValueError:
            rec = ""
        out.append({"code": code, "ex": ex, **p, "recordDate": rec, "subject": it.get("subject"), "source": "NSE"})
    return out


def _bse_fetch(frm, to) -> list:
    # BSE's API 403s httpx's client fingerprint but accepts `requests` (same
    # workaround price_engine.py uses for NSE's archive), so this one source
    # goes through requests, run in a worker thread to keep the scan async.
    import requests
    headers = {"User-Agent": _BROWSER_UA, "Referer": "https://www.bseindia.com/",
               "Origin": "https://www.bseindia.com", "Accept": "application/json, text/plain, */*"}
    r = requests.get("https://api.bseindia.com/BseIndiaAPI/api/DefaultData/w", headers=headers, timeout=20, params={
        "Fdate": frm.strftime("%Y%m%d"), "TDate": to.strftime("%Y%m%d"), "Purposecode": "",
        "ddlcategorys": "E", "ddlindustrys": "", "scripcode": "", "segment": "0", "strSearch": "S"})
    r.raise_for_status()
    return r.json()


async def _src_bse(client: httpx.AsyncClient, codes: set, names: dict, frm, to) -> list[dict]:
    out = []
    for it in await asyncio.to_thread(_bse_fetch, frm, to):
        p = _parse_ca_subject(it.get("Purpose"))
        if not p:
            continue
        code = str(it.get("short_name", "")).strip().upper()
        if code not in codes:   # BSE short names usually equal NSE symbols; else match on company name
            code = names.get(_norm_name(it.get("long_name")))
        if not code:
            continue
        try:
            ex = datetime.strptime(str(it.get("Ex_date", "")).strip(), "%d %b %Y").date()
        except ValueError:
            continue
        out.append({"code": code, "ex": ex, **p, "recordDate": str(it.get("RD_Date") or "").strip(),
                    "subject": " ".join(str(it.get("Purpose")).split()), "source": "BSE"})
    return out


def _norm_name(s) -> str:
    s = _re.sub(r"[^a-z0-9 ]", " ", str(s or "").lower())
    s = _re.sub(r"\b(limited|ltd|the|india|co|company)\b", " ", s)
    return " ".join(s.split())


_bhav_cache: dict = {}   # date -> {SYMBOL: (open, close)} or None (no trading that day)


async def _bhav_day(client: httpx.AsyncClient, d) -> dict | None:
    if d in _bhav_cache:
        return _bhav_cache[d]
    headers = {"User-Agent": _BROWSER_UA, "Referer": "https://www.nseindia.com/", "Accept": "*/*"}
    r = await client.get(f"https://archives.nseindia.com/products/content/sec_bhavdata_full_{d.strftime('%d%m%Y')}.csv",
                         headers=headers)
    if r.status_code != 200 or len(r.text) < 1000:
        if r.status_code == 404:
            _bhav_cache[d] = None
        return None
    rows = {}
    for row in _csv.DictReader(_io.StringIO(r.text)):
        row = {(k or "").strip(): (v or "").strip() for k, v in row.items()}
        # On a holiday NSE serves the PREVIOUS day's file -- only trust a file dated d.
        if row.get("DATE1") != d.strftime("%d-%b-%Y"):
            _bhav_cache[d] = None
            return None
        if row.get("SERIES") not in ("EQ", "BE", "BZ", "SM", "ST"):
            continue
        try:
            rows[row["SYMBOL"]] = (float(row["OPEN_PRICE"]), float(row["CLOSE_PRICE"]))
        except (KeyError, ValueError):
            continue
    if d < _ist_today():
        _bhav_cache[d] = rows
    return rows


async def _src_bhav_gap(client: httpx.AsyncClient, codes: set) -> list[dict]:
    """Previous trading day's CLOSE / ex-date's OPEN ~= the share-count ratio
    (NSE's bhavcopy PREV_CLOSE is NOT adjusted, so the open is what reveals it).
    A >= 1.4x overnight gap that sits close to a simple ratio (2, 5/2, 3, 5, 10,
    3/2...) is flagged; NSE's 5-20% price bands make that impossible for
    ordinary trading in almost every stock, and it only ever drafts a
    pending_review record anyway."""
    today = _ist_today()
    days = [today - timedelta(days=i) for i in range(_BHAV_LOOKBACK_DAYS, -1, -1)]
    days = [d for d in days if d.weekday() < 5]
    sem = asyncio.Semaphore(4)

    async def one(d):
        async with sem:
            try:
                return d, await _bhav_day(client, d)
            except Exception:
                return d, None
    files = [x for x in await asyncio.gather(*(one(d) for d in days)) if x[1]]
    if len(files) < 2:
        raise RuntimeError("no NSE bhavcopy files reachable")
    files.sort(key=lambda x: x[0])
    out = []
    for (d0, f0), (d1, f1) in zip(files, files[1:]):
        for code in codes:
            if code not in f0 or code not in f1:
                continue
            close0, open1 = f0[code][1], f1[code][0]
            if close0 <= 0 or open1 <= 0:
                continue
            ratio = close0 / open1
            if ratio < 1.4:
                continue
            fr = _Fraction(ratio).limit_denominator(4)
            if abs(float(fr) / ratio - 1) > 0.06:
                continue   # not near a simple share ratio -> not a split/bonus
            out.append({"code": code, "ex": d1, "type": "split",
                        "ratio": {"old": float(fr.numerator), "new": float(fr.denominator)}, "recordDate": "",
                        "subject": f"opened at {open1:,.2f} vs {d0:%d %b} close {close0:,.2f} "
                                   f"(~{float(fr):g}x shares)",
                        "source": "NSE bhavcopy"})
    return out


async def _src_yahoo(client: httpx.AsyncClient, codes: set) -> list[dict]:
    sem = asyncio.Semaphore(10)
    ok = {"n": 0}

    async def one(code):
        async with sem:
            try:
                resp = await client.get(f"https://query1.finance.yahoo.com/v8/finance/chart/{code}.NS",
                                        headers=_YF_SCAN_HEADERS,
                                        params={"range": "6mo", "interval": "1d", "events": "split,div"})
                if resp.status_code != 200:
                    return []
                ok["n"] += 1
                result = ((resp.json().get("chart") or {}).get("result")) or []
                splits = ((result[0].get("events") or {}).get("splits")) or {} if result else {}
                res = []
                for s in splits.values():
                    num, den, ts = s.get("numerator"), s.get("denominator"), s.get("date")
                    if not num or not den or not ts or num <= den:
                        continue
                    res.append({"code": code, "ex": datetime.fromtimestamp(ts, tz=_IST).date(), "type": "split",
                                "ratio": {"old": float(num), "new": float(den)}, "recordDate": "",
                                "subject": f"share ratio {s.get('splitRatio') or f'{num}:{den}'}",
                                "source": "Yahoo Finance"})
                return res
            except Exception:
                return []
    lists = await asyncio.gather(*(one(c) for c in codes))
    if codes and ok["n"] == 0:
        raise RuntimeError("Yahoo Finance unreachable")
    return [x for l in lists for x in l]


def _merge_detections(dets: list[dict]) -> list[dict]:
    """One entry per real event: same stock, ex-dates within 3 days and the same
    price factor (within 2%) are the same action reported by different sources.
    A price-gap (bhavcopy) hit only approximates the ratio, so it joins any
    other source's event for that stock/date whatever its factor. Type/ratio/
    date come from the most authoritative source that reported it."""
    dets = sorted(dets, key=lambda x: (x["code"], x["ex"], _SOURCE_PRIORITY.index(x["source"])))
    groups: list[list[dict]] = []
    for d in dets:
        for g in groups:
            h = g[0]
            if (h["code"] == d["code"] and abs((h["ex"] - d["ex"]).days) <= 3
                    and (abs(_factor_of(h) / _factor_of(d) - 1) < 0.02
                         or "NSE bhavcopy" in (h["source"], d["source"]))):
                g.append(d)
                break
        else:
            groups.append([d])
    merged = []
    for g in groups:
        best = min(g, key=lambda x: _SOURCE_PRIORITY.index(x["source"]))
        srcs = sorted({x["source"] for x in g}, key=_SOURCE_PRIORITY.index)
        merged.append({**best, "sources": srcs,
                       "evidence": [f"{x['source']}: {x['subject']} (ex {_ddmonyyyy(x['ex'])})" for x in g]})
    return merged


async def scan_for_new_actions(admin_email: str) -> dict:
    """Query every source for every stock actually held across SCAN_BASKETS and
    draft a pending_review record (identical shape/flow to a manually created
    one) for any action not already on file. Never auto-approves anything."""
    portfolios = _load_portfolios()
    bp_all = _load_buy_price_data()
    pairs = []
    names: dict[str, str] = {}
    for basket in SCAN_BASKETS:
        for stk in portfolios.get(basket, []):
            code = (stk.get("nseCode") or "").strip().upper()
            if code and code != "LIQUIDCASE":
                pairs.append((basket, code))
                nm = (bp_all.get(basket, {}).get(code) or {}).get("securityName")
                if nm:
                    names.setdefault(_norm_name(nm), code)
    codes = {code for _, code in pairs}
    today = _ist_today()
    frm, to = today - timedelta(days=_SCAN_LOOKBACK_DAYS), today + timedelta(days=_SCAN_AHEAD_DAYS)

    async with httpx.AsyncClient(verify=SHARED_SSL_CONTEXT, timeout=20.0, follow_redirects=True) as client:
        tasks = {
            "NSE": _src_nse(client, codes, frm, to),
            "BSE": _src_bse(client, codes, names, frm, to),
            "NSE bhavcopy": _src_bhav_gap(client, codes),
            "Yahoo Finance": _src_yahoo(client, codes),
        }
        results = await asyncio.gather(*tasks.values(), return_exceptions=True)
    sources, dets = {}, []
    for name, res in zip(tasks, results):
        if isinstance(res, BaseException):
            sources[name] = "failed"
            print(f"[corporate-actions scan] {name} failed: {type(res).__name__}: {res}")
        else:
            sources[name] = "ok"
            dets.extend(d for d in res if frm <= d["ex"] <= to)
    if not any(v == "ok" for v in sources.values()):
        raise HTTPException(502, "Every corporate-action source failed (NSE, BSE, NSE bhavcopy, Yahoo). Try again shortly.")

    existing = _load_ca()

    def _already_known(basket: str, det: dict) -> bool:
        gap_only = det["sources"] == ["NSE bhavcopy"]   # approximate ratio: match on stock + date
        for r in existing:
            if r["basketKey"] != basket or r["nseCode"] != det["code"] or r["status"] == "rejected":
                continue
            if r["type"] not in ("split", "bonus"):
                continue
            try:
                rex = datetime.strptime(r["exDate"], "%d %b %Y").date()
            except ValueError:
                continue
            if abs((rex - det["ex"]).days) <= 3 and (
                    gap_only or abs(_factor(r) / _factor_of(det) - 1) < 0.02):
                return True
        return False

    created = []
    for det in _merge_detections(dets):
        for basket, code in pairs:
            if code != det["code"] or _already_known(basket, det):
                continue
            upcoming = det["ex"] > today
            label = ("Bonus {b}:{e}".format(b=det["ratio"]["bonus"], e=det["ratio"]["existing"])
                     if det["type"] == "bonus" else
                     "Split {o:g}->{n:g}".format(o=det["ratio"]["old"], n=det["ratio"]["new"]))
            note = (f"Auto-detected ({label}, ex-date {_ddmonyyyy(det['ex'])}) -- confirmed by: "
                    f"{', '.join(det['sources'])}. " + " | ".join(det["evidence"]) +
                    (". UPCOMING: approve on or after the ex-date." if upcoming else
                     ". Verify against the exchange announcement before approving.") +
                    (" Ratio is APPROXIMATE (estimated from the opening-price gap only) -- set the exact "
                     "ratio from the NSE/BSE announcement before approving." if det["sources"] == ["NSE bhavcopy"] else ""))
            rec = {
                "id": str(uuid.uuid4()),
                "basketKey": basket, "nseCode": code,
                "securityName": (bp_all.get(basket, {}).get(code) or {}).get("securityName", ""),
                "type": det["type"],
                "exDate": _ddmonyyyy(det["ex"]), "recordDate": det.get("recordDate", ""),
                "ratio": det["ratio"],
                "demerger": None,
                "priceOverrides": {},
                "source": note,
                "detectedBy": det["sources"],
                "status": "pending_review",
                "createdAt": time.strftime("%d %b %Y %H:%M"), "createdBy": admin_email,
                "approvedBy": None, "approvedAt": None,
                "reversalOf": None,
            }
            rec["comparisonReport"] = build_comparison_report(basket, code, rec)
            existing.append(rec)
            created.append(rec)

    if created:
        _save_ca(existing)
        _log_activity("corporate_action_auto_scan", admin_email,
                      {"createdCount": len(created), "checkedStocks": len(codes), "sources": sources})

    return {"checkedStocks": len(codes), "checkedPairs": len(pairs), "created": created, "sources": sources}


def _weighted_avg(events: list, ohlc: dict) -> float | None:
    """Same inline formula as calc_buy_price/calc_all_baskets/_recalc_basket_buy_prices
    (Sigma(weight*price)/Sigma(weight)) -- used here only to preview the comparison
    report; the live dashboard path is never routed through this function."""
    priced = [(q, ohlc[d]) for d, q in events if d in ohlc]
    total_qty = sum(q for q, _ in priced)
    if total_qty <= 1e-9:
        return None
    return round(sum(q * p for q, p in priced) / total_qty, 4)


def build_comparison_report(basket: str, code: str, rec: dict) -> dict:
    """Read-only preview: current buy price vs. what it would become if `rec`
    were approved. Reused by create/edit (so the admin sees fresh numbers
    before approving) -- one implementation, not a separate formula."""
    bp = _load_buy_price_data().get(basket, {}).get(code, {})
    raw_ohlc = bp.get("buyOHLC") or {}
    all_buy  = _parse_buy_events(bp.get("buyEvents")  or "")
    all_sell = _parse_buy_events(bp.get("sellEvents") or "")
    series = _current_series_buy_events(all_buy, all_sell)

    current_price = _weighted_avg(series, raw_ohlc)

    eligible, ineligible = _eligible_and_ineligible(basket, code, rec["exDate"], bp)
    adjusted_ohlc = dict(raw_ohlc)
    detail = []
    # Per-date manual corrections (admin-entered) -- take precedence over the
    # ratio/cost-allocation math below for whichever dates they cover, so a
    # single wrong data point (e.g. Yahoo misreported one day's OHLC) can be
    # fixed by hand without distorting every other lot's auto-computed price.
    overrides = rec.get("priceOverrides") or {}

    if rec["type"] in ("split", "bonus"):
        factor = _factor(rec)
        for d, q in eligible:
            if d in raw_ohlc:
                new_price = overrides[d] if d in overrides else round(raw_ohlc[d] / factor, 4)
                adjusted_ohlc[d] = new_price
                detail.append({"date": d, "weight": q, "oldPrice": raw_ohlc[d], "newPrice": new_price,
                               "overridden": d in overrides})
    elif rec["type"] == "demerger":
        parent_pct = rec["demerger"]["costAllocationPct"]["parent"] / 100
        for d, q in eligible:
            if d in raw_ohlc:
                new_price = overrides[d] if d in overrides else round(raw_ohlc[d] * parent_pct, 4)
                adjusted_ohlc[d] = new_price
                detail.append({"date": d, "weight": q, "oldPrice": raw_ohlc[d], "newPrice": new_price,
                               "overridden": d in overrides})

    revised_price = _weighted_avg(series, adjusted_ohlc)

    report = {
        "currentBuyPrice": current_price,
        "revisedBuyPrice": revised_price,
        "difference": (round(revised_price - current_price, 4)
                       if current_price is not None and revised_price is not None else None),
        "eligibleEvents":   detail,
        "ineligibleEvents": [{"date": d, "weight": q, "price": raw_ohlc.get(d)} for d, q in ineligible],
    }

    if rec["type"] == "demerger":
        dm = rec["demerger"] or {}
        car = dm.get("costAllocationPct") or {}
        ent = dm.get("entitlementRatio") or {}
        per_event = []
        entitlement = None
        if ent.get("parent"):
            entitlement = ent["resulting"] / ent["parent"]
            resulting_pct = (car.get("resulting", 0) or 0) / 100
            for d, q in eligible:
                if d in raw_ohlc and entitlement:
                    resulting_price = round(raw_ohlc[d] * resulting_pct / entitlement, 4)
                    per_event.append({"date": d, "parentWeight": q, "resultingBuyPrice": resulting_price})
        report["resultingCompanyPreview"] = {
            "entitlementRatio": entitlement,
            "perEventBuyPrice": per_event,
            "resultingWeight": dm.get("resultingWeight"),
        }

    return report


def _validate_record_shape(body: dict) -> None:
    if body.get("type") not in VALID_TYPES:
        raise HTTPException(400, "type must be one of: split, bonus, demerger")
    if body.get("basketKey") not in BASKET_DISPLAY_NAMES:
        raise HTTPException(400, f"Unknown basket: {body.get('basketKey')}")
    if not body.get("nseCode"):
        raise HTTPException(400, "nseCode is required")
    if not body.get("exDate"):
        raise HTTPException(400, "exDate is required")
    if body["type"] == "split":
        r = body.get("ratio") or {}
        if not r.get("old") or not r.get("new"):
            raise HTTPException(400, "split requires ratio.old and ratio.new (old/new face value)")
    if body["type"] == "bonus":
        r = body.get("ratio") or {}
        if not r.get("existing") or not r.get("bonus"):
            raise HTTPException(400, "bonus requires ratio.existing and ratio.bonus")
    if body["type"] == "demerger":
        dm = body.get("demerger") or {}
        if not dm.get("resultingCompanyName"):
            raise HTTPException(400, "demerger requires demerger.resultingCompanyName")
        car = dm.get("costAllocationPct") or {}
        if not car.get("parent") or not car.get("resulting"):
            raise HTTPException(400, "demerger requires demerger.costAllocationPct.parent and .resulting")
        ent = dm.get("entitlementRatio") or {}
        if not ent.get("parent") or not ent.get("resulting"):
            raise HTTPException(400, "demerger requires demerger.entitlementRatio.parent and .resulting")


def _find_or_404(records: list, ca_id: str) -> dict:
    rec = next((r for r in records if r["id"] == ca_id), None)
    if not rec:
        raise HTTPException(404, "Corporate action not found.")
    return rec


def _create_resulting_company_stock(rec: dict) -> None:
    """Seed the resulting company as a new stock in the SAME basket: one buy
    event per eligible parent lot (same acquisition dates as the parent, so
    holding-period/FIFO semantics stay meaningful), each priced via the
    demerger formula and weighted proportionally out of the admin-set total
    resultingWeight. The resulting company's OHLC is seeded directly (not
    fetched -- it may not have existed as a distinct listing on these dates),
    mirroring the minimal write-set rebalance.py already uses for a new stock."""
    basket = rec["basketKey"]
    dm = rec["demerger"]
    resulting_code = (dm.get("resultingNseCode") or dm["resultingCompanyName"]).strip().upper().replace(" ", "_")

    eligible, _ = _eligible_and_ineligible(basket, rec["nseCode"], rec["exDate"])
    total_eligible_weight = sum(q for _, q in eligible)
    if total_eligible_weight <= 1e-9:
        raise HTTPException(400, "No eligible pre-ex-date buy events found for the parent stock -- nothing to demerge.")

    bp_data = _load_buy_price_data()
    basket_bp = bp_data.setdefault(basket, {})
    parent_ohlc = (basket_bp.get(rec["nseCode"], {}) or {}).get("buyOHLC", {}) or {}

    entitlement = dm["entitlementRatio"]["resulting"] / dm["entitlementRatio"]["parent"]
    resulting_pct = dm["costAllocationPct"]["resulting"] / 100
    resulting_weight_total = float(dm["resultingWeight"])

    for d, parent_q in eligible:
        if d not in parent_ohlc:
            continue
        event_weight = round(resulting_weight_total * (parent_q / total_eligible_weight), 4)
        resulting_price = round(parent_ohlc[d] * resulting_pct / entitlement, 4) if entitlement else None
        if event_weight <= 0 or resulting_price is None:
            continue
        _add_event(basket_bp, resulting_code, "buyEvents", d, event_weight)
        basket_bp[resulting_code]["securityName"] = dm["resultingCompanyName"]
        basket_bp[resulting_code].setdefault("buyOHLC", {})[d] = resulting_price

    _save_buy_price_data(bp_data)

    portfolios = _load_portfolios()
    basket_stks = portfolios.setdefault(basket, [])
    if not any(s["nseCode"] == resulting_code for s in basket_stks):
        basket_stks.append({
            "nseCode": resulting_code,
            "allocation": round(resulting_weight_total / 100, 6),
            "buyPrice": None,
        })
    _save_portfolios(portfolios)


# ─────────────────────────────────────────────────────────────────────────────
# Routes -- all admin-only, mirroring _require_admin usage in rebalance.py
# ─────────────────────────────────────────────────────────────────────────────

@router.get("/api/corporate-actions")
async def list_corporate_actions():
    """Read-only, no admin gate -- same pattern as get_basket/get_gains_statement/
    get_ohlc_fallbacks: non-admins can view the corporate-actions log, but every
    mutating route below (create/scan/update/approve/reject/reverse) still
    requires _require_admin."""
    return _load_ca()


@router.get("/api/corporate-actions/status/{basket}/{code}")
async def corporate_action_status(basket: str, code: str):
    """Read-only, no admin gate: just enough for the what-if simulator (used by
    non-admins too) to warn "this stock has a pending/approved corporate action
    -- buy prices before the ex-date may look inconsistent until it's resolved"
    without exposing full record detail like list_corporate_actions does."""
    code = code.strip().upper()
    records = [
        {"type": r["type"], "exDate": r["exDate"], "ratio": r.get("ratio"), "status": r["status"]}
        for r in _load_ca()
        if r["basketKey"] == basket and r["nseCode"] == code and r["status"] in ("pending_review", "approved")
    ]
    return {"records": records}


@router.post("/api/corporate-actions")
async def create_corporate_action(request: Request, body: dict = Body(...)):
    admin_email = _require_admin(request)
    _validate_record_shape(body)

    records = _load_ca()
    dup = next((r for r in records
                if r["basketKey"] == body["basketKey"] and r["nseCode"] == body["nseCode"]
                and r["type"] == body["type"] and r["exDate"] == body["exDate"]
                and r["status"] != "rejected"), None)
    if dup:
        raise HTTPException(400, f"A {body['type']} for {body['nseCode']} on {body['exDate']} "
                                  f"already exists (id={dup['id']}, status={dup['status']}).")

    rec = {
        "id": str(uuid.uuid4()),
        "basketKey": body["basketKey"], "nseCode": body["nseCode"],
        "securityName": body.get("securityName", ""),
        "type": body["type"],
        "exDate": body["exDate"], "recordDate": body.get("recordDate", ""),
        "ratio": body.get("ratio"),
        "demerger": body.get("demerger"),
        "priceOverrides": body.get("priceOverrides") or {},
        "source": body.get("source", "manual entry"),
        "status": "pending_review",
        "createdAt": time.strftime("%d %b %Y %H:%M"), "createdBy": admin_email,
        "approvedBy": None, "approvedAt": None,
        "reversalOf": None,
    }
    rec["comparisonReport"] = build_comparison_report(rec["basketKey"], rec["nseCode"], rec)
    records.append(rec)
    _save_ca(records)
    _log_activity("corporate_action_created", admin_email,
                   {"id": rec["id"], "type": rec["type"], "nseCode": rec["nseCode"]})
    return rec


@router.post("/api/corporate-actions/scan")
async def scan_corporate_actions(request: Request):
    """Admin-triggered: check every stock actually held across baskets for
    recent splits/bonuses via NSE, BSE, NSE bhavcopy and Yahoo Finance, drafting a pending_review record
    for anything not already on file. Nothing is auto-approved -- results
    land in the normal review queue above."""
    admin_email = _require_admin(request)
    result = await scan_for_new_actions(admin_email)
    return {
        "checkedStocks": result["checkedStocks"],
        "checkedPairs": result["checkedPairs"],
        "createdCount": len(result["created"]),
        "created": result["created"],
        "sources": result["sources"],
    }


@router.put("/api/corporate-actions/{ca_id}")
async def update_corporate_action(ca_id: str, request: Request, body: dict = Body(...)):
    admin_email = _require_admin(request)
    records = _load_ca()
    rec = _find_or_404(records, ca_id)
    if rec["status"] not in ("pending_review", "approved"):
        raise HTTPException(400, f"Cannot edit a {rec['status']} corporate action.")

    for field in ("securityName", "exDate", "recordDate", "ratio", "demerger", "source", "priceOverrides"):
        if field in body:
            rec[field] = body[field]

    rec["comparisonReport"] = build_comparison_report(rec["basketKey"], rec["nseCode"], rec)
    _save_ca(records)
    _log_activity("corporate_action_edited", admin_email, {"id": rec["id"]})
    return rec


def _refresh_saved_gains() -> None:
    """Realised gains depend on approved splits/bonuses -- rebuild the saved
    P&L statement after an approval/reversal."""
    try:
        from buy_price_gains import _compute_all_gains
        from persistence import _save_gains
        _save_gains(_compute_all_gains())
    except Exception as e:
        print(f"[corporate_actions] gains refresh failed: {e}")


def _invalidate_prices(code: str) -> None:
    """1M / Performance returns apply approved splits/bonuses to Yahoo's bars
    (price_engine._ca_adjust_quote) -- refresh that stock's cached figures."""
    try:
        import price_engine
        price_engine.invalidate_price_caches(code)
    except Exception as e:
        print(f"[corporate_actions] price cache invalidation failed for {code}: {e}")


@router.post("/api/corporate-actions/{ca_id}/approve")
async def approve_corporate_action(ca_id: str, request: Request, background_tasks: BackgroundTasks):
    admin_email = _require_admin(request)
    records = _load_ca()
    rec = _find_or_404(records, ca_id)
    if rec["status"] != "pending_review":
        raise HTTPException(400, f"Only a pending_review action can be approved (current status: {rec['status']}).")
    try:
        _ex = datetime.strptime(rec["exDate"], "%d %b %Y").date()
    except ValueError:
        _ex = None
    if _ex and _ex > _ist_today():
        raise HTTPException(400, f"The ex-date ({rec['exDate']}) hasn't arrived yet -- approve it on or after that day, "
                                 "otherwise buy prices would be adjusted while the market price isn't.")

    if rec["type"] == "demerger":
        dm = rec["demerger"] or {}
        if not dm.get("resultingWeight") or float(dm["resultingWeight"]) <= 0:
            raise HTTPException(400, "demerger.resultingWeight must be set by the admin before approval.")
        _create_resulting_company_stock(rec)

    rec["status"] = "approved"
    rec["approvedBy"] = admin_email
    rec["approvedAt"] = time.strftime("%d %b %Y %H:%M")
    rec["comparisonReport"] = build_comparison_report(rec["basketKey"], rec["nseCode"], rec)
    _save_ca(records)
    _log_activity("corporate_action_approved", admin_email,
                   {"id": rec["id"], "type": rec["type"], "nseCode": rec["nseCode"]})

    background_tasks.add_task(_recalc_basket_buy_prices, rec["basketKey"])
    background_tasks.add_task(_refresh_saved_gains)
    _invalidate_prices(rec["nseCode"])
    return rec


@router.post("/api/corporate-actions/{ca_id}/reject")
async def reject_corporate_action(ca_id: str, request: Request):
    admin_email = _require_admin(request)
    records = _load_ca()
    rec = _find_or_404(records, ca_id)
    if rec["status"] != "pending_review":
        raise HTTPException(400, f"Only a pending_review action can be rejected (current status: {rec['status']}).")
    rec["status"] = "rejected"
    _save_ca(records)
    _log_activity("corporate_action_rejected", admin_email, {"id": rec["id"]})
    return rec


@router.post("/api/corporate-actions/{ca_id}/reverse")
async def reverse_corporate_action(ca_id: str, request: Request, background_tasks: BackgroundTasks):
    admin_email = _require_admin(request)
    records = _load_ca()
    rec = _find_or_404(records, ca_id)
    if rec["status"] != "approved":
        raise HTTPException(400, f"Only an approved action can be reversed (current status: {rec['status']}).")
    rec["status"] = "reversed"
    _save_ca(records)
    _log_activity("corporate_action_reversed", admin_email, {"id": rec["id"]})

    background_tasks.add_task(_recalc_basket_buy_prices, rec["basketKey"])
    background_tasks.add_task(_refresh_saved_gains)
    _invalidate_prices(rec["nseCode"])
    return rec
