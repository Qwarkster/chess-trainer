"""Bootstrap smoke tests for Tempo. Run: python3 -m unittest discover -s tests -v"""

from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import server
from server import app

ROOT = Path(__file__).resolve().parent.parent


class BootstrapTests(unittest.TestCase):
    def test_package_imports(self) -> None:
        self.assertTrue(server.__version__)

    def test_web_shell_exists(self) -> None:
        index = ROOT / "web" / "index.html"
        self.assertTrue(index.is_file())
        html = index.read_text(encoding="utf-8")
        self.assertIn("<title>Tempo", html)

    def test_no_github_workflows(self) -> None:
        workflows = ROOT / ".github" / "workflows"
        files = [p for p in workflows.rglob("*") if p.is_file()] if workflows.exists() else []
        self.assertEqual(files, [])

    def test_resolve_static_blocks_traversal(self) -> None:
        self.assertIsNone(app.resolve_static("/../server/app.py"))
        self.assertIsNotNone(app.resolve_static("/index.html"))

    def test_health_payload(self) -> None:
        payload = app.health_payload()
        self.assertEqual(payload["status"], "ok")
        self.assertIn("version", payload)
        self.assertIn("db", payload)


class ServerSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.httpd = app.make_server("127.0.0.1", 0)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)

    def _get(self, path: str) -> tuple[int, str, bytes]:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{self.port}{path}", timeout=5) as resp:
            return resp.status, resp.headers.get("Content-Type", ""), resp.read()

    def test_healthz(self) -> None:
        status, ctype, body = self._get("/healthz")
        self.assertEqual(status, 200)
        self.assertIn("application/json", ctype)
        payload = json.loads(body)
        self.assertEqual(payload["status"], "ok")

    def test_index(self) -> None:
        status, ctype, body = self._get("/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", ctype)
        self.assertIn(b"Tempo", body)

    def test_missing_is_404(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get("/nope.txt")
        self.assertEqual(ctx.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
