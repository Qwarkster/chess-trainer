"""Tempo stdlib HTTP server: static web/ + JSON API + engine/game endpoints."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import sqlite3
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

from server import __version__
from server.analysis import AnalysisError
from server.annotations import AnnotationError as _AnnotationError
from server.chess import Board, PgnParseError, parse_game, parse_pgn
from server.chess.pgn import MAX_GAMES, MAX_PGN_BYTES
from server.chess.pgn_tree import parse_annotations as parse_pgn_annotations
from server.chess import split_pgn_games
from server.chess.types import IllegalMove, InvalidFen
from server.openings import OpeningError, OpeningIndex
from server.progress import ProgressError
from server.proxy import ProxyError, ProxyService
from server.puzzles import PuzzleError, PuzzleNotFound, PuzzleRepository, discover_puzzle_files
from server.repertoire import RepertoireError
from server.engine import (
    EngineBusyError,
    EngineCrashError,
    EngineError,
    EngineManager,
    EngineOptionError,
    EngineStartError,
    EngineTimeoutError,
    EngineUnavailableError,
    GameOverError,
)
from server.http import (
    CONTENT_TYPES,
    JSON_BODY_LIMIT,
    UPLOAD_BODY_LIMIT,
    ApiError,
    Request,
    Response,
    Router,
    content_type,
    host_allowed,
    origin_allowed,
    parse_allowed_hosts,
    parse_query,
)
from server.http.static import resolve_static as _resolve_static
from server.store import (
    VALID_SOURCES,
    Store,
    StoreError,
    default_data_dir,
    open_store,
    utc_now,
)
from server.export_routes import register_export_routes
from server.wave2_routes import register_wave2_routes

ROOT = Path(__file__).resolve().parent.parent
WEB_ROOT = ROOT / "web"
DATA_ROOT = ROOT / "data"
DEFAULT_ENGINE_PATH = ROOT / "vendor" / "stockfish" / "stockfish"

# Re-exported for callers/tests that import CONTENT_TYPES from server.app.
__all__ = [
    "CONTENT_TYPES",
    "ROOT",
    "WEB_ROOT",
    "DATA_ROOT",
    "Handler",
    "ChessHTTPServer",
    "ServerState",
    "data_dir",
    "health_payload",
    "resolve_static",
    "make_server",
    "main",
]


def _env_int(name: str, default: int, low: int, high: int, *, strict: bool = True) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        if strict:
            raise ValueError(f"{name} must be an integer") from exc
        return default
    if value < low or value > high:
        if strict:
            raise ValueError(f"{name} must be in {low}..{high}")
        return default
    return value


def data_dir() -> Path:
    override = os.environ.get("CHESS_DATA_DIR")
    if override:
        return Path(override).expanduser()
    return default_data_dir()


def resolve_static(path: str) -> Path | None:
    """Map a URL path to a file under web/, refusing traversal outside it."""
    return _resolve_static(WEB_ROOT, path)


def _engine_health(engine: EngineManager | None) -> dict:
    if engine is not None:
        info = engine.health()
        payload = {
            "ok": bool(info.get("ok")),
            "available": bool(info.get("available")),
            "name": info.get("name"),
            "threads": info.get("threads"),
            "hash_mb": info.get("hash_mb"),
            "restarts": info.get("restarts", 0),
            "error": info.get("error"),
            "binary": info.get("binary"),
        }
        for key in ("pools", "limits", "analysis_jobs"):
            if key in info:
                payload[key] = info[key]
        return payload
    binary = Path(os.environ.get("CHESS_ENGINE_PATH") or DEFAULT_ENGINE_PATH).expanduser()
    available = binary.is_file() and os.access(binary, os.X_OK)
    threads = _env_int("CHESS_ENGINE_THREADS", 2, 1, 2, strict=False)
    hash_mb = _env_int("CHESS_ENGINE_HASH_MB", 128, 1, 256, strict=False)
    return {
        "ok": available,
        "available": available,
        "name": None,
        "threads": threads,
        "hash_mb": hash_mb,
        "restarts": 0,
        "error": None if available else "binary_missing",
        "binary": str(binary),
    }


def _db_health(store: Store | None, root: Path) -> tuple[str, dict]:
    if store is not None:
        info = store.health()
        status = "ready" if info.get("ok") else "error"
        detail = {key: value for key, value in info.items() if key != "ok"}
        return status, detail
    db_path = root / "chess.db"
    if not db_path.is_file():
        return "missing", {"path": str(db_path)}
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
        finally:
            conn.close()
        return "ready", {"path": str(db_path), "schema_version": int(row[0]) if row else None}
    except (sqlite3.Error, ValueError, TypeError) as exc:
        return "error", {"path": str(db_path), "error": str(exc)}


def health_payload(
    store: Store | None = None,
    engine: EngineManager | None = None,
    data_root: Path | str | None = None,
) -> dict:
    root = Path(data_root).expanduser() if data_root is not None else data_dir()
    db_status, db_detail = _db_health(store, root)
    disk_free_mb = None
    try:
        probe = root
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        disk_free_mb = shutil.disk_usage(probe).free // (1024 * 1024)
    except OSError:
        pass
    openings_dir = DATA_ROOT / "openings"
    has_openings = False
    if openings_dir.is_dir():
        try:
            has_openings = any(
                p.is_file() and p.name.lower().endswith((".tsv", ".tsv.gz", ".json"))
                for p in openings_dir.iterdir()
            )
        except OSError:
            has_openings = False
    has_puzzles = bool(discover_puzzle_files(DATA_ROOT))
    return {
        "status": "ok",
        "version": __version__,
        "time": utc_now(),
        "db": db_status,
        "db_detail": db_detail,
        "engine": _engine_health(engine),
        "disk_free_mb": disk_free_mb,
        "data": {"openings": has_openings, "puzzles": has_puzzles},
    }


class ServerState:
    """Shared per-server state: store, engine manager, allowlist and web root."""

    def __init__(
        self,
        store: Store,
        engine: EngineManager,
        web_root: Path,
        allowed_hosts: set[str],
        data_root: Path,
        openings: OpeningIndex | None = None,
        puzzles: PuzzleRepository | None = None,
        proxy: ProxyService | None = None,
    ) -> None:
        self.store = store
        self.engine = engine
        self.web_root = web_root
        self.allowed_hosts = frozenset(allowed_hosts)
        self.data_root = data_root
        self.openings = openings if openings is not None else OpeningIndex()
        self.puzzles = puzzles if puzzles is not None else PuzzleRepository(DATA_ROOT)
        self.proxy = proxy if proxy is not None else ProxyService(store)
        self._close_lock = threading.Lock()
        self._closed = False

    def close(self) -> None:
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
        try:
            self.engine.close()
        finally:
            self.store.close()


# ----------------------------------------------------------------- API routes
def _route_healthz(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    payload = health_payload(state.store, state.engine, state.data_root)
    payload["data"] = {
        "openings": state.openings.has_data(),
        "puzzles": state.puzzles.has_files(),
    }
    return Response.json(payload)


def _route_engine_play(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    body = req.json()
    return Response.json(state.engine.play(body))


def _route_engine_analyze(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    body = req.json()
    job = state.engine.start_analysis(body)
    return Response.json({"analysis_id": job.id, "final": False})


def _route_engine_analyze_events(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    analysis_id = req.params.get("analysis_id", "")
    job = state.engine.get_analysis(analysis_id)
    if job is None:
        raise ApiError(404, "unknown_analysis", f"unknown analysis id: {analysis_id}")
    fmt = (req.query_one("format") or "").lower()
    accept = (req.header("Accept") or "").lower()
    sse = fmt == "sse" or (fmt != "ndjson" and "text/event-stream" in accept)

    def stream():
        for event in job.iter_events():
            data = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
            if sse:
                yield f"data: {data}\n\n".encode("utf-8")
            else:
                yield (data + "\n").encode("utf-8")

    return Response(
        status=200,
        content_type=(
            "text/event-stream; charset=utf-8" if sse else "application/x-ndjson; charset=utf-8"
        ),
        headers={"Cache-Control": "no-cache"},
        stream=stream(),
    )


def _route_engine_cancel(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    body = req.json()
    if not isinstance(body, dict) or not isinstance(body.get("analysis_id"), str):
        raise ApiError(400, "invalid_request", "analysis_id is required")
    stopped = state.engine.cancel_analysis(body["analysis_id"])
    if stopped is None:
        raise ApiError(404, "unknown_analysis", f"unknown analysis id: {body['analysis_id']}")
    return Response.json({"stopped": bool(stopped)})


def _route_games_import(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    body = req.json(max_bytes=UPLOAD_BODY_LIMIT)
    if not isinstance(body, dict):
        raise ApiError(400, "invalid_request", "request body must be a JSON object")
    pgn = body.get("pgn")
    if not isinstance(pgn, str) or not pgn.strip():
        raise ApiError(400, "invalid_request", "pgn must be a non-empty string")
    if len(pgn.encode("utf-8", errors="replace")) > MAX_PGN_BYTES:
        raise ApiError(413, "payload_too_large", f"PGN exceeds {MAX_PGN_BYTES} bytes")
    source = body.get("source", "upload")
    if source not in VALID_SOURCES:
        raise ApiError(400, "invalid_request", f"source must be one of {list(VALID_SOURCES)}")
    source_url = body.get("source_url")
    if source_url is not None and (not isinstance(source_url, str) or len(source_url) > 2048):
        raise ApiError(400, "invalid_request", "source_url must be a string up to 2048 chars")

    chunks = split_pgn_games(pgn)
    if not chunks:
        raise ApiError(400, "invalid_pgn", "no games found in PGN")

    imported: list[dict] = []
    errors: list[dict] = []
    for index, chunk in enumerate(chunks):
        if index >= MAX_GAMES:
            errors.append({"index": index, "message": f"too many games (limit {MAX_GAMES})"})
            break
        try:
            game = parse_game(chunk, index)
        except PgnParseError as exc:
            errors.append({"index": index, "message": str(exc)})
            continue
        try:
            stored = state.store.import_game(game, source=source, source_url=source_url)
        except StoreError as exc:
            errors.append({"index": index, "message": str(exc)})
            continue
        parsed_annotations: list[dict] = []
        try:
            parsed_annotations = parse_pgn_annotations(chunk, game)
            if parsed_annotations:
                state.store.replace_game_annotations(stored["id"], parsed_annotations)
        except (PgnParseError, StoreError) as exc:
            errors.append({"index": index, "message": f"variations: {exc}"})
        entry = {
            "game_id": stored["id"],
            "headers": game.headers,
            "result": stored["result"],
            "moves_count": stored.get("moves_count", len(game.moves)),
            "final_fen": stored["final_fen"],
            "source": stored["source"],
            "sha256": stored["sha256"],
            "duplicate": bool(stored.get("duplicate", False)),
        }
        if stored.get("opening_eco") or stored.get("opening_name"):
            entry["opening"] = {
                "eco": stored.get("opening_eco"),
                "name": stored.get("opening_name"),
            }
        if parsed_annotations:
            entry["annotations_count"] = len(parsed_annotations)
        imported.append(entry)
    return Response.json({"imported": imported, "errors": errors})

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


def _route_games_list(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    limit = _query_int(req, "limit", 50, 1, 200)
    offset = _query_int(req, "offset", 0, 0, 1_000_000_000)
    source = req.query_one("source") or None
    result = req.query_one("result") or None
    try:
        payload = state.store.list_games(limit=limit, offset=offset, source=source, result=result)
    except StoreError as exc:
        raise ApiError(400, "invalid_request", str(exc)) from exc
    return Response.json(payload)


def _route_game_detail(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    game_id = req.params.get("game_id", "")
    game = state.store.get_game(game_id)
    if game is None:
        raise ApiError(404, "game_not_found", f"game not found: {game_id}")
    game["annotations"] = state.store.get_annotations(game_id)
    return Response.json(game)


def _route_openings_lookup(req: Request) -> Response:
    state: ServerState = req.state  # type: ignore[assignment]
    fen = req.query_one("fen")
    play = req.query_one("play")
    if fen:
        try:
            Board.from_fen(fen)
        except InvalidFen as exc:
            raise ApiError(400, "invalid_fen", str(exc)) from exc
        try:
            payload = state.openings.lookup_fen(fen)
        except OpeningError as exc:
            raise ApiError(400, "invalid_fen", str(exc)) from exc
        return Response.json(payload)
    if play:
        try:
            payload = state.openings.lookup_play(play)
        except OpeningError as exc:
            raise ApiError(400, "illegal_move", str(exc)) from exc
        return Response.json(payload)
    raise ApiError(400, "invalid_request", "fen or play query parameter is required")

def build_router() -> Router:
    router = Router()
    router.add("GET", r"^/healthz$", _route_healthz)
    router.add("POST", r"^/api/engine/play$", _route_engine_play)
    router.add("POST", r"^/api/engine/analyze$", _route_engine_analyze)
    router.add(
        "GET",
        r"^/api/engine/analyze/(?P<analysis_id>[A-Za-z0-9_-]+)/events$",
        _route_engine_analyze_events,
    )
    router.add("POST", r"^/api/engine/cancel$", _route_engine_cancel)
    router.add("POST", r"^/api/games/import$", _route_games_import)
    router.add("GET", r"^/api/games$", _route_games_list)
    router.add("GET", r"^/api/games/(?P<game_id>[A-Za-z0-9_-]+)$", _route_game_detail)
    router.add("GET", r"^/api/openings/lookup$", _route_openings_lookup)
    register_wave2_routes(router)
    register_export_routes(router)
    return router


ROUTER = build_router()


def _error_for(exc: BaseException) -> ApiError:
    if isinstance(exc, ApiError):
        return exc
    if isinstance(exc, InvalidFen):
        return ApiError(400, "invalid_fen", str(exc))
    if isinstance(exc, IllegalMove):
        return ApiError(400, "illegal_move", str(exc))
    if isinstance(exc, EngineOptionError):
        return ApiError(400, "invalid_request", str(exc))
    if isinstance(exc, GameOverError):
        return ApiError(409, "game_over", str(exc))
    if isinstance(exc, EngineBusyError):
        return ApiError(429, "engine_busy", str(exc))
    if isinstance(exc, EngineTimeoutError):
        return ApiError(504, "engine_timeout", str(exc), details={"killed": bool(exc.killed)})
    if isinstance(exc, EngineCrashError):
        return ApiError(502, "engine_crash", str(exc))
    if isinstance(exc, EngineUnavailableError):
        return ApiError(503, "engine_unavailable", str(exc))
    if isinstance(exc, EngineStartError):
        return ApiError(503, "engine_unavailable", str(exc))
    if isinstance(exc, EngineError):
        return ApiError(502, "engine_error", str(exc))
    if isinstance(exc, PgnParseError):
        return ApiError(400, "invalid_pgn", str(exc))
    if isinstance(exc, AnalysisError):
        return ApiError(400, "invalid_request", str(exc))
    if isinstance(exc, PuzzleNotFound):
        return ApiError(404, "puzzle_not_found", str(exc))
    if isinstance(exc, PuzzleError):
        return ApiError(400, "puzzle_error", str(exc))
    if isinstance(exc, _AnnotationError):
        return ApiError(400, "invalid_annotation", str(exc))
    if isinstance(exc, (RepertoireError, OpeningError, ProgressError)):
        return ApiError(400, "invalid_request", str(exc))
    if isinstance(exc, ProxyError):
        return ApiError(502, "upstream_error", str(exc))
    if isinstance(exc, StoreError):
        return ApiError(400, "invalid_request", str(exc))
    if isinstance(exc, sqlite3.Error):
        return ApiError(500, "database_error", "database error")
    if isinstance(exc, TimeoutError):
        return ApiError(
            408, "request_timeout", "request timed out", headers={"Connection": "close"}
        )
    return ApiError(500, "internal_error", "internal server error")


class Handler(BaseHTTPRequestHandler):
    server_version = f"Tempo/{__version__}"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 30

    def do_GET(self) -> None:  # noqa: N802 - stdlib naming
        self._handle("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle("HEAD")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._handle("PUT")

    def do_PATCH(self) -> None:  # noqa: N802
        self._handle("PATCH")

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle("DELETE")

    # ------------------------------------------------------------ internals
    def _check_security(self, state: ServerState) -> None:
        if not host_allowed(self.headers.get("Host"), state.allowed_hosts):
            raise ApiError(403, "forbidden_host", "Host header is not allowed")
        origin = self.headers.get("Origin")
        if origin is not None and not origin_allowed(origin, state.allowed_hosts):
            raise ApiError(403, "forbidden_origin", "Origin is not allowed")
        fetch_site = self.headers.get("Sec-Fetch-Site")
        if fetch_site and fetch_site.strip().lower() == "cross-site":
            raise ApiError(403, "forbidden_origin", "cross-site requests are not allowed")

    def _read_body(self, limit: int) -> bytes:
        if self.headers.get("Transfer-Encoding"):
            raise ApiError(
                400,
                "unsupported_transfer_encoding",
                "chunked request bodies are not supported",
                headers={"Connection": "close"},
            )
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            return b""
        try:
            length = int(length_header)
        except ValueError as exc:
            raise ApiError(400, "invalid_content_length", "invalid Content-Length") from exc
        if length < 0:
            raise ApiError(400, "invalid_content_length", "negative Content-Length")
        if length > limit:
            self.close_connection = True
            raise ApiError(
                413,
                "payload_too_large",
                f"request body exceeds {limit} bytes",
                details={"limit_bytes": limit},
                headers={"Connection": "close"},
            )
        data = self.rfile.read(length) if length else b""
        if len(data) != length:
            raise ApiError(400, "incomplete_body", "request body was truncated")
        return data

    def _handle(self, method: str) -> None:
        state: ServerState = self.server.state  # type: ignore[attr-defined]
        raw_target = self.path
        raw_path, _, raw_query = raw_target.partition("?")
        raw_path = raw_path.split("#", 1)[0]
        path = unquote(raw_path)
        query = parse_query(raw_query)
        try:
            if "\x00" in path or "\r" in path or "\n" in path:
                raise ApiError(400, "invalid_path", "invalid request path")
            self._check_security(state)
            limit = (
                UPLOAD_BODY_LIMIT
                if path in ("/api/games/import", "/api/toolbox/pgn")
                else JSON_BODY_LIMIT
            )
            body = self._read_body(limit)
            request = Request(
                method=method,
                path=path,
                raw_path=raw_path,
                query=query,
                headers=self.headers,
                body=body,
                params={},
                state=state,
                client_address=self.client_address,
            )
            route_method = "GET" if method == "HEAD" else method
            handler, params, allowed = ROUTER.lookup(route_method, path)
            if handler is not None:
                request.params = params
                response = handler(request)
            elif allowed:
                raise ApiError(
                    405,
                    "method_not_allowed",
                    "method not allowed",
                    headers={"Allow": ", ".join(allowed)},
                )
            elif path.startswith("/api/") or path == "/api":
                raise ApiError(404, "not_found", "not found")
            elif route_method == "GET":
                target = _resolve_static(state.web_root, path)
                if target is None:
                    raise ApiError(404, "not_found", "not found")
                response = Response(
                    status=200,
                    body=target.read_bytes(),
                    content_type=content_type(target),
                    headers={"Cache-Control": "no-cache"},
                )
            else:
                raise ApiError(
                    405, "method_not_allowed", "method not allowed", headers={"Allow": "GET"}
                )
        except Exception as exc:  # noqa: BLE001 - mapped to JSON error envelope
            known = (
                ApiError,
                InvalidFen,
                IllegalMove,
                EngineError,
                PgnParseError,
                AnalysisError,
                PuzzleError,
                _AnnotationError,
                RepertoireError,
                OpeningError,
                ProgressError,
                ProxyError,
                StoreError,
                sqlite3.Error,
                TimeoutError,
            )
            if not isinstance(exc, known):
                traceback.print_exc(file=sys.stderr)
            api_error = _error_for(exc)
            response = Response.json(
                api_error.payload(), status=api_error.status, headers=api_error.headers
            )
        try:
            self._send_response(response, include_body=(method != "HEAD"))
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.close_connection = True

    def _send_response(self, response: Response, *, include_body: bool = True) -> None:
        self.send_response(int(response.status))
        for name, value in response.headers.items():
            self.send_header(name, value)
        self.send_header("Content-Type", response.content_type)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        if response.stream is not None:
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            try:
                for chunk in response.stream:
                    if chunk:
                        self.wfile.write(chunk)
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            return
        body = response.body or b""
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if include_body and body:
            self.wfile.write(body)

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


class ChessHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address, handler_class, state: ServerState) -> None:
        self.state = state
        super().__init__(server_address, handler_class)

    def server_close(self) -> None:
        try:
            super().server_close()
        finally:
            self.state.close()


def make_server(
    host: str = "127.0.0.1",
    port: int = 8791,
    *,
    data_dir: str | os.PathLike[str] | None = None,
    engine_path: str | os.PathLike[str] | None = None,
    engine_env: dict[str, str] | None = None,
    web_root: str | os.PathLike[str] | None = None,
    allowed_hosts: set[str] | list[str] | tuple[str, ...] | str | None = None,
    play_queue: int = 4,
    analysis_queue: int = 4,
    go_timeout: float = 60.0,
    handshake_timeout: float = 10.0,
    stop_grace: float = 2.0,
    openings_dir: str | os.PathLike[str] | None = None,
    puzzles_path: str | os.PathLike[str] | None = None,
    proxy_transport=None,
    proxy_clock=None,
    proxy_sleeper=None,
    proxy_allowed_hosts=None,
    proxy_timeout: float = 10.0,
    lichess_token: str | None = None,
    chesscom_min_spacing: float = 0.12,
    offline: bool | None = None,
) -> ChessHTTPServer:
    if data_dir is not None:
        root = Path(data_dir).expanduser()
    elif os.environ.get("CHESS_DATA_DIR"):
        root = Path(os.environ["CHESS_DATA_DIR"]).expanduser()
    else:
        root = default_data_dir()
    store = open_store(root)
    try:
        binary = (
            Path(engine_path).expanduser()
            if engine_path is not None
            else Path(os.environ.get("CHESS_ENGINE_PATH") or DEFAULT_ENGINE_PATH).expanduser()
        )
        threads = _env_int("CHESS_ENGINE_THREADS", 2, 1, 2)
        hash_mb = _env_int("CHESS_ENGINE_HASH_MB", 128, 1, 256)
        manager = EngineManager(
            binary,
            threads=threads,
            hash_mb=hash_mb,
            env=engine_env,
            play_queue=play_queue,
            analysis_queue=analysis_queue,
            go_timeout=go_timeout,
            handshake_timeout=handshake_timeout,
            stop_grace=stop_grace,
        )
        if allowed_hosts is None:
            hosts = parse_allowed_hosts(os.environ.get("CHESS_ALLOWED_HOSTS"))
        elif isinstance(allowed_hosts, str):
            hosts = parse_allowed_hosts(allowed_hosts)
        else:
            hosts = {str(h).strip().lower() for h in allowed_hosts if str(h).strip()}
        web = Path(web_root).resolve() if web_root is not None else WEB_ROOT
        openings = OpeningIndex(Path(openings_dir).expanduser()) if openings_dir is not None else OpeningIndex()
        puzzles = (
            PuzzleRepository(DATA_ROOT, path=Path(puzzles_path).expanduser())
            if puzzles_path is not None
            else PuzzleRepository(DATA_ROOT)
        )
        token = lichess_token if lichess_token is not None else os.environ.get("LICHESS_TOKEN")
        if offline is None:
            offline = os.environ.get("CHESS_OFFLINE", "").strip().lower() in (
                "1",
                "true",
                "yes",
                "on",
            )
        proxy_kwargs = {
            "transport": proxy_transport,
            "clock": proxy_clock,
            "sleeper": proxy_sleeper,
            "timeout": proxy_timeout,
            "lichess_token": token,
            "chesscom_min_spacing": chesscom_min_spacing,
            "offline": bool(offline),
        }
        if proxy_allowed_hosts is not None:
            proxy_kwargs["allowed_hosts"] = proxy_allowed_hosts
        proxy = ProxyService(store, **proxy_kwargs)
        state = ServerState(
            store, manager, web, hosts, root, openings=openings, puzzles=puzzles, proxy=proxy
        )
    except Exception:
        store.close()
        raise
    try:
        return ChessHTTPServer((host, port), Handler, state)
    except Exception:
        state.close()
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Tempo local/LAN chess trainer server")
    parser.add_argument("--host", default=os.environ.get("CHESS_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("CHESS_PORT", "8791")))
    parser.add_argument(
        "--data-dir",
        default=None,
        help="runtime data directory (default CHESS_DATA_DIR or ~/.local/share/chess-trainer)",
    )
    parser.add_argument("--engine-path", default=None, help="path to Stockfish UCI binary")
    args = parser.parse_args(argv)
    httpd = make_server(
        args.host,
        args.port,
        data_dir=args.data_dir,
        engine_path=args.engine_path,
    )
    def _stop(signum, frame):  # noqa: ARG001 - signal handler signature
        raise KeyboardInterrupt

    for sig_name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _stop)
            except (ValueError, OSError):
                pass
    print(f"Tempo {__version__} listening on http://{args.host}:{args.port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
