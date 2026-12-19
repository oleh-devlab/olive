import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "./api";

// Settings kept on the server beside the user's channel, a group of them read
// from GET /api/settings under `key` and set one at a time through `path`,
// which answers with the whole group as it is then: the solver's, and when
// the schedule is recalculated on its own. Each group's section of the
// window works the same way, so it is written once, here.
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
// all the sections -- on each opening of the window, and on coming back to the
// tab with it open, since another tab, or Discord, may have changed them meanwhile.
export interface SettingsRead {
  data: Record<string, unknown> | null;
  // Why reading them failed, if it did.
  problem: string | null;
  retry: () => void;
  // Told of every change a section sent, once it is answered, taken or not:
  // a read sent before is answered with what the server held before it, and
  // may well be answered after it.
  wrote: () => void;
}

export function useSettingsRead(open: boolean, fail: (error: unknown) => void): SettingsRead {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  // How many changes were answered: a read sent before one of them is
  // dropped, since it may hold what the change replaced. What it would have
  // brought from another tab is read again on the next opening.
  const writes = useRef(0);

  useEffect(() => {
    if (!open) return;
    let current = true;
    const sentAfter = writes.current;
    const stale = () => !current || writes.current !== sentAfter;
    api<Record<string, unknown>>("GET", "/api/settings").then(
      (answer) => {
        if (stale()) return;
        setData(answer);
        setProblem(null);
      },
      (error) => {
        if (stale()) return;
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

  return {
    data,
    problem,
    retry: () => setReads((count) => count + 1),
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
  // Where the group is in GET /api/settings, and where its limits are.
  key: string;
  limitsKey: string;
  // Where one of them is set, answered with the group under `key`.
  path: string;
  // Told of every change the server took: the schedule may have to be read again.
  onChange: () => void;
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
  const limits = (read.data?.[limitsKey] as L | undefined) ?? null;
  const [notice, setNotice] = useState<Notice | null>(null);
  // A choice refused, which no field of its own can say -- over the read it
  // was made after, like what was written; else why reading them failed.
  const [refused, setRefused] = useState<{ over: SettingsRead["data"]; text: string } | null>(null);
  const refusal = refused && refused.over === read.data ? refused.text : null;
  const problem = refusal ?? read.problem;
  // The read the writes are made over, for an answer that comes after a newer read.
  const readNow = useRef(read.data);
  useEffect(() => {
    readNow.current = read.data;
  }, [read.data]);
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
      onChange();
      if (undo !== undefined) say({ text: `${what} is back to ${show(now[name])}.` });
      else if (was !== undefined && was !== now[name]) {
        say({ text: `${what} set to ${show(now[name])}.`, undo: () => void putBack(name, was, what) });
      } else say({ text: `${what} is ${show(now[name])}.` });
    });
    // The next waits for this one, answered or refused.
    queue.current = write.catch(() => undefined);
    return write;
  }

  const refuse = (error: unknown) => setRefused({ over: readNow.current, text: messageOf(error) });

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

  // Try again is for a read that failed; a refusal is answered by choosing again.
  const retryRead = refusal === null && read.problem ? read.retry : undefined;
  return { settings, limits, notice, problem, retryRead, set, choose, retry: read.retry };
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

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
