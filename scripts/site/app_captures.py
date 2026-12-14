#!/usr/bin/env python3
"""Retake the app captures of the landing page (site/img/app-*.webp, cover-*.webp).

    python scripts/site/app_captures.py [--dist frontend/dist] [--out site/img]

Seeds a throwaway library with silent files named after well-known songs, with
the covers the app itself would store (iTunes, 200 px), starts the real app on
it and captures Home on a computer and on a phone, light and dark. Nothing but
the final images is kept: covers, audio and data go away with the work folder.

Needs a Python with Playwright, Google Chrome (it plays MP3; Chromium does
not), ffmpeg on PATH and a built frontend. Where each cover comes from:
scripts/site/covers.md.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("app_check", ROOT / "scripts" / "dev" / "app-check.py")
app_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app_check)

# iTunes track id, artist, song, album. The order is the one Home shows: the
# first eight are the shortcuts and "Seguir escuchando" starts at RESUME.
SONGS = [
    (1441164589, "The Beatles", "Here Comes the Sun", "Abbey Road"),
    (1622045962, "Bad Bunny", "Ojitos Lindos", "Un Verano Sin Ti"),
    (617154366, "Daft Punk", "Get Lucky", "Random Access Memories"),
    (192682831, "Shakira", "Ciega, Sordomuda", "Dónde Están los Ladrones"),
    (6781023657, "Queen", "Bohemian Rhapsody", "A Night at the Opera"),
    (725493636, "Manu Chao", "Clandestino", "Clandestino"),
    (1538003843, "Dua Lipa", "Levitating", "Future Nostalgia"),
    (594061856, "Fleetwood Mac", "Dreams", "Rumours"),
    (850571371, "Gorillaz", "Feel Good Inc.", "Demon Days"),
    (36401182, "Café Tacvba", "El Baile y el Salón", "Re"),
    (1065973706, "Pink Floyd", "Time", "The Dark Side of the Moon"),
    (1276760748, "Lauryn Hill", "Doo Wop (That Thing)", "The Miseducation of Lauryn Hill"),
    (1559886421, "Mecano", "Mujer Contra Mujer", "Descanso Dominical"),
    (1122782283, "Coldplay", "Yellow", "Parachutes"),
    (268443097, "Miles Davis", "So What", "Kind of Blue"),
    (1746833079, "Prince", "When Doves Cry", "Purple Rain"),
    (403037877, "Adele", "Rolling in the Deep", "21"),
    (1798846249, "Natalia Lafourcade", "Hasta la Raíz", "Hasta la Raíz"),
    (1476702181, "Joy Division", "Disorder", "Unknown Pleasures"),
    (663098065, "Arctic Monkeys", "I Wanna Be Yours", "AM"),
]
RESUME = 8
PLAYING = 0  # the song on the player
LISTS = [("Domingo lento", [14, 7, 13, 17, 0]), ("Para cocinar", [5, 2, 9, 11]), ("Para correr", [6, 1, 8, 2, 18, 3])]
# The two downloads of the "Coincide / No coincide" example.
EXAMPLES = {"cover-match.webp": 2, "cover-mismatch.webp": 6}


def key(n: int) -> str:
    _, artist, song, _ = SONGS[n]
    return f"{artist}/{song}.mp3"


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def seed(library: Path) -> None:
    """Silent files with real tags and lengths, their covers and their verdicts."""
    ids = ",".join(str(song[0]) for song in SONGS)
    found = json.loads(fetch(f"https://itunes.apple.com/lookup?id={ids}&country=ES"))["results"]
    info = {item["trackId"]: item for item in found}
    now, records = int(time.time()), {}
    for n, (track_id, artist, song, album) in enumerate(SONGS):
        path = library / key(n)
        path.parent.mkdir(parents=True, exist_ok=True)
        length = info[track_id]["trackTimeMillis"] / 1000
        ffmpeg("-f", "lavfi", "-i", "anullsrc=r=22050:cl=mono", "-t", str(length), "-b:a", "16k",
               "-metadata", f"title={song}", "-metadata", f"artist={artist}",
               "-metadata", f"album={album}", str(path))
        for size, suffix in ((200, ".jpg"), (100, ".s.jpg")):
            art = info[track_id]["artworkUrl100"].replace("100x100bb", f"{size}x{size}bb")
            path.with_suffix(suffix).write_bytes(fetch(art))
        os.utime(path, (now - n * 3600,) * 2)
        records[key(n)] = {"verdict": "match", "at": now - n * 3600, "bytes": path.stat().st_size,
                           "meta": "itunes", "file": "youtube", "title": song, "artist": artist, "score": 0.95}
    state = library / ".spitifo"
    state.mkdir(exist_ok=True)
    shard = state / f"fileinfo-site-{datetime.now():%Y-%m}.json"
    shard.write_text(json.dumps({"version": 1, "files": records}), encoding="utf-8")


def seed_listens(base: str, token: str) -> None:
    """Plays for the shortcuts and half-heard songs for "Seguir escuchando"."""
    length = {row["key"]: int(row["duration_s"] * 1000) for row in app_check.api(base, token, "/api/library")["files"]}
    now, events = int(time.time()), []

    def add(n: int, ago: int, position: float, reason: str, outcome: str) -> None:
        ms = length[key(n)]
        events.append({"t": now - ago, "k": key(n), "d": ms, "l": int(ms * position), "p": int(ms * position),
                       "r": reason, "o": outcome})

    for n in range(RESUME):
        for play in range(RESUME + 2 - n):
            add(n, 90_000 + 4_000 * play + n, 1, "end", "play")
    for place, position in enumerate((.42, .63, .24, .74, .36, .55, .81, .3)):
        add(RESUME + place, 600 + 300 * place, position, "close", "partial")
    request = urllib.request.Request(f"{base}/api/listens", json.dumps({"events": events}).encode(),
                                     {"X-Spitifo-Token": token, "Content-Type": "application/json"})
    urllib.request.urlopen(request, timeout=60).close()


def capture(page, base: str, token: str, target: Path) -> None:
    page.goto(f"{base}/?token={token}")
    song = SONGS[PLAYING][2]
    page.get_by_role("button", name=f"Reproducir {song}").first.click()
    page.wait_for_timeout(4500)
    page.mouse.move(1, 1)
    page.evaluate("document.activeElement?.blur()")
    page.wait_for_timeout(600)
    page.screenshot(path=str(target))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dist", type=Path, default=ROOT / "frontend" / "dist")
    parser.add_argument("--out", type=Path, default=ROOT / "site" / "img")
    args = parser.parse_args()
    from playwright.sync_api import sync_playwright

    with app_check.work_dir() as work:
        library = work / "library"
        seed(library)
        token = secrets.token_hex(16)
        with app_check.backend(python=sys.executable, work=work, dist=args.dist.resolve(), token=token,
                               timeout=120) as base, sync_playwright() as p:
            for name, songs in LISTS:
                slug = name.lower().replace(" ", "-")
                app_check.api(base, token, f"/api/playlists/{slug}", {
                    "name": name, "keys": [key(n) for n in songs], "description": "", "cover_key": "",
                    "folder_id": "", "is_folder": False})
            seed_listens(base, token)
            browser = p.chromium.launch(channel="chrome")
            for device, view in {
                "desktop": {"viewport": {"width": 1400, "height": 875}, "device_scale_factor": 1640 / 1400},
                "phone": {"viewport": {"width": 390, "height": 844}, "device_scale_factor": 4 / 3,
                          "is_mobile": True, "has_touch": True},
            }.items():
                for theme, word in (("light", "claro"), ("dark", "oscuro")):
                    context = browser.new_context(locale="es-ES", **view)
                    context.add_init_script(app_check.theme_script(word))
                    shot = work / f"{device}-{theme}.png"
                    capture(context.new_page(), base, token, shot)
                    context.close()
                    final = args.out / f"app-{device}-{theme}.webp"
                    ffmpeg("-i", str(shot), "-c:v", "libwebp", "-quality", "80", "-compression_level", "6", str(final))
                    if device == "desktop":
                        ffmpeg("-i", str(shot), "-vf", "scale=820:-1:flags=lanczos", "-c:v", "libwebp",
                               "-quality", "80", "-compression_level", "6", str(final.with_stem(f"{final.stem}-small")))
                    print(final, final.stat().st_size)
            browser.close()
        for name, n in EXAMPLES.items():
            ffmpeg("-i", str((library / key(n)).with_suffix(".jpg")), "-vf", "scale=96:96:flags=lanczos",
                   "-c:v", "libwebp", "-quality", "82", str(args.out / name))
    return 0


if __name__ == "__main__":
    sys.exit(main())
