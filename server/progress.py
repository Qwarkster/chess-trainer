"""Progress aggregates for the dashboard, heatmap, streak, plan and exports."""

from __future__ import annotations

import csv
import io
import json
from datetime import date, datetime, timedelta, timezone

from server.repertoire import drill_stats

DEFAULT_WEEKLY_GOAL_DAYS = 5
HEATMAP_WEEKS = 12
HEATMAP_LEVEL_THRESHOLDS = (1, 2, 4, 6)  # >=1 ->1, >=2 ->2, >=4 ->3, >=6 ->4
PROGRESS_EXPORT_SCHEMA = "tempo.progress.v1"


class ProgressError(ValueError):
    """Raised for invalid progress queries/exports."""


def _to_utc(value=None) -> datetime:
    if value is None:
        return datetime.now(timezone.utc)
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _local_date(timestamp, tz_offset_minutes: int = 0) -> date | None:
    if not timestamp:
        return None
    try:
        moment = _to_utc(timestamp) + timedelta(minutes=int(tz_offset_minutes))
    except (ValueError, TypeError, OverflowError):
        return None
    return moment.date()


def _validate_tz(tz_offset_minutes) -> int:
    try:
        value = int(tz_offset_minutes)
    except (TypeError, ValueError) as exc:
        raise ProgressError("tz_offset_minutes must be an integer") from exc
    if value < -840 or value > 840:
        raise ProgressError("tz_offset_minutes must be in -840..840")
    return value


def heatmap_level(count: int) -> int:
    if count <= 0:
        return 0
    if count >= HEATMAP_LEVEL_THRESHOLDS[3]:
        return 4
    if count >= HEATMAP_LEVEL_THRESHOLDS[2]:
        return 3
    if count >= HEATMAP_LEVEL_THRESHOLDS[1]:
        return 2
    return 1


def _streaks(active_dates: set[date], today: date) -> tuple[int, int, date | None]:
    longest = 0
    if active_dates:
        ordered = sorted(active_dates)
        run = 1
        longest = 1
        for prev, cur in zip(ordered, ordered[1:]):
            if (cur - prev).days == 1:
                run += 1
            else:
                run = 1
            longest = max(longest, run)
    current = 0
    cursor = today if today in active_dates else (today - timedelta(days=1) if (today - timedelta(days=1)) in active_dates else None)
    if cursor is not None:
        while cursor in active_dates:
            current += 1
            cursor -= timedelta(days=1)
    last_active = max(active_dates) if active_dates else None
    return current, longest, last_active


def _activity_details(store, tz_offset_minutes: int) -> dict[date, dict]:
    details: dict[date, dict] = {}

    def bucket(stamp) -> dict | None:
        day = _local_date(stamp, tz_offset_minutes)
        if day is None:
            return None
        return details.setdefault(
            day,
            {"count": 0, "puzzle_attempts": 0, "puzzle_solved": 0, "opening_reviews": 0, "games": 0},
        )

    for stamp in store.activity_timestamps():
        entry = bucket(stamp)
        if entry is not None:
            entry["count"] += 1
    for attempt in store.list_puzzle_attempts(limit=1000):
        entry = bucket(attempt["created_at"])
        if entry is not None:
            entry["puzzle_attempts"] += 1
            entry["puzzle_solved"] += 1 if attempt["solved"] else 0
    for review in store.list_repertoire_reviews(limit=1000):
        entry = bucket(review["created_at"])
        if entry is not None:
            entry["opening_reviews"] += 1
    for game in store.games_summary_rows():
        entry = bucket(game["created_at"])
        if entry is not None:
            entry["games"] += 1
    return details


def _puzzle_progress(store, profile: dict, days: list[date], tz_offset_minutes: int = 0) -> dict:
    rating = profile.get("puzzle_rating")
    if rating is None:
        rating = 1200.0
    attempts = store.list_puzzle_attempts(limit=1000)
    total = len(attempts)
    solved = sum(1 for a in attempts if a["solved"])
    by_day: dict[date, float] = {}
    for attempt in sorted(attempts, key=lambda a: a["created_at"]):
        if attempt.get("rating_after") is None:
            continue
        day = _local_date(attempt["created_at"], tz_offset_minutes)
        if day is not None:
            by_day[day] = float(attempt["rating_after"])
    sparkline = []
    last_value = None
    start_day = days[0]
    for day in days:
        if day in by_day:
            last_value = by_day[day]
        elif last_value is None and day >= start_day:
            # Carry forward known ratings from before the window when present.
            earlier = [d for d in by_day if d <= day]
            last_value = by_day[max(earlier)] if earlier else None
        sparkline.append({"date": day.isoformat(), "rating": last_value})
    delta = 0.0
    known = [point["rating"] for point in sparkline if point["rating"] is not None]
    if len(known) >= 2:
        delta = round(known[-1] - known[0], 2)
    return {
        "rating": round(float(rating), 2),
        "delta_7d": delta,
        "sparkline": sparkline,
        "attempts": total,
        "solved": solved,
        "accuracy": round(solved / total, 4) if total else None,
    }


def compute_summary(
    store,
    *,
    now=None,
    tz_offset_minutes: int = 0,
    weekly_goal_days: int | None = None,
    puzzles_available: bool = False,
) -> dict:
    tz = _validate_tz(tz_offset_minutes)
    moment = _to_utc(now)
    local_today = (moment + timedelta(minutes=tz)).date()
    activity = _activity_details(store, tz)
    active_dates = {
        day for day, entry in activity.items() if entry["count"] > 0 and day <= local_today
    }
    current_streak, longest_streak, last_active = _streaks(active_dates, local_today)

    if weekly_goal_days is None:
        setting = store.get_setting("weekly_goal_days", DEFAULT_WEEKLY_GOAL_DAYS)
        try:
            weekly_goal_days = int(setting)
        except (TypeError, ValueError):
            weekly_goal_days = DEFAULT_WEEKLY_GOAL_DAYS
    if weekly_goal_days < 1 or weekly_goal_days > 7:
        raise ProgressError("weekly_goal_days must be in 1..7")
    week_start = local_today - timedelta(days=local_today.weekday())
    week_end = week_start + timedelta(days=6)
    completed = sum(1 for day in active_dates if week_start <= day <= week_end)

    profile = store.get_profile()
    games = store.games_summary_rows()
    games_total = len(games)
    by_result: dict[str, int] = {}
    by_source: dict[str, int] = {}
    analyzed_games = 0
    for game in games:
        by_result[game.get("result") or "*"] = by_result.get(game.get("result") or "*", 0) + 1
        by_source[game.get("source") or "unknown"] = by_source.get(game.get("source") or "unknown", 0) + 1
        if game.get("analyzed"):
            analyzed_games += 1

    events = store.list_progress_events(limit=5000)
    analysis_events = [e for e in events if e.get("kind") == "game_analysis"]
    accuracy_by_game: dict[str, float] = {}
    trend = []
    for event in reversed(analysis_events):
        payload = event.get("payload") or {}
        accuracy = payload.get("accuracy")
        if accuracy is None and isinstance(payload.get("accuracy_summary"), dict):
            accuracy = payload["accuracy_summary"].get("overall")
        if accuracy is None:
            continue
        if payload.get("game_id"):
            accuracy_by_game[payload["game_id"]] = accuracy
        day = _local_date(event.get("occurred_at"), tz)
        trend.append(
            {
                "date": day.isoformat() if day else None,
                "game_id": payload.get("game_id"),
                "accuracy": accuracy,
            }
        )
    trend = trend[-30:]

    recent_games = []
    recent_listing = store.list_games(limit=10)
    for item in recent_listing["games"][:5]:
        recent_games.append(
            {
                "id": item["id"],
                "white": item.get("white"),
                "black": item.get("black"),
                "result": item.get("result"),
                "opening": item.get("opening_name"),
                "eco": item.get("opening_eco"),
                "source": item.get("source"),
                "analyzed": bool(item.get("analyzed")),
                "accuracy": accuracy_by_game.get(item["id"]),
                "created_at": item.get("created_at"),
                "played_at": item.get("played_at"),
            }
        )

    drill = drill_stats(store, now=moment)
    due_cards = drill["due_cards"]
    review_due = False
    for item in recent_listing["games"][:3]:
        if not item.get("analyzed"):
            review_due = True
            break
    puzzle = _puzzle_progress(store, profile, [local_today - timedelta(days=offset) for offset in range(6, -1, -1)], tz)
    plan = [
        {
            "id": "daily-puzzle",
            "title": "Daily puzzle",
            "due": True,
            "count": 1,
            "href": "#/puzzles",
        },
        {
            "id": "opening-drill",
            "title": "Opening drill",
            "due": due_cards > 0,
            "count": due_cards,
            "href": "#/openings",
        },
        {
            "id": "review-last-game",
            "title": "Review last game mistakes",
            "due": review_due,
            "count": 1 if review_due else 0,
            "href": "#/analysis",
        },
        {
            "id": "endgame-practice",
            "title": "Endgame practice",
            "due": bool(puzzles_available),
            "count": 1 if puzzles_available else 0,
            "href": "#/puzzles?mode=endgames",
        },
    ]

    heatmap_days = []
    heatmap_start = local_today - timedelta(days=HEATMAP_WEEKS * 7 - 1)
    total_activity = 0
    for offset in range(HEATMAP_WEEKS * 7):
        day = heatmap_start + timedelta(days=offset)
        entry = activity.get(day) or {
            "count": 0,
            "puzzle_attempts": 0,
            "puzzle_solved": 0,
            "opening_reviews": 0,
            "games": 0,
        }
        total_activity += entry["count"]
        heatmap_days.append(
            {
                "date": day.isoformat(),
                "count": entry["count"],
                "level": heatmap_level(entry["count"]),
            }
        )

    focus_values = {
        "tactics": puzzle["attempts"],
        "openings": drill["reviews"],
        "analysis": len(analysis_events),
        "play": games_total,
    }
    focus_max = max(focus_values.values()) if focus_values else 0
    focus = [
        {
            "key": key,
            "label": label,
            "value": focus_values[key],
            "max": focus_max,
            "ratio": round(focus_values[key] / focus_max, 4) if focus_max else 0.0,
        }
        for key, label in (
            ("tactics", "Tactics"),
            ("openings", "Openings"),
            ("analysis", "Analysis"),
            ("play", "Play"),
        )
    ]

    empty = not activity and games_total == 0 and not store.list_progress_events(limit=1)
    summary = {
        "generated_at": _iso(moment),
        "timezone_offset_minutes": tz,
        "empty": bool(empty),
        "puzzle": puzzle,
        "streak": {
            "current_days": current_streak,
            "longest_days": longest_streak,
            "last_active_date": last_active.isoformat() if last_active else None,
        },
        "weekly_goal": {
            "target_days": weekly_goal_days,
            "completed_days": completed,
            "ratio": round(min(1.0, completed / weekly_goal_days), 4),
            "met": completed >= weekly_goal_days,
            "week_start": week_start.isoformat(),
            "week_end": week_end.isoformat(),
            "unit": "days",
        },
        "plan": plan,
        "recent_games": recent_games,
        "focus": focus,
        "heatmap": {
            "weeks": HEATMAP_WEEKS,
            "start": heatmap_start.isoformat(),
            "end": local_today.isoformat(),
            "days": heatmap_days,
            "active_days": len(active_dates),
            "total_activity": total_activity,
            "text": f"{len(active_dates)} active day(s) and {total_activity} activity event(s) in the last {HEATMAP_WEEKS} weeks",
        },
        "stats": {
            "games": {
                "total": games_total,
                "analyzed": analyzed_games,
                "by_result": by_result,
                "by_source": by_source,
            },
            "puzzles": {
                "attempts": puzzle["attempts"],
                "solved": puzzle["solved"],
                "accuracy": puzzle["accuracy"],
                "rating": puzzle["rating"],
                "delta_7d": puzzle["delta_7d"],
            },
            "analysis": {
                "games_analyzed": analyzed_games,
                "reports": len(analysis_events),
                "accuracy_trend": trend,
                "average_accuracy": (
                    round(sum(p["accuracy"] for p in trend) / len(trend), 2)
                    if trend
                    else None
                ),
            },
            "openings": {
                "repertoires": drill["repertoires"],
                "cards": drill["total_cards"],
                "due": drill["due_cards"],
                "learned_ratio": drill["learned_ratio"],
                "reviews": drill["reviews"],
                "retention": drill["retention"],
                "avg_moves_kept": drill["avg_moves_kept"],
            },
        },
    }
    return summary


def export_summary(summary: dict, fmt: str = "json", store=None, tz_offset_minutes: int = 0) -> tuple[str, str]:
    """Return (content_type, text) for a JSON or CSV progress export."""
    fmt = (fmt or "json").lower()
    if fmt == "json":
        payload = {
            "schema": PROGRESS_EXPORT_SCHEMA,
            "exported_at": summary.get("generated_at"),
            "data": summary,
        }
        return "application/json; charset=utf-8", json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    if fmt == "csv":
        buffer = io.StringIO()
        writer = csv.writer(buffer, lineterminator="\n")
        writer.writerow(
            ["date", "activity_count", "puzzle_attempts", "puzzle_solved", "opening_reviews", "games"]
        )
        by_date = {day["date"]: day for day in summary.get("heatmap", {}).get("days", [])}
        details = _activity_details(store, tz_offset_minutes) if store is not None else {}
        for date_text in sorted(by_date):
            entry = by_date[date_text]
            day_obj = date.fromisoformat(date_text)
            local = details.get(day_obj, {})
            writer.writerow(
                [
                    date_text,
                    entry.get("count", 0),
                    local.get("puzzle_attempts", 0),
                    local.get("puzzle_solved", 0),
                    local.get("opening_reviews", 0),
                    local.get("games", 0),
                ]
            )
        return "text/csv; charset=utf-8", buffer.getvalue()
    raise ProgressError("format must be json or csv")
