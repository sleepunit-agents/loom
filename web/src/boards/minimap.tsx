/** The minimap (docs/specs/boards.md, "The map", "Getting around"): a small grid of rooms, one a board, its columns
 * left to right and its floors bottom to top. The board on screen is lit; the rooms of its column and its floor are
 * drawn plain and the rest quieter, so where the page is reads at a glance. Each room is a link to its board, named by
 * the board's title and its mark, and carries that mark in a shape of its own as well as a tone: needs you (a filled
 * dot in the waiting tone, the room ringed), changed since you were here (a small dot), working (a bar), done (a
 * tick). A column's ground room also carries the strongest mark above it, so a dig that needs the member is seen
 * from anywhere on the map. */
import type { MouseEvent } from 'react';
import { markWords, strongest, type Mark } from './map';

export interface Room { id: string; title: string; mark: Mark | null }

export function Minimap({ columns, on, go }: { columns: readonly (readonly Room[])[]; /** The board on screen. */ on?: string;
  /** Go to a board: the room's link, without leaving the page. */ go(id: string): void }) {
  let at = { column: -1, floor: -1 };
  columns.forEach((stack, column) => stack.forEach((room, floor) => { if (room.id === on) at = { column, floor }; }));
  const floors = Math.max(1, ...columns.map((c) => c.length));
  const follow = (e: MouseEvent, id: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    go(id);
  };
  return (
    <nav className="boards-minimap" aria-label="Map of boards" style={{ ['--floors' as string]: floors }}>
      {columns.map((stack, column) => {
        // What the column holds above its ground floor, said on the ground room when it is stronger than the room's own.
        // The board on screen is being looked at: it is not "changed since you were here".
        const marks = stack.map((r) => (r.id === on && r.mark === 'moved' ? null : r.mark));
        const above = strongest(marks.slice(1));
        return (
          <ol key={stack[0].id} className="boards-minimap-column" data-here={column === at.column}>
            {stack.map((room, floor) => {
              const lit = room.id === on;
              const mark = marks[floor];
              const shown = floor === 0 ? strongest([mark, above]) : mark;
              // The ground room says a mark from above when that one is stronger than its own.
              const carried = shown !== mark ? shown : null;
              const words = [room.title || 'Untitled board', mark && markWords[mark], carried && `above it: ${markWords[carried]}`].filter(Boolean).join(', ');
              return (
                <li key={room.id}>
                  <a href={'/app/b/' + encodeURIComponent(room.id)} className="boards-room" aria-label={words} title={words} data-title={room.title || 'Untitled board'}
                    aria-current={lit ? 'page' : undefined} data-on={lit} data-plain={column === at.column || floor === at.floor}
                    data-mark={shown ?? undefined} data-carried={!!carried} onClick={(e) => follow(e, room.id)}>
                    {shown && <i aria-hidden="true" />}
                  </a>
                </li>
              );
            })}
          </ol>
        );
      })}
    </nav>
  );
}
