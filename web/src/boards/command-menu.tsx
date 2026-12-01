/** The command menu (docs/specs/boards.md, "The command menu"): the one control beside the presence and the panel it
 * opens, which Ctrl+K and the desktop's launcher keys open too. One box searches three groups: the bricks the member
 * may place (`bricks.catalogue`, headed as the registry heads them), a few common actions, and the member's
 * conversations (Comms' rows, and Comms' search on request). A brick that needs a record asks for its id as a second
 * step in the same box. Under the list stands whatever else the page keeps out of its header (`children`: the open
 * conversation's rename, pin, archive and delete, this device's notifications). Whether it is open, what is typed
 * and which option is under the keys are this panel's own and are kept nowhere. */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { memberOperation } from '../data/operation';
import { newId } from '../data/id';
import { SHORTCUTS, keysOf, onMac, shortcutEngine } from '../shell/shortcuts';
import { threadPath, useAgentNames, useThreads } from './agents-data';
import { brickView } from './bricks';
import { searchFailed, searchNone, searchWords, ThreadLine, useThreadSearch } from './threads';
import type { Place } from './brick-kit';

/** One entry of `bricks.catalogue`, as much of it as the menu reads. `params` is the brick's JSON Schema (input). */
export interface CatalogueBrick { name: string; params: { type?: string; properties?: Record<string, { default?: unknown; pattern?: string }>; required?: string[] }; references: Record<string, string> }
/** A record the menu asks for before it places a brick: the parameter, the kind of record, and the shape loom holds it to. */
export interface Ask { name: string; kind: string; pattern?: string }

/** Whether a brick can be placed from the menu, and if so the records it asks for first, in the schema's order: a
 * brick is offered when each of its parameters is a record reference or has a default; it asks for each reference
 * its schema does not mark optional. Null for one it cannot fill (`file`, named by several parts together). */
export function offered(b: CatalogueBrick): Ask[] | null {
  const props = b.params?.properties;
  if (!props || b.params.type !== 'object') return null;
  const required = new Set(b.params.required ?? []);
  for (const [name, p] of Object.entries(props)) if (!Object.hasOwn(b.references, name) && !Object.hasOwn(p, 'default')) return null;
  return Object.entries(props).filter(([name]) => required.has(name) && Object.hasOwn(b.references, name))
    .map(([name, p]) => ({ name, kind: b.references[name], ...(p.pattern ? { pattern: p.pattern } : {}) }));
}

/** How well typed words match an option's words, case aside: 3 where one begins with them, 2 where a word inside
 * one does, 1 where one holds them anywhere, 0 for no match. Nothing typed matches everything, equally. */
export function score(typed: string, ...said: string[]): number {
  const q = typed.trim().toLowerCase();
  if (!q) return 1;
  let best = 0;
  for (const words of said) {
    const s = words.toLowerCase();
    for (let at = s.indexOf(q); at >= 0 && best < 3; at = s.indexOf(q, at + 1))
      best = Math.max(best, at === 0 ? 3 : /[\p{L}\p{N}]/u.test(s[at - 1]) ? 1 : 2);
  }
  return best;
}

/** How the second step asks for a record: its kind, and an example of the shape where loom's ids have a fixed one. */
const EXAMPLES: Record<string, string> = { ticket: 't-123', person: 'member:sam', change: 'github:owner/repo#12' };
export const askWords = (title: string, ask: Ask) => `${title}: ${ask.kind}${EXAMPLES[ask.kind] ? `, like ${EXAMPLES[ask.kind]}` : ' id'}`;
/** Whether what was typed has the shape the brick's schema holds the reference to. Loom checks it again. */
export const fits = (ask: Ask, value: string) => !!value && (!ask.pattern || new RegExp(ask.pattern).test(value));

/** What a refused or failed place says, in the menu: loom's words where they help, never a bare code. */
export function refusal(title: string, error: unknown): string {
  const e = error as { status?: unknown; reason?: unknown } | null;
  if (e?.status === 401 || e?.status === 403) return 'You can’t place bricks in this conversation.';
  if (typeof e?.reason === 'string' && /already on the board/.test(e.reason)) return `${title} is already on this board.`;
  if (typeof e?.reason === 'string' && e.reason) return e.reason;
  return 'That did not work. Try again.';
}

/** The catalogue, asked once a page, when the menu first opens. A failed asking is not kept: the next opening asks again. */
let asked: Promise<CatalogueBrick[]> | undefined;
/** Lets the next opening ask again, as a new page would: for the suites. */
export const forgetCatalogue = () => { asked = undefined; };
function useCatalogue(): CatalogueBrick[] | 'loading' | 'unavailable' {
  const [got, setGot] = useState<CatalogueBrick[] | 'loading' | 'unavailable'>('loading');
  useEffect(() => {
    let live = true;
    const asking = (asked ??= memberOperation<{ bricks: CatalogueBrick[] }>('bricks.catalogue', {}).then((v) => {
      if (!Array.isArray(v?.bricks)) throw new Error('No catalogue');
      return v.bricks;
    }));
    asking.then((bricks) => live && setGot(bricks), () => { if (asked === asking) asked = undefined; if (live) setGot('unavailable'); });
    return () => { live = false; };
  }, []);
  return got;
}

/** The desktop's launcher keys and Ctrl+K (shell/shortcuts.ts), read by its own engine: they open and close the menu. */
function useLauncherKeys(toggle: () => void) {
  const latest = useRef(toggle); latest.current = toggle;
  useEffect(() => {
    const engine = shortcutEngine({ toggleLauncher: () => latest.current(), apps: () => ({ order: [] }), show() {}, land() {} });
    const listen: [string, (e: never) => void, boolean][] = [['keydown', engine.keydown, true], ['keyup', engine.keyup, true], ['pointerdown', engine.pointerdown, true], ['blur', engine.away, false]];
    for (const [name, fn, capture] of listen) addEventListener(name, fn as EventListener, capture);
    return () => { for (const [name, fn, capture] of listen) removeEventListener(name, fn as EventListener, capture); };
  }, []);
}

export interface CommandMenuProps {
  thread: string;
  visit(path: string): void;
  /** Places a brick as a chip does: last on the open board on screen, or on a new board. Rejects as loom refused. */
  place(p: Place): Promise<unknown>;
  /** Closes the open board on screen, as its header's Close does; absent with no open board on screen. */
  closeBoard?(): void;
  children?: ReactNode;
}

/** The one control beside the presence, and the menu it opens. */
export function CommandMenu(props: CommandMenuProps) {
  const [open, setOpen] = useState(false);
  useLauncherKeys(() => setOpen((now) => !now));
  return (
    <>
      <button type="button" className="boards-threads-open" aria-haspopup="dialog" aria-expanded={open} aria-label="Command menu"
        title={'Bricks, actions and conversations · ' + keysOf(SHORTCUTS[0], onMac())} onClick={() => setOpen((now) => !now)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="13" cy="8" r="1.1" /></svg>
      </button>
      {open && <Menu {...props} close={() => setOpen(false)} />}
    </>
  );
}

type Group = 'bricks' | 'actions' | 'conversations';
const GROUPS: Record<Group, string> = { bricks: 'Bricks', actions: 'Actions', conversations: 'Conversations' };
/** One option: its words for matching, how it is drawn, and what choosing it does. A conversation is a link. */
interface Option { key: string; group: Group; score: number; draw: ReactNode; href?: string; choose(): void }
/** The second step: the brick, its name, the records it asks for, which one now, and those already given. */
interface Asking { brick: string; title: string; asks: Ask[]; at: number; values: Record<string, string>; typedBefore: string }

function Menu({ thread, visit, place, closeBoard, close, children }: CommandMenuProps & { close(): void }) {
  const threads = useThreads(), name = useAgentNames(), catalogue = useCatalogue();
  const [typed, setTyped] = useState(''), [at, setAt] = useState(0);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  // Comms' search, asked only when its option is chosen, for exactly what was typed then.
  const [searched, setSearched] = useState(''), found = useThreadSearch(searched);
  const searching = !asking && !!searched && searched === searchWords(typed);
  const box = useRef<HTMLInputElement>(null), fresh = useRef<Record<string, string>>({});
  const id = useId();
  // The keyboard goes to the box, and back where it was when the menu closes.
  useEffect(() => {
    const before = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null | undefined) : null;
    box.current?.focus?.();
    return () => { if (before && before !== document.body && before.isConnected) before.focus?.(); };
  }, []);

  const go = (to: string) => { visit(threadPath(to)); close(); };
  const run = async (what: () => Promise<unknown>, failed: (error: unknown) => string) => {
    if (busy) return;
    setBusy(true); setProblem('');
    try { await what(); close(); }
    catch (error) { setProblem(failed(error)); setBusy(false); }
  };
  /** A new thread with this agent, as Comms' "New" makes one. A retry asks for the same thread again. */
  const start = (agent: string) => run(async () => {
    const made = (fresh.current[agent] ??= 'th:' + newId());
    await memberOperation('comms.open', { agent, thread: made });
    delete fresh.current[agent]; visit(threadPath(made));
  }, () => 'Could not start the conversation. Try again.');
  const put = (brick: string, params: Record<string, string>) => {
    const title = brickView(brick).title(params);
    void run(() => place({ brick, params }), (error) => refusal(title, error));
  };
  const pick = (brick: string, title: string, asks: Ask[]) => {
    if (!asks.length) return put(brick, {});
    setAsking({ brick, title, asks, at: 0, values: {}, typedBefore: typed }); setTyped(''); setAt(0); setProblem('');
  };
  /** The second step takes one record; the last one taken places the brick. */
  const give = (value: string) => {
    if (!asking) return;
    const ask = asking.asks[asking.at];
    if (!fits(ask, value)) { setProblem(`That is not a ${ask.kind} id${EXAMPLES[ask.kind] ? `: one looks like ${EXAMPLES[ask.kind]}` : ''}.`); return; }
    const values = { ...asking.values, [ask.name]: value };
    if (asking.at + 1 < asking.asks.length) { setAsking({ ...asking, at: asking.at + 1, values }); setTyped(''); setAt(0); setProblem(''); return; }
    put(asking.brick, values);
  };
  const back = () => { if (!asking) return; setTyped(asking.typedBefore); setAsking(null); setAt(0); setProblem(''); };

  // What matches, worked out on each draw: a few hundred options at most, and nothing asked of loom.
  const groups = (() => {
    const options: Option[] = [];
    if (asking) {
      const ask = asking.asks[asking.at], value = typed.trim();
      if (value) options.push({ key: 'given', group: 'bricks', score: 9, draw: <><span>{asking.title}</span><small> {value}</small></>, choose: () => give(value) });
      // An agent is chosen from those the member may give work to; any other record is typed.
      if (ask.kind === 'agent') for (const agent of threads.agents) {
        const s = score(value, name(agent), agent);
        if (s && agent !== value) options.push({ key: 'agent:' + agent, group: 'bricks', score: s, draw: <><span>{name(agent)}</span><small> {agent}</small></>, choose: () => give(agent) });
      }
      return options.length ? [{ group: 'bricks' as Group, label: asking.title, options }] : [];
    }
    if (Array.isArray(catalogue)) for (const b of catalogue) {
      const asks = offered(b);
      if (!asks) continue;
      const title = brickView(b.name).title({}), s = score(typed, title, b.name);
      if (s) options.push({ key: 'brick:' + b.name, group: 'bricks', score: s, choose: () => pick(b.name, title, asks),
        draw: <><span>{title}</span>{asks.length > 0 && <small> asks for {asks.map((a) => `${/^[aeiou]/.test(a.kind) ? 'an' : 'a'} ${a.kind}`).join(' and ')}</small>}</> });
    }
    const action = (key: string, words: string, choose: () => void) => { const s = score(typed, words); if (s) options.push({ key, group: 'actions', score: s, draw: <span>{words}</span>, choose }); };
    action('approvals', 'Show pending approvals', () => put('approvals', { state: 'pending' }));
    action('needs', 'Show what needs me', () => put('inbox', { folder: 'needs' }));
    if (closeBoard) action('close', 'Close this board', () => { closeBoard(); close(); });
    if (threads.status === 'live') for (const agent of threads.agents) action('new:' + agent, `New conversation with ${name(agent)}`, () => void start(agent));
    const rows = searching ? (found.status === 'live' ? found.rows : []) : threads.rows;
    for (const t of rows) {
      // What Comms found is its answer to the words: it stands first, in Comms' order.
      const s = searching ? 4 : score(typed, t.title, name(t.agent));
      if (s) options.push({ key: 'thread:' + t.id, group: 'conversations', score: s, href: threadPath(t.id), choose: () => go(t.id),
        draw: <ThreadLine thread={t} name={name} /> });
    }
    const words = searchWords(typed);
    if (words && !searching && threads.status === 'live')
      options.push({ key: 'search', group: 'conversations', score: 0.5, draw: <span>Search all conversations for “{words}”</span>, choose: () => { setSearched(words); setAt(0); } });
    const order: Group[] = typed.trim() ? ['bricks', 'actions', 'conversations'] : ['conversations', 'actions', 'bricks'];
    const best = (g: Group) => Math.max(0, ...options.filter((o) => o.group === g).map((o) => o.score));
    return [...order].sort((a, b) => best(b) - best(a)).map((g) => ({ group: g, label: GROUPS[g],
      options: options.filter((o) => o.group === g).sort((a, b) => b.score - a.score) }))
      .filter((g) => g.options.length);
  })();

  const flat = groups.flatMap((g) => g.options), count = flat.length;
  const active = count ? Math.min(at, count - 1) : -1;
  const optionId = (o: Option) => `${id}-${o.key}`;
  useEffect(() => {
    const el = active >= 0 && typeof document !== 'undefined' ? document.getElementById?.(optionId(flat[active])) : null;
    el?.scrollIntoView?.({ block: 'nearest' });
  });

  const keys = (e: KeyboardEvent) => {
    // The box and the menu itself take the menu's keys. Anything else in the panel (a new title, its own buttons)
    // keeps its keys; Escape closes from anywhere in it.
    const target = e.target as { closest?(selector: string): unknown } | null;
    const other = e.target !== e.currentTarget && e.target !== box.current && target?.closest?.('input, textarea, button, a, label');
    if (e.key === 'Escape') { if (asking && !other) back(); else close(); }
    else if (other) return;
    else if (e.key === 'ArrowDown' && count) setAt((active + 1) % count);
    else if (e.key === 'ArrowUp' && count) setAt((active - 1 + count) % count);
    else if (e.key === 'Home' && count && (e.target !== box.current || !typed)) setAt(0);
    else if (e.key === 'End' && count && (e.target !== box.current || !typed)) setAt(count - 1);
    else if (e.key === 'Enter' && count) { if (!busy) flat[active].choose(); }
    else if (e.key === 'Enter' && asking) give(typed.trim());
    else if (e.key === 'Backspace' && asking && !typed) back();
    else return;
    e.preventDefault();
  };
  const follow = (e: MouseEvent, o: Option) => {
    if (o.href && (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
    e.preventDefault();
    if (!busy) o.choose();
  };
  const ask = asking?.asks[asking.at];
  const label = asking && ask ? askWords(asking.title, ask) : 'Search bricks, actions and conversations';
  let n = 0;
  return (
    <div className="boards-threads boards-command" role="dialog" aria-label="Command menu" tabIndex={-1} onKeyDown={keys}>
      <div className="boards-command-box">
        {asking && <button type="button" className="boards-command-back" aria-label="Back to everything" onClick={back}>‹</button>}
        <input ref={box} className="board-input" type="text" role="combobox" aria-label={label} placeholder={asking ? label + '…' : 'Bricks, actions, conversations…'}
          aria-expanded={count > 0} aria-controls={id + '-list'} aria-autocomplete="list" aria-activedescendant={active >= 0 ? optionId(flat[active]) : undefined}
          autoComplete="off" spellCheck={false} maxLength={200} value={typed} aria-busy={busy || undefined}
          onChange={(e) => { setTyped(e.target.value); setAt(0); setProblem(''); }} />
      </div>
      <div id={id + '-list'} role="listbox" aria-label={asking ? asking.title : 'Bricks, actions and conversations'} className="boards-command-list">
        {groups.map((g) => (
          <div key={g.group + g.label} role="group" aria-labelledby={`${id}-${g.group}`}>
            <div id={`${id}-${g.group}`} className="boards-command-group" aria-hidden="true">{g.label}</div>
            {g.options.map((o) => {
              const here = n++ === active;
              const shared = { id: optionId(o), role: 'option', 'aria-selected': here, 'data-active': here, onPointerEnter: () => setAt(flat.indexOf(o)), onClick: (e: MouseEvent) => follow(e, o) };
              return o.href
                ? <a key={o.key} href={o.href} tabIndex={-1} aria-current={o.href === threadPath(thread) ? 'page' : undefined} {...shared}>{o.draw}</a>
                : <div key={o.key} {...shared}>{o.draw}</div>;
            })}
          </div>
        ))}
      </div>
      {!asking && (catalogue === 'loading' || threads.status === 'loading') && <p role="status" className="board-note">Loading…</p>}
      {!asking && catalogue === 'unavailable' && <p className="board-note">Bricks are unavailable.</p>}
      {!asking && threads.status === 'unavailable' && <p className="board-note">Conversations are unavailable.</p>}
      {searching && found.status === 'loading' && <p role="status" className="board-note">Searching…</p>}
      {searching && found.status === 'unavailable' && <p className="board-note">{searchFailed}</p>}
      {searching && found.status === 'live' && !found.rows.length && <p className="board-note">{searchNone}</p>}
      {searching && found.more && <p className="board-note">More match than these; the rest are in Comms.</p>}
      {!searching && !typed.trim() && threads.more && !asking && <p className="board-note">Older conversations are in Comms.</p>}
      <p role="status" className="sr-only">{asking ? '' : count === 1 ? '1 result' : `${count} results`}</p>
      {problem && <p role="alert" className="board-problem">{problem}</p>}
      {children}
    </div>
  );
}
