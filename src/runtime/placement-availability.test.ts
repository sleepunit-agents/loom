/** Placement picks the most available workable placement (t-2444): fabricated readings only. */
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDataSchema } from '../core/data/database.js';
import { agents, members, memberAgents, boxes, boxFacts, agentBoxes, agentModels, jobs, modelAccounts, modelAccountWindows, modelAccountBoxes, modelAccountLogins } from '../core/data/schema.js';
import { decidePlacement, MODEL_ORDER_BAND, QUOTA_REFRESH_REASON, QUOTA_WAIT_REASON } from './placement.js';

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach(client => client.close()));
const now = '2026-11-14T20:00:00.000Z', hour = 3_600_000, week = 7 * 24 * hour;
const later = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
const roles = [
  { model: 'opus-x', provider: 'anthropic', harness: 'claude', series: 'opus' },
  { model: 'sonnet-x', provider: 'anthropic', harness: 'claude', series: 'sonnet' },
  { model: 'gpt-x', provider: 'openai', harness: 'codex', series: 'gpt' },
];
const input = { agent: 'art', now, roles };

function household() {
  const client = new Database(':memory:'); opened.push(client);
  const db = createDataSchema(client, () => now);
  db.insert(members).values({ id: 'owner', role: 'owner', joinedAt: now }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  db.insert(memberAgents).values({ member: 'owner', agent: 'art' }).run();
  ['one', 'two'].forEach((id, position) => {
    db.insert(boxes).values({ id, name: id, owner: 'owner', sameMachineAsLoom: false, hostsAny: true, reportOnly: false, alwaysOn: false, enrolledAt: now, lastSeenAt: now }).run();
    db.insert(agentBoxes).values({ agent: 'art', box: id, position }).run();
  });
  db.insert(agentModels).values([{ agent: 'art', model: 'opus-x', position: 0 }, { agent: 'art', model: 'sonnet-x', position: 1 }, { agent: 'art', model: 'gpt-x', position: 2 }]).run();
  /** An account signed in on the given machines, with one week window read now: `used` of it, resetting in `left` of a week. */
  const account = (id: string, provider: string, used: number, left: number, on: string[] = ['one']) => {
    db.insert(modelAccounts).values({ id, owner: 'owner', provider, label: `Label ${id}`, hasRoom: true, usageReadSucceeded: true }).run();
    window(id, 'week', used, left);
    for (const box of on) {
      db.insert(modelAccountBoxes).values({ account: id, box }).run();
      for (const harness of ['claude', 'codex']) db.insert(modelAccountLogins).values({ account: id, box, harness, place: 'containers', state: 'signed-in', checkedAt: now, since: now, learnedFrom: 'check' }).run();
    }
  };
  const window = (account: string, name: string, used: number, left: number, scope: string | null = null, readAt = now) =>
    db.insert(modelAccountWindows).values({ account, window: name, usage: used, usageReadAt: readAt, resetsAt: later(left * week), durationMs: week, scope }).run();
  return { db, account, window };
}

it('prefers the account spending behind its pace over the one ahead of it', () => {
  const { db, account } = household();
  // Both reset in half a week. "a-ahead" has used 70% (0.3 room over 0.5 left: 0.6); "b-behind" 30% (1.4).
  account('a-ahead', 'anthropic', 0.7, 0.5); account('b-behind', 'anthropic', 0.3, 0.5);
  const decided = decidePlacement(db, input);
  expect(decided.placement).toMatchObject({ box: 'one', model: 'opus-x', account: 'b-behind' });
  expect(decided.decision[0].options).toEqual(expect.arrayContaining([
    { model: 'opus-x', account: 'a-ahead', score: 0.6, window: 'week' }, { model: 'opus-x', account: 'b-behind', score: 1.4, window: 'week' }]));
  expect(decided.decision[0]).toMatchObject({ outcome: 'taken', reason: expect.stringMatching(/most available.*opus-x at 1\.4 \(week\)/i) });
});

it('prefers the account about to reset with room left, which would otherwise go unused', () => {
  const { db, account } = household();
  // "a-soon" resets in a fourteenth of a week with 20% left (2.8); "b-later" in half a week with 70% left (1.4).
  account('a-later', 'anthropic', 0.3, 0.5); account('b-soon', 'anthropic', 0.8, 1 / 14);
  expect(decidePlacement(db, input).placement?.account).toBe('b-soon');
});

it('counts a window scoped to one model or series only for work on that model', () => {
  const { db, account, window } = household();
  account('acct', 'anthropic', 0.2, 0.5);
  // The opus series' own week is nearly used up: opus has no room on the account, sonnet still does.
  window('acct', 'week-opus', 0.97, 0.5, 'opus');
  const decided = decidePlacement(db, input);
  expect(decided.placement).toMatchObject({ model: 'sonnet-x', account: 'acct' });
  expect(decided.decision[0].options).toEqual([
    { model: 'opus-x', account: 'acct', score: null, window: 'week-opus', out: 'Window too full.' },
    { model: 'sonnet-x', account: 'acct', score: 1.6, window: 'week' },
  ]);
  // A scoped window with room lowers the score of its model only, and may name the model rather than the series.
  db.update(modelAccountWindows).set({ usage: 0.6, scope: 'opus-x' }).where(eq(modelAccountWindows.window, 'week-opus')).run();
  expect(decidePlacement(db, input).decision[0].options).toEqual([
    { model: 'opus-x', account: 'acct', score: 0.8, window: 'week-opus' }, { model: 'sonnet-x', account: 'acct', score: 1.6, window: 'week' }]);
  // The account's own summary ignores the scoped window: one model's limit never closes the others.
  db.update(modelAccountWindows).set({ usage: 1 }).where(eq(modelAccountWindows.window, 'week-opus')).run();
  expect(decidePlacement(db, { ...input, roles: roles.slice(1) }).placement?.model).toBe('sonnet-x');
});

it('keeps today\'s rule for a stale reading: no room, and the job waits for a fresh one', () => {
  const { db, account } = household();
  account('acct', 'anthropic', 0.1, 0.5);
  db.update(modelAccountWindows).set({ usageReadAt: new Date(Date.parse(now) - 25 * hour).toISOString() }).run();
  const decided = decidePlacement(db, input);
  expect(decided.placement).toBeUndefined();
  expect(decided).toMatchObject({ quotaWaitReason: QUOTA_REFRESH_REASON, quotaLimited: false });
  expect(decided.decision[0].options?.[0]).toEqual({ model: 'opus-x', account: 'acct', score: null, window: 'week', out: 'No current reading.' });
});

it('moves past an account a recent attempt found out of room, until its hold ends', () => {
  const { db, account } = household();
  account('a-best', 'anthropic', 0.1, 0.5); account('b-next', 'anthropic', 0.5, 0.5);
  expect(decidePlacement(db, input).placement?.account).toBe('a-best');
  db.insert(jobs).values({ id: 'job-old', agent: 'art', title: 'Old', state: 'failed', brief: '', houseRepository: '', houseFile: '', houseBranch: '', model: 'opus-x', account: 'a-best', startedByKind: 'agent', startedBy: 'art',
    queuedAt: now, endedAt: now, failedReason: 'usage-limit', limitedUntil: later(60_000) }).run();
  const decided = decidePlacement(db, input);
  expect(decided.placement?.account).toBe('b-next');
  expect(decided.decision[0].options?.[0]).toMatchObject({ account: 'a-best', score: null, out: expect.stringContaining('usage limit') });
  // Held and nothing else: the job waits on quota, as when a window is full.
  db.update(modelAccounts).set({ hasRoom: false }).where(eq(modelAccounts.id, 'b-next')).run();
  db.delete(modelAccountWindows).where(eq(modelAccountWindows.account, 'b-next')).run();
  const waiting = decidePlacement(db, input);
  expect(waiting.placement).toBeUndefined();
  expect(waiting).toMatchObject({ quotaLimited: true, quotaWaitReason: QUOTA_WAIT_REASON });
  // Once the hold has passed the account is placed again.
  expect(decidePlacement(db, { ...input, now: later(60_000) }).placement?.account).toBe('a-best');
});

it('breaks ties by the agent\'s model order, then machine order, then account id', () => {
  const { db, account } = household();
  account('b-acct', 'anthropic', 0.3, 0.5, ['two']); account('a-acct', 'anthropic', 0.3, 0.5, ['one', 'two']);
  // Equal scores everywhere: the first model, the first machine, the first account id.
  expect(decidePlacement(db, input).placement).toMatchObject({ box: 'one', model: 'opus-x', account: 'a-acct' });
  db.update(agentBoxes).set({ position: -1 }).where(eq(agentBoxes.box, 'two')).run();
  expect(decidePlacement(db, input).placement).toMatchObject({ box: 'two', model: 'opus-x', account: 'a-acct' });
  expect(decidePlacement(db, input).decision.find(row => row.box === 'one')?.reason).toMatch(/more available placement, or one earlier/);
});

it('keeps an earlier model unless a later one is clearly more available', () => {
  const { db, account } = household();
  // Claude at 1.4, Codex at 1.6: within the band, so the agent's first model holds.
  account('claude', 'anthropic', 0.3, 0.5); account('codex', 'openai', 0.2, 0.5);
  expect(1.6 / 1.4).toBeLessThan(MODEL_ORDER_BAND);
  expect(decidePlacement(db, input).placement?.model).toBe('opus-x');
  // Codex at 2.0 against 1.4 is past the band: the later model wins.
  db.update(modelAccountWindows).set({ usage: 0 }).where(eq(modelAccountWindows.account, 'codex')).run();
  expect(decidePlacement(db, input).placement).toMatchObject({ model: 'gpt-x', account: 'codex' });
});

it('never lets a score overrule a hard rule or a preference', () => {
  const { db, account } = household();
  account('a-low', 'anthropic', 0.6, 0.5, ['one']); account('b-high', 'anthropic', 0.0, 0.5, ['two']);
  expect(decidePlacement(db, input).placement).toMatchObject({ box: 'two', account: 'b-high' });
  // A machine missing a required fact, a full slot, a signed-out account: never placed, however available.
  db.insert(boxFacts).values({ box: 'one', fact: 'gpu', fromOwner: true }).run();
  expect(decidePlacement(db, { ...input, needs: ['gpu'] }).placement).toMatchObject({ box: 'one', account: 'a-low' });
  db.update(modelAccountLogins).set({ state: 'signed-out' }).where(eq(modelAccountLogins.account, 'b-high')).run();
  expect(decidePlacement(db, input).placement).toMatchObject({ box: 'one', account: 'a-low' });
  db.update(modelAccountLogins).set({ state: 'signed-in' }).run();
  db.update(boxes).set({ slots: 0 }).where(eq(boxes.id, 'two')).run();
  expect(decidePlacement(db, input).placement?.account).toBe('a-low');
  db.update(boxes).set({ slots: null }).run();
  // A machine meeting every preference beats a more available one that does not.
  expect(decidePlacement(db, { ...input, prefers: ['gpu'] }).placement).toMatchObject({ box: 'one', account: 'a-low' });
  // Only the machines the job's worker capability allows.
  expect(decidePlacement(db, { ...input, eligibleBoxes: new Set(['one']) }).placement?.box).toBe('one');
  // The reserve still closes an account an inch from full, with no score in its place.
  db.update(modelAccountWindows).set({ usage: 0.96 }).where(eq(modelAccountWindows.account, 'a-low')).run();
  expect(decidePlacement(db, { ...input, eligibleBoxes: new Set(['one']) }).placement).toBeUndefined();
});

it('keeps a machine\'s decision row bounded', () => {
  const { db, account } = household();
  for (let index = 0; index < 20; index++) account(`acct-${String(index).padStart(2, '0')}`, 'anthropic', 0.3, 0.5);
  const row = decidePlacement(db, input).decision[0];
  expect(row.options).toHaveLength(12);
  expect(row.reason).toMatch(/28 more placements not kept/);
});
