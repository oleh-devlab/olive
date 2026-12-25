import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { ApiError, api } from "./api";
import { FolderDialog, SkipDialog, SpendDialog, type Naming, type Skipping } from "./dialogs";
import { sectionIds, type Folded } from "./columns";
import {
  ChevronsDownUp,
  ChevronsUpDown,
  Close,
  Folders,
  LogOut,
  Logo,
  NoFolders,
  Pencil,
  Plus,
  Search,
  SkipForward,
  Sliders,
  Stopwatch,
} from "./icons";
import { createPointer } from "./pointing";
import { Schedule, planFacts, solveFacts } from "./Schedule";
import { Choice, SettingsDialog, Switch } from "./SettingsDialog";
import { RecalculationSettings } from "./RecalculationSettings";
import { SettingsLoading, SettingsNotice, onOff, useKeptSettings, useSettingsRead } from "./keptSettings";
import { SolverSettings } from "./SolverSettings";
import { Button, Table, type Reload } from "./Table";
import { ROUTINES, TASKS, TIME_BLOCKS } from "./tables";
import { TimerPanel } from "./TimerPanel";
import type { Folder, Limits, Listing, Me, SolvedSchedule, Task } from "./types";

// What `/oauth/callback` sends back in `?error=` when signing in did not work.
export const LOGIN_ERRORS: Record<string, string> = {
  denied: "Sign-in was cancelled.",
  state: "That sign-in attempt has expired. Please try again.",
  discord: "Discord did not respond. Please try again a little later.",
  no_channel: "This account has no schedule channel. Please create one in Discord first with /schedule_channel create.",
};

const TABS = [
  { id: "tasks", label: "Tasks" },
  { id: "routines", label: "Routines" },
  { id: "time-blocks", label: "Time blocks" },
];

// A table's search, over it beside its buttons: Esc clears it.
function SearchField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="search">
      <Search />
      <span className="sr-only">{label}</span>
      <input
        type="search"
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onChange("");
        }}
      />
    </label>
  );
}

// The timer's panel: beside the calendar on a wide screen, above it on a
// narrow one (the stylesheet's breakpoint is the same), or folded away into
// the calendar's toolbar, where it takes no width of its own.
const STACKED_BELOW_PX = 760;
const PANEL_PX = 248;
// The only five things the page keeps in the browser: whether the panel was
// left folded, how many days the calendar was last set to show, whether it
// was told not to scroll inside itself, which folders were left folded, and
// whether the folders were hidden from the task table.
const PANEL_KEY = "olive.panel";
const FOLDERS_KEY = "olive.folders";
const DAYS_KEY = "olive.days";
const SCROLL_KEY = "olive.scroll";
// Folder ids are a user's own, so whose they are is part of the key: two
// people signing in from one browser fold their own folders.
const foldedKey = (userId: string) => `olive.folded.${userId}`;
const DAY_CHOICES = [1, 3, 7];

function panelOpenAtStart(): boolean {
  try {
    const kept = window.localStorage.getItem(PANEL_KEY);
    if (kept !== null) return kept === "open";
  } catch {
    // Nothing kept, then.
  }
  return window.innerWidth >= STACKED_BELOW_PX;
}

function keepPanelOpen(open: boolean) {
  try {
    window.localStorage.setItem(PANEL_KEY, open ? "open" : "closed");
  } catch {
    // Not kept: the next visit starts from the default again.
  }
}

function keepDays(days: number) {
  try {
    window.localStorage.setItem(DAYS_KEY, String(days));
  } catch {
    // Not kept: the next visit works the number out again.
  }
}

// Whether a calendar much taller than the screen scrolls inside itself, as it
// does until it is told not to.
function scrollAtStart(): boolean {
  try {
    return window.localStorage.getItem(SCROLL_KEY) !== "off";
  } catch {
    return true;
  }
}

// Whether the task table lists the tasks by folder, as it does until told not to.
function foldersShownAtStart(): boolean {
  try {
    return window.localStorage.getItem(FOLDERS_KEY) !== "hidden";
  } catch {
    return true;
  }
}

function keepFoldersShown(shown: boolean) {
  try {
    window.localStorage.setItem(FOLDERS_KEY, shown ? "shown" : "hidden");
  } catch {
    // Not kept: the next visit shows them again.
  }
}

function keepScroll(on: boolean) {
  try {
    window.localStorage.setItem(SCROLL_KEY, on ? "on" : "off");
  } catch {
    // Not kept: the next visit scrolls inside again.
  }
}

function foldedAtStart(userId: string): Folded {
  try {
    const kept: unknown = JSON.parse(window.localStorage.getItem(foldedKey(userId)) ?? "[]");
    if (Array.isArray(kept)) {
      return new Set(kept.filter((id): id is number | null => id === null || Number.isInteger(id)));
    }
  } catch {
    // Nothing kept, or nothing readable: all open, then.
  }
  return new Set();
}

// Written only when it differs from what is kept -- nothing kept reads as
// nothing folded: the page reading it back at the start, or a folder gone
// that was not folded, writes nothing.
function keepFolded(userId: string, folded: Folded) {
  try {
    const value = JSON.stringify([...folded].sort((a, b) => (a ?? -1) - (b ?? -1)));
    if ((window.localStorage.getItem(foldedKey(userId)) ?? "[]") !== value) {
      window.localStorage.setItem(foldedKey(userId), value);
    }
  } catch {
    // Not kept: the next visit opens them all again.
  }
}

// The number of days last chosen; else three if three columns of at least
// MIN_DAY_PX fit beside the panel, one otherwise.
const MIN_DAY_PX = 200;
function daysAtStart(panelOpen: boolean): number {
  try {
    const kept = Number(window.localStorage.getItem(DAYS_KEY));
    if (DAY_CHOICES.includes(kept)) return kept;
  } catch {
    // Nothing kept, then.
  }
  const beside = window.innerWidth >= STACKED_BELOW_PX && panelOpen ? PANEL_PX + 6 : 0;
  // The page's and the calendar card's padding, and the hours down its left.
  const room = window.innerWidth - beside - 16 - 18 - 36;
  return room / 3 >= MIN_DAY_PX ? 3 : 1;
}

// How the header holds what the Discord message says above the schedule:
// all on its one line, between the title and the user's name ("line"); with
// how far ahead it plans moved under the name ("stacked"); or, when not even
// that fits, as on a phone, when it was solved on a line of its own below
// ("below"). Each is tried in that order, from the widths of the parts --
// which do not change with where the text goes, so the choice holds still.
type HeaderLayout = "line" | "stacked" | "below";
const HEADER_GAP_PX = 12;

let measurer: CanvasRenderingContext2D | null = null;

function textWidth(text: string, like: Element): number {
  if (!text) return 0;
  measurer ??= document.createElement("canvas").getContext("2d");
  if (!measurer) return 0;
  const style = getComputedStyle(like);
  measurer.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return measurer.measureText(text).width;
}

function layOutHeader(header: HTMLElement, solved: string, plan: string): HeaderLayout {
  const facts = header.querySelector(".head-facts");
  const title = header.querySelector("h1");
  const who = header.querySelector(".who-line");
  if (!facts || !title || !who) return "line";
  const style = getComputedStyle(header);
  const room = header.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const titleWidth = title.getBoundingClientRect().width;
  const whoWidth = who.getBoundingClientRect().width;
  const solvedWidth = textWidth(solved, facts);
  const planWidth = textWidth(plan, facts);
  const separator = plan && solved ? textWidth(SEPARATOR, facts) : 0;
  // A pixel each way of what a canvas and the page may round differently.
  const fits = (...widths: number[]) =>
    widths.reduce((sum, width) => sum + width, 0) + HEADER_GAP_PX * (widths.length - 1) + 2 <= room;

  if (fits(titleWidth, solvedWidth + separator + planWidth, whoWidth)) return "line";
  if (fits(titleWidth, solvedWidth, Math.max(whoWidth, planWidth))) return "stacked";
  return "below";
}

const SEPARATOR = " · ";

function tabFromHash(): string {
  const hash = window.location.hash.slice(1);
  return TABS.some((tab) => tab.id === hash) ? hash : "tasks";
}

type View = { kind: "loading" } | { kind: "login"; error?: string } | { kind: "app"; me: Me };
// What the line under the tabs says; something done can come with a way to
// undo it, which stays offered while the line does.
type Status = { text: string; kind: "ok" | "error"; undo?: () => void };

// What a refused request means for the page as a whole, if anything: signed
// out, or no longer someone with a schedule channel -- whatever was asked,
// the sign-in page then says why. Anything else is the request's own to say.
function sessionEnd(error: ApiError): View | null {
  if (error.status === 401) return { kind: "login", error: "Your session has ended. Please sign in again." };
  if (error.status === 403 && !error.message.startsWith("Cross-origin")) {
    return { kind: "login", error: LOGIN_ERRORS.no_channel };
  }
  return null;
}

// How the page shows things, kept on the server for every browser of the user's.
interface PageSettings {
  highlight_pointed: boolean;
}

export default function App({ loginError }: { loginError?: string }) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [status, setStatus] = useState<Status>({ text: "", kind: "ok" });
  // The message the pointer or the focus is on, which waits for them to
  // leave before it fades -- the Undo in it is what they may be reaching
  // for. Kept as which message, so the next one is not held by it.
  const [heldStatus, setHeldStatus] = useState<Status | null>(null);
  const [tab, setTab] = useState(tabFromHash);
  // What the reader points at in a table, which the calendar picks out.
  const [pointer] = useState(createPointer);
  const [completed, setCompleted] = useState<Task[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [spending, setSpending] = useState<Task | null>(null);
  const [skipping, setSkipping] = useState<Skipping | null>(null);
  // The same function every render: the calendar's entries are drawn again
  // only when what they are handed changes.
  const skipFromCalendar = useCallback(
    (routine: Skipping["routine"], day: string) => setSkipping({ routine, day, onlyLater: true }),
    [],
  );
  const [naming, setNaming] = useState<Naming | null>(null);
  const [tasksReload, setTasksReload] = useState<Reload>({ version: 0, renew: false });
  const [routinesReload, setRoutinesReload] = useState<Reload>({ version: 0, renew: false });
  // The folders and what one may be, read with the tasks; which of them are
  // folded away, kept across visits.
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folded, setFolded] = useState<Folded>(new Set());
  const [folderLimits, setFolderLimits] = useState<Limits>({});
  // What each table is searched for, by tab: kept while the page is open,
  // across switching tabs, and never stored.
  const [queries, setQueries] = useState<Record<string, string>>({});
  const queryOf = (id: string) => queries[id] ?? "";
  const searchFor = (id: string) => (value: string) => setQueries((current) => ({ ...current, [id]: value }));
  const searching = queryOf("tasks").trim() !== "";
  // Whether the tasks are listed by folder; hidden, the table looks as it did
  // before there were folders, and every task stays in its own.
  const [foldersShown, setFoldersShown] = useState(foldersShownAtStart);
  const showFolders = (shown: boolean) => {
    setFoldersShown(shown);
    keepFoldersShown(shown);
  };
  const withFolders = foldersShown && folders.length > 0;
  const [scheduleVersion, setScheduleVersion] = useState(0);
  const [solved, setSolved] = useState<SolvedSchedule | null>(null);
  const solvedFacts = solved ? solveFacts(solved) : "";
  // The header is laid out for the longer of what it may say of this solve,
  // marked out of date or not, so that a change -- or recalculating it -- does
  // not move the header from one layout to another.
  const widestFacts = solved ? solveFacts({ ...solved, outdated: true }) : "";
  const plan = solved ? planFacts(solved) : "";
  const header = useRef<HTMLElement>(null);
  const [headerLayout, setHeaderLayout] = useState<HeaderLayout>("line");
  useLayoutEffect(() => {
    const box = header.current;
    if (!box) return;
    const decide = () => setHeaderLayout(layOutHeader(box, widestFacts, plan));
    decide();
    const observer = new ResizeObserver(decide);
    observer.observe(box);
    return () => observer.disconnect();
  }, [widestFacts, plan, view.kind]);
  const [tasks, setTasks] = useState<Task[]>([]);
  // How many of each the tables last read, for their tabs.
  const [routineCount, setRoutineCount] = useState<number | null>(null);
  const [blockCount, setBlockCount] = useState<number | null>(null);
  const onRoutinesLoaded = useCallback((data: Listing) => setRoutineCount((data.routines as unknown[]).length), []);
  const onBlocksLoaded = useCallback((data: Listing) => setBlockCount((data.time_blocks as unknown[]).length), []);
  const [panelOpen, setPanelOpen] = useState(panelOpenAtStart);
  // How many days the calendar shows, and whether it scrolls inside itself:
  // set from its toolbar and from the settings alike, so kept here.
  const [daysShown, setDaysShown] = useState(() => daysAtStart(panelOpen));
  const showDays = (days: number) => {
    setDaysShown(days);
    keepDays(days);
  };
  const [scrollInside, setScrollInside] = useState(scrollAtStart);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const scrollIn = (on: boolean) => {
    setScrollInside(on);
    keepScroll(on);
  };
  // Where the folded timer goes: a place in the calendar's toolbar.
  const [timerSlot, setTimerSlot] = useState<HTMLElement | null>(null);

  // One notice at a time, each over the last -- but for what an Undo did,
  // said `beside` an Undo offered meanwhile, which it would otherwise take
  // away: an Undo pressed while another write was saved runs once that one
  // is done, after that write has offered its own (Table.tsx).
  const notify = useCallback(
    (text: string, undo?: () => void, beside = false) =>
      setStatus((current) =>
        beside && !undo && current.kind === "ok" && current.undo
          ? { ...current, text: `${text} ${current.text}` }
          : { text, kind: "ok", undo },
      ),
    [],
  );

  const fail = useCallback((error: unknown) => {
    const failure = error instanceof ApiError ? error : new ApiError(String(error));
    const ended = sessionEnd(failure);
    if (ended) return setView(ended);
    setStatus({ text: failure.message, kind: "error" });
  }, []);
  // The settings kept on the server, read once for every section of the
  // window and for the page itself, which goes by its own with it closed.
  const settingsRead = useSettingsRead(view.kind === "app", fail);
  const pageSettings = useKeptSettings<PageSettings, never>({
    open: settingsOpen,
    read: settingsRead,
    key: "page",
    path: "/api/settings/page",
    notify,
    fail,
    show: onOff,
  });
  // Whether what is pointed at in a table is picked out in the calendar and
  // the other way round, as it is until the settings say otherwise. Off,
  // neither side is handed the store: they tell of nothing and draw nothing
  // anew.
  const highlight =
    pageSettings.switching.highlight_pointed ?? pageSettings.settings?.highlight_pointed ?? true;
  // What was pointed at as it was turned off is let go of here: there may be
  // no calendar drawn to do it, and it would be picked out when on again.
  useEffect(() => {
    if (!highlight) pointer.set(null);
  }, [highlight, pointer]);

  const onTasksLoaded = useCallback((data: Listing) => {
    setTasksLoaded(true);
    setTasks(data.tasks as Task[]);
    setCompleted(data.completed as Task[]);
    setFolders((data.folders as Folder[] | undefined) ?? []);
    setFolderLimits((data.folder_limits as Limits | undefined) ?? {});
  }, []);
  // Anything the page writes changes what the schedule above the tables shows.
  const dataChanged = useCallback(() => setScheduleVersion((version) => version + 1), []);

  // A message about something that went right fades -- one offering an undo
  // more slowly, to leave time to reach it; an error stays until the next one.
  useEffect(() => {
    if (status.kind !== "ok" || !status.text || heldStatus === status) return;
    const timer = window.setTimeout(() => setStatus({ text: "", kind: "ok" }), status.undo ? 10000 : 5000);
    return () => window.clearTimeout(timer);
  }, [status, heldStatus]);

  useEffect(() => {
    let cancelled = false;
    api<Me>("GET", "/api/me").then(
      (me) => {
        if (cancelled) return;
        setView({ kind: "app", me });
        setFolded(foldedAtStart(me.id));
      },
      (error: ApiError) => {
        if (cancelled) return;
        if (error.status === 403) setView({ kind: "login", error: LOGIN_ERRORS.no_channel });
        else setView({ kind: "login", error: error.status === 401 ? loginError : error.message });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loginError]);

  useEffect(() => {
    if (view.kind === "app") window.history.replaceState(null, "", `#${tab}`);
  }, [tab, view.kind]);

  // Whatever folds or unfolds them -- a heading, Fold all, a folder gone --
  // the folded folders are kept as they now are.
  const userId = view.kind === "app" ? view.me.id : null;
  useEffect(() => {
    if (userId) keepFolded(userId, folded);
  }, [userId, folded]);

  async function logout() {
    try {
      await api("POST", "/logout");
    } finally {
      setView({ kind: "login" });
    }
  }

  function togglePanel() {
    keepPanelOpen(!panelOpen);
    setPanelOpen(!panelOpen);
  }

  // True once the minutes are logged; the timer only lets go of them then.
  async function spend(task: { id: number; name: string }, minutes: number): Promise<boolean> {
    try {
      const result = await api<{ completed: boolean; remaining_min: number }>("POST", `/api/tasks/${task.id}/spend`, {
        minutes,
      });
      // A finished task leaves the table, which may bring the new row back
      // below the limit: only then does it start afresh.
      setTasksReload((reload) => ({ version: reload.version + 1, renew: result.completed }));
      dataChanged();
      notify(
        result.completed
          ? `“${task.name}” is done and moved to the history.`
          : `Logged ${minutes} min. ${result.remaining_min} min left.`,
      );
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  }

  async function skip({ routine, onlyLater = false }: Skipping, resumeAfter: string) {
    try {
      await api("POST", `/api/routines/${routine.id}/skip`, { resume_after: resumeAfter, only_later: onlyLater });
      setRoutinesReload((reload) => ({ version: reload.version + 1, renew: false }));
      dataChanged();
      notify(`Routine #${routine.id} is skipped up to and including ${resumeAfter}.`);
    } catch (error) {
      fail(error);
    }
  }

  // Folders group the tasks and change nothing in the schedule, so only the
  // task table reads them again -- leaving whatever is being typed into its
  // new row as it is.
  const reloadTasksKeepingNewRow = () => setTasksReload((reload) => ({ version: reload.version + 1, renew: false }));

  // Null once saved; else why the server refused the name, which the dialog
  // says over the name as typed. It also stores the name cleaned, so what it
  // answers with is what the page calls the folder.
  async function nameFolder(folder: Folder | null, name: string): Promise<string | null> {
    try {
      if (folder) {
        const renamed = await api<Folder>("PUT", `/api/folders/${folder.id}`, { name });
        notify(`Folder “${folder.name}” renamed to “${renamed.name}”.`);
      } else {
        const created = await api<Folder>("POST", "/api/folders", { name });
        notify(`Folder “${created.name}” created.`);
      }
      reloadTasksKeepingNewRow();
      return null;
    } catch (error) {
      if (error instanceof ApiError && !sessionEnd(error)) return error.message;
      fail(error);
      return null;
    }
  }

  async function deleteFolder(folder: Folder, inside: number) {
    const left = inside ? ` Its ${inside} task${inside === 1 ? "" : "s"} will stay, in no folder.` : "";
    if (!window.confirm(`Delete the folder “${folder.name}”?${left}`)) return;
    try {
      await api("DELETE", `/api/folders/${folder.id}`);
      reloadTasksKeepingNewRow();
      notify(`Folder “${folder.name}” deleted.`);
    } catch (error) {
      fail(error);
    }
  }

  // What Fold all folds: every section the tasks are shown in; it unfolds
  // them all instead once none is open.
  const sections = TASKS.grouping ? sectionIds(TASKS.grouping, tasks, folders) : [];
  const anyOpen = sections.some((id) => !folded.has(id));

  const counts: Record<string, number | null> = {
    tasks: view.kind === "app" && tasksLoaded ? tasks.length : null,
    routines: routineCount,
    "time-blocks": blockCount,
  };

  return (
    <>
      {/* What the Discord message says above the schedule goes here rather
          than above the calendar, which keeps its toolbar to its controls. */}
      <header className={`bar header-${headerLayout}`} ref={header}>
        <h1>
          <span className="logo-mark">
            <Logo />
          </span>
          <span className="brand">Shedry</span>
          Schedule
        </h1>
        {view.kind === "app" && (
          <>
            <p className="head-facts muted">
              {solvedFacts}
              {headerLayout === "line" && plan && `${solvedFacts ? SEPARATOR : ""}${plan}`}
            </p>
            <div id="who" className="who">
              <div className="who-line">
                <span className="avatar" aria-hidden="true">
                  {view.me.name.trim().charAt(0).toUpperCase() || "?"}
                </span>
                <span id="who-name">{view.me.name}</span>
                <button
                  id="settings"
                  type="button"
                  className="ghost"
                  title="Settings"
                  aria-label="Settings"
                  onClick={() => {
                    settingsRead.again();
                    setSettingsOpen(true);
                  }}
                >
                  <Sliders />
                </button>
                <button
                  id="logout"
                  type="button"
                  className="ghost"
                  title="Log out"
                  aria-label="Log out"
                  onClick={() => void logout()}
                >
                  <LogOut />
                </button>
              </div>
              {headerLayout !== "line" && plan && <span className="head-plan muted">{plan}</span>}
            </div>
          </>
        )}
      </header>

      <main>
        {view.kind === "loading" && (
          <p id="loading" className="muted">
            Loading…
          </p>
        )}

        {view.kind === "login" && (
          <section id="login-view" className="card">
            <Logo />
            <h2>Sign in to edit your schedule</h2>
            <p className="muted">
              Edit the tasks, routines and time blocks of your schedule as tables. Sign in with the Discord account you
              use with the bot.
            </p>
            <p id="login-error" className="error" hidden={!view.error}>
              {view.error}
            </p>
            <a className="button primary" href="/login">
              Sign in with Discord
            </a>
          </section>
        )}

        {view.kind === "app" && (
          <section id="app-view">
            <div className={panelOpen ? "workspace" : "workspace panel-closed"}>
              <TimerPanel
                schedule={solved}
                tasks={tasks}
                open={panelOpen}
                onToggle={togglePanel}
                onLog={spend}
                foldedInto={timerSlot}
              />
              <Schedule
                toolbarSlot={setTimerSlot}
                version={scheduleVersion}
                fail={fail}
                span={daysShown}
                onSpanChange={showDays}
                scrollInside={scrollInside}
                onScrollChange={scrollIn}
                onSolved={setSolved}
                tasks={tasks}
                pointer={highlight ? pointer : undefined}
                onSkip={skipFromCalendar}
              />
            </div>

            {/* The tables in one card, their tabs its heading; the status shares
                the tabs' row rather than taking one of its own. */}
            <section className="card lists">
              <div className="tabs-bar">
                <nav className="tabs" role="tablist">
                  {TABS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      data-tab={item.id}
                      aria-selected={tab === item.id}
                      onClick={() => setTab(item.id)}
                    >
                      {item.label}
                      {counts[item.id] !== null && <span className="count">{counts[item.id]}</span>}
                    </button>
                  ))}
                </nav>
                <p
                  id="status"
                  className={`status ${status.kind}`}
                  role="status"
                  aria-live="polite"
                  onPointerEnter={() => setHeldStatus(status)}
                  onPointerLeave={() => setHeldStatus(null)}
                  onFocus={() => setHeldStatus(status)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setHeldStatus(null);
                  }}
                >
                  {status.text}
                  {status.undo && (
                    <button
                      type="button"
                      className="link status-undo"
                      onClick={() => {
                        const undo = status.undo;
                        setStatus({ text: "", kind: "ok" });
                        undo?.();
                      }}
                    >
                      Undo
                    </button>
                  )}
                </p>
              </div>

              <div id="tab-tasks" role="tabpanel" hidden={tab !== "tasks"}>
                <div className="hint-row">
                  <p className="muted hint">
                    With After changes on in the settings, the schedule above and the one in Discord are recalculated
                    as you save. Duration is the time still left; leave Session empty to keep a task in one piece, and
                    Min. empty to let the bot choose.{withFolders && " Drag a task by its number onto a folder to move it there."}
                  </p>
                  {(tasks.length > 0 || withFolders) && (
                    <SearchField
                      label={withFolders ? "Search tasks and folders" : "Search tasks"}
                      value={queryOf("tasks")}
                      onChange={searchFor("tasks")}
                    />
                  )}
                  {(folders.length > 0 || !foldersShown) && (
                    <button
                      type="button"
                      title={foldersShown ? "List the tasks without their folders" : "List the tasks by folder again"}
                      onClick={() => showFolders(!foldersShown)}
                    >
                      {foldersShown ? <NoFolders /> : <Folders />}
                      {foldersShown ? "Hide folders" : "Show folders"}
                    </button>
                  )}
                  {withFolders && (
                    <button
                      type="button"
                      disabled={searching}
                      title={searching ? "Everything found is shown while searching" : undefined}
                      onClick={() => setFolded(anyOpen ? new Set(sections) : new Set())}
                    >
                      {anyOpen ? <ChevronsDownUp /> : <ChevronsUpDown />}
                      {anyOpen ? "Fold all" : "Unfold all"}
                    </button>
                  )}
                  {foldersShown && (
                    <button
                      type="button"
                      disabled={folders.length >= (folderLimits.max_items ?? Infinity)}
                      title={
                        folders.length >= (folderLimits.max_items ?? Infinity)
                          ? `You have reached the limit of ${folderLimits.max_items} folders.`
                          : undefined
                      }
                      onClick={() => setNaming({ folder: null })}
                    >
                      <Plus />
                      New folder
                    </button>
                  )}
                </div>
                <Table
                  config={TASKS}
                  notify={notify}
                  fail={fail}
                  onLoaded={onTasksLoaded}
                  onChange={dataChanged}
                  reload={tasksReload}
                  folding={[folded, setFolded]}
                  query={queryOf("tasks")}
                  pointing={highlight ? { pointer, kind: "task" } : undefined}
                  groupsShown={foldersShown}
                  actions={(task) => (
                    <Button icon={<Stopwatch />} title="Log time spent" onClick={() => setSpending(task)} />
                  )}
                  groupActions={(folder, inside) => (
                    <>
                      <Button
                        icon={<Pencil />}
                        title={`Rename “${folder.name}”`}
                        onClick={() => setNaming({ folder })}
                      />
                      <Button
                        icon={<Close />}
                        title={`Delete “${folder.name}”`}
                        className="danger"
                        onClick={() => void deleteFolder(folder, inside.length)}
                      />
                    </>
                  )}
                />
                <details id="history">
                  <summary>
                    Completed (<span id="history-count">{completed.length}</span>)
                  </summary>
                  <ul id="history-list">
                    {completed.map((task) => (
                      <li key={task.id}>
                        #{task.id} {task.name}
                      </li>
                    ))}
                  </ul>
                </details>
              </div>

              <div id="tab-routines" role="tabpanel" hidden={tab !== "routines"}>
                <div className="hint-row">
                  <p className="muted hint">
                    A fixed routine takes place at a set time; a flexible one goes anywhere before its deadline.
                    Skipping leaves a routine out of the schedule up to and including the date you pick.
                  </p>
                  {(routineCount ?? 0) > 0 && (
                    <SearchField label="Search routines" value={queryOf("routines")} onChange={searchFor("routines")} />
                  )}
                </div>
                <Table
                  config={ROUTINES}
                  notify={notify}
                  fail={fail}
                  onLoaded={onRoutinesLoaded}
                  onChange={dataChanged}
                  reload={routinesReload}
                  query={queryOf("routines")}
                  pointing={highlight ? { pointer, kind: "routine" } : undefined}
                  actions={(routine) => (
                    <Button icon={<SkipForward />} title="Skip" onClick={() => setSkipping({ routine })} />
                  )}
                />
              </div>

              <div id="tab-time-blocks" role="tabpanel" hidden={tab !== "time-blocks"}>
                <div className="hint-row">
                  <p className="muted hint">
                    Time you are busy: nothing is scheduled into it. Daily and weekly blocks only use the time of day.
                  </p>
                  {(blockCount ?? 0) > 0 && (
                    <SearchField
                      label="Search time blocks"
                      value={queryOf("time-blocks")}
                      onChange={searchFor("time-blocks")}
                    />
                  )}
                </div>
                <Table
                  config={TIME_BLOCKS}
                  notify={notify}
                  fail={fail}
                  onLoaded={onBlocksLoaded}
                  onChange={dataChanged}
                  query={queryOf("time-blocks")}
                  pointing={highlight ? { pointer, kind: "time_block" } : undefined}
                />
              </div>
            </section>
          </section>
        )}
      </main>

      {view.kind === "app" && (
        <SettingsDialog
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          sections={[
            {
              id: "solver",
              title: "Solver",
              kept: "Kept with your schedule, for every page and the bot alike: the same as /schedule_channel settings in Discord.",
              content: <SolverSettings open={settingsOpen} read={settingsRead} onChange={dataChanged} notify={notify} fail={fail} />,
            },
            {
              id: "recalculation",
              title: "Recalculation",
              kept: "When the schedule is worked out again without Recalculate being pressed. Kept with your schedule, for every page and the bot alike: the same as /schedule_channel recalculation in Discord.",
              content: (
                <RecalculationSettings
                  open={settingsOpen}
                  read={settingsRead}
                  onChange={dataChanged}
                  notify={notify}
                  fail={fail}
                />
              ),
            },
            {
              id: "page",
              title: "Page",
              kept: "The same as the buttons on the page, and kept where they are: in this browser. The highlighting has no button, and is kept with your schedule, for every browser you use.",
              content: (
                <>
                  <Switch
                    label="Timer panel"
                    hint="Beside the calendar. Folded, its time left shows at the start of the calendar's toolbar."
                    checked={panelOpen}
                    onChange={(open) => {
                      if (open !== panelOpen) togglePanel();
                    }}
                  />
                  <Choice
                    label="Days in the calendar"
                    value={daysShown}
                    options={[
                      { value: 1, label: "Day" },
                      { value: 3, label: "3 days" },
                      { value: 7, label: "7 days" },
                    ]}
                    onChange={showDays}
                  />
                  <Switch
                    label="Calendar scrolls inside itself"
                    hint="When it is much taller than the screen: its day names stay in sight. Off, the page scrolls instead."
                    checked={scrollInside}
                    onChange={scrollIn}
                  />
                  <Switch
                    label="Tasks by folder"
                    hint="Off lists the tasks as if there were no folders. Every task stays in its own."
                    checked={foldersShown}
                    onChange={showFolders}
                  />
                  {pageSettings.settings ? (
                    <>
                      <Switch
                        label="Highlight what you point at"
                        hint="Pointing at a row or a folder picks it out in the calendar and dims the rest; pointing at an entry in the calendar marks its row."
                        checked={highlight}
                        onChange={(on) => pageSettings.flip("highlight_pointed", on, "Highlighting")}
                      />
                      <SettingsNotice
                        notice={pageSettings.notice}
                        problem={pageSettings.problem}
                        retry={pageSettings.retryRead}
                      />
                    </>
                  ) : (
                    <SettingsLoading problem={pageSettings.problem} retry={pageSettings.retry} />
                  )}
                </>
              ),
            },
          ]}
        />
      )}

      <SpendDialog
        task={spending}
        onDone={(minutes) => {
          if (spending && minutes !== null) void spend(spending, minutes);
          setSpending(null);
        }}
      />
      <FolderDialog
        naming={naming}
        maxLength={folderLimits.name_length}
        save={(name) => nameFolder(naming?.folder ?? null, name)}
        onClose={() => setNaming(null)}
      />
      <SkipDialog
        skipping={skipping}
        clock={solved?.computed_at ?? solved?.items[0]?.start ?? null}
        onDone={(resumeAfter) => {
          if (skipping && resumeAfter !== null) void skip(skipping, resumeAfter);
          setSkipping(null);
        }}
      />
    </>
  );
}
