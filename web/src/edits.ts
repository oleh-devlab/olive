import { ApiError } from "./api";
import type { Column, Context, Draft, Row } from "./columns";

// What an edit of a row changes, and carrying it over onto the item when the
// item changed meanwhile -- apart from React.
//
// A row being edited is a draft over the item it was opened from, its base.
// Saving it sends what the draft changes, not the row: a row holds every field,
// and one read before a change made from Discord, by the agent or in another
// tab would put that change back. What changed is read through the columns on
// both sides, so a field spelt one way in the listing and another in a row --
// a deadline with its seconds and without -- is no change.

export function draftOf<T>(columns: Column<T>[], item: T | null, context: Context): Draft {
  return Object.assign({}, ...columns.map((column) => column.init(item, context)));
}

export function readRow<T>(columns: Column<T>[], draft: Draft): Row {
  const row: Row = {};
  for (const column of columns) column.read(draft, row);
  return row;
}

export const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function sameRow(a: Row, b: Row): boolean {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => same(a[key], b[key]));
}

// The fields saving a draft changes over its base. Throws what a column cannot
// read of what was typed. A base that cannot be read back gives every field:
// the server still refuses any of them that was changed meanwhile.
export function changesOf<T>(columns: Column<T>[], base: T, draft: Draft, context: Context): Row {
  const row = readRow(columns, draft);
  let before: Row;
  try {
    before = readRow(columns, draftOf(columns, base, context));
  } catch {
    return row;
  }
  return Object.fromEntries(Object.entries(row).filter(([key, value]) => !same(value, before[key])));
}

// A draft moved onto the item as it is now: what was typed over its base, over
// the item instead. Only what the row would miss: a key a column keeps but does
// not read as things stand -- the date of a repeating block's end, which
// follows its start -- is the item's, not one left over from the base.
export function rebase<T>(columns: Column<T>[], base: T, draft: Draft, item: T, context: Context): Draft {
  const before = draftOf(columns, base, context);
  let typed = Object.keys(draft).filter((key) => !same(draft[key], before[key]));
  try {
    const row = readRow(columns, draft);
    typed = typed.filter((key) => {
      try {
        return !sameRow(readRow(columns, { ...draft, [key]: before[key] }), row);
      } catch {
        return true;
      }
    });
  } catch {
    // What was typed cannot be read; all of it stays, for the user to see why.
  }
  return { ...draftOf(columns, item, context), ...Object.fromEntries(typed.map((key) => [key, draft[key]])) };
}

// The columns to mark once a draft is moved onto the item after a clash: those
// holding the fields the server named, and any that, moved, would save
// something else than the item with the user's changes over it -- a time typed
// as a fixed routine's start, say, which over a routine made flexible
// meanwhile would be read as its deadline.
export function clashedColumns<T>(
  columns: Column<T>[],
  base: T,
  draft: Draft,
  item: T,
  moved: Draft,
  fields: string[],
  context: Context,
): number[] {
  const marked = new Set(columnsHolding(columns, draft, fields));
  try {
    const expected = { ...readRow(columns, draftOf(columns, item, context)), ...changesOf(columns, base, draft, context) };
    columns.forEach((column, index) => {
      const row: Row = {};
      column.read(moved, row);
      if (Object.keys(row).some((key) => !same(row[key], expected[key]))) marked.add(index);
    });
  } catch {
    // Unreadable as typed: the server's fields are all there is to go by.
  }
  return [...marked].sort((a, b) => a - b);
}

// The same, only where nothing the user would want to see is lost by it:
// nothing they changed was changed in the item too, and the draft moved onto it
// saves exactly what they changed. Else null: the draft stays over its base,
// and saving it is when the server says what clashes.
export function rebaseQuietly<T>(columns: Column<T>[], base: T, draft: Draft, item: T, context: Context): Draft | null {
  try {
    const mine = changesOf(columns, base, draft, context);
    const theirs = changesOf(columns, base, draftOf(columns, item, context), context);
    if (Object.keys(mine).some((key) => key in theirs)) return null;
    const moved = rebase(columns, base, draft, item, context);
    const expected = { ...readRow(columns, draftOf(columns, item, context)), ...mine };
    return sameRow(readRow(columns, moved), expected) ? moved : null;
  } catch {
    return null;
  }
}

// A save refused because a field it changes was changed meanwhile as well: the
// item as it is now, and the fields both sides changed.
export function clashOf<T>(error: unknown): { item: T; fields: string[] } | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const { item, conflicts } = error.data;
  if (!item || typeof item !== "object" || !Array.isArray(conflicts)) return null;
  return { item: item as T, fields: conflicts.map(String) };
}

// The columns a row's fields are edited in, by index: where a clash is marked.
export function columnsHolding<T>(columns: Column<T>[], draft: Draft, fields: string[]): number[] {
  return columns.flatMap((column, index) => {
    const row: Row = {};
    try {
      column.read(draft, row);
    } catch {
      return [];
    }
    return Object.keys(row).some((key) => fields.includes(key)) ? [index] : [];
  });
}
