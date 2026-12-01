import { prepareHistoryContext } from './core/conversations/history-context.js';
import { commsQuery, commsThreadQuery } from './ui/desk-queries.fixture.js';
import { inboxItemQuery, inboxQuery } from '../web/src/pieces/attention/inbox-query.js';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { BODY_EXIT } from './runtime/job-exit.js';
import { generateX25519Identity } from 'age-encryption';
import { FakeClock } from './core/clock.js';
import { createDataSchema } from './core/data/database.js';
import { agentModels, agentRunSettings, jobs, archivedQuestions, agents, conversations, household, inbox, inboxRefs, inboxReads, memberAgents, members, messages, operationResults, threads, tokens, sessions, turns } from './core/data/schema.js';
import { DataLive } from './core/data/live.js';
import { DataWrites } from './core/data/writes.js';
import { sharedRoot } from './shared-root.js';
import { wordsKey } from './pieces/comms/crypto.js';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture(fields?: Parameters<typeof sharedRoot>[0]['fields'],initialTime=Date.parse('2026-11-14T18:00:00Z')) {
  const statements:string[]=[];
  const client = new Database(':memory:',{verbose:s=>{if(/^select\b/i.test(s)&&/InboxQueries|readInboxSet|readInboxVolume|CommsQueries|readCommsPage|readCommsSet|archived-questions\.ts/.test(new Error().stack??''))statements.push(s);}}); cleanup.push(() => { if (client.open) client.close(); });
  const clock = new FakeClock(initialTime), now = () => new Date(clock.now()).toISOString();
  const db = createDataSchema(client, now);
  for (const [id, role] of [['alice','member'],['bob','member'],['owner','owner']] as const) db.insert(members).values({ id, role, joinedAt: now() }).run();
  db.insert(agents).values({ id: 'art', about: '', markBg: '#000', markFg: '#fff', faceShape: 'pebble', faceEyes: 'dot' }).run();
  db.insert(memberAgents).values({ member: 'alice', agent: 'art' }).run();
  const credentials = Object.fromEntries(['alice','bob','owner'].map((member, n) => {
    const token = String(n+1).repeat(64), cookie = String(n+4).repeat(64);
    db.insert(tokens).values({ fingerprint: hash(token), label: member, kind: 'owner', member, createdAt: now() }).run();
    db.insert(sessions).values({ id: hash(cookie), token: hash(token), device: 'Browser', via: 'token', isAgent: false, issuedAt: now(), seenAt: now(), provedAt: now() }).run();
    return [member, { token, cookie }];
  }));
  let seal: (() => Promise<void>) | undefined, open: (() => Promise<void>) | undefined;
  const key = wordsKey(await generateX25519Identity());
  const errors: unknown[] = [];
  const root = sharedRoot({ db, clock, fields, originAllowed: () => true, commsKey: { ...key, async seal(words) { await seal?.(); return key.seal(words); }, async open(blob) { await open?.(); return key.open(blob); } }, reportError: error => errors.push(error) });
  cleanup.push(() => root.close());
  const post = (name: string, input: object, id: string, person = 'alice', bearer = false) => root.http.request(`/api/${name.replace('.','/')}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${credentials[person].token}` } : { cookie: `loom_ui=${credentials[person].cookie}` }) }, body: JSON.stringify({ input, id }),
  });
  const query = async (source: string, person = 'alice',variables:Record<string,unknown>={}) => {
    const response = await root.http.request('/graphql', { method: 'POST', headers: { 'content-type': 'application/json', cookie: `loom_ui=${credentials[person].cookie}` }, body: JSON.stringify({ query: source,variables }) });
    return { response, body: await response.json() as { data?: Record<string, unknown>; errors?: unknown[] } };
  };
  return { client, db, clock, root, errors, sealFixtureWords:key.seal, credentials, post, query, statements, gate: (fn: () => Promise<void>) => { seal = fn; }, openGate: (fn: () => Promise<void>) => { open = fn; } };
}
it('mounts actual shared private reads and cookie writes with metadata-only receipts and current ownership', async () => {
  const f = await fixture();
  expect(await (await f.post('comms.open', { thread: 'th:pump', agent: 'art', title: 'Pump' }, 'open')).json()).toMatchObject({ ok: true, value: { thread: 'th:pump' } });
  const input = { thread: 'th:pump', clientId: 'message-1', words: 'PRIVATE PERSON MESSAGE' };
  const sent = await (await f.post('comms.send', input, 'send')).json(); expect(sent).toMatchObject({ ok: true });
  expect(await (await f.post('comms.send', input, 'send')).json()).toEqual(sent);
  const query = '{homeComms{member agents} commsThreads{id} commsMessages(thread:"th:pump"){seq words wordsKeepUntil} inboxFolders{needs alerts all} recentConversations(agent:"art"){id agent label lastAnswer{words}}}';
  const read = await f.query(query); expect(read.body.errors).toBeUndefined(); expect(JSON.stringify(read.body.data)).toContain('PRIVATE PERSON MESSAGE');
  expect(read.body.data?.recentConversations).toEqual([{id:expect.any(String),agent:'art',label:'Pump',lastAnswer:null}]);
  expect((await f.query(query,'bob')).body.data?.commsThreads).toEqual([]);
  // A thread is its member's alone: a household owner gets none of it, not its row, its words or its place in a list.
  const asOwner = await f.query('{commsThread(id:"th:pump"){id title} commsThreads{id} commsMessages(thread:"th:pump"){words} conversations{id label} turns{seq} recentConversations(agent:"art"){id label} inboxItems{id}}','owner');
  expect(asOwner.body.errors).toBeUndefined(); expect(asOwner.body.data).toEqual({ commsThread: null, commsThreads: [], commsMessages: [], conversations: [], turns: [], recentConversations: [], inboxItems: [] });
  expect((await f.post('comms.send', { ...input, clientId:'owner' }, 'owner-send','owner')).status).toBe(403);
  expect((await f.post('comms.open',{thread:'th:bob',agent:'art',title:'Bob'},'bob-open','bob')).status).toBe(403);
  expect((await f.post('comms.change',{thread:'th:pump',change:'rename',title:'Owner changed it'},'owner-change','owner')).status).toBe(403);
  expect(f.db.select().from(threads).all()).toMatchObject([{id:'th:pump',title:'Pump'}]);
  for (const id of ['bob-open','owner-change']) expect(f.db.select().from(operationResults).where(eq(operationResults.id,id)).all()).toEqual([]);
  // A member's own token may send, as a signed-in window may.
  expect((await f.post('comms.send', { ...input, clientId:'bearer' }, 'bearer','alice',true)).status).toBe(200);
  f.root.writes.run(() => f.db.insert(memberAgents).values({member:'bob',agent:'art'}).run());
  const hidden = await f.query(`{commsThread(id:"th:pump"){id title} commsMessages(thread:"th:pump"){seq words} inboxItem(id:"${sent.value.item}"){body{words}}}`,'bob');
  expect(hidden.body.errors).toBeUndefined(); expect(hidden.body.data).toEqual({commsThread:null,commsMessages:[],inboxItem:null});

  expect(JSON.stringify(f.db.select().from(inbox).all())).not.toContain('PRIVATE PERSON MESSAGE');
  expect(JSON.stringify(f.db.select().from(operationResults).all())).not.toContain('PRIVATE PERSON MESSAGE');
  expect(f.db.select().from(messages).all()).toHaveLength(2);
  f.root.writes.run(() => f.db.delete(memberAgents).run());
  expect((await f.post('comms.send', input, 'send')).status).toBe(403);
  expect((await f.query(query)).body.data?.homeComms).toEqual({ member: 'alice', agents: [] });
  expect(f.errors).toEqual([]);
});
// The boards chat's Stop for the whole conversation (docs/specs/boards.md, "The page") is Comms' own thread stop,
// `comms.change {stop}`: the thread's member may ask it, and nobody else, not another member who has the same agent,
// not the household owner, and not a request with no signed-in account.
it('refuses a thread stop to anyone but the thread\'s own member, and leaves the thread working', async () => {
  const f = await fixture();
  expect((await f.post('comms.open', { thread: 'th:pump', agent: 'art', title: 'Pump' }, 'open')).status).toBe(200);
  f.root.writes.run(() => f.db.insert(memberAgents).values({ member: 'bob', agent: 'art' }).run());
  f.root.writes.run(() => f.db.update(threads).set({ working: true }).where(eq(threads.id, 'th:pump')).run());
  expect((await f.post('comms.change', { thread: 'th:pump', change: 'stop' }, 'bob-stop', 'bob')).status).toBe(403);
  expect((await f.post('comms.change', { thread: 'th:pump', change: 'stop' }, 'owner-stop', 'owner')).status).toBe(403);
  const unsigned = await f.root.http.request('/api/comms/change', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { thread: 'th:pump', change: 'stop' }, id: 'nobody-stop' }) });
  expect([401, 403]).toContain(unsigned.status);
  expect(f.db.select().from(threads).where(eq(threads.id, 'th:pump')).get()).toMatchObject({ working: true, stopRequested: false });
  for (const id of ['bob-stop', 'owner-stop', 'nobody-stop']) expect(f.db.select().from(operationResults).where(eq(operationResults.id, id)).all()).toEqual([]);
  expect((await f.post('comms.change', { thread: 'th:pump', change: 'stop' }, 'alice-stop')).status).toBe(200);
  expect(f.db.select().from(threads).where(eq(threads.id, 'th:pump')).get()).toMatchObject({ working: true, stopRequested: true });
});
it('answers the same private Inbox item through real HTTP and denies other people or stale sessions', async () => {
  const f = await fixture(), comms = f.root.services.comms!;
  const thread = comms.threads.open({ member:'alice',agent:'art',title:'Pump' });
  const question = await comms.ask(thread.id,'art','ask',{words:'PRIVATE QUESTION',answers:'words'});
  expect((await f.post('inbox.answer',{item:question.inboxItem!,answer:'words',words:'PRIVATE ANSWER'},'other','bob')).status).toBe(403);
  expect((await f.post('inbox.read',{item:question.inboxItem!},'other-read','bob')).status).toBe(403);
  expect(f.client.prepare('SELECT count(*) AS n FROM inbox_reads').get()).toEqual({n:0});
  expect(f.db.select().from(operationResults).where(eq(operationResults.id,'other-read')).all()).toEqual([]);
  // A household owner is one of the other people: the question is not there for them to read, mark or answer.
  const hiddenOwner = await f.query(`{inboxItem(id:"${question.inboxItem}"){body{words} canAnswer}}`,'owner');
  expect(hiddenOwner.body.errors).toBeUndefined(); expect(hiddenOwner.body.data?.inboxItem).toBeNull();
  expect((await f.query(`{inboxItem(id:"${question.inboxItem}"){canAnswer}}`)).body.data?.inboxItem).toEqual({canAnswer:true});
  expect((await f.post('inbox.read',{item:question.inboxItem!},'owner-read','owner')).status).toBe(403);
  expect(f.client.prepare('SELECT member FROM inbox_reads').all()).toEqual([]);
  expect((await f.query(`{inboxItem(id:"${question.inboxItem}"){read}}`)).body.data?.inboxItem).toEqual({read:false});
  expect((await f.post('inbox.answer',{item:question.inboxItem!,answer:'words',words:'OWNER ANSWER'},'owner-answer','owner')).status).toBe(403);
  expect(f.db.select().from(operationResults).where(eq(operationResults.id,'owner-answer')).all()).toEqual([]);
  const plain = f.root.services.conversations.send({toKind:'person',to:'alice',source:'discord',sourceId:'plain-owner-test',fromKind:'agent',fromId:'art',member:'alice',agent:'art',words:'PUBLIC SOURCE QUESTION',answers:'yes-no'});
  expect((await f.query(`{inboxItem(id:"${plain.id}"){body{words}}}`,'owner')).body.data?.inboxItem).toBeNull();
  expect((await f.post('inbox.answer',{item:plain.id,answer:'yes'},'owner-plain-answer','owner')).status).toBe(403);
  expect(f.db.select().from(inbox).where(eq(inbox.id,plain.id)).get()?.state).toBe('waiting');
  expect(f.db.select().from(operationResults).where(eq(operationResults.id,'owner-plain-answer')).all()).toEqual([]);
  expect((await f.post('inbox.read',{item:question.inboxItem!},'read')).status).toBe(200);
  expect((await f.post('inbox.answer',{item:question.inboxItem!,answer:'words',words:'PRIVATE ANSWER'},'answer')).status).toBe(200);
  const read = await f.query(`{inboxItem(id:"${question.inboxItem}"){read state body{words} answerText bodyKeepUntil answerKeepUntil}}`);
  expect(read.body.errors).toBeUndefined(); expect(read.body.data?.inboxItem).toMatchObject({read:true,state:'answered',body:{words:'PRIVATE QUESTION'},answerText:'PRIVATE ANSWER'});
  const durable = JSON.stringify([f.db.select().from(inbox).all(),f.db.select().from(operationResults).all()]);
  expect(durable).not.toContain('PRIVATE QUESTION'); expect(durable).not.toContain('PRIVATE ANSWER');
  f.root.writes.run(() => f.db.delete(sessions).where(eq(sessions.id,hash(f.credentials.alice.cookie))).run());
  expect((await f.post('inbox.answer',{item:question.inboxItem!,answer:'words',words:'PRIVATE ANSWER'},'answer')).status).toBe(401);
});
it('rechecks current ownership after private encryption yields and commits no stale effect or receipt', async () => {
  const f = await fixture();
  expect((await f.post('comms.open',{thread:'th:pump',agent:'art',title:'New conversation'},'open')).status).toBe(200);
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  f.gate(() => { entered(); return new Promise<void>(resolve => { release = resolve; }); });
  const pending = f.post('comms.send',{thread:'th:pump',clientId:'message',words:'PRIVATE DELAYED'},'send');
  await waiting; f.root.writes.run(() => f.db.delete(memberAgents).run()); release();
  expect((await pending).status).toBe(403); expect(f.db.select().from(messages).all()).toEqual([]);
  expect(f.db.select().from(operationResults).where(eq(operationResults.id,'send')).all()).toEqual([]);
});
it('owns household-shortened expiry and daily history rollup, and removes its timer on close', async () => {
  const f = await fixture(undefined,Date.parse('2026-11-14T23:59:59Z'));
  expect((await f.post('comms.open',{thread:'th:pump',agent:'art',title:'New conversation'},'open')).status).toBe(200);
  expect((await f.post('comms.send',{thread:'th:pump',clientId:'message',words:'PRIVATE EXPIRING'},'send')).status).toBe(200);
  f.root.writes.run(()=>{const at=new Date(f.clock.now()-2*86400000).toISOString();f.db.update(messages).set({at}).run();f.db.update(turns).set({at}).run();});
  expect(f.db.select().from(messages).get()?.words).not.toBeNull();
  f.root.writes.run(() => f.db.insert(household).values({commsDays:1}).run());
  f.clock.advance(0); expect(f.db.select().from(messages).get()?.words).toBeNull();
  // Age the retained metadata rather than running unrelated 30-second Runtime
  // sweeps for ninety virtual days. The actual next-midnight callback rolls up.
  f.root.writes.run(()=>{const at=new Date(f.clock.now()-91*86400000).toISOString();f.db.update(messages).set({at}).run();f.db.update(turns).set({at}).run();});
  f.clock.advance(1000);
  expect(f.db.select().from(turns).all()).toEqual([]);
  expect(f.client.prepare('SELECT messages FROM conversation_days').get()).toEqual({messages:1});
  await f.root.close(); f.client.close(); expect(() => f.clock.advance(100*86400000)).not.toThrow();
});

it('schedules ciphertext removal at a stored deadline between daily sweeps', async () => {
  const f = await fixture();
  expect((await f.post('comms.open',{thread:'th:pump',agent:'art',title:'Pump'},'open')).status).toBe(200);
  expect((await f.post('comms.send',{thread:'th:pump',clientId:'one',words:'PRIVATE EARLY DEADLINE'},'send')).status).toBe(200);
  f.root.writes.run(() => f.db.update(messages).set({keepUntil:'2026-11-14T18:00:01Z'}).run());
  f.clock.advance(999); expect(f.db.select().from(messages).get()?.words).not.toBeNull();
  f.clock.advance(1); expect(f.db.select().from(messages).get()?.words).toBeNull();
});
it('unsubscribes and cancels the lifecycle timer before downstream query shutdown', async () => {
  const events: string[] = [], activeTimers = new Set<symbol>();
  const at = FakeClock.prototype.at, observe = DataWrites.prototype.observe, close = DataLive.prototype.close;
  vi.spyOn(FakeClock.prototype,'at').mockImplementation(function (this: FakeClock, time, fn) {
    const key = Symbol(); activeTimers.add(key);
    const cancel = at.call(this,time,()=>{activeTimers.delete(key);fn();});
    return () => { activeTimers.delete(key); events.push('timer-cancel'); cancel(); };
  });
  let activeObservers = 0;
  vi.spyOn(DataWrites.prototype,'observe').mockImplementation(function (this: DataWrites, callback) {
    activeObservers++; const stop = observe.call(this,callback);
    return () => { activeObservers--; events.push('observer-stop'); stop(); };
  });
  vi.spyOn(DataLive.prototype,'close').mockImplementation(function (this: DataLive) { events.push('data-close'); return close.call(this); });
  const f = await fixture(); expect(activeObservers).toBeGreaterThan(0); expect(activeTimers.size).toBeGreaterThan(0);
  await f.root.close();
  expect(activeObservers).toBe(0); expect(activeTimers.size).toBe(0);
  expect(events.indexOf('observer-stop')).toBeLessThan(events.indexOf('data-close'));
  expect(events.indexOf('timer-cancel')).toBeLessThan(events.indexOf('data-close'));
});

it('withholds private metadata when read authority changes while a sibling decrypt yields', async () => {
  const f=await fixture();
  expect((await f.post('comms.open',{thread:'th:pump',agent:'art',title:'PRIVATE THREAD LABEL'},'open')).status).toBe(200);
  expect((await f.post('comms.send',{thread:'th:pump',clientId:'one',words:'PRIVATE WORDS'},'send')).status).toBe(200);
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  f.openGate(()=>{entered();return new Promise<void>(resolve=>{release=resolve;});});
  // Its own member is reading when the conversation stops being theirs.
  const pending=f.query('{commsThread(id:"th:pump"){title} commsMessages(thread:"th:pump"){words}}');
  await started; f.root.writes.run(()=>f.db.update(conversations).set({member:'bob'}).run()); release();
  const read=await pending;
  expect(read.response.status).toBe(503); expect(JSON.stringify(read.body)).not.toContain('PRIVATE THREAD LABEL'); expect(JSON.stringify(read.body)).not.toContain('PRIVATE WORDS');
  const retry=await f.query('{commsThread(id:"th:pump"){title} commsMessages(thread:"th:pump"){words}}');
  expect(retry.response.status).toBe(200); expect(retry.body.data).toEqual({commsThread:null,commsMessages:[]});
});

it.each(['comms','inbox','answer','summary','search'].flatMap(kind => ['stored','household'].map(bound => ({kind,bound}))))('withholds $kind wording at the $bound deadline before the expiry timer runs', async ({kind,bound}) => {
  const now=Date.parse('2026-11-14T18:00:00Z');let time=now;
  const f=await fixture();
  vi.spyOn(f.clock,'now').mockImplementation(()=>time);
  expect((await f.post('comms.open',{thread:'th:pump',agent:'art',title:'Pump'},'open')).status).toBe(200);
  const comms=f.root.services.comms!;
  const question=await comms.ask('th:pump','art','ask',{words:'PRIVATE FINAL WORDS',answers:'words'});
  if(kind==='answer') expect((await f.post('inbox.answer',{item:question.inboxItem!,answer:'words',words:'PRIVATE FINAL WORDS'},'answer')).status).toBe(200);
  if(kind==='summary') await comms.send({thread:'th:pump',kind:'reply',sender:'art',words:'PRIVATE FINAL WORDS'});
  f.root.writes.run(()=>{
    if(bound==='household') { f.db.insert(household).values({commsDays:1}).run(); f.db.update(messages).set({at:'2026-11-13T18:00:01Z',keepUntil:'2026-11-28T18:00:00Z'}).run(); }
    else f.db.update(messages).set({keepUntil:'2026-11-14T18:00:01Z'}).run();
  });
  const source=kind==='comms'?'{commsMessages(thread:"th:pump"){words}}'
    :kind==='summary'?'{recentConversations(agent:"art"){lastAnswer{words}}}'
    :kind==='search'?'{inboxItems(search:"PRIVATE FINAL WORDS"){id}}'
    :`{inboxItem(id:"${question.inboxItem}"){${kind==='answer'?'answerText':'body{words}'}}}`;
  const response=await f.root.http.request('/graphql',{method:'POST',headers:{'content-type':'application/json',cookie:`loom_ui=${f.credentials.alice.cookie}`},body:JSON.stringify({query:source})});
  expect(response.status).toBe(200); time=now+1000;
  await expect(response.text()).rejects.toThrow('Data access ended');
  expect(f.db.select().from(messages).get()?.words).not.toBeNull();
  const retry=await f.query(source);expect(retry.response.status).toBe(200);expect(JSON.stringify(retry.body)).not.toContain('PRIVATE FINAL WORDS');
});

it('withdraws a buffered archived-question body when its original deadline passes',async()=>{
  const f=await fixture(),start=f.clock.now();let now=start;
  vi.spyOn(f.clock,'now').mockImplementation(()=>now);
  const thread=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Archive'});
  const until=new Date(start+1000).toISOString(),at=new Date(start).toISOString();
  f.db.insert(archivedQuestions).values({thread:thread.id,ref:'old',sourceMember:'alice',sourceAgent:'art',
    sourceConversation:thread.conversation,raisedAt:at,seenAt:at,keepUntil:until,
    words:await f.sealFixtureWords(JSON.stringify({text:'Historical question'}))}).run();
  const source='query($id:String!){commsArchivedQuestions(thread:$id){ref body{text}}}';
  const response=await f.root.http.request('/graphql',{method:'POST',
    headers:{'content-type':'application/json',cookie:`loom_ui=${f.credentials.alice.cookie}`},
    body:JSON.stringify({query:source,variables:{id:thread.id}})});
  expect(response.status).toBe(200);
  now=start+1000;
  await expect(response.text()).rejects.toThrow('Data access ended');
  expect((await f.query(source,'alice',{id:thread.id})).body.data?.commsArchivedQuestions).toEqual([{ref:'old',body:null}]);
});

it('withdraws a returned but unread HTTP response after its reader loses read access', async () => {
  const f=await fixture();
  expect((await f.post('comms.open',{thread:'th:pump',agent:'art',title:'PRIVATE BUFFERED LABEL'},'open')).status).toBe(200);
  const response=await f.root.http.request('/graphql',{method:'POST',headers:{'content-type':'application/json',cookie:`loom_ui=${f.credentials.alice.cookie}`},body:JSON.stringify({query:'{commsThread(id:"th:pump"){title}}'})});
  expect(response.status).toBe(200);
  f.root.writes.run(()=>f.db.update(members).set({removedAt:new Date(f.clock.now()).toISOString()}).where(eq(members.id,'alice')).run());
  await expect(response.text()).rejects.toThrow('Data access ended');
});
it('withdraws a returned but unread HTTP word response at its deadline without a data commit', async () => {
  const f=await fixture(),now=f.clock.now();let time=now;
  vi.spyOn(f.clock,'now').mockImplementation(()=>time);
  const comms=f.root.services.comms!,thread=comms.threads.open({member:'alice',agent:'art',title:'Pump'});
  await comms.send({thread:thread.id,kind:'reply',sender:'art',words:'PRIVATE BUFFERED WORDS'});
  f.root.writes.run(()=>f.db.update(messages).set({keepUntil:'2026-11-14T18:00:01Z'}).run());
  const response=await f.root.http.request('/graphql',{method:'POST',headers:{'content-type':'application/json',cookie:`loom_ui=${f.credentials.alice.cookie}`},body:JSON.stringify({query:`{commsMessages(thread:"${thread.id}"){words}}`})});
  expect(response.status).toBe(200);time=now+1000;
  await expect(response.text()).rejects.toThrow('Data access ended');
});

it('publishes the existing Tempo volume capability independently of answer ownership',async()=>{
 const f=await fixture();
 const row=f.root.services.comms!.threads.conversations.send({toKind:'person',to:'alice',source:'approval',fromKind:'agent',agent:'art',member:'alice',words:'Timing request',answers:'yes-no'});
 const query=`{inboxItem(id:"${row.id}"){id canAnswer canSetVolume volume quietUntil}}`;
 expect((await f.query(query)).body).toMatchObject({data:{inboxItem:{canAnswer:false,canSetVolume:true,volume:'full',quietUntil:null}}});
 expect((await f.query(query,'owner')).body.data?.inboxItem).toBeNull();
 expect((await f.query(query,'bob')).body.data?.inboxItem).toBeNull();
 expect((await f.post('inbox.volume',{item:row.id,volume:'mute'},'mute')).status).toBe(200);
 expect((await f.query(query)).body).toMatchObject({data:{inboxItem:{volume:'mute',quietUntil:'2026-11-21T18:00:00.000Z'}}});
 expect((await f.post('inbox.volume',{item:row.id,volume:'full'},'unauthorized','bob')).status).toBe(403);
 f.root.writes.run(()=>f.db.delete(sessions).run());
 expect((await f.query(query)).response.status).toBe(401);
});

it('filters conversation questions inside the current recipient mailbox before paging',async()=>{
 const f=await fixture(),mail=f.root.services.conversations;
 const a=mail.open({agent:'art',member:'alice',venue:'loom',place:'one',label:'One'}),b=mail.open({agent:'art',member:'alice',venue:'loom',place:'two',label:'Two'});
 const own=mail.send({conversation:a.id,toKind:'person',to:'alice',source:'approval',fromKind:'agent',words:'Own question'});
 const other=mail.send({conversation:a.id,toKind:'person',to:'owner',source:'approval',fromKind:'agent',words:'Other recipient'});
 mail.send({conversation:b.id,toKind:'person',to:'alice',source:'approval',fromKind:'agent',words:'Different thread'});
 const query=`{inboxItems(conversation:"${a.id}",source:"approval",limit:1){id}}`;
 expect((await f.query(query)).body).toMatchObject({data:{inboxItems:[{id:own.id}]}});
 expect((await f.query(query,'owner')).body).toMatchObject({data:{inboxItems:[{id:other.id}]}});
 expect((await f.query(query,'bob')).body).toMatchObject({data:{inboxItems:[]}});
});

it.each(['dim','mute'] as const)('real ordinary and encrypted answers lift dim but preserve mute (%s), while reading changes neither',async(level)=>{
 const f=await fixture();
 for(const privateQuestion of [false,true]){
  let id:string;
  if(privateQuestion){
   const thread=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Private volume'});
   id=(await f.root.services.comms!.ask(thread.id,'art','private-volume',{words:'PRIVATE QUESTION',answers:'words'})).inboxItem!;
  }else id=f.root.services.conversations.send({toKind:'person',to:'alice',source:'thread',fromKind:'agent',member:'alice',words:'Ordinary question',answers:'words'}).id;
  f.root.services.tempo.volume.set({kind:'person',id:'alice'},id,level);
  const quiet=f.root.services.conversations.item(id).quietUntil;
  expect((await f.post('inbox.read',{item:id},'read-'+privateQuestion)).status).toBe(200);
  await f.query(`{inboxItem(id:"${id}"){body{words}}}`);
  expect(f.root.services.conversations.item(id)).toMatchObject({volume:level,quietUntil:quiet});
  expect((await f.post('inbox.answer',{item:id,answer:'words',words:privateQuestion?'PRIVATE ANSWER':'Ordinary answer'},'answer-'+privateQuestion)).status).toBe(200);
  expect(f.root.services.conversations.item(id)).toMatchObject({state:'answered',volume:level==='dim'?'full':'mute',quietUntil:level==='dim'?null:quiet});
 }
 expect(JSON.stringify(f.db.select().from(inbox).all())).not.toContain('PRIVATE');
});


it('bounds SQL for the full actual Inbox selection with two and ten private questions',async()=>{
  const f=await fixture(),comms=f.root.services.comms!;
  const thread=comms.threads.open({id:'th:growth',member:'alice',agent:'art',title:'Private growth fixture'});
  const variables={folder:'all',search:'',agent:null,offset:0,onlyErrors:false};
  const read=async()=>{
    f.statements.length=0;
    const result=await f.query(inboxQuery,'alice',variables);
    expect(result.body.errors).toBeUndefined();
    expect(result.response.status).toBe(200);
    return {rows:result.body.data!.inboxItems as {body:{words:string}|null;refs:string[];read:boolean}[],count:f.statements.length};
  };
  let small=0,smallSearch=0,selected="";
  for(let n=0;n<10;n++){
    const ask=await comms.ask(thread.id,'art','growth-'+n,{words:'PRIVATE QUESTION '+n,answers:'words'});selected=ask.inboxItem!;
    f.db.insert(inboxRefs).values([{item:ask.inboxItem!,ref:'z-ref'},{item:ask.inboxItem!,ref:'a-ref'}]).run();
    f.db.insert(inboxReads).values({item:ask.inboxItem!,member:'alice',readAt:new Date(f.clock.now()).toISOString()}).run();
    if(n===1){const result=await read();expect(result.rows).toHaveLength(2);small=result.count;f.statements.length=0;const search=await f.query(inboxQuery,'alice',{...variables,search:'PRIVATE QUESTION'});expect(search.body.errors).toBeUndefined();expect(search.body.data!.inboxItems).toHaveLength(2);expect(JSON.stringify(search.body.data!.inboxItems)).toContain('PRIVATE QUESTION');smallSearch=f.statements.length;}
  }
  const large=await read();expect(large.rows).toHaveLength(10);
  expect(large.count).toBe(small);
  // Six of these are the one reading of household facts that answers "can answer" for the whole page.
  expect(large.count).toBe(23);
  expect(large.rows.every(row=>row.body?.words.startsWith('PRIVATE QUESTION'))).toBe(true);
  for(const row of large.rows){expect(row.refs).toEqual(['a-ref','z-ref']);expect(row.read).toBe(true);}
  f.statements.length=0;const search=await f.query(inboxQuery,'alice',{...variables,search:'PRIVATE QUESTION'});expect(search.body.errors).toBeUndefined();expect(f.statements.length).toBe(smallSearch);expect(search.body.data!.inboxItems).toHaveLength(10);expect((search.body.data!.inboxItems as {body:{words:string}}[]).every(row=>row.body.words.startsWith('PRIVATE QUESTION'))).toBe(true);
  const direct=await f.query(inboxItemQuery,'alice',{id:selected});expect(direct.body.errors).toBeUndefined();expect(direct.body.data!.inboxItem).toMatchObject({body:{words:'PRIVATE QUESTION 9'}});
  let changed=false;
  f.openGate(async()=>{if(!changed){changed=true;f.root.writes.run(()=>f.db.update(inbox).set({member:'bob'}).where(eq(inbox.thread,thread.id)).run());}});
  const revoked=await f.query(inboxQuery,'alice',variables);
  expect(JSON.stringify(revoked.body)).not.toContain('PRIVATE QUESTION');
});


it('bounds SQL for the full actual Comms selection with two and ten retained messages',async()=>{
  const f=await fixture(),comms=f.root.services.comms!;
  const thread=comms.threads.open({id:'th:message-growth',member:'alice',agent:'art',title:'Private message growth'});
  const variables={id:thread.id,before:null};
  const read=async()=>{
    f.statements.length=0;
    const list=await f.query(commsQuery,'alice',{archived:false,search:'',offset:0});
    expect(list.body.errors).toBeUndefined();expect(list.body.data!.commsThreads).toHaveLength(1);
    const result=await f.query(commsThreadQuery,'alice',variables);
    expect(result.body.errors).toBeUndefined();expect(result.response.status).toBe(200);
    return {rows:result.body.data!.commsMessages as {words:string}[],count:f.statements.length};
  };
  let small=0;
  for(let n=0;n<10;n++){
    await comms.send({thread:thread.id,sender:'art',kind:'reply',words:'PRIVATE MESSAGE '+n});
    if(n===1){const result=await read();expect(result.rows).toHaveLength(2);small=result.count;}
  }
  const large=await read();expect(large.rows).toHaveLength(10);
  // Home's part asks policy.ts who the member may give work to, which reads the household's sharing (comms-home.ts).
  // This roster selection skips mailbox history. The open thread checks for saved questions once.
  expect(large.count).toBe(small);expect(large.count).toBe(19);
  expect(large.rows.map(row=>row.words)).toEqual(Array.from({length:10},(_,n)=>'PRIVATE MESSAGE '+n));
  let changed=false;
  f.openGate(async()=>{if(!changed){changed=true;f.root.writes.run(()=>f.db.update(conversations).set({member:'bob'}).where(eq(conversations.id,thread.conversation)).run());}});
  const revoked=await f.query(commsThreadQuery,'alice',variables);
  expect(JSON.stringify(revoked.body)).not.toContain('PRIVATE MESSAGE');
});

it('keeps the open thread selection bounded as its retained archived questions grow',async()=>{
  const f=await fixture();
  const thread=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Archived questions'});
  const read=async(count:number)=>{
    f.statements.length=0;
    const result=await f.query(commsThreadQuery,'alice',{id:thread.id,before:null});
    expect(result.body.errors).toBeUndefined();
    expect(result.body.data?.commsArchivedQuestions).toHaveLength(count);
    expect(f.statements.some(s=>s.includes('archived_questions'))).toBe(true);
    return f.statements.length;
  };
  let small=0;
  for(let n=0;n<10;n++){
    const at=new Date(f.clock.now()).toISOString();
    f.db.insert(archivedQuestions).values({thread:thread.id,sourceMember:'alice',sourceAgent:'art',sourceConversation:thread.conversation,ref:'digest:'+n,raisedAt:at,seenAt:at,
      keepUntil:new Date(f.clock.now()+86_400_000).toISOString(),words:await f.sealFixtureWords(JSON.stringify({text:'Historical question '+n}))}).run();
    if(n===1)small=await read(2);
  }
  expect(await read(10)).toBe(small);
});

it('keeps every started private decrypt alive until shutdown can safely close SQLite', async () => {
  const f = await fixture();
  await f.post('comms.open', { thread: 'th:drain', agent: 'art', title: 'Drain' }, 'open');
  await f.post('comms.send', { thread: 'th:drain', clientId: 'one', words: 'PRIVATE FIRST' }, 'one');
  await f.post('comms.send', { thread: 'th:drain', clientId: 'two', words: 'PRIVATE SECOND' }, 'two');
  let opens = 0, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  f.openGate(async () => { if (++opens === 1) throw Error('decrypt failed'); entered(); await held; });
  const pending = f.query('{commsMessages(thread:"th:drain"){words}}');
  await started;
  let closed = false;
  const closing = f.root.close().then(() => { closed = true; });
  try {
    // A turn of the executor can return a sibling error; the held decrypt is
    // still real work and must remain owned by the read until it settles.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    release();
    const result = await pending;
    expect(JSON.stringify(result.body)).not.toContain('PRIVATE');
    await closing; expect(closed).toBe(true);
  } finally { release(); await closing; }
});

it('opens an FYI with the default agent on demand and carries the quote into the first question', async () => {
  const f = await fixture(), comms = f.root.services.comms!;
  f.db.insert(agents).values({...f.db.select().from(agents).get()!,id:'birch'}).run();
  f.db.insert(memberAgents).values({member:'alice',agent:'birch'}).run();
  f.db.insert(household).values({defaultAgent:'birch'}).run();
  const first = comms.threads.conversations.send({toKind:'person',to:'alice',member:'alice',source:'notice',fromKind:'unknown',
    words:'Fixture pump restarted',why:'Voltage dipped.',link:'/p/machines'}), second = comms.threads.conversations.send({toKind:'person',to:'alice',member:'alice',source:'trigger',fromKind:'schedule',words:'Fixture log rotated'});
  const quote = 'Fixture pump restarted\n\nVoltage dipped.\n\n/p/machines';
  const readAgent = async () => (await f.query('{inboxItem(id:'+JSON.stringify(first.id)+'){discussionAgent}}')).body.data?.inboxItem;
  const discuss = async (id:string, item=first.id) => (await f.post('inbox.discuss',{item},id)).json();
  expect(await readAgent()).toEqual({discussionAgent:'birch'});
  expect(f.db.select().from(threads).all()).toEqual([]);
  expect((await f.post('inbox.discuss',{item:first.id},'other','owner')).status).toBe(403);
  expect((await f.post('inbox.discuss',{item:first.id,expectedAgent:'art'},'stale')).status).toBe(409);
  const [open, retry] = await Promise.all([discuss('open-1'),discuss('open-2')]);
  expect(open).toMatchObject({ok:true,value:{thread:expect.any(String),conversation:expect.any(String)}});
  expect(retry).toEqual(open);
  expect(f.db.select().from(inbox).all()).toEqual([first,second]);
  expect(f.db.select().from(threads).all()).toHaveLength(1);
  expect(f.db.select().from(conversations).get()).toMatchObject({member:'alice',agent:'birch',turnCount:0});
  expect(f.db.select().from(messages).all()).toMatchObject([{seq:1,kind:'notice',sender:'loom',inboxItem:first.id}]);
  expect(await comms.words(open.value.thread,1)).toBe(quote);
  expect(JSON.stringify(f.db.select().from(operationResults).all())).not.toContain(first.words!);
  f.db.update(household).set({defaultAgent:'art'}).run();
  expect(await readAgent()).toEqual({discussionAgent:'birch'});
  expect(await discuss('reopen')).toEqual(open);
  expect((await discuss('other-fyi',second.id)).value.thread).not.toBe(open.value.thread);
  expect((await f.post('comms.send',{thread:open.value.thread,clientId:'question',words:'What happened?'},'question')).status).toBe(200);
  const send=f.db.select().from(inbox).where(eq(inbox.toKind,'agent')).all();
  expect(send).toMatchObject([{to:'birch',conversation:open.value.conversation,source:'thread',messageSeq:2}]);
  const history=await prepareHistoryContext(comms,open.value.conversation,2);
  expect(history()).toMatchObject([{kind:'notice',sender:'loom',words:quote}]);
  f.db.delete(memberAgents).where(eq(memberAgents.agent,'birch')).run();
  expect(await readAgent()).toEqual({discussionAgent:null});
  expect((await f.post('inbox.discuss',{item:first.id},'open-1')).status).toBe(403);
  f.db.insert(memberAgents).values({member:'alice',agent:'birch'}).run();
  expect((await f.post('comms.change',{change:'delete',thread:open.value.thread},'delete')).status).toBe(200);
  expect((await f.post('inbox.discuss',{item:first.id},'open-1')).status).toBe(409);
  const replacement=await discuss('after-delete');
  expect(replacement.value.thread).not.toBe(open.value.thread);
  expect((await f.post('inbox.discuss',{item:first.id},'open-1')).status).toBe(409);
  expect(await readAgent()).toEqual({discussionAgent:'art'});
});

it('refuses questions, missing words and FYIs that change while the member opens them',async()=>{
  const f=await fixture(),cvs=f.root.services.comms!.threads.conversations;
  const seed={toKind:'person' as const,to:'alice',member:'alice',fromKind:'unknown' as const,source:'notice' as const};
  for(const item of [cvs.send({...seed,words:'Respond?',answers:'words'}),cvs.send(seed)]) {
    expect((await f.post('inbox.discuss',{item:item.id},'refuse-'+item.id)).status).toBe(403);
  }
  const item=cvs.send({...seed,source:'approval',words:'A standing grant was used'});
  f.gate(async()=>{f.db.update(inbox).set({words:'Revised'}).where(eq(inbox.id,item.id)).run();});
  expect((await f.post('inbox.discuss',{item:item.id},'changed')).status).toBe(409);
  expect(f.db.select().from(threads).all()).toEqual([]);
  expect(f.db.select().from(messages).all()).toEqual([]);
});

it('opens Work discussions privately, attaches their subject to delivery, and respects later withdrawal',async()=>{
  const f=await fixture();
  const {projects,projectMembers,projectAgents,tasks}=await import('./core/data/schema.js');
  f.db.insert(projects).values({id:'pond',name:'Pond'}).run();
  f.db.insert(projectMembers).values({project:'pond',member:'alice'}).run();
  f.db.insert(projectAgents).values({project:'pond',agent:'art'}).run();
  const at=new Date(f.clock.now()).toISOString();
  f.db.insert(tasks).values({id:'t-27',title:'Repair the pump',project:'pond',ownerKind:'household',
    createdByKind:'member',createdBy:'alice',createdAt:at,changedAt:at}).run();
  const ticket={kind:'ticket',id:'t-27',agent:'art'};
  const agent=()=>f.query('{workDiscussionAgent(kind:"ticket",id:"t-27")}');
  expect((await agent()).body.data).toEqual({workDiscussionAgent:'art'});
  expect((await f.post('work.discuss',ticket,'foreign','bob')).status).toBe(403);
  const [first,again]=await Promise.all(['one','two'].map(id=>f.post('work.discuss',ticket,id).then(r=>r.json())));
  expect(first).toMatchObject({ok:true}); expect(again).toEqual(first);
  const thread=first.value.thread, cv=f.root.services.comms!.threads.thread(thread).conversation;
  const project=await (await f.post('work.discuss',{kind:'project',id:'pond',agent:'art'},'project')).json();
  expect(project.ok).toBe(true);expect(project.value.thread).not.toBe(thread);
  expect(f.db.select().from(inbox).all()).toHaveLength(0);
  const subject=()=>f.query('query($id:String!){commsMessages(thread:$id){words}}','alice',{id:thread});
  expect((await subject()).body.data?.commsMessages).toEqual([{words:'Ticket t-27'}]);
  const history=await prepareHistoryContext(f.root.services.comms!,cv,2);
  expect(history()).toMatchObject([{kind:'notice',words:'Ticket t-27'}]);
  expect((await f.post('comms.send',{thread,clientId:'direction',words:'Please do this next'},'send')).status).toBe(200);
  expect(f.db.select().from(inbox).all()).toHaveLength(1);
  f.db.insert(messages).values(Array.from({length:105},(_,i)=>({thread,seq:i+3,at,kind:'card' as const,sender:'art'}))).run();
  const later=await prepareHistoryContext(f.root.services.comms!,cv,108);
  expect(later()).toMatchObject([{kind:'notice',words:'Ticket t-27'}]);
  f.root.writes.run(()=>f.db.delete(projectMembers).where(eq(projectMembers.project,'pond')).run());
  expect(history()).toEqual([]);
  expect((await f.query('query($id:String!){commsMessages(thread:$id,beforeSeq:3){words}}','alice',{id:thread})).body.data?.commsMessages).toEqual([{words:null},{words:'Please do this next'}]);
  expect((await agent()).body.data).toEqual({workDiscussionAgent:null});
  expect((await f.post('work.discuss',ticket,'one')).status).toBe(403);
});
// The boards' threads brick sends what Comms sends, to the operation the catalogue declares for pin, unpin and delete
// (src/core/boards/bricks/threads.ts): the same door, so the thread's member is let in and nobody else is.
it('takes the threads brick\'s pin, unpin and delete only from the thread\'s member', async () => {
  const { brickNamed } = await import('./core/boards/bricks.js');
  const declared = Object.fromEntries(Object.entries(brickNamed('threads')!.actions).map(([name, action]) => [name, action.operation]));
  expect(declared).toEqual({ pin: 'comms.change', unpin: 'comms.change', delete: 'comms.change' });
  const f = await fixture();
  f.root.writes.run(() => f.db.insert(memberAgents).values({ member: 'bob', agent: 'art' }).run());
  expect((await f.post('comms.open', { thread: 'th:pump', agent: 'art', title: 'Pump' }, 'open')).status).toBe(200);
  expect((await f.post('comms.send', { thread: 'th:pump', clientId: 'm1', words: 'PRIVATE' }, 'send')).status).toBe(200);
  const stored = () => f.db.select().from(threads).where(eq(threads.id, 'th:pump')).get();
  const outside = (input: object, id: string, headers: Record<string, string>) => f.root.http.request(`/api/${declared.pin.replace('.', '/')}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ input, id }) });
  const pin = { thread: 'th:pump', change: 'pin', pinned: true }, unpin = { ...pin, pinned: false }, remove = { thread: 'th:pump', change: 'delete' };
  for (const [input, name] of [[pin, 'pin'], [remove, 'delete']] as const) {
    // Another member who may talk to the same agent, and the household's owner: neither is the thread's member.
    for (const person of ['bob', 'owner']) {
      expect((await f.post(declared[name], input, `${person}-${name}`, person)).status, `${person} ${name}`).toBe(403);
      expect((await f.post(declared[name], input, `${person}-${name}-bearer`, person, true)).status, `${person} ${name} by token`).toBe(403);
    }
    // An account from outside the household: no session at all, and a cookie and a token loom never issued.
    expect((await outside(input, `none-${name}`, {})).status).toBe(401);
    expect((await outside(input, `cookie-${name}`, { cookie: 'loom_ui=' + '9'.repeat(64) })).status).toBe(401);
    expect((await outside(input, `token-${name}`, { authorization: 'Bearer ' + '8'.repeat(64) })).status).toBe(401);
  }
  expect(stored()).toMatchObject({ pinned: false });
  expect(f.db.select().from(messages).all()).toHaveLength(1);
  expect(f.db.select().from(operationResults).all().filter((r) => /^(bob|owner|none|cookie|token)-/.test(r.id))).toEqual([]);
  // The thread's member pins, unpins and deletes it.
  expect((await f.post(declared.pin, pin, 'alice-pin')).status).toBe(200);
  expect(stored()).toMatchObject({ pinned: true });
  expect((await f.post(declared.unpin, unpin, 'alice-unpin')).status).toBe(200);
  expect(stored()).toMatchObject({ pinned: false });
  expect((await f.post(declared.delete, remove, 'alice-delete')).status).toBe(200);
  expect(stored()).toBeUndefined();
  expect(f.db.select().from(messages).all()).toEqual([]);
  expect(f.errors).toEqual([]);
});
// Delivery failed (t-2467, t-2473): the thread's member reads why, resends the stuck mail as it is, and dismisses a
// stuck piece of it. Nobody else reads or does any of it, not another member with the agent nor the household's owner.
it('lets only the thread\'s member read why delivery failed, resend the stuck mail once, and dismiss a piece of it', async () => {
  const f = await fixture();
  f.root.writes.run(() => f.db.insert(memberAgents).values({ member: 'bob', agent: 'art' }).run());
  const opened = await (await f.post('comms.open', { thread: 'th:pump', agent: 'art', title: 'Pump' }, 'open')).json() as { value: { conversation: string } };
  const sent = [];
  for (const words of ['FIRST', 'SECOND']) sent.push((await (await f.post('comms.send', { thread: 'th:pump', clientId: words, words }, 'send-' + words)).json() as { value: { item: string } }).value.item);
  const at = new Date(f.clock.now()).toISOString(), failed = 'job-failed-at-mail';
  const stuck = { thread: 'th:pump', job: failed };
  f.root.writes.run(() => {
    f.db.insert(agentRunSettings).values({ agent: 'art', houseRepository: 'https://example.org/house', houseFile: 'Housefile', houseBranch: 'main', nestedContainers: false, gpu: false }).run();
    for (let n = 0; n < 4; n++) f.db.insert(jobs).values({ id: n === 3 ? failed : `${failed}-${n}`, agent: 'art', conversation: opened.value.conversation, member: 'alice', title: 'Pump', state: 'failed', brief: '', model: 'primary',
      startedByKind: 'agent', startedBy: 'art', houseRepository: 'r', houseFile: 'f', houseBranch: 'b', queuedAt: new Date(Date.parse(at) + n).toISOString(), endedAt: at,
      exitCode: BODY_EXIT.mail, exitBy: 'body', failedReason: 'body-error' }).run();
    f.db.update(inbox).set({ job: failed }).where(inArray(inbox.id, sent)).run();
  });
  const read = '{commsDeliveryTrouble(thread:"th:pump"){working retrying{at} stuck failed{job stage why hint} streak{count stage why}}}';
  const trouble = await f.query(read);
  expect(trouble.body.errors).toBeUndefined();
  expect(trouble.body.data?.commsDeliveryTrouble).toEqual({ working: false, retrying: null, stuck: sent,
    failed: { job: failed, stage: 'mail', why: "the agent couldn't take its mail", hint: null }, streak: { count: 4, stage: 'mail', why: "the agent couldn't take its mail" } });
  for (const person of ['bob', 'owner']) {
    expect((await f.query(read, person)).body.data?.commsDeliveryTrouble, person).toBeNull();
    expect((await f.post('comms.resend', stuck, `${person}-resend`, person)).status, person).toBe(403);
    expect((await f.post('inbox.dismissResult', { id: sent[0] }, `${person}-dismiss`, person)).status, person).toBe(403);
  }
  // The member dismisses the first: settled, recorded as dismissed by her.
  expect((await f.post('inbox.dismissResult', { id: sent[0] }, 'alice-dismiss')).status).toBe(200);
  expect(f.db.select().from(inbox).where(eq(inbox.id, sent[0])).get()).toMatchObject({ state: 'resolved', answer: 'dismiss', answeredBy: 'alice', resolution: 'Dismissed by alice' });
  // A press repeated after it went through says saved, and changes nothing.
  const dismissed = f.db.select().from(inbox).where(eq(inbox.id, sent[0])).get();
  expect((await f.post('inbox.dismissResult', { id: sent[0] }, 'alice-dismiss-again')).status).toBe(200);
  expect(f.db.select().from(inbox).where(eq(inbox.id, sent[0])).get()).toEqual(dismissed);
  expect((await f.post('inbox.dismissResult', { id: sent[0] }, 'bob-dismiss-after', 'bob')).status).toBe(403);
  // Resend goes as the same mail; the same command twice runs once; a second Resend finds the turn under way.
  const messagesBefore = f.db.select().from(messages).all().length, agentMail = () => f.db.select().from(inbox).where(eq(inbox.toKind, 'agent')).all().map(item => item.id);
  const receipt = (id: string) => f.db.select().from(operationResults).where(eq(operationResults.id, id)).all();
  // An older failure's Resend (a tab left open on it) is stale: refused, nothing sent, no receipt kept.
  const stale = await f.post('comms.resend', { thread: 'th:pump', job: `${failed}-0` }, `resend:${failed}-0`);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ ok: false, code: 'conflict', message: 'A newer turn has failed since. Resend that one.' });
  expect(receipt(`resend:${failed}-0`)).toEqual([]);
  // The agent has no model: loom starts no turn, says why, keeps no receipt, and the mail stays with its failure.
  const held = () => f.db.select({ id: inbox.id, job: inbox.job, state: inbox.state }).from(inbox).where(eq(inbox.toKind, 'agent')).all();
  const beforeDecline = held();
  const declined = await f.post('comms.resend', stuck, `resend:${failed}`);
  expect(declined.status).toBe(409);
  expect(await declined.json()).toEqual({ ok: false, code: 'conflict', message: 'loom did not start a turn: the agent has no model to run on.' });
  expect(receipt(`resend:${failed}`)).toEqual([]);
  expect(held()).toEqual(beforeDecline);
  expect(f.db.select().from(jobs).where(eq(jobs.state, 'queued')).all()).toEqual([]);
  expect((await f.query(read)).body.data?.commsDeliveryTrouble).toMatchObject({ stuck: [sent[1]], failed: { job: failed } });
  // Once the agent has a model, the same button, the same command, starts the turn.
  f.root.writes.run(() => f.db.insert(agentModels).values({ agent: 'art', model: 'primary', position: 0 }).run());
  const first = await (await f.post('comms.resend', stuck, `resend:${failed}`)).json() as { ok: boolean; value: { resent: number; job: string } };
  expect(first).toEqual({ ok: true, value: { resent: 1, job: expect.stringMatching(/^job-/), started: true } });
  expect(await (await f.post('comms.resend', stuck, `resend:${failed}`)).json()).toEqual(first);
  expect(await (await f.post('comms.resend', stuck, 'resend:other')).json()).toEqual({ ok: true, value: { resent: 0, job: first.value.job, started: false } });
  expect(f.db.select().from(jobs).where(eq(jobs.state, 'queued')).all().map(job => job.id)).toEqual([first.value.job]);
  expect(f.db.select().from(inbox).where(eq(inbox.id, sent[1])).get()).toMatchObject({ state: 'waiting', job: first.value.job });
  // Mail a turn now holds is not stuck: not even its member may dismiss it under that turn.
  expect((await f.post('inbox.dismissResult', { id: sent[1] }, 'alice-dismiss-held')).status).toBe(403);
  expect(f.db.select().from(inbox).where(eq(inbox.id, sent[1])).get()).toMatchObject({ state: 'waiting', job: first.value.job });
  expect(f.db.select().from(messages).all()).toHaveLength(messagesBefore);
  expect(agentMail()).toEqual(sent);
  expect((await f.query(read)).body.data?.commsDeliveryTrouble).toMatchObject({ working: true, stuck: [], failed: null });
  expect(f.errors).toEqual([]);
});
