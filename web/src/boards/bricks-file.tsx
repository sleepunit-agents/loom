/** The `file` brick: one file the agent wants the member to look at, held on the board by reference only (a note's
 * file, or a pull request's file at its head) and drawn by the type the server says it is (docs/specs/boards.md, "The
 * file brick"). What it is comes from the server's `boardFile` read, asked once when the brick is drawn and never
 * live; an image's bytes and a download come from loom's own origin (./file-address.ts), never from anywhere else.
 *
 * - An image is fitted to the brick and opens to its full size in place; pressing it again fits it again. It is
 *   asked for only once it is on screen, and switching sizes asks nothing again.
 * - Markdown is drawn by the chat's own renderer (../pair/reply.tsx), with a reply's restrictions: no raw HTML, no
 *   images, links only to http(s) and tickets. Past `MARKDOWN_DRAWN_MAX` it is drawn as text instead.
 * - Text and code are drawn as plain text in a `pre`, a line to a span, numbered, wrapping as a patch does, at most
 *   `LINES_DRAWN` lines.
 * - Anything else, and anything past its bound, is its name, type and size, and a download where loom serves one.
 *
 * A file that is not there and one the member may not read draw the same quiet line. Small, it is a thumbnail or the
 * first lines of the server's excerpt; compact, its name from the brick's own parameters, asking loom nothing. */
import { useEffect, useRef, useState } from 'react';
import { useDataOnce } from '../data/graphql';
import { Reply } from '../pair/reply';
import { ActionLink, Excerpt, Fact, Facts, Lead, Loading, Note, words, type BodyProps } from './brick-kit';
import { FILE_KEYS, fileAddress, type FileSourceParams } from './file-address';
import { markHidden } from '../../../src/core/boards/hidden-characters';

type BoardFile = {
  state: 'file' | 'unavailable';
  name: string;
  drawing: 'image' | 'markdown' | 'text' | 'download' | null;
  type: string | null;
  why: 'large' | 'svg' | 'mismatch' | 'binary' | 'type' | null;
  text: string | null;
  bytes: number | null;
  download: boolean;
};
/** The server's read of the file (src/pieces/files/board-file.ts), asked once. Not a live read. A small form asks
 * for the excerpt only, whose bound the server decides. */
export const fileQuery = 'query BrickFile($agent:String,$note:String,$name:String,$change:String,$path:String,$excerpt:Boolean){'
  + 'file:boardFile(agent:$agent,note:$note,name:$name,change:$change,path:$path,excerpt:$excerpt){state name drawing type why text bytes download}}';

/** The most lines of text drawn: 5,000. Past that the rest is a download. */
export const LINES_DRAWN = 5000;
/** The most markdown drawn as markdown: 200 KiB of UTF-8. Past that its words are drawn as text. */
export const MARKDOWN_DRAWN_MAX = 200 * 1024;
/** The most of a type drawn: 80 characters, the rest an ellipsis. A note's stored type is the agent's own words. */
export const TYPE_DRAWN_MAX = 80;

/** The one line for a file that is not there and for one the member may not read: the same words for both. */
export const missingWords = 'There is no file here to show.';
export const unavailableWords = 'This file could not be read just now. Close the board and open it again to try again.';
/** Why a file is a download only, in the page's words. */
export const whyWords: Record<NonNullable<BoardFile['why']>, string> = {
  large: 'Too large to show here: images up to 5 MB and text up to 500 KB are shown.',
  svg: 'An SVG is never drawn on a board, because it can carry script. Download it to look at it.',
  mismatch: 'Its bytes are not the type it is said to be, so it is not drawn.',
  binary: 'It is not text, so it is not drawn.',
  type: 'Loom does not draw this type of file.',
};
export const notServedWords = 'Too large for loom to bring from GitHub (over 8 MB).';
export const linesCutWords = (shown: number, all: number) => `Showing the first ${shown.toLocaleString('en-US')} of ${all.toLocaleString('en-US')} lines. Download it to see the rest.`;
export const markdownAsTextWords = 'Too long to draw as markdown here (over 200 KB), so its words are shown as text. Download it to read it whole.';
/** Where a pull request's files are on GitHub. Only for a GitHub source, made from the brick's checked parameters;
 * never for a note. */
export function githubHref(s: FileSourceParams): string | null {
  const pull = s.change?.match(/^github:([a-z0-9._-]+\/[a-z0-9._-]+)#([1-9]\d*)$/);
  return pull ? `https://github.com/${pull[1]}/pull/${pull[2]}/files` : null;
}

/** A size as the page says it: bytes, KB or MB, one decimal under ten. */
export function sizeWords(bytes: number | null): string {
  if (bytes === null) return 'over 8 MB';
  if (bytes < 1024) return `${bytes} B`;
  const [n, unit] = bytes < 1024 * 1024 ? [bytes / 1024, 'KB'] : [bytes / 1024 / 1024, 'MB'];
  return `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)} ${unit}`;
}
/** A name as drawn: every character that would reorder or hide it shown as a visible mark, `[U+202E]`, so a name can
 * never look like another. The list is the server's too (src/core/boards/hidden-characters.ts): a download is saved
 * under the same marked name. */
export const visibleName = markHidden;
/** A type as drawn: its hidden characters marked first, then at most `TYPE_DRAWN_MAX` characters of that, marks
 * included, the rest an ellipsis. */
export function typeWords(type: string | null): string {
  if (type === null) return 'Unknown';
  const marked = Array.from(markHidden(type));
  return marked.length > TYPE_DRAWN_MAX ? marked.slice(0, TYPE_DRAWN_MAX - 1).join('') + '…' : marked.join('');
}
/** The file's own name from the brick's parameters: a note's file's name, or the last segment of the path. */
export const nameOf = (s: FileSourceParams) => s.name ?? s.path?.slice(s.path.lastIndexOf('/') + 1) ?? '';
/** The brick's source, only the parameters it names. */
const sourceOf = (params: BodyProps['params']): FileSourceParams =>
  Object.fromEntries(FILE_KEYS.flatMap((key) => (params[key] === undefined ? [] : [[key, words(params[key])]])));
/** Where the file lives, in one small line. */
export function whereWords(s: FileSourceParams): string {
  if (s.agent) return `${s.agent} · note ${s.note}`;
  return `${(s.change ?? '').replace(/^github:/, '')} · ${visibleName(s.path ?? '')}`;
}

/** The kit's link worn as a control. The address answers the file attached; the link saves it (`download`), so a
 * failed answer never takes the board away. */
function Download({ source, file, main }: { source: FileSourceParams; file: BoardFile; /** The one thing to do with it. */ main?: boolean }) {
  return file.download ? <ActionLink kind={main ? 'primary' : 'quiet'} href={fileAddress(source, 'download')} download="">Download</ActionLink> : null;
}

/** Whether the element has been on screen: true at once where the browser cannot say (no IntersectionObserver). */
function useSeen<T extends Element>() {
  const ref = useRef<T>(null), [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (seen) return;
    const element = ref.current;
    if (!element) { setSeen(true); return; }
    const watch = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { setSeen(true); watch.disconnect(); } });
    watch.observe(element);
    return () => watch.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}

/** The image, fitted; pressed, at its full size in place (never wider than the brick); pressed again, fitted. Asked
 * for once it is on screen (and lazily, decoded off the page's turn); the one `img` stays as sizes switch, so
 * switching asks nothing again. */
function Picture({ source, file, small }: { source: FileSourceParams; file: BoardFile; small: boolean }) {
  const [full, setFull] = useState(false), [failed, setFailed] = useState(false), [ref, seen] = useSeen<HTMLElement>();
  if (failed) return <Note>This image could not be read. Close the board and open it again to try again.</Note>;
  const name = visibleName(file.name);
  const image = <img className="board-file-image" src={seen ? fileAddress(source, 'image') : undefined} alt={name} loading="lazy" decoding="async"
    onError={() => setFailed(true)} draggable={false} />;
  if (small) return <div ref={ref as React.RefObject<HTMLDivElement>} className="board-file-picture" data-size="thumb">{image}</div>;
  return (
    <button ref={ref as React.RefObject<HTMLButtonElement>} type="button" className="board-file-picture" data-size={full ? 'full' : 'fit'} aria-pressed={full}
      aria-label={full ? `Fit ${name} to the brick` : `Open ${name} at full size`} onClick={() => setFull(!full)}>
      {image}
    </button>
  );
}

/** The first `most` lines of a text and how many it has, by one scan for line ends: never a split of the whole. */
export function firstLines(text: string, most: number): { lines: string[]; all: number } {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text, lines: string[] = [];
  let at = 0, all = 0;
  for (;;) {
    const end = body.indexOf('\n', at);
    if (lines.length < most) lines.push(body.slice(at, end < 0 ? body.length : end));
    all++;
    if (end < 0) return { lines, all };
    at = end + 1;
  }
}

/** Text and code: one span a line, numbered by the sheet (so a copy holds no numbers), never markup; at most
 * `LINES_DRAWN` lines, and past that it says so. */
function Lines({ name, text, first }: { name: string; text: string; first?: number }) {
  const { lines, all } = firstLines(text, first ?? LINES_DRAWN);
  return (
    <>
      <pre className="board-file-text" role="region" aria-label={'Text of ' + name} tabIndex={0}>
        <code>{lines.map((line, i) => <span key={i} className="board-file-line">{line + '\n'}</span>)}</code>
      </pre>
      {first === undefined && all > lines.length && <Note>{linesCutWords(lines.length, all)}</Note>}
    </>
  );
}
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export function FileBrick({ params, form }: BodyProps) {
  const source = sourceOf(params), named = Object.keys(source).length > 0, compact = form === 'compact';
  // Folded, the brick's name is in its own parameters: loom is asked nothing.
  const read = useDataOnce<{ file: BoardFile | null }>(fileQuery, { ...source, excerpt: form === 'side' }, { pause: !named || compact });
  if (!named) return <Note>{missingWords}</Note>;
  if (compact) return <p className="board-brief">{visibleName(nameOf(source))}</p>;
  if (read.status === 'loading') return <Loading />;
  if (read.status !== 'live') return <Note>{unavailableWords}</Note>;
  const file = read.data?.file;
  if (!file) return <Note>{missingWords}</Note>;
  const name = visibleName(file.name);
  if (file.state === 'unavailable') return <><Lead>{name}</Lead><Note>{unavailableWords}</Note></>;
  const big = form === 'primary', small = !big, github = githubHref(source);
  const meta = <div className="board-meta"><span>{typeWords(file.type)}</span><span>{sizeWords(file.bytes)}</span></div>;
  if (file.drawing === 'image') return (
    <>
      {big && <Lead>{name}</Lead>}
      <Picture source={source} file={file} small={small} />
      {big ? <div className="board-foot">{meta}<Download source={source} file={file} /></div> : <p className="board-note board-file-caption">{name}</p>}
    </>
  );
  if ((file.drawing === 'markdown' || file.drawing === 'text') && file.text !== null) {
    // Markdown past its bound is drawn as text: the renderer and its highlighting are work in the page's own turn.
    const asMarkdown = file.drawing === 'markdown' && (small || utf8Bytes(file.text) <= MARKDOWN_DRAWN_MAX);
    const body = asMarkdown
      ? <div className="board-file-markdown" data-form={form}><Reply words={small ? firstLines(file.text, 40).lines.filter((l) => l.trim()).slice(0, 8).join('\n') : file.text} /></div>
      : <Lines name={name} text={file.text} first={small ? 12 : undefined} />;
    return (
      <>
        <Lead>{name}</Lead>
        {small ? <Excerpt lines={file.drawing === 'markdown' ? 6 : 8}>{body}</Excerpt> : body}
        {big && !asMarkdown && file.drawing === 'markdown' && <Note>{markdownAsTextWords}</Note>}
        {big && <div className="board-foot">{meta}<Download source={source} file={file} /></div>}
      </>
    );
  }
  return (
    <>
      <Lead>{name}</Lead>
      <Facts>
        <Fact label="Type">{typeWords(file.type)}</Fact>
        <Fact label="Size">{sizeWords(file.bytes)}</Fact>
        {big && <Fact label="Where"><span className="font-mono board-file-where">{whereWords(source)}</span></Fact>}
      </Facts>
      <Note>{file.download ? whyWords[file.why !== null && Object.hasOwn(whyWords, file.why) ? file.why : 'type'] : notServedWords}</Note>
      <Download source={source} file={file} main />
      {!file.download && github && <Note><a href={github} target="_blank" rel="noopener noreferrer">Open on GitHub</a></Note>}
    </>
  );
}
