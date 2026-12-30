"""Host/Origin allowlist helpers and body-limit constants."""

from __future__ import annotations

from urllib.parse import urlsplit

JSON_BODY_LIMIT = 1 * 1024 * 1024  # 1 MiB
UPLOAD_BODY_LIMIT = 10 * 1024 * 1024  # 10 MiB (PGN import)

DEFAULT_ALLOWED_HOSTS = ("localhost", "127.0.0.1", "::1", "192.168.100.204")


def parse_allowed_hosts(value: str | None = None) -> set[str]:
    if value is None or not value.strip():
        return set(DEFAULT_ALLOWED_HOSTS)
    hosts = set()
    for item in value.split(","):
        host = item.strip().lower()
        if host:
            hosts.add(host)
    return hosts or set(DEFAULT_ALLOWED_HOSTS)


def host_header_name(host_header: str | None) -> str | None:
    """Extract the lowercase hostname from a Host header (port stripped)."""
    if not host_header or not isinstance(host_header, str):
        return None
    text = host_header.strip().lower()
    if not text or any(ch in text for ch in (" ", "\t", "/", "\\", "@", "\r", "\n")):
        return None
    if text.startswith("["):
        end = text.find("]")
        if end == -1:
            return None
        host = text[1:end]
        rest = text[end + 1 :]
        if rest and not (rest.startswith(":") and rest[1:].isdigit() and rest[1:]):
            return None
        return host or None
    if text.count(":") > 1:
        return None
    if ":" in text:
        host, port = text.rsplit(":", 1)
        if not port.isdigit():
            return None
    else:
        host = text
    return host or None


def host_allowed(host_header: str | None, allowed_hosts: set[str] | frozenset[str]) -> bool:
    host = host_header_name(host_header)
    return host is not None and host in allowed_hosts


def origin_host(origin: str | None) -> str | None:
    if not origin or not isinstance(origin, str):
        return None
    text = origin.strip()
    if text.lower() == "null":
        return None
    try:
        parts = urlsplit(text)
    except ValueError:
        return None
    if parts.scheme not in ("http", "https"):
        return None
    if parts.username is not None or parts.password is not None:
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    if port is not None and not (0 < port < 65536):
        return None
    host = parts.hostname
    return host.lower() if host else None


def origin_allowed(origin: str | None, allowed_hosts: set[str] | frozenset[str]) -> bool:
    host = origin_host(origin)
    return host is not None and host in allowed_hosts
