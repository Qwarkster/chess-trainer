"""Wave 3 hardening tests: engine lifecycle/caps, exports, offline mode,
migrations/backup/restore, adversarial HTTP/security and LAN smoke."""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    from tests.wave2_support import FIXTURE_ENGINE, RecordedTransport, Wave2ServerFixture
except ImportError:
    from wave2_support import FIXTURE_ENGINE, RecordedTransport, Wave2ServerFixture

from server.chess import parse_pgn
from server.engine import EngineManager, EngineOptionError
from server.engine.manager import AnalysisJob
from server.export import build_simple_pdf, build_progress_report_spec, export_games
from server.progress import compute_summary
from server.proxy import ProxyService
from server.store import MIGRATIONS, Store

ROOT = Path(__file__).resolve().parent.parent
OPENINGS_FIXTURE = ROOT / "tests" / "fixtures" / "openings"
PUZZLES_FIXTURE = ROOT / "tests" / "fixtures" / "puzzles" / "puzzles.csv.gz"
KQK_FEN = "4k3/8/8/8/8/8/8/4KQ2 w - - 0 1"
START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def raw_http(port: int, raw_request: bytes, timeout: float = 5.0) -> tuple[int, dict[str, str], bytes]:
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall(raw_request)
        chunks: list[bytes] = []
        while True:
            try:
                data = sock.recv(65536)
            except socket.timeout:
                break
            if not data:
                break
            chunks.append(data)
    payload = b"".join(chunks)
    head, _, body = payload.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    status = int(lines[0].split(" ")[1]) if lines and len(lines[0].split(" ")) > 1 else 0
    headers: dict[str, str] = {}
    for line in lines[1:]:
        if ":" in line:
            name, value = line.split(":", 1)
            headers[name.strip().lower()] = value.strip()
    return status, headers, body


def http_get(url: str, timeout: float = 5.0) -> tuple[int, bytes]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=timeout) as resp:
        return resp.status, resp.read()


def http_post_json(url: str, body: dict, timeout: float = 5.0) -> tuple[int, bytes]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def wait_for(predicate, timeout: float = 5.0, interval: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return False


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


class EngineHardeningTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.log = os.path.join(self.tmp.name, "uci.log")

    def _manager(self, env: dict | None = None, **kwargs) -> EngineManager:
        merged = {"FAKE_UCI_LOG": self.log}
        merged.update(env or {})
        manager = EngineManager(FIXTURE_ENGINE, env=merged, **kwargs)
        self.addCleanup(manager.close)
        return manager

    def test_pool_queue_limits_validated(self) -> None:
        for kwargs in (
            {"play_queue": 0},
            {"analysis_queue": 0},
            {"play_queue": 65},
            {"analysis_queue": 66},
            {"play_queue": True},
        ):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(EngineOptionError):
                    EngineManager(FIXTURE_ENGINE, **kwargs)

    def test_health_reports_limits_pid_and_stats(self) -> None:
        manager = self._manager(threads=2, hash_mb=64, play_queue=2, analysis_queue=3)
        manager.play({"level": {"mode": "skill", "value": 4}})
        health = manager.health()
        self.assertEqual(health["limits"]["threads_max"], 2)
        self.assertEqual(health["limits"]["hash_mb_max"], 256)
        self.assertEqual(health["limits"]["play_queue"], 2)
        self.assertEqual(health["limits"]["analysis_queue"], 3)
        self.assertGreaterEqual(health["limits"]["max_analysis_events"], 1024)
        play = health["pools"]["play"]
        self.assertEqual(play["max_queue"], 2)
        self.assertEqual(play["stats"]["submitted"], 1)
        self.assertEqual(play["stats"]["completed"], 1)
        self.assertEqual(play["stats"]["failed"], 0)
        self.assertEqual(play["stats"]["rejected"], 0)
        self.assertIsInstance(play["stats"]["avg_ms"], float)
        engine = play["engine"]
        self.assertTrue(engine["alive"])
        self.assertIsInstance(engine["pid"], int)
        if os.name == "posix":
            self.assertEqual(os.getpgid(engine["pid"]), engine["pid"])

    def test_close_reaps_engine_process_and_is_idempotent(self) -> None:
        manager = self._manager()
        manager.play({"level": {"mode": "skill", "value": 4}})
        pid = manager.health()["pools"]["play"]["engine"]["pid"]
        self.assertIsInstance(pid, int)
        self.assertTrue(pid_alive(pid))
        manager.close()
        self.assertTrue(wait_for(lambda: not pid_alive(pid), timeout=3.0))
        manager.close()
        health = manager.health()
        self.assertFalse(health["pools"]["play"]["worker_alive"])
        self.assertFalse(health["pools"]["play"]["engine"]["alive"])
        self.assertIsNone(health["pools"]["play"]["engine"]["pid"])

    def test_analysis_event_buffer_is_bounded(self) -> None:
        job = AnalysisJob("job-1", {"fen": None, "moves": []}, max_events=3)
        for index in range(5):
            job.publish({"type": "info", "line": {"depth": index}})
        job.publish({"type": "bestmove", "bestmove": "e2e4"})
        self.assertTrue(job.done)
        events = list(job.iter_events())
        self.assertLessEqual(len(events), 3)
        self.assertEqual(events[-1], {"type": "bestmove", "bestmove": "e2e4"})
        self.assertGreaterEqual(job.dropped_events, 3)

    def test_server_sigterm_reaps_engine_and_exits_cleanly(self) -> None:
        port = free_port()
        data_dir = os.path.join(self.tmp.name, "sigterm-data")
        env = dict(os.environ)
        env.update(
            {
                "CHESS_ENGINE_PATH": str(FIXTURE_ENGINE),
                "FAKE_UCI_LOG": os.path.join(self.tmp.name, "sigterm-uci.log"),
                "PYTHONUNBUFFERED": "1",
            }
        )
        proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "server.app",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--data-dir",
                data_dir,
            ],
            cwd=str(ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        engine_pid = None
        try:
            base = f"http://127.0.0.1:{port}"
            self.assertTrue(
                wait_for(
                    lambda: (lambda ok: ok)(self._health_ok(base)),
                    timeout=8.0,
                    interval=0.05,
                )
            )
            status, raw = http_post_json(
                base + "/api/engine/play", {"level": {"mode": "skill", "value": 4}}
            )
            self.assertEqual(status, 200, raw)
            status, raw = http_get(base + "/healthz")
            self.assertEqual(status, 200)
            payload = json.loads(raw)
            engine_pid = payload["engine"]["pools"]["play"]["engine"]["pid"]
            self.assertTrue(pid_alive(engine_pid))
            proc.terminate()
            returncode = proc.wait(timeout=8.0)
            self.assertEqual(returncode, 0, proc.stderr.read() if proc.stderr else "")
            self.assertTrue(wait_for(lambda: not pid_alive(engine_pid), timeout=3.0))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5.0)
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
        self.assertIsNotNone(engine_pid)
        self.assertFalse(pid_alive(engine_pid))

    @staticmethod
    def _health_ok(base: str) -> bool:
        try:
            status, raw = http_get(base + "/healthz", timeout=1.0)
            return status == 200 and json.loads(raw).get("status") == "ok"
        except Exception:  # noqa: BLE001 - server may still be starting
            return False


class ExportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def _seed_games(self) -> list[str]:
        pgn = (
            '[Event "Export One"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n'
            "1. e4 e5 2. Nf3 Nc6 1-0\n\n"
            '[Event "Export Two"]\n[White "C"]\n[Black "D"]\n[Result "0-1"]\n\n'
            "1. d4 d5 0-1\n"
        )
        status, _, payload = self.srv.json_request("POST", "/api/games/import", {"pgn": pgn})
        self.assertEqual(status, 200, payload)
        self.assertEqual(len(payload["imported"]), 2)
        ids = [item["game_id"] for item in payload["imported"]]
        status, _, _ = self.srv.json_request(
            "PUT", f"/api/games/{ids[0]}/annotations/1", {"comment": "Strong opening", "nags": [1]}
        )
        self.assertEqual(status, 200)
        return ids

    def test_games_pgn_export_roundtrip_and_aliases(self) -> None:
        ids = self._seed_games()
        status, headers, raw = self.srv.request("GET", "/api/export/games?format=pgn")
        self.assertEqual(status, 200)
        self.assertIn("application/x-chess-pgn", headers["Content-Type"])
        self.assertIn("attachment", headers["Content-Disposition"])
        self.assertIn("tempo-games-", headers["Content-Disposition"])
        text = raw.decode("utf-8")
        self.assertIn('[Event "Export One"]', text)
        self.assertIn('[Event "Export Two"]', text)
        self.assertIn("Strong opening", text)
        status2, _, raw2 = self.srv.request("GET", "/api/export/games.pgn")
        self.assertEqual(status2, 200)
        self.assertEqual(raw2, raw)
        # Re-importing the multi-game export round-trips and dedupes cleanly.
        status, _, reimported = self.srv.json_request("POST", "/api/games/import", {"pgn": text})
        self.assertEqual(status, 200)
        self.assertEqual(len(reimported["imported"]), 2)
        self.assertTrue(all(item["duplicate"] for item in reimported["imported"]))
        self.assertEqual(
            {item["game_id"] for item in reimported["imported"]}, set(ids)
        )
        self.assertTrue(any("annotations_count" in item for item in reimported["imported"]))

    def test_games_json_export_filters_and_validation(self) -> None:
        ids = self._seed_games()
        status, _, payload = self.srv.json_request("GET", "/api/export/games.json")
        self.assertEqual(status, 200)
        self.assertEqual(payload["schema"], "tempo.games.v1")
        self.assertEqual(payload["count"], 2)
        self.assertEqual(payload["total"], 2)
        by_id = {game["id"]: game for game in payload["games"]}
        self.assertEqual(by_id[ids[0]]["annotations"][0]["comment"], "Strong opening")
        self.assertEqual(len(by_id[ids[0]]["moves"]), 4)
        self.assertIn("pgn", by_id[ids[0]])

        status, _, limited = self.srv.json_request(
            "GET", "/api/export/games?format=json&limit=1&offset=1"
        )
        self.assertEqual(status, 200)
        self.assertEqual(limited["count"], 1)
        self.assertEqual(limited["total"], 2)
        status, _, filtered = self.srv.json_request(
            "GET", "/api/export/games?format=json&result=0-1"
        )
        self.assertEqual(status, 200)
        self.assertEqual(filtered["count"], 1)
        self.assertEqual(filtered["games"][0]["result"], "0-1")
        for query in ("?format=xml", "?limit=0", "?limit=501", "?offset=-1"):
            with self.subTest(query=query):
                status, _, body = self.srv.json_request("GET", f"/api/export/games{query}")
                self.assertEqual(status, 400)
                self.assertEqual(body["error"]["code"], "invalid_request")
        for boundary in (200, 201, 500):
            with self.subTest(limit=boundary):
                status, _, body = self.srv.json_request(
                    "GET", f"/api/export/games?format=json&limit={boundary}"
                )
                self.assertEqual(status, 200, body)
                self.assertEqual(body["limit"], boundary)
                self.assertEqual(body["count"], 2)

    def test_games_export_chunks_beyond_store_page_size(self) -> None:
        class PageStore:
            def __init__(self) -> None:
                self.calls: list[tuple[int, int]] = []

            def list_games(self, *, limit=50, offset=0, source=None, result=None):
                self.calls.append((limit, offset))
                if limit > 200:
                    raise AssertionError("store page limit exceeded")
                ids = range(offset, min(offset + limit, 250))
                return {
                    "games": [
                        {"id": f"g{i}", "result": "1-0", "created_at": "2026-01-01T00:00:00Z"}
                        for i in ids
                    ],
                    "total": 250,
                    "limit": limit,
                    "offset": offset,
                }

            def get_game(self, game_id):
                return {"headers": {"Event": game_id}, "moves": [], "result": "1-0"}

            def get_annotations(self, game_id):
                return []

        store = PageStore()
        content_type, text, filename = export_games(store, fmt="json", limit=250)
        self.assertIn("application/json", content_type)
        payload = json.loads(text)
        self.assertEqual(payload["count"], 250)
        self.assertEqual(payload["total"], 250)
        self.assertEqual(payload["limit"], 250)
        self.assertTrue(filename.endswith(".json"))
        self.assertEqual(store.calls, [(200, 0), (50, 200)])

        store = PageStore()
        _, text, _ = export_games(store, fmt="pgn", limit=201)
        self.assertIn('[Event "g200"]', text)
        self.assertEqual(store.calls, [(200, 0), (1, 200)])

    def test_progress_pdf_export_aliases_and_valid_pdf(self) -> None:
        self._seed_games()
        for path in (
            "/api/export/progress.pdf",
            "/api/export/progress?format=pdf",
            "/api/progress/export?format=pdf",
            "/api/progress/report.pdf",
        ):
            with self.subTest(path=path):
                status, headers, raw = self.srv.request("GET", path)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Content-Type"], "application/pdf")
                self.assertEqual(headers.get("X-Report-Generator"), "builtin")
                self.assertIn("attachment", headers["Content-Disposition"])
                self.assertIn(".pdf", headers["Content-Disposition"])
                self.assertTrue(raw.startswith(b"%PDF-1.4"))
                self.assertTrue(raw.rstrip().endswith(b"%%EOF"))
                self.assertIn(b"Tempo Progress Report", raw)
                self.assertIn(b"Training plan", raw)
                startxref = int(re.search(rb"startxref\n(\d+)\n%%EOF", raw).group(1))
                self.assertEqual(raw[startxref : startxref + 4], b"xref")
                for obj_id in (1, 2, 3):
                    self.assertIn(f"{obj_id} 0 obj".encode("ascii"), raw)

    def test_report_spec_and_builtin_pdf_handle_empty_database(self) -> None:
        store_tmp = tempfile.TemporaryDirectory()
        self.addCleanup(store_tmp.cleanup)
        from server.store import open_store

        store = open_store(store_tmp.name)
        self.addCleanup(store.close)
        summary = compute_summary(store)
        spec = build_progress_report_spec(summary)
        self.assertEqual(spec["name"], "tempo-progress-report")
        headings = [section["heading"] for section in spec["sections"]]
        self.assertIn("Overview", headings)
        self.assertIn("Training plan", headings)
        pdf = build_simple_pdf(spec)
        self.assertTrue(pdf.startswith(b"%PDF-1.4"))
        self.assertIn(b"Training plan", pdf)
        status, headers, raw = self.srv.request("GET", "/api/export/progress?format=pdf")
        self.assertEqual(status, 200)
        self.assertTrue(raw.startswith(b"%PDF-1.4"))
        for bad in ("?format=xml", "?tz_offset_minutes=9999", "?weekly_goal_days=9"):
            with self.subTest(bad=bad):
                status, _, payload = self.srv.json_request("GET", f"/api/export/progress{bad}")
                self.assertEqual(status, 400)


class OfflineModeTests(unittest.TestCase):
    def test_offline_api_never_calls_transport_and_falls_back_to_engine(self) -> None:
        transport = RecordedTransport()
        srv = Wave2ServerFixture(offline=True, proxy_transport=transport)
        self.addCleanup(srv.close)
        query = urllib.parse.urlencode({"fen": START_FEN})
        status, _, payload = srv.json_request("GET", f"/api/explorer?source=masters&{query}")
        self.assertEqual(status, 200)
        self.assertFalse(payload["available"])
        self.assertEqual(payload["reason"], "offline")
        self.assertEqual(payload["error"]["code"], "offline")
        self.assertEqual(transport.calls, [])

        query = urllib.parse.urlencode({"fen": KQK_FEN})
        status, _, payload = srv.json_request("GET", f"/api/tablebase?{query}")
        self.assertEqual(status, 200)
        self.assertTrue(payload["available"])
        self.assertEqual(payload["source"], "engine")
        self.assertEqual(payload["fallback"], "engine")
        self.assertEqual(transport.calls, [])

        status, _, payload = srv.json_request(
            "POST", "/api/games/import/lichess", {"username": "offlineuser", "max": 5}
        )
        self.assertEqual(status, 503)
        self.assertEqual(payload["error"]["code"], "offline")
        self.assertEqual(transport.calls, [])
        status, _, jobs = srv.json_request("GET", "/api/import/jobs")
        self.assertEqual(status, 200)
        self.assertEqual(jobs["jobs"][0]["status"], "failed")

    def test_offline_service_serves_stale_cache_without_transport(self) -> None:
        from server.store import open_store
        from tests.wave2_support import FakeClock

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        store = open_store(tmp.name)
        self.addCleanup(store.close)
        clock = FakeClock()
        online_transport = RecordedTransport()
        online_transport.add_fixture(
            "https://explorer.lichess.ovh/masters?" + urllib.parse.urlencode({"fen": START_FEN}),
            "explorer_masters.json",
        )
        online = ProxyService(store, transport=online_transport, clock=clock)
        self.assertTrue(online.explorer("masters", fen=START_FEN)["available"])
        self.assertEqual(len(online_transport.calls), 1)
        clock.advance(4 * 3600)
        offline_transport = RecordedTransport()
        offline = ProxyService(store, transport=offline_transport, clock=clock, offline=True)
        stale = offline.explorer("masters", fen=START_FEN)
        self.assertTrue(stale["available"])
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["error"]["code"], "offline")
        self.assertEqual(offline_transport.calls, [])


class AdversarialHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = Wave2ServerFixture()
        self.addCleanup(self.srv.close)

    def _raw(self, method: str, target: str, headers: dict[str, str] | None = None, body: bytes = b"") -> tuple[int, dict[str, str], bytes]:
        supplied = dict(headers or {})
        lines = [f"{method} {target} HTTP/1.1", "Connection: close"]
        if not any(name.lower() == "host" for name in supplied):
            lines.append(f"Host: 127.0.0.1:{self.srv.port}")
        if body and not any(name.lower() == "content-length" for name in supplied):
            lines.append(f"Content-Length: {len(body)}")
        for name, value in supplied.items():
            lines.append(f"{name}: {value}")
        raw = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1") + body
        return raw_http(self.srv.port, raw)

    def test_chunked_invalid_content_length_and_control_char_paths(self) -> None:
        status, _, body = self._raw(
            "POST",
            "/api/engine/play",
            headers={
                "Content-Type": "application/json",
                "Transfer-Encoding": "chunked",
            },
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], "unsupported_transfer_encoding")

        for value in ("-1", "abc"):
            with self.subTest(content_length=value):
                status, _, body = self._raw(
                    "POST",
                    "/api/engine/play",
                    headers={"Content-Type": "application/json", "Content-Length": value},
                )
                self.assertEqual(status, 400)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid_content_length")

        status, _, body = self._raw("GET", "/%0d%0aX-Injected:%201")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], "invalid_path")

    def test_content_length_over_limit_rejected_before_body(self) -> None:
        status, headers, body = self._raw(
            "POST",
            "/api/settings",
            headers={"Content-Type": "application/json", "Content-Length": str(1024 * 1024 + 1)},
        )
        self.assertEqual(status, 413)
        self.assertEqual(json.loads(body)["error"]["code"], "payload_too_large")
        self.assertEqual(headers.get("connection"), "close")

        status, _, body = self._raw(
            "POST",
            "/api/games/import",
            headers={"Content-Type": "application/json", "Content-Length": str(10 * 1024 * 1024 + 1)},
        )
        self.assertEqual(status, 413)
        payload = json.loads(body)
        self.assertEqual(payload["error"]["code"], "payload_too_large")
        self.assertEqual(payload["error"]["details"]["limit_bytes"], 10 * 1024 * 1024)

    def test_static_traversal_variants_and_security_headers(self) -> None:
        for path in (
            "/%2e%2e%2fserver%2fapp.py",
            "/%252e%252e/server/app.py",
            "/%5c..%5cserver%5capp.py",
            "//etc/passwd",
        ):
            with self.subTest(path=path):
                status, _, body = self._raw("GET", path)
                self.assertEqual(status, 404)
                self.assertEqual(json.loads(body)["error"]["code"], "not_found")
        status, _, body = self._raw("GET", "/index.html%00.txt")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], "invalid_path")
        status, headers, body = self._raw("GET", "/")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(headers.get("referrer-policy"), "no-referrer")
        self.assertEqual(headers.get("x-frame-options"), "DENY")

    def test_origin_host_and_smuggling_like_headers(self) -> None:
        body = json.dumps({"analysis_id": "missing"}).encode("utf-8")
        cases = [
            {"Origin": "http://127.0.0.1@evil.example"},
            {"Origin": "http://127.0.0.1.evil.example"},
            {"Origin": "http://localhost:99999"},
            {"Origin": "file://localhost"},
            {"Sec-Fetch-Site": "cross-site"},
            {"Host": "evil.example"},
            {"Host": "localhost@evil.example"},
        ]
        for headers in cases:
            with self.subTest(headers=headers):
                status, _, raw = self._raw(
                    "POST",
                    "/api/engine/cancel",
                    headers={"Content-Type": "application/json", **headers},
                    body=body,
                )
                self.assertEqual(status, 403)
                self.assertIn(json.loads(raw)["error"]["code"], ("forbidden_host", "forbidden_origin"))
        # Allowed uppercase Host is normalized.
        status, _, raw = self._raw("GET", "/healthz", headers={"Host": "LOCALHOST"})
        self.assertEqual(status, 200)

    def test_engine_injection_and_validation_errors(self) -> None:
        status, _, payload = self.json_post(
            "/api/engine/play",
            {"level": {"mode": "skill", "value": "4\nsetoption name Hash value 1"}},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_request")
        status, _, payload = self.json_post(
            "/api/engine/play",
            {"fen": START_FEN + "\nquit", "level": {"mode": "skill", "value": 4}},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_fen")
        status, _, payload = self.json_post(
            "/api/engine/play",
            {"moves": ["e2e4\nquit"], "level": {"mode": "skill", "value": 4}},
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "illegal_move")

    def json_post(self, path: str, body: dict):
        return self.srv.json_request("POST", path, body)

    def test_engine_busy_returns_429_envelope_and_recovers(self) -> None:
        srv = Wave2ServerFixture(
            env={"FAKE_UCI_HANG_GO_ONCE_FILE": os.path.join(self.srv.data_dir, "hang-once")},
            play_queue=1,
            go_timeout=0.6,
            stop_grace=0.2,
        )
        self.addCleanup(srv.close)
        results: dict[str, object] = {}

        def call_first() -> None:
            results["first"] = srv.json_request(
                "POST", "/api/engine/play", {"level": {"mode": "skill", "value": 4}}
            )

        first_thread = threading.Thread(target=call_first)
        first_thread.start()
        self.assertTrue(
            wait_for(
                lambda: os.path.exists(srv.log)
                and "go depth 12" in Path(srv.log).read_text(encoding="utf-8"),
                timeout=5.0,
            )
        )

        def call_second() -> None:
            results["second"] = srv.json_request(
                "POST", "/api/engine/play", {"level": {"mode": "skill", "value": 4}}
            )

        second_thread = threading.Thread(target=call_second)
        second_thread.start()
        self.assertTrue(
            wait_for(
                lambda: self._queued(srv) == 1,
                timeout=5.0,
            )
        )
        status, _, busy = srv.json_request(
            "POST", "/api/engine/play", {"level": {"mode": "skill", "value": 4}}
        )
        self.assertEqual(status, 429)
        self.assertEqual(busy["error"]["code"], "engine_busy")
        self.assertIn("queue is full", busy["error"]["message"])
        first_thread.join(timeout=5.0)
        second_thread.join(timeout=5.0)
        self.assertEqual(results["first"][0], 504)
        self.assertEqual(results["first"][2]["error"]["code"], "engine_timeout")
        self.assertEqual(results["second"][0], 200)
        self.assertEqual(results["second"][2]["move"]["uci"], "e2e4")

    @staticmethod
    def _queued(srv) -> int:
        status, _, payload = srv.json_request("GET", "/healthz")
        if status != 200:
            return -1
        pool = payload.get("engine", {}).get("pools", {}).get("play", {})
        return int(pool.get("queued", -1))

    def test_missing_engine_returns_503_error_envelopes(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        srv = Wave2ServerFixture(
            engine_path=os.path.join(tmp.name, "missing-stockfish"),
            openings_dir=OPENINGS_FIXTURE,
            puzzles_path=PUZZLES_FIXTURE,
        )
        self.addCleanup(srv.close)
        status, _, payload = srv.json_request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertFalse(payload["engine"]["ok"])
        self.assertEqual(payload["engine"]["error"], "binary_missing")
        status, _, payload = srv.json_request(
            "POST", "/api/engine/play", {"level": {"mode": "skill", "value": 4}}
        )
        self.assertEqual(status, 503)
        self.assertEqual(payload["error"]["code"], "engine_unavailable")
        status, _, job = srv.json_request(
            "POST", "/api/engine/analyze", {"fen": None, "moves": [], "depth": 2}
        )
        self.assertEqual(status, 200)
        status, headers, raw = srv.request(
            "GET", f"/api/engine/analyze/{job['analysis_id']}/events?format=ndjson"
        )
        self.assertEqual(status, 200)
        events = [json.loads(line) for line in raw.decode("utf-8").splitlines() if line]
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["code"], "engine_unavailable")


class MigrationRestoreAndLanSmokeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_restore_drill_from_v2_snapshot_migrates_and_keeps_backup(self) -> None:
        data_dir = self.root / "data"
        backup_dir = self.root / "backups"
        second_dir = self.root / "second"
        store = Store(data_dir / "chess.db", migrations=MIGRATIONS[:2])
        games, errors = parse_pgn('[Event "Restore"]\n[White "A"]\n[Black "B"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n')
        self.assertEqual(errors, [])
        stored = store.import_game(games[0])
        store.add_progress_event("study", {"ok": True})
        self.assertEqual(store.schema_version(), 2)
        store.close()

        backup = subprocess.run(
            [
                "bash",
                str(ROOT / "tools" / "backup.sh"),
                "--data-dir",
                str(data_dir),
                "--backup-dir",
                str(backup_dir),
                "--second-dir",
                str(second_dir),
            ],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(backup.returncode, 0, backup.stderr)
        self.assertIn("integrity=ok", backup.stdout)
        self.assertIn("schema_version=2", backup.stdout)

        port = free_port()
        env = dict(os.environ)
        env["CHESS_ENGINE_PATH"] = str(FIXTURE_ENGINE)
        env["FAKE_UCI_LOG"] = str(self.root / "restore-uci.log")
        drill = subprocess.run(
            [
                "bash",
                str(ROOT / "tools" / "restore-drill.sh"),
                "--backup-dir",
                str(backup_dir),
                "--port",
                str(port),
                "--app-dir",
                str(ROOT),
            ],
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        self.assertEqual(drill.returncode, 0, drill.stderr + "\n" + drill.stdout)
        self.assertIn("snapshot_schema=2", drill.stdout)
        self.assertIn("migrated_to=3", drill.stdout)
        self.assertIn("migration_backup=ok", drill.stdout)
        self.assertIn("PASS restore-drill:", drill.stdout)
        self.assertIsNotNone(stored["id"])

    def test_lan_smoke_dry_run_and_against_ephemeral_server(self) -> None:
        script = str(ROOT / "tools" / "lan-smoke.sh")
        dry = subprocess.run(
            ["bash", script, "--dry-run", "--deep"],
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn("schema>=3", dry.stdout)
        self.assertIn("api/toolbox/info", dry.stdout)

        srv = Wave2ServerFixture()
        self.addCleanup(srv.close)
        smoke = subprocess.run(
            [
                "bash",
                script,
                "--host",
                "127.0.0.1",
                "--port",
                str(srv.port),
                "--deep",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(smoke.returncode, 0, smoke.stderr + "\n" + smoke.stdout)
        self.assertIn("PASS lan-smoke", smoke.stdout)
        self.assertIn("deep toolbox", smoke.stdout)
        self.assertIn("deep games_export", smoke.stdout)

        strict = subprocess.run(
            [
                "bash",
                script,
                "--host",
                "127.0.0.1",
                "--port",
                str(srv.port),
                "--min-schema",
                "4",
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertNotEqual(strict.returncode, 0)
        self.assertIn("FAIL", strict.stdout)

    def test_lan_smoke_accepts_wildcard_listener(self) -> None:
        script = str(ROOT / "tools" / "lan-smoke.sh")
        srv = Wave2ServerFixture()
        self.addCleanup(srv.close)
        fake_bin = tempfile.TemporaryDirectory()
        self.addCleanup(fake_bin.cleanup)
        fake_ss = Path(fake_bin.name) / "ss"
        fake_ss.write_text(
            "#!/bin/sh\n"
            "printf 'State Recv-Q Send-Q Local Address:Port Peer Address:PortProcess\\n'\n"
            f"printf 'LISTEN 0 5 0.0.0.0:{srv.port} 0.0.0.0:*\\n'\n",
            encoding="utf-8",
        )
        fake_ss.chmod(0o755)
        env = dict(os.environ)
        env["PATH"] = fake_bin.name + os.pathsep + env.get("PATH", "")
        smoke = subprocess.run(
            [
                "bash",
                script,
                "--host",
                "127.0.0.1",
                "--port",
                str(srv.port),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            env=env,
        )
        self.assertEqual(smoke.returncode, 0, smoke.stderr + "\n" + smoke.stdout)
        self.assertIn("PASS  bind: wildcard listener", smoke.stdout)
        self.assertIn("PASS lan-smoke", smoke.stdout)

    def test_lan_smoke_fails_when_server_unreachable(self) -> None:
        port = free_port()
        result = subprocess.run(
            [
                "bash",
                str(ROOT / "tools" / "lan-smoke.sh"),
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FAIL", result.stdout)


if __name__ == "__main__":
    unittest.main()
