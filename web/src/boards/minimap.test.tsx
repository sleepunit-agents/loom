/** The minimap by itself (./minimap.tsx): rooms as links in columns, the board on screen lit, each mark in words and
 * in its own shape, and a dig's mark carried to its column's ground room. */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';
import { Minimap, type Room } from './minimap';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Node = { type: string; props: Record<string, any>; findAll(test: (n: Node) => boolean): Node[]; findAllByType(type: string): Node[] };
let tree: { root: Node; unmount(): void } | undefined;
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });
const room = (id: string, mark: Room['mark'] = null, title = id): Room => ({ id, title, mark });
async function draw(columns: Room[][], on?: string) {
  const go = vi.fn();
  await act(async () => { tree = create(h(Minimap, { columns, on, go })); });
  const rooms = tree!.root.findAllByType('a');
  return { go, rooms, by: (id: string) => rooms.find((a) => a.props.href === '/app/b/' + id)! };
}

it('draws each board as a link in its column, the one on screen lit and current, its column and floor plain', async () => {
  const { rooms, by } = await draw([[room('A'), room('A1')], [room('B')], [room('C'), room('C1'), room('C2')]], 'A1');
  expect(rooms.map((a) => a.props.href)).toEqual(['/app/b/A', '/app/b/A1', '/app/b/B', '/app/b/C', '/app/b/C1', '/app/b/C2']);
  expect(by('A1').props['aria-current']).toBe('page');
  expect(rooms.filter((a) => a.props['data-on']).map((a) => a.props.href)).toEqual(['/app/b/A1']);
  expect(rooms.map((a) => a.props['data-plain'])).toEqual([true, true, false, false, true, false]);
  expect(tree!.root.findAllByType('nav')[0].props['aria-label']).toBe('Map of boards');
});

it('goes to a room\'s board without leaving the page, and leaves a modified click to the browser', async () => {
  const { go, by } = await draw([[room('A')], [room('B')]], 'A');
  const plain = { preventDefault: vi.fn(), button: 0, metaKey: false, ctrlKey: false, shiftKey: false };
  await act(async () => by('B').props.onClick(plain));
  expect([go.mock.calls, plain.preventDefault.mock.calls.length]).toEqual([[['B']], 1]);
  const modified = { ...plain, preventDefault: vi.fn(), metaKey: true };
  await act(async () => by('B').props.onClick(modified));
  expect([go.mock.calls.length, modified.preventDefault.mock.calls.length]).toEqual([1, 0]);
});

it('says each mark in words and draws its shape; never colour alone', async () => {
  const { by } = await draw([[room('A', 'needs-you', 'Review #9')], [room('B', 'moved')], [room('C', 'working')], [room('D', 'done')], [room('E')]], 'E');
  expect(['A', 'B', 'C', 'D', 'E'].map((id) => [by(id).props['aria-label'], by(id).props['data-mark'], by(id).findAllByType('i').length])).toEqual([
    ['Review #9, needs you', 'needs-you', 1], ['B, changed since you were here', 'moved', 1], ['C, working', 'working', 1], ['D, done', 'done', 1], ['E', undefined, 0]]);
});

it('carries the strongest mark above a column to its ground room, and the board on screen is not "changed"', async () => {
  const { by } = await draw([[room('A', 'working'), room('A1'), room('A2', 'needs-you')], [room('B', 'moved'), room('B1', 'moved')]], 'B1');
  expect([by('A').props['data-mark'], by('A').props['data-carried'], by('A').props['aria-label']]).toEqual(['needs-you', true, 'A, working, above it: needs you']);
  expect([by('A2').props['data-mark'], by('A2').props['data-carried']]).toEqual(['needs-you', false]);
  // B1 is on screen: its own "moved" is not said, and nothing is carried from it; B keeps its own.
  expect([by('B1').props['data-mark'], by('B').props['data-mark'], by('B').props['data-carried']]).toEqual([undefined, 'moved', false]);
});
