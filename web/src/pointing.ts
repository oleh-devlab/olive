// What the reader points at, for the other side to pick out: in a table, a
// row, or a group's heading and so every item in it, for the calendar; in the
// calendar, an entry, for its table. Kept apart from React's state, in a store
// only those two listen to, so that moving the pointer redraws them and
// nothing else on the page -- and a table only when it is pointed at from the
// calendar, not at every row the pointer crosses in it.

export type PointedKind = "task" | "routine" | "time_block";

export interface Pointed {
  // Where it is pointed at.
  from: "table" | "calendar";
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
