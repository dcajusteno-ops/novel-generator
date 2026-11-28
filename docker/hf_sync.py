#!/usr/bin/env python3
"""Sync persistent Novel Generator & Trae2api-cn state with a private HF Dataset."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import signal
import sqlite3
import sys
import time
from pathlib import Path

from huggingface_hub import HfApi, hf_hub_download
from huggingface_hub.errors import EntryNotFoundError, HfHubHTTPError

DATA_ROOT = Path(os.environ.get("DATA_DIR", "/data"))
REPO_ID = os.environ.get("HF_DATASET_REPO", "").strip()
TOKEN = os.environ.get("HF_TOKEN", "").strip()
INTERVAL = max(60, int(os.environ.get("HF_SYNC_INTERVAL", "300") or "300"))
HASH_CACHE = Path("/tmp/hf_sync_hashes.json")

SYNC_ITEMS = [
    ("novel/novel.db", DATA_ROOT / "novel" / "novel.db", True),
    ("trae/data/accounts.json", DATA_ROOT / "trae" / "data" / "accounts.json", False),
    ("trae/data/usage_records.json", DATA_ROOT / "trae" / "data" / "usage_records.json", False),
    ("trae/data/usage_stats.json", DATA_ROOT / "trae" / "data" / "usage_stats.json", False),
    ("trae/.env", DATA_ROOT / "trae" / ".env", False),
]


def enabled() -> bool:
    return bool(REPO_ID and TOKEN)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def snapshot_sqlite(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        dst.unlink()
    src_conn = sqlite3.connect(str(src), timeout=15.0)
    try:
        dst_conn = sqlite3.connect(str(dst))
        try:
            src_conn.backup(dst_conn)
        finally:
            dst_conn.close()
    finally:
        src_conn.close()


def load_hashes() -> dict[str, str]:
    if HASH_CACHE.exists():
        try:
            return json.loads(HASH_CACHE.read_text("utf-8"))
        except Exception:
            pass
    return {}


def save_hashes(hashes: dict[str, str]) -> None:
    HASH_CACHE.write_text(json.dumps(hashes), encoding="utf-8")


def ensure_repo(api: HfApi) -> None:
    api.create_repo(repo_id=REPO_ID, repo_type="dataset", private=True, exist_ok=True)


def pull() -> None:
    if not enabled():
        print("[hf_sync] HF_DATASET_REPO / HF_TOKEN not set; skipping pull.")
        return

    api = HfApi(token=TOKEN)
    ensure_repo(api)
    hashes = load_hashes()

    for remote_path, local_path, _is_sqlite in SYNC_ITEMS:
        if local_path.exists() and local_path.stat().st_size > 0:
            continue
        try:
            downloaded = Path(
                hf_hub_download(
                    repo_id=REPO_ID,
                    filename=remote_path,
                    repo_type="dataset",
                    token=TOKEN,
                    local_dir="/tmp/hf_pull",
                )
            )
            local_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(downloaded, local_path)
            hashes[remote_path] = sha256_file(local_path)
            print(f"[hf_sync] Restored {remote_path} -> {local_path}")
        except EntryNotFoundError:
            pass
        except HfHubHTTPError as e:
            if e.response is not None and e.response.status_code == 404:
                pass
            else:
                print(f"[hf_sync] Pull warning for {remote_path}: {e}", file=sys.stderr)
        except Exception as e:
            print(f"[hf_sync] Pull warning for {remote_path}: {e}", file=sys.stderr)

    save_hashes(hashes)


def push(force: bool = False) -> None:
    if not enabled():
        return

    api = HfApi(token=TOKEN)
    ensure_repo(api)
    hashes = load_hashes()
    operations = []
    pending_hashes: dict[str, str] = {}
    temp_files: list[Path] = []

    try:
        for remote_path, local_path, is_sqlite in SYNC_ITEMS:
            if not local_path.exists() or local_path.stat().st_size == 0:
                continue
            upload_src = local_path
            if is_sqlite:
                snap = Path("/tmp/hf_snap_novel.db")
                snapshot_sqlite(local_path, snap)
                upload_src = snap
                temp_files.append(snap)

            digest = sha256_file(upload_src)
            if not force and hashes.get(remote_path) == digest:
                continue

            from huggingface_hub import CommitOperationAdd

            operations.append(
                CommitOperationAdd(
                    path_in_repo=remote_path,
                    path_or_fileobj=str(upload_src),
                )
            )
            pending_hashes[remote_path] = digest

        if not operations:
            return

        api.create_commit(
            repo_id=REPO_ID,
            repo_type="dataset",
            operations=operations,
            commit_message=f"Sync {len(operations)} file(s)",
        )
        hashes.update(pending_hashes)
        save_hashes(hashes)
        print(f"[hf_sync] Synced {len(operations)} file(s) to {REPO_ID}")
    except Exception as e:
        print(f"[hf_sync] Push failed: {e}", file=sys.stderr)
    finally:
        for p in temp_files:
            try:
                p.unlink(missing_ok=True)
            except Exception:
                pass


def watch() -> None:
    if not enabled():
        print("[hf_sync] HF_DATASET_REPO / HF_TOKEN not set; watch idle.")
        return

    running = True

    def handle_sig(_signum, _frame):
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    while running:
        slept = 0
        while running and slept < INTERVAL:
            time.sleep(2)
            slept += 2
        if running:
            push()

    push()


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "push"
    if cmd == "pull":
        pull()
    elif cmd == "push":
        push()
    elif cmd == "watch":
        watch()
    else:
        print(f"Unknown command: {cmd}", file=sys.stderr)
        sys.exit(2)
