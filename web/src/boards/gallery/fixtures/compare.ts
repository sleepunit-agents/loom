/** The compare layout's scenes (docs/specs/boards.md, "Layouts"): a board of two or three bricks side by side, each
 * drawn big from one of its brick's own scenes. Development only. */
export interface CompareScene {
  name: string;
  heading: string;
  /** The placements in rank order, each a brick and the name of one of that brick's scenes. */
  placed: { brick: string; scene: string }[];
}
export const compareScenes: CompareScene[] = [
  { name: 'compare-two', heading: 'Two tickets', placed: [{ brick: 'ticket', scene: 'default' }, { brick: 'ticket', scene: 'closed' }] },
  { name: 'compare-three', heading: 'Three tickets', placed: [{ brick: 'ticket', scene: 'default' }, { brick: 'ticket', scene: 'bare' }, { brick: 'ticket', scene: 'closed' }] },
  // Wider bricks, three across: how lanes read in a third of a board's width.
  { name: 'compare-lanes', heading: 'Garden and greenhouse', placed: [{ brick: 'lanes', scene: 'default' }, { brick: 'lanes', scene: 'empty' }, { brick: 'trend', scene: 'default' }] },
];
