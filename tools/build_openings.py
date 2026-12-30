#!/usr/bin/env python3
"""Build the committed CC0 opening dataset and EPD index (stdlib only).

    python3 tools/build_openings.py                 # validate data/openings + rebuild the index
    python3 tools/build_openings.py --build         # build the index from data/openings/*.tsv first
    python3 tools/build_openings.py --fetch         # download the 5 TSVs from lichess-org/chess-openings, then build
    python3 tools/build_openings.py --check         # validate only; exit non-zero on any problem

Input: `data/openings/{a,b,c,d,e}.tsv` — the CC0 `lichess-org/chess-openings` dataset
(eco, name, pgn columns, one opening per row). Output: `data/openings/index.json` —
the EPD -> {eco, name} index the server and opening lookup use, with per-file and whole
dataset sha256 values recorded.

Validation (--check / --build) proves:
  * every TSV parses as `eco<TAB>name<TAB>pgn` with a valid ECO code (A00-E99);
  * every PGN move from the start position is SAN-legal in the pure rules engine;
  * every position key (EPD, first four FEN fields) is unique (transpositions collapse
    to one entry, keeping the shortest name-bearing line);
  * the recorded `index.json` sha256s match the shipped files and row counts.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.chess.board import Board  # noqa: E402
from server.chess.types import InvalidFen  # noqa: E402

DATA_DIR = ROOT / "data"
OPENINGS_DIR = DATA_DIR / "openings"
MANIFEST_PATH = DATA_DIR / "manifest.json"
UPSTREAM_REPO = "https://github.com/lichess-org/chess-openings"
UPSTREAM_COMMIT = "468fab651fdf9d85683f1536b60a90c069b45c32"
UPSTREAM_RAW = f"https://raw.githubusercontent.com/lichess-org/chess-openings/{UPSTREAM_COMMIT}"
UPSTREAM_LICENCE = "CC0-1.0"
UPSTREAM_FILES = ("a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv")
INDEX_NAME = "index.json"
ECO_RE = re.compile(r"^[A-E][0-9]{2}$")
# PGN move number tokens ("1.", "12...", "3.") are stripped before SAN parsing; SAN itself
# is validated by the rules engine (no regex is trusted for legality).
MOVE_NUMBER_RE = re.compile(r"^[0-9]+\.+$")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def fen_epd(fen: str) -> str:
    """EPD position key: the first four FEN fields (placement, side, castling, ep)."""
    parts = fen.split()
    if len(parts) < 4:
        raise InvalidFen(f"FEN has too few fields: {fen!r}")
    return " ".join(parts[:4])


def parse_opening_line(pgn: str) -> list[str]:
    """Split a chess-openings PGN line into SAN tokens (no legality check here)."""
    tokens: list[str] = []
    for raw in pgn.split():
        token = raw.strip()
        if not token or MOVE_NUMBER_RE.match(token):
            continue
        if token.endswith("."):
            token = token.rstrip(".")
            if not token:
                continue
        tokens.append(token)
    return tokens


def parse_tsv(path: Path) -> list[dict[str, str]]:
    """Parse one chess-openings TSV into rows; raises ValueError on malformed lines."""
    text = path.read_text(encoding="utf-8")
    if not text.startswith("eco\tname\tpgn"):
        raise ValueError(f"{path.name}: missing `eco\\tname\\tpgn` header")
    rows: list[dict[str, str]] = []
    for lineno, line in enumerate(text.splitlines()[1:], start=2):
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) != 3:
            raise ValueError(f"{path.name}:{lineno}: expected 3 tab-separated fields, got {len(parts)}")
        eco, name, pgn = (p.strip() for p in parts)
        if not ECO_RE.match(eco):
            raise ValueError(f"{path.name}:{lineno}: invalid ECO code {eco!r}")
        if not name:
            raise ValueError(f"{path.name}:{lineno}: empty opening name")
        if not pgn:
            raise ValueError(f"{path.name}:{lineno}: empty PGN line")
        rows.append({"eco": eco, "name": name, "pgn": pgn, "line": str(lineno)})
    return rows


def walk_line(pgn: str) -> tuple[str, int]:
    """Play a PGN line from the start position; return (EPD, ply count) or raise ValueError."""
    board = Board()
    sans = parse_opening_line(pgn)
    if not sans:
        raise ValueError("PGN line has no moves")
    for san in sans:
        try:
            move = board.parse_san(san)
        except Exception as exc:  # noqa: BLE001 - surface the offending move in the message
            raise ValueError(f"illegal SAN {san!r}: {exc}") from exc
        board.push(move)
    return fen_epd(board.fen()), len(sans)


def validate_rows(rows_by_file: dict[str, list[dict[str, str]]]) -> tuple[list[dict], list[str]]:
    """Validate all parsed rows and build index entries. Returns (entries, problems)."""
    entries: list[dict] = []
    problems: list[str] = []
    seen_epd: dict[str, dict] = {}
    for filename in UPSTREAM_FILES:
        rows = rows_by_file.get(filename, [])
        if not rows:
            problems.append(f"{filename}: no opening rows")
            continue
        for row in rows:
            try:
                epd, plies = walk_line(row["pgn"])
            except ValueError as exc:
                problems.append(f"{filename}:{row['line']}: {exc}")
                continue
            entry = {
                "epd": epd,
                "eco": row["eco"],
                "name": row["name"],
                "pgn": row["pgn"],
                "plies": plies,
                "src": filename,
            }
            previous = seen_epd.get(epd)
            if previous is not None:
                # Transposition: keep a deterministic winner (shortest line, then name,
                # then ECO) and flag it so the validator can prove uniqueness.
                if (entry["plies"], entry["name"], entry["eco"]) < (
                    previous["plies"],
                    previous["name"],
                    previous["eco"],
                ):
                    seen_epd[epd] = entry
                continue
            seen_epd[epd] = entry
            entries.append(entry)
    # Deterministic index order: EPD, then name/ECO.
    entries.sort(key=lambda e: (e["epd"], e["name"], e["eco"]))
    # Recompute the canonical list from the deduped map so transposition winners are the
    # only entries kept, and prove uniqueness (a duplicate EPD is a hard failure).
    final: list[dict] = []
    for epd in sorted(seen_epd):
        final.append(seen_epd[epd])
    epd_counts: dict[str, int] = {}
    for item in final:
        epd_counts[item["epd"]] = epd_counts.get(item["epd"], 0) + 1
    duplicates = [e for e, n in epd_counts.items() if n > 1]
    if duplicates:
        problems.append(f"duplicate EPDs after dedupe: {len(duplicates)} (e.g. {duplicates[0]})")
    return final, problems


def build_index() -> dict:
    """Parse + validate data/openings/*.tsv and return the index document."""
    if not OPENINGS_DIR.is_dir():
        raise SystemExit(f"missing openings directory: {OPENINGS_DIR}")
    rows_by_file: dict[str, list[dict[str, str]]] = {}
    file_meta: dict[str, dict] = {}
    for filename in UPSTREAM_FILES:
        path = OPENINGS_DIR / filename
        if not path.is_file():
            raise SystemExit(f"missing openings file: {path}")
        raw = path.read_bytes()
        rows = parse_tsv(path)
        rows_by_file[filename] = rows
        file_meta[filename] = {
            "sha256": sha256_bytes(raw),
            "bytes": len(raw),
            "rows": len(rows),
        }
    entries, problems = validate_rows(rows_by_file)
    if problems:
        raise SystemExit("opening validation failed:\n  " + "\n  ".join(problems[:20]))
    return {
        "schema": "tempo.openings.index.v1",
        "source": {
            "name": "lichess-org/chess-openings",
            "repository": UPSTREAM_REPO,
            "commit": UPSTREAM_COMMIT,
            "licence": UPSTREAM_LICENCE,
            "licence_url": f"{UPSTREAM_REPO}/blob/{UPSTREAM_COMMIT}/COPYING.txt",
            "retrieved": "2026-12-30",
            "files": list(UPSTREAM_FILES),
        },
        "files": file_meta,
        "rows": sum(meta["rows"] for meta in file_meta.values()),
        "positions": len(entries),
        "entries": entries,
    }


def write_index(index: dict) -> Path:
    path = OPENINGS_DIR / INDEX_NAME
    body = json.dumps(index, ensure_ascii=False, separators=(",", ":"), sort_keys=False) + "\n"
    path.write_text(body, encoding="utf-8")
    return path


def openings_manifest_section(index: dict, index_path: Path) -> dict:
    source = index["source"]
    index_bytes = index_path.read_bytes()
    licence_path = OPENINGS_DIR / "COPYING.txt"
    return {
        "name": "lichess-org/chess-openings",
        "schema": "tempo.openings.v1",
        "licence": UPSTREAM_LICENCE,
        "licence_url": f"{UPSTREAM_REPO}/blob/{UPSTREAM_COMMIT}/COPYING.txt",
        "licence_file": str(licence_path.relative_to(ROOT)),
        "attribution": "Opening names from lichess-org/chess-openings (CC0 1.0).",
        "source": {
            "repository": UPSTREAM_REPO,
            "commit": UPSTREAM_COMMIT,
            "retrieved": source["retrieved"],
        },
        "count": index["positions"],
        "rows": index["rows"],
        "files": index["files"],
        "index": {
            "path": str(index_path.relative_to(ROOT)),
            "bytes": len(index_bytes),
            "sha256": sha256_bytes(index_bytes),
        },
    }


def update_manifest(index: dict, index_path: Path) -> Path:
    """Record the openings section in data/manifest.json, preserving other datasets."""
    if MANIFEST_PATH.is_file():
        try:
            manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise SystemExit(f"{MANIFEST_PATH}: unreadable JSON ({exc})")
    else:
        manifest = {"schema": "tempo.data.v1", "generated": "", "datasets": {}}
    manifest["schema"] = "tempo.data.v1"
    if not manifest.get("generated"):
        manifest["generated"] = index["source"]["retrieved"]
    manifest.setdefault("datasets", {})["openings"] = openings_manifest_section(index, index_path)
    MANIFEST_PATH.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return MANIFEST_PATH


def check_dataset() -> list[str]:
    """Validate TSVs + index consistency against the shipped files."""
    problems: list[str] = []
    index_path = OPENINGS_DIR / INDEX_NAME
    if not index_path.is_file():
        return [f"missing {index_path} (run tools/build_openings.py --build)"]
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"{index_path}: unreadable index ({exc})"]
    if index.get("schema") != "tempo.openings.index.v1":
        problems.append(f"unexpected index schema: {index.get('schema')!r}")
    source = index.get("source", {})
    if source.get("licence") != UPSTREAM_LICENCE:
        problems.append(f"index licence is {source.get('licence')!r}, expected {UPSTREAM_LICENCE}")
    if source.get("commit") != UPSTREAM_COMMIT:
        problems.append(f"index commit is {source.get('commit')!r}, expected {UPSTREAM_COMMIT}")
    files = index.get("files", {})
    for filename in UPSTREAM_FILES:
        path = OPENINGS_DIR / filename
        if not path.is_file():
            problems.append(f"missing {filename}")
            continue
        raw = path.read_bytes()
        recorded = files.get(filename, {})
        if recorded.get("sha256") != sha256_bytes(raw):
            problems.append(f"{filename}: sha256 mismatch (index {recorded.get('sha256')} != {sha256_bytes(raw)})")
        if recorded.get("bytes") != len(raw):
            problems.append(f"{filename}: byte size mismatch")
        try:
            rows = parse_tsv(path)
        except ValueError as exc:
            problems.append(str(exc))
            continue
        if recorded.get("rows") != len(rows):
            problems.append(f"{filename}: row count mismatch ({recorded.get('rows')} != {len(rows)})")
    entries = index.get("entries")
    if not isinstance(entries, list) or not entries:
        problems.append("index has no entries")
        return problems
    seen: set[str] = set()
    for entry in entries:
        epd = entry.get("epd")
        if not epd or epd in seen:
            problems.append(f"duplicate or empty EPD in index: {epd!r}")
            continue
        seen.add(epd)
        if not ECO_RE.match(str(entry.get("eco", ""))):
            problems.append(f"bad ECO in index: {entry.get('eco')!r}")
        try:
            fen_epd(Board.from_fen(epd).fen())
        except Exception as exc:  # noqa: BLE001
            problems.append(f"invalid EPD in index {epd!r}: {exc}")
    if index.get("positions") != len(entries):
        problems.append(f"positions {index.get('positions')} != entries {len(entries)}")
    # Rebuild in memory and prove the shipped index is exactly the current dataset.
    try:
        fresh = build_index()
    except SystemExit as exc:
        problems.append(f"rebuild failed: {exc}")
        return problems
    if fresh["entries"] != entries:
        problems.append("index entries are stale (run tools/build_openings.py --build)")
    if fresh["files"] != files:
        problems.append("index file metadata is stale (run tools/build_openings.py --build)")
    # Manifest cross-check: same counts, hashes, licence and attribution.
    if not MANIFEST_PATH.is_file():
        problems.append("missing data/manifest.json (run tools/build_openings.py --build)")
        return problems
    try:
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        problems.append(f"manifest unreadable: {exc}")
        return problems
    if manifest.get("schema") != "tempo.data.v1":
        problems.append(f"unexpected manifest schema {manifest.get('schema')!r}")
    section = (manifest.get("datasets") or {}).get("openings")
    if not isinstance(section, dict):
        problems.append("manifest missing datasets.openings")
        return problems
    expected_section = openings_manifest_section(index, index_path)
    if section.get("licence") != UPSTREAM_LICENCE:
        problems.append(f"manifest openings licence {section.get('licence')!r} != {UPSTREAM_LICENCE}")
    if "CC0" not in str(section.get("attribution", "")):
        problems.append("manifest openings attribution must name CC0")
    licence_path = OPENINGS_DIR / "COPYING.txt"
    if not licence_path.is_file():
        problems.append("missing data/openings/COPYING.txt")
    elif "CC0 1.0 Universal" not in licence_path.read_text(encoding="utf-8", errors="replace"):
        problems.append("data/openings/COPYING.txt lacks CC0 1.0 Universal text")
    if section != expected_section:
        problems.append("manifest openings section is stale (run tools/build_openings.py --build)")
    return problems


def fetch_upstream() -> None:
    """Download the 5 CC0 TSVs from the pinned upstream commit into data/openings/."""
    OPENINGS_DIR.mkdir(parents=True, exist_ok=True)
    for filename in UPSTREAM_FILES:
        url = f"{UPSTREAM_RAW}/{filename}"
        with urllib.request.urlopen(url, timeout=30) as response:
            data = response.read()
        (OPENINGS_DIR / filename).write_bytes(data)
        print(f"fetched {filename}: {len(data)} bytes sha256 {sha256_bytes(data)}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--build", action="store_true", help="rebuild data/openings/index.json")
    parser.add_argument("--fetch", action="store_true", help="download upstream TSVs first")
    parser.add_argument("--check", action="store_true", help="validate only")
    args = parser.parse_args(argv)

    if args.fetch:
        fetch_upstream()
        args.build = True
    if args.build:
        index = build_index()
        path = write_index(index)
        manifest = update_manifest(index, path)
        print(
            f"built {path.relative_to(ROOT)}: {index['positions']} positions from {index['rows']} rows "
            f"({path.stat().st_size} bytes, sha256 {sha256_file(path)})"
        )
        print(f"updated {manifest.relative_to(ROOT)} (datasets.openings)")
        if not args.check:
            return 0

    problems = check_dataset()
    if problems:
        print("opening validation FAILED:", file=sys.stderr)
        for problem in problems[:30]:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    index = json.loads((OPENINGS_DIR / INDEX_NAME).read_text(encoding="utf-8"))
    print(
        f"opening validation OK: {index['positions']} unique EPD positions from {index['rows']} rows; "
        f"index sha256 {sha256_file(OPENINGS_DIR / INDEX_NAME)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
