"""
The bot's own web app for the page tests: `ScheduleWebApp` and `ScheduleProvider`
as the bot runs them, over a temporary data directory, serving the built page.

What the bot has and a test cannot -- Discord's sign-in, the solver -- is stood
in for: a test asks `GET /__test__/user` for a user of its own, signed in, and
is told where that user's schedule file is, so it can change it the way a slash
command elsewhere would. Each test has a user of its own, which is what lets
them run side by side. The schedule is never solved: the calendar shows none --
but marked as the engine would mark it by what the user chose (`unsolved`):
not calculated with their timer off, and out of date after a change with
their schedule not recalculated after changes, until Recalculate.

Started by Playwright (`playwright.config.ts`), never by the bot:

    python e2e/server.py ../src/static/schedule [port]
"""

import itertools
import sys
import tempfile
import types
from pathlib import Path
from unittest import mock

SRC = Path(__file__).resolve().parents[2] / "src"
sys.path.insert(0, str(SRC))
# The operator's settings are not in a checkout; every key is read with a default.
sys.modules.setdefault("settings", types.ModuleType("settings"))

from aiohttp import web  # noqa: E402

from core.web_auth import SessionSigner  # noqa: E402
from modules import schedule_provider  # noqa: E402
from modules.schedule_models import NOT_CALCULATED, SolvedSchedule  # noqa: E402
from modules.schedule_web import SESSION_COOKIE, ScheduleWebApp  # noqa: E402


def main(static_dir: Path, port: int):
    if not (static_dir / "index.html").is_file():
        sys.exit(f"No page in {static_dir}: build it first (npm run build).")

    # Everything the provider keeps goes into the temporary directory: the
    # users' schedules, and the channel registry, whose path was fixed when the
    # provider was imported. Importing it makes the repo's (gitignored) data/
    # if there is none; nothing here reads or writes anything in it.
    with (
        tempfile.TemporaryDirectory(prefix="olive-page-tests-") as data_dir,
        mock.patch.object(schedule_provider, "get_data_dir", return_value=Path(data_dir)),
        mock.patch.object(schedule_provider.channels_registry, "path", Path(data_dir) / "schedule_channels.json"),
    ):
        serve(static_dir, port, Path(data_dir))


def serve(static_dir: Path, port: int, data_dir: Path):
    signer = SessionSigner("page tests", max_age_seconds=24 * 3600)
    users: set[int] = set()
    ids = itertools.count(1)

    provider = schedule_provider.ScheduleProvider()
    # Each user's data revision and what it read, as of their last "solve", as the engine keeps them.
    solved: dict[int, tuple[int, list]] = {}

    async def unsolved(user_id: int, force: bool = False) -> SolvedSchedule:
        """An empty solve, decided on as the engine decides (`get_solved_schedule`) -- all but the clock:
        a "solve" has no time, so the timer never comes round but as the bot starts."""
        chosen = provider.recalculation_settings(user_id)
        revision = schedule_provider.data_revision(user_id)
        last = solved.get(user_id)
        current = last is not None and (last[0] == revision or last[1] == provider.solve_inputs(user_id))
        if not force and not current:
            if last is None and not (
                chosen["recalculate_on_timer"] or (chosen["recalculate_on_change"] and revision > 0)
            ):
                return SolvedSchedule(status=NOT_CALCULATED)
            if last is not None and not chosen["recalculate_on_change"]:
                return SolvedSchedule(outdated=True)
        solved[user_id] = (revision, provider.solve_inputs(user_id))
        return SolvedSchedule()

    async def new_user(request: web.Request) -> web.Response:
        user_id = next(ids)
        users.add(user_id)
        # As someone who made their schedule channel: their settings are kept beside it.
        registry = schedule_provider.channels_registry
        registry.save({**registry.load(), str(user_id): {"channel_id": user_id}})
        return web.json_response(
            {
                "cookie_name": SESSION_COOKIE,
                "cookie": signer.dumps({"uid": str(user_id), "name": f"Tester {user_id}"}),
                "file": str(schedule_provider.get_schedule_file(user_id)),
            }
        )

    async def restart(request: web.Request) -> web.Response:
        """Forgets the signed-in user's last solve and their data revision, as a restart of the bot does."""
        session = signer.loads(request.cookies.get(SESSION_COOKIE)) or {}
        user_id = int(session.get("uid", 0))
        solved.pop(user_id, None)
        schedule_provider._revisions.pop(user_id, None)
        return web.Response(status=204)

    async def ready(request: web.Request) -> web.Response:
        return web.Response(text="ready")

    base_url = f"http://127.0.0.1:{port}"
    app = ScheduleWebApp(
        provider=provider,
        oauth=None,
        signer=signer,
        base_url=base_url,
        is_allowed=lambda user_id: user_id in users,
        on_change=lambda user_id: None,
        static_dir=static_dir,
        get_schedule=unsolved,
    ).make_app()
    app.add_routes(
        [
            web.get("/__test__/user", new_user),
            web.post("/__test__/restart", restart),
            web.get("/__test__/ready", ready),
        ]
    )

    print(f"Page tests' server on {base_url}, data in {data_dir}", flush=True)
    # Returns on SIGINT and SIGTERM -- Playwright sends SIGTERM (gracefulShutdown) -- and the data goes with it.
    web.run_app(app, host="127.0.0.1", port=port, print=None)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(), int(sys.argv[2]) if len(sys.argv) > 2 else 8765)
