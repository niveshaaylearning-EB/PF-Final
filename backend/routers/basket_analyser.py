"""Basket analyser (Research): our baskets against any mutual fund or PMS
strategy, using only public data.

Sources
  * our baskets  -- the webportal's daily index history (same feed as the rest
                    of the app); the NIFTY Smallcap 100 line that comes with it
                    is offered as an index too
  * mutual funds -- every AMFI scheme's full daily NAV history via mfapi.in
  * PMS          -- APMI (Association of Portfolio Managers in India): the
                    monthly performance table of every strategy (TWRR, after
                    fees and expenses, returns over 1 year annualised), each
                    strategy's "IA insight" page (benchmark, inception, fees,
                    manager, turnover, last 13 months vs benchmark) and its
                    month-by-month figures back to when APMI started publishing
                    them (2023). Past months never change, so they are stored
                    once (Postgres) and only new months are fetched.
  * AIF          -- no fund-level performance is published anywhere public.

Read-only for everyone logged in (the JWT middleware covers /api/...).
"""
import calendar
import html as _html
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from pathlib import Path

import requests
from fastapi import APIRouter, HTTPException

from common import pg_store as _pg
from routers.actual_portfolio_bridge import _WP_BASKET_LABELS, _fetch_index_history

router = APIRouter()

_UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                     "(KHTML, like Gecko) Chrome/124 Safari/537.36"}
_MFAPI = "https://api.mfapi.in/mf"
_APMI = "https://www.apmiindia.org/apmi"
_PMS_HIST_KEY = "analyser_pms_history"
_PMS_HIST_FILE = Path(__file__).resolve().parents[1] / "analyser_pms_history.json"

_lock = threading.Lock()
_cache: dict = {}          # name -> (ts, value)


def _cached(name, ttl, fn):
    hit = _cache.get(name)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    val = fn()
    _cache[name] = (time.time(), val)
    return val


def _get(url, **kw):
    r = requests.get(url, headers=_UA, timeout=kw.pop("timeout", 30), **kw)
    r.raise_for_status()
    return r


def _num(s):
    s = (s or "").replace("₹", "").replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


# ── Mutual funds ──────────────────────────────────────────────────────────────

def _mf_list():
    def load():
        rows = _get(_MFAPI, timeout=60).json()
        out = []
        for r in rows:
            name = r.get("schemeName") or ""
            low = name.lower()
            # one line per fund: growth plans only (IDCW/dividend/bonus plans repeat the same portfolio)
            if not r.get("isinGrowth") or re.search(r"idcw|dividend|bonus|payout|reinvest", low):
                continue
            out.append({"id": f"mf:{r['schemeCode']}", "name": name, "low": low})
        return list({m["id"]: m for m in out}.values())   # the list repeats some schemes
    return _cached("mf_list", 24 * 3600, load)


def _mf_item(code: str):
    def load():
        d = _get(f"{_MFAPI}/{code}", timeout=45).json()
        meta = d.get("meta") or {}
        if not d.get("data"):
            raise HTTPException(404, "No NAV history for this scheme.")
        series = []
        for p in reversed(d["data"]):
            try:
                series.append([datetime.strptime(p["date"], "%d-%m-%Y").date().isoformat(), float(p["nav"])])
            except (KeyError, ValueError):
                pass
        return {
            "id": f"mf:{code}", "type": "Mutual fund", "freq": "D",
            "name": meta.get("scheme_name") or code,
            "meta": {
                "Fund house": meta.get("fund_house"),
                "Category": meta.get("scheme_category"),
                "Scheme type": meta.get("scheme_type"),
                "ISIN": meta.get("isin_growth"),
                "First NAV": series[0][0] if series else None,
                "Data": "Daily NAV (AMFI, via mfapi.in); returns after the scheme's expenses",
            },
            "series": series,
        }
    return _cached(f"mf:{code}", 6 * 3600, load)


# ── PMS (APMI) ────────────────────────────────────────────────────────────────

# the table's header also lists 9 Months, but its rows carry no 9-month figure
_PERIOD_COLS = ["1M", "3M", "6M", "1Y", "2Y", "3Y", "4Y", "5Y", "SI"]


def _pms_list():
    def load():
        s = _get(f"{_APMI}/welcomeiaperformance.htm?action=PMSmenu", timeout=90).text
        table = re.search(r"<table.*?</table>", s, re.S)
        if not table:
            raise HTTPException(502, "APMI performance table not found.")
        out = []
        for row in re.findall(r"<tr.*?</tr>", table.group(0), re.S):
            m = re.search(r'IaInsight\.htm\?IAID=(\d+)', row)
            if not m:
                continue
            cells = [_html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", c))).strip()
                     for c in re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)]
            if len(cells) < 3 + len(_PERIOD_COLS):
                continue
            provider, strat = cells[0], cells[1].split("-->")[-1].strip()
            out.append({
                "id": f"pms:{m.group(1)}", "name": strat, "provider": provider,
                "aum": _num(cells[2]),
                "returns": {k: _num(v) for k, v in zip(_PERIOD_COLS, cells[3:3 + len(_PERIOD_COLS)])},
                "low": f"{strat} {provider}".lower(),
            })
        return out
    return _cached("pms_list", 12 * 3600, load)


_RET_KEYS = {"MONTH1": "1M", "MONTH3": "3M", "MONTH6": "6M", "YEAR1": "1Y", "YEAR2": "2Y",
             "YEAR3": "3Y", "YEAR4": "4Y", "YEAR5": "5Y", "SINCE_INCEPTION": "SI"}


def _parse_perlists(text):
    """'[{AS_ON_DATE=Nov-2026, IA_ID=317, BENCHMARK_ID=null, MONTH1=7.09, ...}, {...benchmark...}]'"""
    m = (re.search(r'value="(\[\{[^"]*\}\])"[^>]*id="perlists"', text)
         or re.search(r'value="(\[\{[^"]*\}\])"', text))
    if not m:
        return None, None
    rows = []
    for blob in re.findall(r"\{(.*?)\}", _html.unescape(m.group(1))):
        kv = dict(p.split("=", 1) for p in (x.strip() for x in blob.split(",")) if "=" in p)
        rows.append(kv)
    strat = next((r for r in rows if r.get("BENCHMARK_ID") in (None, "null")), None)
    bench = next((r for r in rows if r.get("BENCHMARK_ID") not in (None, "null")), None)
    conv = lambda r: None if r is None else {v: _num(r.get(k)) for k, v in _RET_KEYS.items()}
    return conv(strat), conv(bench)


def _month_end(y, m):
    return date(y, m, calendar.monthrange(y, m)[1])


def _pms_month(iaid, y, m):
    r = requests.post(f"{_APMI}/getPerformanceChart.htm", headers=_UA, timeout=30,
                      data={"asondate": _month_end(y, m).isoformat(), "iaid": iaid, "serviceType": "D"})
    r.raise_for_status()
    return _parse_perlists(r.text)


_MOJIBAKE = re.compile(r"[ÃÂâ¢¯?·\u0080-\u00a0\ufffd]*[ÃÂâ\ufffd][ÃÂâ¢¯?·\u0080-\u00a0\ufffd]*")


def fix_text(s):
    """APMI stores some text with its curly quotes and dashes already mangled ("riskÃ¢??adjusted",
    "clientâ??s"); the original bytes are gone, so put back the likeliest character from context."""
    if not s or not _MOJIBAKE.search(s):
        return s
    s = re.sub(r"vis-Ã\W*vis", "vis-à-vis", s)

    def repl(m):
        run, a, b = m.group(0), s[m.start() - 1:m.start()], s[m.end():m.end() + 2]
        if "·" in run:
            return " · "
        if a.isalpha() and (b[:1] == "s" and not b[1:2].isalpha()):
            return "'"
        if a.isalnum() and b[:1].isalnum():
            return "-"
        if a == " " and b[:1] == " ":          # "15 â?? 40", "growth â?? the" -> a dash
            return "–"
        return "" if (a in " (" or b[:1] in " ),.") else " "
    return re.sub(r"\s{2,}", " ", _MOJIBAKE.sub(repl, s)).strip()


def _insight_meta(page: str):
    """The details block of an APMI "IA insight" page -> (meta dict, page text)."""
    txt = _html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ",
                         re.sub(r"<(script|style).*?</\1>", " ", page, flags=re.S))))
    txt = txt[txt.find("Investment Approach Details"):]   # skip the site's menus

    def field(label, stop):
        mm = re.search(rf"{re.escape(label)}\s+(.*?)\s+(?:{stop})", txt)
        return mm.group(1).strip() if mm else None
    return {
        "PMS provider": field("PMS Provider Name", "Benchmark"),
        "Benchmark": field("Benchmark", "Strategy Name"),
        "Strategy type": field("Strategy Name", "Product Name"),
        "Inception": field("Date Of Inception", "Age"),
        "Age": field("Age", "Min\\. Inv"),
        "Minimum investment": field("Min. Inv. Amount", "Fixed Fees"),
        "Fixed fee": field("Fixed Fees Structure", "Variable Fees"),
        "Variable fee": field("Variable Fees Structure", "Exit Load"),
        "Exit load": field("Exit Load", "Purpose"),
        "Objective": fix_text(field("Purpose", "Fund Manager Details")),
        "Fund manager": (field("Fund Manager Details", "Work Exp") or "").replace("-->", "").strip() or None,
        "1-month turnover": field("1 Month Turnover", "1 Year"),
        "1-year turnover": field("1 Year Turnover", "Copyright"),
    }, txt


def _pms_item(iaid: str):
    def load():
        row = next((p for p in _pms_list() if p["id"] == f"pms:{iaid}"), None)
        page = _get(f"{_APMI}/IaInsight.htm?IAID={iaid}", timeout=60).text
        meta, txt = _insight_meta(page)
        meta["AUM (₹ Cr)"] = row and row["aum"]
        meta["Data"] = "APMI monthly figures, TWRR after fees and expenses; over 1 year annualised"
        name = row["name"] if row else (re.search(r"IA Insight REPORT (.*?) Export", txt) or [None, iaid])[1]
        asof = re.search(r'id="dropdowndate"[^>]*value="([\d-]+)"|value="([\d-]+)"\s*name="dropdowndate"', page)
        asof = (asof.group(1) or asof.group(2)) if asof else None
        strat_now, bench_now = _parse_perlists(page)

        # last 13 months, strategy and benchmark, straight from the page's chart
        recent = {}
        for mon, a, b in re.findall(r"\['([A-Z][a-z]{2}-\d{4})',\s*(-?[\d.]+|null),\s*(-?[\d.]+|null)\]", page):
            k = datetime.strptime(mon, "%b-%Y").strftime("%Y-%m")
            recent[k] = {"s": _num(a), "b": _num(b)}

        # older months, one request each, kept forever once fetched
        with _lock:
            store = _pg.load_json(_PMS_HIST_KEY, _PMS_HIST_FILE, {}) or {}
        hist = dict(store.get(iaid) or {})
        hist.update(recent)
        y, m = (int(asof[:4]), int(asof[5:7])) if asof else (date.today().year, date.today().month)
        wanted, yy, mm = [], y, m
        while (yy, mm) >= (2023, 1):
            k = f"{yy:04d}-{mm:02d}"
            if k not in hist:
                wanted.append((yy, mm))
            yy, mm = (yy - 1, 12) if mm == 1 else (yy, mm - 1)
        if wanted:
            def one(ym):
                try:
                    return ym, _pms_month(iaid, *ym)
                except Exception:
                    return ym, (None, None)
            with ThreadPoolExecutor(max_workers=6) as ex:
                for (yy, mm), (s, b) in ex.map(one, wanted):
                    k = f"{yy:04d}-{mm:02d}"
                    # a month with no figures is remembered too (None), so it isn't asked again
                    hist[k] = {"s": s and s.get("1M"), "b": b and b.get("1M"),
                               "sr": s, "br": b} if s else {"s": None, "b": None}
            with _lock:
                store = _pg.load_json(_PMS_HIST_KEY, _PMS_HIST_FILE, {}) or {}
                store[iaid] = {k: v for k, v in hist.items() if k not in recent or "sr" in v}
                _pg.save_json(_PMS_HIST_KEY, _PMS_HIST_FILE, store)

        months = sorted(k for k, v in hist.items() if v.get("s") is not None)
        # keep only the unbroken run of months up to the latest
        run = []
        for k in reversed(months):
            if run:
                py, pm = int(run[-1][:4]), int(run[-1][5:7])
                prev = f"{py - 1:04d}-12" if pm == 1 else f"{py:04d}-{pm - 1:02d}"
                if k != prev:
                    break
            run.append(k)
        run.reverse()

        def build(key):
            if not run or any(hist[k].get(key) is None for k in run):
                return []
            y0, m0 = int(run[0][:4]), int(run[0][5:7])
            y0, m0 = (y0 - 1, 12) if m0 == 1 else (y0, m0 - 1)
            v, out = 100.0, [[_month_end(y0, m0).isoformat(), 100.0]]
            for k in run:
                v *= 1 + hist[k][key] / 100
                out.append([_month_end(int(k[:4]), int(k[5:7])).isoformat(), round(v, 4)])
            return out

        return {
            "id": f"pms:{iaid}", "type": "PMS", "freq": "M", "name": name,
            "provider": row and row["provider"],
            "meta": meta, "asOf": asof,
            "published": strat_now or (row and row["returns"]),
            "benchmark": {"name": meta["Benchmark"], "published": bench_now, "series": build("b")},
            "series": build("s"),
        }
    return _cached(f"pms:{iaid}", 12 * 3600, load)


# ── Our baskets and indices ───────────────────────────────────────────────────

def _baskets():
    hi = _fetch_index_history() or {}
    out = {}
    for key, label in _WP_BASKET_LABELS.items():
        b = hi.get(key) or {}
        data = [p for p in (b.get("data") or []) if p.get("value") is not None]
        if data:
            out[key] = {"label": label, "benchmark": b.get("benchmark"), "data": data}
    return out


def _basket_item(key: str):
    b = _baskets().get(key)
    if not b:
        raise HTTPException(404, "Unknown basket.")
    series = [[p["date"], float(p["value"])] for p in b["data"]]
    return {
        "id": f"nb:{key}", "type": "Niveshaay basket", "freq": "D", "name": b["label"],
        "meta": {"Inception": series[0][0], "Benchmark": b["benchmark"],
                 "Data": "Daily basket index (smallcase model portfolio), before any fees"},
        "series": series,
    }


def _index_item(code: str):
    if code != "NSC100":
        raise HTTPException(404, "Unknown index.")
    bs = _baskets()
    # the longest-running basket carries the longest NIFTY Smallcap 100 line
    b = max(bs.values(), key=lambda x: len(x["data"]), default=None)
    if not b:
        raise HTTPException(503, "Index history unavailable.")
    series = [[p["date"], float(p["benchmark"])] for p in b["data"] if p.get("benchmark") is not None]
    return {"id": "idx:NSC100", "type": "Index", "freq": "D", "name": "NIFTY Smallcap 100",
            "meta": {"Data": "Daily index level (price index), as used for our baskets' benchmark",
                     "From": series[0][0] if series else None},
            "series": series}


# ── API ───────────────────────────────────────────────────────────────────────

@router.get("/api/analyser/universe")
def analyser_universe():
    bs = _baskets()
    return {
        "baskets": [{"id": f"nb:{k}", "name": v["label"], "type": "Niveshaay basket",
                     "sub": f"since {v['data'][0]['date']}"} for k, v in bs.items()],
        "indices": [{"id": "idx:NSC100", "name": "NIFTY Smallcap 100", "type": "Index",
                     "sub": "our baskets' benchmark"}],
        "aif": "No AIF publishes fund-level performance in any public source (SEBI, APMI or AMFI), "
               "so AIFs can't be added.",
    }


@router.get("/api/analyser/search")
def analyser_search(q: str = "", kind: str = "all", limit: int = 40):
    words = [w for w in re.split(r"\s+", q.lower().strip()) if w]
    if not words:
        return {"results": []}
    res = []
    if kind in ("all", "pms"):
        try:
            for p in _pms_list():
                if all(w in p["low"] for w in words):
                    res.append({"id": p["id"], "name": p["name"], "type": "PMS",
                                "sub": f"{p['provider']} · AUM ₹{p['aum']:,.0f} Cr" if p["aum"] else p["provider"]})
        except Exception as e:
            print(f"[analyser] APMI list failed: {e}")
    if kind in ("all", "mf"):
        try:
            mf = [m for m in _mf_list() if all(w in m["low"] for w in words)]
            # direct plans first, then shorter names (the main scheme before its variants)
            mf.sort(key=lambda m: ("direct" not in m["low"], len(m["name"])))
            res += [{"id": m["id"], "name": m["name"], "type": "Mutual fund", "sub": ""} for m in mf]
        except Exception as e:
            print(f"[analyser] mfapi list failed: {e}")
    return {"results": res[:max(1, min(limit, 100))]}


@router.get("/api/analyser/item")
def analyser_item(id: str):
    kind, _, code = id.partition(":")
    try:
        if kind == "nb":
            return _basket_item(code)
        if kind == "idx":
            return _index_item(code)
        if kind == "mf" and code.isdigit():
            it = _mf_item(code)
            try:   # expense ratio, AUM, benchmark, manager, objective (not in the NAV feed)
                from routers.analyser_holdings import mf_details
                extra = (mf_details(code) or {}).get("meta") or {}
            except Exception:
                extra = {}
            return {**it, "meta": {**it["meta"], **{k: v for k, v in extra.items() if v not in (None, "")}}}
        if kind == "pms" and code.isdigit():
            return _pms_item(code)
    except HTTPException:
        raise
    except requests.RequestException as e:
        raise HTTPException(502, f"The public source didn't answer: {e}")
    raise HTTPException(400, "Unknown item.")
