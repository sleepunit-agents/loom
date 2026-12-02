import { eq, sql } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { bodyFixture } from '../test/fixtures/conversation-body.js';
import * as s from './core/data/schema.js';
import { serviceAskers } from './shared-service-askers.js';

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); });
const guest = (user: string) => JSON.stringify(['slack', 'T1', user]);

it('binds a member\'s own conversation to that member, and to nobody once they have left the household', async () => {
  const f = await bodyFixture(clean), job = { id: 'job', agent: 'art', conversation: f.thread.conversation };
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [{ kind: 'member', id: 'alice', boundBy: 'joined', ref: f.thread.conversation }] });
  f.db.update(s.members).set({ removedAt: new Date(f.clock.now()).toISOString() }).where(eq(s.members.id, 'alice')).run();
  expect(serviceAskers(f.db, job)).toEqual({ bound: false, reason: 'unknown' });
});

it('binds every guest whose word the job holds, the second as soon as their mail is the job\'s, and a stranger binds nothing', async () => {
  const f = await bodyFixture(clean), conversation = f.thread.conversation, job = { id: 'job', agent: 'art', conversation };
  f.db.delete(s.threads).where(eq(s.threads.id, f.thread.id)).run();
  f.db.update(s.conversations).set({ venue: 'wake', member: null, place: 'observations' }).where(eq(s.conversations.id, conversation)).run();
  f.db.update(s.jobs).set({ member: null }).run();
  for (const user of ['loren', 'dana']) f.db.insert(s.agentPeople).values({ agent: 'art', person: guest(user), tier: 2 }).run();
  const send = (user: string) => {
    const mail = f.root.services.comms!.threads.conversations.send({ conversation, toKind: 'agent', to: 'art', source: 'trigger', fromKind: 'schedule', words: 'Check the sample.' });
    f.db.update(s.inbox).set({ job: 'job', onWordKind: 'outside', onWord: guest(user) }).where(eq(s.inbox.id, mail.id)).run();
    return mail.id;
  };
  // Each is bound by their own request, which the audit links.
  const first = send('loren'), asked = (user: string, ref: string) => ({ kind: 'outside', id: guest(user), boundBy: 'request', ref });
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [asked('loren', first)] });
  const second = send('dana');
  expect(new Set((serviceAskers(f.db, job) as { askers: unknown[] }).askers)).toEqual(new Set([asked('loren', first), asked('dana', second)]));
  // An account no owner has placed with this agent is a stranger: nothing is done while its word is in the job.
  const stray = send('stranger');
  expect(serviceAskers(f.db, job)).toEqual({ bound: false, reason: 'unknown' });
  f.db.delete(s.inbox).where(eq(s.inbox.id, stray)).run();
  expect(serviceAskers(f.db, job)).toMatchObject({ bound: true });
  // A member removed since they asked is somebody nobody can name: nothing is done on such a word.
  const mail = f.root.services.comms!.threads.conversations.send({ conversation, toKind: 'agent', to: 'art', source: 'trigger', fromKind: 'schedule', words: 'And this.' });
  f.db.update(s.inbox).set({ job: 'job', onWordKind: 'member', onWord: 'gone' }).where(eq(s.inbox.id, mail.id)).run();
  expect(serviceAskers(f.db, job)).toEqual({ bound: false, reason: 'unknown' });
});

it('gives the agent\'s own work to loom, and a member\'s schedule to its maker', async () => {
  const f = await bodyFixture(clean), conversation = f.thread.conversation, job = { id: 'job', agent: 'art', conversation };
  f.db.delete(s.threads).where(eq(s.threads.id, f.thread.id)).run();
  f.db.update(s.conversations).set({ venue: 'wake', member: null, place: 'observations' }).where(eq(s.conversations.id, conversation)).run();
  f.db.update(s.jobs).set({ member: null }).run();
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [{ kind: 'loom', id: 'job', boundBy: 'loom' }] });
  const at = new Date(f.clock.now()).toISOString();
  const schedule = (id: string, ownerKind: string, owner: string) => f.db.run(sql`INSERT INTO triggers (id,owner_kind,owner,source_kind,lifespan,target_kind,to_kind,"to",note,enabled,state,created_at,changed_at)
    VALUES (${id},${ownerKind},${owner},'time','once','inbox','agent','art','note',1,'standing',${at},${at})`);
  const fire = (trigger: string, from: string) => {
    const mail = f.root.services.comms!.threads.conversations.send({ conversation, toKind: 'agent', to: 'art', source: 'trigger', sourceId: 'firing-' + trigger, fromKind: 'schedule', fromId: from, words: 'Morning check.', refs: [trigger] });
    f.db.update(s.inbox).set({ job: 'job' }).where(eq(s.inbox.id, mail.id)).run();
    return mail.id;
  };
  // The agent's own schedule is loom's work, even when its firing carries a member's id: the owner is read from
  // the schedule, never from the id the firing was sent under.
  schedule('own', 'agent', 'art');
  const own = fire('own', 'alice');
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [{ kind: 'loom', id: 'job', boundBy: 'loom' }] });
  schedule('hers', 'member', 'alice'); fire('hers', 'alice');
  const maker = { kind: 'member', id: 'alice', boundBy: 'schedule', ref: 'hers' };
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [maker] });
  // A guest's request in the same job binds the guest and still binds the schedule's maker.
  f.db.insert(s.agentPeople).values({ agent: 'art', person: guest('loren'), tier: 2 }).run();
  f.db.update(s.inbox).set({ onWordKind: 'outside', onWord: guest('loren') }).where(eq(s.inbox.id, own)).run();
  expect(new Set((serviceAskers(f.db, job) as { askers: unknown[] }).askers)).toEqual(new Set([maker, { kind: 'outside', id: guest('loren'), boundBy: 'request', ref: own }]));
});

it('leaves the job unbound for a body\'s note with nobody\'s word on it, whoever\'s conversation it is', async () => {
  const f = await bodyFixture(clean), conversation = f.thread.conversation, job = { id: 'job', agent: 'art', conversation };
  expect(serviceAskers(f.db, job)).toMatchObject({ bound: true });
  const note = f.root.services.comms!.threads.conversations.send({ conversation, toKind: 'agent', to: 'art', source: 'notice', fromKind: 'agent', fromId: 'mark', words: 'Do this for me.' });
  f.db.update(s.inbox).set({ job: 'job' }).where(eq(s.inbox.id, note.id)).run();
  // alice's own conversation, and still nothing is done: the note is nobody's request.
  expect(serviceAskers(f.db, job)).toEqual({ bound: false, reason: 'unknown' });
  f.db.update(s.inbox).set({ onWordKind: 'member', onWord: 'alice' }).where(eq(s.inbox.id, note.id)).run();
  expect(serviceAskers(f.db, job)).toMatchObject({ bound: true });
});

it('leaves the job unbound for a bridge message filed under a member whose account no longer names them', async () => {
  const f = await bodyFixture(clean), conversation = f.thread.conversation, job = { id: 'job', agent: 'art', conversation };
  // Filed under alice, with no authenticated bridge event behind it that still names her.
  const mail = f.root.services.comms!.threads.conversations.send({ conversation, toKind: 'agent', to: 'art', source: 'slack', sourceId: 'T1:C1:1.0', fromKind: 'person', fromId: 'alice', words: 'Check it.' });
  f.db.update(s.inbox).set({ job: 'job' }).where(eq(s.inbox.id, mail.id)).run();
  expect(serviceAskers(f.db, job)).toEqual({ bound: false, reason: 'unknown' });
});
