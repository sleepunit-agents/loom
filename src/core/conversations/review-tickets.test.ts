/** The words of a finding's ticket and the key that files it once (review-tickets.ts, t-2505). */
import { expect, it } from 'vitest';
import { cutFindings, findingKey, findingOrigin, findingTicketsWords, findingTitle, givenFindings, refereeRulings, FINDING_TITLE_MAX } from './review-tickets.js';
import { FINDING_LINE_MAX } from './review-loop.js';

it('titles a ticket by the finding\'s words, without its marks, severity, citation or origin label', () => {
  expect(findingTitle('- **MINOR** `web/src/menu.tsx:299` — Pre-existing. The live region becomes empty.')).toBe('The live region becomes empty.');
  expect(findingTitle('NIT src/a.ts:3-9: Introduced by this change. A comment has a typo.')).toBe('A comment has a typo.');
  expect(findingTitle('MINOR the rounding is invisible.')).toBe('the rounding is invisible.');
  const long = findingTitle('MINOR src/a.ts:1 ' + 'word '.repeat(80));
  expect(long.length).toBeLessThanOrEqual(FINDING_TITLE_MAX);
  expect(long.endsWith('…')).toBe(true);
});

it('says whether the reviewer called a finding introduced or pre-existing', () => {
  expect(findingOrigin('MINOR a.ts:1 — Pre-existing. x')).toBe('pre-existing');
  expect(findingOrigin('MINOR a.ts:1 — Introduced. x')).toBe('introduced');
  expect(findingOrigin('MINOR a.ts:1 x')).toBe('unsaid');
});

it('keys a finding by its change and words, whatever its lines, marks or severity', () => {
  const key = findingKey('github:o/r#1', '- MINOR src/a.ts:4 — The log line says the rate twice.');
  expect(findingKey('github:o/r#1', '* **NIT** `src/a.ts:9-12` — The log line says the rate twice.')).toBe(key);
  expect(findingKey('github:o/r#2', '- MINOR src/a.ts:4 — The log line says the rate twice.')).not.toBe(key);
  expect(findingKey('github:o/r#1', '- MINOR src/b.ts:4 — The log line says the rate twice.')).not.toBe(key);
});

it('reads a referee\'s rulings by finding number, runs and lists among them', () => {
  const ruled = refereeRulings(['- F1: POLISH, invisible.', '- **F2** WRONG, fixed.', 'F3 to F5, F8: POLISH, the same nit.', '- F6: MUST-FIX, broken.'], 8);
  expect([...ruled.entries()].sort((a, b) => a[0] - b[0])).toEqual([[1, 'POLISH'], [2, 'WRONG'], [3, 'POLISH'], [4, 'POLISH'], [5, 'POLISH'], [6, 'MUST-FIX'], [8, 'POLISH']]);
});

it('rules only on the findings it was given: runs past the list are cut, backwards or outside ones name none', () => {
  const start = Date.now();
  const ruled = refereeRulings(['F1 to F999999999: POLISH.', 'F9 to F3: WRONG.', 'F0, F12: MUST-FIX.'], 4);
  expect([...ruled.keys()].sort()).toEqual([1, 2, 3, 4]);
  expect([...ruled.values()].every(r => r === 'POLISH')).toBe(true);
  expect(Date.now() - start).toBeLessThan(1000);
});

it('keys a long finding the same whole and as loom holds it, cut', () => {
  const whole = '- MINOR src/a.ts:4 — ' + 'the log line repeats itself '.repeat(30);
  const held = whole.slice(0, FINDING_LINE_MAX) + ' [cut by loom]';
  expect(findingKey('github:o/r#1', held)).toBe(findingKey('github:o/r#1', whole));
});

it('reads the numbered findings of a referee\'s file as it was given, without notes or loom\'s lines', () => {
  const file = ['| [loom: step 2\'s findings expired.]', '| F1 (step 1, codex): - MAJOR src/a.ts:3 the rate is wrong.', '|   The session\'s note on F1: fixed',
    '| F2 (step 3): - MINOR src/b.ts:1 a nit.', '[loom: the CRITICAL or MAJOR findings not in this file: F3.]'].join('\n');
  expect(givenFindings(file)).toEqual([{ n: 1, step: 1, family: 'codex', line: '- MAJOR src/a.ts:3 the rate is wrong.' }, { n: 2, step: 3, family: null, line: '- MINOR src/b.ts:1 a nit.' }]);
});

it('names the MINOR and NIT findings a referee\'s cut file left out, so they are filed by hand', () => {
  const file = '| F1 (step 1, codex): - MINOR a.ts:1 x.\n[loom: this file is cut at 655360 bytes. 3 findings are not in it, all MINOR or NIT: F7 to F9. Loom still holds them.]';
  expect(cutFindings(file)).toBe('F7 to F9');
  expect(cutFindings('[loom: this file is cut at 655360 bytes. 2 findings are not in it, 1 of them CRITICAL or MAJOR: F7, F8. Loom still holds them.]')).toBeUndefined();
  expect(findingTicketsWords({ filed: ['t-1'], known: [], failed: 0 }, { cut: 'F7 to F9' }))
    .toBe("Loom filed a ticket for the findings that do not block: t-1. The referee's findings file left out F7 to F9, all MINOR or NIT: loom did not file them; file tickets for them by hand.");
  expect(findingTicketsWords({ filed: [], known: [], failed: 0 }, { unasked: 1 })).toBe('One finding that does not block was not filed: the round that found it did not ask for tickets.');
});
