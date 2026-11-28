/** The `file` brick's reads (docs/specs/boards.md, "The file brick"): what a file is and how it is drawn
 * (`boardFile`, asked once, never live), and its bytes (`GET /api/boards/file`), for a note's attachment or a
 * repository's file. Nothing of a file is stored by boards; a repository's file is kept a short while in memory.
 *
 * Whoever may read a file is decided before anything of it is read, by the rule of where it lives: a note's by the
 * rule its note is read by (`memoryNote`); a pull request's by the rule its change is seen by; a repository's at a
 * commit by whether the viewer sees any change of that repository (loom knows a repository only by its pull
 * requests). Only a member is answered: an agent reads its notes' files through its own tools, under their room rules.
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
import { GITHUB_AT_ONCE, GITHUB_PLACE_MS, GITHUB_WAITING_MAX, LISTING_KEEP_BYTES, PATCH_ANSWER_MS, UNAVAILABLE_KEEP_MS, limiter, tooMany } from '../changes/file-patch.js';
import { REPOSITORY_FILE_MAX, type RepositoryFile, type RepositoryFileReader } from '../changes/github-file.js';
import { COMMIT } from '../../apps/merge-target.js';
import { decide, type FileDrawing } from './drawing.js';
import { fileName, fileSource, type FileSource } from './source.js';

/** How long a repository's file is kept: five minutes. It is read at one commit, which does not change. */
export const FILE_KEEP_MS = 5 * 60_000;
/** The most bytes a download carries: a note's file is at most what the note store takes (10 MiB); a repository's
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

export function boardFiles(options: { db: DataDatabase; note?: NoteFileRead; repository?: RepositoryFileReader; now?: () => number }) {
  const now = options.now ?? Date.now;
  const kept = new Map<string, Kept>(), asking = new Map<string, Promise<RepositoryFile | 'unavailable'>>();
  const limit = limiter(GITHUB_AT_ONCE, GITHUB_WAITING_MAX);
  let keptBytes = 0;
  const drop = (key: string) => { const was = kept.get(key); if (was) { keptBytes -= was.bytes; kept.delete(key); } };
  const keep = (key: string, value: Kept) => {
    drop(key);
    // A file larger than all that may be kept is not kept.
    if (value.bytes > LISTING_KEEP_BYTES) return;
    kept.set(key, value); keptBytes += value.bytes;
    while (keptBytes > LISTING_KEEP_BYTES && kept.size > 1) drop(kept.keys().next().value!);
  };
  const unavailable = (name: string): Got => ({ file: { state: 'unavailable', name, drawing: null, type: null, why: null, text: null, bytes: null, download: false }, body: null });
  const drawn = (name: string, stored: string | null, bytes: Buffer, max: number): Got => ({
    file: { state: 'file', name, ...decide(name, stored, bytes), bytes: bytes.byteLength, download: bytes.byteLength <= max }, body: bytes,
  });

  /** The repository and commit the viewer may read this source at, or null. */
  function where(viewer: Viewer, source: Exclude<FileSource, { agent: string }>): { repository: string; commit: string } | null {
    const scope = sqlVisibility(viewer, ['changes']).changes(getTableColumns(changes));
    if ('change' in source) {
      const row = options.db.select({ repository: changes.repository, commit: changes.headCommit }).from(changes).where(and(eq(changes.id, source.change), scope)).get();
      return row && COMMIT.test(row.commit) ? row : null;
    }
    const seen = options.db.select({ id: changes.id }).from(changes).where(and(eq(changes.repository, source.repository), scope)).limit(1).get();
    return seen ? { repository: source.repository, commit: source.commit } : null;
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
      keep(key, { until: now() + FILE_KEEP_MS, got, bytes: got.state === 'file' ? got.bytes.byteLength : 0 });
      return got;
    }, (error: unknown): 'unavailable' => {
      if (error !== tooMany) keep(key, { until: now() + UNAVAILABLE_KEEP_MS, got: 'unavailable', bytes: 0 });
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
    if (got.state === 'large') return { file: { state: 'file', name, drawing: 'download', type: 'application/octet-stream', why: 'large', text: null, bytes: got.size, download: false }, body: null };
    // Kept bytes are shared: the caller gets its own copy to clear.
    return drawn(name, null, Buffer.from(got.bytes), REPOSITORY_DOWNLOAD_MAX);
  }

  return {
    /** What the brick is told: never the bytes of an image or a download. */
    async describe(viewer: Viewer | undefined, input: unknown): Promise<BoardFile | null> {
      const got = await get(viewer, input);
      got?.body?.fill(0);
      return got?.file ?? null;
    },
    get,
    /** How much is kept, in files and bytes: for the tests. */
    kept: () => ({ files: kept.size, bytes: keptBytes }),
  };
}
export type BoardFiles = ReturnType<typeof boardFiles>;

const argNames = ['agent', 'note', 'name', 'change', 'repository', 'commit', 'path'] as const;
/** Only the arguments given: a source names three or two of them. */
const given = (args: Record<string, unknown>) => Object.fromEntries(argNames.flatMap(key => args[key] === undefined || args[key] === null ? [] : [[key, args[key]]]));

export function boardFileFields(service: BoardFiles): GraphQLFieldConfigMap<unknown, { viewer: Viewer }> {
  const text = new GraphQLNonNull(GraphQLString);
  const type = new GraphQLObjectType({ name: 'BoardFile', fields: {
    state: { type: text, description: '`file`, or `unavailable` (it could not be read just now).' },
    name: { type: text, description: 'The file\'s name: a note\'s file\'s, or the last segment of a repository path.' },
    drawing: { type: GraphQLString, description: '`image`, `markdown`, `text` or `download` (nothing is drawn); null when unavailable.' },
    type: { type: GraphQLString, description: 'An image\'s type as its bytes are; `text/markdown` or `text/plain`; for a download, the type it was said to be.' },
    why: { type: GraphQLString, description: 'Why a file is a download only: `large`, `svg`, `mismatch` (an image whose bytes are not the type it is said to be), `binary` or `type`.' },
    text: { type: GraphQLString, description: 'The words of a markdown or text file drawn (at most 500 KiB); null for anything else.' },
    bytes: { type: GraphQLInt, description: 'Its size; null where it is not known (a repository file GitHub would not size, past 8 MiB).' },
    download: { type: new GraphQLNonNull(GraphQLBoolean), description: 'Whether loom serves it as a download: a note\'s file always; a repository\'s up to 8 MiB.' },
  } });
  const args = Object.fromEntries(argNames.map(key => [key, { type: GraphQLString }]));
  return { boardFile: outsideRead({
    type, args,
    description: 'A file a `file` brick names, read when asked and not stored: a note\'s file, a pull request\'s file at its head, or a repository\'s file at a commit. Null for a file that is not there and for one the viewer may not read.',
    resolve: (_source, values, { viewer }) => {
      // A note store is another database file, and a repository's file is read from GitHub: never skippable.
      markUnscoped('a file brick\'s file');
      return service.describe(viewer, given(values as Record<string, unknown>));
    },
  }, 'a file brick\'s file, from a note or GitHub') };
}

const NOT_FOUND = JSON.stringify({ ok: false, code: 'not-found', message: 'No such file' });
/** Headers every answer of the address carries: nothing in it runs, frames or is guessed at. */
const guard = { 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin', 'referrer-policy': 'no-referrer' } as const;
/** A file's name as a download's: the safe letters as they are, anything else `_`, and the whole name encoded beside it. */
export const dispositionName = (name: string) => `attachment; filename="${name.replace(/[^A-Za-z0-9._ -]/g, '_') || 'file'}"; filename*=UTF-8''${encodeURIComponent(name)}`;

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
