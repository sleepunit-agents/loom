/** The board's header row by itself (./board-head.tsx): how many chips really fit the row's measured width, where a
 * chip shortens (its subject, never its flag word), a chip's words, and the one mark for the whole board. What the
 * page puts in it, and what pressing does, is in ./page.test.tsx. */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';
import { attentionWords, BoardHead, chipsShown, cutSubject, leastOf, subjectCuts, SUBJECT_LEAST, type Attention, type ChipSize, type Room } from './board-head';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
type Node = { type: string; props: Record<string, any>; children: (Node | string)[]; findAll(test: (n: Node) => boolean): Node[] };
let tree: { root: Node; unmount(): void } | undefined;
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; vi.unstubAllGlobals(); vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }); });
const text = (n: Node | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));

const room = (width: number, chips: ChipSize[], over: Partial<Room> = {}): Room => ({ width, chips, more: 30, gap: 8, phone: false, ...over });
const nine = Array.from({ length: 9 }, () => ({ whole: 180, subject: 70 }));

it('shows every chip whole that fits, then as many as really fit beside a +N, shortened if need be, else none and a count', () => {
  expect(chipsShown(room(1200, []), 0)).toEqual({ shown: 0, counted: false });
  // Nine of 180 with eight gaps of 8 is 1684.
  expect(chipsShown(room(1684, nine), 9)).toEqual({ shown: 9, counted: false });
  // Shortened, each is 180 less (70 − 48): nine are 1486 with their gaps, and fit without a +N.
  expect(chipsShown(room(1486, nine), 9)).toEqual({ shown: 9, counted: false });
  // One short of that, the +N comes in and takes its room and a gap: k·158 + (k−1)·8 + 38 ≤ 1485 gives 8.
  expect(chipsShown(room(1485, nine), 9)).toEqual({ shown: 8, counted: false });
  expect(chipsShown(room(800, nine), 9)).toEqual({ shown: 4, counted: false });
  // One chip at its least and the +N: 158 + 8 + 30.
  expect(chipsShown(room(196, nine), 9)).toEqual({ shown: 1, counted: false });
  expect(chipsShown(room(195, nine), 9)).toEqual({ shown: 0, counted: true });
  // Not yet measured, or on a phone: the count.
  expect(chipsShown(room(1200, []), 2)).toEqual({ shown: 0, counted: true });
  expect(chipsShown(room(1684, nine, { phone: true }), 9)).toEqual({ shown: 0, counted: true });
});

it('uses each chip\'s own width: short chips leave room for more of them, not an empty half row', () => {
  const short = Array.from({ length: 9 }, () => ({ whole: 120, subject: 40 }));
  expect(chipsShown(room(880, short), 9)).toEqual({ shown: 6, counted: false });
  // A chip whose subject is already short gives up nothing.
  expect(leastOf({ whole: 120, subject: 40 })).toBe(120);
  expect(leastOf({ whole: 200, subject: 100 })).toBe(200 - 100 + SUBJECT_LEAST);
});

it('shortens the longest subjects first, never under the least, and only as much as the row needs', () => {
  const chips = [{ whole: 300, subject: 200 }, { whole: 150, subject: 50 }, { whole: 140, subject: 40 }];
  // All whole: 590 and two gaps.
  expect(subjectCuts(room(606, chips), 3, false)).toEqual([undefined, undefined, undefined]);
  // 20 short: only the long one gives way.
  expect(subjectCuts(room(586, chips), 3, false)).toEqual([180, undefined, undefined]);
  // Much shorter: the long one and the middle one come down together, the middle one no further than the least.
  const cuts = subjectCuts(room(436, chips), 3, false);
  expect(cuts).toEqual([SUBJECT_LEAST, SUBJECT_LEAST, undefined]);
  // With a +N its room is taken first.
  expect(subjectCuts(room(624, chips), 3, true)).toEqual([180, undefined, undefined]);
});

it('cuts a measured subject where a character ends, the ellipsis after it and no space before it', () => {
  // Seven a character, the ellipsis 7.
  const sized = (subject: string) => ({ whole: 0, subject: 7 * subject.length, prefixes: Array.from({ length: subject.length + 1 }, (_, n) => 7 * n) });
  expect(cutSubject('Session cv-81', sized('Session cv-81'), 7, 56)).toBe('Session…');
  // "Session c…" needs 70: short of it, the space at the cut is dropped.
  expect(cutSubject('Session cv-81', sized('Session cv-81'), 7, 69)).toBe('Session…');
  expect(cutSubject('Session cv-81', sized('Session cv-81'), 7, 70)).toBe('Session c…');
  expect(cutSubject('Pull request #2361', sized('Pull request #2361'), 7, 48)).toBe('Pull…');
  // Unmeasured (no layout to read), the CSS cuts it.
  expect(cutSubject('Session cv-81', { whole: 0, subject: 91 }, 7, 70)).toBeUndefined();
});

it('says a chip as the brick\'s name, its reference and its flag word', () => {
  expect(attentionWords({ id: 'p-1', title: 'Pull request', sub: '#2361', flag: 'Look here' })).toBe('Pull request #2361 · look here');
  expect(attentionWords({ id: 'p-2', title: 'Session', sub: '', flag: 'Failed' })).toBe('Session · failed');
});

it('draws one quiet getting-new-data mark for the whole board, and only while something is getting it', async () => {
  const draw = (getting: boolean) => h(BoardHead, { heading: 'Garden', attention: [], onJump() {}, notices: true, stale: false, reload() {}, lost: 0, onTryAll() {}, getting, closed: false, onClose() {}, onReopen() {} });
  await act(async () => { tree = create(draw(false), { createNodeMock: () => ({ clientWidth: 800 }) }); });
  const marks = () => tree!.root.findAll((n) => n.props.className === 'boards-getting');
  expect(marks()).toEqual([]);
  await act(async () => (tree as unknown as { update(e: unknown): void }).update(draw(true)));
  expect(marks().map((m) => [m.props.role, m.props['aria-label']])).toEqual([['status', 'Getting new data']]);
});

/** The row drawn in the test renderer with its parts measured: a chip is 30 and 7 a character, its subject 7 a
 * character, the +N 30, and the strip the width given. */
function measured(width: number) {
  return { createNodeMock: (el: { type: string; props: Record<string, any> }) => {
    const words = (a: Attention) => attentionWords(a).length;
    const w = el.props['data-ruler'] === 'chip' ? 30 + 7 * words(el.props.children.props.a)
      : el.props['data-ruler'] === 'more' ? 30
      : el.props.className === 'boards-chip-subject' ? 7 * String(el.props.children).length
      : width;
    return { clientWidth: w, getBoundingClientRect: () => ({ width: w }) };
  } };
}
const flagged: Attention[] = Array.from({ length: 9 }, (_, i) => ({ id: 'p-' + i, title: 'Pull request', sub: '#23' + (60 + i), flag: i % 3 === 1 ? 'Waiting on you' : i % 3 === 2 ? 'Failed' : 'Look here' }));
async function drawn(width: number, attention = flagged) {
  const draw = h(BoardHead, { heading: 'Garden', attention, onJump() {}, notices: true, stale: false, reload() {}, lost: 0, onTryAll() {}, getting: false, closed: false, onClose() {}, onReopen() {} });
  await act(async () => { tree = create(draw, measured(width)); });
  const chips = tree!.root.findAll((n) => n.type === 'button' && n.props.className === 'board-chip boards-head-chip');
  const more = tree!.root.findAll((n) => n.type === 'button' && n.props.className === 'board-chip boards-head-more').map(text);
  return { chips, more };
}

it('in the row, fits all nine where they fit, as many as the measured width holds where not, and folds where none fit', async () => {
  // The chips are 240, 275 and 219 whole by turns (a flag of 12, 17 or 9 characters after an 18-character subject),
  // and 162, 197 and 141 with the subject at its least: all nine whole are 2266 with their gaps.
  expect(await drawn(2300).then((r) => [r.chips.length, r.more])).toEqual([9, []]);
  // Five shortened are 859, with four gaps and the +N's gap and room 929.
  expect(await drawn(1000).then((r) => [r.chips.length, r.more])).toEqual([5, ['+4']]);
  expect(await drawn(600).then((r) => [r.chips.length, r.more])).toEqual([3, ['+6']]);
  // One at its least and the +N is 200.
  expect(await drawn(200).then((r) => [r.chips.length, r.more])).toEqual([1, ['+8']]);
  expect(await drawn(199).then((r) => [r.chips.length, r.more])).toEqual([0, ['9 flagged']]);
});

it('never cuts a chip\'s flag word: where a chip shortens its subject does, with the whole words kept as its title', async () => {
  for (const width of [2300, 1700, 1000, 640, 300]) {
    const { chips } = await drawn(width);
    for (const chip of chips) {
      const [subject, flag] = chip.findAll((n) => n.type === 'span' && /^boards-chip-(subject|flag)$/.test(n.props.className));
      expect(flag.props.style).toBeUndefined();
      expect(text(flag)).toMatch(/^ · (look here|waiting on you|failed)$/);
      expect(text(chip)).toBe(chip.props.title);
      if (subject.props.style) expect(subject.props.style.maxWidth).toBeGreaterThanOrEqual(SUBJECT_LEAST);
    }
  }
  // 1700 holds all nine only shortened: every subject that gives way gives way with the flag word whole.
  const { chips } = await drawn(1700);
  expect(chips).toHaveLength(9);
  expect(chips.some((c) => c.findAll((n) => n.props['data-cut'] === 'true').length)).toBe(true);
});

it('on a phone folds every chip to one count, whatever the width', async () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(max-width: 639px)', addEventListener() {}, removeEventListener() {} }));
  expect(await drawn(2300).then((r) => [r.chips.length, r.more])).toEqual([0, ['9 flagged']]);
});
