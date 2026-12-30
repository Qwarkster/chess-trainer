"""Game annotation/variation service backed by the store and pure chess rules."""

from __future__ import annotations

from server.chess import Board, START_FEN, parse_game, serialize_pgn
from server.chess.pgn import game_sha256
from server.chess.pgn_tree import (
    MAX_NESTING,
    export_annotated_pgn,
    parse_annotations as _parse_annotations,
)
from server.store.errors import StoreError

MAX_VARIATION_MOVES = 200


class AnnotationError(ValueError):
    """Raised for invalid annotation/variation requests."""


def _initial_fen(game: dict) -> str:
    moves = game.get("moves") or []
    if moves:
        return moves[0]["fen_before"]
    headers = game.get("headers") or {}
    return headers.get("FEN") or START_FEN


def board_at_ply(game: dict, ply: int) -> Board:
    """Board position before mainline move ``ply`` (ply 0 = initial position)."""
    moves = game.get("moves") or []
    if isinstance(ply, bool) or not isinstance(ply, int) or ply < 0 or ply > len(moves) + 1:
        raise AnnotationError(f"ply must be in 0..{len(moves) + 1}")
    board = Board(_initial_fen(game))
    for move in moves[: max(0, ply - 1)]:
        board.push(move["uci"])
    return board


def normalize_variation(variation, board_start: Board, *, depth: int = 0) -> dict:
    if depth > MAX_NESTING:
        raise AnnotationError("variations nested too deeply")
    if not isinstance(variation, dict) or not isinstance(variation.get("moves"), list):
        raise AnnotationError("variation must be an object with a moves list")
    raw_moves = variation["moves"]
    if not raw_moves:
        raise AnnotationError("variation must contain at least one move")
    if len(raw_moves) > MAX_VARIATION_MOVES:
        raise AnnotationError(f"variation exceeds {MAX_VARIATION_MOVES} moves")
    board = board_start.copy()
    nodes: list[dict] = []
    for idx, raw in enumerate(raw_moves):
        if isinstance(raw, str):
            raw = {"uci": raw}
        if not isinstance(raw, dict):
            raise AnnotationError(f"variation move {idx + 1} must be an object or UCI string")
        uci = raw.get("uci")
        san = raw.get("san")
        position_before = board.copy()
        try:
            if isinstance(uci, str) and uci.strip():
                move = board.parse_uci(uci.strip())
            elif isinstance(san, str) and san.strip():
                move = board.parse_san(san.strip())
            else:
                raise AnnotationError(f"variation move {idx + 1} needs uci or san")
            canonical_san = board.san(move)
        except AnnotationError:
            raise
        except Exception as exc:  # IllegalMove / InvalidFen
            raise AnnotationError(f"variation move {idx + 1}: {exc}") from exc
        board.push(move)
        comment = raw.get("comment")
        if comment is not None and not isinstance(comment, str):
            raise AnnotationError(f"variation move {idx + 1} comment must be a string")
        nags = raw.get("nags") or []
        if not isinstance(nags, list) or any(
            isinstance(n, bool) or not isinstance(n, int) or n < 1 or n > 255 for n in nags
        ):
            raise AnnotationError(f"variation move {idx + 1} nags must be integers 1..255")
        nested = raw.get("variations") or []
        if not isinstance(nested, list):
            raise AnnotationError(f"variation move {idx + 1} variations must be a list")
        nodes.append(
            {
                "uci": move.uci,
                "san": canonical_san,
                "comment": comment,
                "nags": list(nags),
                "variations": [
                    normalize_variation(child, position_before, depth=depth + 1)
                    for child in nested
                ],
            }
        )
    result = {"moves": nodes}
    if variation.get("comment"):
        if not isinstance(variation["comment"], str):
            raise AnnotationError("variation comment must be a string")
        result["comment"] = variation["comment"]
    return result


def _annotation_or_default(store, game_id: str, ply: int) -> dict:
    ann = store.get_annotation(game_id, ply)
    if ann is None:
        return {"game_id": game_id, "ply": ply, "comment": None, "nags": [], "variations": []}
    return ann


def set_annotation(
    store,
    game_id: str,
    ply: int,
    *,
    comment=None,
    nags=None,
    variations=None,
) -> dict:
    game = store.get_game(game_id)
    if game is None:
        raise StoreError("game not found")
    if isinstance(ply, bool) or not isinstance(ply, int) or ply < 0 or ply > len(game["moves"]):
        raise AnnotationError(
            f"ply must be in 0..{len(game['moves'])} for this game"
        )
    if comment is not None and not isinstance(comment, str):
        raise AnnotationError("comment must be a string or null")
    if nags is None:
        nags = []
    if not isinstance(nags, list) or any(
        isinstance(n, bool) or not isinstance(n, int) or n < 1 or n > 255 for n in nags
    ):
        raise AnnotationError("nags must be a list of integers in 1..255")
    board = board_at_ply(game, ply)
    normalized_variations = []
    if variations is not None:
        if not isinstance(variations, list):
            raise AnnotationError("variations must be a list")
        normalized_variations = [normalize_variation(v, board) for v in variations]
    return store.upsert_annotation(
        game_id,
        ply,
        comment=comment,
        nags=nags,
        variations=normalized_variations,
    )


def add_variation(
    store,
    game_id: str,
    ply: int,
    variation,
    *,
    index: int | None = None,
    comment: str | None = None,
    nags: list[int] | None = None,
) -> dict:
    game = store.get_game(game_id)
    if game is None:
        raise StoreError("game not found")
    if isinstance(ply, bool) or not isinstance(ply, int) or ply < 0 or ply > len(game["moves"]):
        raise AnnotationError(f"ply must be in 0..{len(game['moves'])} for this game")
    board = board_at_ply(game, ply)
    normalized = normalize_variation(variation, board)
    ann = _annotation_or_default(store, game_id, ply)
    variations = list(ann.get("variations") or [])
    if index is None or index >= len(variations):
        variations.append(normalized)
    elif isinstance(index, int) and index >= 0:
        variations.insert(index, normalized)
    else:
        raise AnnotationError("variation index must be a non-negative integer")
    new_comment = ann["comment"] if comment is None else comment
    new_nags = ann["nags"] if nags is None else nags
    return store.upsert_annotation(
        game_id, ply, comment=new_comment, nags=new_nags, variations=variations
    )


def delete_variation(store, game_id: str, ply: int, index: int) -> dict:
    game = store.get_game(game_id)
    if game is None:
        raise StoreError("game not found")
    ann = store.get_annotation(game_id, ply)
    if ann is None:
        raise AnnotationError("no annotation at this ply")
    variations = list(ann.get("variations") or [])
    if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index >= len(variations):
        raise AnnotationError("variation index out of range")
    variations.pop(index)
    if ann.get("comment") is None and not ann.get("nags") and not variations:
        store.delete_annotation(game_id, ply)
        return {"game_id": game_id, "ply": ply, "comment": None, "nags": [], "variations": []}
    return store.upsert_annotation(
        game_id,
        ply,
        comment=ann.get("comment"),
        nags=ann.get("nags"),
        variations=variations,
    )


def _tail_annotation_nodes(game: dict, annotations_by_ply: dict[int, dict], start_ply: int) -> list[dict]:
    """Convert the old mainline tail into variation nodes (carrying annotations)."""
    board = board_at_ply(game, start_ply)
    nodes: list[dict] = []
    for index, move in enumerate(game["moves"][start_ply - 1 :], start=start_ply):
        node_board = board
        san = node_board.san(node_board.parse_uci(move["uci"]))
        node_board.push(move["uci"])
        ann = annotations_by_ply.get(index) or {}
        # The first tail move's former variations are now handled at the new
        # mainline attachment point (as siblings), so do not nest them again.
        nested = [] if index == start_ply else list(ann.get("variations") or [])
        nodes.append(
            {
                "uci": move["uci"],
                "san": san,
                "comment": ann.get("comment"),
                "nags": list(ann.get("nags") or []),
                "variations": nested,
            }
        )
    return nodes


def promote_variation(store, game_id: str, ply: int, index: int) -> dict:
    """Promote the selected variation at ``ply`` to the mainline.

    The old mainline tail (from ``ply`` onward) is preserved as a variation at
    the same attachment point, so no line or annotation is lost. Analysis
    classifications are reset because the mainline changed.
    """
    game = store.get_game(game_id)
    if game is None:
        raise StoreError("game not found")
    if isinstance(ply, bool) or not isinstance(ply, int) or ply < 1 or ply > len(game["moves"]):
        raise AnnotationError(f"ply must be in 1..{len(game['moves'])} to promote a variation")
    anns = store.get_annotations(game_id)
    by_ply = {a["ply"]: a for a in anns}
    ann = by_ply.get(ply)
    if ann is None:
        raise AnnotationError("no annotation at this ply")
    variations = list(ann.get("variations") or [])
    if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index >= len(variations):
        raise AnnotationError("variation index out of range")
    selected = normalize_variation(variations[index], board_at_ply(game, ply))
    remaining_variations = [v for i, v in enumerate(variations) if i != index]
    old_tail = _tail_annotation_nodes(game, by_ply, ply)
    if old_tail:
        remaining_variations.insert(0, {"moves": old_tail})

    # Build the new mainline: unchanged prefix + selected variation moves.
    initial_fen = _initial_fen(game)
    board = Board(initial_fen)
    new_mainline_moves = []
    for move in game["moves"][: ply - 1]:
        parsed = board.parse_uci(move["uci"])
        san = board.san(parsed)
        fen_before = board.fen()
        board.push(parsed)
        new_mainline_moves.append(
            {"ply": len(new_mainline_moves) + 1, "uci": parsed.uci, "san": san,
             "fen_before": fen_before, "fen_after": board.fen()}
        )
    new_annotations: dict[int, dict] = {}
    for old_ply, old_ann in by_ply.items():
        if old_ply < ply:
            new_annotations[old_ply] = {
                "ply": old_ply,
                "comment": old_ann.get("comment"),
                "nags": list(old_ann.get("nags") or []),
                "variations": list(old_ann.get("variations") or []),
            }
    # The promoted annotation at `ply` keeps other variations + old tail.
    new_annotations[ply] = {
        "ply": ply,
        "comment": None,
        "nags": [],
        "variations": remaining_variations,
    }
    current_ply = ply
    selected_nodes = selected["moves"]
    for node_index, node in enumerate(selected_nodes):
        parsed = board.parse_uci(node["uci"])
        san = board.san(parsed)
        fen_before = board.fen()
        board.push(parsed)
        new_mainline_moves.append(
            {"ply": current_ply, "uci": parsed.uci, "san": san,
             "fen_before": fen_before, "fen_after": board.fen()}
        )
        # Move the variation node's own annotation onto the mainline, merging
        # with the attachment-point annotation for the first promoted move.
        target = new_annotations.setdefault(
            current_ply, {"ply": current_ply, "comment": None, "nags": [], "variations": []}
        )
        if node.get("comment") is not None:
            target["comment"] = node["comment"]
        if node.get("nags"):
            target["nags"] = list(node["nags"])
        if node.get("variations"):
            target["variations"] = list(target["variations"]) + list(node["variations"])
        current_ply += 1

    headers = dict(game.get("headers") or {})
    result = game.get("result") or headers.get("Result") or "*"
    sans = [m["san"] for m in new_mainline_moves]
    new_pgn = serialize_pgn(headers, sans, result, initial_fen=initial_fen)
    parsed_game = parse_game(new_pgn)
    new_sha = game_sha256(parsed_game)
    store.replace_game_mainline(
        game_id,
        moves=new_mainline_moves,
        pgn=new_pgn,
        sha256=new_sha,
        final_fen=board.fen(),
    )
    # Replace annotations for plies >= ply (and ply itself) in the store.
    with store._write() as conn:
        conn.execute("DELETE FROM game_annotations WHERE game_id = ? AND ply >= ?", (game_id, ply))
    for ann_ply in sorted(new_annotations):
        if ann_ply < ply:
            continue
        item = new_annotations[ann_ply]
        if item.get("comment") is None and not item.get("nags") and not item.get("variations"):
            continue
        store.upsert_annotation(
            game_id,
            ann_ply,
            comment=item.get("comment"),
            nags=item.get("nags"),
            variations=item.get("variations"),
        )
    return {
        "game_id": game_id,
        "promoted_ply": ply,
        "variation_index": index,
        "moves_count": len(new_mainline_moves),
        "final_fen": board.fen(),
        "annotations": store.get_annotations(game_id),
    }


def import_annotations(store, game_id: str, pgn_text: str, game=None) -> list[dict]:
    """Parse annotations from a PGN text and persist them for ``game_id``."""
    parsed = _parse_annotations(pgn_text, game)
    if not parsed:
        return []
    store.replace_game_annotations(game_id, parsed)
    return parsed


def export_game_pgn(store, game_id: str) -> str:
    game = store.get_game(game_id)
    if game is None:
        raise StoreError("game not found")
    annotations = store.get_annotations(game_id)
    return export_annotated_pgn(
        game.get("headers") or {},
        game["moves"],
        initial_fen=_initial_fen(game),
        result=game.get("result") or (game.get("headers") or {}).get("Result") or "*",
        annotations=annotations,
    )
