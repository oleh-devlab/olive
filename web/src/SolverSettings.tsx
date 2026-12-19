import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "./api";
import { Choice, NumberSetting } from "./SettingsDialog";

// The solver's settings, as `/schedule_channel settings` sets them in Discord:
// kept on the server beside the user's channel, by the same rules there and
// here (the provider's), so every page and the bot use the same. Each change
// is a new solve, which the calendar is told of; what was changed can be put
// back from the line under them.
//
// Changes are written one after another, in the order they were made -- a
// second sent before the first is answered could be answered first, and the
// page would show what the server no longer holds. What is said of them is
// said in the window while it is open, and on the page's own line once it is
// closed: a number left by clicking the close button is saved after the
// window has gone. A refusal that ends the session goes to the page, which
// then asks the user to sign in again.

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

export function SolverSettings({
  open,
  onChange,
  notify,
  fail,
}: {
  // Whether the window is open: it reads the settings again on each opening.
  open: boolean;
  onChange: () => void;
  // The page's own line, for what is said once the window is closed.
  notify: (text: string, undo?: () => void) => void;
  fail: (error: unknown) => void;
}) {
  const [solver, setSolver] = useState<Solver | null>(null);
  const [limits, setLimits] = useState<Limits | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  // What went wrong that no field of its own can say: reading them, or a choice refused.
  const [problem, setProblem] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  // The last change written, which the next one waits for.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // Whether the window is open, for what is answered after a change was sent.
  const shown = useRef(open);
  useEffect(() => {
    shown.current = open;
  }, [open]);

  // Read on each opening, and on coming back to the tab with it open: another
  // tab, or Discord, may have changed them meanwhile.
  useEffect(() => {
    if (!open) return;
    let current = true;
    api<{ solver: Solver; limits: Limits }>("GET", "/api/settings").then(
      (data) => {
        if (!current) return;
        setSolver(data.solver);
        setLimits(data.limits);
        setProblem(null);
      },
      (error) => {
        if (!current) return;
        if (endsSession(error)) fail(error);
        else setProblem(`The settings could not be read: ${messageOf(error)}`);
      },
    );
    return () => {
      current = false;
    };
  }, [open, reads, fail]);
  useEffect(() => {
    if (!open) return;
    const again = () => {
      if (document.visibilityState === "visible") setReads((count) => count + 1);
    };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [open]);

  // What the settings are as last answered, for a change written after
  // another to know what it changed from.
  const solverNow = useRef<Solver | null>(null);
  useEffect(() => {
    solverNow.current = solver;
  }, [solver]);

  // Says what was done: in the window while it is open, else on the page. One
  // saying only what an Undo did is said beside an Undo still offered.
  function say(next: Notice) {
    if (!shown.current) return notify(next.text, next.undo);
    setNotice((current) => (!next.undo && current?.undo ? { ...current, text: `${next.text} ${current.text}` } : next));
  }

  // Sets one, after whatever was set before it is answered. Refused, it
  // throws, for a number's field to say why under it.
  function set<K extends keyof Solver>(name: K, value: Solver[K], what: string, undo?: Solver[K]): Promise<void> {
    const write = queue.current.then(async () => {
      let answer: { solver: Solver };
      try {
        answer = await api<{ solver: Solver }>("PUT", "/api/settings/solver", { [name]: value });
      } catch (error) {
        if (endsSession(error)) fail(error);
        else if (!shown.current) fail(error);
        throw error;
      }
      const was = undo === undefined ? solverNow.current?.[name] : undefined;
      solverNow.current = answer.solver;
      setSolver(answer.solver);
      onChange();
      if (undo !== undefined) say({ text: `${what} is back to ${answer.solver[name]}.` });
      else if (was !== undefined && was !== answer.solver[name]) {
        say({ text: `${what} set to ${answer.solver[name]}.`, undo: () => void putBack(name, was, what) });
      } else say({ text: `${what} is ${answer.solver[name]}.` });
    });
    // The next waits for this one, answered or refused.
    queue.current = write.catch(() => undefined);
    return write;
  }

  function putBack<K extends keyof Solver>(name: K, value: Solver[K], what: string) {
    setNotice(null);
    set(name, value, what, value).catch((error) => setProblem(messageOf(error)));
  }

  function choose<K extends keyof Solver>(name: K, value: Solver[K], what: string) {
    setProblem(null);
    set(name, value, what).catch((error) => setProblem(messageOf(error)));
  }

  if (!solver || !limits) {
    return problem ? (
      <p className="setting-error" role="alert">
        {problem}{" "}
        <button type="button" className="link" onClick={() => setReads((count) => count + 1)}>
          Try again
        </button>
      </p>
    ) : (
      <p className="settings-kept muted">Loading…</p>
    );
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
        onChange={(value) => choose("step_minutes", value, "The time step")}
      />
      {/* Kept in sight at the bottom of the section however far it is scrolled. */}
      <div className="settings-notice">
        {problem && (
          <p className="setting-error" role="alert">
            {problem}
          </p>
        )}
        <p role="status" aria-live="polite">
          {notice?.text}
          {notice?.undo && (
            <button type="button" className="link" onClick={notice.undo}>
              Undo
            </button>
          )}
        </p>
      </div>
    </>
  );
}

// A refusal that means the user is signed out or no longer has a schedule
// channel: the page's to deal with, by asking them to sign in again.
const endsSession = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 401 || (error.status === 403 && !error.message.startsWith("Cross-origin")));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
