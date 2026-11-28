/** A board's layouts (docs/specs/boards.md, "Layouts"): a fixed list, one chosen when the board is made and kept for
 * its whole life. No operation changes a board's layout: a different arrangement is a different board. This file is
 * the one home of the list, the column's CHECK and the page's table are held to it (src/core/boards/catalogue.test.ts). */
import { PLACEMENTS_MAX } from './limits.js';

export const boardLayouts = ['focus', 'compare'] as const;
export type BoardLayout = (typeof boardLayouts)[number];
export const DEFAULT_LAYOUT: BoardLayout = 'focus';

export interface LayoutRule {
  /** What it is for, as the catalogue and the agent's brief say it. */
  shows: string;
  /** Whether the layout has a place for small bricks. Without one every placement is drawn big, so a brick that cannot
   * be big cannot be placed, and there is nothing to maximize or fold: the page shows no such control and the board's
   * maximize is refused. This is the one property the controls follow, so a later layout gets them by saying it. */
  small: boolean;
  /** The most live placements it holds. */
  holds: number;
  /** The words a place past `holds` is refused with. */
  full: string;
}

export const layoutRules: Readonly<Record<BoardLayout, LayoutRule>> = {
  focus: {
    shows: 'The default. One brick big, the rest small beside it, and what does not fit folded into chips.',
    small: true, holds: PLACEMENTS_MAX,
    full: `A board holds at most ${PLACEMENTS_MAX} placements. Remove one that no longer serves, or open another board.`,
  },
  compare: {
    shows: 'For comparing two or three things side by side: each brick big, equal, and nothing else on the board. ' +
      'It is not a list or a gallery. To compare, open a compare board; to go back, close it.',
    small: false, holds: 3,
    full: 'A comparison holds two or three bricks. Remove one first, or open another compare board.',
  },
};

export const layoutRule = (layout: BoardLayout | undefined) => layoutRules[layout ?? DEFAULT_LAYOUT];

/** What `bricks.catalogue` lists beside the bricks. */
export const layoutCatalogue = () =>
  boardLayouts.map((name) => ({ name, shows: layoutRules[name].shows, holds: layoutRules[name].holds, small: layoutRules[name].small }));
