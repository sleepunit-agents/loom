/** The command menu (docs/specs/boards.md, "The command menu"): Ctrl+K and the launcher's keys open one menu that
 * places a brick from the catalogue (asking for a record first where the brick needs one), runs a few actions, and
 * goes to a conversation. No browser: the test renderer, with the data hook, the operations, the conversation and
 * the window's objects faked, as in threads.test.tsx. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';
import { bricks as served, catalogue } from '../../../src/core/boards/bricks';

type Answer = { status: string; data?: unknown; settling?: boolean };
const f = vi.hoisted(() => {
  const f = {
    listeners: new Set<() => void>(), version: 0,
    answers: {} as Record<string, Answer | ((variables: Record<string, unknown>) => Answer)>, asked: [] as string[], once: [] as string[],
    op: vi.fn(), stored: vi.fn(), went: [] as string[],
    heard: [] as [string, (event: unknown) => void][], focused: vi.fn(),
  };
  const g = globalThis as Record<string, any>;
  const store = () => ({ length: 0, getItem: () => null, key: () => null, setItem: f.stored, removeItem: f.stored, clear: f.stored });
  g.document = { getElementById: () => null, visibilityState: 'visible' };
  g.location = { pathname: '/app/boards', search: '', hash: '', reload() {} };
  const go = (_state: unknown, _title: string, path: string) => { f.went.push(path); g.location.pathname = path; };
  g.history = { pushState: go, replaceState: go };
  g.localStorage = store(); g.sessionStorage = store();
  g.Element = class {};
  g.ResizeObserver = class { observe() {} disconnect() {} };
  g.requestAnimationFrame = (frame: () => void) => { queueMicrotask(frame); return 1; };
  g.cancelAnimationFrame = () => {};
  g.addEventListener = (name: string, fn: (event: unknown) => void) => { f.heard.push([name, fn]); };
  g.removeEventListener = (name: string, fn: unknown) => { f.heard = f.heard.filter(([n, one]) => n !== name || one !== fn); };
  return f;
});
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render() {} }) }));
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

type Node = { type: string; props: Record<string, any>; children: (Node | string)[]; findAll(test: (n: Node) => boolean): Node[]; findAllByType(type: string): Node[] };
const text = (n: Node | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let tree: { root: Node; unmount(): void } | undefined;
const mount = (element: unknown) => act(async () => { tree = create(element, { createNodeMock: () => ({ clientWidth: 1200, clientHeight: 800, focus: f.focused }) }); });
const feed = (answers: typeof f.answers) => act(async () => { Object.assign(f.answers, answers); f.version++; for (const fn of [...f.listeners]) fn(); });
const called = (name: string) => f.op.mock.calls.filter(([op]) => op === name).map(([, input]) => input);
const buttons = () => tree!.root.findAllByType('button');
const press = (label: string) => act(async () => { await buttons().find((b) => text(b) === label || b.props['aria-label'] === label)!.props.onClick(); });
const dialog = () => tree!.root.findAll((n) => n.props.role === 'dialog')[0];
const box = () => dialog().findAll((n) => n.type === 'input' && n.props.role === 'combobox')[0];
const typed = (words: string) => act(async () => box().props.onChange({ target: { value: words } }));
const key = (name: string) => act(async () => dialog().props.onKeyDown({ key: name, preventDefault() {} }));
const options = () => dialog().findAll((n) => n.props.role === 'option' && typeof n.type === 'string');
const active = () => options().filter((o) => o.props['aria-selected'] === true).map(text);
/** The groups as drawn: each one's heading, then its options' words. */
const drawn = () => dialog().findAll((n) => n.props.role === 'group' && typeof n.type === 'string').map((g) => [text(g.children[0] as Node), ...g.findAll((n) => n.props.role === 'option' && typeof n.type === 'string').map(text)]);
const hear = (name: string, event: object = {}) => act(async () => { for (const [n, fn] of [...f.heard]) if (n === name) fn(event); });
const chord = (code: string, k: string, mods: object = { ctrlKey: true }) => ({ code, key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false, timeStamp: 1, isComposing: false, preventDefault() {}, stopPropagation() {}, ...mods });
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

beforeEach(() => {
  f.answers = {}; f.asked = []; f.once = []; f.heard = []; f.went.length = 0;
  f.op.mockReset(); answering(); f.stored.mockReset(); f.focused.mockReset();
  forgetCatalogue();
  location.pathname = '/app/boards';
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });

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
    expect(f.focused).toHaveBeenCalled();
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
    await act(async () => tree!.unmount());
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
    expect(box().props['aria-label']).toBe('Search bricks, actions and conversations');
    expect(box().props['aria-autocomplete']).toBe('list');
    const groups = listbox.findAll((n) => n.props.role === 'group' && typeof n.type === 'string');
    expect(groups.map((g) => text(listbox.findAll((n) => n.props.id === g.props['aria-labelledby'] && typeof n.type === 'string')[0]))).toEqual(['Conversations', 'Actions', 'Bricks']);
    const current = () => options().find((o) => o.props.id === box().props['aria-activedescendant']);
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
    const kept = { ...plain, ctrlKey: true, preventDefault: vi.fn() };
    await act(async () => link().props.onClick(kept));
    expect(kept.preventDefault).not.toHaveBeenCalled(); expect(visit).toHaveBeenCalledTimes(1);
    const event = { ...plain, preventDefault: vi.fn() };
    await act(async () => link().props.onClick(event));
    expect(event.preventDefault).toHaveBeenCalled();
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
    await act(async () => tree!.unmount());
    await open({ ...listed(), BoardsThreadSearch: found([]) });
    await typed('nothing'); await key('End'); await key('ArrowUp'); await key('ArrowDown'); await key('Enter');
    expect(text(dialog())).toContain('No conversations match.');
    await act(async () => tree!.unmount());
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
    await key('ArrowDown'); await key('Enter');
    expect(place.mock.calls).toEqual([[{ brick: 'tempo', params: { agent: 'mira' } }]]);
  });
  it('keeps the keys of the panel\'s own controls; Escape closes from anywhere in it', async () => {
    visit.mockReset(); f.answers = listed();
    await mount(h(CommandMenu, { thread: 'th:old', visit, place }, h('input', { 'aria-label': 'Conversation title' })));
    await press('Command menu');
    const field = { closest: (selector: string) => (selector.includes('input') ? {} : null) };
    await act(async () => dialog().props.onKeyDown({ key: 'Enter', target: field, currentTarget: {}, preventDefault() {} }));
    expect(visit).not.toHaveBeenCalled(); expect(dialog()).toBeDefined();
    await act(async () => dialog().props.onKeyDown({ key: 'Escape', target: field, currentTarget: {}, preventDefault() {} }));
    expect(dialog()).toBeUndefined();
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
