/** Placement of a frozen review by model family (core/conversations/review-loop.ts): the loop's record names the families
 * to try in order. A review goes to the first family that is workable, and waits for it when it is only busy:
 * - workable: the family has a machine and an account that could run the review at all. Tried as placement would place
 *   it with only that family's models, and again without counting full worker slots (placement.ts, `anySlot`).
 * - busy: workable, but not now (every slot in use, a quota window or limit hold keeps its accounts out, or a signed-in
 *   account's usage reading failed, so loom cannot tell its room until the next one). The review
 *   waits for it, as any job waits for placement: it does not fall to the next family, which ends with the author's.
 *   Not for ever: once the review has waited REVIEW_USAGE_WAIT_MS in the queue (`patient` false), a family that is only
 *   busy no longer holds it, and the first family in the order that can run it now takes it, the author's own last
 *   (t-2483: one reviewer a round, never a stalled loop).
 * - not workable: no live machine hosts it with a signed-in account for it. The next family is tried.
 * When no family in the order is workable, the review is placed as any review is, but never in a family of `never`
 * (a high tier's second seat never takes the first seat's family). This wraps placement without changing its rules. */
import { familyOf } from '../core/conversations/review-loop.js';
import type { decidePlacement } from './placement.js';

// A failed account usage reading can hold a review seat for at most this long after queueing.
export const REVIEW_USAGE_WAIT_MS = 15 * 60_000;

type Decide = typeof decidePlacement;
type Input = Parameters<Decide>[1];
type Decision = ReturnType<Decide>;
/** Busy, by placement's own state, never its words: a quota or hold wait, a signed-in account whose usage reading failed
 * on a live machine (`readingFailed`: the family is there, only its reading is not), or a placement once full slots are
 * not counted. */
const waits = (decision: Decision) => !!decision.quotaWaitReason || !!decision.readingFailed;
const busy = (now: Decision, anySlot: () => Decision) => waits(now) || (() => { const any = anySlot(); return !!any.placement || waits(any); })();
export function placeByFamily(decide: (input: Input) => Decision, input: Input, order: readonly string[], never: readonly string[] = [], patient = true): Decision {
  for (const family of order) {
    if (never.includes(family)) continue;
    const roles = input.roles.filter(role => familyOf(role.harness) === family);
    if (!roles.length) continue;
    const found = decide({ ...input, roles });
    if (found.placement || patient && busy(found, () => decide({ ...input, roles, anySlot: true }))) return found;
  }
  // No family in the order is workable: placed as any review is, so a loop never waits on a family it cannot have.
  return decide({ ...input, roles: input.roles.filter(role => { const family = familyOf(role.harness); return !family || !never.includes(family); }) });
}
