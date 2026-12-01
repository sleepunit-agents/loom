/** The command menu (docs/specs/boards.md, "The command menu"): the one control beside the presence and the panel it
 * opens, which Ctrl+K and the desktop's launcher keys open too: shadcn's Command (cmdk) in its CommandDialog, at the
 * middle of the page over a dimmed overlay. One box searches three groups: the bricks the member
 * may place (`bricks.catalogue`, headed as the registry heads them), a few common actions, and the member's
 * conversations (Comms' rows, and Comms' search on request). A brick that needs a record asks for its id as a second
 * step in the same box. Under the list stands whatever else the page keeps out of its header (`children`: the open
 * conversation's rename, pin, archive and delete, this device's notifications). Whether it is open, what is typed
 * and which option is under the keys are this panel's own and are kept nowhere. */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { memberOperation } from '../data/operation';
import { newId } from '../data/id';
import { SHORTCUTS, keysOf, onMac, shortcutEngine } from '../shell/shortcuts';
import { threadPath, useAgentNames, useThreads } from './agents-data';
import { brickView } from './bricks';
import { searchFailed, searchNone, searchWords, ThreadLine, useThreadSearch } from './threads';
import type { Place } from './brick-kit';
import { personPlace } from './people-place';
import { useDirectory, useMenuSearch, useQuiet } from './command-search';
import { knowledgePageRef, recordRef, ticketRef } from '../../../src/core/boards/refs';
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from './ui/command';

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
  // The dialog is drawn inside the page, whose tokens it wears, and not in the document's body. Its top stays put
  // near the top of the page as Spotlight's does, so the box does not move while what matches grows and shrinks.
  const dots = useRef<HTMLButtonElement>(null), [page, setPage] = useState<Element | null>(null);
  useEffect(() => setPage(dots.current?.closest?.('.boards-page') ?? null), []);
  // Escape in the second step goes back a step; the dialog asks the menu first.
  const escape = useRef<() => boolean>(() => false);
  const before = useRef<HTMLElement | null>(null);
  return (
    <>
      <button ref={dots} type="button" className="boards-threads-open" aria-haspopup="dialog" aria-expanded={open} aria-label="Command menu"
        title={'Bricks, actions and conversations · ' + keysOf(SHORTCUTS[0], onMac())} onClick={() => setOpen((now) => !now)}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.1" /><circle cx="8" cy="8" r="1.1" /><circle cx="13" cy="8" r="1.1" /></svg>
      </button>
      <CommandDialog open={open} onOpenChange={setOpen} container={page} className="boards-command top-[max(14dvh,4rem)] translate-y-0 sm:max-w-xl"
        contentProps={{
          // A part of the panel with its own Escape (Notifications, `data-own-escape`) closes itself first; in the
          // second step Escape goes back a step. Otherwise it closes the menu.
          onEscapeKeyDown: (e) => { if ((e.target as Element | null)?.closest?.('[data-own-escape]') || escape.current()) e.preventDefault(); },
          // Closing gives the keyboard back to where it was when the menu opened (the dots are not the dialog's own
          // trigger, so Radix alone would leave it on the page's body).
          onOpenAutoFocus: () => { before.current = document.activeElement as HTMLElement | null; },
          onCloseAutoFocus: (e) => { e.preventDefault(); const was = before.current; before.current = null; if (was && was !== document.body && was.isConnected) was.focus(); },
        }}>
        <Menu {...props} close={() => setOpen(false)} escape={escape} />
      </CommandDialog>
    </>
  );
}

type Group = 'bricks' | 'actions' | 'people' | 'tickets' | 'projects' | 'knowledge' | 'conversations';
const GROUPS: Record<Group, string> = { bricks: 'Bricks', actions: 'Actions', people: 'People', tickets: 'Tickets', projects: 'Projects', knowledge: 'Knowledge', conversations: 'Conversations' };
/** At most this many people stand in the menu at once; the rest are in the People brick. */
const PEOPLE = 8;
/** One option: its words for matching, how it is drawn, and what choosing it does. A conversation is a link. */
interface Option { key: string; group: Group; score: number; draw: ReactNode; href?: string; choose(): void }
/** The second step: the brick, its name, the records it asks for, which one now, and those already given. */
interface Asking { brick: string; title: string; asks: Ask[]; at: number; values: Record<string, string>; typedBefore: string }

function Menu({ thread, visit, place, closeBoard, close, escape, children }: CommandMenuProps & { close(): void; escape: { current: () => boolean } }) {
  const threads = useThreads(), name = useAgentNames(), catalogue = useCatalogue();
  const [typed, setTyped] = useState(''), [chosen, setChosen] = useState('');
  // Whether the option cmdk moves to now is the member's doing (a key that moves, or the pointer), not cmdk's own pick.
  const steering = useRef(false);
  // Cleared once the event's dispatch is over (the next task), not by a microtask, which a browser may run between
  // React's capture handler and cmdk's own.
  const steer = () => { steering.current = true; setTimeout(() => { steering.current = false; }, 0); };
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  // Comms' search, asked only when its option is chosen, for exactly what was typed then.
  const [searched, setSearched] = useState(''), found = useThreadSearch(searched);
  // People's directory (memoryPeople), asked only once something is typed in the first step, and matched here by
  // name: the same one read the People brick makes, and nothing about what was typed is sent.
  // Once asked in an opening it stays asked, so clearing the box or a second step does not read it again.
  const [people, setPeople] = useState(false);
  if (!people && typed.trim() && !asking) setPeople(true);
  const directory = useDirectory(people);
  // Tickets, projects and knowledge pages, asked of loom once the typing rests (./command-search.ts).
  const quiet = useQuiet(asking ? '' : typed), sought = useMenuSearch(quiet);
  const searching = !asking && !!searched && searched === searchWords(typed);
  const fresh = useRef<Record<string, string>>({});
  // cmdk 1.1.1 works out the box's active descendant before it draws the option it has just moved to, so after the
  // menu opens, and after each change of what is typed, the box names no option or the one before. The menu says the
  // option cmdk drew as selected instead, whenever that changes.
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const at = input.current, within = list.current;
    if (!at || !within || typeof MutationObserver === 'undefined') return;
    const say = () => {
      const on = within.querySelector('[cmdk-item][aria-selected="true"]')?.id;
      for (const el of [at, within]) if (on) el.setAttribute('aria-activedescendant', on); else el.removeAttribute('aria-activedescendant');
    };
    say();
    const watch = new MutationObserver(say);
    watch.observe(within, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected'] });
    return () => watch.disconnect();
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
  const retype = (value: string) => { setTyped(value); setChosen(''); setProblem(''); };
  const pick = (brick: string, title: string, asks: Ask[]) => {
    if (!asks.length) return put(brick, {});
    setAsking({ brick, title, asks, at: 0, values: {}, typedBefore: typed }); retype('');
  };
  /** The second step takes one record; the last one taken places the brick. */
  const give = (value: string) => {
    if (!asking) return;
    const ask = asking.asks[asking.at];
    if (!fits(ask, value)) { setProblem(`That is not a ${ask.kind} id${EXAMPLES[ask.kind] ? `: one looks like ${EXAMPLES[ask.kind]}` : ''}.`); return; }
    const values = { ...asking.values, [ask.name]: value };
    if (asking.at + 1 < asking.asks.length) { setAsking({ ...asking, at: asking.at + 1, values }); retype(''); return; }
    put(asking.brick, values);
  };
  const back = () => { if (!asking) return false; const before = asking.typedBefore; setAsking(null); retype(before); return true; };
  escape.current = back;

  // What matches, worked out on each draw: a few hundred options at most, and nothing asked of loom. The ranking is
  // the menu's own (`score`), so cmdk is told not to filter; cmdk keeps the option under the keys, and puts it on the
  // first option whenever what is typed changes or the one it was on is gone.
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
    if (typed.trim() && !asking && directory.status === 'live' && directory.value) {
      const people: Option[] = [];
      for (const p of directory.value) {
        const place = personPlace(p), s = place && score(typed, p.name, p.slug);
        if (!place || !s) continue;
        const what = p.kind === 'agent' ? 'agent' : p.ownership ? 'member' : 'person', about = (p.card?.summary ?? '').trim();
        people.push({ key: 'person:' + p.kind + ':' + p.slug, group: 'people', score: s, choose: () => put(place.brick, place.params as Record<string, string>),
          draw: <><span>{p.name}</span><small> {what}{about && ` · ${about.length > 60 ? about.slice(0, 59) + '…' : about}`}</small></> });
      }
      options.push(...people.sort((a, b) => b.score - a.score).slice(0, PEOPLE));
    }
    // What loom found for the words: it matched them already, so each stands at least as a match anywhere.
    if (typed.trim()) {
      const at = (words: string[]) => Math.max(1, score(typed, ...words));
      for (const t of sought.tickets.rows) if (ticketRef.test(t.id)) options.push({ key: 'ticket:' + t.id, group: 'tickets', score: at([t.id, t.title]),
        choose: () => put('ticket', { ticket: t.id }),
        draw: <><span>{t.title}</span><small> {t.id} · {t.type === 'task' ? '' : t.type + ' · '}{t.status.replace('_', ' ')}{t.project ? ` · ${t.project}` : ''}</small></> });
      for (const p of sought.projects.rows) if (recordRef.test(p.id)) options.push({ key: 'project:' + p.id, group: 'projects', score: at([p.name, p.id]),
        choose: () => put('project', { project: p.id }),
        draw: <><span>{p.name}</span><small> project{p.lifecycle && p.lifecycle !== 'active' ? ` · ${p.lifecycle}` : ''}</small></> });
      for (const g of sought.pages.rows) if (knowledgePageRef.test(g.slug)) options.push({ key: 'page:' + g.slug, group: 'knowledge', score: at([g.title, g.slug, g.domain ?? '']),
          choose: () => put('knowledge-page', { page: g.slug }),
          draw: <><span>{g.title}</span>{g.domain && <small> {g.domain}</small>}</> });
    }
    const rows = searching ? (found.status === 'live' ? found.rows : []) : threads.rows;
    for (const t of rows) {
      // What Comms found is its answer to the words: it stands first, in Comms' order.
      const s = searching ? 4 : score(typed, t.title, name(t.agent));
      if (s) options.push({ key: 'thread:' + t.id, group: 'conversations', score: s, href: threadPath(t.id), choose: () => go(t.id),
        draw: <ThreadLine thread={t} name={name} /> });
    }
    const words = searchWords(typed);
    if (words && !searching && threads.status === 'live')
      options.push({ key: 'search', group: 'conversations', score: 0.5, draw: <span>Search all conversations for “{words}”</span>, choose: () => setSearched(words) });
    const order: Group[] = typed.trim() ? ['bricks', 'actions', 'people', 'tickets', 'projects', 'knowledge', 'conversations'] : ['conversations', 'actions', 'bricks'];
    const best = (g: Group) => Math.max(0, ...options.filter((o) => o.group === g).map((o) => o.score));
    return [...order].sort((a, b) => best(b) - best(a)).map((g) => ({ group: g, label: GROUPS[g],
      options: options.filter((o) => o.group === g).sort((a, b) => b.score - a.score) }))
      .filter((g) => g.options.length);
  })();

  const flat = groups.flatMap((g) => g.options), count = flat.length;
  // Whether an answer that could add options is still coming: then neither the empty line nor a count of none is said.
  const pending = catalogue === 'loading' || threads.status === 'loading' || (searching && found.status === 'loading')
    || (!asking && !!typed.trim() && (quiet !== typed.trim() || directory.status === 'loading' || [sought.tickets, sought.projects, sought.pages].some((f) => f.status === 'loading')));
  // The option under the keys: the first until the member moves, then the one they moved to for as long as it is
  // drawn, whatever arrives above it (conversations or what loom found coming in after the menu opened). What was
  // typed changing starts again from the first. cmdk's own picks are not the member's and are not kept.
  const first = flat[0]?.key ?? '';
  const held = !!chosen && flat.some((o) => o.key === chosen);
  // A choice whose option has gone is forgotten, so the option coming back later does not take the keys back.
  if (chosen && !held) setChosen('');
  const current = held ? chosen : first;
  const choose = (o: Option) => { if (!busy) o.choose(); };
  // The box keeps two keys of the second step: Enter with nothing listed gives what was typed (and hears why it does
  // not fit), and Backspace in an empty box goes back.
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && asking && !count) { e.preventDefault(); give(typed.trim()); }
    else if (e.key === 'Backspace' && asking && !typed) { e.preventDefault(); back(); }
  };
  // A modified click on a conversation is the browser's; a plain one is the menu's, chosen by cmdk's select.
  const follow = (e: MouseEvent) => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) e.stopPropagation(); else e.preventDefault(); };
  const ask = asking?.asks[asking.at];
  const label = asking && ask ? askWords(asking.title, ask) : 'Search bricks, actions, people, tickets, projects, knowledge and conversations';
  return (
    <>
      <Command shouldFilter={false} loop vimBindings={false} label={label} value={current} onValueChange={(key) => { if (steering.current) setChosen(key); }}
        onKeyDownCapture={(e) => { if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(e.key)) steer(); }} onPointerMoveCapture={steer}>
        <CommandInput ref={input} aria-label={label} placeholder={asking ? label + '…' : 'Search everything…'} value={typed} onValueChange={retype}
          maxLength={200} spellCheck={false} aria-busy={busy || undefined} onKeyDown={keys}
          before={asking && <button type="button" className="boards-command-back" aria-label="Back to everything" onClick={() => back()}
            // Enter and Space on Back are Back's own: cmdk's keys would choose the option under them instead.
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}>‹</button>} />
        <CommandList ref={list} label={asking ? asking.title : 'Bricks, actions, people, tickets, projects, knowledge and conversations'}>
          {!asking && !searching && typed.trim() && !pending && <CommandEmpty>Nothing matches “{typed.trim()}”.</CommandEmpty>}
          {groups.map((g, i) => (
            <Fragment key={g.group + g.label}>
              {i > 0 && <CommandSeparator />}
              <CommandGroup heading={g.label}>
                {g.options.map((o) => (
                  <CommandItem key={o.key} value={o.key} onSelect={() => choose(o)}>
                    {o.href
                      ? <a href={o.href} tabIndex={-1} aria-current={o.href === threadPath(thread) ? 'page' : undefined} onClick={follow} className="boards-command-link">{o.draw}</a>
                      : o.draw}
                  </CommandItem>
                ))}
              </CommandGroup>
            </Fragment>
          ))}
        </CommandList>
      </Command>
      {!asking && (catalogue === 'loading' || threads.status === 'loading') && <p role="status" className="board-note">Loading…</p>}
      {!asking && catalogue === 'unavailable' && <p className="board-note">Bricks are unavailable.</p>}
      {!asking && threads.status === 'unavailable' && <p className="board-note">Conversations are unavailable.</p>}
      {searching && found.status === 'loading' && <p role="status" className="board-note">Searching…</p>}
      {searching && found.status === 'unavailable' && <p className="board-note">{searchFailed}</p>}
      {searching && found.status === 'live' && !found.rows.length && <p className="board-note">{searchNone}</p>}
      {searching && found.more && <p className="board-note">More match than these; the rest are in Comms.</p>}
      {!searching && !typed.trim() && threads.more && !asking && <p className="board-note">Older conversations are in Comms.</p>}
      <p role="status" className="sr-only">{!count && pending ? '' : count === 1 ? '1 result' : `${count} results`}</p>
      {problem && <p role="alert" className="board-problem">{problem}</p>}
      {/* What the panel held before, under the menu and outside cmdk's keys: this conversation's own controls, notifications. */}
      {children}
    </>
  );
}
