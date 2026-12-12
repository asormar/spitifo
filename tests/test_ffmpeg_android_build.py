"""Backend ffmpeg features must exist in the trimmed Android build.

Why this exists: T67 used the `silencedetect` filter, which the ffmpeg
shipped in the Android APK does not include. The failure only showed up
on the phone, because the desktop ffmpeg is a full build.

`scripts/ffmpeg/build.sh` builds ffmpeg with `--disable-everything`
plus explicit allow-lists (`FILTERS`, `ENCODERS`, `MUXERS`, and also
`DEMUXERS`/`DECODERS`). This test parses those lists -- it never runs
the script -- and scans every `.py` file under `backend/app` for the
literal ffmpeg arguments the backend passes:

- `-af`, `-filter:a`, `-filter_complex` (and their alias `-filter`):
  filter names, i.e. the part before `=` in each comma- or
  semicolon-separated item;
- `-c:a`, `-acodec` (and `-codec:a`, the spelling `downloader.py`
  uses): encoder names;
- `-f`: muxer names, or demuxer names when the `-f` sits before an
  `-i` input in the same argument list.

Only literal values are collected. F-strings contribute their literal
prefix up to the first `{`, so ``f"loudnorm=I={level}"`` still yields
the `loudnorm` filter. Values that are not literals (variables,
calls, starred expansions) are skipped and reported in the failure
message, so a human can check those call sites by hand.

What this scanner cannot see, by design: features requested
indirectly, outside a literal argument list -- for example the
encoder yt-dlp picks internally for its `FFmpegExtractAudio`
postprocessor (`preferredcodec` in `ytdlp_source.py`). Those are not
ffmpeg flags in our code; check them manually when they change.
"""
from __future__ import annotations

import ast
import re
import warnings
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILD_SH = ROOT / "scripts" / "ffmpeg" / "build.sh"
BACKEND_APP = ROOT / "backend" / "app"

# Variables in build.sh that list what the trimmed ffmpeg includes.
BUILD_VARIABLES = ("FILTERS", "ENCODERS", "MUXERS", "DEMUXERS", "DECODERS")
# The three the backend is checked against even if the script changes;
# DEMUXERS/DECODERS are parsed when defined (both are, today).
REQUIRED_BUILD_VARIABLES = ("FILTERS", "ENCODERS", "MUXERS")

FILTER_FLAGS = {"-af", "-filter:a", "-filter_complex", "-filter"}
ENCODER_FLAGS = {"-c:a", "-acodec", "-codec:a"}
FORMAT_FLAG = "-f"
INPUT_FLAG = "-i"
TRACKED_FLAGS = FILTER_FLAGS | ENCODER_FLAGS | {FORMAT_FLAG}

CATEGORIES = ("filter", "encoder", "muxer", "demuxer")
CATEGORY_TO_BUILD_VARIABLE = {
    "filter": "FILTERS",
    "encoder": "ENCODERS",
    "muxer": "MUXERS",
    "demuxer": "DEMUXERS",
}

# Features that only the desktop app uses, so the Android build does
# not need them. Each value must name the sole call site and the
# reason it cannot run on Android. Add an entry ONLY when the call
# site is provably unreachable on Android -- a platform guard such as
# `is_android()`, `ANDROID` or `sys.platform` around it. When in
# doubt, do not add the entry: a failing test here is the point.
#
# Currently empty: every literal ffmpeg feature in backend/app is
# used on Android too. `silencedetect` (T67) was exactly such a case
# and must never be added here.
DESKTOP_ONLY: dict[str, dict[str, str]] = {
    "filter": {},
    "encoder": {},
    "muxer": {},
    "demuxer": {},
}

# Encoder-flag values that are not encoders. `copy` is stream copy:
# ffmpeg copies the encoded stream, so no encoder from the build is
# involved (the muxer/parsers/bitstream filters already cover it).
ENCODER_SPECIAL_CASES = {
    "copy": "stream copy pseudo-codec; no encoder runs",
}


# ------------------------------------------------------------- build.sh
def parse_android_build(text: str | None = None) -> dict[str, set[str]]:
    """Parse the allow-list variables of `scripts/ffmpeg/build.sh`.

    Pure text parsing: the script is never executed. A variable
    assigned more than once keeps its last value, as in shell.
    """
    if text is None:
        text = BUILD_SH.read_text(encoding="utf-8")
    build: dict[str, set[str]] = {}
    for name in BUILD_VARIABLES:
        matches = re.findall(
            rf"^\s*{name}=(?:\"([^\"]*)\"|'([^']*)')",
            text,
            flags=re.MULTILINE,
        )
        if not matches:
            continue
        # Exactly one quoted alternative participates in a match; the
        # unmatched group comes back as "".
        raw = matches[-1][0] or matches[-1][1]
        build[name] = {part.strip() for part in raw.split(",") if part.strip()}
    return build


# ------------------------------------------------------------- scanning
def _literal_prefix(node: ast.AST) -> tuple[str, bool] | None:
    """Literal text of an argument node, or None when there is none.

    Returns `(text, is_complete)`. For f-strings and `+` concatenations
    with a non-literal tail, `text` is the literal prefix up to the
    first interpolation -- enough to name a filter (`loudnorm=...`)
    even when the rest is built at runtime. Plain strings, adjacent
    string literals (already merged by the parser) and concatenations
    of literals are complete.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value, True
    if isinstance(node, ast.JoinedStr):
        parts: list[str] = []
        complete = True
        for value in node.values:
            if isinstance(value, ast.Constant) and isinstance(value.value, str):
                parts.append(value.value)
                continue
            if isinstance(value, ast.JoinedStr):
                nested = _literal_prefix(value)
                if nested is None:
                    complete = False
                    break
                parts.append(nested[0])
                if not nested[1]:
                    complete = False
                    break
                continue
            complete = False  # FormattedValue: the prefix ends here.
            break
        return "".join(parts), complete
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _literal_prefix(node.left)
        if left is None:
            return None
        if not left[1]:
            return left
        right = _literal_prefix(node.right)
        if right is None:
            return left[0], False
        return left[0] + right[0], right[1]
    return None


def _filter_names(value: str) -> list[str]:
    """Filter names in an `-af`/`-filter_complex` value.

    Items are comma- or semicolon-separated; the name is the part
    before the first `=` (or `:` / link label). Leading and trailing
    `[label]` link references of a filtergraph are not filters.
    """
    names: list[str] = []
    for item in re.split(r"[;,]", value):
        item = item.strip()
        while item.startswith("["):
            end = item.find("]")
            if end == -1:
                break
            item = item[end + 1:].strip()
        if not item:
            continue
        name = re.split(r"[=:\[]", item, maxsplit=1)[0].strip().strip("'\"")
        name = name.split()[0] if name.split() else name
        if name:
            names.append(name)
    return names


def _first_token(value: str) -> str:
    """First ffmpeg name in a value (`libmp3lame`, `wav`, ...)."""
    parts = re.split(r"[\s,;=\[\]]+", value.strip(), maxsplit=1)
    return parts[0] if parts else ""


def _source_of(node: ast.AST) -> str:
    try:
        return ast.unparse(node)
    except Exception:  # pragma: no cover - unparse is best effort
        return type(node).__name__


def _scan_sequence(
    elements: list[ast.expr],
    source_name: str,
    usage: dict[str, dict[str, set[str]]],
    skipped: list[str],
) -> None:
    """Collect tracked literal values from one list/tuple of arguments."""
    slots = [_literal_prefix(element) for element in elements]
    texts = [slot[0] if slot is not None else None for slot in slots]

    # A starred expansion hides whole arguments (`*enc`). In a list
    # that is recognisably an ffmpeg call, report it as skipped.
    is_ffmpeg_list = any(
        text in TRACKED_FLAGS or text in ("ffmpeg", "ffprobe") for text in texts
    )
    if is_ffmpeg_list:
        for element in elements:
            if isinstance(element, ast.Starred):
                skipped.append(
                    f"{source_name}:{element.lineno}: starred expansion "
                    f"*{_source_of(element.value)} in an ffmpeg argument "
                    "list; skipped, check manually"
                )

    input_positions = [i for i, text in enumerate(texts) if text == INPUT_FLAG]

    for index, text in enumerate(texts):
        if text not in TRACKED_FLAGS:
            continue
        flag = text
        if index + 1 >= len(elements):
            skipped.append(
                f"{source_name}:{elements[index].lineno}: flag {flag} "
                "with no following value; skipped, check manually"
            )
            continue
        value_node = elements[index + 1]
        value_slot = slots[index + 1]
        location = f"{source_name}:{value_node.lineno}"
        if value_slot is None or not value_slot[0].strip():
            skipped.append(
                f"{location}: non-literal value for {flag}: "
                f"{_source_of(value_node)}; skipped, check manually"
            )
            continue
        value = value_slot[0].strip()
        if flag in FILTER_FLAGS:
            for name in _filter_names(value):
                usage["filter"].setdefault(name, set()).add(location)
        elif flag in ENCODER_FLAGS:
            name = _first_token(value)
            if name and name not in ENCODER_SPECIAL_CASES:
                usage["encoder"].setdefault(name, set()).add(location)
        elif flag == FORMAT_FLAG:
            name = _first_token(value)
            if not name:
                continue
            # `-f` before an `-i` in the same list names the input
            # (demuxer) format; otherwise it names the output format.
            category = (
                "demuxer"
                if any(pos > index for pos in input_positions)
                else "muxer"
            )
            usage[category].setdefault(name, set()).add(location)


def _collect_from_source(
    source_name: str,
    text: str,
    usage: dict[str, dict[str, set[str]]],
    skipped: list[str],
) -> None:
    # Sources are scanned as text, not imported: their SyntaxWarnings
    # belong to whoever imports them, not to this test.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SyntaxWarning)
        tree = ast.parse(text, filename=source_name)
    for node in ast.walk(tree):
        if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
            _scan_sequence(list(node.elts), source_name, usage, skipped)


def collect_backend_usage(
    extra_sources: dict[str, str] | None = None,
) -> tuple[dict[str, dict[str, set[str]]], list[str]]:
    """Literal ffmpeg features used anywhere under `backend/app`.

    Returns `(usage, skipped)`: `usage[category][name]` is the set of
    `path:line` locations using it; `skipped` lists the non-literal
    call sites a human must check by hand. `extra_sources` maps a
    display name to source text scanned as if it were backend code
    (used by the scanner self-tests below).
    """
    usage: dict[str, dict[str, set[str]]] = {category: {} for category in CATEGORIES}
    skipped: list[str] = []
    for path in sorted(BACKEND_APP.rglob("*.py")):
        text = path.read_text(encoding="utf-8")
        _collect_from_source(
            path.relative_to(ROOT).as_posix(), text, usage, skipped
        )
    for source_name, text in (extra_sources or {}).items():
        _collect_from_source(source_name, text, usage, skipped)
    return usage, sorted(set(skipped))


def _missing_features(
    usage: dict[str, dict[str, set[str]]],
    build: dict[str, set[str]],
) -> dict[str, dict[str, set[str]]]:
    """Used features that are neither in the build nor desktop-only."""
    missing: dict[str, dict[str, set[str]]] = {}
    for category, variable in CATEGORY_TO_BUILD_VARIABLE.items():
        allowed = build.get(variable, set()) | set(DESKTOP_ONLY.get(category, {}))
        for name, locations in usage.get(category, {}).items():
            if name not in allowed:
                missing.setdefault(category, {})[name] = locations
    return missing


# ------------------------------------------------------------------ tests
def test_android_build_lists_are_parsed():
    """The parser must really read build.sh, not return empty lists."""
    build = parse_android_build()
    for variable in REQUIRED_BUILD_VARIABLES:
        assert build.get(variable), f"{variable} missing or empty in build.sh"
    # DEMUXERS and DECODERS are defined by the current script; when a
    # variable is defined it must not parse to an empty list.
    for variable in ("DEMUXERS", "DECODERS"):
        if variable in build:
            assert build[variable], f"{variable} defined but empty in build.sh"
    # Spot-check that variables are not swapped or misparsed: these
    # are the features the backend is known to rely on today.
    assert "aformat" in build["FILTERS"]
    assert "libmp3lame" in build["ENCODERS"]
    assert "pcm_s16le" in build["ENCODERS"]
    assert "wav" in build["MUXERS"]


def test_backend_ffmpeg_features_are_in_android_build():
    """Every literal feature the backend uses must ship in the APK."""
    build = parse_android_build()
    usage, skipped = collect_backend_usage()
    missing = _missing_features(usage, build)
    lines: list[str] = []
    for category in sorted(missing):
        for name in sorted(missing[category]):
            locations = ", ".join(sorted(missing[category][name]))
            lines.append(f"{category} {name!r} used at {locations}")
    if skipped:
        lines.append("Non-literal call sites skipped (check manually):")
        lines.extend(f"  {site}" for site in skipped)
    assert not missing, (
        "ffmpeg features used in backend/app but missing from the "
        "Android build in scripts/ffmpeg/build.sh "
        "(FILTERS/ENCODERS/MUXERS/DEMUXERS):\n"
        + "\n".join(lines)
        + "\nAdd the feature to build.sh, or -- only when the call "
        "site is guarded to desktop -- to DESKTOP_ONLY in this file."
    )


def test_desktop_only_exceptions_are_still_used():
    """A DESKTOP_ONLY entry whose use disappeared must be removed."""
    usage, _ = collect_backend_usage()
    stale = [
        f"{category} {name!r} ({reason})"
        for category, entries in DESKTOP_ONLY.items()
        for name, reason in entries.items()
        if name not in usage.get(category, {})
    ]
    assert not stale, (
        "DESKTOP_ONLY entries no longer used in backend/app:\n"
        + "\n".join(stale)
        + "\nRemove them so the list cannot go stale."
    )


def test_scanner_catches_silencedetect_not_in_android_build():
    """T67 regression, synthetically: `silencedetect` must be caught.

    Feeds the scanner an extra source string using the filter the
    way T67 did, and checks it is collected and reported missing
    from the Android build -- without touching real backend code.
    """
    usage, _ = collect_backend_usage(
        extra_sources={
            "backend/app/synthetic.py": (
                'cmd = ["ffmpeg", "-i", src, '
                '"-af", "silencedetect=n=-50dB:d=1"]\n'
                'cmd = ["ffmpeg", "-i", src, '
                '"-af", f"silencedetect=n={level}dB:d=1"]\n'
            )
        }
    )
    assert "silencedetect" in usage["filter"], usage["filter"]
    missing = _missing_features(usage, parse_android_build())
    assert "silencedetect" in missing.get("filter", {}), missing


def test_scanner_reports_nonliteral_values_as_skipped():
    """Variables and starred expansions are skipped -- and listed."""
    usage, skipped = collect_backend_usage(
        extra_sources={
            "synthetic.py": (
                "cmd = ['ffmpeg', '-af', filter_expr, "
                "'-c:a', codec_name, *extra]\n"
            )
        }
    )
    mine = [site for site in skipped if site.startswith("synthetic.py:")]
    assert any("-af" in site and "filter_expr" in site for site in mine), mine
    assert any("-c:a" in site and "codec_name" in site for site in mine), mine
    assert any("*extra" in site for site in mine), mine
    assert "filter_expr" not in usage["filter"]
    assert "codec_name" not in usage["encoder"]
