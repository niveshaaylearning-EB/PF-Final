"""Copy the LIVE production data down to this local checkout -- read-only.

    backend/venv/Scripts/python backend/pull_live_data.py

Production keeps everything in Postgres; local dev runs on SQLite
(backend/portfolio.db) + plain JSON files. This script makes local match live:

  1. every database table      -> local SQLite (replaces local rows)
  2. every json_blobs record   -> the JSON file local dev reads it from
  3. every stored upload       -> result_update_raw_docs/ and result_update_images/
  4. the JSON mirror files of the user/log tables (allowed_emails_data.json
     etc.) are rewritten too -- local startup re-imports those into SQLite,
     so leaving them stale would undo step 1 on the next local start.

Safety: the live connection is opened with default_transaction_read_only=on,
so Postgres itself refuses any write -- this script cannot change the live
site. The previous local SQLite file is backed up first. Restart the local
server afterwards so it reloads.

The live connection string is read from PROD_DATABASE_URL (environment or the
project .env), falling back to the commented "# DATABASE_URL=" line there.
"""
import json
import os
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

BACKEND = Path(__file__).resolve().parent
ROOT = BACKEND.parent
WP = ROOT / "webportal" / "backend"

# Tables never copied: one-time login codes and live session tokens are
# credentials for the live site, not data; the two blob tables are handled
# separately below (they map to files, not local tables).
SKIP_TABLES = {"otp_codes", "active_sessions", "json_blobs", "stored_files"}

# json_blobs key -> the file local (non-Postgres) mode reads it from.
# Login-session cookies are deliberately not copied.
BLOB_FILES = {
    "portfolios":                WP / "portfolios.json",
    "buy_price_data":            WP / "buy_price_data.json",
    "rebalance_history":         WP / "rebalance_history.json",
    "historical_index":          WP / "historical_index.json",
    "competitor_data":           WP / "competitor_data.json",
    "watchlist":                 WP / "watchlist.json",
    "corporate_actions":         WP / "corporate_actions.json",
    "activity_log":              WP / "activity_log.json",
    "undo_snapshots":            WP / "undo_snapshots.json",
    "rollback_points":           WP / "rollback_points.json",
    "pending_rebalance_reports": WP / "pending_rebalance_reports.json",
    "gains_statement":           WP / "gains_statement.json",
    "rebalance_insights_cache":  WP / "rebalance_insights_cache.json",
    "result_updates":            BACKEND / "result_updates.json",
    "results_calendar_notified": BACKEND / "results_calendar_notified.json",
    "results_calendar_cache":    BACKEND / "results_calendar_cache.json",
    "whatsapp_recipients":       BACKEND / "whatsapp_recipients.json",
    "anthropic_usage":           BACKEND / "anthropic_usage.json",
    "historic_cache":            BACKEND / "historic_cache.json",
    "parrva_report":             BACKEND / "parrva_report.json",
}

UPLOAD_DIRS = {
    "result_update_raw_docs": BACKEND / "result_update_raw_docs",
    "result_update_images":   BACKEND / "result_update_images",
    "parrva_reports":         BACKEND / "parrva_reports",
}


def _prod_url() -> str:
    url = os.environ.get("PROD_DATABASE_URL", "")
    env_file = ROOT / ".env"
    if not url and env_file.exists():
        text = env_file.read_text(encoding="utf-8")
        m = (re.search(r"^PROD_DATABASE_URL=(\S+)", text, re.M)
             or re.search(r"^#\s*DATABASE_URL=(postgres\S+)", text, re.M))
        if m:
            url = m.group(1)
    if not url.startswith("postgres"):
        sys.exit("No live database URL found -- set PROD_DATABASE_URL in .env")
    return url


def _write_json(path: Path, data) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def main() -> None:
    prod_url = _prod_url()

    # Local side: force SQLite (absolute path, so cwd doesn't matter) BEFORE
    # importing database, which builds its engine from DATABASE_URL at import.
    local_db = BACKEND / "portfolio.db"
    os.environ["DATABASE_URL"] = f"sqlite:///{local_db.as_posix()}"
    sys.path.insert(0, str(BACKEND))
    import database  # noqa: E402  (also creates any missing local tables)
    from sqlalchemy import create_engine, select  # noqa: E402

    prod = create_engine(
        prod_url, pool_pre_ping=True,
        connect_args={"options": "-c default_transaction_read_only=on"},
    )

    if local_db.exists():
        backup = local_db.with_name(f"portfolio.db.bak-{datetime.now():%Y%m%d-%H%M%S}")
        shutil.copy2(local_db, backup)
        print(f"Backed up local database -> {backup.name}")
        # Runs on every local launch (start.bat) -- keep only the last 3.
        for old in sorted(BACKEND.glob("portfolio.db.bak-*"))[:-3]:
            old.unlink(missing_ok=True)

    with prod.connect() as pc:
        # 1. Tables
        print("\nTables:")
        with database.engine.begin() as lc:
            for table in reversed(database.Base.metadata.sorted_tables):
                if table.name not in SKIP_TABLES:
                    lc.execute(table.delete())
            for table in database.Base.metadata.sorted_tables:
                if table.name in SKIP_TABLES:
                    continue
                rows = [dict(r) for r in pc.execute(select(table)).mappings()]
                if rows:
                    lc.execute(table.insert(), rows)
                print(f"  {table.name:28} {len(rows):>6} rows")

        # 2. JSON records -> files
        print("\nData files:")
        blobs = {r.key: r.data for r in pc.execute(select(database.JsonBlob.__table__))}
        for key, path in BLOB_FILES.items():
            if key in blobs:
                _write_json(path, json.loads(blobs[key]))
                print(f"  {key:28} -> {path.relative_to(ROOT)}")
            else:
                print(f"  {key:28}    (not on live yet, local file left as is)")

        # 3. Uploaded files
        print("\nUploaded files:")
        n = 0
        for row in pc.execute(select(database.StoredFile.__table__)):
            prefix, _, name = row.key.partition("/")
            directory = UPLOAD_DIRS.get(prefix)
            if directory and name:
                directory.mkdir(exist_ok=True)
                (directory / name).write_bytes(row.content)
                n += 1
        print(f"  {n} file(s)")

    # 4. JSON mirrors of the user/log tables (same shapes backend/main.py
    #    writes), read back from the now-updated local SQLite.
    with database.SessionLocal() as s:
        D = database
        _write_json(BACKEND / "allowed_emails_data.json", [{
            "email": r.email, "added_by": r.added_by, "added_at": r.added_at,
            "totp_secret": r.totp_secret, "totp_enabled": r.totp_enabled,
            "backup_codes": r.backup_codes, "first_name": r.first_name,
            "last_name": r.last_name, "password_hash": r.password_hash,
            "is_approved": r.is_approved if r.is_approved is not None else 1,
            "is_admin": r.is_admin if r.is_admin is not None else 0,
            "whatsapp_phone": r.whatsapp_phone,
        } for r in s.query(D.AllowedEmail).all()])
        _write_json(BACKEND / "access_requests.json", [{
            "email": r.email, "requested_at": r.requested_at,
            "status": r.status, "processed_at": r.processed_at,
        } for r in s.query(D.AccessRequest).filter(
            D.AccessRequest.status.in_(["pending", "approved", "rejected"])).all()])
        _write_json(BACKEND / "login_history.json", [{
            "email": r.email, "logged_at": r.logged_at,
            "ip_address": r.ip_address, "location": r.location,
        } for r in s.query(D.LoginHistory).order_by(D.LoginHistory.id.desc()).limit(500)])
        _write_json(BACKEND / "audit_log.json", [{
            "user_email": r.user_email, "event_type": r.event_type,
            "details": r.details, "created_at": r.created_at,
            "ip_address": r.ip_address, "location": r.location,
        } for r in s.query(D.AuditLog).order_by(D.AuditLog.id.desc()).limit(300)])
        _write_json(BACKEND / "stock_events.json", [{
            "basket_id": r.basket_id, "stock_code": r.stock_code,
            "event_type": r.event_type, "description": r.description,
            "old_value": r.old_value, "new_value": r.new_value,
            "event_date": r.event_date, "user_email": getattr(r, "user_email", None),
        } for r in s.query(D.StockEvent).order_by(D.StockEvent.id.desc()).limit(1000)])
        _write_json(BACKEND / "simulation_mods.json", [{
            "user_email": r.user_email, "stock_code": r.stock_code,
            "allocation": r.allocation, "buy_price": r.buy_price,
            "buy_date": r.buy_date, "cmp": r.cmp,
        } for r in s.query(D.SimulationMod).all()])
        _write_json(BACKEND / "simulation_sips.json", [{
            "user_email": r.user_email, "sip_date": r.sip_date, "amount": r.amount,
        } for r in s.query(D.SimulationSip).all()])
    print("\nUser/log JSON mirrors rewritten.")
    print("\nDone -- local now matches live. Restart the local server to load it.")


if __name__ == "__main__":
    main()
