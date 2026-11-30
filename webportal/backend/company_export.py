"""Consolidated "which baskets hold this company" export for the Overview
tab -- one row per distinct company currently held across EVERY basket
(IPO_Recommendations included), with the basket(s) it's held in and that
basket's current allocation weight in parentheses, e.g. "Mid & Small Cap
(4.00%)". Built fresh from portfolios.json on every request rather than
cached, so a rebalance pushed a minute ago is already reflected the next
time someone clicks Export -- no separate refresh step needed.

Companies are grouped by NSE code (not by name) wherever a code is on
file, since the same stock can be recorded with a full security name in
one basket and only a bare code in another -- grouping by name alone would
split one company into two rows. A stock with no NSE code at all (rare)
falls back to its name as the identity key.

Read-only, open to any logged-in user -- same as every other basket-read
endpoint in this app."""
import io

import openpyxl
from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from openpyxl.styles import Font

from persistence import BASKET_DISPLAY_NAMES, _load_portfolios

router = APIRouter()


@router.get("/api/admin/companies-export")
async def export_companies():
    portfolios = _load_portfolios()

    by_identity: dict[str, dict] = {}  # identity -> {"name": str, "baskets": {label: weight_pct}}
    for basket, label in BASKET_DISPLAY_NAMES.items():
        for s in portfolios.get(basket, []):
            code = (s.get("nseCode") or "").strip().upper()
            name = (s.get("securityName") or "").strip()
            identity = code or name
            if not identity:
                continue
            entry = by_identity.setdefault(identity, {"name": name or identity, "baskets": {}})
            if name:
                entry["name"] = name
            entry["baskets"][label] = round((s.get("allocation") or 0) * 100, 2)

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Companies"
    ws.append(["Company Name", "Equity Baskets"])
    for cell in ws[1]:
        cell.font = Font(bold=True)
    for identity in sorted(by_identity, key=lambda k: by_identity[k]["name"].lower()):
        entry = by_identity[identity]
        baskets_str = ", ".join(f"{label} ({weight:.2f}%)" for label, weight in sorted(entry["baskets"].items()))
        ws.append([entry["name"], baskets_str])
    ws.column_dimensions["A"].width = 42
    ws.column_dimensions["B"].width = 70
    ws.freeze_panes = "A2"

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=company-holdings.xlsx"},
    )
