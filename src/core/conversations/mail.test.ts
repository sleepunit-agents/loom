import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { generateX25519Identity } from 'age-encryption';
import { createDataSchema } from '../data/database.js';
import { agents, household, inbox, inboxRefs, jobs, members, messages } from '../data/schema.js';
import { wordsKey } from '../../pieces/comms/crypto.js';
import { CommsMessages } from './messages.js';
import { ConversationMail, MAIL_UNREADABLE, MAIL_WORDS_UNREADABLE } from './mail.js';
import { sealHandoff } from './handoff-words.js';
import { Conversations, lateMailWaits } from './index.js';

const clients: Database.Database[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.close(); });
async function fixture() {
  const client = new Database(':memory:'); clients.push(client);
  let time = '2026-11-14T18:00:00.000Z';
  const now = () => time, db = createDataSchema(client, now);
  db.insert(members).values({ id: 'jonathan', role: 'owner', joinedAt: now() }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  const key = wordsKey(await generateX25519Identity()), comms = new CommsMessages(db, key, now);
  const thread = comms.threads.open({ id: 'th:one', member: 'jonathan', agent: 'art', title: 'Pump' });
  db.insert(jobs).values({ id: 'job-1', agent: 'art', conversation: thread.conversation, title: 'Pump', state: 'running', brief: '', model: 'model-1', startedByKind: 'member', startedBy: 'jonathan', houseRepository: '', houseFile: '', houseBranch: '', queuedAt: now() }).run();
  const plain = (words: string) => comms.threads.conversations.send({ conversation: thread.conversation, toKind: 'agent', to: 'art', source: 'trigger', fromKind: 'schedule', words });
  const send = (words: string) => comms.send({ thread: thread.id, sender: 'jonathan', kind: 'message', words });
  return { client, db, key, comms, thread, plain, send, mail: new ConversationMail(comms), at: (value: string) => { time = value; } };
}

it('takes only an explicitly prepared batch and treats an empty batch as no mail', async () => {
  const { comms, thread, plain } = await fixture(), service = comms.threads.conversations;
  const first = plain('First'), second = plain('Later');
  expect(service.take(thread.conversation, 'job-1', []).map(item => item.id)).toEqual([]);
  expect(service.take(thread.conversation, 'job-1', [first.id]).map(item => item.id)).toEqual([first.id]);
  expect(service.item(second.id)).toMatchObject({ state: 'waiting', job: null });
  expect(service.take(thread.conversation, 'job-1', [first.id]).map(item => item.id)).toEqual([first.id]);
});

it('decrypts private mail outside transactions, commits exact ordered mail, and keeps words out of durable metadata', async () => {
  const { client, db, key, comms, thread, plain, send } = await fixture();
  const first = await send('Private pump request'), second = plain('Trigger');
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async blob => {
    expect(client.inTransaction).toBe(false);
    return key.open(blob);
  } }, comms.now));
  const commit = await mail.prepareTake(thread.conversation, 'job-1');
  expect(db.select().from(inbox).all().map(item => item.state)).toEqual(['waiting', 'waiting']);
  const late = await send('Later private words');
  const result = db.transaction(() => commit());
  expect(result.map(row => [row.item.id, row.words])).toEqual([[first.inboxItem, 'Private pump request'], [second.id, 'Trigger']]);
  expect(result[0].item.words).toBeNull();
  expect(comms.threads.conversations.item(late.inboxItem!).state).toBe('waiting');
  expect(db.select().from(messages).all().map(row => row.delivery)).toEqual(['sending', 'sending']);
  expect(JSON.stringify(db.select().from(inbox).all())).not.toContain('Private pump request');
  expect(db.select().from(jobs).get()?.brief).toBe('');
  expect(commit().map(row => row.words)).toEqual(['Private pump request', 'Trigger']);
});

it('rolls back the whole claim when the outer operation fails and updates delivery only on confirmation', async () => {
  const { db, comms, thread, mail, send } = await fixture();
  const message = await send('Private');
  const commit = await mail.prepareTake(thread.conversation, 'job-1');
  expect(() => db.transaction(() => { commit(); throw new Error('receipt failed'); })).toThrow('receipt failed');
  expect(comms.threads.conversations.item(message.inboxItem!).state).toBe('waiting');
  commit();
  expect(db.select().from(messages).get()?.delivery).toBe('sending');
  expect(() => db.transaction(() => { mail.confirm(thread.conversation, 'job-1', message.inboxItem!); throw new Error('accept failed'); })).toThrow('accept failed');
  expect(comms.threads.conversations.item(message.inboxItem!).state).toBe('taken');
  expect(db.select().from(messages).get()?.delivery).toBe('sending');
  const done = mail.confirm(thread.conversation, 'job-1', message.inboxItem!);
  expect(mail.confirm(thread.conversation, 'job-1', message.inboxItem!)).toEqual(done);
  expect(done.state).toBe('done');
  expect(db.select().from(messages).get()?.delivery).toBe('delivered');
});

it('delivers encrypted question answers to the agent and leaves the person question out of its mail', async () => {
  const { db, comms, thread, mail } = await fixture();
  const ask = await comms.ask(thread.id, 'art', 'question', { words: 'Private question?', answers: 'words' });
  await comms.answer(ask.inboxItem!, 'jonathan', 'words', 'Private answer');
  const result = (await mail.prepareTake(thread.conversation, 'job-1'))();
  expect(result).toMatchObject([{ item: { source: 'answer', sourceId: ask.inboxItem, state: 'taken', words: null }, words: 'Private answer' }]);
  expect(comms.threads.conversations.item(ask.inboxItem!).state).toBe('answered');
  mail.confirm(thread.conversation, 'job-1', result[0].item.id);
  expect(db.select().from(messages).all().map(row => row.delivery)).toEqual([null, null]);
  expect(JSON.stringify(db.select().from(inbox).all())).not.toContain('Private answer');
});

it.each(['ended', 'replaced', 'mute', 'recipient', 'content', 'delete'] as const)('refuses prepared mail when its %s state changes during decryption', async change => {
  const { db, key, comms, thread, send } = await fixture();
  const message = await send('Never release stale words');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async blob => { await gate; return key.open(blob); } }, comms.now));
  const pending = mail.prepareTake(thread.conversation, 'job-1');
  if (change === 'ended') db.update(jobs).set({ state: 'lost' }).where(eq(jobs.id, 'job-1')).run();
  if (change === 'replaced') db.update(jobs).set({ conversation: null }).where(eq(jobs.id, 'job-1')).run();
  if (change === 'mute') db.update(inbox).set({ volume: 'mute' }).where(eq(inbox.id, message.inboxItem!)).run();
  if (change === 'recipient') db.update(inbox).set({ toKind: 'person', to: 'jonathan' }).where(eq(inbox.id, message.inboxItem!)).run();
  if (change === 'content') db.update(messages).set({ words: await key.seal('Replacement') }).where(eq(messages.thread, thread.id)).run();
  if (change === 'delete') comms.delete(thread.id);
  release();
  const commit = await pending;
  expect(() => commit()).toThrow();
  expect(db.select().from(inbox).all().every(item => item.state !== 'taken')).toBe(true);
});

it.each([false, true])('rechecks retention at release with ciphertext swept=%s', async sweep => {
  const { db, key, comms, thread, send, at } = await fixture();
  const message = await send('Expiring');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async blob => { await gate; return key.open(blob); } }, comms.now));
  const pending = mail.prepareTake(thread.conversation, 'job-1');
  at(message.keepUntil!);
  if (sweep) comms.expire();
  release();
  const commit = await pending;
  expect(commit()).toMatchObject([{ item: { state: 'taken', words: null }, words: null }]);
});

it('does not decrypt or claim muted mail and rejects preparation inside a transaction', async () => {
  const { db, key, comms, thread, send } = await fixture();
  const message = await send('Muted');
  db.update(inbox).set({ volume: 'mute' }).where(eq(inbox.id, message.inboxItem!)).run();
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async () => { throw new Error('Must not decrypt'); } }, comms.now));
  const commit = await mail.prepareTake(thread.conversation, 'job-1');
  expect(commit()).toEqual([]);
  expect(comms.threads.conversations.item(message.inboxItem!).state).toBe('waiting');
  let pending!: ReturnType<ConversationMail['prepareTake']>;
  db.transaction(() => { pending = mail.prepareTake(thread.conversation, 'job-1'); });
  await expect(pending).rejects.toThrow('outside a transaction');
});

it('sets aside a private item whose message is not where it says, with a note its member sees, and hands over the rest (t-2473)', async () => {
  const { db, comms, thread, mail, send, plain } = await fixture();
  const message = await send('Private');
  const other = await comms.send({ thread: thread.id, sender: 'art', kind: 'reply', words: 'A different valid message' });
  db.update(inbox).set({ messageSeq: other.seq }).where(eq(inbox.id, message.inboxItem!)).run();
  const after = await send('Later private words'), trigger = plain('Trigger');
  const result = db.transaction(await mail.prepareTake(thread.conversation, 'job-1'));
  // The rest of the conversation's mail is handed over; the bad item is not, and never will be.
  expect(result.map(row => [row.item.id, row.words])).toEqual([[after.inboxItem, 'Later private words'], [trigger.id, 'Trigger']]);
  expect(comms.threads.conversations.item(message.inboxItem!)).toMatchObject({ state: 'resolved', resolution: MAIL_UNREADABLE });
  const notice = db.select().from(inbox).where(eq(inbox.sourceId, 'mail-set-aside:' + message.inboxItem)).get();
  expect(notice).toMatchObject({ toKind: 'person', to: 'jonathan', source: 'notice', words: MAIL_UNREADABLE, state: 'waiting' });
  expect(db.select().from(inboxRefs).where(eq(inboxRefs.item, notice!.id)).all().map(row => row.ref)).toEqual([thread.conversation]);
  // Taking again is the same take: nothing new is set aside or told.
  expect(db.transaction(await mail.prepareTake(thread.conversation, 'job-1')).map(row => row.item.id)).toEqual([after.inboxItem, trigger.id]);
  expect(db.select().from(inbox).where(eq(inbox.source, 'notice')).all()).toHaveLength(1);
});

it('sets aside an item this job already holds from an earlier attempt the same way', async () => {
  const { db, comms, thread, mail, send } = await fixture();
  const message = await send('Private');
  db.transaction(await mail.prepareTake(thread.conversation, 'job-1'));
  expect(comms.threads.conversations.item(message.inboxItem!)).toMatchObject({ state: 'taken', job: 'job-1' });
  db.update(messages).set({ inboxItem: null }).where(eq(messages.inboxItem, message.inboxItem!)).run();
  expect(db.transaction(await mail.prepareTake(thread.conversation, 'job-1'))).toEqual([]);
  expect(comms.threads.conversations.item(message.inboxItem!)).toMatchObject({ state: 'resolved', resolution: MAIL_UNREADABLE });
});

it('sets aside an item whose words the working household key cannot open, and hands over the rest (t-2473)', async () => {
  const { db, key, comms, thread, send, plain } = await fixture();
  const corrupt = await send('Private'), after = await send('Later private words'), trigger = plain('Trigger');
  db.update(messages).set({ words: Buffer.from('not age ciphertext') }).where(eq(messages.inboxItem, corrupt.inboxItem!)).run();
  const mail = new ConversationMail(new CommsMessages(db, key, comms.now));
  const result = db.transaction(await mail.prepareTake(thread.conversation, 'job-1'));
  expect(result.map(row => [row.item.id, row.words])).toEqual([[after.inboxItem, 'Later private words'], [trigger.id, 'Trigger']]);
  expect(comms.threads.conversations.item(corrupt.inboxItem!)).toMatchObject({ state: 'resolved', resolution: MAIL_WORDS_UNREADABLE });
  expect(db.select().from(inbox).where(eq(inbox.sourceId, 'mail-set-aside:' + corrupt.inboxItem)).get()).toMatchObject({ toKind: 'person', words: MAIL_WORDS_UNREADABLE });
});

it('sets aside a lone unopenable item when the key opens words stored before it, and nothing with a key that opens none of them (t-2473)', async () => {
  const { db, key, comms, thread, send } = await fixture();
  // A line loom stored and sealed earlier, which is no mail: the agent's own reply.
  await comms.send({ thread: thread.id, sender: 'art', kind: 'reply', words: 'Earlier sealed words' });
  const corrupt = await send('Private');
  db.update(messages).set({ words: Buffer.from('not age ciphertext') }).where(eq(messages.inboxItem, corrupt.inboxItem!)).run();
  // A different working key: a fresh value it seals it opens, and nothing loom stored. Nothing is set aside.
  const wrong = new ConversationMail(new CommsMessages(db, wordsKey(await generateX25519Identity()), comms.now));
  await expect(wrong.prepareTake(thread.conversation, 'job-1')).rejects.toThrow();
  expect(comms.threads.conversations.item(corrupt.inboxItem!).state).toBe('waiting');
  // The household's own key opens the earlier line: the lone corrupt item is its own fault.
  expect(db.transaction(await new ConversationMail(new CommsMessages(db, key, comms.now)).prepareTake(thread.conversation, 'job-1'))).toEqual([]);
  expect(comms.threads.conversations.item(corrupt.inboxItem!)).toMatchObject({ state: 'resolved', resolution: MAIL_WORDS_UNREADABLE });
});

it('sets aside a sealed handoff whose envelope does not parse, whatever the key, and hands over the rest (t-2473)', async () => {
  const { db, key, comms, thread, plain } = await fixture();
  const brief = comms.threads.conversations.send({ conversation: thread.conversation, toKind: 'agent', to: 'art', source: 'handoff', fromKind: 'agent', fromId: 'art',
    words: await sealHandoff(key, 'Fictional brief', comms.now(), 14) });
  db.update(inbox).set({ words: 'loom:handoff:v1:{not json' }).where(eq(inbox.id, brief.id)).run();
  const trigger = plain('Trigger');
  const result = db.transaction(await new ConversationMail(comms).prepareTake(thread.conversation, 'job-1'));
  expect(result.map(row => [row.item.id, row.words])).toEqual([[trigger.id, 'Trigger']]);
  expect(comms.threads.conversations.item(brief.id)).toMatchObject({ state: 'resolved', resolution: MAIL_WORDS_UNREADABLE });
});

it('rejects failed decryption and a stale confirmation without taking mail', async () => {
  const { db, key, comms, thread, mail, send } = await fixture();
  const message = await send('Private');
  const broken = new ConversationMail(new CommsMessages(db, { ...key, open: async () => { throw new Error('Decrypt failed'); } }, comms.now));
  await expect(broken.prepareTake(thread.conversation, 'job-1')).rejects.toThrow('Decrypt failed');
  expect(comms.threads.conversations.item(message.inboxItem!).state).toBe('waiting');
  (await mail.prepareTake(thread.conversation, 'job-1'))();
  db.update(jobs).set({ state: 'lost' }).where(eq(jobs.id, 'job-1')).run();
  expect(() => mail.confirm(thread.conversation, 'job-1', message.inboxItem!)).toThrow('not running');
  expect(db.select().from(messages).get()?.delivery).toBe('sending');
});

it('never decrypts mail beyond a shortened household deadline before a sweep', async () => {
  const { db, key, comms, thread, send, at } = await fixture();
  await send('Expired by household policy');
  at('2026-11-16T18:00:00.000Z');
  db.insert(household).values({ commsDays: 1 }).run();
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async () => { throw new Error('Must not decrypt expired mail'); } }, comms.now));
  expect((await mail.prepareTake(thread.conversation, 'job-1'))()).toMatchObject([{ words: null, item: { state: 'taken' } }]);
});
it('rechecks a shortened household deadline after decryption and before body release', async () => {
  const { db, key, comms, thread, send, at } = await fixture();
  await send('Expires while opening');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async blob => { await gate; return key.open(blob); } }, comms.now));
  const preparing = mail.prepareTake(thread.conversation, 'job-1');
  at('2026-11-16T18:00:00.000Z');
  db.insert(household).values({ commsDays: 1 }).run();
  release();
  expect((await preparing)()).toMatchObject([{ words: null, item: { state: 'taken' } }]);
});
it.each(['at', 'sender', 'kind'] as const)('rejects changed private message %s metadata after preparation', async field => {
  const { db, mail, thread, send } = await fixture();
  await send('Prepared words');
  const commit = await mail.prepareTake(thread.conversation, 'job-1');
  db.update(messages).set(field === 'at' ? { at: '2026-11-14T18:01:00.000Z' } : field === 'sender' ? { sender: 'art' } : { kind: 'reply' }).run();
  expect(() => commit()).toThrow('Private message changed');
  expect(db.select().from(inbox).all().every(item => item.state === 'waiting')).toBe(true);
});

it('uses the stored deadline instant when timestamps have different precision', async () => {
  const { db, key, comms, thread, send } = await fixture();
  await send('Expired whole-second deadline');
  db.update(messages).set({ keepUntil: '2026-11-14T18:00:00Z' }).run();
  const mail = new ConversationMail(new CommsMessages(db, { ...key, open: async () => { throw new Error('Must not decrypt expired words'); } }, comms.now));
  expect((await mail.prepareTake(thread.conversation, 'job-1'))()).toMatchObject([{ words: null }]);
});
it('refuses stale source references for a prepared plain Inbox item', async () => {
  const { db, comms, thread, mail } = await fixture();
  const item = comms.threads.conversations.send({ conversation: thread.conversation, toKind: 'agent', to: 'art', source: 'trigger', fromKind: 'schedule', words: 'Work', refs: ['cv-before'] });
  const commit = await mail.prepareTake(thread.conversation, 'job-1');
  db.delete(inboxRefs).where(eq(inboxRefs.item, item.id)).run();
  db.insert(inboxRefs).values({ item: item.id, ref: 'cv-after' }).run();
  expect(() => commit()).toThrow('Mail references changed');
  expect(comms.threads.conversations.item(item.id).state).toBe('waiting');
});

it.each(['\n','\r','\v','\f','\u0085','\u2028','\u2029'])('delivers one line for dim plaintext and encrypted mail with separator %j',async separator=>{
 const {db,thread,plain,send,mail}=await fixture();const ordinary=plain(separator+'  First line  '+separator+'Hidden line'),secret=await send(separator+'  Private line  '+separator+'Private hidden');
 for(const id of [ordinary.id,secret.inboxItem!])db.update(inbox).set({volume:'dim'}).where(eq(inbox.id,id)).run();
 expect((await mail.prepareTake(thread.conversation,'job-1'))().map(row=>row.words)).toEqual(['First line','Private line']);
});

it('leaves mail a person wrote after admission for the next job unless the composition says it joins: the default is closed', async () => {
  const { db, thread } = await fixture(), now = () => '2026-11-14T18:00:00.000Z';
  const write = (service: Conversations, sourceId: string) => service.send({ conversation: thread.conversation, toKind: 'agent', to: 'art', source: 'notice', sourceId, fromKind: 'person', fromId: 'jonathan', words: sourceId });
  const closed = new Conversations(db, now), first = write(closed, 'first');
  // Admission marked the first piece for the job; the second came after.
  db.update(inbox).set({ job: 'job-1' }).where(eq(inbox.id, first.id)).run();
  const late = write(closed, 'late');
  // With nothing said, and with the named default, what came later is not offered and not taken.
  for (const service of [closed, new Conversations(db, now, lateMailWaits)]) expect(service.pending(thread.conversation, 'job-1').map(item => item.id)).toEqual([first.id]);
  expect(closed.take(thread.conversation, 'job-1').map(item => item.id)).toEqual([first.id]);
  expect(closed.item(late.id)).toMatchObject({ state: 'waiting', job: null });
  // Only a composition that answers for the job's word lets it join.
  expect(new Conversations(db, now, () => () => true).pending(thread.conversation, 'job-1').map(item => item.id)).toEqual([first.id, late.id]);
});

it('records the first body acknowledgment independently of claim, retries and replies',async()=>{
 const {mail,plain,at,comms,thread}=await fixture();
 const service=comms.threads.conversations,item=plain('Fictional peer request');
 expect(service.item(item.id).firstAcceptedAt).toBeNull();
 service.take(thread.conversation,'job-1',[item.id]);
 expect(service.item(item.id).firstAcceptedAt).toBeNull();
 expect(()=>mail.accept(thread.conversation,'wrong-job',item.id)).toThrow();
 const received='2026-11-14T18:02:00.000Z';
 at(received);
 expect(mail.accept(thread.conversation,'job-1',item.id)).toMatchObject({firstAcceptedAt:received,state:'taken'});
 at('2026-11-14T18:03:00.000Z');
 expect(mail.accept(thread.conversation,'job-1',item.id).firstAcceptedAt).toBe(received);
 mail.confirm(thread.conversation,'job-1',item.id);
 expect(service.item(item.id)).toMatchObject({state:'done',firstAcceptedAt:received});
});
