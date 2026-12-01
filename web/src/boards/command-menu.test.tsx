// @vitest-environment happy-dom
/** The command menu (docs/specs/boards.md, "The command menu"): Ctrl+K and the launcher's keys open one menu that
 * places a brick from the catalogue (asking for a record first where the brick needs one), runs a few actions, and
 * goes to a conversation. In a real document (happy-dom, ./dom.test.helper.ts), because the menu is shadcn's Command
 * (cmdk) in Radix's dialog, which draws through a portal and listens on the document; the data hook, the operations,
 * the conversation and the storage are faked, as in threads.test.tsx. Keys are real key presses on the box. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
import { act, create } from './dom.test.helper';
import { bricks as served, catalogue } from '../../../src/core/boards/bricks';

type Answer = { status: string; data?: unknown; settling?: boolean };
const f = vi.hoisted(() => ({
  listeners: new Set<() => void>(), version: 0,
  answers: {} as Record<string, Answer | ((variables: Record<string, unknown>) => Answer)>, asked: [] as string[], once: [] as string[],
  op: vi.fn(), stored: vi.fn(), went: [] as string[],
}));
// The page's own module draws the app into #root when it is loaded; here nothing is drawn there. Every other root is real.
vi.mock('react-dom/client', async (original) => {
  const real = await original<typeof import('react-dom/client')>();
  return { ...real, createRoot: (container: Element | null, options?: object) => (container ? real.createRoot(container, options) : { render() {}, unmount() {} }) };
});
vi.mock('../access', () => ({ wearMotion() {}, motionQuery: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }), reducedMotion: () => true }));
vi.mock('../signin/use-session', () => ({ useSession: () => ({ session: null, login() {}, message: '' }) }));
vi.mock('../contexts/portrait', async () => { const { createElement } = await import('react'); return { Portrait: () => createElement('art-sprite') }; });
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
  return { emptyTail: { last: 0, read: 0, working: false, conversation: '', status: 'connecting' }, threadId: (prefix: string, parts: string[]) => prefix + parts.join('-'),
    TranscriptPage: ({ id }: { id: string }) => createElement('transcript-of', { id }) };
});
vi.mock('./build', () => ({ buildChanged: async () => false }));
vi.mock('../data/operation', () => ({ memberOperation: f.op }));
vi.mock('../data/id', () => { let n = 0; return { newId: () => 'new-' + ++n }; });
vi.mock('../data/graphql', async () => {
  const { useSyncExternalStore } = await import('react');
  const read = (record: string[], query: string, variables: Record<string, unknown>, options?: { pause?: boolean }) => {
    useSyncExternalStore((fn) => { f.listeners.add(fn); return () => { f.listeners.delete(fn); }; }, () => f.version);
    if (options?.pause) return { status: 'loading' };
    const name = /query (\w+)/.exec(query)?.[1] ?? query, said = record === f.once ? JSON.stringify([name, variables]) : name;
    if (!record.includes(said)) record.push(said);
    const answer = f.answers[name];
    return typeof answer === 'function' ? answer(variables) : answer ?? { status: 'live', data: null };
  };
  return {
    useDataOnce: (query: string, variables: Record<string, unknown>, options?: { pause?: boolean }) => read(f.once, query, variables, options),
    useDataQuery: (query: string, variables: Record<string, unknown> | undefined, options?: { pause?: boolean }) => read(f.asked, query, variables ?? {}, options),
  };
});
import { Page } from './main';
import { CommandMenu, forgetCatalogue, offered, refusal, score } from './command-menu';
import { loadBricks } from './bricks';

await loadBricks();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Node = import('./dom.test.helper').DomNode;
const text = (n: Node | string): string => (typeof n === 'string' ? n : n.element.textContent ?? '');
let tree: import('./dom.test.helper').DomTree | undefined;
const mount = (element: unknown) => act(async () => { tree = create(element as never); });
const unmount = () => act(async () => { tree?.unmount(); tree = undefined; });
const feed = (answers: typeof f.answers) => act(async () => { Object.assign(f.answers, answers); f.version++; for (const fn of [...f.listeners]) fn(); });
const called = (name: string) => f.op.mock.calls.filter(([op]) => op === name).map(([, input]) => input);
const buttons = () => tree!.root.findAllByType('button');
const press = (label: string) => act(async () => { await buttons().find((b) => text(b) === label || b.props['aria-label'] === label)!.props.onClick(); });
const dialog = () => tree!.root.findAll((n) => n.props.role === 'dialog')[0];
const box = () => dialog().findAll((n) => n.type === 'input' && n.props.role === 'combobox')[0];
const typed = (words: string) => act(async () => box().props.onChange({ target: { value: words } }));
/** A key pressed in the box, as the browser sends it: it reaches the box, cmdk's list and Radix's dialog. */
const keyOn = (element: Element, name: string) => act(async () => { element.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
const key = (name: string) => keyOn(box().element, name);
const options = () => dialog().findAll((n) => n.props.role === 'option');
const active = () => options().filter((o) => o.props['aria-selected'] === true).map(text);
/** The groups as drawn: each one's heading, then its options' words. */
const drawn = () => dialog().findAll((n) => n.props.role === 'group').map((g) => [text(dialog().findAll((n) => n.props.id === g.props['aria-labelledby'])[0]), ...g.findAll((n) => n.props.role === 'option').map(text)]);
/** A chord of the desktop's launcher keys, pressed on the window as the browser sends it (shell/shortcuts.ts listens there). */
const hear = (name: string, event: KeyboardEventInit = {}) => act(async () => { dispatchEvent(new KeyboardEvent(name, { bubbles: true, cancelable: true, ...event })); });
const chord = (code: string, k: string, mods: object = { ctrlKey: true }): KeyboardEventInit => ({ code, key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false, ...mods });
const ctrlK = async () => { await hear('keydown', chord('KeyK', 'k')); await hear('keyup', chord('KeyK', 'k', {})); };
const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

const row = (id: string, over: object = {}) => ({ id, conversation: 'cv-' + id, venue: 'loom', title: 'About ' + id, agent: 'art', project: null, member: 'sam', pinned: false, archivedAt: null,
  lastAt: '2026-11-27T10:00:00Z', readSeq: 0, working: false, stopRequested: false, unread: false, ...over });
const threads = [
  row('th:old', { lastAt: '2026-11-25T10:00:00Z', title: 'The gate' }),
  row('th:new', { lastAt: '2026-11-27T09:00:00Z', title: 'The pond', agent: 'mira', working: true, unread: true }),
  row('th:pin', { lastAt: '2026-11-20T10:00:00Z', title: 'Standing orders', pinned: true }),
];
const listed = (rows = threads, agents = ['art', 'mira']) => ({ BoardsThreads: { status: 'live', data: { homeComms: { member: 'sam', agents }, commsThreads: rows } } });
/** What loom lists a member who is not a household owner. */
const memberCatalogue = () => ({ bricks: catalogue({ owner: false }), layouts: [] });
const answering = (over: Record<string, (input: any) => unknown> = {}) => f.op.mockImplementation(async (name: string, input: unknown) => (over[name] ? over[name](input) : name === 'bricks.catalogue' ? memberCatalogue() : undefined));

const realHistory = { push: history.pushState.bind(history), replace: history.replaceState.bind(history) };
beforeEach(() => {
  f.answers = {}; f.asked = []; f.once = []; f.went.length = 0;
  f.op.mockReset(); answering(); f.stored.mockReset();
  forgetCatalogue();
  realHistory.replace(null, '', '/app/boards');
  // Where the page goes, and anything stored: each is recorded, and the address still changes as a browser's would.
  vi.spyOn(history, 'pushState').mockImplementation((state, title, path) => { f.went.push(String(path)); realHistory.push(state, title, path); });
  vi.spyOn(history, 'replaceState').mockImplementation((state, title, path) => { f.went.push(String(path)); realHistory.replace(state, title, path); });
  const store = () => ({ length: 0, getItem: () => null, key: () => null, setItem: f.stored, removeItem: f.stored, clear: f.stored });
  vi.stubGlobal('localStorage', store()); vi.stubGlobal('sessionStorage', store());
});
afterEach(async () => { await unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

describe('what the menu offers, worked out with no page', () => {
  const entry = (name: string) => catalogue().find((b) => b.name === name)!;
  it('offers every brick whose parameters are references or have defaults, and asks only for the references it needs', () => {
    expect(offered(entry('subscriptions'))).toEqual([]);
    expect(offered(entry('approvals'))).toEqual([]);
    expect(offered(entry('knowledge'))).toEqual([]); // its topic is an optional reference: never asked
    expect(offered(entry('trend'))).toEqual([{ name: 'project', kind: 'project', pattern: expect.any(String) }]); // its days have a default
    expect(offered(entry('repository'))).toEqual([{ name: 'repository', kind: 'repository', pattern: expect.any(String) }]);
    expect(offered(entry('ticket'))).toEqual([{ name: 'ticket', kind: 'ticket', pattern: '^t-[1-9]\\d*$' }]);
    // A file is named by several parts together: the agent's to place.
    expect(offered(entry('file'))).toBeNull();
    expect(catalogue().filter((b) => !offered(b)).map((b) => b.name)).toEqual(['file']);
  });
  it('matches what was typed, case aside: a beginning first, then a word inside, then anywhere', () => {
    expect(score('subs', 'Subscriptions', 'subscriptions')).toBe(3);
    expect(score('SUBS', 'Subscriptions')).toBe(3);
    expect(score('pond', 'The pond', 'Mira')).toBe(2);
    expect(score('scrip', 'Subscriptions')).toBe(1);
    expect(score('xyz', 'Subscriptions')).toBe(0);
    expect(score('  ', 'anything')).toBe(1);
  });
  it('says a refusal in loom\'s words, a denial and a failure in its own', () => {
    expect(refusal('Subscriptions', { status: 400, reason: 'subscriptions with these params is already on the board.' })).toBe('Subscriptions is already on this board.');
    expect(refusal('Ticket', { status: 403, reason: 'Permission denied' })).toBe('You can’t place bricks in this conversation.');
    expect(refusal('Lanes', { status: 400, reason: 'A comparison holds two or three bricks.' })).toBe('A comparison holds two or three bricks.');
    expect(refusal('Lanes', new Error('offline'))).toBe('That did not work. Try again.');
  });
});

describe('Ctrl+K, "subs", Enter', () => {
  const board = (over: object = {}) => ({ id: 'b-1', thread: 'th:old', title: 'Board', revision: 1, closed: false, trailAt: '2026-11-27T10:00:00Z', layout: 'focus', placements: [], ...over });
  const page = (boards: object[]) => { f.answers = { ...listed(), ThreadBoards: { status: 'live', data: { threadBoards: boards } } }; return mount(h(Page, { member: 'sam', thread: 'th:old', agent: 'art', exists: true })); };

  it('puts Subscriptions on the board on screen, from the keyboard alone, and closes', async () => {
    await page([board()]);
    expect(dialog()).toBeUndefined();
    await ctrlK();
    expect(dialog()).toBeDefined();
    // The keyboard is in the box.
    expect(document.activeElement).toBe(box().element);
    await typed('subs');
    expect(active()).toEqual(['Subscriptions']);
    await key('Enter');
    expect(called('boards.change')).toEqual([{ board: 'b-1', changes: [{ change: 'place', brick: 'subscriptions', params: {} }] }]);
    expect(dialog()).toBeUndefined();
  });
  it('opens a new board with it when there is no board on screen, or the one on screen is closed, by the thread\'s own id', async () => {
    await page([]);
    await ctrlK(); await typed('subs'); await key('Enter');
    expect(called('boards.open')).toEqual([{ thread: 'th:old', place: { brick: 'subscriptions', params: {} } }]);
    expect(called('boards.change')).toEqual([]);
  });
  it('says loom\'s refusal and stays open; a denial says the member cannot place here', async () => {
    await page([board()]);
    answering({ 'boards.change': () => { throw Object.assign(new Error('Could not save'), { status: 400, reason: 'subscriptions with these params is already on the board.' }); } });
    await ctrlK(); await typed('subs'); await key('Enter');
    expect(dialog().findAll((n) => n.props.role === 'alert').map(text)).toEqual(['Subscriptions is already on this board.']);
    answering({ 'boards.change': () => { throw Object.assign(new Error('Could not save'), { status: 403 }); } });
    await key('Enter');
    expect(dialog().findAll((n) => n.props.role === 'alert').map(text)).toEqual(['You can’t place bricks in this conversation.']);
    // Typing again clears what was said.
    await typed('subsc');
    expect(dialog().findAll((n) => n.props.role === 'alert')).toEqual([]);
  });
  it('closes the board on screen from its actions, as the header\'s Close does', async () => {
    await page([board()]);
    await ctrlK(); await typed('close'); await key('Enter');
    expect(called('boards.close')).toEqual([{ board: 'b-1' }]);
    await unmount();
    await page([]);
    await ctrlK(); await typed('close this');
    expect(options().map(text)).not.toContain('Close this board');
  });
});

describe('the menu', () => {
  const visit = vi.fn(), place = vi.fn();
  const open = async (answers = listed()) => {
    visit.mockReset(); place.mockReset().mockResolvedValue(undefined); f.answers = answers;
    await mount(h(CommandMenu, { thread: 'th:old', visit, place }));
    await press('Command menu');
  };

  it('is closed until asked for, and reads and asks nothing while closed', async () => {
    f.answers = listed();
    await mount(h(CommandMenu, { thread: 'th:old', visit, place }));
    expect(dialog()).toBeUndefined();
    expect(f.asked).toEqual([]); expect(f.op).not.toHaveBeenCalled();
    expect(buttons().map((b) => [b.props['aria-label'], b.props['aria-expanded'], b.props.title])).toEqual([['Command menu', false, 'Bricks, actions and conversations · Ctrl+K']]);
  });
  it('asks loom for the catalogue once a page, and again only after an asking failed', async () => {
    answering({ 'bricks.catalogue': () => { throw new Error('offline'); } });
    await open();
    expect(text(dialog())).toContain('Bricks are unavailable.');
    await press('Command menu'); answering(); await press('Command menu');
    expect(text(dialog())).not.toContain('Bricks are unavailable.');
    await press('Command menu'); await press('Command menu');
    expect(called('bricks.catalogue')).toHaveLength(2);
  });
  it('with nothing typed lists the conversations first, in Comms\' order, then the actions, then every brick it may place', async () => {
    await open();
    const groups = drawn();
    expect(groups.map((g) => g[0])).toEqual(['Conversations', 'Actions', 'Bricks']);
    expect(groups[0].slice(1)).toEqual(['Standing orders Art', 'The pond MiraWorkingUnread', 'The gate Art']);
    expect(groups[1].slice(1)).toEqual(['Show pending approvals', 'Show what needs me', 'New conversation with Art', 'New conversation with Mira']);
    // Each brick loom listed this member, by the name its placement is headed with; none only an owner can read, and no file.
    const offeredNames = groups[2].slice(1).map((words) => words.split(' asks for')[0]);
    expect(offeredNames).toContain('Subscriptions'); expect(offeredNames).toContain('Job usage');
    for (const owners of ['Secrets', 'Household', 'Sharing', 'File']) expect(offeredNames).not.toContain(owners);
    expect(offeredNames).toHaveLength(served.filter((b) => !b.owners && b.name !== 'file').length);
    expect(groups[2]).toContain('Ticket asks for a ticket');
    // The conversations are links to their addresses; the open one is marked.
    const links = dialog().findAllByType('a');
    expect(links.map((a) => [a.props.href, a.props['aria-current'], a.props.tabIndex])).toEqual([['/app/t/th%3Apin', undefined, -1], ['/app/t/th%3Anew', undefined, -1], ['/app/t/th%3Aold', 'page', -1]]);
  });
  it('is a combobox over one listbox of options in named groups, the option under the keys its active descendant, and says how many match', async () => {
    await open();
    const listbox = dialog().findAll((n) => n.props.role === 'listbox' && typeof n.type === 'string')[0];
    expect(box().props['aria-controls']).toBe(listbox.props.id);
    expect(box().props['aria-label']).toBe('Search bricks, actions, people, tickets, projects, knowledge and conversations');
    expect(box().props.placeholder).toBe('Search everything…');
    expect(box().props['aria-autocomplete']).toBe('list');
    const groups = listbox.findAll((n) => n.props.role === 'group' && typeof n.type === 'string');
    expect(groups.map((g) => text(listbox.findAll((n) => n.props.id === g.props['aria-labelledby'] && typeof n.type === 'string')[0]))).toEqual(['Conversations', 'Actions', 'Bricks']);
    // What assistive technology reads: the box's attribute in the document.
    const current = () => options().find((o) => o.element.id === box().element.getAttribute('aria-activedescendant'));
    expect(text(current()!)).toBe('Standing orders Art');
    await key('ArrowDown');
    expect(text(current()!)).toBe('The pond MiraWorkingUnread');
    await key('ArrowUp'); await key('ArrowUp');
    expect(current()!.props['aria-selected']).toBe(true);
    expect(text(current()!)).toBe(text(options().at(-1)!));
    await key('Home');
    expect(text(current()!)).toBe('Standing orders Art');
    await typed('pond');
    const status = dialog().findAll((n) => n.props.role === 'status' && n.props.className === 'sr-only')[0];
    expect(text(status)).toBe('2 results'); // the pond, and Comms' search for it
    await typed('zzzz');
    expect(text(dialog().findAll((n) => n.props.className === 'sr-only')[0])).toBe('1 result');
    expect(text(current()!)).toBe('Search all conversations for “zzzz”');
  });
  it('the launcher\'s keys and Ctrl+K open and close it; Escape closes it', async () => {
    f.answers = listed();
    await mount(h(CommandMenu, { thread: 'th:old', visit, place }));
    const space = chord('Space', ' ');
    await hear('keydown', space); await hear('keyup', { ...space, ctrlKey: false });
    expect(dialog()).toBeDefined();
    await ctrlK();
    expect(dialog()).toBeUndefined();
    await ctrlK();
    expect(dialog()).toBeDefined();
    await key('Escape');
    expect(dialog()).toBeUndefined();
  });
  it('is a modal dialog at the middle of the page: the rest of the page is hidden from assistive technology, and a press on the overlay closes it and gives the keyboard back', async () => {
    f.answers = listed();
    await mount(h(CommandMenu, { thread: 'th:old', visit, place }));
    const dots = buttons().find((b) => b.props['aria-label'] === 'Command menu')!.element as HTMLElement;
    dots.focus();
    await press('Command menu');
    expect(dialog().element.getAttribute('aria-labelledby')).toBeTruthy();
    expect(dots.closest('[aria-hidden="true"]')).not.toBeNull();
    const overlay = tree!.root.findAll((n) => n.props['data-slot'] === 'dialog-overlay')[0].element;
    // Radix starts listening for a press outside one turn after it opens.
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    // A press, as the browser sends it: down, then the click Radix waits for.
    await act(async () => {
      overlay.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(dialog()).toBeUndefined();
    // Radix gives the keyboard back one turn after it closes.
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(document.activeElement).toBe(dots);
  });
  it('narrows by what is typed with no request, and orders the groups by their best match', async () => {
    await open();
    await typed('pond');
    expect(f.once).toEqual([]);
    expect(drawn()).toEqual([['Conversations', 'The pond MiraWorkingUnread', 'Search all conversations for “pond”']]);
    // An agent's name counts as a conversation's words: Mira's conversation begins with it, her new one holds it.
    await typed('mira');
    expect(drawn().map((g) => g[0])).toEqual(['Conversations', 'Actions']);
    expect(active()).toEqual(['The pond MiraWorkingUnread']);
    await typed('ap');
    expect(drawn().map((g) => g[0])).toEqual(['Bricks', 'Actions', 'Conversations']);
    expect(active()).toEqual(['Approval asks for an approval']);
  });
  it('goes to a conversation by Enter or a click, and leaves a modified click to the browser', async () => {
    await open();
    await typed('gate'); await key('Enter');
    expect(visit.mock.calls).toEqual([['/app/t/th%3Aold']]);
    expect(dialog()).toBeUndefined();
    await press('Command menu');
    const link = () => dialog().findAllByType('a')[1];
    // A modified click is left to the browser: not prevented, and not passed on to the menu's option.
    const kept = { ...plain, ctrlKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    await act(async () => link().props.onClick(kept));
    expect(kept.preventDefault).not.toHaveBeenCalled(); expect(kept.stopPropagation).toHaveBeenCalled(); expect(visit).toHaveBeenCalledTimes(1);
    // A plain click, as the browser sends it: the link does not go, and the option is chosen.
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { link().element.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(visit.mock.calls.at(-1)).toEqual(['/app/t/th%3Anew']);
  });
  it('asks Comms\' search only when its option is chosen, shows what it found first, and says when nothing or nothing could be found', async () => {
    const found = (rows: object[]) => ({ status: 'live', data: { homeComms: { member: 'sam' }, commsThreads: rows } });
    await open({ ...listed(), BoardsThreadSearch: found([row('th:far', { title: 'Far pond notes', pinned: true }), row('th:new', { title: 'The pond' })]) });
    await typed('  the   pond ');
    expect(f.once).toEqual([]);
    await key('ArrowDown'); await key('Enter');
    expect(f.once.map((said) => JSON.parse(said))).toEqual([['BoardsThreadSearch', { archived: false, search: 'the pond' }]]);
    expect(drawn()[0]).toEqual(['Conversations', 'Far pond notes Art', 'The pond Art']);
    await key('Enter');
    expect(visit.mock.calls).toEqual([['/app/t/th%3Afar']]);
    // Nothing typed went anywhere but the read.
    expect(f.stored).not.toHaveBeenCalled(); expect(f.went).toEqual([]);
    await unmount();
    await open({ ...listed(), BoardsThreadSearch: found([]) });
    await typed('nothing'); await key('End'); await key('ArrowUp'); await key('ArrowDown'); await key('Enter');
    expect(text(dialog())).toContain('No conversations match.');
    await unmount();
    await open({ ...listed(), BoardsThreadSearch: { status: 'offline' } });
    await typed('pond'); await key('ArrowDown'); await key('Enter');
    expect(text(dialog())).toContain('Search is unavailable. Try again.');
  });
  it('starts a new conversation as Comms does, and a retry after a failure asks for the same thread', async () => {
    await open();
    answering({ 'comms.open': () => { throw new Error('offline'); } });
    await typed('new conversation with mira'); await key('Enter');
    expect(dialog().findAll((n) => n.props.role === 'alert').map(text)).toEqual(['Could not start the conversation. Try again.']);
    expect(visit).not.toHaveBeenCalled();
    answering();
    await key('Enter');
    const asked = called('comms.open') as { agent: string; thread: string }[];
    expect(asked).toEqual([{ agent: 'mira', thread: 'th:new-1' }, { agent: 'mira', thread: 'th:new-1' }]);
    expect(visit.mock.calls).toEqual([['/app/t/th%3Anew-1']]);
    expect(dialog()).toBeUndefined();
  });
  it('shows pending approvals and what needs the member by placing their lists', async () => {
    await open();
    await typed('pending appr'); await key('Enter');
    await press('Command menu'); await typed('needs me'); await key('Enter');
    expect(place.mock.calls).toEqual([[{ brick: 'approvals', params: { state: 'pending' } }], [{ brick: 'inbox', params: { folder: 'needs' } }]]);
  });
  it('asks a brick that needs a record for it as a second step, checks its shape, and places it', async () => {
    await open();
    await typed('tick');
    expect(active()).toEqual(['Ticket asks for a ticket']);
    await key('Enter');
    expect(place).not.toHaveBeenCalled();
    expect(box().props['aria-label']).toBe('Ticket: ticket, like t-123');
    expect(box().props.value).toBe('');
    expect(drawn()).toEqual([]);
    await typed('seven'); await key('Enter');
    expect(dialog().findAll((n) => n.props.role === 'alert').map(text)).toEqual(['That is not a ticket id: one looks like t-123.']);
    expect(place).not.toHaveBeenCalled();
    // Escape goes back with what was typed; Backspace in an empty box does too.
    await key('Escape');
    expect(box().props.value).toBe('tick'); expect(dialog()).toBeDefined();
    await key('Enter'); await key('Backspace');
    expect(box().props.value).toBe('tick');
    await key('Enter'); await typed('t-42');
    expect(drawn()).toEqual([['Ticket', 'Ticket t-42']]);
    await key('Enter');
    expect(place.mock.calls).toEqual([[{ brick: 'ticket', params: { ticket: 't-42' } }]]);
    expect(dialog()).toBeUndefined();
  });
  it('lists the agents the member may give work to when the record asked for is an agent', async () => {
    await open();
    await typed('tempo'); await key('Enter');
    expect(drawn()).toEqual([['Tempo', 'Art art', 'Mira mira']]);
    await typed('mi');
    expect(drawn()).toEqual([['Tempo', 'Tempo mi', 'Mira mira']]);
    // The count is said in the second step too, as the agents narrow.
    expect(text(dialog().findAll((n) => n.props.role === 'status' && n.props.className === 'sr-only')[0])).toBe('2 results');
    await key('ArrowDown'); await key('Enter');
    expect(place.mock.calls).toEqual([[{ brick: 'tempo', params: { agent: 'mira' } }]]);
  });
  it('keeps the keys of the panel\'s own controls; Escape closes from anywhere in it', async () => {
    visit.mockReset(); f.answers = listed();
    await mount(h(CommandMenu, { thread: 'th:old', visit, place }, h('input', { 'aria-label': 'Conversation title' })));
    await press('Command menu');
    const field = dialog().findAll((n) => n.props['aria-label'] === 'Conversation title')[0].element;
    await keyOn(field, 'Enter');
    expect(visit).not.toHaveBeenCalled(); expect(dialog()).toBeDefined();
    await keyOn(field, 'ArrowDown'); await keyOn(field, 'Enter');
    expect(visit).not.toHaveBeenCalled();
    await keyOn(field, 'Escape');
    expect(dialog()).toBeUndefined();
  });
  it('lets a part of the panel with its own Escape close itself first, and the menu stays open', async () => {
    f.answers = listed();
    const own = vi.fn();
    await mount(h(CommandMenu, { thread: 'th:old', visit, place },
      h('div', { 'data-own-escape': '', onKeyDown: (e: { key: string }) => { if (e.key === 'Escape') own(); } }, h('button', { type: 'button' }, 'Turn on'))));
    await press('Command menu');
    const inner = dialog().findAll((n) => n.type === 'button' && text(n) === 'Turn on')[0].element;
    await keyOn(inner, 'Escape');
    expect(own).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeDefined();
  });
  it('Enter on Back goes back, and never chooses the option under the keys', async () => {
    await open();
    await typed('tempo'); await key('Enter');
    expect(drawn()).toEqual([['Tempo', 'Art art', 'Mira mira']]);
    const back = dialog().findAll((n) => n.type === 'button' && n.props['aria-label'] === 'Back to everything')[0].element;
    await keyOn(back, 'Enter');
    expect(place).not.toHaveBeenCalled();
  });
  it('a conversation\'s link covers its whole option', async () => {
    await open();
    const link = dialog().findAllByType('a')[0];
    expect(link.props.className).toBe('boards-command-link');
  });
  it('keeps the first option under the keys when conversations arrive after it opened, and Enter chooses that one', async () => {
    await open({ BoardsThreads: { status: 'loading' } });
    expect(active()).toEqual(['Show pending approvals']);
    await feed(listed());
    expect(active()).toEqual(['Standing orders Art']);
    const first = options()[0];
    expect(box().element.getAttribute('aria-activedescendant')).toBe(first.element.id);
    await key('Enter');
    expect(visit.mock.calls).toEqual([['/app/t/th%3Apin']]);
    expect(place).not.toHaveBeenCalled();
  });
  it('finds people by name once something is typed, and places their person brick', async () => {
    const card = (slug: string, name: string, summary: string | null = null) => ({ slug, name, summary, where: [], how: [], may: [] });
    const person = (id: string, name: string, kind: string, over: object = {}) => {
      const [source, slug] = id.split(':');
      return { id, slug, agent: source === 'commons' ? null : source, name, updated: '2026-11-01', synthesizedAt: null, kind, newer: 0, mergedFrom: null, card: card(slug, name), evidence: [], fields: [], projects: [], ownership: null, ...over };
    };
    const directory = { status: 'live', data: { memoryPeople: [
      person('commons:allison-park', 'Allison Park', 'person', { card: card('allison-park', 'Allison Park', 'Runs the pond society.') }),
      person('art:allison-park', 'Allison Park', 'person'),
      person('commons:allison', 'Allison Reed', 'person', { ownership: { owner: false, agents: ['art'] } }),
      person('commons:sam', 'Sam Reed', 'person'),
      person('commons:Bad Slug', 'Allison Oddly', 'person'),
    ] } };
    await open({ ...listed([...threads, row('th:al', { title: 'Lunch with Allison' })]), MemoryPeople: directory });
    // Nothing typed: the directory is not asked for.
    expect(f.asked.filter((name) => name.startsWith('Memory'))).toEqual([]);
    await typed('allison');
    expect(drawn()).toEqual([
      ['People', 'Allison Park person · Runs the pond society.', 'Allison Reed member'],
      ['Conversations', 'Lunch with Allison Art', 'Search all conversations for “allison”'],
    ]);
    await key('ArrowDown'); await key('Enter');
    expect(place.mock.calls).toEqual([[{ brick: 'person', params: { person: 'member:allison' } }]]);
  });
  it('finds tickets, epics, projects and knowledge pages once the typing rests, and places the one chosen', async () => {
    const sent: Record<string, unknown> = {};
    const answer = (name: string, rows: object[]) => (variables: Record<string, unknown>) => { sent[name] = variables; return { status: 'live', data: { rows } }; };
    await open({ ...listed(),
      MenuTickets: answer('MenuTickets', [{ id: 't-12', title: 'Mend the pond liner', status: 'in_progress', type: 'task', project: 'garden' }, { id: 't-9', title: 'The pond, end to end', status: 'open', type: 'epic', project: 'garden' }]),
      MenuProjects: answer('MenuProjects', [{ id: 'pond', name: 'Pond', lifecycle: 'active' }, { id: 'Team/API', name: 'Pond API', lifecycle: 'active' }]),
      MenuPages: answer('MenuPages', [{ slug: 'pond-pump-manual', title: 'Pond pump manual', domain: 'ours/garden' }]) });
    await typed('pond');
    // Not while the member is still typing.
    expect(f.asked.filter((n) => n.startsWith('Menu'))).toEqual([]);
    await act(async () => { await new Promise((done) => setTimeout(done, 260)); });
    expect(sent.MenuTickets).toEqual({ where: { OR: [{ id: { like: '%pond%' } }, { title: { like: '%pond%' } }] } });
    expect(sent.MenuProjects).toEqual({ where: { OR: [{ id: { like: '%pond%' } }, { name: { like: '%pond%' } }] } });
    expect(sent.MenuPages).toEqual({ query: 'pond', first: 6 });
    expect(f.asked).toContain('MenuPages');
    const groups = drawn();
    // Equal matches keep loom's order, the most recently changed first.
    expect(groups.find((g) => g[0] === 'Tickets')).toEqual(['Tickets', 'Mend the pond liner t-12 · in progress · garden', 'The pond, end to end t-9 · epic · open · garden']);
    // Any id a project brick takes stands, capitals and `/` among them.
    expect(groups.find((g) => g[0] === 'Projects')).toEqual(['Projects', 'Pond project', 'Pond API project']);
    expect(groups.find((g) => g[0] === 'Knowledge')).toEqual(['Knowledge', 'Pond pump manual ours/garden']);
    const ticket = options().findIndex((o) => text(o).startsWith('Mend the pond liner'));
    for (let i = 0; i < ticket; i++) await key('ArrowDown');
    await key('Enter');
    expect(place.mock.calls).toEqual([[{ brick: 'ticket', params: { ticket: 't-12' } }]]);
  });
  it('asks knowledge pages by their names, so a page is found by its address before loom limits the answer', async () => {
    const { pageSearchQuery } = await import('./command-search');
    expect(pageSearchQuery).toContain('names:true');
  });
  it('keeps the option the member moved to while what loom found arrives above it, and Enter chooses it', async () => {
    let tickets: Answer = { status: 'loading' };
    await open({ ...listed(), MenuTickets: () => tickets, MenuProjects: { status: 'live', data: { rows: [] } }, MenuPages: { status: 'live', data: { rows: [] } } });
    await typed('pond');
    expect(active()).toEqual(['The pond MiraWorkingUnread']);
    await key('ArrowDown');
    const moved = active();
    expect(moved).toEqual(['Search all conversations for “pond”']);
    await act(async () => { await new Promise((done) => setTimeout(done, 260)); });
    tickets = { status: 'live', data: { rows: [{ id: 't-12', title: 'Pond liner', status: 'open', type: 'task', project: null }] } };
    await feed({});
    expect(options()[0] && text(options()[0])).toContain('Pond liner');
    expect(active()).toEqual(moved);
    expect(box().element.getAttribute('aria-activedescendant')).toBe(options().find((o) => o.props['aria-selected'] === true)!.element.id);
    await key('Enter');
    expect(place).not.toHaveBeenCalled();
  });
  it('does not say nothing matches while the directory or a newer answer is still coming', async () => {
    const empty = { status: 'live', data: { rows: [] } };
    // With conversations unreadable there is no "Search all conversations" option, so an empty list can be said.
    await open({ BoardsThreads: { status: 'offline' }, MemoryPeople: { status: 'loading' }, MenuTickets: empty, MenuProjects: empty, MenuPages: empty });
    const heard = () => text(dialog().findAll((n) => n.props.role === 'status' && n.props.className === 'sr-only')[0]);
    await typed('zq');
    // While the typing rests and while answers are coming, a screen reader hears no count of none.
    expect(heard()).toBe('');
    await act(async () => { await new Promise((done) => setTimeout(done, 260)); });
    expect(text(dialog())).not.toContain('Nothing matches');
    expect(heard()).toBe('');
    await feed({ MemoryPeople: { status: 'live', data: { memoryPeople: [] } }, MenuTickets: { ...empty, settling: true } });
    expect(text(dialog())).not.toContain('Nothing matches');
    expect(heard()).toBe('');
    await feed({ MenuTickets: empty });
    expect(text(dialog())).toContain('Nothing matches');
    expect(heard()).toBe('0 results');
  });
  it('does not say nothing matches while Comms\' search for the words is still coming', async () => {
    const empty = { status: 'live', data: { rows: [] } };
    await open({ ...listed([]), BoardsThreadSearch: { status: 'loading' }, MemoryPeople: { status: 'live', data: { memoryPeople: [] } }, MenuTickets: empty, MenuProjects: empty, MenuPages: empty });
    await typed('zq');
    await act(async () => { await new Promise((done) => setTimeout(done, 260)); });
    await key('Enter'); // the one option: Search all conversations for "zq"
    expect(text(dialog())).toContain('Searching…');
    expect(text(dialog())).not.toContain('Nothing matches');
  });
  it('forgets the member\'s option once it is gone, so it coming back does not take the keys back', async () => {
    await open();
    await key('ArrowDown');
    expect(active()).toEqual(['The pond MiraWorkingUnread']);
    await feed(listed(threads.filter((t) => t.id !== 'th:new')));
    expect(active()).toEqual(['Standing orders Art']);
    await feed(listed());
    expect(active()).toEqual(['Standing orders Art']);
    await key('Enter');
    expect(visit.mock.calls).toEqual([['/app/t/th%3Apin']]);
  });
  it('says the conversations are loading, and when they cannot be read, and still offers the bricks', async () => {
    await open({ BoardsThreads: { status: 'loading' } });
    expect(text(dialog())).toContain('Loading…');
    await feed({ BoardsThreads: { status: 'offline' } });
    expect(text(dialog())).toContain('Conversations are unavailable.');
    await typed('subs');
    expect(active()).toEqual(['Subscriptions']);
  });
});
