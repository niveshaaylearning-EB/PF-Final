"""Manual rollback points: full portfolios/buy-price/rebalance-history
snapshots the user can create and restore on demand (last 5 kept)."""
import time

from fastapi import APIRouter, BackgroundTasks, Body, HTTPException, Request

import persistence as _p
from buy_price_gains import _refresh_gains_file
from persistence import (
    _MAX_ROLLBACK_PTS, _require_admin, _load_rollback_points, _save_rollback_points,
    _load_portfolios, _load_buy_price_data, _load_rebalance_history,
)

router = APIRouter()


@router.get("/api/rollback-points")
async def list_rollback_points():
    points = _load_rollback_points()
    return [{"id": p["id"], "label": p["label"], "createdAt": p["createdAt"]} for p in points]


@router.post("/api/rollback-points")
async def create_rollback_point(request: Request, body: dict = Body(...)):
    _require_admin(request)
    label = (body.get("label") or "").strip() or time.strftime("%d %b %Y %H:%M")
    point_id = str(int(time.time() * 1000))
    point = {
        "id":               point_id,
        "label":            label,
        "createdAt":        time.strftime("%d %b %Y %H:%M"),
        "portfolios":       _load_portfolios(),
        "buyPriceData":     _load_buy_price_data(),
        "rebalanceHistory": _load_rebalance_history(),
    }
    points = _load_rollback_points()
    points.append(point)
    _save_rollback_points(points[-_MAX_ROLLBACK_PTS:])
    return {"ok": True, "id": point_id, "label": label, "createdAt": point["createdAt"]}


@router.post("/api/rollback-points/{point_id}/restore")
async def restore_rollback_point(point_id: str, background_tasks: BackgroundTasks, request: Request):
    _require_admin(request)
    points = _load_rollback_points()
    point = next((p for p in points if p["id"] == point_id), None)
    if not point:
        raise HTTPException(404, "Rollback point not found.")
    # Written as-is (not via _save_portfolios, which would re-run the
    # LIQUIDCASE top-up) so the restore is an exact copy of the snapshot.
    _p._save_and_push(_p._PORTFOLIOS_FILE, point["portfolios"], db_key="portfolios")
    _p._save_and_push(_p._BUY_PRICE_FILE, point["buyPriceData"], db_key="buy_price_data")
    _p._save_and_push(_p._RH_FILE, point["rebalanceHistory"], db_key="rebalance_history")
    _p._buy_price_mem = None
    _p._rh_mem = None
    background_tasks.add_task(_refresh_gains_file)
    return {"ok": True, "label": point["label"], "createdAt": point["createdAt"]}


@router.delete("/api/rollback-points/{point_id}")
async def delete_rollback_point(point_id: str, request: Request):
    _require_admin(request)
    points = _load_rollback_points()
    new_points = [p for p in points if p["id"] != point_id]
    if len(new_points) == len(points):
        raise HTTPException(404, "Rollback point not found.")
    _save_rollback_points(new_points)
    return {"ok": True}
