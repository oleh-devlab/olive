"""
What is typed into a slash command or handed to the agent, read into an item's
fields -- and nothing more. What those fields may hold is the provider's to
say, for every way an item is made or changed (`ScheduleProvider.create`,
`update`); what is checked here is only what cannot be read at all. So a new
item is read into its fields too, never into the solver's dataclass: that
judges what it is given as it is built, before a rule of ours could.
"""

import datetime

from core.time_utils import tz
from modules.schedule_exceptions import ScheduleValidationError
from modules.schedule_models import REPEAT_ONCE, TimeBlock
from modules.schedule_provider import block_recurrence

__all__ = [
    "parse_date",
    "parse_deadline",
    "parse_depends_on",
    "parse_time",
    "parse_timeblock_bound",
    "session_minutes",
    "validate_routine_creation_data",
    "validate_routine_update_data",
    "validate_skip_routine_data",
    "validate_task_creation_data",
    "validate_task_update_data",
    "validate_timeblock_creation_data",
    "validate_timeblock_update_data",
]


def parse_date(date_str: str | None) -> datetime.date | None:
    if not date_str or str(date_str).lower() == "none":
        return None
    try:
        return datetime.datetime.strptime(date_str, "%d.%m.%Y").date()
    except ValueError:
        raise ScheduleValidationError("Invalid date format. Use 'DD.MM.YYYY'.")


def parse_deadline(deadline_str: str | None) -> datetime.datetime | None:
    """
    A deadline as typed (`DD.MM.YYYY HH:MM`) or as stored (ISO, which is what
    the web editor sends back). Without an offset either one is in the bot's own
    timezone; with one, it is moved into it.
    """
    if not deadline_str or str(deadline_str).lower() == "none":
        return None
    try:
        dt = datetime.datetime.strptime(deadline_str, "%d.%m.%Y %H:%M")
    except ValueError:
        try:
            dt = datetime.datetime.fromisoformat(deadline_str)
        except ValueError:
            raise ScheduleValidationError("Invalid deadline format. Use 'DD.MM.YYYY HH:MM' or 'none'.") from None

    return dt.astimezone(tz) if dt.tzinfo is not None else dt.replace(tzinfo=tz)


def parse_depends_on(depends_on_str: str | None) -> list[int]:
    """The ids a comma-separated list names. Which of them may be depended on is the provider's to say."""
    if not depends_on_str:
        return []
    try:
        return [int(x.strip()) for x in depends_on_str.split(",") if x.strip().isdigit()]
    except ValueError:
        raise ScheduleValidationError("Invalid depends_on format. Use a comma-separated list of IDs (e.g. '1, 2, 5').")


def session_minutes(minutes: int | None) -> datetime.timedelta | None:
    """
    A session's length as typed. None, or 0, is none: for the longest session,
    a task kept in one piece; for the shortest, the bot's choice, worked out
    as the task is solved (`schedule_provider.solver_task`).
    """
    return datetime.timedelta(minutes=minutes) if minutes else None


def _given(**fields) -> dict:
    """The fields that were given: one left out is at the provider's default (`create`)."""
    return {key: value for key, value in fields.items() if value is not None}


def validate_task_creation_data(
    name: str,
    duration_min: int,
    description: str = "",
    priority: int | None = None,
    max_chunk_duration_min: int | None = None,
    break_duration_min: int | None = None,
    min_chunk_duration_min: int | None = None,
    deadline: str | None = None,
    depends_on: str | None = None,
) -> dict:
    """A new task's fields. A longest session of 0 is none -- the task in one piece -- which is said, not left out."""
    fields = _given(
        name=name,
        duration=datetime.timedelta(minutes=duration_min),
        description=description,
        depends_on=parse_depends_on(depends_on),
        deadline=parse_deadline(deadline),
        priority=priority,
        break_duration=datetime.timedelta(minutes=break_duration_min) if break_duration_min is not None else None,
        min_chunk_duration=session_minutes(min_chunk_duration_min),
    )
    if max_chunk_duration_min is not None:
        fields["max_chunk_duration"] = session_minutes(max_chunk_duration_min)
    return fields


def parse_timeblock_bound(time_str: str, anchor: datetime.datetime) -> datetime.datetime:
    """One end of a block: a date and time spelled out, or a bare time of day.

    A bare 'HH:MM' needs a date to land on, and which one it is differs by
    caller, so it is asked for rather than assumed: today for a block being
    added, and the day the replaced bound already sits on for one being edited
    -- retiming a block must not drag one of its ends onto a different date
    than the other.
    """
    try:
        if " " in time_str:
            return datetime.datetime.strptime(time_str, "%d.%m.%Y %H:%M").replace(tzinfo=tz)

        if "T" in time_str:
            # ISO, the spelling a bound is stored in -- and what the web editor sends back.
            bound = datetime.datetime.fromisoformat(time_str)
            return bound.astimezone(tz) if bound.tzinfo is not None else bound.replace(tzinfo=tz)

        h, m = map(int, time_str.split(":"))
        return anchor.replace(hour=h, minute=m, second=0, microsecond=0)
    except Exception:
        raise ScheduleValidationError("Invalid time format. Use 'HH:MM' or 'DD.MM.YYYY HH:MM'.")


def validate_timeblock_creation_data(
    start_time_str: str,
    end_time_str: str,
    repeat: str = REPEAT_ONCE,
    name: str = "",
    weekdays: list[int] | None = None,
) -> dict:
    # Read before the bounds, which report everything they cannot read as
    # "invalid time format" -- which a bad weekday is not.
    recurrence = block_recurrence(repeat, weekdays)

    # One clock reading for both bounds: taken twice, a pair given as bare times
    # could straddle midnight and land on two different dates.
    # An end before the start is the provider's to read, as a night or as a
    # mistake, whoever gives it.
    now = datetime.datetime.now(tz)
    start_dt, end_dt = parse_timeblock_bound(start_time_str, now), parse_timeblock_bound(end_time_str, now)

    return {"start": start_dt, "end": end_dt, "name": name, **recurrence}


def validate_timeblock_update_data(
    block: TimeBlock,
    start_time_str: str | None = None,
    end_time_str: str | None = None,
    repeat: str | None = None,
    name: str | None = None,
    weekdays: list[int] | None = None,
) -> dict:
    """The fields to change on an existing block, read against what it already says.

    Partial by design, which is why this takes the block and the creation
    validator does not: a block's bounds are a pair and its recurrence is spread
    over `daily` and `weekdays`, so moving one end -- or naming days -- only
    means something next to the half that is staying.
    """
    updates: dict = {}

    if name is not None:
        updates["name"] = name

    # Days named alone make a block weekly, and a weekly one keeps its days.
    updates |= block_recurrence(repeat, weekdays, block)

    if start_time_str is not None:
        updates["start"] = parse_timeblock_bound(start_time_str, block.start)
    if end_time_str is not None:
        updates["end"] = parse_timeblock_bound(end_time_str, block.end)

    return updates


def validate_task_update_data(
    name: str | None = None,
    duration_min: int | None = None,
    description: str | None = None,
    priority: int | None = None,
    max_chunk_duration_min: int | None = None,
    break_duration_min: int | None = None,
    min_chunk_duration_min: int | None = None,
    deadline: str | None = None,
    depends_on: str | None = None,
) -> dict:
    """The fields to change, as typed; what is left out stays as it is."""
    updates = {}

    if name:
        updates["name"] = name

    if duration_min is not None:
        updates["duration"] = datetime.timedelta(minutes=duration_min)

    if description is not None and description.strip():
        updates["description"] = description

    if priority is not None:
        updates["priority"] = priority

    if max_chunk_duration_min is not None:
        updates["max_chunk_duration"] = session_minutes(max_chunk_duration_min)

    if break_duration_min is not None:
        updates["break_duration"] = datetime.timedelta(minutes=break_duration_min)

    if min_chunk_duration_min is not None:
        updates["min_chunk_duration"] = session_minutes(min_chunk_duration_min)

    if deadline is not None and str(deadline).strip() != "":
        updates["deadline"] = parse_deadline(deadline)

    if depends_on is not None:
        updates["depends_on"] = parse_depends_on(depends_on)

    return updates


def parse_time(time_str: str | None) -> datetime.time | None:
    if not time_str or str(time_str).lower() == "none":
        return None
    try:
        dt = datetime.datetime.strptime(time_str, "%H:%M")
        return dt.time()
    except ValueError:
        raise ScheduleValidationError("Invalid time format. Use 'HH:MM'.")


def validate_routine_creation_data(
    name: str,
    routine_type: str,
    repeat: str,
    duration_min: int,
    time_str: str | None = None,
    deadline_time_str: str | None = None,
    weekdays: list[int] | None = None,
    priority: int | None = None,
    break_duration_min: int | None = None,
    depends_on: str | None = None,
) -> dict:
    """A new routine's fields. Both times are read; the provider keeps the one its type uses."""
    return _given(
        name=name,
        type=routine_type,
        repeat=repeat,
        duration=datetime.timedelta(minutes=duration_min),
        time=parse_time(time_str),
        deadline_time=parse_time(deadline_time_str),
        weekdays=weekdays,
        priority=priority,
        break_duration=datetime.timedelta(minutes=break_duration_min) if break_duration_min is not None else None,
        depends_on=parse_depends_on(depends_on),
    )


def validate_routine_update_data(
    name: str | None = None,
    routine_type: str | None = None,
    repeat: str | None = None,
    duration_min: int | None = None,
    time_str: str | None = None,
    deadline_time_str: str | None = None,
    weekdays: list[int] | None = None,
    priority: int | None = None,
    break_duration_min: int | None = None,
    depends_on: str | None = None,
) -> dict:
    """The fields to change, as typed; what is left out stays as it is."""
    updates = {}

    if name:
        updates["name"] = name
    if routine_type:
        updates["type"] = routine_type
    if repeat:
        updates["repeat"] = repeat
    if duration_min is not None:
        updates["duration"] = datetime.timedelta(minutes=duration_min)
    if time_str is not None:
        updates["time"] = parse_time(time_str)
    if deadline_time_str is not None:
        updates["deadline_time"] = parse_time(deadline_time_str)
    if weekdays is not None:
        updates["weekdays"] = weekdays
    if priority is not None:
        updates["priority"] = priority
    if break_duration_min is not None:
        updates["break_duration"] = datetime.timedelta(minutes=break_duration_min)
    if depends_on is not None:
        updates["depends_on"] = parse_depends_on(depends_on)

    return updates


def validate_skip_routine_data(days: int | None = None, resume_after: str | None = None) -> datetime.date:
    """
    Validates skip parameters and returns the resume_after date.
    The routine will NOT be scheduled up to and including the resume_after date.
    """
    if days is not None and resume_after is not None:
        raise ScheduleValidationError("You cannot provide both 'days' and 'resume_after'. Choose one.")

    today = datetime.date.today()

    if resume_after is not None:
        parsed_date = parse_date(resume_after)
        if parsed_date < today:
            raise ScheduleValidationError("Cannot set resume_after to a past date.")
        # We just return the exact date provided by the user.
        return parsed_date

    if days is None:
        # Default to skipping just today
        days = 1

    if days <= 0:
        raise ScheduleValidationError("Days must be greater than 0.")

    # skip 1 day (today) -> resume_after = today
    # skip X days -> resume_after = today + (X - 1) days
    return today + datetime.timedelta(days=days - 1)
