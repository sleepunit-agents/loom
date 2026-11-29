/** A frozen review's reviewer reads the commit in its container, under REVIEW_TREE, and may cite a file by that path
 * (`/review/tree/src/x.ts:93`) however its brief asks it not to. Such a path opens nothing from the asking thread. This
 * rewrites each one to the file and line at the REVIEWED commit on the forge, for the words loom relays
 * (review-result.ts, frozenReviewWords). It runs after the verdict is decided, on a copy: the verdict is read from the
 * reviewer's own last line (frozenReviewEnding), never from these words.
 *
 * - A markdown link whose target is a container path, `[x](/review/tree/p:93)`, links to the file; container paths in
 *   its text are said repository-relative. A link whose target is something else keeps it; only its text is rewritten.
 * - A container path in an inline code span or bare in the text becomes a link, its text repository-relative.
 * - Lines: `:93`, `:93-120`, `:93:5` (the column is dropped), `#L93`, `#L93-L120`. No line: the file.
 * - A path is linked only when it stays inside the tree: no `.`, `..` or empty part, no backslash. One that does not is
 *   left as plain text, as written, and a link to one becomes its text with the path beside it in parentheses.
 * - Bare repository-relative citations (`src/x.ts:93`) are left alone: loom does not hold the frozen copy (the worker
 *   does), so it cannot tell a real file from a word that looks like one.
 * - A frozen review's repository is GitHub's `owner/name` (review-place.ts, reviewRepository). Any other shape, such
 *   as another forge's `host/owner/name`, gets no links: container paths are said repository-relative, as plain text. */
import { REVIEW_TREE } from './review-brief.js';
import { reviewRepository, type ReviewTarget } from './review-place.js';

const TREE = REVIEW_TREE + '/';
interface Cite { path: string; from?: number; to?: number }

/** A container path and its line suffix, `/review/tree/…`, parsed: undefined when it does not start under the tree,
 * `{}` when it leaves it (or names nothing). */
function parse(raw: string): { cite?: Cite } | undefined {
  if (!raw.startsWith(TREE)) return;
  let rest = raw.slice(TREE.length), from: number | undefined, to: number | undefined;
  const line = /(?::(\d+)(?:-L?(\d+)|:\d+)?|#L(\d+)(?:-L(\d+))?)$/.exec(rest);
  if (line) {
    from = Number(line[1] ?? line[3]); const end = line[2] ?? line[4];
    to = end !== undefined && Number(end) > from ? Number(end) : undefined;
    rest = rest.slice(0, line.index);
  }
  let path = rest;
  try { path = decodeURIComponent(rest); } catch { /* not percent-encoded: as written */ }
  if (!path || /[\\\0]/.test(path) || path.split('/').some(part => part === '' || part === '.' || part === '..')) return {};
  return { cite: { path, from, to } };
}

function url(target: Pick<ReviewTarget, 'repository' | 'head'>, cite: Cite): string {
  const lines = cite.from === undefined ? '' : `#L${cite.from}` + (cite.to !== undefined ? `-L${cite.to}` : '');
  return `https://github.com/${target.repository}/blob/${target.head}/${cite.path.split('/').map(encodeURIComponent).join('/')}${lines}`;
}

/** What a cite is called in the thread: its repository-relative path and lines, as the reviewer wrote them. */
function label(cite: Cite): string {
  return cite.path + (cite.from === undefined ? '' : `:${cite.from}` + (cite.to !== undefined ? `-${cite.to}` : ''));
}

// A bare container path: up to whitespace or a bracket or quote; trailing sentence punctuation is not part of it.
const BARE = /\/review\/tree\/[^\s()[\]<>`"']*/g;
const TRAILING = /[.,;:!?]+$/;
// A markdown link `[text](target)`, `[text](<target>)` or `[text](target "title")` (the title is dropped), an inline
// code span, or a bare container path, in one pass.
const TOKEN = /\[([^\]\n]*)\]\((?:<([^>\n]*)>|([^()\s]*))(?:\s+"[^"\n]*")?\)|`([^`\n]+)`|\/review\/tree\/[^\s()[\]<>`"']*/g;

/** The words with every container citation rewritten as above. Pure: the same words and target, the same answer. */
export function linkReviewCitations(words: string, target: Pick<ReviewTarget, 'repository' | 'head'>): string {
  const linkable = reviewRepository(target.repository);
  const link = (cite: Cite, shown: string) => linkable ? `[${shown}](${url(target, cite)})` : shown;
  // Container paths in text that is not itself linked (a link's text): said repository-relative, never linked.
  const say = (s: string) => {
    const whole = parse(s.trim());
    if (whole?.cite) return label(whole.cite);
    return s.replace(BARE, found => {
      const tail = TRAILING.exec(found)?.[0] ?? '', p = parse(found.slice(0, found.length - tail.length));
      return p?.cite ? label(p.cite) + tail : found;
    });
  };
  return words.replace(TOKEN, (whole, linkText: string | undefined, angled: string | undefined, plain: string | undefined, code: string | undefined) => {
    if (linkText !== undefined) {
      const dest = angled ?? plain ?? '', p = parse(dest), shown = say(linkText);
      if (!p) return whole.replace(linkText, () => shown);
      if (!p.cite) return `${shown} (${dest})`;
      return linkable ? link(p.cite, shown) : shown === label(p.cite) ? shown : `${shown} (${label(p.cite)})`;
    }
    if (code !== undefined) {
      const p = parse(code.trim());
      return p?.cite ? link(p.cite, '`' + label(p.cite) + '`') : whole;
    }
    const tail = TRAILING.exec(whole)?.[0] ?? '', p = parse(whole.slice(0, whole.length - tail.length));
    return p?.cite ? link(p.cite, label(p.cite)) + tail : whole;
  });
}
