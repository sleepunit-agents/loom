/** The kit's Menu as a list that floats (./brick-kit.tsx, Menu): shadcn's Select. Its own module, because the Select
 * and what it stands on are fetched with the first Menu drawn and not with the page. */
import { useEffect, useRef, useState } from 'react';
import type { MenuProps } from './brick-kit';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

export function MenuFloating<T extends string | number>({ label, value, options, onChange, disabled }: MenuProps<T>) {
  // A choice is known to the Select by its place in the list: a kit choice's own value may be the empty string
  // ("No project"), which a Select keeps for "nothing chosen".
  const at = options.findIndex((option) => option.value === value), chosen = options[at];
  // The list is drawn inside the page, whose tokens and type it wears, and not in the document's body.
  const box = useRef<HTMLDivElement>(null), [page, setPage] = useState<Element | null>(null);
  useEffect(() => setPage(box.current?.closest('.boards-page') ?? null), []);
  return (
    <div className="board-choice" ref={box}>
      <span className="board-choice-label">{label}</span>
      <Select value={chosen ? String(at) : ''} disabled={disabled} onValueChange={(next) => { const option = options[Number(next)]; if (option) onChange(option.value); }}>
        <SelectTrigger className="board-menu" aria-label={`${label}: ${chosen?.label ?? 'none'}`}><SelectValue placeholder="Choose" /></SelectTrigger>
        <SelectContent container={page} aria-label={label}>
          {options.map((option, index) => <SelectItem key={String(option.value)} value={String(index)}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}
