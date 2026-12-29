"""UCIEngine adapter tests driven by the recorded-UCI fake engine fixture."""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from server.chess.types import IllegalMove, InvalidFen
from server.engine.uci import (
    EngineCrashError,
    EngineHandshakeTimeout,
    EngineOptionError,
    EngineProcessExited,
    EngineTimeoutError,
    UCIEngine,
    build_go_command,
    parse_bestmove_line,
    parse_info_line,
    validate_option,
    validate_position,
)

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "uci" / "fake_engine.py"


class UciEngineFixtureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.log = os.path.join(self.tmp.name, "uci.log")

    def _engine(self, env: dict | None = None, **kwargs) -> UCIEngine:
        merged = {"FAKE_UCI_LOG": self.log}
        merged.update(env or {})
        return UCIEngine(FIXTURE, env=merged, **kwargs)

    def _log_lines(self) -> list[str]:
        if not os.path.exists(self.log):
            return []
        return Path(self.log).read_text(encoding="utf-8").splitlines()

    def test_fixture_is_executable(self) -> None:
        self.assertTrue(FIXTURE.is_file())
        self.assertTrue(os.access(FIXTURE, os.X_OK))

    def test_handshake_parses_name_options_and_applies_defaults(self) -> None:
        engine = self._engine(
            defaults={"Threads": 2, "Hash": 128, "UCI_ShowWDL": True, "Move Overhead": 0}
        )
        self.addCleanup(engine.quit)
        engine.start()
        self.assertTrue(engine.alive)
        self.assertEqual(engine.name, "Fake Stockfish 19")
        for option in (
            "Threads",
            "Hash",
            "MultiPV",
            "Skill Level",
            "UCI_LimitStrength",
            "UCI_Elo",
            "UCI_ShowWDL",
            "Move Overhead",
        ):
            self.assertIn(option, engine.options)
        lines = self._log_lines()
        self.assertEqual(lines[0], "uci")
        self.assertIn("setoption name Threads value 2", lines)
        self.assertIn("setoption name Hash value 128", lines)
        self.assertIn("setoption name UCI_ShowWDL value true", lines)
        self.assertIn("setoption name Move Overhead value 0", lines)
        self.assertIn("isready", lines)

    def test_fixed_argv_no_shell(self) -> None:
        real_popen = __import__("subprocess").Popen
        calls = []

        def spy(*args, **kwargs):
            calls.append((args, kwargs))
            return real_popen(*args, **kwargs)

        engine = self._engine()
        self.addCleanup(engine.quit)
        with mock.patch("server.engine.uci.subprocess.Popen", side_effect=spy):
            engine.start()
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertEqual(argv[0], [str(FIXTURE)])
        self.assertIs(kwargs["shell"], False)

    def test_option_whitelist_validation_and_setoption(self) -> None:
        self.assertEqual(validate_option("Skill Level", 4), "4")
        self.assertEqual(validate_option("UCI_LimitStrength", True), "true")
        self.assertEqual(validate_option("UCI_LimitStrength", "false"), "false")
        self.assertEqual(validate_option("UCI_Elo", 1600), "1600")
        self.assertEqual(validate_option("Threads", 2), "2")
        self.assertEqual(validate_option("Hash", 256), "256")
        self.assertEqual(validate_option("MultiPV", 3), "3")
        self.assertEqual(validate_option("UCI_ShowWDL", False), "false")
        self.assertEqual(validate_option("Move Overhead", 5000), "5000")
        invalid = [
            ("Skill Level", 21),
            ("Skill Level", -1),
            ("Skill Level", True),
            ("Skill Level", "x"),
            ("UCI_LimitStrength", 1),
            ("UCI_Elo", 1319),
            ("UCI_Elo", 3191),
            ("Threads", 0),
            ("Threads", 3),
            ("Hash", 0),
            ("Hash", 257),
            ("MultiPV", 0),
            ("MultiPV", 6),
            ("UCI_ShowWDL", "maybe"),
            ("Move Overhead", 5001),
            ("Bogus", 1),
            ("Skill Level\nuci", 1),
        ]
        for name, value in invalid:
            with self.subTest(name=name, value=value):
                with self.assertRaises(EngineOptionError):
                    validate_option(name, value)

        engine = self._engine()
        self.addCleanup(engine.quit)
        engine.start()
        engine.set_options(
            {
                "Skill Level": 4,
                "UCI_LimitStrength": True,
                "UCI_Elo": 1600,
                "Threads": 2,
                "Hash": 256,
                "MultiPV": 3,
                "UCI_ShowWDL": False,
                "Move Overhead": 100,
            }
        )
        engine.isready()
        with self.assertRaises(EngineOptionError):
            engine.set_option("Ponder", True)
        lines = self._log_lines()
        self.assertIn("setoption name Skill Level value 4", lines)
        self.assertIn("setoption name UCI_LimitStrength value true", lines)
        self.assertIn("setoption name UCI_Elo value 1600", lines)
        self.assertIn("setoption name Threads value 2", lines)
        self.assertIn("setoption name Hash value 256", lines)
        self.assertIn("setoption name MultiPV value 3", lines)
        self.assertIn("setoption name UCI_ShowWDL value false", lines)
        self.assertIn("setoption name Move Overhead value 100", lines)
        self.assertFalse(any("Ponder" in line for line in lines))

    def test_position_and_go_limits(self) -> None:
        engine = self._engine(go_timeout=5.0)
        self.addCleanup(engine.quit)
        engine.start()

        board = engine.position(None, ["e2e4", "e7e5"])
        self.assertEqual(board.fen().split()[0], Board_pos_after_e4_e5())
        result = engine.search({"depth": 4})
        self.assertEqual(result.bestmove, "d2d4")
        self.assertGreaterEqual(len(result.infos), 1)
        self.assertEqual(result.last_info["depth"], 4)
        self.assertEqual(result.last_info["score"], {"type": "cp", "value": 25})
        self.assertEqual(result.last_info["wdl"], [265, 625, 110])
        self.assertEqual(result.last_info["pv"][0], "e2e4")

        engine.position("4k3/8/8/8/8/8/4P3/4K3 w - - 0 1", [])
        engine.search({"nodes": 500})
        engine.search({"movetime_ms": 50})
        engine.search(
            {"wtime_ms": 1000, "btime_ms": 2000, "winc_ms": 10, "binc_ms": 20, "movestogo": 40}
        )
        lines = self._log_lines()
        self.assertIn("position startpos moves e2e4 e7e5", lines)
        self.assertIn("position fen 4k3/8/8/8/8/8/4P3/4K3 w - - 0 1", lines)
        self.assertIn("go depth 4", lines)
        self.assertIn("go nodes 500", lines)
        self.assertIn("go movetime 50", lines)
        self.assertIn("go wtime 1000 btime 2000 winc 10 binc 20 movestogo 40", lines)

    def test_build_go_command_validation(self) -> None:
        self.assertEqual(build_go_command({"depth": 12}), "go depth 12")
        self.assertEqual(
            build_go_command({"wtime_ms": 100, "btime_ms": 50}), "go wtime 100 btime 50 winc 0 binc 0"
        )
        bad = [
            {},
            {"bogus": 1},
            {"depth": 0},
            {"depth": 41},
            {"depth": True},
            {"depth": "4"},
            {"nodes": 0},
            {"node": 10},
            {"movetime_ms": 0},
            {"movetime_ms": 60001},
            {"wtime_ms": 100},
            {"wtime_ms": -1, "btime_ms": 10},
            {"wtime_ms": 100, "btime_ms": 100, "movestogo": 0},
            {"wtime_ms": 100, "btime_ms": 100, "winc_ms": -1},
        ]
        for limits in bad:
            with self.subTest(limits=limits):
                with self.assertRaises(EngineOptionError):
                    build_go_command(limits)

    def test_validate_position_and_illegal_rejection(self) -> None:
        command, board = validate_position(None, [])
        self.assertEqual(command, "position startpos")
        self.assertEqual(board.fen().split()[0], "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR")
        command, board = validate_position("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", ["e2e4"])
        self.assertEqual(command, "position startpos moves e2e4")
        command, _ = validate_position(
            "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1", ["e1d2"]
        )
        self.assertEqual(command, "position fen 4k3/8/8/8/8/8/4P3/4K3 w - - 0 1 moves e1d2")

        engine = self._engine()
        self.addCleanup(engine.quit)
        engine.start()
        before = len(self._log_lines())
        with self.assertRaises(InvalidFen):
            engine.position("not a fen", [])
        with self.assertRaises(InvalidFen):
            engine.position("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1\nuci", [])
        with self.assertRaises(IllegalMove):
            engine.position(None, ["e2e5"])
        with self.assertRaises(IllegalMove):
            engine.position(None, ["e2e4\nuci"])
        with self.assertRaises(IllegalMove):
            engine.position(None, ["e7e5"])
        self.assertEqual(len(self._log_lines()), before)  # nothing reached the engine
        self.assertTrue(engine.alive)
        result = engine.search({"depth": 2})
        self.assertEqual(result.bestmove, "e2e4")

    def test_parse_info_and_bestmove_helpers(self) -> None:
        line = (
            "info depth 10 seldepth 12 multipv 2 score cp 34 lowerbound wdl 290 610 100 "
            "nodes 25600 nps 2844444 hashfull 12 tbhits 3 time 9 pv e2e4 e7e5 g1f3"
        )
        parsed = parse_info_line(line)
        self.assertEqual(parsed["depth"], 10)
        self.assertEqual(parsed["seldepth"], 12)
        self.assertEqual(parsed["multipv"], 2)
        self.assertEqual(parsed["score"], {"type": "cp", "value": 34, "bound": "lowerbound"})
        self.assertEqual(parsed["wdl"], [290, 610, 100])
        self.assertEqual(parsed["nodes"], 25600)
        self.assertEqual(parsed["nps"], 2844444)
        self.assertEqual(parsed["hashfull"], 12)
        self.assertEqual(parsed["tbhits"], 3)
        self.assertEqual(parsed["time"], 9)
        self.assertEqual(parsed["pv"], ["e2e4", "e7e5", "g1f3"])
        mate = parse_info_line("info depth 5 score mate -3 nodes 10 pv e2e4")
        self.assertEqual(mate["score"], {"type": "mate", "value": -3})
        self.assertEqual(parse_info_line("info string hello"), {"string": "hello"})
        self.assertIsNone(parse_info_line("readyok"))
        self.assertEqual(parse_bestmove_line("bestmove e2e4 ponder e7e5"), ("e2e4", "e7e5"))
        self.assertEqual(parse_bestmove_line("bestmove (none)"), (None, None))
        self.assertEqual(parse_bestmove_line("bestmove 0000"), (None, None))

    def test_handshake_timeout(self) -> None:
        engine = self._engine({"FAKE_UCI_HANG_HANDSHAKE": "1"}, handshake_timeout=0.25)
        started = time.monotonic()
        with self.assertRaises(EngineHandshakeTimeout):
            engine.start()
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 2.0)
        self.assertFalse(engine.alive)

    def test_go_timeout_kills_with_sigterm_sigkill_and_restarts(self) -> None:
        marker = os.path.join(self.tmp.name, "hang-once")
        engine = self._engine(
            {"FAKE_UCI_HANG_GO_ONCE_FILE": marker},
            go_timeout=0.3,
            stop_grace=0.2,
            kill_grace=0.2,
        )
        self.addCleanup(engine.quit)
        engine.start()
        engine.position(None, [])
        started = time.monotonic()
        with self.assertRaises(EngineTimeoutError) as ctx:
            engine.search({"depth": 4})
        elapsed = time.monotonic() - started
        self.assertTrue(ctx.exception.killed)
        self.assertLess(elapsed, 2.0)
        self.assertFalse(engine.alive)
        self.assertEqual(engine.restarts, 0)
        # Next request respawns a fresh engine process.
        result = engine.search({"depth": 4})
        self.assertEqual(result.bestmove, "e2e4")
        self.assertEqual(engine.restarts, 1)
        self.assertTrue(engine.alive)

    def test_go_timeout_graceful_stop_keeps_engine_alive(self) -> None:
        engine = self._engine(
            {"FAKE_UCI_SLOW_FIRST_GO": "1"}, go_timeout=0.25, stop_grace=1.0
        )
        self.addCleanup(engine.quit)
        engine.start()
        engine.position(None, [])
        with self.assertRaises(EngineTimeoutError) as ctx:
            engine.search({"depth": 4})
        self.assertFalse(ctx.exception.killed)
        self.assertTrue(engine.alive)
        self.assertEqual(engine.search({"depth": 4}).bestmove, "e2e4")

    def test_crash_critical_error_restarts_engine(self) -> None:
        marker = os.path.join(self.tmp.name, "crash-once")
        engine = self._engine({"FAKE_UCI_CRASH_ONCE_FILE": marker}, go_timeout=2.0)
        self.addCleanup(engine.quit)
        engine.start()
        engine.position(None, [])
        with self.assertRaises(EngineCrashError) as ctx:
            engine.search({"depth": 4})
        self.assertIn("CRITICAL ERROR", str(ctx.exception))
        self.assertFalse(engine.alive)
        self.assertEqual(engine.search({"depth": 4}).bestmove, "e2e4")
        self.assertEqual(engine.restarts, 1)
        self.assertTrue(engine.alive)

    def test_cancel_stop_returns_bestmove_and_engine_stays_usable(self) -> None:
        engine = self._engine({"FAKE_UCI_SLOW_FIRST_GO": "1"}, go_timeout=5.0)
        self.addCleanup(engine.quit)
        engine.start()
        engine.position(None, [])
        cancel = threading.Event()
        holder: dict = {}

        def run() -> None:
            holder["result"] = engine.search({"depth": 4}, cancel_event=cancel)

        thread = threading.Thread(target=run)
        started = time.monotonic()
        thread.start()
        # Wait until the engine has received the go command.
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and "go depth 4" not in self._log_lines():
            time.sleep(0.02)
        self.assertIn("go depth 4", self._log_lines())
        cancel.set()
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        result = holder["result"]
        self.assertEqual(result.bestmove, "e2e4")
        self.assertTrue(result.cancelled)
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertTrue(engine.alive)
        self.assertIn("stop", self._log_lines())
        self.assertEqual(engine.search({"depth": 4}).bestmove, "e2e4")

    def test_stop_on_idle_engine_is_safe(self) -> None:
        engine = self._engine()
        self.addCleanup(engine.quit)
        self.assertFalse(engine.stop())
        engine.start()
        self.assertTrue(engine.stop())
        self.assertTrue(engine.alive)

    def test_quit_reaps_process(self) -> None:
        engine = self._engine()
        engine.start()
        proc = engine._proc
        self.assertIsNotNone(proc)
        engine.quit()
        self.assertIsNotNone(proc.poll())
        self.assertFalse(engine.alive)
        engine.quit()  # idempotent

    def test_missing_binary_raises_unavailable(self) -> None:
        from server.engine.uci import EngineUnavailableError

        engine = UCIEngine(os.path.join(self.tmp.name, "missing-engine"))
        with self.assertRaises(EngineUnavailableError):
            engine.start()


def Board_pos_after_e4_e5() -> str:
    from server.chess import Board

    board = Board()
    board.push("e2e4")
    board.push("e7e5")
    return board.fen().split()[0]


if __name__ == "__main__":
    unittest.main()
