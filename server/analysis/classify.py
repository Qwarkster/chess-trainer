"""Move classification and game accuracy (pure, deterministic, stdlib-only)."""

from __future__ import annotations

import math

from server.chess import Board
from server.chess.types import BLACK, WHITE

CLASS_INFO: dict[str, dict[str, str]] = {
    "best": {"label": "Best", "glyph": "\u2605", "color": "#33D6C2"},
    "excellent": {"label": "Excellent", "glyph": "!", "color": "#6BB8FF"},
    "good": {"label": "Good", "glyph": "\u2713", "color": "#4CD58A"},
    "book": {"label": "Book", "glyph": "\u00b6", "color": "#E9B35B"},
    "inaccuracy": {"label": "Inaccuracy", "glyph": "?!", "color": "#F0C24B"},
    "mistake": {"label": "Mistake", "glyph": "?", "color": "#F08A5D"},
    "blunder": {"label": "Blunder", "glyph": "??", "color": "#F07171"},
}

SEVERITY = ("best", "excellent", "good", "inaccuracy", "mistake", "blunder")

# Centipawn-loss bands (upper bounds) for non-best moves.
CP_LOSS_THRESHOLDS: dict[str, int] = {
    "excellent": 20,
    "good": 50,
    "inaccuracy": 100,
    "mistake": 250,
}

# Win-probability-loss bands (0..1 for the mover). Either the cp-loss band or the
# win-probability band may escalate a move to a more severe class.
WIN_PROB_LOSS_THRESHOLDS: dict[str, float] = {
    "excellent": 0.02,
    "good": 0.05,
    "inaccuracy": 0.11,
    "mistake": 0.25,
}

WIN_PROB_CP_SCALE = 0.00368208
MATE_CP_BASE = 10000
MATE_CP_STEP = 10

# Lichess-style accuracy curve: 103.1668 * exp(-0.04354 * win_percentage_drop) - 3.1669
ACCURACY_A = 103.1668
ACCURACY_B = 0.04354
ACCURACY_C = 3.1669


class AnalysisError(ValueError):
    """Raised for malformed evaluation/classification input."""


def normalize_score(value) -> dict | None:
    """Normalize an evaluation to ``{"cp": int}``, ``{"mate": int}`` or ``None``."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise AnalysisError("score must be an integer, object or null")
    if isinstance(value, int):
        return {"cp": value}
    if isinstance(value, dict):
        if "score" in value and "cp" not in value and "mate" not in value and "type" not in value:
            return normalize_score(value["score"])
        if "type" in value and "value" in value:
            kind, raw = value.get("type"), value.get("value")
            if kind == "cp":
                value = {"cp": raw}
            elif kind == "mate":
                value = {"mate": raw}
            else:
                raise AnalysisError(f"unsupported score type: {kind!r}")
        if "cp" in value:
            raw = value["cp"]
            if isinstance(raw, bool) or not isinstance(raw, int):
                raise AnalysisError("score.cp must be an integer")
            return {"cp": raw}
        if "mate" in value:
            raw = value["mate"]
            if isinstance(raw, bool) or not isinstance(raw, int):
                raise AnalysisError("score.mate must be an integer")
            return {"mate": raw}
    raise AnalysisError(f"unsupported score value: {value!r}")


def normalize_mover(mover) -> str:
    if mover in (None,):
        raise AnalysisError("mover is required")
    if mover in ("white", "w", "WHITE", "W", 1, True):
        return "white"
    if mover in ("black", "b", "BLACK", "B", -1, False):
        return "black"
    raise AnalysisError(f"invalid mover: {mover!r}")


def _mover_sign(mover) -> int:
    return 1 if normalize_mover(mover) == "white" else -1


def score_for_mover(score, mover) -> dict | None:
    """Convert a White-POV score to the mover's point of view."""
    normalized = normalize_score(score)
    if normalized is None:
        return None
    sign = _mover_sign(mover)
    if "cp" in normalized:
        return {"cp": normalized["cp"] * sign}
    return {"mate": normalized["mate"] * sign}


def _mate_to_mover_cp(mate: int) -> int:
    if mate > 0:
        return MATE_CP_BASE - min(mate, 100) * MATE_CP_STEP
    if mate < 0:
        return -MATE_CP_BASE + min(abs(mate), 100) * MATE_CP_STEP
    return MATE_CP_BASE


def score_value_for_mover(score, mover) -> int | None:
    """Numeric centipawn-equivalent (mover POV) for a White-POV score."""
    normalized = score_for_mover(score, mover)
    if normalized is None:
        return None
    if "cp" in normalized:
        return normalized["cp"]
    return _mate_to_mover_cp(normalized["mate"])


def win_probability(score_for_mover: dict | None) -> float | None:
    """Win probability (0..1) for the side the score belongs to."""
    if score_for_mover is None:
        return None
    if "cp" in score_for_mover:
        cp = max(-20000, min(20000, score_for_mover["cp"]))
    else:
        cp = max(-20000, min(20000, _mate_to_mover_cp(score_for_mover["mate"])))
    return 1.0 / (1.0 + math.exp(-WIN_PROB_CP_SCALE * cp))


def _class_from_cp_loss(cp_loss: int) -> str:
    for name in ("excellent", "good", "inaccuracy", "mistake"):
        if cp_loss <= CP_LOSS_THRESHOLDS[name]:
            return name
    return "blunder"


def _class_from_win_loss(win_loss: float) -> str:
    for name in ("excellent", "good", "inaccuracy", "mistake"):
        if win_loss <= WIN_PROB_LOSS_THRESHOLDS[name]:
            return name
    return "blunder"


def _worse_class(first: str, second: str) -> str:
    try:
        a = SEVERITY.index(first)
    except ValueError:
        a = 0
    try:
        b = SEVERITY.index(second)
    except ValueError:
        b = 0
    return SEVERITY[max(a, b)]


def classification_payload(name: str | None) -> dict:
    if name is None or name not in CLASS_INFO:
        return {
            "classification": name,
            "label": None,
            "glyph": None,
            "color": None,
        }
    info = CLASS_INFO[name]
    return {
        "classification": name,
        "label": info["label"],
        "glyph": info["glyph"],
        "color": info["color"],
    }


def classify_move(
    played_uci: str,
    *,
    best_uci: str | None = None,
    eval_before=None,
    eval_after=None,
    mover="white",
    is_book: bool = False,
) -> dict:
    """Classify one move from White-POV evaluations before/after the move.

    ``eval_before`` is the engine evaluation of the position before the move (for
    the side to move, i.e. the best available score) and ``eval_after`` is the
    evaluation after the played move; both are White POV, as returned by UCI
    analysis converted to a common frame by the caller.
    """
    mover_name = normalize_mover(mover)
    before = normalize_score(eval_before)
    after = normalize_score(eval_after)
    best_norm = best_uci.lower() if isinstance(best_uci, str) and best_uci else None
    played_norm = played_uci.lower() if isinstance(played_uci, str) and played_uci else None

    cp_loss = None
    win_loss = None
    if before is not None and after is not None:
        before_mover = score_for_mover(before, mover_name)
        after_mover = score_for_mover(after, mover_name)
        before_value = _mate_to_mover_cp(before_mover["mate"]) if "mate" in before_mover else before_mover["cp"]
        after_value = _mate_to_mover_cp(after_mover["mate"]) if "mate" in after_mover else after_mover["cp"]
        cp_loss = max(0, int(round(before_value - after_value)))
        win_before = win_probability(before_mover)
        win_after = win_probability(after_mover)
        if win_before is not None and win_after is not None:
            win_loss = max(0.0, win_before - win_after)

    classification: str | None
    if is_book:
        classification = "book"
    elif best_norm is not None and played_norm == best_norm:
        classification = "best"
    elif cp_loss is None:
        classification = None
    elif best_norm is None and cp_loss == 0:
        classification = "best"
    else:
        cp_class = _class_from_cp_loss(cp_loss)
        if win_loss is not None:
            classification = _worse_class(cp_class, _class_from_win_loss(win_loss))
        else:
            classification = cp_class

    payload = classification_payload(classification)
    payload.update(
        {
            "cp_loss": cp_loss,
            "win_prob_loss": None if win_loss is None else round(win_loss, 6),
            "mover": mover_name,
            "played_uci": played_norm,
            "best_uci": best_norm,
            "is_book": bool(is_book),
        }
    )
    return payload


def move_accuracy(win_before: float, win_after: float) -> float:
    """Lichess-style move accuracy (0..100) from mover win probability before/after."""
    drop_percent = max(0.0, (win_before - win_after) * 100.0)
    accuracy = ACCURACY_A * math.exp(-ACCURACY_B * drop_percent) - ACCURACY_C
    return max(0.0, min(100.0, accuracy))


def accuracy_for_move(eval_before, eval_after, mover="white") -> float | None:
    before_mover = score_for_mover(eval_before, mover)
    after_mover = score_for_mover(eval_after, mover)
    win_before = win_probability(before_mover)
    win_after = win_probability(after_mover)
    if win_before is None or win_after is None:
        return None
    return round(move_accuracy(win_before, win_after), 2)


def _mover_from_item(item: dict, ply: int) -> str:
    if item.get("mover") is not None:
        return normalize_mover(item["mover"])
    fen_before = item.get("fen_before")
    if isinstance(fen_before, str) and fen_before:
        board = Board.from_fen(fen_before)
        return "white" if board.turn == WHITE else "black"
    return "white" if ply % 2 == 1 else "black"


def _score_pair_from_item(item: dict, previous_after) -> tuple[dict | None, dict | None]:
    before = item.get("eval_before")
    after = item.get("eval_after")
    if before is not None or after is not None:
        return normalize_score(before), normalize_score(after)
    # Move-list form: eval_cp/eval_mate represent the evaluation after the move
    # (White POV); the evaluation before is the previous move's after eval.
    if "eval_cp" in item or "eval_mate" in item:
        if item.get("eval_cp") is not None:
            after = {"cp": item["eval_cp"]}
        elif item.get("eval_mate") is not None:
            after = {"mate": item["eval_mate"]}
        else:
            after = None
        return previous_after, normalize_score(after)
    return None, None


def classify_move_list(moves: list[dict], *, initial_eval=None) -> dict:
    """Classify a list of moves and compute accuracy per side.

    Each item may be either:
      - explicit: ``{ply?, mover?, uci, best_uci?, eval_before?, eval_after?, is_book?}``
      - stored-move form: ``{ply, uci, bestmove_uci?, eval_cp?, eval_mate?, is_book?}``
        where the previous move's after-eval supplies ``eval_before`` (or
        ``initial_eval`` for the first move).
    """
    if not isinstance(moves, list):
        raise AnalysisError("moves must be a list")
    previous_after = normalize_score(initial_eval)
    results: list[dict] = []
    accuracies: dict[str, list[float]] = {"white": [], "black": []}
    counts: dict[str, int] = {name: 0 for name in CLASS_INFO}
    for index, raw in enumerate(moves):
        if not isinstance(raw, dict):
            raise AnalysisError(f"move {index} must be an object")
        ply = raw.get("ply", index + 1)
        if isinstance(ply, bool) or not isinstance(ply, int) or ply < 1:
            raise AnalysisError(f"move {index} has invalid ply")
        uci = raw.get("uci") or raw.get("played_uci")
        if not isinstance(uci, str) or not uci.strip():
            raise AnalysisError(f"move {index} is missing uci")
        mover = _mover_from_item(raw, ply)
        before, after = _score_pair_from_item(raw, previous_after)
        best = raw.get("bestmove_uci", raw.get("best_uci"))
        result = classify_move(
            uci,
            best_uci=best if isinstance(best, str) else None,
            eval_before=before,
            eval_after=after,
            mover=mover,
            is_book=bool(raw.get("is_book", False)),
        )
        accuracy = accuracy_for_move(before, after, mover)
        if accuracy is not None:
            accuracies[mover].append(accuracy)
            result["accuracy"] = accuracy
        else:
            result["accuracy"] = None
        result["ply"] = ply
        if result["classification"] in counts:
            counts[result["classification"]] += 1
        previous_after = after
        results.append(result)

    def mean(values: list[float]) -> float | None:
        if not values:
            return None
        return round(sum(values) / len(values), 2)

    all_acc = accuracies["white"] + accuracies["black"]
    return {
        "moves": results,
        "accuracy": {
            "white": mean(accuracies["white"]),
            "black": mean(accuracies["black"]),
            "overall": mean(all_acc),
        },
        "counts": counts,
        "moves_classified": sum(counts.values()),
        "moves_total": len(results),
    }
