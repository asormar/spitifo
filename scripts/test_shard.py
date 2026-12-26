#!/usr/bin/env python3
"""Print the test files of one part of the suite, for CI's parallel jobs.

    python scripts/test_shard.py 1 4      # files of part 1 of 4

The parts run on separate machines and each one runs in order: about thirty
tests assert on elapsed time, so parallel processes on one machine
(pytest-xdist) make them fail at random.

SECONDS holds the slow files, measured in CI on 2026-12-26, and only balances
the parts: a new or renamed file always lands in exactly one of them
(tests/test_test_shard.py). Stdlib only.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_S = 0.2
SECONDS = {
    "test_cold_start_waits.py": 12.7,
    "test_import_hardening.py": 6.1,
    "test_journal_switching.py": 5.7,
    "test_discover_routes.py": 3.8,
    "test_backend_async.py": 3.6,
    "test_downloads_pipeline.py": 3.6,
    "test_drive_merge.py": 2.8,
    "test_descargas_concurrentes.py": 2.4,
    "test_account_switch_leftovers.py": 2.3,
    "test_update_install.py": 2.1,
    "test_journal_accounts.py": 2.0,
    "test_silence.py": 1.9,
    "test_embedding.py": 1.8,
    "test_listens_drive.py": 1.8,
    "test_cola_descargas.py": 1.6,
    "test_cloud_tokens.py": 1.5,
    "test_cola_espera_red.py": 1.5,
    "test_drive_cache.py": 1.4,
    "test_downloads_archive_progress.py": 1.3,
    "test_ffmpeg_android_build.py": 1.3,
    "test_cloud_android.py": 1.3,
    "test_import_api.py": 1.2,
}


def test_files() -> list[str]:
    return sorted(p.relative_to(ROOT).as_posix() for p in (ROOT / "tests").rglob("test_*.py"))


def shards(files: list[str], count: int) -> list[list[str]]:
    """Longest first, each file to the part with the least work so far."""
    cost = {f: SECONDS.get(f.rsplit("/", 1)[-1], DEFAULT_S) for f in files}
    parts: list[list[str]] = [[] for _ in range(count)]
    load = [0.0] * count
    for f in sorted(files, key=lambda f: (-cost[f], f)):
        i = load.index(min(load))
        parts[i].append(f)
        load[i] += cost[f]
    return [sorted(p) for p in parts]


def main(argv: list[str]) -> None:
    try:
        index, count = map(int, argv[1:])
    except ValueError:
        sys.exit("usage: python scripts/test_shard.py PART TOTAL")
    if not 1 <= index <= count:
        sys.exit(f"test_shard: error: part {index} of {count} does not exist")
    print("\n".join(shards(test_files(), count)[index - 1]))


if __name__ == "__main__":
    main(sys.argv)
