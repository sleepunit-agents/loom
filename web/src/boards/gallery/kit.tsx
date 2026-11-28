/** The kit sheet (development only): one piece of the bricks' kit drawn three ways with the same props, on the same
 * tokens, inside a placement of the side and the primary widths:
 *
 *   before   plain elements under the kit's class names: the kit before it stood on shadcn (./kit-before.tsx)
 *   now      the kit (../brick-kit.tsx)
 *   stock    shadcn's own component as shadcn ships it (./kit-stock.tsx)
 *
 * `?kit` draws every piece, `?kit=action,field` those. Each scene is drawn at rest and once for each state a still
 * can hold (hover, focus-visible, pressed or open); a drawing says what must be done to it in `data-do`, and
 * web/scripts/kit-diff.mjs does it, photographs the three and counts the pixels between them. */
import { useRef, useState, type ReactNode } from 'react';
import * as Now from '../brick-kit';
import * as Before from './kit-before';
import * as Stock from './kit-stock';

type Kit = typeof Before;
/** What the photographer does to a drawing before the picture: to the control of these words (its text or its
 * `aria-label`), or to the first element `css` finds. */
type Do = { act: 'hover' | 'focus' | 'click'; text?: string; css?: string };
type Scene = { name: string; draw(K: Kit): ReactNode; states?: Record<string, Do>; /** Room under the drawing, for what opens over it. */ room?: number; forms?: readonly Width[] };
type Piece = { piece: string; /** What shadcn calls it. */ shadcn: string; scenes: Scene[] };
type Width = 'side' | 'primary';
const widths: Record<Width, number> = { side: 320, primary: 700 };
const impls = { before: Before, now: Now, stock: Stock } as const;

function Held<T>({ first, children }: { first: T; children(value: T, set: (value: T) => void): ReactNode }) {
  const [value, set] = useState(first);
  return <>{children(value, set)}</>;
}
const nothing = () => {};
const place = { brick: 'ticket', params: { ticket: 't-3' } };
const volumes = [{ value: 'quiet', label: 'Quietly' }, { value: 'normal', label: 'Normally' }, { value: 'loud', label: 'Loudly' }] as const;
const projects = [{ value: '', label: 'No project' }, { value: 'garden', label: 'Garden' }, { value: 'kitchen', label: 'Kitchen refit' }, { value: 'school', label: 'School run and the after-school clubs' }];

export const pieces: Piece[] = [
  { piece: 'action', shadcn: 'Button', scenes: [
    { name: 'kinds', draw: (K) => <div className="board-actions"><K.Action kind="primary">Save changes</K.Action><K.Action>Edit</K.Action><K.Action kind="quiet">Later</K.Action><K.Action kind="danger">Delete this ticket</K.Action></div>,
      states: { 'hover-primary': { act: 'hover', text: 'Save changes' }, 'hover-plain': { act: 'hover', text: 'Edit' }, 'hover-quiet': { act: 'hover', text: 'Later' }, 'hover-danger': { act: 'hover', text: 'Delete this ticket' }, 'focus-plain': { act: 'focus', text: 'Edit' }, 'focus-primary': { act: 'focus', text: 'Save changes' } } },
    { name: 'disabled', draw: (K) => <div className="board-actions"><K.Action kind="primary" disabled>Save changes</K.Action><K.Action disabled>Edit</K.Action><K.Action kind="quiet" disabled>Later</K.Action><K.Action kind="danger" disabled>Delete this ticket</K.Action></div> },
    { name: 'pressed', draw: (K) => <div className="board-actions"><K.Action pressed>Mine</K.Action><K.Action pressed={false}>Everyone’s</K.Action></div> },
    { name: 'long', forms: ['side'], draw: (K) => <div className="board-actions"><K.Action>Open the conversation with an unread reply from the agent that asked</K.Action><K.Action kind="quiet">Not now</K.Action></div> },
    { name: 'in-a-row', draw: (K) => <Now.Rows><Now.Row title="Laptop key" meta="Added 3 March" end={<K.Action kind="quiet">Remove…</K.Action>} /><Now.Row title="Phone" meta="Added 9 April" end={<K.Action>Sign out</K.Action>} /></Now.Rows> },
  ] },
  { piece: 'field', shadcn: 'Input, Textarea', scenes: [
    { name: 'words', draw: (K) => <div className="board-form"><Held first="Water the raised beds">{(v, set) => <K.Field label="Title" value={v} onChange={set} />}</Held><Held first="">{(v, set) => <K.Field label="Why it is closed" placeholder="Why is it closed?" value={v} onChange={set} />}</Held></div>,
      states: { hover: { act: 'hover', css: 'input' }, focus: { act: 'focus', css: 'input' } } },
    { name: 'long', draw: (K) => <div className="board-form"><Held first={'The hose reaches the first two beds.\nThe third needs the can.'}>{(v, set) => <K.Field long label="Description" value={v} onChange={set} />}</Held><Held first="">{(v, set) => <K.Field long label="Notes" placeholder="Anything the agent should know" value={v} onChange={set} />}</Held></div>,
      states: { focus: { act: 'focus', css: 'textarea' } } },
    { name: 'disabled', draw: (K) => <div className="board-form"><K.Field disabled label="Title" value="Water the raised beds" onChange={nothing} /><K.Field long disabled label="Description" value="The hose reaches the first two beds." onChange={nothing} /></div> },
  ] },
  { piece: 'segmented', shadcn: 'ToggleGroup', scenes: [
    { name: 'choice', draw: (K) => <Held first={'normal' as string}>{(v, set) => <K.Segmented label="Notify" value={v} options={volumes} onChange={set} />}</Held>,
      states: { hover: { act: 'hover', text: 'Quietly' }, 'hover-chosen': { act: 'hover', text: 'Normally' }, focus: { act: 'focus', text: 'Normally' }, chosen: { act: 'click', text: 'Loudly' } } },
    { name: 'disabled', draw: (K) => <K.Segmented disabled label="Notify" value="normal" options={volumes} onChange={nothing} /> },
    { name: 'bare', draw: (K) => <K.Segmented bare label="Annotation type" value="note" options={[{ value: 'note', label: 'Note' }, { value: 'correction', label: 'Correction' }, { value: 'question', label: 'Question' }]} onChange={nothing} /> },
    { name: 'many', forms: ['side'], draw: (K) => <K.Segmented label="Person" value="sam" options={['Alex', 'Sam', 'Robin', 'Jo', 'Charlie', 'Morgan'].map((label) => ({ value: label.toLowerCase(), label }))} onChange={nothing} /> },
  ] },
  { piece: 'menu', shadcn: 'Select (stock drawn: DropdownMenu)', scenes: [
    { name: 'choice', room: 190, draw: (K) => <Held first="garden">{(v, set) => <K.Menu label="Project" value={v} options={projects} onChange={set} />}</Held>,
      states: { hover: { act: 'hover', css: '.board-menu, [data-slot=button]' }, focus: { act: 'focus', css: '.board-menu, [data-slot=button]' }, open: { act: 'click', css: '.board-menu, [data-slot=button]' } } },
    { name: 'disabled', draw: (K) => <K.Menu disabled label="Project" value="garden" options={projects} onChange={nothing} /> },
  ] },
  // Menu's three uses, each with what stands under it in its brick, closed and open: `before` opens in place and
  // pushes that down, `now` floats over it.
  { piece: 'menu-uses', shadcn: 'Select', scenes: [
    { name: 'household-token-for', room: 330, draw: (K) => <div className="board-form"><K.Segmented label="For" value="agent" options={[{ value: 'member', label: 'A member' }, { value: 'agent', label: 'An agent' }, { value: 'machine', label: 'A machine' }]} onChange={nothing} /><Held first="fern">{(v, set) => <K.Menu label="Agent" value={v} options={[{ value: 'art', label: 'Art' }, { value: 'fern', label: 'Fern' }, { value: 'moss', label: 'Moss' }, { value: 'reed', label: 'Reed' }]} onChange={set} />}</Held><K.Field label="Expires (optional ISO time)" value="" onChange={nothing} /><K.Note>The board is told this token's label and kind, never its value.</K.Note></div>,
      states: { open: { act: 'click', css: '.board-menu, [data-slot=button]:has(svg)' } } },
    { name: 'work-project', room: 330, draw: (K) => <div className="board-form"><K.Segmented label="Priority" value="2" options={['P0', 'P1', 'P2', 'P3'].map((label, i) => ({ value: String(i), label }))} onChange={nothing} /><Held first="">{(v, set) => <K.Menu label="Project" value={v} options={projects} onChange={set} />}</Held><div className="board-actions"><K.Action kind="primary">File ticket</K.Action><K.Action kind="quiet">Cancel</K.Action></div></div>,
      states: { open: { act: 'click', css: '.board-menu, [data-slot=button]:has(svg)' } } },
    { name: 'trend-tickets', room: 330, draw: (K) => <><Now.Lead>14 open at the start · 9 open at the end</Now.Lead><Held first="closed">{(v, set) => <K.Menu label="Tickets" value={v} options={[{ value: 'start', label: 'Open at the start · 14' }, { value: 'opened', label: 'Opened · 6' }, { value: 'closed', label: 'Closed · 11' }, { value: 'end', label: 'Open at the end · 9' }]} onChange={set} />}</Held><Now.Section title="Closed" count={11}><Now.Rows><Now.Row title="Mend the gate latch" end={<K.State tone="good">done</K.State>} /><Now.Row title="Order the seed potatoes" end={<K.State tone="good">done</K.State>} /></Now.Rows></Now.Section></>,
      states: { open: { act: 'click', css: '.board-menu, [data-slot=button]:has(svg)' } } },
  ] },
  { piece: 'fold', shadcn: 'Collapsible', scenes: [
    { name: 'section', draw: (K) => <Held first={false}>{(open, set) => <K.Fold title="Backlog history" open={open} onToggle={() => set(!open)}><Now.Rows><Now.Row title="Opened by Alex" end={<Now.State tone="good">done</Now.State>} /><Now.Row title="Moved to Garden" /></Now.Rows></K.Fold>}</Held>,
      states: { hover: { act: 'hover', text: 'Backlog history' }, focus: { act: 'focus', text: 'Backlog history' }, open: { act: 'click', text: 'Backlog history' } } },
  ] },
  { piece: 'asking', shadcn: 'AlertDialog', scenes: [
    { name: 'danger', draw: (K) => <K.Asking yes="Delete this ticket" onYes={nothing} onNo={nothing}>Its comments and history go with it. This cannot be undone.</K.Asking>, states: { 'hover-yes': { act: 'hover', text: 'Delete this ticket' }, 'focus-no': { act: 'focus', text: 'Cancel' } } },
    { name: 'busy', draw: (K) => <K.Asking busy yes="Stop this session" onYes={nothing} onNo={nothing}>The agent stops where it is.</K.Asking> },
    { name: 'primary', draw: (K) => <K.Asking kind="primary" yes="Allow always" no="Not now" onYes={nothing} onNo={nothing} /> },
  ] },
  { piece: 'state', shadcn: 'Badge', scenes: [
    { name: 'tones', draw: (K) => <div className="board-meta">{(['neutral', 'working', 'waiting', 'good', 'bad', 'muted'] as const).map((tone) => <K.State key={tone} tone={tone}>{tone === 'waiting' ? 'needs_you' : tone}</K.State>)}</div> },
    { name: 'in-a-row', draw: (K) => <Now.Rows><Now.Row title="Water the raised beds" meta="Garden" end={<K.State tone="working">in_progress</K.State>} /><Now.Row title="Order the seed potatoes" end={<K.State tone="good">done</K.State>} /></Now.Rows> },
  ] },
  { piece: 'chip', shadcn: 'Badge (as a button)', scenes: [
    { name: 'references', draw: (K) => <div className="board-meta"><K.Chip place={place}><span className="font-mono">t-3</span></K.Chip><K.Chip place={place}>fern</K.Chip><K.Chip place={place}>How the raised beds are watered through a dry spell</K.Chip></div>,
      states: { hover: { act: 'hover', text: 'fern' }, focus: { act: 'focus', text: 'fern' } } },
  ] },
  { piece: 'problem', shadcn: 'Alert', scenes: [
    { name: 'lines', draw: (K) => <><K.Problem>Could not save. Try again.</K.Problem><K.Note>3 tickets, 1 waiting on you.</K.Note></> },
  ] },
  { piece: 'loading', shadcn: 'Skeleton', scenes: [
    { name: 'line', draw: (K) => <K.Loading /> },
  ] },
];

function Drawing({ shot, impl, scene, width, todo }: { shot: string; impl: keyof typeof impls; scene: Scene; width: Width; todo?: Do }) {
  const box = useRef<HTMLDivElement>(null);
  return (
    <figure data-kit-shot={shot} data-impl={impl} data-do={todo ? JSON.stringify(todo) : undefined}>
      <figcaption>{impl === 'stock' ? 'stock shadcn' : impl === 'now' ? 'the kit now' : 'before'}</figcaption>
      <div className="kit-box" ref={box} style={{ width: widths[width], minHeight: scene.room }}>
        <article className="board-placement" data-form={width}><div>
          <Stock.PopoverRoom.Provider value={box}>{scene.draw(impls[impl] as Kit)}</Stock.PopoverRoom.Provider>
        </div></article>
      </div>
    </figure>
  );
}

export function KitSheet({ only }: { only: string[] }) {
  return (
    <>
      {pieces.filter((p) => !only.length || only.includes(p.piece)).map((p) => (
        <section key={p.piece} className="gallery-group kit-piece" data-kit-piece={p.piece}>
          <h1>{p.piece} <small>shadcn: {p.shadcn}</small></h1>
          {p.scenes.flatMap((scene) => (scene.forms ?? (['side', 'primary'] as const)).flatMap((width) => [['rest', undefined] as const, ...Object.entries(scene.states ?? {})].map(([state, todo]) => {
            const shot = `${p.piece}.${scene.name}.${width}.${state}`;
            return (
              <div key={shot} className="kit-shot">
                <h2>{scene.name} · {width} · {state}</h2>
                <div className="gallery-scene">{(['before', 'now', 'stock'] as const).map((impl) => <Drawing key={impl} shot={shot} impl={impl} scene={scene} width={width} todo={todo} />)}</div>
              </div>
            );
          })))}
        </section>
      ))}
    </>
  );
}
