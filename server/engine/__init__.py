"""UCI engine adapter and process manager (Stockfish 19 native sidecar)."""

from .manager import (
    AnalysisJob,
    EngineBusyError,
    EngineManager,
    GameOverError,
)
from .uci import (
    OPTION_RULES,
    EngineCrashError,
    EngineError,
    EngineHandshakeTimeout,
    EngineOptionError,
    EngineProtocolError,
    EngineStartError,
    EngineTimeoutError,
    EngineUnavailableError,
    SearchResult,
    UCIEngine,
    build_go_command,
    parse_info_line,
    validate_option,
    validate_position,
)

__all__ = [
    "EngineManager",
    "AnalysisJob",
    "EngineBusyError",
    "GameOverError",
    "UCIEngine",
    "SearchResult",
    "OPTION_RULES",
    "EngineError",
    "EngineUnavailableError",
    "EngineStartError",
    "EngineHandshakeTimeout",
    "EngineProtocolError",
    "EngineOptionError",
    "EngineTimeoutError",
    "EngineCrashError",
    "build_go_command",
    "parse_info_line",
    "validate_option",
    "validate_position",
]
