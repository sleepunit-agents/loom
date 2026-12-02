/** Every surface that shows an agent's or a member's words draws them through the one Prose (../pair/prose.tsx), and
 * so in the one stylesheet (../pair/prose.css; t-2494: "the same theming for everywhere we're doing this kind of chat
 * session stuff"). Each surface is drawn from the gallery's own fixtures (./gallery), the data hook answered from its
 * scene as the gallery answers it, and pressed open where its words wait behind a press. */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h, Suspense, type ReactElement } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';
vi.mock('../data/graphql', async () => await import('./gallery/fake-graphql'));
vi.mock('../data/operation', () => ({ memberOperation: vi.fn(async () => ({})) }));
import { brickView, loadBricks } from './bricks';
import { SceneContext } from './gallery/fake-graphql';
import { all } from './gallery/fixtures';
import { chatScenes } from './gallery/fixtures/page';
import { proseSample } from './gallery/fixtures/prose';
import type { Scene } from './gallery/scenes';
import { Prose } from '../pair/prose';
import { TranscriptPage } from '../pair/transcript';
import { WorkTrace } from '../pair/work-trace';
import { MessageScroller, MessageScrollerContent, MessageScrollerProvider, MessageScrollerViewport } from '../pair/ui/message-scroller';

await loadBricks();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The trace cards' collapsibles ask for a frame when they mount; there is no browser here.
vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));

type Found = { type: unknown; props: Record<string, any>; children: (Found | string)[]; findAll(match: (n: Found) => boolean): Found[]; findAllByType(type: unknown): Found[] };
let tree: { root: Found; unmount(): void } | undefined;
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });
const said = (node: Found | string): string => (typeof node === 'string' ? node : node.children.map(said).join(''));

const scene = (brick: string, name: string): Scene => {
  const found = all.find((b) => b.brick === brick)?.scenes.find((s) => s.name === name);
  if (!found) throw new Error(`no gallery scene ${brick}.${name}`);
  return found;
};
async function draw(within: Scene, element: ReactElement, press: string[] = []) {
  await act(async () => { tree = create(h(SceneContext.Provider, { value: within }, h(Suspense, { fallback: null }, element))); });
  for (const label of press) {
    const button = tree!.root.findAll((n) => (n.type === 'button' || n.props.role === 'button') && (said(n).trim() === label || n.props['aria-label'] === label))[0];
    if (!button) throw new Error(`no button "${label}"`);
    await act(async () => { button.props.onClick?.({ preventDefault() {}, stopPropagation() {}, currentTarget: {}, target: {} }); });
  }
}
const brick = (name: string, sceneName: string, press?: string[]) => {
  const shown = scene(name, sceneName);
  return draw(shown, h(brickView(name).Body, { params: shown.params, form: 'primary', act: () => {}, raise: () => {} }), press ?? (shown.press?.filter((p): p is string => typeof p === 'string')));
};
/** The words each Prose on the drawing was given; and every one drawn as the one prose box, never another class. */
function proseWords(): string[] {
  const drawn = tree!.root.findAllByType(Prose);
  for (const p of drawn) {
    const boxes = p.findAll((n) => typeof n.type === 'string' && /\bloom-prose\b/.test(n.props.className ?? ''));
    expect(boxes.length).toBeGreaterThan(0);
  }
  const host = tree!.root.findAll((n) => typeof n.type === 'string' && /\b(pair-prose|board-prose)\b/.test(n.props.className ?? ''));
  expect(host).toHaveLength(0);
  return drawn.map((p) => p.props.words as string);
}

it('draws the chat\'s replies through Prose', async () => {
  const chat = chatScenes.find((s) => s.name === 'chat-prose')!;
  // Inside the chat's own scroller, as the page draws it (./main.tsx).
  await draw(chat, h(MessageScrollerProvider, null, h(MessageScroller, null, h(MessageScrollerViewport, null,
    h(MessageScrollerContent, null, h(TranscriptPage, { id: String(chat.params.thread), visible: true }))))));
  expect(proseWords()).toContain(proseSample);
});

it('draws a session\'s words, its reasoning and a member\'s note through Prose', async () => {
  await brick('session', 'prose');
  expect(proseWords()).toContain(proseSample);
  await act(async () => tree?.unmount());
  await brick('session', 'conversation');
  expect(proseWords().length).toBeGreaterThan(3);
});

it('draws a subagent\'s output in the chat\'s work trace through Prose', async () => {
  const at = '2026-11-27T10:00:00.000Z';
  const event = { thread: 'th', seq: 1, kind: 'card', sender: 'art', at, words: proseSample, tool: 'Subagent', cardState: 'done', run: 'r-1' };
  await draw(scene('session', 'prose'), h(WorkTrace, { node: { events: [event as never], children: [] } }));
  const trigger = tree!.root.findAll((n) => n.type === 'button')[0];
  await act(async () => { trigger.props.onClick?.({ preventDefault() {} }); });
  expect(proseWords()).toContain(proseSample);
});

it('draws a ticket\'s goal, why, done-when, description and close reason through Prose', async () => {
  await brick('ticket', 'default');
  expect(proseWords().length).toBeGreaterThanOrEqual(3);
  await act(async () => tree?.unmount());
  await brick('ticket', 'closed');
  expect(proseWords().length).toBeGreaterThanOrEqual(2);
});

it('draws a ticket\'s story and loom\'s review findings through Prose', async () => {
  await brick('ticket', 'default');
  const before = proseWords().length;
  await act(async () => tree?.unmount());
  await brick('ticket', 'story-and-reviews-opened');
  expect(proseWords().length).toBeGreaterThan(before);
});

it('draws comments through Prose', async () => {
  await brick('comments', 'default');
  expect(proseWords().length).toBeGreaterThan(0);
});

it('draws a project\'s goal and its notes through Prose', async () => {
  await brick('project', 'default');
  expect(proseWords().length).toBeGreaterThan(0);
  await act(async () => tree?.unmount());
  await brick('project', 'notes');
  expect(proseWords().length).toBeGreaterThan(0);
});

it('draws a knowledge page through Prose', async () => {
  await brick('knowledge-page', 'prose');
  expect(proseWords()).toContain(proseSample);
});

it('draws a markdown file through Prose', async () => {
  await brick('file', 'markdown');
  expect(proseWords()).toHaveLength(1);
});

it('draws an activity entry\'s story through Prose', async () => {
  await brick('activity', 'default', ['Ordered the foam set for the pond filter']);
  expect(proseWords().some((w) => w.includes('30 ppi'))).toBe(true);
});

it('draws loom\'s review findings on a pull request through Prose, as the ticket\'s history does', async () => {
  await brick('pull', 'reviews-opened');
  expect(proseWords().some((w) => w.includes('far-end.ts compares absolute bar'))).toBe(true);
});
