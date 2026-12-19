"""Tests for what the engine makes of the solver's output before anyone sees it,
and for when it solves at all.

Unlike the other schedule suites this one imports `schedule_engine`, so it needs
the vendored scheduler and `ortools` present.
"""

import asyncio
import datetime
import sqlite3
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from typing import ClassVar
from unittest import mock

# Setup path so we can import from src
src_root = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(src_root))

# The engine imports the operator's `settings` module, absent from a checkout.
# Stubbed here rather than relying on another test module having done it first.
sys.modules.setdefault("settings", types.ModuleType("settings"))

import settings  # noqa: E402

import modules.schedule_engine as engine  # noqa: E402
from database.migrations import MigrationRunner  # noqa: E402
from modules import schedule_provider, schedule_stats  # noqa: E402
from modules.schedule_engine import format_skipped_routines, items_from_result  # noqa: E402
from core.time_utils import tz  # noqa: E402
from modules.schedule_models import NOT_CALCULATED, SolvedSchedule  # noqa: E402
from tests.test_schedule_stats import FakeDatabase  # noqa: E402


class FakeTask:
    """One day's copy of a routine, the way the expander hands it to the solver."""

    def __init__(self, routine_id=None, deadline=None, name="Routine", id=None):
        self.routine_id, self.deadline, self.name = routine_id, deadline, name
        self.id = id if id is not None else (f"r_{routine_id}_2026-08-26" if routine_id else None)


class FakeSkipped:
    """What the solver hands back for something it could not place."""

    def __init__(self, task):
        self.task = task


def deadline(day: int, hour: int = 23, minute: int = 59) -> datetime.datetime:
    return datetime.datetime(2026, 8, day, hour, minute)


class FakeSolved:
    """A `ScheduledTask` / `ScheduledRoutine`: something placed, with its times."""

    def __init__(self, task, start, end, chunks=(), **extra):
        self.task, self.start_time, self.end_time, self.chunks = task, start, end, list(chunks)
        self.__dict__.update(extra)


class FakeBlock:
    def __init__(self, name, start, end, id=None):
        self.name, self.start_time, self.end_time, self.id = name, start, end, id


class FakeResult:
    def __init__(self, tasks=(), routines=(), blocks=()):
        self.scheduled_tasks, self.scheduled_routines, self.scheduled_timeblocks = (
            list(tasks),
            list(routines),
            list(blocks),
        )


def when(hour: int, minute: int = 0) -> datetime.datetime:
    return datetime.datetime(2026, 8, 26, hour, minute)


class TestItemsFromResult(unittest.TestCase):
    def test_a_task_placed_whole_is_one_item(self):
        result = FakeResult(tasks=[FakeSolved(FakeTask(name="Звіт"), when(9), when(10))])

        items = items_from_result(result)

        self.assertEqual([(i.item_type, i.task_name, i.total_sessions) for i in items], [("task", "Звіт", 1)])
        self.assertEqual(items[0].session_index, "1")

    def test_a_task_split_into_sessions_is_one_item_each(self):
        chunks = [FakeSolved(None, when(9), when(10)), FakeSolved(None, when(14), when(15))]
        result = FakeResult(tasks=[FakeSolved(FakeTask(name="Звіт"), when(9), when(15), chunks=chunks)])

        items = items_from_result(result)

        self.assertEqual([(i.session_index, i.total_sessions) for i in items], [("1", 2), ("2", 2)])
        self.assertEqual([(i.dt_start, i.dt_end) for i in items], [(when(9), when(10)), (when(14), when(15))])

    def test_a_routine_is_typed_by_how_it_is_scheduled(self):
        routines = [
            FakeSolved(FakeTask(name="Зарядка"), when(7), when(8), routine_type="fixed", routine_id=3),
            FakeSolved(FakeTask(name="Читання"), when(21), when(22), routine_type="flexible", routine_id=5),
        ]

        items = items_from_result(FakeResult(routines=routines))

        self.assertEqual([(i.item_type, i.item_id) for i in items], [("fixed_routine", 3), ("flexible_routine", 5)])

    def test_a_time_block_keeps_its_own_id(self):
        items = items_from_result(FakeResult(blocks=[FakeBlock("Обід", when(13), when(14), id=7)]))

        self.assertEqual([(i.item_type, i.task_name, i.item_id) for i in items], [("time_block", "Обід", 7)])

    def test_everything_placed_comes_back_in_one_chronological_list(self):
        result = FakeResult(
            tasks=[FakeSolved(FakeTask(name="Звіт"), when(9), when(10))],
            routines=[FakeSolved(FakeTask(name="Зарядка"), when(7), when(8), routine_type="fixed", routine_id=3)],
            blocks=[FakeBlock("Обід", when(13), when(14))],
        )

        self.assertEqual([i.task_name for i in items_from_result(result)], ["Зарядка", "Звіт", "Обід"])

    def test_an_empty_solve_places_nothing(self):
        self.assertEqual(items_from_result(FakeResult()), [])


class TestFormatSkippedRoutines(unittest.TestCase):
    def test_a_routine_is_named_once_with_the_days_it_missed(self):
        skipped = [FakeSkipped(FakeTask(23, deadline(day), "Вчити англійську")) for day in (26, 27, 28)]

        self.assertEqual(format_skipped_routines(skipped), ["Вчити англійську: 26.08, 27.08, 28.08"])

    def test_a_routine_is_named_rather_than_numbered(self):
        # The id groups the days; what the reader is shown is the name.
        skipped = [FakeSkipped(FakeTask(23, deadline(26), "Ранкова зарядка"))]

        self.assertEqual(format_skipped_routines(skipped), ["Ранкова зарядка: 26.08"])

    def test_a_name_that_holds_a_parenthetical_keeps_it(self):
        skipped = [FakeSkipped(FakeTask(23, deadline(26), "Англійська (з репетитором)"))]

        self.assertEqual(format_skipped_routines(skipped), ["Англійська (з репетитором): 26.08"])

    def test_the_day_is_named_without_the_clock_time(self):
        # A routine runs at most once a day, so the time said nothing.
        skipped = [FakeSkipped(FakeTask(5, deadline(26, 9, 15), "Зарядка"))]

        self.assertEqual(format_skipped_routines(skipped), ["Зарядка: 26.08"])

    def test_a_day_is_not_listed_twice(self):
        skipped = [FakeSkipped(FakeTask(5, deadline(26), "Зарядка")), FakeSkipped(FakeTask(5, deadline(26), "Зарядка"))]

        self.assertEqual(format_skipped_routines(skipped), ["Зарядка: 26.08"])

    def test_past_the_threshold_the_days_collapse_into_a_count(self):
        skipped = [FakeSkipped(FakeTask(23, deadline(day), "Зарядка")) for day in range(20, 25)]

        self.assertEqual(format_skipped_routines(skipped), ["Зарядка (missed 5 times)"])

    def test_each_routine_gets_its_own_entry(self):
        skipped = [
            FakeSkipped(FakeTask(23, deadline(26), "Зарядка")),
            FakeSkipped(FakeTask(7, deadline(27), "Читання")),
        ]

        self.assertEqual(format_skipped_routines(skipped), ["Зарядка: 26.08", "Читання: 27.08"])

    def test_two_routines_sharing_a_name_stay_apart(self):
        skipped = [
            FakeSkipped(FakeTask(23, deadline(26), "Зарядка")),
            FakeSkipped(FakeTask(7, deadline(27), "Зарядка")),
        ]

        self.assertEqual(format_skipped_routines(skipped), ["Зарядка: 26.08", "Зарядка: 27.08"])

    def test_a_routine_without_a_deadline_says_so(self):
        skipped = [FakeSkipped(FakeTask(9, None, "Зарядка"))]

        self.assertEqual(format_skipped_routines(skipped), ["Зарядка: no deadline"])

    def test_a_routine_with_no_id_of_its_own_groups_by_name(self):
        skipped = [FakeSkipped(FakeTask(None, deadline(day), "Вчити англійську")) for day in (26, 27)]

        self.assertEqual(format_skipped_routines(skipped), ["Вчити англійську: 26.08, 27.08"])

    def test_nothing_skipped_says_nothing(self):
        self.assertEqual(format_skipped_routines([]), [])


def keep_choices_apart(test: unittest.TestCase, choices: dict[int, dict]):
    """Point the channel registry -- where what each user chose is kept, beside their
    channel -- at a temporary file holding these. Its path was fixed when the
    provider was imported, and would otherwise be the repository's own `data/`."""
    directory = tempfile.TemporaryDirectory()
    test.addCleanup(directory.cleanup)
    patcher = mock.patch.object(schedule_provider.channels_registry, "path", Path(directory.name) / "channels.json")
    patcher.start()
    test.addCleanup(patcher.stop)
    schedule_provider.channels_registry.save(
        {str(user): {"channel_id": index, **chosen} for index, (user, chosen) in enumerate(choices.items(), start=1)}
    )


def forget_every_solve(test: unittest.TestCase):
    """Start the test with no solve kept, none running and no data written -- and
    the timers running, as they do while the loop is loaded."""
    for state in (engine._last_solves, engine._failures, engine._running, schedule_provider._revisions):
        patcher = mock.patch.dict(state, clear=True)
        patcher.start()
        test.addCleanup(patcher.stop)
    engine.run_timers(True)
    test.addCleanup(engine.run_timers, False)


class TestTheRecordingHook(unittest.IsolatedAsyncioTestCase):
    """Every solve is counted, with everything but the solver itself real.

    Nothing else calls `get_solved_schedule()` — the cog's suite replaces it —
    so without this the hook could stop matching what the engine returns and no
    test would notice.
    """

    def setUp(self):
        forget_every_solve(self)
        keep_choices_apart(self, {})

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)

        connection = sqlite3.connect(Path(directory.name) / "test.sqlite3")
        self.addCleanup(connection.close)
        MigrationRunner(connection).migrate()

        schedule_stats.use(FakeDatabase(connection))
        self.addCleanup(schedule_stats.use, None)

    async def test_a_solve_is_recorded_under_the_user_it_was_for(self):
        solved = SolvedSchedule(solve_time=1.25, planning_days=7, status="OPTIMAL")

        with mock.patch.object(engine, "_solve_sync", return_value=solved):
            returned = await engine.get_solved_schedule(4242)

        self.assertEqual(returned.solve_time, 1.25)
        self.assertEqual(schedule_stats.totals(), (1.25, 1))
        self.assertEqual([user for user, _, _ in schedule_stats.top_users()], [4242])

    async def test_a_solve_that_never_ran_leaves_no_trace(self):
        with mock.patch.object(engine, "_solve_sync", return_value=SolvedSchedule(status="NO_DATA")):
            await engine.get_solved_schedule(4242)

        self.assertEqual(schedule_stats.totals(), (0.0, 0))

    async def test_a_schedule_answered_from_the_last_solve_is_not_counted_again(self):
        solved = SolvedSchedule(solve_time=1.25, planning_days=7, status="OPTIMAL")

        with mock.patch.object(engine, "_solve_sync", return_value=solved):
            await engine.get_solved_schedule(4242)
            await engine.get_solved_schedule(4242)

        self.assertEqual(schedule_stats.totals(), (1.25, 1))


USER = 4242
OTHER_USER = 4343


class FakeSolver:
    """Stands in for `_solve_sync`, which the engine runs in a thread.

    Each solve is numbered in its status. `hold()` keeps every solve waiting
    until `let_go()`, which is how a test gets something done while a solve has
    read the data and not yet finished. Like the real one it gives up, and
    returns None, once the engine sets `stop` — unless `stoppable` is turned
    off, which is the vendored scheduler from before it could be stopped.
    """

    def __init__(self):
        self.calls = 0
        self.stopped = 0
        self.stoppable = True
        self.started = threading.Event()
        self.released = threading.Event()
        self.released.set()
        self.fail_next: Exception | None = None
        self.on_call = lambda: None

    def __call__(self, client_ID: int, stop: threading.Event) -> SolvedSchedule | None:
        self.calls += 1
        number = self.calls
        self.on_call()
        self.started.set()

        deadline = time.monotonic() + 5
        while not self.released.wait(0.01) and time.monotonic() < deadline:
            if self.stoppable and stop.is_set():
                break

        if self.stoppable and stop.is_set():
            self.stopped += 1
            return None
        if self.fail_next is not None:
            error, self.fail_next = self.fail_next, None
            raise error
        return SolvedSchedule(status=f"solve {number}")

    def hold(self):
        self.released.clear()

    def let_go(self):
        self.released.set()

    async def wait_until_started(self):
        if not await asyncio.to_thread(self.started.wait, 5):
            raise AssertionError("The solve never started.")


class SolveTestCase(unittest.IsolatedAsyncioTestCase):
    """The engine over a stand-in solver, a temporary data directory and these users' choices."""

    choices: ClassVar[dict[int, dict]] = {}

    async def asyncSetUp(self):
        forget_every_solve(self)
        keep_choices_apart(self, self.choices)

        self.solver = FakeSolver()
        self.patch(engine, "_solve_sync", self.solver)
        # A lock belongs to the event loop it first waited on, and every test
        # here runs on a loop of its own.
        self.patch(engine, "_solver_lock", asyncio.Lock())
        # Counting solves is the recording hook's business, and its database is
        # not this suite's.
        self.patch(engine.schedule_stats, "record", mock.Mock())

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.patch(schedule_provider, "get_data_dir", mock.Mock(return_value=Path(directory.name)))
        self.provider = schedule_provider.ScheduleProvider()

    def patch(self, target, name, value):
        patcher = mock.patch.object(target, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, user_id: int = USER):
        """Change the user's data the way every caller does: through the provider."""
        self.provider.add_task(user_id, {"name": "Read", "duration": datetime.timedelta(minutes=30)})


class TestTheLastSolve(SolveTestCase):
    """A schedule is solved again when the data or the clock calls for it, and only then:
    for users who have it recalculated after changes, which is what the data calling for it means."""

    choices: ClassVar[dict[int, dict]] = {
        USER: {"recalculate_on_change": True},
        OTHER_USER: {"recalculate_on_change": True},
    }

    async def test_unchanged_data_is_answered_from_the_last_solve(self):
        first = await engine.get_solved_schedule(USER)
        second = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 1)
        self.assertIs(second, first)

    async def test_a_write_makes_the_next_call_solve_again(self):
        await engine.get_solved_schedule(USER)
        self.write()

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 2)
        self.assertEqual(schedule.status, "solve 2")

    async def test_a_forced_call_solves_although_nothing_changed(self):
        await engine.get_solved_schedule(USER)

        schedule = await engine.get_solved_schedule(USER, force=True)

        self.assertEqual(self.solver.calls, 2)
        self.assertEqual(schedule.status, "solve 2")

    async def test_each_user_has_a_last_solve_of_their_own(self):
        await engine.get_solved_schedule(USER)
        await engine.get_solved_schedule(OTHER_USER)
        self.write(OTHER_USER)
        await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 2)

    async def test_callers_at_once_share_one_solve_forced_or_not(self):
        self.solver.hold()
        callers = [
            asyncio.create_task(engine.get_solved_schedule(USER)),
            asyncio.create_task(engine.get_solved_schedule(USER)),
            asyncio.create_task(engine.get_solved_schedule(USER, force=True)),
        ]
        await self.solver.wait_until_started()
        self.solver.let_go()

        schedules = await asyncio.gather(*callers)

        self.assertEqual(self.solver.calls, 1)
        self.assertEqual({schedule.status for schedule in schedules}, {"solve 1"})

    async def test_a_write_during_a_solve_is_not_lost(self):
        # What the Discord message used to do: a change made while the schedule
        # was being solved waited for the next tick, up to ten minutes.
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER))
        await self.solver.wait_until_started()

        self.write()
        self.solver.let_go()
        schedule = await caller

        self.assertEqual(self.solver.calls, 2)
        self.assertEqual(schedule.status, "solve 2")

    async def test_a_write_stops_the_solve_it_made_out_of_date(self):
        # Held for the whole test: only being stopped can end the first solve.
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER))
        await self.solver.wait_until_started()

        self.write()
        while self.solver.calls < 2:
            await asyncio.sleep(0.01)
        self.solver.let_go()
        schedule = await caller

        self.assertEqual(self.solver.stopped, 1)
        self.assertEqual(schedule.status, "solve 2")

    async def test_a_stopped_solve_is_neither_kept_nor_counted(self):
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER))
        await self.solver.wait_until_started()

        self.write()
        while self.solver.calls < 2:
            await asyncio.sleep(0.01)

        self.assertNotIn(USER, engine._last_solves)
        engine.schedule_stats.record.assert_not_called()

        self.solver.let_go()
        await caller
        engine.schedule_stats.record.assert_called_once()

    async def test_a_run_of_edits_is_answered_once_after_the_last(self):
        # More of them than a caller would sit through if each had to be solved to its end.
        edits = engine.MAX_SOLVES_PER_CALL + 2
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER))

        for edit in range(1, edits + 1):
            while self.solver.calls < edit:
                await asyncio.sleep(0.01)
            self.write()
        while self.solver.calls < edits + 1:
            await asyncio.sleep(0.01)
        self.solver.let_go()
        schedule = await caller

        self.assertEqual(self.solver.stopped, edits)
        self.assertEqual(schedule.status, f"solve {edits + 1}")
        engine.schedule_stats.record.assert_called_once()

    async def test_a_write_stops_nobody_else_s_solve(self):
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER))
        await self.solver.wait_until_started()

        self.write(OTHER_USER)
        self.solver.let_go()
        schedule = await caller

        self.assertEqual(self.solver.stopped, 0)
        self.assertEqual(schedule.status, "solve 1")

    async def test_a_write_with_no_solve_running_stops_nothing_later(self):
        self.write()

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.stopped, 0)
        self.assertEqual(schedule.status, "solve 1")

    async def test_a_scheduler_that_cannot_be_stopped_is_solved_to_the_end_and_again(self):
        self.solver.stoppable = False
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER))
        await self.solver.wait_until_started()

        self.write()
        self.solver.let_go()
        schedule = await caller

        self.assertEqual(self.solver.calls, 2)
        self.assertEqual(schedule.status, "solve 2")

    async def test_data_that_never_stops_changing_still_gets_an_answer(self):
        # Only a scheduler that cannot be stopped gets this far: each solve
        # runs to its end over data that has already moved on.
        self.solver.stoppable = False
        self.solver.on_call = self.write

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, engine.MAX_SOLVES_PER_CALL)
        self.assertEqual(schedule.status, f"solve {engine.MAX_SOLVES_PER_CALL}")

    async def test_a_caller_giving_up_does_not_cancel_the_solve_for_the_others(self):
        self.solver.hold()
        impatient = asyncio.create_task(engine.get_solved_schedule(USER))
        await self.solver.wait_until_started()
        impatient.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await impatient

        patient = asyncio.create_task(engine.get_solved_schedule(USER))
        self.solver.let_go()
        schedule = await patient

        self.assertEqual(self.solver.calls, 1)
        self.assertEqual(schedule.status, "solve 1")

    async def test_a_failed_solve_is_answered_with_its_error_over_the_same_data(self):
        # Not solved again by every reader, each holding the one lock for the whole timeout.
        self.solver.fail_next = TimeoutError("CP-SAT solver timed out")
        with self.assertRaises(TimeoutError):
            await engine.get_solved_schedule(USER)

        with self.assertRaisesRegex(TimeoutError, "timed out"):
            await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 1)

    async def test_a_failed_solve_is_solved_again_once_the_data_changes(self):
        self.solver.fail_next = TimeoutError("CP-SAT solver timed out")
        with self.assertRaises(TimeoutError):
            await engine.get_solved_schedule(USER)

        self.write()
        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 2)
        self.assertEqual(schedule.status, "solve 2")

    async def test_a_failed_solve_is_solved_again_when_asked(self):
        self.solver.fail_next = TimeoutError("CP-SAT solver timed out")
        with self.assertRaises(TimeoutError):
            await engine.get_solved_schedule(USER)

        schedule = await engine.get_solved_schedule(USER, force=True)

        self.assertEqual(schedule.status, "solve 2")
        self.assertNotIn(USER, engine._failures)

    async def test_data_put_back_as_it_was_is_the_data_solved(self):
        await engine.get_solved_schedule(USER)
        before = self.provider.list_tasks(USER)

        self.write()
        self.provider.remove_task(USER, self.provider.list_tasks(USER)[-1].id)
        self.assertEqual(self.provider.list_tasks(USER), before)
        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 1)
        self.assertEqual(schedule.status, "solve 1")
        self.assertFalse(schedule.outdated)

    async def test_every_caller_waiting_on_a_failed_solve_hears_of_it(self):
        self.solver.hold()
        self.solver.fail_next = TimeoutError("CP-SAT solver timed out")
        callers = [asyncio.create_task(engine.get_solved_schedule(USER)) for _ in range(2)]
        await self.solver.wait_until_started()
        self.solver.let_go()

        results = await asyncio.gather(*callers, return_exceptions=True)

        self.assertEqual(self.solver.calls, 1)
        self.assertTrue(all(isinstance(result, TimeoutError) for result in results))


class TestNotRecalculatedAfterChanges(SolveTestCase):
    """A user who has their schedule recalculated only when they ask, or on its timer -- as a user who chose nothing does."""

    choices: ClassVar[dict[int, dict]] = {USER: {}, OTHER_USER: {}}

    def choose(self, **chosen):
        self.assertTrue(self.provider.update_recalculation_settings(USER, chosen))

    async def test_a_change_is_shown_over_the_last_solve_marked_out_of_date(self):
        first = await engine.get_solved_schedule(USER)
        self.write()

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 1)
        self.assertEqual(schedule.status, "solve 1")
        self.assertTrue(schedule.outdated)
        self.assertFalse(first.outdated)

    async def test_a_change_of_the_solver_settings_is_a_change_too(self):
        await engine.get_solved_schedule(USER)
        self.provider.update_schedule_settings(USER, {"planning_days": 21})

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 1)
        self.assertTrue(schedule.outdated)

    async def test_a_solve_asked_for_after_a_change_is_new_and_current(self):
        await engine.get_solved_schedule(USER)
        self.write()

        asked = await engine.get_solved_schedule(USER, force=True)
        after = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 2)
        self.assertEqual((asked.status, asked.outdated), ("solve 2", False))
        self.assertIs(after, asked)

    async def test_a_solve_asked_for_and_stopped_by_a_change_is_made_again_over_it(self):
        await engine.get_solved_schedule(USER)
        self.solver.hold()
        caller = asyncio.create_task(engine.get_solved_schedule(USER, force=True))
        while self.solver.calls < 2:
            await asyncio.sleep(0.01)

        self.write()
        while self.solver.calls < 3:
            await asyncio.sleep(0.01)
        self.solver.let_go()
        schedule = await caller

        self.assertEqual(self.solver.stopped, 1)
        self.assertEqual((schedule.status, schedule.outdated), ("solve 3", False))

    async def test_turned_on_after_a_change_the_next_read_solves_it(self):
        await engine.get_solved_schedule(USER)
        self.write()
        self.assertTrue((await engine.get_solved_schedule(USER)).outdated)

        self.choose(recalculate_on_change=True)
        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual((schedule.status, schedule.outdated), ("solve 2", False))

    async def test_without_a_timer_nothing_solves_it_unasked_once_the_bot_has_started(self):
        self.choose(recalculate_on_timer=False)

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 0)
        self.assertEqual((schedule.status, schedule.planning_days, schedule.items), (NOT_CALCULATED, 14, []))
        self.assertNotIn(USER, engine._last_solves)

    async def test_without_a_timer_a_change_since_the_start_is_still_not_solved_unasked(self):
        self.choose(recalculate_on_timer=False)
        self.write()

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual((self.solver.calls, schedule.status), (0, NOT_CALCULATED))

    async def test_without_a_timer_a_change_since_the_start_is_solved_if_changes_are(self):
        self.choose(recalculate_on_timer=False, recalculate_on_change=True)
        self.assertEqual((await engine.get_solved_schedule(USER)).status, NOT_CALCULATED)
        self.write()

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(schedule.status, "solve 1")

    async def test_without_a_timer_one_asked_for_is_solved(self):
        self.choose(recalculate_on_timer=False)

        schedule = await engine.get_solved_schedule(USER, force=True)

        self.assertEqual(schedule.status, "solve 1")
        self.assertIs(await engine.get_solved_schedule(USER), schedule)


class TestTheTimer(SolveTestCase):
    """When the loop solves a user's schedule anew: their timer, counted from their last solve."""

    choices: ClassVar[dict[int, dict]] = {
        USER: {"recalculate_every_seconds": 600},
        OTHER_USER: {"recalculate_on_timer": False},
    }

    def kept(self, solved_at: datetime.datetime):
        engine._last_solves[USER] = engine._Solve(SolvedSchedule(computed_at=solved_at), 0)

    def test_a_timer_turned_off_never_comes_round(self):
        self.assertFalse(engine.timer_due(OTHER_USER))

    def test_with_nothing_solved_yet_it_comes_round_at_once_as_the_bot_starts(self):
        self.assertTrue(engine.timer_due(USER))

    def test_a_solve_the_start_already_set_going_is_that_first_round(self):
        engine._running[USER] = mock.Mock()
        self.assertFalse(engine.timer_due(USER))

    def test_it_comes_round_once_the_time_set_has_passed_since_the_last_solve(self):
        now = datetime.datetime(2026, 12, 19, 12, 0, tzinfo=tz)
        self.kept(now - datetime.timedelta(seconds=599))
        self.assertFalse(engine.timer_due(USER, now))

        self.kept(now - datetime.timedelta(seconds=600))
        self.assertTrue(engine.timer_due(USER, now))

    def test_a_solve_that_failed_starts_the_timer_over_like_one_that_did_not(self):
        # Else a solve out of time would be tried again at every tick, holding the one lock each time.
        now = datetime.datetime(2026, 12, 19, 12, 0, tzinfo=tz)
        engine._failures[USER] = engine._Failure(now - datetime.timedelta(seconds=60), 0, None, TimeoutError())
        self.assertFalse(engine.timer_due(USER, now))

        self.kept(now - datetime.timedelta(seconds=3600))
        self.assertFalse(engine.timer_due(USER, now))
        self.assertTrue(engine.timer_due(USER, now + datetime.timedelta(seconds=540)))

    def test_half_a_tick_early_comes_round_at_the_tick_nearest_to_it(self):
        # A solve is stamped a moment after the tick that set it going: a timer of
        # whole ticks would otherwise always wait one tick more than it was set to.
        now = datetime.datetime(2026, 12, 19, 12, 0, tzinfo=tz)
        self.kept(now - datetime.timedelta(seconds=598))
        self.assertTrue(engine.timer_due(USER, now, slack_seconds=150))

        self.kept(now - datetime.timedelta(seconds=449))
        self.assertFalse(engine.timer_due(USER, now, slack_seconds=150))

    async def test_a_reader_after_the_timer_has_come_round_gets_a_new_solve(self):
        # Whoever asks first, the loop or the page: the page reads again then rather than poll.
        long_ago = datetime.datetime.now(tz) - datetime.timedelta(seconds=601)
        self.kept(long_ago)

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(schedule.status, "solve 1")

    async def test_a_reader_before_the_timer_has_come_round_gets_the_last_solve(self):
        self.kept(datetime.datetime.now(tz) - datetime.timedelta(seconds=10))

        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(self.solver.calls, 0)
        self.assertEqual(schedule, engine._last_solves[USER].schedule)

    async def test_without_the_loop_no_timer_comes_round(self):
        # Blacklisted: what the user is shown says it is not recalculated on a
        # timer, and nothing solves it as if it were.
        engine.run_timers(False)

        self.assertFalse(engine.timer_due(USER))
        schedule = await engine.get_solved_schedule(USER)

        self.assertEqual(schedule.status, NOT_CALCULATED)
        self.assertEqual(self.solver.calls, 0)

    def test_the_loop_may_hand_in_what_it_read_for_everyone_at_once(self):
        with mock.patch.object(schedule_provider.channels_registry, "load", side_effect=AssertionError("read")):
            self.assertFalse(engine.timer_due(USER, stored={"recalculate_on_timer": False}))

    def test_a_timer_kept_from_before_the_operator_moved_its_limits_is_read_within_them(self):
        now = datetime.datetime(2026, 12, 19, 12, 0, tzinfo=tz)
        self.kept(now - datetime.timedelta(seconds=120))
        with mock.patch.object(settings, "schedule_min_recalculate_seconds", 900, create=True):
            self.assertFalse(engine.timer_due(USER, now + datetime.timedelta(seconds=600)))
            self.assertTrue(engine.timer_due(USER, now + datetime.timedelta(seconds=780)))


if __name__ == "__main__":
    unittest.main()


def solved_as(packer_status: str) -> FakeResult:
    """A result the way the vendored scheduler reports how its solve went."""
    result = FakeResult()
    result.packer_status = result.status = packer_status
    result.is_successful = packer_status in ("OPTIMAL", "FEASIBLE")
    return result


class FakeScheduler:
    """What `_load_scheduler` hands over, recording how it was asked to solve."""

    def __init__(self, result, during=lambda: None):
        self.result = result
        self.during = during
        self.kwargs = None

    def solve(self, **kwargs):
        self.kwargs = kwargs
        self.during()
        return self.result


class TestStoppingTheSolver(unittest.TestCase):
    """What `_solve_sync` itself makes of a stop, the vendored scheduler stood in for."""

    def solve(self, scheduler, stop, stoppable=True):
        provider = mock.Mock()
        provider.get_planning_days.return_value = 7
        with (
            mock.patch.object(engine, "ScheduleProvider", return_value=provider),
            mock.patch.object(engine, "_load_scheduler", return_value=scheduler),
            mock.patch.object(engine, "_STOPPABLE", stoppable),
        ):
            return engine._solve_sync(USER, stop)

    def test_the_scheduler_is_handed_the_stop(self):
        stop = threading.Event()
        scheduler = FakeScheduler(solved_as("OPTIMAL"))

        self.solve(scheduler, stop)

        self.assertIs(scheduler.kwargs["stop"], stop)

    def test_a_stopped_solve_is_not_mistaken_for_a_timeout(self):
        # Stopped before it found anything, CP-SAT answers UNKNOWN — the very
        # status a solve that ran out of time has.
        stop = threading.Event()
        scheduler = FakeScheduler(solved_as("UNKNOWN"), during=stop.set)

        self.assertIsNone(self.solve(scheduler, stop))

    def test_a_solve_that_timed_out_on_its_own_still_says_so(self):
        with self.assertRaises(TimeoutError):
            self.solve(FakeScheduler(solved_as("UNKNOWN")), threading.Event())

    def test_a_scheduler_that_cannot_be_stopped_is_not_handed_one(self):
        stop = threading.Event()
        scheduler = FakeScheduler(solved_as("OPTIMAL"), during=stop.set)

        schedule = self.solve(scheduler, stop, stoppable=False)

        self.assertNotIn("stop", scheduler.kwargs)
        self.assertIsNotNone(schedule)
