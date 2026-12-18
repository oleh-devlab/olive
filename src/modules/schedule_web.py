"""The schedule's tasks, routines, time blocks and folders as tables in a browser, signed in with Discord.

A second front door to the same data, not a copy of it: every write goes
through `ScheduleProvider` into the file `/task`, `/routine`, `/timeblock` and
the agent use, and every row through the validator they use, so none of them
can disagree about what an item is or drift apart. A folder has no command and
so no validator: what its name may be is the provider's alone to say. The
server runs on the bot's own event loop (see `cogs/schedule/web.py`), which is
what makes that safe -- a provider call is a synchronous read-modify-write, and
nothing else runs while it does.

An item goes out in the shape it is stored in (`schedule_provider.task_to_dict`
and its siblings) and comes back in the same one: durations in whole minutes, a
deadline or a block's bounds as ISO timestamps, a routine's times as `HH:MM`.
An edit comes back as the fields the user changed and the item they changed
them over, not as the whole row: a row holds every field, and one read before
a change made from Discord, by the agent or in another tab would put back what
it held. The changes are laid over the item as it is stored now, and refused
only where a field was changed on both sides. Moving a task into another
folder is no edit of a row at all: it has an endpoint of its own.

The schedule itself is read, never written: it is the engine's last solve, the
same one the Discord message shows, and a new solve only when the data has
changed since -- or when the reader asks for one, because time has moved on.
"""

import contextlib
import dataclasses
import inspect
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
from modules.schedule_exceptions import ScheduleItemNotFoundError, ScheduleLimitError, ScheduleValidationError
from modules.schedule_models import Folder, Routine, SolvedSchedule, Task, TimeBlock, clean_text
from modules.schedule_provider import (
    MAX_FOLDER_NAME_LENGTH,
    ScheduleProvider,
    folder_to_dict,
    max_folders_per_user,
    max_routines_per_user,
    max_tasks_per_user,
    max_timeblocks_per_user,
    routine_to_dict,
    task_to_dict,
    timeblock_to_dict,
)
from modules.schedule_validators import (
    parse_depends_on,
    validate_routine_creation_data,
    validate_skip_routine_data,
    validate_task_creation_data,
    validate_timeblock_creation_data,
)

logger = logging.getLogger(__name__)

# Where scripts/build-web.sh puts the page built from web/; not in git.
STATIC_DIR = Path(__file__).resolve().parent.parent / "static" / "schedule"

SESSION_COOKIE = "olive_session"
STATE_COOKIE = "olive_oauth_state"
STATE_MAX_AGE = 600

MAX_NAME_LENGTH = 100
MAX_DESCRIPTION_LENGTH = 1000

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


def _required_text(row: dict, key: str) -> str:
    value = _text(row, key)
    if not value:
        raise ScheduleValidationError(f"'{key}' is required.")
    return value


def _name(row: dict, noun: str, required: bool = True) -> str:
    name = _text(row, "name") or ""
    if required and not name.strip():
        raise ScheduleValidationError(f"{noun} name cannot be empty.")
    if len(name) > MAX_NAME_LENGTH:
        raise ScheduleValidationError(f"{noun} name is limited to {MAX_NAME_LENGTH} characters.")
    return name


def _whole_number(row: dict, key: str) -> int | None:
    """A field that is either absent, null, or an integer -- never a bool or a string."""
    value = row.get(key)
    if value is None:
        return None

    if isinstance(value, bool) or not isinstance(value, int):
        raise ScheduleValidationError(f"'{key}' must be a whole number.")

    return value


def _required_number(row: dict, key: str) -> int:
    value = _whole_number(row, key)
    if value is None:
        raise ScheduleValidationError(f"'{key}' is required.")
    return value


def _number_list(row: dict, key: str) -> list[int]:
    value = row.get(key) or []
    if not isinstance(value, list) or any(isinstance(v, bool) or not isinstance(v, int) for v in value):
        raise ScheduleValidationError(f"'{key}' must be a list of whole numbers.")
    return value


def _dependencies(row: dict, user_id: int, item_id: int | None, item_type: str) -> list[int]:
    """
    Read here rather than by a creation validator, which has no item of its own
    to refuse as a dependency of itself.
    """
    ids = ", ".join(str(d) for d in _number_list(row, "depends_on"))
    return parse_depends_on(ids, user_id=user_id, self_id=item_id, item_type=item_type)


def _priority_and_break(row: dict) -> dict:
    """
    The validator's arguments for the fields a row may leave out. Left out, the
    validator's own default applies; a null priority is that default too, and a
    null break is no break.
    """
    optional = {}
    if (priority := _whole_number(row, "priority")) is not None:
        optional["priority"] = priority
    if "break_duration" in row:
        optional["break_duration_min"] = _whole_number(row, "break_duration") or 0
    return optional


def validator_defaults(validator: Callable, fields: dict[str, str]) -> dict:
    """
    What a row gets for each field it leaves out -- read off the validator's own
    signature rather than from `settings` again, so the page prefills exactly
    what the server would fill in, and the slash commands fall back on the same.
    """
    parameters = inspect.signature(validator).parameters
    return {field: parameters[param].default for field, param in fields.items()}


TASK_DEFAULTS = {
    "priority": "priority",
    "max_chunk_duration": "max_chunk_duration_min",
    "break_duration": "break_duration_min",
}
ROUTINE_DEFAULTS = {"priority": "priority", "break_duration": "break_duration_min"}


def task_from_json(row: object, user_id: int, item_id: int | None = None) -> Task:
    """
    One table row, read through the validator `/task add` and the agent use.

    An edit is the same read as a creation, of the changes laid over the task
    as stored: the whole of it is read again, which is what lets a cleared cell
    clear a field -- something the partial `/task edit` validator cannot express.
    """
    row = _object(row)

    description = _text(row, "description") or ""
    if len(description) > MAX_DESCRIPTION_LENGTH:
        raise ScheduleValidationError(f"Description is limited to {MAX_DESCRIPTION_LENGTH} characters.")

    optional = _priority_and_break(row)
    # Null is a value of its own here: a session with no cap.
    if "max_chunk_duration" in row:
        optional["max_chunk_duration_min"] = _whole_number(row, "max_chunk_duration")

    task = validate_task_creation_data(
        name=_name(row, "Task"),
        duration_min=_required_number(row, "duration"),
        description=description,
        min_chunk_duration_min=_whole_number(row, "min_chunk_duration"),
        deadline=_text(row, "deadline"),
        user_id=user_id,
        **optional,
    )
    task.depends_on = _dependencies(row, user_id, item_id, "task")
    # Whether that folder exists is the provider's to say, for every caller.
    task.folder_id = _whole_number(row, "folder_id")
    return task


def routine_from_json(row: object, user_id: int, item_id: int | None = None) -> Routine:
    """
    One routine row, read through the validator `/routine add_*` and the agent use.

    A skip (`resume_after`) is not part of it: that has an endpoint of its own,
    the way it has a command of its own, and an edit leaves it as it is.
    """
    row = _object(row)
    routine = validate_routine_creation_data(
        name=_name(row, "Routine"),
        routine_type=_text(row, "type"),
        repeat=_text(row, "repeat"),
        duration_min=_required_number(row, "duration"),
        time_str=_text(row, "time"),
        deadline_time_str=_text(row, "deadline_time"),
        weekdays=_number_list(row, "weekdays") or None,
        user_id=user_id,
        **_priority_and_break(row),
    )
    routine.depends_on = _dependencies(row, user_id, item_id, "routine")
    return routine


def folder_from_json(row: object, user_id: int, item_id: int | None = None) -> Folder:
    """One folder row: a name, and nothing else. What a name may be is the provider's to say."""
    return Folder(name=_object(row).get("name"))


def timeblock_from_json(row: object, user_id: int, item_id: int | None = None) -> TimeBlock:
    """One time block row, read through the validator `/timeblock add` and the agent use."""
    row = _object(row)
    optional = {"repeat": _text(row, "repeat")} if "repeat" in row else {}
    return validate_timeblock_creation_data(
        _required_text(row, "start"),
        _required_text(row, "end"),
        name=clean_text(_name(row, "Time block", required=False)),
        weekdays=_number_list(row, "weekdays") or None,
        **optional,
    )


@dataclasses.dataclass(frozen=True)
class ItemKind:
    """One kind of schedule item as the API sees it: how a row is read, how an item is shown, and where it is kept."""

    noun: str
    from_json: Callable[..., object]
    to_dict: Callable[[object], dict]
    add: Callable[[int, object], int]
    get: Callable[[int, int], object | None]
    edit: Callable[..., bool]
    remove: Callable[[int, int], bool]
    # Stored fields an edit does not replace.
    kept_on_edit: tuple[str, ...] = ("id",)
    # Fields that only mean something together, so an edit of one clashes with
    # a change made meanwhile to another (see `conflicts`).
    linked: tuple[tuple[str, ...], ...] = ()
    # Whether an edit says what changed and over which item, rather than
    # being a row: a row holds every field of the item, and one read before a
    # change made elsewhere would put that change back. A folder's row is its
    # name, which is all a rename changes, so it is sent whole.
    edited_by_changes: bool = True

    def replaced_fields(self, item: object) -> dict:
        return {
            f.name: getattr(item, f.name)
            for f in dataclasses.fields(item)
            if f.init and f.name not in self.kept_on_edit
        }


def schedule_to_json(schedule: SolvedSchedule, update_seconds: float | None = None) -> dict:
    """A solve as the page draws it: what goes where and when, and what did not fit.

    Along with it, how often the bot solves again on its own -- the Discord
    message says so above the schedule, and so does the page.
    """
    return {
        "computed_at": schedule.computed_at.isoformat(timespec="seconds") if schedule.computed_at else None,
        "status": schedule.status,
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


def conflicts(base: dict, changes: dict, stored: dict, linked: tuple[tuple[str, ...], ...] = ()) -> list[str]:
    """
    Where an edit changes what was changed since it was read: the user changed
    it over something they never saw.

    A field on its own, or a group of `linked` fields that only mean something
    together -- a block's bounds and how it repeats: an end moved while the
    start was moved elsewhere is no block either side meant, though each field
    was changed on one side only. A group clashes when the edit changes any of
    it to something else than it now holds and any of it was changed since,
    and then all the fields of it either side changed are named.

    Compared as they are spelt. Two spellings of one value -- a deadline with
    its seconds and without -- count as a conflict only where both sides
    changed that field to that same value, and saving again settles it.
    """
    grouped = {key for group in linked for key in group}
    groups = [*linked, *((key,) for key in changes.keys() - grouped)]
    clash = set()
    for group in groups:
        mine = {key for key in group if key in changes and changes[key] != stored.get(key)}
        theirs = {key for key in group if base.get(key) != stored.get(key)}
        if mine and theirs:
            clash |= mine | theirs
    return sorted(clash)


@contextlib.contextmanager
def _as_http_errors():
    """What the validators and the provider refuse, answered with the HTTP status for it."""
    try:
        yield
    except ScheduleLimitError as e:
        raise _error(web.HTTPConflict, str(e)) from None
    except (ScheduleValidationError, ValueError) as e:
        raise _error(web.HTTPBadRequest, str(e)) from None


def _error(exc_cls: type[web.HTTPException], message: str) -> web.HTTPException:
    return exc_cls(text=json.dumps({"error": message}, ensure_ascii=False), content_type="application/json")


class ScheduleWebApp:
    """
    The routes, with everything they reach handed in.

    Who may sign in and what happens after a write are the caller's to decide:
    the cog lets in whoever has a schedule channel and redraws that channel, a
    test passes a set and a list. So is where a solved schedule comes from: the
    engine, unless a test hands in something that does not run the solver.
    """

    def __init__(
        self,
        *,
        provider: ScheduleProvider,
        oauth: DiscordOAuth,
        signer: SessionSigner,
        base_url: str,
        is_allowed: Callable[[int], bool],
        on_change: Callable[[int], None],
        static_dir: Path | None = None,
        get_schedule: Callable[..., Awaitable[SolvedSchedule]] | None = None,
        update_interval: Callable[[], float | None] = lambda: None,
    ):
        self.provider = provider
        self.oauth = oauth
        self.signer = signer
        self.base_url = base_url.rstrip("/")
        self.origin = _origin_of(self.base_url)
        self.secure_cookies = self.base_url.startswith("https://")
        self.is_allowed = is_allowed
        self.on_change = on_change
        self.static_dir = static_dir or STATIC_DIR
        self.get_schedule = get_schedule or get_solved_schedule
        # How often the bot solves again on its own, in seconds, asked each time
        # rather than kept: None while nothing does.
        self.update_interval = update_interval

        # Keyed by the path each kind is served under.
        self.kinds = {
            "tasks": ItemKind(
                "Task",
                task_from_json,
                task_to_dict,
                provider.add_task,
                provider.get_task,
                provider.edit_task,
                provider.remove_task,
            ),
            "routines": ItemKind(
                "Routine",
                routine_from_json,
                routine_to_dict,
                provider.add_routine,
                provider.get_routine,
                provider.edit_routine,
                provider.remove_routine,
                kept_on_edit=("id", "resume_after"),
                linked=(("type", "time", "deadline_time"), ("repeat", "weekdays")),
            ),
            "time-blocks": ItemKind(
                "Time block",
                timeblock_from_json,
                timeblock_to_dict,
                provider.add_time_block,
                provider.get_time_block,
                provider.edit_time_block,
                provider.remove_time_block,
                linked=(("start", "end", "repeat", "weekdays"),),
            ),
            "folders": ItemKind(
                "Folder",
                folder_from_json,
                folder_to_dict,
                provider.add_folder,
                provider.get_folder,
                provider.edit_folder,
                provider.remove_folder,
                edited_by_changes=False,
            ),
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
            web.get("/api/tasks", self.list_tasks),
            web.get("/api/routines", self.list_routines),
            web.get("/api/time-blocks", self.list_time_blocks),
            web.post(r"/api/tasks/{item_id:\d+}/spend", self.spend_task),
            web.put(r"/api/tasks/{item_id:\d+}/folder", self.file_task),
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

    def _changed(self, user_id: int):
        """Tells the owner's Discord message a write landed, whatever it changed.

        One that changed nothing a solve reads -- a folder, a description --
        costs nothing there: the engine hands back the solve it kept, and the
        message is edited only when its text differs.
        """
        try:
            self.on_change(user_id)
        except Exception:
            # The write already landed; a schedule redrawn on the next tick
            # instead of now is no reason to tell the browser it failed.
            logger.exception("Could not announce a schedule change for user %s", user_id)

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

    async def schedule(self, request: web.Request) -> web.Response:
        """The last solve, or a new one if the data has changed since: cheap whenever nothing has."""
        user_id = self._user_id(request)
        return web.json_response(schedule_to_json(await self._solved(user_id, force=False), self.update_interval()))

    async def recalculate_schedule(self, request: web.Request) -> web.Response:
        """A new solve whatever the data, for a schedule that starts now rather than at the last one."""
        user_id = self._user_id(request)
        schedule = await self._solved(user_id, force=True)

        # The Discord message redraws from the solve just made: the engine keeps
        # it, and nothing has changed since, so that costs no second solve.
        self._changed(user_id)
        return web.json_response(schedule_to_json(schedule, self.update_interval()))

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
                "defaults": validator_defaults(validate_task_creation_data, TASK_DEFAULTS),
            }
        )

    async def list_routines(self, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        return web.json_response(
            {
                "routines": [routine_to_dict(r) for r in self.provider.list_routines(user_id)],
                "limits": {"max_items": max_routines_per_user(), "name_length": MAX_NAME_LENGTH},
                "defaults": validator_defaults(validate_routine_creation_data, ROUTINE_DEFAULTS),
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
            item = kind.from_json(row, user_id)
            kind.add(user_id, item)

        self._changed(user_id)
        return web.json_response(kind.to_dict(item), status=201)

    async def update_item(self, kind: ItemKind, request: web.Request) -> web.Response:
        """
        The changes an edit makes, laid over the item as it is stored now.

        A field changed since the page read the item is left as it now is,
        unless the user changed it too: then nothing is saved, and the answer
        (409) holds the item as it is now and the fields both sides changed,
        for the page to show the user before they save again. What is saved is
        still the whole item, read through the validator of its `add`, since
        whether one field is valid can depend on another. All of it happens in
        one request, on the bot's event loop: nothing else writes in between.
        """
        user_id = self._user_id(request)
        item_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        current = kind.get(user_id, item_id)
        if current is None:
            raise _error(web.HTTPNotFound, f"{kind.noun} {item_id} not found.")
        stored = kind.to_dict(current)

        with _as_http_errors():
            if kind.edited_by_changes:
                base, changes = _edit(body)
                # What an edit can change: what the item stores, and what a
                # linked field it stores only sometimes -- a block's weekdays.
                known = stored.keys() | {key for group in kind.linked for key in group}
                if unknown := sorted(changes.keys() - known):
                    raise ScheduleValidationError(f"{kind.noun} has no field {', '.join(map(repr, unknown))}.")
                changes = {key: value for key, value in changes.items() if key not in kind.kept_on_edit}
                if clash := conflicts(base, changes, stored, kind.linked):
                    raise web.HTTPConflict(
                        text=json.dumps(
                            {
                                "error": f"{kind.noun} {item_id} was changed meanwhile: {', '.join(clash)}.",
                                "item": stored,
                                "conflicts": clash,
                            },
                            ensure_ascii=False,
                        ),
                        content_type="application/json",
                    )
                if not changes:
                    # Nothing to write: a save that changes nothing changes nothing.
                    return web.json_response(stored)
                row = {**stored, **changes}
            else:
                row = body

            item = kind.from_json(row, user_id, item_id)
            found = kind.edit(user_id, item_id, **kind.replaced_fields(item))

        if not found:
            raise _error(web.HTTPNotFound, f"{kind.noun} {item_id} not found.")

        self._changed(user_id)
        return web.json_response(kind.to_dict(kind.get(user_id, item_id)))

    async def delete_item(self, kind: ItemKind, request: web.Request) -> web.Response:
        user_id = self._user_id(request)
        item_id = int(request.match_info["item_id"])

        if not kind.remove(user_id, item_id):
            raise _error(web.HTTPNotFound, f"{kind.noun} {item_id} not found.")

        self._changed(user_id)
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

        self._changed(user_id)
        return web.json_response({"completed": completed, "remaining_min": remaining})

    async def file_task(self, request: web.Request) -> web.Response:
        """A task into a folder (`folder_id`), or out of any (null), with nothing else of it changed.

        Not an edit: an edit is saved as the whole task, read through `/task
        add`'s validator, which fills in a field the file left empty (see
        `docs/known-issues.md`). Where a task is kept is all a drag changes, so
        it is all this writes.
        """
        user_id = self._user_id(request)
        task_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        with _as_http_errors():
            body = _object(body)
            if "folder_id" not in body:
                raise ScheduleValidationError("'folder_id' is required: a folder's id, or null for none.")
            found = self.provider.edit_task(user_id, task_id, folder_id=_whole_number(body, "folder_id"))

        if not found:
            raise _error(web.HTTPNotFound, f"Task {task_id} not found.")

        self._changed(user_id)
        return web.json_response(task_to_dict(self.provider.get_task(user_id, task_id)))

    async def skip_routine(self, request: web.Request) -> web.Response:
        """`/routine skip`: through a given date (`resume_after`, `DD.MM.YYYY`), for a number of `days`, or today."""
        user_id = self._user_id(request)
        routine_id = int(request.match_info["item_id"])
        body = await self._json_body(request)

        with _as_http_errors():
            body = _object(body)
            resume_after = validate_skip_routine_data(
                days=_whole_number(body, "days"), resume_after=_text(body, "resume_after")
            )

        if not self.provider.skip_routine(user_id, routine_id, resume_after):
            raise _error(web.HTTPNotFound, f"Routine {routine_id} not found.")

        self._changed(user_id)
        return web.json_response(routine_to_dict(self.provider.get_routine(user_id, routine_id)))
