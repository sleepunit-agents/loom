/** shadcn's own components as shadcn ships them (the new-york style's classes, unchanged), under the kit's names and
 * props (development only; ./kit.tsx draws them beside the kit's own). This is the measure of how far the kit's look
 * is from a shadcn example pasted in as it is: nothing here is adjusted to the page beyond the page's tokens.
 * Button, Input, Textarea and Collapsible are the chat's own copies (../../pair/ui); the rest are written out here,
 * because the page ships no stock copy of them. Nothing here ships. */
import { createContext, useContext, useState, type ReactNode, type RefObject } from 'react';
import * as CollapsiblePrimitive from '@radix-ui/react-collapsible';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group';
import { CircleAlert, CircleIcon, ChevronDown, ChevronsUpDown } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from '../../pair/ui/button';
import { Input } from '../../pair/ui/input';
import { Textarea } from '../../pair/ui/textarea';
import type { Place, Tone } from '../brick-kit';

/** Where a stock popover is drawn: inside the drawing, so a photograph of the drawing holds it. */
export const PopoverRoom = createContext<RefObject<HTMLElement | null> | null>(null);

const Label = ({ children }: { children: ReactNode }) => <span className="flex items-center gap-2 text-sm leading-none font-medium select-none">{children}</span>;
export const Note = ({ children }: { children: ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;
/** Alert, `destructive`. */
export const Problem = ({ children }: { children: ReactNode }) => (children ? (
  <div role="alert" data-slot="alert" className="relative grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-lg border bg-card px-4 py-3 text-sm text-destructive has-[>svg]:grid-cols-[calc(var(--spacing)*4)_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current">
    <CircleAlert />
    <div data-slot="alert-description" className="col-start-2 grid justify-items-start gap-1 text-sm text-destructive/90 [&_p]:leading-relaxed">{children}</div>
  </div>
) : null);
/** Skeleton: three lines of it. */
export const Loading = () => (
  <div role="status" aria-label="Loading" className="grid gap-2">
    {['w-3/4', 'w-full', 'w-1/2'].map((width) => <div key={width} data-slot="skeleton" className={cn('h-4 animate-pulse rounded-md bg-accent', width)} />)}
  </div>
);
const badge = 'inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50';
/** Badge: `secondary`, and `destructive` for a bad state. shadcn's badge has no tones. */
export const State = ({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) => (
  <span data-slot="badge" className={cn(badge, tone === 'bad' ? 'bg-destructive text-white' : tone === 'muted' ? 'border-border text-foreground' : 'bg-secondary text-secondary-foreground')}>{typeof children === 'string' ? children.replaceAll('_', ' ') : children}</span>
);
/** Badge, `outline`, as a button. */
export const Chip = ({ place, children }: { place: Place; children: ReactNode }) => (
  <button type="button" data-slot="badge" data-place={JSON.stringify(place)} className={cn(badge, 'border-border text-foreground hover:bg-accent hover:text-accent-foreground')}>{children}</button>
);
/** Collapsible, as shadcn's own example draws it: a title beside a ghost icon button. */
export function Fold({ title, open, onToggle, children }: { title: string; open: boolean; onToggle(): void; children?: ReactNode }) {
  return (
    <CollapsiblePrimitive.Root data-slot="collapsible" open={open} onOpenChange={onToggle} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4">
        <h4 className="text-sm font-semibold">{title}</h4>
        <CollapsiblePrimitive.Trigger asChild><Button variant="ghost" size="icon-sm" aria-label={title}><ChevronsUpDown /></Button></CollapsiblePrimitive.Trigger>
      </div>
      <CollapsiblePrimitive.Content data-slot="collapsible-content">{children}</CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
type ActionProps = { kind?: 'primary' | 'plain' | 'quiet' | 'danger'; children: ReactNode; disabled?: boolean; onClick?(): void; submit?: boolean; pressed?: boolean; label?: string };
const variants = { primary: 'default', plain: 'outline', quiet: 'ghost', danger: 'destructive' } as const;
/** Button, `sm`: default, outline, ghost, destructive. */
export const Action = ({ kind = 'plain', children, disabled, onClick, submit, pressed, label }: ActionProps) => (
  <Button type={submit ? 'submit' : 'button'} variant={variants[kind]} size="sm" disabled={disabled} aria-pressed={pressed} aria-label={label} onClick={onClick}>{children}</Button>
);
/** AlertDialog's content, drawn where the question is asked. The real one is a modal over the whole page, which a
 * drawing of one brick cannot hold; this is its box, its words and its two buttons. */
export function Asking({ yes, no = 'Cancel', kind = 'danger', onYes, onNo, disabled, busy, label, children }: {
  yes: string; no?: string; kind?: 'danger' | 'primary' | 'plain'; onYes(): void; onNo(): void; disabled?: boolean; busy?: boolean; label?: string; children?: ReactNode;
}) {
  return (
    <div role="alertdialog" aria-label={label ?? yes} data-slot="alert-dialog-content" className="grid w-full gap-4 rounded-lg border bg-background p-6 shadow-lg">
      <div className="flex flex-col gap-2 text-left"><h2 className="text-lg font-semibold">{yes}?</h2>{children && <p className="text-sm text-muted-foreground">{children}</p>}</div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" disabled={disabled} onClick={onNo}>{no}</Button>
        <Button variant={kind === 'danger' ? 'destructive' : 'default'} disabled={disabled || busy} onClick={onYes}>{yes}</Button>
      </div>
    </div>
  );
}
/** Label over Input or Textarea. */
export function Field({ label, value, onChange, long, disabled, placeholder, type }: { label: string; value: string; onChange(value: string): void; long?: boolean; disabled?: boolean; placeholder?: string; type?: string; autoFocus?: boolean }) {
  return (
    <label className="grid gap-2">
      <Label>{label}</Label>
      {long ? <Textarea aria-label={label} value={value} disabled={disabled} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
        : <Input aria-label={label} type={type} value={value} disabled={disabled} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />}
    </label>
  );
}
type Option<T> = { value: T; label: string };
const toggle = 'inline-flex h-8 min-w-8 items-center justify-center gap-2 border border-input bg-transparent px-1.5 text-sm font-medium whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=on]:bg-accent data-[state=on]:text-accent-foreground';
/** ToggleGroup, `single`, `outline`, `sm`. */
export function Segmented<T extends string | number>({ label, value, options, onChange, disabled, bare }: { label: string; value: T; options: readonly Option<T>[]; onChange(value: T): void; disabled?: boolean; bare?: boolean }) {
  return (
    <div className="grid gap-2">
      {!bare && <Label>{label}</Label>}
      <ToggleGroupPrimitive.Root type="single" aria-label={label} data-slot="toggle-group" data-variant="outline" value={String(value)} disabled={disabled} className="group/toggle-group flex w-fit items-center rounded-md shadow-xs"
        onValueChange={(next) => { const option = options.find((o) => String(o.value) === next); if (option) onChange(option.value); }}>
        {options.map((option) => (
          <ToggleGroupPrimitive.Item key={String(option.value)} value={String(option.value)} data-slot="toggle-group-item" className={cn(toggle, 'min-w-0 flex-1 shrink-0 rounded-none border-l-0 shadow-none first:rounded-l-md first:border-l last:rounded-r-md focus:z-10 focus-visible:z-10')}>{option.label}</ToggleGroupPrimitive.Item>
        ))}
      </ToggleGroupPrimitive.Root>
    </div>
  );
}
/** DropdownMenu with a radio group, behind an outline Button. Its list floats over the page. */
export function Menu<T extends string | number>({ label, value, options, onChange, disabled }: { label: string; value: T; options: readonly Option<T>[]; onChange(value: T): void; disabled?: boolean }) {
  const room = useContext(PopoverRoom), [open, setOpen] = useState(false);
  const chosen = options.find((option) => option.value === value);
  return (
    <div className="grid justify-items-start gap-2">
      <Label>{label}</Label>
      <DropdownMenuPrimitive.Root open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuPrimitive.Trigger asChild disabled={disabled}><Button variant="outline" size="sm" aria-label={`${label}: ${chosen?.label ?? 'none'}`}>{chosen?.label ?? 'Choose'}<ChevronDown /></Button></DropdownMenuPrimitive.Trigger>
        <DropdownMenuPrimitive.Portal container={room?.current}>
          <DropdownMenuPrimitive.Content data-slot="dropdown-menu-content" align="start" sideOffset={4} className="z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8rem] overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
            <DropdownMenuPrimitive.RadioGroup value={String(value)} onValueChange={(next) => { const option = options.find((o) => String(o.value) === next); if (option) onChange(option.value); }}>
              {options.map((option) => (
                <DropdownMenuPrimitive.RadioItem key={String(option.value)} value={String(option.value)} data-slot="dropdown-menu-radio-item" className="relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground">
                  <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center"><DropdownMenuPrimitive.ItemIndicator><CircleIcon className="size-2 fill-current" /></DropdownMenuPrimitive.ItemIndicator></span>
                  {option.label}
                </DropdownMenuPrimitive.RadioItem>
              ))}
            </DropdownMenuPrimitive.RadioGroup>
          </DropdownMenuPrimitive.Content>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Root>
    </div>
  );
}
