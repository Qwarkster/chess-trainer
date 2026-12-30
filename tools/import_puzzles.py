#!/usr/bin/env python3
"""Import the CC0 Lichess puzzle database and ship a validated subset (stdlib only).

    python3 tools/import_puzzles.py                 # build: use staging (download once if absent)
    python3 tools/import_puzzles.py --download      # download the full DB to local staging only
    python3 tools/import_puzzles.py --build         # validate staging + emit subset + manifest
    python3 tools/import_puzzles.py --validate      # offline check of committed subset + manifest
    python3 tools/import_puzzles.py --staging-dir DIR --count 30000

The full Lichess puzzle database (`https://database.lichess.org/#puzzles`, CC0 1.0) is
downloaded once into a local staging directory (default
`~/.cache/chess-trainer/puzzles/lichess_db_puzzle.csv.zst`; never committed) and
stream-validated. A deterministic 20k-50k subset is written to
`data/puzzles/puzzles.csv.gz` (gzip <= 4 MiB) and recorded with source URL, licence,
sha256 digests, retrieval date and count in `data/manifest.json`.

Subset selection (see `data/manifest.json` `datasets.puzzles.selection`):
  * 30,000 puzzles, evenly spread over six rating bands from 600 to 2400;
  * quality gate: NbPlays >= 100, Popularity >= 70, RatingDeviation <= 100;
  * 2-12 plies (1-6 player moves), at least one theme;
  * deterministic per-band choice: smallest sha256(PuzzleId) wins, so the subset is
    reproducible from the same upstream database and independent of row order.

Semantics validated for every shipped puzzle (`--validate` re-proves all of it):
  * FEN parses in `server.chess` (pure rules engine);
  * every UCI move in `Moves` is legal in sequence from that FEN;
  * Lichess semantics: `Moves[0]` is the opponent's setup move (shown position is after
    it), the player moves at odd indices, and the sequence ends on the player's move;
  * `mate` / `mateInN` puzzles end in checkmate, with exactly N player moves for mateInN;
  * PuzzleId and (FEN, Moves) are unique; manifest licences/hashes/row counts match.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import heapq
import io
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.chess.board import Board  # noqa: E402

DATA_DIR = ROOT / "data"
PUZZLES_DIR = DATA_DIR / "puzzles"
SUBSET_PATH = PUZZLES_DIR / "puzzles.csv.gz"
LICENCE_COPY = PUZZLES_DIR / "COPYING.txt"
OPENINGS_LICENCE_COPY = DATA_DIR / "openings" / "COPYING.txt"
MANIFEST_PATH = DATA_DIR / "manifest.json"

SOURCE_URL = "https://database.lichess.org/lichess_db_puzzle.csv.zst"
SOURCE_PAGE = "https://database.lichess.org/#puzzles"
SOURCE_LICENCE = "CC0-1.0"
LICENCE_URL = "https://creativecommons.org/publicdomain/zero/1.0/"
ATTRIBUTION = "Puzzles and game database exports from Lichess (CC0 1.0); subset selected by Tempo."
PUZZLE_STAGING_DEFAULT = Path(
    os.environ.get("TEMPO_PUZZLE_STAGING", "~/.cache/chess-trainer/puzzles")
).expanduser()
STAGING_FILENAME = "lichess_db_puzzle.csv.zst"
SUBSET_NAME = "puzzles.csv.gz"
MAX_GZIP_BYTES = 4 * 1024 * 1024
MIN_COUNT = 20_000
MAX_COUNT = 50_000
DEFAULT_COUNT = 30_000

HEADER = [
    "PuzzleId",
    "FEN",
    "Moves",
    "Rating",
    "RatingDeviation",
    "Popularity",
    "NbPlays",
    "Themes",
    "GameUrl",
    "OpeningTags",
    "DailyDate",
]
COLUMNS = HEADER

RATING_BANDS = ((600, 899), (900, 1199), (1200, 1499), (1500, 1799), (1800, 2099), (2100, 2400))
RATING_MIN = RATING_BANDS[0][0]
RATING_MAX = RATING_BANDS[-1][1]
MAX_RATING_DEVIATION = 100
MIN_POPULARITY = 70
MIN_NB_PLAYS = 100
MOVES_PLIES_MIN = 2
MOVES_PLIES_MAX = 12

ID_RE = re.compile(r"^[0-9A-Za-z]{4,8}$")
UCI_RE = re.compile(r"^[a-h][1-8][a-h][1-8][qrbn]?$")
THEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*$")
URL_RE = re.compile(r"^https://lichess\.org/[A-Za-z0-9/_.\-]+(#[0-9]+)?$")
TAG_RE = re.compile(r"^[A-Za-z0-9_-]+$")
INT_RE = re.compile(r"^-?[0-9]+$")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path, chunk: int = 1 << 20) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            block = handle.read(chunk)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def today_utc() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def _open_text(path: Path):
    """Return a context manager yielding UTF-8 text for .csv/.gz/.zst inputs."""
    suffix = path.suffix.lower()

    class _ZstdStream:
        def __init__(self, source: Path) -> None:
            zstd = shutil.which("zstd")
            if not zstd:
                raise SystemExit(
                    "zstd binary not found on PATH; install zstd (or pass an uncompressed .csv)"
                )
            self.proc = subprocess.Popen(
                [zstd, "-dc", "--", str(source)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                shell=False,
            )
            self.text = io.TextIOWrapper(self.proc.stdout, encoding="utf-8", newline="")
            self._closed = False

        def __enter__(self) -> io.TextIOWrapper:
            return self.text

        def __exit__(self, exc_type, exc, tb) -> None:
            if self._closed:
                return
            self._closed = True
            try:
                self.text.close()
            finally:
                stderr = self.proc.stderr.read().decode("utf-8", "replace") if self.proc.stderr else ""
                rc = self.proc.wait()
            if exc_type is None and rc != 0:
                raise ValueError(f"zstd decompression failed for {path}: {stderr.strip()}")

    if suffix == ".zst":
        return _ZstdStream(path)
    if suffix == ".gz":
        return gzip.open(path, "rt", encoding="utf-8", newline="")
    return path.open("r", encoding="utf-8", newline="")


def iter_rows(path: Path):
    """Yield (line_number, row) from a puzzle CSV, proving the header first."""
    with _open_text(path) as handle:
        reader = csv.reader(handle)
        header = next(reader, None)
        if header != HEADER:
            raise ValueError(f"{path}: unexpected header {header!r}")
        yield from ((reader.line_num, row) for row in reader)


def parse_row(row: list[str]) -> dict[str, object]:
    """Structural validation of one puzzle row; raises ValueError on malformed input."""
    if len(row) != len(HEADER):
        raise ValueError(f"expected {len(HEADER)} fields, got {len(row)}")
    raw = dict(zip(HEADER, row))
    for key, value in raw.items():
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
            raise ValueError(f"control character in {key}")
        if len(value) > 600:
            raise ValueError(f"field too long: {key}")
    puzzle_id = raw["PuzzleId"]
    if not ID_RE.match(puzzle_id):
        raise ValueError(f"invalid PuzzleId {puzzle_id!r}")
    fen = raw["FEN"]
    if not fen or len(fen) > 100:
        raise ValueError(f"invalid FEN for {puzzle_id}")
    moves = raw["Moves"].split()
    if len(moves) < MOVES_PLIES_MIN or len(moves) > 40 or len(moves) % 2:
        raise ValueError(f"{puzzle_id}: moves must be an even count of 2-40 plies")
    if any(not UCI_RE.match(move) for move in moves):
        raise ValueError(f"{puzzle_id}: bad UCI move token")
    int_fields: dict[str, int] = {}
    for key in ("Rating", "RatingDeviation", "Popularity", "NbPlays"):
        if not INT_RE.match(raw[key]):
            raise ValueError(f"{puzzle_id}: {key} is not an integer")
        int_fields[key] = int(raw[key])
    if not (0 <= int_fields["Rating"] <= 4000):
        raise ValueError(f"{puzzle_id}: rating out of range")
    if not (0 <= int_fields["RatingDeviation"] <= 500):
        raise ValueError(f"{puzzle_id}: rating deviation out of range")
    if not (-100 <= int_fields["Popularity"] <= 100):
        raise ValueError(f"{puzzle_id}: popularity out of range")
    if int_fields["NbPlays"] < 0:
        raise ValueError(f"{puzzle_id}: negative NbPlays")
    themes = raw["Themes"].split()
    if not themes or len(themes) > 16 or any(not THEME_RE.match(t) for t in themes):
        raise ValueError(f"{puzzle_id}: invalid Themes")
    if not URL_RE.match(raw["GameUrl"]) or len(raw["GameUrl"]) > 200:
        raise ValueError(f"{puzzle_id}: invalid GameUrl")
    opening_tags = raw["OpeningTags"].split()
    if len(opening_tags) > 16 or any(not TAG_RE.match(t) for t in opening_tags):
        raise ValueError(f"{puzzle_id}: invalid OpeningTags")
    daily = raw["DailyDate"]
    if daily and not INT_RE.match(daily):
        raise ValueError(f"{puzzle_id}: invalid DailyDate")
    return {
        "id": puzzle_id,
        "fen": fen,
        "moves": " ".join(moves),
        "plies": len(moves),
        "rating": int_fields["Rating"],
        "rating_deviation": int_fields["RatingDeviation"],
        "popularity": int_fields["Popularity"],
        "nb_plays": int_fields["NbPlays"],
        "themes": themes,
        "game_url": raw["GameUrl"],
        "opening_tags": opening_tags,
        "daily_date": daily,
    }


def validate_semantics(record: dict[str, object]) -> None:
    """Full rules-engine validation of FEN, move legality, turn order and mate semantics."""
    puzzle_id = record["id"]
    try:
        board = Board.from_fen(str(record["fen"]))
    except Exception as exc:  # noqa: BLE001 - report the offending position
        raise ValueError(f"{puzzle_id}: invalid FEN: {exc}") from exc
    if board.is_game_over():
        raise ValueError(f"{puzzle_id}: starting position is already over")
    moves = str(record["moves"]).split()
    if len(moves) < 2 or len(moves) % 2:
        raise ValueError(f"{puzzle_id}: move list must be even and at least 2 plies")
    for uci in moves:
        try:
            board.push(board.parse_uci(uci))
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"{puzzle_id}: illegal move {uci}: {exc}") from exc
    themes = set(record["themes"])
    player_moves = len(moves) // 2
    for theme in themes:
        if theme.startswith("mateIn"):
            suffix = theme[len("mateIn") :]
            if not suffix.isdigit():
                raise ValueError(f"{puzzle_id}: bad mate theme {theme}")
            expected = int(suffix)
            if expected != player_moves:
                raise ValueError(
                    f"{puzzle_id}: {theme} expects {expected} player moves, got {player_moves}"
                )
            if not board.is_checkmate():
                raise ValueError(f"{puzzle_id}: {theme} puzzle does not end in checkmate")
    if "mate" in themes and not board.is_checkmate():
        raise ValueError(f"{puzzle_id}: mate puzzle does not end in checkmate")


def band_index(rating: int) -> int | None:
    for index, (low, high) in enumerate(RATING_BANDS):
        if low <= rating <= high:
            return index
    return None


def eligible(record: dict[str, object]) -> bool:
    return (
        band_index(int(record["rating"])) is not None
        and int(record["rating_deviation"]) <= MAX_RATING_DEVIATION
        and int(record["popularity"]) >= MIN_POPULARITY
        and int(record["nb_plays"]) >= MIN_NB_PLAYS
        and MOVES_PLIES_MIN <= int(record["plies"]) <= MOVES_PLIES_MAX
        and bool(record["themes"])
    )


def band_targets(count: int) -> dict[int, int]:
    """Evenly spread request count across the six bands (remainder to lower bands)."""
    if not (MIN_COUNT <= count <= MAX_COUNT):
        raise SystemExit(f"--count must be between {MIN_COUNT} and {MAX_COUNT}, got {count}")
    base, extra = divmod(count, len(RATING_BANDS))
    return {index: base + (1 if index < extra else 0) for index in range(len(RATING_BANDS))}


def sample_key(puzzle_id: str) -> int:
    return int.from_bytes(hashlib.sha256(puzzle_id.encode("ascii")).digest()[:8], "big")


def record_to_row(record: dict[str, object]) -> list[str]:
    return [
        str(record["id"]),
        str(record["fen"]),
        str(record["moves"]),
        str(record["rating"]),
        str(record["rating_deviation"]),
        str(record["popularity"]),
        str(record["nb_plays"]),
        " ".join(record["themes"]),  # type: ignore[arg-type]
        str(record["game_url"]),
        " ".join(record["opening_tags"]),  # type: ignore[arg-type]
        str(record["daily_date"]),
    ]


def load_manifest() -> dict:
    if MANIFEST_PATH.is_file():
        try:
            return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise SystemExit(f"{MANIFEST_PATH}: unreadable JSON ({exc})")
    return {"schema": "tempo.data.v1", "generated": today_utc(), "datasets": {}}


def write_manifest_section(name: str, section: dict) -> Path:
    doc = load_manifest()
    doc["schema"] = "tempo.data.v1"
    doc["generated"] = today_utc()
    datasets = doc.setdefault("datasets", {})
    datasets[name] = section
    MANIFEST_PATH.write_text(
        json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return MANIFEST_PATH


def download_source(staging_dir: Path, source_url: str = SOURCE_URL) -> Path:
    staging_dir.mkdir(parents=True, exist_ok=True)
    dest = staging_dir / STAGING_FILENAME
    if dest.is_file() and dest.stat().st_size > 0:
        print(f"staging DB already present: {dest} ({dest.stat().st_size} bytes)")
        return dest
    part = dest.with_suffix(dest.suffix + ".part")
    request = urllib.request.Request(
        source_url,
        headers={"User-Agent": "tempo-chess-trainer/0.1 (+data import; CC0 puzzle DB)"},
    )
    print(f"downloading {source_url} -> {dest} (one-time, ~311 MB)…", file=sys.stderr)
    digest = hashlib.sha256()
    total = 0
    last_report = 0
    with urllib.request.urlopen(request, timeout=120) as response, part.open("wb") as out:
        while True:
            block = response.read(1 << 20)
            if not block:
                break
            out.write(block)
            digest.update(block)
            total += len(block)
            if total - last_report >= 32 * (1 << 20):
                last_report = total
                print(f"  {total / (1 << 20):.0f} MiB downloaded", file=sys.stderr)
    part.replace(dest)
    print(f"downloaded {dest}: {total} bytes sha256 {digest.hexdigest()}")
    return dest


def build_subset(source: Path, count: int) -> tuple[list[dict[str, object]], dict]:
    """Stream-validate the full DB and pick a deterministic, balanced subset."""
    targets = band_targets(count)
    heaps: dict[int, list[tuple[int, str, dict[str, object]]]] = {
        index: [] for index in range(len(RATING_BANDS))
    }
    seen_ids: set[str] = set()
    source_rows = 0
    eligible_rows = 0
    invalid_candidates = 0
    for lineno, row in iter_rows(source):
        try:
            record = parse_row(row)
        except ValueError as exc:
            raise SystemExit(f"{source}:{lineno}: {exc}")
        source_rows += 1
        if record["id"] in seen_ids:
            raise SystemExit(f"{source}:{lineno}: duplicate PuzzleId {record['id']}")
        seen_ids.add(record["id"])
        if not eligible(record):
            continue
        eligible_rows += 1
        index = band_index(int(record["rating"]))
        assert index is not None
        target = targets[index]
        if target <= 0:
            continue
        key = sample_key(str(record["id"]))
        heap = heaps[index]
        if len(heap) < target:
            try:
                validate_semantics(record)
            except ValueError:
                invalid_candidates += 1
                continue
            heapq.heappush(heap, (-key, str(record["id"]), record))
        elif key < -heap[0][0]:
            try:
                validate_semantics(record)
            except ValueError:
                invalid_candidates += 1
                continue
            heapq.heapreplace(heap, (-key, str(record["id"]), record))
    selected = [item[2] for index in sorted(heaps) for item in heaps[index]]
    selected.sort(key=lambda rec: str(rec["id"]))
    if len(selected) != count:
        raise SystemExit(f"selection produced {len(selected)} puzzles, expected {count}")
    seen_fen_moves: set[tuple[str, str]] = set()
    for record in selected:
        pair = (str(record["fen"]), str(record["moves"]))
        if pair in seen_fen_moves:
            raise SystemExit(f"duplicate (FEN, Moves) in selection: {record['id']}")
        seen_fen_moves.add(pair)
        validate_semantics(record)
    stats = {
        "source_rows": source_rows,
        "eligible_rows": eligible_rows,
        "invalid_candidates_skipped": invalid_candidates,
        "band_counts": {f"{low}-{high}": targets[i] for i, (low, high) in enumerate(RATING_BANDS)},
    }
    return selected, stats


def write_subset(selected: list[dict[str, object]]) -> dict:
    PUZZLES_DIR.mkdir(parents=True, exist_ok=True)
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(HEADER)
    for record in selected:
        writer.writerow(record_to_row(record))
    raw = buffer.getvalue().encode("utf-8")
    compressed = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=compressed, compresslevel=9, mtime=0) as gz:
        gz.write(raw)
    payload = compressed.getvalue()
    tmp = SUBSET_PATH.with_suffix(SUBSET_PATH.suffix + ".tmp")
    tmp.write_bytes(payload)
    tmp.replace(SUBSET_PATH)
    if not LICENCE_COPY.is_file() and OPENINGS_LICENCE_COPY.is_file():
        shutil.copyfile(OPENINGS_LICENCE_COPY, LICENCE_COPY)
    return {
        "path": str(SUBSET_PATH.relative_to(ROOT)),
        "bytes": len(payload),
        "sha256": sha256_bytes(payload),
        "uncompressed_bytes": len(raw),
        "uncompressed_sha256": sha256_bytes(raw),
        "rows": len(selected),
    }


def selection_metadata(count: int) -> dict:
    return {
        "method": "deterministic sha256(PuzzleId) sample within each rating band",
        "hash_key": "big-endian first 8 bytes of sha256(PuzzleId); smallest values win",
        "count": count,
        "rating_bands": [[low, high] for low, high in RATING_BANDS],
        "rating_min": RATING_MIN,
        "rating_max": RATING_MAX,
        "max_rating_deviation": MAX_RATING_DEVIATION,
        "min_popularity": MIN_POPULARITY,
        "min_nb_plays": MIN_NB_PLAYS,
        "moves_plies_min": MOVES_PLIES_MIN,
        "moves_plies_max": MOVES_PLIES_MAX,
        "band_targets": {
            f"{low}-{high}": band_targets(count)[i] for i, (low, high) in enumerate(RATING_BANDS)
        },
        "requirements": [
            "FEN parses in server.chess",
            "every UCI move in Moves is legal in sequence (Moves[0] is the opponent setup move)",
            "sequence ends on the player's move",
            "mate/mateInN puzzles end in checkmate with N player moves",
            "PuzzleId and (FEN, Moves) are unique",
        ],
    }


def cmd_build(staging_dir: Path, count: int, source_url: str, force_download: bool) -> int:
    dest = staging_dir / STAGING_FILENAME
    if force_download and dest.exists():
        dest.unlink()
    source = download_source(staging_dir, source_url)
    source_bytes = source.stat().st_size
    source_sha = sha256_file(source)
    print(f"validating {source} ({source_bytes} bytes)…", file=sys.stderr)
    selected, stats = build_subset(source, count)
    written = write_subset(selected)
    if written["bytes"] > MAX_GZIP_BYTES:
        print(
            f"gzip subset is {written['bytes']} bytes, exceeds {MAX_GZIP_BYTES}; lower --count",
            file=sys.stderr,
        )
        return 1
    section = {
        "name": "Lichess puzzle database subset",
        "schema": "tempo.puzzles.v1",
        "licence": SOURCE_LICENCE,
        "licence_url": LICENCE_URL,
        "licence_file": str(LICENCE_COPY.relative_to(ROOT)),
        "attribution": ATTRIBUTION,
        "source": {
            "url": SOURCE_URL,
            "page": SOURCE_PAGE,
            "retrieved": today_utc(),
            "bytes": source_bytes,
            "sha256": source_sha,
            "rows": stats["source_rows"],
        },
        "count": written["rows"],
        "file": {
            "path": written["path"],
            "bytes": written["bytes"],
            "sha256": written["sha256"],
            "compressed": "gzip",
            "uncompressed_bytes": written["uncompressed_bytes"],
            "uncompressed_sha256": written["uncompressed_sha256"],
        },
        "columns": COLUMNS,
        "selection": selection_metadata(count),
        "validation": {
            "rules": "server.chess in-house rules engine (pure stdlib)",
            "eligible_rows_in_source": stats["eligible_rows"],
            "invalid_candidates_skipped": stats["invalid_candidates_skipped"],
            "band_counts": stats["band_counts"],
        },
    }
    manifest = write_manifest_section("puzzles", section)
    print(
        f"wrote {written['path']}: {written['rows']} puzzles, {written['bytes']} bytes gzip "
        f"({written['uncompressed_bytes']} uncompressed), sha256 {written['sha256']}"
    )
    print(f"wrote {manifest.relative_to(ROOT)}: source sha256 {source_sha}")
    problems = validate_manifest_and_subset(deep=True)
    if problems:
        print("puzzle validation FAILED:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    print("puzzle validation OK")
    return 0


def _licence_problem(licence_file: str) -> list[str]:
    path = ROOT / licence_file
    if not path.is_file():
        return [f"missing licence text: {licence_file}"]
    text = path.read_text(encoding="utf-8", errors="replace")
    if "CC0 1.0 Universal" not in text:
        return [f"{licence_file}: missing CC0 1.0 Universal text"]
    return []


def validate_manifest_and_subset(deep: bool = True) -> list[str]:
    problems: list[str] = []
    if not MANIFEST_PATH.is_file():
        return [f"missing {MANIFEST_PATH.relative_to(ROOT)}"]
    try:
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"manifest unreadable: {exc}"]
    if manifest.get("schema") != "tempo.data.v1":
        problems.append(f"unexpected manifest schema {manifest.get('schema')!r}")
    datasets = manifest.get("datasets")
    if not isinstance(datasets, dict):
        return problems + ["manifest has no datasets object"]
    section = datasets.get("puzzles")
    if not isinstance(section, dict):
        return problems + ["manifest missing datasets.puzzles"]
    if section.get("licence") != SOURCE_LICENCE:
        problems.append(f"puzzle licence {section.get('licence')!r} != {SOURCE_LICENCE}")
    attribution = str(section.get("attribution", ""))
    if "Lichess" not in attribution or "CC0" not in attribution:
        problems.append("puzzle attribution must name Lichess and CC0")
    problems.extend(_licence_problem(str(section.get("licence_file", ""))))
    source = section.get("source", {})
    if source.get("url") != SOURCE_URL:
        problems.append(f"unexpected puzzle source url {source.get('url')!r}")
    if not re.match(r"^[0-9a-f]{64}$", str(source.get("sha256", ""))):
        problems.append("puzzle source sha256 is missing/invalid")
    if not str(source.get("retrieved", "")):
        problems.append("puzzle retrieved date is missing")
    file_meta = section.get("file", {})
    subset = ROOT / str(file_meta.get("path", ""))
    if file_meta.get("path") != str(SUBSET_PATH.relative_to(ROOT)):
        problems.append(f"unexpected puzzle subset path {file_meta.get('path')!r}")
    if not subset.is_file():
        return problems + [f"missing puzzle subset {subset}"]
    raw = subset.read_bytes()
    if len(raw) != file_meta.get("bytes"):
        problems.append(f"subset byte size mismatch ({len(raw)} != {file_meta.get('bytes')})")
    if sha256_bytes(raw) != file_meta.get("sha256"):
        problems.append("subset sha256 mismatch")
    if len(raw) > MAX_GZIP_BYTES:
        problems.append(f"subset gzip {len(raw)} bytes exceeds {MAX_GZIP_BYTES}")
    count = section.get("count")
    if not isinstance(count, int) or not (MIN_COUNT <= count <= MAX_COUNT):
        problems.append(f"manifest count {count!r} not in {MIN_COUNT}-{MAX_COUNT}")
    selection = section.get("selection", {})
    declared_bands = selection.get("rating_bands", [])
    if not declared_bands:
        problems.append("manifest selection has no rating_bands")
        declared_bands = [[RATING_MIN, RATING_MAX]]
    band_targets_meta = selection.get("band_targets", {})
    try:
        with gzip.open(subset, "rt", encoding="utf-8", newline="") as handle:
            reader = csv.reader(handle)
            header = next(reader, None)
            if header != HEADER:
                problems.append(f"subset header mismatch: {header!r}")
            rows = list(reader)
    except (OSError, EOFError, csv.Error, UnicodeDecodeError) as exc:
        return problems + [f"cannot read gzip subset: {exc}"]
    if len(rows) != count:
        problems.append(f"subset row count {len(rows)} != manifest count {count}")
    uncompressed = raw and gzip.decompress(raw)
    if len(uncompressed) != file_meta.get("uncompressed_bytes"):
        problems.append("subset uncompressed size mismatch")
    if sha256_bytes(uncompressed) != file_meta.get("uncompressed_sha256"):
        problems.append("subset uncompressed sha256 mismatch")
    seen_ids: set[str] = set()
    seen_pairs: set[tuple[str, str]] = set()
    seen_bands: dict[tuple[int, int], int] = {tuple(b): 0 for b in declared_bands}  # type: ignore[misc]
    for index, row in enumerate(rows, start=2):
        try:
            record = parse_row(row)
        except ValueError as exc:
            problems.append(f"row {index}: {exc}")
            continue
        pid = str(record["id"])
        if pid in seen_ids:
            problems.append(f"duplicate PuzzleId {pid}")
        seen_ids.add(pid)
        pair = (str(record["fen"]), str(record["moves"]))
        if pair in seen_pairs:
            problems.append(f"duplicate (FEN, Moves) for {pid}")
        seen_pairs.add(pair)
        if not eligible(record):
            problems.append(f"{pid}: violates selection quality gate")
        band = band_index(int(record["rating"]))
        if band is None:
            problems.append(f"{pid}: rating outside selection bands")
        else:
            key = (RATING_BANDS[band][0], RATING_BANDS[band][1])
            if key in seen_bands:
                seen_bands[key] += 1
        if deep:
            try:
                validate_semantics(record)
            except ValueError as exc:
                problems.append(str(exc))
    for (low, high), actual in seen_bands.items():
        key = f"{low}-{high}"
        expected = band_targets_meta.get(key)
        if expected != actual:
            problems.append(f"band {key}: {actual} rows, manifest expects {expected}")
    if sum(seen_bands.values()) != count:
        problems.append(f"band total {sum(seen_bands.values())} != count {count}")
    for other in ("openings",):
        other_section = datasets.get(other)
        if not isinstance(other_section, dict):
            problems.append(f"manifest missing datasets.{other}")
            continue
        if other_section.get("licence") != "CC0-1.0":
            problems.append(f"{other} licence {other_section.get('licence')!r} != CC0-1.0")
        if "CC0" not in str(other_section.get("attribution", "")):
            problems.append(f"{other} attribution must name CC0")
        for name, meta in (other_section.get("files") or {}).items():
            target = ROOT / "data" / other / name
            if not target.is_file():
                problems.append(f"manifest {other} file missing: {name}")
            elif sha256_file(target) != meta.get("sha256") or target.stat().st_size != meta.get("bytes"):
                problems.append(f"manifest {other} file checksum mismatch: {name}")
    return problems


def cmd_validate() -> int:
    problems = validate_manifest_and_subset(deep=True)
    if problems:
        print("puzzle validation FAILED:", file=sys.stderr)
        for problem in problems[:40]:
            print(f"  - {problem}", file=sys.stderr)
        return 1
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    section = manifest["datasets"]["puzzles"]
    print(
        f"puzzle validation OK: {section['count']} unique legal puzzles "
        f"({section['file']['bytes']} bytes gzip <= {MAX_GZIP_BYTES}), "
        f"subset sha256 {section['file']['sha256']}, "
        f"source CC0-1.0 sha256 {section['source']['sha256']}, "
        f"manifest sha256 {sha256_file(MANIFEST_PATH)}"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--download", action="store_true", help="download the full puzzle DB to staging")
    parser.add_argument("--build", action="store_true", help="validate staging and emit subset + manifest")
    parser.add_argument("--validate", action="store_true", help="offline validation of committed subset + manifest")
    parser.add_argument("--staging-dir", type=Path, default=PUZZLE_STAGING_DEFAULT)
    parser.add_argument("--count", type=int, default=DEFAULT_COUNT)
    parser.add_argument("--source-url", default=SOURCE_URL)
    parser.add_argument("--force-download", action="store_true")
    args = parser.parse_args(argv)
    if args.validate:
        return cmd_validate()
    if args.download:
        download_source(args.staging_dir.expanduser(), args.source_url)
        if not args.build:
            return 0
    # Default and --build share the build path; --download without --build stops above.
    return cmd_build(args.staging_dir.expanduser(), args.count, args.source_url, args.force_download)


if __name__ == "__main__":
    raise SystemExit(main())
