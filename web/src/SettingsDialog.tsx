import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { Close } from "./icons";

// The settings, in a window over the page, a section at a time. A change is
// made the moment it is chosen -- there is no Save -- since each one here is
// what a button on the page does already, and goes where that button's does.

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
        {section && (
          <section className="settings-section" aria-labelledby={`settings-section-${section.id}`}>
            <h3 id={`settings-section-${section.id}`}>{section.title}</h3>
            {section.kept && <p className="settings-kept muted">{section.kept}</p>}
            {section.content}
          </section>
        )}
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
  const hintId = useId();
  return (
    <label className="setting">
      <span className="setting-text">
        <span className="setting-label">{label}</span>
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
