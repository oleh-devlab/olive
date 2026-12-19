// What the reader points at in a table, for the calendar to pick out: a row,
// or a group's heading and so every item in it. Kept apart from React's
// state, in a store only the calendar listens to, so that moving the pointer
// down a table redraws the calendar and nothing else on the page.

export type PointedKind = "task" | "routine" | "time_block";

export interface Pointed {
  kind: PointedKind;
  ids: ReadonlySet<number>;
}

export interface Pointer {
  get: () => Pointed | null;
  set: (pointed: Pointed | null) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createPointer(): Pointer {
  let current: Pointed | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(pointed) {
      if (pointed === current) return;
      current = pointed;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
