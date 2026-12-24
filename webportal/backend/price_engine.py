"""Multi-source live price fetching: Yahoo Finance chart API, NSE bhavcopy,
Screener.in HTML scrape, Google Finance scrape, market-cap/PE pipeline, and
portfolio PDF parsing. Also owns the in-memory live/mc-pe/nse-symbols caches
since they're only ever read/written by the functions in this module.

_nse_symbols_cache is read directly (via `import price_engine` + module attribute
access, not `from price_engine import _nse_symbols_cache`, since it's reassigned
here) by rebalance.py and portfolio_report.py.
"""
import asyncio
import csv
import io
import json
import os
import re
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from typing import Optional

import httpx
from fastapi import APIRouter, File, UploadFile
from pypdf import PdfReader

from config import YF_HEADERS, YF_SYMBOL_MAP, LIVE_TTL
from persistence import BASKET_DISPLAY_NAMES, _all_nse_codes, _load_portfolios
from _shared_http import SHARED_SSL_CONTEXT

router = APIRouter()

# ── Persistent Yahoo Finance cookie cache ─────────────────────────────────────
_YF_COOKIES: dict = {}

async def _refresh_yf_cookies():
    """Visit Yahoo Finance homepage to get fresh session cookies. Called at startup + on 401."""
    global _YF_COOKIES
    try:
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,follow_redirects=True, headers=YF_HEADERS, timeout=10.0) as c:
            r = await c.get("https://finance.yahoo.com/")
            _YF_COOKIES = dict(r.cookies)
            print(f"[YF] Session cookies refreshed ({len(_YF_COOKIES)} cookies)")
    except Exception as e:
        print(f"[YF] Cookie refresh failed: {e}")


# ─────────────────────────────────────────────────────────────────────────────
# In-memory live-data cache
# ─────────────────────────────────────────────────────────────────────────────

_live_cache: dict = {}
_live_cache_ts: float = 0.0
_live_cache_lock = asyncio.Lock()

_mc_pe_cache: dict = {}          # separate long-lived cache for MC + PE
_mc_pe_cache_ts: float = 0.0
_mc_pe_task_running: bool = False
_MC_PE_TTL = 6 * 3600            # refresh MC/PE every 6 hours

_nse_symbols_cache: list = []
_nse_symbols_ts: float = 0.0
_NSE_SYMBOLS_TTL = 24 * 3600  # refresh once per day




# ─────────────────────────────────────────────────────────────────────────────
# Source 1 — Yahoo Finance chart API: CMP + 1-month OHLC
# (No auth required; v7/quote returns 401 so we skip it)
# ─────────────────────────────────────────────────────────────────────────────

def _fetch_bhavcopy_prices(codes: list) -> dict:
    """Fetch EOD prices from NSE bhavcopy using requests with browser headers.
    NSE blocks pandas' urllib on cloud IPs — requests with proper headers works.
    """
    results: dict = {}
    code_set = set(c.upper() for c in codes)
    try:
        import pandas as pd
        import requests as _req
        import io
        from datetime import date, timedelta

        _headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.5",
            "Referer": "https://www.nseindia.com/",
        }

        for i in range(1, 7):
            d = (date.today() - timedelta(days=i))
            url = f"https://archives.nseindia.com/products/content/sec_bhavdata_full_{d.strftime('%d%m%Y')}.csv"
            try:
                r = _req.get(url, headers=_headers, timeout=15)
                if r.status_code != 200:
                    continue
                df = pd.read_csv(io.StringIO(r.text))
                if df is None or df.empty:
                    continue
                df.columns = [c.strip() for c in df.columns]
                df['SYMBOL'] = df['SYMBOL'].str.strip()
                match = df[df['SYMBOL'].isin(code_set)]
                for _, row in match.iterrows():
                    sym = row['SYMBOL']
                    def _f(col):
                        try: v = float(row.get(col, 0) or 0); return v if v > 0 else None
                        except: return None
                    close = _f('CLOSE_PRICE') or _f('LAST_PRICE')
                    if close:
                        results[sym] = {
                            "cmp":     close,
                            "close1M": close,
                            "open1M":  _f('OPEN_PRICE'),
                            "high1M":  _f('HIGH_PRICE'),
                            "low1M":   _f('LOW_PRICE'),
                        }
                if results:
                    print(f"[bhavcopy] Loaded {len(results)} prices from {d.strftime('%d-%m-%Y')}")
                    break
            except Exception as e:
                print(f"[bhavcopy] {d.strftime('%d-%m-%Y')}: {e}")
                continue
    except Exception:
        pass
    return results



# ─────────────────────────────────────────────────────────────────────────────
# Multi-tenure performance (1M/3M/6M/1Y/2Y/3Y/5Y)
# ─────────────────────────────────────────────────────────────────────────────
# For any tenure, the return is:
#   (CLOSE of the last fully-completed trading session)
#     vs
#   (OPEN of the first trading day of the window, i.e. `tenure` calendar days
#    before that last completed session)
# Today's bar is deliberately excluded even if Yahoo already has one for it --
# while the market is open (or freshly closed but not yet finalized upstream)
# that bar's OHLC is still live/provisional, so the "last trading session" is
# always the most recent bar strictly BEFORE today.
# One 5-year daily-bar fetch per stock covers every tenure at once, rather
# than one request per tenure.

_TENURE_DAYS = {"1M": 30, "3M": 91, "6M": 182, "1Y": 365, "2Y": 730, "3Y": 1095, "5Y": 1825}


# ── Corporate-action adjustment of Yahoo daily bars ──────────────────────────
# Yahoo often does NOT adjust its daily history for a fresh bonus/split (SBCL's
# 2:1 bonus, ex 24 Dec 2026: Yahoo still had the unadjusted ~Rs 937 bar a month
# back, and even put the /3 drop on 15 Dec instead of the 24th), so every
# "start of window" price before the drop was ~3x too high and SBCL showed
# -58% for 1M. For each APPROVED split/bonus on the Corporate Actions page we
# find the overnight drop in Yahoo's own bars (prior close / open within 15% of
# the factor, searched from 20 days before to 5 days after the ex-date) and
# divide every bar before it by the factor. If Yahoo has already adjusted its
# history there is no such drop, so nothing is changed -- never double-divided.
def _approved_ca_actions(code: str) -> list:
    """[(ex_date, factor)] for approved split/bonus records of `code`
    (one entry per distinct event, not per basket)."""
    try:
        import corporate_actions as _ca
        records = _ca._load_ca()
    except Exception:
        return []
    out = set()
    code = (code or "").upper()
    for r in records or []:
        if r.get("status") != "approved" or r.get("type") not in ("split", "bonus"):
            continue
        if (r.get("nseCode") or "").upper() != code:
            continue
        try:
            f = _ca._factor(r)
            ex = datetime.strptime(r["exDate"], "%d %b %Y").date()
        except Exception:
            continue
        if f > 1.05:
            out.add((ex, round(f, 6)))
    return sorted(out)


def _ca_divisors(code: str, ts: list, opens: list, closes: list) -> list:
    """Per-bar divisor (1.0 = untouched) that puts Yahoo bars on the
    post-corporate-action basis. `ts` are Yahoo bar timestamps (seconds)."""
    n = len(ts)
    div = [1.0] * n
    actions = _approved_ca_actions(code) if n > 1 else []
    for ex, f in actions:
        lo, hi = ex - timedelta(days=20), ex + timedelta(days=5)
        best, prev_close = None, None
        for i in range(n):
            o = opens[i] if i < len(opens) else None
            c = closes[i] if i < len(closes) else None
            d = datetime.fromtimestamp(ts[i], tz=timezone.utc).date()
            if prev_close and o and lo <= d <= hi:
                err = abs((prev_close / o) / f - 1)
                if err <= 0.15 and (best is None or err < best[1]):
                    best = (i, err)
            if c is not None:
                prev_close = c
        if best is not None:
            for j in range(best[0]):
                div[j] *= f
    return div


def _ca_adjust_quote(code: str, ts: list, q: dict) -> dict:
    """Yahoo `indicators.quote[0]` dict with open/high/low/close divided by
    _ca_divisors (None values kept as None)."""
    opens, closes = q.get("open") or [], q.get("close") or []
    div = _ca_divisors(code, ts or [], opens, closes)
    if all(d == 1.0 for d in div):
        return q
    out = dict(q)
    for k in ("open", "high", "low", "close"):
        arr = q.get(k) or []
        out[k] = [(v / div[i] if (v is not None and i < len(div)) else v) for i, v in enumerate(arr)]
    return out

_perf_cache: dict = {}          # code -> {time, data: {tenure: pct|None}}
_PERF_TTL = 12 * 3600           # 12h -- daily bars for past periods never change; only today's does

def _compute_tenure_performance(bars: list) -> dict:
    """`bars` is a list of (timestamp_seconds, open, close) sorted ascending by time."""
    result = {t: None for t in _TENURE_DAYS}
    if not bars:
        return result

    today = datetime.now(timezone.utc).date()
    completed = [b for b in bars if datetime.fromtimestamp(b[0], tz=timezone.utc).date() < today]
    if not completed:
        return result

    last_ts, _, last_close = completed[-1]
    if last_close is None:
        return result
    for tenure, days in _TENURE_DAYS.items():
        cutoff = last_ts - days * 86400
        start_bar = next((b for b in completed if b[0] >= cutoff), None)
        if start_bar is None:
            continue
        start_open = start_bar[1]
        if start_open is None or start_open <= 0:
            continue
        result[tenure] = (last_close - start_open) / start_open
    return result

async def _fetch_tenure_bars_for_symbol(sym: str, client: httpx.AsyncClient, code: str = "") -> list:
    url = ("https://query1.finance.yahoo.com/v8/finance/chart/"
           + urllib.parse.quote(sym) + "?interval=1d&range=5y")
    try:
        resp = await client.get(url, timeout=20.0)
        if resp.status_code != 200:
            return []
        r = (resp.json().get("chart") or {}).get("result") or []
        if not r:
            return []
        r = r[0]
        ts = r.get("timestamp") or []
        q  = ((r.get("indicators") or {}).get("quote") or [{}])[0]
        q  = _ca_adjust_quote(code or sym.split(".")[0].replace("-SM", ""), ts, q)
        opens  = q.get("open")  or []
        closes = q.get("close") or []
        bars = [(t, opens[i], closes[i]) for i, t in enumerate(ts)
                if i < len(opens) and i < len(closes) and opens[i] is not None and closes[i] is not None]
        bars.sort(key=lambda b: b[0])
        return bars
    except Exception:
        return []


async def _fetch_tenure_bars(code: str, client: httpx.AsyncClient) -> list:
    """5 years of daily (timestamp, open, close) bars for one NSE stock.
    Same symbol-resolution fallback as _fetch_yahoo_charts (the CMP/OHLC
    fetch): standard CODE.NS first, then CODE-SM.NS (NSE/BSE SME listings)
    if that returns nothing -- without this, an SME stock's CMP/OHLC would
    load fine while its multi-tenure Performance column stayed stuck at "-"
    forever, since only the primary .NS symbol was ever tried here."""
    sym = YF_SYMBOL_MAP.get(code, f"{code}.NS")
    bars = await _fetch_tenure_bars_for_symbol(sym, client, code)
    if not bars and sym.endswith(".NS") and code not in YF_SYMBOL_MAP:
        bars = await _fetch_tenure_bars_for_symbol(f"{code}-SM.NS", client, code)
    return bars

_ohlc_date_cache: dict = {}  # (code, date_str) -> {"time": ts, "data": dict|None}
_OHLC_DATE_TTL = 86400 * 7  # a past day's OHLC never changes -- cache a week


async def _fetch_ohlc_on_date_for_symbol(sym: str, date_str: str, client: httpx.AsyncClient) -> Optional[dict]:
    target = datetime.strptime(date_str, "%Y-%m-%d")
    period1 = int((target - timedelta(days=7)).timestamp())
    period2 = int((target + timedelta(days=7)).timestamp())
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}"
           f"?interval=1d&period1={period1}&period2={period2}")
    try:
        resp = await client.get(url, timeout=20.0)
        if resp.status_code != 200:
            return None
        r = (resp.json().get("chart") or {}).get("result") or []
        if not r:
            return None
        r = r[0]
        ts = r.get("timestamp") or []
        q = ((r.get("indicators") or {}).get("quote") or [{}])[0]
        opens, highs, lows, closes = q.get("open") or [], q.get("high") or [], q.get("low") or [], q.get("close") or []
        target_date = target.date()
        best = None
        for i, t in enumerate(ts):
            if i >= len(opens) or opens[i] is None:
                continue
            bar_date = datetime.utcfromtimestamp(t).date()
            if bar_date >= target_date and (best is None or bar_date < best[0]):
                best = (bar_date, {"open": opens[i], "high": highs[i] if i < len(highs) else None,
                                    "low": lows[i] if i < len(lows) else None,
                                    "close": closes[i] if i < len(closes) else None})
        if best is None:
            return None
        bar_date, ohlc = best
        ohlc["date"] = bar_date.isoformat()
        ohlc["requestedDate"] = date_str
        return ohlc
    except Exception:
        return None


async def fetch_ohlc_on_date(code: str, date_str: str) -> Optional[dict]:
    """OHLC for `code` on the nearest trading day on/after `date_str`
    (YYYY-MM-DD) -- handles the addition/removal date itself falling on a
    weekend/holiday, same as every other date-driven lookup in this app.
    `requestedDate` is kept alongside the real `date` so callers can show
    "priced as of" when they differ. Cached indefinitely (a past day's OHLC
    is immutable) since this backs the Stock Timing Insights UI, which can
    request the same handful of (code, date) pairs repeatedly."""
    cache_key = (code, date_str)
    cached = _ohlc_date_cache.get(cache_key)
    now = time.time()
    if cached and (now - cached["time"]) < _OHLC_DATE_TTL:
        return cached["data"]

    if not _YF_COOKIES:
        await _refresh_yf_cookies()
    sym = YF_SYMBOL_MAP.get(code, f"{code}.NS")
    async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
        follow_redirects=True,
        headers={**YF_HEADERS, "Referer": "https://finance.yahoo.com/", "Origin": "https://finance.yahoo.com"},
        cookies=_YF_COOKIES,
    ) as client:
        data = await _fetch_ohlc_on_date_for_symbol(sym, date_str, client)
        if data is None and sym.endswith(".NS") and code not in YF_SYMBOL_MAP:
            data = await _fetch_ohlc_on_date_for_symbol(f"{code}-SM.NS", date_str, client)

    _ohlc_date_cache[cache_key] = {"time": now, "data": data}
    return data


async def fetch_performance_batch(codes: list) -> dict:
    """{code: {tenure: pct|None}} for every code, using a 12h per-code cache."""
    now = time.time()
    result: dict = {}
    to_fetch: list = []
    for c in codes:
        cached = _perf_cache.get(c)
        if cached and (now - cached['time']) < _PERF_TTL:
            result[c] = cached['data']
        else:
            to_fetch.append(c)

    if not to_fetch:
        return result

    if not _YF_COOKIES:
        await _refresh_yf_cookies()

    sem = asyncio.Semaphore(15)

    async def _one(code: str, client: httpx.AsyncClient):
        async with sem:
            bars = await _fetch_tenure_bars(code, client)
            return code, _compute_tenure_performance(bars)

    async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
        follow_redirects=True,
        headers={**YF_HEADERS, "Referer": "https://finance.yahoo.com/", "Origin": "https://finance.yahoo.com"},
        cookies=_YF_COOKIES,
    ) as client:
        pairs = await asyncio.gather(*[_one(c, client) for c in to_fetch], return_exceptions=True)

    for item in pairs:
        if isinstance(item, Exception):
            continue
        code, perf = item
        _perf_cache[code] = {'time': now, 'data': perf}
        result[code] = perf

    return result


async def _fetch_yahoo_charts(codes: list) -> dict:
    """Fetch CMP and 1M OHLC for all codes via Yahoo Finance chart API.

    Handles three symbol variants automatically:
      1. Explicit override via YF_SYMBOL_MAP (e.g. BSE SME numeric codes)
      2. Standard NSE: CODE.NS
      3. NSE SME fallback: CODE-SM.NS (retried for any .NS that returns no data)
    """
    sem = asyncio.Semaphore(25)

    async def _one(sym: str, client: httpx.AsyncClient):
        async with sem:
            url = (
                "https://query1.finance.yahoo.com/v8/finance/chart/"
                + urllib.parse.quote(sym)
                + "?interval=1d&range=1mo"
            )
            try:
                return sym, await client.get(url, timeout=15.0)
            except Exception:
                return sym, None

    def _parse_resp(sym: str, resp, sym_to_code: dict):
        """Return (nse_code, data_dict) or (nse_code, None) on failure."""
        code = sym_to_code.get(sym, sym.split(".")[0].replace("-SM", "").upper())
        if resp is None or isinstance(resp, Exception):
            return code, None
        try:
            if resp.status_code != 200:
                return code, None
            r = (resp.json().get("chart") or {}).get("result") or []
            if not r:
                return code, None
            r     = r[0]
            meta  = r.get("meta") or {}
            q     = ((r.get("indicators") or {}).get("quote") or [{}])[0]
            q     = _ca_adjust_quote(code, r.get("timestamp") or [], q)
            opens = [v for v in (q.get("open") or []) if v is not None]
            highs = [v for v in (q.get("high") or []) if v is not None]
            lows  = [v for v in (q.get("low")  or []) if v is not None]
            cmp   = meta.get("regularMarketPrice")
            if not cmp:
                return code, None
            return code, {
                "cmp":     cmp,
                "close1M": cmp,
                "open1M":  opens[0]   if opens else None,
                "high1M":  max(highs) if highs else None,
                "low1M":   min(lows)  if lows  else None,
            }
        except Exception:
            return code, None

    # Build primary symbol list (use explicit map or default to .NS)
    sym_to_code: dict = {}
    primary_syms: list = []
    for c in codes:
        sym = YF_SYMBOL_MAP.get(c, f"{c}.NS")
        sym_to_code[sym] = c
        primary_syms.append(sym)

    # Refresh cookies if cache is empty
    if not _YF_COOKIES:
        await _refresh_yf_cookies()

    async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
        follow_redirects=True,
        headers={**YF_HEADERS, "Referer": "https://finance.yahoo.com/", "Origin": "https://finance.yahoo.com"},
        cookies=_YF_COOKIES,
        timeout=30.0,
    ) as client:
        pairs = await asyncio.gather(
            *[_one(sym, client) for sym in primary_syms],
            return_exceptions=True,
        )

    # If all failed (stale cookies), refresh and retry once
    results_check = [p for p in pairs if isinstance(p, tuple) and p[1] and getattr(p[1], 'status_code', 0) == 200]
    if not results_check and primary_syms:
        await _refresh_yf_cookies()
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
            follow_redirects=True,
            headers={**YF_HEADERS, "Referer": "https://finance.yahoo.com/", "Origin": "https://finance.yahoo.com"},
            cookies=_YF_COOKIES,
            timeout=30.0,
        ) as client:
            pairs = await asyncio.gather(
                *[_one(sym, client) for sym in primary_syms],
                return_exceptions=True,
            )

    data: dict = {}
    retry_codes: list = []
    for item in pairs:
        if isinstance(item, Exception):
            continue
        sym, resp = item
        code, d = _parse_resp(sym, resp, sym_to_code)
        if d:
            data[code] = d
        elif sym.endswith(".NS") and code not in YF_SYMBOL_MAP:
            # Standard .NS returned nothing — try SME variant next
            retry_codes.append(code)

    # Second pass: retry as NSE SME (CODE-SM.NS) for stocks that got no data
    if retry_codes:
        sm_map = {f"{c}-SM.NS": c for c in retry_codes}
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,follow_redirects=True, headers=YF_HEADERS, timeout=30.0) as client:
            sm_pairs = await asyncio.gather(
                *[_one(sym, client) for sym in sm_map],
                return_exceptions=True,
            )
        for item in sm_pairs:
            if isinstance(item, Exception):
                continue
            sym, resp = item
            code, d = _parse_resp(sym, resp, sm_map)
            if d:
                data[code] = d

    return data


# ─────────────────────────────────────────────────────────────────────────────
# Source 2 — Screener.in HTML scrape: Market Cap (Cr) + Stock P/E
# ─────────────────────────────────────────────────────────────────────────────

_MC_RE = re.compile(r'Market Cap.*?<span[^>]*class="[^"]*number[^"]*"[^>]*>([\d,.]+)</span>', re.DOTALL)
_PE_RE = re.compile(r'Stock P/E.*?<span[^>]*class="[^"]*number[^"]*"[^>]*>([\d,.]+)</span>',  re.DOTALL)


def _parse_screener_html(html: str) -> tuple:
    """Return (marketCapCr, peRatio) parsed from a Screener.in company page."""
    mc, pe = None, None
    mc_m = _MC_RE.search(html)
    pe_m = _PE_RE.search(html)
    if mc_m:
        try:
            mc = float(mc_m.group(1).replace(",", ""))
        except ValueError:
            pass
    if pe_m:
        try:
            pe = round(float(pe_m.group(1).replace(",", "")), 2)
        except ValueError:
            pass
    return mc, pe


_PROXY_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "*/*",
}


def _with_proxies(target: str) -> list:
    """Return proxy URL list — codetabs first (known to work), then fallbacks."""
    enc = urllib.parse.quote(target, safe="")
    return [
        f"https://api.codetabs.com/v1/proxy?quest={enc}",   # primary — works reliably
        target,                                              # direct fallback
        f"https://api.allorigins.win/raw?url={enc}",        # secondary fallback
        f"https://corsproxy.io/?{enc}",                     # tertiary fallback
    ]


async def _get_via_proxies(target: str, timeout: float = 13.0) -> Optional[str]:
    """Fetch target via codetabs proxy (primary), with fallback proxies only if codetabs
    fails with a network/timeout exception (not a valid HTTP error response)."""
    enc = urllib.parse.quote(target, safe="")
    codetabs_url = f"https://api.codetabs.com/v1/proxy?quest={enc}"

    # ── Primary: codetabs ──────────────────────────────────────────────
    try:
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
            follow_redirects=True, headers=_PROXY_HEADERS,
            timeout=httpx.Timeout(timeout, connect=timeout),
        ) as client:
            resp = await client.get(codetabs_url)
        if resp.status_code == 200 and resp.text.strip():
            return resp.text
        # A 404 means the page itself doesn't exist -- other routes won't help.
        # Anything else (codetabs' own 5xx, e.g. the 521 "origin down" it was
        # returning on 2026-12-24) is the PROXY failing, so fall through to the
        # direct fetch / other proxies instead of giving up. Returning None here
        # on every non-200 blanked Market Cap + PE for every stock.
        if resp.status_code == 404:
            return None
    except Exception:
        pass  # codetabs timed out or had a network error — try fallbacks

    # ── Fallbacks (reached when codetabs errored or answered non-200/404) ──
    fallbacks = [
        (target,                                              5.0),
        (f"https://api.allorigins.win/raw?url={enc}",        5.0),
        (f"https://corsproxy.io/?{enc}",                     4.0),
    ]
    for url, t in fallbacks:
        try:
            async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
                follow_redirects=True, headers=_PROXY_HEADERS,
                timeout=httpx.Timeout(t, connect=t),
            ) as client:
                resp = await client.get(url)
                # The direct site throttles a burst (all ~350 stocks at once)
                # with 429 -- wait and retry rather than dropping the stock.
                for attempt in range(3):
                    if resp.status_code != 429:
                        break
                    try:
                        wait = min(float(resp.headers.get("retry-after") or 0), 30.0)
                    except ValueError:
                        wait = 0.0
                    await asyncio.sleep(wait or 5.0 * (attempt + 1))
                    resp = await client.get(url)
            if resp.status_code == 200 and resp.text.strip():
                return resp.text
        except Exception:
            continue
    return None


async def _screener_search_url(code: str) -> Optional[str]:
    """Call Screener.in search API (via proxy waterfall) to resolve the correct company page URL."""
    target = f"https://www.screener.in/api/company/search/?q={urllib.parse.quote(code)}&v=1"
    text = await _get_via_proxies(target, timeout=13.0)
    if text:
        try:
            results = json.loads(text)
            if isinstance(results, list) and results and results[0].get("url"):
                return results[0]["url"]
        except Exception:
            pass
    return None


# ─────────────────────────────────────────────────────────────────────────────
# Source 3 — Google Finance HTML scrape: Market Cap + P/E ratio
# ─────────────────────────────────────────────────────────────────────────────

_GF_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


def _parse_google_finance_html(html: str) -> tuple:
    """Return (marketCapCr, peRatio) parsed from a Google Finance quote page.

    Google Finance (en-US) shows Indian stock market caps as ₹1.37T / ₹678B / ₹45M.
    Conversion: 1T INR = 100,000 Cr  |  1B INR = 100 Cr  |  1M INR = 0.1 Cr
    """
    mc, pe = None, None

    # Market cap — ₹ followed by number and T/B/M suffix
    for pat in (
        r'Market\s+cap[^<]{0,600}?₹\s*([\d.]+)\s*([TBM])\b',
        r'"Market cap"[^"]{0,300}?"₹([\d.]+)\s*([TBM])"',
    ):
        m = re.search(pat, html, re.DOTALL | re.IGNORECASE)
        if m:
            try:
                val    = float(m.group(1))
                suffix = m.group(2).upper()
                if   suffix == 'T': mc = round(val * 100_000)
                elif suffix == 'B': mc = round(val * 100)
                elif suffix == 'M': mc = max(1, round(val * 0.1))
                break
            except (ValueError, AttributeError):
                continue

    # P/E ratio — plain number near the "P/E ratio" label
    for pat in (
        r'P/E\s+ratio[^<]{0,600}?>([\d.]+)<',
        r'"P/E ratio"[^"]{0,200}?"([\d.]+)"',
    ):
        m = re.search(pat, html, re.DOTALL | re.IGNORECASE)
        if m:
            try:
                pe = round(float(m.group(1)), 2)
                break
            except ValueError:
                continue

    return mc, pe


# ─────────────────────────────────────────────────────────────────────────────
# Source 4 — NSE India API: Market Cap via issuedSize × price
#            (Individual-stock P/E is not exposed by this endpoint)
# ─────────────────────────────────────────────────────────────────────────────

_NSE_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.nseindia.com",
    "X-Requested-With": "XMLHttpRequest",
}


# ─────────────────────────────────────────────────────────────────────────────
# Portfolio PDF parsing — password-protected report upload
# ─────────────────────────────────────────────────────────────────────────────

# Set PORTFOLIO_PDF_PASSWORD in backend/.env -- the broker sends portfolio
# reports as a password-protected PDF, and this decrypts it on upload.
# No real value is baked into source; if unset, decryption fails with a
# clear "PDF decryption failed" error at upload time instead of silently
# using a credential anyone reading the code could see.
_R = os.environ.get("PORTFOLIO_PDF_PASSWORD", "").encode()

_PDF_SECTIONS = {
    "additions":                       "addition",
    "increase in weight allocation":   "increase",
    "removals":                        "removal",
    "decrease in weight allocation":   "decrease",
    "no change in weight allocation":  "no_change",
}

_HOLDING_TYPES = [
    "Large & Mid Cap", "Large and Mid Cap",
    "Largecap", "Large Cap", "Midcap", "Mid Cap",
    "Smallcap", "Small Cap", "Microcap", "Micro Cap",
    "Flexicap", "Flex Cap", "Multicap", "Multi Cap",
]

_NAME_STRIP = re.compile(
    r'\b(ltd|limited|pvt|private|inc|corp|corporation|enterprises|industries|co)\b\.?',
    re.IGNORECASE,
)


def _norm_name(name: str) -> str:
    return re.sub(r'\s+', ' ', _NAME_STRIP.sub('', name.lower())).strip()


def _parse_portfolio_pdf(raw: bytes) -> list:
    """Decrypt and parse portfolio PDF; return list of section entries."""
    reader = PdfReader(io.BytesIO(raw))
    if reader.is_encrypted:
        if not reader.decrypt(_R.decode()):
            raise ValueError("PDF decryption failed")

    full_text = "\n".join(page.extract_text() or "" for page in reader.pages)

    entries = []
    current = None
    for line in full_text.splitlines():
        line = line.strip()
        if not line:
            continue
        ll = line.lower()

        # Detect section header
        for hdr, stype in _PDF_SECTIONS.items():
            if hdr in ll:
                current = stype
                break
        else:
            if not current:
                continue
            if "holding type" in ll or ll.startswith("weightage"):
                continue

            # Extract first percentage (= new weight)
            wm = re.search(r'(\d+(?:\.\d+)?)\s*%', line)
            if not wm:
                continue
            new_weight = float(wm.group(1))

            # Find and remove holding type to isolate company name
            holding = "Equity"
            name_part = line
            for ht in sorted(_HOLDING_TYPES, key=len, reverse=True):
                if ht.lower() in ll:
                    holding = ht
                    idx = ll.index(ht.lower())
                    name_part = line[:idx]
                    break
            else:
                name_part = re.sub(r'\d+(?:\.\d+)?\s*%.*', '', name_part)

            company = name_part.strip().rstrip('-').strip()
            if company and len(company) > 2:
                entries.append({
                    "section":     current,
                    "companyName": company,
                    "holdingType": holding,
                    "newWeight":   new_weight,
                })

    return entries


def _resolve_nse(company: str, portfolio: list, symbols: list) -> Optional[str]:
    """Map company name → NSE code: portfolio match → symbols exact → symbols partial.

    Confirmed live 2026-10-31 that this silently resolved to the WRONG real
    company: _norm_name() strips "industries"/"enterprises"/"ltd"/etc as
    noise words, so "Aeroflex Industries Ltd" and "Aeroflex Enterprises
    Ltd" -- two distinct, real, NSE-listed companies -- both normalize to
    the identical "aeroflex", making even the "exact match" step genuinely
    ambiguous, not just the partial-match step. The caller (rebalance.py)
    has no manual-resolution fallback -- whatever this returns is used
    directly as the stock's nseCode with no human review, so a wrong-but-
    plausible-looking guess was silently fetching a completely different
    company's price/data under our own holding's name. Every step now
    requires its match to be UNIQUE (one single distinct NSE code) --
    multiple genuine candidates returns None (ambiguous) rather than
    picking whichever happened to come first in `symbols`, so the caller's
    own already-existing None-handling (falls back to the raw name as an
    obviously-invalid code) makes the failure visible and correctable
    instead of silently wrong."""
    norm = _norm_name(company)
    # 1. Existing portfolio
    portfolio_matches = {s["nseCode"] for s in portfolio if _norm_name(s.get("securityName", "")) == norm}
    if len(portfolio_matches) == 1:
        return next(iter(portfolio_matches))
    if len(portfolio_matches) > 1:
        return None
    # 2. NSE symbols exact
    exact_matches = {sym["symbol"] for sym in symbols if _norm_name(sym["name"]) == norm}
    if len(exact_matches) == 1:
        return next(iter(exact_matches))
    if len(exact_matches) > 1:
        return None
    # 3. NSE symbols partial (only for names ≥6 chars to avoid false positives)
    if len(norm) >= 6:
        partial_matches = {
            sym["symbol"] for sym in symbols
            if (sn := _norm_name(sym["name"])) and (norm in sn or sn in norm)
        }
        if len(partial_matches) == 1:
            return next(iter(partial_matches))
    return None


async def _fetch_yahoo_mc_pe(code: str) -> tuple:
    """Fetch Market Cap (Cr) and trailing PE from Yahoo Finance quoteSummary."""
    try:
        url = (
            f"https://query1.finance.yahoo.com/v10/finance/quoteSummary/{code}.NS"
            "?modules=summaryDetail"
        )
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
            follow_redirects=True, headers=YF_HEADERS, timeout=10.0
        ) as client:
            resp = await client.get(url)
        if resp.status_code == 200:
            sd = (
                ((resp.json().get("quoteSummary") or {}).get("result") or [{}])[0]
                .get("summaryDetail") or {}
            )
            mc_raw = (sd.get("marketCap") or {}).get("raw")
            pe_raw = (sd.get("trailingPE") or {}).get("raw")
            mc = round(mc_raw / 1e7) if mc_raw else None
            pe = round(pe_raw, 1) if pe_raw else None
            return mc, pe
    except Exception:
        pass
    return None, None


async def _try_nse_mc(code: str) -> Optional[int]:
    """Compute Market Cap (Cr) from NSE India: lastPrice × issuedSize / 1e7."""
    try:
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
            follow_redirects=True, timeout=15.0,
            headers={"User-Agent": _NSE_HEADERS["User-Agent"],
                     "Accept": "text/html,application/xhtml+xml"},
        ) as client:
            await client.get("https://www.nseindia.com", timeout=10.0)
            resp = await client.get(
                f"https://www.nseindia.com/api/quote-equity?symbol={code}",
                headers=_NSE_HEADERS, timeout=12.0,
            )
        if resp.status_code != 200:
            return None
        data   = resp.json()
        price  = ((data.get("priceInfo") or {}).get("lastPrice")
                  or (data.get("priceInfo") or {}).get("close"))
        issued = (data.get("metadata") or {}).get("issuedSize")
        if price and issued:
            return round(float(price) * float(issued) / 1e7)
    except Exception:
        pass
    return None


# ─────────────────────────────────────────────────────────────────────────────
# Combined MC + PE fetch — Screener → Google Finance → Yahoo Finance → NSE India
# ─────────────────────────────────────────────────────────────────────────────

async def _fetch_mc_pe_one(code: str, sem: asyncio.Semaphore) -> tuple:
    """
    Fetch Market Cap (Cr) and P/E for one stock. Source order (strict):
    1. Screener.in   — HTML scrape; most accurate for Indian stocks
    2. Google Finance — fallback if Screener fails/missing
    3. Yahoo Finance  — quoteSummary; fallback if Google fails
    4. NSE India      — last resort; MC only (no PE)
    """
    async with sem:
        mc, pe = None, None

        # ── 1. Screener.in (proxy waterfall) ─────────────────────────────
        # Try direct URL first (fast for most stocks); only fall back to
        # Search API if direct URLs don't have top-ratios (mismatched slug).
        try:
            for target in [
                f"https://www.screener.in/company/{code}/consolidated/",
                f"https://www.screener.in/company/{code}/",
            ]:
                if mc is not None and pe is not None:
                    break
                html = await _get_via_proxies(target, timeout=13.0)
                if html and "top-ratios" in html:
                    sc_mc, sc_pe = _parse_screener_html(html)
                    if sc_mc is not None and mc is None:
                        mc = round(sc_mc)
                    if sc_pe is not None and pe is None:
                        pe = sc_pe

            # Fallback: slug mismatch — resolve via Search API
            if (mc is None or pe is None):
                company_url = await _screener_search_url(code)
                if company_url:
                    html = await _get_via_proxies(
                        f"https://www.screener.in{company_url}", timeout=13.0
                    )
                    if html and "top-ratios" in html:
                        sc_mc, sc_pe = _parse_screener_html(html)
                        if sc_mc is not None and mc is None:
                            mc = round(sc_mc)
                        if sc_pe is not None and pe is None:
                            pe = sc_pe
        except Exception:
            pass

        if mc is not None and pe is not None:
            return code, {"marketCapCr": mc, "peRatio": pe}

        # ── 2. Google Finance ─────────────────────────────────────────────
        try:
            async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
                follow_redirects=True, headers=_GF_HEADERS, timeout=12.0
            ) as client:
                resp = await client.get(
                    f"https://www.google.com/finance/quote/{code}:NSE",
                    timeout=12.0,
                )
            if resp.status_code == 200:
                gf_mc, gf_pe = _parse_google_finance_html(resp.text)
                if mc is None and gf_mc is not None:
                    mc = gf_mc
                if pe is None and gf_pe is not None:
                    pe = gf_pe
        except Exception:
            pass

        if mc is not None and pe is not None:
            return code, {"marketCapCr": mc, "peRatio": pe}

        # ── 3. Yahoo Finance ──────────────────────────────────────────────
        if mc is None or pe is None:
            yf_mc, yf_pe = await _fetch_yahoo_mc_pe(code)
            if mc is None and yf_mc is not None:
                mc = yf_mc
            if pe is None and yf_pe is not None:
                pe = yf_pe

        if mc is not None and pe is not None:
            return code, {"marketCapCr": mc, "peRatio": pe}

        # ── 4. NSE India (market cap only) ────────────────────────────────
        if mc is None:
            nse_mc = await _try_nse_mc(code)
            if nse_mc is not None:
                mc = nse_mc

        return code, ({"marketCapCr": mc, "peRatio": pe} if (mc is not None or pe is not None) else {})


async def _fetch_screener_batch(codes: list) -> dict:
    """Fetch Market Cap and PE for all codes using cascade: Screener → Google → NSE."""
    sem     = asyncio.Semaphore(10)
    results = await asyncio.gather(
        *[_fetch_mc_pe_one(c, sem) for c in codes],
        return_exceptions=True,
    )
    data: dict = {}
    for r in results:
        if isinstance(r, Exception):
            continue
        code, metrics = r
        if metrics:
            data[code] = metrics
    return data


# ─────────────────────────────────────────────────────────────────────────────
# Combined batch fetch — both sources in parallel, cached 15 min
# ─────────────────────────────────────────────────────────────────────────────

async def _mc_pe_background_refresh() -> None:
    """Fetch MC+PE for all stocks in background; patches live cache when done."""
    global _mc_pe_cache, _mc_pe_cache_ts, _mc_pe_task_running
    _mc_pe_task_running = True
    try:
        codes = _all_nse_codes()
        sem   = asyncio.Semaphore(10)
        results = await asyncio.gather(
            *[_fetch_mc_pe_one(c, sem) for c in codes],
            return_exceptions=True,
        )
        fresh: dict = {}
        for r in results:
            if isinstance(r, Exception):
                continue
            code, metrics = r
            if metrics:
                fresh[code] = metrics
        # Second, gentler pass for whatever the first burst missed (sources
        # throttle a few hundred near-simultaneous requests).
        missing = [c for c in codes if c not in fresh]
        if missing:
            await asyncio.sleep(30)
            sem2 = asyncio.Semaphore(3)
            for r in await asyncio.gather(*[_fetch_mc_pe_one(c, sem2) for c in missing],
                                          return_exceptions=True):
                if not isinstance(r, Exception) and r[1]:
                    fresh[r[0]] = r[1]
        _mc_pe_cache    = fresh
        _mc_pe_cache_ts = time.time()
        # Patch the live cache so current page loads see the new MC/PE immediately
        async with _live_cache_lock:
            for code, metrics in fresh.items():
                if code in _live_cache:
                    _live_cache[code].update(metrics)
    except Exception:
        pass
    finally:
        _mc_pe_task_running = False


_live_refresh_task = None   # asyncio.Task | None — background Yahoo refresh


async def _refresh_live_cache() -> None:
    """Background task: refresh Yahoo price data and update _live_cache in-place."""
    global _live_cache, _live_cache_ts, _mc_pe_task_running, _live_refresh_task
    try:
        codes = _all_nse_codes()
        mc_pe_cold = not _mc_pe_cache or (time.time() - _mc_pe_cache_ts) >= _MC_PE_TTL
        try:
            yahoo_data = await _fetch_yahoo_charts(codes)
        except Exception:
            yahoo_data = {}
        if mc_pe_cold and not _mc_pe_task_running:
            asyncio.create_task(_mc_pe_background_refresh())
        data: dict = {}
        for code in codes:
            yf = yahoo_data.get(code, {}) if isinstance(yahoo_data, dict) else {}
            sc = _mc_pe_cache.get(code, {})
            data[code] = {
                "cmp":         yf.get("cmp"),
                "close1M":     yf.get("close1M"),
                "open1M":      yf.get("open1M"),
                "high1M":      yf.get("high1M"),
                "low1M":       yf.get("low1M"),
                "marketCapCr": sc.get("marketCapCr"),
                "peRatio":     sc.get("peRatio"),
            }
        async with _live_cache_lock:
            _live_cache    = data
            _live_cache_ts = time.time()
    finally:
        _live_refresh_task = None


def invalidate_price_caches(code: str) -> None:
    """Called after a corporate action is approved/reversed: drop `code`'s
    cached multi-tenure returns and mark the live (1M) cache stale, so both
    are recomputed with/without the adjustment on the next request instead of
    up to 12h later."""
    global _live_cache_ts
    _perf_cache.pop((code or "").upper(), None)
    _live_cache_ts = 0.0


async def fetch_live_batch() -> dict:
    """
    Stale-while-revalidate: serve the cached result immediately if it exists,
    and kick off a background refresh whenever the TTL has expired.
    - Cold start (no cache): awaits the refresh directly (~5-10s Yahoo fetch).
    - Warm cache (within TTL): returns instantly, no background work needed.
    - Stale cache (TTL expired): returns stale data NOW, refreshes in background.
    """
    global _live_refresh_task

    async with _live_cache_lock:
        age = time.time() - _live_cache_ts
        cache_warm = bool(_live_cache) and age < LIVE_TTL
        cache_stale = bool(_live_cache) and age >= LIVE_TTL

    if cache_warm:
        return _live_cache

    if cache_stale:
        # Serve stale immediately; start background refresh if not already running
        if _live_refresh_task is None or _live_refresh_task.done():
            _live_refresh_task = asyncio.create_task(_refresh_live_cache())
        return _live_cache

    # Cache is empty (cold start) — must wait for the first fetch
    if _live_refresh_task is None or _live_refresh_task.done():
        _live_refresh_task = asyncio.create_task(_refresh_live_cache())
    await _live_refresh_task
    return _live_cache


# ─────────────────────────────────────────────────────────────────────────────
# Single-stock lookup (used when a stock isn't found in the batch cache)
# ─────────────────────────────────────────────────────────────────────────────

async def fetch_live_single(nse_code: str, skip_mc_pe: bool = False) -> Optional[dict]:
    """
    `skip_mc_pe` short-circuits the Market Cap + PE cascade (Screener.in →
    Google Finance → NSE India, each with a 12-13s timeout) for callers that
    only need CMP/OHLC and would otherwise pay that latency for fields they
    throw away -- e.g. the what-if simulator's "Add Hypothetical Stock" flow.
    """
    code   = nse_code.strip().upper()
    sym    = f"{code}.NS"

    async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,follow_redirects=True, headers=YF_HEADERS, timeout=12.0) as yf_client:
        chart_resp = await asyncio.gather(
            yf_client.get(
                "https://query1.finance.yahoo.com/v8/finance/chart/"
                + urllib.parse.quote(sym) + "?interval=1d&range=1mo"
            ),
            return_exceptions=True,
        )
    chart_resp = chart_resp[0]

    result: dict = {}

    # CMP + OHLC from Yahoo chart
    if not isinstance(chart_resp, Exception) and chart_resp.status_code == 200:
        try:
            r = (chart_resp.json().get("chart") or {}).get("result") or [None]
            r = r[0]
            if r:
                meta  = r.get("meta") or {}
                q     = ((r.get("indicators") or {}).get("quote") or [{}])[0]
                q     = _ca_adjust_quote(code, r.get("timestamp") or [], q)
                opens = [v for v in (q.get("open") or []) if v is not None]
                highs = [v for v in (q.get("high") or []) if v is not None]
                lows  = [v for v in (q.get("low")  or []) if v is not None]
                cmp   = meta.get("regularMarketPrice")
                if cmp:
                    result.update({
                        "cmp":     cmp,
                        "close1M": cmp,
                        "open1M":  opens[0]   if opens else None,
                        "high1M":  max(highs) if highs else None,
                        "low1M":   min(lows)  if lows  else None,
                    })
        except Exception:
            pass

    if skip_mc_pe:
        return result or None

    # Market Cap + PE — cascade: Screener.in → Google Finance → NSE India
    sem = asyncio.Semaphore(1)
    _, metrics = await _fetch_mc_pe_one(code, sem)
    result.update(metrics)

    return result or None


# ─────────────────────────────────────────────────────────────────────────────
# NSE equity symbol list — fetched from NSE archives CSV, cached 24 h
# ─────────────────────────────────────────────────────────────────────────────

def _fetch_nse_symbols_from_local_db() -> list:
    """
    Fallback source: the main backend's `nse_stocks` table (already
    populated separately, see tools/sync_nse.py). Reads through SQLAlchemy
    against whatever DATABASE_URL the main backend is actually configured
    with (SQLite locally, Postgres or anything else in production) -- this
    used to open backend/portfolio.db directly via a raw sqlite3 connection
    and simply gave up (returned []) the moment DATABASE_URL pointed
    anywhere else, which would have silently emptied out this fallback
    right when it's needed most (see the "frequently blocked" note below).

    Deliberately does NOT `import database` (backend/database.py) to get at
    it -- that module's default DATABASE_URL is `sqlite:///./portfolio.db`,
    a path resolved relative to the process's CURRENT WORKING DIRECTORY at
    import time, not to database.py's own file location. run.py starts this
    app as its own process with cwd=webportal/backend, so importing that
    module from here would silently open (or even create) the wrong, empty
    portfolio.db in webportal/backend instead of the real one in backend/ --
    building our own throwaway engine from the same DATABASE_URL sidesteps
    that entirely, for either backend.
    """
    db_url = os.environ.get("DATABASE_URL", "").strip()
    if not db_url:
        backend_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'backend')
        db_path = os.path.join(backend_dir, 'portfolio.db')
        if not os.path.isfile(db_path):
            return []
        db_url = f"sqlite:///{db_path}"
    try:
        from sqlalchemy import create_engine, text
        engine = create_engine(db_url)
        try:
            with engine.connect() as conn:
                rows = conn.execute(text("SELECT code, name FROM nse_stocks")).fetchall()
            return [{"symbol": code, "name": name} for code, name in rows if code and name]
        finally:
            engine.dispose()
    except Exception:
        return []

async def _fetch_nse_symbols() -> list:
    """Fetch all NSE-listed equity symbols + company names from NSE archives CSV."""
    global _nse_symbols_cache, _nse_symbols_ts

    if _nse_symbols_cache and (time.time() - _nse_symbols_ts) < _NSE_SYMBOLS_TTL:
        return _nse_symbols_cache

    url = "https://archives.nseindia.com/content/equities/EQUITY_L.csv"
    try:
        async with httpx.AsyncClient(
            verify=SHARED_SSL_CONTEXT,
            follow_redirects=True, timeout=30.0,
            headers={"User-Agent": YF_HEADERS["User-Agent"], "Accept": "text/csv,*/*"},
        ) as client:
            resp = await client.get(url, timeout=25.0)

        if resp.status_code == 200:
            reader = csv.reader(io.StringIO(resp.text))
            next(reader, None)          # skip header row
            symbols = []
            for row in reader:
                if len(row) >= 2:
                    sym  = row[0].strip()
                    name = row[1].strip()
                    if sym and name:
                        symbols.append({"symbol": sym, "name": name})
            if symbols:
                _nse_symbols_cache = symbols
                _nse_symbols_ts    = time.time()
                return symbols
    except Exception:
        pass

    # NSE's archives CSV is frequently blocked by its own bot-protection on
    # cloud IPs (Akamai edge block, independent of headers/retries) -- fall
    # back to the local DB copy rather than leaving the autocomplete empty.
    local_symbols = _fetch_nse_symbols_from_local_db()
    if local_symbols:
        _nse_symbols_cache = local_symbols
        _nse_symbols_ts    = time.time()
        return local_symbols

    return _nse_symbols_cache   # return stale cache on failure


# ─────────────────────────────────────────────────────────────────────────────
# Endpoints
# ─────────────────────────────────────────────────────────────────────────────

@router.get("/health")
async def health():
    return {"status": "ok"}


@router.get("/api/baskets")
async def get_baskets():
    return BASKET_DISPLAY_NAMES


@router.get("/api/basket-stock-map")
async def get_basket_stock_map():
    """{basketKey: [nseCode, ...]} for every basket -- powers cross-basket
    stock search ("which other baskets hold this stock") and the basket
    overlap % panel in the frontend. Read-only, no admin gate.

    Only counts stocks with a POSITIVE allocation -- a basket's stock list
    can carry old, fully-sold-out entries at 0% allocation indefinitely
    (never cleaned out), and those aren't real current holdings, so they'd
    silently inflate the stock count and overlap denominator. IPO_Recommendations
    is a watchlist with no allocation concept at all (every entry is legitimately
    0%), so it's exempted from the filter -- every entry there counts.
    """
    portfolios = _load_portfolios()
    return {
        key: sorted({
            s["nseCode"] for s in portfolios.get(key, [])
            if s.get("nseCode") and (key == "IPO_Recommendations" or (s.get("allocation") or 0) > 0)
        })
        for key in BASKET_DISPLAY_NAMES
    }


@router.get("/api/basket-weight-map")
async def get_basket_weight_map():
    """{basketKey: {nseCode: allocation}} for every basket -- powers the
    weight-based basket-overlap panel (as opposed to basket-stock-map's
    plain code list, used for the stock-count overlap panel). Allocation
    is the raw 0-1 fraction. Unlike basket-stock-map, no positive-allocation
    filter is needed here -- a 0%/stale entry just contributes 0 to any
    weighted sum, so it's harmless to leave in."""
    portfolios = _load_portfolios()
    return {
        key: {
            s["nseCode"]: (s.get("allocation") or 0)
            for s in portfolios.get(key, [])
            if s.get("nseCode")
        }
        for key in BASKET_DISPLAY_NAMES
    }


@router.post("/api/debug/pdf-text")
async def debug_pdf_text(file: UploadFile = File(...)):
    """Return raw text extracted from the PDF (for debugging only)."""
    raw = await file.read()
    reader = PdfReader(io.BytesIO(raw))
    if reader.is_encrypted:
        reader.decrypt(_R.decode())
    pages = []
    for i, page in enumerate(reader.pages):
        pages.append({"page": i + 1, "text": page.extract_text() or ""})
    return {"pages": pages}


@router.get("/api/debug/mcpe")
async def debug_mcpe():
    return {
        "mc_pe_cache_size": len(_mc_pe_cache),
        "mc_pe_task_running": _mc_pe_task_running,
        "mc_pe_cache_age_s": round(time.time() - _mc_pe_cache_ts, 1) if _mc_pe_cache_ts else None,
        "live_cache_size": len(_live_cache),
        "live_cache_age_s": round(time.time() - _live_cache_ts, 1) if _live_cache_ts else None,
        "sample": {k: _mc_pe_cache[k] for k in list(_mc_pe_cache.keys())[:5]} if _mc_pe_cache else {},
    }


@router.get("/api/nse-symbols")
async def get_nse_symbols():
    """Return full NSE equity symbol list for autocomplete (cached 24 h)."""
    return await _fetch_nse_symbols()

