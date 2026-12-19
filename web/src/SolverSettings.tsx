import { Choice, NumberSetting } from "./SettingsDialog";
import { type SettingsRead, SettingsLoading, SettingsNotice, useKeptSettings } from "./keptSettings";

// The solver's settings, as `/schedule_channel settings` sets them in Discord:
// kept on the server beside the user's channel, by the same rules there and
// here (the provider's), so every page and the bot use the same. Each change
// is a change of what the schedule is worked out from, which the calendar is
// told of; what was changed can be put back from the line under them. How
// they are read, written and said is `useKeptSettings`'.

export interface Solver {
  planning_days: number;
  priority_threshold: number;
  packer_timeout: number;
  gravity_timeout: number;
  step_minutes: number;
}

interface Limits {
  planning_days: { min: number; max: number };
  priority_threshold: { min: number; max: number };
  packer_timeout: { above: number; max: number };
  gravity_timeout: { above: number; max: number };
  step_minutes: { choices: number[] };
}

export function SolverSettings({
  open,
  read,
  onChange,
  notify,
  fail,
}: {
  // Whether the window is open, for where what is answered is said.
  open: boolean;
  // The settings as read for every section of the window.
  read: SettingsRead;
  onChange: () => void;
  // The page's own line, for what is said once the window is closed.
  notify: (text: string, undo?: () => void) => void;
  fail: (error: unknown) => void;
}) {
  const kept = useKeptSettings<Solver, Limits>({
    open,
    read,
    key: "solver",
    limitsKey: "solver_limits",
    path: "/api/settings/solver",
    onChange,
    notify,
    fail,
  });
  const { settings: solver, limits, set, choose } = kept;

  if (!solver || !limits) return <SettingsLoading problem={kept.problem} retry={kept.retry} />;

  return (
    <>
      <NumberSetting
        label="Days planned ahead"
        hint="How far ahead the schedule is planned. More days take longer to calculate."
        value={solver.planning_days}
        min={limits.planning_days.min}
        max={limits.planning_days.max}
        unit="days"
        onCommit={(value) => set("planning_days", value, "Days planned ahead")}
      />
      <NumberSetting
        label="Priority threshold"
        hint="Tasks of this priority and above are placed first: any one of them outweighs every task below it."
        value={solver.priority_threshold}
        min={limits.priority_threshold.min}
        max={limits.priority_threshold.max}
        onCommit={(value) => set("priority_threshold", value, "The priority threshold")}
      />
      <NumberSetting
        label="Time to fit tasks in"
        hint="How long the solver may look for what fits, in its first stage."
        value={solver.packer_timeout}
        min={0.5}
        max={limits.packer_timeout.max}
        step={0.5}
        unit="s"
        onCommit={(value) => set("packer_timeout", value, "The time to fit tasks in")}
      />
      <NumberSetting
        label="Time to pull tasks earlier"
        hint="How long it may then spend moving what fits as early as it can, in its second stage."
        value={solver.gravity_timeout}
        min={0.5}
        max={limits.gravity_timeout.max}
        step={0.5}
        unit="s"
        onCommit={(value) => set("gravity_timeout", value, "The time to pull tasks earlier")}
      />
      <Choice
        label="Time step"
        hint="The grain times are placed at. Coarser is faster to calculate but less exact."
        value={solver.step_minutes}
        options={limits.step_minutes.choices.map((minutes) => ({ value: minutes, label: `${minutes} min` }))}
        onChange={(value) => choose("step_minutes", value, "The time step")}
      />
      <SettingsNotice notice={kept.notice} problem={kept.problem} retry={kept.retryRead} />
    </>
  );
}
