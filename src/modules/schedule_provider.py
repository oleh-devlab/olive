import collections
import datetime
import json
import logging
import unicodedata
from collections.abc import Callable
from pathlib import Path

import settings

from core.json_file import write_json
from core.personal_channels import PersonalChannelRegistry
from modules.schedule_exceptions import ScheduleItemNotFoundError, ScheduleLimitError, ScheduleValidationError
from modules.schedule_models import (
    REPEAT_DAILY,
    REPEAT_ONCE,
    REPEAT_WEEKLY,
    SOLVER_TASK_FIELDS,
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


def _data_changed(user_id: int):
    _revisions[int(user_id)] += 1
    for listener in _change_listeners:
        listener(int(user_id))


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


def _dict_to_folder(d: dict) -> Folder:
    return Folder(id=d.get("id"), name=d.get("name", ""))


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


def _dict_to_timeblock(d: dict) -> TimeBlock:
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

    return TimeBlock(
        id=d.get("id"),
        start=start,
        end=end,
        daily=(repeat == REPEAT_DAILY),
        name=d.get("name", ""),
        weekdays=d.get("weekdays") if repeat == REPEAT_WEEKLY else None,
    )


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


def _dict_to_routine(d: dict) -> Routine:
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

    return Routine(
        id=d.get("id"),
        name=d.get("name", ""),
        depends_on=d.get("depends_on", []),
        type=d.get("type", "fixed"),
        repeat=d.get("repeat", "daily"),
        duration=_deserialize_timedelta(d.get("duration", 0)) or datetime.timedelta(minutes=0),
        time=r_time,
        deadline_time=r_deadline,
        weekdays=d.get("weekdays"),
        priority=d.get("priority", 0),
        break_duration=_deserialize_timedelta(d.get("break_duration", 0)) or datetime.timedelta(minutes=0),
        resume_after=_deserialize_date(d.get("resume_after")),
    )


def _folder_key(name: str) -> str:
    """What two folder names are told apart by: how they look, not how they were typed.

    Case and width aside (NFKC, casefold), and without the characters that
    show nothing (format characters: a zero-width space, a direction mark) --
    which are kept in the name itself, since an emoji's joiner is one of them.
    """
    return "".join(c for c in unicodedata.normalize("NFKC", name).casefold() if unicodedata.category(c) != "Cf")


def _last_folder_id(data: dict) -> int:
    """The highest folder id the file has given out: its mark, or a folder's own id if one is above it."""
    return max([data.get("last_folder_id") or 0, *(f.get("id") or 0 for f in data.get("folders", []))])


def _empty_schedule() -> dict:
    return {"tasks": [], "time_blocks": [], "routines": [], "completed_tasks": []}


def _set_aside(filepath: Path, reason: object) -> dict:
    """Moves an unreadable schedule file out of the way, keeping it, and hands out an empty schedule."""
    aside = filepath.with_name(f"{filepath.name}.unreadable-{datetime.datetime.now():%Y%m%d-%H%M%S-%f}")
    filepath.rename(aside)
    logger.error(
        "Schedule file %s could not be read (%s); kept as %s, the user starts over empty", filepath, reason, aside
    )
    return _empty_schedule()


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
        guess.
        """
        filepath = get_schedule_file(user_id)
        try:
            with open(filepath, "r", encoding="utf-8") as f:
                data = json.load(f)
        except FileNotFoundError:
            return _empty_schedule()
        except ValueError as e:  # not JSON, or not UTF-8
            return _set_aside(filepath, e)
        if not isinstance(data, dict):
            return _set_aside(filepath, f"a JSON {type(data).__name__}, not an object")
        return data

    def _save_data(self, user_id: int, data: dict):
        """Writes the user's schedule file, and moves the data revision on when the write changed what a solve reads.

        Told apart by comparing with what was on disk, not by whoever writes:
        a folder, a description or a completed task changes nothing the solver
        places, so the last solve stays good -- and a solve under way is not
        stopped for it.
        """
        before = _solver_inputs(self._load_data(user_id))
        write_json(get_schedule_file(user_id), data, indent=4, ensure_ascii=False)
        if _solver_inputs(data) != before:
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
        """Per-user solver settings, stored alongside the channel ids."""
        return channels_registry.get(user_id) or {}

    def get_planning_days(self, user_id: int) -> int:
        return self.get_settings(user_id).get("planning_days", 14)

    def get_priority_threshold(self, user_id: int) -> int:
        return self.get_settings(user_id).get("priority_threshold", 5)

    def get_timeouts(self, user_id: int) -> dict[str, float]:
        user_data = self.get_settings(user_id)
        packer = user_data.get("packer_timeout", getattr(settings, "schedule_default_packer_timeout", 3.0))
        gravity = user_data.get("gravity_timeout", getattr(settings, "schedule_default_gravity_timeout", 0.5))
        return {"packer": packer, "gravity": gravity}

    def get_step_minutes(self, user_id: int) -> int:
        return self.get_settings(user_id).get("step_minutes", 1)

    def update_schedule_settings(
        self,
        user_id: int,
        planning_days: int | None = None,
        priority_threshold: int | None = None,
        packer_timeout: float | None = None,
        gravity_timeout: float | None = None,
        step_minutes: int | None = None,
    ) -> bool:
        data = self.load_channels()
        user_id_str = str(user_id)
        if user_id_str not in data:
            return False
        if planning_days is not None:
            data[user_id_str]["planning_days"] = planning_days
        if priority_threshold is not None:
            data[user_id_str]["priority_threshold"] = priority_threshold
        if packer_timeout is not None:
            data[user_id_str]["packer_timeout"] = packer_timeout
        if gravity_timeout is not None:
            data[user_id_str]["gravity_timeout"] = gravity_timeout
        if step_minutes is not None:
            data[user_id_str]["step_minutes"] = step_minutes
        self.save_channels(data)
        # The solver's settings live next to the channel ids, not in the
        # schedule file, but a solve reads them all the same.
        _data_changed(user_id)
        return True

    def create_backup(self, user_id: int) -> dict:
        return self._load_data(user_id)

    def restore_backup(self, user_id: int, backup: dict):
        # The folders made since the backup are gone again, but their ids were
        # given out -- a page may still hold one -- so the mark of the ids
        # given out is not wound back with the rest.
        mark = max(_last_folder_id(backup), _last_folder_id(self._load_data(user_id)))
        if mark:
            backup = {**backup, "last_folder_id": mark}
        self._save_data(user_id, backup)

    def _validate_task(self, task: Task):
        if task.duration <= datetime.timedelta(minutes=0):
            raise ValueError("duration must be > 0.")
        if task.break_duration < datetime.timedelta(minutes=0):
            raise ValueError("break_duration must be >= 0.")
        if task.priority < 0:
            raise ValueError("priority must be >= 0.")

        if (
            task.min_chunk_duration is not None
            and task.max_chunk_duration is not None
            and (
                task.min_chunk_duration <= datetime.timedelta(minutes=0)
                or task.min_chunk_duration > task.max_chunk_duration
            )
        ):
            raise ValueError("min_chunk_duration must be > 0 and <= max_chunk_duration.")

    @staticmethod
    def _check_folder(data: dict, folder_id: int | None):
        """A task is in no folder or in one that exists -- whoever puts it there."""
        if folder_id is None:
            return
        # `True == 1 == 1.0`: either would pass for folder 1, and be stored as it came.
        if type(folder_id) is not int or not any(f.get("id") == folder_id for f in data.get("folders", [])):
            raise ScheduleValidationError(f"Folder {folder_id} does not exist.")

    def add_task(self, user_id: int, task: Task) -> int:
        self._validate_task(task)
        data = self._load_data(user_id)
        self._check_folder(data, task.folder_id)

        # Held here rather than by each caller: `/task add`, the agent and the
        # web editor all add through this, and the agent used to skip it.
        max_tasks = max_tasks_per_user()
        if len(data["tasks"]) >= max_tasks:
            raise ScheduleLimitError(f"You have reached the maximum limit of {max_tasks} tasks.")

        max_id = 0
        for t in data["tasks"] + data["completed_tasks"]:
            if t.get("id", 0) > max_id:
                max_id = t["id"]

        task.id = max_id + 1
        data["tasks"].append(task_to_dict(task))
        self._save_data(user_id, data)
        return task.id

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
        if minutes <= 0:
            raise ValueError("minutes must be > 0.")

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

    def edit_task(self, user_id: int, task_id: int, **kwargs) -> bool:
        task = self.get_task(user_id, task_id)
        if not task:
            return False

        for k, v in kwargs.items():
            if hasattr(task, k):
                setattr(task, k, v)

        self._validate_task(task)

        data = self._load_data(user_id)
        self._check_folder(data, task.folder_id)
        for i, t in enumerate(data["tasks"]):
            if t.get("id") == task_id:
                data["tasks"][i] = task_to_dict(task)
                break

        self._save_data(user_id, data)
        return True

    @staticmethod
    def _folder_name(data: dict, name: object, folder_id: int | None) -> str:
        """
        A folder's name as it is stored, refused if it breaks a rule -- every
        rule a name keeps is here, so that every way of naming a folder keeps
        them. It is cleaned before it is compared: " work " beside "Work"
        would be two folders no one could tell apart where a task picks one.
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

    def add_folder(self, user_id: int, folder: Folder) -> int:
        data = self._load_data(user_id)
        folders = data.setdefault("folders", [])

        max_folders = max_folders_per_user()
        if len(folders) >= max_folders:
            raise ScheduleLimitError(f"You have reached the maximum limit of {max_folders} folders.")

        folder.name = self._folder_name(data, folder.name, None)
        # An id is never given out twice, not even once its folder is gone: a
        # page, a half-typed row or a second tab still holding it would find
        # it naming some other folder, and file a task there without a word.
        folder.id = _last_folder_id(data) + 1
        data["last_folder_id"] = folder.id
        folders.append(folder_to_dict(folder))
        self._save_data(user_id, data)
        return folder.id

    def list_folders(self, user_id: int) -> list[Folder]:
        data = self._load_data(user_id)
        return [_dict_to_folder(f) for f in data.get("folders", [])]

    def get_folder(self, user_id: int, folder_id: int) -> Folder | None:
        for folder in self.list_folders(user_id):
            if folder.id == folder_id:
                return folder
        return None

    def edit_folder(self, user_id: int, folder_id: int, **kwargs) -> bool:
        folder = self.get_folder(user_id, folder_id)
        if not folder:
            return False

        data = self._load_data(user_id)
        folder.name = self._folder_name(data, kwargs.get("name", folder.name), folder.id)
        for i, f in enumerate(data["folders"]):
            if f.get("id") == folder_id:
                data["folders"][i] = folder_to_dict(folder)
                break

        self._save_data(user_id, data)
        return True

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

    def add_time_block(self, user_id: int, block: TimeBlock) -> int:
        data = self._load_data(user_id)

        max_blocks = max_timeblocks_per_user()
        if len(data.get("time_blocks", [])) >= max_blocks:
            raise ScheduleLimitError(f"You have reached the maximum limit of {max_blocks} timeblocks.")
        if block.id is None:
            max_id = max((b.get("id", 0) or 0 for b in data.get("time_blocks", [])), default=0)
            block.id = max_id + 1
        data.setdefault("time_blocks", []).append(timeblock_to_dict(block))
        self._save_data(user_id, data)
        return block.id

    def list_time_blocks(self, user_id: int) -> list[TimeBlock]:
        data = self._load_data(user_id)
        blocks = data.get("time_blocks", [])

        # Auto-assign IDs for legacy timeblocks
        changed = False
        max_id = max((b.get("id", 0) or 0 for b in blocks), default=0)
        for b in blocks:
            if not b.get("id"):
                max_id += 1
                b["id"] = max_id
                changed = True

        if changed:
            self._save_data(user_id, data)

        return [_dict_to_timeblock(b) for b in blocks]

    def get_time_block(self, user_id: int, block_id: int) -> TimeBlock | None:
        # Through list_time_blocks rather than the raw dicts, so a legacy block
        # that has just been given an id can be found by it.
        for block in self.list_time_blocks(user_id):
            if block.id == block_id:
                return block
        return None

    def edit_time_block(self, user_id: int, block_id: int, **kwargs) -> bool:
        block = self.get_time_block(user_id, block_id)
        if not block:
            return False

        # Rebuilt rather than setattr'd, the way edit_task and edit_routine do:
        # `daily` and `weekdays` are two fields stating one recurrence, and only
        # __post_init__ keeps them from contradicting each other.
        fields = {
            "id": block.id,
            "start": block.start,
            "end": block.end,
            "daily": block.daily,
            "name": block.name,
            "weekdays": block.weekdays,
        }
        fields.update({k: v for k, v in kwargs.items() if k in fields})
        edited = TimeBlock(**fields)

        data = self._load_data(user_id)
        for i, b in enumerate(data.get("time_blocks", [])):
            if b.get("id") == block_id:
                data["time_blocks"][i] = timeblock_to_dict(edited)
                break

        self._save_data(user_id, data)
        return True

    def remove_time_block(self, user_id: int, block_id: int) -> bool:
        data = self._load_data(user_id)
        blocks = data.get("time_blocks", [])
        initial_len = len(blocks)

        data["time_blocks"] = [b for b in blocks if b.get("id") != block_id]

        if len(data["time_blocks"]) != initial_len:
            self._save_data(user_id, data)
            return True

        return False

    def add_routine(self, user_id: int, routine: Routine) -> int:
        data = self._load_data(user_id)

        max_routines = max_routines_per_user()
        if len(data.get("routines", [])) >= max_routines:
            raise ScheduleLimitError(f"You have reached the maximum limit of {max_routines} routines.")

        new_id = 1
        if data.get("routines"):
            new_id = max(r.get("id", 0) for r in data["routines"]) + 1

        routine.id = new_id
        data.setdefault("routines", []).append(routine_to_dict(routine))
        self._save_data(user_id, data)
        return new_id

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

    def edit_routine(self, user_id: int, routine_id: int, **kwargs) -> bool:
        routine = self.get_routine(user_id, routine_id)
        if not routine:
            return False

        for k, v in kwargs.items():
            if hasattr(routine, k):
                setattr(routine, k, v)

        data = self._load_data(user_id)
        for i, r in enumerate(data.get("routines", [])):
            if r.get("id") == routine_id:
                data["routines"][i] = routine_to_dict(routine)
                break

        self._save_data(user_id, data)
        return True

    def skip_routine(self, user_id: int, routine_id: int, resume_after_date: datetime.date) -> bool:
        data = self._load_data(user_id)
        for r_dict in data["routines"]:
            if r_dict.get("id") == routine_id:
                r_dict["resume_after"] = _serialize_date(resume_after_date)
                self._save_data(user_id, data)
                return True
        return False
