/** The `file` brick's reads (docs/specs/boards.md, "The file brick"): `boardFile` and `GET /api/boards/file`, over
 * the real root, door, credential path and note store, with GitHub faked: no network. People, notes and code are
 * fictional. */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { Hono } from 'hono';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeClock } from './core/clock.js';
import { createDataSchema } from './core/data/database.js';
import { OUTSIDE_READ } from './core/data/outside-read.js';
import * as s from './core/data/schema.js';
import { FILE_CHUNK_BYTES, Notes, type NoteFileOpen } from './notes.js';
import { sharedRoot } from './shared-root.js';
import { sharedWeb } from './shared-web.js';
import { changeFilePatches, GITHUB_PLACE_MS, limitedRead, limiter, UNAVAILABLE_KEEP_MS } from './pieces/changes/file-patch.js';
import { githubListingReader } from './pieces/changes/github.js';
import { githubFileReader, REPOSITORY_FILE_MAX } from './pieces/changes/github-file.js';
import { BOARD_FILES_PER_DOCUMENT, boardFileFields, boardFileRoute, boardFiles, BUSY_WORDS, FILE_KEEP_PER_MEMBER, FILE_KEEP_BYTES_PER_MEMBER, GITHUB_READS_PER_MEMBER, TOO_MANY_WORDS, dispositionName, FILE_ANSWERS_MAX, FILE_ANSWERS_PER_MEMBER, FILE_GUARD_HEADERS, FILE_KEEP_ENTRIES, FILE_KEEP_MS } from './pieces/files/board-file.js';
import { fileSource } from './pieces/files/source.js';
import { markHidden } from './core/hidden-characters.js';
import { isCleanLine } from './core/line-name.js';
import { decide, EXCERPT_BYTES, EXCERPT_LINES, IMAGE_DRAWN_MAX, looksSvg, SVG_SNIFF_BYTES, TEXT_DRAWN_MAX, TYPE_MAX } from './pieces/files/drawing.js';

const clean: (() => unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const close of clean.splice(0).reverse()) await close(); });
const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const GITHUB_TOKEN = 'FICTITIOUS_FORGE_TOKEN';
const olive = 'o'.repeat(64), alice = 'a'.repeat(64), bob = 'b'.repeat(64), mark = 'k'.repeat(64), art = 'r'.repeat(64);
const change = 'github:acme/app#7', head = 'a'.repeat(40), other = 'c'.repeat(40);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR fictional pixels')]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');
const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const NOTE = 'shots/2026-11-28-file-brick';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'loom-board-file-fiction-')); clean.push(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, 'agents', 'art');
  const notes = new Notes(directory);
  notes.write(NOTE, 'Screenshots of the file brick.', { lifespan: 'short', by: 'art' });
  const attach = (name: string, bytes: Buffer, type?: string) => notes.attach(NOTE, name, bytes, type ? { type } : {});
  attach('shot.png', PNG);
  attach('readme.md', Buffer.from('# Pump\n\nIt runs **twice**.\n'));
  attach('pump.ts', Buffer.from('export const pump = 1;\nexport const twice = 2;\n'));
  clean.push(() => notes.close());
  const client = new Database(':memory:'); clean.push(() => client.close());
  const clock = new FakeClock(Date.parse('2026-11-28T18:00:00Z')), at = () => new Date(clock.now()).toISOString();
  const db = createDataSchema(client, at);
  db.insert(s.members).values(['olive', 'alice', 'bob'].map(id => ({ id, role: id === 'olive' ? 'owner' as const : 'member' as const, joinedAt: at() }))).run();
  db.insert(s.agents).values(['art', 'mark'].map(id => ({ id, about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }))).run();
  db.insert(s.memberAgents).values({ member: 'alice', agent: 'art' }).run();
  db.insert(s.projects).values([{ id: 'pond', name: 'Pond' }]).run();
  db.insert(s.projectMembers).values({ project: 'pond', member: 'alice' }).run();
  db.insert(s.tokens).values([
    ...[['olive', olive], ['alice', alice], ['bob', bob]].map(([member, token]) => ({ fingerprint: hash(token), label: member, kind: 'owner' as const, member, createdAt: at() })),
    ...[['mark', mark], ['art', art]].map(([agent, token]) => ({ fingerprint: hash(token), label: agent, kind: 'agent' as const, agent, createdAt: at() })),
  ]).run();
  db.insert(s.changes).values({ id: change, repository: 'acme/app', number: 7, title: 'Read the pump twice', body: '', url: 'https://github.com/acme/app/pull/7', state: 'open', draft: false,
    authorLogin: 'someone', project: 'pond', agent: 'art', branch: 'pump', headCommit: head, baseBranch: 'next', checks: 'running', review: 'required', mergeable: 'unknown', waitingOn: 'ci', openedAt: at(), updatedAt: at() }).run();
  // GitHub's contents, faked: by commit and path; a status to answer instead; extra headers.
  let files: Record<string, Buffer | { status: number; headers?: Record<string, string>; body?: string }> = {
    [`${head}:src/pump.ts`]: Buffer.from(`const pump = 1; // ${GITHUB_TOKEN}\n`),
    [`${head}:docs/logo.png`]: PNG,
    [`${other}:src/pump.ts`]: Buffer.from('const pump = 0;\n'),
  };
  const request = vi.fn<typeof fetch>(async (url, init) => {
    const to = new URL(String(url));
    expect(to.origin).toBe('https://api.github.com');
    expect(init?.redirect).toBe('manual');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer ' + GITHUB_TOKEN, accept: 'application/vnd.github.raw+json' });
    const path = decodeURIComponent(to.pathname.replace(/^\/(repos\/acme\/app|repositories\/\d+)\/contents\//, '')), key = `${to.searchParams.get('ref')}:${path}`;
    const found = files[key];
    if (!found) return new Response('{"message":"Not Found"}', { status: 404, headers: { 'content-type': 'application/json' } });
    if (Buffer.isBuffer(found)) return new Response(new Uint8Array(found), { status: 200, headers: { 'content-type': 'application/vnd.github.raw' } });
    return new Response(found.body ?? '', { status: found.status, headers: found.headers });
  });
  const root = sharedRoot({ db, clock, originAllowed: () => true, reportError: () => {},
    memory: { checkingAgent: 'art', sources: { commons: { directory: join(home, 'commons'), knowledge: join(home, 'commons', 'knowledge.db'), people: join(home, 'commons', 'people.db') }, agents: [{ agent: 'art', directory, memories: join(directory, 'memories.db') }] } },
    changes: { rule: () => undefined, github: { source: { read: async () => Buffer.from(GITHUB_TOKEN) }, bindings: { acme: 'forge' }, request } } });
  clean.push(() => root.close());
  const fields = 'state name drawing type why text bytes download';
  const query = async (args: Record<string, string>, token?: string) => {
    const list = Object.entries(args).map(([k, v]) => `${k}:${JSON.stringify(v)}`).join(',');
    const response = await root.http.request('/graphql', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify({ query: `{boardFile(${list}){${fields}}}` }) });
    const body = await response.json() as { data?: { boardFile: unknown }; errors?: unknown[] };
    return { status: response.status, file: body.data?.boardFile, errors: body.errors };
  };
  const get = (args: Record<string, string>, token?: string, headers: Record<string, string> = {}) =>
    root.http.request('/api/boards/file?' + new URLSearchParams(args), { headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers } });
  return { db, clock, root, request, query, get, attach, notes, setFile: (key: string, value: (typeof files)[string]) => { files = { ...files, [key]: value }; } };
}
const note = (name: string) => ({ agent: 'art', note: NOTE, name });

it('gives a note\'s file to whoever may read its note, and to nobody else: the same null for a missing file and a refused one', async () => {
  const f = fixture();
  for (const token of [olive, alice]) {
    const { file, errors } = await f.query(note('shot.png'), token);
    expect(errors, token).toBeUndefined();
    expect(file).toEqual({ state: 'file', name: 'shot.png', drawing: 'image', type: 'image/png', why: null, text: null, bytes: PNG.byteLength, download: true });
  }
  // A member who neither owns the household nor has the agent; the agent itself and another agent (a body, a
  // terminal: an outside account's work is an agent's body); a missing file, note and agent: one null.
  for (const token of [bob, mark, art]) expect((await f.query(note('shot.png'), token)).file, token).toBeNull();
  for (const args of [note('none.png'), { ...note('shot.png'), note: 'shots/none' }, { ...note('shot.png'), agent: 'nobody' }, { ...note('shot.png'), name: '../shot.png' }, { agent: 'art', note: NOTE }])
    expect((await f.query(args, alice)).file, JSON.stringify(args)).toBeNull();
  const nobody = await f.query(note('shot.png'));
  expect([nobody.status, nobody.file]).toEqual([401, undefined]);
});

it('answers the address the same way: bytes for the reader, one 404 for missing and refused alike, 401 for nobody', async () => {
  const f = fixture();
  const own = await f.get({ ...note('shot.png'), as: 'image' }, alice);
  expect(own.status).toBe(200);
  expect(Buffer.from(await own.arrayBuffer())).toEqual(PNG);
  const answers = await Promise.all([
    f.get({ ...note('shot.png'), as: 'image' }, bob), f.get({ ...note('shot.png'), as: 'download' }, mark), f.get({ ...note('shot.png'), as: 'image' }, art),
    f.get({ ...note('none.png'), as: 'image' }, alice), f.get({ ...note('none.png'), as: 'download' }, bob), f.get({ ...note('shot.png') }, alice),
    f.get({ ...note('shot.png'), as: 'inline' }, alice), f.get({ ...note('shot.png'), as: 'image', extra: '1' }, alice),
    f.get({ change, path: 'src/none.ts', as: 'download' }, alice), f.get({ change, path: 'src/pump.ts', as: 'download' }, bob),
  ]);
  const seen = await Promise.all(answers.map(async r => [r.status, r.headers.get('content-type'), r.headers.get('x-content-type-options'), await r.text()]));
  for (const one of seen) expect(one).toEqual(seen[0]);
  expect(seen[0].slice(0, 3)).toEqual([404, 'application/json', 'nosniff']);
  expect((await f.get({ ...note('shot.png'), as: 'image' })).status).toBe(401);
  // Another site's page asking with the member's cookie is refused before anything is read.
  expect((await f.get({ ...note('shot.png'), as: 'image' }, alice, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  expect((await f.get({ ...note('shot.png'), as: 'image' }, alice, { 'sec-fetch-site': 'same-site' })).status).toBe(403);
  expect((await f.get({ ...note('shot.png'), as: 'image' }, alice, { origin: 'https://evil.example' })).status).toBe(403);
  expect((await f.get({ ...note('shot.png'), as: 'image' }, alice, { 'sec-fetch-site': 'same-origin' })).status).toBe(200);
});

it('serves an image as its own type and a download as attached bytes, never as a page or an SVG, and nothing guessed', async () => {
  const f = fixture();
  f.attach('page.html', HTML);
  f.attach('drawing.svg', SVG);
  const image = await f.get({ ...note('shot.png'), as: 'image' }, alice);
  expect(Object.fromEntries(['content-type', 'content-disposition', 'x-content-type-options', 'content-security-policy', 'cross-origin-resource-policy', 'cache-control'].map(h => [h, image.headers.get(h)])))
    .toEqual({ 'content-type': 'image/png', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin', 'cache-control': 'private, no-store' });
  for (const name of ['page.html', 'drawing.svg', 'shot.png', 'readme.md']) {
    const download = await f.get({ ...note(name), as: 'download' }, alice);
    expect([download.status, download.headers.get('content-type'), download.headers.get('content-disposition'), download.headers.get('x-content-type-options')], name)
      .toEqual([200, 'application/octet-stream', dispositionName(name), 'nosniff']);
    // Read to its end: an answer holds one of the member's places until then.
    await download.arrayBuffer();
  }
  // Only an image drawn as one is served as an image.
  for (const name of ['page.html', 'drawing.svg', 'readme.md']) expect((await f.get({ ...note(name), as: 'image' }, alice)).status, name).toBe(404);
  // A control character is marked as the page would mark it, and the marks themselves made safe.
  expect(dispositionName('pump "v2"\r\n.png')).toBe(`attachment; filename="pump _v2__U_000D__U_000A_.png"; filename*=UTF-8''pump%20%22v2%22%5BU%2B000D%5D%5BU%2B000A%5D.png`);
});

it('draws an image only when its bytes are the type it is said to be, and never an SVG', async () => {
  const f = fixture();
  f.attach('png-said-jpeg.jpg', PNG);
  f.attach('stored-jpeg.png', PNG, 'image/jpeg');
  f.attach('html-said-png.png', HTML);
  f.attach('html-stored-png', HTML, 'image/png');
  f.attach('svg-said-png.png', SVG);
  f.attach('drawing.svg', SVG);
  f.attach('stored-svg', PNG, 'image/svg+xml');
  f.attach('photo.jpeg', JPEG);
  f.attach('photo-stored', JPEG, 'image/jpg');
  f.attach('unsaid', PNG);
  const said = async (name: string) => { const file = await f.query(note(name), alice); return file.file && [(file.file as { drawing: string }).drawing, (file.file as { why: string }).why, (file.file as { type: string }).type]; };
  expect(await said('png-said-jpeg.jpg')).toEqual(['download', 'mismatch', 'image/jpeg']);
  expect(await said('stored-jpeg.png')).toEqual(['download', 'mismatch', 'image/jpeg']);
  expect(await said('html-said-png.png')).toEqual(['download', 'mismatch', 'image/png']);
  expect(await said('html-stored-png')).toEqual(['download', 'mismatch', 'image/png']);
  expect(await said('svg-said-png.png')).toEqual(['download', 'svg', 'image/png']);
  expect(await said('drawing.svg')).toEqual(['download', 'svg', 'image/svg+xml']);
  expect(await said('stored-svg')).toEqual(['download', 'svg', 'image/svg+xml']);
  expect(await said('photo.jpeg')).toEqual(['image', null, 'image/jpeg']);
  expect(await said('photo-stored')).toEqual(['image', null, 'image/jpeg']);
  // An image that says nothing of its type is not drawn: there is no claim to check its bytes against.
  expect(await said('unsaid')).toEqual(['download', 'mismatch', 'application/octet-stream']);
});

it('draws markdown and text within their bound with their words, and anything larger, or not text, as a download', async () => {
  const f = fixture();
  expect((await f.query(note('readme.md'), alice)).file).toMatchObject({ drawing: 'markdown', type: 'text/markdown', text: '# Pump\n\nIt runs **twice**.\n' });
  expect((await f.query(note('pump.ts'), alice)).file).toMatchObject({ drawing: 'text', type: 'text/plain', text: 'export const pump = 1;\nexport const twice = 2;\n' });
  f.attach('at-bound.md', Buffer.alloc(TEXT_DRAWN_MAX, 'a'));
  f.attach('past-bound.md', Buffer.alloc(TEXT_DRAWN_MAX + 1, 'a'));
  f.attach('past-bound.log', Buffer.alloc(TEXT_DRAWN_MAX + 1, 'a'));
  f.attach('binary.txt', Buffer.from([0x61, 0, 0x62]));
  f.attach('latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  f.attach('archive.zip', Buffer.from('PK\u0003\u0004 fictional'));
  expect((await f.query(note('at-bound.md'), alice)).file).toMatchObject({ drawing: 'markdown', bytes: TEXT_DRAWN_MAX });
  for (const [name, why] of [['past-bound.md', 'large'], ['past-bound.log', 'large'], ['binary.txt', 'binary'], ['latin1.txt', 'binary'], ['archive.zip', 'type']])
    expect((await f.query(note(name), alice)).file, name).toMatchObject({ drawing: 'download', why, text: null, download: true });
});

it('draws an image up to 5 MB and offers a larger one as a download', async () => {
  const f = fixture();
  f.attach('at-bound.png', Buffer.concat([PNG, Buffer.alloc(IMAGE_DRAWN_MAX - PNG.byteLength)]));
  f.attach('past-bound.png', Buffer.concat([PNG, Buffer.alloc(IMAGE_DRAWN_MAX + 1 - PNG.byteLength)]));
  expect((await f.query(note('at-bound.png'), alice)).file).toMatchObject({ drawing: 'image', bytes: IMAGE_DRAWN_MAX });
  expect((await f.query(note('past-bound.png'), alice)).file).toMatchObject({ drawing: 'download', why: 'large', bytes: IMAGE_DRAWN_MAX + 1, download: true });
  expect((await f.get({ ...note('past-bound.png'), as: 'image' }, alice)).status).toBe(404);
  const download = await f.get({ ...note('past-bound.png'), as: 'download' }, alice);
  expect([download.status, (await download.arrayBuffer()).byteLength]).toEqual([200, IMAGE_DRAWN_MAX + 1]);
});

it('reads a pull request\'s file at its stored head for whoever sees the change, and asks GitHub nothing for anybody else', async () => {
  const f = fixture();
  const own = await f.query({ change, path: 'src/pump.ts' }, alice);
  // The token GitHub's bytes held is replaced before anything is answered.
  expect(own.file).toEqual({ state: 'file', name: 'pump.ts', drawing: 'text', type: 'text/plain', why: null, text: 'const pump = 1; // [redacted]\n', bytes: 30, download: true });
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(String(f.request.mock.calls[0][0])).toBe(`https://api.github.com/repos/acme/app/contents/src/pump.ts?ref=${head}`);
  for (const token of [bob, mark, art]) expect((await f.query({ change, path: 'src/pump.ts' }, token)).file, token).toBeNull();
  expect((await f.query({ change: 'github:acme/app#8', path: 'src/pump.ts' }, alice)).file).toBeNull();
  expect(f.request).toHaveBeenCalledTimes(1);
  // Not there on GitHub, a directory (answered in JSON): the same null as refused.
  f.setFile(`${head}:src`, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: '[]' });
  for (const path of ['src/none.ts', 'src']) expect((await f.query({ change, path }, alice)).file, path).toBeNull();
  const image = await f.get({ change, path: 'docs/logo.png', as: 'image' }, alice);
  expect([image.status, image.headers.get('content-type'), Buffer.from(await image.arrayBuffer()).equals(PNG)]).toEqual([200, 'image/png', true]);
});

it('reads a repository only through a pull request the member sees, at its stored head: no repository and commit source', async () => {
  const f = fixture();
  // Any file of the head commit, changed by the pull request or not; never another commit, however asked.
  expect((await f.query({ change, path: 'docs/logo.png' }, alice)).file).toMatchObject({ drawing: 'image' });
  const at = { repository: 'acme/app', commit: other, path: 'src/pump.ts' };
  const asked = await f.query(at, olive);
  expect([asked.file, (asked.errors as { message: string }[] | undefined)?.[0]?.message]).toEqual([undefined, expect.stringContaining('Unknown argument "repository"')]);
  for (const as of ['image', 'download']) expect((await f.get({ ...at, as }, olive)).status, as).toBe(404);
  expect((await f.get({ change, commit: other, path: 'src/pump.ts', as: 'download' }, olive)).status).toBe(404);
  expect(f.request.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('ref'))).toEqual([head]);
});

it('keeps a repository\'s file five minutes and a failed read 30 s; past 8 MB it is no download, and the bound is held while reading', async () => {
  const f = fixture();
  await f.query({ change, path: 'src/pump.ts' }, alice);
  await f.query({ change, path: 'src/pump.ts' }, olive);
  expect(f.request).toHaveBeenCalledTimes(1);
  f.clock.advance(FILE_KEEP_MS);
  await f.query({ change, path: 'src/pump.ts' }, alice);
  expect(f.request).toHaveBeenCalledTimes(2);
  f.setFile(`${head}:broken.ts`, { status: 502 });
  expect((await f.query({ change, path: 'broken.ts' }, alice)).file).toEqual({ state: 'unavailable', name: 'broken.ts', drawing: null, type: null, why: null, text: null, bytes: null, download: false });
  expect((await f.get({ change, path: 'broken.ts', as: 'download' }, alice)).status).toBe(503);
  f.setFile(`${head}:broken.ts`, Buffer.from('mended\n'));
  expect((await f.query({ change, path: 'broken.ts' }, alice)).file).toMatchObject({ state: 'unavailable' });
  f.clock.advance(UNAVAILABLE_KEEP_MS);
  expect((await f.query({ change, path: 'broken.ts' }, alice)).file).toMatchObject({ state: 'file', text: 'mended\n' });
  f.setFile(`${head}:big.bin`, { status: 200, headers: { 'content-length': String(REPOSITORY_FILE_MAX + 1) }, body: 'x' });
  expect((await f.query({ change, path: 'big.bin' }, alice)).file).toMatchObject({ drawing: 'download', why: 'large', bytes: REPOSITORY_FILE_MAX + 1, download: false });
  expect((await f.get({ change, path: 'big.bin', as: 'download' }, alice)).status).toBe(404);
  // Streamed with no declared size: read only to the bound.
  const reader = githubFileReader({ resolveGitHub: async () => 'forge', withValue: async (_r, use) => use(Buffer.from(GITHUB_TOKEN)) },
    async () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); } }), { status: 200 }));
  expect(await reader('github:acme/app', head, 'big.bin')).toEqual({ state: 'large', size: null });
});

it('follows a renamed repository\'s redirect only to the same file at the same commit, on the same host', async () => {
  const answer = (location: string) => vi.fn<typeof fetch>(async (url) => String(url).startsWith('https://api.github.com/repos/')
    ? new Response(null, { status: 301, headers: { location } }) : new Response('moved file\n', { status: 200 }));
  const secrets = { resolveGitHub: async () => 'forge', withValue: async (_r: string, use: (value: Buffer) => unknown) => use(Buffer.from(GITHUB_TOKEN)) } as Parameters<typeof githubFileReader>[0];
  const good = answer(`https://api.github.com/repositories/42/contents/src/pump.ts?ref=${head}`);
  expect(await githubFileReader(secrets, good)('github:acme/app', head, 'src/pump.ts')).toEqual({ state: 'file', bytes: Buffer.from('moved file\n') });
  for (const location of [`https://evil.example/repositories/42/contents/src/pump.ts?ref=${head}`, `https://api.github.com/repositories/42/contents/src/other.ts?ref=${head}`,
    `https://api.github.com/repositories/42/contents/src/pump.ts?ref=${other}`, `https://api.github.com/repos/acme/x/contents/src/pump.ts?ref=${head}`])
    await expect(githubFileReader(secrets, answer(location))('github:acme/app', head, 'src/pump.ts'), location).rejects.toThrow('GitHub read unavailable');
  for (const [repo, commit, path] of [['github:../x', head, 'a'], ['github:acme/app', 'main', 'a'], ['github:acme/app', head, '../a'], ['github:acme/app', head, 'a//b']])
    await expect(githubFileReader(secrets, good)(repo, commit, path), path).rejects.toThrow('GitHub read unavailable');
});

it('is a read from outside the database, never a live selection, and leaves the page\'s content security policy as it was', async () => {
  const f = fixture();
  expect(boardFileFields(boardFiles({ db: f.db })).boardFile.extensions?.[OUTSIDE_READ]).toBeTypeOf('string');
  const web = mkdtempSync(join(tmpdir(), 'loom-board-file-web-')); clean.push(() => rmSync(web, { recursive: true, force: true }));
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(web, 'next.html'), '<main>FICTIONAL</main>');
  writeFileSync(join(web, 'board.html'), '<main>FICTIONAL BOARD</main>');
  const page = await sharedWeb(web).request('/');
  expect(page.headers.get('content-security-policy')).toBe("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'");
});

it('sniffs SVG by one bounded pass, never a regular expression: hostile openings are decided in milliseconds', () => {
  const text = (t: string) => Buffer.from(t);
  // What opens as SVG, whatever it is named: after a byte order mark, white space, a declaration, comments, a doctype.
  for (const opening of ['<svg>', '\ufeff <svg xmlns="x">', '<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN">\n<svg/>',
    '<!DOCTYPE svg [ <!ENTITY pond "dusk"> ]>\n<SVG width="1">', '<!---->'.repeat(100) + '<svg\n'])
    expect(looksSvg(text(opening)), opening).toBe(true);
  for (const opening of ['# Pump\n<svg>', '<svgish>', '<html><svg>', '<!-- never ended <svg>', '<?xml never ended <svg', ' '.repeat(SVG_SNIFF_BYTES) + '<svg>', ''])
    expect(looksSvg(text(opening)), opening.slice(0, 40)).toBe(false);
  const commentLines = Buffer.from('<!-- a comment line of the readme, kept by hand -->\n'.repeat(Math.ceil(4096 / 52)).slice(0, 4096) + 'text');
  const hostile = [
    '<!---->'.repeat(585) + 'x', // the review's: one regex split 2^(n-1) ways
    '<!---->\n'.repeat(512) + '# notes', '<!--' + '-'.repeat(8000), '<!--' + '- '.repeat(4000), '<?xml' + ' '.repeat(8000),
    '<!DOCTYPE svg [' + '<!ENTITY a "b">'.repeat(600), '\ufeff' + ' \t\r\n'.repeat(2000) + '<!-- x -->'.repeat(300), '<'.repeat(8000), '<!'.repeat(4000),
  ].map(text).concat([commentLines]);
  // The quickest of three, so a pause of the machine is not taken for the sniff: a backtracking one takes hours.
  const quickest = (work: () => unknown) => Math.min(...[0, 1, 2].map(() => { const started = performance.now(); work(); return performance.now() - started; }));
  for (const bytes of hostile) for (const name of ['notes.md', 'notes.png', 'notes.txt'])
    expect(quickest(() => decide(name, null, bytes)), `${name}: ${bytes.subarray(0, 24).toString()}`).toBeLessThan(5);
  // The sniff looks at no more than its window, however much is given.
  expect(quickest(() => looksSvg(Buffer.alloc(TEXT_DRAWN_MAX, '<!-- -->\n')))).toBeLessThan(5);
  // A note's stored type is bounded: past what a media type can be, it is no type at all.
  expect(decide('a.bin', 'text/' + 'x'.repeat(TYPE_MAX), Buffer.from('hi')).type).toBe('application/octet-stream');
  expect(decide('a.bin', 'text/' + 'x'.repeat(TYPE_MAX - 6), Buffer.from('hi')).drawing).toBe('text');
  // The bound is on the whole stored type: parameters past it do not make it a type again. With no type stored, the
  // name says (`a.png` is drawn as the PNG its bytes are); with no name to say either, it is not drawn.
  expect(decide('a', 'image/png;' + 'a'.repeat(100_000), PNG)).toMatchObject({ drawing: 'download', type: 'application/octet-stream', why: 'mismatch' });
  expect(decide('a.jpg', 'image/png;' + 'a'.repeat(100_000), PNG)).toMatchObject({ drawing: 'download', type: 'image/jpeg', why: 'mismatch' });
  expect(decide('a', 'image/png; charset=binary', PNG)).toMatchObject({ drawing: 'image', type: 'image/png' });
});

it('keeps at most FILE_KEEP_ENTRIES files, a miss counted as one, and sweeps those past their time', async () => {
  const f = fixture();
  let reads = 0;
  const files = boardFiles({ db: f.db, now: () => f.clock.now(), repository: async (_repo, _commit, path) => { reads++; return path === 'here.ts' ? { state: 'file', bytes: Buffer.from('here\n') } : { state: 'missing' }; } });
  // Spread over enough members that no one of them reaches their own share (FILE_KEEP_PER_MEMBER).
  const many = Math.ceil((FILE_KEEP_ENTRIES + 40) / FILE_KEEP_PER_MEMBER) + 1;
  f.db.insert(s.members).values(Array.from({ length: many }, (_, i) => ({ id: `m${i}`, role: 'owner' as const, joinedAt: '2026-11-28T18:00:00Z' }))).run();
  const alice = { kind: 'member' as const, id: 'alice' };
  for (let i = 0; i < FILE_KEEP_ENTRIES + 40; i++) expect(await files.describe({ kind: 'member', id: `m${i % many}` }, { change, path: `none/${'x'.repeat(200)}-${i}.ts` })).toBeNull();
  expect(files.kept().files).toBe(FILE_KEEP_ENTRIES);
  expect(files.kept().bytes).toBeGreaterThan(0);
  // A miss is kept, as a file is: asked again, GitHub is not asked again.
  await files.describe(alice, { change, path: `none/${'x'.repeat(200)}-${FILE_KEEP_ENTRIES + 39}.ts` });
  expect(reads).toBe(FILE_KEEP_ENTRIES + 40);
  f.clock.advance(FILE_KEEP_MS);
  await files.describe(alice, { change, path: 'here.ts' });
  expect(files.kept()).toEqual({ files: 1, bytes: 2 * JSON.stringify(['acme/app', head, 'here.ts']).length + 5 });
});

it('shares one GitHub limit with the pull brick\'s patches: at most two reads at once from both together', async () => {
  const f = fixture();
  f.db.insert(s.changeFiles).values({ change, path: 'src/pump.ts', additions: 1, deletions: 0 }).run();
  let running = 0, most = 0;
  const release: (() => void)[] = [];
  const held = <T>(value: T) => { running++; most = Math.max(most, running); return new Promise<T>(done => release.push(() => { running--; done(value); })); };
  const limit = limiter(2, 8);
  const files = boardFiles({ db: f.db, limit, repository: () => held({ state: 'missing' as const }) });
  const patches = changeFilePatches(f.db, () => held([]), Date.now, limit);
  const alice = { kind: 'member' as const, id: 'alice' };
  const asks = [files.describe(alice, { change, path: 'a.ts' }), patches.read(alice, change, 'src/pump.ts'), files.describe(alice, { change, path: 'b.ts' }), files.describe(alice, { change, path: 'c.ts' })];
  for (let turn = 0; turn < 20 && (running || release.length < 4); turn++) { await new Promise(go => setTimeout(go, 5)); release.shift()?.(); }
  await Promise.all(asks);
  expect([most, release.length]).toEqual([2, 0]);
});

it('answers the page\'s own sign-in cookie and a typed address, refuses a program token, and says a huge size as not known', async () => {
  const f = fixture();
  const cookie = 'c'.repeat(64), at = new Date(f.clock.now()).toISOString();
  f.db.insert(s.sessions).values({ id: hash(cookie), token: hash(alice), device: 'Browser', via: 'token', isAgent: false, issuedAt: at, seenAt: at, provedAt: at }).run();
  const viaCookie = (headers: Record<string, string> = {}) => f.root.http.request('/api/boards/file?' + new URLSearchParams({ ...note('shot.png'), as: 'image' }), { headers: { cookie: 'loom_ui=' + cookie, ...headers } });
  for (const headers of [{}, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }]) {
    const answer = await viaCookie(headers);
    expect([answer.status, Buffer.from(await answer.arrayBuffer()).equals(PNG)], JSON.stringify(headers)).toEqual([200, true]);
  }
  expect((await viaCookie({ 'sec-fetch-site': 'same-site' })).status).toBe(403);
  // HEAD is answered as GET is, with no body.
  const head_ = await f.root.http.request('/api/boards/file?' + new URLSearchParams({ ...note('shot.png'), as: 'image' }), { method: 'HEAD', headers: { authorization: 'Bearer ' + alice } });
  expect([head_.status, head_.headers.get('content-type'), (await head_.arrayBuffer()).byteLength]).toEqual([200, 'image/png', 0]);
  // A program token, however granted, is refused before the route: no program operation is `boards.file`.
  const issued = await f.root.http.request('/api/signin/program', { method: 'POST', headers: { authorization: 'Bearer ' + olive, 'content-type': 'application/json' },
    body: JSON.stringify({ member: 'olive', label: 'Fictional board reader', records: ['changes'], operations: [] }) });
  expect(issued.status).toBe(200);
  const program = ((await issued.json()) as { value: { token: string } }).value.token;
  for (const as of ['image', 'download']) expect((await f.get({ ...note('shot.png'), as }, program)).status, as).toBe(403);
  expect((await f.get({ change, path: 'src/pump.ts', as: 'download' }, program)).status).toBe(403);
  expect((await f.query({ change, path: 'src/pump.ts' }, program)).file ?? null).toBeNull();
  // A declared size past what a GraphQL Int holds is said as not known, not as an error.
  f.setFile(`${head}:huge.bin`, { status: 200, headers: { 'content-length': String(2 ** 31) }, body: 'x' });
  expect((await f.query({ change, path: 'huge.bin' }, alice))).toMatchObject({ errors: undefined, file: { why: 'large', bytes: null, download: false } });
  // Every byte outside RFC 8187's attr-char is encoded in the name beside.
  expect(dispositionName("it's (1)*!.md")).toBe(`attachment; filename="it_s _1___.md"; filename*=UTF-8''it%27s%20%281%29%2A%21.md`);
});

it('gives the side form only an excerpt the server bounds: its first lines within a few KiB', async () => {
  const f = fixture();
  const long = Array.from({ length: 500 }, (_, i) => `line ${i} ${'é'.repeat(30)}`).join('\n');
  f.attach('long.md', Buffer.from(long));
  f.attach('one-line.txt', Buffer.from('é'.repeat(TEXT_DRAWN_MAX / 4)));
  const ask = async (name: string, excerpt: boolean) => {
    const response = await f.root.http.request('/graphql', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + alice },
      body: JSON.stringify({ query: `{boardFile(agent:"art",note:${JSON.stringify(NOTE)},name:${JSON.stringify(name)},excerpt:${excerpt}){drawing text bytes}}` }) });
    return ((await response.json()) as { data: { boardFile: { drawing: string; text: string; bytes: number } } }).data.boardFile;
  };
  const whole = await ask('long.md', false), cut = await ask('long.md', true);
  expect(whole.text).toBe(long);
  expect([cut.drawing, cut.bytes, cut.text.split('\n').length <= EXCERPT_LINES + 1, Buffer.byteLength(cut.text) <= EXCERPT_BYTES, long.startsWith(cut.text)]).toEqual(['markdown', Buffer.byteLength(long), true, true, true]);
  const line = await ask('one-line.txt', true);
  expect([Buffer.byteLength(line.text) <= EXCERPT_BYTES, line.text.length > 0, /^é+$/.test(line.text)]).toEqual([true, true, true]);
  // The address takes no such key.
  expect((await f.get({ ...note('long.md'), excerpt: 'true', as: 'download' }, alice)).status).toBe(404);
});

it('never draws a .svg name, whatever its stored type or bytes say', async () => {
  for (const [stored, bytes] of [['image/png', PNG], ['text/plain', Buffer.from('hello')], [null, PNG], ['text/markdown', Buffer.from('# Pump')]] as const)
    expect(decide('x.svg', stored, bytes), String(stored)).toMatchObject({ drawing: 'download', why: 'svg', text: null });
  expect(decide('X.SVG', 'image/png', PNG)).toMatchObject({ drawing: 'download', why: 'svg' });
  expect(decide('x.svgz', 'image/png', PNG)).toMatchObject({ drawing: 'download', why: 'svg' });
  const f = fixture();
  f.attach('x.svg', PNG, 'image/png');
  expect((await f.query(note('x.svg'), alice)).file).toMatchObject({ drawing: 'download', why: 'svg', download: true });
  expect((await f.get({ ...note('x.svg'), as: 'image' }, alice)).status).toBe(404);
});

it('looks a name\'s extension up as its own key only: file.constructor and file.__proto__ are names like any other', async () => {
  for (const name of ['file.constructor', 'file.__proto__', 'file.toString', 'file.hasOwnProperty', 'file.valueOf'])
    expect(decide(name, null, Buffer.from('hello')), name).toEqual({ drawing: 'download', type: 'application/octet-stream', why: 'type', text: null });
  const f = fixture();
  f.attach('file.constructor', Buffer.from('hello'));
  f.attach('file.__proto__', Buffer.from('hello'));
  for (const name of ['file.constructor', 'file.__proto__']) {
    expect((await f.query(note(name), alice)).file, name).toMatchObject({ state: 'file', drawing: 'download', why: 'type', download: true });
    const download = await f.get({ ...note(name), as: 'download' }, alice);
    expect([download.status, await download.text()], name).toEqual([200, 'hello']);
  }
  // The address's own query keys are kept the same way: `__proto__` and `constructor` are refused keys, not lookups.
  for (const key of ['__proto__', 'constructor']) expect((await f.get({ ...note('shot.png'), [key]: 'x', as: 'image' }, alice)).status, key).toBe(404);
});

it('saves a download under its name with every hidden character marked, as the page draws it', () => {
  expect(dispositionName('invoice‮fdp.exe')).toBe(`attachment; filename="invoice_U_202E_fdp.exe"; filename*=UTF-8''invoice%5BU%2B202E%5Dfdp.exe`);
  expect(dispositionName('a​b­c\u{E0041}d.txt')).toBe(`attachment; filename="a_U_200B_b_U_00AD_c_U_E0041_d.txt"; filename*=UTF-8''a%5BU%2B200B%5Db%5BU%2B00AD%5Dc%5BU%2BE0041%5Dd.txt`);
  expect(dispositionName('plain.md')).toBe(`attachment; filename="plain.md"; filename*=UTF-8''plain.md`);
  // Default_Ignorable_Code_Point and the braille blank (round 3): neither the plain nor the encoded name keeps them.
  expect(dispositionName('a\u3164b')).toBe(`attachment; filename="a_U_3164_b"; filename*=UTF-8''a%5BU%2B3164%5Db`);
  expect(dispositionName('evil\uFE0F.exe')).toBe(`attachment; filename="evil_U_FE0F_.exe"; filename*=UTF-8''evil%5BU%2BFE0F%5D.exe`);
  for (const c of ['\u115f', '\u1160', '\u3164', '\uffa0', '\u2800', '\ufe00', '\ufe0f', '\u{e0100}', '\u{e01ef}', '\u{e0fff}'])
    expect(decodeURIComponent(dispositionName(`x${c}y`).split("''")[1]), c.codePointAt(0)!.toString(16)).not.toContain(c);
  // The list holds every character a single clean line refuses (core/line-name.ts), and the review's others besides.
  const missed: string[] = [];
  for (let point = 0; point <= 0xe0fff; point = point === 0xffff ? 0xe0000 : point + 1) {
    const c = String.fromCodePoint(point);
    if (point >= 0xd800 && point <= 0xdfff) continue;
    if ((!isCleanLine(c) || /\p{Default_Ignorable_Code_Point}/u.test(c)) && markHidden(c) === c) missed.push(point.toString(16));
  }
  expect(missed).toEqual([]);
  for (const c of ['\u00ad', '\u034f', '\u180e', '\u2028', '\u2029', '\ufff9', '\ufffb', '\u{e0000}', '\u{e0041}', '\u{e007f}', '\t', '\u0085'])
    expect(markHidden(c), c.codePointAt(0)!.toString(16)).toMatch(/^\[U\+[0-9A-F]{4,5}\]$/);
  for (const c of ['a', 'é', '中', '\u{1f600}', ' ']) expect(markHidden(c)).toBe(c);
});

it('puts the file address\'s guard headers on loom\'s own answers too: a program token\'s 403, an error\'s 503 and the 503 while closing', async () => {
  const f = fixture();
  const guarded = (answer: Response) => Object.fromEntries(Object.keys(FILE_GUARD_HEADERS).map(name => [name, answer.headers.get(name)]));
  const issued = await f.root.http.request('/api/signin/program', { method: 'POST', headers: { authorization: 'Bearer ' + olive, 'content-type': 'application/json' },
    body: JSON.stringify({ member: 'olive', label: 'Fictional board reader', records: ['changes'], operations: [] }) });
  const program = ((await issued.json()) as { value: { token: string } }).value.token;
  const refused = await f.get({ ...note('shot.png'), as: 'image' }, program);
  expect([refused.status, guarded(refused)]).toEqual([403, FILE_GUARD_HEADERS]);
  // An error the route does not catch is answered by onError, and still carries them.
  const fault = vi.spyOn(fileSource, 'safeParse').mockImplementationOnce(() => { throw new Error('fictional fault'); });
  const failed = await f.get({ ...note('shot.png'), as: 'image' }, alice);
  expect(fault).toHaveBeenCalled();
  fault.mockRestore();
  expect([failed.status, ((await failed.json()) as { code: string }).code, guarded(failed)]).toEqual([503, 'unavailable', FILE_GUARD_HEADERS]);
  // The place the failed answer took is given back.
  for (let i = 0; i < FILE_ANSWERS_PER_MEMBER + 1; i++) expect((await (await f.get({ ...note('shot.png'), as: 'image' }, alice)).arrayBuffer()).byteLength).toBe(PNG.byteLength);
  // Another path keeps loom's own headers only: the guard is this address's.
  expect((await f.root.http.request('/api/nothing/here', { headers: { authorization: 'Bearer ' + alice } })).headers.get('content-security-policy')).toBeNull();
  const closed = f.root.close();
  const closing = await f.get({ ...note('shot.png'), as: 'image' }, alice);
  expect([closing.status, guarded(closing)]).toEqual([503, FILE_GUARD_HEADERS]);
  await closed;
});

it('cancels a GitHub read whole at its time, the credential\'s wait included: nothing is sent after, and never more than two at once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  f.db.insert(s.changeFiles).values({ change, path: 'src/pump.ts', additions: 1, deletions: 0 }).run();
  // The credential: slow for the first three reads (it resolves only when told, long after their time), at once after.
  const slow: (() => void)[] = [];
  let asked = 0;
  const secrets = { resolveGitHub: (_owner: string) => (asked++ < 3 ? new Promise<string>(done => slow.push(() => done('forge'))) : Promise.resolve('forge')),
    withValue: async <T>(_reference: string, use: (token: string) => Promise<T>) => use(GITHUB_TOKEN) };
  let running = 0, most = 0;
  const sent: string[] = [], release: (() => void)[] = [];
  const request = vi.fn<typeof fetch>(async (url, init) => {
    sent.push(new URL(String(url)).pathname); running++; most = Math.max(most, running);
    return new Promise<Response>((done, fail) => {
      init?.signal?.addEventListener('abort', () => { running--; fail(new Error('aborted')); }, { once: true });
      release.push(() => { running--; done(new Response('ok\n', { status: 200 })); });
    });
  });
  const limit = limiter(2, 8);
  const files = boardFiles({ db: f.db, limit, repository: githubFileReader(secrets, request) });
  const patches = changeFilePatches(f.db, githubListingReader(secrets, request), Date.now, limit);
  const alice_ = { kind: 'member' as const, id: 'alice' };
  const late = [files.describe(alice_, { change, path: 'slow/a.ts' }), patches.read(alice_, change, 'src/pump.ts')];
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS + 1);
  expect((await Promise.all(late)).map(got => got && ('state' in got ? got.state : 'patch' in got ? 'patch' : got))).toEqual(['unavailable', expect.anything()]);
  // Their callers are answered, but both reads still wait on their credential: they keep their places. A third slow
  // one waits for a place and does not start (its credential is not asked), and its caller is answered at 20 s.
  expect(asked).toBe(2);
  const third = files.describe(alice_, { change, path: 'slow/c.ts' });
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS + 1);
  expect([(await third)?.state, asked, running, sent]).toEqual(['unavailable', 2, 0, []]);
  // The first two credentials arrive: those reads see their abort and stop, sending nothing, and give their places up.
  // The third, still waiting, takes one; its slow credential is asked, and it times out in its turn.
  for (const go of slow.splice(0)) go();
  await vi.advanceTimersByTimeAsync(1);
  expect([asked, running, sent]).toEqual([3, 0, []]);
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS + 1);
  for (const go of slow.splice(0)) go();
  await vi.advanceTimersByTimeAsync(1);
  // Two quick ones now hold both places with a request each; a third waits for a place.
  const quick = [files.describe(alice_, { change, path: 'quick/a.ts' }), files.describe(alice_, { change, path: 'quick/b.ts' })];
  await vi.advanceTimersByTimeAsync(1);
  expect(running).toBe(2);
  // Another member's: alice has her two (GITHUB_READS_PER_MEMBER), so a third of hers would be refused at once.
  const waiting = files.describe({ kind: 'member', id: 'olive' }, { change, path: 'quick/c.ts' });
  await vi.advanceTimersByTimeAsync(1);
  expect([running, sent.some(path => path.includes('slow') || path.includes('/pulls/'))]).toEqual([2, false]);
  for (let turn = 0; turn < 10 && release.length; turn++) { release.shift()!(); await vi.advanceTimersByTimeAsync(1); }
  expect((await Promise.all([...quick, waiting])).map(got => got?.state)).toEqual(['file', 'file', 'file']);
  expect([most, sent.length, sent.every(path => path.includes('/quick/'))]).toEqual([2, 3, true]);
});

it('serves a note\'s file from disk a chunk at a time, after checking all of it, and a pull request\'s kept bytes without a copy', async () => {
  const f = fixture();
  const big = Buffer.alloc(3 * FILE_CHUNK_BYTES + 17);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  f.attach('big.bin', big);
  const open = f.notes.fileOpen(NOTE, 'big.bin', 10)!;
  expect([open.size, open.head]).toEqual([big.length, big.subarray(0, 10)]);
  const parts: Uint8Array[] = [];
  for await (const part of open.stream()) parts.push(part);
  expect([parts.every(part => part.byteLength <= FILE_CHUNK_BYTES), Buffer.concat(parts).equals(big)]).toEqual([true, true]);
  // A blob cut short while it is streamed ends the stream in an error, never in fewer bytes said to be whole.
  const cut = f.notes.fileOpen(NOTE, 'big.bin', 0)!;
  truncateSync(f.notes.filePath(NOTE, 'big.bin')!, FILE_CHUNK_BYTES);
  await expect((async () => { for await (const _ of cut.stream()) { /* read on */ } })()).rejects.toThrow('changed while reading');
  // A blob that no longer matches its manifest is not opened at all.
  expect(() => f.notes.fileOpen(NOTE, 'big.bin', 0)).toThrow('differs from its manifest');
  const kept = Buffer.concat([Buffer.from('const pump = 1;\n'), Buffer.alloc(2 * FILE_CHUNK_BYTES, 'x')]);
  const files = boardFiles({ db: f.db, repository: async () => ({ state: 'file', bytes: kept }) });
  const alice_ = { kind: 'member' as const, id: 'alice' };
  for (let i = 0; i < 2; i++) {
    expect((await files.describe(alice_, { change, path: 'src/pump.ts' }))?.drawing).toBe('text');
    const got = (await files.get(alice_, { change, path: 'src/pump.ts' }))!;
    const reader = got.body!.stream().getReader(), first = (await reader.read()).value!;
    // A view onto the kept bytes, not a copy of them, and the kept bytes are never cleared by a read.
    expect([first.buffer === kept.buffer, first.byteLength <= FILE_CHUNK_BYTES, kept.subarray(0, 4).toString()]).toEqual([true, true, 'cons']);
    await reader.cancel();
  }
});

it('answers at most four files at once for one member and sixteen in all, each place given back when its answer ends, fails or is dropped', async () => {
  const f = fixture();
  let opened = 0, closed = 0;
  const note_ = (_viewer: unknown, _agent: string, _note: string, name: string): NoteFileOpen => {
    opened++;
    let shut = false;
    const close = () => { if (!shut) { shut = true; closed++; } };
    return { type: null, size: 3, head: Buffer.from('abc'), close, stream: () => new ReadableStream<Uint8Array>({
      pull(controller) { if (name === 'broken.bin') { close(); controller.error(new Error('fictional disk fault')); } else { close(); controller.enqueue(new Uint8Array([97, 98, 99])); controller.close(); } },
      cancel() { close(); },
    }, { highWaterMark: 0 }) };
  };
  const service = boardFiles({ db: f.db, note: note_ });
  const route = boardFileRoute(service, request => ({ viewer: { kind: 'member', id: request.headers.get('x-who')! }, valid: () => true }), () => true);
  let ended = new AbortController();
  const app = new Hono();
  app.get('/f', c => route(c, ended.signal));
  const ask = (who: string, name = 'pump.bin', init: RequestInit = {}) =>
    app.request('/f?' + new URLSearchParams({ agent: 'art', note: NOTE, name, as: 'download' }), { ...init, headers: { 'x-who': who } });
  const busy = async (answer: Response) => [answer.status, ((await answer.json()) as { message: string }).message, answer.headers.get('x-content-type-options')];
  // One member: four answers not yet read hold four places; a fifth is refused with words saying why.
  const held = await Promise.all(Array.from({ length: FILE_ANSWERS_PER_MEMBER }, () => ask('m0')));
  expect(held.map(answer => answer.status)).toEqual([200, 200, 200, 200]);
  expect(await busy(await ask('m0'))).toEqual([503, BUSY_WORDS, 'nosniff']);
  // HEAD holds nothing and opens nothing it would drop.
  const before = opened - closed;
  expect((await app.request('/f?' + new URLSearchParams({ agent: 'art', note: NOTE, name: 'pump.bin', as: 'download' }), { method: 'HEAD', headers: { 'x-who': 'm1' } })).status).toBe(200);
  expect(opened - closed).toBe(before);
  // Three more members fill all sixteen; a fifth member, with none of its own, is refused too.
  const others = await Promise.all(['m1', 'm2', 'm3'].flatMap(who => Array.from({ length: FILE_ANSWERS_PER_MEMBER }, () => ask(who))));
  expect(others.every(answer => answer.status === 200)).toBe(true);
  expect(FILE_ANSWERS_PER_MEMBER * 4).toBe(FILE_ANSWERS_MAX);
  expect(await busy(await ask('m4'))).toEqual([503, BUSY_WORDS, 'nosniff']);
  // Read to its end: a place is given back.
  expect(await held[0].text()).toBe('abc');
  const next = await ask('m4');
  expect(next.status).toBe(200);
  expect((await ask('m5')).status).toBe(503);
  // The reader drops it (its browser goes away): given back.
  await held[1].body!.cancel();
  const failing = await ask('m5', 'broken.bin');
  expect(failing.status).toBe(200);
  expect((await ask('m6')).status).toBe(503);
  // It fails while being sent: given back.
  await expect(failing.text()).rejects.toThrow();
  const aborting = new AbortController();
  const dropped = await ask('m6', 'pump.bin', { signal: aborting.signal });
  expect([dropped.status, (await ask('m7')).status]).toEqual([200, 503]);
  // The request is aborted before anything is read: given back.
  aborting.abort();
  const last = await ask('m7');
  expect(last.status).toBe(200);
  // Loom closing ends every answer still open: all sixteen given back, every file closed.
  ended.abort();
  expect(closed).toBe(opened);
  ended = new AbortController();
  const again = await Promise.all(['m8', 'm9', 'm10', 'm11'].flatMap(who => Array.from({ length: FILE_ANSWERS_PER_MEMBER }, () => ask(who))));
  expect([again.every(answer => answer.status === 200), (await ask('m12')).status, opened - closed]).toEqual([true, 503, FILE_ANSWERS_MAX]);
  ended.abort();
  expect(closed).toBe(opened);
});

it('holds a GitHub place until the read itself has stopped: a read that ignores its abort keeps it, for file reads and patches alike', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const limit = limiter(1, 8), started: string[] = [], stop: Record<string, () => void> = {};
  // A read that never looks at its signal: it ends only when told.
  const deaf = (name: string) => () => { started.push(name); return new Promise<string>(done => { stop[name] = () => done(name); }); };
  const a = limitedRead(limit, deaf('a')), b = limitedRead(limit, deaf('b'));
  const failed = a.catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS + 1);
  // A's caller is answered at its time, but A still runs: B has not started.
  expect([await failed, started]).toEqual(['GitHub read too slow', ['a']]);
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS * 3);
  expect(started).toEqual(['a']);
  stop.a();
  await vi.advanceTimersByTimeAsync(1);
  expect(started).toEqual(['a', 'b']);
  stop.b();
  expect(await b).toBe('b');
  // The pull brick's patches use the same read: a patch read deaf to its abort holds the place from a file read too.
  const f = fixture();
  f.db.insert(s.changeFiles).values({ change, path: 'src/pump.ts', additions: 1, deletions: 0 }).run();
  const shared = limiter(1, 8);
  let fileStarted = false, endPatch = () => {};
  const patches = changeFilePatches(f.db, () => new Promise(done => { endPatch = () => done([]); }), Date.now, shared);
  const files = boardFiles({ db: f.db, limit: shared, repository: async () => { fileStarted = true; return { state: 'missing' }; } });
  const alice_ = { kind: 'member' as const, id: 'alice' };
  const patch = patches.read(alice_, change, 'src/pump.ts');
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS + 1);
  expect((await patch)?.state).toBe('unavailable');
  const file = files.describe(alice_, { change, path: 'x.ts' });
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS);
  expect(fileStarted).toBe(false);
  endPatch();
  await vi.advanceTimersByTimeAsync(1);
  expect(fileStarted).toBe(true);
  await file;
});

it('lets one member have at most two GitHub file reads running or waiting, counted until each has stopped, beside the shared limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  const asked: string[] = [], release: (() => void)[] = [];
  // Reads deaf to their abort, ended when told.
  const files = boardFiles({ db: f.db, limit: limiter(2, 8), repository: (_repo, _commit, path) => { asked.push(path); return new Promise(done => release.push(() => done({ state: 'missing' }))); } });
  const alice_ = { kind: 'member' as const, id: 'alice' }, olive_ = { kind: 'member' as const, id: 'olive' };
  expect(GITHUB_READS_PER_MEMBER).toBe(2);
  const mine = [files.describe(alice_, { change, path: 'a.ts' }), files.describe(alice_, { change, path: 'b.ts' })];
  await vi.advanceTimersByTimeAsync(1);
  // Her third is unavailable at once, sends nothing and is not kept; asking a file already being read joins it, free.
  expect((await files.describe(alice_, { change, path: 'c.ts' }))?.state).toBe('unavailable');
  const joined = files.describe(alice_, { change, path: 'a.ts' });
  await vi.advanceTimersByTimeAsync(1);
  expect([asked, files.of('alice'), files.kept().files]).toEqual([['a.ts', 'b.ts'], { files: 0, reads: 2 }, 0]);
  // Another member is not refused: they wait for the shared limit.
  const theirs = files.describe(olive_, { change, path: 'd.ts' });
  // Past their time her callers are answered, but the reads still run: they still count against her.
  await vi.advanceTimersByTimeAsync(GITHUB_PLACE_MS + 1);
  expect((await Promise.all([...mine, joined])).map(got => got?.state)).toEqual(['unavailable', 'unavailable', 'unavailable']);
  expect([files.of('alice').reads, (await files.describe(alice_, { change, path: 'e.ts' }))?.state, asked]).toEqual([2, 'unavailable', ['a.ts', 'b.ts']]);
  // They stop: her count is given back, and olive's read takes a place.
  release.shift()!(); release.shift()!();
  await vi.advanceTimersByTimeAsync(1);
  expect([files.of('alice').reads, files.of('olive').reads, asked]).toEqual([0, 1, ['a.ts', 'b.ts', 'd.ts']]);
  release.shift()!();
  await vi.advanceTimersByTimeAsync(1);
  await theirs;
  expect(files.of('olive').reads).toBe(0);
});

it('counts HEAD and as=image GitHub reads against the same per-member bound', async () => {
  const f = fixture();
  const asked: string[] = [], release: (() => void)[] = [];
  const service = boardFiles({ db: f.db, limit: limiter(2, 8), repository: (_repo, _commit, path) => { asked.push(path); return new Promise(done => release.push(() => done({ state: 'file', bytes: PNG }))); } });
  const route = boardFileRoute(service, request => ({ viewer: { kind: 'member', id: request.headers.get('x-who')! }, valid: () => true }), () => true);
  const app = new Hono();
  app.get('/f', c => route(c));
  const ask = (path: string, as: string, method = 'GET', who = 'alice') => app.request('/f?' + new URLSearchParams({ change, path: `docs/${path}`, as }), { method, headers: { 'x-who': who } });
  const tick = () => new Promise(go => setTimeout(go, 5));
  // A HEAD and an image ask hold both of her reads.
  const first = [ask('a.png', 'download', 'HEAD'), ask('b.png', 'image')];
  await tick();
  expect(service.of('alice').reads).toBe(2);
  // A third of either kind is 503 at once and asks GitHub nothing.
  for (const [path, as, method] of [['c.png', 'image', 'GET'], ['d.png', 'download', 'HEAD']] as const) {
    const answer = await ask(path, as, method);
    expect([answer.status, method === 'HEAD' ? null : ((await answer.json()) as { message: string }).message], path).toEqual([503, method === 'HEAD' ? null : 'File unavailable']);
  }
  expect(asked).toEqual(['docs/a.png', 'docs/b.png']);
  for (const go of release.splice(0)) go();
  expect((await Promise.all(first)).map(answer => answer.status)).toEqual([200, 200]);
  expect(service.of('alice').reads).toBe(0);
});

it('keeps at most 64 files for one member, dropping their own oldest, never another member\'s', async () => {
  const f = fixture();
  let reads = 0;
  const files = boardFiles({ db: f.db, now: () => f.clock.now(), repository: async () => { reads++; return { state: 'missing' }; } });
  const alice_ = { kind: 'member' as const, id: 'alice' }, olive_ = { kind: 'member' as const, id: 'olive' };
  for (let i = 0; i < 5; i++) await files.describe(olive_, { change, path: `olive/${i}.ts` });
  for (let i = 0; i < FILE_KEEP_PER_MEMBER + 30; i++) await files.describe(alice_, { change, path: `alice/${i}.ts` });
  expect([files.of('alice').files, files.of('olive').files, files.kept().files]).toEqual([FILE_KEEP_PER_MEMBER, 5, FILE_KEEP_PER_MEMBER + 5]);
  // Olive's are all still kept (asked again, GitHub is not asked); alice's oldest are gone, her newest kept.
  const before = reads;
  for (let i = 0; i < 5; i++) await files.describe(olive_, { change, path: `olive/${i}.ts` });
  await files.describe(alice_, { change, path: `alice/${FILE_KEEP_PER_MEMBER + 29}.ts` });
  expect(reads).toBe(before);
  await files.describe(alice_, { change, path: 'alice/0.ts' });
  expect(reads).toBe(before + 1);
});

it('keeps at most 8 MiB for one member: their own oldest go first, and a member within their share keeps theirs', async () => {
  const f = fixture();
  let reads = 0;
  const MiB = 1024 * 1024;
  // Every path is a 3 MiB file, so a member's share (8 MiB) holds two of them.
  const files = boardFiles({ db: f.db, now: () => f.clock.now(), repository: async () => { reads++; return { state: "file", bytes: Buffer.alloc(3 * MiB) }; } });
  const alice_ = { kind: 'member' as const, id: 'alice' }, olive_ = { kind: 'member' as const, id: 'olive' };
  expect(FILE_KEEP_BYTES_PER_MEMBER).toBe(8 * MiB);
  await files.describe(olive_, { change, path: 'olive/0.bin' });
  // Alice asks for twelve large files, past the whole keep's 32 MiB if they all stayed.
  for (let i = 0; i < 12; i++) await files.describe(alice_, { change, path: `alice/${i}.bin` });
  expect(files.of('alice').files).toBe(2);
  expect(files.bytesOf('alice')).toBeLessThanOrEqual(FILE_KEEP_BYTES_PER_MEMBER);
  expect(files.of('olive').files).toBe(1);
  // Olive's is still kept: asked again, GitHub is not asked.
  const before = reads;
  await files.describe(olive_, { change, path: 'olive/0.bin' });
  expect(reads).toBe(before);
});

it('past the keep\'s 32 MiB, the member holding the most bytes gives up their oldest first', async () => {
  const f = fixture();
  const MiB = 1024 * 1024;
  const size = new Map<string, number>();
  const files = boardFiles({ db: f.db, now: () => f.clock.now(), repository: async (_r: string, _c: string, path: string) => ({ state: "file" as const, bytes: Buffer.alloc(size.get(path) ?? MiB) }) });
  // Six members hold 5 MiB each (30 MiB); a seventh asks for 4 MiB, past 32 MiB in all.
  const members = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'];
  // Members who see the change as alice does, through the project.
  for (const id of [...members, 'late']) {
    f.db.insert(s.members).values({ id, role: 'member', joinedAt: new Date(f.clock.now()).toISOString() }).run();
    f.db.insert(s.projectMembers).values({ project: 'pond', member: id }).run();
  }
  for (const m of members) { size.set(`${m}.bin`, 5 * MiB); await files.describe({ kind: 'member', id: m }, { change, path: `${m}.bin` }); }
  size.set('small.bin', MiB); await files.describe({ kind: 'member', id: 'm0' }, { change, path: 'small.bin' });
  expect(files.bytesOf('m0')).toBeGreaterThan(6 * MiB - 1024);
  size.set('late.bin', 4 * MiB); await files.describe({ kind: 'member', id: 'late' }, { change, path: 'late.bin' });
  // m0, the largest holder, gave up its oldest; every other member still holds theirs.
  expect(files.of('m0').files).toBe(1);
  for (const m of members.slice(1)) expect(files.of(m).files, m).toBe(1);
  expect(files.of('late').files).toBe(1);
  expect(files.kept().bytes).toBeLessThanOrEqual(32 * MiB);
});

it('answers at most eight boardFile fields in one document: the ninth is null with an error and reads nothing', async () => {
  const f = fixture();
  const path = f.notes.filePath(NOTE, 'readme.md')!;
  const ask = (count: number, at: string) => f.root.http.request('/graphql', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + alice },
    body: JSON.stringify({ query: `{${Array.from({ length: count }, (_, i) => `f${i}:boardFile(agent:"art",note:${JSON.stringify(NOTE)},name:${JSON.stringify(at)}){state}`).join(' ')}}` }) })
    .then(response => response.json() as Promise<{ data: Record<string, { state: string } | null>; errors?: { message: string; path: string[] }[] }>);
  expect(BOARD_FILES_PER_DOCUMENT).toBe(8);
  const nine = await ask(9, 'readme.md');
  expect(Object.values(nine.data).filter(Boolean).map(got => got!.state)).toEqual(Array(8).fill('file'));
  expect(nine.errors?.map(error => error.message)).toEqual([TOO_MANY_WORDS]);
  expect(Object.values(nine.data).filter(got => got === null)).toHaveLength(1);
  // The ninth opens nothing: a file made unreadable now would fail eight reads of a document, never a ninth.
  rmSync(path);
  const after = await ask(12, 'readme.md');
  expect([Object.values(after.data).filter(got => got?.state === 'unavailable').length, after.errors?.filter(error => error.message === TOO_MANY_WORDS).length]).toEqual([8, 4]);
  // The bound is per document: a new one is answered again.
  expect(Object.keys((await ask(8, 'pump.ts')).data)).toHaveLength(8);
});

it('hashes a note\'s file once and remembers it by size and time: a second describe reads only its head, a changed time or size hashes again', async () => {
  const f = fixture();
  const path = f.notes.filePath(NOTE, 'pump.ts')!, text = 'export const pump = 1;\nexport const twice = 2;\n';
  utimesSync(path, 1_000_000_000, 1_000_000_000);
  const words = async () => { const { file } = await f.query(note('pump.ts'), alice) as { file: { state: string; text: string | null } }; return [file.state, file.text]; };
  expect(await words()).toEqual(['file', text]);
  // The same size and time, its bytes changed in place: not hashed again, so the changed head is drawn (the trade
  // this makes, docs/accepted-tradeoffs.md). Had it been hashed, it would be refused.
  writeFileSync(path, text.replace('1', '9'));
  utimesSync(path, 1_000_000_000, 1_000_000_000);
  expect(await words()).toEqual(['file', text.replace('1', '9')]);
  // Its time changed: hashed again, and refused.
  utimesSync(path, 1_000_000_100, 1_000_000_100);
  expect((await words())[0]).toBe('unavailable');
  // Put right with a new time: hashed again, and drawn.
  writeFileSync(path, text);
  utimesSync(path, 1_000_000_200, 1_000_000_200);
  expect(await words()).toEqual(['file', text]);
  // Its size changed, the time set back to what was remembered: not trusted, refused.
  writeFileSync(path, text + 'x');
  utimesSync(path, 1_000_000_200, 1_000_000_200);
  expect((await words())[0]).toBe('unavailable');
});
