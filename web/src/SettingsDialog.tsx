import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { Close } from "./icons";

// The settings, in a window over the page, a section at a time. A change is
// made the moment it is chosen -- there is no Save: a number once it is typed
// and left, or Enter is pressed. Every section stays mounted, closed or not,
// so a change still being saved as the window closes -- a number left by
// clicking the close button -- is saved and answered rather than lost with
// it; a section that reads what it shows reads it again on each opening.

export interface SettingsSection {
  id: string;
  title: string;
  // Where what it sets is kept, said under its title.
  kept?: string;
  content: ReactNode;
}

export function SettingsDialog({
  open,
  sections,
  onClose,
}: {
  open: boolean;
  sections: SettingsSection[];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [chosen, setChosen] = useState(sections[0]?.id);
  const section = sections.find((candidate) => candidate.id === chosen) ?? sections[0];

  useEffect(() => {
    const box = dialog.current;
    if (!box) return;
    if (open && !box.open) box.showModal();
    else if (!open && box.open) box.close();
  }, [open]);

  return (
    <dialog id="settings-dialog" className="settings" ref={dialog} aria-labelledby="settings-title" onClose={onClose}>
      <div className="settings-head">
        <h2 id="settings-title">Settings</h2>
        <button
          type="button"
          className="ghost"
          title="Close"
          aria-label="Close the settings"
          onClick={() => dialog.current?.close()}
        >
          <Close />
        </button>
      </div>
      <div className="settings-main">
        {/* Only once there is more than one section to go between. */}
        {sections.length > 1 && (
          <nav className="settings-nav" aria-label="Sections of the settings">
            {sections.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className="ghost"
                aria-current={candidate.id === section?.id ? "page" : undefined}
                onClick={() => setChosen(candidate.id)}
              >
                {candidate.title}
              </button>
            ))}
          </nav>
        )}
        {sections.map((candidate) => (
          <section
            key={candidate.id}
            className="settings-section"
            hidden={candidate.id !== section?.id}
            aria-labelledby={`settings-section-${candidate.id}`}
          >
            <h3 id={`settings-section-${candidate.id}`}>{candidate.title}</h3>
            {candidate.kept && <p className="settings-kept muted">{candidate.kept}</p>}
            {candidate.content}
          </section>
        ))}
      </div>
    </dialog>
  );
}

// One setting that is on or off.
export function Switch({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const labelId = useId();
  const hintId = useId();
  // Clicked anywhere on its line it switches, but it is named by its label
  // alone: the hint is what describes it, not part of its name.
  return (
    <label className="setting">
      <span className="setting-text">
        <span id={labelId} className="setting-label">
          {label}
        </span>
        {hint && (
          <span id={hintId} className="setting-hint">
            {hint}
          </span>
        )}
      </span>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        aria-labelledby={labelId}
        aria-describedby={hint ? hintId : undefined}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

// One setting that is one of a few values, as the toolbar's buttons choose them.
export function Choice<V extends string | number>({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint?: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (value: V) => void;
}) {
  const labelId = useId();
  const hintId = useId();
  return (
    <div className="setting">
      <span className="setting-text">
        <span id={labelId} className="setting-label">
          {label}
        </span>
        {hint && (
          <span id={hintId} className="setting-hint">
            {hint}
          </span>
        )}
      </span>
      <span
        className="segmented"
        role="group"
        aria-labelledby={labelId}
        aria-describedby={hint ? hintId : undefined}
      >
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </span>
    </div>
  );
}

// One setting that is a number: made once it is typed and left, or Enter is
// pressed -- not at every keystroke, which would set 1 on the way to 14 --
// and Escape puts back what was typed. Being saved it is read-only rather
// than disabled: a disabled field loses the focus, which is a blur, which
// would save it again. What the server refuses is said under it, and the
// field goes back to what is set. Typed, it is sent even when it reads as
// what is shown, which another tab may have changed since.
export function NumberSetting({
  label,
  hint,
  value,
  min,
  max,
  step = 1,
  unit,
  onCommit,
}: {
  label: string;
  hint?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  onCommit: (value: number) => Promise<void>;
}) {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  // What is typed, while it is typed; then what is being saved; else what is set.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const committing = useRef(false);

  async function commit() {
    if (draft === null || committing.current) return;
    const typed = Number(draft);
    setDraft(null);
    if (draft.trim() === "" || !Number.isFinite(typed)) return;
    committing.current = true;
    setSaving(typed);
    try {
      await onCommit(typed);
      setError(null);
    } catch (refused) {
      setError(refused instanceof Error ? refused.message : String(refused));
    } finally {
      committing.current = false;
      setSaving(null);
    }
  }

  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") void commit();
    else if (event.key === "Escape" && draft !== null) {
      // Not the window's Escape: only what was typed goes.
      event.preventDefault();
      setDraft(null);
    }
  };

  return (
    <div className="setting">
      <span className="setting-text">
        <label htmlFor={inputId} className="setting-label">
          {label}
        </label>
        {hint && (
          <span id={hintId} className="setting-hint">
            {hint}
          </span>
        )}
        {error && (
          <span id={errorId} className="setting-error" role="alert">
            {error}
          </span>
        )}
      </span>
      <span className="setting-number">
        <input
          id={inputId}
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          step={step}
          value={draft ?? String(saving ?? value)}
          readOnly={saving !== null}
          aria-busy={saving !== null || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={[hint && hintId, error && errorId].filter(Boolean).join(" ") || undefined}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void commit()}
          onKeyDown={keys}
        />
        {/* There without a unit too, so the fields line up. */}
        <span className="setting-unit">{unit}</span>
      </span>
    </div>
  );
}
