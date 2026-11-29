/** Placement picks the most available workable placement (t-2444): fabricated readings only. */
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createDataSchema } from '../core/data/database.js';
import { agents, members, memberAgents, boxes, boxFacts, agentBoxes, agentModels, jobs, modelAccounts, modelAccountWindows, modelAccountBoxes, modelAccountLogins } from '../core/data/schema.js';
import { eligibleModels, workRoleCatalog } from './work-roles.js';
import { placeByFamily } from './review-families.js';
import { decidePlacement, HOLD_WAIT_REASON, MODEL_ORDER_BAND, pick, QUOTA_REFRESH_REASON, START_SCORE_STEP, type Workable } from './placement.js';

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
  // The reason, read by whoever may read the job, never carries a score or a window: those are in options only.
  expect(decided.decision[0]).toMatchObject({ outcome: 'taken', reason: expect.stringMatching(/most available/i) });
  for (const row of decided.decision) expect(row.reason).not.toMatch(/\d|week/);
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

it('keeps a hold\'s end for the deadline when the held account\'s reading is also full (round 4 referee)', () => {
  const { db, account } = household();
  // The only account: its week reads full, and a failed attempt holds it three days.
  account('only', 'anthropic', 0.99, 0.5);
  db.insert(jobs).values({ id: 'job-old', agent: 'art', title: 'Old', state: 'failed', brief: '', houseRepository: '', houseFile: '', houseBranch: '', model: 'opus-x', account: 'only', startedByKind: 'agent', startedBy: 'art',
    queuedAt: now, endedAt: now, failedReason: 'usage-limit', limitedUntil: later(72 * hour) }).run();
  const decided = decidePlacement(db, input);
  expect(decided.placement).toBeUndefined();
  expect(decided).toMatchObject({ quotaLimited: true, heldUntil: later(72 * hour) });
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
  // In its own words, not a full window's, and with when the hold ends.
  expect(waiting).toMatchObject({ quotaLimited: true, quotaWaitReason: HOLD_WAIT_REASON, heldUntil: later(60_000) });
  expect(waiting.decision[0].reason).toBe(HOLD_WAIT_REASON);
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

it('takes a newly allowed higher-ranked model for the same tag-selected role inside the band', () => {
  const { db, account } = household();
  account('claude', 'anthropic', 0.3, 0.5);
  account('codex', 'openai', 0.2, 0.5);
  const [role] = workRoleCatalog.parse([{ agent: 'art', id: 'build', description: 'Build', tags: ['coding'] }]);
  const catalog = [{ ...roles[2], ranks: { coding: 2, review: 1 } }];
  const place = (purpose: 'coding' | 'review') => decidePlacement(db, {
    ...input, purpose, roles: eligibleModels(role, catalog, new Set(['codex', 'claude'])),
  });
  expect(place('coding').placement?.model).toBe('gpt-x');
  catalog.push({ ...roles[0], model: 'new-x', ranks: { coding: 1, review: 2 } });
  expect(place('coding').placement?.model).toBe('gpt-x'); // The agent must allow the model.
  db.insert(agentModels).values({ agent: 'art', model: 'new-x', position: 3 }).run();
  expect(place('coding')).toMatchObject({ placement: { model: 'new-x' }, decision: [
    { outcome: 'taken', reason: expect.stringContaining('new-x at coding rank 1') }, { outcome: 'passed' },
  ] });
  expect(place('review').placement?.model).toBe('gpt-x');
  db.update(modelAccountWindows).set({ usage: 0 }).where(eq(modelAccountWindows.account, 'codex')).run();
  expect(place('coding').placement?.model).toBe('gpt-x'); // The higher rank lies outside the band.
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

it('picks the same placement whatever order the placements come in, with three models', () => {
  // 1.0, 1.2 and 1.45 (or 1.4): pairwise, each beats the next and the last beats the first. Read as a set, the
  // best is the last; the earliest model within the band of it is the second.
  for (const scores of [[1.0, 1.2, 1.45], [1.0, 1.2, 1.4]]) {
    const all: Workable[] = scores.map((score, order) => ({ placement: { box: 'one', model: `m${order}`, account: `a${order}`, harness: 'h' }, score, window: 'week', order, boxOrder: 0 }));
    const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    expect(orders.map(order => pick(order.map(index => all[index]))?.placement.model)).toEqual(Array(6).fill('m1'));
  }
});

it('picks the same placement whatever the machines\' order, each machine holding one model', () => {
  const client = new Database(':memory:'); opened.push(client);
  const db = createDataSchema(client, () => now);
  db.insert(members).values({ id: 'owner', role: 'owner', joinedAt: now }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  db.insert(memberAgents).values({ member: 'owner', agent: 'art' }).run();
  const three = [0, 1, 2].map(index => ({ model: `m${index}`, provider: `p${index}`, harness: 'h', series: `s${index}` }));
  db.insert(agentModels).values(three.map((role, position) => ({ agent: 'art', model: role.model, position }))).run();
  // Room left over half a week left: 1.0, 1.2 and 1.45.
  [0.5, 0.4, 0.275].forEach((used, index) => {
    const box = `box-${index}`, id = `acct-${index}`;
    db.insert(boxes).values({ id: box, name: box, owner: 'owner', sameMachineAsLoom: false, hostsAny: true, reportOnly: false, alwaysOn: false, enrolledAt: now, lastSeenAt: now }).run();
    db.insert(agentBoxes).values({ agent: 'art', box, position: index }).run();
    db.insert(modelAccounts).values({ id, owner: 'owner', provider: `p${index}`, label: id, hasRoom: true, usageReadSucceeded: true }).run();
    db.insert(modelAccountWindows).values({ account: id, window: 'week', usage: used, usageReadAt: now, resetsAt: later(week / 2), durationMs: week }).run();
    db.insert(modelAccountBoxes).values({ account: id, box }).run();
    db.insert(modelAccountLogins).values({ account: id, box, harness: 'h', place: 'containers', state: 'signed-in', checkedAt: now, since: now, learnedFrom: 'check' }).run();
  });
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  expect(orders.map(order => {
    order.forEach((index, position) => db.update(agentBoxes).set({ position }).where(eq(agentBoxes.box, `box-${index}`)).run());
    return decidePlacement(db, { agent: 'art', now, roles: three }).placement?.model;
  })).toEqual(Array(6).fill('m1'));
});

it('lowers an account\'s score for each start since its last reading, so a burst spreads', () => {
  const { db, account } = household();
  // 1.4 and 1.3: the first is placed; one start on it since its reading takes it to 1.2, and the next goes to the other.
  account('a-top', 'anthropic', 0.3, 0.5); account('b-next', 'anthropic', 0.35, 0.5);
  expect(decidePlacement(db, input).placement?.account).toBe('a-top');
  const started = (id: string, account: string, claimedAt: string) => db.insert(jobs).values({ id, agent: 'art', title: id, state: 'running', brief: '', houseRepository: '', houseFile: '',
    houseBranch: '', model: 'opus-x', account, startedByKind: 'agent', startedBy: 'art', queuedAt: now, claimedAt }).run();
  // A start at the reading's own time is in the reading; a later one is not.
  started('job-read', 'a-top', now);
  expect(decidePlacement(db, input).placement?.account).toBe('a-top');
  started('job-1', 'a-top', later(1_000));
  expect(START_SCORE_STEP).toBe(0.2);
  const decided = decidePlacement(db, input);
  expect(decided.placement?.account).toBe('b-next');
  expect(decided.decision[0].options).toEqual(expect.arrayContaining([{ model: 'opus-x', account: 'a-top', score: 1.2, window: 'week' }]));
  // A new reading takes the start in, and the step with it.
  db.update(modelAccountWindows).set({ usageReadAt: later(2_000) }).where(eq(modelAccountWindows.account, 'a-top')).run();
  expect(decidePlacement(db, { ...input, now: later(2_000) }).placement?.account).toBe('a-top');
});

it('says a job waits on held accounts from their state, however many placements a machine has', () => {
  const { db, account } = household();
  for (let index = 0; index < 20; index++) {
    const id = `acct-${String(index).padStart(2, '0')}`;
    account(id, 'anthropic', 0.3, 0.5);
    db.insert(jobs).values({ id: `job-${id}`, agent: 'art', title: 'Old', state: 'failed', brief: '', houseRepository: '', houseFile: '', houseBranch: '', model: 'opus-x', account: id,
      startedByKind: 'agent', startedBy: 'art', queuedAt: now, endedAt: now, failedReason: 'usage-limit', limitedUntil: later((index + 1) * hour) }).run();
  }
  const decided = decidePlacement(db, input);
  expect(decided.placement).toBeUndefined();
  // More than OPTIONS_KEPT placements: the reason has a count after it, and the wait is still read from the holds.
  expect(decided.decision[0].reason).toMatch(/more placements not kept/);
  expect(decided).toMatchObject({ quotaLimited: true, quotaWaitReason: HOLD_WAIT_REASON, heldUntil: later(20 * hour) });
});

it('keeps a machine\'s decision row bounded', () => {
  const { db, account } = household();
  for (let index = 0; index < 20; index++) account(`acct-${String(index).padStart(2, '0')}`, 'anthropic', 0.3, 0.5);
  const row = decidePlacement(db, input).decision[0];
  expect(row.options).toHaveLength(12);
  expect(row.reason).toMatch(/28 more placements not kept/);
});

it('waits for a review family whose usage reading failed on a live machine where it is signed in, rather than skipping it (t-2450 item 3)', () => {
  const { db, account } = household();
  account('claude-acct', 'anthropic', 0.2, 0.5);
  account('codex-acct', 'openai', 0.2, 0.5);
  // The worker's last reading of the Codex account failed (account-usage.ts): no room loom can count, signed in all the same.
  db.update(modelAccounts).set({ hasRoom: false, usageReadSucceeded: false }).where(eq(modelAccounts.id, 'codex-acct')).run();
  const decide = (asked: Parameters<typeof decidePlacement>[1]) => decidePlacement(db, asked);
  const codex = decidePlacement(db, { ...input, roles: roles.filter(role => role.harness === 'codex') });
  expect(codex).toMatchObject({ readingFailed: true });
  expect(codex.placement).toBeUndefined();
  // The loop's order is Codex, then the author's Claude: it waits for Codex, and never falls to Claude.
  const waited = placeByFamily(decide, input, ['codex', 'claude']);
  expect(waited.placement).toBeUndefined();
  expect(waited.readingFailed).toBe(true);
  // Placement with Claude in the roles still places Claude as before: only a review in the loop reads the flag.
  expect(decidePlacement(db, input).placement?.harness).toBe('claude');
  // Signed out of Codex: not workable at all, so the next family is tried.
  db.update(modelAccountLogins).set({ state: 'signed-out' }).where(and(eq(modelAccountLogins.account, 'codex-acct'), eq(modelAccountLogins.harness, 'codex'))).run();
  expect(placeByFamily(decide, input, ['codex', 'claude']).placement?.harness).toBe('claude');
  // Signed in again: it waits for Codex again.
  db.update(modelAccountLogins).set({ state: 'signed-in' }).where(eq(modelAccountLogins.account, 'codex-acct')).run();
  expect(placeByFamily(decide, input, ['codex', 'claude']).placement).toBeUndefined();
  // Its only machine has gone quiet: no live machine, so the next family is tried.
  db.update(modelAccountBoxes).set({ box: 'two' }).where(eq(modelAccountBoxes.account, 'codex-acct')).run();
  db.update(modelAccountLogins).set({ box: 'two' }).where(eq(modelAccountLogins.account, 'codex-acct')).run();
  db.update(boxes).set({ lastSeenAt: '2026-11-01T00:00:00.000Z' }).where(eq(boxes.id, 'two')).run();
  expect(placeByFamily(decide, input, ['codex', 'claude']).placement?.harness).toBe('claude');
});
