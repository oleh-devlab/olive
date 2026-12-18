import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { api } from "./api";
import {
  groupOf,
  settleGroup,
  type Column,
  type Context,
  type Draft,
  type Grouping,
  type Row,
  type Shown,
} from "./columns";
import { Check, ChevronRight, Close, Pencil, Plus, Undo } from "./icons";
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

interface Props<T extends Item> {
  config: TableConfig<T>;
  notify: (text: string) => void;
  fail: (error: unknown) => void;
  actions?: (item: T) => ReactNode;
  // What a group's heading offers besides adding to it, such as renaming it.
  groupActions?: (group: Item, items: T[]) => ReactNode;
  onLoaded?: (data: Listing) => void;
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

export function Table<T extends Item>({
  config,
  notify,
  fail,
  actions,
  groupActions,
  onLoaded,
  onChange,
  reload = NEVER_RELOADED,
}: Props<T>) {
  const { columns, endpoint, listKey, noun, grouping } = config;
  const [items, setItems] = useState<T[]>([]);
  const [groups, setGroups] = useState<Item[]>([]);
  // The groups folded away, by id, null for the items in none. Kept in the
  // page's memory only.
  const [folded, setFolded] = useState<ReadonlySet<number | null>>(new Set());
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
  const [saving, setSaving] = useState<number | "new" | null>(null);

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
      setFolded((current) => new Set([...current].filter((id) => id === null || listed.some((group) => group.id === id))));
      onLoaded?.(data);
      return ctx;
    },
    [listKey, grouping, initDraft, onLoaded],
  );

  const load = async (renew = false) => apply(await api<Listing>("GET", endpoint), renew);

  useEffect(() => {
    let cancelled = false;
    api<Listing>("GET", endpoint).then((data) => {
      if (!cancelled) apply(data, reload.renew);
    }, fail);
    return () => {
      cancelled = true;
    };
  }, [endpoint, apply, fail, reload]);

  function readDraft(draft: Draft): Row {
    const row: Row = {};
    for (const column of columns) column.read(draft, row);
    return row;
  }

  async function save(draft: Draft, id: number | null) {
    if (saving !== null) return;

    let row: Row;
    try {
      row = readDraft(draft);
    } catch (error) {
      return fail(error);
    }

    setSaving(id ?? "new");
    try {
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
    } catch (error) {
      fail(error);
    } finally {
      setSaving(null);
    }
  }

  async function remove(item: T) {
    const label = item.name ? ` “${item.name}”` : "";
    if (!window.confirm(`Delete ${noun.toLowerCase()} #${item.id}${label}?`)) return;
    try {
      await api("DELETE", `${endpoint}/${item.id}`);
      await load(true);
      onChange?.();
      notify(`${noun} #${item.id} deleted.`);
    } catch (error) {
      fail(error);
    }
  }

  // A group's +: the new row, below the table, set to that group and
  // focused -- as it is, keeping whatever is typed into it already.
  function addTo(group: Item) {
    if (!grouping) return;
    setNewDraft((current) => ({ ...(current ?? initDraft(null, context)), [grouping.field]: String(group.id) }));
    unfold(group.id);
    newRow.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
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
        onDoubleClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) startEdit(item);
        }}
      >
        <td className="num id">{item.id}</td>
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
    const focusFirst = !isNew || added > 0;
    const set = isNew
      ? (patch: Draft) => setNewDraft((current) => ({ ...current, ...patch }))
      : (patch: Draft) => setEditing((current) => current && { ...current, draft: { ...current.draft, ...patch } });

    return (
      <tr
        key={isNew ? `new-${added}` : `edit-${id}`}
        ref={isNew ? newRow : undefined}
        className={classes(isNew ? "new" : "editing", saving === (id ?? "new") && "saving")}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.target as HTMLElement).tagName === "INPUT") {
            event.preventDefault();
            void save(draft, id);
          } else if (event.key === "Escape" && !isNew) {
            setEditing(null);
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
              onClick={() => void save(draft, id)}
            >
              <Plus />
              Add
            </button>
          ) : (
            <>
              <button type="button" title="Save" aria-label="Save" className="primary" onClick={() => void save(draft, id)}>
                <Check />
              </button>
              <Button icon={<Undo />} title="Cancel" onClick={() => setEditing(null)} />
            </>
          )}
        </td>
      </tr>
    );
  }

  const atLimit = items.length >= (limits.max_items ?? Infinity);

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
      list: items.filter((item) => groupOf(grouping, item) === group.id),
    }));
    // In none, or in one this listing does not hold: either way, under none.
    const known = new Set(groups.map((group) => group.id));
    const loose = items.filter((item) => {
      const group = groupOf(grouping, item);
      return group === null || !known.has(group);
    });
    if (loose.length) sections.push({ id: null, name: grouping.none, group: null, list: loose });

    return sections.map((section) => (
      <tbody key={section.id ?? "none"}>
        {groupHead(section.id, section.name, section.list, section.group)}
        {folded.has(section.id) ? (
          rows(stillShown(section.list))
        ) : section.list.length ? (
          rows(section.list)
        ) : (
          <tr className="group-empty">
            <td />
            <td className="muted" colSpan={columns.length + 1}>
              {atLimit ? "Nothing here yet." : "Nothing here yet: + adds one."}
            </td>
          </tr>
        )}
      </tbody>
    ));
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
