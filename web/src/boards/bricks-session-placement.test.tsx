/** The session brick's "Why here": the decision row of the machine that took the job, with each placement it looked at
 * and its availability score (./bricks-session.tsx; src/runtime/placement.ts). */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';

const f = vi.hoisted(() => ({ decision: null as unknown, asked: [] as string[] }));
vi.mock('../data/graphql', () => ({ useDataQuery: (document: string) => {
  f.asked.push(document);
  if (document.includes('BrickSessionJob')) return { status: 'live', data: { rows: [{ brief: null, logTail: null, endedNote: null, claimedAt: null, endedAt: null, placementDecision: f.decision }] } };
  if (document.includes('BrickSessionTrace') || document.includes('BrickSessionStep')) return { status: 'live', data: { steps: [], gone: false } };
  return { status: 'live', data: { jobs: [{ id: 'job-1', title: 'Fictional session', state: 'running', queuedAt: '2026-11-27T10:00:00.000Z', usage: null }], cv: { agent: 'art', label: 'Fictional session', venue: 'handoff' } } };
} }));
vi.mock('../data/operation', () => ({ memberOperation: vi.fn() }));
import { brickView, loadBricks } from './bricks';
import { placementLine } from './bricks-session';

await loadBricks();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let tree: ReturnType<typeof create>;
afterEach(async () => { await act(async () => tree?.unmount()); f.decision = null; f.asked.length = 0; });
type Node = { type: string; children: (Node | string)[] };
const text = (node: Node | string): string => (typeof node === 'string' ? node : node.children.map(text).join(''));
const facts = () => Object.fromEntries(tree.root.findAll((node: Node) => node.type === 'dt').map((label: Node & { parent: Node }) => [text(label), text(label.parent).slice(text(label).length)]));
const draw = async (form = 'primary') => {
  await act(async () => { tree = create(h(brickView('session').Body, { params: { session: 'cv-1' }, form, act: () => {}, raise: () => {} })); });
};

it('says why the job went where it did, with each placement looked at and its score', async () => {
  f.decision = [{ outcome: 'passed', reason: 'Machine is not live.', options: null },
    { outcome: 'taken', reason: 'The most available placement among equally preferred eligible machines.', options: [
      { model: 'opus-x', account: 'Claude', score: 1.4, window: 'week', out: null },
      { model: 'opus-x', account: 'Claude two', score: null, window: 'week', out: 'Window too full.' },
      { model: 'gpt-x', account: null, score: 0.6, window: 'session', out: null }] }];
  await draw();
  expect(facts()['Why here']).toBe('The most available placement among equally preferred eligible machines.'
    + 'opus-x · Claude · 1.4 (week)' + 'opus-x · Claude two · window too full' + 'gpt-x · another account · 0.6 (session)');
  expect(f.asked.find((document) => document.includes('BrickSessionJob'))).toContain('placementDecision{outcome reason options{model account score window out}}');
});
it('draws only the reason where the viewer may not read usage, and nothing where no decision was kept or in a small form', async () => {
  f.decision = [{ outcome: 'taken', reason: "First in the agent's order among equally preferred eligible machines.", options: null }];
  await draw();
  expect(facts()['Why here']).toBe("First in the agent's order among equally preferred eligible machines.");
  await act(async () => tree.unmount());
  f.decision = null; await draw();
  expect(Object.keys(facts())).not.toContain('Why here');
  await act(async () => tree.unmount());
  f.decision = [{ outcome: 'taken', reason: 'Taken.', options: [] }];
  await draw('side');
  expect(JSON.stringify(tree.toJSON())).not.toContain('Why here');
  expect(placementLine({ model: 'm', account: 'A', score: 2, window: null, out: null })).toBe('m · A · 2');
});
