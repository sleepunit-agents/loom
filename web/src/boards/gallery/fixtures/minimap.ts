/** Gallery fixtures for the minimap (../../minimap.tsx; docs/specs/boards.md, "The map"): the rooms of a thread's map,
 * columns left to right and floors bottom to top, the board on screen, and the marks loom works out. */
import type { Room } from '../../minimap';

export interface MinimapScene { name: string; caption: string; columns: Room[][]; on: string }
const r = (id: string, title: string, mark: Room['mark'] = null): Room => ({ id, title, mark });

export const minimapScenes: MinimapScene[] = [
  { name: 'minimap-hallway', caption: 'Three lines of work, the second on screen, nothing marked', on: 'b',
    columns: [[r('a', 'Planning the beds')], [r('b', 'Pump review')], [r('c', 'Water usage')]] },
  { name: 'minimap-marks', caption: 'One room of each mark: needs you, changed since you were here, working, done', on: 'e',
    columns: [[r('a', 'Approve the pump fix', 'needs-you')], [r('b', 'Ticket t-12', 'moved')], [r('c', 'Session: soil probe', 'working')], [r('d', 'Review #2441', 'done')], [r('e', 'Garden')]] },
  { name: 'minimap-dug', caption: 'On a dig two floors up; its column and floor plain, the rest quieter', on: 'a2',
    columns: [[r('a', 'Review #2441'), r('a1', 'Finding: map.ts:50'), r('a2', 'Session: fix round 4')], [r('b', 'Planning', 'moved'), r('b1', 'Ticket t-2516')], [r('c', 'Pond')]] },
  { name: 'minimap-carried', caption: 'A dig that needs you, carried to its column\'s ground room; one changed, one working', on: 'a',
    columns: [[r('a', 'Garden')], [r('b', 'Review #2445'), r('b1', 'Finding'), r('b2', 'Approve merge', 'needs-you')], [r('c', 'Usage', 'moved'), r('c1', 'Session', 'working')]] },
];
