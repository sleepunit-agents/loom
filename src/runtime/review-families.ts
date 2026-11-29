/** Placement of a frozen review by model family (core/conversations/review-loop.ts): the loop's record names the families
 * to try in order, and the review goes to the first family loom can place now, else wherever placement puts it. This
 * wraps placement (placement.ts) without changing it: each try is the same decision with only that family's models. */
import { familyOf } from '../core/conversations/review-loop.js';
import type { decidePlacement } from './placement.js';

type Decide = typeof decidePlacement;
type Input = Parameters<Decide>[1];
export function placeByFamily(decide: (input: Input) => ReturnType<Decide>, input: Input, order: readonly string[]): ReturnType<Decide> {
  for (const family of order) {
    const roles = input.roles.filter(role => familyOf(role.harness) === family);
    if (!roles.length) continue;
    const found = decide({ ...input, roles });
    if (found.placement) return found;
  }
  // No family in the order is workable now: placed as any review is, so a loop never waits on a family it cannot have.
  return decide(input);
}
