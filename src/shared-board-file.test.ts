/** The `file` brick's reads (docs/specs/boards.md, "The file brick"): `boardFile` and `GET /api/boards/file`, over
 * the real root, door, credential path and note store, with GitHub faked: no network. People, notes and code are
 * fictional. */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeClock } from './core/clock.js';
import { createDataSchema } from './core/data/database.js';
import { OUTSIDE_READ } from './core/data/outside-read.js';
import * as s from './core/data/schema.js';
import { Notes } from './notes.js';
import { sharedRoot } from './shared-root.js';
import { sharedWeb } from './shared-web.js';
import { UNAVAILABLE_KEEP_MS } from './pieces/changes/file-patch.js';
import { githubFileReader, REPOSITORY_FILE_MAX } from './pieces/changes/github-file.js';
import { boardFileFields, boardFiles, dispositionName, FILE_KEEP_MS } from './pieces/files/board-file.js';
import { IMAGE_DRAWN_MAX, TEXT_DRAWN_MAX } from './pieces/files/drawing.js';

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
  return { db, clock, root, request, query, get, attach, setFile: (key: string, value: (typeof files)[string]) => { files = { ...files, [key]: value }; } };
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
  }
  // Only an image drawn as one is served as an image.
  for (const name of ['page.html', 'drawing.svg', 'readme.md']) expect((await f.get({ ...note(name), as: 'image' }, alice)).status, name).toBe(404);
  expect(dispositionName('pump "v2"\r\n.png')).toBe(`attachment; filename="pump _v2___.png"; filename*=UTF-8''pump%20%22v2%22%0D%0A.png`);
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

it('reads a repository\'s file at a commit only for a member who sees a change of that repository', async () => {
  const f = fixture();
  const at = { repository: 'acme/app', commit: other, path: 'src/pump.ts' };
  expect((await f.query(at, alice)).file).toMatchObject({ drawing: 'text', text: 'const pump = 0;\n' });
  for (const token of [bob, mark]) expect((await f.query(at, token)).file, token).toBeNull();
  expect((await f.query({ ...at, repository: 'acme/other' }, olive)).file).toBeNull();
  expect(f.request).toHaveBeenCalledTimes(1);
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
