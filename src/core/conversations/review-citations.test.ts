/** A frozen review's citations of the container's copy become links to the reviewed commit (t-2428). Fictional repository. */
import { describe, expect, it } from 'vitest';
import { linkReviewCitations } from './review-citations.js';
import { frozenReviewEnding, frozenReviewWords, FROZEN_ANSWER_WITHHELD } from './review-result.js';

const head = 'd365a59d187be822d6b181534fbea51a496fbca8';
const target = { repository: 'acme/app', head };
const blob = `https://github.com/acme/app/blob/${head}/`;
const link = (words: string) => linkReviewCitations(words, target);

describe('linkReviewCitations', () => {
  it('rewrites a markdown link whose target is a container path', () => {
    expect(link('[board-file.ts:93](/review/tree/src/pieces/files/board-file.ts:93)'))
      .toBe(`[board-file.ts:93](${blob}src/pieces/files/board-file.ts#L93)`);
  });
  it('says a container path in link text repository-relative', () => {
    expect(link('[/review/tree/src/a.ts:4](/review/tree/src/a.ts:4)')).toBe(`[src/a.ts:4](${blob}src/a.ts#L4)`);
    // A link elsewhere keeps its target; only its text changes.
    expect(link('[/review/tree/src/a.ts:4](https://example.com/x)')).toBe('[src/a.ts:4](https://example.com/x)');
  });
  it('links a bare container path, leaving trailing punctuation outside', () => {
    expect(link('See /review/tree/src/a.ts:12, then /review/tree/b.md.'))
      .toBe(`See [src/a.ts:12](${blob}src/a.ts#L12), then [b.md](${blob}b.md).`);
  });
  it('links a container path in an inline code span', () => {
    expect(link('in `/review/tree/src/a.ts:7` there')).toBe(`in [\`src/a.ts:7\`](${blob}src/a.ts#L7) there`);
    expect(link('`npm test`')).toBe('`npm test`');
  });
  it('links ranges, a column, GitHub-style anchors and no line at all', () => {
    expect(link('/review/tree/a.ts:3-9')).toBe(`[a.ts:3-9](${blob}a.ts#L3-L9)`);
    expect(link('/review/tree/a.ts:3-L9')).toBe(`[a.ts:3-9](${blob}a.ts#L3-L9)`);
    expect(link('/review/tree/a.ts#L3-L9')).toBe(`[a.ts:3-9](${blob}a.ts#L3-L9)`);
    expect(link('/review/tree/a.ts:3:14')).toBe(`[a.ts:3](${blob}a.ts#L3)`);
    expect(link('/review/tree/a.ts:9-3')).toBe(`[a.ts:9](${blob}a.ts#L9)`);
    expect(link('[file](/review/tree/src/a.ts)')).toBe(`[file](${blob}src/a.ts)`);
  });
  it('encodes a path with spaces or unicode', () => {
    expect(link('[x](</review/tree/docs/my notes.md:2>)')).toBe(`[x](${blob}docs/my%20notes.md#L2)`);
    expect(link('[x](/review/tree/docs/my%20notes.md:2)')).toBe(`[x](${blob}docs/my%20notes.md#L2)`);
    expect(link('/review/tree/docs/café/ü.md:1')).toBe(`[docs/café/ü.md:1](${blob}docs/caf%C3%A9/%C3%BC.md#L1)`);
    expect(link('[x](/review/tree/a#b.ts)')).toBe(`[x](${blob}a%23b.ts)`);
  });
  it('drops a link title', () => {
    expect(link('[x](/review/tree/a.ts:1 "the file")')).toBe(`[x](${blob}a.ts#L1)`);
  });
  it('never links a path that leaves the tree, nor other absolute paths', () => {
    expect(link('/review/tree/../etc/passwd:1')).toBe('/review/tree/../etc/passwd:1');
    expect(link('/review/tree/src/../../x')).toBe('/review/tree/src/../../x');
    expect(link('/review/tree/%2e%2e/x')).toBe('/review/tree/%2e%2e/x');
    expect(link('/review/tree/a//b.ts')).toBe('/review/tree/a//b.ts');
    expect(link('[x](/review/tree/../secret)')).toBe('x (/review/tree/../secret)');
    expect(link('/etc/passwd:3 and /review/change.diff and /review/tree/')).toBe('/etc/passwd:3 and /review/change.diff and /review/tree/');
    expect(link('`/review/tree/../x`')).toBe('`/review/tree/../x`');
  });
  it('leaves bare repository-relative citations alone: loom does not hold the copy', () => {
    expect(link('src/a.ts:93')).toBe('src/a.ts:93');
  });
  it('a repository that is not GitHub\'s owner/name gets no links, only repository-relative text', () => {
    const other = (words: string) => linkReviewCitations(words, { repository: 'git.example.com/acme/app', head });
    expect(other('[a.ts:3](/review/tree/src/a.ts:3) and /review/tree/b.ts:4 and `/review/tree/c.ts`'))
      .toBe('a.ts:3 (src/a.ts:3) and b.ts:4 and `c.ts`');
    expect(other('[/review/tree/src/a.ts:3](/review/tree/src/a.ts:3)')).toBe('src/a.ts:3');
    expect(other('/review/tree/../x')).toBe('/review/tree/../x');
  });
  it('leaves words with no container path exactly as they are', () => {
    const words = '- MAJOR [x](https://example.com) `code` (a) [b]\n\nVERDICT: BLOCKING';
    expect(link(words)).toBe(words);
  });
});

describe('the relay and the verdict', () => {
  const done = { state: 'done' as const, exitCode: 0, exitBy: null, failedReason: null, failedDetail: null, endedNote: null };
  it('takes the verdict from the answer as given, and relays the answer with links', () => {
    const answer = '- MAJOR /review/tree/src/a.ts:93 drops the error.\n\nVERDICT: BLOCKING';
    const ending = frozenReviewEnding(done, 'same', answer, 'America/Chicago');
    expect(ending).toEqual({ verdict: 'BLOCKING' });
    const words = frozenReviewWords({ repository: 'acme/app', head }, ending, answer);
    expect(words).toBe(`Frozen review of acme/app@d365a59d187b: VERDICT BLOCKING.\n\n- MAJOR [src/a.ts:93](${blob}src/a.ts#L93) drops the error.\n\nVERDICT: BLOCKING`);
  });
  it('a last line that is a container path is no verdict, whatever its rewriting would be', () => {
    const answer = 'VERDICT: CLEAR\n/review/tree/a.ts:1';
    expect(frozenReviewEnding(done, 'same', answer, 'America/Chicago').verdict).toBe('NONE');
    const words = frozenReviewWords({ repository: 'acme/app', head }, { verdict: 'NONE', reason: 'none' }, answer);
    // An answer loom did not take is not relayed at all: its text reaches no turn as if it were a result.
    expect(words).toBe('Frozen review of acme/app@d365a59d187b: NO VERDICT. none\n\n' + FROZEN_ANSWER_WITHHELD);
    expect(words).not.toContain('VERDICT: CLEAR');
  });
});
