"""Offline export helpers: multi-game PGN/JSON and progress JSON/CSV/PDF.

The PDF renderer is offline and stdlib-only. When the creators ``report_pdf``
CLI recipe is configured (``CHESS_REPORT_PDF_PATH`` or the default checkout
path) and its WordCraft/PDFCraft tools are installed, it is preferred; otherwise
a small built-in PDF writer produces a valid, deterministic text report.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
from datetime import date, datetime, timezone
from pathlib import Path

from server import __version__
from server.annotations import export_game_pgn

GAMES_EXPORT_SCHEMA = "tempo.games.v1"
PROGRESS_PDF_NAME = "tempo-progress-report"
DEFAULT_REPORT_PDF_RECIPE = Path("/home/dave/projects/creators/recipes/report_pdf/generate.py")

MAX_EXPORT_GAMES = 500
DEFAULT_EXPORT_GAMES = 100


class ExportError(ValueError):
    """Raised for invalid export requests."""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _fmt_value(value) -> str:
    if value is None:
        return "—"
    if isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, float):
        return f"{value:.2f}".rstrip("0").rstrip(".")
    return str(value)


def export_games(store, *, fmt: str = "pgn", source: str | None = None, result: str | None = None,
                 limit: int = DEFAULT_EXPORT_GAMES, offset: int = 0) -> tuple[str, str, str]:
    """Return (content_type, text, filename) for a multi-game PGN/JSON export."""
    fmt = (fmt or "pgn").lower()
    if fmt not in ("pgn", "json"):
        raise ExportError("format must be pgn or json")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > MAX_EXPORT_GAMES:
        raise ExportError(f"limit must be an integer in 1..{MAX_EXPORT_GAMES}")
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ExportError("offset must be a non-negative integer")
    page_size = 200
    first = store.list_games(limit=min(limit, page_size), offset=offset, source=source, result=result)
    items = list(first["games"])
    next_offset = offset + len(items)
    while len(items) < limit and next_offset < first["total"]:
        page = store.list_games(
            limit=min(limit - len(items), page_size),
            offset=next_offset,
            source=source,
            result=result,
        )
        if not page["games"]:
            break
        items.extend(page["games"])
        next_offset += len(page["games"])
    listing = {"total": first["total"], "games": items}
    games = []
    for item in listing["games"]:
        pgn = export_game_pgn(store, item["id"])
        if fmt == "json":
            detail = store.get_game(item["id"]) or item
            games.append(
                {
                    "id": item["id"],
                    "sha256": item.get("sha256"),
                    "source": item.get("source"),
                    "source_url": item.get("source_url"),
                    "white": item.get("white"),
                    "black": item.get("black"),
                    "result": item.get("result"),
                    "played_at": item.get("played_at"),
                    "time_control": item.get("time_control"),
                    "opening": {
                        "eco": item.get("opening_eco"),
                        "name": item.get("opening_name"),
                    },
                    "analyzed": bool(item.get("analyzed")),
                    "created_at": item.get("created_at"),
                    "final_fen": item.get("final_fen"),
                    "headers": detail.get("headers") or {},
                    "moves": [
                        {
                            "ply": move.get("ply"),
                            "uci": move.get("uci"),
                            "san": move.get("san"),
                            "fen_before": move.get("fen_before"),
                            "fen_after": move.get("fen_after"),
                            "classification": move.get("classification"),
                            "cp_loss": move.get("cp_loss"),
                        }
                        for move in (detail.get("moves") or [])
                    ],
                    "annotations": store.get_annotations(item["id"]),
                    "pgn": pgn,
                }
            )
        else:
            games.append(pgn.rstrip() + "\n")
    stamp = date.today().isoformat()
    if fmt == "json":
        payload = {
            "schema": GAMES_EXPORT_SCHEMA,
            "app_version": __version__,
            "exported_at": _utc_now(),
            "total": listing["total"],
            "limit": limit,
            "offset": offset,
            "count": len(games),
            "games": games,
        }
        return (
            "application/json; charset=utf-8",
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
            f"tempo-games-{stamp}.json",
        )
    text = "\n".join(games)
    return (
        "application/x-chess-pgn; charset=utf-8",
        text,
        f"tempo-games-{stamp}.pgn",
    )


# ------------------------------------------------------------------ PDF report
def build_progress_report_spec(summary: dict) -> dict:
    """Map a progress summary to a creators report_pdf-compatible spec."""
    streak = summary.get("streak") or {}
    weekly = summary.get("weekly_goal") or {}
    puzzle = summary.get("stats", {}).get("puzzles", {})
    games = summary.get("stats", {}).get("games", {})
    analysis = summary.get("stats", {}).get("analysis", {})
    openings = summary.get("stats", {}).get("openings", {})
    heatmap = summary.get("heatmap") or {}
    generated = str(summary.get("generated_at") or _utc_now())
    generated_date = generated[:10]
    date_text = date.fromisoformat(generated_date).strftime("%d %B %Y") if len(generated_date) == 10 else generated_date

    by_result = ", ".join(f"{k}: {v}" for k, v in sorted((games.get("by_result") or {}).items())) or "none"
    by_source = ", ".join(f"{k}: {v}" for k, v in sorted((games.get("by_source") or {}).items())) or "none"
    plan_rows = [
        [
            str(item.get("title") or item.get("id") or ""),
            _fmt_value(item.get("due")),
            _fmt_value(item.get("count")),
        ]
        for item in summary.get("plan") or []
    ]
    recent_rows = [
        [
            _fmt_value(game.get("played_at") or game.get("created_at")),
            f"{_fmt_value(game.get('white'))} vs {_fmt_value(game.get('black'))}",
            _fmt_value(game.get("result")),
            _fmt_value(game.get("accuracy")),
            _fmt_value(game.get("source")),
        ]
        for game in summary.get("recent_games") or []
    ]
    sections = [
        {
            "heading": "Overview",
            "level": 1,
            "body": [
                f"Tempo {__version__} progress report generated {generated}.",
                (
                    "Study streak: "
                    f"{_fmt_value(streak.get('current_days'))} current day(s), "
                    f"{_fmt_value(streak.get('longest_days'))} longest day(s). "
                    f"Weekly goal: {_fmt_value(weekly.get('completed_days'))} of "
                    f"{_fmt_value(weekly.get('target_days'))} day(s)."
                ),
            ],
            "bullets": [
                f"Activity heatmap: {_fmt_value(heatmap.get('active_days'))} active day(s), "
                f"{_fmt_value(heatmap.get('total_activity'))} total events over {_fmt_value(heatmap.get('weeks'))} weeks.",
                f"Games: {_fmt_value(games.get('total'))} stored, {_fmt_value(games.get('analyzed'))} analyzed.",
                f"Puzzle attempts: {_fmt_value(puzzle.get('attempts'))}, solved {_fmt_value(puzzle.get('solved'))}, "
                f"accuracy {_fmt_value(puzzle.get('accuracy'))}, rating {_fmt_value(puzzle.get('rating'))}.",
                f"Openings: {_fmt_value(openings.get('cards'))} cards, {_fmt_value(openings.get('due'))} due, "
                f"retention {_fmt_value(openings.get('retention'))}.",
            ],
        },
        {
            "heading": "Training plan",
            "level": 1,
            "body": ["Items ordered by the local training plan at report time."],
            "tables": [
                {
                    "caption": "Today's plan",
                    "columns": ["Item", "Due", "Count"],
                    "rows": plan_rows or [["No plan items", "—", "—"]],
                }
            ],
        },
        {
            "heading": "Games",
            "level": 1,
            "body": [
                f"Results by outcome: {by_result}.",
                f"Games by source: {by_source}.",
                f"Analysis reports recorded: {_fmt_value(analysis.get('reports'))}; "
                f"average accuracy: {_fmt_value(analysis.get('average_accuracy'))}.",
            ],
            "tables": [
                {
                    "caption": "Recent games",
                    "columns": ["Date", "Players", "Result", "Accuracy", "Source"],
                    "rows": recent_rows or [["—", "No recent games", "—", "—", "—"]],
                }
            ],
        },
        {
            "heading": "Offline notes",
            "level": 1,
            "body": [
                "This report was rendered locally from the SQLite database with no network access.",
                "Opening names and puzzles come from bundled CC0 data; engine analysis runs in a separate Stockfish process.",
            ],
        },
    ]
    return {
        "name": PROGRESS_PDF_NAME,
        "title": "Tempo Progress Report",
        "subtitle": f"Local chess training summary for {date_text}",
        "author": "Tempo",
        "date": date_text,
        "subject": "Local chess training progress summary",
        "keywords": ["chess", "tempo", "progress", "offline"],
        "footer": "Tempo — local chess trainer",
        "sections": sections,
    }


def _spec_lines(spec: dict) -> list[tuple[str, int]]:
    lines: list[tuple[str, int]] = []
    lines.append((str(spec.get("title") or "Tempo Progress Report"), 18))
    for key in ("subtitle", "author", "date"):
        value = spec.get(key)
        if value:
            lines.append((str(value), 11))
    lines.append(("", 6))

    def add_wrapped(text: str, size: int = 10, prefix: str = "") -> None:
        width = max(30, int(92 - len(prefix) - size * 1.4))
        for chunk in textwrap.wrap(str(text), width=width, break_long_words=True, break_on_hyphens=False) or [""]:
            lines.append((prefix + chunk, size))
            prefix = " " * len(prefix)

    for section in spec.get("sections") or []:
        lines.append(("", 6))
        add_wrapped(section.get("heading") or "", 13)
        body = section.get("body")
        if isinstance(body, str):
            body = [body]
        for paragraph in body or []:
            add_wrapped(paragraph, 10)
        for bullet in section.get("bullets") or []:
            add_wrapped(str(bullet), 10, prefix="- ")
        for table in section.get("tables") or []:
            caption = table.get("caption")
            if caption:
                add_wrapped(str(caption), 10)
            columns = table.get("columns") or []
            if columns:
                add_wrapped(" | ".join(str(c) for c in columns), 9)
            for row in table.get("rows") or []:
                add_wrapped(" | ".join(str(c) for c in row), 9)
    return lines


def _pdf_escape(text: str) -> str:
    safe = text.encode("latin-1", errors="replace").decode("latin-1")
    return safe.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def build_simple_pdf(spec: dict) -> bytes:
    """Write a small valid PDF 1.4 document from a report spec (stdlib only)."""
    lines = _spec_lines(spec)
    page_width, page_height = 612, 792
    margin_x, top, bottom = 54, 738, 54
    pages: list[list[tuple[str, int]]] = []
    current: list[tuple[str, int]] = []
    y = top
    for text, size in lines:
        height = size + 5
        if y - height < bottom and current:
            pages.append(current)
            current = []
            y = top
        current.append((text, size))
        y -= height
    if current or not pages:
        pages.append(current)

    page_count = len(pages)
    objects: list[bytes] = []
    # 1 Catalog, 2 Pages, 3 Font, then Page/Content pairs starting at 4.
    kids = " ".join(f"{4 + i * 2} 0 R" for i in range(page_count))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {page_count} >>".encode("ascii"))
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    for index, page_lines in enumerate(pages):
        page_id = 4 + index * 2
        content_id = page_id + 1
        stream_parts: list[str] = []
        y = top
        for text, size in page_lines:
            height = size + 5
            if text:
                stream_parts.append(
                    f"BT /F1 {size} Tf {margin_x} {y} Td ({_pdf_escape(text)}) Tj ET"
                )
            y -= height
        footer = f"Tempo - Page {index + 1} of {page_count}"
        stream_parts.append(
            f"BT /F1 8 Tf {margin_x} 32 Td ({_pdf_escape(footer)}) Tj ET"
        )
        stream = ("\n".join(stream_parts) + "\n").encode("latin-1")
        objects.append(
            (
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {page_width} {page_height}] "
                f"/Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
            ).encode("ascii")
        )
        objects.append(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"endstream"
        )

    info = {
        "Title": str(spec.get("title") or "Tempo Progress Report"),
        "Author": str(spec.get("author") or "Tempo"),
        "Subject": str(spec.get("subject") or "Progress report"),
        "Creator": f"Tempo {__version__}",
    }
    info_entries = " ".join(
        f"/{key} ({_pdf_escape(value)})" for key, value in info.items()
    )
    objects.append(f"<< {info_entries} >>".encode("latin-1"))
    info_id = len(objects)

    buffer = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for obj_id, body in enumerate(objects, start=1):
        offsets.append(len(buffer))
        buffer.extend(f"{obj_id} 0 obj\n".encode("ascii"))
        buffer.extend(body)
        buffer.extend(b"\nendobj\n")
    xref_offset = len(buffer)
    buffer.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    buffer.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        buffer.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    buffer.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R /Info {info_id} 0 R >>\n"
            f"startxref\n{xref_offset}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(buffer)


def _render_with_creators_recipe(spec: dict) -> bytes | None:
    recipe_env = os.environ.get("CHESS_REPORT_PDF_PATH")
    candidates = [Path(recipe_env).expanduser()] if recipe_env else [DEFAULT_REPORT_PDF_RECIPE]
    for recipe in candidates:
        if not recipe.is_file():
            continue
        if not (shutil.which("wordcraft-cli") and shutil.which("pdfcraft-cli")):
            continue
        with tempfile.TemporaryDirectory(prefix="tempo-report-") as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir(parents=True, exist_ok=True)
            spec_path = Path(tmp) / "spec.json"
            spec_path.write_text(json.dumps(spec, ensure_ascii=False, indent=2), encoding="utf-8")
            try:
                proc = subprocess.run(
                    [sys.executable, str(recipe), "--spec", str(spec_path), "--out", str(out_dir)],
                    capture_output=True,
                    text=True,
                    timeout=30,
                    check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                continue
            if proc.returncode != 0:
                continue
            pdf_path = out_dir / f"{spec.get('name') or PROGRESS_PDF_NAME}.pdf"
            if pdf_path.is_file() and pdf_path.read_bytes().startswith(b"%PDF-"):
                return pdf_path.read_bytes()
    return None


def render_progress_pdf(summary: dict, *, prefer_external: bool = True) -> tuple[bytes, str, dict]:
    """Render the progress report; returns (pdf_bytes, generator, spec)."""
    spec = build_progress_report_spec(summary)
    if prefer_external:
        pdf = _render_with_creators_recipe(spec)
        if pdf is not None:
            return pdf, "report_pdf", spec
    return build_simple_pdf(spec), "builtin", spec
