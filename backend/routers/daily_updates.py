"""Daily update recipients -- who gets the end-of-day Niveshaay basket update, and on which channel.

Managed from the Admin panel ("Daily update recipients"): name, mobile, email, and a WhatsApp switch
and an Email switch per person. Saved under the key "daily_update_recipients" (backend/
daily_update_recipients.json in local dev, Postgres when DATABASE_URL is set) with pg_store directly
-- deliberately NOT through main.py's _save_json_push, so phone numbers and emails are never
committed to GitHub.

The message itself is sent by the "ajay portfolio" app on Jay's PC (app/daily.py, 17:00-21:30 IST
once NSE's closing file is out). It reads this same file fresh on every send and writes the result
to daily_update_status.json, which GET returns as "last" so the panel can show it.
"""
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from fastapi import APIRouter, Body, HTTPException, Request

from auth import is_admin_email
from common import pg_store as _pg

router = APIRouter()

_BACKEND = Path(__file__).resolve().parents[1]
_FILE = _BACKEND / "daily_update_recipients.json"
_STATUS = _BACKEND / "daily_update_status.json"
_KEY = "daily_update_recipients"
_SENDER = "http://127.0.0.1:8765"          # the ajay portfolio app (only on Jay's PC)

_PHONE = re.compile(r"^\+\d{8,15}$")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _admin(request: Request) -> str:
    user = getattr(request.state, "user", None)
    if not is_admin_email(user):
        raise HTTPException(status_code=403, detail="Admin only")
    return user


# The sender runs on Jay's PC and reads the LOCAL list file. On the live server (Postgres) a list saved
# here would never reach it, so the section is view-only there and says where to manage it.
_REMOTE_MSG = ("Daily updates are sent from Jay's PC, so the recipient list is managed there "
               "(the dashboard at localhost:8000), not on the live site.")


def _remote() -> bool:
    return _pg.pg_active()


def _local_only() -> None:
    if _remote():
        raise HTTPException(status_code=409, detail=_REMOTE_MSG)


def _load() -> list:
    data = _pg.load_json(_KEY, _FILE, [])
    return data if isinstance(data, list) else []


def _save(rows: list) -> None:
    _pg.save_json(_KEY, _FILE, rows)


def _audit(user: str, event: str, details: str) -> None:
    try:
        from auth import _log_audit
        _log_audit(user, event, details)
    except Exception:
        pass


def _clean(body: dict, current: dict | None = None) -> dict:
    """Validated record from the request body (merged over `current` when editing)."""
    cur = dict(current or {})
    had = {f: bool(cur.get(f)) for f in ("phone", "email")}
    if "name" in body:
        cur["name"] = (body.get("name") or "").strip()
    if "phone" in body:
        cur["phone"] = re.sub(r"[\s\-()]", "", (body.get("phone") or "").strip())
    if "email" in body:
        cur["email"] = (body.get("email") or "").strip().lower()
    for k in ("sendWhatsapp", "sendEmail"):
        if k in body:
            cur[k] = bool(body.get(k))
    # adding a mobile/email through Edit switches that channel on (unless the request says otherwise),
    # so a newly added address isn't silently left off
    for f, k in (("phone", "sendWhatsapp"), ("email", "sendEmail")):
        if current is not None and k not in body and cur.get(f) and not had[f]:
            cur[k] = True
    cur.setdefault("sendWhatsapp", bool(cur.get("phone")))
    cur.setdefault("sendEmail", bool(cur.get("email")))

    if not cur.get("name"):
        raise HTTPException(status_code=400, detail="Name is required")
    if not cur.get("phone") and not cur.get("email"):
        raise HTTPException(status_code=400, detail="Give a mobile number, an email, or both")
    if cur.get("phone") and not _PHONE.match(cur["phone"]):
        raise HTTPException(status_code=400, detail="Mobile must include the country code, e.g. +919999999999")
    if cur.get("email") and not _EMAIL.match(cur["email"]):
        raise HTTPException(status_code=400, detail="That email address doesn't look right")
    if cur["sendWhatsapp"] and not cur.get("phone"):
        raise HTTPException(status_code=400, detail="Add a mobile number to switch WhatsApp on")
    if cur["sendEmail"] and not cur.get("email"):
        raise HTTPException(status_code=400, detail="Add an email address to switch Email on")
    return cur


def _dupe(rows: list, rec: dict, skip_id: str | None = None) -> None:
    for r in rows:
        if r.get("id") == skip_id:
            continue
        if rec.get("phone") and r.get("phone") == rec["phone"]:
            raise HTTPException(status_code=409, detail=f"{r.get('name') or 'Someone'} already has this mobile number")
        if rec.get("email") and r.get("email") == rec["email"]:
            raise HTTPException(status_code=409, detail=f"{r.get('name') or 'Someone'} already has this email")


def _raw_status() -> dict:
    try:
        import json
        return json.loads(_STATUS.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _status() -> dict:
    """Last send result written by the sender, with names instead of raw numbers (per-person detail removed)."""
    st = _raw_status()
    by_phone = {r.get("phone"): r.get("name") for r in _load() if r.get("phone")}
    for k in ("last", "lastTest"):
        (st.get(k) or {}).pop("people", None)
        for w in (st.get(k) or {}).get("whatsapp") or []:
            w["name"] = by_phone.get(w.get("to"))
    return st


def _ist_today() -> str:
    return datetime.now(timezone(timedelta(hours=5, minutes=30))).date().isoformat()


def _digits(p) -> str:
    return "".join(c for c in str(p or "") if c.isdigit())


def _today_for(rec: dict, last: dict) -> dict | None:
    """Has this person got TODAY's update, per switched-on channel: 'sent' | 'failed' | 'missed' (not part of
    it -- added or switched on later, or the address changed) | None (channel off). None overall = today's
    update hasn't gone out yet."""
    if not last or last.get("date") != _ist_today() or last.get("test"):
        return None
    o = (last.get("people") or {}).get(rec.get("id")) or {}

    def ch(on, contact, got, same):
        if not (on and contact):
            return None
        if not got or not same(got.get("to"), contact):
            return "missed"
        ok = got.get("sent") if "sent" in got else got.get("status") != "FAILED"
        return "sent" if ok else "failed"
    return {
        "whatsapp": ch(rec.get("sendWhatsapp"), rec.get("phone"), o.get("whatsapp"), lambda a, b: _digits(a) == _digits(b)),
        "email": ch(rec.get("sendEmail"), rec.get("email"), o.get("email"), lambda a, b: (a or "").lower() == (b or "").lower()),
        "at": last.get("at"),
    }


def _with_today(rows: list) -> list:
    last = _raw_status().get("last") or {}
    return [dict(r, today=_today_for(r, last)) for r in rows]


@router.get("/api/admin/daily-update-recipients")
def list_recipients(request: Request):
    _admin(request)
    if _remote():
        return {"recipients": [], "status": {}, "remote": _REMOTE_MSG}
    return {"recipients": _with_today(_load()), "status": _status()}


@router.post("/api/admin/daily-update-recipients")
def add_recipient(body: dict, request: Request):
    user = _admin(request)
    _local_only()
    rows = _load()
    rec = _clean(body)
    _dupe(rows, rec)
    rec.update(id=uuid.uuid4().hex[:10], addedBy=user, addedAt=datetime.now(timezone.utc).isoformat())
    rows.append(rec)
    _save(rows)
    _audit(user, "daily_update_recipient_added",
           f"Added daily-update recipient: {rec['name']} (WhatsApp {'on' if rec['sendWhatsapp'] else 'off'}, Email {'on' if rec['sendEmail'] else 'off'})")
    return {"recipients": _with_today(rows)}


@router.patch("/api/admin/daily-update-recipients/{rid}")
def edit_recipient(rid: str, body: dict, request: Request):
    user = _admin(request)
    _local_only()
    rows = _load()
    i = next((n for n, r in enumerate(rows) if r.get("id") == rid), None)
    if i is None:
        raise HTTPException(status_code=404, detail="Recipient not found")
    rec = _clean(body, rows[i])
    _dupe(rows, rec, skip_id=rid)
    rec["updatedBy"], rec["updatedAt"] = user, datetime.now(timezone.utc).isoformat()
    rows[i] = rec
    _save(rows)
    _audit(user, "daily_update_recipient_changed",
           f"Changed daily-update recipient: {rec['name']} (WhatsApp {'on' if rec['sendWhatsapp'] else 'off'}, Email {'on' if rec['sendEmail'] else 'off'})")
    return {"recipients": _with_today(rows)}


@router.delete("/api/admin/daily-update-recipients/{rid}")
def remove_recipient(rid: str, request: Request):
    user = _admin(request)
    _local_only()
    rows = _load()
    gone = [r for r in rows if r.get("id") == rid]
    if not gone:
        raise HTTPException(status_code=404, detail="Recipient not found")
    rows = [r for r in rows if r.get("id") != rid]
    _save(rows)
    _audit(user, "daily_update_recipient_removed", f"Removed daily-update recipient: {gone[0].get('name')}")
    return {"recipients": _with_today(rows)}


@router.post("/api/admin/daily-update-recipients/{rid}/test")
def test_recipient(rid: str, request: Request, body: dict | None = Body(None)):
    """Send the latest close report to this one person now, on the channels switched on for them.
    Optional body {"only": "whatsapp"|"email"} tests just that one channel."""
    user = _admin(request)
    _local_only()
    rec = next((r for r in _load() if r.get("id") == rid), None)
    if rec is None:
        raise HTTPException(status_code=404, detail="Recipient not found")
    only = ((body or {}).get("only") or "").lower() or None
    if only not in (None, "whatsapp", "email"):
        raise HTTPException(status_code=400, detail='"only" must be "whatsapp" or "email"')
    phone = rec.get("phone") if rec.get("sendWhatsapp") and only != "email" else None
    email = rec.get("email") if rec.get("sendEmail") and only != "whatsapp" else None
    if only and not (phone if only == "whatsapp" else email):
        label = "WhatsApp" if only == "whatsapp" else "Email"
        raise HTTPException(status_code=400, detail=f"{label} is switched off for {rec.get('name')} -- switch it on first")
    if not phone and not email:
        raise HTTPException(status_code=400, detail="Switch on WhatsApp or Email for this person first")
    # channels with a contact detail that are switched off, so the panel can say why nothing came
    off = [] if only else [c for c, f, k in (("WhatsApp", "phone", "sendWhatsapp"), ("Email", "email", "sendEmail"))
                           if rec.get(f) and not rec.get(k)]
    try:
        r = requests.post(f"{_SENDER}/api/daily/test-to", json={"phone": phone, "email": email}, timeout=180)
    except requests.RequestException:
        raise HTTPException(status_code=503, detail="The daily sender isn't reachable. It runs on Jay's PC "
                                                    "(the 'ajay portfolio' app), so tests only work there.")
    if r.status_code != 200:
        try:
            detail = r.json().get("detail")
        except Exception:
            detail = r.text[:300]
        raise HTTPException(status_code=502, detail=f"Test failed: {detail}")
    out = r.json()
    _audit(user, "daily_update_test_sent", f"Sent a test daily update to {rec['name']}")
    wa = out.get("whatsapp") or []
    em = out.get("email") or {}
    return {
        "date": out.get("date"),
        "whatsapp": None if phone is None else (wa[0].get("status") if wa else "not sent"),
        "whatsappError": (wa[0].get("error") if wa else None) if phone else None,
        "email": None if email is None else ("sent" if em.get("sent") else (em.get("reason") or "not sent")),
        "emailVia": em.get("via") if email and em.get("sent") else None,
        "off": off,
    }


@router.post("/api/admin/daily-update-recipients/{rid}/send-today")
def send_today(rid: str, request: Request):
    """Today's update (the one that already went out this evening) to one person who missed it, on the
    switched-on channels they haven't received it on. A real update, not a test."""
    user = _admin(request)
    _local_only()
    rec = next((r for r in _load() if r.get("id") == rid), None)
    if rec is None:
        raise HTTPException(status_code=404, detail="Recipient not found")
    t = _today_for(rec, _raw_status().get("last") or {})
    if t is None:
        raise HTTPException(status_code=409, detail="Today's update hasn't gone out yet -- "
                                                    f"{rec.get('name')} will get it with everyone else this evening.")
    phone = rec.get("phone") if t["whatsapp"] in ("missed", "failed") else None
    email = rec.get("email") if t["email"] in ("missed", "failed") else None
    if not phone and not email:
        raise HTTPException(status_code=409, detail=f"{rec.get('name')} already has today's update")
    try:
        r = requests.post(f"{_SENDER}/api/daily/send-today-to", json={"id": rid, "phone": phone, "email": email}, timeout=180)
    except requests.RequestException:
        raise HTTPException(status_code=503, detail="The daily sender isn't reachable. It runs on Jay's PC "
                                                    "(the 'ajay portfolio' app), so this only works there.")
    if r.status_code != 200:
        try:
            detail = r.json().get("detail")
        except Exception:
            detail = r.text[:300]
        raise HTTPException(status_code=409 if r.status_code == 409 else 502, detail=str(detail))
    out = r.json()
    wa = out.get("whatsapp") or []
    em = out.get("email") or {}
    _audit(user, "daily_update_catch_up_sent", f"Sent today's daily update to {rec['name']}")
    return {
        "date": out.get("date"),
        "whatsapp": None if phone is None else (wa[0].get("status") if wa else "not sent"),
        "whatsappError": (wa[0].get("error") if wa else None) if phone else None,
        "email": None if email is None else ("sent" if em.get("sent") else (em.get("reason") or "not sent")),
        "recipients": _with_today(_load()),
    }
