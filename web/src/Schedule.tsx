import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from "react";

import { api } from "./api";
import {
  botClock,
  buildAxis,
  clip,
  clock,
  dayOf,
  hourRange,
  minuteOf,
  plannedDays,
  isPointed,
  KIND_OF,
  segmentsByDay,
  shortDate,
  weekdayOf,
  type Segment,
  type Spacing,
  untilNextSolve,
} from "./calendar";
import { formatSeconds } from "./dates";
import { Alert, ChevronLeft, ChevronRight, Refresh } from "./icons";
import type { Pointed, Pointer } from "./pointing";
import { NOT_CALCULATED, type EntryType, type ScheduleEntry, type SolvedSchedule, type Task } from "./types";

const SPANS = [1, 3, 7];

const KINDS: Record<EntryType, string> = {
  task: "Task",
  fixed_routine: "Fixed routine",
  flexible_routine: "Flexible routine",
  time_block: "Time block",
};

// The legend says less, to fit in the toolbar: beside its colours, "Fixed" and
// "Flexible" can only be routines. Its tooltips say the whole name.
const LEGEND: Record<EntryType, string> = {
  task: "Task",
  fixed_routine: "Fixed",
  flexible_routine: "Flexible",
  time_block: "Time block",
};

interface Props {
  // Bumped by the page whenever it has changed the data: the schedule is read again.
  version: number;
  fail: (error: unknown) => void;
  // How many days to show, kept by the page -- the settings set it too -- and
  // who is told when the reader picks another number here.
  span: number;
  onSpanChange: (span: number) => void;
  // Told of every schedule this reads, for the rest of the page to use the same one.
  onSolved?: (schedule: SolvedSchedule) => void;
  // The tasks as the table last read them, to name the ones that did not fit.
  tasks?: Task[];
  // Handed the place at the start of the toolbar where the folded timer goes.
  toolbarSlot?: (element: HTMLElement | null) => void;
  // Whether a calendar much taller than the screen scrolls inside itself,
  // kept by the page as the span is, and who is told when the reader says
  // otherwise here.
  scrollInside: boolean;
  onScrollChange: (on: boolean) => void;
  // What the reader points at: in a table, for the calendar to pick out; in
  // the calendar, for its table to.
  pointer?: Pointer;
  // Asked to skip a routine from its entry, offering the day it is on; kept
  // the same function, or every entry is drawn again (see Entry).
  onSkip?: OnSkip;
}

// A routine to skip, as its entry knows it, and the day the entry is on.
type OnSkip = (routine: { id: number; name: string }, day: string) => void;

export function Schedule({
  version,
  fail,
  span,
  onSpanChange,
  onSolved,
  tasks = [],
  toolbarSlot,
  scrollInside,
  onScrollChange,
  pointer,
  onSkip,
}: Props) {
  const [schedule, setSchedule] = useState<SolvedSchedule | null>(null);
  const [recalculating, setRecalculating] = useState(false);
  const [first, setFirst] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  // Counts what reads the schedule again: the reader's returns to this tab,
  // and the bot's timer having worked it out anew.
  const [returns, setReturns] = useState(0);
  // When the last read failed, if it did: the timer below counts from then,
  // or a read failing once would stop the page reading on its own for good.
  const [failedAt, setFailedAt] = useState<number | null>(null);
  const pointed = useSyncExternalStore(pointer?.subscribe ?? noSubscription, pointer?.get ?? pointsAtNothing);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") setReturns((count) => count + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // The cheap read: the last solve, or a new one if the data changed since.
  useEffect(() => {
    let cancelled = false;
    api<SolvedSchedule>("GET", "/api/schedule").then(
      (solved) => {
        if (cancelled) return;
        setSchedule(solved);
        setFailedAt(null);
        onSolved?.(solved);
      },
      (error) => {
        if (!cancelled) setFailedAt(Date.now());
        fail(error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [version, returns, fail, onSolved]);

  // Once the bot's timer has worked the schedule out anew, read it again:
  // nothing else would tell the page, which would go on showing the last one --
  // marked out of date, if the data changed since. One read when it is due, not a poll.
  useEffect(() => {
    if (!schedule) return;
    const wait = untilNextSolve(schedule, Date.now(), failedAt);
    if (wait === null) return;
    const timer = window.setTimeout(() => setReturns((count) => count + 1), wait);
    return () => window.clearTimeout(timer);
  }, [schedule, failedAt]);

  // Moves the line that marks the present moment; nothing is fetched.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  async function recalculate() {
    setRecalculating(true);
    try {
      const solved = await api<SolvedSchedule>("POST", "/api/schedule/recalculate");
      setSchedule(solved);
      setFailedAt(null);
      onSolved?.(solved);
      setNow(Date.now());
    } catch (error) {
      // The bot counts its timer from a solve that failed, as the page does.
      setFailedAt(Date.now());
      fail(error);
    } finally {
      setRecalculating(false);
    }
  }

  const byDay = useMemo(() => segmentsByDay(schedule?.items ?? []), [schedule]);
  // The same function every render, so an entry pointed at or not is all
  // that redraws it (see Entry).
  const pointAt = useMemo(
    () => pointer && ((entry: ScheduleEntry | null) => pointer.set(entry && pointedAt(entry))),
    [pointer],
  );

  // The folded timer's place is there from the start: a schedule that never
  // loads must not take the way to the timer with it.
  if (!schedule) {
    return (
      <section id="schedule" className="card schedule">
        <div className="schedule-bar">
          <div className="schedule-nav">
            <span className="timer-slot" ref={toolbarSlot} />
            <span className="muted">Loading the schedule…</span>
          </div>
        </div>
      </section>
    );
  }

  const sample = schedule.computed_at ?? schedule.items[0]?.start ?? null;
  const present = botClock(now, sample);
  const days = plannedDays(schedule, byDay, present.day);
  const start = Math.min(first, Math.max(days.length - span, 0));
  const shown = days.slice(start, start + span);
  const segments = shown.flatMap((day) => byDay.get(day) ?? []);
  const hours = hourRange(segments);

  // What is shown is not what the user's data now holds, or nothing was
  // worked out: Recalculate is the way to bring it up to date, and stands out.
  const notCalculated = schedule.status === NOT_CALCULATED;
  const stale = schedule.outdated || notCalculated;

  const label =
    shown.length === 1
      ? `${weekdayOf(shown[0])} ${shortDate(shown[0])}`
      : `${shortDate(shown[0])} – ${shortDate(shown[shown.length - 1])}`;

  return (
    <section id="schedule" className="card schedule" aria-label="Schedule">
      <div className="schedule-bar">
        <div className="schedule-nav">
          <span className="timer-slot" ref={toolbarSlot} />
          <span className="schedule-range">{label}</span>
          <div className="button-group">
            <button
              type="button"
              title="Earlier"
              aria-label="Earlier"
              disabled={start === 0}
              onClick={() => setFirst(Math.max(0, start - span))}
            >
              <ChevronLeft />
            </button>
            <button type="button" disabled={start === 0} onClick={() => setFirst(0)}>
              Today
            </button>
            <button
              type="button"
              title="Later"
              aria-label="Later"
              disabled={start + span >= days.length}
              onClick={() => setFirst(start + span)}
            >
              <ChevronRight />
            </button>
          </div>
        </div>

        <div className="schedule-span">
          <div className="segmented" role="group" aria-label="Days shown">
            {SPANS.map((count) => (
              <button
                key={count}
                type="button"
                aria-pressed={span === count}
                onClick={() => onSpanChange(count)}
              >
                {count === 1 ? "Day" : `${count} days`}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="toggle schedule-scroll"
            aria-pressed={scrollInside}
            title="Let a calendar much taller than the screen scroll inside itself, its day names in sight; off, the page scrolls instead"
            onClick={() => onScrollChange(!scrollInside)}
          >
            Scroll
          </button>
        </div>

        <div className="schedule-solve">
          <button
            type="button"
            className={stale ? "primary stale" : "primary"}
            // Its name says it is calculating meanwhile, which "recalculate" would contradict.
            title={
              recalculating
                ? undefined
                : schedule.outdated
                  ? "Your data changed after this calculation: recalculate"
                  : notCalculated
                    ? "Not calculated since the bot started: calculate"
                    : "Recalculate"
            }
            aria-label={recalculating ? "Calculating…" : "Recalculate"}
            disabled={recalculating}
            onClick={() => void recalculate()}
          >
            <Refresh spinning={recalculating} />
            <span className="label">{recalculating ? "Calculating…" : "Recalculate"}</span>
          </button>
        </div>
      </div>

      {hours ? (
        <CalendarGrid
          days={shown}
          byDay={byDay}
          hours={hours}
          present={present}
          scrollInside={scrollInside}
          pointed={pointed}
          onPoint={pointAt}
          onSkip={onSkip}
        />
      ) : (
        <p className="calendar-empty muted">
          {notCalculated
            ? "The schedule has not been calculated since the bot started. Press Recalculate to calculate it."
            : `Nothing is planned on ${shown.length === 1 ? "this day" : "these days"}.`}
        </p>
      )}

      <Notes schedule={schedule} tasks={tasks} />
    </section>
  );
}

type Range = { from: number; to: number };

const noSubscription = () => () => {};
const pointsAtNothing = () => null;

// What an entry is, as far as its element goes: no two in a day are the same.
const keyOf = (segment: Segment): string =>
  `${segment.entry.type}:${segment.entry.id}:${segment.entry.session}:${segment.entry.start}`;

// An entry pointed at, as its table is told of it: none for one without a
// number of its own.
const pointedAt = (entry: ScheduleEntry): Pointed | null =>
  typeof entry.id === "number" ? { from: "calendar", kind: KIND_OF[entry.type], ids: new Set([entry.id]) } : null;

// The room the calendar has on the screen: the window from where the
// calendar starts down, less what goes below it -- the line of what did not
// fit and the legend, and the card's edge -- the day names' row included in
// its height.
const BELOW_PX = 34;
const MIN_ROOM_PX = 320;
const HEAD_PX = 26;
// The hours' column down the calendar's left (the stylesheet has the same).
const HOURS_PX = 36;
// A calendar up to this much taller than its room grows instead, the page
// scrolling for it: a scrollbar of its own would only move it a few pixels.
const GROWTH = 1.25;

// How densely the calendar is set, from the most comfortable on: each step
// a little tighter than the last -- thinner bands, less height an hour, then
// lines closer together and smaller times. The calendar takes the first one
// it fits on the screen at, and the last when it fits at none. The text's
// heights follow from the fonts (the stylesheet sets them from these): a
// 12 px name, border and padding 4 px, and the times below it.
interface Density extends Spacing {
  lineHeight: number;
  timePx: number;
}

const DENSITIES: Density[] = [
  { hourPx: 24, gapPx: 8, lineHeight: 1.2, timePx: 10.5, linePx: 20 },
  { hourPx: 16, gapPx: 7, lineHeight: 1.2, timePx: 10.5, linePx: 20 },
  { hourPx: 10, gapPx: 6, lineHeight: 1.15, timePx: 10, linePx: 19 },
  { hourPx: 6, gapPx: 5, lineHeight: 1.15, timePx: 10, linePx: 19 },
];

const nameLinePx = (density: Density): number => NAME_PX * density.lineHeight;
const entryPx = (density: Density): number =>
  Math.ceil(ENTRY_BOX_PX + nameLinePx(density) + density.timePx * density.lineHeight);

interface GridProps {
  days: string[];
  byDay: Map<string, Segment[]>;
  hours: [number, number];
  present: { day: string; minute: number };
  // Whether it may scroll inside itself when much taller than its room.
  scrollInside: boolean;
  // What the reader points at in a table: picked out, the rest dimmed --
  // while any of it is in the days shown, so pointing at what is not
  // changes nothing rather than dim the whole calendar.
  pointed: Pointed | null;
  // Told of the entry pointed at in it, and of none once the pointer leaves.
  onPoint?: (entry: ScheduleEntry | null) => void;
  onSkip?: OnSkip;
}

// The days side by side over the hours shown. It scrolls on its own, under the
// days' names, when it is taller than the screen has room for.
function CalendarGrid({
  days,
  byDay,
  hours: [fromHour, toHour],
  present,
  scrollInside,
  pointed,
  onPoint,
  onSkip,
}: GridProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const range = useMemo(() => ({ from: fromHour * 60, to: toHour * 60 }), [fromHour, toHour]);
  // By what the days are, not by the array: the page hands a new one each
  // time it draws, which is also each time something is pointed at.
  const daysKey = days.join(",");
  const segments = useMemo(
    () => daysKey.split(",").flatMap((day) => byDay.get(day) ?? []),
    [daysKey, byDay],
  );
  // Only what is drawn: a time block outside the hours shown, such as the
  // night's sleep, is not, and pointing at it is pointing at nothing here.
  const pointing = segments.some((segment) => isPointed(segment.entry, pointed) && clip(segment, range) !== null);
  // An entry pointed at here that is gone from under a still pointer -- a new
  // solve without it -- tells nothing of being left: noticed after each
  // render, so its row is not left marked.
  // Nor does the calendar going away with it, for a day with nothing planned.
  useEffect(() => () => onPoint?.(null), [onPoint]);
  // One put where it was by that solve is pointed at in its place.
  useEffect(() => {
    if (pointed?.from !== "calendar") return;
    const under = scroller.current?.querySelector<HTMLElement>(".entry:hover")?.dataset.key;
    const segment = under === undefined ? undefined : segments.find((candidate) => keyOf(candidate) === under);
    if (!segment) onPoint?.(null);
    else if (!isPointed(segment.entry, pointed)) onPoint?.(segment.entry);
  });
  // A routine's entry holding the focus goes away with it once skipped and
  // the schedule read again, and the focus with it, to nowhere -- a removed
  // element tells nothing of losing it either. Noticed after each render, and
  // kept in the calendar, so the keyboard goes on from where it was.
  const focusInside = useRef(false);
  useEffect(() => {
    if (focusInside.current && document.activeElement === document.body) scroller.current?.focus({ preventScroll: true });
  });

  // How wide a day is decides how many lines a name wraps to, and so how tall
  // the calendar is: measured before it is drawn.
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    setWidth(box.clientWidth);
    const observer = new ResizeObserver(() => setWidth(box.clientWidth));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const dayWidth = (width - HOURS_PX) / days.length;
  // A day too narrow to break a name into words, such as a week on a phone,
  // keeps it to one line, cut short.
  const narrow = dayWidth < MIN_WRAP_DAY_PX;

  // Where the calendar starts on the page, and how tall the window is: what
  // is left between them is its room.
  const [screen, setScreen] = useState(() => ({ height: window.innerHeight, top: 0 }));
  useLayoutEffect(() => {
    const measure = () => {
      const box = scroller.current;
      if (box) setScreen({ height: window.innerHeight, top: box.getBoundingClientRect().top + window.scrollY });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  const room = Math.max(MIN_ROOM_PX, screen.height - screen.top - BELOW_PX);

  // Each task or routine laid out at a density: the room the axis makes for
  // it, and what the entry clamps its name to, so its times stay in sight --
  // at the most comfortable density the calendar fits on the screen at.
  // Every name is measured on a canvas, word by word, at one density or more:
  // worked out again only when what it depends on changes, not each time the
  // calendar is drawn -- which pointing at a row of a table does.
  const laid = useMemo(() => {
    const layOut = (density: Density) => {
      const layouts = new Map<Segment, Layout>();
      for (const segment of segments) {
        if (segment.entry.type !== "time_block") {
          const space = dayWidth / segment.lanes - ENTRY_INSET_PX;
          layouts.set(segment, layOutEntry(segment.entry, space, narrow, density.timePx));
        }
      }
      const axis = buildAxis(
        segments,
        range,
        (segment) => {
          const layout = layouts.get(segment);
          if (!layout || layout.inline) return density.linePx;
          return entryPx(density) + (layout.lines - 1) * nameLinePx(density);
        },
        density,
      );
      return { density, layouts, axis };
    };
    let fitted = layOut(DENSITIES[0]);
    for (const density of DENSITIES.slice(1)) {
      if (fitted.axis.height + HEAD_PX <= room) break;
      fitted = layOut(density);
    }
    return fitted;
  }, [segments, dayWidth, narrow, range, room]);
  const { density, layouts, axis } = laid;
  const nowShown = present.minute >= range.from && present.minute <= range.to;
  const scrolls = scrollInside && axis.height + HEAD_PX > room * GROWTH;

  // Brings the present moment into view whenever other days or hours are
  // shown -- not each minute as the line moves, nor on every new solve. Only
  // a calendar scrolling inside itself has anything to do here.
  const shownKey = `${days.join()} ${fromHour}-${toHour}`;
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const now = box.querySelector(".calendar-now");
    box.scrollTop = now
      ? now.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - box.clientHeight / 4
      : 0;
  }, [shownKey]);

  return (
    <div
      className={`calendar${scrolls ? " scrolls" : ""}${narrow ? " narrow" : ""}${pointing ? " pointing" : ""}`}
      ref={scroller}
      role="group"
      aria-label="Calendar"
      tabIndex={-1}
      onFocus={() => {
        focusInside.current = true;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) focusInside.current = false;
      }}
      style={
        {
          "--days": days.length,
          "--entry-line": density.lineHeight,
          "--time-size": `${density.timePx}px`,
          maxHeight: scrolls ? room : undefined,
        } as CSSProperties
      }
    >
      <div className="calendar-head">
        <span />
        {days.map((day) => (
          <span key={day} className={day === present.day ? "today" : undefined}>
            <span className="day-label">
              {weekdayOf(day)} {shortDate(day)}
            </span>
          </span>
        ))}
      </div>

      <div className="calendar-body" style={{ height: axis.height }}>
        {/* What dims the days while something is pointed at (style.css). */}
        <div className="calendar-dim" aria-hidden="true" />
        <div className="calendar-hours" aria-hidden="true">
          {axis.labels.map((hour) => (
            <span key={hour} style={{ top: axis.y(hour * 60) }}>
              {clock(hour * 60)}
            </span>
          ))}
        </div>
        {days.map((day) => (
          <div key={day} className={day === present.day ? "calendar-day today" : "calendar-day"}>
            {axis.hours.map((hour) => (
              <div key={hour} className="calendar-line" style={{ top: axis.y(hour * 60) }} />
            ))}
            {axis.pieces
              .filter((piece) => piece.collapsed && piece.kind === "empty")
              .map((piece) => (
                <div
                  key={piece.from}
                  className="calendar-gap"
                  style={{ top: piece.y, height: piece.height }}
                  title={`Nothing planned ${clock(piece.from)}–${clock(piece.to)}`}
                />
              ))}
            {/* What is already past today: the schedule only plans from the moment it was solved. */}
            {day === present.day && present.minute > range.from && (
              <div className="calendar-past" style={{ height: axis.y(Math.min(present.minute, range.to)) }} />
            )}
            {(byDay.get(day) ?? []).map((segment) => (
              <Entry
                // By what it is, not where it is in the day: a new solve
                // putting another entry where this one was gets an element
                // of its own, which the pointer entering it tells of.
                key={keyOf(segment)}
                segment={segment}
                range={range}
                y={axis.y}
                layout={layouts.get(segment)}
                pointed={pointing && isPointed(segment.entry, pointed)}
                onPoint={onPoint}
                onSkip={onSkip}
              />
            ))}
            {day === present.day && nowShown && (
              <div className="calendar-now" style={{ top: axis.y(present.minute) }} title="Now" />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// What an entry's name line says around its name: its number, and which of
// its sessions it is.
function labelParts(entry: ScheduleEntry): { id: string; session: string } {
  return {
    id: entry.id !== null && entry.type !== "time_block" ? `#${entry.id} ` : "",
    session: entry.sessions > 1 ? ` ${entry.session}/${entry.sessions}` : "",
  };
}

// An entry's own times, not the segment's: a block from 22:00 to 01:00 says so on both days.
const timesOf = (entry: ScheduleEntry): string => `${clock(minuteOf(entry.start))}–${clock(minuteOf(entry.end))}`;

// How an entry's name is set (the stylesheet has the same): its fonts -- the
// name bold, its number and session not, its times smaller -- the height of a
// line of it, the most lines it wraps to, the width its border and padding
// take from the day's, and the gap before its times when they share its line.
const NAME_PX = 12;
const NAME_FONT = `600 ${NAME_PX}px`;
const LABEL_FONT = `400 ${NAME_PX}px`;
const INLINE_GAP_PX = 6;
// An entry's border and padding, above and below its text.
const ENTRY_BOX_PX = 4;
// What a measured line is short of what the browser sets, at most: rounding.
const SLACK_PX = 2;

// The page sets its numbers -- an entry's number, session and times -- in
// tabular figures, each as wide as a 0, which a canvas cannot be told to
// use: it measures them as zeros instead.
const tabular = (text: string): string => text.replace(/[0-9]/g, "0");
const MAX_NAME_LINES = 3;
const ENTRY_INSET_PX = 14;
// How wide a day has to be for names to wrap in it at all.
const MIN_WRAP_DAY_PX = 90;

let measurer: CanvasRenderingContext2D | null = null;
let family = "";

// How a task or routine is laid out in `width` pixels: on one line with its
// times after its name when the whole of both fit there, else its name over
// as many lines as it wraps to and its times below.
interface Layout {
  inline: boolean;
  lines: number;
}

// The name wraps word by word as the browser does it, a word too long for a
// line broken anywhere. Only an estimate: the entry clamps the name to it, so
// a browser that needs more room cuts the name short rather than pushing its
// times out of sight. A day too narrow to wrap in keeps it to one line.
function layOutEntry(entry: ScheduleEntry, width: number, narrow: boolean, timePx: number): Layout {
  if (!measurer) {
    measurer = document.createElement("canvas").getContext("2d");
    if (!measurer) return { inline: false, lines: 1 };
    family = getComputedStyle(document.body).fontFamily;
  }
  if (width <= 0) return { inline: false, lines: 1 };
  const { id, session } = labelParts(entry);
  const words = (text: string, font: string) =>
    text
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => ({ word, font: `${font} ${family}` }));
  const all = [
    ...words(tabular(id), LABEL_FONT),
    ...words(entry.name || KINDS[entry.type], NAME_FONT),
    ...words(tabular(session), LABEL_FONT),
  ];
  width -= SLACK_PX;

  let lines = 1;
  let line = 0;
  for (const { word, font } of all) {
    measurer.font = font;
    const space = measurer.measureText(" ").width;
    const w = measurer.measureText(word).width;
    if (line > 0 && line + space + w <= width) {
      line += space + w;
      continue;
    }
    if (line > 0) lines++;
    lines += Math.ceil(w / width) - 1;
    line = w - (Math.ceil(w / width) - 1) * width;
  }

  measurer.font = `400 ${timePx}px ${family}`;
  const inline = lines === 1 && line + INLINE_GAP_PX + measurer.measureText(tabular(timesOf(entry))).width <= width;
  return { inline, lines: narrow ? 1 : Math.min(Math.max(lines, 1), MAX_NAME_LINES) };
}

interface EntryProps {
  segment: Segment;
  range: Range;
  y: (minute: number) => number;
  // How the calendar made room for it; none for a time block.
  layout?: Layout;
  // Whether it is one of what the reader points at, here or in a table.
  pointed?: boolean;
  onPoint?: (entry: ScheduleEntry | null) => void;
  // A routine's entry is a button that asks for it to be skipped.
  onSkip?: OnSkip;
}

// Drawn again only when its props change: pointing at something redraws
// the entries it picks out or lets go of, not all of them.
const Entry = memo(function Entry({ segment, range, y, layout, pointed = false, onPoint, onSkip }: EntryProps) {
  // A block can reach past the hours shown; only what is inside them is drawn.
  const shown = clip(segment, range);
  if (!shown) return null;

  const { entry } = segment;
  const continued = segment.continued || shown.cutAbove;
  const continues = segment.continues || shown.cutBelow;
  const name = entry.name || KINDS[entry.type];
  const { id, session } = labelParts(entry);
  const times = timesOf(entry);
  const classes = [
    "entry",
    `entry-${entry.type}`,
    continued && "continued",
    continues && "continues",
    layout?.inline && "inline",
    pointed && "pointed",
  ].filter(Boolean);
  // Offered the day the routine starts on, the same on both days of one
  // running past midnight.
  const routineId = entry.type !== "task" && entry.type !== "time_block" ? entry.id : null;
  const skip =
    onSkip && typeof routineId === "number" ? () => onSkip({ id: routineId, name: entry.name }, dayOf(entry.start)) : null;

  return (
    <div
      className={classes.join(" ")}
      style={{
        top: y(shown.from),
        height: y(shown.to) - y(shown.from),
        left: `${(segment.lane / segment.lanes) * 100}%`,
        width: `${100 / segment.lanes}%`,
        "--name-lines": layout?.lines ?? 1,
      } as CSSProperties}
      title={`${KINDS[entry.type]}: ${id}${name}${session}\n${times}${skip ? "\nClick to skip" : ""}`}
      data-key={keyOf(segment)}
      {...(skip && {
        role: "button",
        tabIndex: 0,
        "aria-haspopup": "dialog" as const,
        onClick: skip,
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          skip();
        },
      })}
      onMouseEnter={onPoint && (() => onPoint(entry))}
      onMouseLeave={onPoint && (() => onPoint(null))}
    >
      <span className="entry-name">
        {id && <span className="entry-id">{id}</span>}
        {name}
        {session && <span className="entry-session">{session}</span>}
      </span>
      <span className="entry-time">{times}</span>
    </div>
  );
});

// What the Discord message says above the schedule, in two parts, which the
// page's header shows (App.tsx): when it was calculated and how long that
// took, and how the solver ended --
export function solveFacts(schedule: SolvedSchedule): string {
  if (schedule.status === NOT_CALCULATED) return "Not calculated since the bot started";
  const facts: string[] = [];
  if (schedule.computed_at) {
    const took = schedule.solve_time > 0 ? ` in ${schedule.solve_time.toFixed(2)} s` : "";
    facts.push(`Calculated ${shortDate(dayOf(schedule.computed_at))} ${schedule.computed_at.slice(11, 16)}${took}`);
  }
  if (schedule.status) facts.push(schedule.status);
  // Said where when it was calculated is: what is shown is from before.
  if (schedule.outdated) facts.push("your data changed since");
  return facts.join(" · ");
}

// -- and how far ahead it plans at the least and how often the bot
// calculates it again on its own.
export function planFacts(schedule: SolvedSchedule): string {
  const facts: string[] = [];
  if (schedule.planning_days > 0) facts.push(`horizon ${schedule.planning_days} ${schedule.planning_days === 1 ? "day" : "days"}`);
  // What the Discord message says above the schedule: when it is calculated
  // again on its own, as the user set it.
  const every = schedule.update_seconds
    ? `${schedule.update_exact ? "" : "about "}every ${formatSeconds(schedule.update_seconds)}`
    : null;
  if (every && schedule.after_changes) facts.push(`recalculated after each change and ${every}`);
  else if (every) facts.push(`updates ${every}`);
  else if (schedule.after_changes) facts.push("recalculated after each change");
  else facts.push("recalculated when you press Recalculate");
  return facts.join(" · ");
}


function Legend() {
  return (
    <ul className="calendar-legend" aria-label="Legend">
      {(Object.keys(KINDS) as EntryType[]).map((type) => (
        <li key={type} title={KINDS[type]}>
          <span className={`swatch entry-${type}`} />
          {LEGEND[type]}
        </li>
      ))}
    </ul>
  );
}

// The line under the calendar: what did not fit, the tasks and the routines
// both, and the legend at its end -- out of the toolbar, which keeps to the
// controls, and on a line the calendar leaves room for anyway (BELOW_PX).
function Notes({ schedule, tasks }: { schedule: SolvedSchedule; tasks: Task[] }) {
  if (schedule.status === "NO_DATA") {
    return (
      <div className="calendar-notes">
        <p className="muted">
          {/* Out of date, it was empty when it was worked out: what was added since is not in it yet. */}
          {schedule.outdated
            ? "Nothing was planned when your schedule was last calculated."
            : "Nothing to schedule yet: add a task or a routine below."}
        </p>
      </div>
    );
  }

  const skippedTasks = schedule.skipped_task_ids.map((id) => {
    const name = tasks.find((task) => task.id === id)?.name;
    return name ? `#${id} ${name}` : `#${id}`;
  });

  return (
    <div className="calendar-notes">
      {(skippedTasks.length > 0 || schedule.skipped_routines.length > 0) && (
        <p className="warning">
          <Alert />
          {skippedTasks.length > 0 && <span>Did not fit: {skippedTasks.join(", ")}.</span>}
          {schedule.skipped_routines.length > 0 && <span>Routines missed: {schedule.skipped_routines.join("; ")}.</span>}
        </p>
      )}
      <Legend />
    </div>
  );
}
