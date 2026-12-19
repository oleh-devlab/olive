# Known issues

Bugs that were found and are not fixed yet. Each entry says where the bug is, what a user sees, why it happens and what the fix should be. Remove an entry in the same commit that fixes it.

## The schedule agent's automatic revert erases changes made while it ran

**Where:** `AIAssistantCog.on_message` in `src/cogs/olive.py` (the `schedule_debouncer.submit` call), `TaskDebouncer` in `src/core/utils.py`, `run_schedule_agent` in `src/modules/schedule_agent.py` (the `except asyncio.CancelledError` and "reached max iterations" branches).

**What a user sees:**

1. User A's agent has already changed the schedule and is waiting for the model. Meanwhile A makes a folder on the web page and files tasks into it (or changes something with `/task`). User B, on the same Discord server, posts in **their own** tasks channel. A's agent is cancelled and restores A's schedule file from the snapshot taken when it started. Everything A changed in the meantime is gone, and nothing says so.
2. If B posts within 3 seconds of A, A's agent never even starts, and A's message gets no answer. (Only if B has agreed to the LLM's terms: without that, `on_message` returns before it reaches the debouncer.)
3. If the agent runs out of `MAX_ITERATIONS`, it restores the start-of-run snapshot the same way. It does not check whether anything was changed on the page or by a command in the meantime. Its reply then says "your schedule remains unmodified".
4. A change the agent only tried counts as one: a task past the limit, an edit of a task that is not there. The snapshot is then written back on cancel or at `MAX_ITERATIONS` although the agent changed nothing, with the same loss as above, and a finished answer offers an Undo for nothing.

**Why:**

- **The debouncer is keyed by server, not by user.** The agent is started with `schedule_debouncer.submit(guild_id, …)`, and `TaskDebouncer` cancels the earlier task under the same key. So a message from anyone, in any tasks channel on the server, cancels anyone else's agent. The agent's conversation context, meanwhile, is kept per channel, so the two keys disagree.
- **A refused call arms the revert.** `log_tool` in `src/modules/schedule_agent_tools.py` sets `schedule_modified` before it calls the tool, so a call that raises has set it too. The loop's own `schedule_modified` is set only once a tool returned, but the revert reads the tools' flag.
- **The revert restores the whole file without checking.** `restore_backup(user_id, backup_data)` writes the snapshot over whatever is on disk. The manual undo (`UndoScheduleView`) already does this right: it compares the current state with what the agent left and asks again if it changed. The automatic revert does not.

**What the fix should be:**

1. Key `schedule_debouncer` by the tasks channel, as the context is: `message.channel.id`. A new message then cancels only the same user's agent, which is the conversation it continues.
2. Revert automatically only while the file is still what the agent's last write left. Otherwise leave it as it is and tell the user the agent's changes were not undone because the schedule changed meanwhile. For that, the agent has to remember the state after each of its own writes, not only at the start.
3. Set `schedule_modified` in `log_tool` once the tool has returned, not before it is called.
4. After the revert at `MAX_ITERATIONS`, say what was undone rather than that nothing changed.
5. Longer term, revert only the agent's own changes rather than the whole file: both the automatic revert and the Undo button restore the whole schedule today. The provider already has what that needs: `ScheduleProvider.update` takes the item as the agent left it as `base` and refuses, with `ScheduleConflictError`, a field changed since by someone else, so each of the agent's edits can be undone as an update of its own, a create as a remove.

**Until it is fixed:** don't change the schedule on the page or with commands while the agent is answering.

## Tasks created before the change keep a shortest session the bot chose for them

**Where:** the stored `min_chunk_duration` of tasks in `data/*_schedule.json` written before `solver_task` in `src/modules/schedule_provider.py` took over working it out.

**Background:** a task's shortest session is how short a piece the bot may cut the task into. It used to be worked out once, when the task was created (`calculate_chunk_durations`, since removed): when the user left it empty and the task was longer than one session, the bot stored the shorter of 15 minutes and the longest session, in the same field a typed value goes into. A task created as one session got nothing stored, which tells the solver not to cut it at all. The web page saved every edit as a whole new task, which worked the value out again, so a task lengthened there was cut into sessions; but one lengthened with `/task edit` or by the agent kept nothing stored, and a 30-minute task made three hours long that way was placed as one three-hour piece, past its 45-minute longest session, or did not fit. Now an empty field means "the bot chooses", and `solver_task` works the value out each time the schedule is solved, so a lengthened task is cut into sessions as it should be. That needed nothing rewritten.

**What a user sees,** for a task created before, long enough then to get the bot's 15 minutes stored:

1. Shortened afterwards to fit in one session, it may still be cut into 15-minute pieces, where the bot would now keep it whole.
2. Given a longest session under 15 minutes, the edit is refused: the shortest session may not be longer than the longest, and the user never typed the 15 that is in the way. Clearing the shortest session first, or setting it with the longest, gets past it.

**Why:** a stored 15 the bot chose and a 15 the user typed look the same in the file.

**What the fix could be:** a one-off script, run with the bot stopped, that empties a stored shortest session equal to the shorter of 15 minutes and the task's longest session, for tasks longer than one session. One was written and removed unrun: it would also empty a value a user typed as exactly that number, and the harm above is small enough not to be worth that. Revisit only if users run into it.

## The calendar picks its density against a stale idea of where it starts

**Where:** `CalendarGrid` in `web/src/Schedule.tsx`, the `screen` state that `room` is worked out from.

**What a user sees:** the calendar set tighter or looser than the window has room for, or, scrolling inside itself, a box shorter or taller than it should be -- most visibly after resizing the window across the narrow layout's breakpoint (700 by 700: a 345 px box where a fresh load draws 592), and after the header changes its layout or the timer panel folds.

**Why:** where the calendar starts on the page (`screen.top`) is measured when it is first drawn and on the window's `resize` event only. The resize handler measures before the page's layout has moved what is above the calendar, and nothing measures it again when that moves for another reason.

**What the fix should be:** measure it when what is above the calendar changes size, not on the window's resize: a `ResizeObserver` on the elements above it (the header, the panel's row), or on the calendar's own position through an `IntersectionObserver`, setting the state from the observer's callback, which the React Compiler's rules allow where setting it from an effect's body is not.

**Until it is fixed:** reloading the page measures it afresh.

## A timer's solve that a reader set going leaves the Discord message behind

**Where:** `_answer_unasked` in `src/modules/schedule_engine.py` (a reader solves when the user's timer has come round), `timer_due` (counts from that solve), `_solve` (tells no one of a solve it keeps).

**What a user sees:** the page reads the schedule again a few seconds after the user's timer is due (`untilNextSolve`), and the agent reads it whenever it is asked. When one of them gets there before the loop's tick, its read solves, and the page shows the new schedule. The Discord message does not: nothing tells it, and the loop's next tick finds the timer not due, since it counts from that solve. The message keeps the solve before, not marked out of date, for up to one more round of the timer. While the page is open this can happen round after round.

**Why:** the message is redrawn only on a write (`on_schedule_change`) or on a tick the loop dispatches. A solve changes no data, so no write tells it.

**What the fix should be:** have the engine tell the shown-listeners after it keeps a solve or a failure, as the provider does after a write. `ScheduleUI.redraw` would then rebuild from the kept solve, editing the message only if its text differs, and the web's own `redraw` after a forced solve could go.

## A tick that comes while the message is being redrawn waits for the next tick

**Where:** the `rebuilding` guard in `core/paged_message.py`.

**What a user sees:** their timer comes round, but the schedule is solved one tick later than it should be -- up to `schedule_min_recalculate_seconds` late.

**Why:** every write now redraws the message, so a run of writes (the agent's, say) keeps a rebuild going more of the time. A `schedule_tick` that arrives while one is in flight is dropped; the timer stays due, so the next tick tries again.

**What the fix should be:** when a forced refresh meets a build in flight, remember it and run it forced once that build ends.

## A failed solve hides the last schedule that worked

**Where:** `_answer_unasked` in `src/modules/schedule_engine.py`, the branch over unchanged data with a `_Failure` kept.

**What a user sees:** one solve runs out of time, and until the next round of their timer -- or, with the timer off, until they press Refresh -- the Discord message and the page show only the error, though the schedule worked out minutes before is still kept. If they change something meanwhile (with "after changes" off), that old schedule comes back, marked out of date: editing makes it appear and leaving the data alone keeps it hidden. And after solve A, an edit to B, a failed forced solve over B and an undo back to A, they are shown A marked out of date though it matches the data again: only the failure is checked against the data (`_unchanged_since`), not the last good solve.

**Why:** over unchanged data a kept failure is the answer, so the failing solve is not run again by every reader; nothing hands back the solve before it.

**What the fix should be:** answer over unchanged data with the last good schedule and a note that the last recalculation failed, and why -- the message, the page and the agent's text each saying it -- raising only when there is no good solve. Check `_unchanged_since` against the last good solve, too, before marking it out of date.

## With the schedule loop not loaded, the timer is still said to run

**Where:** the `/schedule_channel recalculation` reply in `src/cogs/schedule/tools.py`, `GET /api/settings` and the page's Recalculation section; `ScheduleMessageLoop.cog_unload` in `src/cogs/schedule/loop.py`.

**What a user sees:** an operator has the loop blacklisted. The message's header rightly says "Recalculated when you press Refresh", but the command and the page's settings say "On a timer: every 300 s". And when the loop is unloaded while the bot runs, every header keeps saying "Auto-updates every N min" until something redraws it.

**Why:** the settings say what the user chose, and nothing says the bot runs no timers; unloading the loop (`run_timers(False)`) tells no message.

**What the fix should be:** say beside a timer that is on that this bot runs no timers when `update_interval` is None for it -- in the reply and, through `GET /api/settings`, on the page -- and have unloading and loading the loop tell the shown-listeners of every user with a channel.
