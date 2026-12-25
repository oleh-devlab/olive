import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "./api";

// Settings kept on the server beside the user's channel, a group of them read
// from GET /api/settings under `key` and set one at a time through `path`,
// which answers with the whole group as it is then: the solver's, when the
// schedule is recalculated on its own, and how the page shows things. Each
// group's section of the window works the same way, so it is written once, here.
//
// Changes are written one after another, in the order they were made -- a
// second sent before the first is answered could be answered first, and the
// page would show what the server no longer holds. What is said of them is
// said in the window while it is open, and on the page's own line once it is
// closed: a number left by clicking the close button is saved after the
// window has gone. A refusal that ends the session goes to the page, which
// then asks the user to sign in again.

type Notice = { text: string; undo?: () => void };

// GET /api/settings as last read: every group in one answer, read once for
// all the sections and the page itself -- once signed in, since the page goes
// by some of them with the window closed; on each opening of the window
// (`again`); and on coming back to the tab, since another tab, or Discord, may
// have changed them meanwhile.
export interface SettingsRead {
  data: Record<string, unknown> | null;
  // Why reading them failed, if it did.
  problem: string | null;
  // How many times they were asked for: on an opening, on coming back to the
  // tab, by Try again -- not one read again for a change that crossed it.
  asked: number;
  // Asks for them on an opening, which starts with nothing said of a read
  // that failed before it, perhaps with the window closed.
  again: () => void;
  // Try again: what went wrong stays said until this one is answered.
  retry: () => void;
  // Told of every change a section sent, once it is answered, taken or not:
  // a read sent before is answered with what the server held before it, and
  // may well be answered after it.
  wrote: () => void;
}

export function useSettingsRead(signedIn: boolean, fail: (error: unknown) => void): SettingsRead {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  // How many changes were answered: a read sent before one of them is
  // dropped, since it may hold what the change replaced, and sent again,
  // since it may as well hold what another tab or Discord changed.
  const writes = useRef(0);
  const [crossed, setCrossed] = useState(0);

  useEffect(() => {
    if (!signedIn) return;
    let current = true;
    const sentAfter = writes.current;
    // Whether an answer is not to be shown: a newer read was sent, or a change crossed it.
    const dropped = () => {
      if (!current) return true;
      if (writes.current === sentAfter) return false;
      setCrossed((count) => count + 1);
      return true;
    };
    api<Record<string, unknown>>("GET", "/api/settings").then(
      (answer) => {
        if (dropped()) return;
        setData(answer);
        setProblem(null);
      },
      (error) => {
        if (dropped()) return;
        if (endsSession(error)) fail(error);
        else setProblem(`The settings could not be read: ${messageOf(error)}`);
      },
    );
    return () => {
      current = false;
    };
  }, [signedIn, asked, crossed, fail]);
  useEffect(() => {
    if (!signedIn) return;
    const again = () => {
      if (document.visibilityState === "visible") setAsked((count) => count + 1);
    };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, [signedIn]);

  return {
    data,
    problem,
    asked,
    again: () => {
      setProblem(null);
      setAsked((count) => count + 1);
    },
    retry: () => setAsked((count) => count + 1),
    wrote: () => {
      writes.current += 1;
    },
  };
}

export interface KeptSettingsOptions<S> {
  // Whether the window is open, for where what is answered is said.
  open: boolean;
  // The settings as read for every section (`useSettingsRead`).
  read: SettingsRead;
  // Where the group is in GET /api/settings, and where its limits are, if it has any.
  key: string;
  limitsKey?: string;
  // Where one of them is set, answered with the group under `key`.
  path: string;
  // Told of every change the server took, for a group the schedule goes by: it may have to be read again.
  onChange?: () => void;
  // The page's own line, for what is said once the window is closed.
  notify: (text: string, undo?: () => void) => void;
  fail: (error: unknown) => void;
  // A value as the line under them says it.
  show?: (value: S[keyof S]) => string;
}

export function useKeptSettings<S extends object, L>({
  open,
  read,
  key,
  limitsKey,
  path,
  onChange,
  notify,
  fail,
  show = String,
}: KeptSettingsOptions<S>) {
  // What a write was answered with, over the read it was made after: a newer
  // read is what the server holds since, and shows instead.
  const [written, setWritten] = useState<{ over: SettingsRead["data"]; value: S } | null>(null);
  const settings =
    written && written.over === read.data ? written.value : ((read.data?.[key] as S | undefined) ?? null);
  const limits = ((limitsKey && read.data?.[limitsKey]) as L | undefined) || null;
  const [notice, setNotice] = useState<Notice | null>(null);
  // A choice refused, which no field of its own can say, until they are asked
  // for anew -- not merely read again, as they are when a read crossed that
  // very choice; else why reading them failed.
  const [refused, setRefused] = useState<{ asked: number; text: string } | null>(null);
  const refusal = refused && refused.asked === read.asked ? refused.text : null;
  const problem = refusal ?? read.problem;
  // The read the writes are made over, for an answer that comes after a newer read.
  const readNow = useRef(read.data);
  useEffect(() => {
    readNow.current = read.data;
  }, [read.data]);
  const askedNow = useRef(read.asked);
  useEffect(() => {
    askedNow.current = read.asked;
  }, [read.asked]);
  // The last change written, which the next one waits for.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // Whether the window is open, for what is answered after a change was sent.
  const shown = useRef(open);
  useEffect(() => {
    shown.current = open;
  }, [open]);

  // What they are as last answered, for a change written after another to
  // know what it changed from.
  const settingsNow = useRef<S | null>(null);
  useEffect(() => {
    settingsNow.current = settings;
  }, [settings]);

  // Says what was done: in the window while it is open, else on the page. One
  // saying only what an Undo did is said beside an Undo still offered.
  function say(next: Notice) {
    if (!shown.current) return notify(next.text, next.undo);
    setNotice((current) => (!next.undo && current?.undo ? { ...current, text: `${next.text} ${current.text}` } : next));
  }

  // Sets one, after whatever was set before it is answered. Refused, it
  // throws, for a number's field to say why under it.
  function set<K extends keyof S>(name: K, value: S[K], what: string, undo?: S[K]): Promise<void> {
    const write = queue.current.then(async () => {
      let answer: Record<string, S>;
      try {
        answer = await api<Record<string, S>>("PUT", path, { [name]: value });
      } catch (error) {
        read.wrote();
        if (endsSession(error)) fail(error);
        else if (!shown.current) fail(error);
        throw error;
      }
      read.wrote();
      const now = answer[key];
      const was = undo === undefined ? settingsNow.current?.[name] : undefined;
      settingsNow.current = now;
      setWritten({ over: readNow.current, value: now });
      onChange?.();
      if (undo !== undefined) say({ text: `${what} is back to ${show(now[name])}.` });
      else if (was !== undefined && was !== now[name]) {
        say({ text: `${what} set to ${show(now[name])}.`, undo: () => void putBack(name, was, what) });
      } else say({ text: `${what} is ${show(now[name])}.` });
    });
    // The next waits for this one, answered or refused.
    queue.current = write.catch(() => undefined);
    return write;
  }

  const refuse = (error: unknown) => setRefused({ asked: askedNow.current, text: messageOf(error) });

  function putBack<K extends keyof S>(name: K, value: S[K], what: string) {
    setNotice(null);
    set(name, value, what, value).catch(refuse);
  }

  // One chosen rather than typed, whose refusal no field of its own can say.
  // Settled once answered, taken or refused.
  function choose<K extends keyof S>(name: K, value: S[K], what: string): Promise<void> {
    setRefused(null);
    return set(name, value, what).catch(refuse);
  }

  // A switch shows what it was switched to while that is sent, rather than
  // stay as it was until the server answers; refused, it goes back.
  const [switching, setSwitching] = useState<Partial<S>>({});
  // Which flip of each switch is the latest: an earlier one answered lets go
  // of nothing a later one still shows, or a switch flipped twice in a row
  // would show the first answer before the second.
  const flips = useRef<Partial<Record<keyof S, number>>>({});
  function flip<K extends keyof S>(name: K, on: S[K], what: string) {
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

  // Try again is for a read that failed; a refusal is answered by choosing again.
  const retryRead = refusal === null && read.problem ? read.retry : undefined;
  return { settings, limits, notice, problem, retryRead, set, choose, switching, flip, retry: read.retry };
}

// What a section shows until its settings are read: that they are being read,
// or why they could not be, with a way to try again.
export function SettingsLoading({ problem, retry }: { problem: string | null; retry: () => void }) {
  return problem ? (
    <p className="setting-error" role="alert">
      {problem}{" "}
      <button type="button" className="link" onClick={retry}>
        Try again
      </button>
    </p>
  ) : (
    <p className="settings-kept muted">Loading…</p>
  );
}

// What was done, and what was refused that no field can say, kept in sight at
// the bottom of the section however far it is scrolled.
export function SettingsNotice({
  notice,
  problem,
  retry,
}: {
  notice: Notice | null;
  problem: string | null;
  retry?: () => void;
}) {
  return (
    <div className="settings-notice">
      {problem && (
        <p className="setting-error" role="alert">
          {problem}
          {retry && (
            <>
              {" "}
              <button type="button" className="link" onClick={retry}>
                Try again
              </button>
            </>
          )}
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
  );
}

// A refusal that means the user is signed out or no longer has a schedule
// channel: the page's to deal with, by asking them to sign in again.
const endsSession = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 401 || (error.status === 403 && !error.message.startsWith("Cross-origin")));

// A switch as the line under it says it.
export const onOff = (on: boolean): string => (on ? "on" : "off");

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
