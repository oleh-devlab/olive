import asyncio
import collections
import dataclasses
import datetime
import inspect
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass

import settings

from core.time_utils import tz
from modules.automatic_timetable_py.src.scheduler import Scheduler
from modules.schedule_models import NOT_CALCULATED, ScheduleItem, SolvedSchedule
from modules.schedule_provider import ScheduleProvider, data_revision, on_data_change, solver_task
from modules import schedule_stats

_solver_lock = asyncio.Lock()


@dataclass(frozen=True, slots=True)
class _Solve:
    schedule: SolvedSchedule
    # The user's data revision when the solve read their data.
    revision: int
    # What it read (`ScheduleProvider.solve_inputs`): data put back as it was --
    # an undo, an edit and its reverse -- moves the revision, and is still the
    # data this solved.
    inputs: object = None


@dataclass(frozen=True, slots=True)
class _Failure:
    """A solve that raised -- most often out of time -- kept like a solve: its error is the answer over the same data."""

    at: datetime.datetime
    revision: int
    inputs: object
    error: Exception


# The last solve of each user, the last that failed when it is newer, and the
# one running for them now. In memory only, like the revisions they are checked
# against: after a restart the first caller solves afresh.
_last_solves: dict[int, _Solve] = {}
_failures: dict[int, _Failure] = {}
_running: dict[int, asyncio.Task] = {}

# Whether the loop that runs the timers is loaded (`run_timers`): without it a
# timer never comes round, whatever the user set -- the schedule message and the
# page then say it is not recalculated on a timer, and that holds.
_timers_run = threading.Event()


def run_timers(running: bool):
    if running:
        _timers_run.set()
    else:
        _timers_run.clear()


# What ends the solver early for the user it is running for: set by a write to
# their data, which makes the answer it is working on one nobody will be shown.
# A solve can take minutes, and they are minutes of every other user's wait too.
_stops: dict[int, threading.Event] = {}

# Whether the vendored scheduler can be stopped at all. One pinned before it
# learnt to runs every solve to its end, as all of them used to.
_STOPPABLE = "stop" in inspect.signature(Scheduler.solve).parameters

# A solve that ran to its end over data that changed under it sends the caller
# round again, and with a scheduler that cannot be stopped that could go on for
# ever; after this many the caller gets the latest one there is. A solve that
# was stopped is not counted: it cost no more than the wait for the write.
MAX_SOLVES_PER_CALL = 3


def _stop_outdated_solve(client_ID: int):
    stop = _stops.get(client_ID)
    if stop is not None:
        stop.set()


on_data_change(_stop_outdated_solve)


def format_skipped_routines(skipped) -> list[str]:
    """Name each skipped routine once, with the days it was missed on.

    A routine runs at most once a day — it carries a single `time` or
    `deadline_time` — so the day alone identifies a missed occurrence, and the
    clock time would be the same number repeated after every date.
    """
    days_by_routine = collections.defaultdict(list)
    names = {}

    for sr in skipped:
        t = sr.task
        # The expander tags every day's copy with the routine it came from, so
        # the days group without taking the `r_{id}_{date}` task id apart. A
        # routine with no id of its own is its own key, by name.
        key = getattr(t, "routine_id", None) or t.name
        names.setdefault(key, t.name)

        day = t.deadline.strftime("%d.%m") if t.deadline else "no deadline"

        # Two occurrences cannot share a day, but a day printed twice would look
        # like a bug to the reader either way.
        if day not in days_by_routine[key]:
            days_by_routine[key].append(day)

    threshold = getattr(settings, "schedule_skipped_routine_collapse_threshold", 3)

    return [
        f"{names[key]} (missed {len(days)} times)" if len(days) > threshold else f"{names[key]}: {', '.join(days)}"
        for key, days in days_by_routine.items()
    ]


def _load_scheduler(client_ID: int, provider: ScheduleProvider, planning_days: int) -> Scheduler | None:
    """A scheduler holding everything the user has, or None when there is nothing to solve."""
    tasks = provider.list_tasks(client_ID)
    routines = provider.list_routines(client_ID)

    if not tasks and not routines:
        return None

    # TODO: expose the solver's `max_horizon_days` as a per-user setting next to
    # `planning_days` and the rest in `ScheduleProvider.get_settings()`. The
    # solver now grows its horizon on demand and stops at this ceiling (365 days
    # by default), so a user with a dense calendar can silently be planned a year
    # out and hit the packer timeout instead of getting a shorter schedule.
    scheduler = Scheduler(
        min_horizon_days=planning_days,
        priority_threshold=provider.get_priority_threshold(client_ID),
        step_minutes=provider.get_step_minutes(client_ID),
    )

    for task in tasks:
        scheduler.add_task(solver_task(task))
    for time_block in provider.list_time_blocks(client_ID):
        scheduler.add_time_block(time_block)
    for routine in routines:
        scheduler.add_routine(routine)

    return scheduler


def _task_items(scheduled_tasks) -> Iterator[ScheduleItem]:
    """A task placed whole is one item; a task split into sessions is one per session."""
    for st in scheduled_tasks:
        # A whole task and a session both carry the times, so one loop covers both.
        sessions = st.chunks or [st]

        for index, session in enumerate(sessions, start=1):
            yield ScheduleItem(
                item_type="task",
                task_name=st.task.name,
                dt_start=session.start_time,
                dt_end=session.end_time,
                session_index=str(index),
                total_sessions=len(sessions),
                algo_notes="",
                item_id=st.task.id,
            )


def _routine_items(scheduled_routines) -> Iterator[ScheduleItem]:
    for sr in scheduled_routines:
        yield ScheduleItem(
            item_type="fixed_routine" if getattr(sr, "routine_type", "") == "fixed" else "flexible_routine",
            task_name=sr.task.name,
            dt_start=sr.start_time,
            dt_end=sr.end_time,
            session_index="1",
            total_sessions=1,
            algo_notes="",
            item_id=getattr(sr, "routine_id", None),
        )


def _time_block_items(scheduled_blocks) -> Iterator[ScheduleItem]:
    for tb in scheduled_blocks:
        yield ScheduleItem(
            item_type="time_block",
            task_name=tb.name,
            dt_start=tb.start_time,
            dt_end=tb.end_time,
            session_index="1",
            total_sessions=1,
            algo_notes="",
            item_id=getattr(tb, "id", None),
        )


def items_from_result(result) -> list[ScheduleItem]:
    """Everything the solver placed, as one chronological list."""
    items = [
        *_task_items(result.scheduled_tasks),
        *_routine_items(result.scheduled_routines),
        *_time_block_items(getattr(result, "scheduled_timeblocks", [])),
    ]
    items.sort(key=lambda item: item.dt_start)

    return items


def _solve_sync(client_ID: int, stop: threading.Event) -> SolvedSchedule | None:
    """Solve the user's schedule, or return None if `stop` cut the solve short."""
    computed_at = datetime.datetime.now(tz)
    provider = ScheduleProvider()
    planning_days = provider.get_planning_days(client_ID)

    scheduler = _load_scheduler(client_ID, provider, planning_days)
    if scheduler is None:
        return SolvedSchedule(planning_days=planning_days, status="NO_DATA", computed_at=computed_at)

    # Pass the timezone-aware start time so that it matches the timezone-aware deadlines
    now_tz = computed_at.replace(second=0, microsecond=0)
    workers = getattr(settings, "schedule_compute_workers", 1)
    stoppable = {"stop": stop} if _STOPPABLE else {}

    start_perf = time.perf_counter()
    result = scheduler.solve(
        start_time=now_tz, timeouts=provider.get_timeouts(client_ID), num_search_workers=workers, **stoppable
    )
    solve_time = time.perf_counter() - start_perf

    # A stopped solve comes back with whatever it had by then, most often
    # nothing — which must not be read as the solver timing out.
    if _STOPPABLE and stop.is_set():
        return None

    if result.packer_status == "UNKNOWN":
        raise TimeoutError(
            f"CP-SAT solver timed out after {solve_time:.2f}s. Perhaps the planning horizon ({planning_days} days) is too long, or you've set a deadline that's too far in the future."
        )

    if not result.is_successful:
        return SolvedSchedule(
            solve_time=solve_time, planning_days=planning_days, status=result.status, computed_at=computed_at
        )

    return SolvedSchedule(
        items=items_from_result(result),
        solve_time=solve_time,
        planning_days=planning_days,
        skipped_task_ids=[st.task.id for st in getattr(result, "skipped_tasks", [])],
        skipped_routines=format_skipped_routines(getattr(result, "skipped_routines", [])),
        status=result.status,
        computed_at=computed_at,
    )


async def _solve(client_ID: int) -> _Solve | None:
    """Run the solver for one user, off the event loop, and keep what it made.

    None is a solve stopped because the user's data changed under it.
    """
    async with _solver_lock:
        # Taken right before the solve reads the data, on the event loop the
        # commands, the agent and the web editor all write from: a write after
        # this is one the solve may have missed, and shows as a newer revision
        # — and, from here until the solver returns, stops it.
        revision = data_revision(client_ID)
        inputs = ScheduleProvider().solve_inputs(client_ID)
        started = datetime.datetime.now(tz)
        stop = threading.Event()
        _stops[client_ID] = stop
        try:
            schedule = await asyncio.to_thread(_solve_sync, client_ID, stop)
        except Exception as error:
            # Kept, so that the same data is not solved again by every reader
            # and every tick, each holding the one lock for the whole timeout.
            _failures[client_ID] = _Failure(started, revision, inputs, error)
            raise
        finally:
            del _stops[client_ID]

    if schedule is None:
        return None

    _failures.pop(client_ID, None)

    # Every solve passes through here — the loop's, the reader's and the
    # agent's alike — so this is the one place that has to count them. A
    # schedule answered from the last solve is not a solve.
    schedule_stats.record(client_ID, schedule.solve_time)

    solve = _Solve(schedule, revision, inputs)
    _last_solves[client_ID] = solve
    return solve


def _join_or_start(client_ID: int) -> asyncio.Future:
    """The solve running for this user, or a new one: never two at once."""
    task = _running.get(client_ID)
    if task is None:
        task = asyncio.create_task(_solve(client_ID))
        _running[client_ID] = task
        task.add_done_callback(lambda _: _running.pop(client_ID, None))

    # One caller giving up must not cancel the solve the others are waiting on.
    return asyncio.shield(task)


def _not_calculated(client_ID: int) -> SolvedSchedule:
    return SolvedSchedule(planning_days=ScheduleProvider().get_planning_days(client_ID), status=NOT_CALCULATED)


def _unchanged_since(client_ID: int, attempt: _Solve | _Failure) -> bool:
    """Whether the user's data is what the attempt read: the revision where it was, or put back as it was."""
    revision = data_revision(client_ID)
    if attempt.revision == revision:
        return True
    if attempt.inputs is None or attempt.inputs != ScheduleProvider().solve_inputs(client_ID):
        return False
    # Read again and equal, with no await between: stamped with the revision now,
    # so the file is not read for it again until the next write.
    restamped = dataclasses.replace(attempt, revision=revision)
    if isinstance(attempt, _Solve):
        _last_solves[client_ID] = restamped
    else:
        _failures[client_ID] = restamped
    return True


def _last_attempt_at(client_ID: int) -> datetime.datetime | None:
    """When the user's schedule was last solved, or last failed to be: where their timer counts from."""
    last = _last_solves.get(client_ID)
    failure = _failures.get(client_ID)
    times = [at for at in (last.schedule.computed_at if last else None, failure.at if failure else None) if at]
    return max(times, default=None)


def _tried_since_start(client_ID: int) -> bool:
    return client_ID in _last_solves or client_ID in _failures


def _timer_came_round(
    client_ID: int, chosen: dict, now: datetime.datetime | None = None, slack_seconds: float = 0.0
) -> bool:
    """Whether the time the user set has passed since their last attempt -- at once with none since the start.

    Never while the loop running the timers is not (`run_timers`): blacklisted,
    there are none, and what the user is shown says so.
    """
    if not chosen["recalculate_on_timer"] or not _timers_run.is_set():
        return False
    if not _tried_since_start(client_ID):
        return True
    last_at = _last_attempt_at(client_ID)
    if last_at is None:
        return False
    now = now or datetime.datetime.now(tz)
    elapsed = (now - last_at).total_seconds()
    return elapsed + slack_seconds >= chosen["recalculate_every_seconds"]


def _answer_unasked(client_ID: int) -> SolvedSchedule | None:
    """What a caller that did not ask for a new solve is answered, or None when it gets one: the user's choice decides.

    Their timer having come round solves -- with nothing tried since the
    start, that is its first round. Else the last attempt over data that has
    not changed since is the answer: its schedule, or the error it failed
    with. Over data changed since, a user whose schedule is recalculated after
    changes gets a new solve; anyone else, the last schedule marked as out of
    date -- or, with none, `NOT_CALCULATED`, unless the last attempt failed,
    whose error is then still the latest word.
    """
    chosen = ScheduleProvider().recalculation_settings(client_ID)
    if _timer_came_round(client_ID, chosen):
        return None

    last = _last_solves.get(client_ID)
    # A failure is kept only until a solve succeeds: one there is the latest attempt.
    latest = _failures.get(client_ID) or last

    if latest is None:
        if chosen["recalculate_on_change"] and data_revision(client_ID) > 0:
            return None
        return _not_calculated(client_ID)

    if _unchanged_since(client_ID, latest):
        if isinstance(latest, _Failure):
            raise latest.error.with_traceback(None)
        return latest.schedule

    if chosen["recalculate_on_change"]:
        return None
    if last is not None:
        return dataclasses.replace(last.schedule, outdated=True)
    raise latest.error.with_traceback(None)


async def get_solved_schedule(client_ID: int, *, force: bool = False) -> SolvedSchedule:
    """
    The user's schedule: their last solve while their data has not changed
    since, and, once it has, a new solve -- if their schedule is recalculated
    after changes; else the last one, marked `outdated`. With no solve kept
    since the bot started, a new one if their schedule is recalculated on a
    timer, else a schedule `NOT_CALCULATED`. Their timer having come round
    solves too, whoever asks first, the loop or a reader. A solve that failed
    is answered with its error, the same way, until something solves again.

    `force` asks for a new solve whatever the user chose: the reader asking
    for one (the refresh button, Recalculate on the page), or the loop when
    their timer has come round (`timer_due`) -- a schedule starts at the
    moment it was solved. Either way a solve already running for the user is
    joined rather than doubled.

    A write while a solve is running stops it. A caller that asked for a
    solve starts the next one over the new data, and one that did not is
    answered as above -- so a run of edits is solved once, after the last of
    them, rather than once each.
    """
    rounds = 0
    while True:
        if not force:
            answer = _answer_unasked(client_ID)
            if answer is not None:
                return answer

        solve = await _join_or_start(client_ID)

        # A stopped solve is none: the caller that asked for one still has to
        # be given one.
        if solve is None:
            continue

        # The solve asked for was made: from here on the user's choice decides,
        # over the data it may have missed.
        force = False

        if _unchanged_since(client_ID, solve):
            return solve.schedule

        rounds += 1
        if rounds >= MAX_SOLVES_PER_CALL:
            return solve.schedule


def timer_due(
    client_ID: int, now: datetime.datetime | None = None, slack_seconds: float = 0.0, stored: dict | None = None
) -> bool:
    """Whether the user's timer has come round: the loop then solves their schedule anew.

    Never for a user whose schedule is not recalculated on a timer, nor while
    a solve is running for them -- the start of the bot sets one going for
    every timer, and that is its first round. Else at once with nothing tried
    since the start, and once the time they set has passed since their last
    solve, however it came about, or since their last solve that failed: a
    failing one is not tried again at every tick, each holding the one solver
    lock for its whole timeout.

    `slack_seconds` is how much early still counts: the loop's half a tick,
    so that a timer comes round at the tick nearest to it. `stored` is the
    user's registry entry, when the loop has read it for everyone at once.
    """
    if client_ID in _running:
        return False
    chosen = ScheduleProvider().recalculation_settings(client_ID, stored)
    return _timer_came_round(client_ID, chosen, now, slack_seconds)
