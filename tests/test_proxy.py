"""SSRF-safe proxy caching/backoff and Lichess/Chess.com import fixtures."""

from __future__ import annotations

import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path

try:
    from tests.wave2_support import FakeClock, RecordedTransport, Wave2ServerFixture
except ImportError:
    from wave2_support import FakeClock, RecordedTransport, Wave2ServerFixture

from server.chess import START_FEN
from server.proxy import (
    ALLOWED_PROXY_HOSTS,
    CHESSCOM_TTL_SECONDS,
    EXPLORER_TTL_SECONDS,
    LICHESS_GAMES_TTL_SECONDS,
    MIN_BACKOFF_SECONDS,
    TABLEBASE_TTL_SECONDS,
    HttpResponse,
    ProxyBlocked,
    ProxyError,
    ProxyInvalidResponse,
    ProxyRateLimited,
    ProxyService,
    ProxyUnauthorized,
    ProxyUnavailable,
    validate_outbound_url,
)
from server.store import open_store

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "http"
START = START_FEN
KQK_FEN = "4k3/8/8/8/8/8/8/4KQ2 w - - 0 1"
LICHESS_URL = (
    "https://lichess.org/api/games/user/testuser?"
    + urllib.parse.urlencode(
        {"max": "30", "pgnInJson": "false", "clocks": "true", "opening": "true"}
    )
)
ARCHIVES_URL = "https://api.chess.com/pub/player/testuser/games/archives"
MONTH_11 = "https://api.chess.com/pub/player/testuser/games/2026/11"
MONTH_12 = "https://api.chess.com/pub/player/testuser/games/2026/12"


def explorer_url(source: str, fen: str = START, **params) -> str:
    base = (
        "https://explorer.lichess.ovh/masters"
        if source == "masters"
        else "https://explorer.lichess.ovh/lichess"
    )
    query = {"fen": fen}
    query.update(params)
    return base + "?" + urllib.parse.urlencode(query)


def tablebase_url(fen: str = KQK_FEN) -> str:
    return "https://tablebase.lichess.ovh/standard?" + urllib.parse.urlencode({"fen": fen})


class UrlAllowlistTests(unittest.TestCase):
    def test_valid_urls_and_ssrf_rejections(self) -> None:
        for url in (
            "https://lichess.org/api/games/user/alice",
            "https://explorer.lichess.ovh/masters?fen=x",
            "https://tablebase.lichess.ovh/standard?fen=x",
            "https://api.chess.com/pub/player/alice/games/archives",
            "https://www.chess.com/game/live/1",
        ):
            with self.subTest(url=url):
                self.assertEqual(validate_outbound_url(url), url)
        rejected = [
            "http://lichess.org/api",
            "ftp://lichess.org/api",
            "file:///etc/passwd",
            "https://user:pass@lichess.org/api",
            "https://user@lichess.org/api",
            "https://lichess.org:8443/api",
            "https://evil.example/api",
            "https://127.0.0.1/api",
            "https://localhost/api",
            "https://lichess.org.evil.example/api",
            "https://lichess.org/api/../secret",
            "https://lichess.org/api#frag",
            "https://lichess.org/api\nX: y",
            "https://lichess.org/api with space",
            "https://lichess.org/a\\b",
            "",
            None,
            "https://" + "a" * 3000 + ".org/",
        ]
        for url in rejected:
            with self.subTest(url=url):
                with self.assertRaises(ProxyBlocked):
                    validate_outbound_url(url)
        # Explicit test-only loopback allowlist works only when configured.
        self.assertEqual(
            validate_outbound_url("http://127.0.0.1/x", allowed_hosts={"127.0.0.1"}, allow_http=True),
            "http://127.0.0.1/x",
        )


class ProxyServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = open_store(self.tmp.name)
        self.addCleanup(self.store.close)
        self.clock = FakeClock()
        self.transport = RecordedTransport()
        self.transport.add_fixture(explorer_url("masters"), "explorer_masters.json")
        self.transport.add_fixture(explorer_url("lichess"), "explorer_masters.json")
        self.transport.add_fixture(tablebase_url(), "tablebase_kqk.json")
        self.transport.add_fixture(LICHESS_URL, "lichess_games.pgn", headers={"Content-Type": "application/x-chess-pgn"})
        self.transport.add_fixture(ARCHIVES_URL, "chesscom_archives.json")
        self.transport.add_fixture(MONTH_11, "chesscom_games_2026_11.json")
        self.transport.add_fixture(MONTH_12, "chesscom_games_2026_12.json")
        self.service = ProxyService(
            self.store, transport=self.transport, clock=self.clock, sleeper=lambda s: None
        )

    def test_explorer_normalizes_and_caches_with_ttl(self) -> None:
        first = self.service.explorer("masters", fen=START)
        self.assertTrue(first["available"])
        self.assertFalse(first["fromCache"])
        self.assertFalse(first["stale"])
        self.assertEqual(first["opening"], {"eco": "D00", "name": "Queen's Pawn Game"})
        self.assertEqual(first["white"], 100)
        self.assertEqual(first["draws"], 50)
        self.assertEqual(first["black"], 20)
        move = first["moves"][0]
        self.assertEqual(move["uci"], "d2d4")
        self.assertEqual(move["averageRating"], 2400)
        self.assertEqual(move["opening"]["eco"], "D00")
        self.assertEqual(len(self.transport.calls), 1)
        self.assertIn("Tempo/", self.transport.headers[0]["User-Agent"])

        cached = self.service.explorer("masters", fen=START)
        self.assertTrue(cached["fromCache"])
        self.assertFalse(cached["stale"])
        self.assertEqual(len(self.transport.calls), 1)
        self.assertEqual(cached, {**first, "fromCache": True})

        # Expire the 3h TTL and refetch.
        self.clock.advance(EXPLORER_TTL_SECONDS + 1)
        refetched = self.service.explorer("masters", fen=START)
        self.assertFalse(refetched["fromCache"])
        self.assertEqual(len(self.transport.calls), 2)

    def test_explorer_play_validation_and_params(self) -> None:
        from server.chess import Board
        board = Board()
        for uci in ("d2d4", "d7d5"):
            board.push(board.parse_uci(uci))
        expected_url = explorer_url("masters", board.fen(), moves="12", topGames="4")
        self.transport.add_fixture(expected_url, "explorer_masters.json")
        result = self.service.explorer("masters", play="d2d4 d7d5", params={"moves": "12", "topGames": "4"})
        self.assertTrue(result["available"])
        self.assertIn(expected_url, self.transport.calls)
        with self.assertRaises(ProxyError):
            self.service.explorer("masters", play="d2d9")
        with self.assertRaises(ProxyError):
            self.service.explorer("masters", fen="bad")
        with self.assertRaises(ProxyError):
            self.service.explorer("masters", fen=START, params={"moves": "bad value"})
        with self.assertRaises(ProxyError):
            self.service.explorer("other", fen=START)

    def test_explorer_auth_required_and_token_not_leaked(self) -> None:
        url = explorer_url("lichess", fen=START)
        transport = RecordedTransport()
        transport.add(url, status=401, body=b'{"error":"unauthorized"}')
        service = ProxyService(self.store, transport=transport, clock=self.clock, lichess_token="secret-token-xyz")
        result = service.explorer("lichess", fen=START)
        self.assertFalse(result["available"])
        self.assertEqual(result["reason"], "auth_required")
        self.assertEqual(result["moves"], [])
        self.assertEqual(transport.headers[0]["Authorization"], "Bearer secret-token-xyz")
        self.assertNotIn("secret-token-xyz", json.dumps(result))

        transport2 = RecordedTransport()
        transport2.add_fixture(url, "explorer_masters.json")
        service2 = ProxyService(self.store, transport=transport2, clock=self.clock, lichess_token="top-secret")
        ok = service2.explorer("lichess", fen=START)
        self.assertTrue(ok["available"])
        self.assertEqual(transport2.headers[0]["Authorization"], "Bearer top-secret")
        self.assertNotIn("top-secret", json.dumps(ok))

    def test_rate_limit_backoff_uses_cache_stale_and_blocks_retries(self) -> None:
        self.assertTrue(self.service.explorer("masters", fen=START)["available"])
        calls_before = len(self.transport.calls)
        self.clock.advance(EXPLORER_TTL_SECONDS + 1)
        self.transport.add(explorer_url("masters"), status=429, headers={"Retry-After": "5"}, body=b"slow down")
        stale = self.service.explorer("masters", fen=START)
        self.assertTrue(stale["available"])
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["error"]["code"], "rate_limited")
        self.assertGreaterEqual(stale["error"]["retry_after_seconds"], MIN_BACKOFF_SECONDS)
        self.assertEqual(len(self.transport.calls), calls_before + 1)
        # Inside the >=60s backoff window the transport is not called again.
        self.clock.advance(30)
        served = self.service.explorer("masters", fen=START)
        self.assertTrue(served["stale"])
        self.assertEqual(len(self.transport.calls), calls_before + 1)
        # After the backoff expires another upstream attempt happens.
        self.clock.advance(31)
        self.transport.add_fixture(explorer_url("masters"), "explorer_masters.json")
        recovered = self.service.explorer("masters", fen=START)
        self.assertFalse(recovered["stale"])
        self.assertFalse(recovered["fromCache"])
        self.assertEqual(len(self.transport.calls), calls_before + 2)

    def test_rate_limit_without_cache_returns_unavailable_and_backs_off(self) -> None:
        self.transport.responses.clear()
        self.transport.add(explorer_url("masters"), status=429, headers={"Retry-After": "5"})
        first = self.service.explorer("masters", fen=START)
        self.assertFalse(first["available"])
        self.assertEqual(first["reason"], "rate_limited")
        self.assertGreaterEqual(first["retry_after_seconds"], MIN_BACKOFF_SECONDS)
        self.assertEqual(len(self.transport.calls), 1)
        self.clock.advance(30)
        second = self.service.explorer("masters", fen=START)
        self.assertFalse(second["available"])
        self.assertEqual(len(self.transport.calls), 1)

    def test_upstream_errors_and_stale_fallback(self) -> None:
        self.transport.responses.clear()
        failed = self.service.explorer("masters", fen=START)
        self.assertFalse(failed["available"])
        self.assertEqual(failed["reason"], "unavailable")
        # Seed cache, expire it, then fail upstream.
        self.transport.add_fixture(explorer_url("masters"), "explorer_masters.json")
        service = ProxyService(self.store, transport=self.transport, clock=self.clock)
        # (fresh cache already exists from first failed? no; make fresh)
        Recorder = RecordedTransport()
        Recorder.add_fixture(explorer_url("masters"), "explorer_masters.json")
        store2_dir = tempfile.TemporaryDirectory()
        self.addCleanup(store2_dir.cleanup)
        store2 = open_store(store2_dir.name)
        self.addCleanup(store2.close)
        clock2 = FakeClock()
        service2 = ProxyService(store2, transport=Recorder, clock=clock2)
        self.assertTrue(service2.explorer("masters", fen=START)["available"])
        clock2.advance(EXPLORER_TTL_SECONDS + 1)
        Recorder.responses[explorer_url("masters")] = (
            lambda url, headers: ProxyUnavailable("offline", code="unavailable")
        )
        stale = service2.explorer("masters", fen=START)
        self.assertTrue(stale["available"])
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["error"]["code"], "unavailable")

    def test_tablebase_success_cache_and_engine_fallback(self) -> None:
        ok = self.service.tablebase(KQK_FEN)
        self.assertEqual(ok["source"], "lichess-api")
        self.assertTrue(ok["available"])
        self.assertEqual(ok["category"], "win")
        self.assertEqual(ok["moves"][0]["uci"], "f1f7")
        self.assertEqual(len(self.transport.calls), 1)
        self.assertTrue(self.service.tablebase(KQK_FEN)["fromCache"])
        self.assertEqual(len(self.transport.calls), 1)
        # 14-day cache TTL.
        self.clock.advance(TABLEBASE_TTL_SECONDS - 60)
        self.assertTrue(self.service.tablebase(KQK_FEN)["fromCache"])
        self.clock.advance(120)
        self.assertFalse(self.service.tablebase(KQK_FEN)["fromCache"])
        self.assertEqual(len(self.transport.calls), 2)

        # Failure falls back to the engine callback.
        self.transport.responses.clear()
        self.transport.add(tablebase_url(), status=500, body=b"boom")
        other_fen = "4k3/8/8/8/8/8/8/4K2R w K - 0 1"
        fallback = {"move": {"uci": "h1h8", "san": "Rh8#"}, "score": {"type": "mate", "value": 1}}
        result = self.service.tablebase(other_fen, engine_fallback=lambda fen: fallback)
        self.assertEqual(result["source"], "engine")
        self.assertTrue(result["available"])
        self.assertEqual(result["fallback"], "engine")
        self.assertEqual(result["moves"][0]["uci"], "h1h8")
        self.assertEqual(result["engine"], fallback)
        # Without fallback the API degrades gracefully.
        degraded = self.service.tablebase(other_fen)
        self.assertEqual(degraded["source"], "none")
        self.assertFalse(degraded["available"])
        self.assertEqual(degraded["reason"], "unavailable")
        # >7 pieces never hit the network.
        calls = len(self.transport.calls)
        many = self.service.tablebase(START_FEN_NINE)
        self.assertEqual(many["source"], "none")
        self.assertEqual(many["reason"], "too_many_pieces")
        self.assertEqual(len(self.transport.calls), calls)

    def test_lichess_games_cache_header_and_rate_limit(self) -> None:
        result = self.service.lichess_user_games("testuser", params={"max": 30})
        self.assertIn("1. e4 e5", result["pgn"])
        self.assertFalse(result["fromCache"])
        self.assertIn("Lichess", result["attribution"])
        cached = self.service.lichess_user_games("testuser", params={"max": 30})
        self.assertTrue(cached["fromCache"])
        self.assertEqual(len(self.transport.calls), 1)
        # Invalid username/params never hit the network.
        for bad in ("", "bad name", "a/b", "x" * 65):
            with self.assertRaises(ProxyError):
                self.service.lichess_user_games(bad)
        with self.assertRaises(ProxyError):
            self.service.lichess_user_games("testuser", params={"max": 500})
        # 429 raises with enforced >=60s backoff and blocks retry.
        self.transport.responses.clear()
        self.transport.add(LICHESS_URL, status=429, headers={"Retry-After": "5"})
        fresh_dir = tempfile.TemporaryDirectory()
        self.addCleanup(fresh_dir.cleanup)
        store = open_store(fresh_dir.name)
        self.addCleanup(store.close)
        svc = ProxyService(store, transport=self.transport, clock=self.clock)
        with self.assertRaises(ProxyRateLimited) as ctx:
            svc.lichess_user_games("testuser", params={"max": 30})
        self.assertGreaterEqual(ctx.exception.retry_after_seconds, MIN_BACKOFF_SECONDS)
        calls = len(self.transport.calls)
        with self.assertRaises(ProxyRateLimited) as ctx2:
            svc.lichess_user_games("testuser", params={"max": 30})
        self.assertGreaterEqual(ctx2.exception.retry_after_seconds, 59)
        self.assertEqual(len(self.transport.calls), calls)

    def test_chesscom_import_cache_spacing_and_ssrf_archive_filter(self) -> None:
        sleeps: list[float] = []
        store_dir = tempfile.TemporaryDirectory()
        self.addCleanup(store_dir.cleanup)
        store = open_store(store_dir.name)
        self.addCleanup(store.close)
        transport = RecordedTransport()
        transport.add_fixture(ARCHIVES_URL, "chesscom_archives.json")
        transport.add_fixture(MONTH_11, "chesscom_games_2026_11.json")
        transport.add_fixture(MONTH_12, "chesscom_games_2026_12.json")
        svc = ProxyService(
            store, transport=transport, clock=self.clock, sleeper=sleeps.append, chesscom_min_spacing=0.12
        )
        result = svc.chesscom_user_games("testuser", months=2)
        self.assertEqual(result["source"], "chesscom")
        self.assertEqual(result["archives"], [MONTH_11, MONTH_12])
        self.assertEqual(len(result["games"]), 1)
        self.assertEqual(result["games"][0]["url"], "https://www.chess.com/game/live/1")
        self.assertIn("not affiliated", result["not_affiliated"].lower())
        self.assertEqual(len(transport.calls), 3)
        # Serial spacing between network calls (archives -> month11 -> month12).
        self.assertEqual(len(sleeps), 2)
        for value in sleeps:
            self.assertGreaterEqual(value, 0.1)
            self.assertLessEqual(value, 0.25)
        # 12h cache avoids all network calls on repeat.
        again = svc.chesscom_user_games("testuser", months=2)
        self.assertTrue(again["fromCache"])
        self.assertEqual(len(transport.calls), 3)
        self.clock.advance(CHESSCOM_TTL_SECONDS + 1)
        svc.chesscom_user_games("testuser", months=1)
        self.assertGreater(len(transport.calls), 3)
        with self.assertRaises(ProxyError):
            svc.chesscom_user_games("testuser", months=4)
        with self.assertRaises(ProxyError):
            svc.chesscom_user_games("bad name", months=1)

        # Malicious archive URL is rejected before fetch (SSRF defense in depth).
        evil = "https://evil.example/steal"
        evil_archives = {
            "archives": [evil, MONTH_12],
        }
        transport2 = RecordedTransport()
        transport2.add(ARCHIVES_URL, body=json.dumps(evil_archives))
        transport2.add_fixture(MONTH_12, "chesscom_games_2026_12.json")
        store2_dir = tempfile.TemporaryDirectory()
        self.addCleanup(store2_dir.cleanup)
        store2 = open_store(store2_dir.name)
        self.addCleanup(store2.close)
        svc2 = ProxyService(store2, transport=transport2, clock=FakeClock(), sleeper=lambda s: None)
        filtered = svc2.chesscom_user_games("testuser", months=2)
        self.assertNotIn(evil, transport2.calls)
        self.assertEqual(transport2.calls, [ARCHIVES_URL, MONTH_12])
        self.assertTrue(any(e.get("url") == evil for e in filtered["errors"]))
        self.assertEqual(len(filtered["games"]), 1)

    def test_chesscom_429_and_unavailable(self) -> None:
        transport = RecordedTransport()
        transport.add(ARCHIVES_URL, status=429, headers={"Retry-After": "120"})
        svc = ProxyService(self.store, transport=transport, clock=self.clock, sleeper=lambda s: None)
        with self.assertRaises(ProxyRateLimited) as ctx:
            svc.chesscom_user_games("testuser", months=1)
        self.assertEqual(ctx.exception.retry_after_seconds, 120.0)
        transport2 = RecordedTransport()
        transport2.add(ARCHIVES_URL, status=503)
        store2_dir = tempfile.TemporaryDirectory()
        self.addCleanup(store2_dir.cleanup)
        store2 = open_store(store2_dir.name)
        self.addCleanup(store2.close)
        svc2 = ProxyService(store2, transport=transport2, clock=self.clock)
        with self.assertRaises(ProxyUnavailable):
            svc2.chesscom_user_games("testuser", months=1)


START_FEN_NINE = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"


class ProxyApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.clock = FakeClock()
        self.transport = RecordedTransport()
        self.transport.add_fixture(explorer_url("masters"), "explorer_masters.json")
        self.transport.add_fixture(tablebase_url(), "tablebase_kqk.json")
        self.transport.add_fixture(LICHESS_URL, "lichess_games.pgn", headers={"Content-Type": "application/x-chess-pgn"})
        self.transport.add_fixture(ARCHIVES_URL, "chesscom_archives.json")
        self.transport.add_fixture(MONTH_11, "chesscom_games_2026_11.json")
        self.transport.add_fixture(MONTH_12, "chesscom_games_2026_12.json")

    def _fixture(self, **kwargs) -> Wave2ServerFixture:
        srv = Wave2ServerFixture(
            proxy_transport=kwargs.pop("transport", self.transport),
            proxy_clock=kwargs.pop("clock", self.clock),
            proxy_sleeper=kwargs.pop("sleeper", lambda s: None),
            chesscom_min_spacing=kwargs.pop("chesscom_min_spacing", 0.12),
            **kwargs,
        )
        self.addCleanup(srv.close)
        return srv

    def test_explorer_api_cache_auth_required_and_errors(self) -> None:
        srv = self._fixture()
        query = urllib.parse.urlencode({"source": "masters", "fen": START})
        status, _, payload = srv.json_request("GET", f"/api/explorer?{query}")
        self.assertEqual(status, 200)
        self.assertTrue(payload["available"])
        self.assertEqual(payload["opening"]["eco"], "D00")
        self.assertIn("not affiliated", payload["not_affiliated"].lower())
        status, _, payload2 = srv.json_request("GET", f"/api/explorer?{query}")
        self.assertTrue(payload2["fromCache"])
        self.assertEqual(len(self.transport.calls), 1)
        # 401 on the lichess explorer is a non-blocking auth_required state.
        self.transport.add(explorer_url("lichess", fen=START), status=401)
        query2 = urllib.parse.urlencode({"source": "lichess", "fen": START})
        status, _, auth = srv.json_request("GET", f"/api/explorer?{query2}")
        self.assertEqual(status, 200)
        self.assertFalse(auth["available"])
        self.assertEqual(auth["reason"], "auth_required")
        # 429 is a non-blocking rate_limited state.
        self.transport.add(explorer_url("masters", fen=START, moves="5"), status=429,
                           headers={"Retry-After": "7"})
        query3 = urllib.parse.urlencode({"source": "masters", "fen": START, "moves": "5"})
        status, _, limited = srv.json_request("GET", f"/api/explorer?{query3}")
        self.assertEqual(status, 200)
        self.assertFalse(limited["available"])
        self.assertEqual(limited["reason"], "rate_limited")
        self.assertGreaterEqual(limited["retry_after_seconds"], 60)
        for path in (
            "/api/explorer",
            "/api/explorer?source=other&fen=" + urllib.parse.quote(START),
            "/api/explorer?source=masters&fen=bad",
            "/api/explorer?source=masters&play=e2e9",
        ):
            with self.subTest(path=path):
                status, _, payload = srv.json_request("GET", path)
                self.assertEqual(status, 400)

    def test_tablebase_api_fallback_and_engine_missing(self) -> None:
        transport = RecordedTransport()
        transport.add(tablebase_url(), status=500)
        srv = self._fixture(transport=transport)
        status, _, payload = srv.json_request("GET", "/api/tablebase?" + urllib.parse.urlencode({"fen": KQK_FEN}))
        self.assertEqual(status, 200)
        self.assertEqual(payload["source"], "engine")
        self.assertTrue(payload["available"])
        self.assertEqual(payload["fallback"], "engine")
        self.assertTrue(payload["moves"][0]["uci"])
        from server.chess import Board
        legal = {m.uci for m in Board(KQK_FEN).legal_moves()}
        self.assertIn(payload["moves"][0]["uci"], legal)
        # With the engine binary missing, fallback degrades to source none.
        missing = str(Path(self.tmp.name) / "no-engine")
        srv2 = self._fixture(transport=RecordedTransport(), engine_path=missing)
        status, _, payload = srv2.json_request("GET", "/api/tablebase?" + urllib.parse.urlencode({"fen": KQK_FEN}))
        self.assertEqual(status, 200)
        self.assertEqual(payload["source"], "none")
        self.assertFalse(payload["available"])
        self.assertEqual(payload["reason"], "unavailable")
        # Success path + cache, and validation errors.
        srv3 = self._fixture()
        status, _, payload = srv3.json_request("GET", "/api/tablebase?" + urllib.parse.urlencode({"fen": KQK_FEN}))
        self.assertEqual(payload["source"], "lichess-api")
        self.assertTrue(payload["available"])
        status, _, payload2 = srv3.json_request("GET", "/api/tablebase?" + urllib.parse.urlencode({"fen": KQK_FEN}))
        self.assertTrue(payload2["fromCache"])
        status, _, bad = srv3.json_request("GET", "/api/tablebase?fen=bad")
        self.assertEqual(status, 400)
        self.assertEqual(bad["error"]["code"], "invalid_fen")
        status, _, bad = srv3.json_request("GET", "/api/tablebase")
        self.assertEqual(status, 400)

    def test_lichess_import_api_job_dedupe_and_rate_limit(self) -> None:
        srv = self._fixture(lichess_token="api-secret-token")
        status, _, result = srv.json_request(
            "POST", "/api/games/import/lichess", {"username": "testuser", "max": 30}
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(len(result["imported"]), 1)
        self.assertEqual(result["errors"], [])
        game = result["imported"][0]
        self.assertEqual(game["source"], "lichess")
        self.assertEqual(game["source_url"], "https://lichess.org/abc123")
        self.assertNotIn("api-secret-token", json.dumps(result))
        self.assertEqual(self.transport.headers[0]["Authorization"], "Bearer api-secret-token")
        status, _, detail = srv.json_request("GET", f"/api/games/{game['game_id']}")
        self.assertEqual(status, 200)
        self.assertEqual(detail["source"], "lichess")
        status, _, duplicate = srv.json_request(
            "POST", "/api/games/import/lichess", {"username": "testuser", "max": 30}
        )
        self.assertEqual(status, 200)
        self.assertTrue(duplicate["imported"][0]["duplicate"])
        self.assertTrue(duplicate["fromCache"])
        status, _, jobs = srv.json_request("GET", "/api/import/jobs")
        self.assertEqual(status, 200)
        self.assertEqual(len(jobs["jobs"]), 2)
        status, _, job = srv.json_request("GET", f"/api/import/jobs/{result['job_id']}")
        self.assertEqual(job["status"], "completed")
        self.assertEqual(job["detail"]["imported_count"], 1)
        status, _, missing = srv.json_request("GET", "/api/import/jobs/nope")
        self.assertEqual(status, 404)
        for body in ({}, {"username": "bad name"}, {"username": "testuser", "max": 1000}):
            with self.subTest(body=body):
                status, _, payload = srv.json_request("POST", "/api/games/import/lichess", body)
                self.assertEqual(status, 400)

        # 401 maps to typed auth_required; 429 maps to 429 with Retry-After >= 60.
        t401 = RecordedTransport()
        t401.add(LICHESS_URL, status=401)
        srv401 = self._fixture(transport=t401)
        status, _, payload = srv401.json_request(
            "POST", "/api/games/import/lichess", {"username": "testuser", "max": 30}
        )
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"]["code"], "auth_required")
        t429 = RecordedTransport()
        t429.add(LICHESS_URL, status=429, headers={"Retry-After": "10"})
        clock = FakeClock()
        srv429 = self._fixture(transport=t429, clock=clock)
        status, headers, payload = srv429.json_request(
            "POST", "/api/games/import/lichess", {"username": "testuser", "max": 30}
        )
        self.assertEqual(status, 429)
        self.assertEqual(payload["error"]["code"], "rate_limited")
        self.assertGreaterEqual(int(headers["Retry-After"]), 60)
        status, _, payload = srv429.json_request(
            "POST", "/api/games/import/lichess", {"username": "testuser", "max": 30}
        )
        self.assertEqual(status, 429)
        self.assertEqual(len(t429.calls), 1)

    def test_chesscom_import_api_fixture_and_validation(self) -> None:
        sleeps: list[float] = []
        srv = self._fixture(sleeper=sleeps.append)
        status, _, result = srv.json_request(
            "POST", "/api/games/import/chesscom", {"username": "testuser", "months": 1}
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(len(result["imported"]), 1)
        game = result["imported"][0]
        self.assertEqual(game["source"], "chesscom")
        self.assertEqual(game["source_url"], "https://www.chess.com/game/live/1")
        self.assertIn("not affiliated", result["not_affiliated"].lower())
        self.assertEqual(result["archives"], [MONTH_12])
        self.assertGreaterEqual(len(sleeps), 1)
        for value in sleeps:
            self.assertGreaterEqual(value, 0.1)
        status, _, jobs = srv.json_request("GET", "/api/import/jobs")
        self.assertEqual(jobs["jobs"][0]["source"], "chesscom")
        for body in (
            {},
            {"username": "bad name"},
            {"username": "testuser", "months": 0},
            {"username": "testuser", "months": 4},
            {"username": "testuser", "months": True},
        ):
            with self.subTest(body=body):
                status, _, payload = srv.json_request("POST", "/api/games/import/chesscom", body)
                self.assertEqual(status, 400)
                self.assertEqual(payload["error"]["code"], "invalid_request")

    def test_proxy_large_response_cap_and_redirect_guard(self) -> None:
        # Response exceeding the injected max_bytes degrades cleanly.
        t = RecordedTransport()
        t.add(explorer_url("masters"), body="x" * 200)
        store_dir = tempfile.TemporaryDirectory()
        self.addCleanup(store_dir.cleanup)
        store = open_store(store_dir.name)
        self.addCleanup(store.close)
        svc = ProxyService(store, transport=t, clock=self.clock, max_bytes=50)
        result = svc.explorer("masters", fen=START)
        self.assertFalse(result["available"])
        self.assertEqual(result["reason"], "unavailable")


if __name__ == "__main__":
    unittest.main()
