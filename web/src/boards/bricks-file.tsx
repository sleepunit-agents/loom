/** The `file` brick: one file the agent wants the member to look at, held on the board by reference only (a note's
 * file, a pull request's file at its head, or a repository's file at a commit) and drawn by the type the server says
 * it is (docs/specs/boards.md, "The file brick"). What it is comes from the server's `boardFile` read, asked once
 * when the brick is drawn and never live; an image's bytes and a download come from loom's own origin
 * (./file-address.ts), never from anywhere else.
 *
 * - An image is fitted to the brick and opens to its full size in place; pressing it again fits it again.
 * - Markdown is drawn by the chat's own renderer (../pair/reply.tsx), with a reply's restrictions: no raw HTML, no
 *   images, links only to https and tickets.
 * - Text and code are drawn as plain text in a `pre`, a line to a span, numbered, wrapping as a patch does.
 * - Anything else, and anything past its bound, is its name, type and size, and a download where loom serves one.
 *
 * A file that is not there and one the member may not read draw the same quiet line. Small, it is a thumbnail or
 * its first lines; compact, its name. */
import { useState } from 'react';
import { useDataOnce } from '../data/graphql';
import { Reply } from '../pair/reply';
import { ActionLink, Excerpt, Fact, Facts, Lead, Loading, Note, words, type BodyProps } from './brick-kit';
import { FILE_KEYS, fileAddress, type FileSourceParams } from './file-address';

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
/** The server's read of the file (src/pieces/files/board-file.ts), asked once. Not a live read. */
export const fileQuery = 'query BrickFile($agent:String,$note:String,$name:String,$change:String,$repository:String,$commit:String,$path:String){'
  + 'file:boardFile(agent:$agent,note:$note,name:$name,change:$change,repository:$repository,commit:$commit,path:$path){state name drawing type why text bytes download}}';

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
/** Where a repository's file is on GitHub: the file at its commit, or the pull request's files. Only for a GitHub
 * source, made from the brick's checked parameters; never for a note. */
export function githubHref(s: FileSourceParams): string | null {
  const segments = (path: string) => path.split('/').map(encodeURIComponent).join('/');
  if (s.repository && s.commit && s.path) return `https://github.com/${s.repository}/blob/${s.commit}/${segments(s.path)}`;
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
/** The brick's source, only the parameters it names. */
const sourceOf = (params: BodyProps['params']): FileSourceParams =>
  Object.fromEntries(FILE_KEYS.flatMap((key) => (params[key] === undefined ? [] : [[key, words(params[key])]])));
/** Where the file lives, in one small line. */
export function whereWords(s: FileSourceParams): string {
  if (s.agent) return `${s.agent} · note ${s.note}`;
  if (s.change) return `${s.change.replace(/^github:/, '')} · ${s.path}`;
  return `${s.repository}@${(s.commit ?? '').slice(0, 7)} · ${s.path}`;
}

/** The kit's link worn as a control. The address answers the file attached, so following it downloads and stays here. */
function Download({ source, file, main }: { source: FileSourceParams; file: BoardFile; /** The one thing to do with it. */ main?: boolean }) {
  return file.download ? <ActionLink kind={main ? 'primary' : 'quiet'} href={fileAddress(source, 'download')}>Download</ActionLink> : null;
}

/** The image, fitted; pressed, at its full size in place (never wider than the brick); pressed again, fitted. */
function Picture({ source, file, small }: { source: FileSourceParams; file: BoardFile; small: boolean }) {
  const [full, setFull] = useState(false), [failed, setFailed] = useState(false);
  if (failed) return <Note>This image could not be read. Close the board and open it again to try again.</Note>;
  const image = <img className="board-file-image" src={fileAddress(source, 'image')} alt={file.name} onError={() => setFailed(true)} draggable={false} />;
  if (small) return <div className="board-file-picture" data-size="thumb">{image}</div>;
  return (
    <button type="button" className="board-file-picture" data-size={full ? 'full' : 'fit'} aria-pressed={full}
      aria-label={full ? `Fit ${file.name} to the brick` : `Open ${file.name} at full size`} onClick={() => setFull(!full)}>
      {image}
    </button>
  );
}

/** Text and code: one span a line, numbered by the sheet (so a copy holds no numbers), never markup. */
function Lines({ name, text, first }: { name: string; text: string; first?: number }) {
  const all = text.replace(/\n$/, '').split('\n'), lines = first ? all.slice(0, first) : all;
  return (
    <pre className="board-file-text" role="region" aria-label={'Text of ' + name} tabIndex={0}>
      <code>{lines.map((line, i) => <span key={i} className="board-file-line">{line + '\n'}</span>)}</code>
    </pre>
  );
}

export function FileBrick({ params, form }: BodyProps) {
  const source = sourceOf(params), named = Object.keys(source).length > 0;
  const read = useDataOnce<{ file: BoardFile | null }>(fileQuery, source, { pause: !named });
  if (!named) return <Note>{missingWords}</Note>;
  if (read.status === 'loading') return <Loading />;
  if (read.status !== 'live') return <Note>{unavailableWords}</Note>;
  const file = read.data?.file;
  if (!file) return <Note>{missingWords}</Note>;
  if (form === 'compact') return <p className="board-brief">{file.name}</p>;
  if (file.state === 'unavailable') return <><Lead>{file.name}</Lead><Note>{unavailableWords}</Note></>;
  const big = form === 'primary', small = !big, github = githubHref(source);
  const meta = <div className="board-meta"><span>{file.type}</span><span>{sizeWords(file.bytes)}</span></div>;
  if (file.drawing === 'image') return (
    <>
      {big && <Lead>{file.name}</Lead>}
      <Picture source={source} file={file} small={small} />
      {big ? <div className="board-foot">{meta}<Download source={source} file={file} /></div> : <p className="board-note board-file-caption">{file.name}</p>}
    </>
  );
  if ((file.drawing === 'markdown' || file.drawing === 'text') && file.text !== null) {
    const body = file.drawing === 'markdown'
      ? <div className="board-file-markdown" data-form={form}><Reply words={small ? file.text.split('\n').filter((l) => l.trim()).slice(0, 8).join('\n') : file.text} /></div>
      : <Lines name={file.name} text={file.text} first={small ? 12 : undefined} />;
    return (
      <>
        <Lead>{file.name}</Lead>
        {small ? <Excerpt lines={file.drawing === 'markdown' ? 6 : 8}>{body}</Excerpt> : body}
        {big && <div className="board-foot">{meta}<Download source={source} file={file} /></div>}
      </>
    );
  }
  return (
    <>
      <Lead>{file.name}</Lead>
      <Facts>
        <Fact label="Type">{file.type ?? 'Unknown'}</Fact>
        <Fact label="Size">{sizeWords(file.bytes)}</Fact>
        {big && <Fact label="Where"><span className="font-mono board-file-where">{whereWords(source)}</span></Fact>}
      </Facts>
      <Note>{file.download ? whyWords[file.why ?? 'type'] : notServedWords}</Note>
      <Download source={source} file={file} main />
      {!file.download && github && <Note><a href={github} target="_blank" rel="noopener noreferrer">Open on GitHub</a></Note>}
    </>
  );
}
