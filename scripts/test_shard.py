#!/usr/bin/env python3
"""Print the test files of one part of the suite, for CI's parallel jobs.

    python scripts/test_shard.py 1 4      # files of part 1 of 4

The parts run on separate machines and each one runs in order: about thirty
tests assert on elapsed time, so parallel processes on one machine
(pytest-xdist) make them fail at random.

SECONDS holds the slow files, measured in CI on 2026-12-22, and only balances
the parts: a new or renamed file always lands in exactly one of them
(tests/test_test_shard.py). Stdlib only.
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_S = 0.4
SECONDS = {
    "test_import_hardening.py": 28.6,
    "test_journal_switching.py": 19.2,
    "test_cold_start_waits.py": 17.0,
    "test_account_switch_leftovers.py": 8.9,
    "test_journal_accounts.py": 8.6,
    "test_discover_routes.py": 6.9,
    "test_backend_async.py": 6.5,
    "test_cola_descargas.py": 6.3,
    "test_drive_merge.py": 5.5,
    "test_downloads_pipeline.py": 4.4,
    "test_drive_retired_small_dupes.py": 3.6,
    "test_silence.py": 3.2,
    "test_storage_switch_payload.py": 3.1,
    "test_cloud_oauth.py": 3.1,
    "test_api_storage.py": 3.0,
    "test_storage_switch_stale.py": 2.8,
    "test_cloud_connect_flow.py": 2.7,
    "test_embedding.py": 2.4,
    "test_descargas_concurrentes.py": 2.4,
    "test_library_delete.py": 2.3,
    "test_cold_start_snapshot.py": 2.1,
    "test_update_install.py": 2.1,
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
