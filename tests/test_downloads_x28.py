"""X28: volver a bajar un álbum no debe mezclar avisos de la tanda vieja."""
from __future__ import annotations

import threading
import time

from backend.app import downloads


def test_reenqueue_album_group_ignores_old_finished_batch(monkeypatch):
    """Al volver a bajar un álbum, la tanda vieja no infla el conteo."""
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "_save", lambda: None)
    try:
        gid = "album:42"
        group = {"id": gid, "title": "Dynamo", "artwork_url": "u"}
        now = time.time()
        with downloads._LOCK:
            for jid, status, err in [
                ("old-done", "done", None),
                ("old-err", "error", "boom"),
            ]:
                downloads._QUEUE[jid] = {
                    "id": jid,
                    "track": {"title": jid, "source_id": jid},
                    "source": "itunes",
                    "fmt": "m4a",
                    "media": "audio",
                    "key_base": f"Soda/{jid}.m4a",
                    "ident": {},
                    "group": dict(group),
                    "status": status,
                    "phase": None,
                    "progress": 100.0 if status == "done" else 0.0,
                    "error": err,
                    "error_code": "download_failed" if err else None,
                    "result": None,
                    "created_at": now - 100,
                    "updated_at": now - 50,
                }
                downloads._CANCELS[jid] = threading.Event()

        downloads.enqueue(
            [
                {"source": "itunes", "track": {"title": "A", "source_id": "1"},
                 "fmt": "m4a", "media": "audio", "key_base": "Soda/A.m4a"},
                {"source": "itunes", "track": {"title": "B", "source_id": "2"},
                 "fmt": "m4a", "media": "audio", "key_base": "Soda/B.m4a"},
            ],
            group=group,
        )

        items = downloads.get_items()
        group_items = [it for it in items
                       if isinstance(it.get("group"), dict)
                       and it["group"].get("id") == gid]
        # solo la tanda nueva (2 items), no los 2 viejos
        assert len(group_items) == 2
        assert sorted(it["status"] for it in group_items) == ["queued", "queued"]
    finally:
        downloads.reset_for_tests()


def test_reenqueue_moves_a_busy_item_of_the_group_to_the_new_batch(monkeypatch):
    """Una pista de la tanda vieja que sigue bajando cuenta en la nueva."""
    downloads.reset_for_tests()
    monkeypatch.setattr(downloads, "_save", lambda: None)
    try:
        group = {"id": "album:42", "title": "Dynamo", "artwork_url": "u"}
        spec = {"source": "itunes", "track": {"title": "A", "source_id": "1"},
                "fmt": "m4a", "media": "audio", "key_base": "Soda/A.m4a"}
        primero = downloads.enqueue([spec], group=group)[0]["id"]
        with downloads._LOCK:
            downloads._QUEUE[primero]["status"] = "downloading"
            viejo = downloads._QUEUE[primero]["group"]["batch"]
        time.sleep(0.001)
        segundo = downloads.enqueue([spec], group=group)[0]["id"]
        assert segundo == primero
        with downloads._LOCK:
            nuevo = downloads._QUEUE[primero]["group"]["batch"]
        assert nuevo != viejo
    finally:
        downloads.reset_for_tests()
