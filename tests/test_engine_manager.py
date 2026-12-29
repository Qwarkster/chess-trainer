"""EngineManager tests: play/analysis pools, validation, FIFO queue and cancel."""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from pathlib import Path

from server.engine import (
    EngineBusyError,
    EngineError,
    EngineManager,
    EngineOptionError,
    EngineTimeoutError,
    EngineUnavailableError,
    GameOverError,
)
from server.chess.types import IllegalMove, InvalidFen

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "uci" / "fake_engine.py"


class EngineManagerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.log = os.path.join(self.tmp.name, "uci.log")

    def _manager(self, env: dict | None = None, **kwargs) -> EngineManager:
        merged = {"FAKE_UCI_LOG": self.log}
        merged.update(env or {})
        manager = EngineManager(FIXTURE, env=merged, **kwargs)
        self.addCleanup(manager.close)
        return manager

    def _log_lines(self) -> list[str]:
        if not os.path.exists(self.log):
            return []
        return Path(self.log).read_text(encoding="utf-8").splitlines()

    def _wait_log(self, needle: str, timeout: float = 3.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if needle in self._log_lines():
                return
            time.sleep(0.02)
        self.fail(f"log never contained {needle!r}")

    # ---------------------------------------------------------------- health
    def test_health_reports_missing_binary(self) -> None:
        manager = EngineManager(os.path.join(self.tmp.name, "no-stockfish"))
        self.addCleanup(manager.close)
        health = manager.health()
        self.assertFalse(health["ok"])
        self.assertFalse(health["available"])
        self.assertEqual(health["error"], "binary_missing")
        with self.assertRaises(EngineUnavailableError):
            manager.play({"level": {"mode": "skill", "value": 4}})

    def test_health_reports_configured_engine_after_use(self) -> None:
        manager = self._manager(threads=2, hash_mb=64)
        initial = manager.health()
        self.assertTrue(initial["ok"])
        self.assertEqual(initial["threads"], 2)
        self.assertEqual(initial["hash_mb"], 64)
        manager.play({"level": {"mode": "skill", "value": 4}})
        health = manager.health()
        self.assertEqual(health["name"], "Fake Stockfish 19")
        self.assertEqual(health["restarts"], 0)
        self.assertTrue(health["pools"]["play"]["engine"]["alive"])
        self.assertIsNone(health["pools"]["analysis"]["engine"])

    # ------------------------------------------------------------------ play
    def test_play_skill_mode(self) -> None:
        manager = self._manager()
        result = manager.play({"level": {"mode": "skill", "value": 4}})
        self.assertEqual(result["move"], {"uci": "e2e4", "san": "e4"})
        self.assertIn("score", result)
        self.assertIn("wdl", result)
        self.assertIn("depth", result)
        lines = self._log_lines()
        self.assertIn("setoption name UCI_LimitStrength value false", lines)
        self.assertIn("setoption name Skill Level value 4", lines)
        self.assertIn("setoption name MultiPV value 1", lines)
        self.assertIn("setoption name UCI_ShowWDL value true", lines)
        self.assertIn("setoption name Move Overhead value 0", lines)
        self.assertIn("setoption name Threads value 2", lines)
        self.assertIn("setoption name Hash value 128", lines)
        self.assertIn("position startpos", lines)
        self.assertIn("go depth 12", lines)

    def test_play_elo_mode_with_moves_and_time_control(self) -> None:
        manager = self._manager()
        result = manager.play(
            {
                "fen": None,
                "moves": ["e2e4", "e7e5"],
                "level": {"mode": "elo", "value": 1600},
                "time_control": {
                    "wtime_ms": 10000,
                    "btime_ms": 9000,
                    "winc_ms": 100,
                    "binc_ms": 50,
                    "movestogo": 20,
                },
                "move_overhead_ms": 25,
            }
        )
        self.assertEqual(result["move"], {"uci": "d2d4", "san": "d4"})
        lines = self._log_lines()
        self.assertIn("setoption name UCI_LimitStrength value true", lines)
        self.assertIn("setoption name UCI_Elo value 1600", lines)
        self.assertIn("setoption name Move Overhead value 25", lines)
        self.assertIn("position startpos moves e2e4 e7e5", lines)
        self.assertIn("go wtime 10000 btime 9000 winc 100 binc 50 movestogo 20", lines)

    def test_play_custom_fen(self) -> None:
        manager = self._manager()
        fen = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"
        result = manager.play(
            {"fen": fen, "moves": ["e1d2"], "level": {"mode": "skill", "value": 0}}
        )
        self.assertIn("move", result)
        self.assertIn(f"position fen {fen} moves e1d2", self._log_lines())

    def test_play_request_validation(self) -> None:
        manager = self._manager()
        bad_requests = [
            None,
            [],
            {},
            {"level": {"mode": "skill", "value": 21}},
            {"level": {"mode": "skill", "value": -1}},
            {"level": {"mode": "skill", "value": True}},
            {"level": {"mode": "elo", "value": 1319}},
            {"level": {"mode": "elo", "value": 3191}},
            {"level": {"mode": "hard", "value": 4}},
            {"level": "skill"},
            {"level": {"mode": "skill"}},
            {"level": {"mode": "skill", "value": 4}, "time_control": "fast"},
            {"level": {"mode": "skill", "value": 4}, "time_control": {"wtime_ms": 100}},
            {"level": {"mode": "skill", "value": 4}, "time_control": {"wtime_ms": -1, "btime_ms": 10}},
            {"level": {"mode": "skill", "value": 4}, "move_overhead_ms": 5001},
            {"level": {"mode": "skill", "value": 4}, "move_overhead_ms": "x"},
        ]
        for payload in bad_requests:
            with self.subTest(payload=payload):
                with self.assertRaises(EngineOptionError):
                    manager.play(payload)

        with self.assertRaises(InvalidFen):
            manager.play({"fen": "bad fen", "level": {"mode": "skill", "value": 4}})
        with self.assertRaises(IllegalMove):
            manager.play({"moves": ["e2e5"], "level": {"mode": "skill", "value": 4}})
        with self.assertRaises(GameOverError):
            manager.play(
                {
                    "fen": "7k/6Q1/6K1/8/8/8/8/8 b - - 0 1",
                    "level": {"mode": "skill", "value": 4},
                }
            )
        # Invalid requests never reached the engine.
        self.assertEqual(self._log_lines(), [])
        # Engine still works after all validation errors.
        self.assertEqual(manager.play({"level": {"mode": "skill", "value": 4}})["move"]["uci"], "e2e4")

    def test_play_rejects_illegal_engine_move(self) -> None:
        manager = self._manager({"FAKE_UCI_BESTMOVE": "a1a8"})
        with self.assertRaises(EngineError) as ctx:
            manager.play({"level": {"mode": "skill", "value": 4}})
        self.assertIn("illegal move", str(ctx.exception))

    def test_play_recovers_after_engine_crash(self) -> None:
        marker = os.path.join(self.tmp.name, "crash-once")
        manager = self._manager({"FAKE_UCI_CRASH_ONCE_FILE": marker}, go_timeout=2.0)
        with self.assertRaises(EngineError):
            manager.play({"level": {"mode": "skill", "value": 4}})
        result = manager.play({"level": {"mode": "skill", "value": 4}})
        self.assertEqual(result["move"]["uci"], "e2e4")
        health = manager.health()
        self.assertGreaterEqual(health["restarts"], 1)
        self.assertTrue(health["pools"]["play"]["engine"]["alive"])

    def test_play_timeout_recovers(self) -> None:
        marker = os.path.join(self.tmp.name, "hang-once")
        manager = self._manager(
            {"FAKE_UCI_HANG_GO_ONCE_FILE": marker},
            go_timeout=0.3,
            stop_grace=0.15,
        )
        with self.assertRaises(EngineTimeoutError) as ctx:
            manager.play({"level": {"mode": "skill", "value": 4}})
        self.assertTrue(ctx.exception.killed)
        result = manager.play({"level": {"mode": "skill", "value": 4}})
        self.assertEqual(result["move"]["uci"], "e2e4")
        self.assertGreaterEqual(manager.health()["restarts"], 1)

    def test_play_pool_fifo_and_queue_full(self) -> None:
        marker = os.path.join(self.tmp.name, "hang-once")
        manager = self._manager(
            {"FAKE_UCI_HANG_GO_ONCE_FILE": marker},
            go_timeout=0.35,
            stop_grace=0.15,
            play_queue=1,
        )
        first: dict = {}

        def run_first() -> None:
            try:
                manager.play({"level": {"mode": "skill", "value": 4}})
            except Exception as exc:  # noqa: BLE001 - asserted below
                first["error"] = exc

        thread = threading.Thread(target=run_first)
        thread.start()
        self._wait_log("go depth 12")
        # One request is active; the queue holds one more; the next is rejected.
        second_future_input = {"level": {"mode": "skill", "value": 4}}
        second_result: dict = {}

        def run_second() -> None:
            second_result["value"] = manager.play(second_future_input)

        second_thread = threading.Thread(target=run_second)
        second_thread.start()
        # Wait until the second item sits in the FIFO queue.
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if manager._play_pool._queue.qsize() == 1:
                break
            time.sleep(0.01)
        with self.assertRaises(EngineBusyError):
            manager.play({"level": {"mode": "skill", "value": 4}})
        thread.join(timeout=3.0)
        second_thread.join(timeout=3.0)
        self.assertIn("error", first)
        self.assertIsInstance(first["error"], EngineTimeoutError)
        self.assertEqual(second_result["value"]["move"]["uci"], "e2e4")

    # -------------------------------------------------------------- analysis
    def test_analysis_streams_info_and_bestmove(self) -> None:
        manager = self._manager()
        job = manager.start_analysis({"fen": None, "moves": [], "depth": 5, "multipv": 2})
        self.assertTrue(job.wait_done(3.0))
        events = list(job.iter_events())
        info_events = [e for e in events if e["type"] == "info"]
        self.assertEqual(len(info_events), 5)
        for event in info_events:
            line = event["line"]
            self.assertIn("depth", line)
            self.assertIn("score", line)
            self.assertIn("wdl", line)
            self.assertIn("pv", line)
            self.assertLessEqual(line["depth"], 5)
        self.assertEqual(events[-1], {"type": "bestmove", "bestmove": "e2e4"})
        lines = self._log_lines()
        self.assertIn("setoption name MultiPV value 2", lines)
        self.assertIn("setoption name UCI_ShowWDL value true", lines)
        self.assertIn("setoption name UCI_LimitStrength value false", lines)
        self.assertIn("setoption name Skill Level value 20", lines)
        self.assertIn("go depth 5", lines)
        # A late subscriber replays the full stream.
        self.assertEqual(list(job.iter_events()), events)
        self.assertFalse(manager.cancel_analysis(job.id))
        self.assertIsNone(manager.cancel_analysis("nope"))

    def test_analysis_limits_options_and_validation(self) -> None:
        manager = self._manager()
        job = manager.start_analysis({})
        self.assertTrue(job.wait_done(3.0))
        self.assertIn("go depth 18", self._log_lines())

        job = manager.start_analysis(
            {
                "movetime_ms": 25,
                "multipv": 3,
                "show_wdl": False,
                "skill": 3,
            }
        )
        self.assertTrue(job.wait_done(3.0))
        lines = self._log_lines()
        self.assertIn("go movetime 25", lines)
        self.assertIn("setoption name MultiPV value 3", lines)
        self.assertIn("setoption name UCI_ShowWDL value false", lines)
        self.assertIn("setoption name Skill Level value 3", lines)

        job = manager.start_analysis({"nodes": 200, "limit_strength": True, "elo": 2000})
        self.assertTrue(job.wait_done(3.0))
        lines = self._log_lines()
        self.assertIn("go nodes 200", lines)
        self.assertIn("setoption name UCI_LimitStrength value true", lines)
        self.assertIn("setoption name UCI_Elo value 2000", lines)

        bad = [
            [],
            {"multipv": 0},
            {"multipv": 6},
            {"depth": 0},
            {"depth": 41},
            {"nodes": 0},
            {"movetime_ms": 0},
            {"movetime_ms": 60001},
            {"skill": 21},
            {"elo": 1319},
            {"limit_strength": "yes"},
            {"show_wdl": 1},
            {"fen": "bad fen"},
            {"moves": ["e2e5"]},
        ]
        for payload in bad:
            with self.subTest(payload=payload):
                with self.assertRaises((EngineOptionError, InvalidFen, IllegalMove)):
                    manager.start_analysis(payload)

    def test_analysis_cancel_running(self) -> None:
        manager = self._manager({"FAKE_UCI_SLOW_FIRST_GO": "1"}, go_timeout=5.0)
        job = manager.start_analysis({"depth": 20})
        self._wait_log("go depth 20")
        started = time.monotonic()
        self.assertTrue(manager.cancel_analysis(job.id))
        self.assertTrue(job.wait_done(2.0))
        events = list(job.iter_events())
        self.assertEqual(events[-1]["type"], "bestmove")
        self.assertEqual(events[-1]["bestmove"], "e2e4")
        self.assertTrue(events[-1].get("cancelled"))
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertIn("stop", self._log_lines())
        # Engine remains usable for the next analysis.
        nxt = manager.start_analysis({"depth": 4})
        self.assertTrue(nxt.wait_done(3.0))
        self.assertEqual(list(nxt.iter_events())[-1], {"type": "bestmove", "bestmove": "e2e4"})

    def test_analysis_cancel_queued(self) -> None:
        manager = self._manager({"FAKE_UCI_SLOW_FIRST_GO": "1"}, go_timeout=5.0, analysis_queue=4)
        first = manager.start_analysis({"depth": 20})
        self._wait_log("go depth 20")
        second = manager.start_analysis({"depth": 4})
        self.assertTrue(manager.cancel_analysis(second.id))
        events = list(second.iter_events())
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["code"], "cancelled")
        self.assertTrue(second.wait_done(0.5))
        self.assertTrue(manager.cancel_analysis(first.id))
        self.assertTrue(first.wait_done(2.0))

    def test_analysis_engine_error_then_restart(self) -> None:
        marker = os.path.join(self.tmp.name, "crash-once")
        manager = self._manager({"FAKE_UCI_CRASH_ONCE_FILE": marker}, go_timeout=2.0)
        job = manager.start_analysis({"depth": 4})
        self.assertTrue(job.wait_done(3.0))
        events = list(job.iter_events())
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["code"], "engine_error")
        retry = manager.start_analysis({"depth": 4})
        self.assertTrue(retry.wait_done(3.0))
        self.assertEqual(list(retry.iter_events())[-1]["type"], "bestmove")
        self.assertGreaterEqual(manager.health()["restarts"], 1)

    def test_play_and_analysis_use_separate_pools(self) -> None:
        manager = self._manager()
        manager.play({"level": {"mode": "skill", "value": 4}})
        health = manager.health()
        self.assertIsNotNone(health["pools"]["play"]["engine"])
        self.assertIsNone(health["pools"]["analysis"]["engine"])
        job = manager.start_analysis({"depth": 2})
        self.assertTrue(job.wait_done(3.0))
        health = manager.health()
        self.assertIsNotNone(health["pools"]["play"]["engine"])
        self.assertIsNotNone(health["pools"]["analysis"]["engine"])
        self.assertTrue(health["pools"]["play"]["engine"]["alive"])
        self.assertTrue(health["pools"]["analysis"]["engine"]["alive"])

    def test_close_stops_engines_and_workers(self) -> None:
        manager = EngineManager(FIXTURE, env={"FAKE_UCI_LOG": self.log})
        manager.play({"level": {"mode": "skill", "value": 4}})
        job = manager.start_analysis({"depth": 2})
        self.assertTrue(job.wait_done(3.0))
        manager.close()
        health = manager.health()
        self.assertFalse(health["pools"]["play"]["worker_alive"])
        self.assertFalse(health["pools"]["analysis"]["worker_alive"])
        self.assertFalse(health["pools"]["play"]["engine"]["alive"])
        self.assertFalse(health["pools"]["analysis"]["engine"]["alive"])
        manager.close()  # idempotent


if __name__ == "__main__":
    unittest.main()
