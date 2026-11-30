/** The `approvals` brick: the list of approval requests (docs/specs/boards.md, "The first bricks"). The data hook
 * is a fake and so is `fetch`. `pending` lists what the member may answer and answers it in place, through the
 * `approval` brick's own card (its safeguards are checked in bricks-approval.test.tsx); the other states answer nothing. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer does not ship declarations.
import { act, create } from 'react-test-renderer';

const feed = vi.hoisted(() => vi.fn());
vi.mock('../data/graphql', () => ({ useDataQuery: feed }));
import { bricks, brickView, loadBricks, type Params } from './bricks';
import { REFUSED_MS } from './bricks-approvals';
import type { Form } from './layout';

// A brick's body is fetched when it is first drawn (./bricks.tsx). Here they are all fetched first, so each draws at once.
await loadBricks();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Node = { type: string; props: Record<string, any>; children: (Node | string)[]; findAll(match: (node: Node) => boolean): Node[]; findAllByType(type: string): Node[] };
let tree: { root: Node; toJSON(): unknown; update(element: unknown): void; unmount(): void } | undefined;
const sent = vi.fn(), reported = vi.fn(), raised = vi.fn();

const card = (id: string, over: object = {}) => ({ id, kind: 'command', target: 'pond/pump', actingFor: 'sam', operation: null, what: `What of ${id}`, why: `Why of ${id}.`, agent: 'art', project: 'pond',
  member: null, conversation: null, state: 'pending', ask: `What of ${id}?`, ifYes: 'yes', ifNo: 'no', details: '', changeSummary: null, askedAt: '2026-11-14T15:00:00Z', decidedBy: null, expiresAt: null, ...over });
const household = card('a-house', { kind: 'setting', operation: 'household.change', what: 'A household change', ask: 'stored ask', ifYes: 'stored yes', ifNo: 'stored no', target: 'stored-target', project: null, askedAt: '2026-11-13T15:00:00Z',
  details: JSON.stringify({ change: 'members.role', member: 'robin', role: 'owner' }) });
const world = { status: 'live', approvals: [] as ReturnType<typeof card>[], record: [] as object[], rules: [] as object[], notices: [] as object[],
  /** Whether loom says the member may answer (WorkAnswerOwner), or that read's state. */ owner: true as boolean | 'loading' | 'offline',
  /** That answer is one the page remembered, not yet said afresh. */ ownerRemembered: false,
  /** The list of requests is one the page remembered, not yet said afresh. */ listRemembered: false,
  /** The owner's reading of a household change (household.proposalPreview), or none (refused). */ preview: null as object | null,
  /** What `approvals.answer` replies: at once, or when the suite lets it. */ reply: (_input: { id: string }): Promise<{ status: number; body: unknown }> | { status: number; body: unknown } => ({ status: 200, body: { ok: true, value: { id: _input.id } } }) };
/** The reads the brick made, by their operation's name. */
const reads = () => feed.mock.calls.map((call) => /^query (\w+)/.exec(call[0])![1]);
beforeEach(() => {
  feed.mockReset(); sent.mockReset(); reported.mockReset(); raised.mockReset();
  Object.assign(world, { status: 'live', rules: [], notices: [], owner: true, ownerRemembered: false, listRemembered: false, preview: null, reply: (input: { id: string }) => ({ status: 200, body: { ok: true, value: { id: input.id } } }), record: [{ seq: 4, at: '2026-11-11T16:00:00Z', event: 'deny', approval: 'a-no', agent: 'art', note: 'Denied by Sam in Slack' }],
    approvals: [card('a-2', { askedAt: '2026-11-14T16:00:00Z', kind: 'merge', target: 'github:acme/app#12@abc' }), card('a-1'), household,
      card('a-yes', { state: 'allowed', decidedBy: 'sam', askedAt: '2026-11-10T15:00:00Z' }), card('a-no', { state: 'denied', decidedBy: 'sam', askedAt: '2026-11-11T15:00:00Z' }),
      { ...household, id: 'a-house-done', state: 'allowed', decidedBy: 'lee', askedAt: '2026-11-09T15:00:00Z' }] });
  // Answers each read with only the lists it names, as loom would; the requests with only the fields it names.
  feed.mockImplementation((query: string) => {
    const name = /^query (\w+)/.exec(query)![1];
    // What the opened card reads (./approval-card.tsx): who may answer, who is looking, and a merge's pull request.
    if (name === 'WorkAnswerOwner') return typeof world.owner === 'string' ? { status: world.owner } : { status: 'live', data: { workAnswerOwner: world.owner, workChangesRefresh: false, members: [] }, ...(world.ownerRemembered ? { settling: true } : {}) };
    if (name === 'WorkViewer') return { status: 'live', data: { homeComms: { member: 'lee' } } };
    if (name === 'ApprovalChange') return { status: 'live', data: { changes: [] } };
    if (!['BrickApprovals', 'BrickApprovalRules', 'BrickApprovalNotices'].includes(name)) throw new Error('A read the approvals brick should not make: ' + name);
    if (world.status !== 'live') return { status: world.status };
    const fields = /approvals \{([^}]*)\}/.exec(query)![1].trim().split(/\s+/);
    const lists: Record<string, unknown[]> = { approvals: world.approvals.map((a) => Object.fromEntries(fields.map((f) => [f, (a as Record<string, unknown>)[f]]))),
      approvalRules: world.rules, approvalNotices: world.notices, approvalRecord: world.record };
    return { status: 'live', data: Object.fromEntries(Object.entries(lists).filter(([list]) => new RegExp(`\\b${list} \\{`).test(query))), ...(world.listRemembered ? { settling: true } : {}) };
  });
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    const input = JSON.parse(init.body).input;
    sent(url, input);
    const reply = url === '/api/household/proposalPreview' ? (world.preview ? { status: 200, body: { ok: true, value: world.preview } } : { status: 403, body: { ok: false } }) : await world.reply(input);
    return { ok: reply.status === 200, status: reply.status, json: async () => reply.body };
  });
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; vi.unstubAllGlobals(); });

const element = (params: Params, form: Form) => h(brickView('approvals').Body, { params, form, act: reported, raise: raised });
async function draw(params: Params, form: Form) { await act(async () => { tree?.unmount(); tree = create(element(params, form)); }); }
const again = (params: Params, form: Form) => act(async () => { tree!.update(element(params, form)); });
const said = (node: Node): string => node.children.map((child) => (typeof child === 'string' ? child : said(child))).join('');
const text = () => said(tree!.root as Node);
const controls = () => tree!.root.findAll((node) => ['button', 'input', 'textarea', 'form', 'a', 'select', 'details'].includes(node.type) && !node.props['data-place']);
const handlers = () => tree!.root.findAll((node) => typeof node.type === 'string' && Object.keys(node.props).some((key) => /^on[A-Z]/.test(key)));
const chips = (brick: string) => tree!.root.findAll((node) => !!node.props['data-place']).map((node) => [JSON.parse(node.props['data-place']), said(node)] as const).filter(([place]) => place.brick === brick);
const rowsDrawn = () => tree!.root.findAllByType('li').map(said);

const opens = () => tree!.root.findAll((node) => node.type === 'button' && node.props.className === 'board-opens');
const open = (title: string) => act(async () => { opens().find((b) => said(b) === title)!.props.onClick(); });
const press = (label: string) => act(async () => { await tree!.root.findAllByType('button').find((b) => said(b) === label)!.props.onClick(); });
/** The rows a member sees: a row taken off the list while its answer is under way is drawn, unseen. */
const seen = () => tree!.root.findAllByType('li').filter((li) => !li.props.hidden).map(said);
const empty = () => tree!.root.findAll((node) => node.props['data-empty'] !== undefined).length > 0;
const answers = () => sent.mock.calls.filter(([url]) => url === '/api/approvals/answer').map(([, input]) => input);

it('lists only the pending requests the member may answer, oldest first, each a row that opens in place, and answers nothing until one is opened', async () => {
  await draw({ state: 'pending' }, 'primary');
  expect(text()).toContain('3 approvals waiting for you');
  expect(opens().map(said)).toEqual(['A household change', 'What of a-1', 'What of a-2']);
  expect(opens().every((b) => b.props['aria-expanded'] === false)).toBe(true);
  // Nothing answered is listed, and no row places another brick in place of opening.
  expect(text()).not.toContain('What of a-yes');
  expect(chips('approval')).toEqual([]);
  expect(chips('agent').map(([place]) => place.params)).toEqual([{ agent: 'art' }, { agent: 'art' }, { agent: 'art' }]);
  const [house, one, two] = rowsDrawn();
  for (const words of ['Why of a-1.', 'pending', 'command', 'Allows', 'command: pond/pump', 'pond', 'Nov 14']) expect(one, words).toContain(words);
  expect(two).toContain('merge: github:acme/app#12@abc');
  // A household change is said by its title and its reason; the other words stored with it are not shown.
  expect(house).toContain('Why of a-house.');
  for (const stored of ['stored ask', 'stored yes', 'stored no', 'stored-target', 'Allows']) expect(house, stored).not.toContain(stored);
  expect(tree!.root.findAllByType('button').map(said).filter((words) => ['Allow', 'Deny'].includes(words))).toEqual([]);
  expect(sent).not.toHaveBeenCalled();
});

it('lists nothing to a member loom says may not answer, waits for loom to say, and is unavailable when it cannot', async () => {
  world.owner = false;
  for (const form of ['primary', 'side', 'compact'] as const) {
    await draw({ state: 'pending' }, form);
    expect(text(), form).toBe('No approvals are waiting for you.');
    expect(empty(), form).toBe(true);
  }
  world.owner = 'loading';
  await draw({ state: 'pending' }, 'side');
  expect(text()).toBe('Loading…');
  world.owner = 'offline';
  await draw({ state: 'pending' }, 'side');
  expect(text()).toBe('This list of approvals is unavailable.');
});

it('takes pending when it is given no state or an unknown one, and is empty, for the board to fold, when nothing waits', async () => {
  for (const params of [{}, { state: 'history' }]) { await draw(params, 'side'); expect(text()).toContain('3 approvals waiting for you'); }
  world.approvals = world.approvals.filter((a) => a.state !== 'pending');
  for (const form of ['primary', 'side', 'compact'] as const) {
    await draw({ state: 'pending' }, form);
    expect(text(), form).toBe('No approvals are waiting for you.');
    expect(empty(), form).toBe(true);
  }
  world.approvals = [];
  await draw({ state: 'answered' }, 'side');
  expect(text()).toBe('No answered approvals.');
  expect(empty()).toBe(true);
});

it('draws the side form as the count and the first few, and the compact form as one line', async () => {
  world.approvals = [1, 2, 3, 4, 5, 6].map((n) => card('a-' + n, { askedAt: `2026-11-1${n}T15:00:00Z` }));
  await draw({ state: 'pending' }, 'side');
  expect(text()).toContain('6 approvals waiting for you');
  expect(opens().map(said)).toEqual(['What of a-1', 'What of a-2', 'What of a-3', 'What of a-4']);
  expect(text()).toContain('and 2 more');
  await draw({ state: 'pending' }, 'compact');
  const json = tree!.toJSON() as { type: string; props: { className: string } };
  expect([json.type, json.props.className]).toEqual(['p', 'board-brief']);
  expect(text()).toBe('6 approvals waiting for you');
  world.approvals = [card('a-1'), card('a-2', { state: 'used' }), card('a-3', { state: 'expired' })];
  await draw({ state: 'answered' }, 'compact');
  expect(text()).toBe('1 pending · 2 answered');
  expect(controls()).toEqual([]);
  expect(chips('approval')).toEqual([]);
});

it('opens a row in place to the request with Allow and Deny, and takes it off the list the moment the answer is sent', async () => {
  for (const form of ['primary', 'side'] as const) {
    let let_go = () => {};
    world.reply = (input) => new Promise((done) => { let_go = () => done({ status: 200, body: { ok: true, value: { id: input.id } } }); });
    sent.mockReset(); reported.mockReset();
    await draw({ state: 'pending' }, form);
    await open('What of a-1');
    expect(opens().find((b) => said(b) === 'What of a-1')!.props['aria-expanded'], form).toBe(true);
    // The request whole, as the approval brick draws it, under its row: what each answer does, and the answer.
    for (const words of ['Why of a-1.', 'If you allow', 'If you deny', 'Allow', 'Deny']) expect(text(), words).toContain(words);
    await act(async () => { void tree!.root.findAllByType('button').find((b) => said(b) === 'Allow')!.props.onClick(); });
    // Sent, not yet answered: off the list and out of the count already.
    expect(answers()).toEqual([{ id: 'a-1', answer: 'allow' }]);
    expect(seen().some((row) => row.includes('What of a-1')), form).toBe(false);
    expect(text()).toContain('2 approvals waiting for you');
    await act(async () => { let_go(); });
    // The board is told which request was answered.
    expect(reported.mock.calls).toEqual([['approve', { approval: 'a-1' }]]);
    // loom's reading agrees: the row is gone for good.
    world.approvals = world.approvals.map((a) => (a.id === 'a-1' ? { ...a, state: 'allowed' } : a));
    await again({ state: 'pending' }, form);
    expect(rowsDrawn().some((row) => row.includes('What of a-1'))).toBe(false);
    expect(text()).toContain('2 approvals waiting for you');
    world.approvals = world.approvals.map((a) => (a.id === 'a-1' ? { ...a, state: 'pending' } : a));
  }
});

it('denies in place too, and folds away once the last one is answered', async () => {
  world.approvals = [card('a-1')];
  await draw({ state: 'pending' }, 'side');
  await open('What of a-1');
  await press('Deny');
  expect(answers()).toEqual([{ id: 'a-1', answer: 'deny' }]);
  expect(reported.mock.calls).toEqual([['refuse', { approval: 'a-1' }]]);
  expect(text()).toBe('No approvals are waiting for you.');
  expect(empty()).toBe(true);
});

it('puts a refused answer back with loom\'s words under it, and says once why one that is no longer waiting left the list', async () => {
  world.reply = () => ({ status: 409, body: { ok: false, code: 'conflict', message: 'This approval cannot be answered now. Open it again.' } });
  // The clock is the suite's, so the words can be seen let go.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await draw({ state: 'pending' }, 'primary');
    await open('What of a-1');
    await press('Allow');
    // Still waiting: back in the list, open, with loom's own words, and its controls.
    expect(seen().some((row) => row.includes('What of a-1'))).toBe(true);
    expect(text()).toContain('3 approvals waiting for you');
    expect(said(tree!.root.findAll((node) => node.props.role === 'alert')[0])).toBe('This approval cannot be answered now. Open it again.');
    expect(text()).toContain('Deny');
    expect(reported).not.toHaveBeenCalled();
    // Closed, the row still says it.
    await open('What of a-1');
    expect(seen().find((row) => row.includes('What of a-1'))).toContain('This approval cannot be answered now.');
    // loom's reading shows it was withdrawn meanwhile: it leaves the list, and the list says why, once.
    world.approvals = world.approvals.map((a) => (a.id === 'a-1' ? { ...a, state: 'withdrawn' } : a));
    await again({ state: 'pending' }, 'primary');
    expect(rowsDrawn().some((row) => row.includes('What of a-1'))).toBe(false);
    expect(text()).toContain('2 approvals waiting for you');
    expect(text()).toContain('“What of a-1” is no longer waiting: This approval cannot be answered now. Open it again.');
    // The words are let go after a while.
    await act(async () => { vi.advanceTimersByTime(REFUSED_MS + 10); });
    expect(text()).not.toContain('is no longer waiting');
  } finally { vi.useRealTimers(); }
});

it('shows nothing from a remembered answer about who may answer: the list waits until loom says it afresh', async () => {
  // Back on a board: loom's answer is the one the page remembered, and the member may have lost the right since.
  Object.assign(world, { owner: true, ownerRemembered: true });
  for (const form of ['primary', 'side', 'compact'] as const) {
    await draw({ state: 'pending' }, form);
    expect(text(), form).toBe('Loading…');
    expect(text(), form).not.toContain('What of a-1');
  }
  // loom says it afresh: no longer an owner. Nothing of the remembered requests was ever shown.
  Object.assign(world, { owner: false, ownerRemembered: false });
  await again({ state: 'pending' }, 'compact');
  expect(text()).toBe('No approvals are waiting for you.');
  Object.assign(world, { owner: true });
  await again({ state: 'pending' }, 'primary');
  expect(text()).toContain('3 approvals waiting for you');
});

it('shows nothing from a remembered list of requests: one answered meanwhile by another member is never listed', async () => {
  // The page remembers a-1 as pending; another member has since answered it. Until loom says the list afresh, nothing.
  Object.assign(world, { listRemembered: true });
  for (const form of ['primary', 'side', 'compact'] as const) {
    await draw({ state: 'pending' }, form);
    expect(text(), form).toBe('Loading…');
  }
  world.approvals = world.approvals.map((a) => (a.id === 'a-1' ? { ...a, state: 'allowed', decidedBy: 'robin' } : a));
  world.listRemembered = false;
  await again({ state: 'pending' }, 'primary');
  expect(text()).toContain('2 approvals waiting for you');
  expect(text()).not.toContain('What of a-1');
});

it('is Empty at once when loom says afresh the member may not answer, a refusal kept from before included', async () => {
  world.reply = () => ({ status: 409, body: { ok: false, code: 'conflict', message: 'This merge request can no longer be answered.' } });
  await draw({ state: 'pending' }, 'primary');
  await open('What of a-1');
  await press('Allow');
  expect(text()).toContain('This merge request can no longer be answered.');
  world.owner = false;
  await again({ state: 'pending' }, 'primary');
  expect(text()).toBe('No approvals are waiting for you.');
  expect(empty()).toBe(true);
  // Loom's reading then drops the request too: still nothing, and no "no longer waiting".
  world.approvals = world.approvals.map((a) => (a.id === 'a-1' ? { ...a, state: 'withdrawn' } : a));
  await again({ state: 'pending' }, 'primary');
  expect(text()).toBe('No approvals are waiting for you.');
});

it('keeps loom\'s refusal under the reopened row when a household change is read again in a new version', async () => {
  const reading = (review: string, who: string) => ({ summary: `Who: ${who}`, problem: null, blocked: null, review,
    card: { title: `Make ${who} an owner`, nothing: false, facts: [{ label: 'Who', value: who }], exact: `{"member":"${who}"}`, ifYes: `${who} becomes an owner.`, ifNo: `${who} stays a member.` } });
  const first = 'a'.repeat(64), second = 'b'.repeat(64), refusal = 'The reviewed settings changed. Review the updated card before allowing it.';
  world.preview = reading(first, 'Robin');
  await draw({ state: 'pending' }, 'primary');
  await open('A household change');
  expect(text()).toContain('Robin becomes an owner.');
  // loom refuses the Allow, and the change is read again in a new version: the answer is drawn anew for it.
  world.reply = () => ({ status: 409, body: { ok: false, code: 'conflict', message: refusal } });
  world.preview = reading(second, 'Robin Lee');
  await press('Allow');
  expect(answers()).toEqual([{ id: 'a-house', answer: 'allow', review: first }]);
  expect(text()).toContain('Robin Lee becomes an owner.');
  // The row is back, open, saying loom's refusal once, with its controls.
  expect(tree!.root.findAll((node) => node.props.role === 'alert').map(said)).toEqual([refusal]);
  expect(text()).toContain('Deny');
  // Closed and opened again: still said.
  await open('A household change');
  expect(seen().find((row) => row.includes('A household change'))).toContain(refusal);
  await open('A household change');
  expect(tree!.root.findAll((node) => node.props.role === 'alert').map(said)).toEqual([refusal]);
  // The next Allow names the version on screen, and the refusal goes once it is sent.
  world.reply = (input) => ({ status: 200, body: { ok: true, value: { id: input.id } } });
  await press('Allow');
  expect(answers().at(-1)).toEqual({ id: 'a-house', answer: 'allow', review: second });
  expect(text()).not.toContain(refusal);
});

it('does not flag itself when a row taken off for its answer comes back after loom refuses it', async () => {
  world.reply = () => ({ status: 409, body: { ok: false, code: 'conflict', message: 'No.' } });
  await draw({ state: 'pending' }, 'side');
  await open('What of a-1');
  await press('Allow');
  expect(text()).toContain('3 approvals waiting for you');
  expect(raised).not.toHaveBeenCalled();
});

it('flags itself when a new request waits on the member, and not when one is answered here', async () => {
  world.approvals = [card('a-1')];
  await draw({ state: 'pending' }, 'side');
  world.approvals = [card('a-1'), card('a-2')];
  await again({ state: 'pending' }, 'side');
  expect(raised.mock.calls).toEqual([['New approval']]);
  raised.mockReset();
  await open('What of a-1');
  await press('Allow');
  expect(raised).not.toHaveBeenCalled();
});

it('heads the brick by its name and shows the state only in the small line', () => {
  for (const state of ['pending', 'answered', 'rules', 'notices']) {
    expect(bricks.approvals.title({ state })).toBe('Approvals');
    expect(bricks.approvals.sub({ state })).toBe(state);
  }
});

it('flags itself when a new request is waiting, and not when one is answered', async () => {
  await draw({ state: 'answered' }, 'side');
  expect(raised).not.toHaveBeenCalled();
  const pending = (n: number) => Array.from({ length: n }, (_, i) => card('a-p' + i));
  for (const [count, flag] of [[3, null], [2, null], [3, 'New approval'], [3, null], [0, null], [1, 'New approval']] as const) {
    raised.mockReset();
    world.approvals = [...pending(count), card('a-done', { state: 'allowed' })];
    await again({ state: 'answered' }, 'side');
    if (flag) expect(raised.mock.calls, String(count)).toEqual([[flag]]); else expect(raised, String(count)).not.toHaveBeenCalled();
  }
  expect(sent).not.toHaveBeenCalled();
  expect(reported).not.toHaveBeenCalled();
});

// ── The standing rules and the reported steps ────────────────────────────────────────────────────────────────────
const rule = (over: object = {}) => ({ kind: 'merge', scope: 'project:pond', person: '', tier: 'do', setBy: 'sam', setAt: '2026-11-12T15:00:00Z', ...over });
const notice = (id: string, at: string, over: object = {}) => ({ id, agent: 'art', kind: 'command', target: 'pond/pump', what: `Did ${id}`, at, ...over });

it('reads, in each state, only what that state draws', async () => {
  const lists = (query: string) => ['approvals', 'approvalRules', 'approvalNotices', 'approvalRecord'].filter((list) => new RegExp(`\\b${list} \\{`).test(query));
  const asked: Record<string, string[]> = {};
  for (const state of ['pending', 'answered', 'rules', 'notices']) {
    feed.mockClear();
    await draw({ state }, 'primary');
    asked[state] = lists(feed.mock.calls[0][0]);
  }
  expect(asked).toEqual({
    pending: ['approvals', 'approvalRecord'], answered: ['approvals', 'approvalRecord'],
    rules: ['approvals', 'approvalRules'], notices: ['approvals', 'approvalNotices', 'approvalRecord'],
  });
  // Of the requests, the rules read only their ids and states: enough to count those pending.
  feed.mockClear();
  await draw({ state: 'rules' }, 'primary');
  expect(/approvals \{([^}]*)\}/.exec(feed.mock.calls.at(-1)![0])![1].trim()).toBe('id state');
  expect(new Set(reads())).toEqual(new Set(['BrickApprovalRules']));
});

it('lists the standing rules with what, which kind, for whom, the answer and who set it, and changes none of them', async () => {
  world.rules = [rule(), rule({ kind: 'command', scope: '*', person: 'robin', tier: 'ask', setBy: 'lee' }), rule({ kind: 'setting', scope: 'pond/*', tier: 'tell' })];
  await draw({ state: 'rules' }, 'primary');
  expect(text()).toMatch(/^3 standing rules/);
  const [pond, all, pattern] = rowsDrawn();
  for (const words of ['Project pond', 'Merging a pull request', 'set by Sam', 'Nov 12', 'Just do it']) expect(pond, words).toContain(words);
  expect(pond).not.toContain(' · for ');
  for (const words of ['Everything', 'Running a command on a machine', 'for Robin', 'set by Lee', 'Ask me']) expect(all, words).toContain(words);
  for (const words of ['pond/*', 'Changing a setting', 'Tell me after']) expect(pattern, words).toContain(words);
  expect(text()).toContain('A standing rule is made, changed or removed by asking the agent.');
  expect(controls()).toEqual([]);
  expect(handlers()).toEqual([]);
  expect(chips('approval')).toEqual([]);
});

it('draws the rules small as the count and the first few, compact as one line, and says when there are none', async () => {
  world.rules = [1, 2, 3, 4, 5, 6].map((n) => rule({ scope: 'project:p' + n }));
  await draw({ state: 'rules' }, 'side');
  expect(rowsDrawn()).toHaveLength(4);
  expect(text()).toContain('and 2 more');
  expect(text()).not.toContain('set by');
  expect(text()).not.toContain('asking the agent');
  await draw({ state: 'rules' }, 'compact');
  expect(text()).toBe('6 standing rules · 3 pending');
  world.rules = [rule()];
  await draw({ state: 'rules' }, 'compact');
  expect(text()).toBe('1 standing rule · 3 pending');
  world.rules = [];
  for (const form of ['primary', 'side'] as const) {
    await draw({ state: 'rules' }, form);
    expect(text(), form).toContain('0 standing rules');
    expect(text(), form).toContain('No standing rules.');
  }
});

it('lists the reported steps newest first, with the answers and steps the desktop takes from the record, and does nothing', async () => {
  world.notices = [notice('n-old', '2026-11-01T15:00:00Z'), notice('n-new', '2026-11-13T15:00:00Z', { agent: 'moss', kind: 'setting', target: 'measuring' })];
  world.approvals = [...world.approvals, card('a-told', { state: 'used', member: 'sam', target: 'pond/heater' })];
  world.record = [...world.record, { seq: 9, at: '2026-11-12T15:00:00Z', event: 'use', approval: 'a-told', agent: 'art', note: 'Reported step: Heater holds 8 °C' }];
  await draw({ state: 'notices' }, 'primary');
  expect(text()).toMatch(/^4 reported steps/);
  const drawn = rowsDrawn();
  // n-new; the reported step on a-told; the answer quoted from Slack on a-no; n-old.
  expect(drawn).toHaveLength(4);
  for (const words of ['Did n-new', 'Moss · setting · measuring', 'Nov 13']) expect(drawn[0], words).toContain(words);
  for (const words of ['Heater holds 8 °C', 'Art · command · pond/heater']) expect(drawn[1], words).toContain(words);
  expect(drawn[2]).toContain('Denied by Sam in Slack');
  expect(drawn[3]).toContain('Did n-old');
  expect(controls()).toEqual([]);
  expect(handlers()).toEqual([]);
});

it('draws the reported steps small as the first few and compact as one line, says when there are none, and counts those past fifty', async () => {
  world.record = [];
  world.notices = Array.from({ length: 53 }, (_, i) => notice('n-' + String(i).padStart(2, '0'), `2026-11-01T15:${String(i).padStart(2, '0')}:00Z`));
  await draw({ state: 'notices' }, 'primary');
  expect(rowsDrawn()).toHaveLength(50);
  expect(rowsDrawn()[0]).toContain('Did n-52');
  expect(text()).toContain('and 3 earlier, not shown here');
  await draw({ state: 'notices' }, 'side');
  expect(rowsDrawn()).toHaveLength(4);
  expect(text()).toContain('and 49 more');
  await draw({ state: 'notices' }, 'compact');
  expect(text()).toBe('53 reported steps · 3 pending');
  world.notices = [];
  for (const form of ['primary', 'side', 'compact'] as const) {
    await draw({ state: 'notices' }, form);
    expect(text(), form).toBe('No reported steps.');
  }
});

it('flags itself for a new request in the rules and the steps too, and draws loading and unavailable as the lists do', async () => {
  for (const state of ['rules', 'notices']) {
    await draw({ state }, 'side');
    raised.mockReset();
    world.approvals = [...world.approvals, card('a-new-' + state)];
    await again({ state }, 'side');
    expect(raised.mock.calls, state).toEqual([['New approval']]);
    for (const status of ['loading', 'offline', 'denied']) {
      world.status = status;
      await draw({ state }, 'primary');
      expect(text(), state + status).toBe(status === 'loading' ? 'Loading…' : 'This list of approvals is unavailable.');
    }
    world.status = 'live';
  }
  expect(sent).not.toHaveBeenCalled();
});
