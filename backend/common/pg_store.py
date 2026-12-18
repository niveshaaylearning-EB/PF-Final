"""Durable storage for app state that used to live as files on the
container's disk -- which EasyPanel resets to the Docker image's copy on
every redeploy or restart.

With DATABASE_URL pointing at Postgres (production), JSON state goes to the
json_blobs table and uploaded files to stored_files (see database.py).
Without it (local dev), everything falls back to the original plain files.
"""
import json
import os
from datetime import datetime, timezone
from pathlib import Path


def pg_active() -> bool:
    return os.environ.get("DATABASE_URL", "").startswith("postgres")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read_file(path):
    if path is None:
        return None
    try:
        p = Path(path)
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return None


def load_json(key: str, path, default):
    """`path` is the legacy file: the only store in local dev, and in
    production a one-time seed if `key` isn't in Postgres yet."""
    if not pg_active():
        data = _read_file(path)
        return default if data is None else data
    import database
    with database.SessionLocal() as s:
        row = s.get(database.JsonBlob, key)
        if row is not None:
            return json.loads(row.data)
    data = _read_file(path)
    if data is None:
        return default
    save_json(key, path, data)
    return data


def load_json_text(key: str) -> str | None:
    """Raw stored JSON text for `key` (Postgres only), or None if absent."""
    if not pg_active():
        return None
    import database
    with database.SessionLocal() as s:
        row = s.get(database.JsonBlob, key)
        return row.data if row is not None else None


def save_json(key: str, path, data) -> str | None:
    """Returns the stored JSON text (Postgres mode)."""
    if not pg_active():
        Path(path).write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
        return None
    import database
    content = json.dumps(data, ensure_ascii=False)
    with database.SessionLocal() as s:
        row = s.get(database.JsonBlob, key)
        if row is None:
            s.add(database.JsonBlob(key=key, data=content, updated_at=_now()))
        else:
            row.data, row.updated_at = content, _now()
        s.commit()
    return content


def store_file(key: str, path) -> None:
    if not pg_active():
        return
    import database
    content = Path(path).read_bytes()
    with database.SessionLocal() as s:
        row = s.get(database.StoredFile, key)
        if row is None:
            s.add(database.StoredFile(key=key, content=content, updated_at=_now()))
        else:
            row.content, row.updated_at = content, _now()
        s.commit()


def delete_file(key: str) -> None:
    if not pg_active():
        return
    import database
    with database.SessionLocal() as s:
        s.query(database.StoredFile).filter_by(key=key).delete()
        s.commit()


def restore_dir(prefix: str, directory) -> None:
    """Write back every file stored under "<prefix>/" that's missing from
    `directory` -- i.e. after a redeploy wiped the disk."""
    if not pg_active():
        return
    import database
    d = Path(directory)
    d.mkdir(parents=True, exist_ok=True)
    with database.SessionLocal() as s:
        for row in s.query(database.StoredFile).filter(database.StoredFile.key.like(f"{prefix}/%")):
            target = d / row.key[len(prefix) + 1:]
            if not target.exists():
                target.write_bytes(row.content)
