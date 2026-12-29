"""Tiny regex router and Request/Response helpers for the stdlib server."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Callable, Iterable
from urllib.parse import parse_qs

from .errors import ApiError
from .security import JSON_BODY_LIMIT


@dataclass
class Request:
    method: str
    path: str
    raw_path: str
    query: dict[str, list[str]]
    headers: object
    body: bytes
    params: dict[str, str]
    state: object
    client_address: tuple | None = None

    def header(self, name: str, default: str | None = None) -> str | None:
        value = self.headers.get(name)  # type: ignore[attr-defined]
        return default if value is None else value

    def query_one(self, name: str, default: str | None = None) -> str | None:
        values = self.query.get(name)
        if not values:
            return default
        return values[0]

    def json(self, max_bytes: int = JSON_BODY_LIMIT):
        if len(self.body) > max_bytes:
            raise ApiError(
                413,
                "payload_too_large",
                f"request body exceeds {max_bytes} bytes",
                details={"limit_bytes": max_bytes},
            )
        content_type = (self.header("Content-Type") or "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            raise ApiError(
                415,
                "unsupported_media_type",
                "Content-Type must be application/json",
            )
        if not self.body:
            raise ApiError(400, "invalid_json", "request body is empty")
        try:
            return json.loads(self.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, "invalid_json", f"invalid JSON body: {exc}") from exc


@dataclass
class Response:
    status: int = 200
    body: bytes = b""
    content_type: str = "application/json; charset=utf-8"
    headers: dict[str, str] = field(default_factory=dict)
    stream: Iterable[bytes] | None = None

    @classmethod
    def json(cls, payload, status: int = 200, headers: dict[str, str] | None = None) -> "Response":
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return cls(
            status=status,
            body=body,
            content_type="application/json; charset=utf-8",
            headers=dict(headers or {}),
        )


HandlerFn = Callable[[Request], Response]


class Router:
    def __init__(self) -> None:
        self._routes: list[tuple[str, re.Pattern[str], HandlerFn]] = []

    def add(self, method: str, pattern: str, handler: HandlerFn) -> None:
        self._routes.append((method.upper(), re.compile(pattern), handler))

    def lookup(
        self, method: str, path: str
    ) -> tuple[HandlerFn | None, dict[str, str], list[str] | None]:
        matched_any = False
        allowed: list[str] = []
        for route_method, regex, handler in self._routes:
            match = regex.match(path)
            if not match:
                continue
            matched_any = True
            if route_method == method:
                return handler, match.groupdict(), None
            allowed.append(route_method)
        if matched_any:
            return None, {}, sorted(set(allowed))
        return None, {}, None


def parse_query(raw_query: str) -> dict[str, list[str]]:
    if not raw_query:
        return {}
    return parse_qs(raw_query, keep_blank_values=True)
