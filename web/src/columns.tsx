import type { ReactNode } from "react";

import { ApiError } from "./api";
import { WEEKDAYS, describeRepeat, displayDateTime, isPast, isSoon, localToday, timeOf, wallClock } from "./dates";
import type { Defaults, Item, Limits, Task, TimeBlock } from "./types";

// While a row is being edited it is a draft: the text of each input, by key.
export type Draft = Record<string, string | number[]>;
export type Row = Record<string, unknown>;

export interface Context {
  items: Item[];
  limits: Limits;
  defaults: Defaults;
  // What a table groups its items into, such as the tasks' folders; none if it does not.
  groups: Item[];
  // False while the groups are hidden from view: the page as if there were
  // none, though every item stays in its own. Only what a column shows may
  // ask it -- `view`, `edit`, `now` -- never `init` or `read`: a draft that
  // read differently with the groups out of sight would make showing or
  // hiding them a change to save. (`unseenGroup` is what keeps a hidden group
  // out of what is saved.)
  groupsShown?: boolean;
}

// What a cell shows: its text, or that and more -- a badge, say -- with a class
// and a tooltip of its own.
export type Shown = string | number | { text: ReactNode; className?: string; title?: string };

// Each column says how an item shows in it (`view`), what it keeps of the item
// while it is edited (`init`), what edits that (`edit`, focused when a row has
// just opened and the column is its first), and how the edited value goes into
// the row sent to the API (`read`). A column may read keys another column
// keeps, the way a block's bounds follow its repeat.
export interface Column<T> {
  label: string;
  title?: string;
  // A column no item has anything in narrows to this label and a narrow input.
  emptyLabel?: string;
  isEmpty?: (item: T) => boolean;
  numeric?: boolean;
  className?: string;
  view: (item: T, context: Context) => Shown;
  // What a row being edited says the item now holds in this column, when a
  // save found it changed there meanwhile too: `view`, unless that leaves
  // out part of what the column edits.
  now?: (item: T, context: Context) => Shown;
  init: (item: T | null, context: Context) => Draft;
  edit: (draft: Draft, set: (patch: Draft) => void, context: Context, autoFocus: boolean) => ReactNode;
  read: (draft: Draft, row: Row) => void;
}

export const text = (draft: Draft, key: string): string => (draft[key] as string | undefined) ?? "";

export const shownText = (value: Shown): ReactNode => (typeof value === "object" ? value.text : value);

function readNumber(value: string, label: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n)) throw new ApiError(`“${label}” must be a whole number.`);
  return n;
}

function nameOf(items: Item[], id: number): string {
  return items.find((item) => item.id === id)?.name ?? "(no such item)";
}

export function nameColumn<T extends Item>(placeholder: string, required = true): Column<T> {
  return {
    label: "Name",
    className: "name",
    view: (item) => item.name || (required ? "" : "—"),
    init: (item) => ({ name: item?.name ?? "" }),
    edit: (draft, set, context, autoFocus) => (
      <input
        autoFocus={autoFocus}
        type="text"
        className="in-name"
        maxLength={context.limits.name_length || 100}
        placeholder={placeholder}
        value={text(draft, "name")}
        onChange={(e) => set({ name: e.target.value })}
      />
    ),
    read: (draft, row) => {
      row.name = text(draft, "name").trim();
    },
  };
}

// Items listed under a heading per group they are in, such as tasks by folder.
// `field` is where an item says which one -- an id, or null for none -- and
// the key its draft and the row sent to the API keep that under; the listing
// hands the groups out under `listKey`. One description, which the table's
// headings and the group picker both read. `path` is where under an item an
// item is moved to another group and nothing else of it is changed, as a
// drag does: saving the whole row would put back, from a listing read
// earlier, whatever had been changed since -- time spent from Discord, say.
// `summary` is what a heading says of the items under it besides how many,
// folded or not -- so what a group holds can be read without opening it.
// `endpoint` is where the groups themselves are, when the user orders them:
// a group is put among the others at `${endpoint}/${id}/place`, which keeps
// the order with the user's data, for every page they open.
export interface Grouping<T> {
  field: keyof T & string;
  listKey: string;
  path: string;
  noun: string;
  none: string;
  summary?: (items: T[]) => ReactNode;
  endpoint?: string;
}

// Where a group goes among the others: just before one (last for null), or
// just after one -- beside the group it was dropped on, whichever side,
// since that is the one the user aimed at, wherever the others are by the
// time the server has it.
export type Placement = { before: number | null } | { after: number };

// The groups with one put where `at` says -- as the server puts it, so the
// page can show it there before the server answers. Unchanged beside a group
// that is not there.
export function placed<G extends Item>(groups: G[], id: number, at: Placement): G[] {
  const moving = groups.find((group) => group.id === id);
  const rest = groups.filter((group) => group.id !== id);
  const beside = "after" in at ? at.after : at.before;
  const found = rest.findIndex((group) => group.id === beside);
  const index = beside === null ? rest.length : found < 0 ? -1 : found + ("after" in at ? 1 : 0);
  return moving && index >= 0 ? [...rest.slice(0, index), moving, ...rest.slice(index)] : groups;
}

// Where a group is now, said by both its neighbours: either may be gone by
// the time it is put back there.
export interface Beside {
  prev: number | null;
  next: number | null;
}

export function besideOf(groups: Item[], id: number): Beside {
  const index = groups.findIndex((group) => group.id === id);
  if (index < 0) return { prev: null, next: null };
  return { prev: groups[index - 1]?.id ?? null, next: groups[index + 1]?.id ?? null };
}

// Where a group put back where it `was` goes, among the groups as they are
// now: before the one that followed it, or, gone since, after the one before
// it; first or last if it was. Undefined when both it was between are gone,
// and nothing says where that was.
export function backTo(groups: Item[], id: number, was: Beside): Placement | undefined {
  const there = (other: number) => other !== id && groups.some((group) => group.id === other);
  if (was.next === null) return { before: null };
  if (there(was.next)) return { before: was.next };
  if (was.prev === null) return { before: groups.find((group) => group.id !== id)?.id ?? null };
  if (there(was.prev)) return { after: was.prev };
  return undefined;
}

// Where a group went, as its notice says it: by the group it is beside.
export function movedTo(groups: Item[], at: Placement): string {
  const beside = "after" in at ? at.after : at.before;
  if (beside === null) return " to the end";
  const name = groups.find((group) => group.id === beside)?.name;
  return name === undefined ? "" : `${"after" in at ? " below" : " above"} “${name}”`;
}

// Where `at` leaves the groups' order as it is: nothing to send.
function stays(groups: Item[], id: number, at: Placement): boolean {
  const order = placed(groups, id, at);
  return order === groups || order.every((group, index) => group.id === groups[index].id);
}

// Where a group dropped on a section goes: before that section's group, or,
// dropped on its lower half, after it; none's section is last. Undefined
// where it would stay where it is, so nothing is sent.
export function dropAt(groups: Item[], id: number, onto: number | null, after: boolean): Placement | undefined {
  const at: Placement = onto === null ? { before: null } : after ? { after: onto } : { before: onto };
  return stays(groups, id, at) ? undefined : at;
}

// Where a group moved one place up (-1) or down (1) goes, by its arrows:
// before the one above it, or after the one below it. Undefined at either
// end, where it stays.
export function stepAt(groups: Item[], id: number, step: -1 | 1): Placement | undefined {
  const index = groups.findIndex((group) => group.id === id);
  if (index < 0) return undefined;
  if (step < 0) return index > 0 ? { before: groups[index - 1].id } : undefined;
  return index < groups.length - 1 ? { after: groups[index + 1].id } : undefined;
}

export function groupOf<T>(grouping: Grouping<T>, item: T): number | null {
  return (item[grouping.field] as number | null | undefined) ?? null;
}

// The group an item is listed under: its own while the listing holds it,
// else none -- one deleted meanwhile is no place to show it in.
export function listedGroup<T>(grouping: Grouping<T>, item: T, groups: Item[]): number | null {
  const group = groupOf(grouping, item);
  return group !== null && groups.some((other) => other.id === group) ? group : null;
}

// The sections a grouped listing is shown in, in order: each group, then
// none, while anything is in it.
export function sectionIds<T>(grouping: Grouping<T>, items: T[], groups: Item[]): (number | null)[] {
  const loose = items.some((item) => listedGroup(grouping, item, groups) === null);
  return [...groups.map((group) => group.id), ...(loose ? [null] : [])];
}

// The groups folded away, by id, null for the items in none.
export type Folded = ReadonlySet<number | null>;

// A draft's group as far as the listing knows it: one it does not hold --
// deleted meanwhile -- is no group, which is how the row shows it, and what
// saving it would be refused for otherwise.
export function settleGroup<T>(grouping: Grouping<T>, draft: Draft, groups: Item[]): Draft {
  const kept = draft[grouping.field];
  if (kept === "" || (typeof kept === "string" && groups.some((group) => String(group.id) === kept))) return draft;
  return { ...draft, [grouping.field]: "" };
}

// What a row saves of its group while the groups are hidden: the one the item
// is in, none for a new one, whatever the draft holds -- a group picked before
// they were hidden included. A row cannot change what it does not show.
export function unseenGroup<T>(grouping: Grouping<T>, draft: Draft, base: T | null, groups: Item[]): Draft {
  const group = base ? groupOf(grouping, base) : null;
  return settleGroup(grouping, { ...draft, [grouping.field]: group === null ? "" : String(group) }, groups);
}

// A column with the group an item is in picked beside it while the row is
// edited -- the name's, which has the room. Shown, the group is the heading
// the row sits under, so the cell says nothing more of it; what a clash says
// the item now holds there names both, while the groups are shown.
export function withGroupPicker<T extends Item>(column: Column<T>, grouping: Grouping<T>): Column<T> {
  const { field } = grouping;
  return {
    ...column,
    now: (item, context) => {
      if (context.groupsShown === false) return (column.now ?? column.view)(item, context);
      const group = listedGroup(grouping, item, context.groups);
      const name = context.groups.find((other) => other.id === group)?.name ?? grouping.none;
      return {
        text: (
          <>
            {shownText((column.now ?? column.view)(item, context))} · {name}
          </>
        ),
      };
    },
    init: (item, context) => {
      const group = item ? groupOf(grouping, item) : null;
      return settleGroup(
        grouping,
        { ...column.init(item, context), [field]: group === null ? "" : String(group) },
        context.groups,
      );
    },
    edit: (draft, set, context, autoFocus) =>
      context.groups.length && context.groupsShown !== false ? (
        <span className="with-group">
          {column.edit(draft, set, context, autoFocus)}
          <select
            className="in-group"
            title={grouping.noun}
            aria-label={grouping.noun}
            value={text(draft, field)}
            onChange={(e) => set({ [field]: e.target.value })}
          >
            <option value="">{grouping.none}</option>
            {context.groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </select>
        </span>
      ) : (
        column.edit(draft, set, context, autoFocus)
      ),
    read: (draft, row) => {
      column.read(draft, row);
      const group = text(draft, field);
      row[field] = group ? Number(group) : null;
    },
  };
}

interface NumberOptions {
  min?: number;
  max?: number;
  blank?: string;
  title?: string;
}

export function numberColumn<T>(key: keyof T & string, label: string, options: NumberOptions = {}): Column<T> {
  const { min, max, blank, title } = options;
  return {
    label,
    title,
    numeric: true,
    view: (item) => (item[key] as number | null) ?? blank ?? "—",
    init: (item, context) => {
      const value = item ? (item[key] as number | null) : context.defaults[key];
      return { [key]: value === null || value === undefined ? "" : String(value) };
    },
    edit: (draft, set, _context, autoFocus) => (
      <input
        autoFocus={autoFocus}
        type="number"
        min={min}
        max={max}
        step={1}
        inputMode="numeric"
        placeholder={blank}
        value={text(draft, key)}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    ),
    read: (draft, row) => {
      row[key] = readNumber(text(draft, key), label);
    },
  };
}

// How strongly a priority's badge is coloured: the higher, the darker, in the
// accent's one hue. Nought places it anywhere, and is not a badge at all.
function priorityLevel(priority: number): number {
  if (priority >= 9) return 4;
  if (priority >= 7) return 3;
  if (priority >= 4) return 2;
  return 1;
}

export function priorityColumn<T extends { priority: number }>(title: string): Column<T> {
  const column = numberColumn<T>("priority", "P.", { min: 0, max: 10, title });
  return {
    ...column,
    view: (item) =>
      item.priority > 0
        ? { text: <span className={`badge prio prio-${priorityLevel(item.priority)}`}>{item.priority}</span> }
        : { text: "0", className: "muted" },
  };
}

export function textColumn<T>(
  key: keyof T & string,
  label: string,
  lengthLimit: keyof Limits,
  emptyLabel?: string,
): Column<T> {
  return {
    label,
    emptyLabel,
    isEmpty: (item) => !item[key],
    className: key,
    view: (item) => ({ text: item[key] as string, title: item[key] as string }),
    init: (item) => ({ [key]: item ? (item[key] as string) : "" }),
    edit: (draft, set, context, autoFocus) => (
      <input
        autoFocus={autoFocus}
        type="text"
        className={`in-${key}`}
        maxLength={context.limits[lengthLimit] || 1000}
        value={text(draft, key)}
        onChange={(e) => set({ [key]: e.target.value })}
      />
    ),
    read: (draft, row) => {
      row[key] = text(draft, key).trim();
    },
  };
}

export function idsColumn<T extends { depends_on: number[] }>(label: string, title: string): Column<T> {
  return {
    label,
    title,
    view: (item, context) => ({
      text: item.depends_on.length
        ? item.depends_on.map((id) => (
            <span key={id} className="badge ref">
              #{id}
            </span>
          ))
        : "—",
      title: item.depends_on.map((id) => `#${id} ${nameOf(context.items, id)}`).join("\n"),
    }),
    init: (item) => ({ depends_on: (item?.depends_on ?? []).join(", ") }),
    edit: (draft, set, _context, autoFocus) => (
      <input
        autoFocus={autoFocus}
        type="text"
        className="in-ids"
        placeholder="1, 3"
        value={text(draft, "depends_on")}
        onChange={(e) => set({ depends_on: e.target.value })}
      />
    ),
    read: (draft, row) => {
      const ids = text(draft, "depends_on").trim().split(/[\s,;#]+/).filter(Boolean).map(Number);
      if (ids.some((n) => !Number.isInteger(n))) throw new ApiError(`“${label}” takes IDs separated by commas.`);
      row.depends_on = ids;
    },
  };
}

export function deadlineColumn(): Column<Task> {
  return {
    label: "Deadline",
    view: (item) =>
      isPast(item.deadline)
        ? {
            text: <span className="badge overdue">{displayDateTime(item.deadline)}</span>,
            title: "The deadline has passed",
          }
        : isSoon(item.deadline)
          ? { text: <span className="badge soon">{displayDateTime(item.deadline)}</span>, title: "Due within two days" }
          : displayDateTime(item.deadline),
    init: (item) => ({ deadline: wallClock(item?.deadline) }),
    edit: (draft, set, _context, autoFocus) => (
      <input
        autoFocus={autoFocus}
        type="datetime-local"
        className="in-datetime"
        value={text(draft, "deadline")}
        onChange={(e) => set({ deadline: e.target.value })}
      />
    ),
    read: (draft, row) => {
      row.deadline = text(draft, "deadline") || null;
    },
  };
}

export function repeatColumn<T extends { repeat: string; weekdays?: number[] | null }>(
  options: [string, string][],
): Column<T> {
  return {
    label: "Repeat",
    view: (item) => describeRepeat(item.repeat, item.weekdays),
    init: (item) => ({ repeat: item?.repeat ?? options[0][0], weekdays: item?.weekdays ?? [] }),
    edit: (draft, set, _context, autoFocus) => {
      const repeat = text(draft, "repeat");
      const days = (draft.weekdays as number[] | undefined) ?? [];
      const toggle = (day: number, on: boolean) =>
        set({ weekdays: on ? [...days, day].sort((a, b) => a - b) : days.filter((d) => d !== day) });
      return (
        <span className="repeat">
          <select autoFocus={autoFocus} value={repeat} onChange={(e) => set({ repeat: e.target.value })}>
            {options.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="weekdays" hidden={repeat !== "weekly"}>
            {WEEKDAYS.map((day, index) => (
              <label key={day}>
                <input
                  type="checkbox"
                  value={index}
                  checked={days.includes(index)}
                  onChange={(e) => toggle(index, e.target.checked)}
                />
                {day.slice(0, 2)}
              </label>
            ))}
          </span>
        </span>
      );
    },
    read: (draft, row) => {
      row.repeat = text(draft, "repeat");
      row.weekdays = row.repeat === "weekly" ? ((draft.weekdays as number[] | undefined) ?? []) : null;
    },
  };
}

// One end of a time block: a date and time when it happens once, a time of day
// when it repeats. A repeating block's date is only a template, so both ends of
// it are sent on the same one -- the block's own start date, or today for a new
// block -- and the server moves an end before the start onto the next day. An
// end retimed while the block repeats goes back onto the start's date for the
// same reason, so that making the block one-off then does not keep the next
// day an earlier end time had put it on.
export function boundColumn(key: "start" | "end", label: string): Column<TimeBlock> {
  const dateKey = `${key}Date`;
  const timeKey = `${key}Time`;
  return {
    label,
    view: (item) => (item.repeat === "once" ? displayDateTime(item[key]) : timeOf(item[key])),
    init: (item) => ({
      [dateKey]: item ? item[key].slice(0, 10) : localToday(),
      [timeKey]: timeOf(item?.[key]),
      anchor: item ? item.start.slice(0, 10) : localToday(),
    }),
    edit: (draft, set, _context, autoFocus) => {
      const date = text(draft, dateKey);
      const time = text(draft, timeKey);
      if (text(draft, "repeat") === "once") {
        return (
          <input
            key="once"
            autoFocus={autoFocus}
            type="datetime-local"
            className="in-datetime"
            value={time ? `${date}T${time}` : ""}
            onChange={(e) => {
              const value = e.target.value;
              set(value ? { [dateKey]: value.slice(0, 10), [timeKey]: value.slice(11, 16) } : { [timeKey]: "" });
            }}
          />
        );
      }
      return (
        <input
          key="repeating"
          autoFocus={autoFocus}
          type="time"
          className="in-datetime"
          value={time}
          onChange={(e) => set({ [timeKey]: e.target.value, [dateKey]: text(draft, "startDate") })}
        />
      );
    },
    read: (draft, row) => {
      const time = text(draft, timeKey);
      const date = text(draft, "repeat") === "once" ? text(draft, dateKey) : text(draft, "anchor");
      row[key] = time ? `${date}T${time}` : null;
    },
  };
}
