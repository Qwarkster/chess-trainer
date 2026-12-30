"""Store exception types shared by the core and Wave 2 mixins."""

from __future__ import annotations


class StoreError(RuntimeError):
    """Base error for store operations."""


class GameAlreadyExists(StoreError):
    """Raised if an insert collides with a unique sha256 (internal use)."""
