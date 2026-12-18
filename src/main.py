import asyncio
import logging
from datetime import datetime, timezone

import disnake
from disnake import Activity, ActivityType
from settings import channels, guilds, paths, safe_seconds_before_start

import core.bot
import core.cache
import core.log_setup
from core.config import app_config as config
from core.time_utils import tz
from core.token_manager import token_registry
from core.utils import get_phrases

logging.getLogger("disnake").setLevel(logging.WARNING)
logging.getLogger("google_genai").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
logging.getLogger("httpx").setLevel(logging.WARNING)
# google-genai 3 makes its requests through httpx2, which logs every one of them at INFO.
logging.getLogger("httpcore2").setLevel(logging.WARNING)
logging.getLogger("httpx2").setLevel(logging.WARNING)

intents = disnake.Intents().all()
intents.messages = True
intents.members = True
intents.voice_states = True
intents.guilds = True


cogs_directory = paths["cogs"]
config_ini_path = paths["config_ini"]

test_guilds_list = guilds

bot = core.bot.OliveBot(command_prefix="!", intents=intents, test_guilds=guilds)
bot.remove_command("help")

channel_for_bot_news = channels["bot_news"]


@bot.event
async def on_ready():
    if core.cache.configLock is None:
        core.cache.configLock = asyncio.Lock()

    Note = ""
    utc_time = datetime.now(timezone.utc)
    local_time = utc_time.astimezone(tz)
    formatted_time = local_time.strftime("%d.%m.%Y %H:%M:%S")
    print(f"[INFO] : [{formatted_time}] : on_ready called")

    async with core.cache.configLock:
        config.read(config_ini_path)

        debug_mode = config.getint("DEFAULT", "debug_mode", fallback=None)
        print(f"[CONFIG in start bot] debug_mode: {debug_mode}")
        if debug_mode is None:
            debug_mode = 0
            Note += "[Warning]: debug_mode not found, temporary value: `0`\n"

        current_time = datetime.now(timezone.utc)

        last_time_in_cfg = config.get("DEFAULT", "last_run_time", fallback=None)
        if last_time_in_cfg is not None:
            last_time = datetime.strptime(last_time_in_cfg, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)

            print(f"[CONFIG in start bot] last_run_time: {last_time}")
            time_difference = current_time - last_time
            print(f"[CONFIG in start bot] time_difference of last_run_time: ...\n...{time_difference}")
        else:
            time_difference = None
            Note += "[Warning]: last_run_time not found, but a new value will be written.\n"

        config["DEFAULT"]["last_run_time"] = current_time.strftime("%Y-%m-%d %H:%M:%S")
        with open(config_ini_path, "w") as configfile:
            config.write(configfile)
        print("[CONFIG] New last_run_time written")

    if not debug_mode:
        if time_difference is not None:
            if time_difference.total_seconds() <= safe_seconds_before_start:
                Note += f"[Warning]: not enough time has passed since the last run. asyncio.sleep({safe_seconds_before_start}) started before the end of the run."
                await asyncio.sleep(safe_seconds_before_start)
        else:
            print("[INFO] Error of last_run_time.\nRunning asyncio.sleep(15)...")
            await asyncio.sleep(15)

        time_difference = str(time_difference).split(".", 1)[0]

        Note = Note if Note else "None."

        channel = await bot.get_or_fetch_channel(channel_for_bot_news)

        final_message = (
            get_phrases(channel.guild.id)
            .get("main", {})
            .get("on_ready", "Bot started at {formatted_time}. Notes: {Note}. Error with taking phrases.")
            .format(formatted_time=formatted_time, time_difference=time_difference, Note=Note)
        )

        await channel.send(final_message)
        print(f"\n[INFO of Discord] : {final_message}\n")

    await bot.change_presence(activity=Activity(type=ActivityType.watching, name="Так", state="Існує."))
    print("[INFO] bot.change_presence is done")


if __name__ == "__main__":
    core.utils.load_phrases()
    bot.load_extensions(cogs_directory)  # The source code says that this calls `load_extension`

    print("[INFO] bot.run() trying to start...")

    token = token_registry.get_discord_token()
    if not token:
        text = (
            get_phrases()
            .get("main", {})
            .get(
                "token_file_not_found",
                "[Error] Discord bot token not found in tokens.json or DISCORD_BOT_TOKEN env var. Bot cannot start.",
            )
        )
        print(text)
    else:
        bot.run(token)
