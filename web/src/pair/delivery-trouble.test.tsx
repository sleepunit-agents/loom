/** "Delivery failed" says why and offers Resend on the most recent failed message (t-2467); a run of turns failed at
 * one stage raises a banner with Resend and Dismiss stuck mail (t-2473). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement as h, type ReactNode } from 'react';
// @ts-expect-error Renderer does not ship declarations.
import { act, create } from 'react-test-renderer';

const f = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, sent: [] as unknown[][], refuse: false, answer: undefined as unknown }));
vi.mock('../data/graphql', () => ({
  useDataQuery: (query: string) => {
    const name = /query (\w+)/.exec(query)?.[1] ?? '';
    return name in f.answers ? { status: 'live', data: f.answers[name] } : { status: 'loading' };
  },
}));
vi.mock('../data/operation', async (original) => {
  const { MemberOperationError } = await original<typeof import('../data/operation')>();
  return { MemberOperationError, memberOperation: vi.fn(async (...args: unknown[]) => {
    f.sent.push(args);
    if (f.refuse) throw new Error('Could not save');
    if (f.answer) throw new MemberOperationError(409, f.answer as { code: string; message: string });
  }) };
});
vi.mock('./ui/message-scroller', () => ({ MessageScrollerItem: ({ children }: { children: ReactNode }) => children }));
vi.mock('./entity-preview', () => ({ TicketReference: ({ children }: { children: ReactNode }) => children }));
import { DeliveryFailed, StuckBanner, type DeliveryTrouble } from './delivery-trouble';
import { TranscriptPage } from './transcript';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Node = { type: string; props: Record<string, any>; children: (Node | string)[]; findAll(match: (node: Node) => boolean): Node[] };
let tree: { root: Node; unmount(): void } | undefined;
beforeEach(() => { f.answers = {}; f.sent = []; f.refuse = false; f.answer = undefined; });
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });
const said = (node: Node): string => node.children.map((child) => (typeof child === 'string' ? child : said(child))).join('');
async function draw(element: ReturnType<typeof h>) {
  await act(async () => { tree = create(element); });
  return tree!.root;
}
const buttons = (root: Node) => root.findAll((n) => n.type === 'button');
const press = async (button: Node) => { await act(async () => { button.props.onClick(); }); };

const mail: DeliveryTrouble['failed'] = { job: 'job-4', stage: 'mail', why: "the agent couldn't take its mail", hint: null };
const stuck: DeliveryTrouble = { working: false, retrying: null, stuck: ['in-1', 'in-2'], failed: mail, streak: { ...mail, count: 4 } };

it('says why delivery failed and resends with one command named after the failure, however often it is pressed', async () => {
  const root = await draw(h(DeliveryFailed, { thread: 'th:1', trouble: stuck }));
  expect(said(root.findAll((n) => n.props['data-delivery'] === 'failed')[0])).toBe("Delivery failed: the agent couldn't take its mail.Resend");
  await press(buttons(root)[0]);
  await press(buttons(root)[0]);
  expect(f.sent).toEqual([['comms.resend', { thread: 'th:1', job: 'job-4' }, 'resend:job-4'], ['comms.resend', { thread: 'th:1', job: 'job-4' }, 'resend:job-4']]);
});

it('says whether trying again is likely to help, and when a resend did not go through', async () => {
  f.refuse = true;
  const credentials = { job: 'job-9', stage: 'start-up (credentials)', why: "the agent couldn't start (credentials unavailable)", hint: 'Resending may work if that was passing trouble.' };
  const root = await draw(h(DeliveryFailed, { thread: 'th:1', trouble: { ...stuck, failed: credentials, streak: null } }));
  expect(said(root)).toContain("Delivery failed: the agent couldn't start (credentials unavailable). Resending may work if that was passing trouble.");
  await press(buttons(root)[0]);
  expect(said(root)).toContain('Could not resend. Try again.');
});

it('says when the failure pressed is no longer the latest, and when loom started no turn, and why', async () => {
  f.answer = { ok: false, code: 'conflict', message: 'A newer turn has failed since. Resend that one.' };
  const root = await draw(h(DeliveryFailed, { thread: 'th:1', trouble: stuck }));
  await press(buttons(root)[0]);
  expect(said(root)).toContain('A newer turn has failed since. Resend that one.');
  f.answer = { ok: false, code: 'conflict', message: 'loom did not start a turn: the agent has no model to run on.' };
  await press(buttons(root)[0]);
  expect(said(root)).toContain('loom did not start a turn: the agent has no model to run on.');
  expect(said(root)).not.toContain('A newer turn');
  expect(said(root)).not.toContain('Could not resend');
  // Refused, the same command may be pressed again: loom kept no receipt for it. Once it can, it goes.
  f.answer = undefined;
  await press(buttons(root)[0]);
  expect(said(root)).not.toContain('loom did not start a turn');
  expect(f.sent.map(call => call[2])).toEqual(['resend:job-4', 'resend:job-4', 'resend:job-4']);
});

it('shows that loom is trying again instead of the button, and plain words where loom knows nothing', async () => {
  const retrying = await draw(h(DeliveryFailed, { thread: 'th:1', trouble: { ...stuck, stuck: [], failed: null, retrying: { job: 'job-5', at: null, after: mail } } }));
  expect(said(retrying)).toBe("Delivery failed: the agent couldn't take its mail. loom is trying again.");
  expect(buttons(retrying)).toEqual([]);
  const working = await draw(h(DeliveryFailed, { thread: 'th:1', trouble: { ...stuck, stuck: [], working: true } }));
  expect(said(working)).toBe('Delivery failed. A new turn is under way.');
  expect(buttons(working)).toEqual([]);
  const unknown = await draw(h(DeliveryFailed, { thread: 'th:1', trouble: null }));
  expect(said(unknown)).toBe('Delivery failed');
  expect(buttons(unknown)).toEqual([]);
});

it('raises a banner for turns failed in a row at one stage, with Resend and Dismiss stuck mail', async () => {
  const root = await draw(h(StuckBanner, { thread: 'th:1', agent: 'art', trouble: stuck }));
  const banner = root.findAll((n) => n.props.role === 'alert')[0];
  expect(said(banner)).toBe("Art's last 4 turns failed at mail.The agent couldn't take its mail.ResendDismiss stuck mail (2)");
  await press(buttons(root)[1]);
  expect(f.sent).toEqual([['inbox.dismissResult', { id: 'in-1' }, 'dismiss:in-1'], ['inbox.dismissResult', { id: 'in-2' }, 'dismiss:in-2']]);
  await press(buttons(root)[0]);
  expect(f.sent.at(-1)).toEqual(['comms.resend', { thread: 'th:1', job: 'job-4' }, 'resend:job-4']);
  // No banner below the threshold; while loom retries, no buttons.
  expect(said(await draw(h('div', {}, h(StuckBanner, { thread: 'th:1', agent: 'art', trouble: { ...stuck, streak: null } }))))).toBe('');
  const retrying = await draw(h(StuckBanner, { thread: 'th:1', agent: 'art', trouble: { ...stuck, stuck: [], retrying: { job: 'job-5', at: null, after: mail } } }));
  expect(said(retrying)).toContain('loom is trying again by itself.');
  expect(buttons(retrying)).toEqual([]);
});

const message = (seq: number, delivery: string | null) => ({ seq, kind: 'message', sender: 'alice', at: '2026-11-30T10:00:00.000Z', words: `words ${seq}`, wordsKeepUntil: '2999-01-01T00:00:00.000Z', delivery,
  hasFiles: false, clientId: null, run: null, inboxItem: null, tool: null, cardState: null, verdict: null, notice: null, stepInfo: null, stepDetails: null, wake: null });
const head = { id: 'th:1', member: 'alice', agent: 'art', project: null, conversation: 'cv-1', working: false, readSeq: 0 };
it('puts Resend on the most recent failed message of the transcript only, and the banner in the chat', async () => {
  f.answers = {
    PairLog: { thread: head, rows: [message(1, 'failed'), message(2, 'delivered'), message(3, 'failed')] },
    PairDeliveryTrouble: { trouble: stuck },
  };
  const root = await draw(h(TranscriptPage, { id: 'th:1', visible: true }));
  const text = said(root as unknown as Node);
  expect(text.match(/Delivery failed/g)).toHaveLength(2);
  expect(root.findAll((n) => n.props['data-delivery'] === 'failed')).toHaveLength(1);
  expect(said(root.findAll((n) => n.props['data-delivery'] === 'failed')[0])).toContain('Resend');
  expect(text.indexOf('words 3')).toBeLessThan(text.indexOf("Delivery failed: the agent couldn't take its mail."));
  expect(root.findAll((n) => n.props['data-stuck-turns'] === 4)).toHaveLength(1);
});

it('while loom retries, says so on the retried message, whose delivery reads held again', async () => {
  f.answers = { PairLog: { thread: head, rows: [message(1, 'delivered'), message(2, 'held')] },
    PairDeliveryTrouble: { trouble: { ...stuck, stuck: [], failed: null, streak: null, retrying: { job: 'job-5', at: null, after: mail } } } };
  const root = await draw(h(TranscriptPage, { id: 'th:1', visible: true }));
  const line = root.findAll((n) => n.props['data-delivery'] === 'retrying');
  expect(line).toHaveLength(1);
  expect(said(line[0])).toBe("Delivery failed: the agent couldn't take its mail. loom is trying again.");
  expect(said(root as unknown as Node).indexOf('words 2')).toBeLessThan(said(root as unknown as Node).indexOf('loom is trying again'));
});

it('puts the control at the foot of the chat when the failed message is not on the latest page', async () => {
  f.answers = { PairLog: { thread: head, rows: [message(60, 'delivered'), message(61, 'delivered')] }, PairDeliveryTrouble: { trouble: { ...stuck, streak: null } } };
  const root = await draw(h(TranscriptPage, { id: 'th:1', visible: true }));
  const foot = root.findAll((n) => n.props['data-delivery-foot'] === true);
  expect(foot).toHaveLength(1);
  expect(said(foot[0])).toBe("Delivery failed: the agent couldn't take its mail.Resend");
  await press(buttons(foot[0])[0]);
  expect(f.sent).toEqual([['comms.resend', { thread: 'th:1', job: 'job-4' }, 'resend:job-4']]);
  // With nothing stuck and nothing retrying there is no foot.
  f.answers = { ...f.answers, PairDeliveryTrouble: { trouble: { working: false, retrying: null, stuck: [], failed: null, streak: null } } };
  const quiet = await draw(h(TranscriptPage, { id: 'th:1', visible: true }));
  expect(quiet.findAll((n) => n.props['data-delivery-foot'] === true)).toEqual([]);
});
