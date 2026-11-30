import { expect, it } from 'vitest';
import { familyOf, nextStep, refereeFamilies, type Step } from './review-loop.js';

it('prefers the agy family to either side of a nonconverging Claude/Codex split', () => {
  // One CLEAR and one BLOCKING seat make the step BLOCKING. Both seats gave a verdict.
  const split: Step = { step: 1, kind: 'review', head: 'a'.repeat(40), pending: false,
    requestedAt: '2026-11-28T12:00:00Z', outcome: 'BLOCKING', families: ['claude', 'codex'],
    severity: { critical: 0, major: 1, minor: 0, nit: 0 } };
  // Three rounds that did not converge: from round 3 that is a referee (t-2483).
  const steps = [split, { ...split, step: 2, head: 'b'.repeat(40), requestedAt: '2026-11-29T12:00:00Z' },
    { ...split, step: 3, head: 'c'.repeat(40), requestedAt: '2026-11-29T13:00:00Z' }];
  expect(nextStep(steps).kind).toBe('referee');
  for (const author of split.families) {
    expect(refereeFamilies(author, steps)[0]).toBe('gemini');
    expect(familyOf('agy')).toBe(refereeFamilies(author, steps)[0]);
  }
});
