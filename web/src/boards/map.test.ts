/** The map as the page walks it (./map.ts; docs/specs/boards.md, "The map"): columns, moves, landing, marks. What the
 * page does with them (following the thread, keys, visits, the minimap drawn) is in ./page.test.tsx and
 * ./minimap.test.tsx. */
import { describe, expect, it } from 'vitest';
import { columnsOf, landingFor, moveFrom, strongest, type MapBoard } from './map';

let t = 0;
const b = (id: string, parent: string | null = null, over: Partial<MapBoard> = {}): MapBoard => ({ id, parent, closed: false, trailAt: `2026-12-01T10:00:${String(++t).padStart(2, '0')}Z`, mark: null, ...over });
const ids = (columns: MapBoard[][]) => columns.map((c) => c.map((x) => x.id));

describe('columns', () => {
  it('stands lines of work left to right as they were opened, each with its digs above it, and leaves closed boards off', () => {
    t = 0;
    const boards = [b('A'), b('B'), b('A1', 'A'), b('A2', 'A1'), b('C', null, { closed: true }), b('B1', 'B')];
    expect(ids(columnsOf(boards))).toEqual([['A', 'A1', 'A2'], ['B', 'B1']]);
  });
  it('takes the latest open dig where a board has two (one stack a column), and keeps a board whose parent is not open as a column of its own', () => {
    t = 0;
    const boards = [b('A'), b('A1', 'A'), b('A2', 'A'), b('X', 'gone'), b('Y', 'Z'), b('Z', null, { closed: true })];
    expect(ids(columnsOf(boards))).toEqual([['A', 'A2'], ['X'], ['Y'], ['A1']]);
  });
});

describe('moves', () => {
  t = 0;
  const columns = columnsOf([b('A'), b('A1', 'A'), b('A2', 'A1'), b('B'), b('C'), b('C1', 'C')]);
  it('goes up to the dig, down to the parent, and nowhere past the top, the ground or the ends', () => {
    expect(moveFrom(columns, 'A', 'up')?.id).toBe('A1');
    expect(moveFrom(columns, 'A2', 'down')?.id).toBe('A1');
    expect(moveFrom(columns, 'A2', 'up')).toBeUndefined();
    expect(moveFrom(columns, 'A', 'down')).toBeUndefined();
    expect(moveFrom(columns, 'A', 'left')).toBeUndefined();
    expect(moveFrom(columns, 'C1', 'right')).toBeUndefined();
  });
  it('goes left and right to the same floor, or to the top of a lower column', () => {
    expect(moveFrom(columns, 'A2', 'right')?.id).toBe('B');
    expect(moveFrom(columns, 'B', 'right')?.id).toBe('C');
    expect(moveFrom(columns, 'C1', 'left')?.id).toBe('B');
    expect(moveFrom(columns, 'A1', 'right')?.id).toBe('B');
    expect(moveFrom(columns, 'B', 'left')?.id).toBe('A');
  });
  it('does not move from a board that is not on the map', () => {
    expect(moveFrom(columns, 'nope', 'up')).toBeUndefined();
  });
});

describe('landing (t-2513)', () => {
  it('lands on the parent of the lowest board closed, from either board closed', () => {
    t = 0;
    const boards = [b('A'), b('B', 'A', { closed: true }), b('C', 'B', { closed: true })];
    expect(landingFor(boards, 'C')?.id).toBe('A');
    expect(landingFor(boards, 'B')?.id).toBe('A');
  });
  it('lands a closed line of work on the open line left of it, else right of it, else nowhere', () => {
    t = 0;
    const left = b('L'), gone = b('G', null, { closed: true }), right = b('R'), up = b('G1', 'G', { closed: true });
    expect(landingFor([left, gone, right, up], 'G1')?.id).toBe('L');
    expect(landingFor([{ ...left, closed: true }, gone, right, up], 'G')?.id).toBe('R');
    expect(landingFor([{ ...left, closed: true }, gone, { ...right, closed: true }], 'G')).toBeUndefined();
  });
});

describe('marks', () => {
  it('says the strongest: needs you, then moved, then working, then done', () => {
    expect(strongest(['done', 'working', null])).toBe('working');
    expect(strongest(['moved', 'needs-you'])).toBe('needs-you');
    expect(strongest([null, undefined])).toBeNull();
  });
});
