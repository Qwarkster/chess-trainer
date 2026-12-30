"""Wave 2 HTTP API routes: analysis, annotations, puzzles, repertoire/SRS,
progress, proxies, imports, toolbox, settings and profile."""

from __future__ import annotations

import json
import os
import urllib.parse
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from server import __version__
from server import annotations as annotations_service
from server import repertoire as repertoire_service
from server.analysis import AnalysisError, classify_move_list
from server.chess import Board, START_FEN, PgnParseError, parse_pgn, serialize_pgn, split_pgn_games
from server.chess.pgn_tree import export_annotated_pgn, parse_annotations
from server.chess.types import IllegalMove, InvalidFen
from server.http import JSON_BODY_LIMIT, UPLOAD_BODY_LIMIT, ApiError, Request, Response, Router
from server.openings import OpeningError, epd_key
from server.progress import ProgressError, compute_summary, export_summary
from server.proxy import (
    NOT_AFFILIATED,
    ProxyBlocked,
    ProxyError,
    ProxyInvalidResponse,
    ProxyRateLimited,
    ProxyUnauthorized,
    ProxyUnavailable,
)
from server.puzzles import (
    DEFAULT_BAND,
    DEFAULT_PUZZLE_RATING,
    PuzzleEngine,
    PuzzleError,
    PuzzleNotFound,
    puzzle_detail,
    record_attempt,
    replay_solution,
)
from server.repertoire import RepertoireError, drill_stats, iso_utc, review_card, schedule_review
from server.store import latest_version
from server.store.errors import StoreError


# ----------------------------------------------------------------- helpers
def _state(req: Request):
    return req.state


def _object_body(req: Request, max_bytes: int = JSON_BODY_LIMIT) -> dict:
    body = req.json(max_bytes=max_bytes)
    if not isinstance(body, dict):
        raise ApiError(400, "invalid_request", "request body must be a JSON object")
    return body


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


def _path_int(value: str, name: str = "id") -> int:
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "invalid_request", f"{name} must be an integer") from exc


def _require_game(state, game_id: str) -> dict:
    game = state.store.get_game(game_id)
    if game is None:
        raise ApiError(404, "game_not_found", f"game not found: {game_id}")
    return game


def _now_iso() -> str:
    return iso_utc(datetime.now(timezone.utc))


def _puzzle_streak(store, today: date) -> int:
    dates = set()
    for attempt in store.list_puzzle_attempts(limit=1000):
        stamp = attempt.get("created_at")
        try:
            day = datetime.fromisoformat(stamp.replace("Z", "+00:00")).date()
        except (AttributeError, ValueError):
            continue
        dates.add(day)
    cursor = today if today in dates else (today - timedelta(days=1) if (today - timedelta(days=1)) in dates else None)
    streak = 0
    while cursor is not None and cursor in dates:
        streak += 1
        cursor -= timedelta(days=1)
    return streak


# --------------------------------------------------------------- analysis
def _route_analysis_classify(req: Request) -> Response:
    body = _object_body(req)
    if "moves" in body:
        moves = body.get("moves")
    elif "move" in body:
        moves = [body.get("move")]
    else:
        raise ApiError(400, "invalid_request", "moves or move is required")
    if not isinstance(moves, list) or not moves:
        raise ApiError(400, "invalid_request", "moves must be a non-empty list")
    try:
        report = classify_move_list(moves, initial_eval=body.get("initial_eval"))
    except AnalysisError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json(report)


def _extract_eval_fields(item: dict) -> tuple[bool, int | None, int | None]:
    has = "eval_cp" in item or "eval_mate" in item
    eval_cp = item.get("eval_cp") if isinstance(item.get("eval_cp"), int) and not isinstance(item.get("eval_cp"), bool) else None
    eval_mate = item.get("eval_mate") if isinstance(item.get("eval_mate"), int) and not isinstance(item.get("eval_mate"), bool) else None
    return has, eval_cp, eval_mate


def _route_analysis_moves(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    game_id = body.get("game_id")
    if not isinstance(game_id, str) or not game_id:
        raise ApiError(400, "invalid_request", "game_id is required")
    game = _require_game(state, game_id)
    if not game["moves"]:
        raise ApiError(400, "invalid_request", "game has no moves to analyse")
    explicit = body.get("moves")
    if explicit is not None:
        if not isinstance(explicit, list) or not explicit:
            raise ApiError(400, "invalid_request", "moves must be a non-empty list")
        by_ply = {m["ply"]: m for m in game["moves"]}
        for item in explicit:
            if not isinstance(item, dict):
                raise ApiError(400, "invalid_request", "each move must be an object")
            ply = item.get("ply")
            if isinstance(ply, bool) or not isinstance(ply, int):
                raise ApiError(400, "invalid_request", "each move needs an integer ply")
            main = by_ply.get(ply)
            if main is None:
                raise ApiError(400, "invalid_request", f"ply {ply} is not in the game mainline")
            uci = item.get("uci")
            if not isinstance(uci, str) or uci.lower() != main["uci"].lower():
                raise ApiError(400, "invalid_request", f"ply {ply} uci does not match the stored game")
        classify_input = explicit
        initial_eval = body.get("initial_eval")
    else:
        evaluations = body.get("evaluations")
        eval_by_ply: dict[int, dict] = {}
        if evaluations is not None:
            if not isinstance(evaluations, list):
                raise ApiError(400, "invalid_request", "evaluations must be a list")
            for item in evaluations:
                if not isinstance(item, dict) or isinstance(item.get("ply"), bool) or not isinstance(item.get("ply"), int):
                    raise ApiError(400, "invalid_request", "each evaluation needs an integer ply")
                eval_by_ply[item["ply"]] = item
        classify_input = []
        for move in game["moves"]:
            item = {
                "ply": move["ply"],
                "uci": move["uci"],
                "fen_before": move["fen_before"],
                "bestmove_uci": move.get("bestmove_uci"),
                "eval_cp": move.get("eval_cp"),
                "eval_mate": move.get("eval_mate"),
            }
            extra = eval_by_ply.get(move["ply"])
            if extra:
                if "bestmove_uci" in extra:
                    item["bestmove_uci"] = extra["bestmove_uci"]
                if "eval_cp" in extra:
                    item["eval_cp"] = extra["eval_cp"]
                if "eval_mate" in extra:
                    item["eval_mate"] = extra["eval_mate"]
                if "is_book" in extra:
                    item["is_book"] = bool(extra["is_book"])
            classify_input.append(item)
        initial_eval = body.get("initial_eval")

    job_id = state.store.create_analysis_job(
        game_id,
        {"max_depth": body.get("max_depth"), "multipv": body.get("multipv"), "moves": len(classify_input)},
    )
    state.store.update_analysis_job(job_id, "running", progress={"moves_total": len(classify_input)})
    try:
        report = classify_move_list(classify_input, initial_eval=initial_eval)
    except AnalysisError as exc:
        state.store.update_analysis_job(job_id, "failed", progress={"error": str(exc)}, finished=True)
        raise ApiError(400, "invalid_request", str(exc)) from exc

    if explicit is not None:
        source_by_ply = {item["ply"]: item for item in explicit}
    else:
        source_by_ply = {}
    for result in report["moves"]:
        ply = result["ply"]
        if ply not in {m["ply"] for m in game["moves"]}:
            continue
        source = source_by_ply.get(ply)
        has_eval = False
        eval_cp = None
        eval_mate = None
        if source is not None:
            has_eval, eval_cp, eval_mate = _extract_eval_fields(source)
            if not has_eval and "eval_after" in source:
                after = source.get("eval_after")
                if isinstance(after, int) and not isinstance(after, bool):
                    has_eval, eval_cp = True, after
                elif isinstance(after, dict):
                    has_eval = True
                    eval_cp = after.get("cp")
                    eval_mate = after.get("mate")
        state.store.update_move_analysis(
            game_id,
            ply,
            classification=result.get("classification"),
            cp_loss=result.get("cp_loss"),
            bestmove_uci=result.get("best_uci"),
            eval_cp=eval_cp,
            eval_mate=eval_mate,
            set_eval=has_eval,
        )
    state.store.mark_game_analyzed(game_id, True)
    overall = report["accuracy"]["overall"]
    state.store.add_progress_event(
        "game_analysis",
        {
            "game_id": game_id,
            "accuracy": overall,
            "accuracy_summary": report["accuracy"],
            "counts": report["counts"],
            "job_id": job_id,
        },
    )
    state.store.update_analysis_job(
        job_id,
        "completed",
        progress={"moves_classified": report["moves_classified"], "accuracy": report["accuracy"]},
        finished=True,
    )
    return Response.json(
        {
            "job_id": job_id,
            "status": "completed",
            "game_id": game_id,
            "report": report,
        }
    )


def _route_analysis_jobs(req: Request) -> Response:
    state = _state(req)
    return Response.json({"jobs": state.store.list_analysis_jobs(limit=_query_int(req, "limit", 50, 1, 200))})


def _route_analysis_job_detail(req: Request) -> Response:
    state = _state(req)
    job = state.store.get_analysis_job(req.params.get("job_id", ""))
    if job is None:
        raise ApiError(404, "analysis_job_not_found", "analysis job not found")
    return Response.json(job)


# ------------------------------------------------- annotations/variations
def _route_annotations_list(req: Request) -> Response:
    state = _state(req)
    game_id = req.params.get("game_id", "")
    _require_game(state, game_id)
    return Response.json({"game_id": game_id, "annotations": state.store.get_annotations(game_id)})


def _route_annotation_put(req: Request) -> Response:
    state = _state(req)
    game_id = req.params.get("game_id", "")
    _require_game(state, game_id)
    ply = _path_int(req.params.get("ply", ""), "ply")
    body = _object_body(req)
    existing = state.store.get_annotation(game_id, ply) or {
        "comment": None, "nags": [], "variations": []
    }
    comment = body.get("comment", existing["comment"]) if "comment" in body else existing["comment"]
    nags = body["nags"] if "nags" in body else existing["nags"]
    variations = body["variations"] if "variations" in body else existing["variations"]
    try:
        if comment is None and not nags and not variations:
            state.store.delete_annotation(game_id, ply)
            return Response.json(
                {"game_id": game_id, "ply": ply, "comment": None, "nags": [], "variations": [], "deleted": True}
            )
        saved = annotations_service.set_annotation(
            state.store, game_id, ply, comment=comment, nags=nags, variations=variations
        )
    except annotations_service.AnnotationError as exc:
        raise ApiError(400, "invalid_annotation", str(exc)) from exc
    return Response.json(saved)


def _route_annotation_delete(req: Request) -> Response:
    state = _state(req)
    game_id = req.params.get("game_id", "")
    _require_game(state, game_id)
    ply = _path_int(req.params.get("ply", ""), "ply")
    deleted = state.store.delete_annotation(game_id, ply)
    if not deleted:
        raise ApiError(404, "annotation_not_found", "annotation not found")
    return Response.json({"deleted": True, "game_id": game_id, "ply": ply})


def _route_variations(req: Request) -> Response:
    state = _state(req)
    game_id = req.params.get("game_id", "")
    _require_game(state, game_id)
    body = _object_body(req)
    action = body.get("action")
    ply = body.get("ply")
    if isinstance(ply, bool) or not isinstance(ply, int):
        raise ApiError(400, "invalid_request", "ply must be an integer")
    try:
        if action == "add":
            variation = body.get("variation")
            if variation is None and "moves" in body:
                variation = {"moves": body["moves"]}
            if variation is None:
                raise ApiError(400, "invalid_request", "variation or moves is required")
            result = annotations_service.add_variation(
                state.store,
                game_id,
                ply,
                variation,
                index=body.get("index"),
                comment=body.get("comment"),
                nags=body.get("nags"),
            )
            return Response.json({"action": "add", "annotation": result})
        if action == "delete":
            index = body.get("index")
            if isinstance(index, bool) or not isinstance(index, int):
                raise ApiError(400, "invalid_request", "index must be an integer")
            result = annotations_service.delete_variation(state.store, game_id, ply, index)
            return Response.json({"action": "delete", "annotation": result})
        if action == "promote":
            index = body.get("index")
            if isinstance(index, bool) or not isinstance(index, int):
                raise ApiError(400, "invalid_request", "index must be an integer")
            result = annotations_service.promote_variation(state.store, game_id, ply, index)
            return Response.json({"action": "promote", **result})
    except annotations_service.AnnotationError as exc:
        raise ApiError(400, "invalid_annotation", str(exc)) from exc
    raise ApiError(400, "invalid_request", "action must be add, delete or promote")


def _route_annotation_suggest(req: Request) -> Response:
    """Small helper endpoint: comment/NAG/variation suggestion storage."""
    state = _state(req)
    game_id = req.params.get("game_id", "")
    _require_game(state, game_id)
    return Response.json({"game_id": game_id, "annotations": state.store.get_annotations(game_id)})


def _route_game_pgn(req: Request) -> Response:
    state = _state(req)
    game_id = req.params.get("game_id", "")
    _require_game(state, game_id)
    try:
        text = annotations_service.export_game_pgn(state.store, game_id)
    except PgnParseError as exc:
        raise ApiError(400, "invalid_pgn", str(exc)) from exc
    fmt = (req.query_one("format") or "pgn").lower()
    if fmt == "json":
        return Response.json({"game_id": game_id, "pgn": text})
    headers = {"Content-Disposition": f'inline; filename="game-{game_id}.pgn"'}
    return Response(
        status=200,
        body=text.encode("utf-8"),
        content_type="application/x-chess-pgn; charset=utf-8",
        headers=headers,
    )


def _route_game_delete(req: Request) -> Response:
    state = _state(req)
    game_id = req.params.get("game_id", "")
    if not state.store.delete_game(game_id):
        raise ApiError(404, "game_not_found", f"game not found: {game_id}")
    return Response.json({"deleted": True, "game_id": game_id})


# ---------------------------------------------------------------- puzzles
def _get_puzzle(state, puzzle_id: str) -> dict:
    puzzle = state.puzzles.get(puzzle_id)
    if puzzle is None:
        raise ApiError(404, "puzzle_not_found", f"puzzle not found: {puzzle_id}")
    return puzzle


def _replay_engine(puzzle: dict, moves_played) -> PuzzleEngine:
    engine = PuzzleEngine(puzzle)
    if moves_played is None:
        return engine
    if not isinstance(moves_played, list):
        raise ApiError(400, "invalid_request", "moves_played must be a list")
    if len(moves_played) > 128:
        raise ApiError(400, "invalid_request", "moves_played is too long")
    for item in moves_played:
        if not isinstance(item, str) or not item.strip():
            raise ApiError(400, "invalid_request", "moves_played entries must be UCI strings")
        if engine.finished:
            break
        try:
            outcome = engine.submit_move(item)
        except PuzzleError as exc:
            raise ApiError(400, "puzzle_error", str(exc)) from exc
        if not outcome["correct"]:
            raise ApiError(409, "puzzle_mismatch", "moves_played does not match the solution")
    return engine


def _route_puzzles_next(req: Request) -> Response:
    state = _state(req)
    source = (req.query_one("source") or "local").lower()
    if source != "local":
        raise ApiError(400, "invalid_request", "only source=local puzzles are available")
    profile = state.store.get_profile()
    rating_raw = req.query_one("rating")
    rating = None
    if rating_raw not in (None, ""):
        try:
            import math
            rating = float(rating_raw)
            if not math.isfinite(rating) or rating < 0 or rating > 4000:
                raise ValueError("out of range")
        except ValueError as exc:
            raise ApiError(400, "invalid_request", "rating must be a number in 0..4000") from exc
    band = _query_int(req, "rating_band", DEFAULT_BAND, 0, 2000)
    themes_raw = req.query_one("themes") or ""
    themes = [t.strip() for t in themes_raw.split(",") if t.strip()]
    exclude_raw = req.query_one("exclude") or ""
    exclude = [p.strip() for p in exclude_raw.split(",") if p.strip()]
    target_rating = rating if rating is not None else (profile.get("puzzle_rating") or DEFAULT_PUZZLE_RATING)
    try:
        puzzle = state.puzzles.next_puzzle(
            rating=target_rating, rating_band=band, themes=themes or None, exclude=exclude or None
        )
    except PuzzleNotFound as exc:
        raise ApiError(404, "puzzle_not_found", str(exc)) from exc
    detail = puzzle_detail(puzzle)
    detail["user_rating"] = profile.get("puzzle_rating") or DEFAULT_PUZZLE_RATING
    detail["stats"] = state.store.get_puzzle_stats(puzzle["id"])
    return Response.json(detail)


def _route_puzzle_detail(req: Request) -> Response:
    state = _state(req)
    puzzle = _get_puzzle(state, req.params.get("puzzle_id", ""))
    detail = puzzle_detail(puzzle)
    profile = state.store.get_profile()
    detail["user_rating"] = profile.get("puzzle_rating") or DEFAULT_PUZZLE_RATING
    detail["stats"] = state.store.get_puzzle_stats(puzzle["id"])
    return Response.json(detail)


def _route_puzzle_move(req: Request) -> Response:
    state = _state(req)
    puzzle = _get_puzzle(state, req.params.get("puzzle_id", ""))
    body = _object_body(req)
    uci = body.get("uci")
    if not isinstance(uci, str) or not uci.strip():
        raise ApiError(400, "invalid_request", "uci is required")
    engine = _replay_engine(puzzle, body.get("moves_played"))
    try:
        outcome = engine.submit_move(uci)
    except PuzzleError as exc:
        raise ApiError(400, "puzzle_error", str(exc)) from exc
    outcome["puzzle_id"] = puzzle["id"]
    outcome["hints_used"] = body.get("hints_used", 0) if isinstance(body.get("hints_used"), int) else 0
    return Response.json(outcome)


def _route_puzzle_hint(req: Request) -> Response:
    state = _state(req)
    puzzle = _get_puzzle(state, req.params.get("puzzle_id", ""))
    body = _object_body(req)
    level = body.get("level", 1)
    engine = _replay_engine(puzzle, body.get("moves_played"))
    try:
        hint = engine.hint(level)
    except PuzzleError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    hint["puzzle_id"] = puzzle["id"]
    hint["hints_used"] = engine.hints_used
    hint["position_fen"] = engine.position_fen()
    return Response.json(hint)


def _route_puzzle_attempt(req: Request) -> Response:
    state = _state(req)
    puzzle = _get_puzzle(state, req.params.get("puzzle_id", ""))
    body = _object_body(req)
    moves_raw = body.get("moves_played")
    if moves_raw is not None and not isinstance(moves_raw, list):
        raise ApiError(400, "invalid_request", "moves_played must be a list")
    moves_played = [str(m) for m in (moves_raw or [])]
    solved = body.get("solved")
    if solved is not None and not isinstance(solved, bool):
        raise ApiError(400, "invalid_request", "solved must be a boolean")
    if moves_played:
        replay = replay_solution(puzzle, moves_played)
        if not replay.get("valid"):
            raise ApiError(400, "invalid_request", replay.get("error", "invalid moves_played"))
        if solved is None:
            solved = bool(replay.get("solved"))
        elif bool(solved) != bool(replay.get("solved")):
            if solved:
                raise ApiError(400, "invalid_request", "solved claim does not match moves_played")
    if solved is None:
        solved = False
    hints_used = body.get("hints_used", 0)
    if isinstance(hints_used, bool) or not isinstance(hints_used, int) or hints_used < 0 or hints_used > 100:
        raise ApiError(400, "invalid_request", "hints_used must be an integer in 0..100")
    time_ms = body.get("time_ms")
    if time_ms is not None and (
        isinstance(time_ms, bool) or not isinstance(time_ms, int) or time_ms < 0 or time_ms > 86_400_000
    ):
        raise ApiError(400, "invalid_request", "time_ms must be a non-negative integer")
    try:
        result = record_attempt(
            state.store,
            puzzle,
            solved=solved,
            moves_played=moves_played,
            hints_used=hints_used,
            time_ms=time_ms,
        )
    except StoreError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    today = datetime.now(timezone.utc).date()
    result["streak"] = _puzzle_streak(state.store, today)
    result["user_rating_before"] = result.get("rating_before")
    result["user_rating_after"] = result.get("rating_after")
    return Response.json(result)


# ------------------------------------------------------------- repertoire
def _repertoire_moves_from_body(body: dict):
    for key in ("moves_uci", "moves_san", "moves"):
        if key in body and body[key] is not None:
            return body[key]
    return None


def _route_repertoire_list(req: Request) -> Response:
    state = _state(req)
    now = _now_iso()
    items = state.store.list_repertoire(due_before=now)
    return Response.json(
        {
            "repertoires": items,
            "total": len(items),
            "drill": drill_stats(state.store, now=now),
        }
    )


def _route_repertoire_create(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    color = body.get("color")
    if color not in ("white", "black"):
        raise ApiError(400, "invalid_request", "color must be white or black")
    moves = _repertoire_moves_from_body(body)
    if moves is None:
        raise ApiError(400, "invalid_request", "moves_uci, moves_san or moves is required")
    try:
        line = repertoire_service.validate_line(moves)
    except RepertoireError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    name = body.get("name")
    eco = body.get("eco")
    opening_match = None
    if not name or not eco:
        opening_match = state.openings.find_for_moves(line["moves_uci"])
        if opening_match:
            name = name or opening_match.get("name")
            eco = eco or opening_match.get("eco")
    if not isinstance(name, str) or not name.strip():
        raise ApiError(400, "invalid_request", "name is required (or moves must match a known opening)")
    try:
        created = state.store.create_repertoire(
            color=color,
            name=name.strip(),
            moves_uci=line["moves_uci"],
            cards=line["cards"],
            eco=eco,
            notes=body.get("notes"),
        )
    except StoreError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json(created)


def _route_repertoire_detail(req: Request) -> Response:
    state = _state(req)
    rep_id = _path_int(req.params.get("repertoire_id", ""), "repertoire_id")
    rep = state.store.get_repertoire(rep_id)
    if rep is None:
        raise ApiError(404, "repertoire_not_found", "repertoire not found")
    return Response.json(rep)


def _route_repertoire_update(req: Request) -> Response:
    state = _state(req)
    rep_id = _path_int(req.params.get("repertoire_id", ""), "repertoire_id")
    if state.store.get_repertoire(rep_id) is None:
        raise ApiError(404, "repertoire_not_found", "repertoire not found")
    body = _object_body(req)
    moves = _repertoire_moves_from_body(body) if any(k in body for k in ("moves_uci", "moves_san", "moves")) else None
    try:
        updated = repertoire_service.update_repertoire(
            state.store,
            rep_id,
            color=body.get("color"),
            name=body.get("name"),
            moves=moves,
            eco=body.get("eco"),
            notes=body.get("notes"),
        )
    except (RepertoireError, StoreError) as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    if updated is None:
        raise ApiError(404, "repertoire_not_found", "repertoire not found")
    return Response.json(updated)


def _route_repertoire_delete(req: Request) -> Response:
    state = _state(req)
    rep_id = _path_int(req.params.get("repertoire_id", ""), "repertoire_id")
    if not state.store.delete_repertoire(rep_id):
        raise ApiError(404, "repertoire_not_found", "repertoire not found")
    return Response.json({"deleted": True, "repertoire_id": rep_id})


def _route_repertoire_cards(req: Request) -> Response:
    state = _state(req)
    rep_id = _path_int(req.params.get("repertoire_id", ""), "repertoire_id")
    if state.store.get_repertoire(rep_id) is None:
        raise ApiError(404, "repertoire_not_found", "repertoire not found")
    due_only = (req.query_one("due") or "").lower() in ("1", "true", "yes")
    limit = _query_int(req, "limit", 200, 1, 1000)
    cards = state.store.list_repertoire_cards(
        rep_id, due_before=_now_iso() if due_only else None, limit=limit
    )
    return Response.json({"repertoire_id": rep_id, "cards": cards, "due_only": due_only})


def _route_repertoire_cards_due(req: Request) -> Response:
    state = _state(req)
    rep_raw = req.query_one("repertoire_id")
    rep_id = _path_int(rep_raw, "repertoire_id") if rep_raw else None
    if rep_id is not None and state.store.get_repertoire(rep_id) is None:
        raise ApiError(404, "repertoire_not_found", "repertoire not found")
    limit = _query_int(req, "limit", 50, 1, 500)
    cards = state.store.list_repertoire_cards(rep_id, due_before=_now_iso(), limit=limit)
    return Response.json({"cards": cards, "count": len(cards)})


def _route_repertoire_stats(req: Request) -> Response:
    state = _state(req)
    return Response.json(drill_stats(state.store, now=_now_iso()))


def _route_repertoire_review(req: Request) -> Response:
    state = _state(req)
    card_id = _path_int(req.params.get("card_id", ""), "card_id")
    body = _object_body(req)
    grade = body.get("grade")
    if grade not in ("again", "hard", "good", "easy"):
        raise ApiError(400, "invalid_request", "grade must be again, hard, good or easy")
    now = body.get("now")
    try:
        result = repertoire_service.review_card(state.store, card_id, grade, now=now)
    except RepertoireError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    if result is None:
        raise ApiError(404, "card_not_found", "repertoire card not found")
    return Response.json(result)


# --------------------------------------------------------------- progress
def _progress_summary(state, req: Request) -> dict:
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


def _route_progress_summary(req: Request) -> Response:
    state = _state(req)
    try:
        summary = _progress_summary(state, req)
    except ProgressError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json(summary)


def _route_progress_export(req: Request) -> Response:
    from server.export_routes import _route_export_progress

    return _route_export_progress(req)


def _route_progress_event(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    kind = body.get("kind")
    if not isinstance(kind, str) or not kind.strip():
        raise ApiError(400, "invalid_request", "kind is required")
    payload = body.get("payload", {})
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        raise ApiError(400, "invalid_request", "payload must be an object")
    occurred_at = body.get("occurred_at")
    if occurred_at is not None:
        if not isinstance(occurred_at, str):
            raise ApiError(400, "invalid_request", "occurred_at must be an ISO timestamp")
        try:
            moment = datetime.fromisoformat(occurred_at.replace("Z", "+00:00"))
            if moment.tzinfo is None:
                moment = moment.replace(tzinfo=timezone.utc)
            occurred_at = iso_utc(moment)
        except ValueError as exc:
            raise ApiError(400, "invalid_request", f"invalid occurred_at: {exc}") from exc
    try:
        event_id = state.store.add_progress_event(kind.strip(), payload, occurred_at=occurred_at)
    except StoreError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json({"id": event_id, "kind": kind.strip(), "payload": payload, "occurred_at": occurred_at})


def _route_progress_events(req: Request) -> Response:
    state = _state(req)
    limit = _query_int(req, "limit", 100, 1, 1000)
    kind = req.query_one("kind") or None
    return Response.json({"events": state.store.list_progress_events(limit=limit, kind=kind)})


# ---------------------------------------------------------------- proxy
def _route_explorer(req: Request) -> Response:
    state = _state(req)
    source = (req.query_one("source") or "masters").lower()
    if source not in ("masters", "lichess"):
        raise ApiError(400, "invalid_request", "source must be masters or lichess")
    fen = req.query_one("fen")
    play = req.query_one("play")
    if not fen and not play:
        raise ApiError(400, "invalid_request", "fen or play is required")
    if fen:
        try:
            Board.from_fen(fen)
        except InvalidFen as exc:
            raise ApiError(400, "invalid_fen", str(exc)) from exc
    params = {}
    for key in ("ratings", "speeds", "since", "until", "moves", "topGames", "recentGames", "history"):
        value = req.query_one(key)
        if value is not None and value != "":
            params[key] = value
    try:
        payload = state.proxy.explorer(source, fen=fen or None, play=play or None, params=params)
    except ProxyError as exc:
        if exc.code == "invalid_fen":
            raise ApiError(400, "invalid_fen", str(exc)) from exc
        if exc.code == "illegal_move":
            raise ApiError(400, "illegal_move", str(exc)) from exc
        raise ApiError(400, "invalid_request", str(exc)) from exc
    payload["attribution"] = "Lichess opening explorer proxy (cached; optional online enrichment)"
    payload["not_affiliated"] = NOT_AFFILIATED
    return Response.json(payload)


def _route_tablebase(req: Request) -> Response:
    state = _state(req)
    fen = req.query_one("fen")
    if not fen:
        raise ApiError(400, "invalid_request", "fen is required")
    try:
        Board.from_fen(fen)
    except InvalidFen as exc:
        raise ApiError(400, "invalid_fen", str(exc)) from exc

    def engine_fallback(canonical_fen: str):
        if not state.engine.available():
            return None
        return state.engine.play(
            {
                "fen": canonical_fen,
                "level": {"mode": "skill", "value": 20},
                "move_overhead_ms": 0,
            }
        )

    try:
        payload = state.proxy.tablebase(fen, engine_fallback=engine_fallback)
    except ProxyError as exc:
        if exc.code == "invalid_fen":
            raise ApiError(400, "invalid_fen", str(exc)) from exc
        raise ApiError(502, "upstream_error", str(exc)) from exc
    return Response.json(payload)


# --------------------------------------------------------------- imports
def _import_pgn_text(state, pgn_text: str, *, source: str, source_url: str | None = None) -> tuple[list[dict], list[dict]]:
    from server.chess import parse_pgn

    games, parse_errors = parse_pgn(pgn_text)
    imported: list[dict] = []
    errors = [{"index": e.index, "message": e.message} for e in parse_errors]
    for index, game in enumerate(games):
        url = game.headers.get("Site") if source_url is None else source_url
        if url is not None and (not isinstance(url, str) or len(url) > 2048):
            url = None
        try:
            stored = state.store.import_game(game, source=source, source_url=url)
        except StoreError as exc:
            errors.append({"index": index, "message": str(exc)})
            continue
        entry = {
            "game_id": stored["id"],
            "headers": game.headers,
            "result": stored["result"],
            "moves_count": stored.get("moves_count", len(game.moves)),
            "final_fen": stored["final_fen"],
            "source": stored["source"],
            "source_url": stored.get("source_url"),
            "sha256": stored["sha256"],
            "duplicate": bool(stored.get("duplicate", False)),
        }
        if stored.get("opening_eco") or stored.get("opening_name"):
            entry["opening"] = {"eco": stored.get("opening_eco"), "name": stored.get("opening_name")}
        imported.append(entry)
    return imported, errors


def _map_proxy_error(exc: ProxyError) -> ApiError:
    if exc.code == "offline":
        return ApiError(503, "offline", str(exc))
    if isinstance(exc, ProxyRateLimited):
        seconds = int(round(exc.retry_after_seconds))
        return ApiError(
            429,
            "rate_limited",
            str(exc),
            details={"retry_after_seconds": exc.retry_after_seconds},
            headers={"Retry-After": str(max(1, seconds))},
        )
    if isinstance(exc, ProxyUnauthorized):
        return ApiError(401, "auth_required", str(exc))
    if isinstance(exc, ProxyBlocked):
        return ApiError(400, "invalid_url", str(exc))
    if isinstance(exc, ProxyInvalidResponse):
        return ApiError(502, "upstream_invalid_response", str(exc))
    if isinstance(exc, ProxyUnavailable):
        return ApiError(502, "upstream_unavailable", str(exc))
    if exc.code == "invalid_username":
        return ApiError(400, "invalid_request", str(exc))
    if exc.code == "invalid_request":
        return ApiError(400, "invalid_request", str(exc))
    return ApiError(502, "upstream_error", str(exc))


def _route_import_lichess(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    username = body.get("username")
    if not isinstance(username, str) or not username.strip():
        raise ApiError(400, "invalid_request", "username is required")
    params = {
        key: body[key]
        for key in ("max", "since", "until", "perfType", "rated")
        if key in body and body[key] is not None
    }
    job_id = state.store.create_import_job("lichess", detail={"username": username, "params": params})
    state.store.update_import_job(job_id, "running", detail={"username": username, "params": params})
    try:
        fetched = state.proxy.lichess_user_games(username, params=params)
    except ProxyError as exc:
        state.store.update_import_job(
            job_id, "failed", detail={"username": username, "error": {"code": exc.code, "message": str(exc)}}, finished=True
        )
        raise _map_proxy_error(exc) from exc
    imported, errors = _import_pgn_text(state, fetched["pgn"], source="lichess", source_url=None)
    result = {
        "job_id": job_id,
        "status": "completed",
        "source": "lichess",
        "username": fetched["username"],
        "imported": imported,
        "errors": errors,
        "fetched_games": len(imported) + len(errors),
        "stale": fetched["stale"],
        "fromCache": fetched["fromCache"],
        "fetchedAt": fetched["fetchedAt"],
        "attribution": fetched["attribution"],
    }
    state.store.update_import_job(
        job_id,
        "completed",
        detail={
            "username": fetched["username"],
            "imported_count": len(imported),
            "errors": errors,
            "stale": fetched["stale"],
            "fromCache": fetched["fromCache"],
        },
        finished=True,
    )
    return Response.json(result)


def _route_import_chesscom(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    username = body.get("username")
    if not isinstance(username, str) or not username.strip():
        raise ApiError(400, "invalid_request", "username is required")
    months = body.get("months", 1)
    if isinstance(months, bool) or not isinstance(months, int) or months < 1 or months > 3:
        raise ApiError(400, "invalid_request", "months must be an integer in 1..3")
    job_id = state.store.create_import_job("chesscom", detail={"username": username, "months": months})
    state.store.update_import_job(job_id, "running", detail={"username": username, "months": months})
    try:
        fetched = state.proxy.chesscom_user_games(username, months=months)
    except ProxyError as exc:
        state.store.update_import_job(
            job_id, "failed", detail={"username": username, "error": {"code": exc.code, "message": str(exc)}}, finished=True
        )
        raise _map_proxy_error(exc) from exc
    imported: list[dict] = []
    errors: list[dict] = list(fetched.get("errors") or [])
    for index, item in enumerate(fetched["games"]):
        pgn_text = item.get("pgn") or ""
        try:
            games, parse_errors = parse_pgn(pgn_text)
        except PgnParseError as exc:
            errors.append({"index": index, "message": str(exc)})
            continue
        for parse_error in parse_errors:
            errors.append({"index": index, "message": parse_error.message})
        source_url = item.get("url")
        if source_url is not None and (not isinstance(source_url, str) or len(source_url) > 2048):
            source_url = None
        for game in games:
            try:
                stored = state.store.import_game(game, source="chesscom", source_url=source_url)
            except StoreError as exc:
                errors.append({"index": index, "message": str(exc)})
                continue
            imported.append(
                {
                    "game_id": stored["id"],
                    "headers": game.headers,
                    "result": stored["result"],
                    "moves_count": stored.get("moves_count", len(game.moves)),
                    "final_fen": stored["final_fen"],
                    "source": stored["source"],
                    "source_url": source_url,
                    "sha256": stored["sha256"],
                    "duplicate": bool(stored.get("duplicate", False)),
                }
            )
    result = {
        "job_id": job_id,
        "status": "completed",
        "source": "chesscom",
        "username": fetched["username"],
        "archives": fetched["archives"],
        "imported": imported,
        "errors": errors,
        "fetched_games": len(fetched["games"]),
        "stale": fetched["stale"],
        "fromCache": fetched["fromCache"],
        "fetchedAt": fetched["fetchedAt"],
        "not_affiliated": fetched["not_affiliated"],
    }
    state.store.update_import_job(
        job_id,
        "completed",
        detail={
            "username": fetched["username"],
            "imported_count": len(imported),
            "errors": errors,
            "stale": fetched["stale"],
            "fromCache": fetched["fromCache"],
        },
        finished=True,
    )
    return Response.json(result)


def _route_import_jobs(req: Request) -> Response:
    state = _state(req)
    return Response.json({"jobs": state.store.list_import_jobs(limit=_query_int(req, "limit", 50, 1, 200))})


def _route_import_job_detail(req: Request) -> Response:
    state = _state(req)
    job = state.store.get_import_job(req.params.get("job_id", ""))
    if job is None:
        raise ApiError(404, "import_job_not_found", "import job not found")
    return Response.json(job)


# --------------------------------------------------------------- toolbox
def _fen_payload(board: Board) -> dict:
    outcome = board.outcome()
    legal = board.legal_moves()
    castling = []
    if board.castling & 1:
        castling.append("K")
    if board.castling & 2:
        castling.append("Q")
    if board.castling & 4:
        castling.append("k")
    if board.castling & 8:
        castling.append("q")
    ep = None
    if board.ep != -1:
        ep = "abcdefgh"[board.ep & 7] + str((board.ep >> 3) + 1)
    return {
        "valid": True,
        "fen": board.fen(),
        "canonical_fen": board.fen(),
        "epd": epd_key(board.fen()),
        "turn": "white" if board.turn > 0 else "black",
        "castling": castling,
        "castling_text": "".join(castling) or "-",
        "en_passant": ep,
        "halfmove": board.halfmove,
        "fullmove": board.fullmove,
        "legal_moves_count": len(legal),
        "legal_moves": [{"uci": m.uci, "san": board.san(m)} for m in legal],
        "check": board.is_check(),
        "checkmate": board.is_checkmate(),
        "stalemate": board.is_stalemate(),
        "insufficient_material": board.is_insufficient_material(),
        "outcome": None if outcome is None else {"result": outcome.result, "reason": outcome.reason},
    }


def _route_toolbox_fen(req: Request) -> Response:
    body = _object_body(req)
    fen = body.get("fen")
    if not isinstance(fen, str) or not fen.strip():
        raise ApiError(400, "invalid_request", "fen is required")
    action = (body.get("action") or "validate").lower()
    if action not in ("validate", "normalize", "normalise", "convert"):
        raise ApiError(400, "invalid_request", "action must be validate, normalize or convert")
    try:
        board = Board.from_fen(fen)
    except InvalidFen as exc:
        raise ApiError(400, "invalid_fen", str(exc)) from exc
    payload = _fen_payload(board)
    payload["action"] = action
    return Response.json(payload)


def _route_toolbox_pgn(req: Request) -> Response:
    body = _object_body(req, max_bytes=UPLOAD_BODY_LIMIT)
    pgn = body.get("pgn")
    if not isinstance(pgn, str) or not pgn.strip():
        raise ApiError(400, "invalid_request", "pgn is required")
    action = (body.get("action") or "validate").lower()
    if action not in ("validate", "normalize", "normalise", "split", "convert"):
        raise ApiError(400, "invalid_request", "action must be validate, normalize, split or convert")
    if action == "split":
        try:
            chunks = split_pgn_games(pgn)
        except PgnParseError as exc:
            raise ApiError(400, "invalid_pgn", str(exc)) from exc
        return Response.json(
            {
                "action": "split",
                "count": len(chunks),
                "games": [{"index": i, "pgn": chunk} for i, chunk in enumerate(chunks)],
            }
        )
    try:
        games, errors = parse_pgn(pgn)
    except PgnParseError as exc:
        raise ApiError(400, "invalid_pgn", str(exc)) from exc
    error_payload = [{"index": e.index, "message": e.message} for e in errors]
    if action in ("validate", "normalize", "normalise"):
        out_games = []
        for game in games:
            entry = {
                "headers": game.headers,
                "result": game.result,
                "moves_count": len(game.moves),
                "final_fen": game.final_fen,
            }
            if action in ("normalize", "normalise"):
                try:
                    entry["pgn"] = serialize_pgn(
                        game.headers, game.moves, game.result, initial_fen=game.initial_fen
                    )
                except PgnParseError as exc:
                    error_payload.append({"index": len(out_games), "message": str(exc)})
            out_games.append(entry)
        return Response.json(
            {
                "action": action,
                "valid": bool(games) and not errors,
                "count": len(games) + len(errors),
                "parsed": len(games),
                "games": out_games,
                "errors": error_payload,
            }
        )
    # convert
    out_games = []
    for game in games:
        out_games.append(
            {
                "headers": game.headers,
                "initial_fen": game.initial_fen,
                "final_fen": game.final_fen,
                "result": game.result,
                "moves": [
                    {
                        "ply": m.ply,
                        "uci": m.uci,
                        "san": m.san,
                        "fen_before": m.fen_before,
                        "fen_after": m.fen_after,
                    }
                    for m in game.moves
                ],
            }
        )
    return Response.json(
        {
            "action": "convert",
            "valid": bool(games) and not errors,
            "parsed": len(games),
            "games": out_games,
            "errors": error_payload,
        }
    )


def _backup_inventory(root: Path) -> dict:
    backup_dir = root / "backups"
    snapshots: list[dict] = []
    pre_migration: list[dict] = []
    if backup_dir.is_dir():
        for path in sorted(backup_dir.iterdir()):
            if not path.is_file() or not path.name.endswith(".db"):
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            item = {
                "name": path.name,
                "size_bytes": stat.st_size,
                "modified_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z"),
            }
            sidecar = path.with_name(path.name + ".sha256")
            try:
                if sidecar.is_file():
                    item["sha256"] = sidecar.read_text(encoding="utf-8").split()[0]
            except (OSError, IndexError):
                pass
            if path.name.startswith("pre-migration-"):
                pre_migration.append(item)
            elif path.name.startswith("chess-"):
                snapshots.append(item)
    snapshots.sort(key=lambda item: item["name"])
    pre_migration.sort(key=lambda item: item["name"])
    return {
        "dir": str(backup_dir),
        "snapshots": snapshots,
        "pre_migration_backups": pre_migration,
        "latest_snapshot": snapshots[-1] if snapshots else None,
        "latest_pre_migration_backup": pre_migration[-1] if pre_migration else None,
    }


def _route_toolbox_info(req: Request) -> Response:
    state = _state(req)
    db_health = state.store.health()
    db_path = Path(state.store.db_path)
    try:
        db_bytes = db_path.stat().st_size
    except OSError:
        db_bytes = None
    engine_health = state.engine.health()
    engine = {
        "ok": bool(engine_health.get("ok")),
        "available": bool(engine_health.get("available")),
        "name": engine_health.get("name"),
        "threads": engine_health.get("threads"),
        "hash_mb": engine_health.get("hash_mb"),
        "restarts": engine_health.get("restarts", 0),
        "error": engine_health.get("error"),
        "binary": engine_health.get("binary"),
        "licence": "GPL-3.0-or-later",
        "gpl_note": "Stockfish runs as a separate UCI process; source pointer in NOTICE.",
    }
    openings_files = []
    try:
        openings_files = [p.name for p in state.openings._candidate_files()]
    except Exception:  # noqa: BLE001
        openings_files = []
    puzzle_files = []
    try:
        puzzle_files = [p.name for p in state.puzzles._files_to_load()]
    except Exception:  # noqa: BLE001
        puzzle_files = []
    return Response.json(
        {
            "app": {
                "name": "Tempo",
                "version": __version__,
                "licence": "GPL-3.0-or-later",
                "repository": "https://github.com/Qwarkster/chess-trainer",
            },
            "engine": engine,
            "data": {
                "data_dir": str(state.data_root),
                "db_path": str(db_path),
                "db_bytes": db_bytes,
                "schema_version": db_health.get("schema_version"),
                "schema_version_supported": latest_version(),
                "journal_mode": db_health.get("journal_mode"),
                "backups": {
                    **_backup_inventory(Path(state.data_root)),
                    "migration_history": state.store.migration_history(limit=20),
                },
                "openings": {"available": bool(openings_files), "files": openings_files},
                "puzzles": {"available": bool(puzzle_files), "files": puzzle_files},
            },
            "about": _about_payload(),
        }
    )


def _about_payload() -> dict:
    return {
        "name": "Tempo",
        "version": __version__,
        "licence": "GPL-3.0-or-later",
        "engine": {
            "name": "Stockfish 19 (separate UCI sidecar)",
            "licence": "GPL-3.0-or-later",
            "note": "Stockfish is not linked into Tempo; corresponding source pointer is in NOTICE.",
        },
        "data_sources": [
            {"name": "lichess-org/chess-openings", "licence": "CC0 1.0", "usage": "offline opening names/ECO"},
            {"name": "Lichess puzzle subset", "licence": "CC0 1.0", "usage": "offline puzzle trainer"},
            {"name": "Lichess public APIs", "licence": "per Lichess terms", "usage": "optional cached online enrichment"},
            {"name": "Chess.com public API", "licence": "per Chess.com terms", "usage": "optional cached user game import"},
        ],
        "not_affiliated": NOT_AFFILIATED,
        "trademarks": "Lichess and Chess.com are trademarks of their respective owners.",
    }


def _route_toolbox_about(req: Request) -> Response:
    return Response.json(_about_payload())


# ---------------------------------------------------------- settings/profile
def _route_settings_get(req: Request) -> Response:
    state = _state(req)
    return Response.json(
        {"settings": state.store.all_settings(), "profile": state.store.get_profile()}
    )


def _route_settings_put(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    if "settings" in body and isinstance(body["settings"], dict):
        updates = dict(body["settings"])
    else:
        updates = body
    if len(updates) > 200:
        raise ApiError(400, "invalid_request", "too many settings keys")
    merged = state.store.all_settings()
    merged.update(updates)
    try:
        encoded = json.dumps(merged, ensure_ascii=False)
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "invalid_request", f"settings are not JSON serialisable: {exc}") from exc
    if len(encoded.encode("utf-8")) > 64 * 1024:
        raise ApiError(400, "invalid_request", "settings exceed 64 KiB")
    for key, value in updates.items():
        if not isinstance(key, str) or not key:
            raise ApiError(400, "invalid_request", "setting keys must be non-empty strings")
        try:
            state.store.set_setting(key, value)
        except StoreError as exc:
            raise ApiError(400, "invalid_request", str(exc)) from exc
    try:
        profile = state.store.update_profile(update_settings=True, settings=merged)
    except StoreError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json({"settings": state.store.all_settings(), "profile": profile})


def _route_profile_get(req: Request) -> Response:
    state = _state(req)
    return Response.json(state.store.get_profile())


def _route_profile_put(req: Request) -> Response:
    state = _state(req)
    body = _object_body(req)
    try:
        profile = state.store.update_profile(
            display_name=body.get("display_name") if "display_name" in body else None,
            engine_tier=body.get("engine_tier") if "engine_tier" in body else None,
            settings=body.get("settings") if "settings" in body else None,
            update_settings="settings" in body,
        )
    except StoreError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json(profile)


# -------------------------------------------------------------- registration
def register_wave2_routes(router: Router) -> None:
    router.add("POST", r"^/api/analysis/classify$", _route_analysis_classify)
    router.add("POST", r"^/api/analysis/moves$", _route_analysis_moves)
    router.add("GET", r"^/api/analysis/jobs$", _route_analysis_jobs)
    router.add("GET", r"^/api/analysis/jobs/(?P<job_id>[A-Za-z0-9_-]+)$", _route_analysis_job_detail)

    router.add("GET", r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)/annotations$", _route_annotations_list)
    router.add(
        "PUT",
        r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)/annotations/(?P<ply>\d+)$",
        _route_annotation_put,
    )
    router.add(
        "DELETE",
        r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)/annotations/(?P<ply>\d+)$",
        _route_annotation_delete,
    )
    router.add(
        "POST",
        r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)/variations$",
        _route_variations,
    )
    router.add("GET", r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)/pgn$", _route_game_pgn)
    router.add("DELETE", r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)$", _route_game_delete)

    router.add("GET", r"^/api/puzzles/next$", _route_puzzles_next)
    router.add("GET", r"^/api/puzzles/(?P<puzzle_id>[A-Za-z0-9_-]+)$", _route_puzzle_detail)
    router.add("POST", r"^/api/puzzles/(?P<puzzle_id>[A-Za-z0-9_-]+)/move$", _route_puzzle_move)
    router.add("POST", r"^/api/puzzles/(?P<puzzle_id>[A-Za-z0-9_-]+)/hint$", _route_puzzle_hint)
    router.add("POST", r"^/api/puzzles/(?P<puzzle_id>[A-Za-z0-9_-]+)/attempt$", _route_puzzle_attempt)

    router.add("GET", r"^/api/repertoire$", _route_repertoire_list)
    router.add("POST", r"^/api/repertoire$", _route_repertoire_create)
    router.add("GET", r"^/api/repertoire/stats$", _route_repertoire_stats)
    router.add("GET", r"^/api/repertoire/cards/due$", _route_repertoire_cards_due)
    router.add("POST", r"^/api/repertoire/cards/(?P<card_id>\d+)/review$", _route_repertoire_review)
    router.add("GET", r"^/api/repertoire/(?P<repertoire_id>\d+)$", _route_repertoire_detail)
    router.add("PUT", r"^/api/repertoire/(?P<repertoire_id>\d+)$", _route_repertoire_update)
    router.add("DELETE", r"^/api/repertoire/(?P<repertoire_id>\d+)$", _route_repertoire_delete)
    router.add("GET", r"^/api/repertoire/(?P<repertoire_id>\d+)/cards$", _route_repertoire_cards)

    router.add("GET", r"^/api/progress$", _route_progress_summary)
    router.add("GET", r"^/api/progress/summary$", _route_progress_summary)
    router.add("GET", r"^/api/progress/export$", _route_progress_export)
    router.add("POST", r"^/api/progress/event$", _route_progress_event)
    router.add("POST", r"^/api/progress/events$", _route_progress_event)
    router.add("GET", r"^/api/progress/events$", _route_progress_events)

    router.add("GET", r"^/api/explorer$", _route_explorer)
    router.add("GET", r"^/api/tablebase$", _route_tablebase)
    router.add("POST", r"^/api/games/import/lichess$", _route_import_lichess)
    router.add("POST", r"^/api/games/import/chesscom$", _route_import_chesscom)
    router.add("GET", r"^/api/import/jobs$", _route_import_jobs)
    router.add("GET", r"^/api/import/jobs/(?P<job_id>[A-Za-z0-9_-]+)$", _route_import_job_detail)

    router.add("POST", r"^/api/toolbox/fen$", _route_toolbox_fen)
    router.add("POST", r"^/api/toolbox/fen/validate$", _route_toolbox_fen)
    router.add("POST", r"^/api/toolbox/pgn$", _route_toolbox_pgn)
    router.add("GET", r"^/api/toolbox/info$", _route_toolbox_info)
    router.add("GET", r"^/api/toolbox/about$", _route_toolbox_about)
    router.add("GET", r"^/api/settings$", _route_settings_get)
    router.add("PUT", r"^/api/settings$", _route_settings_put)
    router.add("POST", r"^/api/settings$", _route_settings_put)
    router.add("GET", r"^/api/profile$", _route_profile_get)
    router.add("PUT", r"^/api/profile$", _route_profile_put)
