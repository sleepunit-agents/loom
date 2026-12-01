/** Prose (./prose.tsx): the one renderer of an agent's or a member's words, and what it never renders. */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';
vi.mock('../data/graphql', () => ({ useDataQuery: () => ({ status: 'loading' }), useDataOnce: () => ({ status: 'loading' }) }));
import { Prose } from './prose';
import { TicketReference, ViewPreview } from './entity-preview';
import { SourceBlock } from './highlight';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Found = { type: unknown; props: Record<string, any>; children: (Found | string)[]; findAll(match: (n: Found) => boolean): Found[]; findAllByType(type: unknown): Found[] };
let tree: { root: Found; unmount(): void } | undefined;
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });
const said = (node: Found | string): string => (typeof node === 'string' ? node : node.children.map(said).join(''));
const draw = async (words: string, compact?: boolean) => { await act(async () => { tree = create(h(Prose, { words, compact })); }); return tree!.root; };
const hosts = (tag: string) => tree!.root.findAll((n) => n.type === tag);

it('draws its words in the one prose box, compact only when asked', async () => {
  await draw('Hello');
  const [box] = hosts('div');
  expect(box.props.className).toBe('loom-prose');
  expect(box.props['data-compact']).toBeUndefined();
  await act(async () => tree?.unmount());
  await draw('Hello', true);
  expect(hosts('div')[0].props['data-compact']).toBe(true);
});

it('shows markup in the words as text and drops images', async () => {
  const root = await draw('Look: <script>window.pwned = 1</script> <b>bold</b> <img src=x onerror=alert(1)> and **real bold**\n\n![a picture](https://images.example/p.png)');
  for (const tag of ['script', 'b', 'img', 'iframe']) expect(hosts(tag)).toHaveLength(0);
  expect(said(root)).toContain('<script>window.pwned = 1</script>');
  expect(said(root)).toContain('<b>bold</b>');
  expect(hosts('strong').map(said)).toEqual(['real bold']);
});

it('keeps only an http(s) address or a ticket\'s own in a link', async () => {
  await draw('[web](https://docs.example/a) [plain](http://plain.example/x) [js](javascript:alert(1)) [ftp](ftp://files.example/y) [data](data:text/html,hi) [rel](/admin) [ticket](?ticket=t-7)');
  const hrefs = hosts('a').map((a) => [said(a), a.props.href]);
  expect(hrefs).toEqual([['web', 'https://docs.example/a'], ['plain', 'http://plain.example/x'], ['js', ''], ['ftp', ''], ['data', ''], ['rel', ''], ['ticket', '?ticket=t-7']]);
});

it('makes a ticket\'s name a reference to it, but not inside a link\'s own words', async () => {
  const root = await draw('See T-12 and t-3. [t-99 elsewhere](https://docs.example/t)');
  expect(root.findAllByType(TicketReference).map((r) => r.props.id)).toEqual(['t-12', 't-3']);
  expect(hosts('a').map((a) => a.props.href)).toEqual(['?ticket=t-12', '?ticket=t-3', 'https://docs.example/t']);
});

it('previews a GitHub pull request link, and only that', async () => {
  const root = await draw('Fixed in https://github.com/example/garden/pull/12#discussion and https://github.com/example/garden/issues/4.');
  expect(root.findAllByType(ViewPreview).filter((v) => v.props.view.kind === 'pull').map((v) => v.props.view.ref)).toEqual(['https://github.com/example/garden/pull/12']);
  expect(hosts('a').map((a) => a.props.href)).toEqual(['https://github.com/example/garden/pull/12#discussion', 'https://github.com/example/garden/issues/4']);
});

it('draws a fenced block as a SourceBlock in its language, or guessed', async () => {
  const root = await draw('```bash\nls -la\n```\n\n```\nplain\n```');
  expect(root.findAllByType(SourceBlock).map((b) => [b.props.source, b.props.language])).toEqual([['ls -la\n', 'bash'], ['plain\n', 'auto']]);
});

it('draws GitHub\'s tables, lists and a line break where the words break', async () => {
  await draw('| a | b |\n| - | - |\n| 1 | 2 |\n\n- one\n- two\n\nfirst\nsecond');
  expect(hosts('table')).toHaveLength(1);
  expect(hosts('li').map(said)).toEqual(['one', 'two']);
  expect(hosts('br')).toHaveLength(1);
});
