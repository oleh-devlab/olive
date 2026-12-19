import { type FormEvent, useEffect, useRef, useState } from "react";

import { localToday, storedDate } from "./dates";
import type { Folder, Routine, Task } from "./types";

// Each dialog opens when it is given an item and reports back once, when it
// closes: with what was entered, or null when it was cancelled.
//
// Cancel is an ordinary button, not a submit one: Enter in a field submits
// through the form's first submit button, and with Cancel first that was a
// click on Cancel -- what was typed went nowhere, and nothing said so.

export function SpendDialog({ task, onDone }: { task: Task | null; onDone: (minutes: number | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const minutes = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!task || !dialog.current || !minutes.current) return;
    minutes.current.value = "";
    dialog.current.returnValue = "";
    dialog.current.showModal();
  }, [task]);

  return (
    <dialog
      id="spend-dialog"
      ref={dialog}
      onClose={() => {
        const value = Number(minutes.current?.value);
        const ok = dialog.current?.returnValue === "ok" && Number.isInteger(value) && value > 0;
        onDone(ok ? value : null);
      }}
    >
      <form method="dialog">
        <p>
          How many minutes did you spend on “<span id="spend-name">{task?.name}</span>”?
        </p>
        <input id="spend-minutes" ref={minutes} type="number" min={1} step={1} inputMode="numeric" required />
        <div className="dialog-actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button type="submit" value="ok" className="primary">
            Save
          </button>
        </div>
      </form>
    </dialog>
  );
}

// A folder to name: a new one, or one being renamed.
export type Naming = { folder: Folder | null };

export function FolderDialog({
  naming,
  maxLength,
  save,
  onClose,
}: {
  naming: Naming | null;
  // What the server takes, as the task listing says.
  maxLength?: number;
  // Null once the name is saved; else what it was refused for. The server
  // is what knows a name is taken, so the dialog stays open over the name as
  // typed and says why, rather than closing first and losing it.
  save: (name: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const [refused, setRefused] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!naming || !dialog.current || !name.current) return;
    name.current.value = naming.folder?.name ?? "";
    dialog.current.showModal();
    name.current.select();
  }, [naming]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    const why = await save(name.current?.value ?? "");
    setSaving(false);
    // Closed meanwhile -- a second Escape is not kept from closing it -- the
    // answer is for no dialog: not for the next one opened.
    if (!dialog.current?.open) return;
    if (why === null) dialog.current.close();
    else setRefused(why);
  }

  return (
    <dialog
      id="folder-dialog"
      ref={dialog}
      aria-describedby="folder-refused"
      // While the server has the name, the dialog stays: its answer is said here.
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
      onClose={() => {
        setRefused("");
        onClose();
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <p>{naming?.folder ? `Rename the folder “${naming.folder.name}” to:` : "Name the new folder:"}</p>
        <input
          id="folder-name"
          ref={name}
          type="text"
          maxLength={maxLength}
          required
          readOnly={saving}
          aria-invalid={refused ? true : undefined}
          onInput={() => setRefused("")}
        />
        <p id="folder-refused" className="dialog-refused error" role="alert">
          {refused}
        </p>
        <div className="dialog-actions">
          <button type="button" disabled={saving} onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {naming?.folder ? "Rename" : "Create"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

// A routine to skip, from its row or from its entry in the calendar: the
// entry's day is offered first, as Discord's buttons under each day skip it
// up to that day -- or today, for a day already begun or one gone by.
export interface Skipping {
  routine: Pick<Routine, "id" | "name">;
  day?: string;
}

export function SkipDialog({ skipping, onDone }: { skipping: Skipping | null; onDone: (resumeAfter: string | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const until = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!skipping || !dialog.current || !until.current) return;
    const today = localToday();
    until.current.min = today;
    until.current.value = skipping.day && skipping.day > today ? skipping.day : today;
    dialog.current.returnValue = "";
    dialog.current.showModal();
  }, [skipping]);

  return (
    <dialog
      id="skip-dialog"
      ref={dialog}
      onClose={() => {
        const resumeAfter = storedDate(until.current?.value ?? "");
        onDone(dialog.current?.returnValue === "ok" ? resumeAfter : null);
      }}
    >
      <form method="dialog">
        <p>
          Skip “<span id="skip-name">{skipping?.routine.name}</span>” up to and including:
        </p>
        <input id="skip-until" ref={until} type="date" required />
        <div className="dialog-actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button type="submit" value="ok" className="primary">
            Skip
          </button>
        </div>
      </form>
    </dialog>
  );
}
