"""HTTP API integration tests with a temp DB and the recorded-UCI fake engine."""

from __future__ import annotations

import http.client
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from server import app

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "uci" / "fake_engine.py"

GOOD_PGN = """[Event "Import One"]
[White "Alice"]
[Black "Bob"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 1-0
"""

BAD_PGN = """[Event "Illegal"]
[White "C"]
[Black "D"]
[Result "*"]

1. e4 e5 2. Ke3 *
"""

MULTI_PGN = GOOD_PGN + "\n" + BAD_PGN


class ServerFixture:
    def __init__(self, env=None, **kwargs):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = self.tmp.name
        self.log = os.path.join(self.data_dir, "uci.log")
        merged = {"FAKE_UCI_LOG": self.log}
        if callable(env):
            merged.update(env(self.data_dir))
            env = None
        if env:
            merged.update(env)
        kwargs.setdefault("openings_dir", os.path.join(self.data_dir, "openings-empty"))
        kwargs.setdefault("puzzles_path", os.path.join(self.data_dir, "puzzles-empty.csv.gz"))
        self.httpd = app.make_server(
            "127.0.0.1",
            0,
            data_dir=self.data_dir,
            engine_path=str(kwargs.pop("engine_path", FIXTURE)),
            engine_env=merged,
            **kwargs,
        )
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3.0)
        self.tmp.cleanup()

    def request(
        self,
        method: str,
        path: str,
        body=None,
        *,
        headers: dict | None = None,
        raw_body: bytes | None = None,
        content_type: str | None = "application/json",
    ):
        h = dict(headers or {})
        data = None
        if raw_body is not None:
            data = raw_body
            if content_type is not None:
                h.setdefault("Content-Type", content_type)
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            if content_type is not None:
                h.setdefault("Content-Type", content_type)
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with self.opener.open(req, timeout=15) as resp:
                return resp.status, resp.headers, resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers, exc.read()

    def log_lines(self) -> list[str]:
        if not os.path.exists(self.log):
            return []
        return Path(self.log).read_text(encoding="utf-8").splitlines()

    def wait_log(self, needle: str, timeout: float = 3.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if needle in self.log_lines():
                return
            time.sleep(0.02)
        raise AssertionError(f"engine log never contained {needle!r}")


class ApiTestCase(unittest.TestCase):
    server_env = None
    server_kwargs: dict = {}

    def setUp(self) -> None:
        self.srv = ServerFixture(env=self.server_env, **dict(self.server_kwargs))
        self.addCleanup(self.srv.close)

    def json_request(self, method: str, path: str, body=None, **kwargs):
        status, headers, raw = self.srv.request(method, path, body, **kwargs)
        payload = json.loads(raw.decode("utf-8")) if raw else None
        return status, headers, payload


class HealthAndStaticTests(ApiTestCase):
    def test_healthz_reports_db_and_engine(self) -> None:
        status, headers, raw = self.srv.request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertIn("application/json", headers["Content-Type"])
        payload = json.loads(raw)
        self.assertEqual(payload["status"], "ok")
        self.assertIn("version", payload)
        self.assertEqual(payload["db"], "ready")
        self.assertEqual(payload["db_detail"]["schema_version"], 3)
        self.assertEqual(payload["db_detail"]["journal_mode"].lower(), "wal")
        self.assertTrue(payload["db_detail"]["foreign_keys"])
        engine = payload["engine"]
        self.assertTrue(engine["ok"])
        self.assertTrue(engine["available"])
        self.assertEqual(engine["threads"], 2)
        self.assertEqual(engine["hash_mb"], 128)
        self.assertEqual(engine["restarts"], 0)
        self.assertIsNone(engine["error"])
        self.assertIn("pools", engine)
        self.assertIn("openings", payload["data"])
        self.assertIn("puzzles", payload["data"])

    def test_static_serving_head_and_traversal_guard(self) -> None:
        status, headers, body = self.srv.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["Content-Type"])
        self.assertIn(b"Tempo", body)

        status, headers, _ = self.srv.request("GET", "/styles/main.css")
        self.assertEqual(status, 200)
        self.assertIn("text/css", headers["Content-Type"])

        status, headers, _ = self.srv.request("GET", "/app/main.js")
        self.assertEqual(status, 200)
        self.assertIn("javascript", headers["Content-Type"])

        status, headers, body = self.srv.request("HEAD", "/")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertGreater(int(headers["Content-Length"]), 0)

        for path in (
            "/../server/app.py",
            "/..%2fserver/app.py",
            "/%2e%2e/server/app.py",
            "/app/../../server/app.py",
            "/..",
            "/nope.txt",
        ):
            with self.subTest(path=path):
                status, _, payload_bytes = self.srv.request("GET", path)
                self.assertEqual(status, 404)
                payload = json.loads(payload_bytes)
                self.assertEqual(payload["error"]["code"], "not_found")

    def test_host_allowlist(self) -> None:
        status, _, payload = self.json_request("GET", "/healthz", headers={"Host": "evil.example"})
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "forbidden_host")
        status, _, _ = self.json_request("GET", "/healthz", headers={"Host": "127.0.0.1:9999"})
        self.assertEqual(status, 200)
        status, _, _ = self.json_request(
            "GET", "/healthz", headers={"Host": "192.168.100.204:8791"}
        )
        self.assertEqual(status, 200)
        status, _, _ = self.json_request("GET", "/healthz", headers={"Host": "localhost"})
        self.assertEqual(status, 200)
        status, _, payload = self.json_request("GET", "/healthz", headers={"Host": "localhost.evil"})
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "forbidden_host")

        # Missing Host header entirely.
        conn = http.client.HTTPConnection("127.0.0.1", self.srv.port, timeout=5)
        try:
            conn.putrequest("GET", "/healthz", skip_host=True)
            conn.endheaders()
            resp = conn.getresponse()
            self.assertEqual(resp.status, 403)
            self.assertEqual(json.loads(resp.read())["error"]["code"], "forbidden_host")
        finally:
            conn.close()

    def test_configured_hostname_allowlist(self) -> None:
        srv = ServerFixture(
            allowed_hosts=(
                "localhost,127.0.0.1,::1,192.168.100.204,powerdesk.local,powerdesk"
            )
        )
        self.addCleanup(srv.close)
        for host in ("powerdesk.local:8791", "powerdesk:8791"):
            with self.subTest(host=host):
                status, _, _ = srv.request("GET", "/healthz", headers={"Host": host})
                self.assertEqual(status, 200)
        status, _, raw = srv.request(
            "GET", "/healthz", headers={"Host": "powerdesk.evil:8791"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(raw)["error"]["code"], "forbidden_host")
        status, _, raw = srv.request(
            "POST",
            "/api/engine/cancel",
            {"analysis_id": "missing"},
            headers={"Origin": "http://powerdesk.local:8791"},
        )
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(raw)["error"]["code"], "unknown_analysis")

    def test_origin_and_fetch_site_allowlist(self) -> None:
        body = {"analysis_id": "missing"}
        status, _, payload = self.json_request(
            "POST", "/api/engine/cancel", body, headers={"Origin": "http://evil.example"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "forbidden_origin")
        status, _, payload = self.json_request(
            "POST", "/api/engine/cancel", body, headers={"Origin": "null"}
        )
        self.assertEqual(status, 403)
        status, _, payload = self.json_request(
            "POST", "/api/engine/cancel", body, headers={"Origin": f"http://127.0.0.1:{self.srv.port}"}
        )
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "unknown_analysis")
        status, _, _ = self.json_request(
            "POST", "/api/engine/cancel", body, headers={"Origin": "http://192.168.100.204:8791"}
        )
        self.assertEqual(status, 404)
        status, _, payload = self.json_request(
            "POST", "/api/engine/cancel", body, headers={"Sec-Fetch-Site": "cross-site"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"]["code"], "forbidden_origin")

    def test_json_body_limits_and_content_type(self) -> None:
        play = {"level": {"mode": "skill", "value": 4}}
        status, _, payload = self.json_request("POST", "/api/engine/play", play, content_type=None)
        self.assertEqual(status, 415)
        self.assertEqual(payload["error"]["code"], "unsupported_media_type")
        status, _, payload = self.json_request(
            "POST", "/api/engine/play", play, content_type="text/plain"
        )
        self.assertEqual(status, 415)
        status, _, payload = self.json_request(
            "POST", "/api/engine/play", raw_body=b"{bad json", content_type="application/json"
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_json")
        status, _, payload = self.json_request(
            "POST", "/api/engine/play", raw_body=b"", content_type="application/json"
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_json")
        status, _, payload = self.json_request("POST", "/api/engine/play", [])
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_request")
        big = b"x" * (1024 * 1024 + 1)
        status, _, payload = self.json_request(
            "POST", "/api/engine/play", raw_body=big, content_type="application/json"
        )
        self.assertEqual(status, 413)
        self.assertEqual(payload["error"]["code"], "payload_too_large")

        # /api/games/import allows the larger upload limit (10 MiB).
        comment = "a" * (1024 * 1024 + 64)
        pgn = f'[Event "Big"]\n[Result "*"]\n\n{{{comment}}}\n1. e4 e5 *\n'
        status, _, payload = self.json_request("POST", "/api/games/import", {"pgn": pgn})
        self.assertEqual(status, 200)
        self.assertEqual(len(payload["imported"]), 1)
        self.assertEqual(payload["errors"], [])

    def test_api_not_found_and_method_not_allowed(self) -> None:
        status, _, payload = self.json_request("GET", "/api/nope")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "not_found")
        status, headers, payload = self.json_request("GET", "/api/engine/cancel")
        self.assertEqual(status, 405)
        self.assertEqual(payload["error"]["code"], "method_not_allowed")
        self.assertEqual(headers["Allow"], "POST")
        status, headers, payload = self.json_request("POST", "/api/games", {"x": 1})
        self.assertEqual(status, 405)
        self.assertEqual(headers["Allow"], "GET")
        status, headers, payload = self.json_request("POST", "/healthz", {})
        self.assertEqual(status, 405)
        status, _, payload = self.json_request("DELETE", "/api/games/abc")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "game_not_found")


class EngineApiTests(ApiTestCase):
    def test_play_skill_and_elo_and_time_control_logged(self) -> None:
        status, _, result = self.json_request(
            "POST", "/api/engine/play", {"level": {"mode": "skill", "value": 4}}
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["move"], {"uci": "e2e4", "san": "e4"})
        self.assertIn("elapsed_ms", result)
        self.assertIn("score", result)
        self.assertIn("wdl", result)
        self.assertIn("depth", result)
        lines = self.srv.log_lines()
        self.assertIn("setoption name UCI_LimitStrength value false", lines)
        self.assertIn("setoption name Skill Level value 4", lines)
        self.assertIn("position startpos", lines)
        self.assertIn("go depth 12", lines)

        status, _, result = self.json_request(
            "POST",
            "/api/engine/play",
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
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["move"], {"uci": "d2d4", "san": "d4"})
        lines = self.srv.log_lines()
        self.assertIn("setoption name UCI_LimitStrength value true", lines)
        self.assertIn("setoption name UCI_Elo value 1600", lines)
        self.assertIn("setoption name Move Overhead value 25", lines)
        self.assertIn("position startpos moves e2e4 e7e5", lines)
        self.assertIn("go wtime 10000 btime 9000 winc 100 binc 50 movestogo 20", lines)

        # Again without persist=...: UCI log contains both skill and elo presets.
        self.assertTrue(any(line.startswith("setoption name Skill Level") for line in lines))

    def test_play_validation_errors(self) -> None:
        cases = [
            ({"level": {"mode": "bogus", "value": 4}}, 400, "invalid_request"),
            ({"level": {"mode": "skill", "value": 21}}, 400, "invalid_request"),
            ({"level": {"mode": "skill", "value": 4}, "time_control": {"wtime_ms": 10}}, 400, "invalid_request"),
            ({"fen": "not a fen", "level": {"mode": "skill", "value": 4}}, 400, "invalid_fen"),
            ({"moves": ["e2e5"], "level": {"mode": "skill", "value": 4}}, 400, "illegal_move"),
            (
                {"fen": "7k/6Q1/6K1/8/8/8/8/8 b - - 0 1", "level": {"mode": "skill", "value": 4}},
                409,
                "game_over",
            ),
            ({}, 400, "invalid_request"),
        ]
        for body, expected_status, code in cases:
            with self.subTest(body=body):
                status, _, payload = self.json_request("POST", "/api/engine/play", body)
                self.assertEqual(status, expected_status)
                self.assertEqual(payload["error"]["code"], code)
                self.assertIn("message", payload["error"])
        # No invalid request reached the engine.
        self.assertEqual(self.srv.log_lines(), [])

    def test_analyze_ndjson_and_sse_events(self) -> None:
        status, _, started = self.json_request(
            "POST",
            "/api/engine/analyze",
            {"fen": None, "moves": [], "depth": 5, "multipv": 2},
        )
        self.assertEqual(status, 200)
        self.assertFalse(started["final"])
        analysis_id = started["analysis_id"]

        status, headers, raw = self.srv.request("GET", f"/api/engine/analyze/{analysis_id}/events")
        self.assertEqual(status, 200)
        self.assertIn("application/x-ndjson", headers["Content-Type"])
        events = [json.loads(line) for line in raw.decode().splitlines() if line.strip()]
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
        lines = self.srv.log_lines()
        self.assertIn("setoption name MultiPV value 2", lines)
        self.assertIn("go depth 5", lines)

        # SSE stream format via Accept header.
        status, headers, raw_sse = self.srv.request(
            "GET",
            f"/api/engine/analyze/{analysis_id}/events",
            headers={"Accept": "text/event-stream"},
        )
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", headers["Content-Type"])
        text = raw_sse.decode()
        blocks = [block for block in text.split("\n\n") if block.strip()]
        self.assertEqual(len(blocks), len(events))
        for block, expected in zip(blocks, events):
            self.assertTrue(block.startswith("data: "))
            self.assertEqual(json.loads(block[len("data: ") :]), expected)

        # Explicit format query param also works.
        status, headers, raw_sse2 = self.srv.request(
            "GET", f"/api/engine/analyze/{analysis_id}/events?format=sse"
        )
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", headers["Content-Type"])
        self.assertIn(b"data: ", raw_sse2)

        # Finished job cancel returns stopped:false; unknown ids 404.
        status, _, payload = self.json_request("POST", "/api/engine/cancel", {"analysis_id": analysis_id})
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"stopped": False})
        status, _, payload = self.json_request("POST", "/api/engine/cancel", {"analysis_id": "nope"})
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "unknown_analysis")
        status, _, payload = self.json_request("GET", "/api/engine/analyze/nope/events")
        self.assertEqual(status, 404)
        status, _, payload = self.json_request("POST", "/api/engine/cancel", {})
        self.assertEqual(status, 400)

    def test_analyze_validation_errors(self) -> None:
        bad = [
            {"multipv": 0},
            {"multipv": 6},
            {"depth": 41},
            {"movetime_ms": 60001},
            {"elo": 100},
            {"skill": 21},
            {"fen": "bad fen"},
            {"moves": ["e2e5"]},
        ]
        for body in bad:
            with self.subTest(body=body):
                status, _, payload = self.json_request("POST", "/api/engine/analyze", body)
                self.assertEqual(status, 400)
                self.assertIn(payload["error"]["code"], ("invalid_request", "invalid_fen", "illegal_move"))


class GamesApiTests(ApiTestCase):
    def test_import_dedupe_errors_list_detail(self) -> None:
        status, _, payload = self.json_request("POST", "/api/games/import", {"pgn": MULTI_PGN})
        self.assertEqual(status, 200)
        self.assertEqual(len(payload["imported"]), 1)
        self.assertEqual(len(payload["errors"]), 1)
        self.assertEqual(payload["errors"][0]["index"], 1)
        self.assertIn("ply 3", payload["errors"][0]["message"])
        entry = payload["imported"][0]
        self.assertFalse(entry["duplicate"])
        self.assertEqual(entry["headers"]["Event"], "Import One")
        self.assertEqual(entry["result"], "1-0")
        self.assertEqual(entry["moves_count"], 4)
        self.assertEqual(entry["source"], "upload")
        self.assertEqual(len(entry["sha256"]), 64)
        self.assertIn("final_fen", entry)
        game_id = entry["game_id"]

        # Duplicate import (same game, different formatting) dedupes by sha256.
        status, _, again = self.json_request(
            "POST",
            "/api/games/import",
            {"pgn": "[Event \"Import One\"]\n[White \"Alice\"]\n[Black \"Bob\"]\n[Result \"1-0\"]\n\n{note} 1.e4 e5 2.Nf3 Nc6 1-0\n"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(again["imported"]), 1)
        self.assertTrue(again["imported"][0]["duplicate"])
        self.assertEqual(again["imported"][0]["game_id"], game_id)

        status, _, listing = self.json_request("GET", "/api/games")
        self.assertEqual(status, 200)
        self.assertEqual(listing["total"], 1)
        self.assertEqual(listing["limit"], 50)
        self.assertEqual(listing["offset"], 0)
        self.assertEqual(len(listing["games"]), 1)
        listed = listing["games"][0]
        self.assertEqual(listed["id"], game_id)
        self.assertEqual(listed["moves_count"], 4)
        self.assertEqual(listed["white"], "Alice")
        self.assertNotIn("pgn", listed)

        status, _, detail = self.json_request("GET", f"/api/games/{game_id}")
        self.assertEqual(status, 200)
        self.assertEqual(detail["headers"]["White"], "Alice")
        self.assertEqual(detail["moves_count"], 4)
        self.assertEqual([m["san"] for m in detail["moves"]], ["e4", "e5", "Nf3", "Nc6"])
        self.assertEqual(detail["moves"][0]["uci"], "e2e4")
        self.assertIn("fen_before", detail["moves"][0])
        self.assertIn("fen_after", detail["moves"][0])
        self.assertIn("pgn", detail)

        status, _, payload = self.json_request("GET", "/api/games/missing-id")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "game_not_found")

        status, _, payload = self.json_request("GET", "/api/games?source=upload")
        self.assertEqual(payload["total"], 1)
        status, _, payload = self.json_request("GET", "/api/games?source=lichess")
        self.assertEqual(payload["total"], 0)
        status, _, payload = self.json_request("GET", "/api/games?result=1-0")
        self.assertEqual(payload["total"], 1)
        status, _, payload = self.json_request("GET", "/api/games?limit=0")
        self.assertEqual(status, 400)
        status, _, payload = self.json_request("GET", "/api/games?limit=201")
        self.assertEqual(status, 400)
        status, _, payload = self.json_request("GET", "/api/games?offset=-1")
        self.assertEqual(status, 400)
        status, _, payload = self.json_request("GET", "/api/games?limit=x")
        self.assertEqual(status, 400)

    def test_import_validation_errors(self) -> None:
        cases = [
            ({}, 400, "invalid_request"),
            ({"pgn": ""}, 400, "invalid_request"),
            ({"pgn": 123}, 400, "invalid_request"),
            ({"pgn": GOOD_PGN, "source": "bogus"}, 400, "invalid_request"),
            ({"pgn": GOOD_PGN, "source_url": "x" * 2049}, 400, "invalid_request"),
            ({"pgn": "   \n\n"}, 400, "invalid_request"),
            ({"pgn": BAD_PGN}, 200, None),
        ]
        for body, expected_status, code in cases:
            with self.subTest(body=str(body)[:40]):
                status, _, payload = self.json_request("POST", "/api/games/import", body)
                self.assertEqual(status, expected_status)
                if code is not None:
                    self.assertEqual(payload["error"]["code"], code)
                else:
                    self.assertEqual(payload["imported"], [])
                    self.assertEqual(len(payload["errors"]), 1)

    def test_import_source_url_and_engine_source(self) -> None:
        status, _, payload = self.json_request(
            "POST",
            "/api/games/import",
            {"pgn": GOOD_PGN, "source": "lichess", "source_url": "https://example.test/game/1"},
        )
        self.assertEqual(status, 200)
        entry = payload["imported"][0]
        self.assertEqual(entry["source"], "lichess")
        status, _, detail = self.json_request("GET", f"/api/games/{entry['game_id']}")
        self.assertEqual(detail["source_url"], "https://example.test/game/1")

    def test_openings_lookup_stub(self) -> None:
        fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
        query = urllib.parse.urlencode({"fen": fen})
        status, _, payload = self.json_request("GET", f"/api/openings/lookup?{query}")
        self.assertEqual(status, 200)
        self.assertEqual(
            payload,
            {"eco": None, "name": None, "matched": False, "source": "chess-openings-cc0"},
        )
        status, _, payload = self.json_request("GET", "/api/openings/lookup?play=e2e4")
        self.assertEqual(status, 200)
        self.assertFalse(payload["matched"])
        status, _, payload = self.json_request("GET", "/api/openings/lookup")
        self.assertEqual(status, 400)
        status, _, payload = self.json_request("GET", "/api/openings/lookup?fen=bad")
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"]["code"], "invalid_fen")


class EngineFailureApiTests(ApiTestCase):
    def test_engine_unavailable_returns_503_and_stream_error(self) -> None:
        missing = os.path.join(self.srv.data_dir, "no-such-engine")
        # Use a dedicated fixture with a missing engine binary.
        srv = ServerFixture(engine_path=missing)
        self.addCleanup(srv.close)
        status, _, payload = srv.request("GET", "/healthz")
        self.assertEqual(status, 200)
        health = json.loads(payload)
        self.assertEqual(health["status"], "ok")
        self.assertFalse(health["engine"]["ok"])
        self.assertEqual(health["engine"]["error"], "binary_missing")

        status, _, payload = srv.request("POST", "/api/engine/play", {"level": {"mode": "skill", "value": 4}})
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(payload)["error"]["code"], "engine_unavailable")

        status, _, payload = srv.request("POST", "/api/engine/analyze", {"depth": 4})
        self.assertEqual(status, 200)
        analysis_id = json.loads(payload)["analysis_id"]
        status, _, raw = srv.request("GET", f"/api/engine/analyze/{analysis_id}/events")
        events = [json.loads(line) for line in raw.decode().splitlines() if line.strip()]
        self.assertEqual(events[-1]["type"], "error")
        self.assertEqual(events[-1]["code"], "engine_unavailable")

    def test_engine_crash_restart_over_api(self) -> None:
        srv = ServerFixture(
            env=lambda d: {"FAKE_UCI_CRASH_ONCE_FILE": os.path.join(d, "crash-once")},
            go_timeout=2.0,
        )
        self.addCleanup(srv.close)
        body = {"level": {"mode": "skill", "value": 4}}
        status, _, raw = srv.request("POST", "/api/engine/play", body)
        self.assertEqual(status, 502)
        payload = json.loads(raw)
        self.assertEqual(payload["error"]["code"], "engine_crash")
        status, _, raw = srv.request("POST", "/api/engine/play", body)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["move"]["uci"], "e2e4")
        health = json.loads(srv.request("GET", "/healthz")[2])
        self.assertGreaterEqual(health["engine"]["restarts"], 1)

    def test_engine_timeout_over_api(self) -> None:
        srv = ServerFixture(
            env=lambda d: {"FAKE_UCI_HANG_GO_ONCE_FILE": os.path.join(d, "hang-once")},
            go_timeout=0.35,
            stop_grace=0.15,
        )
        self.addCleanup(srv.close)
        body = {"level": {"mode": "skill", "value": 4}}
        started = time.monotonic()
        status, _, raw = srv.request("POST", "/api/engine/play", body)
        elapsed = time.monotonic() - started
        self.assertEqual(status, 504)
        payload = json.loads(raw)
        self.assertEqual(payload["error"]["code"], "engine_timeout")
        self.assertTrue(payload["error"]["details"]["killed"])
        self.assertLess(elapsed, 3.0)
        status, _, raw = srv.request("POST", "/api/engine/play", body)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["move"]["uci"], "e2e4")
        health = json.loads(srv.request("GET", "/healthz")[2])
        self.assertGreaterEqual(health["engine"]["restarts"], 1)


class AnalyzeCancelApiTests(ApiTestCase):
    server_env = {"FAKE_UCI_SLOW_FIRST_GO": "1"}
    server_kwargs = {"go_timeout": 5.0}

    def test_cancel_running_analysis_streams_cancelled_bestmove(self) -> None:
        status, _, started = self.json_request(
            "POST", "/api/engine/analyze", {"depth": 20}
        )
        self.assertEqual(status, 200)
        analysis_id = started["analysis_id"]

        conn = http.client.HTTPConnection("127.0.0.1", self.srv.port, timeout=10)
        try:
            conn.request(
                "GET",
                f"/api/engine/analyze/{analysis_id}/events",
                headers={"Accept": "application/x-ndjson"},
            )
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            first_line = resp.readline()
            self.assertTrue(first_line)
            first_event = json.loads(first_line.decode())
            self.assertEqual(first_event["type"], "info")
            self.srv.wait_log("go depth 20")

            cancel_status, _, cancel_raw = self.srv.request(
                "POST", "/api/engine/cancel", {"analysis_id": analysis_id}
            )
            self.assertEqual(cancel_status, 200)
            self.assertEqual(json.loads(cancel_raw), {"stopped": True})

            rest = []
            while True:
                line = resp.readline()
                if not line:
                    break
                if line.strip():
                    rest.append(json.loads(line.decode()))
        finally:
            conn.close()
        events = [first_event] + rest
        self.assertEqual(events[-1]["type"], "bestmove")
        self.assertEqual(events[-1]["bestmove"], "e2e4")
        self.assertTrue(events[-1].get("cancelled"))
        self.assertIn("stop", self.srv.log_lines())

        # Cancel again reports stopped:false; a fresh analysis completes normally.
        status, _, payload = self.json_request(
            "POST", "/api/engine/cancel", {"analysis_id": analysis_id}
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"stopped": False})

        status, _, started2 = self.json_request("POST", "/api/engine/analyze", {"depth": 3})
        self.assertEqual(status, 200)
        status, _, raw = self.srv.request(
            "GET", f"/api/engine/analyze/{started2['analysis_id']}/events"
        )
        events2 = [json.loads(line) for line in raw.decode().splitlines() if line.strip()]
        self.assertEqual(len([e for e in events2 if e["type"] == "info"]), 3)
        self.assertEqual(events2[-1], {"type": "bestmove", "bestmove": "e2e4"})


if __name__ == "__main__":
    unittest.main()
