"""Excel workbook for the AIF feed (GET /api/aif/v1/workbook.xlsx).

Built from aif_feed's snapshot. Returns are live Excel formulas over the
'Index History' sheet and the Holdings / Sold Stocks rows, so every figure
can be traced; the workbook asks Excel to calculate on open.
"""
import io
from datetime import date, datetime

from openpyxl import Workbook
from openpyxl.comments import Comment
from openpyxl.formatting.rule import CellIsRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter as L

F = "Arial"
NAVY = "1F3864"
HDR_FONT = Font(name=F, bold=True, color="FFFFFF", size=10)
HDR_FILL = PatternFill("solid", fgColor=NAVY)
BODY = Font(name=F, size=10)
BOLD = Font(name=F, size=10, bold=True)
TITLE = Font(name=F, size=14, bold=True, color=NAVY)
SUB = Font(name=F, size=10, italic=True, color="555555")
_thin = Side(style="thin", color="C8CED6")
BOX = Border(top=_thin, bottom=_thin, left=_thin, right=_thin)
WRAP = Alignment(wrap_text=True, vertical="top")
CENTER = Alignment(horizontal="center", vertical="center", wrap_text=True)
PCT = '0.0%;[Red]-0.0%;0.0%'
PCT2 = '0.00%'
RS = '₹#,##0.00'
DT = 'dd-mmm-yyyy'
NUM0 = '#,##0'
GREEN = PatternFill("solid", fgColor="E2F0D9")
RED = PatternFill("solid", fgColor="FBE2E2")


def _date(x):
    if x is None or isinstance(x, date):
        return x
    return datetime.strptime(x, "%Y-%m-%d").date()


def _p(x):
    return None if x is None else x / 100.0


def _header(ws, row, cols, widths=None):
    for i, c in enumerate(cols, 1):
        cell = ws.cell(row=row, column=i, value=c)
        cell.font, cell.fill, cell.alignment, cell.border = HDR_FONT, HDR_FILL, CENTER, BOX
    if widths:
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[L(i)].width = w
    ws.row_dimensions[row].height = 32


def _put(ws, r, c, v, fmt=None, font=BODY, align=None):
    cell = ws.cell(row=r, column=c, value=v)
    cell.font, cell.border = font, BOX
    if fmt:
        cell.number_format = fmt
    if align:
        cell.alignment = align
    return cell


def build_workbook(snap: dict) -> bytes:
    keys, labels = snap["keys"], snap["labels"]
    keys = [k for k in keys if snap["series"].get(k)]
    wb = Workbook()

    # ── Index History ────────────────────────────────────────────────────────
    wsI = wb.active
    wsI.title = "Index History"
    wsI["A1"] = "Daily index values — each portfolio and its benchmark (NIFTY Smallcap 100, rebased to 100 on that portfolio's launch date)"
    wsI["A1"].font = TITLE
    wsI["A2"] = "Source: smallcase index values as stored on the Niveshaay dashboard. Blank = portfolio not launched yet / no value that day."
    wsI["A2"].font = SUB
    cols = ["Date"]
    for k in keys:
        cols += [f"{labels[k]} — Portfolio", f"{labels[k]} — Benchmark"]
    _header(wsI, 4, cols, [13] + [14] * (2 * len(keys)))
    all_dates = sorted({p[0] for k in keys for p in snap["series"][k]})
    look = {k: {p[0]: p for p in snap["series"][k]} for k in keys}
    I0 = 5
    for i, dd in enumerate(all_dates):
        r = I0 + i
        _put(wsI, r, 1, dd, DT)
        for j, k in enumerate(keys):
            p = look[k].get(dd)
            _put(wsI, r, 2 + 2 * j, round(p[1], 4) if p else None, '#,##0.00')
            _put(wsI, r, 3 + 2 * j, round(p[2], 4) if p and p[2] is not None else None, '#,##0.00')
    # forward-fill any gap inside a portfolio's life so approximate MATCH never lands on a blank
    for j, k in enumerate(keys):
        s = look[k]
        first, last = min(s), max(s)
        for i, dd in enumerate(all_dates):
            if first < dd <= last and dd not in s:
                r = I0 + i
                for c in (2 + 2 * j, 3 + 2 * j):
                    cell = wsI.cell(row=r, column=c, value=f"={L(c)}{r - 1}")
                    cell.font, cell.border, cell.number_format = BODY, BOX, '#,##0.00'
    I1 = I0 + len(all_dates) - 1
    wsI.freeze_panes = "B5"
    DATES = f"'Index History'!$A${I0}:$A${I1}"

    def vcol(k, bench=False):
        c = L(2 + 2 * keys.index(k) + (1 if bench else 0))
        return f"'Index History'!${c}${I0}:${c}${I1}"

    # ── Holdings ─────────────────────────────────────────────────────────────
    wsH = wb.create_sheet("Holdings", 0)
    wsH["A1"] = "Current holdings — all Niveshaay portfolios"
    wsH["A1"].font = TITLE
    wsH["A2"] = ("Weights = model weights from each portfolio's latest rebalance. CMP = latest NSE price at download time. "
                 "Buy price = weighted-average cost of the current holding (see Read Me).")
    wsH["A2"].font = SUB
    HC = ["Portfolio", "NSE Code", "Stock Name", "Broad Industry", "Industry", "Weight", "Avg Buy Price (₹)",
          "First Buy Date", "Last Buy Date", "No. of Buys", "CMP (₹)", "Unrealised Return", "Contribution to Portfolio",
          "Holding Period (days)", "Market Cap (₹ Cr)", "P/E", "Stock Return 1M", "Stock Return 3M",
          "Stock Return 6M", "Stock Return 1Y", "Also Held In", "Note"]
    _header(wsH, 4, HC, [16, 13, 34, 24, 28, 9, 13, 12, 12, 8, 11, 11, 12, 10, 12, 8, 10, 10, 10, 10, 26, 44])
    H0 = 5
    r = H0
    for h in snap["holdings"]:
        if h["portfolioKey"] not in keys:
            continue
        _put(wsH, r, 1, h["portfolio"]); _put(wsH, r, 2, h["nseCode"]); _put(wsH, r, 3, h["stockName"])
        _put(wsH, r, 4, h["broadIndustry"]); _put(wsH, r, 5, h["industry"])
        _put(wsH, r, 6, _p(h["weightPct"]), PCT2); _put(wsH, r, 7, h["avgBuyPrice"], RS)
        _put(wsH, r, 8, _date(h["firstBuyDate"]), DT); _put(wsH, r, 9, _date(h["lastBuyDate"]), DT)
        _put(wsH, r, 10, h["numberOfBuys"]); _put(wsH, r, 11, h["cmp"], RS)
        _put(wsH, r, 12, f'=IF(AND(ISNUMBER(G{r}),ISNUMBER(K{r}),G{r}>0),K{r}/G{r}-1,"")', PCT)
        _put(wsH, r, 13, f'=IF(ISNUMBER(L{r}),F{r}*L{r},"")', PCT2)
        _put(wsH, r, 14, f"=IF(ISNUMBER(H{r}),'Read Me'!$C$5-H{r},\"\")", NUM0)
        _put(wsH, r, 15, h["marketCapCr"], NUM0); _put(wsH, r, 16, h["pe"], '0.0')
        for j, f_ in enumerate(("stockReturn1MPct", "stockReturn3MPct", "stockReturn6MPct", "stockReturn1YPct")):
            _put(wsH, r, 17 + j, _p(h[f_]), PCT)
        _put(wsH, r, 21, h["alsoHeldIn"]); _put(wsH, r, 22, h["note"], align=WRAP)
        r += 1
    H1 = max(r - 1, H0)
    wsH.freeze_panes = "D5"
    wsH.auto_filter.ref = f"A4:{L(len(HC))}{H1}"
    wsH.conditional_formatting.add(f"L{H0}:L{H1}", CellIsRule(operator="greaterThan", formula=["0"], fill=GREEN))
    wsH.conditional_formatting.add(f"L{H0}:L{H1}", CellIsRule(operator="lessThan", formula=["0"], fill=RED))

    # ── Sold Stocks (realised) ───────────────────────────────────────────────
    wsX = wb.create_sheet("Sold Stocks", 1)
    wsX["A1"] = "Sold stocks — every sale with its realised return (FIFO: the oldest shares are treated as sold first)"
    wsX["A1"].font = TITLE
    wsX["A2"] = ("Each row is one sale (partial sell or full exit). Avg Buy Price = cost of the specific shares that sale used up. "
                 "Move Since Sale compares today's price with the sale price (put on today's share basis after any split/bonus).")
    wsX["A2"].font = SUB
    XC = ["Portfolio", "NSE Code", "Stock Name", "Sell Date", "Sale Type", "Weight Sold", "Sell Price (₹)",
          "Avg Buy Price (₹)", "Realised Return", "First Buy Date", "Last Buy Date", "Holding Period (days)",
          "Buy Lots Used (date: weight @ price)", "Still Held?", "CMP (₹)", "Move Since Sale",
          "Weight × Return", "Note"]
    _header(wsX, 4, XC, [16, 13, 32, 12, 11, 9, 12, 12, 11, 12, 12, 10, 46, 8, 11, 11, 10, 40])
    X0 = 5
    r = X0
    for x in snap["realised"]:
        if x["portfolioKey"] not in keys:
            continue
        _put(wsX, r, 1, x["portfolio"]); _put(wsX, r, 2, x["nseCode"]); _put(wsX, r, 3, x["stockName"])
        _put(wsX, r, 4, _date(x["sellDate"]), DT); _put(wsX, r, 5, x["sellType"])
        _put(wsX, r, 6, _p(x["weightSoldPct"]), PCT2); _put(wsX, r, 7, x["sellPrice"], RS)
        _put(wsX, r, 8, x["avgBuyPrice"], RS)
        _put(wsX, r, 9, _p(x["realisedReturnPct"]), PCT)
        _put(wsX, r, 10, _date(x["firstBuyDate"]), DT); _put(wsX, r, 11, _date(x["lastBuyDate"]), DT)
        _put(wsX, r, 12, x["holdingDays"], NUM0); _put(wsX, r, 13, x["lots"], align=WRAP)
        _put(wsX, r, 14, "Yes" if x["stillHeld"] else "No"); _put(wsX, r, 15, x["cmp"], RS)
        _put(wsX, r, 16, _p(x["moveSinceSalePct"]), PCT)
        _put(wsX, r, 17, f'=IF(ISNUMBER(I{r}),F{r}*I{r},"")', '0.0000%')
        _put(wsX, r, 18, x["note"], align=WRAP)
        r += 1
    X1 = max(r - 1, X0)
    wsX.freeze_panes = "D5"
    wsX.auto_filter.ref = f"A4:{L(len(XC))}{X1}"
    wsX.conditional_formatting.add(f"I{X0}:I{X1}", CellIsRule(operator="greaterThan", formula=["0"], fill=GREEN))
    wsX.conditional_formatting.add(f"I{X0}:I{X1}", CellIsRule(operator="lessThan", formula=["0"], fill=RED))

    # ── Portfolio Summary ────────────────────────────────────────────────────
    wsS = wb.create_sheet("Portfolio Summary", 0)
    wsS["A1"] = "Niveshaay portfolios — summary"
    wsS["A1"].font = TITLE
    wsS["A2"] = "Index values: smallcase, up to the latest published day. Since-inception figures start at each portfolio's launch (index = 100)."
    wsS["A2"].font = SUB
    SC = ["Portfolio", "smallcase Name", "smallcase ID", "Benchmark", "Launch Date", "Index Date", "Index Value",
          "Benchmark Value", "Since Inception — Portfolio", "Since Inception — Benchmark", "CAGR — Portfolio",
          "CAGR — Benchmark", "CAGR Excess", "No. of Stocks", "Total Weight", "Last Rebalance", "Rebalances to Date",
          "Wtd Avg Gain on Current Holdings", "Sales to Date", "Full Exits", "Profitable Sales",
          "Wtd Avg Realised Return"]
    _header(wsS, 4, SC, [16, 36, 13, 18, 12, 12, 11, 11, 13, 13, 11, 13, 10, 9, 9, 13, 11, 14, 9, 9, 10, 12])
    srow = {}
    hp, hw, hl, hm = (f"Holdings!$A${H0}:$A${H1}", f"Holdings!$F${H0}:$F${H1}", f"Holdings!$L${H0}:$L${H1}",
                      f"Holdings!$M${H0}:$M${H1}")
    xp, xw, xr, xt, xq = (f"'Sold Stocks'!$A${X0}:$A${X1}", f"'Sold Stocks'!$F${X0}:$F${X1}",
                          f"'Sold Stocks'!$I${X0}:$I${X1}", f"'Sold Stocks'!$E${X0}:$E${X1}",
                          f"'Sold Stocks'!$Q${X0}:$Q${X1}")
    NUMONLY = '">-1E+300"'   # criterion matching numbers only (skips "" results)
    summ = {s["portfolioKey"]: s for s in snap["summary"]}
    for i, k in enumerate(keys):
        rr = 5 + i
        srow[k] = rr
        s = summ[k]
        v, bn = vcol(k), vcol(k, True)
        _put(wsS, rr, 1, labels[k], font=BOLD); _put(wsS, rr, 2, s["smallcaseName"]); _put(wsS, rr, 3, s["smallcaseId"])
        _put(wsS, rr, 4, s["benchmark"]); _put(wsS, rr, 5, _date(s["launchDate"]), DT)
        _put(wsS, rr, 6, f"=LOOKUP(9.99E+307,{v},{DATES})", DT)
        _put(wsS, rr, 7, f"=LOOKUP(9.99E+307,{v})", '#,##0.00')
        _put(wsS, rr, 8, f"=LOOKUP(9.99E+307,{bn})", '#,##0.00')
        _put(wsS, rr, 9, f"=G{rr}/INDEX({v},MATCH(E{rr},{DATES},0))-1", PCT)
        _put(wsS, rr, 10, f"=H{rr}/INDEX({bn},MATCH(E{rr},{DATES},0))-1", PCT)
        _put(wsS, rr, 11, f"=(1+I{rr})^(365/(F{rr}-E{rr}))-1", PCT)
        _put(wsS, rr, 12, f"=(1+J{rr})^(365/(F{rr}-E{rr}))-1", PCT)
        _put(wsS, rr, 13, f"=K{rr}-L{rr}", PCT)
        _put(wsS, rr, 14, f"=COUNTIF({hp},A{rr})")
        _put(wsS, rr, 15, f"=SUMIFS({hw},{hp},A{rr})", PCT2)
        _put(wsS, rr, 16, _date(s["lastRebalance"]), DT); _put(wsS, rr, 17, s["rebalancesToDate"])
        _put(wsS, rr, 18, f'=IFERROR(SUMIFS({hm},{hp},A{rr})/SUMIFS({hw},{hp},A{rr},{hl},{NUMONLY}),"")', PCT)
        _put(wsS, rr, 19, f"=COUNTIF({xp},A{rr})")
        _put(wsS, rr, 20, f'=COUNTIFS({xp},A{rr},{xt},"Full Exit")')
        _put(wsS, rr, 21, f'=IFERROR(COUNTIFS({xp},A{rr},{xr},">0")/COUNTIFS({xp},A{rr},{xr},{NUMONLY}),"")', PCT)
        _put(wsS, rr, 22, f'=IFERROR(SUMIFS({xq},{xp},A{rr})/SUMIFS({xw},{xp},A{rr},{xr},{NUMONLY}),"")', PCT)
    n = 5 + len(keys) + 1
    wsS.cell(row=n, column=1, value="Notes").font = BOLD
    for j, t in enumerate([
        "CAGR is annualised from launch to the index date; for portfolios under a year old (e.g. Techstack) use Since Inception instead.",
        "'Wtd Avg Gain on Current Holdings' = weight-averaged gain of today's stocks vs their own buy prices. It is NOT the portfolio's return (that is the index).",
        "Sales / Full Exits / Profitable Sales / Wtd Avg Realised Return: from the Sold Stocks sheet (realised return weighted by the weight sold; rows with missing prices are left out).",
    ]):
        wsS.cell(row=n + 1 + j, column=1, value=f"• {t}").font = BODY
    wsS.freeze_panes = "B5"
    tr = n + 6
    wsS.cell(row=tr - 1, column=1, value="Trailing returns (point-to-point, from the last value on or before the start date)").font = Font(name=F, size=12, bold=True, color=NAVY)
    PER = [("1M", "EDATE($F{r},-1)", None), ("3M", "EDATE($F{r},-3)", None), ("6M", "EDATE($F{r},-6)", None),
           ("YTD", "DATE(YEAR($F{r})-1,12,31)", None), ("1Y", "EDATE($F{r},-12)", None),
           ("2Y (CAGR)", "EDATE($F{r},-24)", 2), ("3Y (CAGR)", "EDATE($F{r},-36)", 3), ("5Y (CAGR)", "EDATE($F{r},-60)", 5)]
    _header(wsS, tr, ["Portfolio", "Series"] + [p[0] for p in PER] + ["Since Inception", "Index Date"])
    for i, k in enumerate(keys):
        sr = srow[k]
        for j, (lab, bench) in enumerate([("Portfolio", False), ("Benchmark", True), ("Excess (Portfolio − Benchmark)", None)]):
            rr = tr + 1 + 3 * i + j
            _put(wsS, rr, 1, labels[k] if j == 0 else "", font=BOLD)
            _put(wsS, rr, 2, lab, font=BOLD if j == 2 else BODY)
            for ci, (pl, start, yrs) in enumerate(PER):
                col = 3 + ci
                st = start.format(r=sr)
                if j < 2:
                    latest = f"$H${sr}" if bench else f"$G${sr}"
                    base = f"INDEX({vcol(k, bench)},MATCH({st},{DATES},1))"
                    ret = f"({latest}/{base})^(1/{yrs})-1" if yrs else f"{latest}/{base}-1"
                    f_ = f'=IF({st}<$E${sr},"n/a",IFERROR({ret},"n/a"))'
                else:
                    a, b = f"{L(col)}{rr - 2}", f"{L(col)}{rr - 1}"
                    f_ = f'=IF(ISNUMBER({a}),{a}-{b},"n/a")'
                _put(wsS, rr, col, f_, PCT, align=Alignment(horizontal="right"))
            csi = 3 + len(PER)
            _put(wsS, rr, csi, f"=I{sr}" if j == 0 else (f"=J{sr}" if j == 1 else f"={L(csi)}{rr - 2}-{L(csi)}{rr - 1}"), PCT)
            _put(wsS, rr, csi + 1, f"=$F${sr}", DT)
            if j == 2:
                for cc in range(1, csi + 2):
                    wsS.cell(row=rr, column=cc).fill = PatternFill("solid", fgColor="EEF2F7")

    # ── Monthly Returns ──────────────────────────────────────────────────────
    wsM = wb.create_sheet("Monthly Returns", 2)
    wsM["A1"] = "Calendar-year and monthly returns (period-end to period-end; first period starts at launch = 100; current period to the latest index date)"
    wsM["A1"].font = TITLE
    mcols = []
    for k in keys:
        mcols += [f"{labels[k]} — Portfolio", f"{labels[k]} — Benchmark"]
    first = min(snap["series"][k][0][0] for k in keys)
    last = max(snap["series"][k][-1][0] for k in keys)
    _header(wsM, 3, ["Year"] + mcols, [12] + [13] * (2 * len(keys)))

    def ret_f(k, bench, end_e, start_e):
        sr = srow[k]
        launch, lastd = f"'Portfolio Summary'!$E${sr}", f"'Portfolio Summary'!$F${sr}"
        rng = vcol(k, bench)
        endv = f"INDEX({rng},MATCH(MIN({end_e},{lastd}),{DATES},1))"
        startv = f"IF({start_e}<{launch},100,INDEX({rng},MATCH({start_e},{DATES},1)))"
        return f'=IF({end_e}<{launch},"",IFERROR({endv}/{startv}-1,""))'

    years = list(range(first.year, last.year + 1))
    for i, y in enumerate(years):
        rr = 4 + i
        _put(wsM, rr, 1, y, '0', font=BOLD)
        for j, k in enumerate(keys):
            for bb in (0, 1):
                _put(wsM, rr, 2 + 2 * j + bb, ret_f(k, bool(bb), f"DATE($A{rr},12,31)", f"DATE($A{rr}-1,12,31)"), PCT)
    Y1 = 3 + len(years)
    m0 = Y1 + 3
    _header(wsM, m0, ["Month"] + mcols)
    m = date(first.year, first.month, 1)
    i = 0
    while m <= last:
        rr = m0 + 1 + i
        _put(wsM, rr, 1, m, 'mmm-yyyy', font=BOLD)
        for j, k in enumerate(keys):
            for bb in (0, 1):
                _put(wsM, rr, 2 + 2 * j + bb, ret_f(k, bool(bb), f"EOMONTH($A{rr},0)", f"EOMONTH($A{rr},-1)"), PCT)
        m = date(m.year + m.month // 12, m.month % 12 + 1, 1)
        i += 1
    M1 = m0 + i
    wsM.freeze_panes = "B4"
    red_font = Font(name=F, size=10, color="C00000")
    for rg in (f"B4:{L(1 + 2 * len(keys))}{Y1}", f"B{m0 + 1}:{L(1 + 2 * len(keys))}{M1}"):
        wsM.conditional_formatting.add(rg, CellIsRule(operator="lessThan", formula=["0"], font=red_font))

    # ── Position Trades ──────────────────────────────────────────────────────
    wsT = wb.create_sheet("Position Trades", 4)
    wsT["A1"] = "Trades making up each current holding (buys and partial sells since the position was last opened)"
    wsT["A1"].font = TITLE
    wsT["A2"] = "Price = that day's OHLC average ((open + high + low + close) ÷ 4). Adjusted price divides trades before a split/bonus ex-date by the ratio."
    wsT["A2"].font = SUB
    _header(wsT, 4, ["Portfolio", "NSE Code", "Stock Name", "Date", "Action", "Weight", "Price as Traded (₹)",
                     "Adjusted Price (₹)", "Adjusted For"], [16, 13, 34, 12, 8, 10, 14, 14, 30])
    for i, t in enumerate(snap["trades"]):
        rr = 5 + i
        _put(wsT, rr, 1, t["portfolio"]); _put(wsT, rr, 2, t["nseCode"]); _put(wsT, rr, 3, t["stockName"])
        _put(wsT, rr, 4, _date(t["date"]), DT); _put(wsT, rr, 5, t["action"]); _put(wsT, rr, 6, _p(t["weightPct"]), PCT2)
        _put(wsT, rr, 7, t["priceAsTraded"], RS); _put(wsT, rr, 8, t["adjustedPrice"], RS); _put(wsT, rr, 9, t["adjustedFor"])
    wsT.freeze_panes = "D5"
    wsT.auto_filter.ref = f"A4:I{4 + max(len(snap['trades']), 1)}"

    # ── IPO Recommendations ──────────────────────────────────────────────────
    wsP = wb.create_sheet("IPO Recommendations", 5)
    wsP["A1"] = "IPO Recommendations — tracked list (no portfolio weights)"
    wsP["A1"].font = TITLE
    wsP["A2"] = "IPO price = issue price recommended at. CMP = latest price at download time."
    wsP["A2"].font = SUB
    _header(wsP, 4, ["Code", "Company", "Broad Industry", "Industry", "Listing Date", "IPO Price (₹)", "CMP (₹)",
                     "Return vs IPO Price", "Market Cap (₹ Cr)", "P/E"], [13, 32, 26, 30, 12, 12, 11, 12, 12, 8])
    for i, x in enumerate(snap["ipo"]):
        rr = 5 + i
        _put(wsP, rr, 1, x["code"] + (" (BSE)" if x["exchange"] == "BSE" else ""))
        _put(wsP, rr, 2, x["company"]); _put(wsP, rr, 3, x["broadIndustry"]); _put(wsP, rr, 4, x["industry"])
        _put(wsP, rr, 5, _date(x["listingDate"]), DT); _put(wsP, rr, 6, x["ipoPrice"], RS); _put(wsP, rr, 7, x["cmp"], RS)
        _put(wsP, rr, 8, f'=IF(AND(ISNUMBER(F{rr}),ISNUMBER(G{rr})),G{rr}/F{rr}-1,"")', PCT)
        _put(wsP, rr, 9, x["marketCapCr"], NUM0); _put(wsP, rr, 10, x["pe"], '0.0')
    P1 = 4 + max(len(snap["ipo"]), 1)
    rr = P1 + 2
    wsP.cell(row=rr, column=1, value="Average return vs IPO price").font = BOLD
    c = wsP.cell(row=rr, column=8, value=f"=IFERROR(AVERAGE(H5:H{P1}),\"\")"); c.number_format = PCT; c.font = BOLD
    wsP.cell(row=rr + 1, column=1, value="Trading above IPO price").font = BOLD
    c = wsP.cell(row=rr + 1, column=8, value=f'=COUNTIF(H5:H{P1},">0")&" of "&COUNT(H5:H{P1})'); c.font = BOLD
    wsP.freeze_panes = "C5"

    # ── Read Me ──────────────────────────────────────────────────────────────
    wsR = wb.create_sheet("Read Me", 0)
    wsR.column_dimensions["A"].width = 3
    wsR.column_dimensions["B"].width = 30
    wsR.column_dimensions["C"].width = 110
    wsR["B2"] = "Niveshaay Portfolios — Holdings, Buy Prices & Returns"
    wsR["B2"].font = Font(name=F, size=16, bold=True, color=NAVY)
    wsR["B3"] = f"Live export from the Niveshaay portfolio dashboard, generated {snap['generatedAt'].replace('T', ' ')} UTC."
    wsR["B3"].font = SUB
    info = [("Prices as on", _date(snap["pricesAsOf"]), DT),
            ("Index values as on", "=MAX('Portfolio Summary'!F5:F%d)" % (4 + len(keys)), DT),
            ("Portfolios covered", ", ".join(labels[k] for k in keys) + " (+ IPO Recommendations list)", None),
            ("Holdings / sales", f'=COUNTA(Holdings!A{H0}:A{H1})&" holdings, "&COUNTA(\'Sold Stocks\'!A{X0}:A{X1})&" sales"', None)]
    for i, (a, b, fmt) in enumerate(info):
        rr = 5 + i
        wsR.cell(row=rr, column=2, value=a).font = BOLD
        c = wsR.cell(row=rr, column=3, value=b)
        c.font, c.alignment = BODY, Alignment(horizontal="left")
        if fmt:
            c.number_format = fmt
    wsR["C5"].comment = Comment("Date this file was generated (IST). Prices are the latest available then: live during market hours, otherwise the last close. Used for Holding Period.", "Niveshaay")
    sections = [
        ("Sheets", [
            ("Portfolio Summary", "One row per portfolio: launch, latest index, since-inception and CAGR vs benchmark, stocks, last rebalance, realised-trade statistics. Below: trailing 1M/3M/6M/YTD/1Y/2Y/3Y/5Y returns for portfolio, benchmark and excess."),
            ("Holdings", "Every stock held today: weight, average buy price, buy dates, CMP, unrealised return, contribution, holding period, market cap, P/E, the stock's own 1M–1Y returns, other portfolios holding it."),
            ("Sold Stocks", "Every sale (partial or full exit) since launch: sell price, cost of the shares sold, realised return, holding period, lots used, and how the stock has moved since."),
            ("Monthly Returns", "Calendar-year and month-by-month returns for every portfolio and its benchmark."),
            ("Position Trades", "The buys and partial sells that make up each current holding, with prices as traded and split/bonus-adjusted."),
            ("IPO Recommendations", "IPO recommendation list: IPO price, listing date, CMP, return vs IPO price (not a weighted portfolio)."),
            ("Index History", "Daily index values for every portfolio and its benchmark — the data behind all return formulas."),
        ]),
        ("Definitions", [
            ("Weight", "Model weight from the portfolio's latest rebalance (as published on smallcase). Not drifted for price moves since then; sums to 100% per portfolio."),
            ("Avg Buy Price", "Weighted-average cost of the shares held today. Each buy is priced at that day's OHLC average. Sales use up the oldest buys first (FIFO); a full exit followed by a re-entry starts a fresh average. Adjusted for approved splits/bonuses."),
            ("Realised Return", "Sell price ÷ average cost of the shares that sale used up − 1. Shares bought before a split/bonus and sold after it are compared on the same post-split basis."),
            ("Portfolio return", "From each portfolio's smallcase index (launch = 100) — includes exits, cash and rebalancing. Use this to compare with a fund NAV."),
            ("Benchmark", "NIFTY Smallcap 100, rebased to 100 on each portfolio's launch date (as on smallcase)."),
            ("Trailing returns", "Latest index ÷ index on the last trading day on or before the start date − 1. 2Y/3Y/5Y annualised. 'n/a' = portfolio younger than the period."),
            ("Market Cap, P/E, Industry", "Screener.in."),
        ]),
        ("Data notes", [
            ("Index dates", "smallcase publishes index values about one trading day late, so stock prices are usually a day newer than the index."),
            ("Blank prices", "A few old trades have no stored price on the dashboard (see the Note column). They are left out of averages rather than guessed."),
            ("Live data", "This file is regenerated on every download from the live feed. The same data is available as CSV/JSON — see the AIF feed guide."),
        ]),
    ]
    rr = 10
    for title, items in sections:
        wsR.cell(row=rr, column=2, value=title).font = Font(name=F, size=12, bold=True, color=NAVY)
        rr += 1
        for a, b in items:
            ca = wsR.cell(row=rr, column=2, value=a); ca.font, ca.alignment = BOLD, WRAP
            cb = wsR.cell(row=rr, column=3, value=b); cb.font, cb.alignment = BODY, WRAP
            wsR.row_dimensions[rr].height = 15 * max(1, len(b) // 105 + 1)
            rr += 1
        rr += 1

    order = ["Read Me", "Portfolio Summary", "Holdings", "Sold Stocks", "Monthly Returns",
             "Position Trades", "IPO Recommendations", "Index History"]
    wb._sheets.sort(key=lambda w: order.index(w.title) if w.title in order else len(order))
    wb.active = 0
    for ws in wb.worksheets:
        ws.sheet_view.showGridLines = False
        ws.sheet_view.tabSelected = ws.title == "Read Me"
    wb.calculation.fullCalcOnLoad = True
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
