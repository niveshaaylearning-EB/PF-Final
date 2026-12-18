"""JSON-file persistence for portfolios, buy-price data, rebalance history,
gains statement, historical index, undo snapshots, and rollback points.

Independent of main.py (no circular imports) so every router can import
directly from here, same pattern as backend/common/ on the main backend.
"""
import json
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi import HTTPException, Request

from portfolio_data import BUY_PRICE_DETAILS, PORTFOLIOS_DATA
from common.admin import is_admin_email
from common.json_store import save_json as _common_save_json

# backend/ is already on sys.path by the time this module is imported (see
# main.py's sys.path.insert, which runs before its `from persistence import`).
from common import pg_store as _pg

_PG_ACTIVE = _pg.pg_active()


def _db_load_json(key: str, default=None):
    return _pg.load_json(key, None, default)


def _db_save_json(key: str, data) -> None:
    _pg.save_json(key, None, data)


# ── Lost-update protection for the big shared blobs ──────────────────────────
# portfolios / buy_price_data / rebalance_history are each ONE json_blobs row
# holding every basket. Many code paths load a blob, await network calls for
# seconds-to-minutes (OHLC fetches, sector lookups), then save the whole blob
# back -- silently overwriting anything another request saved meanwhile.
# Confirmed live 2026-12-17: two rebalance uploads a minute apart, and the
# first one's background price jobs re-saved their stale copy, wiping the
# second basket's (Green Energy's) applied rebalance from portfolios and
# buy_price_data. Fix: remember the exact text each copy was loaded from, and
# on save merge only what THIS caller changed into the latest stored version.

class _TrackedBlob(dict):
    """dict loaded from Postgres that remembers the text it was loaded from."""
    _loaded_text: str | None = None


def _load_tracked(key: str):
    text = _pg.load_json_text(key)
    if text is None:
        return None
    blob = _TrackedBlob(json.loads(text))
    blob._loaded_text = text
    return blob


def _merge_changes(base: dict, latest: dict, mine: dict, depth: int) -> dict:
    """Three-way merge: start from `latest`, re-apply every key `mine` changed
    relative to `base` (recursing `depth` levels into dicts), and drop keys
    `mine` deleted. Keys `mine` didn't touch keep their latest stored value."""
    merged = dict(latest)
    for k, v in mine.items():
        if k in base and base[k] == v:
            continue
        b, l = base.get(k), latest.get(k)
        if depth > 1 and isinstance(v, dict) and isinstance(b, dict) and isinstance(l, dict):
            merged[k] = _merge_changes(b, l, v, depth - 1)
        else:
            merged[k] = v
    for k in base:
        if k not in mine:
            merged.pop(k, None)
    return merged


def _merge_with_latest(key: str, data: dict, depth: int) -> dict:
    """Bring `data` (in place) up to date with the latest stored blob, keeping
    this caller's own changes. No-op for untracked dicts or when nothing else
    was written since this copy was loaded."""
    base_text = getattr(data, "_loaded_text", None)
    if base_text is None:
        return data
    latest_text = _pg.load_json_text(key)
    if latest_text is None or latest_text == base_text:
        return data
    merged = _merge_changes(json.loads(base_text), json.loads(latest_text), data, depth)
    for k in [k for k in data if k not in merged]:
        del data[k]
    data.update(merged)
    return data


def _save_tracked(key: str, data: dict) -> None:
    text = _pg.save_json(key, None, data)
    if isinstance(data, _TrackedBlob):
        data._loaded_text = text  # later saves of this same object diff against this

BASKET_DISPLAY_NAMES = {
    "Green_Energy":        "Green Energy",
    "Mid_Small_Cap":       "Mid & Small Cap",
    "IPO_Basket":          "IPO Basket",
    "Trends_Triology":     "Trends Triology",
    "Techstack":           "Techstack",
    "Make_in_India":       "Make in India",
    "Consumer_Trends":     "Consumer Trends",
    "IPO_Recommendations": "IPO Recommendations",
}

_PORTFOLIOS_FILE  = Path(__file__).parent / "portfolios.json"
_BUY_PRICE_FILE   = Path(__file__).parent / "buy_price_data.json"
_RH_FILE          = Path(__file__).parent / "rebalance_history.json"
_GAINS_FILE       = Path(__file__).parent / "gains_statement.json"
_HIST_INDEX_FILE  = Path(__file__).parent / "historical_index.json"
_UNDO_FILE        = Path(__file__).parent / "undo_snapshots.json"
_ROLLBACK_FILE    = Path(__file__).parent / "rollback_points.json"
_MAX_ROLLBACK_PTS = 5
_ACTIVITY_LOG_FILE = Path(__file__).parent / "activity_log.json"
_PENDING_REBALANCE_FILE = Path(__file__).parent / "pending_rebalance_reports.json"
_COMPETITOR_DATA_FILE = Path(__file__).parent / "competitor_data.json"

# ── In-memory JSON cache — files are read once then served from RAM ───────────
# Invalidated immediately on every write so stale data is never served --
# WITHIN this process. This module also runs as a second, fully independent
# copy inside backend/main.py's importlib-mounted /wp sub-app (separate
# globals entirely), so a real sell made through one process's API (e.g. the
# standalone webportal on :8001) would otherwise sit invisible to the other
# (e.g. the main app's Basket Comparison/Result Calendar, reading through the
# :8000-mounted copy) until THAT process restarts -- not just for a cache
# TTL's worth of time, but indefinitely. _portfolios_mem_mtime compares
# against the file's on-disk mtime on every load, so any process picks up a
# change made by any other process within roughly a disk-write's worth of
# latency, not "never".
_portfolios_mem:  dict | None = None
_portfolios_mem_mtime: float | None = None
_buy_price_mem:   dict | None = None
_rh_mem:          dict | None = None

# ─────────────────────────────────────────────────────────────────────────────
# Admin auth helpers (JWT decode without jose dependency)
# ─────────────────────────────────────────────────────────────────────────────

def _get_request_email(request: Request) -> str | None:
    import base64 as _b64
    auth = request.headers.get("Authorization", "")
    if not auth.startswith("Bearer "):
        return None
    try:
        parts = auth.split(".")
        if len(parts) != 3:
            return None
        padding = 4 - len(parts[1]) % 4
        payload = json.loads(_b64.urlsafe_b64decode(parts[1] + "=" * padding))
        return (payload.get("sub") or "").lower().strip() or None
    except Exception:
        return None

def _require_admin(request: Request) -> str:
    email = _get_request_email(request)
    if not email or not is_admin_email(email):
        raise HTTPException(status_code=403, detail="Admin access required.")
    return email

def _load_pending_rebalance_reports() -> dict:
    """Keyed by basket -- what the daily background check found waiting for
    admin review (preview data only, nothing applied). Not pushed to GitHub;
    purely a local notify-only scratch file, cleared once confirmed or
    dismissed."""
    return _pg.load_json("pending_rebalance_reports", _PENDING_REBALANCE_FILE, {})

def _save_pending_rebalance_reports(data: dict) -> None:
    _pg.save_json("pending_rebalance_reports", _PENDING_REBALANCE_FILE, data)

def _load_competitor_data() -> dict:
    """Keyed by our internal competitor key (competitor_login.py's
    COMPETITOR_SMALLCASE_MAP) -- last-fetched snapshot per competitor smallcase
    (stocks & weights, performance text, rebalance timeline text). Refreshed
    by the daily loop or a manual fetch."""
    if _PG_ACTIVE:
        return _db_load_json("competitor_data", {})
    if _COMPETITOR_DATA_FILE.exists():
        try:
            return json.loads(_COMPETITOR_DATA_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}

def _save_competitor_data(data: dict) -> None:
    if _PG_ACTIVE:
        _db_save_json("competitor_data", data)
        return
    _COMPETITOR_DATA_FILE.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")

def _log_activity(action: str, user: str, details: dict):
    try:
        log = _load_activity_log()
        log.insert(0, {
            "action": action, "user": user,
            "ts": datetime.now(timezone.utc).strftime("%d %b %Y %H:%M UTC"),
            "details": details,
        })
        _pg.save_json("activity_log", _ACTIVITY_LOG_FILE, log[:500])
    except Exception as e:
        print(f"[activity-log] {e}")

# ─────────────────────────────────────────────────────────────────────────────
# Portfolio persistence
# ─────────────────────────────────────────────────────────────────────────────

def _load_portfolios() -> dict:
    # Postgres is already the single shared source of truth across every
    # process (the standalone :8001 run and the /wp-mounted copy alike), so
    # there's no cross-process staleness to solve here the way the mtime
    # check below solves it for the file -- always read fresh.
    if _PG_ACTIVE:
        return _load_tracked("portfolios") or dict(PORTFOLIOS_DATA)

    global _portfolios_mem, _portfolios_mem_mtime
    try:
        disk_mtime = _PORTFOLIOS_FILE.stat().st_mtime if _PORTFOLIOS_FILE.exists() else None
    except OSError:
        disk_mtime = None

    if _portfolios_mem is not None and disk_mtime == _portfolios_mem_mtime:
        return _portfolios_mem

    if _PORTFOLIOS_FILE.exists():
        with open(_PORTFOLIOS_FILE, "r", encoding="utf-8") as f:
            _portfolios_mem = json.load(f)
        _portfolios_mem_mtime = disk_mtime
        return _portfolios_mem

    _portfolios_mem = dict(PORTFOLIOS_DATA)
    _portfolios_mem_mtime = None
    return _portfolios_mem


def _save_and_push(file_path: Path, data: dict, db_key: str | None = None) -> None:
    """Write JSON to disk and push to GitHub in background (shared with
    backend/main.py) -- or, once Postgres is the active store, write straight
    to json_blobs instead and skip the file/GitHub path entirely."""
    if _PG_ACTIVE and db_key:
        _db_save_json(db_key, data)
        return
    _common_save_json(str(file_path), data, f"webportal/backend/{file_path.name}", sync=False)


_LIQUIDCASE_CODE = "LIQUIDCASE"
_ALLOC_TOLERANCE = 0.001  # fraction (0.1%) -- ignore rounding noise from float weights


def _liquidcase_fallback_price(data: dict) -> float:
    """Best-effort buyPrice for a brand-new LIQUIDCASE row: reuse whatever
    price another basket's existing LIQUIDCASE holding was bought at, since
    it's the same instrument everywhere. Falls back to its approximate NAV."""
    for holdings in data.values():
        if not isinstance(holdings, list):
            continue
        for h in holdings:
            if h.get("nseCode") == _LIQUIDCASE_CODE and h.get("buyPrice"):
                return h["buyPrice"]
    return 100.0


def _reconcile_liquidcase(data: dict) -> dict:
    """Whenever a basket's holdings don't sum to 100% allocation, park the
    unallocated remainder in LIQUIDCASE (cash-equivalent liquid ETF) instead
    of leaving it uninvested and untracked. Only tops up -- never trims an
    over-100% basket down.

    Skips IPO_Recommendations (and its _sold counterpart): that basket is a
    growing equal-weighted watchlist of recent IPOs, not a capital-weighted
    portfolio -- every stock in it is intentionally seeded at allocation: 0
    (see App.jsx's isIPO equal-weight display), so this rule would otherwise
    see ~0% "allocated" on every save and dump ~100% into a LIQUIDCASE row
    that has no business being there.

    Also skips every "*_sold" key -- confirmed live (2026-09-30) this
    function otherwise treats a basket's SOLD-STOCK LEDGER as if it were a
    holdings list too: those rows have no "allocation" field at all, so
    `total` comes out 0 and it silently appends a bogus
    {"nseCode": "LIQUIDCASE", "allocation": 1.0, ...} row into the sold
    ledger the very first time anything writes a non-empty one. Any basket's
    first rebalance-apply since this function existed would have hit this
    (not specific to one caller) -- it just hadn't happened yet for any
    basket until this was caught."""
    for basket_key, holdings in data.items():
        if basket_key.startswith("IPO_Recommendations") or basket_key.endswith("_sold"):
            continue
        if not isinstance(holdings, list) or not holdings:
            continue
        total = sum(h.get("allocation", 0) or 0 for h in holdings)
        residual = 1.0 - total
        if residual <= _ALLOC_TOLERANCE:
            continue
        cash_row = next((h for h in holdings if h.get("nseCode") == _LIQUIDCASE_CODE), None)
        if cash_row:
            cash_row["allocation"] = round((cash_row.get("allocation") or 0) + residual, 6)
        else:
            holdings.append({
                "nseCode":   _LIQUIDCASE_CODE,
                "allocation": round(residual, 6),
                "buyPrice":  _liquidcase_fallback_price(data),
            })
    return data


def _save_portfolios(data: dict) -> None:
    global _portfolios_mem, _portfolios_mem_mtime
    if _PG_ACTIVE:
        # basket level: each basket's holdings / sold ledger is a list
        _merge_with_latest("portfolios", data, depth=1)
        _save_tracked("portfolios", _reconcile_liquidcase(data))
        return
    data = _reconcile_liquidcase(data)
    _portfolios_mem = data          # update memory cache immediately
    _save_and_push(_PORTFOLIOS_FILE, data)
    try:
        # Matches the mtime _load_portfolios will see post-write, so this
        # process doesn't immediately re-read its own just-written file.
        _portfolios_mem_mtime = _PORTFOLIOS_FILE.stat().st_mtime
    except OSError:
        _portfolios_mem_mtime = None


def _load_buy_price_data() -> dict:
    if _PG_ACTIVE:
        return _load_tracked("buy_price_data") or dict(BUY_PRICE_DETAILS)
    global _buy_price_mem
    if _buy_price_mem is not None:
        return _buy_price_mem
    if _BUY_PRICE_FILE.exists():
        with open(_BUY_PRICE_FILE, "r", encoding="utf-8") as f:
            _buy_price_mem = json.load(f)
            return _buy_price_mem
    _buy_price_mem = dict(BUY_PRICE_DETAILS)
    return _buy_price_mem


def _save_buy_price_data(data: dict) -> None:
    if _PG_ACTIVE:
        # basket -> stock -> field: a price job adding buyOHLC to a stock can't
        # wipe new buy/sell events written to that same stock meanwhile
        _merge_with_latest("buy_price_data", data, depth=3)
        _save_tracked("buy_price_data", data)
        return
    global _buy_price_mem
    _buy_price_mem = data           # update memory cache immediately
    _save_and_push(_BUY_PRICE_FILE, data)


def _load_rebalance_history() -> dict:
    if _PG_ACTIVE:
        return _load_tracked("rebalance_history") or {}
    global _rh_mem
    if _rh_mem is not None:
        return _rh_mem
    if _RH_FILE.exists():
        with open(_RH_FILE, "r", encoding="utf-8") as f:
            _rh_mem = json.load(f)
            return _rh_mem
    _rh_mem = {}
    return _rh_mem


def _save_rebalance_history(data: dict) -> None:
    if _PG_ACTIVE:
        _merge_with_latest("rebalance_history", data, depth=1)
        _save_tracked("rebalance_history", data)
        return
    global _rh_mem
    _rh_mem = data
    _save_and_push(_RH_FILE, data)


def _save_gains(gains: dict) -> None:
    """Derived/recomputable data, but kept in Postgres too so a redeploy
    doesn't force a full recompute on the first page load."""
    if _PG_ACTIVE:
        _db_save_json("gains_statement", gains)
        return
    with open(_GAINS_FILE, "w", encoding="utf-8") as f:
        json.dump(gains, f, indent=2, ensure_ascii=False)


def _load_gains():
    """Saved gains statement, or None if it has never been computed."""
    if _PG_ACTIVE:
        return _db_load_json("gains_statement", None)
    if _GAINS_FILE.exists():
        with open(_GAINS_FILE, encoding="utf-8") as f:
            return json.load(f)
    return None


def _load_historical_index() -> dict:
    if _PG_ACTIVE:
        data = _db_load_json("historical_index", None)
        if data is None:
            raise HTTPException(status_code=404, detail="historical_index not found in json_blobs")
        return data
    if not _HIST_INDEX_FILE.exists():
        raise HTTPException(status_code=404, detail="historical_index.json not found")
    with open(_HIST_INDEX_FILE, encoding="utf-8") as f:
        return json.load(f)


def _save_historical_index(hi: dict) -> None:
    if _PG_ACTIVE:
        _db_save_json("historical_index", hi)
        return
    with open(_HIST_INDEX_FILE, "w", encoding="utf-8") as f:
        json.dump(hi, f, indent=2, ensure_ascii=False)


# ─────────────────────────────────────────────────────────────────────────────
# Persistent undo snapshots (per basket, max 10)
# ─────────────────────────────────────────────────────────────────────────────

def _load_undo_snapshots() -> dict:
    return _pg.load_json("undo_snapshots", _UNDO_FILE, {})


def _save_undo_snapshots(data: dict) -> None:
    _pg.save_json("undo_snapshots", _UNDO_FILE, data)


def _load_rollback_points() -> list:
    return _pg.load_json("rollback_points", _ROLLBACK_FILE, [])


def _save_rollback_points(points: list) -> None:
    _pg.save_json("rollback_points", _ROLLBACK_FILE, points)


def _load_activity_log() -> list:
    return _pg.load_json("activity_log", _ACTIVITY_LOG_FILE, [])


def _auto_save_rollback() -> None:
    """Auto-save full system state before any write. Overwrites the single rollback point.
    Never raises — snapshot failure must never abort the actual operation."""
    try:
        point = {
            "id":               "latest",
            "label":            time.strftime("%d %b %Y %H:%M"),
            "createdAt":        time.strftime("%d %b %Y %H:%M"),
            "portfolios":       _load_portfolios(),
            "buyPriceData":     _load_buy_price_data(),
            "rebalanceHistory": _load_rebalance_history(),
        }
        _save_rollback_points([point])
    except Exception:
        pass


def _push_undo_snapshot(basket: str, label: str = "") -> None:
    """Snapshot current basket state before a destructive change. Keeps last 10."""
    pf = _load_portfolios()
    bp = _load_buy_price_data()
    rh = _load_rebalance_history()
    snapshot = {
        "ts":               time.time(),
        "label":            label or f"snapshot at {time.strftime('%d %b %Y %H:%M')}",
        "stocks":           pf.get(basket, []),
        "sold":             pf.get(f"{basket}_sold", []),
        "buyPriceData":     bp.get(basket, {}),
        "rebalanceHistory": rh.get(basket, []),
    }
    snaps = _load_undo_snapshots()
    basket_snaps = snaps.get(basket, [])
    basket_snaps.append(snapshot)
    snaps[basket] = basket_snaps[-10:]   # keep last 10
    _save_undo_snapshots(snaps)


def _all_nse_codes() -> list:
    seen, codes = set(), []
    for stocks in _load_portfolios().values():
        for s in stocks:
            c = s.get("nseCode", "").strip().upper()
            if c and c not in seen:
                seen.add(c)
                codes.append(c)
    return codes
