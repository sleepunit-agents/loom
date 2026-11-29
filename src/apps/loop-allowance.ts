/** The approval record written when the review loop permits an exact merge. Shared with the card reader. */
export const LOOP_ALLOWANCE = 'Review loop permits this exact head on the owner’s word';
export function loopAnswered(decision?: {event: string; note: string}) {
  return decision?.event === 'allow' && decision.note === LOOP_ALLOWANCE;
}
