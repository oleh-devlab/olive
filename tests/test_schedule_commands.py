"""Tests for the schedule's slash commands: what they set through the provider, and what they answer.

The commands are called as Discord would call them, with a stand-in for the
interaction. Importing the cog reaches the engine, so this suite needs
`disnake`, the vendored scheduler and `ortools`.
"""

import sys
import types
import unittest
from pathlib import Path
from unittest import mock

src_root = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(src_root))

# The cogs import the operator's `settings`, absent from a checkout: the commands
# register with its `guilds`, and the loop's error handler takes its `channels`.
settings = sys.modules.setdefault("settings", types.ModuleType("settings"))
if not hasattr(settings, "guilds"):
    settings.guilds = []
if not hasattr(settings, "channels"):
    settings.channels = {}

import cogs.schedule.tools as tools  # noqa: E402
from modules import schedule_provider  # noqa: E402
from tests.test_schedule_engine import keep_choices_apart  # noqa: E402

USER = 7
STRANGER = 8


def interaction(user_id: int = USER):
    """What a command is called with: whose it is, and where its answer goes."""
    inter = mock.Mock()
    inter.author.id = user_id
    inter.response.defer = mock.AsyncMock()
    inter.edit_original_response = mock.AsyncMock()
    return inter


class CommandTestCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        keep_choices_apart(self, {USER: {}})
        self.cog = tools.AutoSchedule(mock.Mock())
        self.told = []
        self.addCleanup(schedule_provider.on_schedule_change(self.told.append))

    async def call(self, command, user_id: int = USER, **options) -> str:
        """Calls the command as Discord would, every option it has given or None, and returns its answer."""
        inter = interaction(user_id)
        given = {option.name: options.get(option.name) for option in command.body.options}
        await command.callback(self.cog, inter, **given)
        inter.edit_original_response.assert_awaited_once()
        return inter.edit_original_response.await_args.args[0]


class TestRecalculationCommand(CommandTestCase):
    """`/schedule_channel recalculation`: the same settings the page's Recalculation section sets."""

    command = tools.AutoSchedule.schedule_channel_recalculation

    async def test_asked_with_nothing_it_says_what_is_set(self):
        answer = await self.call(self.command)

        self.assertTrue(answer.startswith("Recalculation settings:"))
        self.assertIn("After changes: off", answer)
        self.assertEqual(self.told, [])

    async def test_what_is_set_is_kept_and_the_message_redrawn(self):
        answer = await self.call(self.command, after_changes=True, every_seconds=900)

        self.assertTrue(answer.startswith("Recalculation settings updated:"))
        chosen = schedule_provider.ScheduleProvider().recalculation_settings(USER)
        self.assertTrue(chosen["recalculate_on_change"])
        self.assertEqual(chosen["recalculate_every_seconds"], 900)
        self.assertEqual(self.told, [USER])

    async def test_the_timer_s_length_is_said_with_the_timer_off_too(self):
        answer = await self.call(self.command, on_timer=False, every_seconds=900)
        self.assertIn("off (every 900 s when on)", answer)

    async def test_what_the_provider_refuses_is_said_and_nothing_kept(self):
        answer = await self.call(self.command, every_seconds=10)

        self.assertIn("recalculated every", answer)
        self.assertNotIn("recalculate_every_seconds", schedule_provider.channels_registry.get(USER))

    async def test_without_a_schedule_channel_it_says_how_to_make_one(self):
        answer = await self.call(self.command, user_id=STRANGER, after_changes=True)
        self.assertIn("/schedule_channel create", answer)

    def test_discord_offers_only_the_timers_the_operator_allows(self):
        [every] = [option for option in self.command.body.options if option.name == "every_seconds"]
        limits = schedule_provider.recalculation_limits()["recalculate_every_seconds"]
        self.assertEqual((every.min_value, every.max_value), (limits["min"], limits["max"]))


class TestSolverSettingsCommand(CommandTestCase):
    """`/schedule_channel settings`: the solver's settings, which the page's Solver section sets too."""

    command = tools.AutoSchedule.schedule_channel_settings

    async def test_asked_with_nothing_it_says_what_is_set(self):
        answer = await self.call(self.command)

        self.assertTrue(answer.startswith("Schedule settings:"))
        self.assertIn("Planning horizon: 14 days", answer)
        self.assertEqual(self.told, [])

    async def test_what_is_set_is_kept_and_said_with_the_rest(self):
        answer = await self.call(self.command, planning_days=21)

        self.assertTrue(answer.startswith("Schedule settings updated:"))
        self.assertIn("Planning horizon: 21 days", answer)
        self.assertIn("Time step: 1 min", answer)
        self.assertEqual(schedule_provider.ScheduleProvider().get_planning_days(USER), 21)
        self.assertEqual(self.told, [USER])

    async def test_without_a_schedule_channel_it_says_how_to_make_one(self):
        answer = await self.call(self.command, user_id=STRANGER)
        self.assertIn("/schedule_channel create", answer)


if __name__ == "__main__":
    unittest.main()
