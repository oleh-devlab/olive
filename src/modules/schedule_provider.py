import collections
import dataclasses
import datetime
import json
import logging
import math
import os
import threading
import unicodedata
from collections.abc import Callable
from pathlib import Path

import settings

from core.json_file import write_json
from core.personal_channels import PersonalChannelRegistry
from core.time_utils import tz
from modules.schedule_exceptions import (
    ScheduleConflictError,
    ScheduleItemNotFoundError,
    ScheduleLimitError,
    ScheduleValidationError,
)
from modules.schedule_models import (
    REPEAT_DAILY,
    REPEAT_ONCE,
    REPEAT_WEEKLY,
    SOLVER_TASK_FIELDS,
    TIMEBLOCK_REPEATS,
    CompletedTask,
    Folder,
    Routine,
    Task,
    TimeBlock,
    block_repeat,
    clean_text,
)

logger = logging.getLogger(__name__)

# How many times each user's schedule data has been written since the bot
# started. It only has to tell a solve of the current data from a solve of
# older data, and both are gone after a restart -- so it lives in memory and
# never on disk.
_revisions: collections.Counter[int] = collections.Counter()


def data_revision(user_id: int) -> int:
    """Changes whenever anything a solve reads for this user is written."""
    return _revisions[int(user_id)]


# Called with the user's id on every such write. The engine listens here, to
# stop a solve the write has just made out of date; it imports this module, so
# it cannot be called by name.
_change_listeners: list[Callable[[int], None]] = []


def on_data_change(listener: Callable[[int], None]):
    _change_listeners.append(listener)


# Called with the user's id whenever what their schedule message shows may
# have changed: anything a solve reads, and when it is solved again on its own.
# The schedule cog listens here and redraws the message -- one place for it,
# whoever wrote: a command, the agent, the web page or the routine's skip
# button, none of which has to remember to.
_shown_listeners: list[Callable[[int], None]] = []


def on_schedule_change(listener: Callable[[int], None]) -> Callable[[], None]:
    """Listen for changes to what the user's schedule message shows; returns what stops listening."""
    _shown_listeners.append(listener)
    return lambda: _shown_listeners.remove(listener)


def _shown_changed(user_id: int):
    # A copy: a listener may stop listening as it is told.
    for listener in _shown_listeners.copy():
        try:
            listener(int(user_id))
        except Exception:
            # The write already landed: a message redrawn on the next tick
            # instead of now is no reason to fail it.
            logger.exception("Could not announce a schedule change for user %s", user_id)


def _data_changed(user_id: int):
    _revisions[int(user_id)] += 1
    for listener in _change_listeners:
        listener(int(user_id))
    _shown_changed(user_id)


def _solver_inputs(data: dict) -> list:
    """What a solve reads of the schedule file: the open tasks as the solver's own
    dataclass has them, the routines and the time blocks -- and nothing else, not
    the completed tasks, a task's description or the folders.

    A stored task's keys are its fields' names (`task_to_dict`), which is what
    lets the solver's dataclass say which of them count.
    """
    tasks = [{key: task.get(key) for key in SOLVER_TASK_FIELDS} for task in data.get("tasks", [])]
    return [tasks, data.get("routines", []), data.get("time_blocks", [])]


def get_data_dir() -> Path:
    base = Path(__file__).resolve().parent.parent.parent / "data"
    base.mkdir(parents=True, exist_ok=True)
    return base


def get_schedule_file(user_id: int) -> Path:
    return get_data_dir() / f"{user_id}_schedule.json"


def max_tasks_per_user() -> int:
    """How many unfinished tasks one user may have; completed ones do not count."""
    return getattr(settings, "schedule_max_tasks_per_user", 100)


def max_routines_per_user() -> int:
    return getattr(settings, "schedule_max_routines_per_user", 20)


def max_timeblocks_per_user() -> int:
    return getattr(settings, "schedule_max_timeblocks_per_user", 50)


def max_folders_per_user() -> int:
    return getattr(settings, "schedule_max_folders_per_user", 30)


MAX_FOLDER_NAME_LENGTH = 100
MAX_NAME_LENGTH = 100
MAX_DESCRIPTION_LENGTH = 1000
MAX_PRIORITY = 10

# How short a session may be cut where a task is split and does not say.
DEFAULT_SHORTEST_SESSION = datetime.timedelta(minutes=15)


# What an item gets for a field it is made without. Asked each time, so an
# operator's `settings.py` without the key reads as the default.
def default_priority() -> int:
    return getattr(settings, "schedule_default_priority", 1)


def default_max_chunk_min() -> int:
    return getattr(settings, "schedule_default_max_chunk_min", 45)


def default_break_min() -> int:
    return getattr(settings, "schedule_default_break_min", 15)


def get_schedule_channels_file() -> Path:
    return get_data_dir() / "schedule_channels.json"


# The key names are the ones this file has always been written with.
channels_registry = PersonalChannelRegistry(
    get_schedule_channels_file(), display_key="channel_id", management_key="tasks_channel_id"
)


def _serialize_timedelta(td: datetime.timedelta | None) -> int | None:
    if td is None:
        return None
    return int(td.total_seconds() // 60)


def _deserialize_timedelta(minutes: int | None) -> datetime.timedelta | None:
    if minutes is None:
        return None
    return datetime.timedelta(minutes=minutes)


def _serialize_datetime(dt: datetime.datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.isoformat()


def _deserialize_datetime(dt_str: str | None) -> datetime.datetime | None:
    if not dt_str:
        return None
    return datetime.datetime.fromisoformat(dt_str)


def _serialize_time(t: datetime.time | None) -> str | None:
    if t is None:
        return None
    return t.strftime("%H:%M")


def _deserialize_time(t_str: str | None) -> datetime.time | None:
    if not t_str:
        return None
    try:
        return datetime.datetime.strptime(t_str, "%H:%M").time()
    except ValueError:
        return None


def _serialize_date(d: datetime.date | None) -> str | None:
    if not d:
        return None
    return d.strftime("%d.%m.%Y")


def _deserialize_date(d_str: str | None) -> datetime.date | None:
    if not d_str:
        return None
    try:
        return datetime.datetime.strptime(d_str, "%d.%m.%Y").date()
    except ValueError:
        return None


def task_to_dict(task: Task) -> dict:
    """A task in the shape it is stored in -- and handed to the web editor in, so the two cannot drift apart."""
    return {
        "id": task.id,
        "depends_on": task.depends_on,
        "name": task.name,
        "description": task.description,
        "duration": _serialize_timedelta(task.duration),
        "deadline": _serialize_datetime(task.deadline),
        "priority": task.priority,
        "min_chunk_duration": _serialize_timedelta(task.min_chunk_duration),
        "max_chunk_duration": _serialize_timedelta(task.max_chunk_duration),
        "break_duration": _serialize_timedelta(task.break_duration),
        "folder_id": task.folder_id,
    }


def _task_fields(d: dict) -> dict:
    """A stored task's fields, read once for an open task and a completed one alike."""
    return {
        "id": d.get("id"),
        "name": d.get("name", ""),
        "depends_on": d.get("depends_on", []),
        "description": d.get("description", ""),
        "duration": _deserialize_timedelta(d.get("duration", 0)) or datetime.timedelta(minutes=0),
        "deadline": _deserialize_datetime(d.get("deadline")),
        "priority": d.get("priority", 0),
        "min_chunk_duration": _deserialize_timedelta(d.get("min_chunk_duration")),
        "max_chunk_duration": _deserialize_timedelta(d.get("max_chunk_duration")),
        "break_duration": _deserialize_timedelta(d.get("break_duration", 0)) or datetime.timedelta(minutes=0),
        # Absent from every task stored before there were folders: in none.
        "folder_id": d.get("folder_id"),
    }


def _dict_to_task(d: dict) -> Task:
    return Task(**_task_fields(d))


def _dict_to_completed_task(d: dict) -> CompletedTask:
    return CompletedTask(**_task_fields(d))


def folder_to_dict(folder: Folder) -> dict:
    """A folder in the shape it is stored in -- and handed to the web editor in."""
    return {"id": folder.id, "name": folder.name}


def _folder_fields(d: dict) -> dict:
    return {"id": d.get("id"), "name": d.get("name", "")}


def _dict_to_folder(d: dict) -> Folder:
    return Folder(**_folder_fields(d))


def timeblock_to_dict(block: TimeBlock) -> dict:
    """A time block in the shape it is stored in -- and handed to the web editor in."""
    start_val = _serialize_datetime(block.start) if isinstance(block.start, datetime.datetime) else block.start
    end_val = _serialize_datetime(block.end) if isinstance(block.end, datetime.datetime) else block.end
    repeat = block_repeat(block)
    d = {
        "id": block.id,
        "start": start_val,
        "end": end_val,
        "repeat": repeat,
        "name": getattr(block, "name", ""),
    }

    # Written only where it means something, so a file never states a weekday
    # for a block that does not recur on one.
    if repeat == REPEAT_WEEKLY:
        d["weekdays"] = list(block.weekdays)

    return d


def _timeblock_fields(d: dict) -> dict:
    """A stored time block's fields, read: what its class is built from, and judges."""
    start = d.get("start")
    if isinstance(start, str):
        start = _deserialize_datetime(start)
    end = d.get("end")
    if isinstance(end, str):
        end = _deserialize_datetime(end)

    repeat = d.get("repeat")
    if repeat is None:
        # A file written before the `repeat` grammar states a `daily` bool
        # instead. Read rather than defaulted, because defaulting would turn
        # every one-time block in an un-migrated file into a daily one --
        # src/scripts/migrate_timeblock_repeat.py rewrites those in place.
        repeat = REPEAT_DAILY if d.get("daily", True) else REPEAT_ONCE

    return {
        "id": d.get("id"),
        "start": start,
        "end": end,
        "daily": repeat == REPEAT_DAILY,
        "name": d.get("name", ""),
        "weekdays": d.get("weekdays") if repeat == REPEAT_WEEKLY else None,
    }


def _dict_to_timeblock(d: dict) -> TimeBlock:
    return TimeBlock(**_timeblock_fields(d))


def routine_to_dict(routine: Routine) -> dict:
    """A routine in the shape it is stored in -- and handed to the web editor in."""
    return {
        "id": routine.id,
        "depends_on": routine.depends_on,
        "name": routine.name,
        "type": routine.type,
        "repeat": routine.repeat,
        "duration": _serialize_timedelta(routine.duration),
        "time": (
            _serialize_time(routine.time)
            if isinstance(routine.time, datetime.time)
            else _serialize_datetime(routine.time)
        ),
        "deadline_time": (
            _serialize_time(routine.deadline_time)
            if isinstance(routine.deadline_time, datetime.time)
            else _serialize_datetime(routine.deadline_time)
        ),
        "weekdays": routine.weekdays,
        "priority": routine.priority,
        "break_duration": _serialize_timedelta(routine.break_duration),
        "resume_after": _serialize_date(routine.resume_after),
    }


def _routine_fields(d: dict) -> dict:
    """A stored routine's fields, read: what its class is built from, and judges."""
    # Handle time/datetime parsing for time and deadline_time
    r_time = d.get("time")
    if isinstance(r_time, str):
        if "T" in r_time:
            r_time = _deserialize_datetime(r_time)
        else:
            r_time = _deserialize_time(r_time)

    r_deadline = d.get("deadline_time")
    if isinstance(r_deadline, str):
        if "T" in r_deadline:
            r_deadline = _deserialize_datetime(r_deadline)
        else:
            r_deadline = _deserialize_time(r_deadline)

    return {
        "id": d.get("id"),
        "name": d.get("name", ""),
        "depends_on": d.get("depends_on", []),
        "type": d.get("type", "fixed"),
        "repeat": d.get("repeat", "daily"),
        "duration": _deserialize_timedelta(d.get("duration", 0)) or datetime.timedelta(minutes=0),
        "time": r_time,
        "deadline_time": r_deadline,
        "weekdays": d.get("weekdays"),
        "priority": d.get("priority", 0),
        "break_duration": _deserialize_timedelta(d.get("break_duration", 0)) or datetime.timedelta(minutes=0),
        "resume_after": _deserialize_date(d.get("resume_after")),
    }


def _dict_to_routine(d: dict) -> Routine:
    return Routine(**_routine_fields(d))


def _folder_key(name: str) -> str:
    """What two folder names are told apart by: how they look, not how they were typed.

    Case and width aside (NFKC, casefold), and without the characters that
    show nothing (format characters: a zero-width space, a direction mark) --
    which are kept in the name itself, since an emoji's joiner is one of them.
    """
    return "".join(c for c in unicodedata.normalize("NFKC", name).casefold() if unicodedata.category(c) != "Cf")


# The rules an item keeps, for every way it is made or changed -- `/task`, the
# agent, the web editor -- since each of them changes it through `create` or
# `update` below and nothing else. A caller reads what it was given in its own
# spelling (a slash command's `HH:MM`, the page's JSON) into the fields of the
# item; what those fields may hold is decided here, once.
#
# A rule is checked where a write sets a field anew, not on what an edit
# carries over unchanged: an item stored before a rule was -- a name longer
# than the limit, a routine's time stored as a full date -- can still be
# edited in everything else, and is not refused for what nobody touched.


def _changed(fields: dict, before: dict | None, *keys: str) -> bool:
    """Whether a write sets any of these anew -- everything, for a new item."""
    return before is None or any(fields.get(key) != before.get(key) for key in keys)


def item_name(name: object, noun: str, required: bool = True) -> str:
    """A task's, routine's or time block's name as it is stored: text, cleaned, not too long."""
    if name is None:
        name = ""
    if not isinstance(name, str):
        raise ScheduleValidationError(f"{noun} name must be text.")
    name = clean_text(name)
    if required and not name:
        raise ScheduleValidationError(f"{noun} name cannot be empty.")
    if len(name) > MAX_NAME_LENGTH:
        raise ScheduleValidationError(f"{noun} name is limited to {MAX_NAME_LENGTH} characters.")
    return name


def _description(text: object) -> str:
    if text is None:
        return ""
    if not isinstance(text, str):
        raise ScheduleValidationError("Description must be text.")
    text = clean_text(text)
    if len(text) > MAX_DESCRIPTION_LENGTH:
        raise ScheduleValidationError(f"Description is limited to {MAX_DESCRIPTION_LENGTH} characters.")
    return text


def _whole_minutes(value: datetime.timedelta, what: str):
    """A length is stored in minutes: any part of one would be cut off on the way to the disk, without a word."""
    if value % datetime.timedelta(minutes=1):
        raise ScheduleValidationError(f"{what} must be a whole number of minutes.")


def _duration(value: object, noun: str):
    if not isinstance(value, datetime.timedelta):
        raise ScheduleValidationError(f"{noun} duration is required.")
    if value <= datetime.timedelta(0):
        raise ScheduleValidationError(f"{noun} duration must be greater than 0.")
    _whole_minutes(value, f"{noun} duration")


def _priority(value: object):
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_PRIORITY:
        raise ScheduleValidationError(f"Priority must be between 0 and {MAX_PRIORITY}.")


def _break(value: object):
    if not isinstance(value, datetime.timedelta) or value < datetime.timedelta(0):
        raise ScheduleValidationError("A break cannot be shorter than 0 minutes.")
    _whole_minutes(value, "A break")


def _sessions(longest: object, shortest: object):
    """A task's longest session -- none: kept in one piece -- and the shortest one may be cut to -- none: the bot's choice."""
    for value, which in ((longest, "longest"), (shortest, "shortest")):
        if value is not None and (not isinstance(value, datetime.timedelta) or value <= datetime.timedelta(0)):
            raise ScheduleValidationError(f"The {which} session must be longer than 0 minutes.")
        if value is not None:
            _whole_minutes(value, f"The {which} session")
    if longest is not None and shortest is not None and shortest > longest:
        raise ScheduleValidationError("The shortest session cannot be longer than the longest.")


def validate_weekdays(weekdays: object, what: str) -> list[int]:
    """The days a weekly item recurs on. Weekly means at least one, Monday is 0."""
    if not weekdays or not isinstance(weekdays, list):
        raise ScheduleValidationError(f"Weekly {what} require a list of weekdays (0-6).")
    for weekday in weekdays:
        if isinstance(weekday, bool) or not isinstance(weekday, int) or not 0 <= weekday <= 6:
            raise ScheduleValidationError("Weekdays must be integers from 0 (Monday) to 6 (Sunday).")
    return weekdays


def _moment(value: object, what: str) -> datetime.datetime:
    """A date and time in the bot's own timezone; one without an offset is taken to be in it."""
    if not isinstance(value, datetime.datetime):
        raise ScheduleValidationError(f"{what} must be a date and time.")
    return value.astimezone(tz) if value.tzinfo is not None else value.replace(tzinfo=tz)


def resolve_block_bounds(
    start_dt: datetime.datetime, end_dt: datetime.datetime
) -> tuple[datetime.datetime, datetime.datetime]:
    """A block's pair of bounds, with an end before its start moved onto the next day.

    Only when the two are on the same date, which is what a pair of bare
    times is -- and a repeating block's pair, whose date is only an anchor.
    Once they are on different days the end was aimed at a day that has
    already passed, and that is a mistake rather than a night shift.
    """
    if end_dt <= start_dt:
        if start_dt.date() == end_dt.date():
            end_dt += datetime.timedelta(days=1)
        else:
            raise ScheduleValidationError("End time must be after start time.")

    return start_dt, end_dt


def _dependencies(data: dict, list_key: str, ids: object, own_id: int | None) -> list[int]:
    """
    What an item waits for: items of its own kind that are there, not itself
    nor waiting for it, each named once. A loop of items waiting for each other
    has none that can go first, so the solver leaves every one of them out,
    and the user is told only that they did not fit.
    """
    if ids is None:
        return []
    if not isinstance(ids, list) or any(isinstance(i, bool) or not isinstance(i, int) for i in ids):
        raise ScheduleValidationError("Dependencies must be a list of ids.")
    ids = list(dict.fromkeys(ids))
    if own_id is not None and own_id in ids:
        raise ScheduleValidationError(f"An item cannot depend on itself (ID {own_id}).")
    known = {item.get("id") for item in data.get(list_key, [])}
    if missing := [str(i) for i in ids if i not in known]:
        raise ScheduleValidationError(f"The following dependency IDs do not exist: {', '.join(missing)}")
    if own_id is not None:
        waits_for = {item.get("id"): item.get("depends_on") or [] for item in data.get(list_key, [])}
        for first in ids:
            seen, pending = set(), [first]
            while pending:
                if (current := pending.pop()) == own_id:
                    raise ScheduleValidationError(
                        f"ID {first} already waits for ID {own_id}: depending on it would make a loop."
                    )
                if current not in seen:
                    seen.add(current)
                    pending.extend(waits_for.get(current, []))
    return ids


def _check_folder(data: dict, folder_id: object):
    """A task is in no folder or in one that exists -- whoever puts it there."""
    if folder_id is None:
        return
    # `True == 1 == 1.0`: either would pass for folder 1, and be stored as it came.
    if type(folder_id) is not int or not any(f.get("id") == folder_id for f in data.get("folders", [])):
        raise ScheduleValidationError(f"Folder {folder_id} does not exist.")


def _folder_name(data: dict, name: object, folder_id: int | None) -> str:
    """
    A folder's name as it is stored, refused if it breaks a rule. It is cleaned
    before it is compared: " work " beside "Work" would be two folders no one
    could tell apart where a task picks one.
    """
    if not isinstance(name, str):
        raise ScheduleValidationError("Folder name must be text.")
    name = clean_text(name)
    key = _folder_key(name)
    if not key:  # nothing, or nothing that shows
        raise ScheduleValidationError("Folder name cannot be empty.")
    if len(name) > MAX_FOLDER_NAME_LENGTH:
        raise ScheduleValidationError(f"Folder name is limited to {MAX_FOLDER_NAME_LENGTH} characters.")
    for other in data.get("folders", []):
        if other.get("id") != folder_id and _folder_key(other.get("name") or "") == key:
            raise ScheduleValidationError(f"There is already a folder named “{name}”.")
    return name


def _settle_task(data: dict, fields: dict, before: dict | None) -> dict:
    f = dict(fields)
    if _changed(f, before, "name"):
        f["name"] = item_name(f["name"], "Task")
    if _changed(f, before, "description"):
        f["description"] = _description(f["description"])
    if _changed(f, before, "duration"):
        _duration(f["duration"], "Task")
    if _changed(f, before, "priority"):
        _priority(f["priority"])
    if _changed(f, before, "break_duration"):
        _break(f["break_duration"])
    if _changed(f, before, "min_chunk_duration", "max_chunk_duration"):
        _sessions(f["max_chunk_duration"], f["min_chunk_duration"])
    if _changed(f, before, "deadline") and f["deadline"] is not None:
        f["deadline"] = _moment(f["deadline"], "A deadline")
    if _changed(f, before, "depends_on"):
        f["depends_on"] = _dependencies(data, "tasks", f["depends_on"], f["id"])
    if _changed(f, before, "folder_id"):
        _check_folder(data, f["folder_id"])
    return f


ROUTINE_TYPES = ("fixed", "flexible")
ROUTINE_REPEATS = ("daily", "weekly")


def _settle_routine(data: dict, fields: dict, before: dict | None) -> dict:
    f = dict(fields)
    if _changed(f, before, "name"):
        f["name"] = item_name(f["name"], "Routine")
    if _changed(f, before, "duration"):
        _duration(f["duration"], "Routine")
    if _changed(f, before, "priority"):
        _priority(f["priority"])
    if _changed(f, before, "break_duration"):
        _break(f["break_duration"])
    if _changed(f, before, "type", "time", "deadline_time"):
        # A fixed routine starts at a time and a flexible one is done by one;
        # the other time means nothing for it, and is not kept.
        if f["type"] not in ROUTINE_TYPES:
            raise ScheduleValidationError("Routine type must be 'fixed' or 'flexible'.")
        kept, dropped, missing = (
            ("time", "deadline_time", "Fixed routines require a specific time.")
            if f["type"] == "fixed"
            else ("deadline_time", "time", "Flexible routines require a deadline time.")
        )
        # A time of day -- or one stored as a full date before, carried over as it is.
        value = f[kept]
        if not isinstance(value, datetime.time) and (value is None or before is None or value != before[kept]):
            raise ScheduleValidationError(missing)
        f[dropped] = None
    if _changed(f, before, "repeat", "weekdays"):
        if f["repeat"] not in ROUTINE_REPEATS:
            raise ScheduleValidationError("Repeat must be 'daily' or 'weekly'.")
        # Days named alone make a routine weekly, as they do a block; named
        # beside another repeat, they would be dropped without a word.
        if f["weekdays"] and f["repeat"] != "weekly" and _changed(f, before, "weekdays"):
            if before is not None and not _changed(f, before, "repeat"):
                f["repeat"] = "weekly"
            else:
                raise ScheduleValidationError(f"Weekdays only apply to weekly routines, not '{f['repeat']}' ones.")
        f["weekdays"] = validate_weekdays(f["weekdays"], "routines") if f["repeat"] == "weekly" else None
    if _changed(f, before, "depends_on"):
        f["depends_on"] = _dependencies(data, "routines", f["depends_on"], f["id"])
    resume_after = f["resume_after"]
    if (
        _changed(f, before, "resume_after")
        and resume_after is not None
        and (not isinstance(resume_after, datetime.date) or isinstance(resume_after, datetime.datetime))
    ):
        raise ScheduleValidationError("A routine is skipped through a date.")
    return f


def _settle_block(data: dict, fields: dict, before: dict | None) -> dict:
    f = dict(fields)
    if _changed(f, before, "name"):
        f["name"] = item_name(f["name"], "Time block", required=False)
    if _changed(f, before, "start", "end", "daily", "weekdays"):
        if f["start"] is None or f["end"] is None:
            raise ScheduleValidationError("A time block needs a start and an end.")
        f["start"], f["end"] = resolve_block_bounds(_moment(f["start"], "A start"), _moment(f["end"], "An end"))
        # Days named make a block weekly, which is then not daily as well.
        if f["weekdays"]:
            f["weekdays"] = validate_weekdays(f["weekdays"], "time blocks")
            f["daily"] = False
        else:
            f["weekdays"] = None
            f["daily"] = bool(f["daily"])
    return f


def _settle_folder(data: dict, fields: dict, before: dict | None) -> dict:
    return {**fields, "name": _folder_name(data, fields["name"], fields["id"])}


@dataclasses.dataclass(frozen=True)
class _Kind:
    """One kind of item the schedule file holds, and how it is kept there."""

    noun: str
    # As the limit's message names them.
    plural: str
    list_key: str
    # Where the file marks the highest id it has given out of this kind.
    mark_key: str
    cls: Callable[..., object]
    to_dict: Callable[[object], dict]
    from_dict: Callable[[dict], object]
    # The fields of a new or changed item, checked and settled -- or refused.
    settle: Callable[[dict, dict, dict | None], dict]
    limit: Callable[[], int]
    # Stored fields that only mean something together (see `conflicts`).
    linked: tuple[tuple[str, ...], ...] = ()
    # The stored key a field is kept under, where it is not its own name.
    stored_as: dict[str, str] = dataclasses.field(default_factory=dict)


def _fields_of(item: object) -> dict:
    return {f.name: getattr(item, f.name) for f in dataclasses.fields(item) if f.init}


def _last_id(data: dict, kind: _Kind) -> int:
    """The highest id the file has given out of a kind: its mark, or an item's own id if one is above it."""
    items = data.get(kind.list_key, [])
    if kind.list_key == "tasks":
        items = items + data.get("completed_tasks", [])
    return max([data.get(kind.mark_key) or 0, *((item.get("id") or 0) for item in items)])


def conflicts(base: dict, mine: set[str], stored: dict, linked: tuple[tuple[str, ...], ...] = ()) -> list[str]:
    """
    Where an edit changes what was changed since it was read: the one editing
    changed it over something they never saw. `base` is the item as it was
    read and `stored` the item as it is now, both in the shape an item is
    stored in; `mine` are the stored keys the edit sets to something else
    than they now hold.

    A field on its own, or a group of `linked` fields that only mean something
    together -- a block's bounds and how it repeats: an end moved while the
    start was moved elsewhere is no block either side meant, though each field
    was changed on one side only. A group clashes when the edit changes any of
    it to something else than it now holds and any of it was changed since,
    and then all the fields of it either side changed are named.

    Compared as they are spelt. Two spellings of one value -- a deadline with
    its seconds and without -- count as a conflict only where both sides
    changed that field to that same value, and saving again settles it.
    """
    grouped = {key for group in linked for key in group}
    groups = [*linked, *((key,) for key in mine - grouped)]
    clash = set()
    for group in groups:
        ours = mine.intersection(group)
        theirs = {key for key in group if base.get(key) != stored.get(key)}
        if ours and theirs:
            clash |= ours | theirs
    return sorted(clash)


def solver_task(task: Task) -> Task:
    """
    A task as the solver is to place it. Where it leaves its shortest session
    to the bot (none) and is longer than one session, the solver is given one:
    without it, the solver places the task in one piece, however long.

    Worked out here, as it is solved, rather than stored: what is stored is
    what the user said, so a task made short and lengthened later -- from
    anywhere -- is split as one made long, and one edited is never given a
    shortest session it did not have.
    """
    longest = task.max_chunk_duration
    if task.min_chunk_duration is None and longest is not None and task.duration > longest:
        return dataclasses.replace(task, min_chunk_duration=min(DEFAULT_SHORTEST_SESSION, longest))
    return task


# Reading an item in the shape it is stored in -- which is the shape the web
# editor sends -- into its fields. Strict about types, where the file's own
# readers above are lenient: what is read here comes from outside.


def _whole(value: object, key: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise ScheduleValidationError(f"'{key}' must be a whole number.")
    return value


def _text(value: object, key: str) -> str | None:
    if value is not None and not isinstance(value, str):
        raise ScheduleValidationError(f"'{key}' must be text.")
    return value


def _minutes(value: object, key: str) -> datetime.timedelta | None:
    minutes = _whole(value, key)
    return None if minutes is None else datetime.timedelta(minutes=minutes)


def _session(value: object, key: str) -> datetime.timedelta | None:
    """A session's length: none, or 0, is none -- the whole task, or the bot's choice."""
    minutes = _whole(value, key)
    return datetime.timedelta(minutes=minutes) if minutes else None


def _ids(value: object, key: str) -> list[int]:
    if value is None:
        return []
    if not isinstance(value, list) or any(isinstance(v, bool) or not isinstance(v, int) for v in value):
        raise ScheduleValidationError(f"'{key}' must be a list of whole numbers.")
    return value


def _date_time(value: object, key: str) -> datetime.datetime | None:
    if not (text := _text(value, key)):
        return None
    try:
        moment = datetime.datetime.fromisoformat(text)
    except ValueError:
        raise ScheduleValidationError(f"'{key}' is not a date and time.") from None
    return _moment(moment, f"'{key}'")


def _clock(value: object, key: str) -> datetime.time | None:
    if not (text := _text(value, key)):
        return None
    try:
        return datetime.datetime.strptime(text, "%H:%M").time()
    except ValueError:
        raise ScheduleValidationError(f"'{key}' is not a time of day (HH:MM).") from None


def _day(value: object, key: str) -> datetime.date | None:
    if not (text := _text(value, key)):
        return None
    try:
        return datetime.datetime.strptime(text, "%d.%m.%Y").date()
    except ValueError:
        raise ScheduleValidationError(f"'{key}' is not a date (DD.MM.YYYY).") from None


def _as_is(value: object, key: str) -> object:
    """Read as it came: what it may be is the rules' to say."""
    return value


_READERS: dict[str, dict[str, Callable[[object, str], object]]] = {
    "task": {
        "name": _as_is,
        "description": _as_is,
        "duration": _minutes,
        "deadline": _date_time,
        # Left empty, the default -- as it is when left out of a new task.
        "priority": lambda value, key: default_priority() if value is None else _whole(value, key),
        "min_chunk_duration": _session,
        "max_chunk_duration": _session,
        "break_duration": lambda value, key: _minutes(value, key) or datetime.timedelta(0),
        "depends_on": _ids,
        "folder_id": _whole,
    },
    "routine": {
        "name": _as_is,
        "type": _text,
        "repeat": _text,
        "duration": _minutes,
        "time": _clock,
        "deadline_time": _clock,
        "weekdays": lambda value, key: _ids(value, key) or None,
        "priority": lambda value, key: default_priority() if value is None else _whole(value, key),
        "break_duration": lambda value, key: _minutes(value, key) or datetime.timedelta(0),
        "depends_on": _ids,
        "resume_after": _day,
    },
    "time_block": {
        "name": _as_is,
        "start": _date_time,
        "end": _date_time,
        # How it repeats is read beside its weekdays, by `block_recurrence`.
        "repeat": _as_is,
        "weekdays": _as_is,
    },
    "folder": {"name": _as_is},
}

# What a new item holds where it is made without saying.
_NEW: dict[str, Callable[[], dict]] = {
    "task": lambda: {
        "name": "",
        "duration": None,
        "description": "",
        "depends_on": [],
        "deadline": None,
        "priority": default_priority(),
        "min_chunk_duration": None,
        "max_chunk_duration": datetime.timedelta(minutes=default_max_chunk_min()),
        "break_duration": datetime.timedelta(minutes=default_break_min()),
        "folder_id": None,
    },
    "routine": lambda: {
        "name": "",
        "type": None,
        "repeat": None,
        "duration": None,
        "depends_on": [],
        "time": None,
        "deadline_time": None,
        "weekdays": None,
        "priority": default_priority(),
        "break_duration": datetime.timedelta(minutes=default_break_min()),
        "resume_after": None,
    },
    "time_block": lambda: {"start": None, "end": None, "daily": False, "name": "", "weekdays": None},
    "folder": lambda: {"name": None},
}


def block_recurrence(repeat: str | None, weekdays: list[int] | None, before: object | None = None) -> dict:
    """
    How a block repeats, said in one word and the days of a weekly one, as the
    solver's pair of fields (`daily`, `weekdays`). What is not said is what
    `before`, the block as it is now, holds: days named alone make a block
    weekly, and a weekly one keeps its days when only the word is said again.
    Nothing said, nothing changes.
    """
    if repeat is None and weekdays is None:
        return {}
    if repeat is None:
        repeat = REPEAT_WEEKLY if weekdays is not None else (block_repeat(before) if before else REPEAT_ONCE)
    if repeat not in TIMEBLOCK_REPEATS:
        raise ScheduleValidationError(f"Repeat must be one of {', '.join(TIMEBLOCK_REPEATS)}.")
    if repeat == REPEAT_WEEKLY:
        days = weekdays if weekdays is not None else getattr(before, "weekdays", None)
        return {"daily": False, "weekdays": validate_weekdays(days, "time blocks")}
    if weekdays:
        raise ScheduleValidationError(f"Weekdays only apply to weekly time blocks, not '{repeat}' ones.")
    return {"daily": repeat == REPEAT_DAILY, "weekdays": None}


def read_fields(kind: str, row: object, before: object | None = None) -> dict:
    """
    The fields an item's stored shape sets, for `create` or `update`: a whole
    row for a new item, or the fields an edit changes over `before`, the item
    as it is now. A field the item does not have is refused.
    """
    if not isinstance(row, dict):
        raise ScheduleValidationError("Expected a JSON object.")
    readers = _READERS[kind]
    if unknown := sorted(row.keys() - readers.keys()):
        raise ScheduleValidationError(f"{KINDS[kind].noun} has no field {', '.join(map(repr, unknown))}.")
    if kind != "time_block":
        return {key: readers[key](value, key) for key, value in row.items()}
    fields = {key: readers[key](value, key) for key, value in row.items() if key not in ("repeat", "weekdays")}
    weekdays = row.get("weekdays")
    return fields | block_recurrence(
        _text(row.get("repeat"), "repeat"), None if weekdays is None else _ids(weekdays, "weekdays"), before
    )


KINDS: dict[str, _Kind] = {
    "task": _Kind(
        "Task", "tasks", "tasks", "last_task_id", Task, task_to_dict, _dict_to_task, _settle_task, max_tasks_per_user
    ),
    "routine": _Kind(
        "Routine",
        "routines",
        "routines",
        "last_routine_id",
        Routine,
        routine_to_dict,
        _dict_to_routine,
        _settle_routine,
        max_routines_per_user,
        linked=(("type", "time", "deadline_time"), ("repeat", "weekdays")),
    ),
    "time_block": _Kind(
        "Time block",
        "timeblocks",
        "time_blocks",
        "last_time_block_id",
        TimeBlock,
        timeblock_to_dict,
        _dict_to_timeblock,
        _settle_block,
        max_timeblocks_per_user,
        linked=(("start", "end", "repeat", "weekdays"),),
        stored_as={"daily": "repeat"},
    ),
    "folder": _Kind(
        "Folder",
        "folders",
        "folders",
        "last_folder_id",
        Folder,
        folder_to_dict,
        _dict_to_folder,
        _settle_folder,
        max_folders_per_user,
    ),
}


def _empty_schedule() -> dict:
    return {"tasks": [], "time_blocks": [], "routines": [], "completed_tasks": []}


# Held while a schedule file is put in place and while one is set aside, so
# that a reader off the event loop -- the solver's -- setting aside the file it
# read cannot take a file written meanwhile with it.
_file_lock = threading.Lock()


def _set_aside(filepath: Path, read: os.stat_result, reason: object) -> bool:
    """
    Moves an unreadable schedule file out of the way, keeping it, and says
    whether it did: not when the file there is no longer the one that was
    read -- written since, or set aside already by another reader -- which is
    then for the caller to read again.
    """
    aside = filepath.with_name(f"{filepath.name}.unreadable-{datetime.datetime.now():%Y%m%d-%H%M%S-%f}")
    with _file_lock:
        try:
            now = filepath.stat()
        except FileNotFoundError:
            return False
        if (now.st_ino, now.st_mtime_ns, now.st_size) != (read.st_ino, read.st_mtime_ns, read.st_size):
            return False
        filepath.rename(aside)
    logger.error(
        "Schedule file %s could not be read (%s); kept as %s, the user starts over empty", filepath, reason, aside
    )
    return True


# What each list of a schedule file holds, read by the provider's own code
# alone: the fields an item's class is built from, before the class judges
# them. The shape check below parses with these and not the classes, which are
# the vendored scheduler's and judge as it sees fit -- a check it adds in a
# later version is for its readers to raise, loudly, with the file left where
# it is; not for this one to set every file failing it aside as no schedule.
_STORED_FIELDS: dict[str, Callable[[dict], dict]] = {
    "tasks": _task_fields,
    "completed_tasks": _task_fields,
    "routines": _routine_fields,
    "time_blocks": _timeblock_fields,
    "folders": _folder_fields,
}


def _misshapen(data: dict) -> str | None:
    """
    What makes a schedule file's data no schedule, or None when nothing does:
    an item list that is not a list, an entry that is no object or whose
    fields cannot be read, an id or a mark that is not a whole number. Checked
    once, as the file is read, rather than met by whichever reader comes to it
    first -- each in a way of its own, every read of the user's schedule
    failing, and nothing saying where. An item may have no id: the bot once
    stored routines and time blocks without, and `_load_data` gives them one.
    """
    marks = [kind.mark_key for kind in KINDS.values()]
    for mark_key in marks:
        if mark_key in data and data[mark_key] is not None and type(data[mark_key]) is not int:
            return f"'{mark_key}' is {data[mark_key]!r}, not a whole number"
    for list_key, read in _STORED_FIELDS.items():
        items = data.get(list_key, [])
        if not isinstance(items, list):
            return f"'{list_key}' is a JSON {type(items).__name__}, not a list"
        for index, item in enumerate(items):
            where = f"'{list_key}' entry {index}"
            if not isinstance(item, dict):
                return f"{where} is a JSON {type(item).__name__}, not an item"
            item_id = item.get("id")
            if item_id is not None and type(item_id) is not int:
                return f"{where} has the id {item_id!r}, not a whole number"
            try:
                read(item)
            except Exception as e:
                return f"{where} cannot be read: {type(e).__name__}: {e}"
    return None


def _max_planning_days() -> int:
    return getattr(settings, "schedule_max_planning_days", 60)


def _max_timeout() -> float:
    return float(getattr(settings, "schedule_max_compute_timeout", 15.0))


def _allowed_steps() -> list[int]:
    return list(getattr(settings, "schedule_allowed_step_minutes", [1, 5, 15]))


def _solver_defaults() -> dict:
    """The solver's settings a user has not set: these, read when asked, as an operator's settings.py has them."""
    return {
        "planning_days": 14,
        "priority_threshold": 5,
        "packer_timeout": float(getattr(settings, "schedule_default_packer_timeout", 3.0)),
        "gravity_timeout": float(getattr(settings, "schedule_default_gravity_timeout", 0.5)),
        "step_minutes": 1,
    }


def solver_setting_limits() -> dict:
    """What each of the solver's settings may be -- the rules `_solver_setting` keeps, said for a page to offer."""
    return {
        "planning_days": {"min": 1, "max": _max_planning_days()},
        "priority_threshold": {"min": 0, "max": 10},
        "packer_timeout": {"above": 0, "max": _max_timeout()},
        "gravity_timeout": {"above": 0, "max": _max_timeout()},
        "step_minutes": {"choices": _allowed_steps()},
    }


def _solver_setting(name: str, value: object) -> int | float:
    """One of the solver's settings as it is stored, or refused: a whole number, or seconds, within its limits."""
    limits = solver_setting_limits()
    if name not in limits:
        raise ScheduleValidationError(f"There is no solver setting {name!r}.")
    # `True == 1`: it would pass for a number, and be stored as it came.
    # An int is never infinite -- and one too big for a float would overflow being asked.
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or (isinstance(value, float) and not math.isfinite(value))
    ):
        raise ScheduleValidationError(f"'{name}' must be a number.")
    limit = limits[name]
    if name in ("packer_timeout", "gravity_timeout"):
        if not limit["above"] < value <= limit["max"]:
            raise ScheduleValidationError(f"'{name}' must be more than 0 and at most {limit['max']:g} seconds.")
        return float(value)
    if value != int(value):
        raise ScheduleValidationError(f"'{name}' must be a whole number.")
    value = int(value)
    if name == "step_minutes":
        if value not in limit["choices"]:
            raise ScheduleValidationError(
                f"The time step must be one of {', '.join(map(str, limit['choices']))} minutes."
            )
        return value
    if not limit["min"] <= value <= limit["max"]:
        what = "The number of days planned" if name == "planning_days" else "The priority threshold"
        raise ScheduleValidationError(f"{what} must be between {limit['min']} and {limit['max']}.")
    return value


# The shortest an operator may make the shortest timer: it is also how often the
# loop wakes to look for timers that came round, reading every user's settings
# each time, and at 0 it would never sleep.
MIN_RECALCULATE_FLOOR_SECONDS = 60


def _min_recalculate_seconds() -> int:
    """The shortest timer a user may set: every solve waits on the one solver lock, everyone's alike."""
    return max(int(getattr(settings, "schedule_min_recalculate_seconds", 300)), MIN_RECALCULATE_FLOOR_SECONDS)


def _max_recalculate_seconds() -> int:
    return max(int(getattr(settings, "schedule_max_recalculate_seconds", 86400)), _min_recalculate_seconds())


def _recalculation_defaults() -> dict:
    """When a user's schedule is solved again on its own, for one who has not said: as an operator's settings.py has it.

    The timer's length is `schedule_loop_update_seconds`, which was everyone's
    timer before each user could set their own.
    """
    return {
        "recalculate_on_change": bool(getattr(settings, "schedule_default_recalculate_on_change", False)),
        "recalculate_on_timer": bool(getattr(settings, "schedule_default_recalculate_on_timer", True)),
        "recalculate_every_seconds": int(getattr(settings, "schedule_loop_update_seconds", 600)),
    }


def recalculation_setup_problems() -> list[str]:
    """What in an operator's settings.py is not used as written, said for the log once as the bot starts."""
    problems = []
    configured_min = int(getattr(settings, "schedule_min_recalculate_seconds", 300))
    if configured_min < MIN_RECALCULATE_FLOOR_SECONDS:
        problems.append(
            f"schedule_min_recalculate_seconds is {configured_min}, below {MIN_RECALCULATE_FLOOR_SECONDS}: "
            f"{MIN_RECALCULATE_FLOOR_SECONDS} is used."
        )
    limit = recalculation_limits()["recalculate_every_seconds"]
    default = _recalculation_defaults()["recalculate_every_seconds"]
    if not limit["min"] <= default <= limit["max"]:
        used = min(max(default, limit["min"]), limit["max"])
        problems.append(
            f"schedule_loop_update_seconds is {default}, outside {limit['min']}..{limit['max']} "
            f"(schedule_min_recalculate_seconds..schedule_max_recalculate_seconds): users who have not set "
            f"their own timer get {used}."
        )
    return problems


def recalculation_limits() -> dict:
    """What the timer may be set to -- the rule `_recalculation_setting` keeps, said for a page to offer."""
    return {"recalculate_every_seconds": {"min": _min_recalculate_seconds(), "max": _max_recalculate_seconds()}}


def timer_is_exact(seconds: float) -> bool:
    """Whether a timer comes round when it says.

    The loop looks at the timers once every shortest timer, so one that is a
    whole number of those comes round on time, and any other at the look
    nearest to it: 450 s with looks every 300 s comes round after 300 s or
    600 s. The header says "about" then rather than promise what it does not.
    """
    return seconds % _min_recalculate_seconds() == 0


def _recalculation_setting(name: str, value: object) -> bool | int:
    """One of the settings of when a schedule is solved again on its own, as it is stored, or refused."""
    if name in ("recalculate_on_change", "recalculate_on_timer"):
        if not isinstance(value, bool):
            raise ScheduleValidationError(f"'{name}' must be true or false.")
        return value
    if name != "recalculate_every_seconds":
        raise ScheduleValidationError(f"There is no recalculation setting {name!r}.")
    # `True == 1`, and a float may be infinite or no whole number.
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or (isinstance(value, float) and (not math.isfinite(value) or value != int(value)))
    ):
        raise ScheduleValidationError(f"'{name}' must be a whole number of seconds.")
    limit = recalculation_limits()[name]
    if not limit["min"] <= value <= limit["max"]:
        raise ScheduleValidationError(
            f"The schedule may be recalculated every {limit['min']} to {limit['max']} seconds."
        )
    return int(value)


# How the web page shows things, where the user wants it the same in every
# browser of theirs: nothing the bot or a solve reads.
_PAGE_DEFAULTS = {
    # Whether what is pointed at in a table is picked out in the calendar, and the other way round.
    "highlight_pointed": True,
}


def _page_setting(name: str, value: object) -> bool:
    """One of the page's own settings, as it is stored, or refused."""
    if name not in _PAGE_DEFAULTS:
        raise ScheduleValidationError(f"There is no page setting {name!r}.")
    if not isinstance(value, bool):
        raise ScheduleValidationError(f"'{name}' must be true or false.")
    return value


class ScheduleProvider:

    def _load_data(self, user_id: int) -> dict:
        """The user's schedule file, or an empty schedule when they have none.

        A file that is there but is not a schedule -- cut short, edited by
        hand -- is moved aside under a name of its own before the empty
        schedule is handed out: every write here rewrites the whole file, so
        leaving it in place would have the next write put the emptiness over
        it, and the operator could not get the user's schedule back. A file
        that cannot be read at all (an I/O error, no permission) raises: what
        the next write would do to it is the same, and the disk is no place to
        guess. So is one whose lists hold what is no item (`_misshapen`): a
        hand edit, say, or a file put back from elsewhere -- the log says what
        was wrong and where, for the operator to mend it and put it back.
        """
        filepath = get_schedule_file(user_id)
        # Round again only when the file was replaced while it was being judged.
        while True:
            try:
                with open(filepath, "r", encoding="utf-8") as f:
                    read = os.fstat(f.fileno())
                    data = json.load(f)
            except FileNotFoundError:
                return _empty_schedule()
            except ValueError as e:  # not JSON, or not UTF-8
                wrong = e
            else:
                wrong = (
                    f"a JSON {type(data).__name__}, not an object" if not isinstance(data, dict) else _misshapen(data)
                )
            if not wrong:
                break
            if _set_aside(filepath, read, wrong):
                return _empty_schedule()
        # An item stored before it had an id -- time blocks and, for a while,
        # routines were -- is given one as it is read, the same one every read
        # until a write keeps it: readers never write, and some read off the
        # event loop, as the solver does. Without one it could be neither
        # edited nor removed.
        for kind in KINDS.values():
            for stored in data.get(kind.list_key, []):
                if not stored.get("id"):
                    stored["id"] = self._next_id(data, kind)
        return data

    def _save_data(self, user_id: int, data: dict):
        """Writes the user's schedule file, and moves the data revision on when the write changed what a solve reads.

        Told apart by comparing with what was on disk, not by whoever writes:
        a folder, a description or a completed task changes nothing the solver
        places, so the last solve stays good -- and a solve under way is not
        stopped for it.
        """
        on_disk = self._load_data(user_id)
        # Every write keeps the marks of the ids given out, whatever it changes:
        # one removing the newest item of a file written before there were
        # marks -- or putting back an older file, as an undo does -- would
        # otherwise hand that item's id to the next one made.
        marks = {kind.mark_key: max(_last_id(on_disk, kind), _last_id(data, kind)) for kind in KINDS.values()}
        data = {**data, **{key: mark for key, mark in marks.items() if mark}}
        with _file_lock:
            write_json(get_schedule_file(user_id), data, indent=4, ensure_ascii=False)
        if _solver_inputs(data) != _solver_inputs(on_disk):
            _data_changed(user_id)

    channels = channels_registry

    def load_channels(self) -> dict:
        return channels_registry.load()

    def save_channels(self, data: dict):
        channels_registry.save(data)

    def get_schedule_channel_id(self, user_id: int) -> int | None:
        """The channel holding the user's schedule message -- where an update has to be aimed."""
        entry = self.channels.get(user_id)
        return self.channels.display_channel_id(entry) if entry else None

    def get_settings(self, user_id: int) -> dict:
        """What is stored for the user beside their channel ids, the solver's settings among it."""
        return channels_registry.get(user_id) or {}

    def solve_inputs(self, user_id: int) -> list:
        """All a solve reads of the user's own: what it read is what it would read again while this is equal.

        Their data, as `_solver_inputs` has it, and their solver settings. The
        clock is the one thing it reads besides, which is the timer's to mind.
        """
        return [_solver_inputs(self._load_data(user_id)), self.solver_settings(user_id)]

    def solver_settings(self, user_id: int) -> dict:
        """Every one of the solver's settings, as the user set it or at its default."""
        stored = self.get_settings(user_id)
        return {name: stored.get(name, default) for name, default in _solver_defaults().items()}

    def get_planning_days(self, user_id: int) -> int:
        return self.solver_settings(user_id)["planning_days"]

    def get_priority_threshold(self, user_id: int) -> int:
        return self.solver_settings(user_id)["priority_threshold"]

    def get_timeouts(self, user_id: int) -> dict[str, float]:
        chosen = self.solver_settings(user_id)
        return {"packer": chosen["packer_timeout"], "gravity": chosen["gravity_timeout"]}

    def get_step_minutes(self, user_id: int) -> int:
        return self.solver_settings(user_id)["step_minutes"]

    def update_schedule_settings(self, user_id: int, changes: dict) -> bool:
        """
        Sets some of the user's solver settings, each kept to what it may be
        (`solver_setting_limits`) whoever sets it -- `/schedule_channel
        settings` and the web page alike -- and refused whole if any one is
        not. False when the user has no schedule channel to keep them by.

        A setting set to what it already is changes nothing: no write, and the
        last solve stays good. The settings live beside the channel ids, not
        in the schedule file, so a change moves the data revision here.
        """
        if not changes:
            raise ScheduleValidationError("Nothing to change.")
        settled = {name: _solver_setting(name, value) for name, value in changes.items()}
        return self._keep_settings(user_id, settled, lambda: _data_changed(user_id))

    def _keep_settings(self, user_id: int, settled: dict, changed: Callable[[], None] | None = None) -> bool:
        """
        Stores settings already kept to their rules beside the user's channel
        ids, and calls `changed` if that wrote anything: one set to what it is
        writes nothing. False when there is no channel to keep them by.
        """
        data = self.load_channels()
        entry = data.get(str(user_id))
        if entry is None:
            return False
        # Against what is stored, not what is in force: one set to its default
        # is the user's from then on, and stays when the operator moves the
        # default; and a value stored in another type (`True == 1`) is stored
        # again in its own.
        if all(
            name in entry and type(entry[name]) is type(value) and entry[name] == value
            for name, value in settled.items()
        ):
            return True
        entry.update(settled)
        self.save_channels(data)
        if changed:
            changed()
        return True

    def recalculation_settings(self, user_id: int, stored: dict | None = None) -> dict:
        """When the user's schedule is solved again on its own, each as they set it or at its default.

        A timer stored before the operator moved its limits is read within
        them: the limits are there for everyone's wait on the solver.
        `stored` is the user's registry entry when it was read already --
        the loop reads it for every user at once.
        """
        stored = self.get_settings(user_id) if stored is None else stored
        chosen = {}
        # One stored as anything but its own type -- a hand edit -- reads as
        # not set: the solver's timer must not hang on a word in a file.
        for name, default in _recalculation_defaults().items():
            value = stored.get(name)
            valid = isinstance(value, bool) if isinstance(default, bool) else type(value) is int
            chosen[name] = value if valid else default
        limit = recalculation_limits()["recalculate_every_seconds"]
        chosen["recalculate_every_seconds"] = min(max(chosen["recalculate_every_seconds"], limit["min"]), limit["max"])
        return chosen

    def update_recalculation_settings(self, user_id: int, changes: dict) -> bool:
        """
        Sets some of when the user's schedule is solved again on its own, each
        kept to what it may be whoever sets it, and refused whole if any one
        is not. False when the user has no schedule channel to keep them by.

        Unlike the solver's settings, none of these is anything a solve reads,
        so the data revision stays where it is: the last solve is as good as it
        was. What changes is whether the next change, or the timer, solves.
        """
        if not changes:
            raise ScheduleValidationError("Nothing to change.")
        settled = {name: _recalculation_setting(name, value) for name, value in changes.items()}
        # The message says how it is recalculated, and one turned on may solve it now.
        return self._keep_settings(user_id, settled, lambda: _shown_changed(user_id))

    def page_settings(self, user_id: int) -> dict:
        """How the web page shows things, each as the user set it or at its default.

        One stored as anything but true or false -- a hand edit -- reads as not set.
        """
        stored = self.get_settings(user_id)
        return {
            name: stored[name] if isinstance(stored.get(name), bool) else default
            for name, default in _PAGE_DEFAULTS.items()
        }

    def update_page_settings(self, user_id: int, changes: dict) -> bool:
        """
        Sets some of how the web page shows things, refused whole if any one
        is not what it may be. False when the user has no schedule channel to
        keep them by. No solve reads them and the Discord message shows none,
        so neither is told.
        """
        if not changes:
            raise ScheduleValidationError("Nothing to change.")
        return self._keep_settings(user_id, {name: _page_setting(name, value) for name, value in changes.items()})

    def create_backup(self, user_id: int) -> dict:
        return self._load_data(user_id)

    def restore_backup(self, user_id: int, backup: dict):
        # The items made since the backup are gone again, but their ids were
        # given out -- a page, a timer or a conversation may still hold one --
        # and `_save_data` does not wind their marks back with the rest.
        self._save_data(user_id, backup)

    @staticmethod
    def _next_id(data: dict, kind: _Kind) -> int:
        """
        An id never given out before in this file, not even to an item gone
        since: a page, a running timer or a number typed from memory still
        holding it would find it naming another item, and change that one
        without a word.
        """
        new_id = _last_id(data, kind) + 1
        data[kind.mark_key] = new_id
        return new_id

    def create(self, user_id: int, kind: str, fields: dict) -> object:
        """
        A new item of a kind from its fields, kept to every rule its kind
        has (see `_settle_*`) and given an id of its own. Every way an item
        is made goes through here. A field left out is at its default
        (`_NEW`), and none is handed to the item's class before the rules
        have read it: the solver's own dataclasses judge what they are given
        in words of their own, and a rule of ours should be the one to answer.
        """
        what = KINDS[kind]
        fields = {**_NEW[kind](), **fields, "id": None}
        if unknown := sorted(fields.keys() - {f.name for f in dataclasses.fields(what.cls) if f.init}):
            raise ScheduleValidationError(f"{what.noun} has no field {', '.join(map(repr, unknown))}.")
        data = self._load_data(user_id)
        fields = what.settle(data, fields, None)

        # Held here rather than by each caller: `/task add`, the agent and the
        # web editor all add through this, and the agent used to skip it.
        items = data.setdefault(what.list_key, [])
        limit = what.limit()
        if len(items) >= limit:
            raise ScheduleLimitError(f"You have reached the maximum limit of {limit} {what.plural}.")

        fields["id"] = self._next_id(data, what)
        item = what.cls(**fields)
        items.append(what.to_dict(item))
        self._save_data(user_id, data)
        return item

    def update(self, user_id: int, kind: str, item_id: int, changes: dict, base: dict | None = None) -> object:
        """
        Changes fields of an item and nothing else of it: every way an item is
        changed goes through here, so each rule is kept the same whoever
        changes it, and what a change sets off -- a routine made fixed drops
        its deadline -- happens the same too.

        `base` is the item as the one changing it read it, in its stored shape,
        when they read it before deciding: a field changed since and changed
        by them as well is refused (`ScheduleConflictError`), with nothing
        written -- they changed it over something they never saw. Without a
        `base`, the change is laid over the item as it is now.

        A change that leaves the item as it is writes nothing.
        """
        what = KINDS[kind]
        data = self._load_data(user_id)
        items = data.get(what.list_key, [])
        index = next((i for i, stored in enumerate(items) if stored.get("id") == item_id), None)
        if index is None:
            raise ScheduleItemNotFoundError(f"{what.noun} {item_id} not found.")

        current = what.from_dict(items[index])
        before = _fields_of(current)
        if unknown := sorted(changes.keys() - (before.keys() - {"id"})):
            raise ScheduleValidationError(f"{what.noun} has no field {', '.join(map(repr, unknown))} to change.")

        stored = what.to_dict(current)
        # Judged on what was asked, before the rules settle it: a time given
        # to a routine made flexible meanwhile is dropped by them, and would
        # be dropped without a word.
        if base is not None:
            mine = {what.stored_as.get(key, key) for key, value in changes.items() if value != before[key]}
            if clash := conflicts(base, mine, stored, what.linked):
                raise ScheduleConflictError(
                    f"{what.noun} {item_id} was changed meanwhile: {', '.join(clash)}.", stored, clash
                )

        item = what.cls(**what.settle(data, {**before, **changes}, before))
        edited = what.to_dict(item)
        if edited != stored:
            items[index] = edited
            self._save_data(user_id, data)
        return item

    def get(self, user_id: int, kind: str, item_id: int) -> object | None:
        what = KINDS[kind]
        for stored in self._load_data(user_id).get(what.list_key, []):
            if stored.get("id") == item_id:
                return what.from_dict(stored)
        return None

    def add_task(self, user_id: int, fields: dict) -> int:
        return self.create(user_id, "task", fields).id

    def update_task(self, user_id: int, task_id: int, changes: dict, base: dict | None = None) -> Task:
        return self.update(user_id, "task", task_id, changes, base)

    def remove_task(self, user_id: int, task_id: int) -> bool:
        data = self._load_data(user_id)
        initial_len = len(data["tasks"])
        data["tasks"] = [t for t in data["tasks"] if t.get("id") != task_id]

        if len(data["tasks"]) != initial_len:
            for t in data["tasks"]:
                if "depends_on" in t:
                    t["depends_on"] = [dep for dep in t["depends_on"] if dep != task_id]
            self._save_data(user_id, data)
            return True
        return False

    def get_task(self, user_id: int, task_id: int) -> Task | None:
        data = self._load_data(user_id)
        for t in data["tasks"]:
            if t.get("id") == task_id:
                return _dict_to_task(t)
        return None

    def list_tasks(self, user_id: int) -> list[Task]:
        data = self._load_data(user_id)
        return [_dict_to_task(t) for t in data.get("tasks", [])]

    def list_completed_tasks(self, user_id: int) -> list[CompletedTask]:
        data = self._load_data(user_id)
        return [_dict_to_completed_task(t) for t in data.get("completed_tasks", [])]

    def clear_completed_tasks(self, user_id: int) -> int:
        data = self._load_data(user_id)
        count = len(data.get("completed_tasks", []))
        if count > 0:
            data["completed_tasks"] = []
            self._save_data(user_id, data)
        return count

    def spend_task_time(self, user_id: int, task_id: int, minutes: int) -> tuple[bool, int]:
        # Whole, as the task's length is stored: a fraction would be written into it as it came.
        if isinstance(minutes, bool) or not isinstance(minutes, int) or minutes <= 0:
            raise ValueError("minutes must be a whole number above 0.")

        data = self._load_data(user_id)
        target_idx = -1
        for i, t in enumerate(data["tasks"]):
            if t.get("id") == task_id:
                target_idx = i
                break

        if target_idx == -1:
            raise ScheduleItemNotFoundError("Task not found")

        task_dict = data["tasks"][target_idx]
        current_dur_min = task_dict.get("duration", 0)
        new_dur_min = current_dur_min - minutes

        if new_dur_min <= 0:
            task_dict["duration"] = 0
            data["completed_tasks"].append(task_dict)
            data["tasks"].pop(target_idx)
            is_completed = True
            remaining = 0

            for t in data["tasks"]:
                if "depends_on" in t:
                    t["depends_on"] = [dep for dep in t["depends_on"] if dep != task_id]
        else:
            task_dict["duration"] = new_dur_min
            is_completed = False
            remaining = new_dur_min

        self._save_data(user_id, data)
        return is_completed, remaining

    def add_folder(self, user_id: int, name: str) -> int:
        return self.create(user_id, "folder", {"name": name}).id

    def update_folder(self, user_id: int, folder_id: int, changes: dict, base: dict | None = None) -> Folder:
        return self.update(user_id, "folder", folder_id, changes, base)

    def list_folders(self, user_id: int) -> list[Folder]:
        data = self._load_data(user_id)
        return [_dict_to_folder(f) for f in data.get("folders", [])]

    def get_folder(self, user_id: int, folder_id: int) -> Folder | None:
        for folder in self.list_folders(user_id):
            if folder.id == folder_id:
                return folder
        return None

    def place_folder(
        self, user_id: int, folder_id: int, *, before: int | None = None, after: int | None = None
    ) -> list[Folder]:
        """
        A folder put among the others: just before `before`, just after
        `after`, or last when given neither. The folders are kept in the order
        they are listed in, in the file, so every page and every computer the
        user opens shows them so.

        Said as where it goes rather than as the whole order: an order read
        earlier would put back a folder deleted since, or leave out one made
        since in another tab. And said beside the folder the user aimed at --
        dropped below one is after it, not before whatever followed it when
        the page was drawn, which may have moved or gone since. One placed
        beside a folder that is gone is refused -- there is no telling where
        the user meant it -- and one already there writes nothing. The
        folders in their order now.
        """
        if before is not None and after is not None:
            raise ScheduleValidationError("A folder is placed before one folder or after one, not both.")
        beside = after if before is None else before

        data = self._load_data(user_id)
        folders = data.get("folders", [])
        index = next((i for i, f in enumerate(folders) if f.get("id") == folder_id), None)
        if index is None:
            raise ScheduleItemNotFoundError(f"Folder {folder_id} not found.")
        if beside is not None:
            _check_folder(data, beside)
            if beside == folder_id:
                raise ScheduleValidationError("A folder cannot be placed beside itself.")

        rest = folders[:index] + folders[index + 1 :]
        at = len(rest)
        if beside is not None:
            at = next(i for i, f in enumerate(rest) if f.get("id") == beside) + (after is not None)

        placed = [*rest[:at], folders[index], *rest[at:]]
        if placed != folders:
            data["folders"] = placed
            self._save_data(user_id, data)
        return [_dict_to_folder(f) for f in placed]

    def remove_folder(self, user_id: int, folder_id: int) -> bool:
        """Its tasks stay, in no folder -- completed ones too, so none points at a folder that is gone."""
        data = self._load_data(user_id)
        folders = data.get("folders", [])
        if not any(f.get("id") == folder_id for f in folders):
            return False

        data["folders"] = [f for f in folders if f.get("id") != folder_id]
        for t in data.get("tasks", []) + data.get("completed_tasks", []):
            if t.get("folder_id") == folder_id:
                t["folder_id"] = None

        self._save_data(user_id, data)
        return True

    def add_time_block(self, user_id: int, fields: dict) -> int:
        return self.create(user_id, "time_block", fields).id

    def update_time_block(self, user_id: int, block_id: int, changes: dict, base: dict | None = None) -> TimeBlock:
        return self.update(user_id, "time_block", block_id, changes, base)

    def list_time_blocks(self, user_id: int) -> list[TimeBlock]:
        return [_dict_to_timeblock(b) for b in self._load_data(user_id).get("time_blocks", [])]

    def get_time_block(self, user_id: int, block_id: int) -> TimeBlock | None:
        for block in self.list_time_blocks(user_id):
            if block.id == block_id:
                return block
        return None

    def remove_time_block(self, user_id: int, block_id: int) -> bool:
        data = self._load_data(user_id)
        blocks = data.get("time_blocks", [])
        initial_len = len(blocks)

        data["time_blocks"] = [b for b in blocks if b.get("id") != block_id]

        if len(data["time_blocks"]) != initial_len:
            self._save_data(user_id, data)
            return True

        return False

    def add_routine(self, user_id: int, fields: dict) -> int:
        return self.create(user_id, "routine", fields).id

    def update_routine(self, user_id: int, routine_id: int, changes: dict, base: dict | None = None) -> Routine:
        return self.update(user_id, "routine", routine_id, changes, base)

    def list_routines(self, user_id: int) -> list[Routine]:
        data = self._load_data(user_id)
        return [_dict_to_routine(r) for r in data.get("routines", [])]

    def remove_routine(self, user_id: int, routine_id: int) -> bool:
        data = self._load_data(user_id)
        routines = data.get("routines", [])

        for i, r in enumerate(routines):
            if r.get("id") == routine_id:
                routines.pop(i)
                for other_r in routines:
                    if "depends_on" in other_r:
                        other_r["depends_on"] = [dep for dep in other_r["depends_on"] if dep != routine_id]
                self._save_data(user_id, data)
                return True

        return False

    def get_routine(self, user_id: int, routine_id: int) -> Routine | None:
        data = self._load_data(user_id)
        for r in data.get("routines", []):
            if r.get("id") == routine_id:
                return _dict_to_routine(r)
        return None

    def skip_routine(
        self, user_id: int, routine_id: int, resume_after_date: datetime.date, only_later: bool = False
    ) -> bool:
        """Not planned up to and including `resume_after_date`. False when there is no such routine.

        `/routine skip` sets the date whatever it was, which is also how a skip
        is cut short. A skip asked for from a day of the schedule -- Discord's
        button under it, an entry in the page's calendar -- only ever reaches
        further (`only_later`): the schedule shown may be from before a longer
        skip, and a day still drawn there would otherwise bring back the days
        after it without a word.
        """
        if only_later:
            routine = self.get_routine(user_id, routine_id)
            if routine is None:
                return False
            current = getattr(routine, "resume_after", None)
            if current and current > resume_after_date:
                raise ScheduleValidationError(
                    f"Routine {routine_id} is already skipped until {current.strftime('%d.%m.%Y')}."
                )
        try:
            self.update_routine(user_id, routine_id, {"resume_after": resume_after_date})
        except ScheduleItemNotFoundError:
            return False
        return True
