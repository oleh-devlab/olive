import { useRef, useState } from "react";

import { formatSeconds } from "./dates";
import { NumberSetting, Switch } from "./SettingsDialog";
import { type SettingsRead, SettingsLoading, SettingsNotice, useKeptSettings } from "./keptSettings";

// When the schedule is worked out again without being asked, as
// `/schedule_channel recalculation` sets it in Discord: kept on the server
// beside the user's channel, by the provider's rules, so every page and the
// bot go by the same. Recalculate, and Refresh under the Discord message,
// work it out whenever asked, whatever is set here.

export interface Recalculation {
  recalculate_on_change: boolean;
  recalculate_on_timer: boolean;
  recalculate_every_seconds: number;
}

interface Limits {
  recalculate_every_seconds: { min: number; max: number };
}

// As the page says them elsewhere: a switch on or off, a timer as the header says it.
const onOff = (value: unknown): string =>
  typeof value === "boolean" ? (value ? "on" : "off") : formatSeconds(Number(value));

export function RecalculationSettings({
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
  // Told of every change the server took: one turned on may work the schedule out now.
  onChange: () => void;
  // The page's own line, for what is said once the window is closed.
  notify: (text: string, undo?: () => void) => void;
  fail: (error: unknown) => void;
}) {
  const kept = useKeptSettings<Recalculation, Limits>({
    open,
    read,
    key: "recalculation",
    limitsKey: "recalculation_limits",
    path: "/api/settings/recalculation",
    onChange,
    notify,
    fail,
    show: onOff,
  });
  const { settings, limits, set, choose } = kept;
  // A switch shows what it was switched to while that is sent, rather than
  // stay as it was until the server answers; refused, it goes back.
  const [switching, setSwitching] = useState<Partial<Recalculation>>({});
  // Which flip of each switch is the latest: an earlier one answered lets go
  // of nothing a later one still shows, or a switch flipped twice in a row
  // would show the first answer before the second.
  const flips = useRef<Record<string, number>>({});
  function flip(name: "recalculate_on_change" | "recalculate_on_timer", on: boolean, what: string) {
    const mine = (flips.current[name] ?? 0) + 1;
    flips.current[name] = mine;
    setSwitching((now) => ({ ...now, [name]: on }));
    void choose(name, on, what).finally(() => {
      if (flips.current[name] !== mine) return;
      setSwitching((now) => {
        const rest = { ...now };
        delete rest[name];
        return rest;
      });
    });
  }

  if (!settings || !limits) return <SettingsLoading problem={kept.problem} retry={kept.retry} />;

  const timerOn = switching.recalculate_on_timer ?? settings.recalculate_on_timer;
  // The bot looks at the timers once every shortest timer, and one that is no
  // whole number of those comes round at the look nearest to it.
  const looks = formatSeconds(limits.recalculate_every_seconds.min);
  const every = `How long after the last calculation the timer works it out again, ${
    timerOn ? "however that one came about" : "once it is on"
  }. The bot looks at the timers every ${looks}, so a time that is not a whole number of those comes round at the nearest look.`;

  return (
    <>
      <Switch
        label="After changes"
        hint="As soon as a task, routine or time block is saved — here, in Discord or by the assistant — or a solver setting is changed. Off, the schedule stays as it was, marked as changed since, until it is recalculated."
        checked={switching.recalculate_on_change ?? settings.recalculate_on_change}
        onChange={(on) => flip("recalculate_on_change", on, "Recalculating after changes")}
      />
      <Switch
        label="On a timer"
        hint="When the bot starts, and then every so often, so the schedule keeps starting from now. Off, it is not worked out after the bot restarts until it is asked for — or, with After changes on, until something changes."
        checked={timerOn}
        onChange={(on) => flip("recalculate_on_timer", on, "Recalculating on a timer")}
      />
      <NumberSetting
        label="Every"
        hint={every}
        value={settings.recalculate_every_seconds}
        min={limits.recalculate_every_seconds.min}
        max={limits.recalculate_every_seconds.max}
        unit="s"
        onCommit={(value) => set("recalculate_every_seconds", value, "The timer")}
      />
      <SettingsNotice notice={kept.notice} problem={kept.problem} retry={kept.retryRead} />
    </>
  );
}
