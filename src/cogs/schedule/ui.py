import logging
from collections.abc import Callable
from datetime import date as date_type
from datetime import datetime

import disnake
from disnake.ext import commands

from cogs.schedule.loop import update_interval
from core import cache
from core.paged_message import Page, PageSource, PaginationView, blank_buttons, ensure_controller
from core.time_utils import tz
from core.utils import get_phrases
from modules.schedule_engine import get_solved_schedule
from modules.schedule_models import NOT_CALCULATED, SolvedSchedule
from modules.schedule_pagination import (
    MESSAGE_LIMIT,
    SchedulePage,
    build_notes,
    frame_cost,
    page_char_limit,
    paginate_days,
    trim_to_whole_lines,
)
from modules.schedule_provider import ScheduleProvider
from modules.schedule_timeline import group_into_days

logger = logging.getLogger(__name__)

provider = ScheduleProvider()

# A view holds 25 components: five pager buttons plus the "Skip rout.:" label
# leave room for nineteen routines. How many of those a build actually draws is
# what its busiest day needs — see `build_pages()`.
MAX_SKIP_BUTTONS = 19

SKIP_PREFIX = "schedule_skip_"
BLANK_PREFIX = "schedule_blank_"

DEFAULT_PAGE_FORMAT = (
    "`{formatted_time} UTC+2` | `Calculated in {perf_time:.4f}s`\n"
    "`Status: {status_text}`\n"
    "`The minimum planning horizon is {planning_days} days.`\n"
    "*(Auto-updates every {update_mins} min)*\n\n"
    "**Schedule (Page {current_page}/{max_pages}):**\n```text\n{page_content}\n```"
)
NO_ITEMS_TEXT = (
    "You don't have any tasks or routines yet. " "Use `/task add` or `/routine add_flexible` to add your first items."
)
NOT_CALCULATED_TEXT = (
    "Your schedule has not been calculated since the bot started: it is not recalculated on a timer. "
    "Press Refresh below to calculate it."
)
OUTDATED_NOTE = "\n**Your data changed after this calculation.** Press Refresh below to recalculate."


class SchedulePageSource(PageSource):
    """
    Pages of one user's computed schedule.

    Building a page can mean running the CP-SAT solver — whenever the user's
    data has changed since the last solve, or a solve is forced — which is why
    the controller refuses to start a second build while one is in flight.
    """

    # Both strings are load-bearing: `message_type` finds the existing message in
    # `webhooks_config.json`, `view_prefix` is the pager's custom_id prefix.
    message_type = "schedule"
    view_prefix = "schedule"
    phrases_section = "schedule"

    def __init__(self, update_interval: Callable[[int], float | None] = lambda user_id: None):
        # How often the user's schedule is solved again on its own, in seconds,
        # asked each time a page is drawn: None while nothing does.
        self.update_interval = update_interval

    def phrases(self, guild_id: int | None) -> dict:
        return get_phrases(guild_id).get(self.phrases_section, {})

    async def build_pages(self, user_id: int, guild_id: int | None, force: bool = False) -> list[Page]:
        schedule = await get_solved_schedule(user_id, force=force)
        phrases = self.phrases(guild_id)

        # What a page can hold is what Discord's limit leaves once the frame
        # around it is paid for — priced by rendering that frame empty.
        update_seconds = self.update_interval(user_id)
        cost = frame_cost(self._render(phrases, "", 1, 1, schedule, update_seconds), self.header(guild_id))
        notes = build_notes(schedule.skipped_task_ids, schedule.skipped_routines, cost)

        days = group_into_days(schedule.items)
        schedule_pages = paginate_days(days, page_char_limit(cost + len(notes))) or [
            SchedulePage(
                content=(
                    phrases.get("not_calculated_text", NOT_CALCULATED_TEXT)
                    if schedule.status == NOT_CALCULATED
                    else NO_ITEMS_TEXT
                )
            )
        ]

        # Every page draws the same number of skip buttons — what the busiest
        # day of this build needs — so the block keeps its height as the reader
        # turns the pages. A schedule holding no routines draws none at all.
        skip_slots = min(MAX_SKIP_BUTTONS, max((len(page.routine_ids) for page in schedule_pages), default=0))

        return [
            Page(
                content=self._render(
                    phrases, schedule_page.content, index + 1, len(schedule_pages), schedule, update_seconds, notes
                ),
                meta={
                    "routine_ids": schedule_page.routine_ids,
                    "date": schedule_page.date,
                    "skip_slots": skip_slots,
                },
            )
            for index, schedule_page in enumerate(schedule_pages)
        ]

    def _render(
        self,
        phrases: dict,
        body: str,
        current_page: int,
        max_pages: int,
        schedule: SolvedSchedule,
        update_seconds: float | None,
        notes: str = "",
    ) -> str:
        """One page's message text. Called with an empty body to price the frame."""

        # The time the schedule was solved, not shown: a page built from the last
        # solve would otherwise claim to be newer than it is.
        computed_at = schedule.computed_at or datetime.now(tz)

        content = phrases.get("schedule_page_format", DEFAULT_PAGE_FORMAT).format(
            formatted_time=computed_at.strftime("%d.%m.%Y %H:%M:%S"),
            current_page=current_page,
            max_pages=max_pages,
            page_content=body,
            planning_days=schedule.planning_days,
            perf_time=schedule.solve_time,
            status_text=schedule.status,
            update_mins=str(round(update_seconds / 60)) if update_seconds else "N/A",
        )

        content += notes

        # Below the rest, where it is read after the schedule it is about: what
        # is shown is not what the user's data now holds.
        if schedule.outdated:
            content += phrases.get("outdated_note", OUTDATED_NOTE)

        # Only an over-long frame can get here — the body was measured against
        # it. Discord would refuse the edit outright and leave the channel on a
        # stale schedule, so the frame loses its tail instead.
        if len(content) > MESSAGE_LIMIT:
            logger.warning(
                "A schedule page is %s characters over Discord's limit; trimming it. "
                "Check `schedule_page_format` in phrases.json.",
                len(content) - MESSAGE_LIMIT,
            )
            content = trim_to_whole_lines(content)

        return content

    def welcome_text(self, guild_id: int | None) -> str:
        return self.phrases(guild_id).get("welcome_message", "Initializing schedule...")

    def error_page(self, guild_id: int | None, error: Exception) -> Page:
        return Page(content=f"Error fetching schedule: {error}")

    def extra_components(self, page: Page, page_index: int, guild_id: int | None) -> list[disnake.ui.Item]:
        """One button per routine on this page, to skip it for that day.

        Every page spends the same number of slots — `skip_slots`, what the
        busiest day of this build needs — blanking the ones its own routines do
        not fill. Days hold different numbers of routines, and a block that
        shrank would drag the pager up the message, out from under the reader's
        cursor, as they turn the pages. No routines anywhere means no slots and
        no label: there would be nothing to skip.
        """
        page_date = page.meta.get("date")
        slots = page.meta.get("skip_slots", 0)

        if page_date is None or not slots:
            return []

        date_str = page_date.isoformat()
        routine_ids = sorted(page.meta.get("routine_ids") or set())[:slots]

        items: list[disnake.ui.Item] = [
            disnake.ui.Button(
                label="Skip rout.:",
                style=disnake.ButtonStyle.secondary,
                custom_id="schedule_skip_label",
                disabled=True,
            )
        ]
        items.extend(
            disnake.ui.Button(
                label=f"ID {routine_id}",
                style=disnake.ButtonStyle.secondary,
                custom_id=f"{SKIP_PREFIX}{routine_id}_{date_str}",
            )
            for routine_id in routine_ids
        )
        items.extend(blank_buttons(slots - len(routine_ids), BLANK_PREFIX))

        return items


class ScheduleUI(commands.Cog):
    def __init__(self, bot):
        self.bot = bot
        self.source = SchedulePageSource(update_interval=lambda user_id: update_interval(bot, user_id))

    async def cog_load(self):
        # Persistent view: the pager keeps working across restarts. The skip
        # buttons cannot be registered this way — their custom_ids carry a
        # routine id and a date — so they go through the listener below.
        self.bot.add_view(PaginationView.for_source(SchedulePageSource))

    @commands.Cog.listener("on_button_click")
    async def handle_skip_button(self, interaction: disnake.MessageInteraction):
        custom_id = interaction.data.custom_id
        if not custom_id.startswith(SKIP_PREFIX):
            return

        # "schedule_skip_{routine_id}_{YYYY-MM-DD}"
        parts = custom_id.removeprefix(SKIP_PREFIX).split("_", 1)
        if len(parts) != 2:
            return

        try:
            routine_id = int(parts[0])
            resume_after_date = date_type.fromisoformat(parts[1])
        except (ValueError, IndexError):
            return

        controller = cache.channel_states.get(interaction.channel_id)
        if not controller:
            await interaction.response.send_message("State not found, wait for update.", ephemeral=True)
            return

        try:
            await interaction.response.defer()
        except Exception as e:
            logger.debug("Failed to defer skip-routine interaction: %s", e)

        user_id = controller.user_id
        current_routine = provider.get_routine(user_id, routine_id)
        if not current_routine:
            await self.send_followup(interaction, f"Routine {routine_id} not found.")
            return

        current_resume = getattr(current_routine, "resume_after", None)
        if current_resume and current_resume > resume_after_date:
            logger.info(
                f"[User {user_id}] Routine {routine_id} skip ignored in UI: "
                f"current resume_after ({current_resume}) is later than requested ({resume_after_date})"
            )
            await self.send_followup(
                interaction, f"Routine is already skipped until {current_resume.strftime('%d.%m.%Y')}."
            )
            return

        provider.skip_routine(user_id, routine_id, resume_after_date)

        current_view = controller.last_view
        if not current_view:
            await self.send_followup(interaction, "View state not found, wait for update.")
            return

        # The button that was just used is greyed out at once, so it cannot be
        # pressed twice while the message is redrawn as of any change: solved
        # again if the user's schedule is recalculated after changes, else
        # marked as out of date.
        for child in current_view.children:
            if getattr(child, "custom_id", None) == custom_id:
                child.disabled = True
                break

        try:
            await interaction.edit_original_response(view=current_view)
            await interaction.followup.send(f"Routine {routine_id} skipped.", ephemeral=True)
        except Exception as e:
            logger.debug("Failed to update message after skipping a routine: %s", e)

        self.bot.dispatch("schedule_update", interaction.channel_id)

    async def send_followup(self, interaction: disnake.MessageInteraction, text: str):
        try:
            await interaction.followup.send(text, ephemeral=True)
        except Exception as e:
            logger.debug("Failed to send followup '%s': %s", text, e)

    @commands.Cog.listener("on_schedule_update")
    async def handle_schedule_update(self, channel_id: int):
        """The user's data changed: the next build solves again only if it has to."""
        await self.rebuild(channel_id, force=False)

    @commands.Cog.listener("on_schedule_tick")
    async def handle_schedule_tick(self, channel_id: int):
        """Time has moved on, which the data cannot show: solve again regardless."""
        await self.rebuild(channel_id, force=True)

    async def rebuild(self, channel_id: int, force: bool):
        controller = cache.channel_states.get(channel_id)
        if not controller:
            logger.debug("No controller for channel %s yet; skipping update.", channel_id)
            return

        await controller.refresh(rebuild=True, force=force)

    @commands.Cog.listener("on_schedule_init")
    async def handle_schedule_init(self, channel: disnake.TextChannel, user_id: int):
        await ensure_controller(self.bot, channel.id, user_id, self.source)


def setup(bot):
    bot.add_cog(ScheduleUI(bot))
