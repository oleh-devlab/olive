"""Tests for the schedule message the cog builds: its pages, the buttons under
them, and when it asks the engine for a new solve.

This suite drives the cog, so it needs `disnake`, the vendored scheduler and
`ortools` — `cogs.schedule.ui` reaches the engine through its own imports.
"""

import datetime
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

# Setup path so we can import from src
src_root = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(src_root))

# The cog imports the operator's `settings` module, absent from a checkout. The
# loop's error handler takes `channels` from it at import.
settings = sys.modules.setdefault("settings", types.ModuleType("settings"))
if not hasattr(settings, "channels"):
    settings.channels = {}

import cogs.schedule.loop as loop  # noqa: E402
import cogs.schedule.ui as ui  # noqa: E402
from core.paged_message import BLANK_LABEL, PaginationView  # noqa: E402
from modules.schedule_models import NOT_CALCULATED, ScheduleItem, SolvedSchedule  # noqa: E402
from modules import schedule_formatter, schedule_provider  # noqa: E402
from tests.test_schedule_engine import keep_choices_apart  # noqa: E402

DAY = datetime.date(2026, 8, 26)


def at(day_offset: int, hour: int) -> datetime.datetime:
    return datetime.datetime.combine(DAY + datetime.timedelta(days=day_offset), datetime.time(hour))


def item(kind: str, name: str, day_offset: int, hour: int, item_id: int) -> ScheduleItem:
    return ScheduleItem(
        item_type=kind,
        task_name=name,
        dt_start=at(day_offset, hour),
        dt_end=at(day_offset, hour + 1),
        session_index="1",
        total_sessions=1,
        algo_notes="",
        item_id=item_id,
    )


async def build(
    items: list[ScheduleItem], update_seconds: float | None = None, after_changes: bool = False, **solved_fields
):
    """The pages the cog would publish for this solve."""
    source = ui.SchedulePageSource(update_interval=lambda user_id: update_seconds)
    source.phrases = lambda guild_id: {}
    solved_fields = {"solve_time": 0.1, "planning_days": 7, "status": "OPTIMAL", **solved_fields}
    solved = SolvedSchedule(items=items, **solved_fields)
    chosen = {"recalculate_on_change": after_changes}

    with (
        mock.patch.object(ui, "get_solved_schedule", return_value=solved),
        mock.patch.object(ui.provider, "recalculation_settings", return_value=chosen),
    ):
        pages = await source.build_pages(1, None)

    return source, pages


def buttons_of(source, page) -> list:
    return source.extra_components(page, 0, None)


class TestSkipButtons(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # Two days: the first holds two routines, the second holds one.
        self.items = [
            item("fixed_routine", "Зарядка", 0, 7, 3),
            item("flexible_routine", "Англійська", 0, 20, 41),
            item("task", "Звіт", 0, 9, 128),
            item("fixed_routine", "Зарядка", 1, 7, 3),
            item("task", "Пошта", 1, 9, 129),
        ]

    async def test_every_page_draws_the_same_number_of_buttons(self):
        source, pages = await build(self.items)

        counts = {len(buttons_of(source, page)) for page in pages}

        self.assertEqual(len(pages), 2)
        self.assertEqual(counts, {3})  # the label plus the busiest day's two slots

    async def test_a_thinner_day_pays_the_difference_in_blanks(self):
        source, pages = await build(self.items)

        second_day = [button.label for button in buttons_of(source, pages[1])]

        self.assertEqual(second_day, ["Skip rout.:", "ID 3", BLANK_LABEL])

    async def test_the_busiest_day_spends_every_slot_on_a_routine(self):
        source, pages = await build(self.items)

        first_day = [button.label for button in buttons_of(source, pages[0])]

        self.assertEqual(first_day, ["Skip rout.:", "ID 3", "ID 41"])

    async def test_a_schedule_without_routines_draws_no_skip_block(self):
        source, pages = await build([item("task", "Звіт", 0, 9, 128)])

        self.assertEqual(buttons_of(source, pages[0]), [])

    async def test_nothing_scheduled_at_all_draws_no_skip_block(self):
        source, pages = await build([])

        self.assertEqual(len(pages), 1)
        self.assertEqual(buttons_of(source, pages[0]), [])

    async def test_a_skip_button_carries_the_routine_and_the_day(self):
        source, pages = await build(self.items)

        ids = [button.custom_id for button in buttons_of(source, pages[1])]

        self.assertIn(f"{ui.SKIP_PREFIX}3_{(DAY + datetime.timedelta(days=1)).isoformat()}", ids)

    async def test_a_blank_cannot_be_pressed_and_is_not_a_skip(self):
        source, pages = await build(self.items)

        blank = buttons_of(source, pages[1])[-1]

        self.assertTrue(blank.disabled)
        self.assertTrue(blank.custom_id.startswith(ui.BLANK_PREFIX))
        self.assertFalse(blank.custom_id.startswith(ui.SKIP_PREFIX))

    async def test_more_routines_than_the_view_holds_are_capped(self):
        crowded = [item("fixed_routine", f"Рутина {number}", 0, 6, number) for number in range(30)]

        source, pages = await build(crowded)
        view = PaginationView.for_source(source, extra=buttons_of(source, pages[0]))

        self.assertEqual(len(view.children), PaginationView.MAX_COMPONENTS)
        self.assertEqual([len(row["components"]) for row in view.to_components()], [5, 5, 5, 5, 5])


class TestAutoUpdates(unittest.IsolatedAsyncioTestCase):
    """How often the message says it updates is how often the user's timer really solves it."""

    def setUp(self):
        keep_choices_apart(
            self,
            {
                1: {"recalculate_every_seconds": 630},
                2: {"recalculate_on_timer": False},
            },
        )

    async def test_the_page_says_how_often_the_loop_solves_again(self):
        _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=600.0)
        self.assertIn("Auto-updates every 10 min", pages[0].content)

    async def test_a_timer_the_loop_keeps_only_roughly_is_said_to_be_about_that(self):
        # The loop looks every 300 s: 450 s comes round after 300 s or 600 s.
        with mock.patch.object(schedule_provider, "_min_recalculate_seconds", return_value=300):
            _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=450.0)
            self.assertIn("Auto-updates about every 7.5 min", pages[0].content)
            _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=900.0, after_changes=True)
            self.assertIn("Recalculated after each change and every 15 min", pages[0].content)

    async def test_without_the_timer_the_page_says_it_is_recalculated_when_asked(self):
        _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=None)
        self.assertIn("Recalculated when you press Refresh", pages[0].content)

    async def test_recalculated_after_changes_the_page_says_so_beside_the_timer(self):
        _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=600.0, after_changes=True)
        self.assertIn("Recalculated after each change and every 10 min", pages[0].content)

        _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=None, after_changes=True)
        self.assertIn("(Recalculated after each change)", pages[0].content)

    async def test_a_timer_of_no_whole_minutes_is_not_rounded_to_one(self):
        _, pages = await build([item("task", "Report", 0, 10, 1)], update_seconds=450.0)
        self.assertIn("every 7.5 min", pages[0].content)

    async def test_a_format_written_before_the_text_still_gets_its_minutes(self):
        source = ui.SchedulePageSource(update_interval=lambda user_id: 600.0)
        source.phrases = lambda guild_id: {"schedule_page_format": "every {update_mins} min\n{page_content}"}
        solved = SolvedSchedule(items=[item("task", "Report", 0, 10, 1)])
        with (
            mock.patch.object(ui, "get_solved_schedule", return_value=solved),
            mock.patch.object(ui.provider, "recalculation_settings", return_value={"recalculate_on_change": False}),
        ):
            pages = await source.build_pages(1, None)
        self.assertTrue(pages[0].content.startswith("every 10 min"))

    def test_the_interval_is_the_user_s_own_timer(self):
        bot = mock.Mock()
        self.assertEqual(loop.update_interval(bot, 1), 630)
        bot.get_cog.assert_called_with(loop.ScheduleMessageLoop.__cog_name__)

    def test_a_timer_turned_off_solves_nothing_again_on_its_own(self):
        self.assertIsNone(loop.update_interval(mock.Mock(), 2))

    def test_without_the_loop_loaded_nothing_solves_again_on_its_own(self):
        bot = mock.Mock()
        bot.get_cog.return_value = None
        self.assertIsNone(loop.update_interval(bot, 1))

    def test_the_cog_asks_each_time_a_page_is_drawn_for_whose_it_is(self):
        bot = mock.Mock()
        bot.get_cog.return_value = None
        source = ui.ScheduleUI(bot).source
        self.assertIsNone(source.update_interval(1))
        bot.get_cog.return_value = mock.Mock()
        self.assertEqual(source.update_interval(1), 630.0)
        self.assertIsNone(source.update_interval(2))

    async def test_a_page_is_drawn_with_the_interval_of_its_owner(self):
        source = ui.SchedulePageSource(update_interval=mock.Mock(return_value=None))
        source.phrases = lambda guild_id: {}
        with mock.patch.object(ui, "get_solved_schedule", return_value=SolvedSchedule()):
            await source.build_pages(42, None)
        source.update_interval.assert_called_with(42)

    async def test_the_loop_dispatches_only_to_owners_whose_tick_it_is(self):
        class Registry:
            def iter_display_entries(self):
                yield from [(1, 11, {"x": 1}), (2, 22, {"x": 2})]

        cog = loop.ScheduleMessageLoop.__new__(loop.ScheduleMessageLoop)
        cog.registry, cog.bot, cog.dispatch_pause = Registry(), mock.Mock(), 0
        asked = []
        cog.due = lambda owner_id, entry: asked.append((owner_id, entry)) or owner_id == 1

        await cog.main_loop.coro(cog)

        cog.bot.dispatch.assert_called_once_with("schedule_tick", 11)
        self.assertEqual(asked, [(1, {"x": 1}), (2, {"x": 2})])

    async def test_the_timers_run_while_the_loop_is_loaded_and_only_then(self):
        cog = loop.ScheduleMessageLoop.__new__(loop.ScheduleMessageLoop)
        cog.main_loop = mock.Mock()
        with mock.patch.object(loop, "run_timers") as run:
            await cog.cog_load()
            cog.cog_unload()
        self.assertEqual(run.call_args_list, [mock.call(True), mock.call(False)])

    def test_the_loop_ticks_for_a_user_only_when_their_timer_has_come_round(self):
        cog = loop.ScheduleMessageLoop.__new__(loop.ScheduleMessageLoop)
        with mock.patch.object(loop, "timer_due", side_effect=lambda user_id, **_: user_id == 1) as due:
            self.assertEqual((cog.due(1, {"a": 1}), cog.due(2, {"b": 2})), (True, False))
        # Half a tick early still counts: the timer comes round at the tick nearest
        # to it. And the entry the loop read for everyone is handed on, not read again.
        half_tick = cog.main_loop.seconds / 2
        self.assertEqual(
            due.call_args_list,
            [
                mock.call(1, slack_seconds=half_tick, stored={"a": 1}),
                mock.call(2, slack_seconds=half_tick, stored={"b": 2}),
            ],
        )


class TestWhatIsNotCurrent(unittest.IsolatedAsyncioTestCase):
    """A schedule the user's data moved on from, or none calculated, says so rather than pass for current."""

    async def test_one_the_data_moved_on_from_says_so_under_it(self):
        _, pages = await build([item("task", "Report", 0, 10, 1)], outdated=True)

        self.assertIn("Report", pages[0].content)
        self.assertTrue(pages[0].content.endswith(ui.OUTDATED_NOTE))

    async def test_a_current_one_says_nothing_of_it(self):
        _, pages = await build([item("task", "Report", 0, 10, 1)])
        self.assertNotIn(ui.OUTDATED_NOTE, pages[0].content)

    async def test_none_calculated_says_how_to_calculate_it_not_that_there_is_nothing(self):
        _, pages = await build([], status=NOT_CALCULATED, solve_time=0.0)

        self.assertEqual(len(pages), 1)
        self.assertIn(ui.NOT_CALCULATED_TEXT, pages[0].content)
        self.assertNotIn(ui.NO_ITEMS_TEXT, pages[0].content)

    async def test_none_calculated_is_drawn_the_same_each_time(self):
        # The time of showing in place of a solve's would edit the message at every redraw.
        _, first = await build([], status=NOT_CALCULATED, solve_time=0.0)
        _, second = await build([], status=NOT_CALCULATED, solve_time=0.0)

        self.assertEqual(first[0].content, second[0].content)
        self.assertIn(ui.NO_SOLVE_TIME, first[0].content)

    async def test_an_empty_one_the_data_moved_on_from_does_not_say_there_are_no_tasks(self):
        # A new user's first task, not recalculated after changes: it is just what is not shown.
        _, pages = await build([], outdated=True)

        self.assertIn(ui.OUTDATED_EMPTY_TEXT, pages[0].content)
        self.assertNotIn(ui.NO_ITEMS_TEXT, pages[0].content)
        self.assertTrue(pages[0].content.endswith(ui.OUTDATED_NOTE))


class TestTheRedraw(unittest.IsolatedAsyncioTestCase):
    """The cog redraws the message wherever the write came from: aimed at the schedule channel, where the message is."""

    async def asyncSetUp(self):
        keep_choices_apart(self, {1: {}})
        self.bot = mock.Mock()
        self.cog = ui.ScheduleUI(self.bot)
        # Listening from the moment it is loaded, as the bot loads it: the one
        # place a write anywhere redraws the message.
        await self.cog.cog_load()
        self.addCleanup(self.cog.cog_unload)

    def test_a_change_is_aimed_at_the_owner_s_schedule_channel(self):
        schedule_provider._shown_changed(1)
        self.bot.dispatch.assert_called_once_with("schedule_update", ui.provider.get_schedule_channel_id(1))

    def test_someone_without_a_schedule_channel_has_nothing_to_redraw(self):
        schedule_provider._shown_changed(2)
        self.bot.dispatch.assert_not_called()

    def test_unloaded_it_hears_nothing(self):
        self.cog.cog_unload()
        schedule_provider._shown_changed(1)
        self.bot.dispatch.assert_not_called()

    async def test_reloaded_it_redraws_once_a_change(self):
        self.cog.cog_unload()
        again = ui.ScheduleUI(self.bot)
        await again.cog_load()
        self.addCleanup(again.cog_unload)

        schedule_provider._shown_changed(1)

        self.bot.dispatch.assert_called_once()


class TestTheSkipButton(unittest.IsolatedAsyncioTestCase):
    """A skip button greys itself out before the skip, then reads and writes the routine with nothing in between."""

    def setUp(self):
        self.cog = ui.ScheduleUI(mock.Mock())
        self.button = mock.Mock(custom_id="schedule_skip_7_2026-12-20", disabled=False)
        self.controller = mock.Mock(user_id=1, last_view=mock.Mock(children=[self.button]))
        patcher = mock.patch.dict(ui.cache.channel_states, {55: self.controller})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.order = []
        self.interaction = mock.Mock(channel_id=55)
        self.interaction.data.custom_id = self.button.custom_id
        self.interaction.response.defer = mock.AsyncMock()
        self.interaction.followup.send = mock.AsyncMock(side_effect=lambda text, **_: self.order.append(text))

    async def press(self, routine, skipped=True):
        async def grey(**_):
            self.order.append(("greyed", self.button.disabled))

        self.interaction.edit_original_response = mock.AsyncMock(side_effect=grey)
        with (
            mock.patch.object(ui.provider, "get_routine", side_effect=lambda *_: self.order.append("read") or routine),
            mock.patch.object(
                ui.provider, "skip_routine", side_effect=lambda *_: self.order.append("skip") or skipped
            ) as skip,
        ):
            await self.cog.handle_skip_button(self.interaction)
        return skip

    async def test_the_button_is_greyed_out_before_the_routine_is_read_and_skipped(self):
        skip = await self.press(mock.Mock(resume_after=None))

        self.assertEqual(self.order, [("greyed", True), "read", "skip", "Routine 7 skipped."])
        skip.assert_called_once_with(1, 7, datetime.date(2026, 12, 20))

    async def test_a_routine_skipped_further_meanwhile_is_left_as_it_is(self):
        skip = await self.press(mock.Mock(resume_after=datetime.date(2026, 12, 31)))

        skip.assert_not_called()
        self.assertEqual(self.order[-1], "Routine is already skipped until 31.12.2026.")

    async def test_a_routine_removed_meanwhile_is_said_to_be_gone(self):
        skip = await self.press(None)

        skip.assert_not_called()
        self.assertEqual(self.order[-1], "Routine 7 not found.")


class TestTheAgentsText(unittest.IsolatedAsyncioTestCase):
    """The agent is told what the user is shown, and must not take an old schedule for what it just changed."""

    async def text(self, schedule: SolvedSchedule) -> str:
        with mock.patch.object(schedule_formatter, "get_solved_schedule", return_value=schedule):
            return await schedule_formatter.get_schedule(1)

    async def test_an_empty_one_the_data_moved_on_from_does_not_say_there_are_no_tasks(self):
        text = await self.text(SolvedSchedule(outdated=True))

        self.assertTrue(text.startswith(schedule_formatter.OUTDATED_NOTE))
        self.assertNotIn(schedule_formatter.NO_ITEMS_TEXT, text)

    async def test_an_empty_current_one_says_there_is_nothing_yet(self):
        self.assertEqual(await self.text(SolvedSchedule()), schedule_formatter.NO_ITEMS_TEXT)

    async def test_one_the_data_moved_on_from_says_so_above_it(self):
        text = await self.text(SolvedSchedule(items=[item("task", "Report", 0, 10, 1)], outdated=True))

        self.assertTrue(text.startswith(schedule_formatter.OUTDATED_NOTE))
        self.assertIn("Report", text)


if __name__ == "__main__":
    unittest.main()


class TestWhenItSolves(unittest.IsolatedAsyncioTestCase):
    """A data change may be answered from the last solve; a tick or the refresh button may not."""

    async def test_a_forced_build_asks_the_engine_for_a_new_solve(self):
        source = ui.SchedulePageSource()
        source.phrases = lambda guild_id: {}

        with mock.patch.object(ui, "get_solved_schedule", return_value=SolvedSchedule()) as solve:
            await source.build_pages(1, None)
            await source.build_pages(1, None, force=True)

        self.assertEqual(solve.call_args_list, [mock.call(1, force=False), mock.call(1, force=True)])

    async def asyncSetUp(self):
        self.controller = mock.AsyncMock()
        patcher = mock.patch.dict(ui.cache.channel_states, {555: self.controller})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.cog = ui.ScheduleUI(mock.Mock())

    async def test_a_data_change_rebuilds_without_forcing(self):
        await self.cog.handle_schedule_update(555)

        self.controller.refresh.assert_awaited_once_with(rebuild=True, force=False)

    async def test_a_tick_forces_a_new_solve(self):
        await self.cog.handle_schedule_tick(555)

        self.controller.refresh.assert_awaited_once_with(rebuild=True, force=True)

    async def test_the_loop_ticks_with_the_event_that_forces(self):
        listened = {name for name, _ in ui.ScheduleUI.__cog_listeners__}

        self.assertEqual(loop.ScheduleMessageLoop.update_event, "schedule_tick")
        self.assertIn("on_schedule_tick", listened)

    async def test_the_page_says_when_the_schedule_was_solved_not_when_it_was_shown(self):
        solved_at = datetime.datetime(2026, 8, 26, 9, 30, 15)

        _, pages = await build([item("task", "Report", 0, 10, 1)], computed_at=solved_at)

        self.assertIn("26.08.2026 09:30:15", pages[0].content)
