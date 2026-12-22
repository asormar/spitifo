"""scripts/test_shard.py: CI must run every test file exactly once."""
from __future__ import annotations

import importlib.util
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("test_shard", ROOT / "scripts" / "test_shard.py")
shard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(shard)


def test_every_file_is_in_exactly_one_part():
    files = shard.test_files()
    assert "tests/test_test_shard.py" in files
    for count in range(1, 7):
        parts = shard.shards(files, count)
        assert len(parts) == count and all(parts)
        assert sorted(f for p in parts for f in p) == files


def test_the_workflow_runs_all_the_parts():
    text = (ROOT / ".github" / "workflows" / "test.yml").read_text(encoding="utf-8")
    parts = [int(n) for n in re.search(r"part: \[([\d, ]+)\]", text)[1].split(",")]
    total = int(re.search(r"test_shard\.py \$\{\{ matrix\.part \}\} (\d+)", text)[1])
    assert parts == list(range(1, total + 1))
