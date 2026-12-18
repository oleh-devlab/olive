# Known issues

Bugs that were found and are not fixed yet. Each entry says where the bug is, what a user sees, why it happens and what the fix should be. Remove an entry in the same commit that fixes it.

## The schedule agent's automatic revert erases changes made while it ran

**Where:** `AIAssistantCog.on_message` in `src/cogs/olive.py` (the `schedule_debouncer.submit` call), `TaskDebouncer` in `src/core/utils.py`, `run_schedule_agent` in `src/modules/schedule_agent.py` (the `except asyncio.CancelledError` and "reached max iterations" branches).

**What a user sees:**

1. User A's agent has already changed the schedule and is waiting for the model. Meanwhile A makes a folder on the web page and files tasks into it (or changes something with `/task`). User B, on the same Discord server, posts in **their own** tasks channel. A's agent is cancelled and restores A's schedule file from the snapshot taken when it started. Everything A changed in the meantime is gone, and nothing says so.
2. If B posts within 3 seconds of A, A's agent never even starts, and A's message gets no answer. (Only if B has agreed to the LLM's terms: without that, `on_message` returns before it reaches the debouncer.)
3. If the agent runs out of `MAX_ITERATIONS`, it restores the start-of-run snapshot the same way. It does not check whether anything was changed on the page or by a command in the meantime. Its reply then says "your schedule remains unmodified", and the Discord message keeps showing the agent's changes until the next write or tick: unlike the cancel branch, this one does not dispatch `schedule_update`.
4. A change the agent only tried counts as one: a task past the limit, an edit of a task that is not there. The snapshot is then written back on cancel or at `MAX_ITERATIONS` although the agent changed nothing, with the same loss as above, and a finished answer offers an Undo for nothing.

**Why:**

- **The debouncer is keyed by server, not by user.** The agent is started with `schedule_debouncer.submit(guild_id, …)`, and `TaskDebouncer` cancels the earlier task under the same key. So a message from anyone, in any tasks channel on the server, cancels anyone else's agent. The agent's conversation context, meanwhile, is kept per channel, so the two keys disagree.
- **A refused call arms the revert.** `log_tool` in `src/modules/schedule_agent_tools.py` sets `schedule_modified` before it calls the tool, so a call that raises has set it too. The loop's own `schedule_modified` is set only once a tool returned, but the revert reads the tools' flag.
- **The revert restores the whole file without checking.** `restore_backup(user_id, backup_data)` writes the snapshot over whatever is on disk. The manual undo (`UndoScheduleView`) already does this right: it compares the current state with what the agent left and asks again if it changed. The automatic revert does not.

**What the fix should be:**

1. Key `schedule_debouncer` by the tasks channel, as the context is: `message.channel.id`. A new message then cancels only the same user's agent, which is the conversation it continues.
2. Revert automatically only while the file is still what the agent's last write left. Otherwise leave it as it is and tell the user the agent's changes were not undone because the schedule changed meanwhile. For that, the agent has to remember the state after each of its own writes, not only at the start.
3. Set `schedule_modified` in `log_tool` once the tool has returned, not before it is called.
4. After the revert at `MAX_ITERATIONS`, dispatch `schedule_update` as the cancel branch does, and say what was undone rather than that nothing changed.
5. Longer term, revert only the agent's own changes rather than the whole file: both the automatic revert and the Undo button restore the whole schedule today.

**Until it is fixed:** don't change the schedule on the page or with commands while the agent is answering.

## A deleted task's number is given to the next task

**Where:** `ScheduleProvider.add_task`, `add_routine` and `add_time_block` in `src/modules/schedule_provider.py`: each gives a new item the highest id in the file plus one.

**What a user sees:** delete the newest task, or clear the history while the newest task is in it, and add a task: it gets the deleted task's number. The timer on the web page, started on the deleted task, logs its minutes into the new one -- it holds the task's number. So does a `/task spend` typed from memory, a number the agent's conversation still mentions, or the page's Undo of a move within its ten seconds. Routines and time blocks are numbered the same way.

**Why:** once the highest id is gone, nothing records that it was given out. Folders already keep such a record (`last_folder_id`), carried through `restore_backup`.

**What the fix should be:** keep, per kind, the highest id ever given out in the schedule file, as folders do, and carry it through `restore_backup` the same way (`_last_folder_id`).

**Until it is fixed:** stop the timer before deleting the task it runs on.

## Names and descriptions have a length limit only on the web page

**Where:** `MAX_NAME_LENGTH` and `MAX_DESCRIPTION_LENGTH` in `src/modules/schedule_web.py`; `/task add`, `/task edit` and the agent's tools go through the validators in `src/modules/schedule_validators.py`, which have none.

**What a user sees:** a task named from Discord or by the agent with more than 100 characters (or a description over 1000) shows on the page, but saving its row there is refused -- "Task name is limited to 100 characters" -- whatever was changed in it, until the name is cut short. (Moving it into another folder still works: that changes the folder alone.)

**Why:** a rule every way into the data has to keep belongs in the provider; this one was written into the web editor only.

**What the fix should be:** check the lengths in `ScheduleProvider` for every caller, as folder names are (`_folder_name`), and accept a name or description that is already stored unchanged, so items made before the limit can still be edited.

## Editing a task on the page can change how it is split

**Where:** `calculate_chunk_durations` in `src/modules/schedule_validators.py` runs only in `validate_task_creation_data`. `validate_task_update_data` -- `/task edit` and the agent's `edit_task` -- does not run it, and the web reads every edit with the creation validator: `ScheduleWebApp.update_item` lays the fields the user changed over the task as stored and reads the whole of it through that validator.

**What a user sees:** a task added from Discord with a duration no longer than its longest session has no shortest session ("Min." empty). Lengthened from Discord, it still has none. Edited on the page -- renamed, say -- it gets one (15 minutes, or the longest session if that is shorter), the schedule is solved again, and the task may be split differently. The same task is planned one way or the other depending on where it was last changed. Saving its row without a change writes nothing, so that alone no longer does it.

**Why:** the shortest session is worked out when a task is made, from its duration, and not again when the duration it was worked out from changes. Reading a stored task through the creation validator works it out wherever the file left it empty, whichever field the edit changed.

**What the fix should be:** work it out in one place every way of changing a task goes through, whenever the duration or the longest session changes as well as at creation; then test that an edit changing one field of a task made by `/task` or by the agent leaves the others as they were.

## A routine stored with a full date as its time cannot be edited on the page

**Where:** `routine_to_dict` in `src/modules/schedule_provider.py` writes a routine's `time` or `deadline_time` as an ISO timestamp when the routine holds a datetime rather than a time of day -- which nothing in the bot writes today (every validator parses `HH:MM`), but `_dict_to_routine` reads from a file that has one, written by hand or by an earlier version; `routine_from_json` in `src/modules/schedule_web.py` reads every edit through `validate_routine_creation_data`, which takes `HH:MM` only.

**What a user sees:** saving any change to such a routine on the page -- its priority, say -- is refused with "Invalid time format". It was refused before edits were sent as changes too: the row carried the stored timestamp back.

**Why:** the stored spelling is handed out and read back, but the validator knows only the typed one.

**What the fix should be:** rewrite such files to `HH:MM` once, as `src/scripts/migrate_timeblock_repeat.py` does for time blocks, or have `_dict_to_routine` read a timestamp as its time of day so `routine_to_dict` never writes one again.
