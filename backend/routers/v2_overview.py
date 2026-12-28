"""Data for the "New look" (v2) dashboard -- read-only.

Who sees the new look is set by V2_UI_USERS in the project's .env
(comma-separated login emails). Nobody else gets it, and nothing here
changes any data.

/api/v2/enabled   -> {"enabled": bool} for the logged-in user
/api/v2/overview  -> everything the new overview, basket pages, top index
                     strip and welcome animation read
/api/v2/parrva-returns -> PaRRVA-verified basket returns (the Comparison page's uploaded report)

It only combines data the app already has:
  * basket holdings + weights + CMP + return since buy: the same
    _fetch_all_webportal_baskets() feed the rest of the app uses
  * each stock's day move: NSE's end-of-day bhavcopy (close vs previous
    close, plus delivery %) from the same NSE archive host the app already
    uses for index closes -- no Yahoo, so it works while Yahoo rate-limits
  * index levels: NSE's daily ind_close_all file

"Day" = the latest NSE session in the archive (e.g. "18 Dec close"). If most
live CMPs have moved away from that close (market open, or closed today but
tonight's bhavcopy isn't out yet), moves are measured against it instead and
the session is labelled "live".
"""
import csv
import io
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from fastapi import APIRouter, HTTPException, Request

from routers.actual_portfolio_bridge import _fetch_all_webportal_baskets

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parents[2] / ".env")
except Exception:
    pass

router = APIRouter()

_IST = timezone(timedelta(hours=5, minutes=30))
_HDRS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
_ARCHIVE = "https://nsearchives.nseindia.com"

_INDEX_ORDER = [
    ("Nifty 50", "Nifty 50"),
    ("Nifty Midcap 150", "Midcap 150"),
    ("Nifty Smallcap 250", "Smallcap 250"),
    ("Nifty 500", "Nifty 500"),
    ("Nifty Microcap 250", "Microcap 250"),
    ("India VIX", "India VIX"),
]

_cache: dict = {}

# a basket that stores a holding under its company name instead of the NSE symbol
_CODE_ALIAS = {"AEROFLEX INDUSTRIES LTD": "AEROFLEX"}


def _v2_users() -> set:
    # V2_UI_TEST_USERS: extra accounts for local screenshot runs, added on top of .env's list
    # not set (e.g. on the live server) -> only the main admin (auth.ADMIN_EMAIL) gets the new look
    users = os.environ.get("V2_UI_USERS", "").strip()
    if not users:
        from auth import ADMIN_EMAIL
        users = ADMIN_EMAIL or ""
    raw = users + "," + os.environ.get("V2_UI_TEST_USERS", "")
    return {e.strip().lower() for e in raw.split(",") if e.strip()}


def _is_v2(request: Request) -> bool:
    user = (getattr(request.state, "user", None) or "").lower().strip()
    return bool(user) and user in _v2_users()


def _require_v2(request: Request) -> None:
    if not _is_v2(request):
        raise HTTPException(status_code=403, detail="The new look is not enabled for this account.")


def _num(s):
    s = (s or "").strip()
    if s in ("", "-"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _latest_archive(kind: str):
    """(session_date, rows) for the newest NSE file of `kind` within 8 days.
    Cached 15 min (the files only change once a day)."""
    hit = _cache.get(kind)
    if hit and time.time() - hit[0] < 900:
        return hit[1], hit[2]
    today = datetime.now(_IST).date()
    for back in range(0, 9):
        d = today - timedelta(days=back)
        if d.weekday() >= 5:
            continue
        ds = d.strftime("%d%m%Y")
        url = (f"{_ARCHIVE}/products/content/sec_bhavdata_full_{ds}.csv" if kind == "bhav"
               else f"{_ARCHIVE}/content/indices/ind_close_all_{ds}.csv")
        try:
            r = requests.get(url, headers=_HDRS, timeout=15)
        except Exception:
            continue
        if r.status_code != 200 or len(r.text) < 200:
            continue
        rows = list(csv.reader(io.StringIO(r.text)))
        if len(rows) < 2:
            continue
        head = [h.strip() for h in rows[0]]
        data = [dict(zip(head, [c.strip() for c in row])) for row in rows[1:] if row]
        _cache[kind] = (time.time(), d, data)
        return d, data
    return (hit[1], hit[2]) if hit else (None, [])


def _bhav_map():
    d, rows = _latest_archive("bhav")
    out = {}
    for r in rows:
        if r.get("SERIES") not in ("EQ", "BE", "BZ", "SM", "ST"):
            continue
        sym = (r.get("SYMBOL") or "").upper()
        close, prev = _num(r.get("CLOSE_PRICE")), _num(r.get("PREV_CLOSE"))
        if not sym or not close:
            continue
        if sym in out and out[sym]["series"] == "EQ":
            continue
        out[sym] = {"close": close, "prev": prev, "deliv": _num(r.get("DELIV_PER")),
                    "series": r.get("SERIES"),
                    "open": _num(r.get("OPEN_PRICE")), "high": _num(r.get("HIGH_PRICE")), "low": _num(r.get("LOW_PRICE")),
                    "avg": _num(r.get("AVG_PRICE")), "vol": _num(r.get("TTL_TRD_QNTY")),
                    "turnoverLacs": _num(r.get("TURNOVER_LACS")), "trades": _num(r.get("NO_OF_TRADES")),
                    "delivQty": _num(r.get("DELIV_QTY"))}
    return d, out


def _indices():
    d, rows = _latest_archive("index")
    by = {(r.get("Index Name") or "").strip().lower(): r for r in rows}
    out = []
    for full, short in _INDEX_ORDER:
        r = by.get(full.lower())
        if not r:
            continue
        chg = _num(r.get("Change(%)"))
        out.append({"key": short, "label": short, "name": full,
                    "price": _num(r.get("Closing Index Value")),
                    "dayPct": (chg / 100.0) if chg is not None else None,
                    "pe": _num(r.get("P/E"))})
    return d, out


def _market_open_now() -> bool:
    n = datetime.now(_IST)
    if n.weekday() >= 5:
        return False
    m = n.hour * 60 + n.minute
    return 9 * 60 + 15 <= m <= 15 * 60 + 30


@router.get("/api/v2/enabled")
def v2_enabled(request: Request):
    return {"enabled": _is_v2(request)}


def _nice_date(iso):
    try:
        return datetime.strptime(iso, "%Y-%m-%d").strftime("%d %b %Y").lstrip("0")
    except (TypeError, ValueError):
        return iso


@router.get("/api/v2/parrva-returns")
def v2_parrva_returns(request: Request):
    """PaRRVA-verified basket returns (percent) from the report last uploaded on
    the Comparison page (PaRRVA Verified Returns tab) -- one source for both, so
    uploading a new report updates the cover too. Only our own baskets; all of
    them, never a selection (SEBI)."""
    _require_v2(request)
    from routers.actual_portfolio_bridge import _WP_BASKET_LABELS
    from routers.parrva import _DATA_FILE, _KEY
    from common import pg_store as _pg
    data = _pg.load_json(_KEY, _DATA_FILE, None) or {}
    by_name = {v: k for k, v in _WP_BASKET_LABELS.items()}
    by_name["Trends Triology"] = "Trends_Triology"   # reports parsed before the spelling fix
    returns, starts = {}, set()
    for p in data.get("portfolios") or []:
        key = by_name.get(p.get("basket") or "")
        ret = (p.get("metrics") or {}).get("return") or {}
        if not key or not ret:
            continue
        returns[key] = {k: v for k, v in ret.items() if v is not None}
        if p.get("inception"):
            starts.add(p["inception"])
    return {"asOf": _nice_date(data.get("asOn")) if data.get("asOn") else None,
            "inception": _nice_date(starts.pop()) if len(starts) == 1 else None,
            "returns": returns}


@router.get("/api/v2/overview")
def v2_overview(request: Request):
    _require_v2(request)
    baskets_raw = _fetch_all_webportal_baskets() or {}
    bhav_date, bhav = _bhav_map()
    idx_date, indices = _indices()
    today_ist = datetime.now(_IST).date()

    votes = moved = 0
    for b in baskets_raw.values():
        for h in b.get("holdings", []):
            bv = bhav.get(_CODE_ALIAS.get(h["code"], h["code"]))
            if bv and h.get("cmp"):
                votes += 1
                if abs(h["cmp"] - bv["close"]) / bv["close"] > 0.0005:
                    moved += 1
    # NSE's CLOSE_PRICE is a 30-min average, so CMPs never match it exactly --
    # only treat moves as "live" when a session can actually be newer than the
    # bhavcopy: market open now, or a weekday after open whose file isn't out yet.
    now_ist = datetime.now(_IST)
    session_may_be_newer = (now_ist.weekday() < 5 and now_ist.hour * 60 + now_ist.minute >= 9 * 60 + 15)
    live = (bool(bhav_date) and bhav_date < today_ist and session_may_be_newer
            and votes > 0 and moved / votes > 0.5)

    def stock_day(code, cmp_v):
        bv = bhav.get(code)
        if not bv:
            return (cmp_v or None), None, None
        if live and cmp_v:
            return cmp_v, (cmp_v / bv["close"] - 1), bv["deliv"]
        prev = bv["prev"]
        return bv["close"], ((bv["close"] / prev - 1) if prev else None), bv["deliv"]

    baskets, stocks = [], {}
    for key, b in baskets_raw.items():
        if key == "IPO_Recommendations":
            continue
        hs = []
        for h in b.get("holdings", []):
            code = _CODE_ALIAS.get(h["code"], h["code"])
            w = (h.get("allocation") or 0) / 100.0
            price, day, deliv = stock_day(code, h.get("cmp"))
            is_cash = code in ("LIQUIDCASE", "LIQUIDBEES") or "liquid" in (h.get("stock_name") or "").lower()
            if is_cash and day is None:
                day = 0.0
            row = {"code": code, "name": h.get("stock_name") or code, "wt": w, "price": price,
                   "dayPct": day, "deliv": deliv, "buyPrice": h.get("buy_price") or None,
                   "sinceBuy": (h.get("performance") / 100.0) if h.get("buy_price") else None,
                   "cash": is_cash}
            hs.append(row)
            s = stocks.setdefault(code, {"code": code, "name": row["name"], "price": price, "dayPct": day,
                                         "deliv": deliv, "cash": is_cash, "baskets": [], "wtSum": 0.0})
            s["baskets"].append({"key": key, "name": b.get("name", key), "wt": w, "sinceBuy": row["sinceBuy"], "buyPrice": row["buyPrice"]})
            s["wtSum"] += w
        hs.sort(key=lambda r: -r["wt"])
        tot_w = sum(r["wt"] for r in hs) or 1.0
        priced = [r for r in hs if r["dayPct"] is not None]
        day_pct = sum(r["wt"] * r["dayPct"] for r in priced) / tot_w if priced else None
        since = [r for r in hs if r["sinceBuy"] is not None]
        since_w = sum(r["wt"] for r in since) or 1.0
        since_pct = sum(r["wt"] * r["sinceBuy"] for r in since) / since_w if since else None
        baskets.append({
            "key": key, "name": b.get("name", key),
            "stocks": sum(1 for r in hs if not r["cash"]),
            "dayPct": day_pct, "sinceBuy": since_pct,
            "up": sum(1 for r in priced if r["dayPct"] > 0.0005 and not r["cash"]),
            "down": sum(1 for r in priced if r["dayPct"] < -0.0005 and not r["cash"]),
            "cashWt": sum(r["wt"] for r in hs if r["cash"]),
            "top": next((r["code"] for r in hs if not r["cash"]), None),
            "topWt": next((r["wt"] for r in hs if not r["cash"]), None),
            "holdings": hs,
        })

    n_b = len(baskets) or 1
    stock_list = []
    for s in stocks.values():
        s["wt"] = s.pop("wtSum") / n_b      # weight in an equal-weighted mix of all baskets
        s["contrib"] = (s["wt"] * s["dayPct"]) if s["dayPct"] is not None else None
        stock_list.append(s)
    stock_list.sort(key=lambda s: -s["wt"])

    day_vals = [b["dayPct"] for b in baskets if b["dayPct"] is not None]
    since_vals = [b["sinceBuy"] for b in baskets if b["sinceBuy"] is not None]
    real = [s for s in stock_list if not s["cash"]]
    session_date = today_ist if live else bhav_date
    return {
        "session": {
            "date": session_date.isoformat() if session_date else None,
            "live": bool(live),
            "marketOpen": _market_open_now(),
            "label": ("live" if _market_open_now() else "today, provisional") if live else (f"{bhav_date.day} {bhav_date.strftime('%b')} close" if bhav_date else "—"),
        },
        "indices": indices,
        "totals": {
            "baskets": len(baskets),
            "stocks": len(real),
            "dayPct": (sum(day_vals) / len(day_vals)) if day_vals else None,
            "sinceBuy": (sum(since_vals) / len(since_vals)) if since_vals else None,
            "up": sum(1 for s in real if (s["dayPct"] or 0) > 0.0005),
            "down": sum(1 for s in real if (s["dayPct"] or 0) < -0.0005),
        },
        "baskets": baskets,
        "stocks": stock_list,
    }


# ───────────────────────── /api/v2/flow (the "Market flow" page) ─────────────────────────
# Same holdings and day moves as /api/v2/overview, plus for each stock:
#   * NSE's industry classification (macro > sector > industry > basic industry), as
#     published on the stock's screener.in page (screener uses NSE's classification);
#   * market cap, P/E, 52-week high / low, ROCE, ROE from the same page;
#   * the last NSE session's open / high / low / volume / turnover / delivery (bhavcopy).
# The screener details are kept in backend/v2_stock_info.json and refreshed at most once a
# day, one stock every ~1.5 s, in a background thread -- the page never waits on it.
import html as _html
import json as _json
import re as _re
import threading as _threading

_INFO_FILE = Path(__file__).resolve().parents[1] / "v2_stock_info.json"
_INFO_TTL = 24 * 3600
_SCREENER_ALIAS = _CODE_ALIAS
_info_lock = _threading.Lock()
_info_busy = False


def _info_load() -> dict:
    try:
        return _json.loads(_INFO_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {"stocks": {}, "levels": {}}


def _info_save(d: dict) -> None:
    tmp = _INFO_FILE.with_suffix(".tmp")
    tmp.write_text(_json.dumps(d, indent=1, ensure_ascii=False), encoding="utf-8")
    tmp.replace(_INFO_FILE)


def _ratio_num(v):
    if not v:
        return None
    m = _re.search(r"-?[\d,]+(?:\.\d+)?", v)
    return float(m.group(0).replace(",", "")) if m else None


def _screener_stock(code: str) -> dict | None:
    sym = _SCREENER_ALIAS.get(code, code)
    r = requests.get(f"https://www.screener.in/company/{sym}/", headers=_HDRS, timeout=30)
    if r.status_code != 200:
        return None
    s = r.text
    d = {"at": time.time()}
    for m in _re.finditer(r'<a\s+href="/market/([A-Z0-9/]+)/"[^>]*?title="(Broad Industry|Industry)"\s*>\s*([^<]*?)\s*</a>', s):
        if m.group(2) == "Broad Industry":
            d["indPath"], d["ind"] = m.group(1), _html.unescape(m.group(3))
        else:
            d["basicPath"], d["basic"] = m.group(1), _html.unescape(m.group(3))
    m = _re.search(r'<span class="min-width-0 overflow-wrap-anywhere">([^<]*)</span>', s)
    d["name"] = _html.unescape(m.group(1)).strip() if m else None
    rat = {}
    for m in _re.finditer(r'<span class="name">\s*(.*?)\s*</span>\s*<span class="nowrap value">(.*?)</span>\s*</li>', s, _re.S):
        rat[_html.unescape(m.group(1)).strip()] = _re.sub(r"\s+", " ", _html.unescape(_re.sub(r"<[^>]+>", "", m.group(2)))).strip()
    hl = rat.get("High / Low") or ""
    hi, lo = (hl.split("/") + [None])[:2] if "/" in hl else (None, None)
    d.update(mcapCr=_ratio_num(rat.get("Market Cap")), pe=_ratio_num(rat.get("Stock P/E")),
             hi52=_ratio_num(hi), lo52=_ratio_num(lo), roce=_ratio_num(rat.get("ROCE")), roe=_ratio_num(rat.get("ROE")),
             divYield=_ratio_num(rat.get("Dividend Yield")), bookValue=_ratio_num(rat.get("Book Value")))
    return d


def _screener_level(path: str) -> str | None:
    """Name of a classification level, e.g. IN07 -> Industrials, IN07/IN0702 -> Capital Goods."""
    r = requests.get(f"https://www.screener.in/market/{path}/", headers=_HDRS, timeout=30)
    if r.status_code != 200:
        return None
    m = _re.search(r"<h1[^>]*>\s*([^<]+?)\s*</h1>", r.text)
    return _re.sub(r"\s+Companies$", "", _html.unescape(m.group(1)).strip()) if m else None


def _info_refresh(codes: list) -> None:
    global _info_busy
    try:
        data = _info_load()
        for code in codes:
            cur = data["stocks"].get(code)
            if cur and time.time() - cur.get("at", 0) < _INFO_TTL:
                continue
            try:
                got = _screener_stock(code)
            except Exception:
                got = None
            if got:
                data["stocks"][code] = {**(cur or {}), **{k: v for k, v in got.items() if v is not None}}
                parts = (got.get("indPath") or "").split("/")
                for i in (1, 2):
                    p = "/".join(parts[:i])
                    if p and p not in data["levels"]:
                        try:
                            nm = _screener_level(p)
                        except Exception:
                            nm = None
                        if nm:
                            data["levels"][p] = nm
                        time.sleep(1.5)
                with _info_lock:
                    _info_save(data)
            time.sleep(1.5)
    finally:
        _info_busy = False


def _info_for(codes: list) -> dict:
    global _info_busy
    data = _info_load()
    stale = [c for c in codes if time.time() - (data["stocks"].get(c) or {}).get("at", 0) >= _INFO_TTL]
    if stale and not _info_busy:
        _info_busy = True
        _threading.Thread(target=_info_refresh, args=(stale,), daemon=True).start()
    return data


@router.get("/api/v2/flow")
def v2_flow(request: Request):
    ov = v2_overview(request)          # checks access too
    bhav_date, bhav = _bhav_map()
    real = [s for s in ov["stocks"] if not s["cash"]]
    info = _info_for([s["code"] for s in real])
    levels = info.get("levels", {})
    out = []
    for s in real:
        i = info["stocks"].get(s["code"]) or {}
        b = bhav.get(_SCREENER_ALIAS.get(s["code"], s["code"])) or bhav.get(s["code"]) or {}
        parts = (i.get("indPath") or "").split("/")
        out.append({
            **s,
            "name": i.get("name") or s["name"],
            "macro": levels.get(parts[0]) if parts[0] else None,
            "sector": levels.get("/".join(parts[:2])) if len(parts) > 1 else None,
            "industry": i.get("ind"), "basic": i.get("basic"),
            "mcapCr": i.get("mcapCr"), "pe": i.get("pe"), "hi52": i.get("hi52"), "lo52": i.get("lo52"),
            "roce": i.get("roce"), "roe": i.get("roe"), "divYield": i.get("divYield"),
            "nse": {k: b.get(k) for k in ("prev", "open", "high", "low", "close", "avg", "vol", "turnoverLacs", "trades", "delivQty", "deliv")} if b else None,
        })
    missing = sum(1 for x in out if not x["industry"])
    return {**{k: ov[k] for k in ("session", "totals", "indices")},
            "baskets": [{"key": b["key"], "name": b["name"], "dayPct": b["dayPct"]} for b in ov["baskets"]],
            "nseDate": bhav_date.isoformat() if bhav_date else None,
            "infoMissing": missing, "infoRefreshing": _info_busy,
            "stocks": out}
