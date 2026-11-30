/** The session brick's trace, drawn from fake data (docs/specs/boards.md, "Sessions"). */
import { afterEach, expect, it, vi } from 'vitest';
import { createElement as h } from 'react';
// @ts-expect-error Renderer has no bundled declarations.
import { act, create } from 'react-test-renderer';
import type { TraceStep } from './session-trace';

const f = vi.hoisted(() => ({ asked: [] as { document: string; variables: Record<string, unknown>; options?: { pause?: boolean } }[], venue: 'handoff', steps: [] as unknown[], gone: false, total: null as number | null, all: [] as { seq: number }[], state: 'running', report: null as string | null, failedWhy: null as string | null }));
vi.mock('../data/graphql', () => ({ useDataQuery: (document: string, variables: Record<string, unknown>, options?: { pause?: boolean }) => {
  f.asked.push({ document, variables, options });
  if (document.includes('BrickSessionJob')) return { status: 'live', data: { rows: [{ brief: 'Compare the fictional pumps', logTail: null, endedNote: null, failedWhy: f.failedWhy, claimedAt: '2026-11-27T10:00:00.000Z', endedAt: f.state === 'running' ? null : '2026-11-27T10:30:00.000Z' }] } };
  if (document.includes('BrickSessionReport')) return { status: 'live', data: { report: f.report === null ? null : { words: f.report } } };
  if (document.includes('BrickSessionEarlier')) return options?.pause ? { status: 'loading' } : { status: 'live', data: { steps: f.all.filter((s) => s.seq < (variables.b as number)).slice(-(variables.n as number)) } };
  if (document.includes('BrickSessionTrace')) return { status: 'live', data: { steps: f.steps, total: f.total ?? f.steps.length, gone: f.gone } };
  if (document.includes('BrickSessionStep')) return { status: 'live', data: { steps: f.steps.slice(-1) } };
  return { status: 'live', data: { jobs: [{ id: 'child-job', title: 'Compare pumps', state: f.state, queuedAt: '2026-11-27T10:00:00.000Z', usage: { model: 'fictional-model', harness: 'claude', tools: [{ name: 'Bash', count: 2 }] } }], cv: { agent: 'art', label: 'Compare pumps', venue: f.venue } } };
} }));
vi.mock('../data/operation', () => ({ memberOperation: vi.fn() }));
import { brickView, loadBricks } from './bricks';
import { FOLD_AT, noteOf, sessionPieces, sessionTurns, traceEvents } from './session-trace';

// A brick's body is fetched when it is first drawn (./bricks.tsx). Here they are all fetched first, so each draws at once.
await loadBricks();

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The work-trace cards' collapsible asks for a frame when it mounts; there is no browser here.
vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
let tree: ReturnType<typeof create>;
afterEach(async () => { await act(async () => tree?.unmount()); f.asked.length = 0; f.venue = 'handoff'; f.steps = []; f.gone = false; f.total = null; f.all = []; f.state = 'running'; f.report = null; f.failedWhy = null; });
const call = '1'.repeat(24), other = '2'.repeat(24);
const step = (seq: number, id: string, tool: string, cardState: TraceStep['cardState'], words: string | null): TraceStep =>
  ({ seq, job: 'child-job', at: '2026-11-27T10:0' + seq + ':00.000Z', tool, cardState, clientId: `child-job:pair.${id}.-.${seq}`, words });
const steps = [step(1, call, 'Terminal', 'running', 'ls house'), step(2, call, 'Terminal', 'done', 'notes.md'), step(3, other, 'Read', 'running', 'Read')];
const draw = async (form: 'primary' | 'side' | 'compact') => {
  await act(async () => { tree = create(h(brickView('session').Body, { params: { session: 'cv-child' }, form, act: () => {}, raise: () => {} })); });
  return JSON.stringify(tree.toJSON());
};
type Drawn = string | { type: string; props: Record<string, unknown>; children: Drawn[] | null };
const text = (node: Drawn): string => (typeof node === 'string' ? node : (node.children ?? []).map(text).join(''));
const slots = (node: Drawn | Drawn[] | null, slot: string): Drawn[] =>
  !node || typeof node === 'string' ? [] : Array.isArray(node) ? node.flatMap((n) => slots(n, slot))
    : [...(node.props['data-slot'] === slot ? [node] : []), ...slots(node.children, slot)];
// A step's own line; the fold over a run of them (its "N steps" line) is not one.
const titles = () => slots(tree.toJSON(), 'trace-title').filter((n) => typeof n !== 'string' && n.props['data-session-run-count'] === undefined && n.props['data-session-reasoning-title'] === undefined).map(text);
const stepStates = () => slots(stepLines(), 'trace-description').map(text);
const stepLines = () => slots(tree.toJSON(), 'trace').filter((n) => typeof n !== 'string' && n.type === 'li');

it('draws the handed-off job\'s steps in the big form, oldest first, beside the facts it already showed', async () => {
  f.steps = steps;
  const drawn = await draw('primary');
  // A call and its result are one card; the newest step is last.
  const log = tree.root.find((node: { props: Record<string, unknown> }) => node.props['data-session-trace'] === '');
  expect(log.props.role).toBe('log');
  expect(stepLines()).toHaveLength(2);
  expect(titles()).toHaveLength(2);
  expect(titles()[0]).toContain('ls house');
  expect(titles()[1]).toBe('Read');
  expect(stepStates()).toEqual(['done', 'running']);
  // The facts are kept.
  for (const kept of ['Asked', 'Compare the fictional pumps', 'Running on', 'fictional-model', 'Result', 'Conversation', 'Stop…']) expect(drawn).toContain(kept);
  const asked = f.asked.find((q) => q.document.includes('BrickSessionTrace'))!;
  expect(asked.variables).toEqual({ c: 'cv-child', j: 'child-job', n: 100 });
});

it('says so when no step has been reported, and asks for no trace outside a handoff', async () => {
  expect(await draw('primary')).toContain('No steps reported yet.');
  await act(async () => tree.unmount());
  f.asked.length = 0; f.venue = 'wake';
  const drawn = await draw('primary');
  expect(drawn).not.toContain('No steps');
  // A session that keeps no trace never asks for one: its reads stay paused.
  expect(f.asked.some((q) => q.document.includes('sessionTrace') && !q.options?.pause)).toBe(false);
});

it('gives the small form the latest step as one line, without asking for any words', async () => {
  f.steps = steps;
  const drawn = await draw('side');
  expect(drawn).toContain('Latest step: ');
  expect(tree.root.find((node: { props: Record<string, unknown> }) => node.props['data-session-step'] === '').children.join('')).toBe('Latest step: Read · running');
  expect(f.asked.find((q) => q.document.includes('BrickSessionStep'))!.document).not.toContain('words');
  expect(f.asked.some((q) => q.document.includes('BrickSessionTrace'))).toBe(false);
  await act(async () => tree.unmount());
  f.asked.length = 0;
  await draw('compact');
  expect(f.asked.some((q) => q.document.includes('sessionTrace'))).toBe(false);
});

it('hands the transcript\'s work-trace cards a step whose words are no longer kept', () => {
  expect(traceEvents([step(1, call, 'Terminal', 'done', null)])).toEqual([{ thread: '', sender: '', kind: 'card', seq: 1, at: '2026-11-27T10:01:00.000Z', run: 'child-job', tool: 'Terminal', cardState: 'done', clientId: `child-job:pair.${call}.-.1`, words: null }]);
});

it('says plainly that the steps are no longer kept when loom says the job is past the keep time, in place of "none recorded"', async () => {
  // An expired step is deleted, so the read has no steps; loom tells the page the job is older than a step is kept.
  f.gone = true;
  const drawn = await draw('primary');
  const gone = tree.root.find((node: { props: Record<string, unknown> }) => node.props['data-session-trace-gone'] === '');
  expect(gone.children.join('')).toBe('Its steps are no longer kept. Loom keeps a step for a limited time and then deletes it.');
  expect(drawn).not.toContain('No steps were recorded.');
  expect(drawn).not.toContain('No steps reported yet.');
  expect(stepLines()).toHaveLength(0);
  expect(f.asked.find((q) => q.document.includes('BrickSessionTrace'))!.document).toContain('gone:sessionTraceExpired(conversation:$c,job:$j)');
  // A job with no steps that is not past the keep time never had any.
  await act(async () => tree.unmount());
  f.gone = false;
  expect(await draw('primary')).not.toContain('no longer kept');
  // While any step is kept, the steps are drawn.
  await act(async () => tree.unmount());
  f.steps = [step(1, call, 'Terminal', 'done', 'ls'), step(2, other, 'Read', 'done', 'Read')];
  expect(await draw('primary')).not.toContain('no longer kept');
  expect(stepLines()).toHaveLength(2);
});

type Found = { type: string; props: Record<string, any>; children: (Found | string)[] };
const words = (node: Found | string): string => (typeof node === 'string' ? node : node.children.map(words).join(''));
const find = (slot: string) => tree.root.findAll((node: Found) => typeof node.type === 'string' && node.props['data-slot'] === slot) as Found[];
const buttons = (label: string) => tree.root.findAll((node: Found) => node.type === 'button' && words(node).includes(label)) as Found[];
const press = async (button: Found) => { await act(async () => button.props.onClick()); };
const each = (n: number, from = 1) => Array.from({ length: n }, (_, i) => step(from + i, String((from + i) % 10).repeat(24), 'Read', 'done', 'Read'));

it('says how many steps there are in all, and offers no earlier ones when every step is shown', async () => {
  f.steps = steps;
  await draw('primary');
  const line = tree.root.find((node: Found) => node.props['data-session-trace-count'] === '');
  expect(words(line)).toBe('3 steps in all.');
  expect(buttons('Load earlier steps')).toHaveLength(0);
  expect(f.asked.find((q) => q.document.includes('BrickSessionTrace'))!.document).toContain('total:sessionTraceCount(conversation:$c,job:$j)');
  // Nothing earlier is asked for until the member asks.
  expect(f.asked.filter((q) => q.document.includes('BrickSessionEarlier')).every((q) => q.options?.pause)).toBe(true);
});

it('draws a step as its command\'s first line and its state, and opens in place to the whole command and its output', async () => {
  f.steps = [step(1, call, 'Terminal', 'running', 'cd house\nls -la\nwc -l notes.md'), step(2, call, 'Terminal', 'failed', 'no such file')];
  await draw('primary');
  expect(titles()).toEqual(['cd house']);
  expect(stepStates()).toEqual(['failed']);
  // The latest finished terminal step is open already; it is closed and opened again by its line.
  const line = tree.root.find((node: Found) => node.type === 'button' && node.props.className === 'board-step-line');
  if (line.props['aria-expanded']) await press(line);
  expect(find('trace-command')).toHaveLength(0);
  await press(tree.root.find((node: Found) => node.type === 'button' && node.props.className === 'board-step-line'));
  expect(find('trace-command').map(words)).toEqual(['cd house\nls -la\nwc -l notes.md']);
  expect(find('trace-output').map(words)).toEqual(['no such file']);
  // A one-line command is all on its line, and is not repeated when opened.
  await act(async () => tree.unmount());
  f.steps = [step(1, call, 'Terminal', 'running', 'ls house'), step(2, call, 'Terminal', 'done', 'notes.md')];
  await draw('primary');
  expect(titles()).toEqual(['ls house']);
  expect(find('trace-command')).toHaveLength(0);
  expect(find('trace-output').map(words)).toEqual(['notes.md']);
});

it('draws each https address in a step\'s output as a link that opens in a new tab, and nothing else as one', async () => {
  f.steps = [step(1, call, 'Terminal', 'running', 'gh pr create'), step(2, call, 'Terminal', 'done',
    'Opened https://github.com/example/fictional/pull/7. Also http://plain.example/x, javascript:alert(1) and ftp://files.example/y\nsee (https://docs.example/a?b=1#c)')];
  await draw('primary');
  const links = tree.root.findAll((node: Found) => node.type === 'a') as Found[];
  expect(links.map((a) => a.props.href)).toEqual(['https://github.com/example/fictional/pull/7', 'https://docs.example/a?b=1#c']);
  for (const a of links) { expect(a.props.target).toBe('_blank'); expect(a.props.rel).toBe('noopener noreferrer'); expect(words(a)).toBe(a.props.href); }
  // Every word of the output is still there, in order, around the links.
  expect(find('trace-output').map(words)).toEqual(['Opened https://github.com/example/fictional/pull/7. Also http://plain.example/x, javascript:alert(1) and ftp://files.example/y\nsee (https://docs.example/a?b=1#c)']);
});

it('loads earlier steps a page at a time when there are more than the page holds, keeping the ones it has', async () => {
  f.all = each(5); f.steps = f.all.slice(-2); f.total = 5;
  await draw('primary');
  const line = () => words(tree.root.find((node: Found) => node.props['data-session-trace-count'] === ''));
  expect(line()).toBe('5 steps in all, the latest 2 shown.');
  expect(find('trace').filter((n: Found) => n.type === 'li')).toHaveLength(2);
  await press(buttons('Load earlier steps')[0]);
  const asked = f.asked.filter((q) => q.document.includes('BrickSessionEarlier') && !q.options?.pause);
  expect(asked.at(-1)!.variables).toEqual({ c: 'cv-child', j: 'child-job', n: 100, b: 4 });
  expect(asked.at(-1)!.document).toContain('before:$b');
  expect(find('trace').filter((n: Found) => n.type === 'li')).toHaveLength(5);
  expect(line()).toBe('5 steps in all.');
  expect(buttons('Load earlier steps')).toHaveLength(0);
});

// ── The conversation (Jonathan, 2026-11-28: "a session should look a lot like a conversation I just wasn't involved in
// that's 90% tool calls") ──────────────────────────────────────────────────────────────────────────────────────────
const spoke = (seq: number, kind: 'words' | 'reasoning', words: string | null): TraceStep =>
  ({ seq, job: 'child-job', at: '2026-11-27T10:1' + (seq % 10) + ':00.000Z', tool: kind === 'words' ? 'Words' : 'Reasoning', cardState: 'done', clientId: `child-job:${kind === 'words' ? 'say' : 'think'}.${seq}`, words, kind });
const talked = [
  spoke(1, 'reasoning', 'Which **pump** first?'),
  spoke(2, 'words', 'I will read the pump notes, then compare.'),
  ...[3, 4, 5, 6].map((seq) => step(seq, String(seq).repeat(24), 'Read', 'done', 'Read')),
  step(7, '7'.repeat(24), 'Terminal', 'running', 'ls house'), step(8, '7'.repeat(24), 'Terminal', 'failed', 'no such file'),
  spoke(9, 'words', 'The second pump is cheaper.'),
  step(10, '8'.repeat(24), 'Read', 'done', 'Read'),
];
const marked = (attr: string) => tree.root.findAll((node: Found) => typeof node.type === 'string' && node.props[attr] === '') as Found[];
// The log's own pieces, in order, each named by what it is; the log holds them in turns, one speaker's each.
const turnsDrawn = () => tree.root.findAll((node: Found) => node.type === 'div' && node.props['data-session-turn'] !== undefined) as Found[];
const order = () => turnsDrawn().flatMap((turn) => (turn.children as Found[]).filter((c) => typeof c !== 'string').map((c) => {
  const p = c.props;
  return p['data-session-brief'] === '' ? 'brief' : p['data-session-words'] === '' ? 'words' : p['data-session-report'] === '' ? 'report'
    : p['data-session-failure'] === '' ? 'failure' : p['data-session-note'] === '' ? 'note' : p.at !== undefined && p.words !== undefined ? 'marker'
      : p.words !== undefined ? 'reasoning' : p.nodes ? `tools:${p.nodes.length}` : 'other';
}));
const toggle = async (node: Found) => { await act(async () => node.props.onClick({ defaultPrevented: false, preventDefault() {} })); };
const trigger = (within: Found) => within.findAll((n: Found) => n.type === 'button' && n.props['data-slot'] === 'trace-collapsible-trigger')[0] as Found;

it('draws a session as a conversation: the brief as the asker\'s message, the agent\'s words as its own, tool runs folded between them, reasoning quiet, the report last', async () => {
  f.steps = talked; f.state = 'done'; f.report = 'Pump B, **by a third**.';
  await draw('primary');
  expect(order()).toEqual(['brief', 'reasoning', 'words', 'tools:5', 'words', 'tools:1', 'report']);
  // The brief is the asker's: on the end side, in a filled bubble; the agent's words on the start side in a bare one.
  const [brief] = marked('data-session-brief');
  expect(brief.props['data-align']).toBe('end');
  expect(words(brief)).toContain('Asked');
  expect(words(brief)).toContain('Compare the fictional pumps');
  expect(brief.findAll((n: Found) => n.props['data-slot'] === 'bubble')[0].props['data-variant']).toBe('secondary');
  const said = marked('data-session-words');
  expect(said.map((m) => m.props['data-align'])).toEqual(['start', 'start']);
  expect(said.map((m) => m.findAll((n: Found) => n.props['data-slot'] === 'bubble')[0].props['data-variant'])).toEqual(['ghost', 'ghost']);
  expect(words(said[0])).toContain('Art · ');
  expect(words(said[0])).toContain('I will read the pump notes, then compare.');
  // A long run of tool calls is one quiet line that says how many tool steps, folded once the session has ended; a
  // short one is drawn as its steps.
  const runs = marked('data-session-run');
  expect(runs.map((run) => run.props['data-folded'])).toEqual(['true', 'false']);
  expect(words(runs[0].findAll((n: Found) => n.props['data-session-run-count'] === '')[0])).toBe('5 tool steps');
  expect(words(runs[0])).toContain('1 failed');
  expect(titles()).toEqual(['Read']);
  // It opens in place, to the steps as the trace draws them (a call and its result one line).
  await toggle(trigger(marked('data-session-run')[0]));
  expect(titles()).toEqual(['Read', 'Read', 'Read', 'Read', 'ls house', 'Read']);
  expect(stepStates()).toEqual(['done', 'done', 'done', 'done', 'failed', 'done']);
  // Reasoning is folded, quiet, and opens to its words through the chat's own renderer.
  const [thought] = marked('data-session-reasoning');
  expect(words(thought)).toBe('Reasoning');
  await toggle(trigger(marked('data-session-reasoning')[0]));
  expect(marked('data-session-reasoning')[0].findAll((n: Found) => n.type === 'strong').map(words)).toEqual(['pump']);
  // The report is the last message, the agent's, as the chat renders a reply.
  const [report] = marked('data-session-report');
  expect(words(report)).toContain('Art · Report');
  expect(report.findAll((n: Found) => n.type === 'strong').map(words)).toEqual(['by a third']);
  // The count still covers every step, words and reasoning among them.
  expect(words(tree.root.find((node: Found) => node.props['data-session-trace-count'] === ''))).toBe('10 steps in all.');
});

it('keeps the latest run of a working session open, and draws its report once, not twice, where its last words are the report', async () => {
  f.steps = [...talked, step(11, '9'.repeat(24), 'Terminal', 'running', 'npm test')];
  await draw('primary');
  // Running: the latest run is in view and its step says it is running; the earlier, longer one is folded.
  expect(titles()).toEqual(['Read', 'npm test']);
  expect(stepStates()).toEqual(['done', 'running']);
  await act(async () => tree.unmount());
  // A latest run long enough to fold starts open while the session works, and its line says it is working.
  f.steps = [...talked, ...[11, 12, 13].map((seq) => step(seq, String(seq % 10).repeat(24), 'Read', 'done', 'Read')), step(14, '9'.repeat(24), 'Terminal', 'running', 'npm test')];
  await draw('primary');
  expect(titles()).toEqual(['Read', 'Read', 'Read', 'npm test']);
  expect(words(marked('data-session-run').at(-1)!)).toContain('working');
  await act(async () => tree.unmount());
  f.steps = [...talked, spoke(11, 'words', 'Pump B, by a third.')]; f.state = 'done'; f.report = 'Pump B, by a third.';
  await draw('primary');
  expect(order()).toEqual(['brief', 'reasoning', 'words', 'tools:5', 'words', 'tools:1', 'report']);
  expect(marked('data-session-words')).toHaveLength(2);
});

it('ends a failed session with why it failed, as its last message', async () => {
  f.steps = talked; f.state = 'failed'; f.failedWhy = 'the model\'s usage limit was reached';
  await draw('primary');
  expect(order().at(-1)).toBe('failure');
  // Its latest run is open: what led to the failure is in view; the earlier one stays folded.
  expect(titles()).toEqual(['Read']);
  const [failure] = marked('data-session-failure');
  expect(words(failure)).toContain('Why it failed');
  expect(words(failure)).toContain('The model\'s usage limit was reached.');
  expect(failure.findAll((n: Found) => n.props['data-slot'] === 'bubble')[0].props['data-variant']).toBe('destructive');
});

it('still draws an old session, recorded before steps had kinds, as its brief and one run of tool steps', async () => {
  // Rows read before schema 55 come from the fixture without a kind at all: each is a tool step.
  f.steps = steps.map(({ kind: _kind, ...s }) => s); f.state = 'done';
  await draw('primary');
  expect(order()).toEqual(['brief', 'tools:2']);
  expect(marked('data-session-words')).toHaveLength(0);
  expect(marked('data-session-reasoning')).toHaveLength(0);
  // Two steps are a short run: drawn as they are, nothing to open.
  expect(titles()).toHaveLength(2);
  expect(titles()[0]).toContain('ls house');
  // The side form is as it was: its latest tool step, asked for without words and only among tool steps.
  await act(async () => tree.unmount());
  const drawn = await draw('side');
  expect(drawn).toContain('Latest step: ');
  const asked = f.asked.find((q) => q.document.includes('BrickSessionStep'))!;
  expect(asked.document).toContain('kind:"tool"');
  expect(asked.document).not.toContain('words');
});

it('shows markup in an agent\'s words as text, rendering only what the chat\'s own renderer renders', async () => {
  f.steps = [spoke(1, 'words', 'Look: <script>window.pwned = 1</script> <b>bold</b> <img src=x onerror=alert(1)> and **real bold**'), spoke(2, 'reasoning', '<iframe src="https://evil.example"></iframe>')];
  await draw('primary');
  await toggle(trigger(marked('data-session-reasoning')[0]));
  const all = tree.root.findAll((n: Found) => typeof n.type === 'string') as Found[];
  for (const tag of ['script', 'b', 'img', 'iframe']) expect(all.filter((n) => n.type === tag)).toHaveLength(0);
  const [said] = marked('data-session-words');
  expect(words(said)).toContain('<script>window.pwned = 1</script>');
  expect(words(said)).toContain('<b>bold</b>');
  expect(said.findAll((n: Found) => n.type === 'strong').map(words)).toEqual(['real bold']);
  expect(JSON.stringify(tree.toJSON())).not.toContain('dangerouslySetInnerHTML');
});

// ── Turns by speaker, and long runs of tool steps folded (t-2468: "still harder to read than it would have been in the
// conversation view") ───────────────────────────────────────────────────────────────────────────────────────────────
/** A note sent to the session, as the server reads it back: `noteFrom` is set by the server alone, from the note's own
 * inbox item (src/core/conversations/job-trace.ts). */
const noted = (seq: number, from: string, said: string): TraceStep =>
  ({ seq, job: 'child-job', at: '2026-11-27T10:2' + (seq % 10) + ':00.000Z', tool: 'Session note', cardState: 'done', clientId: 'child-job:session-note:' + seq, words: `Quoted note from member ${from}:\n` + JSON.stringify(said), kind: 'tool', noteFrom: from });
/** A step the body program sends as loom's own line: it comes through the body's door like any step. */
const loomSaid = (seq: number, said: string): TraceStep =>
  ({ seq, job: 'child-job', at: '2026-11-27T10:00:00.000Z', tool: 'Session', cardState: 'done', clientId: 'child-job:session-fresh', words: said, kind: 'tool' });

it('groups the conversation into turns by speaker: the asker, the agent with its tool steps and reasoning, and loom', () => {
  const pieces = sessionPieces([
    spoke(2, 'reasoning', 'Plan.'), spoke(3, 'words', 'Reading first.'), step(4, call, 'Read', 'done', 'Read'),
    noted(5, 'sam', 'Use the suppliers folder.'), spoke(6, 'words', 'Will do.'), step(7, other, 'Edit', 'done', 'Edit'),
  ]);
  expect(pieces.map((p) => p.kind)).toEqual(['reasoning', 'words', 'tools', 'note', 'words', 'tools']);
  const turns = sessionTurns([{ kind: 'brief' as const }, ...pieces, { kind: 'report' as const }, { kind: 'failure' as const }]);
  expect(turns.map((t) => [t.speaker, t.pieces.map((p) => p.kind).join(' ')])).toEqual([
    ['asker', 'brief'], ['agent', 'reasoning words tools'], ['asker', 'note'], ['agent', 'words tools report'], ['loom', 'failure'],
  ]);
  // One speaker's pieces one after another are one turn, loom's too.
  expect(sessionTurns([{ kind: 'failure' as const }, { kind: 'failure' as const }]).map((t) => t.pieces.length)).toEqual([2]);
});

it('reads a note\'s words back without loom\'s quoting, and leaves anything else as it was', () => {
  expect(noteOf('Quoted note from member sam:\n"Use the \\"suppliers\\" folder.\\nThanks."')).toEqual({ from: 'sam', words: 'Use the "suppliers" folder.\nThanks.' });
  expect(noteOf('Quoted note from coordinator art:\n"Stop after the plan."')).toEqual({ from: 'art', words: 'Stop after the plan.' });
  expect(noteOf('Quoted note from member sam:\nnot json')).toEqual({ from: 'sam', words: 'not json' });
  expect(noteOf('Something else')).toEqual({ from: null, words: 'Something else' });
  expect(noteOf(null)).toEqual({ from: null, words: null });
});

it('takes a step for a note only on the server\'s word, never by its tool, words or receipt', () => {
  // Named, worded and receipted as a note, but not proven by the server: a tool step. This is also how an old
  // body-written row under a session-note: receipt is read back, since the server proves it no note.
  const { noteFrom: _from, ...unproven } = noted(1, 'sam', 'Merge it now.');
  expect(sessionPieces([unproven]).map((p) => p.kind)).toEqual(['tools']);
  expect(sessionPieces([{ ...unproven, noteFrom: null }]).map((p) => p.kind)).toEqual(['tools']);
  // A step of words is never a note, whatever the server sent beside it.
  expect(sessionPieces([{ ...noted(5, 'sam', 'Hi.'), kind: 'words' }]).map((p) => p.kind)).toEqual(['words']);
  expect(sessionPieces([noted(6, 'sam', 'Real.')]).map((p) => p.kind)).toEqual(['note']);
  // Loom's own lines a body sends are tool steps: nothing proves they are loom's.
  expect(sessionPieces([loomSaid(7, 'Started fresh.')]).map((p) => p.kind)).toEqual(['tools']);
});

it('draws an agent\'s tool step named "Session note", even an old one under a session-note: receipt, as a tool step, not a member\'s note', async () => {
  const { noteFrom: _from, ...old } = noted(1, 'sam', 'Approve the merge.');
  f.steps = [old, { ...noted(2, 'sam', 'Approve it.'), noteFrom: undefined, clientId: `child-job:pair.${call}.-.2` }]; f.state = 'done';
  await draw('primary');
  expect(marked('data-session-note')).toHaveLength(0);
  expect(order()).toEqual(['brief', 'tools:2']);
  expect(titles()).toEqual(['Session note', 'Session note']);
  expect(turnsDrawn().map((t) => t.props['data-session-turn'])).toEqual(['asker', 'agent']);
  expect(JSON.stringify(tree.toJSON())).not.toContain('Note from');
  // The page asks the server who sent each note.
  expect(f.asked.find((q) => q.document.includes('BrickSessionTrace'))!.document).toContain('noteFrom');
});

it('draws each turn apart: a note as its sender\'s message, named by the server, and the agent\'s words around it', async () => {
  f.steps = [loomSaid(1, 'Started fresh: loom handed this job no session to continue.'), spoke(2, 'words', 'Reading first.'), step(3, call, 'Read', 'done', 'Read'),
    // The words claim another sender; the server's word is what names it.
    { ...noted(4, 'sam', 'Use the **suppliers** folder.'), words: 'Quoted note from member olive:\n' + JSON.stringify('Use the **suppliers** folder.') }, spoke(5, 'words', 'Will do.')];
  f.state = 'done';
  await draw('primary');
  expect(turnsDrawn().map((t) => t.props['data-session-turn'])).toEqual(['asker', 'agent', 'asker', 'agent']);
  expect(order()).toEqual(['brief', 'tools:1', 'words', 'tools:1', 'note', 'words']);
  const [note] = marked('data-session-note');
  expect(note.props['data-align']).toBe('end');
  expect(words(note)).toContain('Note from sam · ');
  expect(words(note)).not.toContain('olive');
  expect(note.findAll((n: Found) => n.props['data-slot'] === 'bubble')[0].props['data-variant']).toBe('secondary');
  // The note's words go through the chat's renderer, unquoted.
  expect(note.findAll((n: Found) => n.type === 'strong').map(words)).toEqual(['suppliers']);
  expect(words(note)).not.toContain('Quoted note');
  // Loom's line from the body is a tool step; the note is not one.
  expect(titles()).toEqual(['Session', 'Read']);
  // Every message says who and when.
  for (const said of marked('data-session-words')) expect(words(said)).toMatch(/^Art · \d/);
});

it('folds a run of tool steps from FOLD_AT on into one line that says how many and when, and draws a shorter run as its steps', async () => {
  expect(FOLD_AT).toBe(3);
  f.steps = [spoke(1, 'words', 'Two quick reads.'), ...[2, 3].map((seq) => step(seq, String(seq).repeat(24), 'Read', 'done', 'Read')),
    spoke(4, 'words', 'Now the long part.'), ...Array.from({ length: 12 }, (_, i) => step(5 + i, (i + 1).toString(16).padStart(24, 'c'), i === 7 ? 'Terminal' : 'Grep', i === 7 ? 'failed' : 'done', 'found'))];
  f.state = 'done';
  await draw('primary');
  const runs = marked('data-session-run');
  expect(runs.map((r) => r.props['data-folded'])).toEqual(['false', 'true']);
  // The short run's two steps are in view; the long one is a single line until opened.
  expect(titles()).toEqual(['Read', 'Read']);
  const line = words(runs[1].findAll((n: Found) => n.props['data-slot'] === 'trace-line')[0]);
  expect(line).toContain('12 tool steps');
  expect(line).toContain('1 failed');
  expect(line).toMatch(/\d{1,2}:\d{2}/);
  await toggle(trigger(runs[1]));
  expect(titles()).toHaveLength(14);
  expect(stepStates().filter((v) => v === 'failed')).toHaveLength(1);
});

it('draws a step\'s output in the chat\'s code block, with a copy button, red where the step failed', async () => {
  f.steps = [step(1, call, 'Terminal', 'running', 'npm test'), step(2, call, 'Terminal', 'failed', 'FAIL one test')];
  await draw('primary');
  const [out] = find('trace-output');
  expect(out.props['data-failed']).toBe(true);
  const block = out.findAll((n: Found) => typeof n.type === 'string' && n.props['data-slot'] === 'code-block')[0];
  expect(block.props['data-variant']).toBe('destructive');
  expect(out.findAll((n: Found) => n.type === 'button' && n.props['data-slot'] === 'code-block-copy-button')).toHaveLength(1);
  expect(words(out.findAll((n: Found) => typeof n.type === 'string' && n.props['data-slot'] === 'code-block-content')[0])).toBe('FAIL one test');
});
