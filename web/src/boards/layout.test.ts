import { describe, expect, it } from 'vitest';
import { GAP, layout, type Fits, type Placed, type Slot } from './layout';

const fits = (side = 200): Fits => ({
  primary: { min: 460, ideal: 720, max: 900, height: 420 },
  side: { min: 260, ideal: 360, max: 420, height: side },
  compact: { min: 220, ideal: 320, max: 420, height: 44 },
});
const board = (n: number, side?: number): Placed[] => Array.from({ length: n }, (_, i) => ({ id: 'p' + i, fits: fits(side), big: i === 0 }));
const wide = { w: 1100, h: 800 };
const rect = (s: Slot | undefined) => { if (!s || s.form === 'folded') throw new Error('not placed'); return s; };

describe('the board layout', () => {
  it('is empty for an empty board', () => { expect(layout([], wide).size).toBe(0); });

  it('centres a lone primary at no more than its widest', () => {
    const only = rect(layout(board(1), wide).get('p0'));
    expect(only.form).toBe('primary');
    expect(only.w).toBe(900);
    expect(only.x).toBe(100);
  });

  it('gives rank 0 the primary form and the rest a side column in rank order', () => {
    const out = layout(board(3), wide), [a, b, c] = ['p0', 'p1', 'p2'].map((id) => rect(out.get(id)));
    expect([a.form, b.form, c.form]).toEqual(['primary', 'side', 'side']);
    expect(b.x).toBe(a.w + GAP);
    expect(c.y).toBe(b.y + b.h + GAP);
    expect(b.x + b.w).toBeLessThanOrEqual(wide.w);
    expect(a.h).toBe(wide.h);
  });

  it('turns later placements compact, then folds them, and never folds the primary', () => {
    const out = layout(board(9, 300), { w: 1100, h: 700 });
    const forms = [...out.values()].map((s) => s.form);
    expect(forms[0]).toBe('primary');
    expect(forms.indexOf('compact')).toBeGreaterThan(forms.indexOf('side'));
    expect(forms.lastIndexOf('side')).toBeLessThan(forms.indexOf('compact'));
    // Everything placed is inside the area and nothing overlaps in the column.
    const column = [...out.values()].slice(1).filter((s): s is Exclude<Slot, { form: 'folded' }> => s.form !== 'folded');
    column.forEach((s, i) => { expect(s.y + s.h).toBeLessThanOrEqual(700); if (i) expect(s.y).toBeGreaterThanOrEqual(column[i - 1].y + column[i - 1].h + GAP); });
    const tall = layout(board(40, 300), { w: 1100, h: 400 });
    expect(tall.get('p0')!.form).toBe('primary');
    expect([...tall.values()].some((s) => s.form === 'folded')).toBe(true);
  });

  it('is one column below 620px: the primary takes the width and the rest fold', () => {
    const out = layout(board(4), { w: 390, h: 600 });
    expect(rect(out.get('p0'))).toMatchObject({ form: 'primary', x: 0, w: 390, h: 600 });
    expect(['p1', 'p2', 'p3'].map((id) => out.get(id)!.form)).toEqual(['folded', 'folded', 'folded']);
  });

  it('gives the same answer for the same input, and depends on nothing but rank, fit and area', () => {
    const a = layout(board(5), wide), b = layout(board(5), wide);
    expect([...a]).toEqual([...b]);
    const renamed = layout(board(5).map((p, i) => ({ ...p, id: 'x' + i })), wide);
    expect([...renamed.values()]).toEqual([...a.values()]);
  });

  it('gives the primary form to the placement marked big, wherever it ranks (check 25)', () => {
    const list = board(3).map((p, i) => ({ ...p, big: i === 2 }));
    const out = layout(list, wide);
    expect(['p0', 'p1', 'p2'].map((id) => rect(out.get(id)).form)).toEqual(['side', 'side', 'primary']);
    expect(rect(out.get('p0')).y).toBeLessThan(rect(out.get('p1')).y);
  });

  it('lays a board with no big placement out as columns of small ones (check 25)', () => {
    const list = board(3).map((p) => ({ ...p, big: false }));
    const out = layout(list, wide), slots = ['p0', 'p1', 'p2'].map((id) => rect(out.get(id)));
    expect(slots.every((s) => s.form === 'side')).toBe(true);
    expect(slots[1].x).toBeGreaterThan(slots[0].x);
    expect(slots[2].x).toBe(slots[0].x);
    expect(slots[2].y).toBeGreaterThan(slots[0].y);
    expect(slots[1].x + slots[1].w).toBeLessThanOrEqual(wide.w);
    const narrow = layout(list, { w: 400, h: 800 });
    expect(['p0', 'p1', 'p2'].map((id) => rect(narrow.get(id)).x)).toEqual([20, 20, 20]);
  });
});

describe('a layout with no small place (compare)', () => {
  const compared = (n: number): Placed[] => Array.from({ length: n }, (_, i) => ({ id: 'p' + i, fits: fits(), big: i === 0 }));
  it('draws two or three placements big, equal and side by side in rank order, filling the height, nothing folded', () => {
    for (const n of [2, 3]) {
      const out = layout(compared(n), wide, 'compare'), slots = compared(n).map((p) => rect(out.get(p.id)));
      expect(slots.map((s) => s.form)).toEqual(Array(n).fill('primary'));
      expect(new Set(slots.map((s) => s.w)).size).toBe(1);
      expect(slots.every((s) => s.y === 0 && s.h === wide.h)).toBe(true);
      slots.forEach((s, i) => { if (i) expect(s.x).toBe(slots[i - 1].x + s.w + GAP); });
      expect(slots[0].x).toBeGreaterThanOrEqual(0);
      expect(slots[n - 1].x + slots[n - 1].w).toBeLessThanOrEqual(wide.w);
    }
  });
  it('ignores which one the server called big: rank alone orders them', () => {
    const list = compared(2).map((p, i) => ({ ...p, big: i === 1 }));
    const out = layout(list, wide, 'compare');
    expect(rect(out.get('p0')).x).toBeLessThan(rect(out.get('p1')).x);
    expect(rect(out.get('p0')).form).toBe('primary');
  });
  it('centres two at no more than the narrower widest', () => {
    const out = layout(compared(2), { w: 2400, h: 800 }, 'compare'), [a, b] = ['p0', 'p1'].map((id) => rect(out.get(id)));
    expect([a.w, b.w]).toEqual([900, 900]);
    expect(a.x).toBe((2400 - 1800 - GAP) / 2);
  });
  it('stacks them in rank order on a narrow screen, each the full width, one under the other', () => {
    const area = { w: 390, h: 600 }, out = layout(compared(3), area, 'compare'), slots = ['p0', 'p1', 'p2'].map((id) => rect(out.get(id)));
    expect(slots.map((s) => [s.form, s.x, s.w])).toEqual(Array(3).fill(['primary', 0, 390]));
    slots.forEach((s, i) => { if (i) expect(s.y).toBe(slots[i - 1].y + slots[i - 1].h + GAP); });
  });
  it('is the same function: the same input always gives the same output, and focus is the default', () => {
    expect([...layout(compared(3), wide, 'compare')]).toEqual([...layout(compared(3), wide, 'compare')]);
    expect([...layout(board(3), wide)]).toEqual([...layout(board(3), wide, 'focus')]);
    // A layout this page does not know is drawn as focus.
    expect([...layout(board(3), wide, 'later')]).toEqual([...layout(board(3), wide, 'focus')]);
  });
});
