/** The `file` brick's reads (docs/specs/boards.md, "The file brick"): what a file is and how it is drawn
 * (`boardFile`, asked once, never live), and its bytes (`GET /api/boards/file`), for a note's attachment or a pull
 * request's file. Nothing of a file is stored by boards; a pull request's file is kept a short while in memory.
 *
 * Whoever may read a file is decided before anything of it is read, by the rule of where it lives: a note's by the
 * rule its note is read by (`memoryNote`); a pull request's, at the head loom stored for it, by the rule its change is
 * seen by. Loom has no rule for a repository as such, so nothing here reads one except through a pull request the
 * viewer may see. Only a member is answered: an agent reads its notes' files through its own tools, under their room rules.
 * A file that is not there and a file the viewer may not read are answered the same: null to the read, and the same
 * 404 with the same body to the address. */
import { and, eq, getTableColumns } from 'drizzle-orm';
import type { Context as HonoContext } from 'hono';
import { GraphQLBoolean, GraphQLError, GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLString, type GraphQLFieldConfigMap } from 'graphql/index.js';
import type { DataDatabase } from '../../core/data/database.js';
import { changes } from '../../core/data/schema.js';
import { markUnscoped } from '../../core/data/table-tracker.js';
import { outsideRead } from '../../core/data/outside-read.js';
import type { Viewer } from '../../policy.js';
import { sqlVisibility } from '../../policy-sql.js';
import { FILE_CHUNK_BYTES, MAX_FILE_BYTES, type NoteFileOpen } from '../../notes.js';
import { GITHUB_AT_ONCE, GITHUB_WAITING_MAX, LISTING_KEEP_BYTES, LISTING_KEEP_PAGES, PATCH_ANSWER_MS, UNAVAILABLE_KEEP_MS, limitedRead, limiter, tooMany, type GitHubLimit } from '../changes/file-patch.js';
import { REPOSITORY_FILE_MAX, type RepositoryFile, type RepositoryFileReader } from '../changes/github-file.js';
import { COMMIT } from '../../apps/merge-target.js';
import { markHidden } from '../../core/hidden-characters.js';
import { decide, excerpt, TEXT_DRAWN_MAX, type FileDrawing } from './drawing.js';
import { fileName, fileSource, type FileSource } from './source.js';

/** How long a pull request's file is kept: five minutes. It is read at one commit, which does not change. */
export const FILE_KEEP_MS = 5 * 60_000;
/** How many files are kept at most, whatever they hold (a missing file and a failed read count no bytes of a file,
 * only their key): 512, as the patch reader keeps pages (`LISTING_KEEP_PAGES`), the oldest dropped first. */
export const FILE_KEEP_ENTRIES = LISTING_KEEP_PAGES;
/** The largest size a read says: a declared size past it is said as not known. */
const SIZE_SAID_MAX = 2 ** 31 - 1;
/** The most bytes a download carries: a note's file is at most what the note store takes (10 MiB); a pull request's
 * at most what one read of GitHub takes (8 MiB, `REPOSITORY_FILE_MAX`), past which loom does not bring it. */
export const NOTE_DOWNLOAD_MAX = MAX_FILE_BYTES;
export const REPOSITORY_DOWNLOAD_MAX = REPOSITORY_FILE_MAX;

/** What the brick is told of a file. */
export type BoardFile =
  | (FileDrawing & { state: 'file'; name: string; /** Its size; null when GitHub would not say and it is past the bound. */ bytes: number | null; download: boolean })
  /** It could not be read just now: GitHub failed or was too slow, or a note store could not be read. */
  | { state: 'unavailable'; name: string; drawing: null; type: null; why: null; text: null; bytes: null; download: false };

/** A note's file, read under its note's rule (shared-notes.ts, `file`): null for missing and refused alike. It is
 * checked and open, with only its first `headMax` bytes held (notes.ts, `Notes.fileOpen`). */
export type NoteFileRead = (viewer: Viewer, agent: string, note: string, name: string, headMax: number) => NoteFileOpen | null;

/** A file's bytes as they are served: streamed, never copied whole. A note's file is read from disk a chunk at a time;
 * a pull request's is the kept bytes themselves, given out a chunk at a time and never written to. `release` frees
 * what is held (a note's open file) when it is not streamed; it does nothing after `stream`. */
export type FileBody = { size: number; stream(): ReadableStream<Uint8Array>; release(): void };
type Got = { file: BoardFile; body: FileBody | null } | null;

/** The kept bytes of a pull request's file as a stream of views onto them, `FILE_CHUNK_BYTES` at a time: no copy. */
function keptBody(bytes: Buffer): FileBody {
  return { size: bytes.byteLength, release() {}, stream() {
    let at = 0;
    return new ReadableStream<Uint8Array>({ pull(controller) {
      if (at >= bytes.byteLength) { controller.close(); return; }
      const end = Math.min(at + FILE_CHUNK_BYTES, bytes.byteLength);
      controller.enqueue(bytes.subarray(at, end)); at = end;
    } }, { highWaterMark: 0 });
  } };
}
/** `member`: whose ask read it, the one its place in `FILE_KEEP_PER_MEMBER` counts against. */
type Kept = { until: number; got: RepositoryFile | 'unavailable'; bytes: number; member: string };

/** GitHub reads of pull requests' files one member has running or waiting at once: 2, on top of the shared limit
 * (`GITHUB_AT_ONCE` running and `GITHUB_WAITING_MAX` waiting for everyone, the pull brick's patches included). A read
 * counts from its ask until it has stopped, past its caller's answer if it is slow to stop (file-patch.ts,
 * `limitedRead`). Whatever asks it counts: `boardFile`, `as=image`, `as=download` and HEAD alike. Past it, the file is
 * `unavailable` at once, nothing is sent and nothing kept. An ask that joins a read already under way for the same
 * file sends nothing and counts nothing. */
export const GITHUB_READS_PER_MEMBER = 2;
/** Files one member's asks hold in the shared keep at most: 64 of `FILE_KEEP_ENTRIES`, a miss counted as one. A
 * member's 65th drops their own oldest, never another member's. */
export const FILE_KEEP_PER_MEMBER = 64;
/** Bytes one member's asks hold in the shared keep at most: a quarter of `LISTING_KEEP_BYTES` (8 MiB). A member past it
 * drops their own oldest; a file larger than it is not kept. When the keep as a whole is past its bytes or entries, the
 * member holding the most bytes gives up their oldest first, so a member within their share loses nothing to one who
 * asks for large files (round 4 of the review). */
export const FILE_KEEP_BYTES_PER_MEMBER = LISTING_KEEP_BYTES / 4;

export function boardFiles(options: { db: DataDatabase; note?: NoteFileRead; repository?: RepositoryFileReader; now?: () => number;
  /** The GitHub limit shared with the pull brick's patches (file-patch.ts, `changeFilePatches`), so both together
   * send GitHub at most `GITHUB_AT_ONCE` reads at once. A limit of its own when left out (tests). */
  limit?: GitHubLimit }) {
  const now = options.now ?? Date.now;
  const kept = new Map<string, Kept>(), asking = new Map<string, Promise<RepositoryFile | 'unavailable'>>();
  const limit = options.limit ?? limiter(GITHUB_AT_ONCE, GITHUB_WAITING_MAX);
  let keptBytes = 0;
  /** How many kept files each member's asks hold, and how many GitHub reads each has running or waiting. */
  const keptBy = new Map<string, number>(), bytesBy = new Map<string, number>(), readsBy = new Map<string, number>();
  const count = (counts: Map<string, number>, member: string, by: number) => {
    const left = (counts.get(member) ?? 0) + by;
    if (left > 0) counts.set(member, left); else counts.delete(member);
  };
  const drop = (key: string) => { const was = kept.get(key); if (was) { keptBytes -= was.bytes; kept.delete(key); count(keptBy, was.member, -1); count(bytesBy, was.member, -was.bytes); } };
  /** Drops `member`'s oldest kept file. */
  const dropOldestOf = (member: string) => { for (const [old, entry] of kept) if (entry.member === member) { drop(old); return; } };
  /** The member whose asks hold the most bytes (on equal bytes, the most entries). */
  const largest = () => {
    let who: string | undefined, most = -1, files = -1;
    for (const [member, bytes] of bytesBy) { const n = keptBy.get(member) ?? 0; if (bytes > most || (bytes === most && n > files)) { who = member; most = bytes; files = n; } }
    return who;
  };
  const keep = (key: string, value: Kept) => {
    drop(key);
    // Expired entries go first, whatever was asked: nothing past its time is held for a key never asked again.
    const at = now();
    for (const [old, entry] of kept) if (at >= entry.until) drop(old);
    // A file larger than one member's share of the keep is not kept.
    if (value.bytes > FILE_KEEP_BYTES_PER_MEMBER) return;
    // A member at their share, in entries or bytes, gives up their own oldest: one member's asks never push out another's.
    while ((keptBy.get(value.member) ?? 0) >= FILE_KEEP_PER_MEMBER || (bytesBy.get(value.member) ?? 0) + value.bytes > FILE_KEEP_BYTES_PER_MEMBER) {
      const before = kept.size; dropOldestOf(value.member); if (kept.size === before) break;
    }
    kept.set(key, value); keptBytes += value.bytes; count(keptBy, value.member, 1); count(bytesBy, value.member, value.bytes);
    // The keep as a whole past its bounds: the largest holder gives up their oldest first.
    while ((keptBytes > LISTING_KEEP_BYTES || kept.size > FILE_KEEP_ENTRIES) && kept.size > 1) {
      const who = largest(), before = kept.size;
      if (who !== undefined) dropOldestOf(who);
      if (kept.size === before) drop(kept.keys().next().value!);
    }
  };
  const unavailable = (name: string): Got => ({ file: { state: 'unavailable', name, drawing: null, type: null, why: null, text: null, bytes: null, download: false }, body: null });
  /** `head` is the file's first bytes (all of them up to `TEXT_DRAWN_MAX`), enough for every decision (drawing.ts). */
  const drawn = (name: string, stored: string | null, head: Uint8Array, body: FileBody, max: number): Got => ({
    file: { state: 'file', name, ...decide(name, stored, head, body.size), bytes: body.size, download: body.size <= max }, body,
  });

  /** The repository and head commit of a pull request the viewer may see, or null. Its head is the only commit read. */
  function where(viewer: Viewer, source: Extract<FileSource, { change: string }>): { repository: string; commit: string } | null {
    const scope = sqlVisibility(viewer, ['changes']).changes(getTableColumns(changes));
    const row = options.db.select({ repository: changes.repository, commit: changes.headCommit }).from(changes).where(and(eq(changes.id, source.change), scope)).get();
    return row && COMMIT.test(row.commit) ? row : null;
  }

  /** One file at one commit: kept, being read for another ask, or read now for `member`; shared by every viewer. */
  function fetchFile(member: string, repository: string, commit: string, path: string): Promise<RepositoryFile | 'unavailable'> {
    const key = JSON.stringify([repository, commit, path]), hit = kept.get(key);
    if (hit && now() < hit.until) return Promise.resolve(hit.got);
    if (hit) drop(key);
    const pending = asking.get(key);
    if (pending) return pending;
    // The member's own bound, ahead of the shared one: past it nothing is sent, waits or is kept.
    if ((readsBy.get(member) ?? 0) >= GITHUB_READS_PER_MEMBER) return Promise.resolve('unavailable');
    count(readsBy, member, 1);
    // The member's read counts until the shared limit gives its place up: when the read itself has stopped, or at
    // once when the shared limit refuses it.
    const theirs: GitHubLimit = work => { const held = limit(work), done = () => count(readsBy, member, -1); held.then(done, done); return held; };
    const read = options.repository!;
    // Past its time the read is cancelled whole, the credential's included; its place is held until it has stopped (`limitedRead`).
    const asked = limitedRead(theirs, signal => read(`github:${repository}`, commit, path, signal)).then((got): RepositoryFile => {
      // A key counts what it holds as JavaScript does (two bytes a character), so a miss counts too.
      keep(key, { until: now() + FILE_KEEP_MS, got, bytes: 2 * key.length + (got.state === 'file' ? got.bytes.byteLength : 0), member });
      return got;
    }, (error: unknown): 'unavailable' => {
      if (error !== tooMany) keep(key, { until: now() + UNAVAILABLE_KEEP_MS, got: 'unavailable', bytes: 2 * key.length, member });
      return 'unavailable';
    }).finally(() => asking.delete(key));
    asking.set(key, asked);
    return asked;
  }

  /** The file as the viewer may have it, with its bytes, or null for one that is not there or may not be read. */
  async function get(viewer: Viewer | undefined, input: unknown): Promise<Got> {
    const parsed = fileSource.safeParse(input);
    // Only a member, on the page. An agent reads its notes' files through its own tools, whose room rules (no guest,
    // the tool not denied: shared-root.ts, `noteFileRoom`) this read does not repeat, so it gives an agent nothing.
    if (!viewer || viewer.kind !== 'member' || !parsed.success) return null;
    const source = parsed.data, name = fileName(source);
    if ('agent' in source) {
      if (!options.note) return null;
      let open: NoteFileOpen | null;
      try { open = options.note(viewer, source.agent, source.note, source.name, TEXT_DRAWN_MAX); } catch { return unavailable(name); }
      if (!open) return null;
      const file = open, body: FileBody = { size: file.size, stream: () => file.stream(), release: () => file.close() };
      try { return drawn(name, file.type, file.head, body, NOTE_DOWNLOAD_MAX); } catch { file.close(); return unavailable(name); } finally { file.head.fill(0); }
    }
    const at = where(viewer, source);
    if (!at) return null;
    if (!options.repository) return unavailable(name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'unavailable'>(done => { timer = setTimeout(() => done('unavailable'), PATCH_ANSWER_MS); timer.unref?.(); });
    let got: RepositoryFile | 'unavailable';
    try { got = await Promise.race([fetchFile(viewer.id, at.repository, at.commit, source.path), late]); } finally { clearTimeout(timer); }
    if (got === 'unavailable') return unavailable(name);
    if (got.state === 'missing') return null;
    if (got.state === 'large') return { file: { state: 'file', name, drawing: 'download', type: 'application/octet-stream', why: 'large', text: null,
      bytes: got.size !== null && got.size <= SIZE_SAID_MAX ? got.size : null, download: false }, body: null };
    // Kept bytes are shared and only ever read: no copy is made of them.
    return drawn(name, null, got.bytes.subarray(0, TEXT_DRAWN_MAX), keptBody(got.bytes), REPOSITORY_DOWNLOAD_MAX);
  }

  return {
    /** What the brick is told: never the bytes of an image or a download. With `cut`, a markdown or text file's
     * words are only their excerpt (drawing.ts, `excerpt`): the side form asks for no more than it draws. */
    async describe(viewer: Viewer | undefined, input: unknown, cut = false): Promise<BoardFile | null> {
      const got = await get(viewer, input);
      got?.body?.release();
      const file = got?.file ?? null;
      return file && cut && file.text !== null ? { ...file, text: excerpt(file.text) } : file;
    },
    get,
    /** How much is kept, in files and bytes, and one member's share of it and of GitHub reads: for the tests. */
    kept: () => ({ files: kept.size, bytes: keptBytes }),
    of: (member: string) => ({ files: keptBy.get(member) ?? 0, reads: readsBy.get(member) ?? 0 }),
    bytesOf: (member: string) => bytesBy.get(member) ?? 0,
  };
}
export type BoardFiles = ReturnType<typeof boardFiles>;

/** `boardFile` fields one GraphQL document asks at most: 8, aliases included. The 9th and every one after it is
 * null with an error saying why (`TOO_MANY_WORDS`), and reads nothing: a note's file is not opened nor hashed, GitHub
 * is not asked. A board draws a file brick's file with one document each. */
export const BOARD_FILES_PER_DOCUMENT = 8;
export const TOO_MANY_WORDS = `Too many files asked in one request (at most ${BOARD_FILES_PER_DOCUMENT})`;
/** How many `boardFile` fields each request's document has asked, by its context: one context a request
 * (core/data/http.ts), forgotten with it. */
const askedBy = new WeakMap<object, number>();

const argNames = ['agent', 'note', 'name', 'change', 'path'] as const;
/** Only the arguments given: a source names three or two of them. */
const given = (args: Record<string, unknown>) => Object.fromEntries(argNames.flatMap(key => args[key] === undefined || args[key] === null ? [] : [[key, args[key]]]));

export function boardFileFields(service: BoardFiles): GraphQLFieldConfigMap<unknown, { viewer: Viewer }> {
  const text = new GraphQLNonNull(GraphQLString);
  const type = new GraphQLObjectType({ name: 'BoardFile', fields: {
    state: { type: text, description: '`file`, or `unavailable` (it could not be read just now).' },
    name: { type: text, description: 'The file\'s name: a note\'s file\'s, or the last segment of a pull request\'s path.' },
    drawing: { type: GraphQLString, description: '`image`, `markdown`, `text` or `download` (nothing is drawn); null when unavailable.' },
    type: { type: GraphQLString, description: 'An image\'s type as its bytes are; `text/markdown` or `text/plain`; for a download, the type it was said to be.' },
    why: { type: GraphQLString, description: 'Why a file is a download only: `large`, `svg`, `mismatch` (an image whose bytes are not the type it is said to be), `binary` or `type`.' },
    text: { type: GraphQLString, description: 'The words of a markdown or text file drawn (at most 500 KiB; asked with `excerpt`, its first 40 lines within 8 KiB); null for anything else.' },
    bytes: { type: GraphQLInt, description: 'Its size; null where it is not known (a pull request\'s file past 8 MiB that GitHub would not size, or sized past what this says).' },
    download: { type: new GraphQLNonNull(GraphQLBoolean), description: 'Whether loom serves it as a download: a note\'s file always; a pull request\'s up to 8 MiB.' },
  } });
  const args = { ...Object.fromEntries(argNames.map(key => [key, { type: GraphQLString }])),
    excerpt: { type: GraphQLBoolean, description: 'Only the first lines of a markdown or text file (40 lines, at most 8 KiB: the server\'s bound), for a small form.' } };
  return { boardFile: outsideRead({
    type, args,
    description: 'A file a `file` brick names, read when asked and not stored: a note\'s file, or a pull request\'s file at its head. Null for a file that is not there and for one the viewer may not read.',
    resolve: (_source, values, context) => {
      const { viewer } = context, asked = (askedBy.get(context) ?? 0) + 1;
      askedBy.set(context, asked);
      if (asked > BOARD_FILES_PER_DOCUMENT) throw new GraphQLError(TOO_MANY_WORDS);
      // A note store is another database file, and a pull request's file is read from GitHub: never skippable.
      markUnscoped('a file brick\'s file');
      return service.describe(viewer, given(values as Record<string, unknown>), (values as { excerpt?: boolean | null }).excerpt === true);
    },
  }, 'a file brick\'s file, from a note or GitHub') };
}

const NOT_FOUND = JSON.stringify({ ok: false, code: 'not-found', message: 'No such file' });
/** Headers every answer of the file address carries, whoever makes it: nothing in it runs, frames or is guessed at,
 * and nothing of it is kept. */
export const FILE_GUARD_HEADERS = { 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin', 'referrer-policy': 'no-referrer' } as const;
const guard = FILE_GUARD_HEADERS;
/** The file address's middleware, registered before any of loom's own (shared-root.ts): whatever answers it, the
 * route, loom's 503 while closing, its 403 to a program token or `onError`'s 503, the answer leaves with
 * `FILE_GUARD_HEADERS`. An error past the route is answered by `onError` before this sees it (Hono catches it where it
 * is thrown), so an error answer carries them too. */
export async function guardFileAddress(c: HonoContext, next: () => Promise<void>): Promise<void> {
  await next();
  let headers: Headers;
  try { headers = c.res.headers; for (const [name, value] of Object.entries(guard)) headers.set(name, value); return; } catch { /* headers that cannot be changed */ }
  const answer = new Response(c.res.body, c.res);
  for (const [name, value] of Object.entries(guard)) answer.headers.set(name, value);
  c.res = answer;
}
/** A file's name as a download's: its hidden characters marked as the page marks them (`[U+202E]`,
 * core/hidden-characters.ts), then the safe letters as they are and anything else `_`, and the whole marked
 * name encoded beside it, every byte outside RFC 8187's `attr-char` percent-encoded (`encodeURIComponent` leaves
 * `'()*!` as they are). */
export const dispositionName = (raw: string) => { const name = markHidden(raw); return `attachment; filename="${name.replace(/[^A-Za-z0-9._ -]/g, '_') || 'file'}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*!]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`; };

/** File answers in flight at once: at most 4 for one member and 16 in all, each from its ask until its last byte is
 * sent, it fails, or the member's browser goes away. Past either, 503 with `BUSY_WORDS`. */
export const FILE_ANSWERS_PER_MEMBER = 4;
export const FILE_ANSWERS_MAX = 16;
export const BUSY_WORDS = 'Too many files are being sent at once (at most 4 for one person and 16 in all). Try again when one has finished.';

/** `source` sent on, with `done` called once when it ends, fails, is cancelled by the reader or `signals` abort. */
function served(source: ReadableStream<Uint8Array>, done: () => void, signals: readonly (AbortSignal | undefined)[]): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let over = false, out: ReadableStreamDefaultController<Uint8Array> | undefined;
  const end = () => { if (over) return false; over = true; for (const signal of signals) signal?.removeEventListener('abort', stop); done(); return true; };
  function stop() { if (!end()) return; reader.cancel().catch(() => {}); try { out?.error(new Error('File answer ended')); } catch { /* already closed */ } }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { out = controller; },
    async pull(controller) {
      try {
        const { done: finished, value } = await reader.read();
        if (over) return;
        if (finished) { end(); controller.close(); } else controller.enqueue(value);
      } catch (error) { if (end()) controller.error(error); }
    },
    cancel(reason) { end(); return reader.cancel(reason).catch(() => {}); },
  }, { highWaterMark: 0 });
  for (const signal of signals) { if (signal?.aborted) { stop(); break; } signal?.addEventListener('abort', stop, { once: true }); }
  return stream;
}

/** `GET /api/boards/file?<source>&as=image|download`. `as=image` answers an image's bytes as its own type, only for a
 * file drawn as an image; `as=download` answers any file loom serves, as `application/octet-stream`, attached. A
 * missing file, a refused one, a source of the wrong shape and an image asked for that is not drawn as one all get
 * the same 404 and body. Nobody signed in gets 401; a request another site or origin made gets 403. */
export function boardFileRoute(service: BoardFiles, authenticate: (request: Request) => { viewer: Viewer; valid(): boolean } | undefined,
  /** The one origin rule of every door a cookie reaches (core/data/origin.ts, `sameRequestOrigin`). */
  originAllowed: (request: Request) => boolean) {
  const answering = new Map<string, number>();
  let inFlight = 0;
  /** A place for one answer, or null past either bound; its release is idempotent. */
  const take = (who: string): (() => void) | null => {
    const mine = answering.get(who) ?? 0;
    if (inFlight >= FILE_ANSWERS_MAX || mine >= FILE_ANSWERS_PER_MEMBER) return null;
    inFlight++; answering.set(who, mine + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false; inFlight--;
      const left = (answering.get(who) ?? 1) - 1;
      if (left) answering.set(who, left); else answering.delete(who);
    };
  };
  /** `ended`: loom's own signal for the request (shared-root.ts, `shutdown`), aborted when loom closes. */
  const route = async (c: HonoContext, ended?: AbortSignal) => {
    const request = c.req.raw, site = request.headers.get('sec-fetch-site');
    // Stricter than that rule: a request the browser calls same-site but not same-origin is refused too.
    if (!originAllowed(request) || site && site !== 'same-origin' && site !== 'none') return new Response(JSON.stringify({ ok: false, code: 'denied', message: 'Cross-site request refused' }), { status: 403, headers: { ...guard, 'content-type': 'application/json' } });
    const auth = authenticate(request);
    if (!auth || !auth.valid()) return new Response(JSON.stringify({ ok: false, code: 'denied', message: 'Authentication required' }), { status: 401, headers: { ...guard, 'content-type': 'application/json' } });
    // A null-prototype record: a key such as `__proto__` is a key like any other, and refused as one.
    const query = new URL(request.url).searchParams, as = query.get('as'), input: Record<string, string> = Object.create(null);
    let shaped = (as === 'image' || as === 'download') && query.getAll('as').length === 1;
    for (const [key, value] of query) {
      if (key === 'as') continue;
      if (!(argNames as readonly string[]).includes(key) || Object.hasOwn(input, key)) shaped = false;
      input[key] = value;
    }
    const missing = () => new Response(NOT_FOUND, { status: 404, headers: { ...guard, 'content-type': 'application/json' } });
    if (!shaped) return missing();
    const release = take(`${auth.viewer.kind}:${auth.viewer.id}`);
    if (!release) return new Response(JSON.stringify({ ok: false, code: 'unavailable', message: BUSY_WORDS }), { status: 503, headers: { ...guard, 'content-type': 'application/json', 'retry-after': '1' } });
    let streaming = false;
    try {
      const got = await service.get(auth.viewer, { ...input });
      if (!got) return missing();
      const { file, body } = got;
      if (file.state === 'unavailable' || !body) {
        body?.release();
        return file.state === 'unavailable'
          ? new Response(JSON.stringify({ ok: false, code: 'unavailable', message: 'File unavailable' }), { status: 503, headers: { ...guard, 'content-type': 'application/json' } })
          : missing();
      }
      if (as === 'image' ? file.drawing !== 'image' : !file.download) { body.release(); return missing(); }
      const headers = { ...(as === 'image'
        ? { ...guard, 'content-type': file.type!, 'content-disposition': 'inline' }
        : { ...guard, 'content-type': 'application/octet-stream', 'content-disposition': dispositionName(file.name) }), 'content-length': String(body.size) };
      // HEAD is answered by the GET route with its body dropped unread (Hono): nothing is opened to be dropped.
      if (request.method === 'HEAD') { body.release(); return new Response(null, { status: 200, headers }); }
      const out = served(body.stream(), release, [request.signal, ended]);
      streaming = true;
      return new Response(out, { status: 200, headers });
    } finally { if (!streaming) release(); }
  };
  return route;
}
