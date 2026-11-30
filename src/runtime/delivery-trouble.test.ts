import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDataSchema } from '../core/data/database.js';
import { Conversations } from '../core/conversations/index.js';
import { agentModels, agentRunSettings, agents, boxes, inbox, jobs, members } from '../core/data/schema.js';
import { Jobs } from './jobs.js';
import { BODY_EXIT, WORKER_EXIT } from './job-exit.js';
import { deliveryTrouble, STUCK_TURNS } from './delivery-trouble.js';
import type { JobFailure } from './job-failure.js';

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
function fixture() {
  const client = new Database(':memory:'); opened.push(client);
  let at = '2026-11-30T10:00:00.000Z';
  const now = () => at, db = createDataSchema(client, now);
  db.insert(members).values({ id: 'owner', role: 'owner', joinedAt: at }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  db.insert(boxes).values({ id: 'worker', name: 'Worker', owner: 'owner', sameMachineAsLoom: true, hostsAny: true, reportOnly: false, alwaysOn: false, enrolledAt: at, lastSeenAt: at }).run();
  db.insert(agentModels).values({ agent: 'art', model: 'primary', position: 0 }).run();
  db.insert(agentRunSettings).values({ agent: 'art', houseRepository: 'https://example.org/house', houseFile: 'Housefile', houseBranch: 'main', nestedContainers: false, gpu: false }).run();
  const comms = new Conversations(db, now), runtime = new Jobs(db, now);
  const conversation = comms.open({ agent: 'art', venue: 'loom', place: 'thread', label: 'Chat', member: 'owner' });
  const send = (words = 'Hello') => comms.send({ toKind: 'agent', to: 'art', conversation: conversation.id, source: 'thread', fromKind: 'person', fromId: 'owner', words });
  const tick = (ms: number) => { at = new Date(Date.parse(at) + ms).toISOString(); };
  /** The conversation's unended job, claimed and ended with this exit. */
  const fail = (code: number, by: 'body' | 'worker', failure?: JobFailure) => {
    const job = runtime.admit(conversation.id)!;
    tick(10 * 60_000);
    runtime.claim(job.id, 'worker');
    if (by === 'body') runtime.started(job.id, 'worker', 'image');
    return runtime.finish(job.id, 'worker', code, '', by, failure);
  };
  return { db, comms, runtime, conversation, send, tick, fail, trouble: () => deliveryTrouble(db, conversation.id) };
}

it('says loom is trying again, and why the last attempt failed, while a retry is queued', () => {
  const f = fixture();
  f.send();
  expect(f.trouble()).toEqual({ retrying: null, working: false, stuck: [], failed: null, streak: null });
  f.runtime.admit(f.conversation.id);
  expect(f.trouble()).toMatchObject({ working: true, retrying: null });
  const { retry } = f.fail(BODY_EXIT.mail, 'body', { reason: 'loom-refused', status: 503 });
  expect(f.trouble()).toEqual({ working: false, stuck: [], failed: null, streak: null,
    retrying: { job: retry!.id, at: retry!.retryAt, after: { job: retry!.retryOf, stage: 'mail', why: "the agent couldn't take its mail; loom refused or failed a request the body made (503)", hint: null } } });
});

it('names the stage of a start that failed for credentials, and that a resend may help', () => {
  const f = fixture();
  f.send();
  f.fail(WORKER_EXIT.input, 'worker');
  expect(f.trouble().retrying?.after).toMatchObject({ stage: 'start-up (credentials)', why: "the agent couldn't start (credentials unavailable)", hint: 'Resending may work if that was passing trouble.' });
});

it('counts turns that failed in a row at one stage, and resends the stuck mail as it is, once', () => {
  const f = fixture();
  const first = f.send('First'), second = f.send('Second');
  // The first attempt and every retry fail at the mail stage, until the chain runs out of attempts.
  for (let attempt = 0; attempt < 4; attempt++) f.fail(BODY_EXIT.mail, 'body');
  const trouble = f.trouble();
  expect(trouble.retrying).toBeNull();
  expect(trouble.working).toBe(false);
  expect(trouble.stuck).toEqual([first.id, second.id]);
  expect(trouble.failed).toMatchObject({ stage: 'mail', why: "the agent couldn't take its mail" });
  expect(trouble.streak).toMatchObject({ count: 4, stage: 'mail' });
  expect(STUCK_TURNS).toBe(3);
  // Nothing admits the left-behind mail by itself.
  expect(f.runtime.admission(f.conversation.id)).toEqual({});

  const before = f.db.select().from(inbox).all();
  const resent = f.runtime.resend(f.conversation.id);
  expect(resent).toMatchObject({ resent: 2, admission: { started: true, job: { state: 'queued', retryOf: null } } });
  const after = f.db.select().from(inbox).all();
  // The same rows, the same words and fields; only the job that holds them changed. No new mail.
  expect(after.map(({ job: _job, changedAt: _at, ...row }) => row)).toEqual(before.map(({ job: _job, changedAt: _at, ...row }) => row));
  expect(after.every(row => row.job === resent.admission.job!.id)).toBe(true);
  expect(f.trouble()).toMatchObject({ working: true, stuck: [], failed: null });
  // A second press while that turn is queued changes nothing.
  expect(f.runtime.resend(f.conversation.id)).toEqual({ resent: 0, admission: { job: expect.objectContaining({ id: resent.admission.job!.id }) } });
  expect(f.db.select().from(jobs).where(eq(jobs.state, 'queued')).all()).toHaveLength(1);
});

it('breaks the run at a turn that failed elsewhere, and leaves no streak below the threshold', () => {
  const f = fixture();
  f.send();
  f.fail(WORKER_EXIT.input, 'worker');
  f.fail(BODY_EXIT.mail, 'body');
  f.fail(BODY_EXIT.mail, 'body');
  expect(f.trouble().streak).toBeNull();
  f.fail(BODY_EXIT.mail, 'body');
  expect(f.trouble().streak).toMatchObject({ count: 3, stage: 'mail' });
});

it('lets the member dismiss stuck mail, recorded as dismissed by them, and nothing that no longer waits', () => {
  const f = fixture();
  const item = f.send();
  for (let attempt = 0; attempt < 4; attempt++) f.fail(BODY_EXIT.mail, 'body');
  expect(f.comms.dismiss(item.id, 'owner')).toMatchObject({ state: 'resolved', resolution: 'Dismissed by owner', answer: 'dismiss', answeredBy: 'owner' });
  expect(f.comms.dismiss(item.id, 'owner')).toBeUndefined();
  expect(f.trouble().stuck).toEqual([]);
  expect(f.runtime.resend(f.conversation.id)).toEqual({ resent: 0, admission: {} });
});
