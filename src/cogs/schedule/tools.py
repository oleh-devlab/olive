import logging

import disnake
import settings
from disnake.ext import commands

from core import cache, utils
from core.personal_channels import ChannelSetupError, create_channel_pair
from modules import schd_item_formatters
from modules.schedule_exceptions import ScheduleItemNotFoundError, ScheduleValidationError
from modules.schedule_models import REPEAT_ONCE, REPEAT_WEEKLY, TIMEBLOCK_REPEATS
from modules.schedule_provider import ScheduleProvider, recalculation_limits
from modules.schedule_validators import (
    validate_routine_creation_data,
    validate_routine_update_data,
    validate_skip_routine_data,
    validate_task_creation_data,
    validate_task_update_data,
    validate_timeblock_creation_data,
    validate_timeblock_update_data,
)

logger = logging.getLogger(__name__)

# We can instantiate the provider here.
provider = ScheduleProvider()
phrases_cmd = utils.get_phrases().get("schedule_cmd", {})


class AutoSchedule(commands.Cog):
    def __init__(self, bot):
        self.bot = bot

    def redraw_schedule(self, user_id: int):
        """Tells the user's schedule message their data changed, after any write.

        The commands are used in the tasks channel; the message lives in the
        schedule one, so the update has to be aimed there. It is solved again
        if the user has it recalculated after changes, else marked as out of
        date -- and a write that changed nothing a solve reads changes nothing.
        """
        schedule_channel_id = provider.get_schedule_channel_id(user_id)
        if schedule_channel_id:
            self.bot.dispatch("schedule_update", schedule_channel_id)

    @commands.slash_command(test_guilds=settings.guilds, description=phrases_cmd.get("cmd_task_desc", "Manage tasks"))
    async def task(self, inter: disnake.ApplicationCommandInteraction):
        pass

    @task.sub_command(name="add", description=phrases_cmd.get("cmd_task_add_desc", "Add a new task"))
    async def task_add(
        self,
        inter: disnake.ApplicationCommandInteraction,
        name: str = commands.Param(description=phrases_cmd.get("param_name", "Name")),
        duration_min: int = commands.Param(description=phrases_cmd.get("param_duration_min", "Duration (min)")),
        description: str = commands.Param(default="", description=phrases_cmd.get("param_description", "Description")),
        priority: int = commands.Param(
            default=getattr(settings, "schedule_default_priority", 1),
            description=phrases_cmd.get("param_priority", "Priority (0-10)"),
        ),
        max_chunk_duration_min: int = commands.Param(
            default=getattr(settings, "schedule_default_max_chunk_min", 45),
            description=phrases_cmd.get("param_max_chunk", "Max session (min)"),
        ),
        break_duration_min: int = commands.Param(
            default=getattr(settings, "schedule_default_break_min", 15),
            description=phrases_cmd.get("param_break", "Break between sessions (min)"),
        ),
        min_chunk_duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_min_chunk", "Min session (min)")
        ),
        deadline: str = commands.Param(
            default=None, description=phrases_cmd.get("param_deadline", "Deadline (DD.MM.YYYY HH:MM)")
        ),
        depends_on: str = commands.Param(
            default=None, description=phrases_cmd.get("param_depends", "Dependencies (comma-separated IDs)")
        ),
    ):
        await inter.response.defer(ephemeral=True)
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
            new_id = provider.add_task(inter.author.id, new_task)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Task '{name}' added successfully with ID {new_id}.")
        except ScheduleValidationError as e:
            await inter.edit_original_response(str(e))
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @task.sub_command(name="remove", description=phrases_cmd.get("cmd_task_remove_desc", "Remove a task by ID"))
    async def task_remove(
        self,
        inter: disnake.ApplicationCommandInteraction,
        task_id: int = commands.Param(description=phrases_cmd.get("param_task_id", "Task ID")),
    ):
        await inter.response.defer(ephemeral=True)
        removed = provider.remove_task(inter.author.id, task_id)
        self.redraw_schedule(inter.author.id)
        if removed:
            await inter.edit_original_response(f"Task {task_id} removed successfully.")
        else:
            await inter.edit_original_response(f"Task {task_id} not found.")

    @task.sub_command(name="list", description=phrases_cmd.get("cmd_task_list_desc", "List all current tasks"))
    async def task_list(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        tasks = provider.list_tasks(inter.author.id)
        if not tasks:
            await inter.edit_original_response("No tasks found.")
            return

        formatted = schd_item_formatters.format_task_list(tasks, schd_item_formatters.DISCORD)
        await utils.send_long_message(inter.channel, formatted)
        await inter.edit_original_response("Tasks listed above.")

    @task.sub_command(name="spend", description=phrases_cmd.get("cmd_task_spend_desc", "Mark time spent on a task"))
    async def task_spend(
        self,
        inter: disnake.ApplicationCommandInteraction,
        task_id: int = commands.Param(description=phrases_cmd.get("param_task_id", "Task ID")),
        minutes: int = commands.Param(description=phrases_cmd.get("param_spend_minutes", "Minutes spent")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            is_completed, remaining = provider.spend_task_time(inter.author.id, task_id, minutes)
            self.redraw_schedule(inter.author.id)
            if is_completed:
                await inter.edit_original_response(
                    f"Subtracted {minutes} min. Task fully completed and moved to history!"
                )
            else:
                await inter.edit_original_response(f"Subtracted {minutes} min. Remaining duration: {remaining} min.")
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @task.sub_command(
        name="edit", description=phrases_cmd.get("cmd_task_edit_desc", "Edit specific fields of an existing task")
    )
    async def task_edit(
        self,
        inter: disnake.ApplicationCommandInteraction,
        task_id: int = commands.Param(description=phrases_cmd.get("param_task_id", "Task ID")),
        name: str = commands.Param(default=None, description=phrases_cmd.get("param_name", "Name")),
        duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_duration_min", "Duration (min)")
        ),
        description: str = commands.Param(
            default=None, description=phrases_cmd.get("param_description", "Description")
        ),
        priority: int = commands.Param(default=None, description=phrases_cmd.get("param_priority", "Priority")),
        max_chunk_duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_max_chunk", "Max session (min)")
        ),
        break_duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_break", "Break between sessions (min)")
        ),
        min_chunk_duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_min_chunk", "Min chunk (min)")
        ),
        deadline: str = commands.Param(
            default=None, description=phrases_cmd.get("param_deadline", "Deadline (DD.MM.YYYY HH:MM)")
        ),
        depends_on: str = commands.Param(default=None, description=phrases_cmd.get("param_depends", "Dependencies")),
    ):
        await inter.response.defer(ephemeral=True)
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

            provider.update_task(inter.author.id, task_id, updates)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Task {task_id} updated successfully.")
        except ScheduleItemNotFoundError:
            await inter.edit_original_response(f"Task {task_id} not found.")
        except ScheduleValidationError as e:
            await inter.edit_original_response(str(e))
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @task.sub_command(
        name="info", description=phrases_cmd.get("cmd_task_info_desc", "View detailed information about a task")
    )
    async def task_info(
        self,
        inter: disnake.ApplicationCommandInteraction,
        task_id: int = commands.Param(description=phrases_cmd.get("param_task_id", "Task ID")),
    ):
        await inter.response.defer(ephemeral=True)
        task = provider.get_task(inter.author.id, task_id)
        if not task:
            await inter.edit_original_response(f"Task {task_id} not found.")
            return

        formatted = schd_item_formatters.format_task_info(task, schd_item_formatters.DISCORD)
        await inter.edit_original_response(formatted)

    @task.sub_command(name="history", description=phrases_cmd.get("cmd_task_history_desc", "List completed tasks"))
    async def task_history(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        tasks = provider.list_completed_tasks(inter.author.id)
        if not tasks:
            await inter.edit_original_response("No completed tasks found in history.")
            return

        formatted = schd_item_formatters.format_completed_task_list(tasks, schd_item_formatters.DISCORD)
        await utils.send_long_message(inter.channel, formatted)
        await inter.edit_original_response("History listed above.")

    @task.sub_command(
        name="clear_history",
        description=phrases_cmd.get("cmd_task_clear_history_desc", "Clear all completed tasks from history"),
    )
    async def task_clear_history(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        count = provider.clear_completed_tasks(inter.author.id)
        self.redraw_schedule(inter.author.id)
        if count > 0:
            await inter.edit_original_response(f"Successfully cleared {count} completed tasks from history.")
        else:
            await inter.edit_original_response("Your task history is already empty.")

    @commands.slash_command(
        test_guilds=settings.guilds, description=phrases_cmd.get("cmd_timeblock_desc", "Manage time blocks")
    )
    async def timeblock(self, inter: disnake.ApplicationCommandInteraction):
        pass

    @timeblock.sub_command(name="add", description=phrases_cmd.get("cmd_timeblock_add_desc", "Add a new time block"))
    async def timeblock_add(
        self,
        inter: disnake.ApplicationCommandInteraction,
        start_time: str = commands.Param(
            description=phrases_cmd.get("param_start_time", "Start: HH:MM, or DD.MM.YYYY HH:MM for a given day")
        ),
        end_time: str = commands.Param(
            description=phrases_cmd.get("param_end_time", "End: HH:MM, or DD.MM.YYYY HH:MM for a given day")
        ),
        repeat: str = commands.Param(
            default=REPEAT_ONCE,
            choices=list(TIMEBLOCK_REPEATS),
            description=phrases_cmd.get("param_repeat_block", "Repeat (once/daily/weekly)"),
        ),
        weekdays: str = commands.Param(
            default=None, description=phrases_cmd.get("param_weekdays", "Weekdays (0=Mon..6=Sun, e.g. 0,2,4)")
        ),
        name: str = commands.Param(default="", description=phrases_cmd.get("param_timeblock_name", "Name")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            wd_list = None
            if weekdays:
                # Naming days is what makes a block weekly, the same way it does
                # for a routine above -- the choice need not be stated twice.
                repeat = REPEAT_WEEKLY
                wd_list = [int(x.strip()) for x in weekdays.split(",") if x.strip().isdigit()]

            block = validate_timeblock_creation_data(start_time, end_time, repeat, name, wd_list)
            provider.add_time_block(inter.author.id, block)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Timeblock added: {start_time} to {end_time}.")
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @timeblock.sub_command(
        name="edit",
        description=phrases_cmd.get("cmd_timeblock_edit_desc", "Edit specific fields of an existing time block"),
    )
    async def timeblock_edit(
        self,
        inter: disnake.ApplicationCommandInteraction,
        block_id: int = commands.Param(description=phrases_cmd.get("param_timeblock_id", "ID of the timeblock")),
        start_time: str = commands.Param(
            default=None,
            description=phrases_cmd.get("param_start_time", "Start: HH:MM, or DD.MM.YYYY HH:MM for a given day"),
        ),
        end_time: str = commands.Param(
            default=None,
            description=phrases_cmd.get("param_end_time", "End: HH:MM, or DD.MM.YYYY HH:MM for a given day"),
        ),
        repeat: str = commands.Param(
            default=None,
            choices=list(TIMEBLOCK_REPEATS),
            description=phrases_cmd.get("param_repeat_block", "Repeat (once/daily/weekly)"),
        ),
        weekdays: str = commands.Param(
            default=None, description=phrases_cmd.get("param_weekdays", "Weekdays (0=Mon..6=Sun, e.g. 0,2,4)")
        ),
        name: str = commands.Param(default=None, description=phrases_cmd.get("param_timeblock_name", "Name")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            block = provider.get_time_block(inter.author.id, block_id)
            if not block:
                return await inter.edit_original_response(f"Invalid timeblock ID: {block_id}.")

            wd_list = None
            if weekdays:
                wd_list = [int(x.strip()) for x in weekdays.split(",") if x.strip().isdigit()]

            updates = validate_timeblock_update_data(block, start_time, end_time, repeat, name, wd_list)
            if not updates:
                return await inter.edit_original_response("Nothing to change: name at least one field to edit.")

            provider.update_time_block(inter.author.id, block_id, updates)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Timeblock {block_id} updated.")
        except ScheduleValidationError as e:
            await inter.edit_original_response(str(e))
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @timeblock.sub_command(
        name="remove", description=phrases_cmd.get("cmd_timeblock_remove_desc", "Remove a time block by ID")
    )
    async def timeblock_remove(
        self,
        inter: disnake.ApplicationCommandInteraction,
        block_id: int = commands.Param(description=phrases_cmd.get("param_timeblock_id", "ID of the timeblock")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            success = provider.remove_time_block(inter.author.id, block_id)
            self.redraw_schedule(inter.author.id)
            if success:
                await inter.edit_original_response(f"Timeblock {block_id} removed.")
            else:
                await inter.edit_original_response(f"Invalid timeblock ID: {block_id}.")
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @timeblock.sub_command(name="list", description=phrases_cmd.get("cmd_timeblock_list_desc", "List all time blocks"))
    async def timeblock_list(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        blocks = provider.list_time_blocks(inter.author.id)
        if not blocks:
            await inter.edit_original_response("No time blocks found.")
            return

        formatted = schd_item_formatters.format_timeblock_list(blocks, schd_item_formatters.DISCORD)
        await utils.send_long_message(inter.channel, formatted)
        await inter.edit_original_response("Time blocks listed above.")

    @commands.slash_command(
        test_guilds=settings.guilds, description=phrases_cmd.get("cmd_routine_desc", "Manage routines")
    )
    async def routine(self, inter: disnake.ApplicationCommandInteraction):
        pass

    @routine.sub_command(
        name="add_fixed",
        description=phrases_cmd.get("cmd_routine_add_fixed_desc", "Add a routine that runs at a specific time"),
    )
    async def routine_add_fixed(
        self,
        inter: disnake.ApplicationCommandInteraction,
        name: str = commands.Param(description=phrases_cmd.get("param_name", "Name")),
        time: str = commands.Param(description=phrases_cmd.get("param_time", "Time (HH:MM)")),
        duration_min: int = commands.Param(description=phrases_cmd.get("param_duration_min", "Duration (min)")),
        priority: int = commands.Param(
            default=getattr(settings, "schedule_default_priority", 1),
            description=phrases_cmd.get("param_priority", "Priority"),
        ),
        break_duration_min: int = commands.Param(
            default=getattr(settings, "schedule_default_break_min", 15),
            description=phrases_cmd.get("param_break", "Break (min)"),
        ),
        weekdays: str = commands.Param(
            default=None, description=phrases_cmd.get("param_weekdays", "Weekdays (0=Mon..6=Sun, e.g. 0,2,4)")
        ),
        depends_on: str = commands.Param(default=None, description=phrases_cmd.get("param_depends", "Dependencies")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            wd_list = None
            repeat = "daily"
            if weekdays:
                repeat = "weekly"
                wd_list = [int(x.strip()) for x in weekdays.split(",") if x.strip().isdigit()]

            r = validate_routine_creation_data(
                name=name,
                routine_type="fixed",
                repeat=repeat,
                duration_min=duration_min,
                time_str=time,
                weekdays=wd_list,
                priority=priority,
                break_duration_min=break_duration_min,
                depends_on=depends_on,
            )
            provider.add_routine(inter.author.id, r)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Fixed routine '{name}' added successfully.")
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @routine.sub_command(
        name="skip",
        description=phrases_cmd.get(
            "cmd_routine_skip_desc", "Skip a routine for today, X days, or until a specific date"
        ),
    )
    async def routine_skip(
        self,
        inter: disnake.ApplicationCommandInteraction,
        routine_id: int = commands.Param(description=phrases_cmd.get("param_routine_id", "Routine ID")),
        days: int = commands.Param(default=None, description=phrases_cmd.get("param_skip_days", "Days to skip")),
        resume_after: str = commands.Param(
            default=None, description=phrases_cmd.get("param_resume_after", "Resume date (DD.MM.YYYY)")
        ),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            resume_date = validate_skip_routine_data(days=days, resume_after=resume_after)
            success = provider.skip_routine(inter.author.id, routine_id, resume_date)
            self.redraw_schedule(inter.author.id)
            if success:
                await inter.edit_original_response(
                    f"Routine {routine_id} skipped. resume_after date set to {resume_date.strftime('%d.%m.%Y')}."
                )
            else:
                await inter.edit_original_response(f"Routine {routine_id} not found.")
        except ScheduleValidationError as e:
            await inter.edit_original_response(f"Error: {e!s}")
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @routine.sub_command(
        name="add_flexible",
        description=phrases_cmd.get(
            "cmd_routine_add_flexible_desc", "Add a routine with a flexible time until a deadline"
        ),
    )
    async def routine_add_flexible(
        self,
        inter: disnake.ApplicationCommandInteraction,
        name: str = commands.Param(description=phrases_cmd.get("param_name", "Name")),
        deadline_time: str = commands.Param(
            description=phrases_cmd.get("param_deadline_time", "Deadline time (HH:MM)")
        ),
        duration_min: int = commands.Param(description=phrases_cmd.get("param_duration_min", "Duration (min)")),
        priority: int = commands.Param(
            default=getattr(settings, "schedule_default_priority", 1),
            description=phrases_cmd.get("param_priority", "Priority"),
        ),
        break_duration_min: int = commands.Param(
            default=getattr(settings, "schedule_default_break_min", 15),
            description=phrases_cmd.get("param_break", "Break (min)"),
        ),
        weekdays: str = commands.Param(
            default=None, description=phrases_cmd.get("param_weekdays", "Weekdays (0=Mon..6=Sun, e.g. 0,2,4)")
        ),
        depends_on: str = commands.Param(default=None, description=phrases_cmd.get("param_depends", "Dependencies")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            wd_list = None
            repeat = "daily"
            if weekdays:
                repeat = "weekly"
                wd_list = [int(x.strip()) for x in weekdays.split(",") if x.strip().isdigit()]

            r = validate_routine_creation_data(
                name=name,
                routine_type="flexible",
                repeat=repeat,
                duration_min=duration_min,
                deadline_time_str=deadline_time,
                weekdays=wd_list,
                priority=priority,
                break_duration_min=break_duration_min,
                depends_on=depends_on,
            )
            provider.add_routine(inter.author.id, r)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Flexible routine '{name}' added successfully.")
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @routine.sub_command(
        name="info", description=phrases_cmd.get("cmd_routine_info_desc", "View detailed information about a routine")
    )
    async def routine_info(
        self,
        inter: disnake.ApplicationCommandInteraction,
        routine_id: int = commands.Param(description=phrases_cmd.get("param_routine_id", "Routine ID")),
    ):
        await inter.response.defer(ephemeral=True)
        routine = provider.get_routine(inter.author.id, routine_id)
        if not routine:
            await inter.edit_original_response(f"Routine {routine_id} not found.")
            return

        formatted = schd_item_formatters.format_routine_info(routine, schd_item_formatters.DISCORD)
        await inter.edit_original_response(formatted)

    @routine.sub_command(name="list", description=phrases_cmd.get("cmd_routine_list_desc", "List all routines"))
    async def routine_list(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        routines = provider.list_routines(inter.author.id)
        if not routines:
            return await inter.edit_original_response("No routines found.")

        formatted = schd_item_formatters.format_routine_list(routines, schd_item_formatters.DISCORD)
        await utils.send_long_message(inter.channel, formatted)
        await inter.edit_original_response("Routines listed above.")

    @routine.sub_command(
        name="remove", description=phrases_cmd.get("cmd_routine_remove_desc", "Remove a routine by ID")
    )
    async def routine_remove(
        self,
        inter: disnake.ApplicationCommandInteraction,
        routine_id: int = commands.Param(description=phrases_cmd.get("param_routine_id", "Routine ID")),
    ):
        await inter.response.defer(ephemeral=True)
        removed = provider.remove_routine(inter.author.id, routine_id)
        self.redraw_schedule(inter.author.id)
        if removed:
            await inter.edit_original_response(f"Routine {routine_id} removed successfully.")
        else:
            await inter.edit_original_response(f"Routine {routine_id} not found.")

    @routine.sub_command(
        name="edit", description=phrases_cmd.get("cmd_routine_edit_desc", "Edit specific fields of an existing routine")
    )
    async def routine_edit(
        self,
        inter: disnake.ApplicationCommandInteraction,
        routine_id: int = commands.Param(description=phrases_cmd.get("param_routine_id", "Routine ID")),
        name: str = commands.Param(default=None, description=phrases_cmd.get("param_name", "Name")),
        routine_type: str = commands.Param(
            default=None, choices=["fixed", "flexible"], description=phrases_cmd.get("param_routine_type", "Type")
        ),
        repeat: str = commands.Param(
            default=None, choices=["daily", "weekly"], description=phrases_cmd.get("param_repeat", "Repeat")
        ),
        duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_duration_min", "Duration (min)")
        ),
        time: str = commands.Param(default=None, description=phrases_cmd.get("param_time", "Time (HH:MM)")),
        deadline_time: str = commands.Param(
            default=None, description=phrases_cmd.get("param_deadline_time", "Deadline time (HH:MM)")
        ),
        weekdays: str = commands.Param(
            default=None, description=phrases_cmd.get("param_weekdays", "Weekdays (0=Mon..6=Sun, e.g. 0,2,4)")
        ),
        priority: int = commands.Param(default=None, description=phrases_cmd.get("param_priority", "Priority")),
        break_duration_min: int = commands.Param(
            default=None, description=phrases_cmd.get("param_break", "Break between sessions (min)")
        ),
        depends_on: str = commands.Param(default=None, description=phrases_cmd.get("param_depends", "Dependencies")),
    ):
        await inter.response.defer(ephemeral=True)
        try:
            wd_list = None
            if weekdays:
                wd_list = [int(x.strip()) for x in weekdays.split(",") if x.strip().isdigit()]

            updates = validate_routine_update_data(
                name=name,
                routine_type=routine_type,
                repeat=repeat,
                duration_min=duration_min,
                time_str=time,
                deadline_time_str=deadline_time,
                weekdays=wd_list,
                priority=priority,
                break_duration_min=break_duration_min,
                depends_on=depends_on,
            )

            provider.update_routine(inter.author.id, routine_id, updates)
            self.redraw_schedule(inter.author.id)
            await inter.edit_original_response(f"Routine {routine_id} updated successfully.")
        except ScheduleItemNotFoundError:
            await inter.edit_original_response(f"Routine {routine_id} not found.")
        except ScheduleValidationError as e:
            await inter.edit_original_response(str(e))
        except Exception as e:
            await inter.edit_original_response(f"Error: {e!s}")

    @commands.slash_command(
        name="schedule_channel",
        description=phrases_cmd.get("cmd_schedule_channel_desc", "Manage personal schedule channels"),
        test_guilds=settings.guilds,
    )
    async def schedule_channel(self, inter: disnake.ApplicationCommandInteraction):
        pass

    @schedule_channel.sub_command(
        name="create",
        description=phrases_cmd.get("cmd_schedule_channel_create_desc", "Create a personal schedule channels"),
    )
    async def schedule_channel_create(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        phrases = utils.get_phrases(inter.guild.id if inter.guild else None).get("schedule", {})

        try:
            schedule_channel, tasks_channel = await create_channel_pair(
                inter,
                registry=provider.channels,
                categories=getattr(settings, "schedule_categories", {}),
                max_per_guild=getattr(settings, "schedule_max_channels_per_guild", 3),
                display_name=f"schedule-{inter.author.display_name}",
                management_name=f"tasks-{inter.author.display_name}",
                reason="Automatic creation of schedule channels",
            )
        except ChannelSetupError as e:
            await inter.edit_original_response(e.text(phrases))
            return

        cache.tasks_channels[tasks_channel.id] = inter.author.id

        # Initialize channel in the loop via event dispatch
        self.bot.dispatch("schedule_init", schedule_channel, inter.author.id)

        msg_created = phrases.get(
            "channel_created",
            "Channels successfully created:\n- Schedule {schedule_channel}\n- Tasks {tasks_channel}",
        ).format(schedule_channel=schedule_channel.mention, tasks_channel=tasks_channel.mention)
        await inter.edit_original_response(msg_created)

        warning_msg = phrases.get(
            "privacy_warning",
            "{user_mention}, please note: view commands (such as `/task list` or `/routine list`) are not ephemeral (private). Their results will be visible to all participants in the channel where you use them. If privacy is important to you, use them only in this private channel.",
        ).format(user_mention=f"<@{inter.author.id}>")
        await tasks_channel.send(warning_msg)

    @schedule_channel.sub_command(
        name="delete",
        description=phrases_cmd.get("cmd_schedule_channel_delete_desc", "Delete your schedule channels"),
    )
    async def schedule_channel_delete(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        phrases = utils.get_phrases(inter.guild.id if inter.guild else None).get("schedule", {})

        removed = provider.channels.remove(inter.author.id)
        if not removed:
            await inter.edit_original_response(phrases.get("no_channels", "You do not have schedule channels."))
            return

        schedule_channel_id = provider.channels.display_channel_id(removed)
        tasks_channel_id = removed.get("tasks_channel_id")

        cache.channel_states.pop(schedule_channel_id, None)
        cache.tasks_channels.pop(tasks_channel_id, None)

        # Tasks, routines and time blocks stay on disk; only the channels go.
        await inter.edit_original_response(
            phrases.get("channels_deleted", "Your schedule channels are being deleted. Your tasks are kept.")
        )

        for channel_id in (schedule_channel_id, tasks_channel_id):
            if not channel_id:
                continue
            try:
                channel = await self.bot.get_or_fetch_channel(channel_id)
                if channel:
                    await channel.delete(reason="Schedule channels removed by their owner")
            except Exception as e:
                logger.warning(f"Could not delete schedule channel {channel_id}: {e}")

    @schedule_channel.sub_command(
        name="settings",
        description=phrases_cmd.get("cmd_schedule_channel_settings_desc", "Set personal schedule configuration"),
    )
    async def schedule_channel_settings(
        self,
        inter: disnake.ApplicationCommandInteraction,
        planning_days: int = commands.Param(
            default=None, description=phrases_cmd.get("param_planning_days", "Planning horizon (days)")
        ),
        priority_threshold: int = commands.Param(
            default=None, description=phrases_cmd.get("param_priority_threshold", "Priority threshold")
        ),
        packer_timeout: float = commands.Param(
            default=None, description=phrases_cmd.get("param_packer_timeout", "Packer timeout")
        ),
        gravity_timeout: float = commands.Param(
            default=None, description=phrases_cmd.get("param_gravity_timeout", "Gravity timeout")
        ),
        step_minutes: int = commands.Param(
            default=None,
            description=phrases_cmd.get(
                "param_step_minutes", "Time step in minutes (higher values increase probability of errors/inaccuracy)"
            ),
            choices=getattr(settings, "schedule_allowed_step_minutes", [1, 5, 15]),
        ),
    ):
        await inter.response.defer(ephemeral=True)

        # Every rule a setting keeps is the provider's, for the web page too.
        changes = {
            name: value
            for name, value in (
                ("planning_days", planning_days),
                ("priority_threshold", priority_threshold),
                ("packer_timeout", packer_timeout),
                ("gravity_timeout", gravity_timeout),
                ("step_minutes", step_minutes),
            )
            if value is not None
        }
        if not changes:
            return await inter.edit_original_response("Please provide at least one setting to update.")
        try:
            success = provider.update_schedule_settings(inter.author.id, changes)
        except ScheduleValidationError as e:
            return await inter.edit_original_response(str(e))
        if success:
            msg = "Schedule settings updated:\n"
            if planning_days is not None:
                msg += f"- Planning horizon: {planning_days} days\n"
            if priority_threshold is not None:
                msg += f"- Priority threshold: {priority_threshold}\n"
            if packer_timeout is not None:
                msg += f"- Packer timeout: {packer_timeout}s\n"
            if gravity_timeout is not None:
                msg += f"- Gravity timeout: {gravity_timeout}s\n"
            if step_minutes is not None:
                msg += f"- Time step: {step_minutes} min\n"
            await inter.edit_original_response(msg)

            self.redraw_schedule(inter.author.id)
        else:
            await inter.edit_original_response(
                "You don't have a schedule channel yet. Please use `/schedule_channel create` first."
            )

    @schedule_channel.sub_command(
        name="recalculation",
        description=phrases_cmd.get(
            "cmd_schedule_channel_recalculation_desc", "When your schedule is recalculated on its own"
        ),
    )
    async def schedule_channel_recalculation(
        self,
        inter: disnake.ApplicationCommandInteraction,
        after_changes: bool = commands.Param(
            default=None,
            description=phrases_cmd.get(
                "param_recalculate_on_change", "Recalculate as soon as tasks, routines, blocks or settings change"
            ),
        ),
        on_timer: bool = commands.Param(
            default=None,
            description=phrases_cmd.get(
                "param_recalculate_on_timer", "Recalculate when the bot starts and every so many seconds"
            ),
        ),
        every_seconds: int = commands.Param(
            default=None,
            description=phrases_cmd.get("param_recalculate_every_seconds", "How often the timer recalculates (s)"),
            # Offered within the operator's limits, as Discord registers it at the
            # start; the provider still judges, should they move since.
            min_value=recalculation_limits()["recalculate_every_seconds"]["min"],
            max_value=recalculation_limits()["recalculate_every_seconds"]["max"],
        ),
    ):
        await inter.response.defer(ephemeral=True)
        no_channel = "You don't have a schedule channel yet. Please use `/schedule_channel create` first."
        if provider.channels.get(inter.author.id) is None:
            return await inter.edit_original_response(no_channel)

        # Every rule they keep is the provider's, for the web page too.
        changes = {
            name: value
            for name, value in (
                ("recalculate_on_change", after_changes),
                ("recalculate_on_timer", on_timer),
                ("recalculate_every_seconds", every_seconds),
            )
            if value is not None
        }
        if changes:
            try:
                success = provider.update_recalculation_settings(inter.author.id, changes)
            except ScheduleValidationError as e:
                return await inter.edit_original_response(str(e))
            if not success:
                return await inter.edit_original_response(no_channel)
            # The message says how often it is solved again, and one turned on
            # may solve it now.
            self.redraw_schedule(inter.author.id)

        # Asked with nothing to set, it says what is set.
        chosen = provider.recalculation_settings(inter.author.id)
        # The length is said with the timer off too: it may just have been set.
        every = chosen["recalculate_every_seconds"]
        timer = f"every {every} s" if chosen["recalculate_on_timer"] else f"off (every {every} s when on)"
        await inter.edit_original_response(
            ("Recalculation settings updated:\n" if changes else "Recalculation settings:\n")
            + f"- After changes: {'on' if chosen['recalculate_on_change'] else 'off'}\n"
            + f"- On a timer (and when the bot starts): {timer}\n"
            + "The Refresh button under the schedule recalculates it whenever you ask."
        )

    @schedule_channel.sub_command(
        name="web",
        description=phrases_cmd.get("cmd_schedule_channel_web_desc", "Link to edit your schedule in a browser"),
    )
    async def schedule_channel_web(self, inter: disnake.ApplicationCommandInteraction):
        await inter.response.defer(ephemeral=True)
        phrases = utils.get_phrases(inter.guild.id if inter.guild else None).get("schedule", {})

        base_url = getattr(settings, "schedule_web_base_url", "")
        if not base_url:
            await inter.edit_original_response(
                phrases.get("web_disabled", "The web editor is not enabled on this bot.")
            )
            return

        if provider.channels.get(inter.author.id) is None:
            await inter.edit_original_response(
                phrases.get(
                    "web_no_channel",
                    "The web editor opens your schedule, so create one first with `/schedule_channel create`.",
                )
            )
            return

        await inter.edit_original_response(
            utils.format_phrase(phrases, "web_link", "Edit your schedule here: {url}", url=base_url.rstrip("/") + "/")
        )


def setup(bot):
    bot.add_cog(AutoSchedule(bot))
