"""Opening repertoire and spaced-repetition scheduling (Again/Hard/Good/Easy)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from server.chess import Board
from server.chess.types import IllegalMove

SRS_INTERVALS_MIN = {
    "again": 1,
    "hard": 6,
    "good": 3 * 24 * 60,  # 3 days
    "easy": 7 * 24 * 60,  # 7 days
}
SRS_INTERVAL_TEXT = {
    "again": "1 min",
    "hard": "6 min",
    "good": "3 days",
    "easy": "7 days",
}
VALID_GRADES = ("again", "hard", "good", "easy")
EASE_DEFAULT = 2.5
EASE_MIN = 1.3
EASE_MAX = 5.0


class RepertoireError(ValueError):
    """Raised for invalid repertoire lines or review grades."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _to_datetime(value) -> datetime:
    if value is None:
        return datetime.now(timezone.utc)
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str):
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        parsed = datetime.fromisoformat(text)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    raise RepertoireError(f"invalid timestamp: {value!r}")


def iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def schedule_review(
    grade: str,
    *,
    ease: float = EASE_DEFAULT,
    now=None,
) -> dict:
    """Compute the next SRS interval from the fixed Again/Hard/Good/Easy schedule."""
    if grade not in SRS_INTERVALS_MIN:
        raise RepertoireError(f"grade must be one of {list(VALID_GRADES)}")
    try:
        ease_value = float(ease)
    except (TypeError, ValueError) as exc:
        raise RepertoireError("ease must be a number") from exc
    if ease_value < EASE_MIN or ease_value > EASE_MAX:
        ease_value = max(EASE_MIN, min(EASE_MAX, ease_value))
    if grade == "again":
        ease_value = max(EASE_MIN, ease_value - 0.2)
    elif grade == "hard":
        ease_value = max(EASE_MIN, ease_value - 0.15)
    elif grade == "easy":
        ease_value = min(EASE_MAX, ease_value + 0.15)
    interval_min = SRS_INTERVALS_MIN[grade]
    moment = _to_datetime(now)
    due = moment + timedelta(minutes=interval_min)
    return {
        "grade": grade,
        "interval_min": interval_min,
        "interval_text": SRS_INTERVAL_TEXT[grade],
        "ease": round(ease_value, 2),
        "due_at": iso_utc(due),
        "lapse": grade == "again",
    }


def validate_line(moves, *, initial_fen: str | None = None) -> dict:
    """Validate a repertoire line (UCI or SAN strings) and build SRS cards."""
    if isinstance(moves, str):
        tokens = [token for token in moves.replace(",", " ").split() if token]
    elif isinstance(moves, list):
        tokens = []
        for item in moves:
            if not isinstance(item, str) or not item.strip():
                raise RepertoireError("each repertoire move must be a non-empty string")
            tokens.append(item.strip())
    else:
        raise RepertoireError("moves_uci must be a list or space-separated string")
    if not tokens:
        raise RepertoireError("repertoire line must contain at least one move")
    if len(tokens) > 400:
        raise RepertoireError("repertoire line exceeds 400 plies")
    board = Board(initial_fen) if initial_fen else Board()
    cards: list[dict] = []
    normalised: list[dict] = []
    for index, token in enumerate(tokens, start=1):
        fen_before = board.fen()
        try:
            try:
                move = board.parse_uci(token)
            except IllegalMove:
                move = board.parse_san(token)
            san = board.san(move)
        except (IllegalMove, ValueError) as exc:
            raise RepertoireError(f"move {index} ({token!r}) is illegal: {exc}") from exc
        board.push(move)
        normalised.append(
            {
                "ply_index": index,
                "uci": move.uci,
                "san": san,
                "fen_before": fen_before,
                "fen_after": board.fen(),
            }
        )
        cards.append(
            {
                "ply_index": index,
                "fen": fen_before,
                "expected_uci": move.uci,
                "expected_san": san,
            }
        )
    return {"moves": normalised, "moves_uci": [m["uci"] for m in normalised], "cards": cards}


def create_repertoire(
    store,
    *,
    color: str,
    name: str,
    moves,
    eco: str | None = None,
    notes: str | None = None,
    initial_fen: str | None = None,
    now=None,
) -> dict:
    line = validate_line(moves, initial_fen=initial_fen)
    return store.create_repertoire(
        color=color,
        name=name,
        moves_uci=line["moves_uci"],
        cards=line["cards"],
        eco=eco,
        notes=notes,
        now=iso_utc(_to_datetime(now)) if now is not None else None,
    )


def update_repertoire(
    store,
    repertoire_id: int,
    *,
    color: str | None = None,
    name: str | None = None,
    moves=None,
    eco: str | None = None,
    notes: str | None = None,
) -> dict | None:
    cards = None
    line = None
    if moves is not None:
        line = validate_line(moves)
        cards = line["cards"]
    return store.update_repertoire(
        repertoire_id,
        color=color,
        name=name,
        moves_uci=line["moves_uci"] if line is not None else None,
        cards=cards,
        eco=eco,
        notes=notes,
    )


def review_card(store, card_id: int, grade: str, *, now=None) -> dict | None:
    card = store.get_repertoire_card(card_id)
    if card is None:
        return None
    next_state = schedule_review(grade, ease=card.get("ease", EASE_DEFAULT), now=now)
    result = store.review_repertoire_card(
        card_id,
        grade=grade,
        interval_min=next_state["interval_min"],
        ease=next_state["ease"],
        due_at=next_state["due_at"],
        occurred_at=iso_utc(_to_datetime(now)),
    )
    if result is None:
        return None
    result["interval_text"] = next_state["interval_text"]
    result["lapse"] = next_state["lapse"]
    return result


def due_cards(
    store,
    *,
    repertoire_id: int | None = None,
    limit: int = 50,
    now=None,
) -> list[dict]:
    due_before = iso_utc(_to_datetime(now))
    cards = store.list_repertoire_cards(
        repertoire_id, due_before=due_before, limit=limit
    )
    for card in cards:
        card["due"] = True
    return cards


def drill_stats(store, *, now=None) -> dict:
    cards = store.list_repertoire_cards()
    moment = _to_datetime(now)
    now_iso = iso_utc(moment)
    total = len(cards)
    due = sum(1 for card in cards if card["due_at"] <= now_iso)
    learned = sum(
        1 for card in cards
        if card["reviews"] > 0 and card["last_grade"] in ("good", "easy")
    )
    summary = store.repertoire_summary_rows()
    grades = summary["grades"]
    reviews = summary["reviews"]
    retention = None
    if reviews:
        retention = round((reviews - grades.get("again", 0)) / reviews, 4)
    reviewed_cards = [card for card in cards if card["reviews"] > 0]
    avg_moves_kept = None
    if reviewed_cards:
        avg_moves_kept = round(
            sum(card["interval_min"] for card in reviewed_cards) / len(reviewed_cards) / 1440.0,
            2,
        )
    return {
        "repertoires": summary["repertoires"],
        "total_cards": total,
        "due_cards": due,
        "learned_cards": learned,
        "learned_ratio": round(learned / total, 4) if total else 0.0,
        "reviews": reviews,
        "retention": retention,
        "avg_moves_kept": avg_moves_kept,
        "grades": {grade: grades.get(grade, 0) for grade in VALID_GRADES},
        "intervals": {
            grade: {"minutes": SRS_INTERVALS_MIN[grade], "text": SRS_INTERVAL_TEXT[grade]}
            for grade in VALID_GRADES
        },
    }
