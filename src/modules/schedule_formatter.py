"""The schedule as one flat block of text, for the agent to read.

The reader's own view is not built here: the cog asks the engine for a solve,
`schedule_timeline` for the days, and `schedule_pagination` for the pages.
"""

from modules.schedule_engine import get_solved_schedule
from modules.schedule_models import NOT_CALCULATED
from modules.schedule_timeline import group_into_days

NO_ITEMS_TEXT = (
    "You don't have any tasks or routines yet. Use `/task add` or `/routine add_flexible` to add your first items.\n"
)

# The agent is told what the user is shown: a schedule is recalculated after
# changes only if they chose so, and it must not take an old one for the
# outcome of what it just changed.
NOT_CALCULATED_TEXT = (
    "The schedule has not been calculated since the bot started: the user has it recalculated neither on a timer "
    "nor after changes. They can calculate it with the Refresh button under their schedule message.\n"
)
OUTDATED_EMPTY_TEXT = "Nothing was planned when the schedule was last calculated.\n"
OUTDATED_NOTE = (
    "NOTE: the user's tasks, routines, time blocks or solver settings changed after this schedule was calculated, "
    "and it is not recalculated after changes: what is below does not show them. The user can recalculate it "
    "with the Refresh button under their schedule message."
)


async def get_schedule(client_ID: int) -> str:
    """Returns a full formatted schedule string for the agent."""
    schedule = await get_solved_schedule(client_ID)
    if schedule.status == NOT_CALCULATED:
        return NOT_CALCULATED_TEXT

    days = group_into_days(schedule.items)

    if not days:
        # Not "no tasks": what was added since is just what it does not show.
        return f"{OUTDATED_NOTE}\n\n{OUTDATED_EMPTY_TEXT}" if schedule.outdated else NO_ITEMS_TEXT

    flat_lines = [OUTDATED_NOTE, ""] if schedule.outdated else []
    for day in days:
        flat_lines.append(f"=== {day.date_str} ({day.weekday}) ===")
        flat_lines.extend(day.blocks)
        flat_lines.append("")  # Empty line between days

    return "\n".join(flat_lines)
