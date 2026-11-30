/** A wake's marker in the transcript (docs/runtime/worker.md, "Wakes and the member's chain"): what woke the agent and
 * when, chips to the pull request, the session and the watch, and on whose word the woken turn works. */
import { afterEach, expect, it } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer does not ship declarations.
import { act, create } from 'react-test-renderer';
import { WakeMarker, wakeWhat, wakeWord } from './wake-marker';
import type { CommsWake } from '../pieces/comms-view/model';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Node = { type: string; props: Record<string, any>; children: (Node | string)[]; findAll(match: (node: Node) => boolean): Node[] };
let tree: { root: Node; unmount(): void } | undefined;
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });
const said = (node: Node): string => node.children.map((child) => (typeof child === 'string' ? child : said(child))).join('');
async function draw(wake: CommsWake) {
  await act(async () => { tree = create(h(WakeMarker, { wake, at: '2026-11-29T17:42:00.000Z' })); });
  const root = tree!.root.findAll((n) => n.props.role === 'note')[0];
  return { text: said(root), places: tree!.root.findAll((n) => n.type === 'button').map((n) => JSON.parse(n.props['data-place'])) };
}

it('draws a merged pull request as a marker with chips to the pull request and the watch, on the member\'s word', async () => {
  const drawn = await draw({ event: 'merged', number: 2401, change: 'github:sleepunit-agents/loom#2401', trigger: 'tr-1', word: 'alice', chainAt: '2026-11-29T16:58:00.000Z', links: 2 });
  expect(drawn.text).toMatch(/^Woken · #2401 merged · /);
  expect(drawn.text).toContain('On alice’s word, in the chain they started at');
  expect(drawn.places).toEqual([{ brick: 'pull', params: { change: 'github:sleepunit-agents/loom#2401' } }, { brick: 'trigger', params: { trigger: 'tr-1' } }]);
});

it('draws a held session\'s end as not woken, with a chip to its session, and says nothing runs until the member writes', async () => {
  const drawn = await draw({ event: 'ended', outcome: 'failed', session: 'cv-child', trigger: 'wake-1', held: 'unchained' });
  expect(drawn.text).toMatch(/^Not woken · session failed · /);
  expect(drawn.text).toContain('Its watch was set on no chain: loom sent no mail, and nothing runs until you write here');
  expect(drawn.places).toEqual([{ brick: 'session', params: { session: 'cv-child' } }, { brick: 'trigger', params: { trigger: 'wake-1' } }]);
  expect(wakeWord({ event: 'verdict', trigger: 't', held: 'capped' })).toBe('Past the hourly limit of wakes: loom sent no mail, and nothing runs until you write here');
});

it('names each kind of wake in loom\'s words', () => {
  expect(wakeWhat({ event: 'approval', approvalKind: 'merge', answeredBy: 'alice', outcome: 'allow', change: 'github:o/r#7', trigger: 't' })).toBe('alice allowed merging #7');
  expect(wakeWhat({ event: 'approval', approvalKind: 'merge', answeredBy: 'pat', outcome: 'overridden', change: 'github:o/r#7', number: 7, trigger: 't' })).toBe('pat’s denial overrode the earlier allowance for merging #7');
  expect(wakeWhat({ event: 'checks', outcome: 'failing', change: 'github:o/r#7', trigger: 't' })).toBe('#7 checks failing');
  expect(wakeWhat({ event: 'closed', number: 9, trigger: 't' })).toBe('#9 closed');
  expect(wakeWhat({ event: 'verdict', outcome: 'BLOCKING', trigger: 't' })).toBe('review BLOCKING');
});
