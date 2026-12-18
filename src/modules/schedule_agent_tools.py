import functools
import inspect
import types
import typing

import settings

import modules.schedule_formatter as auto_timetable
from modules import schd_item_formatters
from modules.schedule_exceptions import ScheduleValidationError
from modules.schedule_provider import ScheduleProvider
from modules.schedule_validators import (
    validate_routine_creation_data,
    validate_routine_update_data,
    validate_task_creation_data,
    validate_task_update_data,
    validate_timeblock_update_data,
)

MAX_SCHEDULE_LINES = 60


def _whole(hint: object) -> str | None:
    """Whether a parameter takes a whole number ("one") or a list of them ("list"), as its type hint says."""
    if hint is int:
        return "one"
    if typing.get_origin(hint) is list and typing.get_args(hint) == (int,):
        return "list"
    if typing.get_origin(hint) in (typing.Union, types.UnionType):
        found = {_whole(arg) for arg in typing.get_args(hint) if arg is not type(None)}
        return found.pop() if len(found) == 1 else None
    return None


def _as_whole(value: object, shape: str | None) -> object:
    def one(v: object) -> object:
        return int(v) if isinstance(v, float) and v.is_integer() else v

    if shape == "one":
        return one(value)
    if shape == "list" and isinstance(value, list):
        return [one(v) for v in value]
    return value


def log_tool(modifies_schedule=False):
    def decorator(func):
        is_async = inspect.iscoroutinefunction(func)
        sig = inspect.signature(func)
        # The model's arguments come as JSON, which may spell a whole number
        # 5.0; the provider takes a whole number only as one, so the tool
        # reads it as the 5 its signature asks for.
        wholes = {name: _whole(hint) for name, hint in typing.get_type_hints(func).items()}

        def _read(self_obj, args, kwargs):
            bound = sig.bind(self_obj, *args, **kwargs)
            for key, value in bound.arguments.items():
                bound.arguments[key] = _as_whole(value, wholes.get(key))
            return bound.args[1:], bound.kwargs

        def _log_call(self_obj, args, kwargs):
            bound_args = sig.bind(self_obj, *args, **kwargs)
            bound_args.apply_defaults()

            logged_kwargs = {}
            for k, v in bound_args.arguments.items():
                if k == "self":
                    continue
                if v != sig.parameters[k].default:
                    logged_kwargs[k] = v

            args_str = ", ".join(f"{k}={v!r}" for k, v in logged_kwargs.items())
            self_obj.used_tools.append(f"`{func.__name__}({args_str})`")

            if modifies_schedule:
                self_obj.schedule_modified = True

        if is_async:

            @functools.wraps(func)
            async def async_wrapper(self, *args, **kwargs):
                args, kwargs = _read(self, args, kwargs)
                _log_call(self, args, kwargs)
                return await func(self, *args, **kwargs)

            return async_wrapper
        else:

            @functools.wraps(func)
            def sync_wrapper(self, *args, **kwargs):
                args, kwargs = _read(self, args, kwargs)
                _log_call(self, args, kwargs)
                return func(self, *args, **kwargs)

            return sync_wrapper

    return decorator


class ScheduleAgentTools:
    def __init__(self, user_id: int):
        self.user_id = user_id
        self.provider = ScheduleProvider()
        self.used_tools = []
        self.schedule_modified = False

    @log_tool(modifies_schedule=False)
    async def get_current_schedule(self) -> str:
        """
        Retrieves the user's current automatically generated schedule (the assigned timetable).
        Use this if the user explicitly asks to see their schedule or what they should do next. Or use it if you want to check something.
        This method returns only the first few dozen lines of the schedule, not the entire schedule.
        The user can view the entire schedule separately from your tools without your help, if they wish.
        """
        try:
            full_schedule = await auto_timetable.get_schedule(self.user_id)
            lines = full_schedule.strip().split("\n")

            # Truncate to prevent context bloat if the schedule is massive
            if len(lines) > MAX_SCHEDULE_LINES:
                return (
                    "\n".join(lines[:MAX_SCHEDULE_LINES])
                    + f"\n\n... (Schedule truncated. Only showing the first {MAX_SCHEDULE_LINES} lines)"
                )
            return full_schedule
        except Exception as e:
            raise RuntimeError(f"Failed to get schedule: {e}")

    @log_tool(modifies_schedule=False)
    def list_tasks(self) -> str:
        """
        Returns a list of all current tasks and their IDs.
        Use this to find a task's ID before editing, removing, or spending time on it, or when the user asks what tasks they have.
        """
        tasks = self.provider.list_tasks(self.user_id)
        if not tasks:
            return "No tasks found."

        return schd_item_formatters.format_task_list(tasks, schd_item_formatters.PLAIN)

    @log_tool(modifies_schedule=False)
    def get_task_info(self, task_id: int) -> str:
        """
        Returns detailed information about a specific task, including its deadline, description, session duration, and break duration.
        Use this to check specific details like deadlines.
        """
        task = self.provider.get_task(self.user_id, task_id)
        if not task:
            return f"Task {task_id} not found."

        return schd_item_formatters.format_task_info(task, schd_item_formatters.PLAIN)

    @log_tool(modifies_schedule=False)
    def list_completed_tasks(self) -> str:
        """
        Returns a list of all completed tasks (task history).
        Use this to check what tasks the user has already finished.
        """
        tasks = self.provider.list_completed_tasks(self.user_id)
        if not tasks:
            return "No completed tasks found in history."

        return schd_item_formatters.format_completed_task_list(tasks, schd_item_formatters.PLAIN)

    @log_tool(modifies_schedule=True)
    def clear_completed_tasks(self) -> str:
        """
        Clears all completed tasks from the user's history.
        Use this if the user wants to delete their completed task history.
        """
        count = self.provider.clear_completed_tasks(self.user_id)
        if count > 0:
            self.schedule_modified = True
            return f"Successfully cleared {count} completed tasks from history."
        return "Task history is already empty."

    @log_tool(modifies_schedule=False)
    def list_time_blocks(self) -> str:
        """
        Returns a list of all time blocks (fixed schedule events).
        """
        blocks = self.provider.list_time_blocks(self.user_id)
        if not blocks:
            return "No time blocks found."

        return schd_item_formatters.format_timeblock_list(blocks, schd_item_formatters.PLAIN)

    @log_tool(modifies_schedule=True)
    def add_time_block(
        self,
        start_time_str: str,
        end_time_str: str,
        repeat: str = "once",
        name: str = "",
        weekdays: list[int] | None = None,
    ) -> str:
        """
        Adds a strict time block (busy time) during which NO tasks can be scheduled.
        Args:
            start_time_str: The start, either 'HH:MM' or 'DD.MM.YYYY HH:MM'. A bare time puts a 'once' block on today and gives a 'daily'/'weekly' block its time of day; a stated date puts a 'once' block on that day and is ignored on a recurring one.
            end_time_str: The end, in the same two formats. Spell it the same way as the start -- two bare times or two dated ones -- because a bare end is always read as today's.
            repeat: 'once' (a single occurrence), 'daily' (every day) or 'weekly' (on the given weekdays).
            name: Optional name for the block.
            weekdays: Required if repeat='weekly'. List of integers (0=Mon, 6=Sun).
        """
        try:
            from modules.schedule_validators import validate_timeblock_creation_data

            block = validate_timeblock_creation_data(start_time_str, end_time_str, repeat, name, weekdays)
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        self.provider.add_time_block(self.user_id, block)
        on_days = f" on weekdays {weekdays}" if weekdays else ""
        return f"Time block added: {start_time_str} - {end_time_str} ({repeat}{on_days})."

    @log_tool(modifies_schedule=True)
    def edit_time_block(
        self,
        block_id: int,
        start_time_str: str | None = None,
        end_time_str: str | None = None,
        repeat: str | None = None,
        name: str | None = None,
        weekdays: list[int] | None = None,
    ) -> str:
        """
        Edits specific fields of an existing time block (use list_time_blocks first).
        Only provide the fields you want to change; omit any parameter you want to keep unchanged.
        Args:
            block_id: The ID of the time block.
            start_time_str: New start, either 'HH:MM' or 'DD.MM.YYYY HH:MM'. A bare time keeps the block on the day it already sits on; a stated date moves it to that day.
            end_time_str: New end, in the same two formats, read against the day the block's end already sits on.
            repeat: 'once', 'daily' or 'weekly'. Switching to 'once' or 'daily' drops the weekdays.
            name: New name for the block.
            weekdays: New list of weekdays (0=Mon, 6=Sun), which makes the block weekly.
        """
        block = self.provider.get_time_block(self.user_id, block_id)
        if not block:
            raise ValueError(f"Time block {block_id} not found.")

        try:
            updates = validate_timeblock_update_data(block, start_time_str, end_time_str, repeat, name, weekdays)
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        if not updates:
            raise ValueError("Nothing to change: name at least one field to edit.")

        self.provider.update_time_block(self.user_id, block_id, updates)
        return f"Time block {block_id} updated successfully."

    @log_tool(modifies_schedule=True)
    def remove_time_block(self, block_id: int) -> str:
        """
        Removes a time block by its ID (use list_time_blocks first).
        Args:
            block_id: The ID of the time block to remove.
        """
        removed = self.provider.remove_time_block(self.user_id, block_id)
        if removed:
            return f"Time block {block_id} removed successfully."
        else:
            raise ValueError(f"Time block {block_id} not found.")

    @log_tool(modifies_schedule=True)
    def add_task(
        self,
        name: str,
        duration_min: int,
        description: str = "",
        priority: int = getattr(settings, "schedule_default_priority", 1),
        max_chunk_duration_min: int = getattr(settings, "schedule_default_max_chunk_min", 45),
        break_duration_min: int = getattr(settings, "schedule_default_break_min", 15),
        min_chunk_duration_min: int | None = None,
        deadline: str | None = None,
        depends_on: str | None = None,
    ) -> str:
        """
        Adds a new task to the user's schedule.
        Args:
            name: The name of the task.
            duration_min: The total duration of the task in minutes. Must be > 0.
            description: Optional detailed description.
            priority: Priority of the task (0 to 10). 0 means floating (scheduled anywhere), 1-10 sorts by importance (scheduled earlier).
            max_chunk_duration_min: Length of a single work session in minutes. Default 45; 0 keeps the task in one piece.
            break_duration_min: Length of the break after a session in minutes. Default 15.
            min_chunk_duration_min: The shortest a session may be cut to, in minutes. Leave it out, or 0, to let the bot choose: a task longer than one session may then be cut to 15 minutes, a shorter one stays whole.
            deadline: Deadline string in format 'DD.MM.YYYY HH:MM'. Empty string if no deadline.
            depends_on: Optional. Comma-separated list of IDs of tasks this task depends on (e.g., '1, 3').
        """
        try:
            new_task = validate_task_creation_data(
                name=name,
                duration_min=duration_min,
                description=description,
                priority=priority,
                max_chunk_duration_min=max_chunk_duration_min,
                break_duration_min=break_duration_min,
                min_chunk_duration_min=min_chunk_duration_min,
                deadline=deadline,
                depends_on=depends_on,
            )
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        new_id = self.provider.add_task(self.user_id, new_task)
        return f"Task '{name}' added successfully with ID {new_id}."

    @log_tool(modifies_schedule=True)
    def remove_task(self, task_id: int) -> str:
        """
        Removes a task from the user's schedule by its ID.
        Args:
            task_id: The ID of the task to remove.
        """
        removed = self.provider.remove_task(self.user_id, task_id)
        if removed:
            return f"Task {task_id} removed successfully."
        else:
            raise ValueError(f"Task {task_id} not found.")

    @log_tool(modifies_schedule=True)
    def edit_task(
        self,
        task_id: int,
        name: str | None = None,
        duration_min: int | None = None,
        description: str | None = None,
        priority: int | None = None,
        max_chunk_duration_min: int | None = None,
        break_duration_min: int | None = None,
        min_chunk_duration_min: int | None = None,
        deadline: str | None = None,
        depends_on: str | None = None,
    ) -> str:
        """
        Edits specific fields of an existing task.
        Only provide the fields you want to change; omit any parameter you want to keep unchanged.
        Args:
            task_id: The ID of the task to edit.
            name: New name.
            duration_min: New total duration.
            description: New description.
            priority: New priority (0 to 10). 0 means floating, 1-10 sorts by importance.
            max_chunk_duration_min: New session duration in minutes (0 keeps the task in one piece).
            break_duration_min: New break duration.
            min_chunk_duration_min: New shortest session in minutes (0 lets the bot choose).
            deadline: New deadline 'DD.MM.YYYY HH:MM' ('none' to remove).
            depends_on: New dependencies (comma-separated list of IDs, or 'none' to remove).
        """
        try:
            updates = validate_task_update_data(
                name=name,
                duration_min=duration_min,
                description=description,
                priority=priority,
                max_chunk_duration_min=max_chunk_duration_min,
                break_duration_min=break_duration_min,
                min_chunk_duration_min=min_chunk_duration_min,
                deadline=deadline,
                depends_on=depends_on,
            )
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        self.provider.update_task(self.user_id, task_id, updates)
        return f"Task {task_id} updated successfully."

    @log_tool(modifies_schedule=True)
    def spend_task_time(self, task_id: int, minutes: int) -> str:
        """
        Subtracts time from a task's total duration.
        Args:
            task_id: The ID of the task.
            minutes: Number of minutes spent working on the task.
        """
        is_completed, remaining = self.provider.spend_task_time(self.user_id, task_id, minutes)
        if is_completed:
            return f"Subtracted {minutes} min. Task fully completed and moved to history!"
        else:
            return f"Subtracted {minutes} min. Remaining duration: {remaining} min."

    @log_tool(modifies_schedule=True)
    def add_routine(
        self,
        name: str,
        routine_type: str,
        repeat: str,
        duration_min: int,
        time_str: str | None = None,
        deadline_time_str: str | None = None,
        weekdays: list[int] | None = None,
        priority: int = getattr(settings, "schedule_default_priority", 1),
        break_duration_min: int = getattr(settings, "schedule_default_break_min", 15),
        depends_on: str | None = None,
    ) -> str:
        """
        Adds a new routine.
        Args:
            name: Routine name.
            routine_type: 'fixed' (starts at exact time) or 'flexible' (can be scheduled any time before deadline).
            repeat: 'daily' or 'weekly'.
            duration_min: Total duration of the routine in minutes.
            time_str: Required if routine_type='fixed'. 'HH:MM'.
            deadline_time_str: Required if routine_type='flexible'. 'HH:MM'.
            weekdays: Required if repeat='weekly'. List of integers (0=Mon, 6=Sun).
            priority: Priority (0 to 10). 0 means floating, 1-10 sorts by importance.
            break_duration_min: Break duration after the routine.
            depends_on: Optional. Comma-separated list of IDs of routines this routine depends on (e.g., '1, 3').
        """
        try:
            new_routine = validate_routine_creation_data(
                name=name,
                routine_type=routine_type,
                repeat=repeat,
                duration_min=duration_min,
                time_str=time_str,
                deadline_time_str=deadline_time_str,
                weekdays=weekdays,
                priority=priority,
                break_duration_min=break_duration_min,
                depends_on=depends_on,
            )
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        self.provider.add_routine(self.user_id, new_routine)
        return f"Routine '{name}' added successfully."

    @log_tool(modifies_schedule=False)
    def list_routines(self) -> str:
        """
        Lists all routines.
        """
        routines = self.provider.list_routines(self.user_id)
        if not routines:
            return "No routines found."

        return schd_item_formatters.format_routine_list(routines, schd_item_formatters.PLAIN)

    @log_tool(modifies_schedule=False)
    def get_routine_info(self, routine_id: int) -> str:
        """
        Returns detailed information about a specific routine, including its exact time or deadline, repeat type, duration, and priority.
        Args:
            routine_id: The ID of the routine (use list_routines first to find it).
        """
        routines = self.provider.list_routines(self.user_id)

        # Find routine by ID
        r = next((r for r in routines if r.id == routine_id), None)
        if not r:
            return f"Routine {routine_id} not found."

        return schd_item_formatters.format_routine_info(r, schd_item_formatters.PLAIN)

    @log_tool(modifies_schedule=True)
    def remove_routine(self, routine_id: int) -> str:
        """
        Removes a routine by its ID.
        Args:
            routine_id: The ID of the routine.
        """
        removed = self.provider.remove_routine(self.user_id, routine_id)
        if removed:
            return f"Routine {routine_id} removed successfully."
        else:
            raise ValueError(f"Routine {routine_id} not found.")

    @log_tool(modifies_schedule=True)
    def skip_routine(self, routine_id: int, days: int | None = None, resume_after: str | None = None) -> str:
        """
        Skips a routine for today, for X days, or until a specific date.
        Args:
            routine_id: The ID of the routine.
            days: Optional. The number of days to skip (e.g., 1 to skip just today).
            resume_after: Optional. The date to skip until in 'DD.MM.YYYY' format. For example, resume_after = "05.07.2026" means that the routine will be skipped through and including 05.07.2026 and will resume only after 05.07.2026.
        """
        try:
            from modules.schedule_validators import validate_skip_routine_data

            resume_date = validate_skip_routine_data(days=days, resume_after=resume_after)
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        success = self.provider.skip_routine(self.user_id, routine_id, resume_date)
        if success:
            return f"Routine {routine_id} will be skipped and will resume after {resume_date.strftime('%d.%m.%Y')}."
        else:
            raise ValueError(f"Routine {routine_id} not found.")

    @log_tool(modifies_schedule=True)
    def edit_routine(
        self,
        routine_id: int,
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
    ) -> str:
        """
        Edits specific fields of an existing routine.
        Only provide the fields you want to change; omit any parameter you want to keep unchanged.
        Args:
            routine_id: The ID of the routine.
            name: New name.
            routine_type: 'fixed' or 'flexible'.
            repeat: 'daily' or 'weekly'.
            duration_min: New duration in minutes.
            time_str: New time 'HH:MM'.
            deadline_time_str: New deadline time 'HH:MM'.
            weekdays: New list of weekdays (0=Mon, 6=Sun).
            priority: New priority (0 to 10). 0 means floating, 1-10 sorts by importance.
            break_duration_min: New break duration.
            depends_on: New dependencies (comma-separated list of IDs, or 'none' to remove).
        """
        try:
            updates = validate_routine_update_data(
                name=name,
                routine_type=routine_type,
                repeat=repeat,
                duration_min=duration_min,
                time_str=time_str,
                deadline_time_str=deadline_time_str,
                weekdays=weekdays,
                priority=priority,
                break_duration_min=break_duration_min,
                depends_on=depends_on,
            )
        except ScheduleValidationError as e:
            raise ValueError(str(e))

        self.provider.update_routine(self.user_id, routine_id, updates)
        return f"Routine {routine_id} updated successfully."
