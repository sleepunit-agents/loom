import {installReview} from '../test/fixtures/install-review.js';
import { and, eq, inArray } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { bodyCredentials, bodyFixture } from '../test/fixtures/conversation-body.js';
import { installReviewPresent, installOwnerPresent, reportInstall, waitingInstalls } from './core/conversations/install-watch.js';
import { wakeFacts } from './core/conversations/wakes.js';
import * as s from './core/data/schema.js';
import { bodyProgramTools } from './runtime/body-program-tools.js';

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); });
const operation = 'conversation.installAfterMerge', head = 'a'.repeat(40), input = { number: 7, head };
const repository = 'sleepunit-agents/loom', change = 'github:' + repository + '#7';

async function fixture() {
  const f = await bodyFixture(clean);
  const at = new Date(f.clock.now()).toISOString();
  f.db.insert(s.changes).values({ id: change, repository, number: 7, title: 'Fixture',
    body: '', url: 'https://example.invalid/7', state: 'open', draft: false, authorLogin: 'art',
    project: 'pond', agent: 'art', branch: 'build', headCommit: head, baseBranch: 'next',
    checks: 'passing', review: 'not_required', mergeable: 'yes', waitingOn: 'agent', openedAt: at, updatedAt: at }).run();
  const owner = () => f.db.update(s.members).set({ role: 'owner' }).where(eq(s.members.id, 'alice')).run();
  return { ...f, owner };
}

it('requires a household owner, an owner-started chain, and the current next head of the same project', async () => {
  const f = await fixture();
  await f.send('Install the reviewed change.', 'ask');
  expect((await f.call('installAfterMerge', input, 'member')).status).toBe(403);
  f.owner();
  expect((await f.call('installAfterMerge', { ...input, head: 'b'.repeat(40) }, 'stale')).status).toBe(403);
  for (const edit of [{ baseBranch: 'main' }, { baseBranch: 'next', project: 'other' }]) {
    f.db.update(s.changes).set(edit).where(eq(s.changes.id, change)).run();
    expect((await f.call('installAfterMerge', input, 'wrong-' + edit.baseBranch)).status).toBe(403);
  }
  f.db.update(s.changes).set({project:'pond'}).run();
  expect((await f.call('installAfterMerge', input, 'terminal', bodyCredentials.agent)).status).toBe(403);
  f.db.update(s.inbox).set({state:'done',job:null}).where(eq(s.inbox.source,'thread')).run();
  const item = f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',
    source:'trigger',sourceId:'ordinary',fromKind:'schedule',fromId:'ordinary',words:'Time to look around.'});
  f.db.update(s.inbox).set({job:'job'}).where(eq(s.inbox.id,item.id)).run();
  expect((await f.call('installAfterMerge', input, 'unchained')).status).toBe(403);
  expect(waitingInstalls(f.db)).toEqual([]);
});

it('only the install command enrolls work, and repeated requests and result delivery yield one owner-chain wake', async () => {
  const f = await fixture();
  f.owner();
  await f.send('Install the reviewed change.', 'ask');
  const ordinary = await f.root.http.request('/api/tempo/set', {method:'POST',headers:{
    authorization:'Bearer '+bodyCredentials.body,'content-type':'application/json'},body:JSON.stringify({
    id:'ordinary',input:{ownerKind:'agent',owner:'art',sourceKind:'pull-request',watches:'change-end:'+change,
      lifespan:'once',targetKind:'inbox',toKind:'agent',to:'art',note:'Install after merge',
      instructions:'install-requested',conversation:f.thread.conversation}})});
  expect(ordinary.status, await ordinary.clone().text()).toBe(200);
  expect(waitingInstalls(f.db)).toEqual([]);
  expect((await f.call('installAfterMerge',input,'no-review')).status).toBe(403);
  await installReview(f,7,head);
  const native = bodyProgramTools({url:'https://loom.invalid',token:bodyCredentials.body,clock:f.clock,
    signal:new AbortController().signal, fetch:async(url,init)=>f.root.http.request(new Request(String(url),init)),onStop:()=>{},onStatus:()=>{}});
  clean.push(()=>native.close());
  const catalog = await native.call('loom_commands',{name:operation});
  expect(JSON.parse(catalog.content[0].text).value.commands[0]).toMatchObject({name:operation,write:true,inputSchema:{required:['number','head']}});
  const request = async (id:string) => {
    const result = await native.call('loom_command',{operation,input,id});
    expect(result.isError,result.content[0].text).not.toBe(true);
    return JSON.parse(result.content[0].text).value.watch;
  };
  const watch = await request('install');
  expect(await request('install')).toBe(watch);
  expect(await request('install-again')).toBe(watch);
  const pending = waitingInstalls(f.db);
  expect(pending).toMatchObject([{id:watch,number:7,head,conversation:f.thread.conversation,agent:'art',member:'alice',project:'pond'}]);
  const words = 'Installed both hosts from build 123 to build 456.';
  reportInstall(f.db,pending[0],'installed',words);
  reportInstall(f.db,pending[0],'installed',words);
  expect(waitingInstalls(f.db)).toEqual([]);
  const wakes = f.db.select().from(s.inbox).where(eq(s.inbox.sourceId,watch)).all();
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toMatchObject({conversation:f.thread.conversation,words,source:'trigger',onWordKind:'member',onWord:'alice',chain:JSON.stringify([f.thread.conversation])});
  const markers = f.db.select().from(s.messages).where(and(eq(s.messages.thread,f.thread.id),eq(s.messages.inboxItem,wakes[0].id))).all();
  expect(markers).toHaveLength(1);
  expect(wakeFacts(markers[0])).toMatchObject({event:'install',change,number:7,outcome:'installed',word:'alice'});
  expect(await request('after-report')).toBe(watch);
  expect(waitingInstalls(f.db)).toEqual([]);
  f.db.update(s.members).set({role:'member'}).where(eq(s.members.id,'alice')).run();
  expect(installOwnerPresent(f.db,pending[0])).toBe(false);
});

it('requires recorded pre-merge authority for an already merged head, even within the same second',async()=>{
  const f=await fixture();f.owner();await f.send('Install after review.','ask');
  await installReview(f,7,head);
  const at=new Date(f.clock.now()).toISOString();
  f.db.update(s.changes).set({state:'merged',closedAt:at}).run();
  expect((await f.call('installAfterMerge',input,'merged-no-proof')).status).toBe(403);
  f.db.update(s.changes).set({state:'open',closedAt:null}).run();
  f.clock.advance(321);
  const response=await f.call('installAfterMerge',input,'enroll');
  expect(response.status).toBe(200);
  const {mergeNotBefore}= (await response.json()).value;
  expect(mergeNotBefore).toBe(new Date(Date.parse(at)+1000).toISOString());
  const [r]=waitingInstalls(f.db);
  expect(installReviewPresent(f.db,r,at,at)).toBe(false);
  expect(installReviewPresent(f.db,r,at,mergeNotBefore)).toBe(true);
  f.db.update(s.changeReviewRounds).set({verdict:'BLOCKING'}).run();
  expect(installReviewPresent(f.db,r,at,new Date(f.clock.now()+1000).toISOString())).toBe(false);
});

it('permits an exact pre-merge human Allow for a reviewed migration and stops on a later No',async()=>{
  const f=await fixture();f.owner();await f.send('Install the reviewed migration.','ask');
  await installReview(f,7,head);
  f.db.update(s.changeFiles).set({path:'assets/data/schema.sql'}).run();
  const now=()=>new Date(f.clock.now()).toISOString();
  const card=(target:string)=>f.root.services.approvals.request({kind:'merge',target,agent:'art',project:'pond',member:'alice',
    conversation:f.thread.conversation,askedFrom:f.thread.conversation,actingFor:'alice',what:'Merge the reviewed fixture',why:'Reviewed',
    ask:'Merge?',ifYes:'Merge',ifNo:'Leave open'}).id;
  expect((await f.call('installAfterMerge',input,'migration-no-allow')).status).toBe(403);
  const target=change+'@'+head,wrong=card(change+'@'+'c'.repeat(40));
  f.root.services.approvals.allow(wrong,'alice');
  expect((await f.call('installAfterMerge',input,'migration-wrong-head')).status).toBe(403);
  const grant=card(target);
  f.root.services.approvals.allow(grant,'alice');
  f.clock.advance(2000);
  f.db.update(s.changes).set({state:'merged',closedAt:now()}).run();
  expect((await f.call('installAfterMerge',input,'migration-reviewed')).status).toBe(200);
  const [r]=waitingInstalls(f.db);
  expect(installReviewPresent(f.db,r,now(),now())).toBe(true);
  f.root.services.approvals.deny(card(target),'alice');
  expect(installReviewPresent(f.db,r,now(),now())).toBe(false);
  expect((await f.call('installAfterMerge',input,'after-deny')).status).toBe(403);
});

it('accepts a late parent handoff with the loop’s exact-head merge card, and refuses another turn',async()=>{
  const f=await fixture();f.owner();await f.send('Merge and install the reviewed change.','ask');
  await installReview(f,7,head);
  const headers={authorization:'Bearer '+bodyCredentials.body,'content-type':'application/json'};
  const card=await f.root.http.request('/api/approvals/request',{method:'POST',headers,body:JSON.stringify({id:'merge-card',
    input:{kind:'merge',target:change+'@'+head,what:'Merge',why:'Reviewed',ask:'Merge?',ifYes:'Merge',ifNo:'Keep open'}})});
  expect((await card.json()).value.state).toBe('allowed');
  f.clock.advance(2000);
  f.db.update(s.changes).set({state:'merged',closedAt:new Date(f.clock.now()).toISOString()}).run();
  const late=await f.call('installAfterMerge',input,'late');
  expect(late.status).toBe(200);
  expect((await late.json()).value.mergeNotBefore).toBeNull();
  f.db.update(s.inbox).set({job:null,state:'done'}).where(eq(s.inbox.source,'handoff')).run();
  expect((await f.call('installAfterMerge',input,'other-turn')).status).toBe(403);
});

it('accepts an owner’s Boards request (no project) for a change in a project they reach, held to that project (t-2493)',async()=>{
  const f=await fixture();f.owner();await f.send('Merge and install the reviewed change.','ask');
  const build=await installReview(f,7,head);
  // The owner's Boards conversation and the build session it handed off carry no project; the change is in pond.
  f.db.update(s.conversations).set({project:null}).where(inArray(s.conversations.id,[f.thread.conversation,build])).run();
  f.db.update(s.jobs).set({project:null}).run();
  expect((await f.call('installAfterMerge',{...input,head:'b'.repeat(40)},'boards-stale')).status).toBe(403);
  const headers={authorization:'Bearer '+bodyCredentials.body,'content-type':'application/json'};
  const card=await f.root.http.request('/api/approvals/request',{method:'POST',headers,body:JSON.stringify({id:'merge-card',
    input:{kind:'merge',target:change+'@'+head,what:'Merge',why:'Reviewed',ask:'Merge?',ifYes:'Merge',ifNo:'Keep open'}})});
  expect((await card.json()).value.state).toBe('allowed');
  f.clock.advance(2000);
  const at=new Date(f.clock.now()).toISOString();
  f.db.update(s.changes).set({state:'merged',closedAt:at}).run();
  const response=await f.call('installAfterMerge',input,'boards');
  expect(response.status,await response.clone().text()).toBe(200);
  const [r]=waitingInstalls(f.db);
  expect(r).toMatchObject({conversation:f.thread.conversation,member:'alice',project:'pond',build});
  expect(installReviewPresent(f.db,r,at,at)).toBe(true);
  // A build session in another project is not this request's.
  f.db.update(s.conversations).set({project:'other'}).where(eq(s.conversations.id,build)).run();
  expect(installReviewPresent(f.db,r,at,at)).toBe(false);
  f.db.update(s.conversations).set({project:null}).where(eq(s.conversations.id,build)).run();
  expect(installReviewPresent(f.db,r,at,at)).toBe(true);
  // No longer an owner and not a member of the change's project: the project-less build does not reach it.
  f.db.update(s.members).set({role:'member'}).where(eq(s.members.id,'alice')).run();
  f.db.delete(s.projectMembers).where(eq(s.projectMembers.member,'alice')).run();
  expect(installReviewPresent(f.db,r,at,at)).toBe(false);
  expect((await f.call('installAfterMerge',input,'boards-not-owner')).status).toBe(403);
});

it('refuses a Boards request from a member who is not a household owner, even in the change’s project (t-2493)',async()=>{
  const f=await fixture();await f.send('Install the reviewed change.','ask');
  const build=await installReview(f,7,head);
  f.db.update(s.conversations).set({project:null}).where(inArray(s.conversations.id,[f.thread.conversation,build])).run();
  f.db.update(s.jobs).set({project:null}).run();
  expect((await f.call('installAfterMerge',input,'boards-member')).status).toBe(403);
  expect(waitingInstalls(f.db)).toEqual([]);
});

it('never lets a merge card with no project satisfy an install of a change in a project (t-2493)',async()=>{
  for(const boards of [false,true]){
    const f=await fixture();f.owner();await f.send('Merge and install the reviewed change.','ask');
    const build=await installReview(f,7,head);
    if(boards){
      f.db.update(s.conversations).set({project:null}).where(inArray(s.conversations.id,[f.thread.conversation,build])).run();
      f.db.update(s.jobs).set({project:null}).run();
    }
    const headers={authorization:'Bearer '+bodyCredentials.body,'content-type':'application/json'};
    const card=await f.root.http.request('/api/approvals/request',{method:'POST',headers,body:JSON.stringify({id:'merge-card',
      input:{kind:'merge',target:change+'@'+head,what:'Merge',why:'Reviewed',ask:'Merge?',ifYes:'Merge',ifNo:'Keep open'}})});
    expect((await card.json()).value.state).toBe('allowed');
    expect(f.db.select().from(s.approvals).where(eq(s.approvals.kind,'merge')).get()).toMatchObject({project:'pond'});
    f.db.update(s.approvals).set({project:null}).where(eq(s.approvals.kind,'merge')).run();
    f.clock.advance(2000);
    f.db.update(s.changes).set({state:'merged',closedAt:new Date(f.clock.now()).toISOString()}).run();
    expect((await f.call('installAfterMerge',input,'null-card-'+boards)).status).toBe(403);
    expect(waitingInstalls(f.db)).toEqual([]);
    f.db.update(s.approvals).set({project:'pond'}).where(eq(s.approvals.kind,'merge')).run();
    expect((await f.call('installAfterMerge',input,'pond-card-'+boards)).status).toBe(200);
  }
});
