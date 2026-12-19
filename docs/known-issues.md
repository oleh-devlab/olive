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
5. Longer term, revert only the agent's own changes rather than the whole file: both the automatic revert and the Undo button restore the whole schedule today. The provider already has what that needs: `ScheduleProvider.update` takes the item as the agent left it as `base` and refuses, with `ScheduleConflictError`, a field changed since by someone else, so each of the agent's edits can be undone as an update of its own, a create as a remove.

**Until it is fixed:** don't change the schedule on the page or with commands while the agent is answering.

## A schedule file whose lists hold something other than items cannot be read

**Where:** `ScheduleProvider._load_data` in `src/modules/schedule_provider.py`, and every reader under it (`list_tasks`, `list_routines`, `list_timeblocks`, `list_folders`, `place_folder`, `remove_folder`, `_folder_name`, …).

**What a user sees:** if the file has `"folders": null`, a string in a list where an item should be, or an item without a field its kind needs, every read of that user's schedule fails: the web page answers 500, and commands and the schedule message fail the same way. Nothing tells the user or the operator which part of the file is wrong.

**Why:** `_load_data` only checks that the file is a JSON object; a file that is not one is set aside and read as empty. It does not check the lists inside, so each reader meets the bad entry itself and fails in its own way (`AttributeError`, `TypeError`, `KeyError`). The bot never writes such a file: it takes a hand edit, or a file restored from elsewhere.

**What the fix should be:** check the shape once, in `_load_data`: each of the item lists is a list, and each entry in it is an object the kind's reader accepts. Then decide what a bad one means, the same for every kind: set the whole file aside and log what was wrong, as is done already for a file that is not an object, or drop only the bad entries from what is read and log them. Dropping them from what is read means the next write leaves them out of the file too, so it has to keep a copy beside it as `_set_aside` does. Doing this for folders alone, where a reviewer found it, would leave the other three kinds failing as before.

**Until it is fixed:** don't edit a schedule file by hand while the bot is running, and check that what you put back is a schedule the bot wrote.
