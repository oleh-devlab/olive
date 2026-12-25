import logging

from disnake.ext import commands

from core import cache
from core.channel_loop import PersonalChannelLoopCog
from modules.schedule_engine import run_timers, timer_due
from modules.schedule_provider import (
    ScheduleProvider,
    channels_registry,
    recalculation_limits,
    recalculation_setup_problems,
)

logger = logging.getLogger(__name__)


class ScheduleMessageLoop(PersonalChannelLoopCog):
    """
    Solves each user's schedule again when their timer comes round.

    Unlike the inflation report, a schedule goes stale on its own: time passes,
    deadlines approach and routines roll over. Each user sets whether their
    schedule is solved again on a timer and how often (`ScheduleProvider.
    recalculation_settings`), so the loop only looks, every shortest timer a
    user may set, at whose has come round (`timer_due`) -- the first look,
    as the bot starts, finding every one that is on.
    """

    registry = channels_registry
    init_event = "schedule_init"
    # Not `schedule_update`, which says the user's data changed: a tick says
    # only that time has passed, and so has to force a new solve where a data
    # change can be answered from the last one when nothing actually changed.
    update_event = "schedule_tick"

    async def cog_load(self):
        # The timers run only while this loop does: blacklisted, there are none
        # to come round, whatever a user set, and the schedule says so. Set as
        # it is loaded rather than made, the same moment `update_interval`
        # finds it (`get_cog`), so a cog made and never added runs none.
        run_timers(True)

    def cog_unload(self):
        super().cog_unload()
        run_timers(False)

    def interval(self) -> float:
        """Every shortest timer a user may set, as the provider keeps it: `schedule_min_recalculate_seconds`."""
        return recalculation_limits()["recalculate_every_seconds"]["min"]

    async def prepare(self):
        """Map the tasks channels to their owners, for the cogs listening there."""
        for problem in recalculation_setup_problems():
            logger.warning(problem)
        for user_id, tasks_channel_id in self.registry.iter_management_channels():
            cache.tasks_channels[tasks_channel_id] = user_id

    def due(self, owner_id: int, entry: dict) -> bool:
        # A timer comes round at the tick nearest to it, not the first one after:
        # a solve is stamped a moment after the tick that set it going, so a timer
        # of whole ticks would otherwise always wait one more.
        return timer_due(owner_id, slack_seconds=self.main_loop.seconds / 2, stored=entry)


def update_interval(bot: commands.Bot, user_id: int) -> float | None:
    """How often the user's schedule is solved again on its own, in seconds.

    None when it is not: their timer is off, or the loop is not loaded --
    then nothing solves again on its own, whatever they set.
    """
    if bot.get_cog(ScheduleMessageLoop.__cog_name__) is None:
        return None
    chosen = ScheduleProvider().recalculation_settings(user_id)
    return float(chosen["recalculate_every_seconds"]) if chosen["recalculate_on_timer"] else None


def setup(bot: commands.Bot) -> None:
    bot.add_cog(ScheduleMessageLoop(bot))
