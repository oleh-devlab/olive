import { useEffect, useState } from "react";

import { api } from "./api";
import { Choice, NumberSetting } from "./SettingsDialog";

// The solver's settings, as `/schedule_channel settings` sets them in Discord:
// kept on the server beside the user's channel, by the same rules there and
// here (the provider's), so every page and the bot use the same. Each change
// is a new solve, which the calendar is told of; what was changed can be put
// back from the line under them.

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

type Notice = { text: string; undo?: () => void };

export function SolverSettings({ onChange, fail }: { onChange: () => void; fail: (error: unknown) => void }) {
  const [solver, setSolver] = useState<Solver | null>(null);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let current = true;
    api<{ solver: Solver; limits: Limits }>("GET", "/api/settings").then((data) => {
      if (!current) return;
      setSolver(data.solver);
      setLimits(data.limits);
    }, fail);
    return () => {
      current = false;
    };
  }, [fail]);

  if (!solver || !limits) return <p className="settings-kept muted">Loading…</p>;

  // Sets one; refused, it throws for the field to say why.
  async function set<K extends keyof Solver>(name: K, value: Solver[K], what: string, undoable = true) {
    const was = solver?.[name];
    const answer = await api<{ solver: Solver }>("PUT", "/api/settings/solver", { [name]: value });
    setSolver(answer.solver);
    onChange();
    setNotice(
      undoable && was !== undefined
        ? { text: `${what} set to ${answer.solver[name]}.`, undo: () => void putBack(name, was, what) }
        : { text: `${what} is back to ${answer.solver[name]}.` },
    );
  }

  async function putBack<K extends keyof Solver>(name: K, value: Solver[K], what: string) {
    setNotice(null);
    try {
      await set(name, value, what, false);
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error) });
    }
  }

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
        onChange={(value) => void set("step_minutes", value, "The time step").catch(fail)}
      />
      <p className="settings-notice" role="status" aria-live="polite">
        {notice?.text}
        {notice?.undo && (
          <button type="button" className="link" onClick={notice.undo}>
            Undo
          </button>
        )}
      </p>
    </>
  );
}
