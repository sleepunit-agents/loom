/** What the boards page draws and calls (docs/specs/boards.md, "The page" and "A restart"). There is no browser
 * here: the page is drawn by the test renderer, with the data hook, the operations, the conversation and the
 * window's own objects (location, history, storage) faked. The bricks are the real ones. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';

type Answer = { status: string; data?: unknown };
const f = vi.hoisted(() => {
  const f = {
    listeners: new Set<() => void>(), version: 0,
    status: 'live', boards: [] as unknown[], answers: {} as Record<string, { status: string; data?: unknown }>,
    op: vi.fn(), build: vi.fn(), reload: vi.fn(), stored: vi.fn(), went: [] as string[],
    /** What was brought into view and given the keyboard: the element's type and its class or place on the board. */ focused: [] as [string, string][], scrolled: [] as [string, string][],
    /** What this browser's local and session storage hold: the composer's draft is the one thing the page keeps. */
    local: new Map<string, string>(), session: new Map<string, string>(),
    /** Loom's door as the page's writes reach it, and the page asking for its bricks' data now. */ door: vi.fn(), asked: vi.fn(),
    area: { w: 1200, h: 800 },
    /** The page's motion is reduced: nothing slides. */ reduced: true,
    /** How many mounted hooks hold each query open, by its name. */ open: new Map<string, number>(),
    /** Stands in for a DOM element a click lands on. */
    Element: class { constructor(readonly found: Record<string, unknown>) {} closest(selector: string) { return this.found[selector] ?? null; } },
  };
  const g = globalThis as Record<string, any>;
  // Each write is told to `stored` with the storage it went to.
  const store = (area: 'local' | 'session') => ({
    get length() { return f[area].size; }, key: (i: number) => [...f[area].keys()][i] ?? null,
    getItem: (key: string) => f[area].get(key) ?? null,
    setItem: (key: string, value: string) => { f.stored(area, key, value); f[area].set(key, String(value)); },
    removeItem: (key: string) => { f[area].delete(key); }, clear: () => f[area].clear(),
  });
  g.document = { getElementById: () => null };
  g.location = { pathname: '/app/boards', search: '', hash: '', reload: f.reload };
  const go = (_state: unknown, _title: string, path: string) => { f.went.push(path); g.location.pathname = path; };
  g.history = { pushState: go, replaceState: go };
  g.localStorage = store('local'); g.sessionStorage = store('session');
  g.Element = f.Element;
  g.ResizeObserver = class { observe() {} disconnect() {} };
  g.requestAnimationFrame = (frame: () => void) => { queueMicrotask(frame); return 1; };
  g.cancelAnimationFrame = () => {};
  g.addEventListener = () => {}; g.removeEventListener = () => {};
  g.fetch = (...sent: unknown[]) => f.door(...sent);
  return f;
});
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render() {} }) }));
vi.mock('../access', () => ({ wearMotion() {}, motionQuery: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }), reducedMotion: () => f.reduced }));
vi.mock('../signin/use-session', () => ({ useSession: () => ({ session: null, login() {}, message: '' }) }));
vi.mock('../contexts/portrait', () => ({ Portrait: () => null }));
// The kit's Menu is a Select, whose floating list needs a document; this suite fakes the window and has none. Here it
// is its control alone, closed: what the page does round a brick is what is checked, and the Menu's own suites
// (the household token's, the work bricks', the trend's) draw the real one into a document.
vi.mock('./ui/select', async () => {
  const { createElement, Fragment } = await import('react');
  const through = ({ children }: { children?: unknown }) => createElement(Fragment, null, children as never);
  return { Select: through, SelectValue: () => null, SelectContent: () => null, SelectItem: () => null,
    SelectTrigger: ({ className, 'aria-label': label }: { className?: string; 'aria-label'?: string }) => createElement('button', { type: 'button', role: 'combobox', className, 'aria-label': label }) };
});
vi.mock('../pair/ui/button', async () => { const { createElement } = await import('react'); return { Button: (p: object) => createElement('button', p) }; });
vi.mock('../pair/ui/input-group', async () => {
  const { createElement } = await import('react');
  const box = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return { InputGroup: box, InputGroupAddon: box, InputGroupTextarea: (p: object) => createElement('textarea', p), InputGroupButton: ({ variant: _v, size: _s, ...p }: Record<string, unknown>) => createElement('button', p) };
});
vi.mock('../pair/ui/message-scroller', async () => {
  const { createElement } = await import('react');
  const box = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return { MessageScroller: box, MessageScrollerContent: box, MessageScrollerProvider: box, MessageScrollerViewport: box, MessageScrollerButton: () => null };
});
vi.mock('../pair/transcript', async () => {
  const { createElement } = await import('react');
  return { emptyTail: { last: 0, read: 0, working: false, conversation: '', status: 'live' }, threadId: (prefix: string, parts: string[]) => prefix + parts.join('-'),
    TranscriptPage: ({ id }: { id: string }) => createElement('transcript-of', { id }) };
});
vi.mock('./build', () => ({ buildChanged: f.build }));
vi.mock('../data/graphql/pace', async (real) => ({ ...(await real<typeof import('../data/graphql/pace')>()), refreshRelaxed: f.asked }));
vi.mock('../data/operation', () => ({ memberOperation: f.op }));
vi.mock('../data/graphql', async () => {
  const { useSyncExternalStore, useEffect } = await import('react');
  return {
    useDataQuery(query: string, _variables: unknown, options?: { pause?: boolean }) {
      useSyncExternalStore((fn) => { f.listeners.add(fn); return () => { f.listeners.delete(fn); }; }, () => f.version);
      // An unnamed selection (`{ householdSetup … }`) is answered by its first field's name.
      const name = (/query (\w+)/.exec(query) ?? /\{\s*(\w+)/.exec(query))![1], paused = !!options?.pause;
      // A hook that is mounted and not paused holds its selection open.
      useEffect(() => { if (paused) return; f.open.set(name, (f.open.get(name) ?? 0) + 1); return () => { f.open.set(name, f.open.get(name)! - 1); }; }, [name, paused]);
      if (options?.pause) return { status: 'loading' };
      if (name === 'ThreadBoards') return f.status === 'live' ? { status: 'live', data: { threadBoards: f.boards } } : { status: f.status };
      return f.answers[name] ?? { status: 'live', data: null };
    },
  };
});
import { Page, brickRetryMs } from './main';
import { bricks, loadBricks } from './bricks';
import { samples } from './samples.test.helper';
import { addTokenNotice, forgetTokenNotices } from './token-notices';
import { attentionWords } from './board-head';

// A brick's body is fetched when it is first drawn (./bricks.tsx). Here they are all fetched first, so each draws at once.
await loadBricks();

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Node = { type: string; props: Record<string, any>; parent: Node | null; children: (Node | string)[]; findAll(test: (n: Node) => boolean): Node[]; findAllByType(type: string): Node[]; findByType(type: string): Node };
const text = (n: Node | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const thread = 'th:board-sam-art';
const task = { id: 't-7', title: 'Mend the gate', status: 'open', assignee: 'art', assigneeKind: 'agent', goal: null, why: null, doneWhen: null, project: 'garden' };

let seq = 0;
type Made = { id: string; brick: string; params: string; rank: number; placedByKind: string; big: boolean; canBeBig: boolean; flagged: boolean };
const placed = (brick: string, params: object, over: Partial<Made> = {}): Made => ({ id: 'p-' + ++seq, brick, params: JSON.stringify(params), rank: 0, placedByKind: 'agent', big: false, canBeBig: true, flagged: false, ...over });
const board = (id: string, placements: Made[], over: object = {}) => ({ id, thread, title: '', revision: 1, closed: false, trailAt: '2026-11-27T10:00:0' + id.at(-1) + 'Z', placements: placements.map((p, rank) => ({ ...p, rank })), ...over });
const lanes = (over?: Partial<Made>) => placed('lanes', { project: 'garden' }, over);
const ticket = (over?: Partial<Made>) => placed('ticket', { ticket: 't-7' }, over);
// A placement given no big form. The page draws whatever canBeBig the board data says, so these fixtures set it
// themselves; which bricks really can be big is pinned by the catalogue's own tests (src/core/boards/bricks/*.test.ts).
const question = (over?: Partial<Made>) => placed('question', { item: 'in-3' }, { canBeBig: false, ...over });

let tree: { root: Node; unmount(): void } | undefined;
/** What the header row's ruler measures (./board-head.tsx), as a browser would: a chip is 30 and 7 a character, its
 * subject 7 a character, the +N 30. Anything else is as wide as the area. */
function ruled(el: { props: Record<string, any> }): number | undefined {
  if (el.props['data-ruler'] === 'chip') return 30 + 7 * attentionWords(el.props.children.props.a).length;
  if (el.props['data-ruler'] === 'more') return 30;
  if (el.props.className === 'boards-chip-subject') return 7 * String(el.props.children).length;
  return undefined;
}
/** Change what the data hook answers, as a live read does. */
const feed = (change: Partial<typeof f>) => act(async () => { Object.assign(f, change); f.version++; for (const fn of [...f.listeners]) fn(); });
async function draw(boards: unknown[], at: { path?: string; area?: { w: number; h: number }; thread?: string; member?: string } = {}) {
  f.boards = boards; f.area = at.area ?? { w: 1200, h: 800 };
  location.pathname = at.path ?? '/app/boards';
  await act(async () => { tree = create(h(Page, { member: at.member ?? 'sam', thread: at.thread ?? thread, agent: 'art' }), { createNodeMock: (el: { type: string; props: Record<string, any> }) => {
    const which = (): [string, string] => [el.type, el.props.style?.transform ?? el.props.className];
    const width = ruled(el);
    if (width !== undefined) return { clientWidth: width, getBoundingClientRect: () => ({ width }) };
    return { get clientWidth() { return f.area.w; }, get clientHeight() { return f.area.h; }, focus: () => f.focused.push(which()), scrollIntoView: () => f.scrolled.push(which()),
      /* What the kit's parts ask of the element they are drawn on (the household brick's Segmented and Menu). */ addEventListener() {}, removeEventListener() {}, closest: () => null };
  } }); });
  return tree!.root;
}
const articles = () => tree!.root.findAllByType('article');
const forms = () => articles().map((a) => a.props['data-form']);
const chips = () => tree!.root.findAll((n) => n.props.className === 'boards-folded')[0]
  // A folded chip is shadcn's Badge (./ui/badge.tsx): the element it draws wears that component's classes and the page's own name among them.
  .findAll((n) => typeof n.type === 'string' && String(n.props.className).split(' ').includes('board-chip'));
/** The header row's notices of one kind (./board-head.tsx). */
const notices = (kind: string) => tree!.root.findAll((n) => n.props.className === 'boards-notice' && n.props['data-notice'] === kind);
/** The header row's one button for its notices: folded, two or more; on a phone, any (the CSS shows it then). */
const fold = () => tree!.root.findAll((n) => n.type === 'button' && n.props.className === 'boards-notice-fold');
/** What the header row's notices say in full: the list they open, opened. */
async function told() {
  const button = fold()[0];
  if (!button) return '';
  if (!button.props['aria-expanded']) await act(async () => button.props.onClick());
  const list = tree!.root.findAll((n) => n.props.className === 'boards-notice-list')[0];
  return list ? text(list) : '';
}
const called = (name: string) => f.op.mock.calls.filter(([op]) => op === name).map(([, input]) => input);
async function click(found: Record<string, unknown>, keys: object = {}) {
  const event = { target: new f.Element(found), metaKey: false, ctrlKey: false, preventDefault: vi.fn(), ...keys };
  await act(async () => tree!.root.findByType('main').props.onClick(event));
  return event;
}
const chipElement = (place: object) => ({ '[data-place]': { dataset: { place: JSON.stringify(place) } } });
const type = (words: string) => act(async () => tree!.root.findByType('textarea').props.onChange({ target: { value: words } }));
/** Where the desktop keeps sam's draft for this conversation (../pieces/comms/drafts.ts). */
const draftKey = 'loom:comms:draft:sam:' + encodeURIComponent(thread) + ':v1';
const typed = () => tree!.root.findByType('textarea').props.value as string;
const redraw = async (at: Parameters<typeof draw>[1] = {}) => { await act(async () => tree!.unmount()); return draw([], at); };
const submit = () => act(async () => tree!.root.findByType('form').props.onSubmit({ preventDefault() {} }));

beforeEach(() => {
  seq = 0;
  f.status = 'live'; f.answers = { BrickTicket: { status: 'live', data: { ticket: task } } } as Record<string, Answer>;
  f.op.mockReset().mockResolvedValue(undefined); f.build.mockReset().mockResolvedValue(false);
  f.reload.mockReset(); f.stored.mockReset(); f.went.length = 0; f.focused.length = 0; f.scrolled.length = 0; f.reduced = true; f.local.clear(); f.session.clear();
  location.pathname = '/app/boards';
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });
/** Draw one board. Its articles are its placements that are not folded, in board order. */
const one = (placements: Made[], over: object = {}, at: Parameters<typeof draw>[1] = {}) => draw([board('b-1', placements, over)], at);

describe('the board', () => {
  it('draws the big placement in the primary form and the others small', async () => {
    await one([lanes({ big: true }), ticket(), question()]);
    expect(forms()).toEqual(['primary', 'side', 'side']);
    expect(chips()).toEqual([]);
  });
  it('takes the big one from the board, not from the order', async () => {
    await one([question(), ticket({ big: true }), lanes()]);
    expect(forms()).toEqual(['side', 'primary', 'side']);
  });
  it('gives a small placement the compact form when the side form has no room', async () => {
    await one([lanes({ big: true }), ticket(), question(), placed('comments', { ticket: 't-7' })], {}, { area: { w: 1200, h: 420 } });
    expect(forms()[0]).toBe('primary');
    expect(forms().slice(1).every((form) => form === 'side' || form === 'compact')).toBe(true);
    expect(forms()).toContain('compact');
    const compact = articles()[forms().indexOf('compact')];
    expect(compact.findAll((n) => n.props.className === 'board-brief')).toHaveLength(1);
  });
  it('draws no placement in the primary form when none is big', async () => {
    await one([question(), placed('approval', { approval: 'ap-4' }, { canBeBig: false })]);
    expect(forms()).toEqual(['side', 'side']);
  });
  it('shows a placement with no room as its chip in the folded row', async () => {
    const root = await one([lanes({ big: true }), ticket(), question()], {}, { area: { w: 500, h: 700 } });
    expect(forms()).toEqual(['primary']);
    expect(chips().map(text)).toEqual(['Ticket t-7', 'Question in-3']);
    // The row says how many placements are folded, once, before their chips.
    expect(text(root.findAll((n) => n.props.className === 'boards-folded-count')[0])).toBe('2 more');
  });
  it('says nothing in the folded row when nothing is folded', async () => {
    const root = await one([lanes({ big: true })]);
    expect(text(root.findAll((n) => n.props.className === 'boards-folded')[0])).toBe('');
  });
  it('is headed by its title', async () => {
    const root = await one([lanes({ big: true }), ticket()], { title: 'The garden this week' });
    expect(text(root.findByType('h1'))).toBe('The garden this week');
  });
  it('with no title, is headed by the big brick\'s name and reference', async () => {
    const root = await one([question(), ticket({ big: true })]);
    expect(text(root.findByType('h1'))).toBe('Ticket');
  });
  it('with no title and nothing big, is headed by its first placement', async () => {
    const root = await one([question(), placed('approval', { approval: 'ap-4' }, { canBeBig: false })]);
    expect(text(root.findByType('h1'))).toBe('Question');
  });
  it('has no heading when it has no placements', async () => {
    const root = await one([]);
    expect(text(root.findByType('h1'))).toBe('');
    expect(articles()).toEqual([]);
  });
});

describe('no board open: the conversation alone, in a card (t-2491)', () => {
  it('draws the page with no board and the conversation as its one part: header, history, then the field', async () => {
    const root = await draw([]);
    const main = root.findByType('main');
    expect(main.props['data-board']).toBe(false);
    expect(root.findAll((n) => n.props.className === 'boards-stage')).toEqual([]);
    const talk = root.find((n) => n.props.className === 'boards-talk');
    expect(talk.children.map((c: { props: { className?: string } } | string) => (typeof c === 'string' ? c : c.props.className)).filter((c: unknown) => c !== undefined))
      .toEqual(['boards-top', 'boards-log', 'boards-ask']);
  });
  it('is a card as a placement is, centred and inside the window, its history scrolling and the field at its foot; a board open is untouched', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('./board.css', import.meta.url), 'utf8');
    const rule = (selector: string) => new RegExp(`^${selector.replace(/[.$[\]()]/g, '\\$&')} \\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
    const decl = (body: string, name: string) => new RegExp(`(?:^|;)\\s*${name}: ([^;]+)`).exec(body)?.[1].trim();
    const card = rule(".board-placement"), alone = rule(".boards-page[data-board='false'] .boards-talk");
    // The same surface as every other pane: the placement's own ground, edge, radius and depth, no colour of its own.
    for (const name of ['background', 'border', 'border-radius', 'box-shadow']) expect([name, decl(alone, name)]).toEqual([name, decl(card, name)]);
    expect(decl(alone, 'max-width')).toBe('44rem');
    expect(decl(alone, 'overflow')).toBe('hidden');
    expect(decl(alone, 'margin')).toMatch(/ auto /);
    // The card is the window less its margins, not the window: nothing gives it the page's own height.
    expect(decl(alone, 'height')).toBe('auto');
    // Its history fills what is left and scrolls inside it: no cap on the log, and nothing hides it while it is empty.
    expect(decl(rule('.boards-log'), 'flex')).toBe('1');
    expect(css).not.toMatch(/data-board='false'\][^{]*\.boards-log \{/);
    // On a phone, small margins.
    expect(css).toMatch(/@media \(max-width: 639px\) \{\n  \.boards-page\[data-board='false'\] \.boards-talk \{ margin: \.9rem; \}/);
    // A board open: the conversation is the column beside it, as it was.
    expect(rule(".boards-page[data-board='true'] .boards-talk")).toBe(' border-left: 1px solid var(--surface-edge); background: color-mix(in srgb, var(--card) 55%, transparent); ');
  });
});

describe('a brick with nothing to show (docs/specs/boards.md, "The page")', () => {
  const pending = { id: 'ap-4', kind: 'command', target: 'pond/pump', actingFor: 'sam', operation: null, what: 'Drain the pond', why: 'It leaks.', agent: 'art', project: 'pond', member: null,
    conversation: null, state: 'pending', ask: '', ifYes: '', ifNo: '', details: '', changeSummary: null, askedAt: '2026-11-27T10:00:00Z', decidedBy: null, expiresAt: null };
  const approval = (over?: Partial<Made>) => placed('approval', { approval: 'ap-4' }, { canBeBig: false, ...over });
  const shown = () => articles().filter((a) => !a.props.hidden);
  const gone = { status: 'live', data: { approvals: [], approvalRecord: [] } };
  it('folds out of the layout, still drawn and unseen, and the rest are laid out as if it were not there', async () => {
    f.answers.InlineApproval = gone;
    await one([ticket({ big: true }), approval()]);
    expect(shown().map((a) => a.props['data-form'])).toEqual(['primary']);
    const blank = articles().filter((a) => a.props.hidden);
    expect(blank).toHaveLength(1);
    expect(text(blank[0])).toContain('This approval is gone.');
    // Alone, the big one takes its ideal width, as a board of one does.
    expect(shown()[0].props.style.width).toBeLessThan(1200);
    expect(chips()).toEqual([]);
  });
  it('comes back by itself when it has something to show again, and folds again when it has not', async () => {
    f.answers.InlineApproval = gone;
    await one([ticket({ big: true }), approval()]);
    await feed({ answers: { ...f.answers, InlineApproval: { status: 'live', data: { approvals: [pending], approvalRecord: [] } } } });
    expect(shown().map((a) => a.props['data-form'])).toEqual(['primary', 'side']);
    expect(text(shown()[1])).toContain('Drain the pond');
    await feed({ answers: { ...f.answers, InlineApproval: { status: 'live', data: { approvals: [{ ...pending, state: 'expired' }], approvalRecord: [] } } } });
    expect(shown().map((a) => a.props['data-form'])).toEqual(['primary']);
  });
  it('is no attention chip while it is folded away', async () => {
    f.answers.InlineApproval = gone;
    const root = await one([ticket({ big: true }), approval({ flagged: true })]);
    expect(root.findAll((n) => n.props['data-ruler'] === 'chip')).toEqual([]);
  });
  it('says one short line when every brick on the board has nothing to show, and none while one has', async () => {
    f.answers.InlineApproval = gone;
    f.answers.BrickApprovals = { status: 'live', data: { approvals: [], approvalRecord: [] } };
    const line = () => tree!.root.findAll((n) => n.props.className === 'boards-empty').map(text);
    await one([approval(), placed('approvals', { state: 'pending' })]);
    expect(shown()).toEqual([]);
    expect(line()).toEqual(['Nothing to show here right now.']);
    await feed({ answers: { ...f.answers, InlineApproval: { status: 'live', data: { approvals: [pending], approvalRecord: [] } } } });
    expect(shown()).toHaveLength(1);
    expect(line()).toEqual([]);
  });
});

describe('maximize', () => {
  const control = (a: Node) => a.findAll((n) => n.props.className === 'board-maximize');
  it('a small placement whose brick can be big has the control, and it asks for that placement', async () => {
    const small = ticket();
    await one([lanes({ big: true }), small]);
    expect(control(articles()[1])).toHaveLength(1);
    expect(control(articles()[1])[0].props['aria-label']).toBe('Make Ticket the big one');
    await act(async () => control(articles()[1])[0].props.onClick());
    expect(called('boards.change')).toEqual([{ board: 'b-1', changes: [{ change: 'maximize', placement: small.id }] }]);
  });
  it('the big placement has none, and neither has a small-only brick', async () => {
    await one([lanes({ big: true }), question()]);
    expect(articles().map((a) => control(a).length)).toEqual([0, 0]);
  });
  it('a folded chip of a brick that can be big maximizes it; a small-only one is not a control', async () => {
    const small = ticket();
    await one([lanes({ big: true }), small, question()], {}, { area: { w: 500, h: 700 } });
    expect(chips().map((c) => c.type)).toEqual(['button', 'span']);
    expect(chips()[1].props.onClick).toBeUndefined();
    await act(async () => chips()[0].props.onClick());
    expect(called('boards.change')).toEqual([{ board: 'b-1', changes: [{ change: 'maximize', placement: small.id }] }]);
  });
});

describe('remove, close and a closed board', () => {
  it('the remove control asks to remove that placement', async () => {
    const small = ticket();
    await one([lanes({ big: true }), small]);
    const remove = articles().map((a) => a.findAll((n) => n.props.className === 'board-remove'));
    expect(remove.map((r) => r.length)).toEqual([1, 1]);
    expect(remove[1][0].props['aria-label']).toBe('Remove Ticket');
    await act(async () => remove[1][0].props.onClick());
    expect(called('boards.change')).toEqual([{ board: 'b-1', changes: [{ change: 'remove', placement: small.id }] }]);
  });
  it('an open board has Close, an icon named "Close board", which closes it, and its bricks respond', async () => {
    const root = await one([lanes({ big: true }), ticket()]);
    const head = root.findAll((n) => n.type === 'header' && n.findAllByType('h1').length > 0)[0];
    expect(head.findAllByType('button').map((b) => [b.props['aria-label'], b.props.title, text(b)])).toEqual([['Close board', 'Close board', '']]);
    expect(head.findAllByType('button')[0].findAllByType('svg')).toHaveLength(1);
    await act(async () => head.findAllByType('button')[0].props.onClick());
    expect(called('boards.close')).toEqual([{ board: 'b-1' }]);
    expect(articles().map((a) => (a.children[1] as Node).props.inert)).toEqual([false, false]);
  });
  it('a closed board has Reopen, no remove or maximize controls, and its bricks are inert', async () => {
    const root = await one([lanes({ big: true }), ticket(), question()], { closed: true }, { path: '/app/b/b-1' });
    expect(forms()).toEqual(['primary', 'side', 'side']);
    const head = root.findAll((n) => n.type === 'header' && n.findAllByType('h1').length > 0)[0];
    expect(head.findAllByType('button').map(text)).toEqual(['Reopen']);
    expect(root.findAll((n) => n.props.className === 'board-remove' || n.props.className === 'board-maximize')).toEqual([]);
    // Everything a brick draws, its actions and chips included, is inside the inert container.
    for (const a of articles()) {
      expect(a.children).toHaveLength(2);
      expect((a.children[0] as Node).type).toBe('header');
      expect((a.children[1] as Node).props.inert).toBe(true);
    }
    expect((articles()[1].children[1] as Node).findAllByType('button').length).toBeGreaterThan(0);
    await act(async () => head.findAllByType('button')[0].props.onClick());
    expect(called('boards.reopen')).toEqual([{ board: 'b-1' }]);
  });
  it('a closed board\'s folded chips are not controls', async () => {
    await one([lanes({ big: true }), ticket()], { closed: true }, { path: '/app/b/b-1', area: { w: 500, h: 700 } });
    expect(chips().map((c) => [c.type, c.props.onClick])).toEqual([['span', undefined]]);
  });
});

describe('flags', () => {
  const flag = (a: Node) => a.findAll((n) => n.props.className === 'board-flag').map(text);
  it('a flagged placement is marked and says so; pointing at it tells loom it was seen', async () => {
    const flagged = ticket({ flagged: true });
    await one([lanes({ big: true }), flagged]);
    expect(articles().map((a) => a.props['data-flagged'])).toEqual([false, true]);
    expect(articles().map(flag)).toEqual([[], ['Look here']]);
    await act(async () => articles()[0].props.onPointerEnter());
    expect(called('boards.seen')).toEqual([]);
    await act(async () => articles()[1].props.onPointerEnter());
    expect(called('boards.seen')).toEqual([{ board: 'b-1', placement: flagged.id }]);
  });
  it('focus inside a flagged placement counts as looking', async () => {
    const flagged = ticket({ flagged: true });
    await one([lanes({ big: true }), flagged]);
    // The placement itself focused is no looking: only an attention chip of the header row focuses it (see "the header row").
    await act(async () => articles()[1].props.onFocus({ target: 'the placement', currentTarget: 'the placement' }));
    expect(called('boards.seen')).toEqual([]);
    await act(async () => articles()[1].props.onFocus({ target: 'a control inside it', currentTarget: 'the placement' }));
    expect(called('boards.seen')).toEqual([{ board: 'b-1', placement: flagged.id }]);
  });
  it('a brick\'s own flag marks the placement, and looking clears it without a call', async () => {
    await one([lanes({ big: true }), ticket()]);
    expect(articles()[1].props['data-flagged']).toBe(false);
    await feed({ answers: { BrickTicket: { status: 'live', data: { ticket: { ...task, status: 'closed' } } } } });
    expect(articles().map((a) => a.props['data-flagged'])).toEqual([false, true]);
    expect(flag(articles()[1])).toEqual(['Closed']);
    await act(async () => articles()[1].props.onPointerEnter());
    expect(articles()[1].props['data-flagged']).toBe(false);
    expect(flag(articles()[1])).toEqual([]);
    expect(called('boards.seen')).toEqual([]);
  });
  it('a brick raises no flag for what the member did in it', async () => {
    f.answers = { BrickTicket: { status: 'live', data: { ticket: { ...task, status: 'closed' } } } };
    const small = ticket();
    await one([lanes({ big: true }), small]);
    await act(async () => articles()[1].findAll((n) => n.type === 'button' && text(n) === 'Reopen')[0].props.onClick());
    expect(called('tasks.command')).toEqual([{ action: 'reopen', id: 't-7' }]);
    expect(called('boards.act')).toEqual([{ board: 'b-1', placement: small.id, action: 'reopen', detail: {} }]);
    await feed({ answers: { BrickTicket: { status: 'live', data: { ticket: task } } } });
    expect(articles()[1].props['data-flagged']).toBe(false);
    expect(flag(articles()[1])).toEqual([]);
  });
  it('a folded flagged placement marks its chip and the folded row, and stays folded', async () => {
    const flagged = ticket({ flagged: true });
    const root = await one([lanes({ big: true }), flagged, question()], {}, { area: { w: 500, h: 700 } });
    expect(forms()).toEqual(['primary']);
    expect(chips().map((c) => c.props['data-flagged'])).toEqual([true, false]);
    expect(root.findAll((n) => n.props.className === 'boards-folded')[0].props['data-flagged']).toBe(true);
    await act(async () => chips()[0].props.onPointerEnter());
    expect(called('boards.seen')).toEqual([{ board: 'b-1', placement: flagged.id }]);
  });
  it('the folded row is unmarked when nothing in it is flagged', async () => {
    const root = await one([lanes({ big: true, flagged: true }), ticket()], {}, { area: { w: 500, h: 700 } });
    expect(root.findAll((n) => n.props.className === 'boards-folded')[0].props['data-flagged']).toBe(false);
  });
});

describe('chips', () => {
  it('a chip a brick draws, clicked, places its brick on the open board on screen', async () => {
    await one([lanes({ big: true }), ticket()]);
    // A kit Chip is shadcn's Badge as a button (./ui/badge.tsx): the button wears that component's classes and the kit's own name among them.
    const chip = articles()[1].findAll((n) => n.type === 'button' && String(n.props.className).split(' ').includes('board-chip') && text(n) === 'Comments')[0];
    await click({ '[data-place]': { dataset: { place: chip.props['data-place'] } } });
    expect(called('boards.change')).toEqual([{ board: 'b-1', changes: [{ change: 'place', brick: 'comments', params: { ticket: 't-7' } }] }]);
    expect(called('boards.open')).toEqual([]);
  });
  it('with no board, a chip opens one', async () => {
    await draw([]);
    await click(chipElement({ brick: 'project', params: { project: 'garden' } }));
    expect(called('boards.open')).toEqual([{ thread, place: { brick: 'project', params: { project: 'garden' } } }]);
    expect(called('boards.change')).toEqual([]);
  });
  it('with a closed board on screen, a chip opens a new one', async () => {
    await one([lanes({ big: true })], { closed: true }, { path: '/app/b/b-1' });
    await click(chipElement({ brick: 'project', params: { project: 'garden' } }));
    expect(called('boards.open')).toEqual([{ thread, place: { brick: 'project', params: { project: 'garden' } } }]);
    expect(called('boards.change')).toEqual([]);
  });
  it('a ticket link in a reply places a ticket brick and does not follow the link', async () => {
    await one([lanes({ big: true })]);
    const event = await click({ a: { getAttribute: () => '?ticket=T-12' } });
    expect(called('boards.change')).toEqual([{ board: 'b-1', changes: [{ change: 'place', brick: 'ticket', params: { ticket: 't-12' } }] }]);
    expect(event.preventDefault).toHaveBeenCalled();
  });
  it('leaves any other link, a modified click and a click on nothing alone', async () => {
    await one([lanes({ big: true })]);
    for (const event of [
      await click({ a: { getAttribute: () => 'https://example.com/?ticket=t-12' } }),
      await click({ a: { getAttribute: () => '?ticket=t-12' } }, { metaKey: true }),
      await click({ a: { getAttribute: () => '?ticket=t-12' } }, { ctrlKey: true }),
      await click({}),
    ]) expect(event.preventDefault).not.toHaveBeenCalled();
    expect(called('boards.change')).toEqual([]);
    expect(called('boards.open')).toEqual([]);
  });
});

describe('the header row', () => {
  const head = (at = 0) => tree!.root.findAll((n) => n.type === 'header' && n.props.className === 'boards-head')[at];
  const attention = (within = head()) => within.findAll((n) => n.type === 'button' && n.props.className === 'board-chip boards-head-chip');
  const more = () => head().findAll((n) => n.type === 'button' && n.props.className === 'board-chip boards-head-more');
  const panel = () => head().findAll((n) => n.props.className === 'boards-head-panel' && !n.props.hidden);
  const marks = () => tree!.root.findAll((n) => n.props.className === 'boards-getting');
  const tickets = (n: number, over?: Partial<Made>) => Array.from({ length: n }, (_, i) => placed('ticket', { ticket: 't-' + (i + 1) }, over));

  it('on a quiet board is the heading, an empty chip strip and Close: no chip, no notice, no mark', async () => {
    await one([lanes({ big: true }), ticket()]);
    expect(head().children.map((c) => (typeof c === 'string' ? c : c.type + (c.props.className ? '.' + c.props.className : '')))).toEqual(['h1', 'div.boards-head-chips', 'button.boards-close']);
    expect(attention()).toEqual([]);
    expect(marks()).toEqual([]);
  });
  it('has a chip for each flagged placement, in the board\'s order: its name, its reference and its flag word, from what the placement carries', async () => {
    await one([lanes({ big: true, flagged: true }), ticket(), question({ flagged: true })]);
    expect(attention().map(text)).toEqual(['Lanes garden · look here', 'Question in-3 · look here']);
    expect(attention().map((b) => b.props['data-flagged'])).toEqual(['true', 'true']);
    // The brick's own flag is a chip too, with the brick's word, in its place on the board.
    await feed({ answers: { BrickTicket: { status: 'live', data: { ticket: { ...task, status: 'closed' } } } } });
    expect(attention().map(text)).toEqual(['Lanes garden · look here', 'Ticket t-7 · closed', 'Question in-3 · look here']);
    // Seen, a flag goes, and its chip with it.
    await act(async () => articles()[1].props.onPointerEnter());
    expect(attention().map(text)).toEqual(['Lanes garden · look here', 'Question in-3 · look here']);
  });
  it('a chip pressed brings its placement into view and gives it the keyboard, and does nothing else: no flag cleared, no request', async () => {
    const flagged = ticket({ flagged: true });
    await one([lanes({ big: true }), flagged]);
    f.op.mockClear(); f.door.mockClear(); f.asked.mockClear();
    await act(async () => attention()[0].props.onClick());
    const at = articles()[1].props.style.transform;
    expect(f.scrolled).toEqual([['article', at]]);
    expect(f.focused).toEqual([['article', at]]);
    // The placement can take the keyboard only from the chip: it is not in the tab order.
    expect(articles()[1].props.tabIndex).toBe(-1);
    // The focus that lands on it is no looking: nothing is called, nothing is asked, the flag and its chip stay.
    await act(async () => articles()[1].props.onFocus({ target: 'the placement', currentTarget: 'the placement' }));
    expect(f.op).not.toHaveBeenCalled();
    expect(f.door).not.toHaveBeenCalled();
    expect(f.asked).not.toHaveBeenCalled();
    expect(articles()[1].props['data-flagged']).toBe(true);
    expect(attention().map(text)).toEqual(['Ticket t-7 · look here']);
  });
  it('a chip of a folded placement focuses its chip in the folded row, and it stays folded', async () => {
    await one([lanes({ big: true }), ticket({ flagged: true }), question({ flagged: true })], {}, { area: { w: 500, h: 700 } });
    expect(forms()).toEqual(['primary']);
    await act(async () => attention()[1].props.onClick());
    // The folded chip is shadcn's Badge now: its classes, the page's own name among them.
    expect(f.focused.map(([type, cls]) => [type, String(cls).split(' ').includes('board-chip')])).toEqual([['span', true]]);
    await act(async () => attention()[0].props.onClick());
    expect([f.focused.at(-1)![0], String(f.focused.at(-1)![1]).split(' ').includes('board-chip')]).toEqual(['button', true]);
    expect(forms()).toEqual(['primary']);
    expect(called('boards.change')).toEqual([]);
  });
  it('shows as many chips as the row really holds, measured, and the rest as +N, which opens a list of them made of the same chips', async () => {
    // A chip "Ticket t-1 · look here" measures 184, its subject 70 (at its least 48: the chip 162). Wide, all nine
    // fit whole: 9·184 and eight gaps of 8 is 1720.
    await one([lanes({ big: true }), ...tickets(9, { flagged: true })], {}, { area: { w: 1800, h: 800 } });
    expect(attention()).toHaveLength(9);
    expect(more()).toEqual([]);
    expect(attention().flatMap((c) => c.findAll((n) => n.props['data-cut'] === 'true'))).toEqual([]);
    // A little narrower, all nine still fit, their subjects shortened: no +N for the sake of a few pixels.
    await act(async () => tree?.unmount());
    await one([lanes({ big: true }), ...tickets(9, { flagged: true })], {}, { area: { w: 1600, h: 800 } });
    expect(attention()).toHaveLength(9);
    expect(more()).toEqual([]);
    // At 1200, six shortened (6·162, five gaps) and the +N with its gap (38) are 1050; seven would be 1220.
    await act(async () => tree?.unmount());
    await one([lanes({ big: true }), ...tickets(9, { flagged: true })]);
    expect(attention().map(text)).toEqual(['t-1', 't-2', 't-3', 't-4', 't-5', 't-6'].map((t) => `Ticket ${t} · look here`));
    // Every flag word is whole: only a subject is ever cut.
    for (const chip of attention()) expect(chip.findAll((n) => n.props.className === 'boards-chip-flag').map((n) => [text(n), n.props.style])).toEqual([[' · look here', undefined]]);
    expect(more().map((b) => [text(b), b.props['aria-label'], b.props['aria-expanded']])).toEqual([['+3', '3 more flagged: show them', false]]);
    expect(panel()).toEqual([]);
    await act(async () => more()[0].props.onClick());
    expect(more()[0].props['aria-expanded']).toBe(true);
    expect(attention(panel()[0]).map(text)).toEqual(['t-7', 't-8', 't-9'].map((t) => `Ticket ${t} · look here`));
    // A chip in the list does what any chip does, and the list closes.
    f.op.mockClear();
    await act(async () => attention(panel()[0])[0].props.onClick());
    expect(f.focused).toHaveLength(1);
    expect(panel()).toEqual([]);
    expect(f.op).not.toHaveBeenCalled();
    // Escape closes it too.
    await act(async () => more()[0].props.onClick());
    await act(async () => head().props.onKeyDown({ key: 'Escape', stopPropagation() {} }));
    expect(panel()).toEqual([]);
  });
  it('folds every chip to one count where not even one fits beside it, as on a phone', async () => {
    // One chip at its least (162), a gap and the +N (30) need 200.
    await one([lanes({ big: true }), ...tickets(3, { flagged: true })], {}, { area: { w: 199, h: 700 } });
    expect(attention()).toEqual([]);
    expect(more().map((b) => [text(b), b.props['aria-label']])).toEqual([['3 flagged', '3 flagged: show them']]);
    await act(async () => more()[0].props.onClick());
    expect(attention(panel()[0])).toHaveLength(3);
  });
  it('holds its line: the row has a fixed block size, nothing in it wraps, and its lists open over the board, not in the row', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('./board-kit.css', import.meta.url), 'utf8');
    const rule = (selector: string) => new RegExp(`^${selector.replace(/[.$]/g, '\\$&')} \\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
    expect(rule('.boards-head')).toMatch(/block-size: 2rem/);
    expect(rule('.boards-head')).toMatch(/white-space: nowrap/);
    expect(rule('.boards-head')).not.toMatch(/min-height|flex-wrap: wrap/);
    expect(rule('.boards-head-chips')).toMatch(/overflow: hidden/);
    expect(rule('.boards-head-chips')).toMatch(/min-width: 0/);
    expect(rule('.boards-head-panel')).toMatch(/position: absolute/);
    expect(css).not.toMatch(/\.boards-head[^{]*\{[^}]*flex-wrap: wrap/);
    // With nine chips, two notices and the mark the row is still these parts in one line; the lists are the header's own children, out of the strip.
    addTokenNotice({ label: 'pump-laptop', kind: 'member', fate: 'unknown', had: 0 });
    f.build.mockResolvedValue(true);
    await one([lanes({ big: true }), ...tickets(9, { flagged: true })]);
    await act(async () => more()[0].props.onClick());
    const parts = head().children.map((c) => (typeof c === 'string' ? c : c.props.className));
    expect(parts).toEqual([undefined, 'boards-head-chips', 'boards-notices', 'boards-close', 'boards-head-panel']);
    await act(async () => fold()[0].props.onClick());
    expect(head().children.map((c) => (typeof c === 'string' ? c : c.props.className)).at(-1)).toBe('boards-head-panel');
    forgetTokenNotices();
  });
});

describe('the page\'s notices, said once in the header row', () => {
  beforeEach(() => forgetTokenNotices());
  it('a token notice: its label and kind in a few words, the whole of it and Dismiss in what it opens, and never in the household brick', async () => {
    addTokenNotice({ label: 'pump-laptop', kind: 'member', fate: 'unknown', had: 0 });
    await one([placed('household', {}, { big: true }), ticket()]);
    expect(notices('token').map(text)).toEqual(['Token “pump-laptop” may have been made']);
    expect(articles().flatMap((a) => a.findAll((n) => n.props.role === 'alert').map(text)).filter((w) => w.includes('pump-laptop'))).toEqual([]);
    // On a phone the row says only that there is one, by its kind (the CSS shows this instead of the words).
    expect(fold().map(text)).toEqual(['Token notice']);
    const open = notices('token')[0].findByType('button');
    expect(open.props['aria-expanded']).toBe(false);
    await act(async () => open.props.onClick());
    const list = tree!.root.findAll((n) => n.props.className === 'boards-head-panel' && n.props['aria-label'] === 'Notices')[0];
    expect(text(list)).toBe('Token creation for “pump-laptop” (Household member) may have completed. Check its label in the token list and revoke it before trying again.Dismiss');
    await act(async () => list.findByType('button').props.onClick());
    expect(notices('token')).toEqual([]);
    expect(fold()).toEqual([]);
    // Two or more fold to a count, each in full, with its action, in what it opens.
    addTokenNotice({ label: 'a', kind: 'member', fate: 'unknown', had: 0 }); addTokenNotice({ label: 'b', kind: 'agent', fate: 'made', had: 0 });
    await feed({});
    expect(notices('token')).toEqual([]);
    expect(fold().map((b) => [text(b), b.props.role])).toEqual([['2 notices', 'alert']]);
    expect(await told()).toBe('Token creation for “a” (Household member) may have completed. Check its label in the token list and revoke it before trying again.Dismiss'
      + 'Token “b” (Agent) was made after its form went away, so its value cannot be shown. Revoke it if you did not save it, and make another.Dismiss');
  });
  it('loom was updated: said with Reload now, which reloads; the placements do not say it', async () => {
    f.build.mockResolvedValue(true);
    await one([lanes({ big: true }), ticket()]);
    await type('half a thought');
    f.reload.mockClear();
    expect(notices('update').map(text)).toEqual(['loom was updated: the page reloads when your message is sent or clearedReload now']);
    expect(fold().map(text)).toEqual(['loom was updated']);
    expect(articles().map(text).join('')).not.toContain('loom was updated');
    await act(async () => notices('update')[0].findByType('button').props.onClick());
    expect(f.reload).toHaveBeenCalledTimes(1);
    // Folded (as on a phone), the list says it in full with the same Reload now.
    expect(await told()).toBe('loom was updated: the page reloads when your message is sent or cleared.Reload now');
    await act(async () => tree!.root.findAll((n) => n.props.className === 'boards-notice-list')[0].findByType('button').props.onClick());
    expect(f.reload).toHaveBeenCalledTimes(2);
  });
  it('is said on the board on screen only, never once per board on the trail', async () => {
    f.build.mockResolvedValue(true);
    addTokenNotice({ label: 'pump-laptop', kind: 'member', fate: 'unknown', had: 0 });
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })])]);
    expect(tree!.root.findAll((n) => n.props.className === 'boards-head')).toHaveLength(2);
    // Two notices: folded to one count, in one header row of the two.
    expect(fold().map(text)).toEqual(['2 notices']);
    expect(tree!.root.findAll((n) => n.props.className === 'boards-notices')).toHaveLength(1);
    expect(await told()).toContain('loom was updated');
  });
  it('counts the bricks that did not load, once their own tries are spent, and Try all again fetches each again', async () => {
    const { later } = await import('./bricks');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let asks = 0, works = false;
    const shaky = () => later(() => (asks++, works ? Promise.resolve(() => h('p', null, 'Here after all')) : Promise.reject(new Error('404'))));
    bricks.shakyA = { ...bricks.ticket, ...shaky() }; bricks.shakyB = { ...bricks.ticket, ...shaky() };
    try {
      brickRetryMs.splice(0);
      await one([lanes({ big: true }), placed('shakyA', { ticket: 't-7' }), placed('shakyB', { ticket: 't-8' })]);
      expect(notices('lost').map(text)).toEqual(['2 bricks didn’t load' + 'Try all again']);
      // Each placement still says its own sorry, with its own Try again.
      expect(articles().slice(1).map((a) => text(a.children[1] as Node))).toEqual(['Sorry, this brick didn’t load.Try againError: 404', 'Sorry, this brick didn’t load.Try againError: 404']);
      works = true;
      await act(async () => notices('lost')[0].findByType('button').props.onClick());
      await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
      expect(articles().slice(1).map((a) => text(a.children[1] as Node))).toEqual(['Here after all', 'Here after all']);
      expect(notices('lost')).toEqual([]);
      expect(asks).toBe(4);
    } finally { delete bricks.shakyA; delete bricks.shakyB; quiet.mockRestore(); }
  });
});

describe('sending', () => {
  it('opens the conversation of its thread with its agent', async () => {
    const root = await draw([]);
    expect(f.op.mock.calls.filter(([op]) => op === 'comms.open')).toEqual([['comms.open', { thread, agent: 'art', title: 'Boards' }, thread.slice(3)]]);
    expect(root.findAllByType('transcript-of').map((t) => t.props.id)).toEqual([thread]);
  });
  it('sends the words as typed, trimmed, with the board on screen, and empties the input', async () => {
    const root = await one([lanes({ big: true })]);
    await type('  what is left in the garden?\n');
    await submit();
    const sent = f.op.mock.calls.filter(([op]) => op === 'comms.send');
    expect(sent).toHaveLength(1);
    const [, input] = sent[0];
    // Its client id is the draft's, as the desktop's composer sends it: a Comms message id.
    expect(input).toEqual({ thread, clientId: expect.stringMatching(/^[a-z2-7]{16}$/), words: 'what is left in the garden?', shows: { board: 'b-1' } });
    expect(root.findByType('textarea').props.value).toBe('');
  });
  it('says no board is shown when there is none', async () => {
    await draw([]);
    await type('hello');
    await submit();
    expect(called('comms.send')).toMatchObject([{ words: 'hello', shows: { board: null } }]);
  });
  it('names the board on screen, not the last on the trail', async () => {
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })])], { path: '/app/b/b-1' });
    await type('hello');
    await submit();
    expect(called('comms.send')).toMatchObject([{ shows: { board: 'b-1' } }]);
  });
  it('sends nothing when there are no words, or before the conversation is open', async () => {
    await draw([]);
    await type('   ');
    await submit();
    expect(called('comms.send')).toEqual([]);
    await act(async () => tree!.unmount());
    f.op.mockImplementation((name: string) => (name === 'comms.open' ? new Promise(() => {}) : Promise.resolve()));
    await draw([]);
    await type('hello');
    await submit();
    expect(called('comms.send')).toEqual([]);
  });
  it('keeps the words and says so when the send is not confirmed', async () => {
    f.op.mockImplementation((name: string) => (name === 'comms.send' ? Promise.reject(new Error('lost')) : Promise.resolve()));
    const root = await draw([]);
    await type('hello');
    await submit();
    expect(root.findByType('textarea').props.value).toBe('hello');
    expect(text(root.findAll((n) => n.props.role === 'status')[0])).toBe('Delivery unconfirmed. Send the same message to retry.');
  });
});

describe('names', () => {
  it('heads every placement by its brick\'s name, and shows the reference only in the small monospace line', async () => {
    // Every brick of the catalogue, with parameters its own schema takes, and one brick this page has never heard of.
    const params: Record<string, Record<string, string | number>> = { ...samples(), mystery: { thing: 'x-1' } };
    expect(Object.keys(params)).toEqual(expect.arrayContaining(Object.keys(bricks)));
    const placements = Object.entries(params).map(([brick, p], i) => placed(brick, p, { big: i === 0 }));
    await draw([board('b-1', placements)], { area: { w: 1200, h: 9000 } });
    expect(articles()).toHaveLength(placements.length);
    const values = Object.values(params).flatMap((p) => Object.values(p)).filter((v) => typeof v === 'string') as string[];
    articles().forEach((a, i) => {
      const [brick, p] = Object.entries(params)[i];
      const heads = a.findAllByType('h2');
      expect(heads).toHaveLength(1);
      const head = text(heads[0]);
      expect(head).toBe(bricks[brick]?.title(p) ?? brick);
      for (const value of values) expect(head).not.toContain(value);
      const names = a.findAll((n) => n.props.className === 'board-names')[0];
      const small = names.findAllByType('small');
      expect(small).toHaveLength(1);
      expect(small[0].props.className).toBe('font-mono');
      if (brick !== 'mystery' && Object.keys(p).length) expect(text(small[0])).toContain(String(Object.values(p)[0]).slice(0, 11));
      // The controls are named by the brick too, never by its reference.
      for (const control of (a.children[0] as Node).findAllByType('button')) for (const value of values) expect(control.props['aria-label']).not.toContain(value);
    });
  });
});

describe('the trail', () => {
  it('goes to the last board of the thread, and with none to the thread', async () => {
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })])]);
    expect(location.pathname).toBe('/app/b/b-2');
    await act(async () => tree!.unmount());
    await draw([]);
    expect(location.pathname).toBe('/app/t/' + encodeURIComponent(thread));
  });
  it('moves to a board that joins the trail', async () => {
    const first = board('b-1', [lanes({ big: true })]);
    const root = await draw([first]);
    expect(location.pathname).toBe('/app/b/b-1');
    await feed({ boards: [first, board('b-2', [ticket({ big: true })])] });
    expect(location.pathname).toBe('/app/b/b-2');
    expect(root.findAll((n) => n.props.className === 'boards-map')[0].props.style.transform).toBe('translate(-100%, 0%)');
    expect(root.findAll((n) => n.props.className === 'boards-minimap')[0].findAllByType('a').map((a) => a.props['data-on'])).toEqual([false, true]);
  });
  it('lands on the line of work left of a closed line of work, else right of it, else the conversation alone (t-2513)', async () => {
    const first = board('b-1', [lanes({ big: true })]), second = board('b-2', [ticket({ big: true })]);
    const root = await draw([first, second], { path: '/app/b/b-2' });
    await feed({ boards: [first, { ...second, closed: true }] });
    expect(location.pathname).toBe('/app/b/b-1');
    expect(root.findAll((n) => n.props.className === 'boards-board' && n.props['data-live'] === true).map((n) => text(n.findByType('h1')))).toEqual(['Lanes']);
    await feed({ boards: [{ ...first, closed: true }, { ...second, closed: true }] });
    expect(location.pathname).toBe('/app/t/' + encodeURIComponent(thread));
  });
  /** The bricks' own selections that are held open, by query name. The page's and the conversation's are left out. */
  const held = () => [...f.open].filter(([name, n]) => n > 0 && name.startsWith('Brick')).map(([name]) => name).sort();
  const boardsDrawn = () => tree!.root.findAll((n) => n.props.className === 'boards-board');
  const bodies = (boardNode: Node) => boardNode.findAllByType('article').map((a) => a.findAll((n) => n.type === 'div' && n.parent === a)[0].children.length > 0);
  it('only the board on screen draws its bricks and holds their reads; the others keep their frames for the slide', async () => {
    const first = board('b-1', [lanes({ big: true }), question({ flagged: true })]), second = board('b-2', [ticket({ big: true })]);
    await draw([first, second]);
    expect(location.pathname).toBe('/app/b/b-2');
    const [off, on] = boardsDrawn();
    // The board on screen: its ticket is drawn and read.
    expect(bodies(on)).toEqual([true]);
    expect(held()).toEqual(['BrickTicket', 'BrickTicketMore', 'BrickTicketSessions', 'BrickWorkDiscussion']);
    expect([on.props['data-live'], off.props['data-live'], off.props.inert]).toEqual([true, false, true]);
    // The board off screen: its heading and each placement's frame, name and reference, where the layout puts them, and no body.
    expect(text(off.findByType('h1'))).toBe('Lanes');
    expect(off.findAllByType('article').map((a) => [text(a.findByType('h2')), text(a.findByType('small')), a.props['data-form'], typeof a.props.style.width])).toEqual([['Lanes', 'garden', 'primary', 'number'], ['Question', 'in-3', 'side', 'number']]);
    expect(bodies(off)).toEqual([false, false]);
    // A flag stored on a placement of a board that is off screen is still on its frame.
    expect(off.findAllByType('article').map((a) => a.props['data-flagged'])).toEqual([false, true]);
    expect(off.findAll((n) => n.props.className === 'board-flag').map(text)).toEqual(['Look here']);
  });
  it('going along the trail draws the arriving board\'s bricks and lets the leaving board\'s go: at once where nothing moves', async () => {
    const first = board('b-1', [lanes({ big: true })]), second = board('b-2', [ticket({ big: true })]);
    await draw([first, second]);
    expect(held()).toEqual(['BrickTicket', 'BrickTicketMore', 'BrickTicketSessions', 'BrickWorkDiscussion']);
    location.pathname = '/app/b/b-1';
    await act(async () => { tree!.update(h(Page, { member: 'sam', thread, agent: 'art', at: { board: 'b-1' } })); });
    expect(boardsDrawn().map((b) => bodies(b))).toEqual([[true], [false]]);
    expect(held()).toEqual(['BrickLanes']);
  });
  it('while the trail slides, both boards are drawn; the leaving one lets go when the slide ends', async () => {
    f.reduced = false;
    const first = board('b-1', [lanes({ big: true })]), second = board('b-2', [ticket({ big: true })]);
    await draw([first, second]);
    location.pathname = '/app/b/b-1';
    await act(async () => { tree!.update(h(Page, { member: 'sam', thread, agent: 'art', at: { board: 'b-1' } })); });
    // The arriving board's bricks mount as the slide starts; the leaving board's are still there.
    expect(boardsDrawn().map((b) => bodies(b))).toEqual([[true], [true]]);
    expect(held()).toEqual(['BrickLanes', 'BrickTicket', 'BrickTicketMore', 'BrickTicketSessions', 'BrickWorkDiscussion']);
    const trail = tree!.root.findAll((n) => n.props.className === 'boards-map')[0], here = {};
    // A transition inside the trail (a placement settling) is not the slide.
    await act(async () => trail.props.onTransitionEnd({ target: {}, currentTarget: here }));
    expect(held()).toEqual(['BrickLanes', 'BrickTicket', 'BrickTicketMore', 'BrickTicketSessions', 'BrickWorkDiscussion']);
    await act(async () => trail.props.onTransitionEnd({ target: here, currentTarget: here }));
    expect(boardsDrawn().map((b) => bodies(b))).toEqual([[true], [false]]);
    expect(held()).toEqual(['BrickLanes']);
  });
  it('a closed board drawn by its own address is the board on screen, and reads as ever', async () => {
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })], { closed: true })], { path: '/app/b/b-2' });
    expect(boardsDrawn().map((b) => bodies(b))).toEqual([[true]]);
    expect(held()).toEqual(['BrickTicket', 'BrickTicketMore', 'BrickTicketSessions', 'BrickWorkDiscussion']);
  });
  it('a closed board that is not the one in the address gives way to the last open one', async () => {
    const root = await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })], { closed: true })]);
    expect(location.pathname).toBe('/app/b/b-1');
    expect(root.findAllByType('h1').map(text)).toEqual(['Lanes']);
  });
});

describe('the map (docs/specs/boards.md, "The map")', () => {
  const dig = (id: string, parent: string, placements: Made[], over: object = {}) => board(id, placements, { parent, ...over });
  const shownId = () => location.pathname.split('/').at(-1);
  const plane = () => tree!.root.findAll((n) => n.props.className === 'boards-map')[0];
  const keyed = async (key: string, over: object = {}) => {
    const listeners = (globalThis as any).__keys as ((e: object) => void)[];
    const e = { key, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, target: null, preventDefault: vi.fn(), ...over };
    await act(async () => { for (const l of listeners) l(e); });
    return e;
  };
  let added: typeof globalThis.addEventListener;
  beforeEach(() => {
    const g = globalThis as any;
    g.__keys = [];
    added = g.addEventListener;
    g.addEventListener = (type: string, fn: (e: object) => void) => { if (type === 'keydown') g.__keys.push(fn); };
    g.removeEventListener = (type: string, fn: (e: object) => void) => { if (type === 'keydown') g.__keys = g.__keys.filter((x: unknown) => x !== fn); };
  });
  afterEach(() => { (globalThis as any).addEventListener = added; (globalThis as any).removeEventListener = () => {}; });

  it('draws a dig above its parent and slides the plane up to it', async () => {
    await draw([board('b-1', [lanes({ big: true })]), dig('b-2', 'b-1', [ticket({ big: true })])], { path: '/app/b/b-2' });
    expect(plane().props.style.transform).toBe('translate(0%, 100%)');
    const rooms = tree!.root.findAll((n) => n.props.className === 'boards-map-room').map((n) => [n.props.style.left, n.props.style.top]);
    expect(rooms).toEqual([['0%', '0%'], ['0%', '-100%']]);
  });
  it('moves with Alt and the arrows, and does nothing where there is nowhere to go', async () => {
    await draw([board('b-1', [lanes({ big: true })]), dig('b-2', 'b-1', [ticket({ big: true })]), board('b-3', [question()])], { path: '/app/b/b-1' });
    await keyed('ArrowUp');
    expect(shownId()).toBe('b-2');
    await keyed('ArrowRight');
    expect(shownId()).toBe('b-3');
    const nowhere = await keyed('ArrowUp');
    expect([shownId(), nowhere.preventDefault.mock.calls.length]).toEqual(['b-3', 1]);
    await keyed('ArrowLeft');
    expect(shownId()).toBe('b-1');
    // Without Alt, or in a field with words in it, the arrows are not the map's.
    await keyed('ArrowRight', { altKey: false });
    await keyed('ArrowRight', { target: { tagName: 'TEXTAREA', value: 'half a sentence' } });
    expect(shownId()).toBe('b-1');
  });
  it('follows a dig from the board on screen, and stays put for a dig elsewhere (t-2515)', async () => {
    const a = board('b-1', [lanes({ big: true })]), b = board('b-2', [ticket({ big: true })]);
    await draw([a, b], { path: '/app/b/b-1' });
    await feed({ boards: [a, b, dig('b-3', 'b-2', [question()])] });
    expect(shownId()).toBe('b-1');
    await feed({ boards: [a, b, dig('b-3', 'b-2', [question()]), dig('b-4', 'b-1', [question()])] });
    expect(shownId()).toBe('b-4');
  });
  it('a dig that replaces the stack the page is on takes the page to the new dig', async () => {
    const a = board('b-1', [lanes({ big: true })]), old = dig('b-2', 'b-1', [ticket({ big: true })]);
    await draw([a, old], { path: '/app/b/b-2' });
    await feed({ boards: [a, { ...old, closed: true }, dig('b-3', 'b-1', [question()])] });
    expect(shownId()).toBe('b-3');
  });
  it('a stack of two that replaces the dig the page is on takes the page to its top, not its first floor', async () => {
    const a = board('b-1', [lanes({ big: true })]), old = dig('b-2', 'b-1', [ticket({ big: true })]);
    await draw([a, old], { path: '/app/b/b-2' });
    await feed({ boards: [a, { ...old, closed: true }, dig('b-3', 'b-1', [question()]), dig('b-4', 'b-3', [question()])] });
    expect(shownId()).toBe('b-4');
  });
  it('a dig closed under the page lands on its parent', async () => {
    const a = board('b-1', [lanes({ big: true })]), up = dig('b-2', 'b-1', [ticket({ big: true })]), top = dig('b-3', 'b-2', [question()]);
    await draw([a, up, top], { path: '/app/b/b-3' });
    await feed({ boards: [a, { ...up, closed: true }, { ...top, closed: true }] });
    expect(shownId()).toBe('b-1');
  });
  it('tells loom the board on screen was visited when it comes on screen and when it leaves, quietly', async () => {
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })])], { path: '/app/b/b-1' });
    expect(called('boards.visit')).toEqual([{ board: 'b-1' }]);
    await keyed('ArrowRight');
    expect(called('boards.visit')).toEqual([{ board: 'b-1' }, { board: 'b-1' }, { board: 'b-2' }]);
  });
  it('opens a thread on the board loom names as its entry, once loom says: the address and the visit go to that board alone', async () => {
    f.answers.ThreadEntry = { status: 'loading' };
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })])]);
    expect([location.pathname, called('boards.visit')]).toEqual(['/app/boards', []]);
    await feed({ answers: { ...f.answers, ThreadEntry: { status: 'live', data: { threadEntry: 'b-1' } } } });
    expect([location.pathname, called('boards.visit')]).toEqual(['/app/b/b-1', [{ board: 'b-1' }]]);
  });
  it('visits nothing while the tab is hidden: a line of work that opens then is not marked seen, nor is the board left', async () => {
    const g = globalThis as any, a = board('b-1', [lanes({ big: true })]);
    await draw([a], { path: '/app/b/b-1' });
    expect(called('boards.visit')).toEqual([{ board: 'b-1' }]);
    g.document.visibilityState = 'hidden';
    try {
      f.op.mockClear();
      await feed({ boards: [a, board('b-2', [ticket({ big: true })])] });
      expect(shownId()).toBe('b-2');
      // b-1 was seen until now, so leaving it is a visit; b-2 has not been seen.
      expect(called('boards.visit')).toEqual([{ board: 'b-1' }]);
    } finally { delete g.document.visibilityState; }
  });
  it('on a phone the map is behind a button: a swipe moves only while the map is up, and it stays up until dismissed', async () => {
    await draw([board('b-1', [lanes({ big: true })]), dig('b-2', 'b-1', [ticket({ big: true })], { mark: 'needs-you' })], { path: '/app/b/b-1' });
    const one = (name: string) => tree!.root.findAll((n) => n.props.className === name)[0];
    const swipe = async (dx: number, dy: number) => act(async () => {
      one('boards-map-sheet').props.onTouchStart({ touches: [{ clientX: 100, clientY: 300 }] });
      one('boards-map-sheet').props.onTouchEnd({ changedTouches: [{ clientX: 100 + dx, clientY: 300 + dy }] });
    });
    // The board takes no touches of its own: scrolling a brick to its end can never move the map.
    expect([one('boards-stage').props.onTouchStart, one('boards-stage').props.onTouchEnd]).toEqual([undefined, undefined]);
    // The button says what waits elsewhere; with the map down a swipe is nothing.
    expect([one('boards-map-open').props['aria-label'], one('boards-map-open').props['data-mark'], one('boards-map-sheet').props['data-up']]).toEqual(['Map, a board needs you', 'needs-you', false]);
    await swipe(0, 120);
    expect(shownId()).toBe('b-1');
    await act(async () => one('boards-map-open').props.onClick());
    expect(one('boards-map-sheet').props['data-up']).toBe(true);
    // Up: a swipe down brings the board above, a swipe up the one below, and the map stays up through both.
    await swipe(0, 120);
    expect([shownId(), one('boards-map-sheet').props['data-up']]).toEqual(['b-2', true]);
    await swipe(0, -120);
    expect([shownId(), one('boards-map-sheet').props['data-up']]).toEqual(['b-1', true]);
    // A short drag, or a slanted one, is not a swipe.
    await swipe(0, 40);
    await swipe(100, 90);
    expect(shownId()).toBe('b-1');
    // Dismissed by its Done, by a tap beside the map (not one on it), or by choosing a room, which also goes there.
    await act(async () => one('boards-map-done').props.onClick());
    expect(one('boards-map-sheet').props['data-up']).toBe(false);
    await act(async () => one('boards-map-open').props.onClick());
    const sheet = {};
    await act(async () => one('boards-map-sheet').props.onClick({ target: {}, currentTarget: sheet }));
    expect(one('boards-map-sheet').props['data-up']).toBe(true);
    await act(async () => one('boards-map-sheet').props.onClick({ target: sheet, currentTarget: sheet }));
    expect(one('boards-map-sheet').props['data-up']).toBe(false);
    await act(async () => one('boards-map-open').props.onClick());
    const room = tree!.root.findAll((n) => n.props.className === 'boards-room').find((r) => r.props.href === '/app/b/b-2')!;
    await act(async () => room.props.onClick({ button: 0, preventDefault() {} }));
    expect([shownId(), one('boards-map-sheet').props['data-up']]).toEqual(['b-2', false]);
  });
  it('a thread with one open board shows it as one room with its mark', async () => {
    await draw([board('b-1', [lanes({ big: true })], { mark: 'working' })], { path: '/app/b/b-1' });
    expect(tree!.root.findAll((n) => n.props.className === 'boards-room').map((r) => [r.props['aria-label'], r.props['data-mark']])).toEqual([['Lanes, working', 'working']]);
  });
  it('the minimap carries each board\'s mark, and its room goes to the board', async () => {
    await draw([board('b-1', [lanes({ big: true })]), board('b-2', [ticket({ big: true })], { mark: 'needs-you' })], { path: '/app/b/b-1' });
    const rooms = tree!.root.findAll((n) => n.props.className === 'boards-room');
    expect(rooms.map((r) => [r.props['aria-label'], r.props['data-mark']])).toEqual([['Lanes', undefined], ['Ticket, needs you', 'needs-you']]);
    await act(async () => rooms[1].props.onClick({ preventDefault() {}, button: 0 }));
    expect(shownId()).toBe('b-2');
  });
});

describe('the address', () => {
  it('holds one id and the page keeps nothing else: no query, no fragment, nothing stored', async () => {
    const first = board('b-1', [lanes({ big: true }), ticket({ flagged: true })]);
    await draw([first]);
    await act(async () => articles()[1].props.onPointerEnter());
    await act(async () => articles()[1].findAll((n) => n.props.className === 'board-maximize')[0].props.onClick());
    await click(chipElement({ brick: 'project', params: { project: 'garden' } }));
    await click({ a: { getAttribute: () => '?ticket=t-12' } });
    await act(async () => tree!.root.findAll((n) => n.props.className === 'boards-presence')[0].props.onClick());
    await type('hello');
    await submit();
    await feed({ boards: [first, board('b-2', [ticket({ big: true })])] });
    await feed({ boards: [] });
    expect(f.went).toEqual(['/app/b/b-1', '/app/b/b-2', '/app/t/' + encodeURIComponent(thread)]);
    for (const path of f.went) expect(path).not.toMatch(/[?#]/);
    expect(location.search).toBe('');
    expect(location.hash).toBe('');
    // The one thing kept is the composer's draft, in local storage, and it is gone once the send is acknowledged.
    for (const [area, key] of f.stored.mock.calls) expect([area, key]).toEqual(['local', draftKey]);
    expect([...f.local.keys(), ...f.session.keys()]).toEqual([]);
  });
});

describe('a restart', () => {
  it('asks whether the build changed when the live read is live, and stays when it has not', async () => {
    await draw([]);
    expect(f.build).toHaveBeenCalledTimes(1);
    expect(f.reload).not.toHaveBeenCalled();
  });
  it('asks again when the live read comes back, and reloads onto a new build', async () => {
    await draw([board('b-1', [lanes({ big: true })])]);
    await feed({ status: 'error' });
    expect(f.build).toHaveBeenCalledTimes(1);
    f.build.mockResolvedValue(true);
    await feed({ status: 'live' });
    expect(f.build).toHaveBeenCalledTimes(2);
    expect(f.reload).toHaveBeenCalledTimes(1);
  });
  it('does not ask while the read is not live', async () => {
    f.status = 'loading'; f.build.mockResolvedValue(true);
    await draw([]);
    expect(f.build).not.toHaveBeenCalled();
    expect(f.reload).not.toHaveBeenCalled();
  });
  it('waits until the input is empty', async () => {
    await draw([]);
    await type('half a thought');
    await feed({ status: 'error' });
    f.build.mockResolvedValue(true);
    await feed({ status: 'live' });
    expect(f.reload).not.toHaveBeenCalled();
    await type('   ');
    expect(f.reload).toHaveBeenCalledTimes(1);
  });
  it('waits while a draft kept from before is in the input, though nothing was typed on this page', async () => {
    const { writeDraft } = await import('../pieces/comms/drafts');
    writeDraft('sam', thread, { id: 'abcdefghijklmnop', text: 'kept from before' });
    f.build.mockResolvedValue(true);
    await draw([]);
    expect(f.build).toHaveBeenCalledTimes(1);
    expect(typed()).toBe('kept from before');
    expect(f.reload).not.toHaveBeenCalled();
  });
  it('waits for a typed draft, and the draft is there again after the member reloads by hand', async () => {
    await draw([]);
    await type('do not lose this');
    f.build.mockResolvedValue(true);
    await feed({ status: 'error' });
    await feed({ status: 'live' });
    expect(f.reload).not.toHaveBeenCalled();
    // The member reloads: a new page, the same browser's storage.
    f.build.mockResolvedValue(false);
    await redraw();
    expect(typed()).toBe('do not lose this');
  });
  it('waits until nothing is being sent', async () => {
    let delivered!: () => void;
    f.op.mockImplementation((name: string) => (name === 'comms.send' ? new Promise<void>((done) => { delivered = done; }) : Promise.resolve()));
    await draw([]);
    await type('hello');
    await submit();
    await type('');
    await feed({ status: 'error' });
    f.build.mockResolvedValue(true);
    await feed({ status: 'live' });
    expect(f.reload).not.toHaveBeenCalled();
    await act(async () => delivered());
    expect(f.reload).toHaveBeenCalledTimes(1);
  });
});

describe('the draft', () => {
  const other = 'th:board-sam-mira';
  it('survives a reload: what was typed and not sent comes back in the same conversation, and nothing was sent', async () => {
    await draw([]);
    await type('half a thought');
    expect(JSON.parse(f.local.get(draftKey)!)).toEqual({ id: expect.stringMatching(/^[a-z2-7]{16}$/), text: 'half a thought' });
    await redraw();
    expect(typed()).toBe('half a thought');
    expect(called('comms.send')).toEqual([]);
  });
  it('is kept per conversation and per member: another conversation has its own, and going back brings the first back', async () => {
    await draw([]);
    await type('for art');
    await redraw({ thread: other });
    expect(typed()).toBe('');
    await type('for mira');
    await redraw();
    expect(typed()).toBe('for art');
    await redraw({ thread: other });
    expect(typed()).toBe('for mira');
    // Another member signed in on this browser sees none of sam's.
    await redraw({ member: 'kim' });
    expect(typed()).toBe('');
  });
  it('is the desktop\'s draft for the conversation: words kept by the desktop\'s composer are here, and these are there', async () => {
    const { readDraft, writeDraft } = await import('../pieces/comms/drafts');
    writeDraft('sam', thread, { id: 'abcdefghijklmnop', text: 'from the desktop' });
    await draw([]);
    expect(typed()).toBe('from the desktop');
    await type('from the boards');
    expect(readDraft('sam', thread).text).toBe('from the boards');
  });
  it('is cleared when the send is acknowledged, and stays cleared after a reload', async () => {
    await draw([]);
    await type('send me');
    await submit();
    expect(typed()).toBe('');
    expect(f.local.has(draftKey)).toBe(false);
    await redraw();
    expect(typed()).toBe('');
  });
  it('keeps words typed while a send was on its way when that send is acknowledged', async () => {
    let delivered!: () => void;
    f.op.mockImplementation((name: string) => (name === 'comms.send' ? new Promise<void>((done) => { delivered = done; }) : Promise.resolve()));
    await draw([]);
    await type('first');
    await submit();
    await type('first, and more');
    await act(async () => delivered());
    expect(typed()).toBe('first, and more');
    expect(JSON.parse(f.local.get(draftKey)!).text).toBe('first, and more');
  });
  it('is kept when a send fails, as the desktop keeps it, and sending again carries the same id so it cannot post twice', async () => {
    f.op.mockImplementation((name: string) => (name === 'comms.send' ? Promise.reject(new Error('lost')) : Promise.resolve()));
    await draw([]);
    await type('send once');
    await submit();
    const first = called('comms.send')[0] as { clientId: string };
    expect(typed()).toBe('send once');
    await redraw();
    expect(typed()).toBe('send once');
    f.op.mockReset().mockResolvedValue(undefined);
    await submit();
    expect(called('comms.send')).toEqual([expect.objectContaining({ clientId: first.clientId, words: 'send once' })]);
    expect(typed()).toBe('');
    expect(f.local.has(draftKey)).toBe(false);
  });
  it('keeps the whole of a long draft, as the desktop does (it sets no size, count or age limit)', async () => {
    const long = 'x'.repeat(100_000);
    await draw([]);
    await type(long);
    await redraw();
    expect(typed()).toBe(long);
  });
  it('still works when the browser keeps nothing: the box holds the words, and a stored draft that cannot be read is none', async () => {
    const quiet = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    await draw([]);
    await type('nowhere to keep it');
    expect(typed()).toBe('nowhere to keep it');
    quiet.mockRestore();
    f.local.set(draftKey, '{not json');
    await redraw();
    expect(typed()).toBe('');
  });
  it('is in no request the page makes, in no address and in no other storage', async () => {
    const words = 'private unsent words';
    await one([lanes({ big: true }), ticket({ flagged: true })]);
    await type(words);
    await act(async () => articles()[1].props.onPointerEnter());
    await click(chipElement({ brick: 'project', params: { project: 'garden' } }));
    await feed({ status: 'error' });
    await feed({ status: 'live' });
    const asked = JSON.stringify([f.op.mock.calls, f.door.mock.calls, f.build.mock.calls, f.asked.mock.calls]);
    expect(asked).not.toContain(words);
    for (const path of f.went) expect(path).not.toContain('private');
    expect(location.search + location.hash).toBe('');
    expect([...f.session.keys()]).toEqual([]);
    expect([...f.local.keys()]).toEqual([draftKey]);
  });
});

describe('a body that has not arrived', () => {
  const made = { arrive: (_module: { default: () => unknown }) => {} };
  afterEach(() => { for (const name of ['slow', 'gone']) delete bricks[name]; });
  it('keeps its placement\'s rectangle and heading and says loading, then draws in the same rectangle', async () => {
    const { lazy, createElement } = await import('react');
    bricks.slow = { ...bricks.ticket, title: () => 'Slow one', Body: lazy(() => new Promise<{ default: () => never }>((arrive) => { made.arrive = arrive as never; })) };
    await one([lanes({ big: true }), placed('slow', { ticket: 't-7' }), ticket()]);
    const [, slow, after] = articles();
    const rectangle = { ...slow.props.style };
    expect(rectangle.width).toBeGreaterThan(0);
    expect(text(slow.findByType('h2'))).toBe('Slow one');
    expect(text(slow.children[1] as Node)).toBe('Loading…');
    // The bricks beside it are drawn: one body on its way holds nothing else back.
    expect(text(after)).toContain('Mend the gate');
    await act(async () => { made.arrive({ default: () => createElement('p', null, 'Here now') }); });
    expect(text(articles()[1].children[1] as Node)).toBe('Here now');
    expect(articles()[1].props.style).toEqual(rectangle);
  });
  it('says so in its own placement when its module cannot be fetched, and leaves the rest of the board drawn', async () => {
    const { lazy } = await import('react');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    bricks.gone = { ...bricks.ticket, Body: lazy(() => Promise.reject(new Error('404'))) };
    brickRetryMs.splice(0);
    await one([lanes({ big: true }), placed('gone', { ticket: 't-7' }), ticket()]);
    expect(text(articles()[1].children[1] as Node)).toBe('Sorry, this brick didn’t load.Try againError: 404');
    expect(text(articles()[2])).toContain('Mend the gate');
    expect(f.reload).not.toHaveBeenCalled();
    quiet.mockRestore();
  });
  it('fetches a body again by itself when the first fetch fails, saying only that it is, and draws it when it arrives', async () => {
    const { later } = await import('./bricks');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let asks = 0;
    bricks.shaky = { ...bricks.ticket, ...later(() => (++asks === 1 ? Promise.reject(new Error('404')) : Promise.resolve(() => h('p', null, 'Here after all')))) };
    brickRetryMs.splice(0, brickRetryMs.length, 5);
    await one([lanes({ big: true }), placed('shaky', { ticket: 't-7' })]);
    expect(text(articles()[1].children[1] as Node)).toBe('Getting this brick again…');
    await act(async () => { await new Promise((done) => setTimeout(done, 40)); });
    expect(text(articles()[1].children[1] as Node)).toBe('Here after all');
    expect(asks).toBe(2);
    quiet.mockRestore();
  });
  it('offers to try again once its own tries are spent, and the press fetches it again', async () => {
    const { later } = await import('./bricks');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let asks = 0, works = false;
    bricks.shaky = { ...bricks.ticket, ...later(() => (asks++, works ? Promise.resolve(() => h('p', null, 'Here after all')) : Promise.reject(new Error('404')))) };
    brickRetryMs.splice(0);
    await one([lanes({ big: true }), placed('shaky', { ticket: 't-7' })]);
    const again = articles()[1].findAll((node) => node.type === 'button' && text(node) === 'Try again')[0];
    works = true;
    await act(async () => { again.props.onClick(); });
    await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
    expect(text(articles()[1].children[1] as Node)).toBe('Here after all');
    expect(asks).toBe(2);
    quiet.mockRestore();
  });
  it('takes the new build when a module is gone because loom was deployed, unless something is typed', async () => {
    const { lazy } = await import('react');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    bricks.gone = { ...bricks.ticket, Body: lazy(() => Promise.reject(new Error('404'))) };
    // The page looked when its read went live, and there was no new build then. There is one by the time the module is asked for.
    f.build.mockResolvedValueOnce(false).mockResolvedValue(true);
    await one([lanes({ big: true })]);
    await type('half a thought');
    brickRetryMs.splice(0);
    await feed({ boards: [board('b-1', [lanes({ big: true }), placed('gone', { ticket: 't-7' })])] });
    // That loom was updated is said once, in the header row; the placement says only its own sorry and Try again.
    expect(text(articles()[1].children[1] as Node)).toBe('Sorry, this brick didn’t load.Try againError: 404');
    expect(articles()[1].findAll((node) => node.type === 'button').map((node) => text(node))).not.toContain('Reload now');
    // With the brick that did not load, two notices: folded to one count, each in full in what it opens.
    expect(fold().map(text)).toEqual(['2 notices']);
    expect(await told()).toBe('loom was updated: the page reloads when your message is sent or cleared.Reload now1 brick didn’t load.Try all again');
    expect(f.reload).not.toHaveBeenCalled();
    await type('');
    expect(f.reload).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
  });
});

describe('now', () => {
  // Which selections an asking names, and what the placement shows meanwhile, is in ./pace.test.tsx.
  const post = (path: string, ok = true, init: object = { method: 'POST' }) => { f.door.mockResolvedValueOnce({ ok }); return fetch(path, init); };
  it('asks for the bricks\' data the moment loom answers a write of this page, whichever helper sent it', async () => {
    await one([lanes(), ticket()]);
    f.asked.mockClear();
    // An operation, and the desktop's own command doors the bricks reuse.
    for (const path of ['/api/tasks/command', '/api/tempo/runNow', '/api/bridges/command', '/api/secrets/set', '/api/inbox/answer', '/api/comms/send']) {
      const reply = await post(path);
      expect(reply).toEqual({ ok: true });
      expect(f.asked).toHaveBeenCalledTimes(1); f.asked.mockClear();
    }
    // The request went to loom as it was given.
    expect(f.door.mock.calls.at(-1)).toEqual(['/api/comms/send', { method: 'POST' }]);
  });
  it('asks nothing for a write loom refused, for a read, for another door, or for the two writes that change no brick', async () => {
    await one([lanes(), ticket()]);
    f.asked.mockClear();
    await post('/api/tasks/command', false);
    await post('/api/tasks/command', true, {});
    await post('/app/boards', true, { method: 'GET' });
    await post('/appearance/prefs');
    await post('/api/boards/seen');
    await post('/api/boards/act');
    f.door.mockRejectedValueOnce(new Error('offline'));
    await expect(fetch('/api/tasks/command', { method: 'POST' })).rejects.toThrow('offline');
    expect(f.asked).not.toHaveBeenCalled();
  });
  it('asks when the tab is seen again after being hidden, and not while it is hidden', async () => {
    const heard: (() => void)[] = [], page = document as unknown as Record<string, unknown>;
    page.addEventListener = (name: string, fn: () => void) => { if (name === 'visibilitychange') heard.push(fn); };
    page.removeEventListener = (_name: string, fn: () => void) => { heard.splice(heard.indexOf(fn), 1); };
    try {
      await one([lanes(), ticket()]);
      f.asked.mockClear();
      page.visibilityState = 'hidden';
      for (const fn of [...heard]) fn();
      expect(f.asked).not.toHaveBeenCalled();
      page.visibilityState = 'visible';
      for (const fn of [...heard]) fn();
      expect(f.asked).toHaveBeenCalledTimes(1);
      await act(async () => tree?.unmount()); tree = undefined;
      expect(heard).toEqual([]);
    } finally { delete page.addEventListener; delete page.removeEventListener; delete page.visibilityState; }
  });
  it('gives every open placement a refresh control named for its brick, and a closed board none', async () => {
    await one([lanes({ big: true }), ticket()]);
    expect(articles().map((a) => a.findAll((n) => n.props.className === 'board-refresh').map((b) => [b.props['aria-label'], b.props.title]))).toEqual([[['Refresh Lanes', 'Refresh']], [['Refresh Ticket', 'Refresh']]]);
    await act(async () => tree?.unmount());
    await draw([board('b-1', [ticket()], { closed: true })], { path: '/app/b/b-1' });
    expect(tree!.root.findAll((n) => n.props.className === 'board-refresh')).toEqual([]);
  });
});

describe('a token asked for from the household brick, when its body goes away while loom is asked', () => {
  const setup = {
    defaultAgent: 'art', members: [{ id: 'sam', role: 'owner', fullOwner: true, agents: [] }],
    agents: [{ id: 'art', spriteVersion: null, about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot', github: [], removedAt: null }],
    tokens: [], sessions: [],
  };
  const BEARER = 'loom_' + 'Q7'.repeat(21) + 'x';
  let answer!: (reply: { status: number; body?: unknown } | 'no reply') => void;
  beforeEach(() => {
    forgetTokenNotices();
    f.answers.householdSetup = { status: 'live', data: { householdSetup: setup, boxes: [] } };
    f.answers.programSetup = { status: 'live', data: { programSetup: { owner: 'sam', catalogue: { records: [], operations: [] }, tokens: [] } } };
    f.door.mockReset().mockImplementation((url: string) => {
      if (url !== '/api/signin/token') return Promise.reject(new Error('not asked here: ' + url));
      return new Promise((resolve, reject) => { answer = (reply) => (reply === 'no reply' ? reject(new TypeError('Failed to fetch')) : resolve({ ok: reply.status < 300, status: reply.status, json: async () => reply.body })); });
    });
  });
  const household = (over?: Partial<Made>) => placed('household', {}, over);
  /** loom's live answer of the setup now lists a token of this label. */
  const listed = (label: string) => feed({ answers: { ...f.answers, householdSetup: { status: 'live', data: { householdSetup: { ...setup, tokens: [{ fingerprint: 'f1', label, kind: 'owner', expired: false, identity: 'sam', createdAt: '2026-11-28T00:00:00Z', expiresAt: null, revokedAt: null, lastUsedAt: null }] }, boxes: [] } } } });
  const words = () => text(tree!.root);
  const tokenReports = () => called('boards.act').filter((input) => input.action === 'token');
  async function ask(label: string) {
    const form = () => tree!.root.findAll((n) => n.type === 'form' && n.props['aria-label'] === 'Make a token')[0];
    await act(async () => tree!.root.findAll((n) => n.type === 'button' && text(n) === 'Make a token…')[0].props.onClick());
    await act(async () => form().findAll((n) => n.type === 'input' && n.props['aria-label'] === 'Token label')[0].props.onChange({ target: { value: label } }));
    await act(async () => { form().props.onSubmit({ preventDefault() {} }); });
    expect(f.door).toHaveBeenCalledTimes(1);
  }
  const reply = (r: Parameters<typeof answer>[0]) => act(async () => { answer(r); await new Promise((done) => setTimeout(done, 0)); });
  const MAYBE = 'Token creation for “pump-laptop” (Household member) may have completed.';
  const MADE = 'Token “pump-laptop” (Household member) was made after its form went away, so its value cannot be shown.';

  it('folded: the household brick drawn again says it may have been made; loom makes it, the board is told and the brick says its value is lost', async () => {
    const mine = household({ big: true }), other = ticket();
    await one([mine, other], {}, { area: { w: 500, h: 700 } });
    await ask('pump-laptop');
    // The agent makes the ticket the big one: on this narrow board the household brick folds, and its body is gone.
    await feed({ boards: [board('b-1', [{ ...mine, big: false }, { ...other, big: true }])] });
    expect(chips().map(text)).toContain('Household');
    expect(words()).not.toContain('Make a token');
    await feed({ boards: [board('b-1', [{ ...mine, big: true }, other])] });
    expect(await told()).toContain(MAYBE);
    await reply({ status: 200, body: { ok: true, value: { token: BEARER } } });
    expect(tokenReports()).toEqual([{ board: 'b-1', placement: mine.id, action: 'token', detail: { label: 'pump-laptop', kind: 'member' } }]);
    expect(await told()).toContain(MADE);
    expect(await told()).not.toContain('may have completed');
    expect(JSON.stringify((tree as unknown as { toJSON(): unknown }).toJSON())).not.toContain(BEARER);
    // It is the member's to dismiss; the token appearing in the list does not end it, since its value is still lost.
    await listed('pump-laptop');
    expect(await told()).toContain(MADE);
    await act(async () => tree!.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === 'Dismiss the notice for pump-laptop')[0].props.onClick());
    expect(await told()).not.toContain('pump-laptop” (Household');
  });

  it('removed: a household brick placed again shows it, and keeps saying it while loom gives no answer that settles it', async () => {
    const mine = household({ big: true }), other = ticket();
    await one([mine, other]);
    await ask('pump-laptop');
    await feed({ boards: [board('b-1', [{ ...other, big: true }])] });
    expect(articles().map((a) => text(a.findByType('h2')))).toEqual(['Ticket']);
    // The brick is gone, and the header row says it may have been made: the notice is the page's, not the brick's.
    expect(await told()).toContain(MAYBE);
    await reply({ status: 503, body: '<html>busy</html>' });
    const again = household();
    await feed({ boards: [board('b-1', [{ ...other, big: true }, again])] });
    expect(articles().map((a) => a.props['data-form'])).toEqual(['primary', 'side']);
    expect(await told()).toContain(MAYBE);
    expect(tokenReports()).toEqual([]);
    // Seen in the token list: it was made after all, and the notice ends.
    await listed('pump-laptop');
    expect(await told()).not.toContain(MAYBE);
  });

  it('another board shown: its household brick shows it at once, and a late refusal ends it', async () => {
    const mine = household({ big: true });
    await draw([board('b-1', [mine, ticket()])]);
    await ask('pump-laptop');
    // A new board joins the trail and is the one shown; the first board's bodies are not drawn.
    await feed({ boards: [board('b-1', [mine, ticket()]), board('b-2', [lanes({ big: true }), household()])] });
    expect(tree!.root.findAll((n) => n.type === 'section' && n.props['data-live'] === true).map((n) => n.props['aria-label'])).toEqual(['Lanes']);
    expect(await told()).toContain(MAYBE);
    await reply({ status: 409, body: { error: 'A live token already has that label' } });
    expect(await told()).not.toContain('may have completed');
    expect(tokenReports()).toEqual([]);
  });

  it('another board shown and no reply at all: it may have been made, and the board is told nothing', async () => {
    const mine = household({ big: true });
    await draw([board('b-1', [mine, ticket()])]);
    await ask('pump-laptop');
    await feed({ boards: [board('b-1', [mine, ticket()]), board('b-2', [lanes({ big: true })])] });
    await reply('no reply');
    await feed({ boards: [board('b-1', [mine, ticket()]), board('b-2', [lanes({ big: true }), household()])] });
    expect(await told()).toContain(MAYBE);
    expect(tokenReports()).toEqual([]);
  });
});

describe('a compare board (docs/specs/boards.md, "Layouts")', () => {
  const pond = (over?: Partial<Made>) => placed('lanes', { project: 'pond' }, over);
  const tools = (a: Node) => a.findAll((n) => typeof n.props.className === 'string' && /^board-(maximize|remove|refresh)$/.test(n.props.className)).map((n) => n.props.className);
  it('draws every brick big, side by side in rank order, with remove and refresh and no maximize, and no folded row', async () => {
    await one([lanes({ big: true }), pond(), ticket()], { layout: 'compare' });
    expect(forms()).toEqual(['primary', 'primary', 'primary']);
    const xs = articles().map((a) => Number(/translate\(([\d.]+)px/.exec(a.props.style.transform)![1]));
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(new Set(articles().map((a) => a.props.style.width)).size).toBe(1);
    expect(articles().map(tools)).toEqual(Array(3).fill(['board-refresh', 'board-remove']));
    expect(tree!.root.findAll((n) => n.props.className === 'boards-folded')).toEqual([]);
    expect(tree!.root.findAll((n) => n.props['data-layout'] === 'compare').map((n) => n.props.className)).toEqual(['boards-field boards-field-all-big']);
  });
  it('the same bricks on a focus board keep their maximize and folded row: the controls follow the layout', async () => {
    await one([lanes({ big: true }), pond(), ticket()], { layout: 'focus' });
    expect(forms()).toEqual(['primary', 'side', 'side']);
    expect(articles().map(tools)).toEqual([['board-refresh', 'board-remove'], ['board-refresh', 'board-maximize', 'board-remove'], ['board-refresh', 'board-maximize', 'board-remove']]);
    expect(tree!.root.findAll((n) => n.props.className === 'boards-folded')).toHaveLength(1);
  });
  it('on a phone stacks them in rank order, each the full width, one under the other', async () => {
    const list = [pond(), lanes({ big: true }), ticket()];
    await one(list, { layout: 'compare' }, { area: { w: 390, h: 640 } });
    expect(forms()).toEqual(['primary', 'primary', 'primary']);
    expect(articles().map((a) => text(a.findByType('small')))).toEqual(['pond', 'garden', 't-7']);
    const ys = articles().map((a) => Number(/translate\(0px, ([\d.]+)px\)/.exec(a.props.style.transform)![1]));
    expect(ys[0]).toBe(0);
    expect(ys[1]).toBeGreaterThan(ys[0]);
    expect(ys[2]).toBeGreaterThan(ys[1]);
    expect(articles().map((a) => a.props.style.width)).toEqual([390, 390, 390]);
  });
  it('closing it goes back to the board before it on the trail, and nothing is written to that board', async () => {
    const before = board('b-1', [lanes({ big: true }), ticket()]), compare = board('b-2', [lanes({ big: true }), pond()], { layout: 'compare' });
    const root = await draw([before, compare], { path: '/app/b/b-2' });
    expect(location.pathname).toBe('/app/b/b-2');
    const shownBoard = root.findAll((n) => n.props.className === 'boards-board' && n.props['data-live'] === true && n.props['aria-label'] === 'Lanes');
    expect(shownBoard).toHaveLength(1);
    const close = shownBoard[0].findAll((n) => n.type === 'button' && n.props['aria-label'] === 'Close board')[0];
    await act(async () => close.props.onClick());
    expect(f.op.mock.calls.filter(([op]) => op.startsWith('boards.') && op !== 'boards.visit').map(([op, input]) => [op, input])).toEqual([['boards.close', { board: 'b-2' }]]);
    await feed({ boards: [before, { ...compare, closed: true }] });
    expect(location.pathname).toBe('/app/b/b-1');
    expect(forms()).toEqual(['primary', 'side']);
    // Only the close was called: no change, no maximize, nothing on the board it came back to.
    expect(f.op.mock.calls.map(([op]) => op).filter((op) => op.startsWith('boards.') && op !== 'boards.visit')).toEqual(['boards.close']);
  });
  it('a focus board closed by the member lands as any board does (the map)', async () => {
    const first = board('b-1', [lanes({ big: true })]), second = board('b-2', [ticket({ big: true })]);
    const root = await draw([first, second], { path: '/app/b/b-2' });
    const close = root.findAll((n) => n.type === 'button' && n.props['aria-label'] === 'Close board').at(-1)!;
    await act(async () => close.props.onClick());
    await feed({ boards: [first, { ...second, closed: true }] });
    expect(location.pathname).toBe('/app/b/b-1');
  });
});
