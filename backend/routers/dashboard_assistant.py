"""Dashboard Assistant -- a tool-calling LLM (Anthropic Haiku 5.5 first, with
Groq/OpenRouter/Gemini free-tier fallbacks -- see _PROVIDERS) that answers
natural-language
questions about what's actually in this dashboard: basket holdings, buy
prices, rebalance history/summary, basket returns/profile/overlap, stock
exposure and cross-basket detail, live prices, benchmarks, watchlist,
corporate actions, result-update tracking, analyst notes/targets, the
asking admin's own simulator portfolio, and competitor data. The widget
itself is admin-only for now, but per an explicit 2026-10-07 instruction
the tool coverage itself deliberately spans EVERY piece of data visible to
an ordinary logged-in member, not just admin-only features -- see the
"Added 2026-10-07" comment block below for the audit this was built from.

Deliberately NOT classic vector-embedding RAG -- almost everything here is
structured JSON (holdings, dates, prices), not long-form prose, so
"retrieval" means calling the same read-only functions/endpoints the
dashboard's own pages already use, not chunking+embedding documents. The
LLM decides which tool(s) answer a given question via OpenAI/Groq-style
function calling -- confirmed working live against openai/gpt-oss-120b
(2026-10-05) before building the rest of this.

Every tool wraps an EXISTING data source already used elsewhere in this
codebase -- none of them duplicate fetch logic. Webportal-held data goes
through the same http://127.0.0.1:8000/wp loopback every other main-app
router already uses (actual_portfolio_bridge.py); it's always safe
regardless of process topology, since it targets the port THIS process is
listening on, not a second process that may not exist (see the
smallcase-login proxy bug fixed earlier the same day -- same lesson
applies: never assume a second process is there to talk to).
"""
import asyncio
import contextvars
import json
import os
from pathlib import Path

import requests as _http
from fastapi import APIRouter, HTTPException, Request

router = APIRouter()

_WEBPORTAL = "http://127.0.0.1:8000/wp"
_ANTHROPIC_MODEL = "claude-haiku-5-5"
_GROQ_MODEL = "openai/gpt-oss-120b"
_GEMINI_MODEL = "gemini-3.8-flash"
# Switched 2026-10-29 from a hardcoded free-model slug (nvidia/nemotron-3-
# super-120b-a12b:free) to OpenRouter's own meta-router, which auto-selects
# a currently-free model with tool-calling support -- confirmed live via a
# direct curl that it returns proper tool_calls (routed to recursive/
# flint-v1.0:free that call). The hardcoded slug had itself gone paid-only
# (404 "unavailable for free") by the time this was next tested, exactly
# the failure mode the old comment here warned about for OTHER models --
# the router exists specifically so this doesn't keep recurring.
_OPENROUTER_MODEL = "openrouter/free"
# Confirmed live 2026-10-29: a question needing 2-3 tool calls took 30-56s
# end to end, slow enough to risk a reverse-proxy gateway timeout -- this
# looked like "the assistant doesn't work" rather than "it's just slow".
# Capped at 3 (down from 6): a genuine 2-hop lookup (e.g. search_stock to
# resolve a name, then a stock-specific tool with the resolved code) still
# fits; a runaway open-ended chain doesn't. Confirmed live 2026-10-29 that
# 3 was actually too tight -- a real cross-basket + benchmark comparison
# question hit the cap and failed outright ("I needed too many steps")
# instead of answering, because the model split it across more rounds than
# hoped despite the parallel-tool-call instruction above. 4 restores that
# case without going back to the original unbounded-feeling 6.
_MAX_TOOL_ROUNDS = 4

# Groq's free tier has a very low per-model TPM cap (8000 for gpt-oss-120b),
# which this assistant has hit live more than once -- each multi-round
# tool-calling exchange resends the whole conversation so far (OpenAI-style
# chat completions are stateless), so this cap is easy to blow on exactly
# the multi-tool questions this assistant exists to answer. Gemini and
# OpenRouter are drop-in alternatives via the same OpenAI-compatible
# client/tool-calling code. Order matters, confirmed live 2026-10-29:
# putting Gemini first (on the old assumption its free tier was "far more
# generous") made things WORSE -- its actual free quota for this model is
# only 20 requests PER DAY (not per-minute), so it was already exhausted
# and failing on every single call. Groq stays first (the one that's
# actually been reliable for real volume); OpenRouter second (now fixed,
# see above); Gemini last, since 20/day is barely useful even as a backup.
# Anthropic goes FIRST (added 2026-11-18) -- it's paid and actually reliable,
# unlike the free tiers below which exist only because this assistant used to
# have no paid option at all. Haiku 5.5 only (cheap, fits a FAQ assistant);
# see _anthropic_cap_exceeded() for the spend guard that keeps it from running
# past a configured monthly budget on this postpaid key.
_PROVIDERS = [
    ("anthropic",  "ANTHROPIC_API_KEY",  "anthropic://native",                                        _ANTHROPIC_MODEL),
    ("groq",       "GROQ_API_KEY",       "https://api.groq.com/openai/v1",                            _GROQ_MODEL),
    ("openrouter", "OPENROUTER_API_KEY", "https://openrouter.ai/api/v1",                              _OPENROUTER_MODEL),
    ("gemini",     "GEMINI_API_KEY",     "https://generativelanguage.googleapis.com/v1beta/openai/",  _GEMINI_MODEL),
]

# ── Anthropic support ─────────────────────────────────────────────────────
# Anthropic's Messages API has a different shape than the OpenAI-compatible
# chat-completions endpoint every other provider above speaks (tool_use
# content blocks + a top-level `system` param, vs. tool_calls + a system
# message in the list, etc.) -- rather than forking the whole request loop
# below into a provider-specific branch, _AnthropicCompatClient translates
# both directions so the EXISTING loop (built for the OpenAI shape) works
# against Anthropic completely unchanged.

# Haiku 5.5 pricing (prompts <=100K tokens, which every call here is) -- used
# only for the local spend-guard estimate below, not for anything billed.
_ANTHROPIC_INPUT_PER_MTOK = 0.10
_ANTHROPIC_OUTPUT_PER_MTOK = 0.50

_ANTHROPIC_USAGE_FILE = Path(__file__).parent.parent / "anthropic_usage.json"


def _anthropic_usage_load() -> dict:
    try:
        from common import pg_store as _pg
        return _pg.load_json("anthropic_usage", _ANTHROPIC_USAGE_FILE, {})
    except Exception:
        return {}


def _anthropic_cap_exceeded() -> bool:
    """App-level spend guard only -- tracks an ESTIMATE of this month's
    Haiku 5.5 cost in a local file and refuses further Anthropic calls past
    ANTHROPIC_MONTHLY_CAP_USD (default $15) once exceeded, falling through to
    the free providers below instead. This is NOT a real billing limit: if
    this file is lost/reset, or multiple backend instances run without
    shared storage, it undercounts. Set an actual hard spend limit on this
    key in the Anthropic Console as the real backstop -- this is a
    best-effort extra layer on top of that, not a replacement for it."""
    cap = float(os.environ.get("ANTHROPIC_MONTHLY_CAP_USD", "15"))
    usage = _anthropic_usage_load()
    import datetime
    month = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")
    return usage.get("month") == month and usage.get("cost_usd", 0) >= cap


def _anthropic_record_cost(usage) -> None:
    import datetime
    month = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")
    data = _anthropic_usage_load()
    if data.get("month") != month:
        data = {"month": month, "cost_usd": 0.0}
    cost = (
        (usage.input_tokens or 0) / 1_000_000 * _ANTHROPIC_INPUT_PER_MTOK
        + (usage.output_tokens or 0) / 1_000_000 * _ANTHROPIC_OUTPUT_PER_MTOK
    )
    data["cost_usd"] = data.get("cost_usd", 0.0) + cost
    try:
        from common import pg_store as _pg
        _pg.save_json("anthropic_usage", _ANTHROPIC_USAGE_FILE, data)
    except Exception as e:
        print(f"[dashboard_assistant] failed to persist anthropic usage: {e!r}")


def _oai_tools_to_anthropic(tools: list[dict]) -> list[dict]:
    return [
        {"name": t["function"]["name"], "description": t["function"]["description"], "input_schema": t["function"]["parameters"]}
        for t in tools
    ]


def _oai_messages_to_anthropic(messages: list[dict]) -> tuple[str, list[dict]]:
    """Converts the OpenAI-shape chat-completions messages list this module's
    loop builds/appends to into (system_text, anthropic_messages). Anthropic
    requires all tool_result blocks answering one assistant turn's tool_use
    blocks to be combined into a SINGLE following user message -- the OpenAI
    shape instead appends one role="tool" message per call, so consecutive
    "tool" messages are grouped back into one user turn here."""
    system_parts = []
    out = []
    pending_results = []

    def flush():
        nonlocal pending_results
        if pending_results:
            out.append({"role": "user", "content": pending_results})
            pending_results = []

    for m in messages:
        role = m.get("role")
        if role == "system":
            flush()
            if m.get("content"):
                system_parts.append(m["content"])
        elif role == "user":
            flush()
            out.append({"role": "user", "content": m.get("content") or ""})
        elif role == "assistant":
            flush()
            blocks = []
            if m.get("content"):
                blocks.append({"type": "text", "text": m["content"]})
            for tc in (m.get("tool_calls") or []):
                fn = tc["function"]
                try:
                    tc_input = json.loads(fn.get("arguments") or "{}")
                except Exception:
                    tc_input = {}
                blocks.append({"type": "tool_use", "id": tc["id"], "name": fn["name"], "input": tc_input})
            out.append({"role": "assistant", "content": blocks})
        elif role == "tool":
            pending_results.append({"type": "tool_result", "tool_use_id": m["tool_call_id"], "content": m.get("content") or ""})
    flush()
    return "\n\n".join(system_parts), out


class _ShimFunction:
    def __init__(self, name, arguments):
        self.name = name
        self.arguments = arguments


class _ShimToolCall:
    def __init__(self, call_id, name, arguments):
        self.id = call_id
        self.function = _ShimFunction(name, arguments)

    def model_dump(self):
        return {"id": self.id, "type": "function", "function": {"name": self.function.name, "arguments": self.function.arguments}}


class _AnthropicCompatClient:
    """Mimics the subset of AsyncOpenAI's `client.chat.completions.create(...)`
    surface this module's loop actually calls, so that loop needs no
    provider-specific branches. See module docstring above `_PROVIDERS`."""

    def __init__(self, api_key: str):
        import anthropic
        self._client = anthropic.AsyncAnthropic(api_key=api_key)
        self.chat = self._Chat(self)

    class _Chat:
        def __init__(self, outer):
            self.completions = outer._Completions(outer)

    class _Completions:
        def __init__(self, outer):
            self._outer = outer

        async def create(self, model, messages, tools=None, tool_choice="auto", temperature=None, max_tokens=2000):
            system_text, anth_messages = _oai_messages_to_anthropic(messages)
            kwargs = {}
            if system_text:
                kwargs["system"] = system_text
            if tools:
                kwargs["tools"] = _oai_tools_to_anthropic(tools)
                kwargs["tool_choice"] = {"type": "none"} if tool_choice == "none" else {"type": "auto"}
            resp = await self._outer._client.messages.create(
                model=model, max_tokens=max_tokens,
                messages=anth_messages, output_config={"effort": "low"}, **kwargs,
            )
            _anthropic_record_cost(resp.usage)
            text = None
            tool_calls = []
            for block in resp.content:
                if block.type == "text" and block.text:
                    text = (text or "") + block.text
                elif block.type == "tool_use":
                    tool_calls.append(_ShimToolCall(block.id, block.name, json.dumps(block.input)))
            message = type("Msg", (), {"content": text, "tool_calls": tool_calls or None})()
            choice = type("Choice", (), {"message": message})()
            return type("Resp", (), {"choices": [choice]})()


def _make_llm_client(base_url: str, api_key: str):
    if base_url == "anthropic://native":
        return _AnthropicCompatClient(api_key=api_key)
    from openai import AsyncOpenAI
    return AsyncOpenAI(api_key=api_key, base_url=base_url, timeout=20.0)


# ── Tool implementations -- each one is plain synchronous code (requests/file
# I/O), always run via asyncio.to_thread() below so it never blocks the
# event loop, including the self-loopback HTTP calls some of them make. ──────

def _wp_get(path: str, timeout: float = 10.0):
    r = _http.get(f"{_WEBPORTAL}{path}", timeout=timeout)
    r.raise_for_status()
    return r.json()


# Unlike /wp/* (open, no auth), the main app's own /api/* routes are all
# behind JWTMiddleware (main.py) -- a self-loopback call needs a real bearer
# token or gets a 401. The admin asking the assistant a question already has
# one (that's how they got past _require_admin), so ask_assistant() stashes
# their own Authorization header here per-request and every _api_get() call
# forwards it. A contextvar (not a plain module global) because this runs
# per-request under asyncio -- it survives the asyncio.to_thread() hop tool
# impls run in (to_thread copies the current context into the thread).
_current_auth_header: contextvars.ContextVar[str] = contextvars.ContextVar(
    "_current_auth_header", default=""
)


def _api_get(path: str, timeout: float = 10.0):
    headers = {}
    auth = _current_auth_header.get()
    if auth:
        headers["Authorization"] = auth
    r = _http.get(f"http://127.0.0.1:8000{path}", headers=headers, timeout=timeout)
    r.raise_for_status()
    return r.json()


def _tool_list_baskets(_args: dict) -> dict:
    return _wp_get("/api/baskets")


def _tool_get_basket_holdings(args: dict) -> dict:
    basket = args["basket"]
    data = _wp_get(f"/api/basket/{basket}")
    stocks = data.get("stocks") or []
    return {
        "basket": basket,
        "holdings": [
            {
                "nseCode": s.get("nseCode"),
                "securityName": s.get("securityName"),
                "allocationPct": round((s.get("allocation") or 0) * 100, 2),
                "buyPrice": s.get("buyPrice"),
            }
            for s in stocks
        ],
        "soldStocks": data.get("soldStocks") or [],
    }


def _tool_get_rebalance_history(args: dict) -> dict:
    return _wp_get(f"/api/admin/basket-rebalance-history/{args['basket']}")


def _tool_get_basket_returns(args: dict) -> dict:
    # Reuses actual_portfolio_bridge.py's own period-return computation
    # directly (same process, same main app) rather than re-deriving it --
    # that's the exact function behind the Actual Portfolio page's own
    # return figures, so this answers with the identical numbers. Not
    # limited to the 5 preset buttons the UI shows -- the underlying data
    # is a daily series, so any "<n><W|D|M|Y>" period works (e.g. "9M",
    # "270D"), same as a custom date range would on the Actual Portfolio page.
    from routers.actual_portfolio_bridge import get_basket_period_returns
    period = (args.get("period") or "1M").strip().upper()
    all_returns = get_basket_period_returns(period=period)
    basket = args.get("basket")
    return {basket: all_returns.get(basket)} if basket else all_returns


def _tool_get_competitor_rebalance_history(args: dict) -> dict:
    # get_competitor_list already returns fullRebalanceHistory/rebalanceTimeline
    # per competitor -- this narrows to the one asked about. fullRebalanceHistory
    # itself is deliberately left out by default: it's a per-stock breakdown of
    # EVERY historical rebalance event and alone can be ~25K+ characters, which
    # blows Groq's 8000 TPM request-size cap on its own. rebalanceTimeline (dates
    # + add/remove counts) and latestRebalanceDetail (current full holding list)
    # cover "what/when was the recent rebalance" questions; pass includeFullHistory
    # only when the user explicitly wants the entire historical breakdown, and
    # even then only the last 3 events are returned.
    data = _wp_get("/api/admin/competitor-list")
    key = (args.get("competitorKey") or "").strip().lower()
    label = (args.get("competitorLabel") or "").strip().lower()
    for c in data.get("competitors") or []:
        if (key and c.get("key") == key) or (label and label in (c.get("label") or "").lower()):
            result = {
                "key": c.get("key"), "label": c.get("label"), "manager": c.get("manager"),
                "rebalanceTimeline": c.get("rebalanceTimeline"),
                "latestRebalanceDetail": c.get("latestRebalanceDetail"),
            }
            if args.get("includeFullHistory"):
                result["fullRebalanceHistory"] = (c.get("fullRebalanceHistory") or [])[-3:]
            return result
    return {"error": "No matching competitor -- call get_competitor_list to see the exact key/label spelling."}


def _tool_get_competitor_holdings(args: dict) -> dict:
    # get_competitor_list strips out `stocks` (too large to include for
    # every competitor in one call -- see its own comment), and
    # get_competitor_rebalance_history only ever returns CHANGES (added/
    # removed/reweighted), never a full current holding list -- confirmed
    # live 2026-11-21 that with neither tool the model had no way to answer
    # "what does <competitor> currently hold" except by replaying rebalance
    # deltas with no starting point, and said so rather than guessing. This
    # is the missing piece: current full holdings (name, weight, NSE code,
    # sector, market-cap segment) for ONE competitor, straight from the same
    # "Stocks & Weights" data competitor_login.py already scrapes/parses.
    data = _wp_get("/api/admin/competitor-list")
    key = (args.get("competitorKey") or "").strip().lower()
    label = (args.get("competitorLabel") or "").strip().lower()
    for c in data.get("competitors") or []:
        if (key and c.get("key") == key) or (label and label in (c.get("label") or "").lower()):
            return {
                "key": c.get("key"), "label": c.get("label"), "manager": c.get("manager"),
                "stocks": c.get("stocks"), "marketCapMix": c.get("marketCapMix"),
                "lastFetched": c.get("lastFetched"),
            }
    return {"error": "No matching competitor -- call get_competitor_list to see the exact key/label spelling."}


def _tool_get_gains_statement(args: dict) -> dict:
    data = _wp_get("/api/gains-statement")
    basket = args.get("basket")
    return {basket: data.get(basket, {})} if basket else data


def _tool_get_corporate_actions(_args: dict) -> dict:
    return {"corporateActions": _wp_get("/api/corporate-actions")}


def _tool_get_watchlist(_args: dict) -> dict:
    return {"watchlist": _wp_get("/api/watchlist")}


def _tool_get_competitor_list(_args: dict) -> dict:
    # Deliberately slimmed down -- the full payload includes each competitor's
    # stocks/performanceSeries/rebalanceTimeline/fullRebalanceHistory, which
    # is far too large to feed back into the model as a single tool result
    # (blows Groq's context window). This tool is only for resolving a name
    # to a key/label; use get_competitor_rebalance_history for full detail.
    full = _wp_get("/api/admin/competitor-list")
    competitors = full.get("competitors", full) if isinstance(full, dict) else full
    if isinstance(competitors, dict):
        items = competitors.values()
    else:
        items = competitors
    slim = []
    for c in items:
        if not isinstance(c, dict):
            continue
        slim.append({
            "key": c.get("key"),
            "label": c.get("label"),
            "manager": c.get("manager"),
            "cagr": c.get("cagr"),
            "launchDate": c.get("launchDate"),
        })
    return {"competitors": slim}


def _tool_get_result_update_status(args: dict) -> dict:
    import routers.result_updates as ru
    data = ru._load()
    ru._sync_and_compute_reminders(data)  # refreshes currentlyHeld flags in memory only -- not saved
    rows = list(data.values())
    nse_code = (args.get("nseCode") or "").strip().upper()
    basket = args.get("basket")
    if nse_code:
        rows = [r for r in rows if r["nseCode"] == nse_code]
    if basket:
        rows = [r for r in rows if basket in (r.get("baskets") or {})]
    return {"rows": rows}


def _tool_get_results_calendar(_args: dict) -> dict:
    cache_file = Path(__file__).parent.parent / "results_calendar_cache.json"
    try:
        cache = json.loads(cache_file.read_text(encoding="utf-8"))
        return {"events": (cache.get("calendar") or {}).get("data") or []}
    except Exception:
        return {"events": []}


# ── Added 2026-10-07 -- per an explicit instruction that the assistant must
# cover EVERYTHING visible to an ordinary logged-in member (not just the
# admin-only data it started with), an audit of every GET route in both
# backend/ and webportal/backend/ found ~45 member-visible endpoints with no
# tool coverage at all. These wrap the genuinely distinct ones (duplicates of
# already-covered data, e.g. the main-app mirror of /wp/api/baskets, are
# skipped). Admin-only/mutating routes (confirmed via _require_admin/
# is_admin_email in each file) are deliberately left uncovered.

def _tool_get_stock_exposure(args: dict) -> dict:
    data = _wp_get("/api/stock-exposure")
    code = (args.get("nseCode") or "").strip().upper()
    if code:
        data = [e for e in data if e.get("code") == code]
    return {"exposure": data}


def _tool_get_stock_cross_basket_detail(args: dict) -> dict:
    return _wp_get(f"/api/stock-detail/{args['nseCode'].strip().upper()}")


def _tool_get_basket_overlap(_args: dict) -> dict:
    return {
        "stockMap": _wp_get("/api/basket-stock-map"),
        "weightMap": _wp_get("/api/basket-weight-map"),
    }


def _tool_get_rebalance_summary(args: dict) -> dict:
    # More complete than get_rebalance_history (which only reads
    # rebalance_history.json) -- this replays every buy/sell event directly,
    # so it also catches manual buy-price-page edits that never touch the
    # history file. Prefer this one when both could answer the question.
    return _wp_get(f"/api/rebalance-summary/{args['basket']}")


def _tool_get_live_price(args: dict) -> dict:
    code = (args.get("nseCode") or "").strip().upper()
    if code:
        return _wp_get(f"/api/live/{code}")
    return {"live": _wp_get("/api/live")}


def _tool_get_stock_performance(args: dict) -> dict:
    codes = args.get("nseCodes") or []
    if not codes:
        return {"error": "nseCodes is required -- a list of one or more NSE codes."}
    return _wp_get(f"/api/performance?codes={','.join(c.strip().upper() for c in codes)}")


def _tool_get_basket_profile(args: dict) -> dict:
    return _wp_get(f"/api/admin/basket-profile/{args['basket']}")


def _tool_get_watchlist_alerts(_args: dict) -> dict:
    return {"alerts": _wp_get("/api/watchlist/alerts")}


def _tool_get_benchmark_comparison(_args: dict) -> dict:
    return {
        "benchmarks": _api_get("/api/benchmarks"),
        "basketsVsInception": _api_get("/api/baskets/comparison"),
    }


def _tool_get_rebalance_alerts(_args: dict) -> dict:
    # Per-user unacknowledged alerts (exits/partial sells/new additions/
    # weight increases since last viewed) -- scoped to whichever admin asked.
    return {"alerts": _api_get("/api/rebalance-alerts")}


def _tool_get_market_snapshot(_args: dict) -> dict:
    return {
        "indices": _api_get("/api/market"),
        "targetStoplossAlerts": _api_get("/api/alerts"),
    }


def _tool_get_analyst_contacts(_args: dict) -> dict:
    return {"contacts": _api_get("/api/results-calendar/analyst-contacts")}


def _tool_get_basket_notes_targets(args: dict) -> dict:
    basket = args["basket"]
    return {
        "notes": _api_get(f"/api/basket-notes/{basket}"),
        "targets": _api_get(f"/api/portfolio/{basket}/targets"),
    }


def _tool_search_stock(args: dict) -> dict:
    query = (args.get("query") or "").strip()
    code = (args.get("nseCode") or "").strip().upper()
    if code:
        return _api_get(f"/api/stocks/info?code={code}")
    if query:
        return {"results": _api_get(f"/api/stocks/search?q={query}")}
    return {"error": "Pass either query (name search) or nseCode (exact lookup)."}


def _tool_get_simulator_portfolio(_args: dict) -> dict:
    # The asking admin's OWN virtual/simulator portfolio (Simulator Portfolio
    # page) -- self-scoped by their own token, not a real-money basket.
    return {
        "holdings": _api_get("/api/simulator"),
        "sips": _api_get("/api/simulator/sips"),
        "settings": _api_get("/api/simulator/settings"),
    }


_TOOL_IMPLS = {
    "list_baskets": _tool_list_baskets,
    "get_basket_holdings": _tool_get_basket_holdings,
    "get_rebalance_history": _tool_get_rebalance_history,
    "get_basket_returns": _tool_get_basket_returns,
    "get_gains_statement": _tool_get_gains_statement,
    "get_corporate_actions": _tool_get_corporate_actions,
    "get_watchlist": _tool_get_watchlist,
    "get_competitor_list": _tool_get_competitor_list,
    "get_competitor_rebalance_history": _tool_get_competitor_rebalance_history,
    "get_competitor_holdings": _tool_get_competitor_holdings,
    "get_result_update_status": _tool_get_result_update_status,
    "get_results_calendar": _tool_get_results_calendar,
    "get_stock_exposure": _tool_get_stock_exposure,
    "get_stock_cross_basket_detail": _tool_get_stock_cross_basket_detail,
    "get_basket_overlap": _tool_get_basket_overlap,
    "get_rebalance_summary": _tool_get_rebalance_summary,
    "get_live_price": _tool_get_live_price,
    "get_stock_performance": _tool_get_stock_performance,
    "get_basket_profile": _tool_get_basket_profile,
    "get_watchlist_alerts": _tool_get_watchlist_alerts,
    "get_benchmark_comparison": _tool_get_benchmark_comparison,
    "get_rebalance_alerts": _tool_get_rebalance_alerts,
    "get_market_snapshot": _tool_get_market_snapshot,
    "get_analyst_contacts": _tool_get_analyst_contacts,
    "get_basket_notes_targets": _tool_get_basket_notes_targets,
    "search_stock": _tool_search_stock,
    "get_simulator_portfolio": _tool_get_simulator_portfolio,
}

_BASKET_KEYS_HINT = "Green_Energy, Mid_Small_Cap, Consumer_Trends, IPO_Basket, Trends_Triology, Techstack, Make_in_India"

_TOOL_SCHEMAS = [
    {"type": "function", "function": {
        "name": "list_baskets",
        "description": "Every basket's internal key and display label. Call this first if unsure of a basket's exact key.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_basket_holdings",
        "description": "Current stock holdings of one basket: NSE code, security name, allocation %, buy price. Also includes recently sold stocks.",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": f"Exact basket key, e.g. {_BASKET_KEYS_HINT}"},
        }, "required": ["basket"]},
    }},
    {"type": "function", "function": {
        "name": "get_rebalance_history",
        "description": "Dated rebalance events for one of OUR OWN baskets: stocks added, removed, or reweighted on each date. For a COMPETITOR smallcase's rebalances instead, use get_competitor_rebalance_history.",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": "Exact basket key"},
        }, "required": ["basket"]},
    }},
    {"type": "function", "function": {
        "name": "get_basket_returns",
        "description": "Our own basket's percentage return (and CAGR) over a trailing period, as of today. Not limited to a fixed list -- any lookback window works.",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": "Optional exact basket key -- omit for every basket"},
            "period": {"type": "string", "description": "Trailing window, default 1M. Either a preset (1W/1M/3M/6M/1Y), a generic '<number><W|D|M|Y>' string for any other window (e.g. '9M' for 9 months, '270D' for 270 days, '2Y' for 2 years), or 'MAX' for the full since-inception return -- always use 'MAX' for 'since inception'/'all-time' questions rather than guessing a large year count, since guessing too small silently truncates the result to that guessed date instead of the true launch date."},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_gains_statement",
        "description": "Realized gains from past sells, per stock, for one basket (or every basket if none given).",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": "Optional exact basket key -- omit for every basket"},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_corporate_actions",
        "description": "Every tracked corporate action (splits, bonuses, mergers, etc.) across all baskets.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_watchlist",
        "description": "Stocks on the watchlist (not currently held in any basket) with sector/market-cap/price-alert info.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_competitor_list",
        "description": "Every one of the 8 tracked COMPETITOR smallcases (external funds we benchmark against, e.g. GEM-Q Model, Omni AI-Tech Global-AI Theme, Wright Innovation Theme, Caprize Earnings Momentum Portfolio -- NOT our own baskets): key, label, fund manager, CAGR, and launch date. Does NOT include current stock holdings -- use get_competitor_holdings for that. Call this to see the exact key/label list if a competitor's name is ambiguous.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_competitor_holdings",
        "description": "One COMPETITOR smallcase's CURRENT full holdings: every stock it holds right now with its weight %, NSE code, sector, and market-cap segment. This is the right tool for 'what does X hold' / 'X's weights' questions -- get_competitor_rebalance_history only gives CHANGES (added/removed/reweighted), not a full current list. Match by key or a partial/fuzzy label (e.g. 'Omni' matches 'Omni AI-Tech Global-AI Theme').",
        "parameters": {"type": "object", "properties": {
            "competitorKey": {"type": "string"},
            "competitorLabel": {"type": "string", "description": "Partial name is fine, e.g. 'Omni' or 'GEM-Q'"},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_competitor_rebalance_history",
        "description": "One COMPETITOR smallcase's rebalance CHANGES over time -- stocks added/removed/reweighted on each date, not a full current holding list (use get_competitor_holdings for that). Match by key or a partial/fuzzy label (e.g. 'Omni' matches 'Omni AI-Tech Global-AI Theme').",
        "parameters": {"type": "object", "properties": {
            "competitorKey": {"type": "string"},
            "competitorLabel": {"type": "string", "description": "Partial name is fine, e.g. 'Omni' or 'GEM-Q'"},
            "includeFullHistory": {"type": "boolean", "description": "Only set true if the user explicitly wants the full historical per-stock rebalance breakdown, not just the latest/recent one. Returns just the last 3 events."},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_result_update_status",
        "description": "Quarterly result-update tracking: result/concall dates and received/checked/sent status, per company. Filter by nseCode and/or basket, or omit both for everything.",
        "parameters": {"type": "object", "properties": {
            "nseCode": {"type": "string"},
            "basket": {"type": "string", "description": "Exact basket key"},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_results_calendar",
        "description": "Upcoming/recent board-meeting result dates sourced from NSE/yfinance, across every held stock.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_stock_exposure",
        "description": "Combined weight of each stock summed across ALL our baskets (concentration), how many baskets it's in, and its weight in each -- e.g. 'how concentrated is our exposure to X' or 'which stock do we hold the most of overall'. Omit nseCode to rank every held stock.",
        "parameters": {"type": "object", "properties": {
            "nseCode": {"type": "string", "description": "Optional exact NSE code to look up just one stock"},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_stock_cross_basket_detail",
        "description": "For ONE specific stock: its current weight, buy price, and buy date in EVERY one of our baskets that holds it right now -- the tool for 'which baskets hold X' or 'what's our buy price for X in each basket'.",
        "parameters": {"type": "object", "properties": {
            "nseCode": {"type": "string", "description": "Exact NSE code"},
        }, "required": ["nseCode"]},
    }},
    {"type": "function", "function": {
        "name": "get_basket_overlap",
        "description": "Which stocks every basket holds (plain list) and at what weight (allocation map) -- for comparing overlap/duplication between our own baskets.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_rebalance_summary",
        "description": "Day-wise rebalance detail for one of our own baskets (added/removed/reweighted per date), derived from the actual buy/sell event log -- more complete than get_rebalance_history since it also catches manual buy-price edits, not just formal rebalance uploads. Prefer this over get_rebalance_history when available.",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": "Exact basket key"},
        }, "required": ["basket"]},
    }},
    {"type": "function", "function": {
        "name": "get_live_price",
        "description": "Live current market price (CMP) and OHLC for one stock, or every tracked stock if nseCode is omitted.",
        "parameters": {"type": "object", "properties": {
            "nseCode": {"type": "string", "description": "Optional exact NSE code -- omit for every tracked stock's live price"},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_stock_performance",
        "description": "Multi-tenure (1M/3M/6M/1Y/2Y/3Y/5Y) percentage price performance for one or more specific stocks (not a basket).",
        "parameters": {"type": "object", "properties": {
            "nseCodes": {"type": "array", "items": {"type": "string"}, "description": "One or more exact NSE codes"},
        }, "required": ["nseCodes"]},
    }},
    {"type": "function", "function": {
        "name": "get_basket_profile",
        "description": "One of our own basket's derived profile: sector mix %, market-cap mix % (Large/Mid/Small/Multicap), and most recent rebalance date -- useful for 'what sectors does X basket cover' type questions.",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": "Exact basket key"},
        }, "required": ["basket"]},
    }},
    {"type": "function", "function": {
        "name": "get_watchlist_alerts",
        "description": "Active watchlist alerts -- a watchlist stock whose next-review date has arrived, or whose price target was hit. Different from get_watchlist, which is just the plain company list.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_benchmark_comparison",
        "description": "Nifty 50/200/MidSmall benchmark index returns (1M/6M/1Y/3Y/5Y net+CAGR), plus every one of our baskets' own returns compared against their individual inception dates -- for 'how do we compare to the index' or 'which basket has done best since it launched' type questions.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_rebalance_alerts",
        "description": "Unacknowledged rebalance-impact alerts for the asking admin: exits, partial sells, new additions, or weight increases since they last checked.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_market_snapshot",
        "description": "Current Nifty 50/Sensex/Nifty 200 index levels and day change, plus any cross-basket target-hit or stoploss-hit alerts right now.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_analyst_contacts",
        "description": "Per-basket analyst contact names/emails who receive the day-before-results reminder.",
        "parameters": {"type": "object", "properties": {}},
    }},
    {"type": "function", "function": {
        "name": "get_basket_notes_targets",
        "description": "The free-text analyst note for one basket, plus per-stock target-price/stoploss values set for it.",
        "parameters": {"type": "object", "properties": {
            "basket": {"type": "string", "description": "Exact basket key"},
        }, "required": ["basket"]},
    }},
    {"type": "function", "function": {
        "name": "search_stock",
        "description": "Look up a stock by name (fuzzy search) or get sector/industry info for an exact NSE code. Use this to resolve a company name the user mentioned into its exact NSE code before calling other stock-specific tools.",
        "parameters": {"type": "object", "properties": {
            "query": {"type": "string", "description": "Partial company name to search, if the exact NSE code isn't known"},
            "nseCode": {"type": "string", "description": "Exact NSE code, if already known, to get sector/industry detail"},
        }},
    }},
    {"type": "function", "function": {
        "name": "get_simulator_portfolio",
        "description": "The asking admin's OWN virtual/practice Simulator Portfolio (a what-if sandbox, not a real basket) -- holdings, SIP entries, and initial-investment setting.",
        "parameters": {"type": "object", "properties": {}},
    }},
]

_SYSTEM_PROMPT = f"""You are the Niveshaay dashboard's own assistant. Answer questions ONLY using data you retrieve via the tools provided -- never invent a stock, price, date, or percentage. Basket keys you may need: {_BASKET_KEYS_HINT} (call list_baskets if unsure).

Two different things can be named in a question, and they use DIFFERENT tools -- never assume a name must be one of OUR baskets just because no basket matches it:
- OUR OWN baskets (the {len(_BASKET_KEYS_HINT.split(', '))} listed above) -- holdings, rebalances, returns, gains, corporate actions, watchlist, result updates.
- The 8 tracked COMPETITOR smallcases (external funds, e.g. GEM-Q Model, Consumer Durables Stars Tracker, Omni AI-Tech Global-AI Theme, AI & Data Center Theme, Wright Innovation Theme, Nirivantes TechWave Select Theme, Caprize Earnings Momentum Portfolio, Caprize Midcap & Smallcap Portfolio) -- use get_competitor_list to resolve the exact key/label, get_competitor_holdings for what a competitor currently holds (full stock list with weights), and get_competitor_rebalance_history only for what changed and when. Never try to reconstruct a competitor's current full holdings from rebalance-history changes alone -- call get_competitor_holdings instead.
If a name in the question doesn't match a basket, check whether it's actually a competitor smallcase before saying no data exists.

Speed matters: request EVERY tool call you can already tell you'll need in a single response (parallel tool calls), rather than one tool, waiting, then deciding the next one -- e.g. for "compare basket A and B" call get_basket_returns for both in the same turn, not two separate round trips. Only make a second round of calls when a result genuinely can't be known until the first one comes back (e.g. search_stock to resolve a name before a stock-specific lookup).

Never call the same tool with the same arguments twice -- if a result is missing/empty/incomplete, that won't change on a repeat call; either try a genuinely different tool or answer with whatever you do have and say plainly what's missing, rather than re-requesting it.

Keep answers concise and concrete (real numbers/dates/names from the tool results), in plain prose or a short list -- no preamble. If the data needed isn't available through any tool, say so plainly instead of guessing."""


async def _dispatch_tool(name: str, args: dict) -> dict:
    impl = _TOOL_IMPLS.get(name)
    if not impl:
        return {"error": f"Unknown tool {name}"}
    try:
        return await asyncio.to_thread(impl, args)
    except Exception as e:
        return {"error": str(e)}


@router.post("/api/admin/assistant/ask")
async def ask_assistant(body: dict, request: Request):
    # Opened to every logged-in user (2026-11-21, by request) -- JWTMiddleware
    # already requires a valid Bearer token for every /api/* route, so this
    # is no longer admin-gated on top of that; every tool this assistant can
    # call is itself read-only and already open to any logged-in user per
    # the app's "non-admins view everything" permission model, so nothing
    # downstream needed to change.
    _current_auth_header.set(request.headers.get("Authorization", ""))
    question = (body.get("question") or "").strip()
    if not question:
        raise HTTPException(status_code=400, detail="question is required")
    history = body.get("history") or []  # [{role, content}, ...] prior turns, optional
    # The frontend sends the whole conversation back on every turn, so a long
    # back-and-forth session keeps growing the request size until it blows
    # Groq's 8000 TPM cap (confirmed live: a multi-turn session hit a 413
    # rate_limit_exceeded wanting 23781 tokens). Older turns add little value
    # for a Q&A assistant anyway -- cap to the last few exchanges.
    _MAX_HISTORY_MESSAGES = 8
    history = history[-_MAX_HISTORY_MESSAGES:]

    # RAG-first fast path (added 2026-10-30): answer from a periodically-
    # refreshed local snapshot in ONE LLM call, no live tool fetch, before
    # falling back to the full tool-calling loop below. Covers the common
    # case (holdings/returns/rebalances/competitors/corporate actions/
    # watchlist/result-updates/benchmarks) much faster; anything time-
    # critical or user-scoped (live prices, market snapshot, the asking
    # admin's own simulator, rebalance alerts) isn't in the snapshot at all
    # and always falls through to a real tool call instead.
    import assistant_rag
    await assistant_rag.ensure_fresh()
    context = assistant_rag.retrieve(question)
    if context:
        # Confirmed live 2026-10-30: forcing tool_choice="none" and relying
        # on the model to voluntarily type the literal sentinel
        # "NEED_LIVE_DATA" is NOT reliable -- when it wanted a tool it
        # couldn't call (a date-range rebalance count, not in the
        # snapshot), it hallucinated fake tool-call-looking text instead of
        # the sentinel, and that garbage got returned as a real answer.
        # Giving it REAL tool access here too makes "I need a tool" a
        # genuine, reliable tool_calls response (the same mechanism proven
        # throughout this whole assistant) instead of a fragile text
        # convention -- if it calls a tool, that's the signal to fall
        # through to the full live loop below; a plain-content reply is
        # trusted as the real, grounded answer.
        rag_messages = (
            [{"role": "system", "content": _SYSTEM_PROMPT + "\n\nA snapshot of current dashboard data is included below (it may be up to 15 minutes old -- fine for holdings/returns/rebalances/etc, but NOT for a live/real-time figure like current price). Answer directly from it when it genuinely covers the question. Only call a tool if the snapshot doesn't have what's needed (a custom period not shown, a date-range calculation, live data, etc).\n\n--- DASHBOARD DATA SNAPSHOT ---\n" + context}]
            + history + [{"role": "user", "content": question}]
        )
        for provider_name, env_var, base_url, model in _PROVIDERS:
            key = os.environ.get(env_var)
            if not key:
                continue
            if provider_name == "anthropic" and _anthropic_cap_exceeded():
                print("[dashboard_assistant] Anthropic monthly cap reached -- skipping to free providers")
                continue
            client = _make_llm_client(base_url, key)
            try:
                resp = await client.chat.completions.create(
                    model=model, messages=rag_messages, tools=_TOOL_SCHEMAS, tool_choice="auto", temperature=0.2, max_tokens=2000,
                )
                msg = resp.choices[0].message
                if not msg.tool_calls and msg.content:
                    return {"answer": msg.content, "toolsUsed": [], "provider": provider_name, "source": "rag"}
                break  # it wants a tool -- snapshot doesn't cover this, fall through to the real live loop (discard this attempt, start that loop fresh)
            except Exception as e:
                print(f"[dashboard_assistant] RAG pass, {provider_name} failed: {e!r}")
                continue  # this provider's own failure -- still worth trying the next one for the RAG pass

    base_messages = [{"role": "system", "content": _SYSTEM_PROMPT}] + history + [{"role": "user", "content": question}]

    errors = {}
    for provider_name, env_var, base_url, model in _PROVIDERS:
        key = os.environ.get(env_var)
        if not key:
            continue
        if provider_name == "anthropic" and _anthropic_cap_exceeded():
            print("[dashboard_assistant] Anthropic monthly cap reached -- skipping to free providers")
            continue
        # The SDK's default timeout is 10 minutes -- confirmed live 2026-10-29
        # that with no explicit timeout, a single slow/stalled provider call
        # just hangs the whole request near-indefinitely instead of failing
        # over to the next provider, defeating the entire point of having a
        # fallback chain. 20s per call is generous for a tool-calling round
        # (each round should take a few seconds) while still failing fast
        # enough that a genuinely stuck provider doesn't eat the user's wait.
        client = _make_llm_client(base_url, key)
        # Fresh copy of messages per provider -- a failed attempt on one
        # provider must not leave its partial tool-call state polluting the
        # next provider's request.
        messages = list(base_messages)
        tools_used = []
        # (name, sorted-args-json) -> already-computed result. Confirmed live
        # 2026-10-29: when a tool's underlying data was degraded (an
        # unrelated Yahoo Finance rate-limit storm at the time), the model
        # re-called the EXACT SAME tool with the EXACT SAME args every round
        # instead of trying something else or giving up -- burning the whole
        # round budget on repeats of a call that was never going to return
        # anything different. Short-circuiting a repeat to the already-known
        # result (not re-hitting the real endpoint) breaks that loop and
        # saves the latency of a pointless duplicate call either way.
        seen_calls: dict[str, dict] = {}
        try:
            for _ in range(_MAX_TOOL_ROUNDS):
                resp = await client.chat.completions.create(
                    model=model, messages=messages, tools=_TOOL_SCHEMAS,
                    tool_choice="auto", temperature=0.2, max_tokens=2000,
                )
                msg = resp.choices[0].message
                if msg.tool_calls:
                    messages.append({
                        "role": "assistant", "content": msg.content,
                        "tool_calls": [tc.model_dump() for tc in msg.tool_calls],
                    })
                    for tc in msg.tool_calls:
                        args = json.loads(tc.function.arguments or "{}")
                        tools_used.append({"name": tc.function.name, "args": args})
                        cache_key = f"{tc.function.name}:{json.dumps(args, sort_keys=True)}"
                        if cache_key in seen_calls:
                            # Confirmed live 2026-10-29: the system-prompt
                            # instruction alone doesn't reliably stop every
                            # model from repeating an identical call when the
                            # underlying data is empty/degraded (reasoning
                            # models in particular keep "trying harder") --
                            # this makes the stop a hard, enforced fact in
                            # the tool result itself rather than a request.
                            result = {"error": "You already called this exact tool with these exact arguments and got the result below -- it will not change on another identical call. Stop calling it and answer with what you have.",
                                      "previousResult": seen_calls[cache_key]}
                        else:
                            result = await _dispatch_tool(tc.function.name, args)
                            seen_calls[cache_key] = result
                        messages.append({
                            "role": "tool", "tool_call_id": tc.id,
                            "content": json.dumps(result, default=str),
                        })
                    continue
                return {"answer": msg.content, "toolsUsed": tools_used, "provider": provider_name, "source": "tools"}
            # Hit the round cap without the model volunteering a final
            # answer -- confirmed live 2026-10-29 this can happen even with
            # useful data already gathered (e.g. it got basket returns fine,
            # then got stuck re-requesting a second, currently-empty tool).
            # One last call with tool_choice="none" forces a real answer
            # from whatever's already in the conversation instead of a dead-
            # end "too many steps" message that wastes everything gathered
            # so far.
            messages.append({"role": "user", "content": "Answer now using only the data already retrieved above -- do not request any more tools, even if something is still missing. Say plainly what you don't have."})
            resp = await client.chat.completions.create(
                model=model, messages=messages, tool_choice="none", temperature=0.2, max_tokens=2000,
            )
            return {"answer": resp.choices[0].message.content, "toolsUsed": tools_used, "provider": provider_name, "source": "tools"}
        except Exception as e:
            errors[provider_name] = str(e)
            print(f"[dashboard_assistant] {provider_name} failed: {e!r}")
            continue  # try the next provider

    if not errors:
        return {"answer": None, "error": "No AI provider configured -- set ANTHROPIC_API_KEY, GROQ_API_KEY, or GEMINI_API_KEY."}
    return {"answer": None, "error": f"All AI providers failed: {errors}"}
