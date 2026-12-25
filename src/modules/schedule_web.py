"""The schedule's tasks, routines, time blocks and folders as tables in a browser, signed in with Discord.

A second front door to the same data, not a copy of it: every write goes
through `ScheduleProvider` -- `create` and `update`, which `/task`, `/routine`,
`/timeblock` and the agent go through too -- into the same file, so what an
item may be is the provider's alone to say, for all of them. What is here is
HTTP: who is asking, and the answer. The server runs on the bot's own event
loop (see `cogs/schedule/web.py`), which is what makes that safe -- a
provider call is a synchronous read-modify-write, and nothing else runs while
it does.

An item goes out in the shape it is stored in (`schedule_provider.task_to_dict`
and its siblings) and comes back in the same one: durations in whole minutes, a
deadline or a block's bounds as ISO timestamps, a routine's times as `HH:MM`.
An edit comes back as the fields the user changed and the item they changed
them over, not as the whole row: a row holds every field, and one read before
a change made from Discord, by the agent or in another tab would put back what
it held. The provider lays the changes over the item as it is stored now, and
refuses them only where a field was changed on both sides. Moving a task into
another folder has an endpoint of its own: it was decided on where the task
was shown, not over a row read earlier, so there is nothing to clash with.
So has putting a folder among the others, for the same reason: the folders
are kept in the user's order, which every page they open shows.

The schedule itself is read, never written: it is the engine's last solve, the
same one the Discord message shows, and a new solve only when the data has
changed since and the user has it recalculated after changes -- or when the
reader asks for one, because time has moved on.
"""

import contextlib
import dataclasses
import json
import logging
import secrets
from collections.abc import Awaitable, Callable
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web

from core.web_auth import DiscordOAuth, OAuthError, SessionSigner, new_state
from modules.schedule_engine import get_solved_schedule
from modules.schedule_exceptions import (
    ScheduleConflictError,
    ScheduleItemNotFoundError,
    ScheduleLimitError,
    ScheduleValidationError,
)
from modules.schedule_models import SolvedSchedule
from modules.schedule_provider import (
    MAX_DESCRIPTION_LENGTH,
    MAX_FOLDER_NAME_LENGTH,
    MAX_NAME_LENGTH,
    ScheduleProvider,
    default_break_min,
    default_max_chunk_min,
    default_priority,
    folder_to_dict,
    max_folders_per_user,
    max_routines_per_user,
    max_tasks_per_user,
    max_timeblocks_per_user,
    read_fields,
    recalculation_limits,
    routine_to_dict,
    solver_setting_limits,
    task_to_dict,
    timeblock_to_dict,
    timer_is_exact,
)
from modules.schedule_validators import validate_skip_routine_data

logger = logging.getLogger(__name__)

# Where scripts/build-web.sh puts the page built from web/; not in git.
STATIC_DIR = Path(__file__).resolve().parent.parent / "static" / "schedule"

SESSION_COOKIE = "olive_session"
STATE_COOKIE = "olive_oauth_state"
STATE_MAX_AGE = 600

CALLBACK_PATH = "/oauth/callback"

# Nothing on the page comes from anywhere but this server, so nothing else may.
CONTENT_SECURITY_POLICY = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; "
    "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)

UNSAFE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


def page_is_built() -> bool:
    """Whether the page has been built where it is served from."""
    return (STATIC_DIR / "index.html").is_file()


def oauth_redirect_uri(base_url: str) -> str:
    """What has to be registered as a redirect in the Discord developer portal."""
    return base_url.rstrip("/") + CALLBACK_PATH


def _origin_of(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}".lower()


def _object(row: object) -> dict:
    if not isinstance(row, dict):
        raise ScheduleValidationError("Expected a JSON object.")
    return row


def _text(row: dict, key: str) -> str | None:
    value = row.get(key)
    if value is not None and not isinstance(value, str):
        raise ScheduleValidationError(f"'{key}' must be text.")
    return value


def _whole_number(row: dict, key: str) -> int | None:
    """A field that is either absent, null, or an integer -- never a bool or a string."""
    value = row.get(key)
    if value is None:
        return None

    if isinstance(value, bool) or not isinstance(value, int):
        raise ScheduleValidationError(f"'{key}' must be a whole number.")

    return value


def _flag(row: dict, key: str) -> bool:
    """A field that is either absent, null (both false), or true or false -- never a number or a string."""
    value = row.get(key)
    if value is None:
        return False

    if not isinstance(value, bool):
        raise ScheduleValidationError(f"'{key}' must be true or false.")

    return value


@dataclasses.dataclass(frozen=True)
class ItemKind:
    """One kind of schedule item as the API serves it: under which of the provider's kinds, and shown how."""

    noun: str
    # The provider's name for it (`schedule_provider.KINDS`).
    kind: str
    to_dict: Callable[[object], dict]
    # Stored fields an edit from the page does not change: a routine's skip
    # has an endpoint of its own, as it has a command of its own.
    kept_on_edit: tuple[str, ...] = ("id",)
    # Whether an edit says what changed and over which item, rather than
    # being a row: a row holds every field of the item, and one read before a
    # change made elsewhere would put that change back. A folder's row is its
    # name, which is all a rename changes, so it is sent whole.
    edited_by_changes: bool = True


def schedule_to_json(
    schedule: SolvedSchedule, update_seconds: float | None = None, after_changes: bool = False
) -> dict:
    """A solve as the page draws it: what goes where and when, and what did not fit.

    Along with it, when the bot solves again on its own -- every so often
    (`update_exact` false when only about that often: `timer_is_exact`), after
    each change, or neither; the Discord message says so above the schedule,
    and so does the page -- and whether the user's data changed after it, with
    nothing solving it again.
    """
    return {
        "computed_at": schedule.computed_at.isoformat(timespec="seconds") if schedule.computed_at else None,
        "status": schedule.status,
        "outdated": schedule.outdated,
        "solve_time": round(schedule.solve_time, 3),
        "planning_days": schedule.planning_days,
        "items": [
            {
                "type": item.item_type,
                "id": item.item_id,
                "name": item.task_name,
                "start": item.dt_start.isoformat(),
                "end": item.dt_end.isoformat(),
                "session": int(item.session_index),
                "sessions": item.total_sessions,
            }
            for item in schedule.items
        ],
        "skipped_task_ids": list(schedule.skipped_task_ids),
        "skipped_routines": list(schedule.skipped_routines),
        "update_seconds": update_seconds,
        "update_exact": update_seconds is None or timer_is_exact(update_seconds),
        "after_changes": after_changes,
    }


def _edit(body: object) -> tuple[dict, dict]:
    """An edit as the page sends it: the item as it was read (`base`), and the fields changed over it (`changes`)."""
    body = _object(body)
    base, changes = body.get("base"), body.get("changes")
    if not isinstance(base, dict) or not isinstance(changes, dict):
        raise ScheduleValidationError(
            "An edit is the item as it was read ('base') and the fields changed over it ('changes'). "
            "If the page was opened before an update, reload it."
        )
    return base, changes


@contextlib.contextmanager
def _as_http_errors():
    """What the provider refuses, answered with the HTTP status for it."""
    try:
        yield
    except ScheduleItemNotFoundError as e:
        raise _error(web.HTTPNotFound, str(e)) from None
    except ScheduleConflictError as e:
        raise web.HTTPConflict(
            text=json.dumps({"error": str(e), "item": e.item, "conflicts": e.fields}, ensure_ascii=False),
            content_type="application/json",
        ) from None
    except ScheduleLimitError as e:
        raise _error(web.HTTPConflict, str(e)) from None
    except (ScheduleValidationError, ValueError) as e:
        raise _error(web.HTTPBadRequest, str(e)) from None


def _error(exc_cls: type[web.HTTPException], message: str) -> web.HTTPException:
    return exc_cls(text=json.dumps({"error": message}, ensure_ascii=False), content_type="application/json")


class ScheduleWebApp:
    """
    The routes, with everything they reach handed in.

    Who may sign in is the caller's to decide: the cog lets in whoever has a
    schedule channel, a test passes a set. So is how the Discord message is
    redrawn after a forced solve -- after a write the provider's
    `on_schedule_change` redraws it, as for every writer -- and where a solved
    schedule comes from: the engine, unless a test hands in something that
    does not run the solver.
    """

    def __init__(
        self,
        *,
        provider: ScheduleProvider,
        oauth: DiscordOAuth,
        signer: SessionSigner,
        base_url: str,
        is_allowed: Callable[[int], bool],
        redraw: Callable[[int], None],
        static_dir: Path | None = None,
        get_schedule: Callable[..., Awaitable[SolvedSchedule]] | None = None,
        update_interval: Callable[[int], float | None] = lambda user_id: None,
    ):
        self.provider = provider
        self.oauth = oauth
        self.signer = signer
        self.base_url = base_url.rstrip("/")
        self.origin = _origin_of(self.base_url)
        self.secure_cookies = self.base_url.startswith("https://")
        self.is_allowed = is_allowed
        # Redraws the owner's Discord message after a solve forced here, which
        # changes no data: every write redraws it through the provider
        # (`on_schedule_change`), wherever it came from.
        self.redraw = redraw
        self.static_dir = static_dir or STATIC_DIR
        self.get_schedule = get_schedule or get_solved_schedule
        # How often the bot solves a user's schedule again on its own, in
        # seconds, asked each time rather than kept: None while nothing does.
        self.update_interval = update_interval

        # Keyed by the path each kind is served under.
        self.kinds = {
            "tasks": ItemKind("Task", "task", task_to_dict),
            "routines": ItemKind("Routine", "routine", routine_to_dict, kept_on_edit=("id", "resume_after")),
            "time-blocks": ItemKind("Time block", "time_block", timeblock_to_dict),
            "folders": ItemKind("Folder", "folder", folder_to_dict, edited_by_changes=False),
        }

    def make_app(self) -> web.Application:
        app = web.Application(middlewares=[self._security_middleware], client_max_size=64 * 1024)
        routes = [
            web.get("/", self.index),
            web.get("/login", self.login),
            web.get(CALLBACK_PATH, self.oauth_callback),
            web.post("/logout", self.logout),
            web.get("/api/me", self.me),
            web.get("/api/schedule", self.schedule),
            web.post("/api/schedule/recalculate", self.recalculate_schedule),
            web.get("/api/settings", self.get_settings),
            web.put("/api/settings/solver", self.set_solver_settings),
            web.put("/api/settings/recalculation", self.set_recalculation_settings),
            web.put("/api/settings/page", self.set_page_settings),
            web.get("/api/tasks", self.list_tasks),
            web.get("/api/routines", self.list_routines),
            web.get("/api/time-blocks", self.list_time_blocks),
            web.post(r"/api/tasks/{item_id:\d+}/spend", self.spend_task),
            web.put(r"/api/tasks/{item_id:\d+}/folder", self.file_task),
            web.put(r"/api/folders/{item_id:\d+}/place", self.place_folder),
            web.post(r"/api/routines/{item_id:\d+}/skip", self.skip_routine),
            web.static("/static", self.static_dir),
        ]
        for path, kind in self.kinds.items():
            routes += [
                web.post(f"/api/{path}", self._for_kind(self.create_item, kind)),
                web.put(rf"/api/{path}/{{item_id:\d+}}", self._for_kind(self.update_item, kind)),
                web.delete(rf"/api/{path}/{{item_id:\d+}}", self._for_kind(self.delete_item, kind)),
            ]
        app.add_routes(routes)
        return app

    @staticmethod
    def _for_kind(method, kind: ItemKind):
        async def handler(request: web.Request) -> web.StreamResponse:
            return await method(kind, request)

        return handler

    # --- Plumbing ---

    @web.middleware
    async def _security_middleware(self, request: web.Request, handler):
        try:
            self._check_origin(request)
            response = await handler(request)
        except web.HTTPException as e:
            self._add_headers(request, e)
            raise

        self._add_headers(request, response)
        return response

    def _check_origin(self, request: web.Request):
        """
        A cookie alone must not be enough to write.

        A page on another site can make the browser send the cookie, but not lie
        about where the request came from. `SameSite=Lax` and the JSON-only
        bodies already keep such a request from carrying the session; this is
        the check that does not depend on the browser getting either right.
        """
        if request.method not in UNSAFE_METHODS:
            return

        origin = request.headers.get("Origin")
        if origin is not None and origin.lower() != self.origin:
            raise _error(web.HTTPForbidden, "Cross-origin request refused.")
        if request.headers.get("Sec-Fetch-Site") == "cross-site":
            raise _error(web.HTTPForbidden, "Cross-origin request refused.")

    def _add_headers(self, request: web.Request, response: web.StreamResponse):
        response.headers.setdefault("Content-Security-Policy", CONTENT_SECURITY_POLICY)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Cache-Control", "no-store" if request.path.startswith("/api/") else "no-cache")

    def _session(self, request: web.Request) -> dict | None:
        return self.signer.loads(request.cookies.get(SESSION_COOKIE))

    def _user_id(self, request: web.Request) -> int:
        """Whose data this request is about. Checked on every call, not only at sign-in."""
        session = self._session(request)
        if session is None or not str(session.get("uid", "")).isdigit():
            raise _error(web.HTTPUnauthorized, "Not signed in.")

        user_id = int(session["uid"])
        if not self.is_allowed(user_id):
            raise _error(web.HTTPForbidden, "This account has no schedule channel.")

        return user_id

    async def _json_body(self, request: web.Request):
        if request.content_type != "application/json":
            raise _error(web.HTTPUnsupportedMediaType, "Expected application/json.")
        try:
            return await request.json()
        except ValueError:
            raise _error(web.HTTPBadRequest, "The request body is not valid JSON.") from None

    def _redraw(self, user_id: int):
        try:
            self.redraw(user_id)
        except Exception:
            # The solve is made and kept; a message redrawn on the next tick
            # instead of now is no reason to tell the browser it failed.
            logger.exception("Could not redraw the schedule of user %s", user_id)

    @staticmethod
    def _redirect(location: str) -> web.Response:
        return web.Response(status=302, headers={"Location": location})

    def _redirect_home(self, error: str | None = None) -> web.Response:
        return self._redirect("/" if error is None else f"/?error={error}")

    # --- Pages and sign-in ---

    async def index(self, request: web.Request) -> web.FileResponse:
        return web.FileResponse(self.static_dir / "index.html")

    async def login(self, request: web.Request) -> web.Response:
        state = new_state()
        response = self._redirect(self.oauth.authorize_url(state))
        response.set_cookie(
            STATE_COOKIE,
            state,
            max_age=STATE_MAX_AGE,
            httponly=True,
            secure=self.secure_cookies,
            samesite="Lax",
            path=CALLBACK_PATH,
        )
        return response

    async def oauth_callback(self, request: web.Request) -> web.Response:
        expected_state = request.cookies.get(STATE_COOKIE)
        state = request.query.get("state", "")

        if "error" in request.query:
            # The user pressed "Cancel" on Discord's consent screen.
            response = self._redirect_home("denied")
        elif not expected_state or not secrets.compare_digest(state.encode(), expected_state.encode()):
            response = self._redirect_home("state")
        else:
            response = await self._sign_in(request.query.get("code", ""))

        response.del_cookie(STATE_COOKIE, path=CALLBACK_PATH)
        return response

    async def _sign_in(self, code: str) -> web.Response:
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as http:
                user = await self.oauth.fetch_user(code, http)
        except OAuthError as e:
            logger.warning("Discord sign-in failed: %s", e)
            return self._redirect_home("discord")

        user_id = int(user["id"])
        if not self.is_allowed(user_id):
            return self._redirect_home("no_channel")

        name = user.get("global_name") or user.get("username") or str(user_id)
        response = self._redirect_home()
        response.set_cookie(
            SESSION_COOKIE,
            self.signer.dumps({"uid": str(user_id), "name": str(name)[:64]}),
            max_age=self.signer.max_age,
            httponly=True,
            secure=self.secure_cookies,
            samesite="Lax",
            path="/",
        )
        logger.info("User %s signed in to the schedule editor.", user_id)
        return response

    async def logout(self, request: web.Request) -> web.Response:
        response = web.Response(status=204)
        response.del_cookie(SESSION_COOKIE, path="/")
        return response

    # --- API ---

    async def me(self, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        session = self._session(request) or {}
        # As a string: a Discord id does not fit in a JavaScript number.
        return web.json_response({"id": str(user_id), "name": session.get("name", "")})

    async def get_settings(self, request: web.Request) -> web.Response:
        """The user's settings, each as set or at its default, and what each may be:
        the solver's, when their schedule is solved again on its own, and how the page shows things."""
        user_id = self._user_id(request)
        return web.json_response(
            {
                "solver": self.provider.solver_settings(user_id),
                "solver_limits": solver_setting_limits(),
                "recalculation": self.provider.recalculation_settings(user_id),
                "recalculation_limits": recalculation_limits(),
                "page": self.provider.page_settings(user_id),
            }
        )

    async def set_solver_settings(self, request: web.Request) -> web.Response:
        """Some of the solver's settings, by name: kept to the provider's rules, as `/schedule_channel settings` is.

        A change is a solve to make again, so the Discord message is told, as
        of any write. Answers with the solver's settings as they are now.
        """
        user_id = self._user_id(request)
        body = await self._json_body(request)
        with _as_http_errors():
            if not self.provider.update_schedule_settings(user_id, _object(body)):
                raise ScheduleItemNotFoundError("You have no schedule channel to keep settings by.")
        return web.json_response({"solver": self.provider.solver_settings(user_id)})

    async def set_recalculation_settings(self, request: web.Request) -> web.Response:
        """Some of when the schedule is solved again on its own, by name, kept to the provider's rules.

        None of them is anything a solve reads, but the Discord message is
        told even so: it says how often it is solved again, and one turned on
        may solve it now. Answers with them as they are now.
        """
        user_id = self._user_id(request)
        body = await self._json_body(request)
        with _as_http_errors():
            if not self.provider.update_recalculation_settings(user_id, _object(body)):
                raise ScheduleItemNotFoundError("You have no schedule channel to keep settings by.")
        return web.json_response({"recalculation": self.provider.recalculation_settings(user_id)})

    async def set_page_settings(self, request: web.Request) -> web.Response:
        """Some of how the page shows things, by name: the page's alone, so nobody else is told. Answers with them all."""
        user_id = self._user_id(request)
        body = await self._json_body(request)
        with _as_http_errors():
            if not self.provider.update_page_settings(user_id, _object(body)):
                raise ScheduleItemNotFoundError("You have no schedule channel to keep settings by.")
        return web.json_response({"page": self.provider.page_settings(user_id)})

    def _schedule_json(self, user_id: int, schedule: SolvedSchedule) -> dict:
        """The solve with everything the Discord message says above it of when it is solved again."""
        after_changes = self.provider.recalculation_settings(user_id)["recalculate_on_change"]
        return schedule_to_json(schedule, self.update_interval(user_id), after_changes)

    async def schedule(self, request: web.Request) -> web.Response:
        """The last solve, or a new one if the data has changed since and the user has it recalculated after changes."""
        user_id = self._user_id(request)
        schedule = await self._solved(user_id, force=False)
        return web.json_response(self._schedule_json(user_id, schedule))

    async def recalculate_schedule(self, request: web.Request) -> web.Response:
        """A new solve whatever the data, for a schedule that starts now rather than at the last one."""
        user_id = self._user_id(request)
        schedule = await self._solved(user_id, force=True)

        # The Discord message redraws from the solve just made: the engine keeps
        # it, and nothing has changed since, so that costs no second solve.
        self._redraw(user_id)
        return web.json_response(self._schedule_json(user_id, schedule))

    async def _solved(self, user_id: int, force: bool) -> SolvedSchedule:
        try:
            return await self.get_schedule(user_id, force=force)
        except TimeoutError as e:
            # The engine's own words: what took too long, and what to shorten.
            raise _error(web.HTTPServiceUnavailable, str(e)) from None
        except Exception:
            logger.exception("Could not solve the schedule of user %s", user_id)
            raise _error(web.HTTPInternalServerError, "The schedule could not be calculated.") from None

    async def list_tasks(self, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        return web.json_response(
            {
                "tasks": [task_to_dict(t) for t in self.provider.list_tasks(user_id)],
                "completed": [task_to_dict(t) for t in self.provider.list_completed_tasks(user_id)],
                # What the tasks are grouped by, read in the same request as them,
                # and what a folder may be: the page manages them beside the tasks.
                "folders": [folder_to_dict(f) for f in self.provider.list_folders(user_id)],
                "folder_limits": {"max_items": max_folders_per_user(), "name_length": MAX_FOLDER_NAME_LENGTH},
                "limits": {
                    "max_items": max_tasks_per_user(),
                    "name_length": MAX_NAME_LENGTH,
                    "description_length": MAX_DESCRIPTION_LENGTH,
                },
                # What a new task gets for a field left empty, as the provider gives it.
                "defaults": {
                    "priority": default_priority(),
                    "max_chunk_duration": default_max_chunk_min(),
                    "break_duration": default_break_min(),
                },
            }
        )

    async def list_routines(self, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        return web.json_response(
            {
                "routines": [routine_to_dict(r) for r in self.provider.list_routines(user_id)],
                "limits": {"max_items": max_routines_per_user(), "name_length": MAX_NAME_LENGTH},
                "defaults": {"priority": default_priority(), "break_duration": default_break_min()},
            }
        )

    async def list_time_blocks(self, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        return web.json_response(
            {
                "time_blocks": [timeblock_to_dict(b) for b in self.provider.list_time_blocks(user_id)],
                "limits": {"max_items": max_timeblocks_per_user(), "name_length": MAX_NAME_LENGTH},
                "defaults": {},
            }
        )

    async def create_item(self, kind: ItemKind, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        row = await self._json_body(request)

        with _as_http_errors():
            item = self.provider.create(user_id, kind.kind, read_fields(kind.kind, row))

        return web.json_response(kind.to_dict(item), status=201)

    async def update_item(self, kind: ItemKind, request: web.Request) -> web.Response:
        """
        The changes an edit makes, which the provider lays over the item as it
        is stored now (`ScheduleProvider.update`).

        A field changed since the page read the item is left as it now is,
        unless the user changed it too: then nothing is saved, and the answer
        (409) holds the item as it is now and the fields both sides changed,
        for the page to show the user before they save again. All of it
        happens in one request, on the bot's event loop: nothing else writes
        in between.
        """
        user_id = self._user_id(request)
        item_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        current = self.provider.get(user_id, kind.kind, item_id)
        if current is None:
            raise _error(web.HTTPNotFound, f"{kind.noun} {item_id} not found.")

        with _as_http_errors():
            if kind.edited_by_changes:
                base, changes = _edit(body)
                changes = {key: value for key, value in changes.items() if key not in kind.kept_on_edit}
            else:
                base, changes = None, body
            fields = read_fields(kind.kind, changes, current)
            item = self.provider.update(user_id, kind.kind, item_id, fields, base)

        return web.json_response(kind.to_dict(item))

    async def delete_item(self, kind: ItemKind, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        item_id = int(request.match_info["item_id"])

        if not getattr(self.provider, f"remove_{kind.kind}")(user_id, item_id):
            raise _error(web.HTTPNotFound, f"{kind.noun} {item_id} not found.")

        return web.Response(status=204)

    async def spend_task(self, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        task_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        minutes = body.get("minutes") if isinstance(body, dict) else None
        if isinstance(minutes, bool) or not isinstance(minutes, int):
            raise _error(web.HTTPBadRequest, "'minutes' must be a whole number.")

        try:
            completed, remaining = self.provider.spend_task_time(user_id, task_id, minutes)
        except ScheduleItemNotFoundError:
            raise _error(web.HTTPNotFound, f"Task {task_id} not found.") from None
        except ValueError as e:
            raise _error(web.HTTPBadRequest, str(e)) from None

        return web.json_response({"completed": completed, "remaining_min": remaining})

    async def file_task(self, request: web.Request) -> web.Response:
        """A task into a folder (`folder_id`), or out of any (null), with nothing else of it changed.

        Not an edit of a row: it is decided on where the task is shown --
        dropped onto a folder -- not over a row read earlier, so there is no
        `base` to clash with, and the folder is all it changes.
        """
        user_id = self._user_id(request)
        task_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        with _as_http_errors():
            body = _object(body)
            if "folder_id" not in body:
                raise ScheduleValidationError("'folder_id' is required: a folder's id, or null for none.")
            task = self.provider.update_task(user_id, task_id, {"folder_id": _whole_number(body, "folder_id")})

        return web.json_response(task_to_dict(task))

    async def place_folder(self, request: web.Request) -> web.Response:
        """A folder put just before another (`before`), just after one (`after`), or last (`before`: null).

        The order is the user's, kept with their folders, so every page they
        open shows it. Said as where the folder goes rather than as the whole
        order, which, read earlier, would put back or leave out a folder
        deleted or made meanwhile; and beside the folder it was dropped on,
        whichever side, since that is the one the user aimed at.
        The folders in their order now.
        """
        user_id = self._user_id(request)
        folder_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        with _as_http_errors():
            body = _object(body)
            if ("before" in body) == ("after" in body):
                raise ScheduleValidationError(
                    "Either 'before' (a folder's id, or null for last) or 'after' (a folder's id) is required."
                )
            if "after" in body:
                after = _whole_number(body, "after")
                if after is None:
                    raise ScheduleValidationError("'after' must be a folder's id.")
                folders = self.provider.place_folder(user_id, folder_id, after=after)
            else:
                folders = self.provider.place_folder(user_id, folder_id, before=_whole_number(body, "before"))

        return web.json_response({"folders": [folder_to_dict(f) for f in folders]})

    async def skip_routine(self, request: web.Request) -> web.Response:
        """`/routine skip`: through a given date (`resume_after`, `DD.MM.YYYY`), for a number of `days`, or today.

        With `only_later`, as from a day of the calendar, a skip already
        reaching further is refused rather than cut short (see the provider).
        """
        user_id = self._user_id(request)
        routine_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        with _as_http_errors():
            body = _object(body)
            resume_after = validate_skip_routine_data(
                days=_whole_number(body, "days"), resume_after=_text(body, "resume_after")
            )
            skipped = self.provider.skip_routine(
                user_id, routine_id, resume_after, only_later=_flag(body, "only_later")
            )

        if not skipped:
            raise _error(web.HTTPNotFound, f"Routine {routine_id} not found.")

        return web.json_response(routine_to_dict(self.provider.get_routine(user_id, routine_id)))
