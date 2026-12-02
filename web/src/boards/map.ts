/** The map, as the page draws and walks it (docs/specs/boards.md, "The map"): the thread's open boards as columns, a
 * line of work on the ground floor and the digs above it; which board a move goes to; where a page lands when its
 * board closes; and the marks loom works out for each board. Pure: what loom says about the boards, and nothing kept. */

export type Mark = 'needs-you' | 'moved' | 'working' | 'done';
/** What the map needs of a board: the fields `threadBoards` answers. */
export interface MapBoard { id: string; parent: string | null; closed: boolean; trailAt: string; mark: Mark | null }
export type Direction = 'up' | 'down' | 'left' | 'right';

/** The marks, strongest first: a room shows its strongest, a column's ground room the strongest in the column. */
export const MARKS: readonly Mark[] = ['needs-you', 'moved', 'working', 'done'];
/** Each mark's words, for assistive technology and the room's title: a mark is never colour alone. */
export const markWords: Record<Mark, string> = { 'needs-you': 'needs you', moved: 'changed since you were here', working: 'working', done: 'done' };
export const strongest = (marks: readonly (Mark | null | undefined)[]): Mark | null =>
  MARKS.find((m) => marks.includes(m)) ?? null;
const isMark = (v: unknown): v is Mark => typeof v === 'string' && (MARKS as readonly string[]).includes(v);
export const markOf = (v: unknown): Mark | null => (isMark(v) ? v : null);

const byTrail = <B extends MapBoard>(a: B, b: B) => a.trailAt.localeCompare(b.trailAt) || a.id.localeCompare(b.id);

/** The open boards as columns, left to right in the order their lines of work were opened (by `trailAt`, which a
 * reopened line takes anew: it stands right of the others), each column its ground floor first and the digs above it.
 * One stack a column (model A): where a board has more than one open dig, the latest is the one above it. A board
 * whose parent is not open (loom never leaves one) stands as a line of work of its own, so nothing open is lost. */
export function columnsOf<B extends MapBoard>(boards: readonly B[]): B[][] {
  const open = boards.filter((b) => !b.closed).sort(byTrail);
  const ids = new Set(open.map((b) => b.id));
  const placed = new Set<string>();
  const columns: B[][] = [];
  for (const line of open.filter((b) => !b.parent || !ids.has(b.parent))) {
    const stack = [line];
    placed.add(line.id);
    for (;;) {
      const top = stack.at(-1)!;
      const dig = open.filter((b) => b.parent === top.id && !placed.has(b.id)).at(-1);
      if (!dig) break;
      stack.push(dig);
      placed.add(dig.id);
    }
    columns.push(stack);
  }
  for (const rest of open.filter((b) => !placed.has(b.id))) columns.push([rest]);
  return columns;
}

/** Where a board stands on the map: its column and its floor (0 for a line of work). Undefined for one not open. */
export function placeOf(columns: readonly (readonly MapBoard[])[], id: string): { column: number; floor: number } | undefined {
  for (let column = 0; column < columns.length; column++) {
    const floor = columns[column].findIndex((b) => b.id === id);
    if (floor >= 0) return { column, floor };
  }
  return undefined;
}

/** The board a move goes to: up to the dig above, down to the parent, left or right to the neighbouring column's
 * board on the same floor, or that column's top board where it is lower. None where the move has no destination. */
export function moveFrom<B extends MapBoard>(columns: readonly (readonly B[])[], id: string, direction: Direction): B | undefined {
  const at = placeOf(columns, id);
  if (!at) return undefined;
  const { column, floor } = at;
  if (direction === 'up') return columns[column][floor + 1];
  if (direction === 'down') return floor > 0 ? columns[column][floor - 1] : undefined;
  const next = columns[column + (direction === 'left' ? -1 : 1)];
  return next ? next[Math.min(floor, next.length - 1)] : undefined;
}

/** Where a page goes when the board it shows has closed (t-2513): the parent of the lowest board closed under it, if
 * open; for a closed line of work, the open line of work left of it, else right of it; else none (the conversation
 * alone). Worked out from the thread's boards, open and closed, as `boards.close` works out its own `landing`. */
export function landingFor<B extends MapBoard>(boards: readonly B[], closed: string): B | undefined {
  const byId = new Map(boards.map((b) => [b.id, b]));
  let lowest = byId.get(closed);
  if (!lowest) return undefined;
  // Down through the closed boards under it: the lowest closed is the one whose parent is open, or a line of work.
  for (let guard = 0; lowest.parent && guard < 64; guard++) {
    const parent = byId.get(lowest.parent);
    if (!parent) break;
    if (!parent.closed) return parent;
    lowest = parent;
  }
  let base = lowest;
  for (let guard = 0; base.parent && byId.get(base.parent) && guard < 64; guard++) base = byId.get(base.parent)!;
  const lines = boards.filter((b) => !b.parent).sort(byTrail);
  const at = lines.findIndex((l) => l.id === base.id);
  if (at < 0) return lines.filter((l) => !l.closed).at(-1);
  return lines.slice(0, at).reverse().find((l) => !l.closed) ?? lines.slice(at + 1).find((l) => !l.closed);
}
