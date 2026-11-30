import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { eq, notInArray, sql } from 'drizzle-orm';
import { createDataSchema } from '../core/data/database.js';
import { Conversations } from '../core/conversations/index.js';
import { agents, members, projects, triggers, boxes, agentModels, agentRunSettings, conversations, inbox, jobNeeds, jobs, modelAccounts, modelAccountWindows, threads as threadRows } from '../core/data/schema.js';
import { Jobs, QUEUE_DEADLINE_MS, INPUT_RETRY_MS, agentMailAdmission } from './jobs.js';
import { INPUT_FAILURE_NOTICE, INPUT_FAILURE_NOTICE_AFTER } from './input-notice.js';
import { BODY_EXIT, LOOM_EXIT, WORKER_EXIT, exitStage } from './job-exit.js';
import { LIMIT_HOLD_MAX_MS, RATE_LIMIT_HOLD_MS, USAGE_LIMIT_HOLD_MS } from './limit-hold.js';
import { FakeClock } from '../core/clock.js';
import { SettledInbox } from '../core/tempo/settle.js';
import { defaultTimings } from '../core/tempo/volume.js';

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
/** The job working in the conversation: its one job that has not ended. */
const working = (f: { db: ReturnType<typeof createDataSchema> }) => f.db.select().from(jobs).where(notInArray(jobs.state, ['done', 'failed', 'lost', 'stopped'])).all().map(job => job.id);
function fixture(venue: 'loom' | 'handoff' | 'wake' = 'wake') {
  const client = new Database(':memory:'); opened.push(client);
  let at = '2026-11-14T20:00:00.000Z';
  const now = () => at, db = createDataSchema(client, now);
  db.insert(members).values({ id: 'owner', role: 'owner', joinedAt: at }).run();
  db.insert(projects).values({ id: 'pond', name: 'Pond' }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  db.insert(boxes).values({ id: 'worker', name: 'Worker', owner: 'owner', sameMachineAsLoom: true, hostsAny: true, reportOnly: false, alwaysOn: false, enrolledAt: at, lastSeenAt: at }).run();
  db.insert(agentModels).values({ agent: 'art', model: 'primary', position: 0 }).run();
  db.insert(agentRunSettings).values({ agent: 'art', houseRepository: 'https://example.org/house', houseFile: 'Housefile', houseBranch: 'main', nestedContainers: false, gpu: true }).run();
  const comms = new Conversations(db, now), runtime = new Jobs(db, now);
  const conversation = comms.open({ agent: 'art', venue, place: 'thread', label: 'Reply', project: 'pond', member: venue === 'wake' ? null : 'owner' });
  const send = () => comms.send({ toKind: 'agent', to: 'art', conversation: conversation.id, source: venue === 'loom' ? 'thread' : venue === 'wake' ? 'trigger' : 'handoff', fromKind: venue === 'loom' ? 'person' : 'agent', fromId: venue === 'loom' ? 'owner' : 'art', words: venue === 'handoff' ? null : 'Hello' });
  const tick = (ms: number) => { at = new Date(Date.parse(at) + ms).toISOString(); };
  return { db, comms, runtime, conversation, send, tick, now };
}
it('admits nonempty inbox once and snapshots house, model, labels and needs', () => {
  const f = fixture();
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  f.send();
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job).toMatchObject({ agent: 'art', conversation: f.conversation.id, title: 'Reply', model: 'primary', state: 'queued', houseFile: 'Housefile', startedByKind: 'agent', startedBy: 'art', project: 'pond', member: null, brief: 'Hello' });
  expect(f.runtime.admit(f.conversation.id)?.id).toBe(job.id);
  expect(f.db.select().from(jobNeeds).all()).toEqual([{ job: job.id, need: 'gpu' }]);
  f.db.update(agentRunSettings).set({ houseFile: 'changed' }).run();
  expect(f.runtime.get(job.id).houseFile).toBe('Housefile');
  expect(working(f)).toEqual([job.id]);
});
it('claims once, rejects other workers, takes mail only when running and preserves confirmed receipts', () => {
  const f = fixture(), mail = f.send(), job = f.runtime.admit(f.conversation.id)!;
  f.tick(100);
  expect(f.runtime.claim(job.id, 'worker')).toMatchObject({ state: 'starting', claimedAt: f.now(), heardAt: f.now() });
  expect(f.runtime.claim(job.id, 'worker')).toBeUndefined();
  expect(() => f.comms.take(f.conversation.id, job.id)).toThrow();
  expect(() => f.runtime.started(job.id, 'foreign', 'image')).toThrow();
  expect(f.runtime.started(job.id, 'worker', 'image').build).toBe('image');
  // A late or repeated report changes nothing once the job is running.
  expect(f.runtime.started(job.id, 'worker', 'other-image')).toMatchObject({ state: 'running', build: 'image' });
  expect(f.comms.take(f.conversation.id, job.id).map(row => row.id)).toEqual([mail.id]);
  const receipt = f.comms.confirm(mail.id, job.id);
  f.tick(100);
  expect(f.runtime.heartbeat(job.id, 'worker', 'running')).toMatchObject({ state: 'running', heardAt: f.now() });
  // The row keeps whose code the worker says it is.
  expect(f.runtime.finish(job.id, 'worker', 0, 'complete', 'body').job).toMatchObject({ state: 'done', exitCode: 0, exitBy: 'body', logTail: 'complete', build: 'image' });
  expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'done', job: job.id, doneAt: receipt.doneAt });
  expect(working(f)).toEqual([]);
  expect(() => f.runtime.heartbeat(job.id, 'worker', 'running')).toThrow();
});
it('runs a job that finished without settling its own mail again only under the bounded retry chain', () => {
  // A body that leaves with exit 0 and never took or confirmed the mail it was admitted for (a machine's own
  // runner has no credential to do either), and one that took it and left it unconfirmed.
  for (const take of [false, true]) {
    const f = fixture(), mail = f.send();
    let job = f.runtime.admit(f.conversation.id)!;
    for (let n = 0; n < 4; n++) {
      f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
      if (take) f.comms.take(f.conversation.id, job.id);
      const result = f.runtime.finish(job.id, 'worker', 0);
      expect(result.job).toMatchObject({ state: 'done', exitCode: 0, endedNote: 'Finished without settling its mail' });
      if (n === 3) { expect(result.retry).toBeUndefined(); break; }
      expect(result.retry).toMatchObject({ retryOf: job.id, state: 'queued' });
      expect(f.db.select().from(inbox).where(eq(inbox.id, mail.id)).get()).toMatchObject({ state: 'waiting', job: result.retry!.id });
      // Asking admission again starts nothing new: the retry is the conversation's job.
      expect(f.runtime.admit(f.conversation.id)?.id).toBe(result.retry!.id);
      job = result.retry!; f.tick(120_000);
    }
    // The chain is spent. The mail stays with the last attempt and is not admitted again until fresh mail arrives.
    expect(f.db.select().from(inbox).where(eq(inbox.id, mail.id)).get()).toMatchObject({ state: 'waiting', job: job.id });
    expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
    expect(f.db.select().from(jobs).all()).toHaveLength(4);
    f.send();
    expect(f.runtime.admit(f.conversation.id)).toMatchObject({ state: 'queued', retryOf: null });
  }
});
it('hands what a finished body left as fresh mail only when that body confirmed part of its mail', () => {
  const f = fixture(), first = f.send(), second = f.send(), job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  f.comms.take(f.conversation.id, job.id); f.comms.confirm(first.id, job.id);
  const result = f.runtime.finish(job.id, 'worker', 0);
  expect(result.job).toMatchObject({ state: 'done', endedNote: null }); expect(result.retry).toBeUndefined();
  expect(f.db.select().from(inbox).where(eq(inbox.id, second.id)).get()).toMatchObject({ state: 'waiting', job: null });
  expect(f.runtime.admit(f.conversation.id)).toMatchObject({ state: 'queued', retryOf: null });
});
it('retries a failed start three times as new linked jobs, without retrying the exhausted chain on old mail', () => {
  const f = fixture(); f.send();
  let job = f.runtime.admit(f.conversation.id)!;
  for (let n = 0; n < 4; n++) {
    // Recreate the service between attempts: the budget lives in the database.
    const runtime = new Jobs(f.db, f.now);
    expect(f.runtime.claim(job.id, 'worker')?.state).toBe('starting');
    const result = runtime.finish(job.id, 'worker', 1, 'start failed');
    expect(result.job.state).toBe('failed');
    if (n === 3) { expect(result.retry).toBeUndefined(); break; }
    expect(result.retry).toMatchObject({ retryOf: job.id, houseFile: 'Housefile', model: 'primary', box: null, state: 'queued' });
    expect(working(f)).toEqual([result.retry!.id]);
    expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'waiting', job: result.retry!.id });
    expect(f.runtime.admit(f.conversation.id)?.id).toBe(result.retry!.id);
    expect(f.runtime.claim(result.retry!.id, 'worker')).toBeUndefined();
    const backoff = 1000 * 2 ** n;
    expect(result.retry!.retryAt).toBe(new Date(Date.parse(f.now()) + backoff).toISOString());
    f.tick(backoff - 1);
    expect(runtime.claim(result.retry!.id, 'worker')).toBeUndefined();
    f.tick(1); job = result.retry!;
  }
  expect(f.db.select().from(jobs).all()).toHaveLength(4);
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  f.tick(1); f.send();
  expect(f.runtime.admit(f.conversation.id)?.state).toBe('queued');
});
it('spreads the retries of a start that failed at the worker input stage over minutes, not seconds (t-2465)', () => {
  const f = fixture(); f.send();
  let job = f.runtime.admit(f.conversation.id)!;
  for (let n = 0; n < 4; n++) {
    expect(f.runtime.claim(job.id, 'worker')?.state).toBe('starting');
    const result = f.runtime.finish(job.id, 'worker', WORKER_EXIT.input, 'Worker could not start the body: input', 'worker');
    expect(result.job).toMatchObject({ state: 'failed', exitCode: WORKER_EXIT.input, exitBy: 'worker' });
    if (n === 3) { expect(result.retry).toBeUndefined(); break; }
    // Loom could not hand over credentials: every job shares that, so a retry seconds later fails the same way.
    const wait = INPUT_RETRY_MS[n];
    expect(wait).toBeGreaterThanOrEqual(30_000);
    expect(result.retry).toMatchObject({ retryOf: job.id, state: 'queued', retryAt: new Date(Date.parse(f.now()) + wait).toISOString() });
    f.tick(wait - 1); expect(f.runtime.claim(result.retry!.id, 'worker')).toBeUndefined();
    f.tick(1); job = result.retry!;
  }
  // Three retries now cover minutes: a short stall is outlasted instead of spending every attempt.
  expect(INPUT_RETRY_MS.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(5 * 60_000);
});
it('tries a body that failed after starting again only for mail it left unconfirmed, and no more than the same three times', () => {
  const f = fixture(); f.send();
  let job = f.runtime.admit(f.conversation.id)!;
  for (let n = 0; n < 4; n++) {
    f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
    f.comms.take(f.conversation.id, job.id);
    const result = f.runtime.finish(job.id, 'worker', 2, 'ignored-prefix:' + 'x'.repeat(20_000) + ':TAIL');
    expect(result.job).toMatchObject({ state: 'failed', exitCode: 2, logTail: 'x'.repeat(16_379) + ':TAIL' });
    if (n === 3) { expect(result.retry).toBeUndefined(); break; }
    // After a body has started, the three retries wait 5 s, 30 s and 120 s: long enough in all to outlast a loom restart.
    const wait = [5_000, 30_000, 120_000][n];
    expect(result.retry).toMatchObject({ retryOf: job.id, state: 'queued', retryAt: new Date(Date.parse(f.now()) + wait).toISOString() });
    expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'waiting', job: result.retry!.id, takenAt: null });
    f.tick(wait - 1); expect(f.runtime.claim(result.retry!.id, 'worker')).toBeUndefined();
    f.tick(1); job = result.retry!;
  }
  // Out of attempts: the mail stays with the last one and no settle period admits it again.
  expect(f.db.select().from(jobs).all()).toHaveLength(4);
  expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'waiting', job: job.id });
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  f.send();
  expect(f.runtime.admit(f.conversation.id)).toMatchObject({ state: 'queued', retryOf: null });
});
it('does not run a body again when it failed after confirming its mail', () => {
  const f = fixture(), mail = f.send(), job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  f.comms.take(f.conversation.id, job.id); f.comms.confirm(mail.id, job.id);
  // A worker from before it was asked whose code this is says nothing, and the row guesses nothing.
  const unsaid = f.runtime.finish(job.id, 'worker', 14);
  expect(unsaid.retry).toBeUndefined(); expect(unsaid.job.exitBy).toBeNull(); expect(exitStage(unsaid.job.exitCode, unsaid.job.exitBy)).toBeUndefined();
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
});
it('tries a job lost while starting again, with its mail, and says in which state it went silent', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker');
  f.tick(120_001); expect(f.runtime.sweep().map(row => row.id)).toEqual([job.id]);
  // loom's own line on the ending is not in the column that holds a runner's output.
  expect(f.runtime.get(job.id)).toMatchObject({ state: 'lost', endedNote: 'Lost while starting: no worker report for 120s while loom was listening', logTail: null });
  const retry = f.db.select().from(jobs).where(eq(jobs.retryOf, job.id)).get()!;
  expect(retry).toMatchObject({ state: 'queued', box: null });
  expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'waiting', job: retry.id });
  expect(working(f)).toEqual([retry.id]);
  expect(f.runtime.admit(f.conversation.id)?.id).toBe(retry.id);
  // A worker may only discover the outage on its next pulse. Give it time to reap
  // the old attempt before allowing another worker to claim the replacement.
  f.tick(150_998);
  expect(f.runtime.claim(retry.id, 'worker')).toBeUndefined();
  f.tick(1);
  expect(f.runtime.claim(retry.id, 'worker')?.state).toBe('starting');
});
it('records a Comms Stop the same way whether the worker\'s heartbeat or the body\'s own exit brings the news', () => {
  for (const how of ['heartbeat while starting', 'body exit'] as const) {
    const f = fixture('loom'); f.send(); const job = f.runtime.admit(f.conversation.id)!;
    f.runtime.claim(job.id, 'worker');
    if (how === 'body exit') { f.runtime.started(job.id, 'worker', 'image'); f.comms.take(f.conversation.id, job.id); }
    f.db.insert(threadRows).values({ id: 'th', conversation: f.conversation.id, title: 'Reply', titledBy: 'member', pinned: false, openedAt: f.now(), lastAt: f.now(), readSeq: 0, working: true, workingSince: f.now(), workingBeat: f.now(), stopRequested: true }).run();
    if (how === 'heartbeat while starting') expect(f.runtime.takeStop(job.id)?.state).toBe('stopped');
    else {
      // A running body is the one to notice the Stop: the worker's heartbeat leaves it alone.
      expect(f.runtime.takeStop(job.id)).toBeUndefined();
      // The body saw the Stop on its own report and left before confirming its mail.
      expect(f.runtime.finish(job.id, 'worker', BODY_EXIT.stopped)).toMatchObject({ job: { state: 'stopped', exitCode: BODY_EXIT.stopped } });
    }
    // A Stop pressed in the conversation is its own reason, told apart from an owner giving the work up.
    expect(f.runtime.get(job.id)).toMatchObject({ state: 'stopped', endedBy: 'owner', endedReason: 'stop', endedAt: f.now() });
    expect(f.db.select().from(threadRows).get()).toMatchObject({ stopRequested: false, working: false });
    // The stopped work is not run again: its mail stays with the stopped job until fresh mail arrives.
    expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'waiting', job: job.id });
    expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
    expect(f.db.select().from(jobs).all()).toHaveLength(1);
  }
});
it('believes a body that says it left for a Stop only while that Stop is waiting, and a Stop its job never noticed ends with that job', () => {
  const start = (stopRequested: boolean) => {
    const f = fixture('loom'), mail = f.send(), job = f.runtime.admit(f.conversation.id)!;
    f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
    f.db.insert(threadRows).values({ id: 'th', conversation: f.conversation.id, title: 'Reply', titledBy: 'member', pinned: false, openedAt: f.now(), lastAt: f.now(), readSeq: 0, working: true, workingSince: f.now(), workingBeat: f.now(), stopRequested }).run();
    return { ...f, mail, job };
  };
  // No Stop is waiting, so the exit is an ordinary failure, tried again like any other.
  const claimed = start(false);
  expect(claimed.runtime.finish(claimed.job.id, 'worker', BODY_EXIT.stopped)).toMatchObject({ job: { state: 'failed', endedBy: null }, retry: { state: 'queued' } });
  // The body finished its work without noticing the Stop: the work is done, and the Stop goes with the job it
  // was pressed on. It is not left to stop whatever that person asks for next.
  const unnoticed = start(true);
  unnoticed.comms.take(unnoticed.conversation.id, unnoticed.job.id); unnoticed.comms.confirm(unnoticed.mail.id, unnoticed.job.id);
  expect(unnoticed.runtime.finish(unnoticed.job.id, 'worker', 0).job).toMatchObject({ state: 'done', endedBy: null });
  expect(unnoticed.db.select().from(threadRows).get()).toMatchObject({ stopRequested: false, working: false });
  // The body failed without noticing the Stop: the person asked for this work to stop, so it is not tried again.
  const failed = start(true);
  failed.comms.take(failed.conversation.id, failed.job.id);
  const ended = failed.runtime.finish(failed.job.id, 'worker', 1);
  expect(ended.job).toMatchObject({ state: 'stopped', endedReason: 'stop', exitCode: 1 }); expect(ended.retry).toBeUndefined();
  expect(failed.db.select().from(threadRows).get()).toMatchObject({ stopRequested: false, working: false });
  // The same when its worker goes silent: lost work someone asked to stop is stopped, not run again.
  const silent = start(true);
  silent.comms.take(silent.conversation.id, silent.job.id); silent.tick(10 * 60_000);
  expect(silent.runtime.sweep().map(job => job.state)).toEqual(['stopped']);
  expect(silent.db.select().from(threadRows).get()).toMatchObject({ stopRequested: false, working: false });
  expect(silent.runtime.admit(silent.conversation.id)).toBeUndefined();
});
it('admits new mail during failure and in the same clock tick after termination', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  f.comms.take(f.conversation.id, job.id);
  f.send(); // Untaken mail arriving during the body, with the same timestamp.
  f.runtime.finish(job.id, 'worker', 1);
  const next = f.runtime.admit(f.conversation.id)!;
  expect(next.id).not.toBe(job.id);
  f.runtime.stop(next.id, 'owner', 'reset');
  f.send();
  expect(f.runtime.admit(f.conversation.id)?.state).toBe('queued');
});
it('attributes automatic schedule/unknown admission to the receiving agent', () => {
  const f = fixture();
  f.comms.send({ toKind: 'agent', to: 'art', conversation: f.conversation.id, source: 'trigger', fromKind: 'schedule', words: 'Scheduled work' });
  f.comms.send({ toKind: 'agent', to: 'art', conversation: f.conversation.id, source: 'notice', fromKind: 'unknown', words: 'Notice' });
  // One job holds one asker's mail: the schedule's firing is the agent's own work, and the notice is from a sender
  // nobody can name. The older piece is jobbed first, the other after it.
  const first = f.runtime.admission(f.conversation.id);
  expect(first).toMatchObject({ started: true, behind: true, job: { startedByKind: 'agent', startedBy: 'art', brief: 'Scheduled work' } });
  f.db.update(inbox).set({ state: 'done' }).where(eq(inbox.job, first.job!.id)).run(); f.db.update(jobs).set({ state: 'done' }).where(eq(jobs.id, first.job!.id)).run();
  expect(f.runtime.admit(f.conversation.id)).toMatchObject({ startedByKind: 'agent', startedBy: 'art', brief: 'Notice' });
});
it('marks silent jobs lost after the boundary and rejects late worker events', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  f.comms.take(f.conversation.id, job.id);
  f.tick(120_000); expect(f.runtime.sweep()).toEqual([]);
  f.tick(1); expect(f.runtime.sweep().map(row => row.id)).toEqual([job.id]);
  expect(f.runtime.get(job.id).state).toBe('lost');
  expect(() => f.runtime.finish(job.id, 'worker', 0)).toThrow();
  expect(f.db.select().from(inbox).get()?.state).toBe('waiting');
  expect(f.runtime.admit(f.conversation.id)?.state).toBe('queued');
});
it('keeps a building worker alive without allowing heartbeat to skip or reverse startup', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker');
  expect(() => f.runtime.heartbeat(job.id, 'worker', 'running')).toThrow();
  f.tick(120_000); f.runtime.heartbeat(job.id, 'worker', 'starting');
  f.tick(120_000); expect(f.runtime.sweep()).toEqual([]);
  f.runtime.started(job.id, 'worker', 'image');
  expect(() => f.runtime.heartbeat(job.id, 'worker', 'starting')).toThrow();
});
it('stops queued work and records who reset it without accepting a later claim', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  expect(f.runtime.stop(job.id, 'owner', 'reset')).toMatchObject({ state: 'stopped', endedBy: 'owner', endedReason: 'reset' });
  expect(f.runtime.claim(job.id, 'worker')).toBeUndefined();
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  expect(f.db.select().from(jobs).where(eq(jobs.id, job.id)).get()?.endedAt).toBe(f.now());
});

it('excludes muted mail from admission, snapshots and retry attribution', () => {
  const f = fixture(), muted = f.send();
  f.db.update(inbox).set({ volume: 'mute', words: 'Muted words' }).where(eq(inbox.id, muted.id)).run();
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  f.send();
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job.brief).toBe('Hello');
  expect(f.db.select().from(inbox).where(eq(inbox.id, muted.id)).get()).toMatchObject({ state: 'waiting', job: null });
  f.runtime.claim(job.id, 'worker');
  const retry = f.runtime.finish(job.id, 'worker', 1).retry!;
  expect(retry.brief).toBe('Hello');
  expect(f.db.select().from(inbox).where(eq(inbox.id, muted.id)).get()).toMatchObject({ state: 'waiting', job: null });
  f.runtime.stop(retry.id, 'owner', 'reset');
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
});

it('keeps private Comms words out of the durable job brief and retry snapshots', () => {
  const f = fixture('loom'); const mail = f.send();
  f.db.update(inbox).set({ words: 'PRIVATE_PROMPT_MARKER' }).where(eq(inbox.id, mail.id)).run();
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job.brief).toBe('');
  f.runtime.claim(job.id, 'worker');
  const result = f.runtime.finish(job.id, 'worker', 1, 'PRIVATE_LAUNCH_DIAGNOSTIC');
  expect(result.job.logTail).toBeNull(); expect(result.retry?.brief).toBe('');
  expect(JSON.stringify(f.db.select().from(jobs).all())).not.toContain('PRIVATE_');
  expect(result.retry?.retryOf).toBe(job.id);
});
it('copies no words of a direct message into a job, whoever sent it', () => {
  // A direct message from someone outside the household has no member to be private to; its words still
  // belong in the conversation's mail and nowhere a job row can show them.
  const f = fixture(); f.db.update(conversations).set({ direct: true }).run(); f.send();
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job.brief).toBe('');
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  expect(f.runtime.finish(job.id, 'worker', 2, 'DIRECT_REPLY_MARKER')).toMatchObject({ job: { logTail: null }, retry: { brief: '' } });
});
for (const exitCode of [0, 2]) it(`does not retain private body output after exit ${exitCode}`, () => {
  const f = fixture('loom'); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  const result = f.runtime.finish(job.id, 'worker', exitCode, 'PRIVATE_REPLY_MARKER');
  expect(result.job).toMatchObject({ state: exitCode === 0 ? 'done' : 'failed', exitCode, logTail: null, build: 'image' });
  expect(f.runtime.get(job.id).logTail).toBeNull();
  // Either body left its mail unconfirmed, so it is tried again; the successor carries no words either.
  expect(result.retry).toMatchObject({ brief: '', logTail: null });
  expect(JSON.stringify(f.db.select().from(jobs).all())).not.toContain('PRIVATE_');
});

it('withholds output if a non-null conversation reference cannot be resolved', () => {
  const f = fixture('loom'); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  // Corrupt only this in-memory fixture, never a home or installed database.
  f.db.$client.pragma('foreign_keys = OFF');
  f.db.delete(conversations).where(eq(conversations.id, f.conversation.id)).run();
  expect(f.runtime.finish(job.id, 'worker', 0, 'PRIVATE_MISSING_CONTEXT').job.logTail).toBeNull();
  expect(f.runtime.get(job.id).logTail).toBeNull();
});
it('keeps an unbound job brief and the final log lines', () => {
  const f = fixture(); f.send(); const snapshot = f.runtime.admit(f.conversation.id)!;
  f.db.insert(jobs).values({ ...snapshot, id: 'unbound', conversation: null, box: 'worker', state: 'running', brief: 'unbound instructions', build: 'image' }).run();
  const tail = 'n'.repeat(16_374) + 'last-16384';
  const result = f.runtime.finish('unbound', 'worker', 0, 'OLD '.repeat(5000) + tail);
  expect(result.job).toMatchObject({ state: 'done', brief: 'unbound instructions', logTail: tail });
  expect(f.runtime.get('unbound').logTail).toBe(tail); expect(result.retry).toBeUndefined();
});

it('does not copy a legacy private brief into a new failed-start retry', () => {
  const f = fixture('loom'); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.db.update(jobs).set({ brief: 'LEGACY_PRIVATE_WORDS' }).where(eq(jobs.id, job.id)).run();
  expect(f.runtime.workerBrief(job.id)).toBe('');
  f.runtime.claim(job.id, 'worker');
  const result = f.runtime.finish(job.id, 'worker', 1, 'PRIVATE_DIAGNOSTIC');
  expect(result.retry?.brief).toBe(''); expect(result.job.logTail).toBeNull();
  expect(f.runtime.get(result.retry!.id).brief).toBe('');
  expect(f.runtime.get(job.id).brief).toBe('LEGACY_PRIVATE_WORDS');
});

for (const venue of ['wake', 'handoff', 'loom'] as const) it(`keeps dim admission and retry briefs to one line for ${venue}`, () => {
  const f = fixture(venue); f.send(); const dim = f.send();
  f.db.update(inbox).set({ volume: 'dim', words: '\n  First dim line  \nDETAILS_MUST_NOT_REACH_THE_BODY' }).where(eq(inbox.id, dim.id)).run();
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job.brief).toBe(venue === 'wake' ? 'Hello\n\nFirst dim line' : '');
  expect(f.runtime.workerBrief(job.id)).toBe(job.brief); f.runtime.claim(job.id, 'worker');
  const retry = f.runtime.finish(job.id, 'worker', 1).retry!;
  expect(retry.brief).toBe(job.brief); expect(f.runtime.workerBrief(retry.id)).toBe(job.brief);
  expect(JSON.stringify(f.db.select().from(jobs).all())).not.toContain('DETAILS_MUST_NOT_REACH_THE_BODY');
  expect(f.db.select().from(inbox).where(eq(inbox.id, dim.id)).get()).toMatchObject({ state: 'waiting', job: retry.id, volume: 'dim' });
});

for (const separator of ['\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029']) it('keeps dim paragraphs out of worker briefs across supported line separators', () => {
  const f = fixture(), item = f.send(); f.db.update(inbox).set({ volume: 'dim', words: ' Summary '+separator+'Details' }).where(eq(inbox.id, item.id)).run();
  expect(f.runtime.admit(f.conversation.id)?.brief).toBe('Summary');
});
it('preserves full multiline public mail in the same admission with a dim item', () => {
  const f = fixture(), full = f.send(), dim = f.send();
  f.db.update(inbox).set({ words: 'Full first\nFull second' }).where(eq(inbox.id, full.id)).run();
  f.db.update(inbox).set({ volume: 'dim', words: 'Dim first\nDim second' }).where(eq(inbox.id, dim.id)).run();
  expect(f.runtime.admit(f.conversation.id)?.brief).toBe('Full first\nFull second\n\nDim first');
});

it('ends a job no machine took within the queue deadline, with a record of why, and lets fresh mail start again', () => {
  const f = fixture(), mail = f.send(), job = f.runtime.admit(f.conversation.id)!;
  f.tick(QUEUE_DEADLINE_MS); expect(f.runtime.sweep()).toEqual([]);
  f.tick(1);
  const [ended] = f.runtime.sweep();
  expect(ended).toMatchObject({ id: job.id, state: 'failed', exitCode: LOOM_EXIT.unplaced, endedAt: f.now(), box: null });
  expect(ended.endedNote).toMatch(/^Never started: no machine took it within 24 hours/); expect(ended.logTail).toBeNull();
  expect(ended.exitBy).toBe('loom'); expect(exitStage(ended.exitCode, ended.exitBy)).toBe('loom unplaced');
  expect(working(f)).toEqual([]);
  // No next attempt: it would only wait as long again. The mail stays with the ended job until fresh mail arrives.
  expect(f.db.select().from(jobs).all()).toHaveLength(1);
  expect(f.db.select().from(inbox).where(eq(inbox.id, mail.id)).get()).toMatchObject({ state: 'waiting', job: job.id });
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  f.send();
  expect(f.runtime.admit(f.conversation.id)).toMatchObject({ state: 'queued', retryOf: null });
});
it('counts the queue deadline of a retry from when it could first be claimed', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker');
  const retry = f.runtime.finish(job.id, 'worker', 1).retry!;
  f.tick(Date.parse(retry.retryAt!) - Date.parse(f.now()) + QUEUE_DEADLINE_MS); expect(f.runtime.sweep()).toEqual([]);
  f.tick(1); expect(f.runtime.sweep()).toMatchObject([{ id: retry.id, state: 'failed', exitCode: LOOM_EXIT.unplaced }]);
});
it('counts silence from now for a job stamped later than now, as after the server clock is set back', () => {
  const f = fixture(); f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  f.tick(-600_000);
  expect(f.runtime.sweep()).toEqual([]);
  expect(f.runtime.get(job.id)).toMatchObject({ state: 'running', heardAt: f.now() });
  f.tick(120_000); expect(f.runtime.sweep()).toEqual([]);
  f.tick(1); expect(f.runtime.sweep()).toMatchObject([{ id: job.id, state: 'lost' }]);
});
it.each([
  ['no model to run on', (f: ReturnType<typeof fixture>) => { f.db.delete(agentModels).run(); }, (f: ReturnType<typeof fixture>) => { f.db.insert(agentModels).values({ agent: 'art', model: 'primary', position: 0 }).run(); }],
  ['no run settings', (f: ReturnType<typeof fixture>) => { f.db.delete(agentRunSettings).run(); }, (f: ReturnType<typeof fixture>) => { f.db.insert(agentRunSettings).values({ agent: 'art', houseRepository: 'r', houseFile: 'Housefile', houseBranch: 'main', nestedContainers: false, gpu: false }).run(); }],
  ['been removed', (f: ReturnType<typeof fixture>) => { f.db.update(agents).set({ removedAt: f.now() }).run(); }, (f: ReturnType<typeof fixture>) => { f.db.update(agents).set({ removedAt: null }).run(); }],
] as const)('tells the owner once why mail did not become a job when the agent has %s, and closes the notice when it does', (why, breakIt, mend) => {
  const f = fixture(); breakIt(f); f.send();
  const notices = () => f.db.select().from(inbox).where(eq(inbox.source, 'notice')).all();
  expect(f.runtime.admission(f.conversation.id)).toEqual({ declined: expect.stringContaining(why), noticed: true });
  expect(notices()).toMatchObject([{ toKind: 'person', to: 'owner', state: 'waiting' }]);
  expect(notices()[0].words).toContain(why); expect(notices()[0].words).toContain('art');
  // Asked again, as every later settling does, and with more mail: still the one notice, and nothing new to announce.
  f.send();
  expect(f.runtime.admission(f.conversation.id)).toEqual({ declined: expect.stringContaining(why), noticed: false });
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  expect(notices()).toHaveLength(1);
  mend(f);
  expect(f.runtime.admit(f.conversation.id)).toMatchObject({ state: 'queued' });
  expect(notices()).toMatchObject([{ state: 'resolved' }]);
});
it('records an admission that threw as a notice, and offers the rest of the batch', () => {
  const f = fixture(), mail = f.send(), changed = vi.fn();
  const broken = new Jobs(f.db, f.now);
  vi.spyOn(broken, 'admission').mockImplementationOnce(() => { throw new Error('disk I/O error\nwith private detail'); });
  expect(agentMailAdmission(broken, changed)({ kind: 'agent', id: 'art' }, [mail])).toBe(false);
  const notice = f.db.select().from(inbox).where(eq(inbox.source, 'notice')).get();
  expect(notice).toMatchObject({ to: 'owner', state: 'waiting' });
  expect(notice?.words).toContain('disk I/O error'); expect(notice?.words).not.toContain('private detail');
  expect(changed).toHaveBeenCalledOnce();
  expect(agentMailAdmission(broken, changed)({ kind: 'agent', id: 'art' }, [mail])).toBe(true);
  expect(f.db.select().from(inbox).where(eq(inbox.source, 'notice')).get()?.state).toBe('resolved');
});
/** Mail and jobs as the program joins them: Tempo's settled inbox offering each batch to agentMailAdmission,
 * and told again (as the root tells it) whenever a job ends. */
function settledFixture() {
  const f = fixture(), clock = new FakeClock(Date.parse(f.now()));
  const settled = new SettledInbox(f.db, clock, agentMailAdmission(f.runtime, () => {}));
  const settle = () => { settled.changed(); clock.advance(defaultTimings.settleSeconds * 1000); };
  const unended = (conversation = f.conversation.id) => f.db.select().from(jobs).where(eq(jobs.conversation, conversation)).all().filter(job => !['done', 'failed', 'lost', 'stopped'].includes(job.state));
  /** A running body that has taken its batch, with a second message arriving behind it. */
  const busy = () => {
    const first = f.send(); settle();
    const [job] = unended();
    f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
    f.comms.take(f.conversation.id, job.id);
    const late = f.send(); settle();
    expect(unended().map(row => row.id)).toEqual([job.id]);
    expect(f.db.select().from(inbox).where(eq(inbox.id, late.id)).get()).toMatchObject({ state: 'waiting', job: null });
    return { first, late, job };
  };
  return { ...f, clock, settled, settle, unended, busy };
}
it.each([
  ['finishes', (f: ReturnType<typeof settledFixture>, job: string) => { f.runtime.finish(job, 'worker', 0); }],
  ['fails', (f: ReturnType<typeof settledFixture>, job: string) => { f.runtime.finish(job, 'worker', 1); }],
  ['is stopped', (f: ReturnType<typeof settledFixture>, job: string) => { f.runtime.stop(job, 'owner', 'reset'); }],
  ['is lost', (f: ReturnType<typeof settledFixture>, job: string) => { f.tick(600_000); expect(f.runtime.sweep().map(row => row.state)).toEqual(['lost']); }],
])('starts work for mail that arrived behind a running body once that job %s', (_, end) => {
  const f = settledFixture(), { first, late, job } = f.busy();
  // The body answered what it took, so nothing of its own is left to try again.
  f.comms.confirm(first.id, job.id);
  end(f, job.id);
  // What the root does when a job ends: tell Tempo that capacity changed. No other mail arrives.
  f.settled.changed();
  const next = f.unended();
  expect(next).toHaveLength(1);
  expect(next[0].id).not.toBe(job.id);
  expect(f.db.select().from(inbox).where(eq(inbox.id, late.id)).get()).toMatchObject({ state: 'waiting', job: next[0].id });
  f.settled.close();
});
it('starts work for late mail after the last attempt of a failed job, and not while a retry is queued', () => {
  const f = settledFixture(), { late, job } = f.busy();
  // The body died with its batch unconfirmed: the batch is tried again, and the late mail waits behind the retry.
  const { retry } = f.runtime.finish(job.id, 'worker', 1);
  // The returned batch is a change to the agent's waiting mail, so it settles again before it is offered.
  f.settle();
  expect(f.unended().map(row => row.id)).toEqual([retry!.id]);
  expect(f.db.select().from(inbox).where(eq(inbox.id, late.id)).get()).toMatchObject({ job: null });
  f.runtime.stop(retry!.id, 'owner', 'write-off');
  f.settled.changed();
  const next = f.unended();
  expect(next).toHaveLength(1);
  expect(f.db.select().from(inbox).where(eq(inbox.id, late.id)).get()).toMatchObject({ job: next[0].id });
  f.settled.close();
});
it('starts work for late mail in one conversation when the same batch held new mail for another', () => {
  const f = settledFixture(), { first, late, job } = f.busy();
  const other = f.comms.open({ agent: 'art', venue: 'wake', place: 'elsewhere', label: 'Other', project: 'pond', member: null });
  f.comms.send({ toKind: 'agent', to: 'art', conversation: other.id, source: 'trigger', fromKind: 'agent', fromId: 'art', words: 'Elsewhere' });
  f.settle();
  // The other conversation was free, so its mail became a job; the busy one keeps its late mail waiting.
  expect(f.unended(other.id)).toHaveLength(1);
  expect(f.unended().map(row => row.id)).toEqual([job.id]);
  // Admitting the other conversation's mail changed it, so the batch settles once more while the body works.
  f.settle();
  f.comms.confirm(first.id, job.id);
  f.runtime.finish(job.id, 'worker', 0);
  f.settled.changed();
  const next = f.unended();
  expect(next).toHaveLength(1);
  expect(f.db.select().from(inbox).where(eq(inbox.id, late.id)).get()).toMatchObject({ job: next[0].id });
  expect(f.unended(other.id)).toHaveLength(1);
  f.settled.close();
});
it('tells listeners of an admission only when it started a job or wrote a notice', () => {
  const f = fixture(); let changes = 0;
  const admit = agentMailAdmission(f.runtime, () => { changes++; });
  const mail = f.send(), items = f.db.select().from(inbox).all();
  expect(admit({ kind: 'agent', id: 'art' }, items)).toBe(true);
  expect(changes).toBe(1);
  // Offered again with the job still there: everything waiting is held by it, and nothing changed.
  expect(admit({ kind: 'agent', id: 'art' }, items)).toBe(true);
  expect(changes).toBe(1);
  const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image');
  f.comms.take(f.conversation.id, job.id, [mail.id]);
  f.send();
  // Mail the job does not hold is not admitted, so the settled inbox keeps offering it.
  expect(admit({ kind: 'agent', id: 'art' }, f.db.select().from(inbox).all())).toBe(false);
  expect(changes).toBe(1);
});

it('records missing counters on a failed attempt and its stopped retry independently', () => {
  const f = fixture();
  f.send();
  const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker');
  f.tick(51);
  const retry = f.runtime.finish(job.id, 'worker', 1).retry!;
  f.runtime.stop(retry.id, 'owner', 'reset');
  expect(f.db.all(sql`select job, source, wall_ms, tokens_in from job_usage order by rowid`)).toEqual([
    { job: job.id, source: 'none', wall_ms: 51, tokens_in: null },
    { job: retry.id, source: 'none', wall_ms: null, tokens_in: null },
  ]);
});

it('rolls back a standalone unplaceable transition when its usage row cannot be written', () => {
  const f = fixture();
  f.send();
  const job = f.runtime.admit(f.conversation.id)!;
  f.db.$client.exec("CREATE TRIGGER reject_usage BEFORE INSERT ON job_usage BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  expect(() => f.runtime.unplaceable(job.id, 'fixture')).toThrow('fixture');
  expect(f.runtime.get(job.id).state).toBe('queued');
});

it('snapshots trigger facts with GPU and preserves placement inputs on retry', () => {
  const f = fixture();
  f.db.update(agentRunSettings).set({ prefers: ['house'] }).run();
  f.db.insert(triggers).values({ id: 'tr-site', ownerKind: 'agent', owner: 'art', sourceKind: 'time', times: '09:13', lifespan: 'until-stopped',
    targetKind: 'inbox', toKind: 'agent', to: 'art', note: 'Lane', enabled: true, state: 'standing', createdAt: f.now(), changedAt: f.now(), needs: ['gpu','site:loom'], prefers: [] }).run();
  f.comms.send({ toKind: 'agent', to: 'art', conversation: f.conversation.id, source: 'trigger', fromKind: 'schedule', words: 'Do it', refs: ['tr-site'] });
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job.prefers).toEqual([]);
  const needs = (id: string) => f.db.select().from(jobNeeds).where(eq(jobNeeds.job,id)).all().map(r => r.need).sort();
  expect(needs(job.id)).toEqual(['gpu','site:loom']);
  f.runtime.claim(job.id,'worker'); f.runtime.started(job.id,'worker','build');
  f.db.update(triggers).set({ needs: [], prefers: ['changed'] }).run();
  const retry = f.runtime.finish(job.id,'worker',0).retry!;
  expect(retry).toMatchObject({prefers: [], placementDecision: null});
  expect(needs(retry.id)).toEqual(needs(job.id));
});
it('uses default machine preferences for ordinary conversation work', () => {
  const f = fixture('loom');
  f.db.update(agentRunSettings).set({ prefers: ['house'] }).run();
  f.send(); expect(f.runtime.admit(f.conversation.id)?.prefers).toEqual(['house']);
});
it('uses agent defaults for a task answer in the conversation of an earlier firing', () => {
  const f = fixture();
  f.db.update(agentRunSettings).set({ prefers: ['house'] }).run();
  f.db.insert(triggers).values({ id: 'thread', ownerKind: 'agent', owner: 'art', sourceKind: 'time', times: '09:13', lifespan: 'until-stopped',
    targetKind: 'inbox', toKind: 'agent', to: 'art', note: 'Lane', enabled: true, state: 'standing', createdAt: f.now(), changedAt: f.now(), needs: ['site:loom'], prefers: [] }).run();
  f.comms.send({ toKind: 'agent', to: 'art', conversation: f.conversation.id, source: 'answer', fromKind: 'person', fromId: 'owner', words: 'Continue the task' });
  const job = f.runtime.admit(f.conversation.id)!;
  expect(job.prefers).toEqual(['house']);
  expect(f.db.select().from(jobNeeds).where(eq(jobNeeds.job, job.id)).all()).toEqual([{ job: job.id, need: 'gpu' }]);
});
const failedRun = (f: ReturnType<typeof fixture>, failure: unknown, by: 'body' | 'worker' | 'runner' | null = 'body', exitCode: number = BODY_EXIT.harness) => {
  f.send(); const job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image'); f.comms.take(f.conversation.id, job.id);
  return f.runtime.finish(job.id, 'worker', exitCode, 'PRIVATE OUTPUT', by ?? undefined, failure as never);
};
it('keeps why a job failed on its row, for a private conversation too, and only one of the fixed reasons', () => {
  const kept = failedRun(fixture('handoff'), { reason: 'overloaded', status: 529 });
  // A handoff's conversation is private: its output is dropped, its reason is not.
  expect(kept.job).toMatchObject({ state: 'failed', exitCode: BODY_EXIT.harness, exitBy: 'body', logTail: null, failedReason: 'overloaded', failedDetail: { status: 529 } });
  // The next attempt starts with none of it.
  expect(kept.retry).toMatchObject({ failedReason: null, failedDetail: null, exitCode: null });
  expect(failedRun(fixture(), { reason: 'max-turns' }).job).toMatchObject({ failedReason: 'max-turns', failedDetail: null });
  expect(failedRun(fixture(), { reason: 'out-of-memory' }, 'worker', 29).job).toMatchObject({ exitBy: 'worker', failedReason: 'out-of-memory' });
  // Anything else is not kept: free text, an unknown field, a machine's own runner's word, nobody's word, or a job that did not fail.
  // A body's failed exit still leaves a reason of loom's own on the row (bodyExitFailure): at its harness stage, `unknown`.
  for (const [failure, by, code] of [[{ reason: 'PRIVATE WORDS' }, 'body', 14], [{ reason: 'unknown', words: 'PRIVATE' }, 'body', 14], [{ reason: 'overloaded' }, 'runner', 14], [{ reason: 'overloaded' }, null, 14]] as const)
    expect(failedRun(fixture(), failure, by, code).job).toMatchObject({ state: 'failed', failedReason: by === 'body' ? 'unknown' : null, failedDetail: null });
  const f = fixture(), mail = f.send(), job = f.runtime.admit(f.conversation.id)!;
  f.runtime.claim(job.id, 'worker'); f.runtime.started(job.id, 'worker', 'image'); f.comms.take(f.conversation.id, job.id); f.comms.confirm(mail.id, job.id);
  expect(f.runtime.finish(job.id, 'worker', 0, '', 'body', { reason: 'overloaded' }).job).toMatchObject({ state: 'done', failedReason: null });
});
it('keeps a reason on the row whatever stage a body failed at, said by the body or not (t-2473)', () => {
  // Said: loom refused the body's take, and the body left at the mail stage.
  expect(failedRun(fixture(), { reason: 'loom-refused', status: 503 }, 'body', BODY_EXIT.mail).job)
    .toMatchObject({ state: 'failed', exitCode: BODY_EXIT.mail, failedReason: 'loom-refused', failedDetail: { status: 503 } });
  // Not said (an older body, a worker that forwards no line): loom keeps its own reason for the stage, never nothing.
  for (const [stage, reason] of [['mail', 'body-error'], ['startup', 'body-error'], ['identity', 'body-error'], ['record', 'body-error'], ['input', 'body-error'],
    ['contact', 'loom-unreachable'], ['harness', 'unknown']] as const)
    expect(failedRun(fixture(), undefined, 'body', BODY_EXIT[stage]).job).toMatchObject({ state: 'failed', exitCode: BODY_EXIT[stage], failedReason: reason, failedDetail: null });
  // A Stop is no failure of the body's, and a code that is none of the body's is not its to explain.
  expect(failedRun(fixture(), undefined, 'body', 99).job).toMatchObject({ state: 'failed', failedReason: null });
});
it.each(['context-too-large', 'max-turns', 'output-limit'] as const)('does not try again a job that would fail the same way (%s)', reason => {
  const f = fixture(), result = failedRun(f, { reason });
  expect(result.job).toMatchObject({ state: 'failed', failedReason: reason }); expect(result.retry).toBeUndefined();
  // Its mail stays with it, as when a chain runs out of attempts, until fresh mail arrives.
  expect(f.db.select().from(inbox).get()).toMatchObject({ state: 'waiting', job: result.job.id }); expect(working(f)).toEqual([]);
  expect(f.runtime.admit(f.conversation.id)).toBeUndefined();
  f.send(); expect(f.runtime.admit(f.conversation.id)).toMatchObject({ state: 'queued', retryOf: null });
});
it('tries a limit again at the normal backoff and holds the attempt\'s account until its reset instead (limit-hold.ts)', () => {
  const start = Date.parse('2026-11-14T20:00:00.000Z'), iso = (ms: number) => new Date(start + ms).toISOString();
  const onAccount = (failure: unknown, windows: { usage: number; resetsAt: string; scope?: string }[] = []) => {
    const f = fixture();
    f.db.insert(modelAccounts).values({ id: 'acct', owner: 'owner', provider: 'anthropic', label: 'Claude', hasRoom: true }).run();
    windows.forEach((window, index) => f.db.insert(modelAccountWindows).values({ account: 'acct', window: `w${index}`, usage: window.usage,
      usageReadAt: f.now(), resetsAt: window.resetsAt, durationMs: 7 * 24 * 3_600_000, scope: window.scope ?? null }).run());
    f.send(); const job = f.runtime.admit(f.conversation.id)!;
    f.runtime.claim(job.id, 'worker'); f.db.update(jobs).set({ account: 'acct' }).where(eq(jobs.id, job.id)).run();
    f.runtime.started(job.id, 'worker', 'image'); f.comms.take(f.conversation.id, job.id);
    return { f, ...f.runtime.finish(job.id, 'worker', BODY_EXIT.harness, '', 'body', failure as never) };
  };
  // The harness's reset time holds the account; the next attempt waits only the usual first backoff.
  const limited = onAccount({ reason: 'usage-limit', resetsAt: iso(3 * 3_600_000) });
  expect(limited.job).toMatchObject({ failedReason: 'usage-limit', limitedUntil: iso(3 * 3_600_000) });
  expect(limited.retry).toMatchObject({ state: 'queued', retryOf: limited.job.id, retryAt: iso(5_000), limitedUntil: null, account: null });
  limited.f.tick(5_001); expect(limited.f.runtime.claim(limited.retry!.id, 'worker')?.state).toBe('starting');
  expect(onAccount({ reason: 'rate-limited', status: 429, resetsAt: iso(60_000) })).toMatchObject({ job: { limitedUntil: iso(60_000) }, retry: { retryAt: iso(5_000) } });
  // No reset time from the harness: a used-up limit holds until its fullest window resets, as the readings estimate it now.
  expect(onAccount({ reason: 'usage-limit' }, [{ usage: 0.4, resetsAt: iso(3_600_000) }, { usage: 0.9, resetsAt: iso(50 * 3_600_000) }]).job.limitedUntil).toBe(iso(50 * 3_600_000));
  // Only the account's own windows and those of the model the attempt ran on: another model's full week is not it.
  expect(onAccount({ reason: 'usage-limit' }, [{ usage: 0.4, resetsAt: iso(3_600_000) }, { usage: 0.99, resetsAt: iso(150 * 3_600_000), scope: 'other-model' }]).job.limitedUntil).toBe(iso(3_600_000));
  expect(onAccount({ reason: 'usage-limit' }, [{ usage: 0.4, resetsAt: iso(3_600_000) }, { usage: 0.99, resetsAt: iso(150 * 3_600_000), scope: 'primary' }]).job.limitedUntil).toBe(iso(150 * 3_600_000));
  // With no reading either, a fixed hour; a bare 429 a quarter of an hour; a reset already past is no reset time; never past a week.
  expect(onAccount({ reason: 'usage-limit' }).job.limitedUntil).toBe(iso(USAGE_LIMIT_HOLD_MS));
  expect(onAccount({ reason: 'rate-limited', status: 429 }).job.limitedUntil).toBe(iso(RATE_LIMIT_HOLD_MS));
  expect(onAccount({ reason: 'usage-limit', resetsAt: iso(-60_000) }).job.limitedUntil).toBe(iso(USAGE_LIMIT_HOLD_MS));
  expect(onAccount({ reason: 'usage-limit', resetsAt: iso(30 * 24 * 3_600_000) }).job.limitedUntil).toBe(iso(LIMIT_HOLD_MAX_MS));
  // Every other reason holds nothing and retries as before.
  for (const failure of [{ reason: 'overloaded', status: 529 }, { reason: 'sign-in-needed', status: 401 }, { reason: 'killed', signal: 'SIGKILL' }, { reason: 'unknown' }, undefined]) {
    const other = onAccount(failure);
    expect(other.job.limitedUntil).toBeNull(); expect(other.retry?.retryAt).toBe(iso(5_000));
  }
  // A job with no account (never placed on one) holds nothing.
  expect(failedRun(fixture(), { reason: 'usage-limit', resetsAt: iso(60_000) }).job.limitedUntil).toBeNull();
});
/** t-2465: jobs failing one after another at their input stage tell the owners once, whatever the cause; one
 * getting past it settles that. Read from the jobs' ends, so a notice that could not be written is raised later. */
function inputRun(f: ReturnType<typeof fixture>, step = 1000) {
  let n = 0;
  // Each job its own conversation, so that every one is a first attempt rather than a retry of the last.
  const start = () => {
    const c = f.comms.open({ agent: 'art', venue: 'wake', place: `run-${++n}`, label: 'Run', project: 'pond', member: null });
    f.comms.send({ toKind: 'agent', to: 'art', conversation: c.id, source: 'trigger', fromKind: 'agent', fromId: 'art', words: 'Hello' });
    const job = f.runtime.admit(c.id)!; expect(f.runtime.claim(job.id, 'worker')).toBeDefined(); return job.id;
  };
  const end = (exitCode: number, exitBy: 'worker' | 'body' | 'runner') => { const id = start(); if (exitBy === 'body') f.runtime.started(id, 'worker', 'image'); f.tick(step); f.runtime.finish(id, 'worker', exitCode, '', exitBy); };
  const input = () => end(WORKER_EXIT.input, 'worker');
  const notices = () => f.db.select().from(inbox).where(eq(inbox.source, 'notice')).all().filter(row => row.sourceId?.startsWith(INPUT_FAILURE_NOTICE));
  return { end, input, notices };
}
it('raises one notice for the owners after a run of jobs fail at their input stage, and settles it when one gets past', () => {
  const f = fixture(), r = inputRun(f);
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  // A failure at another worker stage says nothing either way about the inputs.
  r.end(WORKER_EXIT.build, 'worker');
  expect(r.notices()).toEqual([]);
  r.input();
  expect(r.notices()).toMatchObject([{ toKind: 'person', to: 'owner', state: 'waiting', words: "Jobs can't read their credentials" }]);
  r.input(); r.input();
  expect(r.notices()).toHaveLength(1);
  r.end(0, 'body');
  expect(r.notices()).toMatchObject([{ state: 'resolved' }]);
  // The run is over: it takes a new run for a new notice.
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  expect(r.notices().filter(row => row.state === 'waiting')).toEqual([]);
  r.input();
  expect(r.notices().filter(row => row.state === 'waiting')).toHaveLength(1);
});
it('a job that reached its body breaks the run, so failures on either side of it raise nothing', () => {
  const f = fixture(), r = inputRun(f);
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  r.end(BODY_EXIT.stopped + 1, 'body');
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  expect(r.notices()).toEqual([]);
});
it('a notice that could not be sent when the run reached its length is sent at the next input failure, once', () => {
  const f = fixture(), r = inputRun(f);
  f.db.update(members).set({ role: 'member' }).where(eq(members.id, 'owner')).run();
  for (let i = 0; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  expect(r.notices()).toEqual([]);
  f.db.update(members).set({ role: 'owner' }).where(eq(members.id, 'owner')).run();
  r.input();
  expect(r.notices()).toHaveLength(1);
  r.input();
  expect(r.notices()).toHaveLength(1);
});
it('a job that failed at a worker stage after its inputs (enroll, release, reap) breaks the run and settles the notice; build and launch do not', () => {
  const f = fixture(), r = inputRun(f);
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  r.end(WORKER_EXIT.enroll, 'worker'); r.input();
  expect(r.notices()).toEqual([]);
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  expect(r.notices()).toMatchObject([{ state: 'waiting' }]);
  r.end(WORKER_EXIT.launch, 'worker'); r.end(WORKER_EXIT.build, 'worker');
  expect(r.notices()).toMatchObject([{ state: 'waiting' }]);
  r.end(WORKER_EXIT.release, 'worker');
  expect(r.notices()).toMatchObject([{ state: 'resolved' }]);
});
it('counts the run in the order jobs end, even when they end in the same millisecond, and once per job', () => {
  const f = fixture(), r = inputRun(f, 0);
  r.end(0, 'body');
  for (let i = 0; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  expect(r.notices()).toMatchObject([{ state: 'waiting' }]);
  r.end(WORKER_EXIT.release, 'worker');
  expect(r.notices()).toMatchObject([{ state: 'resolved' }]);
});
it('a program runner exit or a killed body ends the run: both got past their inputs', () => {
  for (const [code, by] of [[1, 'runner'], [WORKER_EXIT.killed, 'worker']] as const) {
    const f = fixture(), r = inputRun(f);
    for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
    r.end(code, by); r.input();
    expect(r.notices()).toEqual([]);
  }
});
it('an end whose transaction was undone does not move the run, a success or a failure', () => {
  const f = fixture(), r = inputRun(f);
  for (let i = 1; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  // A success, and then an input failure, each ended in a transaction that is then undone.
  for (const [code, by] of [[0, 'body'], [WORKER_EXIT.input, 'worker']] as const)
    expect(() => f.db.transaction(() => { r.end(code, by); throw Error('undone'); })).toThrow('undone');
  expect(r.notices()).toEqual([]);
  // The third committed failure in a row raises it.
  r.input();
  expect(r.notices()).toMatchObject([{ state: 'waiting' }]);
});
it('a dismissed notice is not sent again in the same outage, and the next outage gets a new one', () => {
  const f = fixture(), r = inputRun(f);
  for (let i = 0; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  f.db.update(inbox).set({ state: 'done' }).where(eq(inbox.sourceId, INPUT_FAILURE_NOTICE)).run();
  r.input(); r.input();
  expect(r.notices()).toHaveLength(1);
  r.end(0, 'body');
  for (let i = 0; i < INPUT_FAILURE_NOTICE_AFTER; i++) r.input();
  expect(r.notices().filter(row => row.state === 'waiting')).toHaveLength(1);
  expect(r.notices()).toHaveLength(2);
});
