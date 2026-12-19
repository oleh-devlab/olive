# Shedry, the schedule web editor

Shedry is a page where the owner of a schedule channel edits their tasks, routines and time blocks as tables. Sign-in is with Discord.

It is not a separate service and not a sync. The server runs inside the bot's process (`cogs/schedule/web.py`) and writes through the same `ScheduleProvider`, into the same `data/{user_id}_schedule.json`, as `/task`, `/routine`, `/timeblock` and the agent. The schedule message is recomputed right after every save.

Only users who have a schedule channel (`/schedule_channel create`) can sign in. Deleting the channel ends access to the page at once, without waiting for the session to expire.

## Setup

1. **Discord developer portal** → your application → **OAuth2**:
   - copy the **Client ID** and **Client Secret**;
   - under **Redirects** add `<site address>/oauth/callback`, e.g. `https://olive.example.com/oauth/callback`. It has to match exactly.
2. **`src/tokens.json`**:
   ```json
   "discord_oauth": {
       "client_id": "123456789012345678",
       "client_secret": "..."
   },
   "web_session_secret": "a long random string"
   ```
   `web_session_secret` signs the session cookies. Generate one with `python -c "import secrets; print(secrets.token_urlsafe(32))"`. Without it the bot makes one up at startup, and everyone has to sign in again after every restart. Changing it ends every session.
3. **`src/settings.py`**:
   ```python
   schedule_web_base_url = "https://olive.example.com"  # what the browser sees
   schedule_web_host = "127.0.0.1"                      # where the bot listens
   schedule_web_port = 8080
   schedule_web_session_days = 30
   ```
   While `schedule_web_base_url` is empty the server does not start.
4. **Reaching it from outside.** The bot listens on `host:port` over plain HTTP. Put HTTPS in front of it: a reverse proxy (Caddy, nginx) or a tunnel (Cloudflare Tunnel, Tailscale Funnel) that forwards `schedule_web_base_url` to `127.0.0.1:8080`. This also works on Termux, which has no public address.
   - When `base_url` starts with `https://`, cookies are marked `Secure` and the browser will not send them over HTTP.
   - Do not expose the port to the internet directly without HTTPS: the session cookie would travel in clear text.
5. **Build the page**: `scripts/build-web.sh`. The page is written in React and TypeScript under `web/`, and what the bot serves from `src/static/schedule/` is built from it rather than kept in git.
   - The build runs in a Node container, so the host needs no Node: podman if it is running, otherwise docker. With neither, the script uses the host's npm (Node 26 or newer). `CONTAINER_RUNTIME=podman`, `docker` or `none` picks one.
   - The result does not depend on which one built it, and the files belong to whoever ran the script, whether the runtime is rootless or not.
   - Run it again after every `git pull` that changes `web/`. Without a built page the server does not start, and the log says so.
6. Restart the bot. Users get the link with `/schedule_channel web`.

## What the page does

At the top is the schedule itself, as a calendar: one, three or seven days side by side, only the hours from the first task or routine in them to the last — time blocks are drawn but do not stretch that, so a night's sleep takes no room — and a line at the present moment. Each kind of entry has its own colour and time blocks are hatched. What the Discord message says above the schedule is in the page's header, between its title and your name: when the schedule was calculated, in how long, the solver's status, how many days ahead it plans at the least, and how often the bot calculates it again on its own. All of it goes on the header's one line when it fits; else how far ahead it plans moves under your name, and when not even that fits, as on a phone, the rest takes a line of its own below. The toolbar above the calendar keeps to its controls: the days shown, the way through them, how many to show and **Recalculate** (on a phone, only its ↻ icon). Under the calendar, on one line, are the tasks, by number and name, and the routines that did not fit, and at its end the legend of the colours. Each entry is as tall as its name and times need — on one line, the times after the name, when the whole of both fit there; else a long name wraps onto as many as three lines with the times below, unless the day is too narrow to break it into words, as a week on a phone is — and a little taller the longer it is, so a long one still stands out. Breaks and free time with nothing in them on any of the days shown are collapsed into a thin dashed band (hover over it to see which time it stands for), and time holding only time blocks into a single line, so the calendar is only as tall as what is planned. A calendar taller than the screen first draws itself a little tighter, a step at a time and only as far as it needs to fit — thinner bands, less height an hour, then lines a little closer together and slightly smaller times; one still a little taller than the screen just makes the page longer; one much taller scrolls inside itself and opens at the present moment — unless **Scroll** in the toolbar is turned off, and then the page scrolls for it too. The day names stay in sight either way. Hovering over an entry shows all of it, which a very short one still has no room to.

The page shows the schedule the bot calculated last — the same one the Discord message shows — and calculates it again only when your data has changed since. So it takes no button to see a change: the schedule is read again when the page opens, after every change made on it, and when you come back to the tab. A schedule starts at the moment it was calculated, though, and the bot recalculates it on its own only every `schedule_loop_update_seconds`; **Recalculate** asks for one from now, and the Discord message then shows that one too.

Beside the calendar is a timer for the task being worked on: the session going on now in the schedule, or the next one, with the break that comes after it and how much is left on the task. It starts at the session's length, which the −5 and +5 buttons or a number typed in change. The round button beside the clock starts and pauses it, and the bar under the clock fills as it counts; **Log** below writes the time it counted off the task, as `/task spend` does — only when pressed, and never more than the timer was set to. Below it, **To log** is for time worked without the timer: set the minutes with its own −5 and +5 or by typing a number, and its own **Log** writes them off the same task. The two are apart: the timer never fills that field in, and logging one leaves the other as it is. A timer that has counted anything stays with its task even when the schedule moves on. It lives only in the open page, nothing of it is stored: a reload or a closed tab drops what it counted, so log it first, and each tab has a timer of its own. While it runs, the tab's title counts down. The « button folds the panel away into a » button at the start of the calendar's toolbar, which leaves the calendar the whole width; beside it, the time left still shows, and folding loses nothing the timer counted. The first time, on a computer, the page opens with the panel unfolded and three days, or one when three would not fit beside it; on a phone it opens folded. After that it opens as you left it: whether the panel is folded, how many days are shown and whether **Scroll** is off are kept in the browser, along with which folders are folded and whether they are hidden (below), and nothing else.

The sliders button beside **Log out** opens the settings, over the page: most of the screen, all of a phone's. A change is made the moment it is chosen. Under **Solver** are the solver's settings, the same as `/schedule_channel settings` in Discord and kept with your schedule, so every computer and the bot use the same: how many days ahead it plans, the priority threshold, how long each of its two stages may take, and the time step. A number is set once you leave the field or press Enter -- closing the window included -- and what it may not be is said under it, or on the page if the window is closed by then; the line under them offers Undo. Under **Page** are the page's own switches again -- the timer panel, how many days the calendar shows, whether it scrolls inside itself, and whether the tasks are listed by folder -- and changing one there is the same as pressing its button on the page, kept the same way, in this browser.

Below the calendar and the timer, across the whole width, is a card of three tabs — Tasks, Routines, Time blocks, each with how many items it holds — with the same kind of table:

Pointing at a row of a table with the mouse, or moving the focus into it, picks its entries out in the calendar and dims the rest: every session of a task, every day of a routine or a time block. Pointing at a folder's heading picks out everything in it. Nothing is dimmed when none of it is in the days shown -- a task that did not fit, or one planned later. The other way round, pointing at an entry in the calendar marks its row in the table, or its folder's heading while the folder is folded, and picks out its other sessions in the calendar. A row being edited does the same.

- Double-click a row or press ✎ to turn it into inputs. Enter saves, Esc cancels. Saving sends only what you changed, so whatever was changed meanwhile from Discord, by the agent or in another tab is kept, and a row being edited shows it as soon as the page reads the list again. If a field you changed was changed meanwhile as well, nothing is saved: the row now holds the item as it is, with your edits over it, and each such cell is marked, with "Changed elsewhere:" and the value saved now under your edit; pointing at it explains the conflict. Save again to keep yours; cancelling drops all your edits in the row.
- The "+" row at the bottom adds a new item, prefilled with the same defaults as the matching command.
- The name takes whatever width the other columns leave. The priority column is headed "P.", as the note under the table says, and a task's Description narrows to "Desc." while no task has one.
- Priority, a deadline that has passed (red) or comes within two days (yellow), the items a row comes after and a routine's skip are shown as badges, and a routine's type in the colour the calendar draws it in.
- ✕ deletes the item, and removes it from other items' dependencies.
- Tasks: ⏱ logs minutes spent, like `/task spend`; once the time runs out, the task moves to the history.
- Tasks can be kept in folders. **New folder** above the table makes one; from then on the tasks are listed under a heading per folder, each with how many it holds, the time they still need and the nearest deadline among them, and those in none last, under "No folder". A heading folds its folder away, and **Fold all** / **Unfold all** beside **New folder** does every one; which are folded is remembered in this browser. A heading's + brings up the new row in that folder, ✎ renames it and ✕ deletes it — its tasks stay, in no folder. A folder is put elsewhere among the others by dragging its heading by the grip at its left: dropped on the top half of another folder it goes above it, on the bottom half below it, and on "No folder" last. Its ↑ and ↓ buttons, beside + on the heading, move it a place at a time: that is the way on a touch screen, which cannot drag, and from the keyboard or a screen reader. With a mouse they show on the heading pointed at. The order is kept with your folders by the bot, not in the browser, so every computer and tab you open shows them in it; the message saying where it went offers **Undo**, which puts it back beside the folders it was between, as they are by then; a folder dropped beside one deleted meanwhile in another tab goes back where it was. Folders are not reordered while searching, which shows only some of them. New folders go last. A task can be dragged with the mouse by its number onto another folder — its heading or any of its rows, folded or not — or onto "No folder", which shows while a task is dragged, to take it out of one; only the folder changes, so an edit made from Discord meanwhile is kept. The message saying where it went offers **Undo** for ten seconds — longer while the pointer is on it — which puts back the folder and nothing else. A row being edited picks its folder beside its name too, which is the way from a keyboard or a touch screen, and the new row stays in the folder it last added to. Folders are only for reading the list: the schedule does not change with them and is not recalculated. Tasks added or edited from Discord or by the agent keep the folder they are in. **Hide folders** lists the tasks as if there were none — one list, no headings, no dragging, no folder beside a row being edited — and this browser remembers it until **Show folders**. It only hides them: every task stays in its folder, an edit saved meanwhile leaves it there — even with a folder picked in the row before the folders were hidden — and a task added meanwhile goes into none.
- Each table has a search above it that lists only the items holding every word you type: in a task's name, description, folder or `#number`; in a routine's name, type (fixed, flexible) or repeat (daily, weekly, a weekday); in a time block's name or repeat. `#12` finds item 12 only. Tasks stay under their folders, each saying how many of its tasks were found, and a folder found by its name shows all of them; folded folders open while you search and fold back when the search is cleared. What you add, save or move while searching stays listed until you change the search. Esc clears it. Each tab keeps its own search while the page is open; it is not remembered.
- Routines: ⏭ skips a routine up to and including the date you pick, like `/routine skip`. Editing the row leaves the skip as it is.
- Time blocks: a one-off block takes a date and time, a daily or weekly one only a time of day. An end before the start means the block runs past midnight.

Every rule an item keeps is kept by the bot's schedule provider itself, the same for the commands, the agent and the page: names of at most 100 characters and descriptions of at most 1000, a positive duration, sessions that fit each other, dependencies on tasks that exist, how many items there may be, a task only in a folder that exists, and a folder's name not another folder's (`schedule_max_folders_per_user` folders at most, 30 by default; **New folder** is greyed out at the limit). An edit is judged only on what it changes, so an item saved before a rule existed can still be edited. A cleared cell (description, deadline, dependencies) really is cleared. A task's shortest session left empty lets the bot choose: a task longer than one session may then be cut into pieces as short as 15 minutes, and one that is not stays whole; it is worked out each time the schedule is solved, so it follows the task's length. No number is given out twice, so one a deleted item had is never another item's.

## Changing the page

```bash
cd web
npm ci
npm run watch   # rebuilds into src/static/schedule/ on every save; reload the browser
npm run lint
npm run build   # typecheck, then build
npm test        # unit tests of what the page works out apart from React; no browser, no bot
npm run e2e     # build, then the page's tests in Chromium (needs the Python requirements and the submodules)
```

The bot has to be running with the web editor on for the page to have an API to talk to. The `Schedule Web Page` workflow runs the lint, the unit tests and the build on every push that touches `web/`, and checks that npm, docker and podman build the very same page.

The unit tests in `web/unit/` (Vitest) cover what the page works out apart from React -- the search, what an edit sends and how a draft is carried onto a changed item, read through the tables' real columns, the calendar's arithmetic, the timer, dates -- in a fixed time zone and with the clock set per test. They take a fraction of a second, and the `Schedule Web Page` workflow runs them with the lint.

The page's tests in `web/e2e/` are Playwright scenarios against the real web app: `e2e/server.py` serves the built page and `ScheduleWebApp` over a temporary data directory that is gone when it stops, with no solver behind it and no Discord, and each test signs in as a user of its own (`/__test__/user`, which only that harness has), so the tests run in parallel and share no data. A test reads and writes the user's schedule file directly to stand in for what Discord or another tab changed meanwhile. Timers (a notice's ten seconds, half an hour of nothing happening) run on Playwright's clock, not waited out. A failed test leaves its trace in `web/test-results/`, opened with `npx playwright show-trace`. `npm run e2e` builds first, so it never tests a page older than the source. The `Schedule Web Page Tests` workflow runs them whenever `web/` or the Python behind the API changes; on a machine with no browser, `npx playwright install chromium` fetches the one the pinned `@playwright/test` expects.

## Security

- Only the `identify` scope is requested. The bot never stores Discord's access token: it is used once, to learn the user's id.
- A session is an HMAC-signed cookie (`HttpOnly`, `SameSite=Lax`). Nothing is stored on the server, so a single session cannot be revoked. Logging out drops the cookie from the browser, and changing `web_session_secret` ends every session.
- Requests that change data are accepted only from the site's own origin, and only with a JSON body.
- The page is served with a strict Content-Security-Policy: scripts and styles come from the same server only.
