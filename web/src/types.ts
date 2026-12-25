// What the API hands out: each item in the shape the bot stores it in
// (schedule_provider.task_to_dict and its siblings), and takes back the same.

export interface Item {
  id: number;
  name: string;
}

export interface Task extends Item {
  description: string;
  // The folder it is kept in, or null for none.
  folder_id: number | null;
  duration: number;
  priority: number;
  deadline: string | null;
  max_chunk_duration: number | null;
  min_chunk_duration: number | null;
  break_duration: number;
  depends_on: number[];
}

export interface Routine extends Item {
  type: "fixed" | "flexible";
  repeat: "daily" | "weekly";
  duration: number;
  time: string | null;
  deadline_time: string | null;
  weekdays: number[] | null;
  priority: number;
  break_duration: number;
  depends_on: number[];
  resume_after: string | null;
}

export interface TimeBlock extends Item {
  repeat: "once" | "daily" | "weekly";
  start: string;
  end: string;
  weekdays?: number[];
}

// A named group of tasks (schedule_provider.folder_to_dict).
export type Folder = Item;

export interface Limits {
  max_items?: number;
  name_length?: number;
  description_length?: number;
}

export type Defaults = Record<string, number | null>;

export interface Listing {
  limits?: Limits;
  defaults?: Defaults;
  [list: string]: unknown;
}

export interface Me {
  id: string;
  name: string;
}

// What GET /api/schedule hands out: the engine's last solve (schedule_web.schedule_to_json).

// A schedule's status when none has been worked out since the bot started.
export const NOT_CALCULATED = "NOT_CALCULATED";

export type EntryType = "task" | "fixed_routine" | "flexible_routine" | "time_block";

export interface ScheduleEntry {
  type: EntryType;
  id: number | string | null;
  name: string;
  start: string;
  end: string;
  session: number;
  sessions: number;
}

export interface SolvedSchedule {
  computed_at: string | null;
  // The solver's, or NOT_CALCULATED: none worked out since the bot started,
  // the user's schedule being recalculated on no timer.
  status: string;
  // Whether the user's data changed after it was worked out, and nothing
  // worked it out again: it is not recalculated after changes.
  outdated: boolean;
  solve_time: number;
  planning_days: number;
  items: ScheduleEntry[];
  skipped_task_ids: number[];
  skipped_routines: string[];
  // How often the bot calculates it again on its own, or null when it does not.
  update_seconds: number | null;
  // False when the bot keeps to that only roughly: it looks at the timers once
  // every shortest timer, and one that is no whole number of those comes round
  // at the look nearest to it.
  update_exact: boolean;
  // Whether it is calculated again after each change to the user's data.
  after_changes: boolean;
}
