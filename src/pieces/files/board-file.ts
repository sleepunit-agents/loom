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
import { GraphQLBoolean, GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLString, type GraphQLFieldConfigMap } from 'graphql/index.js';
import type { DataDatabase } from '../../core/data/database.js';
import { changes } from '../../core/data/schema.js';
import { markUnscoped } from '../../core/data/table-tracker.js';
import { outsideRead } from '../../core/data/outside-read.js';
import type { Viewer } from '../../policy.js';
import { sqlVisibility } from '../../policy-sql.js';
import { MAX_FILE_BYTES } from '../../notes.js';
import { GITHUB_AT_ONCE, GITHUB_PLACE_MS, GITHUB_WAITING_MAX, LISTING_KEEP_BYTES, LISTING_KEEP_PAGES, PATCH_ANSWER_MS, UNAVAILABLE_KEEP_MS, limiter, tooMany, type GitHubLimit } from '../changes/file-patch.js';
import { REPOSITORY_FILE_MAX, type RepositoryFile, type RepositoryFileReader } from '../changes/github-file.js';
import { COMMIT } from '../../apps/merge-target.js';
import { decide, excerpt, type FileDrawing } from './drawing.js';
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

/** A note's file, read under its note's rule (shared-notes.ts, `file`): null for missing and refused alike. */
export type NoteFileRead = (viewer: Viewer, agent: string, note: string, name: string) => { bytes: Buffer; type: string | null } | null;

type Got = { file: BoardFile; body: Buffer | null } | null;
type Kept = { until: number; got: RepositoryFile | 'unavailable'; bytes: number };

export function boardFiles(options: { db: DataDatabase; note?: NoteFileRead; repository?: RepositoryFileReader; now?: () => number;
  /** The GitHub limit shared with the pull brick's patches (file-patch.ts, `changeFilePatches`), so both together
   * send GitHub at most `GITHUB_AT_ONCE` reads at once. A limit of its own when left out (tests). */
  limit?: GitHubLimit }) {
  const now = options.now ?? Date.now;
  const kept = new Map<string, Kept>(), asking = new Map<string, Promise<RepositoryFile | 'unavailable'>>();
  const limit = options.limit ?? limiter(GITHUB_AT_ONCE, GITHUB_WAITING_MAX);
  let keptBytes = 0;
  const drop = (key: string) => { const was = kept.get(key); if (was) { keptBytes -= was.bytes; kept.delete(key); } };
  const keep = (key: string, value: Kept) => {
    drop(key);
    // Expired entries go first, whatever was asked: nothing past its time is held for a key never asked again.
    const at = now();
    for (const [old, entry] of kept) if (at >= entry.until) drop(old);
    // A file larger than all that may be kept is not kept.
    if (value.bytes > LISTING_KEEP_BYTES) return;
    kept.set(key, value); keptBytes += value.bytes;
    while ((keptBytes > LISTING_KEEP_BYTES || kept.size > FILE_KEEP_ENTRIES) && kept.size > 1) drop(kept.keys().next().value!);
  };
  const unavailable = (name: string): Got => ({ file: { state: 'unavailable', name, drawing: null, type: null, why: null, text: null, bytes: null, download: false }, body: null });
  const drawn = (name: string, stored: string | null, bytes: Buffer, max: number): Got => ({
    file: { state: 'file', name, ...decide(name, stored, bytes), bytes: bytes.byteLength, download: bytes.byteLength <= max }, body: bytes,
  });

  /** The repository and head commit of a pull request the viewer may see, or null. Its head is the only commit read. */
  function where(viewer: Viewer, source: Extract<FileSource, { change: string }>): { repository: string; commit: string } | null {
    const scope = sqlVisibility(viewer, ['changes']).changes(getTableColumns(changes));
    const row = options.db.select({ repository: changes.repository, commit: changes.headCommit }).from(changes).where(and(eq(changes.id, source.change), scope)).get();
    return row && COMMIT.test(row.commit) ? row : null;
  }

  /** One file at one commit: kept, being read for another ask, or read now; shared by every viewer. */
  function fetchFile(repository: string, commit: string, path: string): Promise<RepositoryFile | 'unavailable'> {
    const key = JSON.stringify([repository, commit, path]), hit = kept.get(key);
    if (hit && now() < hit.until) return Promise.resolve(hit.got);
    if (hit) drop(key);
    const pending = asking.get(key);
    if (pending) return pending;
    const read = options.repository!;
    const asked = limit(() => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stuck = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('GitHub read too slow')), GITHUB_PLACE_MS); timer.unref?.(); });
      return Promise.race([read(`github:${repository}`, commit, path), stuck]).finally(() => clearTimeout(timer));
    }).then((got): RepositoryFile => {
      // A key counts what it holds as JavaScript does (two bytes a character), so a miss counts too.
      keep(key, { until: now() + FILE_KEEP_MS, got, bytes: 2 * key.length + (got.state === 'file' ? got.bytes.byteLength : 0) });
      return got;
    }, (error: unknown): 'unavailable' => {
      if (error !== tooMany) keep(key, { until: now() + UNAVAILABLE_KEEP_MS, got: 'unavailable', bytes: 2 * key.length });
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
      let got;
      try { got = options.note(viewer, source.agent, source.note, source.name); } catch { return unavailable(name); }
      return got && drawn(name, got.type, got.bytes, NOTE_DOWNLOAD_MAX);
    }
    const at = where(viewer, source);
    if (!at) return null;
    if (!options.repository) return unavailable(name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'unavailable'>(done => { timer = setTimeout(() => done('unavailable'), PATCH_ANSWER_MS); timer.unref?.(); });
    let got: RepositoryFile | 'unavailable';
    try { got = await Promise.race([fetchFile(at.repository, at.commit, source.path), late]); } finally { clearTimeout(timer); }
    if (got === 'unavailable') return unavailable(name);
    if (got.state === 'missing') return null;
    if (got.state === 'large') return { file: { state: 'file', name, drawing: 'download', type: 'application/octet-stream', why: 'large', text: null,
      bytes: got.size !== null && got.size <= SIZE_SAID_MAX ? got.size : null, download: false }, body: null };
    // Kept bytes are shared: the caller gets its own copy to clear.
    return drawn(name, null, Buffer.from(got.bytes), REPOSITORY_DOWNLOAD_MAX);
  }

  return {
    /** What the brick is told: never the bytes of an image or a download. With `cut`, a markdown or text file's
     * words are only their excerpt (drawing.ts, `excerpt`): the side form asks for no more than it draws. */
    async describe(viewer: Viewer | undefined, input: unknown, cut = false): Promise<BoardFile | null> {
      const got = await get(viewer, input);
      got?.body?.fill(0);
      const file = got?.file ?? null;
      return file && cut && file.text !== null ? { ...file, text: excerpt(file.text) } : file;
    },
    get,
    /** How much is kept, in files and bytes: for the tests. */
    kept: () => ({ files: kept.size, bytes: keptBytes }),
  };
}
export type BoardFiles = ReturnType<typeof boardFiles>;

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
    resolve: (_source, values, { viewer }) => {
      // A note store is another database file, and a pull request's file is read from GitHub: never skippable.
      markUnscoped('a file brick\'s file');
      return service.describe(viewer, given(values as Record<string, unknown>), (values as { excerpt?: boolean | null }).excerpt === true);
    },
  }, 'a file brick\'s file, from a note or GitHub') };
}

const NOT_FOUND = JSON.stringify({ ok: false, code: 'not-found', message: 'No such file' });
/** Headers every answer this route makes carries: nothing in it runs, frames or is guessed at. (Loom's own answers
 * before the route, when it is closing, to a program token, or on an error, are fixed JSON bodies without them.) */
const guard = { 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin', 'referrer-policy': 'no-referrer' } as const;
/** A file's name as a download's: the safe letters as they are, anything else `_`, and the whole name encoded beside it,
 * every byte outside RFC 8187's `attr-char` percent-encoded (`encodeURIComponent` leaves `'()*!` as they are). */
export const dispositionName = (name: string) => `attachment; filename="${name.replace(/[^A-Za-z0-9._ -]/g, '_') || 'file'}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*!]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;

/** `GET /api/boards/file?<source>&as=image|download`. `as=image` answers an image's bytes as its own type, only for a
 * file drawn as an image; `as=download` answers any file loom serves, as `application/octet-stream`, attached. A
 * missing file, a refused one, a source of the wrong shape and an image asked for that is not drawn as one all get
 * the same 404 and body. Nobody signed in gets 401; a request another site or origin made gets 403. */
export function boardFileRoute(service: BoardFiles, authenticate: (request: Request) => { viewer: Viewer; valid(): boolean } | undefined,
  /** The one origin rule of every door a cookie reaches (core/data/origin.ts, `sameRequestOrigin`). */
  originAllowed: (request: Request) => boolean) {
  return async (c: HonoContext) => {
    const request = c.req.raw, site = request.headers.get('sec-fetch-site');
    // Stricter than that rule: a request the browser calls same-site but not same-origin is refused too.
    if (!originAllowed(request) || site && site !== 'same-origin' && site !== 'none') return new Response(JSON.stringify({ ok: false, code: 'denied', message: 'Cross-site request refused' }), { status: 403, headers: { ...guard, 'content-type': 'application/json' } });
    const auth = authenticate(request);
    if (!auth || !auth.valid()) return new Response(JSON.stringify({ ok: false, code: 'denied', message: 'Authentication required' }), { status: 401, headers: { ...guard, 'content-type': 'application/json' } });
    const query = new URL(request.url).searchParams, as = query.get('as'), input: Record<string, string> = {};
    let shaped = (as === 'image' || as === 'download') && query.getAll('as').length === 1;
    for (const [key, value] of query) {
      if (key === 'as') continue;
      if (!(argNames as readonly string[]).includes(key) || key in input) shaped = false;
      input[key] = value;
    }
    const missing = () => new Response(NOT_FOUND, { status: 404, headers: { ...guard, 'content-type': 'application/json' } });
    if (!shaped) return missing();
    const got = await service.get(auth.viewer, input);
    if (!got) return missing();
    const { file, body } = got;
    if (file.state === 'unavailable' || !body) {
      body?.fill(0);
      return file.state === 'unavailable'
        ? new Response(JSON.stringify({ ok: false, code: 'unavailable', message: 'File unavailable' }), { status: 503, headers: { ...guard, 'content-type': 'application/json' } })
        : missing();
    }
    if (as === 'image' ? file.drawing !== 'image' : !file.download) { body.fill(0); return missing(); }
    const headers = as === 'image'
      ? { ...guard, 'content-type': file.type!, 'content-disposition': 'inline' }
      : { ...guard, 'content-type': 'application/octet-stream', 'content-disposition': dispositionName(file.name) };
    const out = new Uint8Array(body);
    body.fill(0);
    return new Response(out, { status: 200, headers: { ...headers, 'content-length': String(out.byteLength) } });
  };
}
