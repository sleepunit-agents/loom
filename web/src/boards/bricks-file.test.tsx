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
import { markHidden } from '../../../src/core/hidden-characters';
import { firstLines, githubHref, LINES_DRAWN, linesCutWords, markdownAsTextWords, MARKDOWN_DRAWN_MAX, missingWords, notServedWords, sizeWords, typeWords, unavailableWords, visibleName, whyWords } from './bricks-file';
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
async function draw(form: Form, params: Params = note, nodeMock?: () => unknown) {
  await act(async () => { tree?.unmount(); tree = create(h(brickView('file').Body, { params, form, act: vi.fn(), raise: vi.fn() }), nodeMock ? { createNodeMock: nodeMock } : undefined); });
}
const text = () => tree!.root.findAll((n) => typeof n.type === 'string' && n.type === 'p' || n.type === 'pre').map(said).join(' | ');

it('asks the server once, with only the parameters the brick holds: the excerpt small, nothing folded or for a brick that names no file', async () => {
  answer(file());
  await draw('side');
  expect(once).toHaveBeenCalled();
  const [query, variables, options] = once.mock.calls[0];
  expect(query).toContain('file:boardFile(agent:$agent,note:$note,name:$name,change:$change,path:$path,excerpt:$excerpt)');
  expect([variables, options]).toEqual([{ ...note, excerpt: true }, { pause: false }]);
  expect(feed).not.toHaveBeenCalled();
  once.mockReset(); answer(file());
  await draw('primary');
  expect(once.mock.calls[0].slice(1)).toEqual([{ ...note, excerpt: false }, { pause: false }]);
  // Folded: its name from the brick's own parameters, and loom asked nothing.
  once.mockReset(); answer(null);
  await draw('compact', { change: 'github:acme/app#7', path: 'docs/pump\u202Egnp.md' });
  expect(once.mock.calls.every((call) => call[2].pause === true)).toBe(true);
  expect(text()).toBe('pump[U+202E]gnp.md');
  once.mockReset(); answer(null);
  await draw('side', {});
  expect(once.mock.calls[0].slice(1)).toEqual([{ excerpt: true }, { pause: true }]);
  expect(text()).toBe(missingWords);
});

it('says the same quiet line for a file that is not there and for one the member may not read, and another when it cannot be read', async () => {
  answer(null);
  for (const form of ['primary', 'side'] as const) { await draw(form); expect(text(), form).toBe(missingWords); }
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
  expect([img().props.alt, img().props.loading, img().props.decoding]).toEqual(['board.png', 'lazy', 'async']);
  const button = () => tree!.root.findAll((n) => n.props.className === 'board-file-picture')[0];
  expect([button().type, button().props['data-size'], button().props['aria-pressed']]).toEqual(['button', 'fit', false]);
  // The one img stays as sizes switch, so switching asks for nothing again.
  const first = img();
  await act(async () => button().props.onClick());
  expect([button().props['data-size'], button().props['aria-pressed'], button().props['aria-label']]).toEqual(['full', true, 'Fit board.png to the brick']);
  await act(async () => button().props.onClick());
  expect([button().props['data-size'], img() === first]).toEqual(['fit', true]);
  // Saved, never followed: a failed answer cannot take the board away.
  const download = tree!.root.findAll((n) => n.type === 'a')[0];
  expect([download.props.href, download.props.download, download.props.target, download.props.rel, said(download)])
    .toEqual(['/api/boards/file?agent=art&note=shots%2F2026-11-28&name=board.png&as=download', '', '_blank', 'noopener noreferrer', 'Download']);
  await draw('side');
  expect([button().type, button().props['data-size']]).toEqual(['div', 'thumb']);
  await draw('compact');
  expect(tree!.root.findAllByType('img')).toEqual([]);
  expect(text()).toBe('board.png');
  // Where the browser can say, the image is asked for only once it is on screen.
  const watched: { fire(on: boolean): void }[] = [];
  vi.stubGlobal('IntersectionObserver', class { constructor(private call: (entries: { isIntersecting: boolean }[]) => void) {} observe() { watched.push({ fire: (on) => this.call([{ isIntersecting: on }]) }); } disconnect() {} });
  try {
    await draw('side', note, () => ({}));
    expect([img().props.src, watched.length]).toEqual([undefined, 1]);
    await act(async () => watched[0].fire(false));
    expect(img().props.src).toBeUndefined();
    await act(async () => watched[0].fire(true));
    expect(img().props.src).toBe('/api/boards/file?agent=art&note=shots%2F2026-11-28&name=board.png&as=image');
  } finally { vi.unstubAllGlobals(); }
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
  // A fenced code block is highlighted by highlight.js, which escapes the source before adding its own token spans:
  // the only HTML set is its spans, the code's markup left as its words.
  const fenced = ['# Code', '```html', '<script>alert(1)</script><img src=x onerror="alert(2)"><a href="javascript:alert(3)">x</a>', '```',
    '```ts', 'const tag = "</span><script>alert(4)</script>";', '```', '```', '<iframe src="https://evil.example"></iframe>', '```'].join('\n');
  answer(file({ name: 'code.md', drawing: 'markdown', type: 'text/markdown', text: fenced }));
  await draw('primary', { ...note, name: 'code.md' });
  for (let turn = 0; turn < 50 && tree!.root.findAll((n) => n.props.dangerouslySetInnerHTML !== undefined).length < 2; turn++) await act(async () => { await new Promise((go) => setTimeout(go, 20)); });
  for (const element of ['script', 'img', 'iframe']) expect(tree!.root.findAllByType(element), element).toEqual([]);
  const set = tree!.root.findAll((n) => n.props.dangerouslySetInnerHTML !== undefined).map((n) => n.props.dangerouslySetInnerHTML.__html as string);
  expect(set.length).toBeGreaterThan(0);
  for (const html of set) {
    expect(html.replace(/<span class="(hljs|language)-[a-z_ -]+">|<\/span>/g, ''), html).not.toMatch(/[<>]/);
    expect(html).not.toMatch(/<(script|img|iframe|a)\b/i);
  }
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

it('draws at most 5,000 lines and 200 KB of markdown, says so past that, and offers the download', async () => {
  const many = Array.from({ length: LINES_DRAWN + 1200 }, (_, i) => `row ${i}`).join('\n') + '\n';
  expect(firstLines(many, 3)).toEqual({ lines: ['row 0', 'row 1', 'row 2'], all: LINES_DRAWN + 1200 });
  answer(file({ name: 'rows.log', drawing: 'text', type: 'text/plain', text: many }));
  await draw('primary', { change: 'github:acme/app#7', path: 'rows.log' });
  expect(tree!.root.findAll((n) => n.props.className === 'board-file-line')).toHaveLength(LINES_DRAWN);
  expect(text()).toContain(linesCutWords(LINES_DRAWN, LINES_DRAWN + 1200));
  expect(tree!.root.findAllByType('a').map((a) => said(a))).toEqual(['Download']);
  const long = '# Long\n\n' + 'A line of the long readme, **bold** in places.\n'.repeat(LINES_DRAWN + 200);
  expect(long.length).toBeGreaterThan(MARKDOWN_DRAWN_MAX);
  answer(file({ name: 'long.md', drawing: 'markdown', type: 'text/markdown', text: long }));
  await draw('primary', { ...note, name: 'long.md' });
  expect([tree!.root.findAllByType('h1').length, tree!.root.findAllByType('strong').length]).toEqual([0, 0]);
  expect(tree!.root.findAll((n) => n.props.className === 'board-file-line')).toHaveLength(LINES_DRAWN);
  expect(text()).toContain(markdownAsTextWords);
  expect(tree!.root.findAllByType('a').map((a) => said(a))).toEqual(['Download']);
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
  await draw('primary', { change: 'github:acme/app#7', path: 'models/model.bin' });
  expect(text()).toContain(notServedWords);
  // Not brought: no download, and a link to the pull request's files on GitHub in a new tab.
  expect(tree!.root.findAllByType('a').map((a) => [a.props.href, a.props.target, a.props.rel, said(a)]))
    .toEqual([['https://github.com/acme/app/pull/7/files', '_blank', 'noopener noreferrer', 'Open on GitHub']]);
  expect(said(tree!.root.findAllByType('dl')[0])).toContain('acme/app#7 · models/model.bin');
});

it('names where a file lives in the heading, and links GitHub only for a GitHub source', () => {
  expect(brickView('file').sub(note)).toBe('art · shots/2026-11-28');
  expect(brickView('file').sub({ change: 'github:acme/app#7', path: 'a b.ts' })).toBe('acme/app#7');
  expect(githubHref(note)).toBeNull();
  expect(githubHref({ change: 'github:acme/app#7', path: 'x.bin' })).toBe('https://github.com/acme/app/pull/7/files');
});

it('draws a name with its reordering and hidden characters as visible marks, and a type bounded', async () => {
  expect(visibleName('invoice\u202Efdp.exe')).toBe('invoice[U+202E]fdp.exe');
  expect(visibleName('a\u200Bb\u2066c\uFEFFd\u061Ce')).toBe('a[U+200B]b[U+2066]c[U+FEFF]d[U+061C]e');
  expect(visibleName('plain name.md')).toBe('plain name.md');
  // The list the review named too: soft hyphen, grapheme joiner, Mongolian vowel separator, line and paragraph
  // separators, annotation marks and the tag characters past the first plane.
  expect(visibleName('a\u00ADb\u034Fc\u180Ed\u2028e\u2029f\uFFF9g\uFFFBh\u{E0041}i\u{E007F}j'))
    .toBe('a[U+00AD]b[U+034F]c[U+180E]d[U+2028]e[U+2029]f[U+FFF9]g[U+FFFB]h[U+E0041]i[U+E007F]j');
  // Default_Ignorable_Code_Point and the braille blank: Hangul fillers, variation selectors, U+2800.
  expect(visibleName('a\u3164b')).toBe('a[U+3164]b');
  expect(visibleName('evil\uFE0F.exe')).toBe('evil[U+FE0F].exe');
  expect(visibleName('a\u115Fb\u1160c\uFFA0d\u2800e\uFE00f\u{E0100}g\u{E01EF}h'))
    .toBe('a[U+115F]b[U+1160]c[U+FFA0]d[U+2800]e[U+FE00]f[U+E0100]g[U+E01EF]h');
  // The server saves a download under the same marks: one list for both.
  expect(visibleName).toBe(markHidden);
  expect(typeWords('text/' + 'x'.repeat(300))).toHaveLength(80);
  // Marks count toward the bound: a type of hidden characters is drawn to at most 80 characters too.
  expect(Array.from(typeWords('text/' + '\u202E'.repeat(60)))).toHaveLength(80);
  expect(typeWords('text/\u202Ex')).toBe('text/[U+202E]x');
  expect(typeWords(null)).toBe('Unknown');
  answer(file({ name: 'photo\u202Egnp.exe', drawing: 'download', type: 'application/' + 'y'.repeat(200), why: 'type' }));
  await draw('primary', { change: 'github:acme/app#7', path: 'docs/photo\u202Egnp.exe' });
  const shown = tree!.root.findAll((n) => typeof n.type === 'string').map(said).join(' ');
  expect(shown).not.toContain('\u202E');
  expect(shown).toContain('photo[U+202E]gnp.exe');
  expect(said(tree!.root.findAllByType('dl')[0])).not.toContain('y'.repeat(80));
  // A pull request's path is any text: a Hangul filler and a variation selector are drawn as marks on the board too.
  for (const [path, mark] of [['docs/a\u3164b', 'a[U+3164]b'], ['docs/evil\uFE0F.exe', 'evil[U+FE0F].exe']] as const) {
    answer(file({ name: path.slice(5), drawing: 'download', type: 'application/octet-stream', why: 'binary' }));
    await draw('primary', { change: 'github:acme/app#7', path });
    const words = tree!.root.findAll((n) => typeof n.type === 'string').map(said).join(' ');
    expect([words.includes(path.slice(5)), words.includes(mark)], path).toEqual([false, true]);
  }
});

it('says a size in bytes, KB or MB', () => {
  expect([0, 900, 1024, 48_213, 1024 * 1024, 5.5 * 1024 * 1024, 12 * 1024 * 1024].map(sizeWords)).toEqual(['0 B', '900 B', '1 KB', '47 KB', '1 MB', '5.5 MB', '12 MB']);
  expect(sizeWords(null)).toBe('over 8 MB');
});
