"""Shared helpers for Wave 2 HTTP/integration tests."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from server import app
from server.proxy import HttpResponse, ProxyUnavailable

ROOT = Path(__file__).resolve().parent.parent
FIXTURE_ENGINE = ROOT / "tests" / "fixtures" / "uci" / "fake_engine.py"
FIXTURE_ROOT = ROOT / "tests" / "fixtures"
OPENINGS_FIXTURE = FIXTURE_ROOT / "openings"
PUZZLES_FIXTURE = FIXTURE_ROOT / "puzzles" / "puzzles.csv.gz"
HTTP_FIXTURE = FIXTURE_ROOT / "http"


class RecordedTransport:
    """Injected transport returning recorded HTTP fixtures and recording calls."""

    def __init__(self, responses=None, *, default=None):
        self.responses = dict(responses or {})
        self.default = default
        self.calls: list[str] = []
        self.headers: list[dict] = []
        self.limits: list[int] = []

    def add(self, url: str, status: int = 200, body: bytes | str = b"", headers: dict | None = None) -> None:
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.responses[url] = HttpResponse(status, headers or {}, body)

    def add_fixture(self, url: str, filename: str, status: int = 200, headers: dict | None = None) -> None:
        path = HTTP_FIXTURE / filename
        self.responses[url] = HttpResponse(status, headers or {}, path.read_bytes())

    def fetch(self, url: str, *, headers: dict | None = None, timeout: float = 10.0, max_bytes: int = 5 * 1024 * 1024) -> HttpResponse:
        self.calls.append(url)
        self.headers.append(dict(headers or {}))
        self.limits.append(max_bytes)
        entry = self.responses.get(url, self.default)
        if entry is None:
            raise ProxyUnavailable(f"no recorded fixture for {url}", code="unavailable")
        if callable(entry):
            result = entry(url, headers or {})
            if isinstance(result, Exception):
                raise result
            return result
        if isinstance(result := entry, HttpResponse):
            return result
        if isinstance(entry, tuple):
            status, body, hdrs = entry
            if isinstance(body, str):
                body = body.encode("utf-8")
            return HttpResponse(status, hdrs or {}, body)
        raise ProxyUnavailable(f"bad fixture entry for {url}", code="unavailable")


class FakeClock:
    def __init__(self, start: str = "2026-12-29T12:00:00Z"):
        from datetime import datetime, timezone

        text = start.replace("Z", "+00:00")
        self.current = datetime.fromisoformat(text).astimezone(timezone.utc)

    def __call__(self):
        return self.current

    def advance(self, seconds: float) -> None:
        from datetime import timedelta

        self.current = self.current + timedelta(seconds=float(seconds))


class Wave2ServerFixture:
    def __init__(
        self,
        *,
        env: dict | None = None,
        openings_dir: str | os.PathLike | None = OPENINGS_FIXTURE,
        puzzles_path: str | os.PathLike | None = PUZZLES_FIXTURE,
        proxy_transport=None,
        proxy_clock=None,
        proxy_sleeper=None,
        proxy_allowed_hosts=None,
        proxy_timeout: float = 10.0,
        lichess_token: str | None = None,
        chesscom_min_spacing: float = 0.12,
        engine_path: str | os.PathLike | None = FIXTURE_ENGINE,
        data_dir: str | os.PathLike | None = None,
        **kwargs,
    ) -> None:
        self.tmp = None
        if data_dir is None:
            self.tmp = tempfile.TemporaryDirectory()
            self.data_dir = self.tmp.name
        else:
            self.data_dir = str(data_dir)
        self.log = os.path.join(self.data_dir, "uci.log")
        merged = {"FAKE_UCI_LOG": self.log}
        if env:
            merged.update(env)
        self.httpd = app.make_server(
            "127.0.0.1",
            0,
            data_dir=self.data_dir,
            engine_path=str(engine_path) if engine_path is not None else None,
            engine_env=merged,
            openings_dir=openings_dir,
            puzzles_path=puzzles_path,
            proxy_transport=proxy_transport,
            proxy_clock=proxy_clock,
            proxy_sleeper=proxy_sleeper,
            proxy_allowed_hosts=proxy_allowed_hosts,
            proxy_timeout=proxy_timeout,
            lichess_token=lichess_token,
            chesscom_min_spacing=chesscom_min_spacing,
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
        if self.tmp is not None:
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

    def json_request(self, method: str, path: str, body=None, **kwargs):
        status, headers, raw = self.request(method, path, body, **kwargs)
        payload = json.loads(raw.decode("utf-8")) if raw else None
        return status, headers, payload
