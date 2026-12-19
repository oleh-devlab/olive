import asyncio
import inspect
import logging

import disnake
import settings
from google.genai import types

from core import cache
from core.utils import get_phrases, send_long_message
from modules.llm_context_manager import LLMContextManager
from modules.llm_token_budget import BudgetRepository
from modules.schedule_agent_tools import ScheduleAgentTools
from modules.schedule_provider import ScheduleProvider

logger = logging.getLogger(__name__)

budget_name = "private"
token_budget = BudgetRepository.get_by_name(budget_name)
schedule_context_manager = LLMContextManager(
    token_budget=token_budget,
    context_file_name="schedule_agent_context.json",
    budget_name=budget_name,
    database_token_limit=getattr(settings, "schedule_agent_stored_context_token_limit", 1_000_000),
)

UNDO_TIMEOUT_MINUTES = 15
UNDO_TIMEOUT_SECONDS = UNDO_TIMEOUT_MINUTES * 60
MAX_ITERATIONS = 14


async def load_schedule_context():
    await schedule_context_manager.load_from_file()


def _get_schedule_instruction() -> str:
    agent_prompt = """You are a highly capable scheduling assistant.
Your goal is to help the user manage their dynamic daily schedule, which consists of Tasks, Routines, and TimeBlocks.

The schedule is automatically generated and optimized by an AI CP-SAT solver behind the scenes. You DO NOT need to manually calculate overlapping times or fit tasks yourself. The solver will automatically chunk large tasks, fit them around routines and timeblocks, and assign breaks. Your job is ONLY to manage the raw data (add/edit/remove tasks, routines, and timeblocks).

### 1. Tasks
Tasks are one-off or long-running work items.
- They have a total duration and optional deadline.
- The solver automatically splits them into chunks (default 45 min) with breaks (default 15 min).
- You can override chunk size or break size if the user requests.

### 2. Routines
Routines are recurring habits or events (daily or weekly).
- `fixed`: Occurs at an exact time (e.g., daily standup at 10:00).
- `flexible`: Must be completed before a deadline, but the solver decides *when* to schedule it (e.g., read a book for 30m before 22:00).
- **Never chunk routines**. The solver will schedule them as single, continuous blocks.
- **Never add routines as tasks**. Always use `add_routine` tool for recurring habits.

### 3. TimeBlocks
TimeBlocks are strict periods of "busy time" when the user is unavailable (e.g., doctor appointment, sleep schedule, gym).
- The solver will completely avoid scheduling any tasks or flexible routines during these periods.
- They recur in one of three ways, given as `repeat`: `once` (a single occurrence), `daily` (every day), or `weekly` (only on the weekdays listed in `weekdays`, 0=Mon..6=Sun).
- Use `weekly` for anything that happens on some days but not others (e.g., gym on Mon/Wed/Fri, lectures on Tue/Thu). Do NOT add one `once` block per day for this.
- A `once` block falls on today when both of its bounds are bare `HH:MM` times. To block out any other day -- a dentist appointment on Friday, a flight next month -- state the date on both bounds: `DD.MM.YYYY HH:MM`. Never mix the two spellings in one call: a bare end time is read as today's, which either fails or stretches the block across every day in between.
- For a `weekly` or `daily` block only the time of day matters; the date part of `start_time_str` is just a template, so give those bounds as bare `HH:MM`.
- `list_time_blocks` prints the date of a `once` block and only the hours of a recurring one, so the listing tells you which day a one-off sits on before you edit it.
- Use `add_time_block`, `list_time_blocks`, `edit_time_block`, and `remove_time_block` tools to manage them.
- To change an existing block, edit it: `edit_time_block` takes only the fields that change and keeps the rest, including the block's id.
- It is highly recommended NOT to specify a name for a TimeBlock (leave it empty) so that it doesn't clutter the schedule visually.
- You should only specify a name for one-time events (e.g., a specific meeting or appointment).
- If the user explicitly asks to specify a name for a daily or recurring TimeBlock, you must warn them that this might clutter their schedule visually.

### 4. Priorities
- Tasks and routines have a priority from 0 to 10 (default 1).
- Priority 0 is special: it "floats" and the solver will schedule it anywhere it fits best, without trying to push it early.
- Priorities 1 to 10 will try to be scheduled as close to the beginning of the schedule as possible, essentially "sorting" themselves chronologically based on importance.

### 5. Dependencies
- You can use the `depends_on` parameter to create scheduling dependencies.
- **Important**: Tasks and Routines have separate ID spaces. Therefore, a task can ONLY depend on other tasks, and a routine can ONLY depend on other routines. They cannot be interdependent.
- Pass a comma-separated list of IDs (e.g., '1, 3') if a task/routine must be scheduled strictly *after* the items it depends on.

### 6. Skipping Routines
- The `skip_routine` tool is used to mark a routine as completed or as skipped for today or future days.
- The `resume_after` field means the routine is skipped up to and including that date, and will resume the day after.
- You can skip it for a certain number of `days` (default 1 day = skip today), or `resume_after` ().

### General Rules
- Before deleting or editing, always review the list of tasks/routines/time blocks to make sure you've specified the correct ID/index.
- After adding/editing, don't list everything back to the user unless they ask.
- If a tool returns an error, inform the user about the error and ask how they'd like to proceed, or fix your parameters and try again.
"""
    return agent_prompt


def redraw_schedule(bot, user_id: int):
    """Tells the user's schedule message their data changed.

    The message is in their schedule channel, not the tasks channel the agent
    talks in: an update aimed there finds no message to redraw.
    """
    channel_id = ScheduleProvider().get_schedule_channel_id(user_id)
    if channel_id:
        bot.dispatch("schedule_update", channel_id)


class ConfirmUndoView(disnake.ui.View):
    def __init__(self, bot, user_id: int, backup: dict, provider):
        super().__init__(timeout=60)
        self.bot = bot
        self.user_id = user_id
        self.backup = backup
        self.provider = provider

    @disnake.ui.button(label="Yes, undo all", style=disnake.ButtonStyle.danger)
    async def confirm_yes(self, button: disnake.ui.Button, interaction: disnake.MessageInteraction):
        if interaction.author.id != self.user_id:
            return await interaction.response.send_message("This isn't your schedule.", ephemeral=True)

        self.provider.restore_backup(self.user_id, self.backup)
        redraw_schedule(self.bot, self.user_id)

        for child in self.children:
            child.disabled = True
        button.label = "Canceled"
        await interaction.response.edit_message(view=self)
        await interaction.followup.send("All changes have been undone.", ephemeral=True)

    @disnake.ui.button(label="Ні", style=disnake.ButtonStyle.secondary)
    async def confirm_no(self, button: disnake.ui.Button, interaction: disnake.MessageInteraction):
        if interaction.author.id != self.user_id:
            return await interaction.response.send_message("This isn't your schedule.", ephemeral=True)

        for child in self.children:
            child.disabled = True
        button.label = "Left unchanged"
        await interaction.response.edit_message(view=self)


class UndoScheduleView(disnake.ui.View):
    def __init__(self, bot, user_id: int, backup_data: dict, post_run_data: dict):
        super().__init__(timeout=UNDO_TIMEOUT_SECONDS)
        self.bot = bot
        self.user_id = user_id
        self.backup_data = backup_data
        self.post_run_data = post_run_data
        self.provider = ScheduleProvider()

    @disnake.ui.button(
        label=f"Cancel (Unavailable for {UNDO_TIMEOUT_MINUTES} minutes)", style=disnake.ButtonStyle.danger
    )
    async def undo_button(self, button: disnake.ui.Button, interaction: disnake.MessageInteraction):
        if interaction.author.id != self.user_id:
            return await interaction.response.send_message("This isn't your schedule.", ephemeral=True)

        current_state = self.provider.create_backup(self.user_id)

        if current_state != self.post_run_data:
            confirm_view = ConfirmUndoView(self.bot, self.user_id, self.backup_data, self.provider)
            await interaction.response.send_message(
                "Attention! The schedule has changed since this action was taken. Canceling it now will undo both this action and all subsequent ones. Are you sure?",
                view=confirm_view,
                ephemeral=True,
            )
            return

        self.provider.restore_backup(self.user_id, self.backup_data)
        redraw_schedule(self.bot, self.user_id)

        button.disabled = True
        button.label = "Canceled"
        await interaction.response.edit_message(view=self)
        await interaction.followup.send(
            "The changes have been canceled, and the schedule has been restored to its previous state.", ephemeral=True
        )


async def run_schedule_agent(bot, message: disnake.Message, user_id: int):
    """
    Agentic loop that allows OLIVE to call tools.
    """
    channel_id_str = str(message.channel.id)

    system_instruction = _get_schedule_instruction()

    tools_instance = ScheduleAgentTools(user_id)
    provider = ScheduleProvider()
    backup_data = provider.create_backup(user_id)

    # Expose the bound methods as tools
    agent_tools = [
        tools_instance.get_current_schedule,
        tools_instance.list_tasks,
        tools_instance.get_task_info,
        tools_instance.list_completed_tasks,
        tools_instance.clear_completed_tasks,
        tools_instance.list_time_blocks,
        tools_instance.add_time_block,
        tools_instance.edit_time_block,
        tools_instance.remove_time_block,
        tools_instance.add_task,
        tools_instance.remove_task,
        tools_instance.edit_task,
        tools_instance.spend_task_time,
        tools_instance.add_routine,
        tools_instance.list_routines,
        tools_instance.get_routine_info,
        tools_instance.edit_routine,
        tools_instance.remove_routine,
        tools_instance.skip_routine,
    ]

    llm_client = cache.llm_pool.get("private") or cache.llm_pool.default

    agent_tools_schema = []
    for f in agent_tools:
        decl = types.FunctionDeclaration.from_callable(client=llm_client.client._api_client, callable=f).model_dump(
            exclude_unset=True, exclude_none=True
        )

        # Interactions API requires parameters to be an object
        if "parameters" not in decl:
            decl["parameters"] = {"type": "OBJECT", "properties": {}}

        agent_tools_schema.append({"type": "function", **decl})

    iteration = 0

    llm_len_before = len(schedule_context_manager.llm_context.get(channel_id_str, []))
    db_len_before = len(schedule_context_manager.database_context.get(channel_id_str, []))

    def clean_context_from_partial_steps():
        def _clean(ctx_dict, original_len):
            if channel_id_str not in ctx_dict:
                return
            original_items = ctx_dict[channel_id_str][:original_len]
            new_items = ctx_dict[channel_id_str][original_len:]
            real_user_messages = [item for item in new_items if item.get("role") == "user" and "parts" in item]
            ctx_dict[channel_id_str] = original_items + real_user_messages

        _clean(schedule_context_manager.llm_context, llm_len_before)
        _clean(schedule_context_manager.database_context, db_len_before)

    try:
        async with message.channel.typing():
            # I knew even as I was writing it that this loop wasn't working;
            # I just hadn't gotten around to rewriting it and passing the responsibility to the SDK yet.
            # "If it's working, don't touch it."
            while iteration < MAX_ITERATIONS:
                iteration += 1

                # Fetch fresh context before each API call
                context = schedule_context_manager.get_interaction_context(channel_id_str)
                anticipated_tokens = (len(system_instruction) // 2) + schedule_context_manager.get_total_tokens(
                    channel_id_str
                )

                try:
                    response = await llm_client.get_interaction(
                        context,
                        system_instruction=system_instruction,
                        max_output_tokens=schedule_context_manager.token_budget.reserved_response_tokens,
                        tools=agent_tools_schema,
                        model_priority=get_phrases().get("olive", {}).get("schedule_agent_models_priority", []),
                        anticipated_tokens=anticipated_tokens,
                    )
                except Exception as e:
                    logger.error("Error in schedule agent get_interaction: %s", e)
                    await message.reply(f"An error occurred while communicating with the model: {e}")
                    clean_context_from_partial_steps()
                    return

                candidate_tokens = 0
                if hasattr(response, "usage") and response.usage is not None:
                    prompt_tokens = getattr(response.usage, "total_input_tokens", 0)
                    candidate_tokens = getattr(response.usage, "total_output_tokens", 0)
                    if prompt_tokens > 0:
                        schedule_context_manager.update_latest_user_message_tokens(channel_id_str, prompt_tokens)

                # Save the model's steps to context
                if getattr(response, "steps", None):
                    schedule_context_manager.add_interaction_steps(
                        channel_id_str, response.steps, tokens=candidate_tokens
                    )

                # Check if there are function calls
                function_calls = [
                    step for step in getattr(response, "steps", []) if getattr(step, "type", "") == "function_call"
                ]

                if not function_calls:
                    # No function calls, the model responded with text.
                    text_response = getattr(response, "output_text", "")
                    if not text_response:
                        if tools_instance.used_tools:
                            text_response = "The action was completed (the model did not provide a text response)."
                        else:
                            logger.warning("Agent returned empty response")
                            break

                    if tools_instance.used_tools:
                        # Deduplicate in case SDK auto-retried
                        unique_tools = []
                        for t in tools_instance.used_tools:
                            if t not in unique_tools:
                                unique_tools.append(t)

                        iters_str = f" ({iteration} iteration{'s' if iteration != 1 else ''})"
                        text_response += f"\n\n---\nUsed tools{iters_str}:\n" + "\n".join(
                            f"- {t}" for t in unique_tools
                        )

                    kwargs = {}
                    if tools_instance.schedule_modified:
                        post_run_data = provider.create_backup(user_id)
                        kwargs["view"] = UndoScheduleView(bot, user_id, backup_data, post_run_data)

                    await send_long_message(message.channel, text_response, **kwargs)
                    break

                # Execute all function calls
                function_responses = []
                schedule_modified = False

                for fc in function_calls:
                    func_name = getattr(fc, "name", "")
                    args = fc.arguments if hasattr(fc, "arguments") and fc.arguments is not None else {}
                    # Sometimes arguments might be passed as dictionary, but let's make sure it's dict
                    if not isinstance(args, dict):
                        args = dict(args) if hasattr(args, "keys") else {}
                    call_id = getattr(fc, "id", "")

                    func_to_call = next((f for f in agent_tools if getattr(f, "__name__", "") == func_name), None)

                    if not func_to_call:
                        result = {"error": f"Unknown function {func_name}"}
                    else:
                        try:
                            if inspect.iscoroutinefunction(func_to_call):
                                res = await func_to_call(**args)
                            else:
                                res = func_to_call(**args)

                            # Must return strings for result texts
                            result = {"result": str(res)}
                            if func_name in [
                                "add_task",
                                "remove_task",
                                "edit_task",
                                "spend_task_time",
                                "add_routine",
                                "remove_routine",
                                "edit_routine",
                                "skip_routine",
                                "add_time_block",
                                "edit_time_block",
                                "remove_time_block",
                                "clear_completed_tasks",
                            ]:
                                schedule_modified = True

                        except Exception as e:
                            logger.warning("Tool execution error for %s: %s", func_name, str(e))
                            result = {"error": str(e)}

                    function_responses.append(
                        {
                            "type": "function_result",
                            "call_id": call_id,
                            "name": func_name,
                            "result": [{"type": "text", "text": str(result.get("result", result.get("error")))}],
                        }
                    )

                # Append the function responses to the context
                schedule_context_manager.add_function_results(channel_id_str, function_responses)

                if schedule_modified:
                    redraw_schedule(bot, user_id)

            else:
                # Reached max iterations
                clean_context_from_partial_steps()
                if tools_instance.schedule_modified:
                    provider.restore_backup(user_id, backup_data)
                    redraw_schedule(bot, user_id)
                    logger.info(
                        "Schedule agent for user %s reached max iterations, backup automatically restored.", user_id
                    )
                await message.reply(
                    "The agent reached the maximum number of tool iterations and was stopped. Don't worry, all intermediate changes have been reverted and your schedule remains unmodified."
                )

    except asyncio.CancelledError:
        clean_context_from_partial_steps()

        if tools_instance.schedule_modified:
            provider.restore_backup(user_id, backup_data)
            redraw_schedule(bot, user_id)
            logger.info(
                "Schedule agent for user %s was cancelled during execution, backup automatically restored.", user_id
            )
        raise

    finally:
        # Apply clipping and save context
        schedule_context_manager.apply_restrictions()

        # If cancelled, await inside finally might raise CancelledError again, but typically the first await handles it
        # However, to be completely safe, we can spawn a task
        bot.loop.create_task(schedule_context_manager.write_to_file())
