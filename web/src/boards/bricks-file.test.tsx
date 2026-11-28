/** The `file` brick (docs/specs/boards.md, "The file brick"): what it asks, each drawing, the renderer's restrictions
 * on a markdown file, and the one line for a missing file and a refused one. The data hook is a fake. */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer does not ship declarations.
import { act, create } from 'react-test-renderer';

const feed = vi.hoisted(() => vi.fn());
const once = vi.hoisted(() => vi.fn());
vi.mock('../data/graphql', () => ({ useDataQuery: feed, useDataOnce: once }));
import { brickView, loadBricks, type Params } from './bricks';
import { githubHref, missingWords, notServedWords, sizeWords, unavailableWords, whyWords } from './bricks-file';
import type { Form } from './layout';

await loadBricks();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Node = { type: string; props: Record<string, any>; children: (Node | string)[]; findAll(match: (node: Node) => boolean): Node[]; findAllByType(type: string): Node[] };
let tree: { root: Node; unmount(): void } | undefined;
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; feed.mockReset(); once.mockReset(); });
const said = (node: Node): string => node.children.map((child) => (typeof child === 'string' ? child : said(child))).join('');
const note = { agent: 'art', note: 'shots/2026-11-28', name: 'board.png' };
const file = (over: object = {}) => ({ state: 'file', name: 'board.png', drawing: 'image', type: 'image/png', why: null, text: null, bytes: 48_213, download: true, ...over });
const answer = (value: unknown, status = 'live') => once.mockImplementation(() => (status === 'live' ? { status, data: { file: value } } : { status }));
async function draw(form: Form, params: Params = note) {
  await act(async () => { tree?.unmount(); tree = create(h(brickView('file').Body, { params, form, act: vi.fn(), raise: vi.fn() })); });
}
const text = () => tree!.root.findAll((n) => typeof n.type === 'string' && n.type === 'p' || n.type === 'pre').map(said).join(' | ');

it('asks the server once, with only the parameters the brick holds, and asks nothing for a brick that names no file', async () => {
  answer(file());
  await draw('side');
  expect(once).toHaveBeenCalled();
  const [query, variables, options] = once.mock.calls[0];
  expect(query).toContain('file:boardFile(agent:$agent,note:$note,name:$name,change:$change,repository:$repository,commit:$commit,path:$path)');
  expect([variables, options]).toEqual([note, { pause: false }]);
  expect(feed).not.toHaveBeenCalled();
  once.mockReset(); answer(null);
  await draw('side', {});
  expect(once.mock.calls[0].slice(1)).toEqual([{}, { pause: true }]);
  expect(text()).toBe(missingWords);
});

it('says the same quiet line for a file that is not there and for one the member may not read, and another when it cannot be read', async () => {
  answer(null);
  for (const form of ['primary', 'side', 'compact'] as const) { await draw(form); expect(text(), form).toBe(missingWords); }
  await draw('primary', { change: 'github:acme/app#7', path: 'src/none.ts' });
  expect(text()).toBe(missingWords);
  answer(undefined, 'offline');
  await draw('primary');
  expect(text()).toBe(unavailableWords);
  answer(file({ state: 'unavailable', drawing: null, type: null, bytes: null, download: false }));
  await draw('side');
  expect(text()).toContain(unavailableWords);
});

it('draws an image from loom\'s own address: fitted, pressed to full size and back; a thumbnail small; its name folded', async () => {
  answer(file());
  await draw('primary');
  const img = () => tree!.root.findAllByType('img')[0];
  expect(img().props.src).toBe('/api/boards/file?agent=art&note=shots%2F2026-11-28&name=board.png&as=image');
  expect(img().props.alt).toBe('board.png');
  const button = () => tree!.root.findAll((n) => n.props.className === 'board-file-picture')[0];
  expect([button().type, button().props['data-size'], button().props['aria-pressed']]).toEqual(['button', 'fit', false]);
  await act(async () => button().props.onClick());
  expect([button().props['data-size'], button().props['aria-pressed'], button().props['aria-label']]).toEqual(['full', true, 'Fit board.png to the brick']);
  await act(async () => button().props.onClick());
  expect(button().props['data-size']).toBe('fit');
  const download = tree!.root.findAll((n) => n.type === 'a')[0];
  expect([download.props.href, download.props.download, said(download)]).toEqual(['/api/boards/file?agent=art&note=shots%2F2026-11-28&name=board.png&as=download', 'board.png', 'Download']);
  await draw('side');
  expect([button().type, button().props['data-size']]).toEqual(['div', 'thumb']);
  await draw('compact');
  expect(tree!.root.findAllByType('img')).toEqual([]);
  expect(text()).toBe('board.png');
  // An image that fails to load says so and draws nothing else in its place.
  await draw('primary');
  await act(async () => img().props.onError());
  expect(tree!.root.findAllByType('img')).toEqual([]);
});

it('draws markdown with the chat\'s renderer and its restrictions: no raw HTML, no script, no images, no javascript: links', async () => {
  const words = ['# Pump', 'It runs **twice**.', '<script>alert(1)</script>', '<img src="https://evil.example/x.png" onerror="alert(1)">',
    '![remote](https://evil.example/pixel.png)', '[harm](javascript:alert(1)) and [data](data:text/html,hi) and [ok](https://example.com/pump)', '<iframe src="https://evil.example"></iframe>'].join('\n\n');
  answer(file({ name: 'readme.md', drawing: 'markdown', type: 'text/markdown', text: words }));
  await draw('primary', { ...note, name: 'readme.md' });
  for (const element of ['script', 'img', 'iframe']) expect(tree!.root.findAllByType(element), element).toEqual([]);
  expect(said(tree!.root.findAllByType('h1')[0])).toBe('Pump');
  expect(said(tree!.root.findAllByType('strong')[0])).toBe('twice');
  const hrefs = tree!.root.findAllByType('a').map((a) => [said(a), a.props.href]);
  expect(hrefs).toEqual([['harm', ''], ['data', ''], ['ok', 'https://example.com/pump'], ['Download', expect.stringContaining('as=download')]]);
  expect(tree!.root.findAll((n) => n.props.dangerouslySetInnerHTML !== undefined)).toEqual([]);
  // Small: its first lines, faded; folded: its name.
  await draw('side', { ...note, name: 'readme.md' });
  expect(tree!.root.findAll((n) => n.props.className === 'board-excerpt')).toHaveLength(1);
  await draw('compact', { ...note, name: 'readme.md' });
  expect(text()).toBe('readme.md');
});

it('draws text and code as plain text, a numbered line to a span, markup included as its words; small, its first lines', async () => {
  const source = Array.from({ length: 30 }, (_, i) => (i === 2 ? '<b onclick="x()">not bold</b>' : `const line${i} = ${i};`)).join('\n') + '\n';
  answer(file({ name: 'pump.ts', drawing: 'text', type: 'text/plain', text: source }));
  await draw('primary', { change: 'github:acme/app#7', path: 'src/pump.ts' });
  const lines = tree!.root.findAll((n) => n.props.className === 'board-file-line');
  expect(lines).toHaveLength(30);
  expect(said(lines[2])).toBe('<b onclick="x()">not bold</b>\n');
  expect(tree!.root.findAllByType('b')).toEqual([]);
  const pre = tree!.root.findAllByType('pre')[0];
  expect([pre.props.className, pre.props.role, pre.props['aria-label']]).toEqual(['board-file-text', 'region', 'Text of pump.ts']);
  expect(said(tree!.root.findAll((n) => n.props.className === 'board-meta')[0])).toBe('text/plain' + sizeWords(48_213));
  expect(brickView('file').sub({ change: 'github:acme/app#7', path: 'src/pump.ts' })).toBe('acme/app#7');
  await draw('side', { change: 'github:acme/app#7', path: 'src/pump.ts' });
  expect(tree!.root.findAll((n) => n.props.className === 'board-file-line')).toHaveLength(12);
});

it('draws anything else as its name, type, size and why, with a download where loom serves one', async () => {
  for (const why of ['large', 'svg', 'mismatch', 'binary', 'type'] as const) {
    answer(file({ name: 'thing.svg', drawing: 'download', type: 'image/svg+xml', why, bytes: 6 * 1024 * 1024 }));
    await draw('primary', { ...note, name: 'thing.svg' });
    expect(tree!.root.findAllByType('img'), why).toEqual([]);
    expect(text(), why).toContain(whyWords[why]);
    expect(said(tree!.root.findAllByType('dl')[0]), why).toContain('image/svg+xml');
    expect(tree!.root.findAllByType('a').map((a) => a.props.href), why).toEqual(['/api/boards/file?agent=art&note=shots%2F2026-11-28&name=thing.svg&as=download']);
  }
  answer(file({ name: 'model.bin', drawing: 'download', type: 'application/octet-stream', why: 'large', bytes: null, download: false }));
  await draw('primary', { repository: 'acme/app', commit: 'c'.repeat(40), path: 'model.bin' });
  expect(text()).toContain(notServedWords);
  // Not brought: no download, and a link to the file on GitHub in a new tab.
  expect(tree!.root.findAllByType('a').map((a) => [a.props.href, a.props.target, a.props.rel, said(a)]))
    .toEqual([[`https://github.com/acme/app/blob/${'c'.repeat(40)}/model.bin`, '_blank', 'noopener noreferrer', 'Open on GitHub']]);
  expect(said(tree!.root.findAllByType('dl')[0])).toContain('acme/app@ccccccc · model.bin');
});

it('names where a file lives in the heading, and links GitHub only for a GitHub source', () => {
  expect(brickView('file').sub(note)).toBe('art · shots/2026-11-28');
  expect(brickView('file').sub({ repository: 'acme/app', commit: 'c'.repeat(40), path: 'a b.ts' })).toBe('acme/app@ccccccc');
  expect(githubHref(note)).toBeNull();
  expect(githubHref({ change: 'github:acme/app#7', path: 'x.bin' })).toBe('https://github.com/acme/app/pull/7/files');
  expect(githubHref({ repository: 'acme/app', commit: 'c'.repeat(40), path: 'dir/a b#?.bin' })).toBe(`https://github.com/acme/app/blob/${'c'.repeat(40)}/dir/a%20b%23%3F.bin`);
});

it('says a size in bytes, KB or MB', () => {
  expect([0, 900, 1024, 48_213, 1024 * 1024, 5.5 * 1024 * 1024, 12 * 1024 * 1024].map(sizeWords)).toEqual(['0 B', '900 B', '1 KB', '47 KB', '1 MB', '5.5 MB', '12 MB']);
  expect(sizeWords(null)).toBe('over 8 MB');
});
