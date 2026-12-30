"""Wave 3 export routes: multi-game PGN/JSON and progress JSON/CSV/PDF."""

from __future__ import annotations

from datetime import date

from server.export import ExportError, export_games, render_progress_pdf
from server.http.router import Request, Response, Router
from server.http.errors import ApiError
from server.progress import ProgressError, compute_summary


def _state(req: Request):
    return req.state


def _query_int(req: Request, name: str, default: int, low: int, high: int) -> int:
    raw = req.query_one(name)
    if raw is None or raw == "":
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ApiError(400, "invalid_request", f"{name} must be an integer") from exc
    if value < low or value > high:
        raise ApiError(400, "invalid_request", f"{name} must be in {low}..{high}")
    return value


def progress_summary(state, req: Request) -> dict:
    tz = _query_int(req, "tz_offset_minutes", 0, -840, 840)
    weekly = req.query_one("weekly_goal_days")
    weekly_days = _query_int(req, "weekly_goal_days", 0, 0, 7) if weekly is not None else None
    if weekly_days == 0:
        weekly_days = None
    return compute_summary(
        state.store,
        tz_offset_minutes=tz,
        weekly_goal_days=weekly_days,
        puzzles_available=state.puzzles.has_files(),
    )


def _response_bytes(body: bytes, content_type: str, filename: str, headers: dict | None = None) -> Response:
    out = {"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"}
    out.update(headers or {})
    return Response(status=200, body=body, content_type=content_type, headers=out)


def _route_export_games(req: Request) -> Response:
    state = _state(req)
    fmt = (req.query_one("format") or "pgn").lower()
    source = req.query_one("source") or None
    result = req.query_one("result") or None
    limit = _query_int(req, "limit", 100, 1, 500)
    offset = _query_int(req, "offset", 0, 0, 1_000_000_000)
    try:
        content_type, text, filename = export_games(
            state.store, fmt=fmt, source=source, result=result, limit=limit, offset=offset
        )
    except ExportError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return _response_bytes(text.encode("utf-8"), content_type, filename)


def _route_export_games_pgn(req: Request) -> Response:
    req.query["format"] = ["pgn"]
    return _route_export_games(req)


def _route_export_games_json(req: Request) -> Response:
    req.query["format"] = ["json"]
    return _route_export_games(req)


def _route_export_progress(req: Request) -> Response:
    state = _state(req)
    fmt = (req.query_one("format") or "json").lower()
    if fmt not in ("json", "csv", "pdf"):
        raise ApiError(400, "invalid_request", "format must be json, csv or pdf")
    from server.progress import export_summary

    try:
        summary = progress_summary(state, req)
        if fmt == "pdf":
            pdf, generator, _spec = render_progress_pdf(summary)
            stamp = date.today().isoformat()
            return _response_bytes(
                pdf,
                "application/pdf",
                f"tempo-progress-{stamp}.pdf",
                headers={"X-Report-Generator": generator},
            )
        content_type, text = export_summary(
            summary, fmt, store=state.store, tz_offset_minutes=summary["timezone_offset_minutes"]
        )
    except ProgressError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    stamp = date.today().isoformat()
    return _response_bytes(
        text.encode("utf-8"),
        content_type,
        f"tempo-progress-{stamp}.{fmt}",
    )


def _route_export_progress_pdf(req: Request) -> Response:
    req.query["format"] = ["pdf"]
    return _route_export_progress(req)


def register_export_routes(router: Router) -> None:
    router.add("GET", r"^/api/export/games$", _route_export_games)
    router.add("GET", r"^/api/export/games\.pgn$", _route_export_games_pgn)
    router.add("GET", r"^/api/export/games\.json$", _route_export_games_json)
    router.add("GET", r"^/api/export/progress$", _route_export_progress)
    router.add("GET", r"^/api/export/progress\.pdf$", _route_export_progress_pdf)
    router.add("GET", r"^/api/progress/report\.pdf$", _route_export_progress_pdf)
