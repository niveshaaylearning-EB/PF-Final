"""Basket analyser, part 2: holdings overlap, sector mix and "closest" matches.

What is public, and so what each kind gets
  * our baskets   -- holdings and weights (ours); sectors from NSE's industry
                     classification, mapped onto the fund sector scheme below
  * mutual funds  -- the full monthly portfolio every scheme must publish (SEBI).
                     AMFI only links to ~45 fund-house websites in as many
                     formats, so it is read from one consolidated public source
                     (Groww's scheme pages), with each holding's sector
  * PMS           -- no holdings or sectors are published anywhere; the closest
                     funds/strategies are found from APMI's description of the
                     strategy (its stated objective)
  * AIF           -- nothing fund-level is public, not even descriptions

Two indexes are built in the background and kept in Postgres:
  * every equity mutual fund's holdings (direct plans, ~1,000 schemes), to rank
    funds by real holdings overlap; rebuilt every ~3 weeks
  * every APMI strategy's description (~1,250), to rank PMS by similarity of
    stated objective; new strategies are added on each refresh
"""
import html as _html
import math
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests
from fastapi import APIRouter, HTTPException

from common import pg_store as _pg
from routers import basket_analyser as _ba
from routers.actual_portfolio_bridge import _WP_BASKET_LABELS, _fetch_all_webportal_baskets

router = APIRouter()

_UA = _ba._UA
_GROWW = "https://groww.in/v1/api"
_DIR = Path(__file__).resolve().parents[1]
_MF_IDX_KEY, _MF_IDX_FILE = "analyser_mf_index", _DIR / "analyser_mf_index.json"
_PMS_IDX_KEY, _PMS_IDX_FILE = "analyser_pms_desc", _DIR / "analyser_pms_desc.json"
_MF_IDX_TTL = 21 * 86400
_PMS_IDX_TTL = 30 * 86400

_SMALLCASE_IDS = {
    "Mid_Small_Cap": "NIVMO_0001", "Green_Energy": "NIVTR_0001", "IPO_Basket": "NIVFMM_0001",
    "Trends_Triology": "NIVMO_0004", "Techstack": "NIVNM_0003", "Make_in_India": "NIVNM_0001",
    "Consumer_Trends": "NIVNM_0002",
}

# NSE sector -> the fund sector scheme (so our stocks and fund holdings share one list)
_NSE_TO_FUND_SECTOR = {
    "Automobile and Auto Components": "Consumer Discretionary", "Capital Goods": "Industrials",
    "Chemicals": "Materials", "Construction": "Industrials", "Construction Materials": "Materials",
    "Consumer Durables": "Consumer Discretionary", "Consumer Services": "Consumer Discretionary",
    "Diversified": "Industrials", "Fast Moving Consumer Goods": "Consumer Staples",
    "Financial Services": "Financial", "Forest Materials": "Materials", "Healthcare": "Healthcare",
    "Information Technology": "Technology", "Media Entertainment & Publication": "Communication",
    "Metals & Mining": "Materials", "Oil Gas & Consumable Fuels": "Energy & Utilities",
    "Power": "Energy & Utilities", "Realty": "Real Estate", "Services": "Industrials",
    "Telecommunication": "Communication", "Textiles": "Consumer Discretionary", "Utilities": "Energy & Utilities",
}

_cache: dict = {}
_state = {"mf": {"busy": False, "done": 0, "total": 0, "error": None},
          "pms": {"busy": False, "done": 0, "total": 0, "error": None}}
_lock = threading.Lock()


def _cached(name, ttl, fn):
    hit = _cache.get(name)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    val = fn()
    _cache[name] = (time.time(), val)
    return val


def _get_json(url, **kw):
    r = requests.get(url, headers=_UA, timeout=kw.pop("timeout", 30), **kw)
    r.raise_for_status()
    return r.json()


_DROP = {"ltd", "limited", "the", "co", "company", "corporation", "corp", "inc", "plc", "pvt", "private"}


def name_key(name: str) -> str:
    """Company name -> matching key: 'Larsen & Toubro Ltd.' == 'Larsen and Toubro Limited'."""
    s = (name or "").lower().replace("&", " and ")
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    return " ".join(w for w in s.split() if w not in _DROP)


def _clip(s, n):
    """Cut at a word boundary with an ellipsis."""
    s = s or ""
    return s if len(s) <= n else s[:n].rsplit(" ", 1)[0].rstrip(",;:-") + "…"


# ── text similarity (stated objectives) ───────────────────────────────────────

_STOP = set("""a an and are as at be by for from has have in into is it its of on or our that the their this to
was were will with we which who whose investment invest investing invests portfolio portfolios fund funds scheme
strategy strategies objective aims aim seek seeks seeking endeavour endeavor endeavors endeavours generate long term
capital appreciation returns return companies company equity equities related instruments primarily predominantly
mainly through across over time based approach also such other there these those may can not no be being than
which while where more most etc""".split())

_PHRASES = [
    (r"small[\s-]*cap", " smallcap "), (r"mid[\s-]*cap", " midcap "), (r"large[\s-]*cap", " largecap "),
    (r"multi[\s-]*cap", " multicap "), (r"flexi[\s-]*cap", " flexicap "), (r"micro[\s-]*cap", " microcap "),
    (r"make in india", " makeinindia manufacturing "), (r"initial public offer(ing)?s?|\bipos?\b", " ipo "),
    (r"electric vehicles?|\bevs?\b", " ev "), (r"renewables?", " renewable "), (r"technolog(y|ies|ical)", " technology "),
    (r"consum(er|ption|ers)", " consumption "), (r"green energy|clean energy", " greenenergy renewable "),
]


def _tokens(text: str):
    s = " " + (text or "").lower() + " "
    for pat, rep in _PHRASES:
        s = re.sub(pat, rep, s)
    return [w for w in re.findall(r"[a-z]{3,}", s) if w not in _STOP]


def _rank_text(query: str, docs: dict, top: int = 15):
    """TF-IDF cosine of `query` against docs {id: text}; best first."""
    toks = {k: Counter(_tokens(v)) for k, v in docs.items()}
    n = len(toks) or 1
    df = Counter(w for c in toks.values() for w in c)
    idf = {w: math.log((n + 1) / (d + 1)) + 1 for w, d in df.items()}

    def vec(c):
        v = {w: (1 + math.log(f)) * idf.get(w, math.log(n + 1) + 1) for w, f in c.items()}
        norm = math.sqrt(sum(x * x for x in v.values())) or 1
        return {w: x / norm for w, x in v.items()}
    q = vec(Counter(_tokens(query)))
    scored = []
    for k, c in toks.items():
        d = vec(c)
        s = sum(q[w] * d[w] for w in q if w in d)
        if s > 0:
            scored.append((s, k))
    scored.sort(reverse=True)
    return scored[:top]


# ── sources ───────────────────────────────────────────────────────────────────

def _smallcase_text(key: str) -> str:
    def load():
        scid = _SMALLCASE_IDS.get(key)
        if not scid:
            return ""
        try:
            d = _get_json(f"https://api.smallcase.com/smallcases/smallcase?scid={scid}").get("data") or {}
        except Exception:
            return ""
        i = d.get("info") or {}
        rationale = _html.unescape(re.sub(r"<[^>]+>", " ", d.get("rationale") or ""))
        return " ".join(x for x in [i.get("name"), i.get("shortDescription"), rationale] if x)
    return _cached(f"sc:{key}", 7 * 86400, load)


def _nse_names() -> dict:
    def load():
        try:
            r = requests.get("https://archives.nseindia.com/content/equities/EQUITY_L.csv", headers=_UA, timeout=30)
            r.raise_for_status()
            out = {}
            for line in r.text.splitlines()[1:]:
                parts = line.split(",")
                if len(parts) > 1:
                    out[parts[0].strip()] = parts[1].strip()
            return out
        except Exception:
            return {}
    return _cached("nse_names", 86400, load)


def _nse_info(codes):
    try:
        from routers.v2_overview import _info_for
        return _info_for(list(codes))
    except Exception:
        return {"stocks": {}, "levels": {}}


def _mf_index():
    return _cached("mf_index", 600, lambda: _pg.load_json(_MF_IDX_KEY, _MF_IDX_FILE, None) or {})


def _pms_index():
    return _cached("pms_index", 600, lambda: _pg.load_json(_PMS_IDX_KEY, _PMS_IDX_FILE, None) or {})


def _groww_scheme(search_id: str):
    return _cached(f"gw:{search_id}", 86400, lambda: _get_json(f"{_GROWW}/data/mf/web/v4/scheme/search/{search_id}", timeout=45))


def _groww_search_id(code: str, name: str = ""):
    """AMFI scheme code -> the consolidated source's page id."""
    for f in (_mf_index().get("funds") or {}).values():
        if str(f.get("code")) == str(code):
            return f["sid"]
    if not name:
        it = _ba._mf_item(code)
        name = it["name"]
    q = re.sub(r"\s*-\s*", " ", name)
    for query in (q, " ".join(q.split()[:5])):
        try:
            res = _get_json(f"{_GROWW}/search/v3/query/global/st_query",
                            params={"query": query, "entity_type": "scheme", "page": 0, "size": 10})
        except Exception:
            continue
        for c in (res.get("data") or {}).get("content") or []:
            if str(c.get("scheme_code")) == str(code):
                return c.get("search_id") or c.get("id")
    return None


def _ist_date(iso):
    """'2026-11-29T18:30:00.000Z' (midnight IST, in UTC) -> '2026-11-30'."""
    from datetime import datetime, timedelta
    try:
        return (datetime.strptime(iso[:19], "%Y-%m-%dT%H:%M:%S") + timedelta(hours=5, minutes=30)).date().isoformat()
    except (TypeError, ValueError):
        return (iso or "")[:10] or None


def _fund_holdings(d: dict):
    """Consolidated-source scheme page -> [{name, key, pct, sector, kind}]."""
    out = []
    for h in d.get("holdings") or []:
        pct = h.get("corpus_per")
        if pct is None:
            continue
        nature = (h.get("nature_name") or "").upper()
        out.append({"name": h.get("company_name"), "key": name_key(h.get("company_name")),
                    "pct": float(pct), "sector": h.get("sector_name") or "Unspecified",
                    "kind": "Equity" if nature == "EQUITY" else (h.get("instrument_name") or nature.title() or "Other")})
    return out


def mf_details(code: str):
    """Holdings plus the scheme facts the NAV feed doesn't carry. None if unavailable."""
    def load():
        sid = _groww_search_id(code)
        if not sid:
            return None
        d = _groww_scheme(sid)
        hs = _fund_holdings(d)
        date = next((h.get("portfolio_date") for h in d.get("holdings") or [] if h.get("portfolio_date")), None)
        return {
            "holdings": hs, "asOf": _ist_date(date),
            "meta": {
                "Objective": d.get("description"), "Sub-category": d.get("sub_category"),
                "Benchmark": d.get("benchmark_name"), "Fund manager": d.get("fund_manager"),
                "Expense ratio": f"{d['expense_ratio']}%" if d.get("expense_ratio") is not None else None,
                "AUM (₹ Cr)": round(float(d["aum"]), 2) if d.get("aum") is not None else None,
                "Portfolio turnover": f"{d['portfolio_turnover']}%" if d.get("portfolio_turnover") is not None else None,
                "Exit load": d.get("exit_load"), "Minimum SIP": d.get("min_sip_investment"),
                "Launched": d.get("launch_date"), "Holdings disclosed": f"{len(hs)} as of {_ist_date(date)}" if hs else None,
            },
        }
    return _cached(f"mfd:{code}", 6 * 3600, load)


def _sector_for(key, nse_sector):
    known = (_mf_index().get("sectors") or {}).get(key)
    return known or _NSE_TO_FUND_SECTOR.get(nse_sector or "", nse_sector or "Other")


def basket_holdings(key: str):
    b = (_fetch_all_webportal_baskets() or {}).get(key)
    if not b:
        return None
    rows = []
    for h in b.get("holdings") or []:
        alloc, buy, cmp_ = h.get("allocation") or 0, h.get("buy_price") or 0, h.get("cmp") or 0
        # today's weight: the target allocation grown by the stock's move since it was bought
        w = alloc * (cmp_ / buy) if buy and cmp_ else alloc
        if w > 0:
            rows.append((h.get("code"), w))
    if not rows:
        return None
    tot = sum(w for _, w in rows)
    info = _nse_info([c for c, _ in rows])
    names = _nse_names()
    levels = info.get("levels") or {}
    out = []
    for code, w in rows:
        i = (info.get("stocks") or {}).get(code) or {}
        name = i.get("name") or names.get(code) or code
        parts = (i.get("indPath") or "").split("/")
        nse_sector = levels.get("/".join(parts[:2])) if len(parts) > 1 else None
        k = name_key(name)
        out.append({"name": name, "code": code, "key": k, "pct": w / tot * 100,
                    "sector": _sector_for(k, nse_sector), "kind": "Equity", "industry": i.get("ind")})
    return sorted(out, key=lambda x: -x["pct"])


def group_holdings(keys):
    parts = [basket_holdings(k) for k in keys]
    parts = [p for p in parts if p]
    if not parts:
        return None
    merged = {}
    for p in parts:
        for h in p:
            m = merged.setdefault(h["key"], {**h, "pct": 0.0})
            m["pct"] += h["pct"] / len(parts)
    return sorted(merged.values(), key=lambda x: -x["pct"])


def _sectors(hs):
    c = Counter()
    for h in hs:
        c[h["sector"] if h["kind"] == "Equity" else "Cash & others"] += h["pct"]
    return dict(sorted(c.items(), key=lambda x: -x[1]))


def portfolio(id_: str):
    kind, _, code = id_.partition(":")
    if kind == "nb":
        hs = basket_holdings(code)
        return hs and {"holdings": hs, "asOf": "today (current weights)", "source": "Our basket"}
    if kind == "grp":
        hs = group_holdings(code.split("+"))
        return hs and {"holdings": hs, "asOf": "today (equal parts of each basket)", "source": "Our baskets"}
    if kind == "mf":
        d = mf_details(code)
        return d and d["holdings"] and {"holdings": d["holdings"], "asOf": d["asOf"], "source": "Monthly portfolio disclosure"}
    return None


def _profile_text(id_: str) -> str:
    kind, _, code = id_.partition(":")
    if kind == "nb":
        return _smallcase_text(code) or _WP_BASKET_LABELS.get(code, code)
    if kind == "grp":
        return " ".join(_smallcase_text(k) for k in code.split("+"))
    if kind == "mf":
        d = mf_details(code) or {}
        m = d.get("meta") or {}
        return " ".join(x for x in [_ba._mf_item(code)["name"], m.get("Sub-category"), m.get("Objective")] if x)
    if kind == "pms":
        it = (_pms_index().get("items") or {}).get(code)
        if it:
            return " ".join(x for x in [it.get("n"), it.get("type"), it.get("obj")] if x)
        it = _ba._pms_item(code)
        return " ".join(x for x in [it["name"], it["meta"].get("Strategy type"), it["meta"].get("Objective")] if x)
    return ""


# ── background indexes ────────────────────────────────────────────────────────

def _build_mf_index():
    st = _state["mf"]
    try:
        listing, page = [], 0
        while True:
            d = _get_json(f"{_GROWW}/search/v1/derived/scheme", params={
                "available_for_investment": "true", "doc_type": "scheme", "page": page, "plan_type": "Direct",
                "q": "", "size": 100, "sort_by": 3, "category": "Equity"})
            rows = d.get("content") or []
            listing += [r for r in rows if not r.get("index") and r.get("sub_category") != "International"]
            page += 1
            if not rows or page * 100 >= (d.get("total_results") or 0) or page > 30:
                break
        st["total"], st["done"] = len(listing), 0
        funds, sectors = {}, {}

        def one(r):
            try:
                return r, _get_json(f"{_GROWW}/data/mf/web/v4/scheme/search/{r['search_id']}", timeout=45)
            except Exception:
                return r, None
        with ThreadPoolExecutor(max_workers=3) as ex:
            for r, d in ex.map(one, listing):
                st["done"] += 1
                if not d:
                    continue
                hs = _fund_holdings(d)
                eq = [h for h in hs if h["kind"] == "Equity"]
                for h in eq:
                    if h["sector"] and h["sector"] != "Unspecified":
                        sectors.setdefault(h["key"], h["sector"])
                date = next((h.get("portfolio_date") for h in d.get("holdings") or [] if h.get("portfolio_date")), "")
                funds[str(r.get("scheme_code"))] = {
                    "code": str(r.get("scheme_code")), "sid": r["search_id"], "n": r.get("scheme_name"),
                    "sub": r.get("sub_category"), "house": r.get("fund_house"), "aum": r.get("aum"),
                    "d": _ist_date(date), "desc": d.get("description") or "",
                    "h": [[h["key"], round(h["pct"], 3), h["name"]] for h in eq],
                }
        data = {"builtAt": time.time(), "funds": funds, "sectors": sectors}
        _pg.save_json(_MF_IDX_KEY, _MF_IDX_FILE, data)
        _cache.pop("mf_index", None)
    except Exception as e:
        st["error"] = str(e)
        print(f"[analyser] fund index build failed: {e}")
    finally:
        st["busy"] = False


def _build_pms_index():
    st = _state["pms"]
    try:
        old = _pms_index()
        items = dict(old.get("items") or {})
        todo = [p for p in _ba._pms_list() if p["id"][4:] not in items]
        st["total"], st["done"] = len(todo), 0
        names = {p["id"][4:]: p for p in _ba._pms_list()}

        def one(p):
            try:
                page = requests.get(f"{_ba._APMI}/IaInsight.htm?IAID={p['id'][4:]}", headers=_UA, timeout=60).text
                return p, _ba._insight_meta(page)[0]
            except Exception:
                return p, None
        with ThreadPoolExecutor(max_workers=3) as ex:
            for p, meta in ex.map(one, todo):
                st["done"] += 1
                if meta:
                    items[p["id"][4:]] = {"n": p["name"], "p": p["provider"], "obj": meta.get("Objective") or "",
                                          "type": meta.get("Strategy type"), "bm": meta.get("Benchmark")}
                if st["done"] % 50 == 0:      # keep progress across restarts
                    _pg.save_json(_PMS_IDX_KEY, _PMS_IDX_FILE, {"builtAt": old.get("builtAt"), "items": items})
        for k in list(items):
            if k not in names:
                items.pop(k)                  # strategies APMI no longer lists
            else:
                items[k]["aum"] = names[k]["aum"]
        _pg.save_json(_PMS_IDX_KEY, _PMS_IDX_FILE, {"builtAt": time.time(), "items": items})
        _cache.pop("pms_index", None)
    except Exception as e:
        st["error"] = str(e)
        print(f"[analyser] PMS description index build failed: {e}")
    finally:
        st["busy"] = False


def _ensure_indexes():
    with _lock:
        for name, idx, ttl, fn in (("mf", _mf_index(), _MF_IDX_TTL, _build_mf_index),
                                   ("pms", _pms_index(), _PMS_IDX_TTL, _build_pms_index)):
            st = _state[name]
            if not st["busy"] and time.time() - (idx.get("builtAt") or 0) > ttl:
                st.update(busy=True, done=0, total=0, error=None)
                threading.Thread(target=fn, daemon=True).start()


def _status():
    mf, pms = _mf_index(), _pms_index()
    return {
        "mf": {**_state["mf"], "funds": len(mf.get("funds") or {}), "builtAt": mf.get("builtAt")},
        "pms": {**_state["pms"], "strategies": len(pms.get("items") or {}), "builtAt": pms.get("builtAt")},
    }


# ── API ───────────────────────────────────────────────────────────────────────

@router.get("/api/analyser/portfolio")
def analyser_portfolio(id: str):
    kind = id.split(":", 1)[0]
    if kind in ("pms", "idx"):
        return {"available": False,
                "reason": "PMS strategies don't publish their holdings or sector split anywhere public."
                if kind == "pms" else "Index constituents aren't part of this comparison."}
    try:
        p = portfolio(id)
    except requests.RequestException as e:
        raise HTTPException(502, f"The public source didn't answer: {e}")
    if not p:
        return {"available": False, "reason": "No holdings found for this one."}
    return {"available": True, **p, "sectors": _sectors(p["holdings"])}


@router.get("/api/analyser/closest")
def analyser_closest(id: str, top: int = 12):
    _ensure_indexes()
    top = max(3, min(top, 30))
    kind, _, code = id.partition(":")
    out = {"status": _status(),
           "aif": "AIFs can't be matched: none publishes holdings, sectors or even a description publicly."}

    # mutual funds: by real holdings overlap when this one has holdings, else by stated objective
    mine = None
    try:
        mine = portfolio(id)
    except Exception:
        pass
    funds = _mf_index().get("funds") or {}
    if mine and funds:
        w = {}
        for h in mine["holdings"]:
            if h["kind"] == "Equity":
                w[h["key"]] = w.get(h["key"], 0) + h["pct"]
        scored = []
        for f in funds.values():
            if kind == "mf" and f["code"] == code:
                continue
            common = [(k, min(p, w[k]), p, n) for k, p, n in f["h"] if k in w]
            if common:
                ov = sum(c[1] for c in common)
                scored.append((ov, f, common))
        scored.sort(key=lambda x: -x[0])
        out["mf"] = [{"id": f"mf:{f['code']}", "name": f["n"], "sub": f["sub"], "house": f["house"], "aum": f["aum"],
                      "overlap": round(ov, 2), "common": len(common), "of": len(f["h"]),
                      "top": [c[3] for c in sorted(common, key=lambda c: -c[1])[:5]], "by": "holdings"}
                     for ov, f, common in scored[:top]]
    elif funds:
        q = _profile_text(id)
        ranked = _rank_text(q, {k: f"{f['n']} {f['sub']} {f['desc']}" for k, f in funds.items()}, top)
        out["mf"] = [{"id": f"mf:{k}", "name": funds[k]["n"], "sub": funds[k]["sub"], "house": funds[k]["house"],
                      "aum": funds[k]["aum"], "score": round(s, 3), "by": "description"} for s, k in ranked]
    else:
        out["mf"] = []

    # PMS: by stated objective
    items = _pms_index().get("items") or {}
    if items:
        q = _profile_text(id)
        docs = {k: f"{v['n']} {v.get('type') or ''} {v['obj']}" for k, v in items.items() if not (kind == "pms" and k == code)}
        out["pms"] = [{"id": f"pms:{k}", "name": items[k]["n"], "provider": items[k]["p"], "aum": items[k].get("aum"),
                       "benchmark": items[k].get("bm"), "objective": _clip(_ba.fix_text(items[k]["obj"]), 280), "score": round(s, 3)}
                      for s, k in _rank_text(q, docs, top)]
    else:
        out["pms"] = []

    # and our own baskets, for a fund or strategy
    if kind not in ("nb", "grp"):
        q = _profile_text(id)
        docs = {k: _smallcase_text(k) for k in _WP_BASKET_LABELS}
        text_rank = {k: s for s, k in _rank_text(q, docs, len(docs))}
        rows = []
        for k, label in _WP_BASKET_LABELS.items():
            ov = None
            if mine:
                bh = {h["key"]: h["pct"] for h in (basket_holdings(k) or [])}
                ov = round(sum(min(h["pct"], bh[h["key"]]) for h in mine["holdings"] if h["kind"] == "Equity" and h["key"] in bh), 2)
            rows.append({"id": f"nb:{k}", "name": label, "overlap": ov, "score": round(text_rank.get(k, 0), 3)})
        rows.sort(key=lambda r: (-(r["overlap"] or 0), -r["score"]))
        out["baskets"] = rows
    return out


@router.get("/api/analyser/index-status")
def analyser_index_status():
    return _status()
