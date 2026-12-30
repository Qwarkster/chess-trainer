"""Stockfish-compatible UCI process adapter (stdlib only, fixed argv, no shell).

Responsibilities:
- spawn the engine with ``[binary]`` argv and a minimal environment;
- ``uci`` -> ``uciok`` handshake with timeout, parse ``id name`` and options;
- whitelist and validate ``setoption`` names/values;
- validate FEN and moves with ``server.chess`` before sending ``position``;
- send bounded ``go`` commands, collect ``info`` lines, return ``bestmove``;
- stop/cancel, 60 s go timeout then stop -> SIGTERM -> SIGKILL;
- detect crash / CRITICAL ERROR and respawn lazily for the next request.
"""

from __future__ import annotations

import atexit
import os
import queue
import re
import signal
import subprocess
import threading
import time
import weakref
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path

from server.chess import START_FEN, Board
from server.chess.types import IllegalMove, InvalidFen

DEFAULT_HANDSHAKE_TIMEOUT = 10.0
DEFAULT_READY_TIMEOUT = 10.0
DEFAULT_GO_TIMEOUT = 60.0
DEFAULT_STOP_GRACE = 2.0
DEFAULT_KILL_GRACE = 2.0

MAX_DEPTH = 40
MAX_MOVETIME_MS = 60000
MAX_NODES = 10**12
MAX_CLOCK_MS = 86_400_000
MAX_INCREMENT_MS = 3_600_000
MAX_MOVES = 1024

# Option whitelist: name -> (kind, min, max)
OPTION_RULES: dict[str, tuple[str, int | None, int | None]] = {
    "Skill Level": ("int", 0, 20),
    "UCI_LimitStrength": ("bool", None, None),
    "UCI_Elo": ("int", 1320, 3190),
    "Threads": ("int", 1, 2),
    "Hash": ("int", 1, 256),
    "MultiPV": ("int", 1, 5),
    "UCI_ShowWDL": ("bool", None, None),
    "Move Overhead": ("int", 0, 5000),
}

_UCI_MOVE_RE = re.compile(r"^[a-h][1-8][a-h][1-8][qrbn]?$")

# Track live engines so interpreter shutdown reaps any child still attached.
_LIVE_ENGINES: "weakref.WeakSet[UCIEngine]" = weakref.WeakSet()


def _atexit_quit() -> None:
    for engine in list(_LIVE_ENGINES):
        try:
            engine.quit()
        except Exception:  # noqa: BLE001 - best effort shutdown
            pass


atexit.register(_atexit_quit)


def _signal_process(proc: subprocess.Popen, sig: int) -> None:
    """Signal the engine process group (engine is a session leader on POSIX)."""
    if os.name == "posix":
        try:
            pgid = os.getpgid(proc.pid)
            if pgid == proc.pid:
                os.killpg(pgid, sig)
                return
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        if sig == signal.SIGKILL:
            proc.kill()
        else:
            proc.terminate()
    except OSError:
        pass


class EngineError(RuntimeError):
    """Base class for engine adapter failures."""


class EngineUnavailableError(EngineError):
    """The engine binary is missing or cannot be spawned."""


class EngineStartError(EngineError):
    """Handshake/startup failed."""


class EngineHandshakeTimeout(EngineStartError):
    """The engine did not answer ``uci`` with ``uciok`` in time."""


class EngineProtocolError(EngineError):
    """Unexpected UCI exchange (e.g. missing readyok)."""


class EngineOptionError(EngineError):
    """A UCI option or search limit is not in the whitelist/range."""


class EngineTimeoutError(EngineError):
    """A search exceeded its ``go`` timeout."""

    def __init__(self, message: str, *, killed: bool = False, bestmove: str | None = None) -> None:
        super().__init__(message)
        self.killed = killed
        self.bestmove = bestmove


class EngineCrashError(EngineError):
    """The engine exited or reported a critical error during a request."""


class EngineProcessExited(EngineCrashError):
    """The engine process exited/closed stdout."""

    def __init__(self, message: str, *, returncode: int | None = None) -> None:
        super().__init__(message)
        self.returncode = returncode


@dataclass
class SearchResult:
    bestmove: str | None
    ponder: str | None
    infos: list[dict] = field(default_factory=list)
    last_info: dict | None = None
    elapsed_ms: float = 0.0
    cancelled: bool = False


def validate_option(name: str, value) -> str:
    """Validate a whitelisted UCI option and return the text for ``setoption``."""
    if not isinstance(name, str) or name not in OPTION_RULES:
        raise EngineOptionError(f"option not whitelisted: {name!r}")
    kind, low, high = OPTION_RULES[name]
    if kind == "bool":
        if isinstance(value, bool):
            return "true" if value else "false"
        if isinstance(value, str) and value.strip().lower() in ("true", "false"):
            return value.strip().lower()
        raise EngineOptionError(f"{name} must be a boolean")
    if isinstance(value, bool):
        raise EngineOptionError(f"{name} must be an integer")
    if isinstance(value, int):
        number = value
    elif isinstance(value, str) and re.fullmatch(r"-?\d+", value.strip()):
        number = int(value.strip())
    else:
        raise EngineOptionError(f"{name} must be an integer")
    assert low is not None and high is not None
    if number < low or number > high:
        raise EngineOptionError(f"{name} must be in {low}..{high}, got {number}")
    return str(number)


def _require_int(name: str, value, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise EngineOptionError(f"{name} must be an integer")
    if value < low or value > high:
        raise EngineOptionError(f"{name} must be in {low}..{high}, got {value}")
    return value


def build_go_command(limits: dict) -> str:
    """Validate go limits and build the UCI ``go`` command string."""
    if not isinstance(limits, dict):
        raise EngineOptionError("go limits must be a mapping")
    allowed = {
        "depth",
        "nodes",
        "movetime_ms",
        "wtime_ms",
        "btime_ms",
        "winc_ms",
        "binc_ms",
        "movestogo",
    }
    unknown = set(limits) - allowed
    if unknown:
        raise EngineOptionError(f"unsupported go limit(s): {sorted(unknown)}")
    parts: list[str] = ["go"]
    if "depth" in limits:
        parts += ["depth", str(_require_int("depth", limits["depth"], 1, MAX_DEPTH))]
    if "nodes" in limits:
        parts += ["nodes", str(_require_int("nodes", limits["nodes"], 1, MAX_NODES))]
    if "movetime_ms" in limits:
        parts += [
            "movetime",
            str(_require_int("movetime_ms", limits["movetime_ms"], 1, MAX_MOVETIME_MS)),
        ]
    clock_keys = ("wtime_ms", "btime_ms", "winc_ms", "binc_ms", "movestogo")
    if any(k in limits for k in clock_keys):
        if "wtime_ms" not in limits or "btime_ms" not in limits:
            raise EngineOptionError("time_control requires wtime_ms and btime_ms")
        wtime = _require_int("wtime_ms", limits["wtime_ms"], 0, MAX_CLOCK_MS)
        btime = _require_int("btime_ms", limits["btime_ms"], 0, MAX_CLOCK_MS)
        winc = _require_int("winc_ms", limits.get("winc_ms", 0), 0, MAX_INCREMENT_MS)
        binc = _require_int("binc_ms", limits.get("binc_ms", 0), 0, MAX_INCREMENT_MS)
        parts += ["wtime", str(wtime), "btime", str(btime), "winc", str(winc), "binc", str(binc)]
        if "movestogo" in limits:
            parts += ["movestogo", str(_require_int("movestogo", limits["movestogo"], 1, 1000))]
    if len(parts) == 1:
        raise EngineOptionError("at least one go limit is required")
    return " ".join(parts)


def validate_position(fen: str | None, moves: list[str] | None) -> tuple[str, Board]:
    """Validate FEN + UCI moves via rules; return (position command, final board)."""
    if fen is None:
        board = Board(START_FEN)
        use_startpos = True
    else:
        if not isinstance(fen, str):
            raise InvalidFen("fen must be a string")
        board = Board.from_fen(fen)
        use_startpos = board.fen() == START_FEN
    if moves is None:
        moves = []
    if not isinstance(moves, list):
        raise EngineOptionError("moves must be a list of UCI strings")
    if len(moves) > MAX_MOVES:
        raise EngineOptionError(f"too many moves (limit {MAX_MOVES})")
    uci_tokens: list[str] = []
    for index, item in enumerate(moves):
        if not isinstance(item, str):
            raise IllegalMove(f"move {index} is not a string")
        if "\n" in item or "\r" in item:
            raise IllegalMove(f"newline in move {item!r}")
        move = board.parse_uci(item)
        board.push(move)
        uci_tokens.append(move.uci)
    if use_startpos:
        command = "position startpos"
    else:
        command = "position fen " + board_base_fen(fen)
    if uci_tokens:
        command += " moves " + " ".join(uci_tokens)
    return command, board


def board_base_fen(fen: str | None) -> str:
    if fen is None:
        return START_FEN
    return Board.from_fen(fen).fen()


def parse_info_line(line: str) -> dict | None:
    """Parse a UCI ``info`` line into the structured line schema (or None)."""
    if not line.startswith("info"):
        return None
    if line.startswith("info string"):
        text = line[len("info string") :].strip()
        return {"string": text}
    tokens = line.split()
    info: dict = {}
    i = 1
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if tok in ("depth", "seldepth", "multipv", "nodes", "nps", "hashfull", "tbhits", "time", "currmovenumber"):
            if i + 1 < n and tokens[i + 1].lstrip("-").isdigit():
                info[tok] = int(tokens[i + 1])
                i += 2
                continue
            i += 1
        elif tok == "score":
            if i + 2 < n and tokens[i + 1] in ("cp", "mate") and tokens[i + 2].lstrip("-").isdigit():
                score: dict = {"type": tokens[i + 1], "value": int(tokens[i + 2])}
                j = i + 3
                if j < n and tokens[j] in ("lowerbound", "upperbound"):
                    score["bound"] = tokens[j]
                    j += 1
                info["score"] = score
                i = j
                continue
            i += 1
        elif tok == "wdl":
            if i + 3 < n and all(tokens[i + k].lstrip("-").isdigit() for k in (1, 2, 3)):
                info["wdl"] = [int(tokens[i + 1]), int(tokens[i + 2]), int(tokens[i + 3])]
                i += 4
                continue
            i += 1
        elif tok == "pv":
            pv = []
            for candidate in tokens[i + 1 :]:
                if _UCI_MOVE_RE.match(candidate):
                    pv.append(candidate)
                else:
                    break
            info["pv"] = pv
            break
        elif tok == "currmove":
            if i + 1 < n:
                info["currmove"] = tokens[i + 1]
                i += 2
                continue
            i += 1
        else:
            i += 1
    if "string" in info:
        return info
    return info or None


def parse_bestmove_line(line: str) -> tuple[str | None, str | None]:
    tokens = line.split()
    best: str | None = None
    ponder: str | None = None
    if len(tokens) >= 2:
        if tokens[1] not in ("(none)", "0000", "null"):
            best = tokens[1]
    for idx, tok in enumerate(tokens[:-1]):
        if tok == "ponder" and idx + 1 < len(tokens):
            if tokens[idx + 1] not in ("(none)", "0000", "null"):
                ponder = tokens[idx + 1]
    return best, ponder


class UCIEngine:
    """One UCI engine subprocess with synchronous request handling."""

    def __init__(
        self,
        binary: str | os.PathLike[str],
        *,
        env: dict[str, str] | None = None,
        defaults: dict | None = None,
        handshake_timeout: float = DEFAULT_HANDSHAKE_TIMEOUT,
        ready_timeout: float = DEFAULT_READY_TIMEOUT,
        go_timeout: float = DEFAULT_GO_TIMEOUT,
        stop_grace: float = DEFAULT_STOP_GRACE,
        kill_grace: float = DEFAULT_KILL_GRACE,
    ) -> None:
        self.binary = Path(binary)
        self.extra_env = dict(env or {})
        self.defaults = dict(defaults or {})
        self.handshake_timeout = handshake_timeout
        self.ready_timeout = ready_timeout
        self.go_timeout = go_timeout
        self.stop_grace = stop_grace
        self.kill_grace = kill_grace

        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue = queue.Queue()
        self._stderr: deque[str] = deque(maxlen=40)
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._write_lock = threading.RLock()
        self._start_lock = threading.RLock()
        self._search_lock = threading.Lock()
        self.name: str | None = None
        self.options: dict[str, str] = {}
        self.option_values: dict[str, str] = {}
        self.restarts = 0
        self._started_once = False
        self._last_error: str | None = None

    # ------------------------------------------------------------ lifecycle
    @property
    def alive(self) -> bool:
        proc = self._proc
        return proc is not None and proc.poll() is None

    def _spawn(self) -> subprocess.Popen:
        if not self.binary.is_file():
            raise EngineUnavailableError(f"engine binary not found: {self.binary}")
        if not os.access(self.binary, os.X_OK):
            raise EngineUnavailableError(f"engine binary is not executable: {self.binary}")
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "LC_ALL": "C",
            "LANG": "C",
        }
        env.update(self.extra_env)
        try:
            proc = subprocess.Popen(
                [str(self.binary)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                env=env,
                cwd="/" if os.path.isdir("/") else None,
                shell=False,
                start_new_session=(os.name == "posix"),
            )
        except OSError as exc:
            raise EngineUnavailableError(f"cannot spawn engine {self.binary}: {exc}") from exc
        self._proc = proc
        _LIVE_ENGINES.add(self)
        self._lines = queue.Queue()
        self._stderr = deque(maxlen=40)
        self._reader_thread = threading.Thread(
            target=self._reader_loop, args=(proc,), name="uci-reader", daemon=True
        )
        self._reader_thread.start()
        self._stderr_thread = threading.Thread(
            target=self._stderr_loop, args=(proc,), name="uci-stderr", daemon=True
        )
        self._stderr_thread.start()
        return proc

    def _reader_loop(self, proc: subprocess.Popen) -> None:
        lines = self._lines
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.put(line.rstrip("\r\n"))
        except (ValueError, OSError):
            pass
        finally:
            try:
                if proc.stdout is not None:
                    proc.stdout.close()
            except OSError:
                pass
            lines.put(None)

    def _stderr_loop(self, proc: subprocess.Popen) -> None:
        try:
            assert proc.stderr is not None
            for line in proc.stderr:
                text = line.strip()
                if text:
                    self._stderr.append(text)
        except (ValueError, OSError):
            pass
        finally:
            try:
                if proc.stderr is not None:
                    proc.stderr.close()
            except OSError:
                pass

    def _read_line(self, deadline: float, poll: float | None = None) -> str:
        """Read one line before ``deadline``; raise queue.Empty on poll expiry."""
        q = self._lines
        while True:
            now = time.monotonic()
            if now >= deadline:
                if poll is not None:
                    raise queue.Empty
                raise queue.Empty
            wait = deadline - now
            if poll is not None:
                wait = min(wait, poll)
            try:
                item = q.get(timeout=wait)
            except queue.Empty:
                if time.monotonic() >= deadline:
                    raise
                if poll is not None:
                    raise
                continue
            if item is None:
                proc = self._proc
                code = proc.poll() if proc is not None else None
                stderr = self._stderr[-1] if self._stderr else ""
                raise EngineProcessExited(
                    f"engine exited unexpectedly (returncode={code}){': ' + stderr if stderr else ''}",
                    returncode=code,
                )
            return item

    def _write_line(self, command: str) -> None:
        if not isinstance(command, str) or any(ch in command for ch in ("\n", "\r", "\x00")):
            raise EngineProtocolError("UCI command contains a newline or control character")
        with self._write_lock:
            proc = self._proc
            if proc is None or proc.poll() is not None or proc.stdin is None:
                raise EngineProcessExited("engine is not running")
            try:
                proc.stdin.write(command + "\n")
                proc.stdin.flush()
            except (BrokenPipeError, OSError) as exc:
                raise EngineProcessExited(f"cannot write to engine: {exc}") from exc

    def start(self) -> None:
        """Spawn the engine and perform the uci -> uciok / isready handshake."""
        with self._start_lock:
            if self.alive:
                return
            self._cleanup_dead()
            self._spawn()
            try:
                self._write_line("uci")
                deadline = time.monotonic() + self.handshake_timeout
                name: str | None = None
                options: dict[str, str] = {}
                while True:
                    try:
                        line = self._read_line(deadline)
                    except queue.Empty as exc:
                        raise EngineHandshakeTimeout(
                            f"engine did not answer uci with uciok within {self.handshake_timeout}s"
                        ) from exc
                    if line == "uciok":
                        break
                    if line.startswith("id name "):
                        name = line[len("id name ") :].strip()
                    elif line.startswith("id author "):
                        pass
                    elif line.startswith("option name "):
                        raw = line[len("option name ") :]
                        opt_name = raw.split(" type ", 1)[0].strip()
                        if opt_name:
                            options[opt_name] = raw.strip()
                self.name = name or "unknown"
                self.options = options
                self._write_line("isready")
                self._wait_token("readyok", self.ready_timeout)
                for opt_name, opt_value in self.defaults.items():
                    self.set_option(opt_name, opt_value)
                if self.defaults:
                    self.isready(self.ready_timeout)
                if self._started_once:
                    self.restarts += 1
                else:
                    self._started_once = True
                self._last_error = None
            except Exception as exc:
                self._last_error = str(exc)
                self._force_stop()
                raise

    def _wait_token(self, token: str, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while True:
            try:
                line = self._read_line(deadline)
            except queue.Empty as exc:
                raise EngineProtocolError(f"engine did not answer {token!r} within {timeout}s") from exc
            if line == token:
                return
            if line.startswith("info string CRITICAL ERROR"):
                raise EngineCrashError(line)

    def _ensure_started(self) -> None:
        if not self.alive:
            self.start()

    def _drain_queue(self) -> None:
        while True:
            try:
                item = self._lines.get_nowait()
            except queue.Empty:
                return
            if item is None:
                self._lines.put(None)
                return

    def _close_pipes(self, proc: subprocess.Popen | None) -> None:
        if proc is None:
            return
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            try:
                if stream is not None and not stream.closed:
                    stream.close()
            except OSError:
                pass

    def _kill_and_wait(self, proc: subprocess.Popen, term_grace: float | None = None) -> None:
        wait_term = self.kill_grace if term_grace is None else term_grace
        if proc.poll() is None:
            _signal_process(proc, signal.SIGTERM)
            try:
                proc.wait(timeout=wait_term)
            except subprocess.TimeoutExpired:
                _signal_process(proc, signal.SIGKILL)
                try:
                    proc.wait(timeout=wait_term)
                except subprocess.TimeoutExpired:
                    pass
        self._close_pipes(proc)

    def _cleanup_dead(self) -> None:
        proc = self._proc
        if proc is not None:
            if proc.poll() is None:
                self._kill_and_wait(proc)
            else:
                self._close_pipes(proc)
        self._proc = None
        reader = self._reader_thread
        if reader is not None and reader is not threading.current_thread():
            reader.join(timeout=0.5)
        stderr_thread = self._stderr_thread
        if stderr_thread is not None and stderr_thread is not threading.current_thread():
            stderr_thread.join(timeout=0.5)
        self._reader_thread = None
        self._stderr_thread = None

    def _force_stop(self) -> None:
        self._cleanup_dead()

    # ------------------------------------------------------------- options
    def set_option(self, name: str, value) -> None:
        formatted = validate_option(name, value)
        self._ensure_started()
        self._write_line(f"setoption name {name} value {formatted}")
        self.option_values[name] = formatted

    def set_options(self, options: dict) -> None:
        if not options:
            return
        formatted = {name: validate_option(name, value) for name, value in options.items()}
        self._ensure_started()
        for name, value in formatted.items():
            self._write_line(f"setoption name {name} value {value}")
            self.option_values[name] = value

    def isready(self, timeout: float | None = None) -> None:
        self._ensure_started()
        self._drain_queue()
        self._write_line("isready")
        self._wait_token("readyok", self.ready_timeout if timeout is None else timeout)

    def new_game(self) -> None:
        self._ensure_started()
        self._write_line("ucinewgame")
        self.isready()

    # ------------------------------------------------------------ searches
    def position(self, fen: str | None = None, moves: list[str] | None = None) -> Board:
        command, board = validate_position(fen, moves)
        self._ensure_started()
        self._write_line(command)
        return board

    def search(
        self,
        limits: dict,
        *,
        on_info=None,
        cancel_event: threading.Event | None = None,
    ) -> SearchResult:
        command = build_go_command(limits)
        with self._search_lock:
            self._ensure_started()
            if cancel_event is not None and cancel_event.is_set():
                return SearchResult(None, None, [], None, 0.0, cancelled=True)
            self._drain_queue()
            started = time.monotonic()
            self._write_line(command)
            deadline = started + self.go_timeout
            infos: list[dict] = []
            last_info: dict | None = None
            stop_sent = False
            while True:
                if cancel_event is not None and cancel_event.is_set() and not stop_sent:
                    try:
                        self._write_line("stop")
                    except EngineError:
                        pass
                    stop_sent = True
                now = time.monotonic()
                if now >= deadline:
                    return self._handle_go_timeout(infos, last_info, started)
                poll = 0.05 if (cancel_event is not None and not stop_sent) else None
                try:
                    line = self._read_line(min(deadline, now + poll) if poll else deadline, poll=poll)
                except queue.Empty:
                    if poll is not None and time.monotonic() < deadline:
                        continue
                    return self._handle_go_timeout(infos, last_info, started)
                except EngineProcessExited as exc:
                    self._last_error = str(exc)
                    self._force_stop()
                    raise
                if line.startswith("info string CRITICAL ERROR"):
                    self._last_error = line
                    self._force_stop()
                    raise EngineCrashError(line)
                if line.startswith("info "):
                    parsed = parse_info_line(line)
                    if parsed is not None and "string" not in parsed:
                        infos.append(parsed)
                        last_info = parsed
                        if on_info is not None:
                            on_info(parsed)
                elif line.startswith("bestmove"):
                    best, ponder = parse_bestmove_line(line)
                    elapsed_ms = round((time.monotonic() - started) * 1000.0, 3)
                    return SearchResult(
                        best,
                        ponder,
                        infos,
                        last_info,
                        elapsed_ms,
                        cancelled=bool(stop_sent),
                    )

    def _handle_go_timeout(
        self, infos: list[dict], last_info: dict | None, started: float
    ) -> SearchResult:
        elapsed_ms = round((time.monotonic() - started) * 1000.0, 3)
        try:
            self._write_line("stop")
        except EngineError:
            pass
        stop_deadline = time.monotonic() + self.stop_grace
        bestmove: str | None = None
        while True:
            try:
                line = self._read_line(stop_deadline)
            except (queue.Empty, EngineCrashError):
                break
            if line.startswith("bestmove"):
                bestmove, _ = parse_bestmove_line(line)
                break
        if bestmove is not None:
            raise EngineTimeoutError(
                f"engine exceeded go timeout {self.go_timeout}s (stopped gracefully)",
                killed=False,
                bestmove=bestmove,
            )
        # Engine ignored stop: SIGTERM then SIGKILL.
        proc = self._proc
        if proc is not None and proc.poll() is None:
            _signal_process(proc, signal.SIGTERM)
            try:
                proc.wait(timeout=self.stop_grace)
            except subprocess.TimeoutExpired:
                _signal_process(proc, signal.SIGKILL)
                try:
                    proc.wait(timeout=self.kill_grace)
                except subprocess.TimeoutExpired:
                    pass
        self._cleanup_dead()
        self._last_error = "go timeout; engine killed"
        raise EngineTimeoutError(
            f"engine exceeded go timeout {self.go_timeout}s; killed (SIGTERM/SIGKILL)",
            killed=True,
        )

    def stop(self) -> bool:
        """Request search stop (thread-safe; safe to call while ``search`` blocks)."""
        proc = self._proc
        if proc is None or proc.poll() is not None:
            return False
        try:
            self._write_line("stop")
            return True
        except EngineError:
            return False

    def quit(self) -> None:
        with self._start_lock:
            proc = self._proc
            if proc is None:
                _LIVE_ENGINES.discard(self)
                return
            if proc.poll() is None:
                try:
                    self._write_line("quit")
                except EngineError:
                    pass
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    self._kill_and_wait(proc, term_grace=1.0)
            self._cleanup_dead()
            self._lines = queue.Queue()
            _LIVE_ENGINES.discard(self)

    def __enter__(self) -> "UCIEngine":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.quit()

    def health(self) -> dict:
        proc = self._proc
        return {
            "binary": str(self.binary),
            "available": self.binary.is_file() and os.access(self.binary, os.X_OK),
            "name": self.name,
            "alive": self.alive,
            "pid": proc.pid if proc is not None and self.alive else None,
            "process_group": os.name == "posix",
            "restarts": self.restarts,
            "error": self._last_error,
        }
