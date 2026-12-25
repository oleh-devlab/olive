"""Tests for the rules `ScheduleProvider` holds for every way the data changes.

`/task`, the agent and the web editor all add and spend through the provider,
so a rule kept here is kept by all three -- which is the point: the task limit
used to be checked by the slash command alone, and the agent went around it.

Reaching the provider pulls in the vendored dataclasses -- whose package
re-exports the scheduler, so `ortools` comes with them -- and, through
`core.personal_channels`, `disnake`. This suite needs all three present.
"""

import datetime
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

# Setup path so we can import from src
src_root = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(src_root))

# The provider imports the operator's `settings` module, absent from a checkout.
sys.modules.setdefault("settings", types.ModuleType("settings"))

import settings  # noqa: E402

from modules import schedule_provider  # noqa: E402
from modules.schedule_agent_tools import ScheduleAgentTools  # noqa: E402
from modules.schedule_exceptions import (  # noqa: E402
    ScheduleConflictError,
    ScheduleItemNotFoundError,
    ScheduleLimitError,
    ScheduleValidationError,
)
from modules.schedule_models import SOLVER_TASK_FIELDS, Task  # noqa: E402

USER = 42


def task(name: str = "Read", minutes: int = 30) -> dict:
    return {"name": name, "duration": datetime.timedelta(minutes=minutes)}


def routine(name: str = "Stretch") -> dict:
    return {
        "name": name,
        "type": "fixed",
        "repeat": "daily",
        "duration": datetime.timedelta(minutes=10),
        "time": datetime.time(7, 0),
    }


def block(hour: int = 9) -> dict:
    start = datetime.datetime(2026, 10, 20, hour, 0)
    return {"start": start, "end": start + datetime.timedelta(hours=1), "daily": False}


class ProviderTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(schedule_provider, "get_data_dir", return_value=Path(tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)

        self.provider = schedule_provider.ScheduleProvider()

    def limit(self, n: int, what: str = "tasks"):
        patcher = mock.patch.object(settings, f"schedule_max_{what}_per_user", n, create=True)
        patcher.start()
        self.addCleanup(patcher.stop)


class TestSkippingARoutine(ProviderTestCase):
    """`/routine skip` sets the date; a skip from a day of the schedule only reaches further."""

    def setUp(self):
        super().setUp()
        self.id = self.provider.add_routine(USER, routine())
        self.today = datetime.date.today()

    def until(self) -> datetime.date | None:
        return self.provider.get_routine(USER, self.id).resume_after

    def test_a_skip_sets_the_date_even_cutting_one_short(self):
        self.provider.skip_routine(USER, self.id, self.today + datetime.timedelta(days=5))
        self.provider.skip_routine(USER, self.id, self.today + datetime.timedelta(days=1))

        self.assertEqual(self.until(), self.today + datetime.timedelta(days=1))

    def test_one_from_a_day_reaches_further_but_never_cuts_one_short(self):
        self.assertTrue(self.provider.skip_routine(USER, self.id, self.today, only_later=True))
        later = self.today + datetime.timedelta(days=2)
        self.assertTrue(self.provider.skip_routine(USER, self.id, later, only_later=True))
        self.assertEqual(self.until(), later)

        with self.assertRaisesRegex(ScheduleValidationError, rf"already skipped until {later:%d\.%m\.%Y}"):
            self.provider.skip_routine(USER, self.id, self.today, only_later=True)
        self.assertEqual(self.until(), later)

        # The same day again is no change, and no refusal.
        self.assertTrue(self.provider.skip_routine(USER, self.id, later, only_later=True))

    def test_a_routine_that_is_gone_is_said_to_be(self):
        self.assertFalse(self.provider.skip_routine(USER, 99, self.today, only_later=True))
        self.assertFalse(self.provider.skip_routine(USER, 99, self.today))


class TestTaskLimit(ProviderTestCase):
    def test_a_task_past_the_limit_is_refused_and_not_stored(self):
        self.limit(2)
        self.provider.add_task(USER, task("One"))
        self.provider.add_task(USER, task("Two"))

        with self.assertRaises(ScheduleLimitError):
            self.provider.add_task(USER, task("Three"))

        self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["One", "Two"])

    def test_completed_tasks_do_not_count(self):
        self.limit(1)
        done = self.provider.add_task(USER, task("Done", minutes=30))
        self.provider.spend_task_time(USER, done, 30)

        self.provider.add_task(USER, task("Next"))
        self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["Next"])

    def test_the_limit_is_per_user(self):
        self.limit(1)
        self.provider.add_task(USER, task())
        self.provider.add_task(USER + 1, task())
        self.assertEqual(len(self.provider.list_tasks(USER + 1)), 1)

    def test_the_agent_is_held_to_it_too(self):
        self.limit(1)
        tools = ScheduleAgentTools(USER)
        tools.add_task(name="First", duration_min=30)

        with self.assertRaises(ScheduleLimitError):
            tools.add_task(name="Second", duration_min=30)

        self.assertEqual(len(self.provider.list_tasks(USER)), 1)


class TestSpendTaskTime(ProviderTestCase):
    def test_spending_nothing_or_less_is_refused_and_leaves_the_task_alone(self):
        task_id = self.provider.add_task(USER, task(minutes=60))

        for minutes in (0, -5, 10.5, True):
            with self.subTest(minutes=minutes), self.assertRaisesRegex(
                ValueError, "minutes must be a whole number above 0"
            ):
                self.provider.spend_task_time(USER, task_id, minutes)

        self.assertEqual(self.provider.get_task(USER, task_id).duration, datetime.timedelta(minutes=60))

    def test_the_minutes_are_checked_before_the_task_is_looked_for(self):
        # So `/task spend` says what is wrong with what was typed, whichever
        # id it was typed against.
        with self.assertRaisesRegex(ValueError, "minutes must be a whole number above 0"):
            self.provider.spend_task_time(USER, 999, 0)

    def test_a_task_that_is_not_there_says_so_in_its_own_type(self):
        # Its own type, so the web editor can answer 404 without looking the
        # task up first; still a ValueError, which is what callers caught before.
        with self.assertRaises(ScheduleItemNotFoundError) as caught:
            self.provider.spend_task_time(USER, 999, 10)
        self.assertIsInstance(caught.exception, ValueError)

    def test_the_agent_gets_the_same_answer(self):
        task_id = self.provider.add_task(USER, task(minutes=60))
        with self.assertRaisesRegex(ValueError, "minutes must be a whole number above 0"):
            ScheduleAgentTools(USER).spend_task_time(task_id, 0)


class TestRoutineAndTimeBlockLimits(ProviderTestCase):
    """The same rule for the other two kinds, which `/routine` and `/timeblock` used to keep alone."""

    def test_a_routine_past_the_limit_is_refused_and_not_stored(self):
        self.limit(1, "routines")
        self.assertEqual(self.provider.add_routine(USER, routine("One")), 1)

        with self.assertRaises(ScheduleLimitError):
            self.provider.add_routine(USER, routine("Two"))
        self.assertEqual([r.name for r in self.provider.list_routines(USER)], ["One"])

    def test_a_time_block_past_the_limit_is_refused_and_not_stored(self):
        self.limit(1, "timeblocks")
        self.provider.add_time_block(USER, block(9))

        with self.assertRaises(ScheduleLimitError):
            self.provider.add_time_block(USER, block(11))
        self.assertEqual(len(self.provider.list_time_blocks(USER)), 1)

    def test_the_agent_is_held_to_both(self):
        self.limit(1, "routines")
        self.limit(1, "timeblocks")
        tools = ScheduleAgentTools(USER)
        tools.add_routine(name="One", routine_type="fixed", repeat="daily", duration_min=10, time_str="07:00")
        tools.add_time_block("09:00", "10:00")

        with self.assertRaises(ScheduleLimitError):
            tools.add_routine(name="Two", routine_type="fixed", repeat="daily", duration_min=10, time_str="08:00")
        with self.assertRaises(ScheduleLimitError):
            tools.add_time_block("11:00", "12:00")

    def test_adding_a_routine_gives_it_its_id(self):
        self.assertEqual(self.provider.add_routine(USER, routine("One")), 1)
        self.assertEqual(self.provider.add_routine(USER, routine("Two")), 2)
        self.assertEqual([r.id for r in self.provider.list_routines(USER)], [1, 2])


if __name__ == "__main__":
    unittest.main()


class TestDataRevision(ProviderTestCase):
    """What tells a solve of the current data from a solve of older data."""

    def setUp(self):
        super().setUp()
        patcher = mock.patch.dict(schedule_provider._revisions, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(schedule_provider.channels_registry, "path", Path(tmp.name) / "channels.json")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_every_write_moves_it_on(self):
        revisions = [schedule_provider.data_revision(USER)]
        task_id = self.provider.add_task(USER, task())
        revisions.append(schedule_provider.data_revision(USER))
        self.provider.spend_task_time(USER, task_id, 5)
        revisions.append(schedule_provider.data_revision(USER))
        self.provider.add_routine(USER, routine())
        revisions.append(schedule_provider.data_revision(USER))
        self.provider.add_time_block(USER, block())
        revisions.append(schedule_provider.data_revision(USER))

        self.assertEqual(len(set(revisions)), len(revisions))

    def test_reading_leaves_it_alone(self):
        self.provider.add_task(USER, task())
        before = schedule_provider.data_revision(USER)

        self.provider.list_tasks(USER)
        self.provider.list_routines(USER)
        self.provider.get_settings(USER)

        self.assertEqual(schedule_provider.data_revision(USER), before)

    def test_the_solver_settings_count_although_they_live_with_the_channels(self):
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1}})
        before = schedule_provider.data_revision(USER)

        self.provider.update_schedule_settings(USER, {"planning_days": 21})

        self.assertNotEqual(schedule_provider.data_revision(USER), before)

    def test_it_is_per_user(self):
        before = schedule_provider.data_revision(USER)

        self.provider.add_task(USER + 1, task())

        self.assertEqual(schedule_provider.data_revision(USER), before)

    def test_it_never_reaches_the_disk(self):
        self.provider.add_task(USER, task())

        stored = schedule_provider.get_schedule_file(USER).read_text()

        self.assertNotIn("revision", stored)


class TestFolders(ProviderTestCase):
    """A folder groups tasks for the person keeping them; every way into the data keeps it."""

    def folder(self, name: str = "Work") -> int:
        return self.provider.add_folder(USER, name)

    def filed(self, folder_id: int, name: str = "Read", minutes: int = 30) -> int:
        new = task(name, minutes)
        new["folder_id"] = folder_id
        return self.provider.add_task(USER, new)

    def test_a_task_is_stored_in_its_folder(self):
        work = self.folder()
        task_id = self.filed(work)
        self.assertEqual(self.provider.get_task(USER, task_id).folder_id, work)

    def test_editing_a_task_elsewhere_keeps_its_folder(self):
        # `/task edit` and the agent name only the fields they change.
        work = self.folder()
        task_id = self.filed(work)

        self.provider.update_task(USER, task_id, {"name": "Read more"})
        ScheduleAgentTools(USER).edit_task(task_id, duration_min=45)

        stored = self.provider.get_task(USER, task_id)
        self.assertEqual((stored.name, stored.folder_id), ("Read more", work))

    def test_a_task_cannot_go_into_a_folder_that_is_not_there(self):
        with self.assertRaises(ScheduleValidationError):
            self.filed(7)
        self.assertEqual(self.provider.list_tasks(USER), [])

        task_id = self.provider.add_task(USER, task())
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_task(USER, task_id, {"folder_id": 7})
        self.assertIsNone(self.provider.get_task(USER, task_id).folder_id)

    def test_only_a_whole_number_names_a_folder(self):
        # `True == 1 == 1.0` in Python; neither may pass for folder 1.
        self.assertEqual(self.folder(), 1)
        task_id = self.provider.add_task(USER, task())
        for folder_id in (True, 1.0, "1"):
            with self.subTest(folder_id=folder_id), self.assertRaises(ScheduleValidationError):
                self.provider.update_task(USER, task_id, {"folder_id": folder_id})
        self.assertIsNone(self.provider.get_task(USER, task_id).folder_id)

    def test_a_completed_task_keeps_its_folder(self):
        work = self.folder()
        task_id = self.filed(work, minutes=30)
        self.provider.spend_task_time(USER, task_id, 30)

        [done] = self.provider.list_completed_tasks(USER)
        self.assertEqual(done.folder_id, work)

    def test_removing_a_folder_leaves_its_tasks_in_none(self):
        work, home = self.folder("Work"), self.folder("Home")
        open_id = self.filed(work, "Open")
        done_id = self.filed(work, "Done", minutes=10)
        other_id = self.filed(home, "Other")
        self.provider.spend_task_time(USER, done_id, 10)

        self.assertTrue(self.provider.remove_folder(USER, work))

        self.assertEqual([f.name for f in self.provider.list_folders(USER)], ["Home"])
        self.assertIsNone(self.provider.get_task(USER, open_id).folder_id)
        self.assertIsNone(self.provider.list_completed_tasks(USER)[0].folder_id)
        self.assertEqual(self.provider.get_task(USER, other_id).folder_id, home)
        self.assertFalse(self.provider.remove_folder(USER, work))

    def test_two_folders_cannot_share_a_name(self):
        self.folder("Work")
        home = self.folder("Home")

        with self.assertRaises(ScheduleValidationError):
            self.folder("work")
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_folder(USER, home, {"name": "WORK"})

        # Renaming a folder to its own name in other letters is no clash.
        self.provider.update_folder(USER, home, {"name": "HOME"})
        self.assertEqual([f.name for f in self.provider.list_folders(USER)], ["Work", "HOME"])

    def test_a_name_is_stored_and_compared_clean(self):
        # " work " beside "Work" would read as the same folder twice.
        work = self.provider.add_folder(USER, "  Deep\twork \n")
        self.assertEqual(self.provider.get_folder(USER, work).name, "Deep work")

        with self.assertRaises(ScheduleValidationError):
            self.folder(" deep work ")
        home = self.folder("Home")
        self.provider.update_folder(USER, home, {"name": " Home\r\n"})
        self.assertEqual(self.provider.get_folder(USER, home).name, "Home")

    def test_names_that_look_the_same_are_the_same_name(self):
        # "й" typed whole, and as "и" with a breve: one name, stored the one way.
        whole, apart = "Мій", "Мі\u0438\u0306"
        self.assertNotEqual(whole, apart)
        mine = self.folder(apart + "  справи")
        self.assertEqual(self.provider.get_folder(USER, mine).name, whole + " справи")
        with self.assertRaises(ScheduleValidationError):
            self.folder(whole + " справи")

        self.folder("Work")
        for same in ("Work\u200b", "\u200dWORK", "Ｗｏｒｋ", "Work\u00a0"):
            with self.subTest(same=same), self.assertRaises(ScheduleValidationError):
                self.folder(same)
        # A name of nothing that shows is no name.
        with self.assertRaises(ScheduleValidationError):
            self.folder("\u200b\u200e")
        # What shows nothing is not taken out of the name itself: an emoji is held together by one.
        family = "\U0001f468\u200d\U0001f469\u200d\U0001f467"
        self.assertEqual(self.provider.get_folder(USER, self.folder(family)).name, family)

    def test_a_folder_needs_a_name_and_not_too_long_a_one(self):
        # Held by the provider, so a command naming folders one day keeps it too.
        for name in ("  ", "\n\t", None, 5, "x" * (schedule_provider.MAX_FOLDER_NAME_LENGTH + 1)):
            with self.subTest(name=str(name)[:5]), self.assertRaises(ScheduleValidationError):
                self.folder(name)
        self.assertEqual(self.provider.list_folders(USER), [])
        # What counts is the name as stored: blanks around it are not part of it.
        padded = " " + "x" * schedule_provider.MAX_FOLDER_NAME_LENGTH + " "
        self.assertEqual(self.provider.get_folder(USER, self.folder(padded)).name, padded.strip())

        work = self.folder("Work")
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_folder(USER, work, {"name": ""})
        self.assertEqual(self.provider.get_folder(USER, work).name, "Work")

    def test_a_folder_id_is_never_given_out_twice(self):
        # A page or a second tab still holding the id of a deleted folder
        # must not find it naming a new one.
        self.folder("Work")
        home = self.folder("Home")
        self.provider.remove_folder(USER, home)
        self.assertNotEqual(self.folder("Garden"), home)

        with self.assertRaises(ScheduleValidationError):
            self.provider.add_folder(USER, "Garden")

    def test_nor_once_a_backup_is_put_back(self):
        # The agent's revert puts the whole file back; a folder made since is
        # gone again, but its id was given out, and a page may still hold it.
        self.folder("Work")
        backup = self.provider.create_backup(USER)
        later = self.folder("Home")
        self.provider.restore_backup(USER, backup)

        self.assertEqual([f.name for f in self.provider.list_folders(USER)], ["Work"])
        self.assertNotEqual(self.folder("Garden"), later)
        self.assertEqual(backup["last_folder_id"], 1)  # the backup handed in is left as it was

    def test_the_folder_limit_holds(self):
        self.limit(1, "folders")
        self.folder("Work")
        with self.assertRaises(ScheduleLimitError):
            self.folder("Home")

    def order(self) -> list[str]:
        return [f.name for f in self.provider.list_folders(USER)]

    def test_folders_are_kept_in_the_order_they_are_placed_in(self):
        work, home, garden = self.folder("Work"), self.folder("Home"), self.folder("Garden")
        self.assertEqual(self.order(), ["Work", "Home", "Garden"])

        placed = self.provider.place_folder(USER, garden, before=work)
        self.assertEqual([f.name for f in placed], ["Garden", "Work", "Home"])
        self.assertEqual(self.order(), ["Garden", "Work", "Home"])

        self.provider.place_folder(USER, garden)
        self.assertEqual(self.order(), ["Work", "Home", "Garden"])
        self.provider.place_folder(USER, work, before=garden)
        self.assertEqual(self.order(), ["Home", "Work", "Garden"])
        self.provider.place_folder(USER, garden, after=home)
        self.assertEqual(self.order(), ["Home", "Garden", "Work"])
        self.provider.place_folder(USER, home, after=work)
        self.assertEqual(self.order(), ["Garden", "Work", "Home"])
        # A new folder goes last, wherever the others were put.
        self.folder("Study")
        self.assertEqual(self.order(), ["Garden", "Work", "Home", "Study"])
        self.assertEqual(garden, self.provider.list_folders(USER)[0].id)

    def test_a_folder_placed_after_one_goes_right_after_it_whatever_followed_it(self):
        # Dropped below Work on a page that showed Home after it: Home has
        # moved since in another tab, and Study was made there.
        work, home, garden = self.folder("Work"), self.folder("Home"), self.folder("Garden")
        self.provider.place_folder(USER, home, before=work)
        self.folder("Study")
        self.provider.place_folder(USER, garden, after=work)
        self.assertEqual(self.order(), ["Home", "Work", "Garden", "Study"])

    def test_a_folder_already_in_its_place_writes_nothing(self):
        work, home = self.folder("Work"), self.folder("Home")
        with mock.patch.object(self.provider, "_save_data") as save:
            self.provider.place_folder(USER, work, before=home)
            self.provider.place_folder(USER, home, after=work)
            self.provider.place_folder(USER, home)
        save.assert_not_called()

    def test_placing_a_folder_changes_nothing_a_solve_reads(self):
        work, home = self.folder("Work"), self.folder("Home")
        revision = schedule_provider.data_revision(USER)
        self.provider.place_folder(USER, home, before=work)
        self.assertEqual(schedule_provider.data_revision(USER), revision)

    def test_a_folder_is_placed_only_among_folders_that_are_there(self):
        work = self.folder("Work")
        home = self.folder("Home")
        with self.assertRaises(ScheduleItemNotFoundError):
            self.provider.place_folder(USER, 99)
        # Gone meanwhile, say: there is no telling where the user meant it.
        # Home is moved, so that `True`, which equals Work's id 1, gets past
        # being the folder itself to the check that it is a folder's id at all.
        for beside in (99, True, "1", 1.0):
            for side in ("before", "after"):
                with self.subTest(beside=beside, side=side), self.assertRaises(ScheduleValidationError):
                    self.provider.place_folder(USER, home, **{side: beside})
        for side in ("before", "after"):
            with self.subTest(side=side), self.assertRaises(ScheduleValidationError):
                self.provider.place_folder(USER, work, **{side: work})
        with self.assertRaises(ScheduleValidationError):
            self.provider.place_folder(USER, home, before=work, after=work)
        self.assertEqual(self.order(), ["Work", "Home"])

    def test_a_task_stored_before_there_were_folders_is_in_none(self):
        task_id = self.provider.add_task(USER, task())
        path = schedule_provider.get_schedule_file(USER)
        data = json.loads(path.read_text())
        del data["tasks"][0]["folder_id"]
        path.write_text(json.dumps(data))

        self.assertIsNone(self.provider.get_task(USER, task_id).folder_id)


class TestOneWayIn(ProviderTestCase):
    """Every rule an item keeps is the provider's, so it holds whoever makes or changes the item."""

    def test_a_name_too_long_is_refused_from_every_way_in(self):
        long = "x" * (schedule_provider.MAX_NAME_LENGTH + 1)
        task_id = self.provider.add_task(USER, task())
        for attempt in (
            lambda: self.provider.add_task(USER, task(long)),
            lambda: self.provider.update_task(USER, task_id, {"name": long}),
            lambda: ScheduleAgentTools(USER).add_task(long, 30),
            lambda: ScheduleAgentTools(USER).edit_task(task_id, name=long),
        ):
            with self.subTest(), self.assertRaisesRegex(ScheduleValidationError, "limited to 100"):
                attempt()
        self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["Read"])

    def test_what_was_stored_before_a_rule_is_not_refused_for_an_edit_of_something_else(self):
        task_id = self.provider.add_task(USER, task())
        path = schedule_provider.get_schedule_file(USER)
        data = json.loads(path.read_text())
        data["tasks"][0]["name"] = "x" * 300
        path.write_text(json.dumps(data))

        self.assertEqual(self.provider.update_task(USER, task_id, {"priority": 7}).priority, 7)
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_task(USER, task_id, {"name": "y" * 300})

    def test_the_rules_on_a_task(self):
        task_id = self.provider.add_task(USER, task())
        for changes in (
            {"priority": 11},
            {"priority": -1},
            {"duration": datetime.timedelta(0)},
            {"break_duration": datetime.timedelta(minutes=-5)},
            {"description": "d" * (schedule_provider.MAX_DESCRIPTION_LENGTH + 1)},
            {
                "min_chunk_duration": datetime.timedelta(minutes=60),
                "max_chunk_duration": datetime.timedelta(minutes=30),
            },
            {"depends_on": [99]},
            {"depends_on": [task_id]},
            {"name": "   "},
            {"weekdays": [1]},
            {"id": 7},
        ):
            with self.subTest(changes=changes), self.assertRaises(ScheduleValidationError):
                self.provider.update_task(USER, task_id, changes)
        self.assertEqual(self.provider.get_task(USER, task_id), self.provider.list_tasks(USER)[0])

    def test_a_routine_keeps_only_the_time_its_type_uses(self):
        routine_id = self.provider.add_routine(USER, routine())
        made = self.provider.update_routine(
            USER, routine_id, {"type": "flexible", "deadline_time": datetime.time(21, 0)}
        )
        self.assertEqual((made.time, made.deadline_time), (None, datetime.time(21, 0)))
        with self.assertRaisesRegex(ScheduleValidationError, "require a specific time"):
            self.provider.update_routine(USER, routine_id, {"type": "fixed"})
        with self.assertRaisesRegex(ScheduleValidationError, "weekdays"):
            self.provider.update_routine(USER, routine_id, {"repeat": "weekly"})

    def test_a_change_that_changes_nothing_writes_nothing(self):
        task_id = self.provider.add_task(USER, task())
        with mock.patch.object(schedule_provider, "write_json") as write:
            self.provider.update_task(USER, task_id, {"name": "Read", "priority": 1})
        write.assert_not_called()

    def test_a_field_changed_since_it_was_read_and_changed_again_is_a_conflict(self):
        task_id = self.provider.add_task(USER, task())
        read = schedule_provider.task_to_dict(self.provider.get_task(USER, task_id))
        self.provider.update_task(USER, task_id, {"priority": 3})

        with self.assertRaises(ScheduleConflictError) as caught:
            self.provider.update_task(USER, task_id, {"priority": 5}, base=read)
        self.assertEqual(caught.exception.fields, ["priority"])
        self.assertEqual(caught.exception.item["priority"], 3)
        self.assertEqual(self.provider.get_task(USER, task_id).priority, 3)

        # Another field, changed over the same read, is laid over what changed meanwhile.
        self.provider.update_task(USER, task_id, {"name": "Read more"}, base=read)
        stored = self.provider.get_task(USER, task_id)
        self.assertEqual((stored.name, stored.priority), ("Read more", 3))


class TestWhatIsTyped(ProviderTestCase):
    """What a command or the agent typed is judged by the provider's rules, in its words."""

    def test_sessions_that_do_not_fit_are_refused_by_the_provider(self):
        # Not by the solver's dataclass, built before any rule of ours could
        # answer, in words of its own.
        with self.assertRaises(ScheduleValidationError) as caught:
            ScheduleAgentTools(USER).add_task("Write", 60, max_chunk_duration_min=20, min_chunk_duration_min=30)
        self.assertIn("The shortest session cannot be longer than the longest", str(caught.exception))
        self.assertEqual(self.provider.list_tasks(USER), [])

    def test_a_field_an_item_does_not_have_is_refused(self):
        with self.assertRaises(ScheduleValidationError):
            self.provider.add_task(USER, {**task(), "colour": "red"})

    def test_a_whole_number_the_model_spells_as_a_fraction_is_read_whole(self):
        ScheduleAgentTools(USER).add_task("Write", 30.0, "", 5.0)
        stored = self.provider.list_tasks(USER)[0]
        self.assertEqual((stored.duration, stored.priority), (datetime.timedelta(minutes=30), 5))
        with self.assertRaises(ScheduleValidationError):
            ScheduleAgentTools(USER).add_task("Write", 30, priority=5.5)

    def test_a_length_is_whole_minutes_or_refused(self):
        # Stored in minutes: half of one would be cut off without a word.
        for fields in ({"duration": 30.5}, {"break_duration": 0.5}, {"max_chunk_duration": 20.5}):
            with self.subTest(fields=fields), self.assertRaisesRegex(ScheduleValidationError, "whole number"):
                self.provider.add_task(
                    USER, {**task(), **{k: datetime.timedelta(minutes=v) for k, v in fields.items()}}
                )
        with self.assertRaisesRegex(ScheduleValidationError, "whole number"):
            ScheduleAgentTools(USER).add_task("Write", 30.5)
        self.assertEqual(self.provider.list_tasks(USER), [])

    def test_days_named_alone_make_a_routine_weekly(self):
        routine_id = self.provider.add_routine(USER, routine())
        ScheduleAgentTools(USER).edit_routine(routine_id, weekdays=[0, 2])
        edited = self.provider.get_routine(USER, routine_id)
        self.assertEqual((edited.repeat, edited.weekdays), ("weekly", [0, 2]))

    def test_days_named_beside_another_repeat_are_refused(self):
        routine_id = self.provider.add_routine(USER, {**routine(), "repeat": "weekly", "weekdays": [1]})
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_routine(USER, routine_id, {"repeat": "daily", "weekdays": [0, 2]})
        with self.assertRaises(ScheduleValidationError):
            self.provider.add_routine(USER, {**routine(), "weekdays": [0]})


class TestIdsAreNeverGivenTwice(ProviderTestCase):
    """A number a page, a timer or a conversation still holds must never come to name another item."""

    def test_the_newest_item_of_each_kind_deleted(self):
        for add, remove in (
            (lambda: self.provider.add_task(USER, task()), self.provider.remove_task),
            (lambda: self.provider.add_routine(USER, routine()), self.provider.remove_routine),
            (lambda: self.provider.add_time_block(USER, block()), self.provider.remove_time_block),
        ):
            with self.subTest(remove=remove.__name__):
                first = add()
                remove(USER, first)
                self.assertEqual(add(), first + 1)

    def test_a_task_completed_and_cleared_from_the_history(self):
        task_id = self.provider.add_task(USER, task(minutes=10))
        self.provider.spend_task_time(USER, task_id, 10)
        self.provider.clear_completed_tasks(USER)
        self.assertEqual(self.provider.add_task(USER, task()), task_id + 1)

    def test_a_backup_put_back_does_not_wind_the_ids_back(self):
        backup = self.provider.create_backup(USER)
        made = self.provider.add_task(USER, task())
        self.provider.restore_backup(USER, backup)
        self.assertEqual(self.provider.list_tasks(USER), [])
        self.assertEqual(self.provider.add_task(USER, task()), made + 1)

    def file(self, data: dict):
        schedule_provider.write_json(schedule_provider.get_schedule_file(USER), data)

    def test_nor_in_a_file_written_before_ids_were_marked(self):
        # Such a file knows only the ids its items still have: the first write
        # that takes the newest away must mark it, whatever that write is.
        self.file({"tasks": [{"id": 1, "name": "A", "duration": 30}, {"id": 2, "name": "B", "duration": 30}]})
        self.provider.remove_task(USER, 2)
        self.assertEqual(self.provider.add_task(USER, task()), 3)

        self.file({"tasks": [], "completed_tasks": [{"id": 4, "name": "Done", "duration": 0}]})
        self.provider.clear_completed_tasks(USER)
        self.assertEqual(self.provider.add_task(USER, task()), 5)

    def test_a_block_stored_without_an_id_gets_one_on_reading_and_keeps_it(self):
        start = datetime.datetime(2026, 10, 20, 9, 0).isoformat()
        self.file({"last_time_block_id": 3, "time_blocks": [{"start": start, "end": start, "repeat": "daily"}]})
        path = schedule_provider.get_schedule_file(USER)
        on_disk = path.read_bytes()
        revision = schedule_provider.data_revision(USER)

        # Read from the solver's thread too: a read writes nothing, and moves nothing.
        ids = {block.id for _ in range(2) for block in self.provider.list_time_blocks(USER)}
        self.assertEqual(ids, {4})
        self.assertEqual(path.read_bytes(), on_disk)
        self.assertEqual(schedule_provider.data_revision(USER), revision)

        self.provider.update_time_block(USER, 4, {"name": "Sleep"})
        self.assertEqual(self.provider.add_time_block(USER, block()), 5)
        self.assertEqual([b.id for b in self.provider.list_time_blocks(USER)], [4, 5])


class TestDependencies(ProviderTestCase):
    """What an item waits for is an item that can go first: a loop has none, and the solver drops all of it."""

    def test_a_loop_of_tasks_is_refused(self):
        first = self.provider.add_task(USER, task("A"))
        second = self.provider.add_task(USER, {**task("B"), "depends_on": [first]})
        third = self.provider.add_task(USER, {**task("C"), "depends_on": [second]})
        with self.assertRaises(ScheduleValidationError) as caught:
            self.provider.update_task(USER, first, {"depends_on": [third]})
        self.assertIn("loop", str(caught.exception))
        self.assertEqual(self.provider.get_task(USER, first).depends_on, [])

    def test_a_loop_of_routines_is_refused(self):
        first = self.provider.add_routine(USER, routine("A"))
        second = self.provider.add_routine(USER, {**routine("B"), "depends_on": [first]})
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_routine(USER, first, {"depends_on": [second]})

    def test_waiting_on_the_same_item_two_ways_is_no_loop(self):
        first = self.provider.add_task(USER, task("A"))
        second = self.provider.add_task(USER, {**task("B"), "depends_on": [first]})
        third = self.provider.add_task(USER, task("C"))
        self.provider.update_task(USER, third, {"depends_on": [first, second]})
        self.assertEqual(self.provider.get_task(USER, third).depends_on, [first, second])


class TestTheShortestSession(ProviderTestCase):
    """Stored as the user said it -- none is the bot's choice -- and worked out as the task is solved."""

    def solved(self, task_id: int) -> datetime.timedelta | None:
        return schedule_provider.solver_task(self.provider.get_task(USER, task_id)).min_chunk_duration

    def test_left_to_the_bot_a_task_longer_than_a_session_may_be_cut(self):
        long = {
            "name": "Write",
            "duration": datetime.timedelta(minutes=120),
            "max_chunk_duration": datetime.timedelta(minutes=45),
        }
        task_id = self.provider.add_task(USER, long)
        self.assertIsNone(self.provider.get_task(USER, task_id).min_chunk_duration)
        self.assertEqual(self.solved(task_id), datetime.timedelta(minutes=15))

    def test_a_task_lengthened_later_is_split_as_one_made_long(self):
        short = {
            "name": "Write",
            "duration": datetime.timedelta(minutes=30),
            "max_chunk_duration": datetime.timedelta(minutes=45),
        }
        task_id = self.provider.add_task(USER, short)
        self.assertIsNone(self.solved(task_id))  # one session, kept whole

        ScheduleAgentTools(USER).edit_task(task_id, duration_min=120)
        self.assertIsNone(self.provider.get_task(USER, task_id).min_chunk_duration)
        self.assertEqual(self.solved(task_id), datetime.timedelta(minutes=15))

    def test_what_the_user_set_is_what_is_solved(self):
        kept = {
            "name": "Write",
            "duration": datetime.timedelta(minutes=120),
            "max_chunk_duration": datetime.timedelta(minutes=45),
            "min_chunk_duration": datetime.timedelta(minutes=30),
        }
        self.assertEqual(self.solved(self.provider.add_task(USER, kept)), datetime.timedelta(minutes=30))
        whole = {"name": "Write", "duration": datetime.timedelta(minutes=120), "max_chunk_duration": None}
        self.assertIsNone(self.solved(self.provider.add_task(USER, whole)))


class TestTheFileOnDisk(ProviderTestCase):
    """Every write rewrites the user's whole file, so nothing may read a damaged one as empty and write that back."""

    def path(self) -> Path:
        return schedule_provider.get_schedule_file(USER)

    def test_one_that_is_not_a_schedule_is_kept_aside_and_the_user_starts_over(self):
        for damaged in (b'{"tasks": [{"id": 1, "na', b"\xff\xfe not text", b"[]"):
            with self.subTest(damaged=damaged):
                self.path().write_bytes(damaged)
                with self.assertLogs(schedule_provider.logger, "ERROR"):
                    self.assertEqual(self.provider.list_tasks(USER), [])
                kept = list(self.path().parent.glob(self.path().name + ".unreadable-*"))
                self.assertEqual([k.read_bytes() for k in kept], [damaged])

                # What is written next goes into a file of its own, not over the kept one.
                self.provider.add_task(USER, task())
                self.assertEqual(kept[0].read_bytes(), damaged)
                self.assertEqual(len(self.provider.list_tasks(USER)), 1)
                kept[0].unlink()
                self.path().unlink()

    def test_one_whose_lists_hold_what_is_no_item_is_kept_aside_and_the_log_says_where(self):
        good = {"id": 1, "name": "Report", "duration": 30}
        for damaged, said in (
            ({"folders": None}, "'folders' is a JSON NoneType, not a list"),
            ({"tasks": [good, "Report"]}, "'tasks' entry 1 is a JSON str, not an item"),
            ({"tasks": [{**good, "id": "1"}]}, "'tasks' entry 0 has the id '1', not a whole number"),
            ({"tasks": [{**good, "id": True}]}, "'tasks' entry 0 has the id True"),
            ({"tasks": [good], "last_task_id": "7"}, "'last_task_id' is '7', not a whole number"),
            ({"routines": [{"id": 1, "name": "Walk", "duration": "soon"}]}, "'routines' entry 0 cannot be read"),
            ({"completed_tasks": [{**good, "duration": "soon"}]}, "'completed_tasks' entry 0 cannot be read"),
        ):
            with self.subTest(damaged=damaged):
                self.path().write_text(json.dumps(damaged))
                with self.assertLogs(schedule_provider.logger, "ERROR") as logs:
                    self.assertEqual(self.provider.list_folders(USER), [])
                self.assertIn(said, logs.output[0])
                kept = list(self.path().parent.glob(self.path().name + ".unreadable-*"))
                self.assertEqual([json.loads(k.read_text()) for k in kept], [damaged])
                kept[0].unlink()

    def test_one_from_before_a_field_or_an_id_is_still_read_as_it_is(self):
        # For a day in July 2026 routines were stored without an id, as time
        # blocks were before blocks had them: such files are still about.
        old = {
            "tasks": [{"id": 1, "name": "Report", "duration": 30}],
            "routines": [{"name": "Walk", "type": "flexible", "duration": 20}],
            "time_blocks": [{"start": "2026-01-05T09:00:00", "end": "2026-01-05T10:00:00", "daily": False}],
        }
        self.path().write_text(json.dumps(old))
        with self.assertNoLogs(schedule_provider.logger, "ERROR"):
            self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["Report"])
            self.assertEqual(len(self.provider.list_time_blocks(USER)), 1)
            walk = self.provider.list_routines(USER)
        # Given an id as it is read, the same on every read, so it can be
        # changed and removed like any other.
        self.assertEqual([(r.id, r.name) for r in walk], [(1, "Walk")])
        self.assertEqual([r.id for r in self.provider.list_routines(USER)], [1])
        self.assertTrue(self.provider.remove_routine(USER, 1))
        self.assertEqual(self.provider.list_routines(USER), [])
        self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["Report"])

    def test_what_the_scheduler_itself_refuses_is_its_to_say_and_the_file_stays(self):
        # Its classes judge what they are built from, and may judge more in a
        # later version: that is no file to set aside, every user's at once.
        refused = {
            "tasks": [{"id": 1, "name": "Report", "duration": 30, "min_chunk_duration": 20, "max_chunk_duration": 10}]
        }
        self.path().write_text(json.dumps(refused))
        with self.assertNoLogs(schedule_provider.logger, "ERROR"), self.assertRaises(ValueError):
            self.provider.list_tasks(USER)
        self.assertEqual(json.loads(self.path().read_text()), refused)
        self.assertEqual(list(self.path().parent.glob("*.unreadable-*")), [])

    def test_a_file_written_while_a_bad_one_was_judged_is_not_set_aside_with_it(self):
        # The solver reads off the event loop: while it judges a bad file, a
        # write on the loop may set that aside itself and put a new one there.
        self.path().write_text(json.dumps({"folders": None}))
        replaced = {"tasks": [{"id": 1, "name": "Added meanwhile", "duration": 30}]}
        judge = schedule_provider._misshapen

        def meanwhile(data):
            wrong = judge(data)
            if wrong and self.path().exists():
                self.path().rename(self.path().with_name("elsewhere"))
                self.path().write_text(json.dumps(replaced))
            return wrong

        with mock.patch.object(schedule_provider, "_misshapen", side_effect=meanwhile):
            self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["Added meanwhile"])
        self.assertEqual(json.loads(self.path().read_text()), replaced)
        self.assertEqual(list(self.path().parent.glob("*.unreadable-*")), [])

    def test_a_file_another_reader_set_aside_first_is_read_as_none(self):
        self.path().write_text(json.dumps({"folders": None}))
        judge = schedule_provider._misshapen

        def first_elsewhere(data):
            wrong = judge(data)
            if self.path().exists():
                self.path().rename(self.path().with_name(self.path().name + ".unreadable-other"))
            return wrong

        with mock.patch.object(schedule_provider, "_misshapen", side_effect=first_elsewhere):
            self.assertEqual(self.provider.list_tasks(USER), [])
        self.assertEqual(len(list(self.path().parent.glob("*.unreadable-*"))), 1)

    def test_one_that_cannot_be_read_at_all_is_an_error_not_an_empty_schedule(self):
        self.path().mkdir()  # opening it fails the way a disk or a permission would
        with self.assertRaises(OSError):
            self.provider.list_tasks(USER)
        with self.assertRaises(OSError):
            self.provider.add_task(USER, task())

    def test_a_write_cut_short_leaves_the_file_as_it_was(self):
        self.provider.add_task(USER, task("Kept"))
        full = mock.patch("core.json_file.os.fsync", side_effect=OSError("No space left on device"))
        with full, self.assertRaises(OSError):
            self.provider.add_task(USER, task("Lost"))
        self.assertEqual([t.name for t in self.provider.list_tasks(USER)], ["Kept"])
        self.assertEqual([p.name for p in self.path().parent.iterdir()], [self.path().name])


class TestWhatMovesTheRevision(ProviderTestCase):
    """A write moves it when it changes what a solve reads, whoever writes and however."""

    def setUp(self):
        super().setUp()
        patcher = mock.patch.dict(schedule_provider._revisions, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def assert_moves(self, write, moves: bool = True):
        before = schedule_provider.data_revision(USER)
        write()
        after = schedule_provider.data_revision(USER)
        (self.assertNotEqual if moves else self.assertEqual)(after, before)

    def test_what_only_a_person_reads_does_not(self):
        task_id = self.provider.add_task(USER, task())

        def make_folder():
            self.folder_id = self.provider.add_folder(USER, "Work")

        self.assert_moves(make_folder, moves=False)
        self.assert_moves(lambda: self.provider.update_folder(USER, self.folder_id, {"name": "Job"}), moves=False)
        self.assert_moves(lambda: self.provider.update_task(USER, task_id, {"folder_id": self.folder_id}), moves=False)
        self.assert_moves(lambda: self.provider.update_task(USER, task_id, {"description": "Chapter 3"}), moves=False)
        self.assert_moves(lambda: self.provider.remove_folder(USER, self.folder_id), moves=False)

    def test_what_the_solver_reads_does(self):
        task_id = self.provider.add_task(USER, task())

        self.assert_moves(lambda: self.provider.update_task(USER, task_id, {"name": "Read more"}))
        self.assert_moves(lambda: self.provider.update_task(USER, task_id, {"priority": 7}))
        self.assert_moves(lambda: self.provider.spend_task_time(USER, task_id, 5))

    def test_writing_back_what_is_there_does_not(self):
        # As the agent's revert does when nothing was changed after all.
        self.provider.add_task(USER, task())
        self.assert_moves(lambda: self.provider.restore_backup(USER, self.provider.create_backup(USER)), moves=False)

    def test_every_field_the_solver_reads_is_one_a_stored_task_has(self):
        # The revision reads a stored task by the solver's field names: a field
        # stored under another name would change the schedule unnoticed.
        stored = schedule_provider.task_to_dict(Task(**task()))
        for name in SOLVER_TASK_FIELDS:
            with self.subTest(name):
                self.assertIn(name, stored)


class TestSolverSettings(ProviderTestCase):
    """Every rule a solver setting keeps is the provider's, so `/schedule_channel settings` and the page keep the same."""

    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(schedule_provider.channels_registry, "path", Path(tmp.name) / "channels.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1}})

    def test_one_not_set_is_at_its_default(self):
        with mock.patch.object(settings, "schedule_default_packer_timeout", 4.0, create=True):
            self.assertEqual(
                self.provider.solver_settings(USER),
                {
                    "planning_days": 14,
                    "priority_threshold": 5,
                    "packer_timeout": 4.0,
                    "gravity_timeout": 0.5,
                    "step_minutes": 1,
                },
            )

    def test_what_is_set_is_what_the_solver_is_given(self):
        self.provider.update_schedule_settings(
            USER,
            {
                "planning_days": 21,
                "priority_threshold": 7,
                "packer_timeout": 5,
                "gravity_timeout": 1.5,
                "step_minutes": 5,
            },
        )
        self.assertEqual(self.provider.get_planning_days(USER), 21)
        self.assertEqual(self.provider.get_priority_threshold(USER), 7)
        self.assertEqual(self.provider.get_timeouts(USER), {"packer": 5.0, "gravity": 1.5})
        self.assertEqual(self.provider.get_step_minutes(USER), 5)
        # Kept beside the channel ids, which stay as they were.
        self.assertEqual(schedule_provider.channels_registry.get(USER)["channel_id"], 1)

    def test_each_is_kept_to_what_it_may_be_and_a_change_refused_whole(self):
        for name, value in (
            ("planning_days", 0),
            ("planning_days", 61),
            ("planning_days", 14.5),
            ("priority_threshold", -1),
            ("priority_threshold", 11),
            ("priority_threshold", True),
            ("packer_timeout", 0),
            ("packer_timeout", 15.5),
            ("gravity_timeout", float("inf")),
            ("gravity_timeout", float("nan")),
            ("step_minutes", 7),
            ("step_minutes", "5"),
            ("solve_faster", 1),
        ):
            with self.subTest(name=name, value=value), self.assertRaises(ScheduleValidationError):
                self.provider.update_schedule_settings(USER, {"planning_days": 30, name: value})
        self.assertEqual(self.provider.get_planning_days(USER), 14)
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_schedule_settings(USER, {})

    def test_each_takes_its_limits_themselves(self):
        self.provider.update_schedule_settings(
            USER, {"planning_days": 1, "priority_threshold": 0, "packer_timeout": 15, "gravity_timeout": 0.1}
        )
        self.assertEqual(self.provider.get_planning_days(USER), 1)
        self.assertEqual(self.provider.get_priority_threshold(USER), 0)
        self.provider.update_schedule_settings(USER, {"planning_days": 60, "priority_threshold": 10})
        self.assertEqual(self.provider.get_planning_days(USER), 60)
        # Seconds are stored as seconds, however they were spelt.
        self.assertIsInstance(self.provider.get_timeouts(USER)["packer"], float)

    def test_a_number_too_big_for_a_float_is_refused_as_such(self):
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_schedule_settings(USER, {"planning_days": 10**400})
        with self.assertRaises(ScheduleValidationError):
            self.provider.update_schedule_settings(USER, {"packer_timeout": 10**400})

    def test_one_set_to_its_default_is_the_users_from_then_on(self):
        with mock.patch.object(settings, "schedule_default_packer_timeout", 3.0, create=True):
            self.provider.update_schedule_settings(USER, {"packer_timeout": 3})
        with mock.patch.object(settings, "schedule_default_packer_timeout", 8.0, create=True):
            self.assertEqual(self.provider.get_timeouts(USER)["packer"], 3.0)

    def test_a_value_stored_in_another_type_is_stored_again_in_its_own(self):
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1, "planning_days": True}})
        self.provider.update_schedule_settings(USER, {"planning_days": 1})
        self.assertIs(type(schedule_provider.channels_registry.get(USER)["planning_days"]), int)

    def test_its_limits_are_the_operators(self):
        with (
            mock.patch.object(settings, "schedule_max_planning_days", 90, create=True),
            mock.patch.object(settings, "schedule_allowed_step_minutes", [1, 10], create=True),
        ):
            self.provider.update_schedule_settings(USER, {"planning_days": 90, "step_minutes": 10})
            limits = schedule_provider.solver_setting_limits()
        self.assertEqual(limits["planning_days"]["max"], 90)
        self.assertEqual(limits["step_minutes"]["choices"], [1, 10])

    def test_a_whole_number_spelt_with_a_point_is_that_number(self):
        self.provider.update_schedule_settings(USER, {"planning_days": 21.0})
        self.assertEqual(self.provider.solver_settings(USER)["planning_days"], 21)
        self.assertIsInstance(self.provider.solver_settings(USER)["planning_days"], int)

    def test_a_setting_set_to_what_it_is_changes_nothing(self):
        self.provider.update_schedule_settings(USER, {"planning_days": 21, "step_minutes": 1})
        before = schedule_provider.data_revision(USER)
        with mock.patch.object(self.provider, "save_channels") as save:
            self.assertTrue(self.provider.update_schedule_settings(USER, {"planning_days": 21, "step_minutes": 1}))
        save.assert_not_called()
        self.assertEqual(schedule_provider.data_revision(USER), before)
        self.provider.update_schedule_settings(USER, {"step_minutes": 5})
        self.assertNotEqual(schedule_provider.data_revision(USER), before)

    def test_without_a_schedule_channel_there_is_nothing_to_keep_them_by(self):
        self.assertFalse(self.provider.update_schedule_settings(USER + 1, {"planning_days": 21}))


class TestPageSettings(ProviderTestCase):
    """How the page shows things is kept beside the channel, and is nobody else's concern."""

    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(schedule_provider.channels_registry, "path", Path(tmp.name) / "channels.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1}})

    def test_one_is_on_until_turned_off_and_leaves_the_rest_of_the_entry(self):
        self.assertEqual(self.provider.page_settings(USER), {"highlight_pointed": True})
        self.assertTrue(self.provider.update_page_settings(USER, {"highlight_pointed": False}))
        self.assertEqual(self.provider.page_settings(USER), {"highlight_pointed": False})
        self.assertEqual(schedule_provider.channels_registry.get(USER), {"channel_id": 1, "highlight_pointed": False})

    def test_neither_a_solve_nor_the_message_is_told(self):
        before = schedule_provider.data_revision(USER)
        with mock.patch.object(schedule_provider, "_shown_changed") as shown:
            self.provider.update_page_settings(USER, {"highlight_pointed": False})
        shown.assert_not_called()
        self.assertEqual(schedule_provider.data_revision(USER), before)

    def test_one_set_to_what_it_is_writes_nothing(self):
        self.provider.update_page_settings(USER, {"highlight_pointed": False})
        with mock.patch.object(self.provider, "save_channels") as save:
            self.assertTrue(self.provider.update_page_settings(USER, {"highlight_pointed": False}))
        save.assert_not_called()

    def test_what_it_may_not_be_is_refused_and_a_hand_edit_reads_as_not_set(self):
        for changes in ({}, {"highlight_pointed": 0}, {"highlight_pointed": "off"}, {"planning_days": 5}):
            with self.subTest(changes=changes), self.assertRaises(ScheduleValidationError):
                self.provider.update_page_settings(USER, changes)
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1, "highlight_pointed": 0}})
        self.assertIs(self.provider.page_settings(USER)["highlight_pointed"], True)

    def test_without_a_channel_there_is_nothing_to_keep_it_by(self):
        self.assertFalse(self.provider.update_page_settings(USER + 1, {"highlight_pointed": False}))


class TestRecalculationSettings(ProviderTestCase):
    """When a schedule is solved again on its own is the user's to set, within the operator's limits."""

    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(schedule_provider.channels_registry, "path", Path(tmp.name) / "channels.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1}})

    def operator(self, **values):
        for name, value in values.items():
            patcher = mock.patch.object(settings, name, value, create=True)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_timer_is_kept_to_when_it_is_a_whole_number_of_the_loop_s_looks(self):
        # The loop looks every shortest timer, and a timer comes round at a look.
        self.operator(schedule_min_recalculate_seconds=300)
        self.assertEqual(
            [schedule_provider.timer_is_exact(seconds) for seconds in (300, 600, 900, 450, 301)],
            [True, True, True, False, False],
        )

    def test_a_whole_number_spelt_with_a_point_is_stored_as_that_number(self):
        self.provider.update_recalculation_settings(USER, {"recalculate_every_seconds": 900.0})
        self.assertIs(type(schedule_provider.channels_registry.get(USER)["recalculate_every_seconds"]), int)

    def test_one_set_to_what_it_is_writes_nothing_and_moves_no_revision(self):
        self.provider.update_recalculation_settings(USER, {"recalculate_on_change": True})
        before = schedule_provider.data_revision(USER)
        with mock.patch.object(self.provider, "save_channels") as save:
            self.assertTrue(self.provider.update_recalculation_settings(USER, {"recalculate_on_change": True}))
        save.assert_not_called()
        self.provider.update_recalculation_settings(USER, {"recalculate_on_change": False})
        self.assertEqual(schedule_provider.data_revision(USER), before)

    def test_one_stored_in_another_type_reads_as_not_set(self):
        self.operator(schedule_loop_update_seconds=600)
        schedule_provider.channels_registry.save(
            {str(USER): {"channel_id": 1, "recalculate_on_timer": 0, "recalculate_every_seconds": "900"}}
        )
        chosen = self.provider.recalculation_settings(USER)
        self.assertIs(chosen["recalculate_on_timer"], True)
        self.assertEqual(chosen["recalculate_every_seconds"], 600)

    def test_a_timer_stored_before_the_operator_moved_the_limits_is_read_within_them(self):
        self.provider.update_recalculation_settings(USER, {"recalculate_every_seconds": 400})
        self.operator(schedule_min_recalculate_seconds=900)
        self.assertEqual(self.provider.recalculation_settings(USER)["recalculate_every_seconds"], 900)

    def test_the_shortest_timer_has_a_floor_the_operator_cannot_go_under(self):
        # It is also how often the loop wakes: at 0 it would never sleep.
        self.operator(schedule_min_recalculate_seconds=0)
        limits = schedule_provider.recalculation_limits()["recalculate_every_seconds"]
        self.assertEqual(limits["min"], schedule_provider.MIN_RECALCULATE_FLOOR_SECONDS)
        self.assertTrue(
            any("schedule_min_recalculate_seconds" in p for p in schedule_provider.recalculation_setup_problems())
        )

    def test_a_default_timer_outside_the_limits_is_said_for_the_log(self):
        self.operator(schedule_loop_update_seconds=30, schedule_min_recalculate_seconds=300)
        problems = schedule_provider.recalculation_setup_problems()
        self.assertEqual(len(problems), 1)
        self.assertIn("get 300", problems[0])

    def test_settings_used_as_written_say_nothing(self):
        self.operator(schedule_loop_update_seconds=600, schedule_min_recalculate_seconds=300)
        self.assertEqual(schedule_provider.recalculation_setup_problems(), [])


class TestWhatTheMessageIsToldOf(ProviderTestCase):
    """Every change to what the schedule message shows is announced by the provider, whoever wrote it."""

    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        patcher = mock.patch.object(schedule_provider.channels_registry, "path", Path(tmp.name) / "channels.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        schedule_provider.channels_registry.save({str(USER): {"channel_id": 1}})
        self.told = []
        self.addCleanup(schedule_provider.on_schedule_change(self.told.append))

    def test_a_write_a_solve_reads_is_announced(self):
        self.provider.add_task(USER, task())
        self.assertEqual(self.told, [USER])

    def test_one_nothing_shown_reads_is_not(self):
        self.provider.add_folder(USER, "Work")
        self.assertEqual(self.told, [])

    def test_an_undo_putting_data_back_is_announced(self):
        # The agent's revert, at its iteration limit or when cancelled, among them.
        backup = self.provider.create_backup(USER)
        self.provider.add_task(USER, task())
        self.told.clear()

        self.provider.restore_backup(USER, backup)

        self.assertEqual(self.told, [USER])

    def test_the_solver_s_and_the_recalculation_settings_are_announced(self):
        self.provider.update_schedule_settings(USER, {"planning_days": 21})
        self.provider.update_recalculation_settings(USER, {"recalculate_on_change": True})
        self.assertEqual(self.told, [USER, USER])

    def test_a_setting_set_to_what_it_is_is_not(self):
        self.provider.update_recalculation_settings(USER, {"recalculate_on_change": False})
        self.provider.update_recalculation_settings(USER, {"recalculate_on_change": False})
        self.assertEqual(self.told, [USER])

    def test_a_listener_that_fails_does_not_fail_the_write(self):
        def broken(user_id):
            raise RuntimeError("no Discord")

        self.addCleanup(schedule_provider.on_schedule_change(broken))
        with self.assertLogs(schedule_provider.logger, "ERROR"):
            self.provider.add_task(USER, task())
        self.assertEqual(len(self.provider.list_tasks(USER)), 1)

    def test_one_that_stopped_listening_is_told_nothing(self):
        heard = []
        stop = schedule_provider.on_schedule_change(heard.append)
        stop()
        self.provider.add_task(USER, task())
        self.assertEqual(heard, [])
