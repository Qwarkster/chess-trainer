"""Engine pools (play + analysis), FIFO queues and analysis job streams."""

from __future__ import annotations

import concurrent.futures
import os
import queue
import threading
import time
import uuid
from pathlib import Path

from server.chess import START_FEN, Board
from server.chess.types import IllegalMove

from .uci import (
    DEFAULT_GO_TIMEOUT,
    DEFAULT_HANDSHAKE_TIMEOUT,
    DEFAULT_STOP_GRACE,
    MAX_DEPTH,
    MAX_MOVETIME_MS,
    MAX_NODES,
    EngineError,
    EngineOptionError,
    EngineTimeoutError,
    EngineUnavailableError,
    UCIEngine,
    build_go_command,
    validate_position,
)

DEFAULT_PLAY_DEPTH = 12
DEFAULT_ANALYSIS_DEPTH = 18
DEFAULT_PLAY_QUEUE = 4
DEFAULT_ANALYSIS_QUEUE = 4
MAX_POOL_QUEUE = 64
MAX_ANALYSIS_JOBS = 256
MAX_ANALYSIS_EVENTS = 8192

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENGINE_PATH = ROOT / "vendor" / "stockfish" / "stockfish"


class EngineBusyError(EngineError):
    """A pool's FIFO queue is full; reject with HTTP 429."""


class GameOverError(EngineError):
    """The position has no legal moves / is finished; no engine move requested."""


def _int_value(name: str, value, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise EngineOptionError(f"{name} must be an integer")
    if value < low or value > high:
        raise EngineOptionError(f"{name} must be in {low}..{high}, got {value}")
    return value


def _bool_value(name: str, value) -> bool:
    if not isinstance(value, bool):
        raise EngineOptionError(f"{name} must be a boolean")
    return value


class _EnginePool:
    """Single FIFO worker owning one persistent UCIEngine."""

    def __init__(self, name: str, factory, max_queue: int) -> None:
        if isinstance(max_queue, bool) or not isinstance(max_queue, int) or max_queue < 1 or max_queue > MAX_POOL_QUEUE:
            raise EngineOptionError(f"{name} queue size must be an integer in 1..{MAX_POOL_QUEUE}")
        self.name = name
        self.factory = factory
        self.max_queue = max_queue
        self._queue: queue.Queue = queue.Queue(maxsize=max_queue)
        self._lock = threading.Lock()
        self._engine: UCIEngine | None = None
        self._active_engine: UCIEngine | None = None
        self._busy = False
        self._closed = False
        self._stats = {
            "submitted": 0,
            "completed": 0,
            "failed": 0,
            "cancelled": 0,
            "rejected": 0,
            "total_ms": 0.0,
            "last_ms": None,
        }
        self._worker = threading.Thread(target=self._run, name=f"engine-pool-{name}", daemon=True)
        self._worker.start()

    def submit(self, fn, *args, **kwargs) -> concurrent.futures.Future:
        future: concurrent.futures.Future = concurrent.futures.Future()
        with self._lock:
            if self._closed:
                raise EngineUnavailableError("engine pool is closed")
            try:
                self._queue.put_nowait((future, fn, args, kwargs))
            except queue.Full as exc:
                self._stats["rejected"] += 1
                raise EngineBusyError(f"{self.name} engine queue is full (limit {self.max_queue})") from exc
            self._stats["submitted"] += 1
        return future

    def _record(self, key: str, elapsed_ms: float | None = None) -> None:
        with self._lock:
            self._stats[key] += 1
            if elapsed_ms is not None:
                self._stats["last_ms"] = round(elapsed_ms, 1)
                self._stats["total_ms"] += elapsed_ms

    def _run(self) -> None:
        while True:
            try:
                item = self._queue.get(timeout=0.2)
            except queue.Empty:
                if self._closed:
                    return
                continue
            if item is None:
                self._queue.task_done()
                return
            future, fn, args, kwargs = item
            started = time.monotonic()
            try:
                if future.cancelled():
                    self._record("cancelled")
                    continue
                engine = self._engine
                if engine is None:
                    engine = self.factory()
                    self._engine = engine
                with self._lock:
                    self._active_engine = engine
                    self._busy = True
                result = fn(engine, *args, **kwargs)
                elapsed_ms = (time.monotonic() - started) * 1000.0
                if future.cancelled():
                    self._record("cancelled", elapsed_ms)
                else:
                    future.set_result(result)
                    self._record("completed", elapsed_ms)
            except BaseException as exc:  # noqa: BLE001 - delivered to caller
                elapsed_ms = (time.monotonic() - started) * 1000.0
                self._record("failed", elapsed_ms)
                if not future.cancelled():
                    future.set_exception(exc)
            finally:
                with self._lock:
                    self._active_engine = None
                    self._busy = False
                self._queue.task_done()

    def stop_active(self) -> None:
        with self._lock:
            engine = self._active_engine
        if engine is not None:
            engine.stop()

    def health(self) -> dict:
        with self._lock:
            engine = self._engine
            busy = self._busy
            stats = dict(self._stats)
            engine_snapshot = engine.health() if engine is not None else None
            stats["avg_ms"] = (
                round(stats["total_ms"] / stats["completed"], 1)
                if stats["completed"]
                else None
            )
            stats.pop("total_ms", None)
        return {
            "pool": self.name,
            "max_queue": self.max_queue,
            "queued": self._queue.qsize(),
            "busy": busy,
            "worker_alive": self._worker.is_alive(),
            "engine": engine_snapshot,
            "stats": stats,
        }

    def _drain_pending(self) -> None:
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                return
            if item is None:
                continue
            future = item[0]
            if not future.done():
                future.set_exception(EngineUnavailableError("engine pool closed"))
            self._queue.task_done()

    def close(self) -> None:
        with self._lock:
            if self._closed and not self._worker.is_alive():
                return
            self._closed = True
        self._drain_pending()
        self.stop_active()
        engine = self._engine
        # Give a graceful stop a moment; then quit the engine to unblock any
        # in-flight search before waiting for the worker to exit.
        self._worker.join(timeout=1.5)
        if engine is not None:
            try:
                engine.quit()
            except Exception:  # noqa: BLE001 - best effort shutdown
                pass
        self._worker.join(timeout=3.0)
        if engine is not None and engine.alive:
            try:
                engine.quit()
            except Exception:  # noqa: BLE001 - best effort shutdown
                pass
        self._drain_pending()


class AnalysisJob:
    """An analysis request with a replayable event stream (info/bestmove/error)."""

    def __init__(
        self,
        analysis_id: str,
        params: dict,
        *,
        max_events: int = MAX_ANALYSIS_EVENTS,
    ) -> None:
        self.id = analysis_id
        self.params = params
        self.events: list[dict] = []
        self.max_events = max(1, int(max_events))
        self._event_offset = 0
        self.dropped_events = 0
        self.done = False
        self.cancelled = False
        self.created_at = time.monotonic()
        self._cond = threading.Condition()
        self._cancel_event = threading.Event()
        self._state = "queued"
        self._engine: UCIEngine | None = None

    @property
    def cancel_event(self) -> threading.Event:
        return self._cancel_event

    def is_done(self) -> bool:
        with self._cond:
            return self.done

    def mark_running(self, engine: UCIEngine) -> None:
        with self._cond:
            self._state = "running"
            self._engine = engine

    def _trim_events_locked(self) -> None:
        overflow = len(self.events) - self.max_events
        if overflow > 0:
            del self.events[:overflow]
            self._event_offset += overflow
            self.dropped_events += overflow

    def publish(self, event: dict) -> None:
        with self._cond:
            if self.done:
                return
            self.events.append(event)
            self._trim_events_locked()
            if event.get("type") in ("bestmove", "error"):
                self.done = True
            self._cond.notify_all()

    def cancel(self) -> bool:
        with self._cond:
            if self.done:
                return False
            self.cancelled = True
            self._cancel_event.set()
            engine = self._engine
            if self._state != "running":
                self.events.append(
                    {"type": "error", "code": "cancelled", "message": "analysis cancelled"}
                )
                self._trim_events_locked()
                self.done = True
                self._cond.notify_all()
                return True
            self._cond.notify_all()
        if engine is not None:
            engine.stop()
        return True

    def iter_events(self):
        idx = 0
        while True:
            with self._cond:
                if idx < self._event_offset:
                    idx = self._event_offset
                while idx >= self._event_offset + len(self.events) and not self.done:
                    self._cond.wait(timeout=1.0)
                    if idx < self._event_offset:
                        idx = self._event_offset
                if idx < self._event_offset + len(self.events):
                    event = self.events[idx - self._event_offset]
                    idx += 1
                elif self.done:
                    return
                else:
                    continue
            yield event

    def wait_done(self, timeout: float | None = None) -> bool:
        with self._cond:
            return self._cond.wait_for(lambda: self.done, timeout=timeout)


class EngineManager:
    """Owns the play and analysis engine pools for one server instance."""

    def __init__(
        self,
        binary: str | os.PathLike[str] | None = None,
        *,
        threads: int = 2,
        hash_mb: int = 128,
        env: dict[str, str] | None = None,
        play_queue: int = DEFAULT_PLAY_QUEUE,
        analysis_queue: int = DEFAULT_ANALYSIS_QUEUE,
        go_timeout: float = DEFAULT_GO_TIMEOUT,
        handshake_timeout: float = DEFAULT_HANDSHAKE_TIMEOUT,
        stop_grace: float = DEFAULT_STOP_GRACE,
    ) -> None:
        self.binary = Path(binary) if binary is not None else self._default_binary()
        self.threads = _int_value("Threads", int(threads), 1, 2)
        self.hash_mb = _int_value("Hash", int(hash_mb), 1, 256)
        self.engine_env = dict(env or {})
        self.go_timeout = float(go_timeout)
        self.handshake_timeout = float(handshake_timeout)
        self.stop_grace = float(stop_grace)
        self._analyses: dict[str, AnalysisJob] = {}
        self._analyses_lock = threading.Lock()
        self._closed = False

        self._play_pool = _EnginePool("play", self._make_engine, play_queue)
        self._analysis_pool = _EnginePool("analysis", self._make_engine, analysis_queue)

    @staticmethod
    def _default_binary() -> Path:
        override = os.environ.get("CHESS_ENGINE_PATH")
        if override:
            return Path(override).expanduser()
        return DEFAULT_ENGINE_PATH

    def _make_engine(self) -> UCIEngine:
        return UCIEngine(
            self.binary,
            env=self.engine_env,
            defaults={
                "Threads": self.threads,
                "Hash": self.hash_mb,
                "UCI_ShowWDL": True,
                "Move Overhead": 0,
            },
            handshake_timeout=self.handshake_timeout,
            go_timeout=self.go_timeout,
            stop_grace=self.stop_grace,
        )

    # --------------------------------------------------------------- health
    def available(self) -> bool:
        return self.binary.is_file() and os.access(self.binary, os.X_OK)

    def health(self) -> dict:
        play = self._play_pool.health()
        analysis = self._analysis_pool.health()
        available = self.available()
        engines = [p["engine"] for p in (play, analysis) if p.get("engine")]
        restarts = sum(int(e.get("restarts", 0)) for e in engines)
        name = next((e.get("name") for e in engines if e.get("name")), None)
        error = None if available else "binary_missing"
        if not error:
            for engine_health in engines:
                if engine_health.get("error"):
                    error = engine_health["error"]
                    break
        with self._analyses_lock:
            active_jobs = sum(1 for job in self._analyses.values() if not job.is_done())
            tracked_jobs = len(self._analyses)
        return {
            "ok": available,
            "available": available,
            "binary": str(self.binary),
            "name": name,
            "threads": self.threads,
            "hash_mb": self.hash_mb,
            "restarts": restarts,
            "error": error,
            "limits": {
                "threads_max": 2,
                "hash_mb_max": 256,
                "play_queue": self._play_pool.max_queue,
                "analysis_queue": self._analysis_pool.max_queue,
                "max_analysis_jobs": MAX_ANALYSIS_JOBS,
                "max_analysis_events": MAX_ANALYSIS_EVENTS,
            },
            "analysis_jobs": {"active": active_jobs, "tracked": tracked_jobs},
            "pools": {"play": play, "analysis": analysis},
        }

    # ----------------------------------------------------------------- play
    def play(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise EngineOptionError("request body must be a JSON object")
        fen = payload.get("fen")
        moves = payload.get("moves")
        _command, board = validate_position(fen, moves)
        if board.outcome() is not None:
            raise GameOverError(f"position is finished: {board.outcome().reason}")

        level = payload.get("level")
        if not isinstance(level, dict):
            raise EngineOptionError("level must be an object with mode and value")
        mode = level.get("mode")
        if mode not in ("skill", "elo"):
            raise EngineOptionError("level.mode must be 'skill' or 'elo'")
        if "value" not in level:
            raise EngineOptionError("level.value is required")
        if mode == "skill":
            value = _int_value("level.value", level["value"], 0, 20)
            strength_options = {"UCI_LimitStrength": False, "Skill Level": value}
        else:
            value = _int_value("level.value", level["value"], 1320, 3190)
            strength_options = {"UCI_LimitStrength": True, "UCI_Elo": value}

        move_overhead = _int_value("move_overhead_ms", payload.get("move_overhead_ms", 0), 0, 5000)

        time_control = payload.get("time_control")
        if time_control is None:
            limits = {"depth": DEFAULT_PLAY_DEPTH}
        else:
            if not isinstance(time_control, dict):
                raise EngineOptionError("time_control must be an object")
            if "wtime_ms" not in time_control or "btime_ms" not in time_control:
                raise EngineOptionError("time_control requires wtime_ms and btime_ms")
            limits = {
                "wtime_ms": _int_value("wtime_ms", time_control["wtime_ms"], 0, 86_400_000),
                "btime_ms": _int_value("btime_ms", time_control["btime_ms"], 0, 86_400_000),
                "winc_ms": _int_value("winc_ms", time_control.get("winc_ms", 0), 0, 3_600_000),
                "binc_ms": _int_value("binc_ms", time_control.get("binc_ms", 0), 0, 3_600_000),
            }
            if "movestogo" in time_control and time_control["movestogo"] is not None:
                limits["movestogo"] = _int_value("movestogo", time_control["movestogo"], 1, 1000)
        build_go_command(limits)

        def task(engine: UCIEngine) -> dict:
            engine.set_options(
                {
                    "MultiPV": 1,
                    "UCI_ShowWDL": True,
                    "Move Overhead": move_overhead,
                    **strength_options,
                }
            )
            engine.isready()
            board_at_search = engine.position(fen, moves)
            result = engine.search(limits)
            if result.bestmove is None:
                raise EngineError("engine returned no bestmove")
            try:
                move = board_at_search.parse_uci(result.bestmove)
            except IllegalMove as exc:
                raise EngineError(f"engine returned an illegal move: {result.bestmove!r}") from exc
            response = {
                "move": {"uci": move.uci, "san": board_at_search.san(move)},
                "elapsed_ms": round(result.elapsed_ms, 1),
            }
            last = result.last_info or {}
            for key in ("score", "wdl", "depth", "nodes", "nps"):
                if key in last:
                    response[key] = last[key]
            if result.ponder:
                response["ponder"] = result.ponder
            return response

        future = self._play_pool.submit(task)
        return future.result()

    # ------------------------------------------------------------- analysis
    def _validate_analysis(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise EngineOptionError("request body must be a JSON object")
        fen = payload.get("fen")
        moves = payload.get("moves")
        validate_position(fen, moves)
        params: dict = {"fen": fen, "moves": moves}

        multipv = _int_value("multipv", payload.get("multipv", 1), 1, 5)
        params["multipv"] = multipv

        limits: dict = {}
        if "depth" in payload and payload["depth"] is not None:
            limits["depth"] = _int_value("depth", payload["depth"], 1, MAX_DEPTH)
        if "nodes" in payload and payload["nodes"] is not None:
            limits["nodes"] = _int_value("nodes", payload["nodes"], 1, MAX_NODES)
        if "movetime_ms" in payload and payload["movetime_ms"] is not None:
            limits["movetime_ms"] = _int_value(
                "movetime_ms", payload["movetime_ms"], 1, MAX_MOVETIME_MS
            )
        if not limits:
            limits["depth"] = DEFAULT_ANALYSIS_DEPTH
        build_go_command(limits)
        params["limits"] = limits

        show_wdl = _bool_value("show_wdl", payload.get("show_wdl", True))
        options: dict = {"MultiPV": multipv, "UCI_ShowWDL": show_wdl, "Move Overhead": 0}
        limit_strength = payload.get("limit_strength")
        elo = payload.get("elo")
        skill = payload.get("skill")
        if elo is not None:
            elo = _int_value("elo", elo, 1320, 3190)
        if skill is not None:
            skill = _int_value("skill", skill, 0, 20)
        if limit_strength is not None:
            limit_strength = _bool_value("limit_strength", limit_strength)
        if limit_strength is True or elo is not None:
            options["UCI_LimitStrength"] = True
            options["UCI_Elo"] = elo if elo is not None else 1320
        else:
            options["UCI_LimitStrength"] = False
            options["Skill Level"] = skill if skill is not None else 20
        params["options"] = options
        return params

    def start_analysis(self, payload: dict) -> AnalysisJob:
        params = self._validate_analysis(payload)
        analysis_id = uuid.uuid4().hex
        job = AnalysisJob(analysis_id, params)
        with self._analyses_lock:
            self._prune_jobs_locked()
            self._analyses[analysis_id] = job
        try:
            self._analysis_pool.submit(self._analysis_task, job)
        except EngineBusyError:
            with self._analyses_lock:
                self._analyses.pop(analysis_id, None)
            raise
        return job

    def _prune_jobs_locked(self) -> None:
        if len(self._analyses) < MAX_ANALYSIS_JOBS:
            return
        for key in list(self._analyses):
            if len(self._analyses) < MAX_ANALYSIS_JOBS:
                break
            if self._analyses[key].is_done():
                del self._analyses[key]

    def _analysis_task(self, engine: UCIEngine, job: AnalysisJob) -> None:
        if job.is_done():
            return
        job.mark_running(engine)
        params = job.params
        try:
            if job.cancelled:
                job.publish(
                    {"type": "error", "code": "cancelled", "message": "analysis cancelled"}
                )
                return
            engine.set_options(params["options"])
            engine.isready()
            if job.cancelled:
                job.publish(
                    {"type": "error", "code": "cancelled", "message": "analysis cancelled"}
                )
                return
            engine.position(params["fen"], params["moves"])
            result = engine.search(
                params["limits"],
                on_info=lambda info: job.publish({"type": "info", "line": info}),
                cancel_event=job.cancel_event,
            )
            bestmove = result.bestmove
            if bestmove is None and not (job.cancelled or result.cancelled):
                event: dict = {"type": "bestmove", "bestmove": None}
            else:
                event = {"type": "bestmove", "bestmove": bestmove}
                if result.ponder:
                    event["ponder"] = result.ponder
                if job.cancelled or result.cancelled:
                    event["cancelled"] = True
            job.publish(event)
        except EngineTimeoutError as exc:
            job.publish({"type": "error", "code": "engine_timeout", "message": str(exc)})
        except EngineUnavailableError as exc:
            job.publish({"type": "error", "code": "engine_unavailable", "message": str(exc)})
        except EngineError as exc:
            job.publish({"type": "error", "code": "engine_error", "message": str(exc)})
        except Exception as exc:  # noqa: BLE001 - surface stream error
            job.publish({"type": "error", "code": "engine_error", "message": str(exc)})

    def get_analysis(self, analysis_id: str) -> AnalysisJob | None:
        with self._analyses_lock:
            return self._analyses.get(analysis_id)

    def cancel_analysis(self, analysis_id: str) -> bool | None:
        job = self.get_analysis(analysis_id)
        if job is None:
            return None
        if job.cancel():
            return True
        return False

    # ---------------------------------------------------------------- close
    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._play_pool.close()
        finally:
            self._analysis_pool.close()
        with self._analyses_lock:
            jobs = list(self._analyses.values())
        for job in jobs:
            job.publish({"type": "error", "code": "server_closed", "message": "server is shutting down"})
