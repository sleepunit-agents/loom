/** The kit's controls as they were before they stood on shadcn (development only; ./kit.tsx draws them beside the
 * kit's own): plain elements under the kit's class names, styled by the rules ../board-kit.css keeps for markup
 * written by hand. Some bricks still write this markup themselves (`className="board-action"`, `board-input`,
 * `board-seg`, `board-state`), so this file is also the measure of whether a hand-written control and a kit one
 * still look the same. Same names and same props as ../brick-kit.tsx; nothing here ships. */
import { useId, useState, type ReactNode } from 'react';
import type { Place, Tone } from '../brick-kit';

export const Note = ({ children }: { children: ReactNode }) => <p className="board-note">{children}</p>;
export const Problem = ({ children }: { children: ReactNode }) => (children ? <p role="alert" className="board-problem">{children}</p> : null);
export const Loading = () => <p role="status" className="board-note">Loading…</p>;
export const State = ({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) => (
  <span className="board-state" data-tone={tone}>{typeof children === 'string' ? children.replaceAll('_', ' ') : children}</span>
);
export function Fold({ title, open, onToggle, children }: { title: string; open: boolean; onToggle(): void; children?: ReactNode }) {
  return <section className="board-section"><h3><button type="button" className="board-fold" aria-expanded={open} onClick={onToggle}>{title}</button></h3>{open && children}</section>;
}
type ActionProps = { kind?: 'primary' | 'plain' | 'quiet' | 'danger'; children: ReactNode; disabled?: boolean; onClick?(): void; submit?: boolean; pressed?: boolean; label?: string };
export const Action = ({ kind = 'plain', children, disabled, onClick, submit, pressed, label }: ActionProps) => (
  <button type={submit ? 'submit' : 'button'} className="board-action" data-kind={kind} disabled={disabled} aria-pressed={pressed} aria-label={label} onClick={onClick}>{children}</button>
);
export function Asking({ yes, no = 'Cancel', kind = 'danger', onYes, onNo, disabled, busy, label, children }: {
  yes: string; no?: string; kind?: 'danger' | 'primary' | 'plain'; onYes(): void; onNo(): void; disabled?: boolean; busy?: boolean; label?: string; children?: ReactNode;
}) {
  return (
    <div className="board-confirm" role="group" aria-label={label}>
      {children && <p>{children}</p>}
      <Action kind={kind} disabled={disabled || busy} onClick={onYes}>{yes}</Action>
      <Action kind="quiet" disabled={disabled} onClick={onNo}>{no}</Action>
    </div>
  );
}
export function Field({ label, value, onChange, long, disabled, placeholder, type, autoFocus }: { label: string; value: string; onChange(value: string): void; long?: boolean; disabled?: boolean; placeholder?: string; type?: string; autoFocus?: boolean }) {
  const Control = long ? 'textarea' : 'input';
  return (
    <label className="board-field">
      <span>{label}</span>
      <Control className="board-input" aria-label={label} value={value} disabled={disabled} placeholder={placeholder} autoFocus={autoFocus} {...(long ? { rows: 2 } : { type })} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
type Option<T> = { value: T; label: string };
export function Segmented<T extends string | number>({ label, value, options, onChange, disabled, bare }: { label: string; value: T; options: readonly Option<T>[]; onChange(value: T): void; disabled?: boolean; bare?: boolean }) {
  return (
    <div className="board-choice" role="group" aria-label={label}>
      {!bare && <span className="board-choice-label">{label}</span>}
      <span className="board-seg">
        {options.map((option) => (
          <button type="button" key={String(option.value)} aria-pressed={option.value === value} disabled={disabled} onClick={() => onChange(option.value)}>{option.label}</button>
        ))}
      </span>
    </div>
  );
}
export function Menu<T extends string | number>({ label, value, options, onChange, disabled }: { label: string; value: T; options: readonly Option<T>[]; onChange(value: T): void; disabled?: boolean }) {
  const [open, setOpen] = useState(false), list = useId();
  const chosen = options.find((option) => option.value === value);
  return (
    <div className="board-choice" data-open={open}>
      <span className="board-choice-label">{label}</span>
      <button type="button" className="board-menu" aria-haspopup="listbox" aria-expanded={open} aria-controls={list} aria-label={`${label}: ${chosen?.label ?? 'none'}`} disabled={disabled} onClick={() => setOpen(!open)}>
        <span>{chosen?.label ?? 'Choose'}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
      </button>
      {open && (
        <div className="board-menu-list" id={list} role="listbox" aria-label={label}>
          {options.map((option) => (
            <button type="button" role="option" key={String(option.value)} aria-selected={option.value === value} onClick={() => { setOpen(false); onChange(option.value); }}>{option.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
export function Chip({ place, children }: { place: Place; children: ReactNode }) {
  return (
    <button type="button" className="board-chip" data-place={JSON.stringify(place)}>
      <i aria-hidden="true" />
      {children}
    </button>
  );
}
