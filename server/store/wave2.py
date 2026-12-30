"""Store mixin for Wave 2 tables: annotations, puzzles, repertoire SRS, progress, jobs."""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone

from .errors import StoreError

MAX_COMMENT = 2 * 1024 * 1024
MAX_NOTE = 2 * 1024 * 1024
MAX_NAG = 255
MAX_PLY = 2000
VALID_GRADES = ("again", "hard", "good", "easy")
VALID_JOB_STATUS = ("queued", "running", "completed", "failed", "cancelled")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _require_str(value, name: str, *, max_len: int, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise StoreError(f"{name} must be a string")
    if not allow_empty and not value.strip():
        raise StoreError(f"{name} must not be empty")
    if len(value) > max_len:
        raise StoreError(f"{name} exceeds {max_len} characters")
    return value


def _require_int(value, name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < low or value > high:
        raise StoreError(f"{name} must be an integer in {low}..{high}")
    return value


class Wave2Mixin:
    # --------------------------------------------------------- annotations
    def _annotation_row(self, row) -> dict:
        return {
            "game_id": row["game_id"],
            "ply": row["ply"],
            "comment": row["comment"],
            "nags": json.loads(row["nags_json"] or "[]"),
            "variations": json.loads(row["variations_json"] or "[]"),
            "updated_at": row["updated_at"],
        }

    def get_annotations(self, game_id: str) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM game_annotations WHERE game_id = ? ORDER BY ply ASC",
                (game_id,),
            ).fetchall()
            return [self._annotation_row(row) for row in rows]

    def get_annotation(self, game_id: str, ply: int) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM game_annotations WHERE game_id = ? AND ply = ?",
                (game_id, ply),
            ).fetchone()
            return self._annotation_row(row) if row else None

    def upsert_annotation(
        self,
        game_id: str,
        ply: int,
        *,
        comment: str | None = None,
        nags: list[int] | None = None,
        variations: list[dict] | None = None,
    ) -> dict:
        ply = _require_int(ply, "ply", 0, MAX_PLY)
        if comment is not None:
            comment = _require_str(comment, "comment", max_len=MAX_COMMENT, allow_empty=True)
        nags_list: list[int] = []
        for nag in nags or []:
            if isinstance(nag, bool) or not isinstance(nag, int) or nag < 1 or nag > MAX_NAG:
                raise StoreError(f"NAG must be an integer in 1..{MAX_NAG}")
            nags_list.append(nag)
        variations_list = list(variations or [])
        try:
            nags_json = json.dumps(nags_list, ensure_ascii=False)
            variations_json = json.dumps(variations_list, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError) as exc:
            raise StoreError(f"invalid annotation JSON: {exc}") from exc
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO game_annotations (
                    game_id, ply, comment, nags_json, variations_json, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(game_id, ply) DO UPDATE SET
                    comment = excluded.comment,
                    nags_json = excluded.nags_json,
                    variations_json = excluded.variations_json,
                    updated_at = excluded.updated_at
                """,
                (game_id, ply, comment, nags_json, variations_json, now),
            )
        return {
            "game_id": game_id,
            "ply": ply,
            "comment": comment,
            "nags": nags_list,
            "variations": variations_list,
            "updated_at": now,
        }

    def delete_annotation(self, game_id: str, ply: int) -> bool:
        with self._write() as conn:
            cur = conn.execute(
                "DELETE FROM game_annotations WHERE game_id = ? AND ply = ?",
                (game_id, ply),
            )
            return cur.rowcount > 0

    def replace_game_annotations(self, game_id: str, annotations: list[dict]) -> None:
        """Replace all annotations for a game in one transaction (used by import)."""
        for item in annotations:
            ply = _require_int(item.get("ply"), "ply", 0, MAX_PLY)
            comment = item.get("comment")
            if comment is not None:
                comment = _require_str(comment, "comment", max_len=MAX_COMMENT, allow_empty=True)
            nags = []
            for nag in item.get("nags") or []:
                if isinstance(nag, bool) or not isinstance(nag, int) or nag < 1 or nag > MAX_NAG:
                    raise StoreError(f"NAG must be an integer in 1..{MAX_NAG}")
                nags.append(nag)
            now = _now()
            with self._write() as conn:
                conn.execute(
                    """
                    INSERT INTO game_annotations (
                        game_id, ply, comment, nags_json, variations_json, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(game_id, ply) DO UPDATE SET
                        comment = excluded.comment,
                        nags_json = excluded.nags_json,
                        variations_json = excluded.variations_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        game_id,
                        ply,
                        comment,
                        json.dumps(nags),
                        json.dumps(item.get("variations") or [], ensure_ascii=False, separators=(",", ":")),
                        now,
                    ),
                )

    # ------------------------------------------------------ analysis jobs/moves
    def create_analysis_job(self, game_id: str | None, params: dict | None = None) -> str:
        job_id = uuid.uuid4().hex
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO analysis_jobs (id, game_id, status, params_json, progress_json, created_at)
                VALUES (?, ?, 'queued', ?, '{}', ?)
                """,
                (job_id, game_id, json.dumps(params or {}, ensure_ascii=False), now),
            )
        return job_id

    def update_analysis_job(
        self,
        job_id: str,
        status: str,
        *,
        progress: dict | None = None,
        finished: bool = False,
    ) -> dict | None:
        if status not in VALID_JOB_STATUS:
            raise StoreError(f"invalid analysis job status: {status!r}")
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                UPDATE analysis_jobs
                SET status = ?, progress_json = COALESCE(?, progress_json),
                    finished_at = CASE WHEN ? THEN ? ELSE finished_at END
                WHERE id = ?
                """,
                (
                    status,
                    json.dumps(progress, ensure_ascii=False) if progress is not None else None,
                    1 if finished else 0,
                    now,
                    job_id,
                ),
            )
        return self.get_analysis_job(job_id)

    def get_analysis_job(self, job_id: str) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM analysis_jobs WHERE id = ?", (job_id,)
            ).fetchone()
            if row is None:
                return None
            return {
                "id": row["id"],
                "game_id": row["game_id"],
                "status": row["status"],
                "params": json.loads(row["params_json"] or "{}"),
                "progress": json.loads(row["progress_json"] or "{}"),
                "created_at": row["created_at"],
                "finished_at": row["finished_at"],
            }

    def list_analysis_jobs(self, limit: int = 50) -> list[dict]:
        limit = _require_int(limit, "limit", 1, 200)
        with self._lock:
            rows = self._conn.execute(
                "SELECT id FROM analysis_jobs ORDER BY created_at DESC, id DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [self.get_analysis_job(row["id"]) for row in rows]

    def update_move_analysis(
        self,
        game_id: str,
        ply: int,
        *,
        classification: str | None,
        cp_loss: int | None,
        bestmove_uci: str | None = None,
        eval_cp: int | None = None,
        eval_mate: int | None = None,
        set_eval: bool = False,
    ) -> bool:
        with self._write() as conn:
            if set_eval:
                cur = conn.execute(
                    """
                    UPDATE game_moves
                    SET classification = ?, cp_loss = ?, bestmove_uci = COALESCE(?, bestmove_uci),
                        eval_cp = ?, eval_mate = ?
                    WHERE game_id = ? AND ply = ?
                    """,
                    (classification, cp_loss, bestmove_uci, eval_cp, eval_mate, game_id, ply),
                )
            else:
                cur = conn.execute(
                    """
                    UPDATE game_moves
                    SET classification = ?, cp_loss = ?, bestmove_uci = COALESCE(?, bestmove_uci)
                    WHERE game_id = ? AND ply = ?
                    """,
                    (classification, cp_loss, bestmove_uci, game_id, ply),
                )
            return cur.rowcount > 0

    def mark_game_analyzed(self, game_id: str, analyzed: bool = True) -> bool:
        with self._write() as conn:
            cur = conn.execute(
                "UPDATE games SET analyzed = ? WHERE id = ?",
                (1 if analyzed else 0, game_id),
            )
            return cur.rowcount > 0

    # ------------------------------------------------------------- puzzles
    def get_puzzle_stats(self, puzzle_id: str) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM puzzle_stats WHERE puzzle_id = ?", (puzzle_id,)
            ).fetchone()
            if row is None:
                return None
            return {
                "puzzle_id": row["puzzle_id"],
                "attempts": row["attempts"],
                "solved": row["solved"],
                "last_seen_at": row["last_seen_at"],
                "next_due_at": row["next_due_at"],
                "rating_state": json.loads(row["rating_state_json"] or "{}"),
            }

    def update_profile_puzzle_rating(self, rating: float) -> None:
        with self._write() as conn:
            conn.execute(
                "UPDATE user_profile SET puzzle_rating = ? WHERE id = 1", (float(rating),)
            )

    def record_puzzle_attempt(
        self,
        puzzle_id: str,
        *,
        solved: bool,
        hints_used: int = 0,
        time_ms: int | None = None,
        played: list[str] | None = None,
        rating_before: float | None = None,
        rating_after: float | None = None,
        occurred_at: str | None = None,
    ) -> dict:
        _require_str(puzzle_id, "puzzle_id", max_len=128)
        hints_used = _require_int(hints_used, "hints_used", 0, 1000)
        if time_ms is not None:
            time_ms = _require_int(time_ms, "time_ms", 0, 86_400_000)
        played = list(played or [])
        if len(played) > 64 or any(not isinstance(m, str) or len(m) > 16 for m in played):
            raise StoreError("played must be a list of up to 64 UCI moves")
        now = occurred_at or _now()
        with self._write() as conn:
            cur = conn.execute(
                """
                INSERT INTO puzzle_attempts (
                    puzzle_id, solved, hints_used, time_ms, played_json,
                    rating_before, rating_after, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    puzzle_id,
                    1 if solved else 0,
                    hints_used,
                    time_ms,
                    json.dumps(played, ensure_ascii=False),
                    rating_before,
                    rating_after,
                    now,
                ),
            )
            attempt_id = cur.lastrowid
            existing = conn.execute(
                "SELECT attempts, solved, rating_state_json FROM puzzle_stats WHERE puzzle_id = ?",
                (puzzle_id,),
            ).fetchone()
            attempts = (existing["attempts"] if existing else 0) + 1
            solved_total = (existing["solved"] if existing else 0) + (1 if solved else 0)
            state = json.loads(existing["rating_state_json"] or "{}") if existing else {}
            state.update(
                {
                    "last_solved": bool(solved),
                    "last_rating_before": rating_before,
                    "last_rating_after": rating_after,
                }
            )
            conn.execute(
                """
                INSERT INTO puzzle_stats (
                    puzzle_id, attempts, solved, last_seen_at, next_due_at, rating_state_json
                ) VALUES (?, ?, ?, ?, NULL, ?)
                ON CONFLICT(puzzle_id) DO UPDATE SET
                    attempts = excluded.attempts,
                    solved = excluded.solved,
                    last_seen_at = excluded.last_seen_at,
                    rating_state_json = excluded.rating_state_json
                """,
                (
                    puzzle_id,
                    attempts,
                    solved_total,
                    now,
                    json.dumps(state, ensure_ascii=False),
                ),
            )
            if rating_after is not None:
                conn.execute(
                    "UPDATE user_profile SET puzzle_rating = ? WHERE id = 1",
                    (float(rating_after),),
                )
            conn.execute(
                """
                INSERT INTO progress_events (kind, payload_json, occurred_at)
                VALUES ('puzzle_attempt', ?, ?)
                """,
                (
                    json.dumps(
                        {
                            "puzzle_id": puzzle_id,
                            "solved": bool(solved),
                            "hints_used": hints_used,
                            "rating_before": rating_before,
                            "rating_after": rating_after,
                        },
                        ensure_ascii=False,
                    ),
                    now,
                ),
            )
        return {
            "attempt_id": attempt_id,
            "puzzle_id": puzzle_id,
            "solved": bool(solved),
            "hints_used": hints_used,
            "time_ms": time_ms,
            "played": played,
            "rating_before": rating_before,
            "rating_after": rating_after,
            "created_at": now,
        }

    def list_puzzle_attempts(
        self, limit: int = 100, *, since: str | None = None, until: str | None = None
    ) -> list[dict]:
        limit = _require_int(limit, "limit", 1, 1000)
        clauses = []
        args: list = []
        if since:
            clauses.append("created_at >= ?")
            args.append(since)
        if until:
            clauses.append("created_at <= ?")
            args.append(until)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM puzzle_attempts{where} ORDER BY created_at DESC, id DESC LIMIT ?",
                tuple(args) + (limit,),
            ).fetchall()
        return [
            {
                "id": row["id"],
                "puzzle_id": row["puzzle_id"],
                "solved": bool(row["solved"]),
                "hints_used": row["hints_used"],
                "time_ms": row["time_ms"],
                "played": json.loads(row["played_json"] or "[]"),
                "rating_before": row["rating_before"],
                "rating_after": row["rating_after"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    # ---------------------------------------------------------- repertoire
    def _card_row(self, row) -> dict:
        return {
            "id": row["id"],
            "repertoire_id": row["repertoire_id"],
            "ply_index": row["ply_index"],
            "fen": row["fen"],
            "expected_uci": row["expected_uci"],
            "expected_san": row["expected_san"],
            "interval_min": row["interval_min"],
            "ease": row["ease"],
            "due_at": row["due_at"],
            "reviews": row["reviews"],
            "lapses": row["lapses"],
            "last_grade": row["last_grade"],
            "created_at": row["created_at"],
        }

    def create_repertoire(
        self,
        *,
        color: str,
        name: str,
        moves_uci: list[str],
        cards: list[dict] | None = None,
        eco: str | None = None,
        notes: str | None = None,
        now: str | None = None,
    ) -> dict:
        if color not in ("white", "black"):
            raise StoreError("color must be 'white' or 'black'")
        name = _require_str(name, "name", max_len=200)
        notes = None if notes is None else _require_str(notes, "notes", max_len=MAX_NOTE, allow_empty=True)
        moves_str = " ".join(moves_uci)
        now = _now() if now is None else _require_str(now, "now", max_len=64)
        with self._write() as conn:
            cur = conn.execute(
                """
                INSERT INTO repertoire (
                    color, eco, name, moves_uci, notes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (color, eco, name, moves_str, notes, now, now),
            )
            rep_id = cur.lastrowid
            for card in cards or []:
                conn.execute(
                    """
                    INSERT INTO repertoire_cards (
                        repertoire_id, ply_index, fen, expected_uci, expected_san,
                        interval_min, ease, due_at, reviews, lapses, last_grade, created_at
                    ) VALUES (?, ?, ?, ?, ?, 0, 2.5, ?, 0, 0, NULL, ?)
                    """,
                    (
                        rep_id,
                        card["ply_index"],
                        card["fen"],
                        card["expected_uci"],
                        card.get("expected_san"),
                        now,
                        now,
                    ),
                )
        return self.get_repertoire(rep_id)  # type: ignore[return-value]

    def list_repertoire(self, *, due_before: str | None = None) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM repertoire ORDER BY created_at DESC, id DESC"
            ).fetchall()
            result = []
            for row in rows:
                card_count = self._conn.execute(
                    "SELECT COUNT(*) FROM repertoire_cards WHERE repertoire_id = ?",
                    (row["id"],),
                ).fetchone()[0]
                due_count = 0
                if due_before is not None:
                    due_count = self._conn.execute(
                        "SELECT COUNT(*) FROM repertoire_cards WHERE repertoire_id = ? AND due_at <= ?",
                        (row["id"], due_before),
                    ).fetchone()[0]
                reviews, lapses = self._conn.execute(
                    "SELECT COALESCE(SUM(reviews), 0), COALESCE(SUM(lapses), 0) "
                    "FROM repertoire_cards WHERE repertoire_id = ?",
                    (row["id"],),
                ).fetchone()
                result.append(
                    {
                        "id": row["id"],
                        "color": row["color"],
                        "eco": row["eco"],
                        "name": row["name"],
                        "moves_uci": row["moves_uci"].split() if row["moves_uci"] else [],
                        "notes": row["notes"],
                        "created_at": row["created_at"],
                        "updated_at": row["updated_at"],
                        "card_count": card_count,
                        "due_count": due_count,
                        "reviews": reviews,
                        "lapses": lapses,
                    }
                )
            return result

    def get_repertoire(self, repertoire_id: int) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM repertoire WHERE id = ?", (repertoire_id,)
            ).fetchone()
            if row is None:
                return None
            cards = self._conn.execute(
                "SELECT * FROM repertoire_cards WHERE repertoire_id = ? ORDER BY ply_index ASC",
                (repertoire_id,),
            ).fetchall()
            return {
                "id": row["id"],
                "color": row["color"],
                "eco": row["eco"],
                "name": row["name"],
                "moves_uci": row["moves_uci"].split() if row["moves_uci"] else [],
                "notes": row["notes"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
                "cards": [self._card_row(card) for card in cards],
            }

    def update_repertoire(
        self,
        repertoire_id: int,
        *,
        color: str | None = None,
        name: str | None = None,
        moves_uci: list[str] | None = None,
        cards: list[dict] | None = None,
        eco: str | None = None,
        notes: str | None = None,
    ) -> dict | None:
        existing = self.get_repertoire(repertoire_id)
        if existing is None:
            return None
        new_color = existing["color"] if color is None else color
        if new_color not in ("white", "black"):
            raise StoreError("color must be 'white' or 'black'")
        new_name = existing["name"] if name is None else _require_str(name, "name", max_len=200)
        new_notes = existing["notes"] if notes is None else notes
        if new_notes is not None:
            new_notes = _require_str(new_notes, "notes", max_len=MAX_NOTE, allow_empty=True)
        new_eco = existing["eco"] if eco is None else eco
        new_moves = existing["moves_uci"] if moves_uci is None else list(moves_uci)
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                UPDATE repertoire SET color = ?, eco = ?, name = ?, moves_uci = ?,
                    notes = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_color, new_eco, new_name, " ".join(new_moves), new_notes, now, repertoire_id),
            )
            if cards is not None:
                conn.execute(
                    "DELETE FROM repertoire_cards WHERE repertoire_id = ?", (repertoire_id,)
                )
                for card in cards:
                    conn.execute(
                        """
                        INSERT INTO repertoire_cards (
                            repertoire_id, ply_index, fen, expected_uci, expected_san,
                            interval_min, ease, due_at, reviews, lapses, last_grade, created_at
                        ) VALUES (?, ?, ?, ?, ?, 0, 2.5, ?, 0, 0, NULL, ?)
                        """,
                        (
                            repertoire_id,
                            card["ply_index"],
                            card["fen"],
                            card["expected_uci"],
                            card.get("expected_san"),
                            now,
                            now,
                        ),
                    )
        return self.get_repertoire(repertoire_id)

    def delete_repertoire(self, repertoire_id: int) -> bool:
        with self._write() as conn:
            cur = conn.execute("DELETE FROM repertoire WHERE id = ?", (repertoire_id,))
            return cur.rowcount > 0

    def _card_select(self, where: str, args: tuple, tail: str) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                f"""
                SELECT c.*, r.name AS repertoire_name, r.color AS repertoire_color
                FROM repertoire_cards c JOIN repertoire r ON r.id = c.repertoire_id
                {where} {tail}
                """,
                args,
            ).fetchall()
        cards = []
        for row in rows:
            item = self._card_row(row)
            item["repertoire_name"] = row["repertoire_name"]
            item["repertoire_color"] = row["repertoire_color"]
            cards.append(item)
        return cards

    def list_repertoire_cards(
        self,
        repertoire_id: int | None = None,
        *,
        due_before: str | None = None,
        limit: int | None = None,
    ) -> list[dict]:
        clauses = []
        args: list = []
        if repertoire_id is not None:
            clauses.append("c.repertoire_id = ?")
            args.append(repertoire_id)
        if due_before is not None:
            clauses.append("c.due_at <= ?")
            args.append(due_before)
        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        tail = "ORDER BY c.due_at ASC, c.id ASC"
        if limit is not None:
            limit = _require_int(limit, "limit", 1, 1000)
            tail += " LIMIT ?"
            args.append(limit)
        return self._card_select(where, tuple(args), tail)

    def get_repertoire_card(self, card_id: int) -> dict | None:
        cards = self._card_select("WHERE c.id = ?", (card_id,), "")
        return cards[0] if cards else None

    def review_repertoire_card(
        self,
        card_id: int,
        *,
        grade: str,
        interval_min: int,
        ease: float,
        due_at: str,
        occurred_at: str | None = None,
    ) -> dict | None:
        if grade not in VALID_GRADES:
            raise StoreError(f"grade must be one of {list(VALID_GRADES)}")
        interval_min = _require_int(interval_min, "interval_min", 0, 10_000_000)
        ease = float(ease)
        if ease < 1.0 or ease > 5.0:
            raise StoreError("ease must be in 1.0..5.0")
        now = occurred_at or _now()
        with self._write() as conn:
            row = conn.execute(
                "SELECT * FROM repertoire_cards WHERE id = ?", (card_id,)
            ).fetchone()
            if row is None:
                return None
            conn.execute(
                """
                UPDATE repertoire_cards
                SET interval_min = ?, ease = ?, due_at = ?, reviews = reviews + 1,
                    lapses = lapses + ?, last_grade = ?
                WHERE id = ?
                """,
                (
                    interval_min,
                    ease,
                    due_at,
                    1 if grade == "again" else 0,
                    grade,
                    card_id,
                ),
            )
            cur = conn.execute(
                """
                INSERT INTO repertoire_reviews (card_id, grade, interval_min, created_at)
                VALUES (?, ?, ?, ?)
                """,
                (card_id, grade, interval_min, now),
            )
            review_id = cur.lastrowid
        card = self.get_repertoire_card(card_id)
        return {
            "review_id": review_id,
            "card": card,
            "grade": grade,
            "interval_min": interval_min,
            "ease": ease,
            "due_at": due_at,
            "created_at": now,
        }

    def list_repertoire_reviews(
        self, limit: int = 100, *, since: str | None = None, until: str | None = None
    ) -> list[dict]:
        limit = _require_int(limit, "limit", 1, 1000)
        clauses = []
        args: list = []
        if since:
            clauses.append("created_at >= ?")
            args.append(since)
        if until:
            clauses.append("created_at <= ?")
            args.append(until)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM repertoire_reviews{where} ORDER BY created_at DESC, id DESC LIMIT ?",
                tuple(args) + (limit,),
            ).fetchall()
        return [
            {
                "id": row["id"],
                "card_id": row["card_id"],
                "grade": row["grade"],
                "interval_min": row["interval_min"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    # ----------------------------------------------------------- progress
    def add_progress_event(
        self, kind: str, payload: dict | None = None, occurred_at: str | None = None
    ) -> int:
        kind = _require_str(kind, "kind", max_len=64)
        payload = payload or {}
        if not isinstance(payload, dict):
            raise StoreError("payload must be a JSON object")
        try:
            payload_json = json.dumps(payload, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise StoreError(f"payload is not JSON serialisable: {exc}") from exc
        now = occurred_at or _now()
        with self._write() as conn:
            cur = conn.execute(
                "INSERT INTO progress_events (kind, payload_json, occurred_at) VALUES (?, ?, ?)",
                (kind, payload_json, now),
            )
            return int(cur.lastrowid)

    def list_progress_events(
        self,
        *,
        limit: int = 500,
        since: str | None = None,
        until: str | None = None,
        kind: str | None = None,
    ) -> list[dict]:
        limit = _require_int(limit, "limit", 1, 5000)
        clauses = []
        args: list = []
        if since:
            clauses.append("occurred_at >= ?")
            args.append(since)
        if until:
            clauses.append("occurred_at <= ?")
            args.append(until)
        if kind:
            clauses.append("kind = ?")
            args.append(kind)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM progress_events{where} ORDER BY occurred_at DESC, id DESC LIMIT ?",
                tuple(args) + (limit,),
            ).fetchall()
        return [
            {
                "id": row["id"],
                "kind": row["kind"],
                "payload": json.loads(row["payload_json"] or "{}"),
                "occurred_at": row["occurred_at"],
            }
            for row in rows
        ]

    def activity_timestamps(self) -> list[str]:
        """All local activity timestamps across tables (used for streak/heatmap)."""
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT occurred_at AS ts FROM progress_events
                UNION ALL SELECT created_at AS ts FROM puzzle_attempts
                UNION ALL SELECT created_at AS ts FROM repertoire_reviews
                UNION ALL SELECT created_at AS ts FROM games
                """
            ).fetchall()
        return [row["ts"] for row in rows if row["ts"]]

    def games_summary_rows(self) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, source, result, white, black, opening_name, analyzed, created_at "
                "FROM games ORDER BY created_at DESC, id DESC"
            ).fetchall()
        return [
            {
                "id": row["id"],
                "source": row["source"],
                "result": row["result"],
                "white": row["white"],
                "black": row["black"],
                "opening_name": row["opening_name"],
                "analyzed": bool(row["analyzed"]),
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    def repertoire_summary_rows(self) -> dict:
        with self._lock:
            cards = self._conn.execute("SELECT COUNT(*) FROM repertoire_cards").fetchone()[0]
            reviews = self._conn.execute("SELECT COUNT(*) FROM repertoire_reviews").fetchone()[0]
            grades = self._conn.execute(
                "SELECT grade, COUNT(*) AS c FROM repertoire_reviews GROUP BY grade"
            ).fetchall()
            lapses = self._conn.execute(
                "SELECT COALESCE(SUM(lapses), 0) FROM repertoire_cards"
            ).fetchone()[0]
            repertoires = self._conn.execute("SELECT COUNT(*) FROM repertoire").fetchone()[0]
        return {
            "repertoires": repertoires,
            "cards": cards,
            "reviews": reviews,
            "lapses": lapses,
            "grades": {row["grade"]: row["c"] for row in grades},
        }

    # ------------------------------------------------------ position notes
    def get_position_note(self, fen_key: str) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM position_notes WHERE fen_key = ?", (fen_key,)
            ).fetchone()
            if row is None:
                return None
            return {"fen_key": row["fen_key"], "note": row["note"], "updated_at": row["updated_at"]}

    def set_position_note(self, fen_key: str, note: str) -> dict:
        fen_key = _require_str(fen_key, "fen_key", max_len=512)
        note = _require_str(note, "note", max_len=MAX_NOTE, allow_empty=True)
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO position_notes (fen_key, note, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(fen_key) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at
                """,
                (fen_key, note, now),
            )
        return {"fen_key": fen_key, "note": note, "updated_at": now}

    def delete_position_note(self, fen_key: str) -> bool:
        with self._write() as conn:
            cur = conn.execute("DELETE FROM position_notes WHERE fen_key = ?", (fen_key,))
            return cur.rowcount > 0

    # ----------------------------------------------------------- import jobs
    def create_import_job(self, source: str, *, detail: dict | None = None) -> str:
        source = _require_str(source, "source", max_len=64)
        job_id = uuid.uuid4().hex
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                INSERT INTO import_jobs (id, source, status, detail_json, created_at)
                VALUES (?, ?, 'queued', ?, ?)
                """,
                (job_id, source, json.dumps(detail or {}, ensure_ascii=False), now),
            )
        return job_id

    def update_import_job(
        self,
        job_id: str,
        status: str,
        *,
        detail: dict | None = None,
        finished: bool = False,
    ) -> dict | None:
        if status not in VALID_JOB_STATUS:
            raise StoreError(f"invalid import job status: {status!r}")
        now = _now()
        with self._write() as conn:
            conn.execute(
                """
                UPDATE import_jobs
                SET status = ?, detail_json = COALESCE(?, detail_json),
                    finished_at = CASE WHEN ? THEN ? ELSE finished_at END
                WHERE id = ?
                """,
                (
                    status,
                    json.dumps(detail, ensure_ascii=False) if detail is not None else None,
                    1 if finished else 0,
                    now,
                    job_id,
                ),
            )
        return self.get_import_job(job_id)

    def get_import_job(self, job_id: str) -> dict | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM import_jobs WHERE id = ?", (job_id,)
            ).fetchone()
            if row is None:
                return None
            return {
                "id": row["id"],
                "source": row["source"],
                "status": row["status"],
                "detail": json.loads(row["detail_json"] or "{}"),
                "created_at": row["created_at"],
                "finished_at": row["finished_at"],
            }

    def list_import_jobs(self, limit: int = 50) -> list[dict]:
        limit = _require_int(limit, "limit", 1, 200)
        with self._lock:
            rows = self._conn.execute(
                "SELECT id FROM import_jobs ORDER BY created_at DESC, id DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [self.get_import_job(row["id"]) for row in rows]

    # --------------------------------------------------- mainline replacement
    def replace_game_mainline(
        self,
        game_id: str,
        *,
        moves: list[dict],
        pgn: str,
        sha256: str,
        final_fen: str,
    ) -> dict | None:
        """Replace the mainline (used when promoting a variation) and reset analysis."""
        import zlib

        now = _now()
        pgn_z = zlib.compress(pgn.encode("utf-8"), 9)
        with self._write() as conn:
            existing = conn.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
            if existing is None:
                return None
            conflict = conn.execute(
                "SELECT id FROM games WHERE sha256 = ? AND id != ?", (sha256, game_id)
            ).fetchone()
            if conflict is not None:
                raise StoreError("promoted mainline duplicates another stored game")
            conn.execute(
                """
                UPDATE games SET pgn_z = ?, sha256 = ?, final_fen = ?, analyzed = 0
                WHERE id = ?
                """,
                (pgn_z, sha256, final_fen, game_id),
            )
            conn.execute("DELETE FROM game_moves WHERE game_id = ?", (game_id,))
            conn.executemany(
                """
                INSERT INTO game_moves (game_id, ply, uci, san, fen_before, fen_after)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                [
                    (game_id, m["ply"], m["uci"], m["san"], m["fen_before"], m["fen_after"])
                    for m in moves
                ],
            )
        return self.get_game(game_id)

    # -------------------------------------------------------------- profile
    def update_profile(
        self,
        *,
        display_name: str | None = None,
        engine_tier: str | None = None,
        settings: dict | None = None,
        update_settings: bool = False,
    ) -> dict:
        if display_name is not None:
            display_name = _require_str(display_name, "display_name", max_len=120, allow_empty=True)
        if engine_tier is not None:
            engine_tier = _require_str(engine_tier, "engine_tier", max_len=64)
        settings_json = None
        if update_settings:
            if not isinstance(settings, dict):
                raise StoreError("settings must be a JSON object")
            try:
                settings_json = json.dumps(settings, ensure_ascii=False)
            except (TypeError, ValueError) as exc:
                raise StoreError(f"settings are not JSON serialisable: {exc}") from exc
            if len(settings_json) > 64 * 1024:
                raise StoreError("settings exceed 64 KiB")
        with self._write() as conn:
            row = conn.execute("SELECT * FROM user_profile WHERE id = 1").fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO user_profile (id, display_name, engine_tier, settings_json, created_at) "
                    "VALUES (1, ?, ?, ?, ?)",
                    (display_name, engine_tier, settings_json or "{}", _now()),
                )
            else:
                conn.execute(
                    """
                    UPDATE user_profile
                    SET display_name = COALESCE(?, display_name),
                        engine_tier = COALESCE(?, engine_tier),
                        settings_json = COALESCE(?, settings_json)
                    WHERE id = 1
                    """,
                    (display_name, engine_tier, settings_json),
                )
        return self.get_profile()
