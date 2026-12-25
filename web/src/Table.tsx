import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type DragEvent,
  type ReactNode,
  type Ref,
  type SetStateAction,
} from "react";

import { api } from "./api";
import {
  dropAt,
  groupOf,
  listedGroup,
  backTo,
  besideOf,
  movedTo,
  placed,
  settleGroup,
  stepAt,
  shownText,
  unseenGroup,
  type Column,
  type Folded,
  type Context,
  type Draft,
  type Beside,
  type Grouping,
  type Placement,
  type Row,
  type Shown,
} from "./columns";
import { changesOf, clashOf, clashedColumns, draftOf, readRow, rebase, rebaseQuietly, same } from "./edits";
import { matchesAll, searchWords } from "./search";
import { ArrowDown, ArrowUp, Check, ChevronRight, Close, Grip, Pencil, Plus, Undo } from "./icons";
import type { Pointed, Pointer, PointedKind } from "./pointing";
import type { Defaults, Item, Limits, Listing } from "./types";

// Asks the table to read its items again, after something outside it changed
// them: a new `version` each time, and whether the new row starts afresh too,
// as it should when an item came or went -- the limit may have come up in its
// place -- and should not when, say, a folder was only renamed.
export interface Reload {
  version: number;
  renew: boolean;
}

const NEVER_RELOADED: Reload = { version: 0, renew: false };

// What a dragged row carries: a type of its own, so that dropped into a text
// field it inserts nothing. Nothing dragged in from elsewhere is taken for a
// row either way: a drop is taken only while a row of the table's own is
// being dragged (`dragged`).
const DRAG_TYPE = "application/x-olive-item";
// And a group's heading, dragged to put the group elsewhere among the others.
const GROUP_DRAG_TYPE = "application/x-olive-group";

export interface TableConfig<T extends Item> {
  id: string;
  endpoint: string;
  listKey: string;
  noun: string;
  plural: string;
  empty: string;
  // Said under the table, such as what a shortened heading stands for.
  note?: string;
  columns: Column<T>[];
  grouping?: Grouping<T>;
  // What a search looks in besides the item's number and its group's name;
  // its name when not given.
  search?: (item: T) => (string | null | undefined)[];
}

// A row being edited: what is typed into it (`draft`), over the item it was
// typed over (`base`), and the columns a save found changed meanwhile there
// too (`clashes`), marked until the row is saved or left.
interface Editing<T> {
  id: number;
  base: T;
  draft: Draft;
  clashes?: number[];
}

// Where an item is listed: a group's id, null for none, and what it is called.
interface Place {
  group: number | null;
  name: string;
}

interface Props<T extends Item> {
  config: TableConfig<T>;
  // Says what was done, with a way to undo it where there is one. What an
  // Undo did is said `beside` an Undo already offered, rather than over it.
  notify: (text: string, undo?: () => void, beside?: boolean) => void;
  fail: (error: unknown) => void;
  actions?: (item: T) => ReactNode;
  // What a group's heading offers besides adding to it, such as renaming it.
  groupActions?: (group: Item, items: T[]) => ReactNode;
  onLoaded?: (data: Listing) => void;
  // Where the groups folded away are kept, when the page keeps them -- the
  // tasks' folders are remembered across visits; else the table keeps them
  // itself, for as long as it is open.
  folding?: [Folded, Dispatch<SetStateAction<Folded>>];
  // Told after the table has changed its items, which changes the schedule.
  onChange?: () => void;
  reload?: Reload;
  // What is being searched for: only the items found are listed (see search.ts).
  query?: string;
  // Where the table tells of the items the reader points at in it -- a row,
  // or a group's heading and so what is listed in it, by the mouse or the
  // focus -- for the calendar to pick them out; and hears of the ones pointed
  // at in the calendar, which are of its `kind`, to pick out in turn.
  pointing?: { pointer: Pointer; kind: PointedKind };
  // False to show the items as if they had no groups: no headings, no
  // dragging, no picker. Only the view: every item keeps its group, and an
  // edit leaves it there.
  groupsShown?: boolean;
}

// An icon button in a row's actions: what it does is its title and label.
const noSubscription = () => () => {};

// What a row or a heading does on being pointed at.
interface Pointing {
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

// What is pointed at in the calendar, when it is of a table's kind.
function calendarPoints(pointed: Pointed | null, kind: PointedKind | undefined): Pointed | null {
  return pointed?.from === "calendar" && pointed.kind === kind ? pointed : null;
}

export function Button(props: { icon: ReactNode; title: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      title={props.title}
      aria-label={props.title}
      className={props.className ? `ghost ${props.className}` : "ghost"}
      onClick={props.onClick}
    >
      {props.icon}
    </button>
  );
}

// What a cell a save clashed in says when pointed at: the conflict, and what
// either button does about it.
const CLASH_TITLE =
  "Conflict: this was changed from Discord, by the agent or in another tab while you were editing it. " +
  "The field holds your value, and below it is the one saved now. " +
  "Save to replace it with yours; cancel drops all your edits in this row.";

// A value cleared elsewhere says so, rather than nothing at all; a nought is a value.
const orEmpty = (text: ReactNode): ReactNode => (text === "" || text === null || text === undefined ? "(empty)" : text);

function shown(value: Shown): { text: ReactNode; className?: string; title?: string } {
  return typeof value === "object" ? value : { text: value };
}

function classes(...names: (string | false | undefined)[]): string | undefined {
  return names.filter(Boolean).join(" ") || undefined;
}

// A row being typed into: an item being edited, or (id null) the new row.
// A component of its own, not markup the table builds inline, so that what
// saves it reaches it as a prop -- the table's writes keep a ref, which
// nothing may touch while rendering.
function EditorRow<T extends Item>({
  id,
  draft,
  columns,
  context,
  narrow,
  noun,
  saving,
  focusFirst,
  base,
  clashes = [],
  ref,
  pointing,
  pointed = false,
  set,
  onSave,
  onCancel,
}: {
  id: number | null;
  draft: Draft;
  columns: Column<T>[];
  context: Context;
  narrow: boolean[];
  noun: string;
  saving: boolean;
  focusFirst: boolean;
  // The item being edited, as far as the table knows it now.
  base?: T;
  // The columns changed meanwhile where the user changed them too.
  clashes?: number[];
  ref?: Ref<HTMLTableRowElement>;
  // What it tells of being pointed at, as a row shown is, and whether its
  // item is pointed at in the calendar.
  pointing?: Pointing;
  pointed?: boolean;
  set: (patch: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const isNew = id === null;
  // What a clashed cell says is saved now: the item as last listed, which may
  // have changed again since the row moved onto it.
  const saved = (context.items as T[]).find((item) => item.id === id) ?? base;
  return (
    <tr
      ref={ref}
      {...pointing}
      className={classes(isNew ? "new" : "editing", saving && "saving", pointed && "pointed")}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.target as HTMLElement).tagName === "INPUT") {
          event.preventDefault();
          onSave();
        } else if (event.key === "Escape" && !isNew) {
          onCancel();
        }
      }}
    >
      <td className="num id">{isNew ? "+" : id}</td>
      {columns.map((column, index) => (
        <td
          key={index}
          className={classes(narrow[index] && "narrow", clashes.includes(index) && "clash")}
          title={clashes.includes(index) ? CLASH_TITLE : undefined}
        >
          {column.edit(draft, set, context, focusFirst && index === 0)}
          {saved && clashes.includes(index) && (
            <span className="clash-now">
              <span className="sr-only">Conflict. </span>
              Changed elsewhere: {orEmpty(shownText((column.now ?? column.view)(saved, context)))}
            </span>
          )}
        </td>
      ))}
      <td className="actions">
        {isNew ? (
          <button
            type="button"
            title={`Add ${noun.toLowerCase()}`}
            aria-label={`Add ${noun.toLowerCase()}`}
            className="primary"
            onClick={onSave}
          >
            <Plus />
            Add
          </button>
        ) : (
          <>
            <button type="button" title="Save" aria-label="Save" className="primary" onClick={onSave}>
              <Check />
            </button>
            <Button icon={<Undo />} title="Cancel" onClick={onCancel} />
          </>
        )}
      </td>
    </tr>
  );
}

export function Table<T extends Item>({
  config,
  notify,
  fail,
  actions,
  groupActions,
  onLoaded,
  onChange,
  reload = NEVER_RELOADED,
  folding,
  query = "",
  pointing: pointedThrough,
  groupsShown = true,
}: Props<T>) {
  const { columns, endpoint, listKey, noun, grouping } = config;
  const [items, setItems] = useState<T[]>([]);
  const [groups, setGroups] = useState<Item[]>([]);
  const ownFolding = useState<Folded>(new Set());
  const [folded, setFolded] = folding ?? ownFolding;
  const [limits, setLimits] = useState<Limits>({});
  const [defaults, setDefaults] = useState<Defaults>({});
  const [loaded, setLoaded] = useState(false);
  // The row being edited: what is typed into it, over the item it was typed
  // over (`base`), and where saving it clashed with a change made meanwhile.
  const [editing, setEditing] = useState<Editing<T> | null>(null);
  // Kept apart from the rest so that what is being typed into it survives
  // another row being edited or a reload -- but not a change in how many
  // items there are, which may bring the limit up in its place.
  const [newDraft, setNewDraft] = useState<Draft | null>(null);
  // How many items this page has added: each one brings up a fresh new row,
  // focused for the next.
  const [added, setAdded] = useState(0);
  const newRow = useRef<HTMLTableRowElement>(null);
  // The row being dragged into another group, and the group it is over
  // (null for none); the ref is which one, the moment a drag starts.
  const [dragged, setDragged] = useState<T | null>(null);
  const [over, setOver] = useState<{ group: number | null } | null>(null);
  const dragging = useRef<number | null>(null);
  // A group being dragged elsewhere among the others, and the section it is
  // over: on its upper half it goes before that section's group, on its lower
  // half after it. The ref is which one, the moment the drag starts.
  const [draggedGroup, setDraggedGroup] = useState<Item | null>(null);
  const [overGroup, setOverGroup] = useState<{ id: number | null; after: boolean } | null>(null);
  const draggingGroup = useRef<number | null>(null);
  // What a write is about: an item's row by its id, the new row, or a group
  // (`group-<id>`), whose heading it marks.
  const [saving, setSaving] = useState<number | string | null>(null);
  // The items written under the search that is on (`search`), listed whether
  // it finds them or not until the search changes.
  const [kept, setKept] = useState<{ search: string; ids: number[] }>({ search: "", ids: [] });
  // One write at a time, whatever starts it. Asked of a ref, not of
  // `saving`: a second click before the first has rendered, or an Undo
  // offered in an earlier render, would read `saving` from before.
  const writing = useRef(false);
  // What is pointed at in the calendar, of this table's kind; none for what is
  // pointed at in a table, this one included, so the pointer crossing its own
  // rows does not draw it again.
  const pointer = pointedThrough?.pointer;
  const pointedKind = pointedThrough?.kind;
  const fromCalendar = useSyncExternalStore(pointer?.subscribe ?? noSubscription, () =>
    calendarPoints(pointer?.get() ?? null, pointedKind),
  );
  // What the focus points at in this table, if it is in one of its rows or
  // headings.
  const focused = useRef<number[] | null>(null);
  const table = useRef<HTMLTableElement>(null);
  // A row going away with the focus in it -- the row being edited closing,
  // a folder deleted from its heading -- says nothing: the focus is simply
  // on the page's body after the render that took it. Noticed here, after
  // every render, so the calendar is not left picking out what it pointed at.
  // Nor is the focus followed while pointing is turned off.
  useEffect(() => {
    if (!pointer) focused.current = null;
    if (focused.current === null || table.current?.contains(document.activeElement)) return;
    focused.current = null;
    const now = pointer?.get();
    if (now?.from === "table" && now.kind === pointedKind) pointer?.set(null);
  });
  // Settles when the write under way, if any, is done.
  const written = useRef<Promise<void>>(Promise.resolve());
  // Every read of the listing is numbered and only the latest is shown: two
  // in flight -- one after a write, one on a reload -- can come back the
  // other way round, and the older would put back what the newer has not.
  const reads = useRef(0);

  const context: Context = { items, limits, defaults, groups, groupsShown };
  // Whether the items are listed by group: a table with groups, shown.
  const byGroup = Boolean(grouping) && groupsShown && groups.length > 0;

  const initDraft = useCallback((item: T | null, ctx: Context): Draft => draftOf(columns, item, ctx), [columns]);

  const apply = useCallback(
    (data: Listing, renew: boolean): Context => {
      const list = data[listKey] as T[];
      const listed = grouping ? ((data[grouping.listKey] as Item[] | undefined) ?? []) : [];
      const ctx: Context = { items: list, limits: data.limits ?? {}, defaults: data.defaults ?? {}, groups: listed };
      setItems(list);
      setGroups(listed);
      setLimits(ctx.limits);
      setDefaults(ctx.defaults);
      setLoaded(true);
      // A row being edited keeps what was typed into it. An item changed
      // under it -- time logged from Discord, say -- takes what was typed over
      // onto it, so the rest of the row shows what the item now holds; unless
      // that would hide something: the same field changed there too, or what
      // was typed reading differently over the item. Then the row stays over
      // the item it was typed over, and saving it is when the server says
      // what clashes. Saving sends only what was changed either way, so
      // nothing changed meanwhile is put back.
      setEditing((current) => {
        const item = current && list.find((candidate) => candidate.id === current.id);
        if (!item) return null;
        const settle = (draft: Draft) => (grouping ? settleGroup(grouping, draft, listed) : draft);
        const moved = same(item, current.base) ? null : rebaseQuietly(columns, current.base, current.draft, item, ctx);
        if (moved) return { ...current, base: item, draft: settle(moved) };
        const draft = settle(current.draft);
        return draft === current.draft ? current : { ...current, draft };
      });
      setNewDraft((current) => {
        const draft = current && !renew ? current : initDraft(null, ctx);
        if (!grouping) return draft;
        // The new row stays in the group it was adding to, started afresh or
        // not, so several items go into one without picking it each time --
        // while that group is there.
        return settleGroup(grouping, { ...draft, [grouping.field]: current?.[grouping.field] ?? "" }, listed);
      });
      // Gone with the group: a folder's id is never given out again.
      setFolded((current) => {
        const kept = [...current].filter((id) => id === null || listed.some((group) => group.id === id));
        return kept.length === current.size ? current : new Set(kept);
      });
      onLoaded?.(data);
      return ctx;
    },
    [listKey, grouping, columns, initDraft, onLoaded, setFolded],
  );

  // Reads the listing again and shows it, unless a later read was asked for
  // meanwhile; what it showed, if it did.
  async function load(renew = false): Promise<Context | null> {
    const number = ++reads.current;
    const data = await api<Listing>("GET", endpoint);
    return number === reads.current ? apply(data, renew) : null;
  }

  useEffect(() => {
    const number = ++reads.current;
    api<Listing>("GET", endpoint).then((data) => {
      if (number === reads.current) apply(data, reload.renew);
    }, fail);
    return () => {
      // Gone, or about to read again: what this read brings is for no one.
      reads.current += 1;
    };
  }, [endpoint, apply, fail, reload]);

  // Runs a write unless one is under way, marking the row it is about; false
  // when one was, and this one did not run.
  async function write(what: number | string, run: () => Promise<void>): Promise<boolean> {
    if (writing.current) return false;
    writing.current = true;
    setSaving(what);
    let done = () => {};
    written.current = new Promise((resolve) => (done = resolve));
    try {
      await run();
    } catch (error) {
      fail(error);
    } finally {
      writing.current = false;
      setSaving(null);
      done();
    }
    return true;
  }

  // An Undo pressed while another write was under way: its notice went with
  // the press, so rather than be lost it runs once that write is done.
  async function undoWhenWritten(undo: () => Promise<void>) {
    await written.current;
    await undo();
  }

  // Keeps an item just written listed under the search it was written under.
  function keep(id: number) {
    const search = searchWords(query).join(" ");
    setKept((current) => (current.search === search ? { search, ids: [...current.ids, id] } : { search, ids: [id] }));
  }

  // What a row saves: as typed, but for a group while the groups are hidden,
  // which stays the item's -- none for a new one, rather than the group the
  // new row last added to, which the user could not see it go into.
  const asShown = (draft: Draft, base: T | null): Draft =>
    grouping && !groupsShown ? unseenGroup(grouping, draft, base, groups) : draft;

  async function add(draft: Draft) {
    let row: Row;
    try {
      row = readRow(columns, asShown(draft, null));
    } catch (error) {
      return fail(error);
    }

    await write("new", async () => {
      const created = await api<T>("POST", endpoint, row);
      // Into a group folded away, it would be added and nowhere to be seen;
      // with the groups hidden, none is folded and none is unfolded.
      if (grouping && groupsShown) unfold(groupOf(grouping, created));
      await load(true);
      setAdded((count) => count + 1);
      onChange?.();
      keep(created.id);
      notify(`${noun} #${created.id} added.`);
    });
  }

  // A row whose save clashed, moved onto the item as it is now, and the
  // cells to mark in it.
  function moveClashed(current: Editing<T>, item: T, fields: string[], ctx: Context) {
    const draft = rebase(columns, current.base, current.draft, item, ctx);
    return { draft, clashes: clashedColumns(columns, current.base, current.draft, item, draft, fields, ctx) };
  }

  // Sends what the row changes over the item it was typed over, which the
  // server lays over the item as it is now. Refused where a field was changed
  // meanwhile too, the row moves onto the item as it is now, keeping what was
  // typed, with those fields marked: what to keep is the user's to say, by
  // saving again or not.
  async function update({ id, base, draft }: Editing<T>) {
    let changes: Row;
    try {
      changes = changesOf(columns, base, asShown(draft, base), context);
    } catch (error) {
      return fail(error);
    }
    if (Object.keys(changes).length === 0) return setEditing(null);

    await write(id, async () => {
      try {
        await api("PUT", `${endpoint}/${id}`, { base, changes });
      } catch (error) {
        const clash = clashOf<T>(error);
        if (!clash) throw error;
        // Onto the listing as it is now, folders and all: a folder the page
        // has not read yet would read as none, and moving the row onto it
        // would then take the item out of it.
        const now = await load().catch(() => null);
        const item = now ? (now.items as T[]).find((candidate) => candidate.id === id) : clash.item;
        setEditing((current) =>
          current?.id === id && item
            ? {
                id,
                base: item,
                ...moveClashed(current, item, clash.fields, now ?? context),
              }
            : current,
        );
        notify(
          `${noun} #${id} was changed meanwhile where you changed it too. ` +
            "Your edits are kept: check the marked cells and save again.",
        );
        return;
      }
      // Another row opened meanwhile stays open.
      setEditing((current) => (current?.id === id ? null : current));
      keep(id);
      await load();
      onChange?.();
      notify(`${noun} #${id} saved.`);
    });
  }

  async function remove(item: T) {
    const label = item.name ? ` “${item.name}”` : "";
    if (!window.confirm(`Delete ${noun.toLowerCase()} #${item.id}${label}?`)) return;
    await write(item.id, async () => {
      await api("DELETE", `${endpoint}/${item.id}`);
      await load(true);
      onChange?.();
      notify(`${noun} #${item.id} deleted.`);
    });
  }

  // A group's +: the new row, below the table, set to that group and
  // focused -- as it is, keeping whatever is typed into it already.
  function addTo(group: Item) {
    if (!grouping) return;
    setNewDraft((current) => ({ ...(current ?? initDraft(null, context)), [grouping.field]: String(group.id) }));
    unfold(group.id);
    newRow.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
  }

  // Puts an item into another group and changes nothing else of it: not the
  // row as listed saved back, which would put back whatever was changed
  // since the listing was read. The row goes there at once -- the place it
  // was dropped on is gone with the drag -- and back with the listing if the
  // server refuses. `from` is where it was, which the notice offers to put
  // it back in, since a drop is easily a row off; putting it back offers
  // nothing further.
  async function move(id: number, to: Place, from: Place | null) {
    if (!grouping) return;
    const ran = await write(id, async () => {
      setItems((current) => current.map((item) => (item.id === id ? { ...item, [grouping.field]: to.group } : item)));
      try {
        await api("PUT", `${endpoint}/${id}/${grouping.path}`, { [grouping.field]: to.group });
      } catch (error) {
        await load().catch(() => undefined);
        throw error;
      }
      keep(id);
      await load();
      onChange?.();
      if (from) notify(`${noun} #${id} moved to “${to.name}”.`, () => void move(id, from, null));
      // Beside whatever Undo the write it waited for offered meanwhile.
      else notify(`${noun} #${id} is back in “${to.name}”.`, undefined, true);
    });
    if (!ran && !from) await undoWhenWritten(() => move(id, to, null));
  }

  // Puts a group among the others where `at` says, and nothing else of it or
  // of them: said as where it goes rather than as the whole order, which,
  // read earlier, could put back a group deleted since.
  // The order is kept on the server with the user's data, so every page they
  // open shows it. It goes there at once, and back with the listing if the
  // server refuses; the notice says where it went and offers to put it back
  // where it was (`where` its neighbours then), which offers nothing
  // further. `focus` names what takes the focus once it is drawn there, for a
  // group moved from the keyboard.
  async function place(group: Item, where: Placement | Beside, undoable: boolean, focus?: string) {
    const endpoint = grouping?.endpoint;
    if (!endpoint) return;
    const was = besideOf(groups, group.id);
    const ran = await write(`group-${group.id}`, async () => {
      let at: Placement | undefined;
      if ("prev" in where) {
        // Put back where it was, among the groups as they are now -- read
        // again, since another tab may have deleted what it was beside, or
        // the group itself, or renamed it -- rather than as they were when
        // Undo was offered.
        const listed = (await load())?.groups ?? groups;
        const now = listed.find((other) => other.id === group.id);
        if (!now) {
          notify(`${grouping.noun} “${group.name}” is gone.`);
          return;
        }
        at = backTo(listed, group.id, where);
        if (!at) {
          notify(`${grouping.noun} “${now.name}” stays where it is: what it was between is gone.`);
          return;
        }
      } else {
        at = where;
      }
      const to = at;
      setGroups((current) => placed(current, group.id, to));
      if (focus) {
        // Once it is drawn in its new place, which took it out of the page
        // and back. React puts the focus back on what it moved, as far as
        // Chromium goes; this is for wherever it does not.
        window.requestAnimationFrame(() => document.querySelector<HTMLElement>(focus)?.focus());
      }
      try {
        await api("PUT", `${endpoint}/${group.id}/place`, to);
      } catch (error) {
        await load().catch(() => undefined);
        throw error;
      }
      const now = (await load())?.groups ?? [];
      // As it is called now: renamed meanwhile, say, in another tab.
      const what = `${grouping.noun} “${now.find((other) => other.id === group.id)?.name ?? group.name}”`;
      if (undoable) notify(`${what} moved${movedTo(now, to)}.`, () => void place(group, was, false));
      else notify(`${what} is back in its place.`, undefined, true);
    });
    if (!ran && !undoable) await undoWhenWritten(() => place(group, where, false));
  }

  function startGroupDrag(event: DragEvent<HTMLElement>, group: Item) {
    const head = event.currentTarget.closest("tr");
    if (head) {
      const box = head.getBoundingClientRect();
      event.dataTransfer.setDragImage(head, event.clientX - box.left, event.clientY - box.top);
    }
    event.dataTransfer.setData(GROUP_DRAG_TYPE, String(group.id));
    event.dataTransfer.effectAllowed = "move";
    draggingGroup.current = group.id;
    // As a row's drag: the page changes only once the drag has started.
    window.setTimeout(() => {
      if (draggingGroup.current === group.id) setDraggedGroup(group);
    });
  }

  function endGroupDrag() {
    draggingGroup.current = null;
    setDraggedGroup(null);
    setOverGroup(null);
  }

  // A row is dragged by its handle, not by anywhere in it, so that its text
  // can still be selected; what follows the pointer is the whole row.
  function startDrag(event: DragEvent<HTMLElement>, item: T) {
    const row = event.currentTarget.closest("tr");
    if (row) {
      const box = row.getBoundingClientRect();
      event.dataTransfer.setDragImage(row, event.clientX - box.left, event.clientY - box.top);
    }
    event.dataTransfer.setData(DRAG_TYPE, String(item.id));
    event.dataTransfer.effectAllowed = "move";
    dragging.current = item.id;
    // What a drag changes on the page -- the row fading, a place to drop
    // it out of any group -- waits until the drag has started: changing the
    // page while it starts can cancel it.
    window.setTimeout(() => {
      if (dragging.current === item.id) setDragged(item);
    });
  }

  function endDrag() {
    dragging.current = null;
    setDragged(null);
    setOver(null);
  }

  function toggle(id: number | null) {
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function unfold(id: number | null) {
    setFolded((current) => (current.has(id) ? new Set([...current].filter((other) => other !== id)) : current));
  }

  function startEdit(item: T) {
    setEditing({ id: item.id, base: item, draft: initDraft(item, context) });
  }

  // What a row or a heading tells of being pointed at: by the mouse, or by
  // the focus anywhere in it. The focus moving within it blurs and focuses it
  // again in one event, which React draws once. The mouse leaving a row
  // points back at where the focus is, if it is in a row of this table.
  function pointing(ids: () => number[]): Pointing {
    if (!pointedThrough) return {};
    return {
      onMouseEnter: () => show(ids()),
      onMouseLeave: () => show(focused.current),
      onFocus: () => {
        focused.current = ids();
        show(focused.current);
      },
      onBlur: () => {
        focused.current = null;
        show(null);
      },
    };
  }

  function show(ids: number[] | null) {
    if (!pointedThrough) return;
    const { pointer, kind } = pointedThrough;
    pointer.set(ids && { from: "table", kind, ids: new Set(ids) });
  }

  function viewRow(item: T) {
    return (
      <tr
        key={item.id}
        {...pointing(() => [item.id])}
        className={classes(
          dragged?.id === item.id && "dragging",
          saving === item.id && "saving",
          fromCalendar?.ids.has(item.id) && "pointed",
        )}
        onDoubleClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) startEdit(item);
        }}
      >
        <td className="num id">
          {grouping && byGroup ? (
            // There while a write keeps it from being dragged, so the column
            // does not change width with every save.
            <span
              className="handle"
              draggable={movable}
              title={movable ? `Drag into another ${grouping.noun.toLowerCase()}` : undefined}
              onDragStart={movable ? (event) => startDrag(event, item) : undefined}
              onDragEnd={movable ? endDrag : undefined}
            >
              <Grip />
              {item.id}
            </span>
          ) : (
            item.id
          )}
        </td>
        {columns.map((column, index) => {
          const cell = shown(column.view(item, context));
          return (
            <td
              key={index}
              className={classes(column.numeric && "num", column.className, cell.className, narrow[index] && "narrow")}
              title={cell.title || undefined}
            >
              {cell.text}
            </td>
          );
        })}
        <td className="actions">
          <Button icon={<Pencil />} title="Edit" onClick={() => startEdit(item)} />
          {actions?.(item)}
          <Button icon={<Close />} title="Delete" className="danger" onClick={() => void remove(item)} />
        </td>
      </tr>
    );
  }

  // A row being edited mounts afresh, so its first input takes the focus; so
  // does the new row, but only once something has been added through it --
  // not when the page first loads.
  function editorRow(row: Editing<T>) {
    return (
      <EditorRow
        key={`edit-${row.id}`}
        id={row.id}
        draft={row.draft}
        columns={columns}
        context={context}
        narrow={narrow}
        noun={noun}
        saving={saving === row.id}
        focusFirst
        base={row.base}
        clashes={row.clashes}
        pointing={pointing(() => [row.id])}
        pointed={fromCalendar?.ids.has(row.id)}
        set={(patch) => setEditing((current) => current && { ...current, draft: { ...current.draft, ...patch } })}
        onSave={() => void update(row)}
        onCancel={() => setEditing(null)}
      />
    );
  }

  function newEditorRow(draft: Draft) {
    return (
      <EditorRow
        key={`new-${added}`}
        ref={newRow}
        id={null}
        draft={draft}
        columns={columns}
        context={context}
        narrow={narrow}
        noun={noun}
        saving={saving === "new"}
        focusFirst={added > 0}
        set={(patch) => setNewDraft((current) => ({ ...current, ...patch }))}
        onSave={() => void add(draft)}
        onCancel={() => undefined}
      />
    );
  }

  const atLimit = items.length >= (limits.max_items ?? Infinity);
  // Rows go from group to group by dragging, with the mouse; the group
  // picker in an edited row is the way from a keyboard or a touch screen.
  const movable = byGroup && saving === null;
  // Groups are put in order by dragging their headings, or with the arrows
  // among a heading's buttons -- not while searching, which lists only some
  // of them, so a place among those shown is not one among all.
  const canOrder = byGroup && Boolean(grouping?.endpoint) && searchWords(query).length === 0;
  // Dragged only while nothing is being written.
  const orderable = canOrder && saving === null;
  const sectionOf = (item: T): number | null => (grouping ? listedGroup(grouping, item, groups) : null);
  const placeOf = (item: T): Place => {
    const group = sectionOf(item);
    return { group, name: groups.find((other) => other.id === group)?.name ?? grouping?.none ?? "" };
  };

  const words = searchWords(query);
  const searching = words.length > 0;
  const searchKey = words.join(" ");
  const isFolded = (id: number | null) => !searching && folded.has(id);
  const matches = (item: T): boolean =>
    matchesAll(
      words,
      [
        ...(config.search?.(item) ?? [item.name]),
        // A group's name finds what is in it only while the groups are shown.
        byGroup ? groups.find((group) => group.id === sectionOf(item))?.name : null,
      ],
      item.id,
    );
  // What is listed while searching: what was found, the row being edited, and
  // what was added, saved or moved under this search -- which a search is no
  // reason to drop, nor to have go out of sight the moment it is written --
  // though none of those is counted as found.
  const found = (item: T): boolean =>
    item.id === editing?.id || (kept.search === searchKey && kept.ids.includes(item.id)) || matches(item);

  const rows = (list: T[]) =>
    list.map((item) => (editing?.id === item.id ? editorRow(editing) : viewRow(item)));

  // What a group folded away still shows: the row being edited in it, if
  // any, which folding it is no reason to hide or to drop.
  const stillShown = (list: T[]) => list.filter((item) => item.id === editing?.id);

  // A group's heading: it folds the group away, and says how many it holds --
  // while searching, how many of them were found. Folding waits meanwhile:
  // what was found is shown wherever it is, and what was folded stays so.
  function groupHead(id: number | null, name: string, list: T[], group: Item | null, found: T[]) {
    const open = !isFolded(id);
    const groupNoun = grouping?.noun.toLowerCase() ?? "group";
    return (
      <tr
        // What it lists: under a search, what was found and what is kept in sight.
        {...pointing(() => (searching ? found : list).map((item) => item.id))}
        className={classes(
          "group-head",
          group !== null && saving === `group-${group.id}` && "saving",
          // Folded away, its heading stands for the row pointed at in it.
          // Not for the row being edited, which stays in sight though folded.
          !open &&
            fromCalendar !== null &&
            list.some((item) => item.id !== editing?.id && fromCalendar.ids.has(item.id)) &&
            "pointed",
        )}
      >
        <th scope="rowgroup" colSpan={columns.length + 1}>
          {group && grouping?.endpoint && (
            // There while it cannot be moved too, so the heading does not shift with every save.
            <span
              className="handle group-handle"
              draggable={orderable}
              // The mouse's way; the arrows beside the heading's buttons are
              // every other's, a screen reader's included.
              aria-hidden
              title={canOrder ? `Drag to put “${group.name}” elsewhere among the ${groupNoun}s` : undefined}
              onDragStart={orderable ? (event) => startGroupDrag(event, group) : undefined}
              onDragEnd={orderable ? endGroupDrag : undefined}
            >
              <Grip />
            </span>
          )}
          <button
            type="button"
            className="ghost group-toggle"
            aria-expanded={open}
            // Not `disabled`, which would grey the folder's name out as if it
            // were the folder that cannot be used.
            aria-disabled={searching || undefined}
            title={searching ? "Everything found is shown while searching" : undefined}
            onClick={() => {
              if (!searching) toggle(id);
            }}
          >
            <ChevronRight />
            {name}
            <span className="count">{searching ? `${list.filter(matches).length} of ${list.length}` : list.length}</span>
          </button>
          {list.length > 0 && grouping?.summary && <span className="group-summary">{grouping.summary(list)}</span>}
        </th>
        <td className="actions">
          {group && grouping?.endpoint && moveButton(group, -1)}
          {group && grouping?.endpoint && moveButton(group, 1)}
          {group && !atLimit && (
            <Button icon={<Plus />} title={`Add a ${noun.toLowerCase()} to “${group.name}”`} onClick={() => addTo(group)} />
          )}
          {group && groupActions?.(group, list)}
        </td>
      </tr>
    );
  }

  // A group moved a place up or down: the way to put the groups in order
  // from a touch screen, which cannot drag, and from a keyboard or a screen
  // reader. The focus stays on the button pressed, which goes with its group.
  // Pressed while a move is written, it does nothing: that move's heading
  // says it is being saved. (Two calls rather than a map over the two: the
  // React Compiler takes a handler made in a map's callback for one run
  // while rendering, and the write it starts touches a ref.)
  const moveName = (group: Item, step: -1 | 1) => `${config.id}-${group.id}-${step < 0 ? "up" : "down"}`;

  function moveBy(group: Item, step: -1 | 1) {
    const at = canOrder ? stepAt(groups, group.id, step) : undefined;
    if (at !== undefined && saving === null) void place(group, at, true, `[data-group-move="${moveName(group, step)}"]`);
  }

  function moveButton(group: Item, step: -1 | 1) {
    const up = step < 0;
    const at = canOrder ? stepAt(groups, group.id, step) : undefined;
    const title = !canOrder
      ? `${grouping?.noun}s are not put in order while searching`
      : at === undefined
        ? `“${group.name}” is already ${up ? "first" : "last"}`
        : `Move “${group.name}” ${up ? "up" : "down"}`;
    return (
      <button
        type="button"
        className="ghost group-move"
        data-group-move={moveName(group, step)}
        aria-label={`Move “${group.name}” ${up ? "up" : "down"}`}
        title={title}
        // Not `disabled`, which would drop the focus of one just moved to an end.
        aria-disabled={at === undefined || undefined}
        onClick={() => moveBy(group, step)}
      >
        {up ? <ArrowUp /> : <ArrowDown />}
      </button>
    );
  }

  // Said in place of the rows when a search finds none.
  const nothingFound = (
    <tbody>
      <tr className="group-empty">
        <td />
        <td className="muted" colSpan={columns.length + 1}>
          Nothing matches “{query.trim()}”.
        </td>
      </tr>
    </tbody>
  );

  function bodies() {
    if (!grouping || !byGroup) {
      const shown = items.filter(found);
      return searching && items.length > 0 && shown.length === 0 ? nothingFound : <tbody>{rows(shown)}</tbody>;
    }

    const sections: { id: number | null; name: string; group: Item | null; list: T[]; found: T[] }[] = groups
      .map((group) => {
        const list = items.filter((item) => sectionOf(item) === group.id);
        return { id: group.id, name: group.name, group, list, found: list.filter(found) };
      })
      // A group found by its name is shown, empty or not; else only one
      // something was found in.
      .filter((section) => !searching || section.found.length > 0 || matchesAll(words, [section.name]));
    const loose = items.filter((item) => sectionOf(item) === null);
    const looseFound = loose.filter(found);
    // While a grouped row is dragged, none is there to drop it into even
    // with nothing in it yet.
    if (looseFound.length || (!searching && loose.length) || (dragged && sectionOf(dragged) !== null)) {
      sections.push({ id: null, name: grouping.none, group: null, list: loose, found: looseFound });
    }
    if (sections.length === 0 && items.length + groups.length > 0) return nothingFound;

    return sections.map((section) => {
      const accepts = dragged !== null && sectionOf(dragged) !== section.id;
      // A group dragged among the others: where it would go, over this section.
      const groupAt = (after: boolean) => (draggedGroup ? dropAt(groups, draggedGroup.id, section.id, after) : undefined);
      const aim = (event: DragEvent<HTMLElement>) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const box = event.currentTarget.getBoundingClientRect();
        const after = section.id !== null && event.clientY > box.top + box.height / 2;
        if (overGroup?.id !== section.id || overGroup.after !== after) setOverGroup({ id: section.id, after });
      };
      const aimed = draggedGroup && overGroup?.id === section.id ? overGroup : null;
      const lands = aimed !== null && groupAt(aimed.after) !== undefined;
      // Cancelling dragenter is what makes a place a drop target, and
      // cancelling every dragover after it is what keeps it one.
      const target = (event: DragEvent) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (over?.group !== section.id) setOver({ group: section.id });
      };
      return (
        <tbody
          key={section.id ?? "none"}
          className={classes(
            accepts && over?.group === section.id && "drop-target",
            draggedGroup?.id === section.id && "dragging",
            lands && (aimed.after ? "drop-after" : "drop-before"),
          )}
          // Entering the section the row is from is leaving any other.
          onDragEnter={accepts ? target : draggedGroup ? aim : dragged ? () => setOver(null) : undefined}
          onDragOver={accepts ? target : draggedGroup ? aim : undefined}
          onDragLeave={
            accepts || draggedGroup
              ? (event) => {
                  // Safari says nothing of where the pointer went; the place
                  // it enters next says instead.
                  const into = event.relatedTarget;
                  if (into instanceof Node && !event.currentTarget.contains(into)) {
                    setOver(null);
                    setOverGroup(null);
                  }
                }
              : undefined
          }
          onDrop={
            accepts
              ? (event) => {
                  event.preventDefault();
                  const item = dragged;
                  endDrag();
                  void move(item.id, { group: section.id, name: section.name }, placeOf(item));
                }
              : draggedGroup
                ? (event) => {
                    event.preventDefault();
                    const group = draggedGroup;
                    const box = event.currentTarget.getBoundingClientRect();
                    const at = dropAt(
                      groups,
                      group.id,
                      section.id,
                      section.id !== null && event.clientY > box.top + box.height / 2,
                    );
                    endGroupDrag();
                    if (at !== undefined) void place(group, at, true);
                  }
                : undefined
          }
        >
          {groupHead(section.id, section.name, section.list, section.group, section.found)}
          {isFolded(section.id) ? (
            rows(stillShown(section.list))
          ) : section.found.length ? (
            rows(section.found)
          ) : (
            <tr className="group-empty">
              <td />
              <td className="muted" colSpan={columns.length + 1}>
                {section.group === null
                  ? `Drop a ${noun.toLowerCase()} here to take it out of its ${grouping.noun.toLowerCase()}.`
                  : atLimit
                    ? "Nothing here yet."
                    : "Nothing here yet: + adds one."}
              </td>
            </tr>
          )}
        </tbody>
      );
    });
  }
  // The columns no item has anything in, which narrow to leave the name more room.
  const narrow = columns.map((column) => Boolean(column.emptyLabel && column.isEmpty && items.every(column.isEmpty)));

  return (
    <>
      <div className="table-wrap">
        {/* Leaving the table points at nothing, whatever a row going away under the pointer left behind. */}
        <table id={`table-${config.id}`} ref={table} onMouseLeave={pointedThrough && (() => show(focused.current))}>
          <thead>
            <tr>
              <th scope="col" className="num">
                ID
              </th>
              {columns.map((column, index) => (
                <th
                  key={index}
                  scope="col"
                  className={classes(column.numeric && "num", column.className, narrow[index] && "narrow")}
                  title={column.title ?? (narrow[index] ? column.label : undefined)}
                >
                  {narrow[index] ? column.emptyLabel : column.label}
                </th>
              ))}
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          {bodies()}
          <tfoot>
            {loaded && atLimit && (
              <tr>
                <td className="muted" colSpan={columns.length + 2}>
                  You have reached the limit of {limits.max_items} {config.plural}.
                </td>
              </tr>
            )}
            {loaded && !atLimit && newDraft && newEditorRow(newDraft)}
          </tfoot>
        </table>
      </div>
      <p className="sr-only" role="status">
        {searching && loaded ? `${items.filter(matches).length} of ${items.length} ${config.plural} found.` : ""}
      </p>
      <p className="muted empty" hidden={!loaded || items.length > 0}>
        {config.empty}
      </p>
      {config.note && <p className="muted table-note">{config.note}</p>}
    </>
  );
}
