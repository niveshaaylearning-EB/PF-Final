"""PaRRVA (CareEdge) verified returns, shown on the Multi-Basket Comparison
page as a second tab next to our own smallcase-index returns.

An admin uploads the "PaRRVA Performance Verification Report" PDF; it is
parsed here (pypdf text extraction of the per-portfolio "Portfolio
Snapshot", "Returns and Risk Parameters" and "52 Weeks High & Low" tables)
and the parsed result plus the original PDF are kept in Postgres, so they
survive redeploys. Everyone logged in can read them; only admins replace them.

SEBI's presentation guidelines for verified risk-return metrics don't allow
selective display, so every portfolio and every metric in the report is
returned and shown -- nothing is filtered out.
"""
import io
import re
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse

from auth import is_admin_email
from common import pg_store as _pg

router = APIRouter()

_DATA_DIR = Path(__file__).parent.parent
_DATA_FILE = _DATA_DIR / "parrva_report.json"
_PDF_DIR = _DATA_DIR / "parrva_reports"
_PDF_DIR.mkdir(exist_ok=True)
_PDF_NAME = "latest.pdf"
_PDF_PREFIX = "parrva_reports"
_KEY = "parrva_report"

try:
    _pg.restore_dir(_PDF_PREFIX, _PDF_DIR)
except Exception as _e:
    print(f"[parrva] restore of stored PDF failed: {_e}")

# PaRRVA strategy name (lower-cased substring) -> our basket's display name,
# in the same order the smallcase tab shows them.
_NAME_MAP = [
    ("green energy",     "Green Energy"),
    ("mid and small cap", "Mid & Small Cap"),
    ("ipo basket",       "IPO Basket"),
    ("trends trilogy",   "Trends Trilogy"),
    ("techstack",        "Techstack"),
    ("make in india",    "Make in India"),
    ("consumer trends",  "Consumer Trends"),
]

_METRICS = [
    # key, label prefix as printed in the PDF
    ("return",      "Return in %"),
    ("maxDrawdown", "Max drawdown or decline from peak %"),
    ("stdDev",      "Standard deviation %"),
    ("sharpe",      "Risk Adjusted Return (Sharpe ratio)"),
    ("recoveryDays", "drawdown or max decline"),
]


def _require_admin(request: Request) -> str:
    user = getattr(request.state, "user", None)
    if not is_admin_email(user):
        raise HTTPException(status_code=403, detail="Admin access required.")
    return user


def _num(tok: str):
    tok = tok.strip()
    if tok in ("-", "", "NA", "N/A"):
        return None
    try:
        v = float(tok)
    except ValueError:
        return None
    return int(v) if v.is_integer() and "." not in tok else v


def _date(s: str):
    """'28-JUL-26' or '18 DEC 26' -> '2026-07-28'; None if unparseable."""
    s = s.strip().replace("-", " ").title()
    for fmt in ("%d %b %y", "%d %b %Y"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return None


def _basket_for(strategy: str):
    low = strategy.lower()
    for i, (needle, label) in enumerate(_NAME_MAP):
        if needle in low:
            return label, i
    return None, len(_NAME_MAP)


def parse_report(pdf_bytes: bytes) -> dict:
    import pypdf
    reader = pypdf.PdfReader(io.BytesIO(pdf_bytes))
    raw = "\n".join((p.extract_text() or "") for p in reader.pages)

    m = re.search(r"As on date\s*-\s*(\d{1,2}[ -][A-Za-z]{3}[ -]\d{2,4})", raw)
    as_on = _date(m.group(1)) if m else None
    if not as_on or "PaRRVA" not in raw:
        raise ValueError("This doesn't look like a PaRRVA Performance Verification Report.")

    # Drop the repeated page header/footer lines so a table split across a
    # page break still reads as one block.
    lines = [ln.strip() for ln in raw.split("\n")]
    lines = [ln for ln in lines if ln and not (
        ln.startswith("Visit us:") or ln.startswith("PaRRVA Performance Verification Report")
        or ln.startswith("(As on date"))]
    text = "\n".join(lines)

    def _field(label, intermediary_text):
        mm = re.search(rf"^{re.escape(label)}\s+(.+)$", intermediary_text, re.M)
        return mm.group(1).strip() if mm else None

    head = text.split("Portfolio (Basket of securities)")[0]
    intermediary = {
        "name": _field("Intermediary Name", head),
        "sebiRegistration": _field("SEBI Registration No.", head),
        "enrolmentNo": _field("PaRRVA Enrolment No.", head),
        "type": _field("Intermediary Type", head),
    }

    snapshots = {}
    for sm in re.finditer(
            r"Strategy Name\s+(.+?)\nAsset Class\s+(.+?)\nDate of inception on PaRRVA\s+(\S+)\n"
            r"No\. of Stocks\s+(\S+)\nNo\. Of Rebalances/Modifications\s+(\S+)", text):
        name = sm.group(1).strip()
        snapshots[name] = {
            "assetClass": sm.group(2).strip(),
            "inception": _date(sm.group(3)),
            "stocks": _num(sm.group(4)),
            "rebalances": _num(sm.group(5)),
        }

    portfolios = []
    for pm in re.finditer(
            r"Table \d+: Portfolio Performance - Returns and Risk Parameters - (.+?)\n(.*?)"
            r"Table \d+: 52 Weeks High & Low Index Value\n"
            r"52 weeks high hit as on (\S+) 52 weeks low hit as on (\S+)\n(-?[\d.]+) (-?[\d.]+)",
            text, re.S):
        name, block = pm.group(1).strip(), pm.group(2)
        blines = block.split("\n")
        periods = None
        for i, ln in enumerate(blines):
            if ln == "Months":
                for nxt in blines[i + 1:i + 4]:
                    if re.fullmatch(r"\d+( \d+)*", nxt):
                        periods = [f"{n}M" for n in nxt.split()]
                        break
                break
        if periods is None:
            raise ValueError(f"Couldn't read the period columns for {name}.")
        cols = periods + ["SI"]
        metrics = {}
        for key, label in _METRICS:
            for ln in blines:
                idx = ln.find(label)
                if idx < 0:
                    continue
                toks = ln[idx + len(label):].split()
                if len(toks) >= len(cols):
                    metrics[key] = dict(zip(cols, (_num(t) for t in toks[-len(cols):])))
                    break
        if "return" not in metrics:
            raise ValueError(f"Couldn't read the returns for {name}.")
        label, order = _basket_for(name)
        snap = snapshots.get(name, {})
        portfolios.append({
            "strategy": name,
            "basket": label,           # our basket name, or None if not one of ours
            "order": order,
            **snap,
            "periods": cols,
            "metrics": metrics,
            "high52w": {"value": _num(pm.group(5)), "date": _date(pm.group(3))},
            "low52w":  {"value": _num(pm.group(6)), "date": _date(pm.group(4))},
        })

    if not portfolios:
        raise ValueError("No portfolio tables found in this report.")
    portfolios.sort(key=lambda p: (p["order"], p["strategy"]))
    for p in portfolios:
        p.pop("order", None)
    return {"asOn": as_on, "intermediary": intermediary, "portfolios": portfolios}


@router.get("/api/parrva")
def get_parrva():
    data = _pg.load_json(_KEY, _DATA_FILE, None)
    if not data:
        return {"available": False}
    for p in data.get("portfolios") or []:   # reports parsed before the spelling fix
        if p.get("basket") == "Trends Triology":
            p["basket"] = "Trends Trilogy"
    return {"available": True, **data, "hasPdf": (_PDF_DIR / _PDF_NAME).exists()}


@router.get("/api/parrva/report.pdf")
def get_parrva_pdf():
    path = _PDF_DIR / _PDF_NAME
    if not path.exists():
        raise HTTPException(status_code=404, detail="No PaRRVA report uploaded yet.")
    data = _pg.load_json(_KEY, _DATA_FILE, None) or {}
    fname = f"PaRRVA_Report_{data.get('asOn', 'latest')}.pdf"
    return FileResponse(path, media_type="application/pdf", filename=fname)


@router.post("/api/admin/parrva/upload")
async def upload_parrva(request: Request, file: UploadFile = File(...)):
    user = _require_admin(request)
    content = await file.read()
    if not content.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="Please upload the PaRRVA report PDF.")
    try:
        parsed = parse_report(content)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Couldn't read this PDF: {e}")
    parsed["uploadedAt"] = datetime.now(timezone.utc).isoformat()
    parsed["uploadedBy"] = user
    parsed["fileName"] = file.filename
    path = _PDF_DIR / _PDF_NAME
    path.write_bytes(content)
    _pg.store_file(f"{_PDF_PREFIX}/{_PDF_NAME}", path)
    _pg.save_json(_KEY, _DATA_FILE, parsed)
    return {"available": True, **parsed, "hasPdf": True}
