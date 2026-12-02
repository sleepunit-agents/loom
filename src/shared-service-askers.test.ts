import { eq } from 'drizzle-orm';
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
  };
  send('loren');
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [{ kind: 'outside', id: guest('loren'), boundBy: 'request' }] });
  send('dana');
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [{ kind: 'outside', id: guest('dana'), boundBy: 'request' }, { kind: 'outside', id: guest('loren'), boundBy: 'request' }] });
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
  const mail = f.root.services.comms!.threads.conversations.send({ conversation, toKind: 'agent', to: 'art', source: 'trigger', sourceId: 'firing-1', fromKind: 'schedule', fromId: 'alice', words: 'Morning check.' });
  f.db.update(s.inbox).set({ job: 'job' }).where(eq(s.inbox.id, mail.id)).run();
  expect(serviceAskers(f.db, job)).toEqual({ bound: true, askers: [{ kind: 'member', id: 'alice', boundBy: 'schedule', ref: 'firing-1' }] });
});
