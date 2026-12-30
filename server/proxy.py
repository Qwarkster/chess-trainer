"""SSRF-safe outbound proxies for Lichess/Chess.com explorer, tablebase and imports.

All requests go through an explicit host allowlist, HTTPS-only URL validation,
timeouts, response size caps, an ``api_cache`` cache with stale fallback and a
per-source 429 backoff (>= 60 s). Tests inject a fixture transport.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from server.chess import Board
from server.chess.types import InvalidFen

ALLOWED_PROXY_HOSTS = frozenset(
    {
        "explorer.lichess.ovh",
        "tablebase.lichess.ovh",
        "lichess.org",
        "api.chess.com",
        "www.chess.com",
    }
)
DEFAULT_TIMEOUT = 10.0
MAX_RESPONSE_BYTES = 5 * 1024 * 1024
MAX_IMPORT_BYTES = 10 * 1024 * 1024
EXPLORER_TTL_SECONDS = 3 * 3600
TABLEBASE_TTL_SECONDS = 14 * 24 * 3600
LICHESS_GAMES_TTL_SECONDS = 6 * 3600
CHESSCOM_TTL_SECONDS = 12 * 3600
MIN_BACKOFF_SECONDS = 60.0
CHESSCOM_MIN_SPACING = 0.12
USER_AGENT = "Tempo/0.1.0 (self-hosted chess trainer; +https://github.com/Qwarkster/chess-trainer)"
LICHESS_USER_AGENT = "Tempo/0.1.0 (self-hosted chess trainer)"
NOT_AFFILIATED = (
    "Tempo is not affiliated with, endorsed by or sponsored by Chess.com or Lichess; "
    "all trademarks belong to their respective owners."
)
USERNAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
EXPOLORER_FEN_MAX = 200


class ProxyError(RuntimeError):
    """Base error for outbound proxy operations."""

    def __init__(self, message: str, *, code: str = "proxy_error", details=None) -> None:
        super().__init__(message)
        self.code = code
        self.details = details


class ProxyBlocked(ProxyError):
    """URL rejected by the allowlist/SSRF guard."""


class ProxyUnavailable(ProxyError):
    """Network failure, timeout or upstream 5xx."""


class ProxyInvalidResponse(ProxyError):
    """Upstream returned malformed JSON/content or exceeded the size cap."""


class ProxyUnauthorized(ProxyError):
    """Upstream returned 401/403 (e.g. anonymous Lichess explorer)."""


class ProxyRateLimited(ProxyError):
    """Upstream returned 429; carries the enforced backoff in seconds."""

    def __init__(self, message: str, retry_after_seconds: float) -> None:
        super().__init__(message, code="rate_limited", details={"retry_after_seconds": retry_after_seconds})
        self.retry_after_seconds = retry_after_seconds


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_iso(value: str) -> datetime:
    text = str(value)
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _coerce_now(value) -> datetime:
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    if isinstance(value, str):
        return _parse_iso(value)
    raise TypeError("clock must return a datetime, timestamp or ISO string")


def validate_outbound_url(
    url: str,
    *,
    allowed_hosts=ALLOWED_PROXY_HOSTS,
    allow_http: bool = False,
) -> str:
    """Validate an outbound URL against the allowlist (SSRF-safe)."""
    if not isinstance(url, str) or not url:
        raise ProxyBlocked("URL must be a non-empty string", code="invalid_url")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url):
        raise ProxyBlocked("URL contains control characters", code="invalid_url")
    if len(url) > 2048:
        raise ProxyBlocked("URL is too long", code="invalid_url")
    if "\\" in url or any(ch.isspace() for ch in url):
        raise ProxyBlocked("URL contains whitespace or backslashes", code="invalid_url")
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError as exc:
        raise ProxyBlocked(f"malformed URL: {exc}", code="invalid_url") from exc
    allowed_schemes = {"https"} | ({"http"} if allow_http else set())
    if parts.scheme.lower() not in allowed_schemes:
        raise ProxyBlocked("URL scheme is not allowed", code="invalid_url")
    if parts.username is not None or parts.password is not None:
        raise ProxyBlocked("URL userinfo is not allowed", code="invalid_url")
    host = (parts.hostname or "").lower()
    if not host or host not in {h.lower() for h in allowed_hosts}:
        raise ProxyBlocked("URL host is not allowlisted", code="host_not_allowed")
    if parts.port is not None and parts.port not in (443, 80 if allow_http else 443):
        raise ProxyBlocked("URL port is not allowed", code="invalid_url")
    if parts.fragment:
        raise ProxyBlocked("URL fragments are not allowed", code="invalid_url")
    path = parts.path or "/"
    if not path.startswith("/"):
        raise ProxyBlocked("URL path must start with /", code="invalid_url")
    for segment in path.split("/"):
        if segment in ("..", "."):
            raise ProxyBlocked("URL path traversal is not allowed", code="invalid_url")
    return url


class HttpResponse:
    def __init__(self, status: int, headers: dict | None = None, body: bytes = b"") -> None:
        self.status = int(status)
        self.headers = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        self.body = bytes(body or b"")

    def header(self, name: str, default=None):
        return self.headers.get(name.lower(), default)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class UrllibTransport:
    """Minimal stdlib HTTP transport with validated redirects, timeout and size cap."""

    def __init__(self, *, allowed_hosts=ALLOWED_PROXY_HOSTS, allow_http: bool = False) -> None:
        self.allowed_hosts = frozenset(h.lower() for h in allowed_hosts)
        self.allow_http = allow_http
        self._opener = urllib.request.build_opener(_NoRedirect(), urllib.request.ProxyHandler({}))

    def fetch(
        self,
        url: str,
        *,
        headers: dict | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_bytes: int = MAX_RESPONSE_BYTES,
    ) -> HttpResponse:
        current = validate_outbound_url(
            url, allowed_hosts=self.allowed_hosts, allow_http=self.allow_http
        )
        for _hop in range(4):
            request = urllib.request.Request(current, headers=dict(headers or {}), method="GET")
            try:
                with self._opener.open(request, timeout=timeout) as response:
                    body = response.read(max_bytes + 1)
                    if len(body) > max_bytes:
                        raise ProxyInvalidResponse(
                            f"upstream response exceeds {max_bytes} bytes", code="response_too_large"
                        )
                    return HttpResponse(response.status, dict(response.headers.items()), body)
            except urllib.error.HTTPError as exc:
                status = exc.code
                resp_headers = dict(exc.headers.items()) if exc.headers else {}
                if status in (301, 302, 303, 307, 308):
                    location = resp_headers.get("Location") or resp_headers.get("location")
                    if not location:
                        return HttpResponse(status, resp_headers, b"")
                    absolute = urllib.parse.urljoin(current, location)
                    current = validate_outbound_url(
                        absolute, allowed_hosts=self.allowed_hosts, allow_http=self.allow_http
                    )
                    continue
                try:
                    body = exc.read(max_bytes + 1)
                except Exception:  # noqa: BLE001
                    body = b""
                if len(body) > max_bytes:
                    raise ProxyInvalidResponse(
                        f"upstream response exceeds {max_bytes} bytes", code="response_too_large"
                    )
                return HttpResponse(status, resp_headers, body)
            except ProxyError:
                raise
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                raise ProxyUnavailable(f"upstream request failed: {exc}", code="unavailable") from exc
        raise ProxyUnavailable("too many upstream redirects", code="too_many_redirects")


def _hash_key(*parts) -> str:
    raw = json.dumps(parts, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:40]


def _int_or_zero(value) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def _parse_retry_after(headers: dict) -> float:
    raw = None
    for key, value in headers.items():
        if key.lower() == "retry-after":
            raw = value
            break
    delay = MIN_BACKOFF_SECONDS
    if raw is not None:
        try:
            parsed = float(str(raw).strip())
            if parsed >= 0:
                delay = parsed
        except ValueError:
            delay = MIN_BACKOFF_SECONDS
    return max(MIN_BACKOFF_SECONDS, delay)


class ProxyService:
    """Cached, rate-limited, allowlisted proxy facade for the HTTP API."""

    def __init__(
        self,
        store,
        *,
        transport=None,
        allowed_hosts=ALLOWED_PROXY_HOSTS,
        timeout: float = DEFAULT_TIMEOUT,
        max_bytes: int = MAX_RESPONSE_BYTES,
        clock=None,
        sleeper=None,
        lichess_token: str | None = None,
        chesscom_min_spacing: float = CHESSCOM_MIN_SPACING,
        user_agent: str = USER_AGENT,
        offline: bool = False,
    ) -> None:
        self.store = store
        self.allowed_hosts = frozenset(h.lower() for h in allowed_hosts)
        self.transport = transport or UrllibTransport(allowed_hosts=self.allowed_hosts)
        self.timeout = float(timeout)
        self.max_bytes = int(max_bytes)
        self._clock = clock or _utc_now
        self._sleep = sleeper or time.sleep
        self.lichess_token = lichess_token
        self.chesscom_min_spacing = float(chesscom_min_spacing)
        self.user_agent = user_agent
        self.offline = bool(offline)
        self._backoff_until: dict[str, datetime] = {}
        self._last_network: dict[str, float] = {}
        self._monotonic = time.monotonic

    # ------------------------------------------------------------- helpers
    def now(self) -> datetime:
        return _coerce_now(self._clock())

    def _backoff_remaining(self, source: str, now: datetime | None = None) -> float:
        until = self._backoff_until.get(source)
        if until is None:
            return 0.0
        moment = now or self.now()
        remaining = (until - moment).total_seconds()
        if remaining <= 0:
            self._backoff_until.pop(source, None)
            return 0.0
        return remaining

    def clear_backoff(self, source: str | None = None) -> None:
        if source is None:
            self._backoff_until.clear()
        else:
            self._backoff_until.pop(source, None)

    def _cached_fetch(
        self,
        *,
        source: str,
        url: str,
        cache_key: str,
        ttl_seconds: int,
        headers: dict | None = None,
        parse_json: bool = True,
        max_bytes: int | None = None,
        min_spacing: float = 0.0,
        backoff_bucket: str | None = None,
        allow_stale: bool = True,
    ) -> tuple[object, dict]:
        bucket = backoff_bucket or source
        now = self.now()
        cached = self.store.get_api_cache(cache_key)
        cached_fresh = False
        if cached is not None:
            try:
                cached_fresh = now < _parse_iso(cached["expires_at"])
            except (ValueError, TypeError):
                cached_fresh = False
        if cached is not None and cached_fresh:
            payload = cached["payload"]
            if isinstance(payload, dict) and "text" in payload and not parse_json:
                return payload["text"], {
                    "stale": False,
                    "from_cache": True,
                    "fetched_at": cached["fetched_at"],
                    "error": None,
                }
            return payload, {
                "stale": False,
                "from_cache": True,
                "fetched_at": cached["fetched_at"],
                "error": None,
            }
        stale_payload = None
        stale_meta = None
        if self.offline:
            if allow_stale and cached is not None:
                payload = cached["payload"]
                if isinstance(payload, dict) and "text" in payload and not parse_json:
                    stale_payload = payload["text"]
                else:
                    stale_payload = payload
                return stale_payload, {
                    "stale": True,
                    "from_cache": True,
                    "fetched_at": cached["fetched_at"],
                    "error": {"code": "offline", "message": "offline mode is enabled"},
                }
            raise ProxyUnavailable("offline mode is enabled", code="offline")
        if cached is not None:
            payload = cached["payload"]
            if isinstance(payload, dict) and "text" in payload and not parse_json:
                stale_payload = payload["text"]
            else:
                stale_payload = payload
            stale_meta = {
                "stale": True,
                "from_cache": True,
                "fetched_at": cached["fetched_at"],
                "error": None,
            }
        remaining = self._backoff_remaining(bucket, now)
        if remaining > 0:
            if allow_stale and stale_payload is not None:
                meta = dict(stale_meta or {})
                meta["error"] = {
                    "code": "rate_limited",
                    "message": "upstream rate-limit backoff is active",
                    "retry_after_seconds": math.ceil(remaining),
                }
                return stale_payload, meta
            raise ProxyRateLimited("upstream rate-limit backoff is active", math.ceil(remaining))

        if min_spacing > 0 and bucket in self._last_network:
            self._sleep(min_spacing)
        self._last_network[bucket] = self._monotonic()
        try:
            response = self.transport.fetch(
                url,
                headers=headers or {},
                timeout=self.timeout,
                max_bytes=max_bytes or self.max_bytes,
            )
        except ProxyError as exc:
            if allow_stale and stale_payload is not None:
                meta = dict(stale_meta or {})
                meta["error"] = {"code": exc.code, "message": str(exc)}
                return stale_payload, meta
            raise

        if response.status == 429:
            delay = _parse_retry_after(response.headers)
            self._backoff_until[bucket] = self.now() + timedelta(seconds=delay)
            if allow_stale and stale_payload is not None:
                meta = dict(stale_meta or {})
                meta["error"] = {
                    "code": "rate_limited",
                    "message": "upstream rate limited the request",
                    "retry_after_seconds": delay,
                }
                return stale_payload, meta
            raise ProxyRateLimited("upstream rate limited the request", delay)
        if response.status in (401, 403):
            raise ProxyUnauthorized(
                f"upstream returned {response.status}", code="auth_required"
            )
        if response.status >= 400:
            error = ProxyUnavailable(
                f"upstream returned status {response.status}", code="upstream_error"
            )
            if allow_stale and stale_payload is not None:
                meta = dict(stale_meta or {})
                meta["error"] = {"code": error.code, "message": str(error)}
                return stale_payload, meta
            raise error

        body = response.body
        if len(body) > (max_bytes or self.max_bytes):
            error = ProxyInvalidResponse("upstream response exceeds size cap", code="response_too_large")
            if allow_stale and stale_payload is not None:
                meta = dict(stale_meta or {})
                meta["error"] = {"code": error.code, "message": str(error)}
                return stale_payload, meta
            raise error
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError as exc:
            error = ProxyInvalidResponse(f"upstream response is not UTF-8: {exc}", code="invalid_response")
            if allow_stale and stale_payload is not None:
                meta = dict(stale_meta or {})
                meta["error"] = {"code": error.code, "message": str(error)}
                return stale_payload, meta
            raise error
        if parse_json:
            try:
                data = json.loads(text)
            except json.JSONDecodeError as exc:
                error = ProxyInvalidResponse(f"upstream returned invalid JSON: {exc}", code="invalid_json")
                if allow_stale and stale_payload is not None:
                    meta = dict(stale_meta or {})
                    meta["error"] = {"code": error.code, "message": str(error)}
                    return stale_payload, meta
                raise error
            cache_payload = data
            result = data
        else:
            cache_payload = {"text": text}
            result = text

        fetched_at = _iso(self.now())
        expires_at = _iso(self.now() + timedelta(seconds=ttl_seconds))
        self.store.put_api_cache(cache_key, source, cache_payload, fetched_at, expires_at)
        return result, {"stale": False, "from_cache": False, "fetched_at": fetched_at, "error": None}

    # ----------------------------------------------------------- explorer
    def _normalize_explorer(self, source: str, data: dict, meta: dict) -> dict:
        moves = []
        for item in data.get("moves") or []:
            if not isinstance(item, dict):
                continue
            opening = item.get("opening") if isinstance(item.get("opening"), dict) else None
            moves.append(
                {
                    "uci": item.get("uci"),
                    "san": item.get("san"),
                    "averageRating": item.get("averageRating"),
                    "white": _int_or_zero(item.get("white")),
                    "draws": _int_or_zero(item.get("draws")),
                    "black": _int_or_zero(item.get("black")),
                    "opening": {"eco": opening.get("eco"), "name": opening.get("name")}
                    if opening
                    else None,
                }
            )
        opening = data.get("opening") if isinstance(data.get("opening"), dict) else None
        payload = {
            "source": source,
            "available": True,
            "opening": {"eco": opening.get("eco"), "name": opening.get("name")}
            if opening
            else None,
            "white": _int_or_zero(data.get("white")),
            "draws": _int_or_zero(data.get("draws")),
            "black": _int_or_zero(data.get("black")),
            "moves": moves,
            "topGames": data.get("topGames") if isinstance(data.get("topGames"), list) else [],
            "recentGames": data.get("recentGames")
            if isinstance(data.get("recentGames"), list)
            else [],
            "fetchedAt": meta.get("fetched_at") or _iso(self.now()),
            "stale": bool(meta.get("stale")),
            "fromCache": bool(meta.get("from_cache")),
        }
        if meta.get("error"):
            payload["error"] = meta["error"]
        return payload

    def explorer(
        self,
        source: str,
        *,
        fen: str | None = None,
        play: str | None = None,
        params: dict | None = None,
    ) -> dict:
        if source not in ("masters", "lichess"):
            raise ProxyError("source must be 'masters' or 'lichess'", code="invalid_source")
        if fen is None and play is None:
            raise ProxyError("fen or play is required", code="invalid_request")
        board = Board()
        if fen is not None:
            try:
                board = Board.from_fen(fen)
            except InvalidFen as exc:
                raise ProxyError(str(exc), code="invalid_fen") from exc
        if play is not None:
            tokens = [t for t in str(play).replace(",", " ").split() if t]
            if len(tokens) > 200:
                raise ProxyError("play move list is too long", code="invalid_request")
            try:
                for token in tokens:
                    try:
                        move = board.parse_uci(token)
                    except Exception:
                        move = board.parse_san(token)
                    board.push(move)
            except Exception as exc:  # IllegalMove
                raise ProxyError(f"illegal play move: {exc}", code="illegal_move") from exc
        canonical_fen = board.fen()
        allowed_params = {
            "ratings": re.compile(r"^[0-9, ]{1,64}$"),
            "speeds": re.compile(r"^[a-z_, ]{1,64}$"),
            "since": re.compile(r"^\d{4}-\d{2}$"),
            "until": re.compile(r"^\d{4}-\d{2}$"),
            "moves": re.compile(r"^\d{1,3}$"),
            "topGames": re.compile(r"^\d{1,3}$"),
            "recentGames": re.compile(r"^\d{1,3}$"),
            "history": re.compile(r"^(true|false)$"),
        }
        query: dict[str, str] = {"fen": canonical_fen}
        for key, raw in (params or {}).items():
            if raw is None or raw == "":
                continue
            if key not in allowed_params:
                continue
            value = str(raw).strip()
            if not allowed_params[key].match(value):
                raise ProxyError(f"invalid query parameter {key}", code="invalid_request")
            query[key] = value
        base = "https://explorer.lichess.ovh/masters" if source == "masters" else "https://explorer.lichess.ovh/lichess"
        url = base + "?" + urllib.parse.urlencode(query)
        headers = {"User-Agent": self.user_agent, "Accept": "application/json"}
        if source == "lichess" and self.lichess_token:
            headers["Authorization"] = f"Bearer {self.lichess_token}"
        cache_key = "explorer:" + source + ":" + _hash_key(canonical_fen, sorted(query.items()))
        source_name = f"explorer-{source}"
        try:
            data, meta = self._cached_fetch(
                source=source_name,
                url=url,
                cache_key=cache_key,
                ttl_seconds=EXPLORER_TTL_SECONDS,
                headers=headers,
                parse_json=True,
                backoff_bucket=source_name,
            )
        except ProxyUnauthorized:
            reason = "auth_required" if source == "lichess" else "unauthorized"
            return {
                "source": source,
                "available": False,
                "reason": reason,
                "opening": None,
                "white": 0,
                "draws": 0,
                "black": 0,
                "moves": [],
                "topGames": [],
                "recentGames": [],
                "fetchedAt": _iso(self.now()),
                "stale": False,
                "fromCache": False,
            }
        except ProxyRateLimited as exc:
            return {
                "source": source,
                "available": False,
                "reason": "rate_limited",
                "retry_after_seconds": exc.retry_after_seconds,
                "opening": None,
                "white": 0,
                "draws": 0,
                "black": 0,
                "moves": [],
                "topGames": [],
                "recentGames": [],
                "fetchedAt": _iso(self.now()),
                "stale": False,
                "fromCache": False,
            }
        except ProxyError as exc:
            return {
                "source": source,
                "available": False,
                "reason": "offline" if exc.code == "offline" else "unavailable",
                "error": {"code": exc.code, "message": str(exc)},
                "opening": None,
                "white": 0,
                "draws": 0,
                "black": 0,
                "moves": [],
                "topGames": [],
                "recentGames": [],
                "fetchedAt": _iso(self.now()),
                "stale": False,
                "fromCache": False,
            }
        if not isinstance(data, dict):
            return {
                "source": source,
                "available": False,
                "reason": "invalid_response",
                "opening": None,
                "white": 0,
                "draws": 0,
                "black": 0,
                "moves": [],
                "topGames": [],
                "recentGames": [],
                "fetchedAt": meta.get("fetched_at") or _iso(self.now()),
                "stale": bool(meta.get("stale")),
                "fromCache": bool(meta.get("from_cache")),
            }
        return self._normalize_explorer(source, data, meta)

    # ---------------------------------------------------------- tablebase
    def _empty_tablebase(self, fen: str, source: str, *, reason: str | None = None, error=None) -> dict:
        board = Board.from_fen(fen)
        outcome = board.outcome()
        payload = {
            "source": source,
            "available": False,
            "fen": fen,
            "category": None,
            "dtz": None,
            "precise_dtz": None,
            "dtm": None,
            "dtw": None,
            "dtc": None,
            "checkmate": bool(board.is_checkmate()),
            "stalemate": bool(board.is_stalemate()),
            "insufficient_material": bool(board.is_insufficient_material()),
            "moves": [],
            "fetchedAt": _iso(self.now()),
            "stale": False,
            "fromCache": False,
        }
        if reason:
            payload["reason"] = reason
        if error:
            payload["error"] = error
        if outcome is not None:
            payload["outcome"] = {"result": outcome.result, "reason": outcome.reason}
        return payload

    def tablebase(self, fen: str, *, engine_fallback=None) -> dict:
        try:
            board = Board.from_fen(fen)
        except InvalidFen as exc:
            raise ProxyError(str(exc), code="invalid_fen") from exc
        canonical_fen = board.fen()
        pieces = sum(1 for sq in board.squares if sq != 0)
        if pieces > 7:
            return self._empty_tablebase(canonical_fen, "none", reason="too_many_pieces")
        url = "https://tablebase.lichess.ovh/standard?" + urllib.parse.urlencode({"fen": canonical_fen})
        cache_key = "tablebase:" + _hash_key(canonical_fen)
        headers = {"User-Agent": self.user_agent, "Accept": "application/json"}
        error_info = None
        try:
            data, meta = self._cached_fetch(
                source="tablebase",
                url=url,
                cache_key=cache_key,
                ttl_seconds=TABLEBASE_TTL_SECONDS,
                headers=headers,
                parse_json=True,
                backoff_bucket="tablebase",
            )
            if not isinstance(data, dict):
                raise ProxyInvalidResponse("tablebase response is not an object", code="invalid_response")
            moves = []
            for item in data.get("moves") or []:
                if not isinstance(item, dict):
                    continue
                moves.append(
                    {
                        "uci": item.get("uci"),
                        "san": item.get("san"),
                        "category": item.get("category"),
                        "dtz": item.get("dtz"),
                        "dtm": item.get("dtm"),
                        "zeroing": bool(item.get("zeroing", False)),
                        "checkmate": bool(item.get("checkmate", False)),
                        "stalemate": bool(item.get("stalemate", False)),
                    }
                )
            payload = {
                "source": "lichess-api",
                "available": True,
                "fen": canonical_fen,
                "category": data.get("category"),
                "dtz": data.get("dtz"),
                "precise_dtz": data.get("precise_dtz"),
                "dtm": data.get("dtm"),
                "dtw": data.get("dtw"),
                "dtc": data.get("dtc"),
                "checkmate": bool(data.get("checkmate", False)),
                "stalemate": bool(data.get("stalemate", False)),
                "insufficient_material": bool(data.get("insufficient_material", False)),
                "moves": moves,
                "fetchedAt": meta.get("fetched_at") or _iso(self.now()),
                "stale": bool(meta.get("stale")),
                "fromCache": bool(meta.get("from_cache")),
            }
            if meta.get("error"):
                payload["error"] = meta["error"]
            return payload
        except ProxyError as exc:
            error_info = {"code": exc.code, "message": str(exc)}
            if isinstance(exc, ProxyRateLimited):
                reason = "rate_limited"
            elif isinstance(exc, ProxyUnauthorized):
                reason = "auth_required"
            elif exc.code == "offline":
                reason = "offline"
            else:
                reason = "unavailable"
        if engine_fallback is not None:
            try:
                fallback = engine_fallback(canonical_fen)
            except Exception as exc:  # noqa: BLE001 - fallback must never break the API
                fallback = None
                error_info = error_info or {}
                error_info["fallback_error"] = str(exc)
            if isinstance(fallback, dict) and fallback:
                payload = self._empty_tablebase(canonical_fen, "engine", reason=reason, error=error_info)
                payload["available"] = True
                payload["fallback"] = "engine"
                payload["engine"] = fallback
                if isinstance(fallback.get("move"), dict):
                    payload["moves"] = [
                        {
                            "uci": fallback["move"].get("uci"),
                            "san": fallback["move"].get("san"),
                            "category": "engine",
                            "dtz": None,
                            "dtm": None,
                            "zeroing": False,
                            "checkmate": False,
                            "stalemate": False,
                        }
                    ]
                return payload
        return self._empty_tablebase(canonical_fen, "none", reason=reason, error=error_info)

    # ------------------------------------------------------------- lichess
    def lichess_user_games(self, username: str, *, params: dict | None = None) -> dict:
        if not isinstance(username, str) or not USERNAME_RE.match(username.strip()):
            raise ProxyError("invalid Lichess username", code="invalid_username")
        username = username.strip()
        opts = params or {}
        query: dict[str, str] = {}
        max_games = opts.get("max", 30)
        try:
            max_games = int(max_games)
        except (TypeError, ValueError) as exc:
            raise ProxyError("max must be an integer 1..100", code="invalid_request") from exc
        if max_games < 1 or max_games > 100:
            raise ProxyError("max must be an integer 1..100", code="invalid_request")
        query["max"] = str(max_games)
        query["pgnInJson"] = "false"
        query["clocks"] = "true"
        query["opening"] = "true"
        for key in ("since", "until"):
            if opts.get(key) is not None:
                try:
                    value = int(opts[key])
                except (TypeError, ValueError) as exc:
                    raise ProxyError(f"{key} must be integer epoch milliseconds", code="invalid_request") from exc
                if value < 0:
                    raise ProxyError(f"{key} must be non-negative", code="invalid_request")
                query[key] = str(value)
        perf_type = opts.get("perfType")
        if perf_type:
            if not isinstance(perf_type, str) or not re.match(
                r"^[A-Za-z0-9_, ]{1,64}$", perf_type
            ):
                raise ProxyError("invalid perfType", code="invalid_request")
            query["perfType"] = perf_type.replace(" ", ",")
        if opts.get("rated") is not None:
            query["rated"] = "true" if bool(opts["rated"]) else "false"
        url = f"https://lichess.org/api/games/user/{urllib.parse.quote(username)}?" + urllib.parse.urlencode(query)
        headers = {
            "User-Agent": LICHESS_USER_AGENT,
            "Accept": "application/x-chess-pgn",
        }
        if self.lichess_token:
            headers["Authorization"] = f"Bearer {self.lichess_token}"
        cache_key = "lichess:games:" + _hash_key(username.lower(), sorted(query.items()))
        text, meta = self._cached_fetch(
            source="lichess-games",
            url=url,
            cache_key=cache_key,
            ttl_seconds=LICHESS_GAMES_TTL_SECONDS,
            headers=headers,
            parse_json=False,
            max_bytes=MAX_IMPORT_BYTES,
            backoff_bucket="lichess",
        )
        return {
            "source": "lichess",
            "username": username,
            "pgn": text,
            "url": url,
            "fetchedAt": meta.get("fetched_at") or _iso(self.now()),
            "stale": bool(meta.get("stale")),
            "fromCache": bool(meta.get("from_cache")),
            "error": meta.get("error"),
            "attribution": "Games fetched from Lichess public API; Lichess is not affiliated with Tempo.",
        }

    # ------------------------------------------------------------ chesscom
    def chesscom_user_games(self, username: str, *, months: int = 1) -> dict:
        if not isinstance(username, str) or not USERNAME_RE.match(username.strip()):
            raise ProxyError("invalid Chess.com username", code="invalid_username")
        username = username.strip()
        if isinstance(months, bool) or not isinstance(months, int) or months < 1 or months > 3:
            raise ProxyError("months must be an integer in 1..3", code="invalid_request")
        base_headers = {
            "User-Agent": self.user_agent,
            "Accept": "application/json",
        }
        archives_url = (
            "https://api.chess.com/pub/player/"
            + urllib.parse.quote(username.lower())
            + "/games/archives"
        )
        archives_key = "chesscom:archives:" + _hash_key(username.lower())
        archives_data, archives_meta = self._cached_fetch(
            source="chesscom-archives",
            url=archives_url,
            cache_key=archives_key,
            ttl_seconds=CHESSCOM_TTL_SECONDS,
            headers=base_headers,
            parse_json=True,
            min_spacing=self.chesscom_min_spacing,
            backoff_bucket="chesscom",
        )
        if not isinstance(archives_data, dict) or not isinstance(archives_data.get("archives"), list):
            raise ProxyInvalidResponse("Chess.com archives response is invalid", code="invalid_response")
        archives = [a for a in archives_data["archives"] if isinstance(a, str)]
        selected = archives[-months:]
        games: list[dict] = []
        errors: list[dict] = []
        fetched_any = False
        stale_any = bool(archives_meta.get("stale"))
        for archive_url in selected:
            try:
                validate_outbound_url(archive_url, allowed_hosts=self.allowed_hosts)
            except ProxyBlocked as exc:
                errors.append({"url": archive_url, "error": str(exc)})
                continue
            month_key = "chesscom:games:" + _hash_key(archive_url)
            month_data, month_meta = self._cached_fetch(
                source="chesscom-games",
                url=archive_url,
                cache_key=month_key,
                ttl_seconds=CHESSCOM_TTL_SECONDS,
                headers=base_headers,
                parse_json=True,
                max_bytes=MAX_IMPORT_BYTES,
                min_spacing=self.chesscom_min_spacing,
                backoff_bucket="chesscom",
            )
            fetched_any = fetched_any or not month_meta.get("from_cache")
            stale_any = stale_any or bool(month_meta.get("stale"))
            if not isinstance(month_data, dict) or not isinstance(month_data.get("games"), list):
                errors.append({"url": archive_url, "error": "invalid monthly games payload"})
                continue
            for game in month_data["games"]:
                if not isinstance(game, dict):
                    continue
                if game.get("rules") not in (None, "chess"):
                    continue
                pgn = game.get("pgn")
                if not isinstance(pgn, str) or not pgn.strip():
                    continue
                games.append(
                    {
                        "url": game.get("url"),
                        "pgn": pgn,
                        "time_class": game.get("time_class"),
                        "end_time": game.get("end_time"),
                        "white": game.get("white"),
                        "black": game.get("black"),
                    }
                )
        return {
            "source": "chesscom",
            "username": username,
            "archives": selected,
            "games": games,
            "errors": errors,
            "fetchedAt": _iso(self.now()),
            "stale": stale_any,
            "fromCache": not fetched_any,
            "not_affiliated": NOT_AFFILIATED,
        }
