import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type DragEvent,
  type ReactNode,
  type Ref,
  type SetStateAction,
} from "react";

import { api } from "./api";
import {
  groupOf,
  listedGroup,
  settleGroup,
  type Column,
  type Folded,
  type Context,
  type Draft,
  type Grouping,
  type Row,
  type Shown,
} from "./columns";
import { Check, ChevronRight, Close, Grip, Pencil, Plus, Undo } from "./icons";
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
}

// Where an item is listed: a group's id, null for none, and what it is called.
interface Place {
  group: number | null;
  name: string;
}

interface Props<T extends Item> {
  config: TableConfig<T>;
  // Says what was done, with a way to undo it where there is one.
  notify: (text: string, undo?: () => void) => void;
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
}

// An icon button in a row's actions: what it does is its title and label.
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
  ref,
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
  ref?: Ref<HTMLTableRowElement>;
  set: (patch: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const isNew = id === null;
  return (
    <tr
      ref={ref}
      className={classes(isNew ? "new" : "editing", saving && "saving")}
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
        <td key={index} className={classes(narrow[index] && "narrow")}>
          {column.edit(draft, set, context, focusFirst && index === 0)}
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
}: Props<T>) {
  const { columns, endpoint, listKey, noun, grouping } = config;
  const [items, setItems] = useState<T[]>([]);
  const [groups, setGroups] = useState<Item[]>([]);
  const ownFolding = useState<Folded>(new Set());
  const [folded, setFolded] = folding ?? ownFolding;
  const [limits, setLimits] = useState<Limits>({});
  const [defaults, setDefaults] = useState<Defaults>({});
  const [loaded, setLoaded] = useState(false);
  // The row being edited: what is typed into it, over the item as it was
  // when editing began.
  const [editing, setEditing] = useState<{ id: number; base: T; draft: Draft } | null>(null);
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
  const [saving, setSaving] = useState<number | "new" | null>(null);
  // One write at a time, whatever starts it. Asked of a ref, not of
  // `saving`: a second click before the first has rendered, or an Undo
  // offered in an earlier render, would read `saving` from before.
  const writing = useRef(false);
  // Every read of the listing is numbered and only the latest is shown: two
  // in flight -- one after a write, one on a reload -- can come back the
  // other way round, and the older would put back what the newer has not.
  const reads = useRef(0);

  const context: Context = { items, limits, defaults, groups };

  const initDraft = useCallback(
    (item: T | null, ctx: Context): Draft => Object.assign({}, ...columns.map((column) => column.init(item, ctx))),
    [columns],
  );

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
      // A row being edited keeps what was typed into it while its item is
      // what it was when editing began -- another row saved or a folder
      // renamed is no reason to lose it -- and starts again from what the
      // server holds once the item changed under it, which what was typed may
      // no longer fit.
      setEditing((current) => {
        const item = current && list.find((candidate) => candidate.id === current.id);
        if (!item) return null;
        if (JSON.stringify(item) !== JSON.stringify(current.base)) {
          return { id: item.id, base: item, draft: initDraft(item, ctx) };
        }
        return grouping ? { ...current, draft: settleGroup(grouping, current.draft, listed) } : current;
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
    [listKey, grouping, initDraft, onLoaded, setFolded],
  );

  async function load(renew = false) {
    const number = ++reads.current;
    const data = await api<Listing>("GET", endpoint);
    if (number === reads.current) apply(data, renew);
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

  function readDraft(draft: Draft): Row {
    const row: Row = {};
    for (const column of columns) column.read(draft, row);
    return row;
  }

  // Runs a write unless one is under way, marking the row it is about.
  async function write(what: number | "new", run: () => Promise<void>) {
    if (writing.current) return;
    writing.current = true;
    setSaving(what);
    try {
      await run();
    } catch (error) {
      fail(error);
    } finally {
      writing.current = false;
      setSaving(null);
    }
  }

  async function save(draft: Draft, id: number | null) {
    let row: Row;
    try {
      row = readDraft(draft);
    } catch (error) {
      return fail(error);
    }

    await write(id ?? "new", async () => {
      if (id === null) {
        const created = await api<T>("POST", endpoint, row);
        // Into a group folded away, it would be added and nowhere to be seen.
        if (grouping) unfold(groupOf(grouping, created));
        await load(true);
        setAdded((count) => count + 1);
        onChange?.();
        notify(`${noun} #${created.id} added.`);
      } else {
        await api("PUT", `${endpoint}/${id}`, row);
        setEditing(null);
        await load();
        onChange?.();
        notify(`${noun} #${id} saved.`);
      }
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
    await write(id, async () => {
      setItems((current) => current.map((item) => (item.id === id ? { ...item, [grouping.field]: to.group } : item)));
      try {
        await api("PUT", `${endpoint}/${id}/${grouping.path}`, { [grouping.field]: to.group });
      } catch (error) {
        await load().catch(() => undefined);
        throw error;
      }
      await load();
      onChange?.();
      if (from) notify(`${noun} #${id} moved to “${to.name}”.`, () => void move(id, from, null));
      else notify(`${noun} #${id} is back in “${to.name}”.`);
    });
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

  function viewRow(item: T) {
    return (
      <tr
        key={item.id}
        className={classes(dragged?.id === item.id && "dragging", saving === item.id && "saving")}
        onDoubleClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) startEdit(item);
        }}
      >
        <td className="num id">
          {grouping && groups.length > 0 ? (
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
  function editorRow(draft: Draft, id: number | null) {
    const isNew = id === null;
    return (
      <EditorRow
        key={isNew ? `new-${added}` : `edit-${id}`}
        ref={isNew ? newRow : undefined}
        id={id}
        draft={draft}
        columns={columns}
        context={context}
        narrow={narrow}
        noun={noun}
        saving={saving === (id ?? "new")}
        focusFirst={!isNew || added > 0}
        set={
          isNew
            ? (patch) => setNewDraft((current) => ({ ...current, ...patch }))
            : (patch) => setEditing((current) => current && { ...current, draft: { ...current.draft, ...patch } })
        }
        onSave={() => void save(draft, id)}
        onCancel={() => setEditing(null)}
      />
    );
  }

  const atLimit = items.length >= (limits.max_items ?? Infinity);
  // Rows go from group to group by dragging, with the mouse; the group
  // picker in an edited row is the way from a keyboard or a touch screen.
  const movable = Boolean(grouping) && groups.length > 0 && saving === null;
  const sectionOf = (item: T): number | null => (grouping ? listedGroup(grouping, item, groups) : null);
  const placeOf = (item: T): Place => {
    const group = sectionOf(item);
    return { group, name: groups.find((other) => other.id === group)?.name ?? grouping?.none ?? "" };
  };

  const rows = (list: T[]) =>
    list.map((item) => (editing?.id === item.id ? editorRow(editing.draft, item.id) : viewRow(item)));

  // What a group folded away still shows: the row being edited in it, if
  // any, which folding it is no reason to hide or to drop.
  const stillShown = (list: T[]) => list.filter((item) => item.id === editing?.id);

  // A group's heading: it folds the group away, and says how many it holds.
  function groupHead(id: number | null, name: string, list: T[], group: Item | null) {
    const open = !folded.has(id);
    return (
      <tr className="group-head">
        <th scope="rowgroup" colSpan={columns.length + 1}>
          <button type="button" className="ghost group-toggle" aria-expanded={open} onClick={() => toggle(id)}>
            <ChevronRight />
            {name}
            <span className="count">{list.length}</span>
          </button>
          {list.length > 0 && grouping?.summary && <span className="group-summary">{grouping.summary(list)}</span>}
        </th>
        <td className="actions">
          {group && !atLimit && (
            <Button icon={<Plus />} title={`Add a ${noun.toLowerCase()} to “${group.name}”`} onClick={() => addTo(group)} />
          )}
          {group && groupActions?.(group, list)}
        </td>
      </tr>
    );
  }

  function bodies() {
    if (!grouping || groups.length === 0) return <tbody>{rows(items)}</tbody>;

    const sections: { id: number | null; name: string; group: Item | null; list: T[] }[] = groups.map((group) => ({
      id: group.id,
      name: group.name,
      group,
      list: items.filter((item) => sectionOf(item) === group.id),
    }));
    const loose = items.filter((item) => sectionOf(item) === null);
    // While a grouped row is dragged, none is there to drop it into even
    // with nothing in it yet.
    if (loose.length || (dragged && sectionOf(dragged) !== null)) {
      sections.push({ id: null, name: grouping.none, group: null, list: loose });
    }

    return sections.map((section) => {
      const accepts = dragged !== null && sectionOf(dragged) !== section.id;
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
          className={classes(accepts && over?.group === section.id && "drop-target")}
          // Entering the section the row is from is leaving any other.
          onDragEnter={accepts ? target : dragged ? () => setOver(null) : undefined}
          onDragOver={accepts ? target : undefined}
          onDragLeave={
            accepts
              ? (event) => {
                  // Safari says nothing of where the pointer went; the place
                  // it enters next says instead.
                  const into = event.relatedTarget;
                  if (into instanceof Node && !event.currentTarget.contains(into)) setOver(null);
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
              : undefined
          }
        >
          {groupHead(section.id, section.name, section.list, section.group)}
          {folded.has(section.id) ? (
            rows(stillShown(section.list))
          ) : section.list.length ? (
            rows(section.list)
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
        <table id={`table-${config.id}`}>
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
            {loaded && !atLimit && newDraft && editorRow(newDraft, null)}
          </tfoot>
        </table>
      </div>
      <p className="muted empty" hidden={!loaded || items.length > 0}>
        {config.empty}
      </p>
      {config.note && <p className="muted table-note">{config.note}</p>}
    </>
  );
}
