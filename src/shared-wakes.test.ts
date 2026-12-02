/** Wakes and the member's chain (docs/runtime/worker.md, "Wakes and the member's chain"), through the real Root.
 * Every person, body and word here is fictional. */
import {afterEach,expect,it} from 'vitest';
import {and,eq,like} from 'drizzle-orm';
import {bodyFixture,bodyCredentials,credentialHash} from '../test/fixtures/conversation-body.js';
import * as s from './core/data/schema.js';
import {bodyConversationClient} from './runtime/conversation-client.js';
import {cappedNoticeKey,changeEndEvent,deliverWake,handoffWatchId,logWoke,memberChain,wakeHeld,wakeFacts,wakesInHour,fireHandoffWatch,drawWake,setHandoffWatch,WAKES_PER_HOUR} from './core/conversations/wakes.js';
import {placeFiring} from './shared-place-triggers.js';
import {logTrigger,recordWatch} from './core/tempo/triggers.js';
import {lateMailJoins} from './shared-place-mail.js';
import {mergeTargetFor} from './apps/merge-target.js';

const clean:(()=>void|Promise<void>)[]=[];
afterEach(async()=>{for(const close of clean.splice(0).reverse())await close();});
type F=Awaited<ReturnType<typeof bodyFixture>>;

/** A loom with a `build` work role a worker can take now. */
async function roleFixture(){
 const f=await bodyFixture(clean,{workRoles:[{agent:'art',id:'build',description:'Build what the brief asks.',models:['builder']}],
  modelRoles:()=>[{model:'builder',provider:'openai',harness:'claude',series:'builder'}]});
 const {db,root}=f,now=()=>new Date(f.clock.now()).toISOString();
 db.insert(s.agentModels).values({agent:'art',model:'builder',position:0}).run();
 db.insert(s.agentRunSettings).values({agent:'art',houseRepository:'repo',houseFile:'Housefile',houseBranch:'next',nestedContainers:false,gpu:false}).run();
 db.insert(s.agentBoxes).values({agent:'art',box:'box',position:0}).run();
 db.update(s.boxes).set({hostsAny:true,lastSeenAt:now()}).run();
 db.insert(s.modelAccounts).values({id:'paid',owner:'alice',provider:'openai',label:'Subscription',hasRoom:true}).run();
 db.insert(s.modelAccountWindows).values({account:'paid',window:'week',usage:0.1,usageReadAt:now(),resetsAt:new Date(f.clock.now()+86400000).toISOString(),durationMs:604800000}).run();
 db.insert(s.modelAccountBoxes).values({account:'paid',box:'box'}).run();
 const next=(id:string)=>root.http.request('/api/runtime/next',{method:'POST',headers:{authorization:'Bearer '+bodyCredentials.runner,'content-type':'application/json'},body:JSON.stringify({id,input:{execution:'container',reviewResults:true,slots:3}})});
 await next('advertise');
 return {...f,next,now};
}
function committed<T>(f:F,find:()=>T|undefined,what:string):Promise<T>{
 return new Promise<T>((resolve,reject)=>{
  const check=()=>{const found=find();if(found===undefined)return;stop();clearTimeout(timer);resolve(found);};
  const stop=f.root.writes.observe(check);
  const timer=setTimeout(()=>{stop();reject(Error('No commit delivered '+what+' within 30 s'));},30_000);
  check();
 });
}
/** A body token for a job, and the job set running on the fixture's box. */
function bodyFor(f:F,job:string,mark:string){
 const token='body_'+mark.repeat(64);
 f.db.update(s.jobs).set({state:'running',box:'box',heardAt:new Date(f.clock.now()).toISOString()}).where(eq(s.jobs.id,job)).run();
 f.db.insert(s.tokens).values({fingerprint:credentialHash(token),label:'Fictional body '+mark,kind:'agent',agent:'art',job,createdAt:new Date(f.clock.now()).toISOString()}).run();
 return token;
}
const parsed=(row:{chain:string|null;chainStartedAt:string|null;onWordKind:string|null;onWord:string|null})=>({chain:row.chain?JSON.parse(row.chain):null,startedAt:row.chainStartedAt,word:row.onWordKind&&[row.onWordKind,row.onWord]});
const memberMessage=(f:F)=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'thread'),eq(s.inbox.fromKind,'person'))).get()!;
const markers=(f:F)=>f.db.select().from(s.messages).where(and(eq(s.messages.thread,f.thread.id),eq(s.messages.sender,'loom'),like(s.messages.clientId,'wake:%'))).all();
const PUMP7='github:fictional/pump#7';
const addPump7=(f:F,set:Partial<typeof s.changes.$inferInsert>)=>{const at=new Date(f.clock.now()).toISOString();
 f.db.insert(s.changes).values({id:PUMP7,repository:'fictional/pump',number:7,title:'Pump page',body:'',url:'https://example.invalid/7',state:'open',draft:false,authorLogin:'art',project:'pond',agent:'art',
  branch:'b',headCommit:'c'.repeat(40),baseBranch:'next',checks:'running',review:'not_required',mergeable:'yes',waitingOn:'ci',openedAt:at,updatedAt:at,...set}).run();};
/** The body in the member's conversation asks loom to wake it once when #7 ends. */
const setChangeWatch=(f:F,id:string)=>f.root.http.request('/api/tempo/set',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.body},body:JSON.stringify({id,input:{
 ownerKind:'agent',owner:'art',sourceKind:'pull-request',watches:'change-end:'+PUMP7,lifespan:'once',targetKind:'inbox',toKind:'agent',to:'art',note:'Wake when #7 ends',instructions:'',conversation:f.thread.conversation}})});
/** Hand a build session off from the parent body, run it to its end with a reply, and wait for its wake. */
async function handOffAndEnd(f:Awaited<ReturnType<typeof roleFixture>>,clientId:string,token=bodyCredentials.body,mark='c',exitCode=0,reply:string|null='Opened a fictional pull request.'){
 const response=await f.call('handoff',{role:'build',label:'Build the fictional pump page',clientId,words:'Open a pull request for t-1.'},clientId,token);
 expect(response.status,await response.clone().text()).toBe(200);
 const child=(await response.json()).value.conversation as string;
 const brief=f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,child),eq(s.inbox.source,'handoff'))).get()!;
 // The parent's own mail is done and its job ended: the child's job is the one the worker takes next.
 f.db.update(s.inbox).set({state:'done'}).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.state,'taken'))).run();
 // The member's message was the first turn's: it took it and is done with it.
 f.db.update(s.inbox).set({state:'done',job:'job'}).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'thread'),eq(s.inbox.state,'waiting'))).run();
 f.clock.advance(60_000);
 const assignment=(await (await f.next('poll-'+clientId)).json()).value;
 expect(assignment).toMatchObject({conversation:child});
 const body=bodyFor(f,assignment.id,mark);
 const sdk=bodyConversationClient({url:'https://loom.invalid',token:body,job:assignment.id,conversation:child,signal:new AbortController().signal,clock:f.clock,fetch:async(url,init)=>f.root.http.request(new Request(String(url),init))});
 clean.push(()=>sdk.close());
 expect((await sdk.takeAndAccept(async()=>{})).accepted).toBe(1);
 if(reply!==null){
  await sdk.reply({clientId:'done',words:reply,model:'builder'});
  // The reply is in the thread as it was given, and is no mail: nothing wakes the parent before the session has ended.
  expect(f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'handoff'),eq(s.inbox.sourceId,'review:'+child))).all()).toHaveLength(0);
 }
 const finish=await f.root.http.request('/api/runtime/finish',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.runner},body:JSON.stringify({id:'finish-'+clientId,input:{job:assignment.id,exitCode,logTail:''}})});
 expect(finish.status).toBe(200);
 // A session that gave nothing is tried again: its end is its last attempt's, and only that wakes the parent.
 for(let n=0;n<5;n++){
  const retry=f.db.select().from(s.jobs).where(and(eq(s.jobs.conversation,child),eq(s.jobs.state,'queued'))).get();
  if(!retry)break;
  expect(markers(f).find(row=>wakeFacts(row)?.session===child)).toBeUndefined();
  f.clock.advance(Math.max(1000,(retry.retryAt?Date.parse(retry.retryAt):0)-f.clock.now()+1000));
  // The parent's own job is still running meanwhile: it is heard from, as a live body is.
  f.db.update(s.jobs).set({heardAt:new Date(f.clock.now()).toISOString()}).where(eq(s.jobs.state,'running')).run();
  const again=(await (await f.next('poll-'+clientId+'-'+n)).json()).value;
  expect(again).toMatchObject({conversation:child});
  bodyFor(f,again.id,String.fromCharCode(108+n));
  const ended=await f.root.http.request('/api/runtime/finish',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.runner},body:JSON.stringify({id:'finish-'+clientId+'-'+n,input:{job:again.id,exitCode,logTail:''}})});
  expect(ended.status).toBe(200);
 }
 const marker=await committed(f,()=>markers(f).find(row=>wakeFacts(row)?.session===child),'the session\'s wake marker');
 return {child,brief,marker,job:assignment.id};
}

it('carries a member-started chain through a handoff, its wake and a follow-on handoff, each link recording it',async()=>{
 const f=await roleFixture();
 await f.send('Build t-1, then hand the next step on when it is done.','start');
 const started=memberMessage(f);
 // Link 1: the member's own message starts the chain; the brief carries it and loom records the watch.
 const first=await handOffAndEnd(f,'build-one');
 expect(parsed(first.brief)).toEqual({chain:[f.thread.conversation],startedAt:started.at,word:['member','alice']});
 const watch=f.db.select().from(s.triggers).where(eq(s.triggers.id,handoffWatchId(first.child))).get()!;
 expect(watch).toMatchObject({conversation:f.thread.conversation,sourceKind:'job',watches:'handoff:'+first.child,lifespan:'once',askedByKind:'member',askedBy:'alice',state:'fired',enabled:false});
 const log=f.db.select().from(s.triggerLog).where(eq(s.triggerLog.trigger,watch.id)).all().map(row=>row.event);
 expect(log).toEqual(['set','chain','observed','fired','woke']);
 // Link 2: the session's end is the one wake, on the chain: loom's end words, then the reply it gave.
 const wakes=f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'handoff'))).all();
 expect(wakes).toHaveLength(1);
 expect(wakes[0].thread).toBeNull();
 expect(parsed(wakes[0])).toEqual({chain:[f.thread.conversation,first.child],startedAt:started.at,word:['member','alice']});
 expect(wakeFacts(first.marker)).toMatchObject({event:'ended',outcome:'done',session:first.child,trigger:watch.id});
 expect(first.marker.inboxItem).toBe(wakes[0].id);
 expect(f.db.select().from(s.turns).where(and(eq(s.turns.conversation,f.thread.conversation),eq(s.turns.kind,'wake'))).all()).toHaveLength(1);
 // Link 3: the wake starts a job here (admission), and that job's follow-on handoff is accepted on the member's word.
 // The wake waited for the turn that was running; once that turn ends, admission starts the wake's own.
 expect(f.db.select().from(s.inbox).where(eq(s.inbox.id,wakes[0].id)).get()!.job).toBeNull();
 const ended=await f.root.http.request('/api/runtime/finish',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.runner},body:JSON.stringify({id:'finish-parent',input:{job:'job',exitCode:0,logTail:''}})});
 expect(ended.status).toBe(200);
 f.clock.advance(60_000);
 const woke=f.db.select().from(s.inbox).where(eq(s.inbox.id,wakes[0].id)).get()!.job??f.db.select().from(s.jobs).where(and(eq(s.jobs.conversation,f.thread.conversation),eq(s.jobs.state,'queued'))).get()?.id;
 expect(woke).toBeDefined();
 f.db.update(s.inbox).set({job:woke!,state:'taken'}).where(eq(s.inbox.id,wakes[0].id)).run();
 const token=bodyFor(f,woke!,'e');
 const second=await handOffAndEnd(f,'build-two',token,'g');
 expect(parsed(second.brief)).toEqual({chain:[f.thread.conversation,first.child,f.thread.conversation],startedAt:started.at,word:['member','alice']});
 expect(f.db.select().from(s.triggerLog).where(and(eq(s.triggerLog.trigger,handoffWatchId(second.child)),eq(s.triggerLog.event,'chain'))).get()?.note)
  .toBe(JSON.stringify([[f.thread.conversation,first.child,f.thread.conversation],started.at]));
 expect(wakeFacts(second.marker)).toMatchObject({word:'alice',chainAt:started.at,links:4});
});

it('refuses handoff and review to a body a schedule nobody in a chain asked for woke in a member\'s conversation',async()=>{
 const f=await roleFixture();
 const wake=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'trigger',sourceId:'nobody-asked',fromKind:'schedule',fromId:'a-schedule',words:'Time to look around.'});
 f.db.update(s.inbox).set({job:'job'}).where(eq(s.inbox.id,wake.id)).run();
 // The member is the conversation's, and the schedule's mail is on nobody's word: the job works on the member's reach, on no chain.
 expect(memberChain(f.db,{id:f.thread.conversation,venue:'loom',member:'alice'},[wake.id])).toBeUndefined();
 expect((await f.call('handoff',{role:'build',label:'Follow-up',clientId:'nobody',words:'Start another job.'},'nobody')).status).toBe(403);
 expect((await f.call('review',{clientId:'r',label:'Review',target:{repository:'fictional/pump',commit:'a'.repeat(40)},contract:'t-1'},'nobody-review')).status).toBe(403);
 // What only reads a handoff asks no chain: the owner's thread may still list its options.
 expect((await f.call('handoffOptions',{},'nobody-options')).status).toBe(200);
 expect(f.db.select().from(s.conversations).where(eq(s.conversations.venue,'handoff')).all()).toHaveLength(0);
 // Nor does it set a pull-request watch: every door that sets a watch asks for the chain, so a turn on none wakes nothing.
 expect((await setChangeWatch(f,'nobody-watch')).status).toBe(403);
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.sourceKind,'pull-request')).all()).toHaveLength(0);
 // The same schedule's mail beside a message the member wrote is the member speaking: the chain starts there.
 await f.send('Now hand it on.','member-now');
 const spoke=memberMessage(f);
 expect(memberChain(f.db,{id:f.thread.conversation,venue:'loom',member:'alice'},[wake.id,spoke.id])).toEqual({chain:[],startedAt:spoke.at});
});

it('never gives a guest\'s, a bridge\'s or an unanchored chain the member\'s word',async()=>{
 const f=await bodyFixture(clean);
 const cvs=f.root.services.conversations,cv={id:f.thread.conversation,venue:'loom' as const,member:'alice'};
 await f.send('Start here.','start');
 const anchor=memberMessage(f);
 const on=(sourceId:string,extra:Record<string,unknown>)=>cvs.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'trigger',sourceId,fromKind:'schedule',words:'x',...extra}).id;
 // A chain on an outside account's word, however well anchored, is no member's.
 const guest=on('guest',{onWordKind:'outside',onWord:'discord:guest',chain:JSON.stringify([f.thread.conversation]),chainStartedAt:anchor.at});
 expect(memberChain(f.db,cv,[guest])).toBeUndefined();
 // A chain on the member's word whose start is no message of theirs here.
 const forged=on('forged',{onWordKind:'member',onWord:'alice',chain:JSON.stringify([f.thread.conversation]),chainStartedAt:'2026-01-01T00:00:00.000Z'});
 expect(memberChain(f.db,cv,[forged])).toBeUndefined();
 // One started in a bridge conversation, even one of the same member's.
 const bridge=cvs.open({agent:'art',venue:'discord',place:'fictional-dm',label:'DM',member:'alice'});
 const bridged=on('bridged',{onWordKind:'member',onWord:'alice',chain:JSON.stringify([bridge.id]),chainStartedAt:anchor.at});
 expect(memberChain(f.db,cv,[bridged])).toBeUndefined();
 // And no chain is read in a bridge conversation at all: its people speak there, not a member's chain.
 expect(memberChain(f.db,{id:bridge.id,venue:'discord',member:'alice'},[bridged])).toBeUndefined();
 // Anchored, on the member's word: it is theirs.
 const good=on('good',{onWordKind:'member',onWord:'alice',chain:JSON.stringify([f.thread.conversation,'cv-child']),chainStartedAt:anchor.at});
 expect(memberChain(f.db,cv,[good])).toEqual({chain:[f.thread.conversation,'cv-child'],startedAt:anchor.at});
 // One piece of mail off the chain is enough to take the member's word away.
 expect(memberChain(f.db,cv,[good,forged])).toBeUndefined();
});

it('lets a chain wake answer no owner-approval card and bypass none',async()=>{
 const f=await bodyFixture(clean);
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'alice')).run();
 await f.send('Start here.','start');
 const anchor=memberMessage(f);
 f.db.update(s.inbox).set({state:'done',job:'job'}).where(eq(s.inbox.id,anchor.id)).run();
 f.db.update(s.jobs).set({state:'done',endedAt:new Date(f.clock.now()).toISOString()}).where(eq(s.jobs.id,'job')).run();
 const card=f.root.services.approvals.request({kind:'merge',target:mergeTargetFor('github:fictional/pump#7','b'.repeat(40)),what:'Merge fictional/pump#7',why:'The review loop carries a migration.',
  agent:'art',askedFrom:f.thread.conversation,actingFor:'art',member:'alice',conversation:f.thread.conversation,ask:'Merge it?',ifYes:'It is merged.',ifNo:'It stays open.'});
 const wake=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'handoff',sourceId:'review:cv-child',fromKind:'agent',fromId:'art',
  onWordKind:'member',onWord:'alice',chain:JSON.stringify([f.thread.conversation,'cv-child']),chainStartedAt:anchor.at});
 f.db.insert(s.jobs).values({id:'wake-job',agent:'art',box:'box',member:'alice',project:'pond',conversation:f.thread.conversation,title:'Woken',state:'running',brief:'',model:'fixture',startedByKind:'member',startedBy:'alice',houseRepository:'fixture',houseFile:'HOUSE.md',houseBranch:'next',queuedAt:new Date(f.clock.now()).toISOString()}).run();
 f.db.update(s.inbox).set({job:'wake-job',state:'taken'}).where(eq(s.inbox.id,wake.id)).run();
 const token=bodyFor(f,'wake-job','h');
 expect(memberChain(f.db,{id:f.thread.conversation,venue:'loom',member:'alice'},[wake.id])).toBeDefined();
 for(const answer of ['allow','deny']){
  const response=await f.root.http.request('/api/approvals/answer',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({id:'answer-'+answer,input:{id:card.id,answer}})});
  expect(response.status).toBe(403);
 }
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,card.id)).get()?.state).toBe('pending');
 // Nor does a standing rule turn the card into a yes for it: the merge the card asks about stays the owner's.
 const rule=await f.root.http.request('/api/approvals/rule',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({id:'rule',input:{kind:'merge',target:mergeTargetFor('github:fictional/pump#7','b'.repeat(40))}})});
 expect(rule.status,await rule.clone().text()).toBe(200);
 expect((await rule.json()).value.tier).toBe('ask');
});

/** Fake `n` earlier wakes into the member's conversation: watches that fired and sent mail. */
const priorWakes=(f:F,n:number)=>{
 const cv=f.root.services.conversations.conversation(f.thread.conversation),at=new Date(f.clock.now()).toISOString();
 for(let i=0;i<n;i++){const child={id:'cv-prior-'+i,label:'Prior handoff'};setHandoffWatch(f.db,at,cv,child,undefined);fireHandoffWatch(f.db,at,child.id,'finished');logWoke(f.db,at,handoffWatchId(child.id),'in-prior-'+i);}
 return cv;
};
/** The member's notices that the cap held a wake: one per held event (wakes.ts, cappedNoticeKey). */
const cappedNotices=(f:F)=>f.db.select().from(s.inbox).where(and(eq(s.inbox.toKind,'person'),eq(s.inbox.source,'notice'),like(s.inbox.sourceId,'wake-capped:%'))).all();
const opened=async(f:F,item:typeof s.inbox.$inferSelect)=>{const env=JSON.parse(item.words!.slice(item.words!.indexOf('{')));return f.root.services.comms.key.open(Buffer.from(env.cipher,'base64'));};

it('sends no mail past the hourly cap: the session\'s end is drawn as not woken, and the member is told',async()=>{
 const f=await roleFixture();
 await f.send('Build t-1.','start');
 const cv=priorWakes(f,WAKES_PER_HOUR);
 const {marker,child}=await handOffAndEnd(f,'build-capped');
 expect(wakeFacts(marker)).toMatchObject({event:'ended',held:'capped',session:child});
 expect(wakeFacts(marker)?.word).toBeUndefined();
 expect(marker.inboxItem).toBeNull();
 // Nothing that could start a turn: no mail to the agent, no wake turn.
 expect(f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,cv.id),eq(s.inbox.toKind,'agent'),eq(s.inbox.source,'handoff'))).all()).toHaveLength(0);
 expect(f.db.select().from(s.turns).where(and(eq(s.turns.conversation,cv.id),eq(s.turns.kind,'wake'))).all()).toHaveLength(0);
 expect(cappedNotices(f)).toHaveLength(1);
 expect(cappedNotices(f)[0]!.sourceId).toContain(cappedNoticeKey(handoffWatchId(child),'').slice(0,-4));
 expect(cappedNotices(f)[0]!.words).toContain('did not wake it');
 // The held wake is no wake: the count stays at the cap.
 expect(wakesInHour(f.db,cv.id,new Date(f.clock.now()).toISOString())).toBe(WAKES_PER_HOUR);
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,handoffWatchId(child))).get()).toMatchObject({state:'fired'});
 // The hold is logged, so it stands past the hour until the member writes there (t-2459).
 f.clock.advance(61*60_000);
 const later=new Date(f.clock.now()).toISOString();
 expect(wakesInHour(f.db,cv.id,later)).toBe(0);
 expect(wakeHeld(f.db,cv.id,later,{chain:[cv.id],startedAt:later})).toBe('capped');
 // Another watch on the same session, held too, is told as its own event: its notice is not folded into the first.
 const second='watch-second-'+child,keys:string[]=[];
 recordWatch(f.db,later,{id:second,ownerKind:'agent',owner:'art',sourceKind:'job',watches:second,lifespan:'once',targetKind:'inbox',toKind:'agent',to:'art',
  project:cv.project,note:'A second watch on the session',conversation:cv.id,askedByKind:'member',askedBy:cv.member!});
 expect(deliverWake(f.db,later,{parent:cv.id,child:{id:child,label:'Build the fictional pump page',member:cv.member},watchId:second,event:'second',facts:{event:'ended'},
  tell:(_words,key)=>keys.push(key),send:()=>{throw new Error('a held wake sends no mail');}})).toBeUndefined();
 expect(keys).toEqual([cappedNoticeKey(second,'second')]);
 expect(keys[0]).not.toBe(cappedNotices(f)[0]!.sourceId);
});

it('wakes once for a session whatever its exit, with loom\'s end words and its reply, and only after its end',async()=>{
 const f=await roleFixture();
 await f.send('Build t-1, then t-2.','start');
 const cv=f.root.services.conversations.conversation(f.thread.conversation),now=()=>new Date(f.clock.now()).toISOString();
 const mail=(child:string)=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,cv.id),eq(s.inbox.source,'handoff'),eq(s.inbox.sourceId,'review:'+child))).all();
 // One that gave no reply, through its retries: loom's words, in the mail, not a reply written in the thread as if the
 // session had said it, and nothing before its last attempt has ended.
 const silent=await handOffAndEnd(f,'build-silent',bodyCredentials.body,'k',0,null);
 expect(await opened(f,mail(silent.child)[0])).toContain('returned no result for “Build the fictional pump page”');
 expect(f.db.select().from(s.messages).where(and(eq(s.messages.thread,f.thread.id),like(s.messages.clientId,'review:'+silent.child+'%'))).all()).toHaveLength(0);
 expect(silent.marker.inboxItem).toBe(mail(silent.child)[0].id);
 expect(wakesInHour(f.db,cv.id,now())).toBe(1);
 const done=await handOffAndEnd(f,'build-clean');
 expect(wakeFacts(done.marker)).toMatchObject({event:'ended',outcome:'done'});
 expect(mail(done.child)).toHaveLength(1);
 const words=await opened(f,mail(done.child)[0]);
 expect(words).toContain('ended: done, exit 0.');
 expect(words).toContain('Its reply:\n\nOpened a fictional pull request.');
 expect(wakesInHour(f.db,cv.id,now())).toBe(2);
 // A session that replied and then failed is one wake too, the same shape.
 const failed=await handOffAndEnd(f,'build-failed',bodyCredentials.body,'d',1);
 expect(wakeFacts(failed.marker)).toMatchObject({event:'ended',session:failed.child});
 expect(mail(failed.child)).toHaveLength(1);
 expect(await opened(f,mail(failed.child)[0])).toMatch(/ended: \w+, exit 1\.[\s\S]*Its reply:\n\nOpened a fictional pull request\./);
 expect(wakesInHour(f.db,cv.id,now())).toBe(3);
});

it('sends nothing for a session whose watch was stopped, and names no pull request it did not ask loom to review',async()=>{
 const f=await roleFixture();
 await f.send('Build t-1.','start');
 // A pull request of this agent for the same ticket, opened by some other session: not this one's.
 const at=new Date(f.clock.now()).toISOString();
 f.db.insert(s.tasks).values({id:'t-1',title:'Fictional',project:'pond',ownerKind:'member',owner:'alice',createdByKind:'member',createdBy:'alice',createdAt:at,changedAt:at}).onConflictDoNothing().run();
 addPump7(f,{checks:'passing'});
 f.db.insert(s.changeTasks).values({change:PUMP7,task:'t-1'}).onConflictDoNothing().run();
 const response=await f.call('handoff',{role:'build',label:'Stopped',clientId:'stopped',words:'Build t-1.',tickets:['t-1']},'stopped');
 expect(response.status,await response.clone().text()).toBe(200);
 const child=(await response.json()).value.conversation as string;
 f.db.update(s.triggers).set({enabled:false,state:'stopped'}).where(eq(s.triggers.id,handoffWatchId(child))).run();
 const {sessionEndWords}=await import('./core/conversations/wakes.js');
 const words=sessionEndWords(f.db,f.root.services.conversations.conversation(child),{state:'done',exitCode:0});
 expect(words.pulls).toEqual([]);
 expect(words.words).not.toContain('pump#7');
});
it('makes a wake that arrives during a running turn wait for that turn',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Start here.','start');
 const anchor=memberMessage(f);
 f.db.update(s.inbox).set({state:'taken',job:'job'}).where(eq(s.inbox.id,anchor.id)).run();
 const wake=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'handoff',sourceId:'review:cv-late',fromKind:'agent',fromId:'art',
  onWordKind:'member',onWord:'alice',chain:JSON.stringify([f.thread.conversation,'cv-late']),chainStartedAt:anchor.at});
 // The job running now is not handed it: the wake is the next job's.
 expect(lateMailJoins(f.db,{id:'job',agent:'art',conversation:f.thread.conversation})(wake)).toBe(false);
 // A person's own message, by contrast, joins the turn that is running.
 await f.send('And one more thing.','more');
 const more=f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'thread'),eq(s.inbox.state,'waiting'))).get()!;
 expect(lateMailJoins(f.db,{id:'job',agent:'art',conversation:f.thread.conversation})(more)).toBe(true);
});

it('fires a watch once however often its end is delivered, and draws one marker',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Start here.','start');
 const at=()=>new Date(f.clock.now()).toISOString(),cv=f.root.services.conversations.conversation(f.thread.conversation);
 f.db.insert(s.conversations).values({id:'cv-child',agent:'art',venue:'handoff',place:'p',label:'Child',member:'alice',project:'pond',startedAt:at(),lastAt:at(),turnCount:0}).run();
 setHandoffWatch(f.db,at(),cv,{id:'cv-child',label:'Child'},undefined);
 const first=fireHandoffWatch(f.db,at(),'cv-child','["job","j",null,"done"]');
 expect(first?.id).toBe(handoffWatchId('cv-child'));
 expect(fireHandoffWatch(f.db,at(),'cv-child','["job","j",null,"done"]')).toBeUndefined();
 const facts={event:'ended' as const,outcome:'done',session:'cv-child',trigger:first!.id};
 drawWake(f.db,at(),cv.id,facts,null);drawWake(f.db,at(),cv.id,facts,null);
 expect(markers(f)).toHaveLength(1);
 expect(f.db.select().from(s.triggerLog).where(and(eq(s.triggerLog.trigger,first!.id),eq(s.triggerLog.event,'fired'))).all()).toHaveLength(1);
});

it(`holds the hourly cap of ${WAKES_PER_HOUR} wakes per conversation: past it a wake is held`,async()=>{
 const f=await bodyFixture(clean);
 const at=()=>new Date(f.clock.now()).toISOString(),cv=f.root.services.conversations.conversation(f.thread.conversation),chain={chain:[cv.id,'cv-x'],startedAt:at()};
 for(let n=0;n<WAKES_PER_HOUR;n++){
  f.db.insert(s.conversations).values({id:'cv-'+n,agent:'art',venue:'handoff',place:'p'+n,label:'Child '+n,member:'alice',project:'pond',startedAt:at(),lastAt:at(),turnCount:0}).run();
  expect(wakeHeld(f.db,cv.id,at(),chain)).toBeUndefined();
  setHandoffWatch(f.db,at(),cv,{id:'cv-'+n,label:'Child'},chain);fireHandoffWatch(f.db,at(),'cv-'+n,'e'+n);logWoke(f.db,at(),handoffWatchId('cv-'+n),'in-'+n);
  f.clock.advance(60_000);
 }
 expect(wakeHeld(f.db,cv.id,at(),chain)).toBe('capped');
 // A wake on no chain is held whatever the count.
 expect(wakeHeld(f.db,'cv-elsewhere',at(),undefined)).toBe('unchained');
 // A schedule's firing into the same conversation is no wake and counts for nothing.
 f.db.insert(s.triggers).values({id:'clock',ownerKind:'agent',owner:'art',sourceKind:'time',lifespan:'until-stopped',targetKind:'inbox',toKind:'agent',to:'art',note:'Clock',enabled:true,state:'standing',createdAt:at(),changedAt:at(),conversation:cv.id,askedByKind:'agent',askedBy:'art',askedAt:at()}).run();
 logTrigger(f.db,at(),'clock','fired','time:x');
 // An hour after the first, it has room again.
 f.clock.advance(60*60_000-WAKES_PER_HOUR*60_000+1);
 expect(wakeHeld(f.db,cv.id,at(),chain)).toBeUndefined();
});

it('wakes a member\'s conversation once when a watched pull request merges, on the chain it was set inside',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7 merges and then carry on.','start');
 const anchor=memberMessage(f),at=()=>new Date(f.clock.now()).toISOString();
 f.db.insert(s.changes).values({id:'github:fictional/pump#7',repository:'fictional/pump',number:7,title:'Pump page',body:'',url:'https://example.invalid/7',state:'open',draft:false,authorLogin:'art',project:'pond',agent:'art',
  branch:'b',headCommit:'c'.repeat(40),baseBranch:'next',checks:'running',review:'not_required',mergeable:'yes',waitingOn:'ci',openedAt:at(),updatedAt:at()}).run();
 const set=await f.root.http.request('/api/tempo/set',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.body},body:JSON.stringify({id:'watch-7',input:{
  ownerKind:'agent',owner:'art',sourceKind:'pull-request',watches:'change-end:github:fictional/pump#7',lifespan:'once',targetKind:'inbox',toKind:'agent',to:'art',note:'Wake when #7 ends',instructions:'A trigger instruction to exclude',conversation:f.thread.conversation}})});
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string;
 expect(f.db.select().from(s.triggerLog).where(and(eq(s.triggerLog.trigger,id),eq(s.triggerLog.event,'chain'))).get()?.note).toBe(JSON.stringify([[f.thread.conversation],anchor.at]));
 const tempo=f.root.services.tempo;
 // Checks still running: no end, no wake.
 tempo.sources.changeEnd('github:fictional/pump#7');
 expect(f.db.select().from(s.inbox).where(eq(s.inbox.source,'trigger')).all()).toHaveLength(0);
 f.db.update(s.changes).set({state:'merged',checks:'passing',closedAt:at()}).where(eq(s.changes.id,'github:fictional/pump#7')).run();
 // The same end seen twice is one event: one wake.
 tempo.sources.changeEnd('github:fictional/pump#7');tempo.sources.changeEnd('github:fictional/pump#7');tempo.triggers.tick();
 const wakes=f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'trigger'))).all();
 expect(wakes).toHaveLength(1);
 expect(wakes[0].words).toContain('the pull request fictional/pump#7 you watch was merged');
 expect(wakes[0].words).not.toContain('A trigger instruction to exclude');
 expect(parsed(wakes[0])).toEqual({chain:[f.thread.conversation],startedAt:anchor.at,word:['member','alice']});
 expect(memberChain(f.db,{id:f.thread.conversation,venue:'loom',member:'alice'},[wakes[0].id])).toBeDefined();
 const marker=markers(f);
 expect(marker.map(wakeFacts)).toMatchObject([{event:'merged',number:7,change:'github:fictional/pump#7',trigger:id,word:'alice',chainAt:anchor.at}]);
 expect(f.db.select().from(s.turns).where(and(eq(s.turns.conversation,f.thread.conversation),eq(s.turns.kind,'wake'))).all()).toHaveLength(1);
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'fired',enabled:false});
 // The marker is a thread message as any other: the thread's activity is its time, and it is what last named the pull request.
 const thread=f.db.select().from(s.threads).where(eq(s.threads.id,f.thread.id)).get()!;
 expect(thread.lastAt).toBe(marker[0].at);
 expect(f.db.select().from(s.threadRefs).where(and(eq(s.threadRefs.thread,f.thread.id),eq(s.threadRefs.ref,'github:fictional/pump#7'))).get()?.messageSeq).toBe(marker[0].seq);
 expect(f.db.select().from(s.threadRefs).where(and(eq(s.threadRefs.thread,f.thread.id),eq(s.threadRefs.ref,id))).get()?.messageSeq).toBe(marker[0].seq);
 // The member's page reads the marker as a wake, with no words.
 const read=await f.root.http.request('/graphql',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.member},
  body:JSON.stringify({query:`{commsMessages(thread:${JSON.stringify(f.thread.id)}){kind sender words wake{event number change trigger word chainAt}}}`})});
 const rows=(await read.json()).data.commsMessages as {kind:string;sender:string;words:string|null;wake:unknown}[];
 expect(rows.filter(row=>row.wake)).toEqual([{kind:'notice',sender:'loom',words:null,wake:{event:'merged',number:7,change:'github:fictional/pump#7',trigger:id,word:'alice',chainAt:anchor.at}}]);
 expect(rows.filter(row=>!row.wake).every(row=>row.kind!=='notice')).toBe(true);
});

it('wakes on a pull request\'s end only after the watch is set: not on the end it already had, nor on checks none have reported',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7 is done.','start');
 // Green at its head when the watch is set: that end is the watch's baseline, not a wake.
 addPump7(f,{checks:'passing',waitingOn:'you'});
 const set=await setChangeWatch(f,'watch-green');
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string,tempo=f.root.services.tempo;
 const wakes=()=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'trigger'))).all();
 expect(f.db.select().from(s.triggerLog).where(and(eq(s.triggerLog.trigger,id),eq(s.triggerLog.event,'baseline'))).all()).toHaveLength(1);
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakes()).toHaveLength(0);
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'standing',enabled:true});
 // Run by hand or started again it would be used up with nothing to tell: refused, and it stands.
 const call=(action:string)=>f.root.http.request('/api/tempo/'+action,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.member},body:JSON.stringify({id:action+'-watch',input:{id}})});
 const ran=await call('runNow');expect(ran.status).toBe(403);expect(await ran.text()).toContain('cannot be run now or started again');
 const started=await call('start');expect(started.status).toBe(403);expect(await started.text()).toContain('cannot be run now or started again');
 expect(wakes()).toHaveLength(0);
 // A new head with no checks reported yet is no end either.
 f.db.update(s.changes).set({headCommit:'d'.repeat(40),checks:'none'}).where(eq(s.changes.id,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakes()).toHaveLength(0);
 // Its checks finishing at that head is an end after the watch: one wake.
 f.db.update(s.changes).set({checks:'failing'}).where(eq(s.changes.id,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakes()).toHaveLength(1);
 expect(wakes()[0].words).toContain('finished at dddddddddddd: failing');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'fired',enabled:false});
});

it('refuses a loom-conversation trigger that is not a body\'s pull-request watch in its own conversation',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Start here.','start');
 const set=(input:Record<string,unknown>,id:string)=>f.root.http.request('/api/tempo/set',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.body},body:JSON.stringify({id,input:{
  ownerKind:'agent',owner:'art',targetKind:'inbox',toKind:'agent',to:'art',note:'n',instructions:'',conversation:f.thread.conversation,...input}})});
 expect((await set({sourceKind:'time',times:'2026-11-15T09:00',lifespan:'once'},'clock')).status).toBe(400);
 expect((await set({sourceKind:'pull-request',watches:'change:github:fictional/pump#7',lifespan:'once'},'any-change')).status).not.toBe(200);
 expect((await set({sourceKind:'pull-request',watches:'change-end:github:fictional/pump#7',lifespan:'until-stopped'},'standing')).status).not.toBe(200);
 expect(f.db.select().from(s.triggers).all()).toHaveLength(0);
});

it('waits for every check: a failing rollup with a check still running is no end, and a rerun back to the baseline is a new one',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7\'s checks are done.','start');
 addPump7(f,{checks:'passing',waitingOn:'you'});
 const set=await setChangeWatch(f,'watch-rerun');
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string,tempo=f.root.services.tempo;
 const wakes=()=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'trigger'))).all();
 // The same head is run again: one check fails at once while another runs. GitHub's rollup says failing already.
 f.db.update(s.changes).set({checks:'failing'}).where(eq(s.changes.id,PUMP7)).run();
 f.db.insert(s.changeChecks).values([{change:PUMP7,name:'unit',state:'failing'},{change:PUMP7,name:'e2e',state:'running'}]).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakes()).toHaveLength(0);
 // The run finishes green, the end the baseline kept; but loom saw it leave that end, so this is a new one.
 f.db.update(s.changes).set({checks:'passing'}).where(eq(s.changes.id,PUMP7)).run();
 f.db.delete(s.changeChecks).where(eq(s.changeChecks.change,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakes()).toHaveLength(1);
 expect(wakes()[0].words).toContain('finished at cccccccccccc: passing');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'fired'});
});

it('tells of the end Tempo observed, not of the pull request as it is by the time the firing runs',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7 is done.','start');
 addPump7(f,{});
 const set=await setChangeWatch(f,'watch-held');
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string;
 const observed=changeEndEvent(PUMP7,{event:'checks',outcome:'failing',head:'c'.repeat(40)});
 // By the time it runs, a new head has been pushed and its checks are running.
 f.db.update(s.changes).set({headCommit:'d'.repeat(40),checks:'running'}).where(eq(s.changes.id,PUMP7)).run();
 const trigger=f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()!;
 const how=placeFiring(f.db,trigger as never,new Date(f.clock.now()).toISOString(),id+':'+observed) as {told:string;drew:(item:string|null,at:string)=>void};
 expect(how.told).toContain('finished at cccccccccccc: failing');
 how.drew(null,new Date(f.clock.now()).toISOString());
 expect(markers(f).map(wakeFacts)).toMatchObject([{event:'checks',outcome:'failing',number:7}]);
 // An occurrence that is no such end is stopped, never told as some other end.
 expect(placeFiring(f.db,trigger as never,new Date(f.clock.now()).toISOString(),id+':change-end:forged')).toMatchObject({stop:expect.stringContaining('no end')});
});

it('holds a watched pull request\'s wake past the hourly cap: no mail, no turn, the member told',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7 merges.','start');
 addPump7(f,{});
 const set=await setChangeWatch(f,'watch-capped');
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string,tempo=f.root.services.tempo;
 priorWakes(f,WAKES_PER_HOUR);
 f.db.update(s.changes).set({state:'merged',checks:'passing'}).where(eq(s.changes.id,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'trigger'))).all()).toHaveLength(0);
 expect(f.db.select().from(s.turns).where(and(eq(s.turns.conversation,f.thread.conversation),eq(s.turns.kind,'wake'))).all()).toHaveLength(0);
 expect(markers(f).map(wakeFacts)).toMatchObject([{event:'merged',held:'capped',trigger:id}]);
 expect(markers(f).map(wakeFacts)[0]?.word).toBeUndefined();
 expect(cappedNotices(f)).toHaveLength(1);
 expect(cappedNotices(f)[0]!.words).toContain('did not wake it');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'fired',enabled:false});
});

it('keeps the loop stopped past the hour once the cap has held a wake, until the member writes there (t-2459)',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7 and #8 end, and carry on.','start');
 addPump7(f,{});
 const at=()=>new Date(f.clock.now()).toISOString(),PUMP8='github:fictional/pump#8';
 f.db.insert(s.changes).values({id:PUMP8,repository:'fictional/pump',number:8,title:'Pump docs',body:'',url:'https://example.invalid/8',state:'open',draft:false,authorLogin:'art',project:'pond',agent:'art',
  branch:'b8',headCommit:'d'.repeat(40),baseBranch:'next',checks:'running',review:'not_required',mergeable:'yes',waitingOn:'ci',openedAt:at(),updatedAt:at()}).run();
 const set7=await setChangeWatch(f,'watch-cap-7');
 expect(set7.status,await set7.clone().text()).toBe(200);
 const set8=await f.root.http.request('/api/tempo/set',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+bodyCredentials.body},body:JSON.stringify({id:'watch-cap-8',input:{
  ownerKind:'agent',owner:'art',sourceKind:'pull-request',watches:'change-end:'+PUMP8,lifespan:'once',targetKind:'inbox',toKind:'agent',to:'art',note:'Wake when #8 ends',instructions:'',conversation:f.thread.conversation}})});
 expect(set8.status,await set8.clone().text()).toBe(200);
 const id8=(await set8.json()).value.id as string,tempo=f.root.services.tempo;
 const wakeMail=()=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.source,'trigger'))).all();
 priorWakes(f,WAKES_PER_HOUR);
 // #7 merges past the cap: held, and the member is told nothing runs until they write.
 f.db.update(s.changes).set({state:'merged',checks:'passing'}).where(eq(s.changes.id,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakeMail()).toHaveLength(0);
 // An hour later the count has room again, but the member has not written: #8's end is held too, not mail on their word.
 f.clock.advance(61*60_000);
 expect(wakesInHour(f.db,f.thread.conversation,at())).toBe(0);
 f.db.update(s.changes).set({state:'merged',checks:'passing'}).where(eq(s.changes.id,PUMP8)).run();
 tempo.sources.changeEnd(PUMP8);tempo.triggers.tick();
 expect(wakeMail()).toHaveLength(0);
 expect(f.db.select().from(s.turns).where(and(eq(s.turns.conversation,f.thread.conversation),eq(s.turns.kind,'wake'))).all()).toHaveLength(0);
 expect(markers(f).map(wakeFacts).find(facts=>facts?.trigger===id8)).toMatchObject({event:'merged',held:'capped'});
 const chain={chain:[f.thread.conversation],startedAt:memberMessage(f).at};
 expect(wakeHeld(f.db,f.thread.conversation,at(),chain)).toBe('capped');
 // Each held end is its own notice to the member: #8's is not folded into #7's, and it says the stop still stands.
 const notices=cappedNotices(f);
 expect(notices).toHaveLength(2);
 expect(new Set(notices.map(n=>n.sourceId)).size).toBe(2);
 expect(notices.map(n=>n.words)).toEqual([expect.stringContaining('#7'),expect.stringContaining('#8')]);
 for(const n of notices)expect(n.words).toContain('nothing runs there until you write there again');
 // The member writes there, even in the same millisecond as the hold: the stop is lifted, and a wake has room again.
 const hold=f.db.select({at:s.triggerLog.at}).from(s.triggerLog).where(and(eq(s.triggerLog.trigger,id8),eq(s.triggerLog.event,'wake-capped'))).get()!;
 await f.send('Carry on.','again');
 const reply=f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.thread.conversation),eq(s.inbox.fromKind,'person'))).all().at(-1)!;
 f.db.update(s.inbox).set({at:hold.at}).where(eq(s.inbox.id,reply.id)).run();
 expect(wakeHeld(f.db,f.thread.conversation,at(),chain)).toBeUndefined();
});

it('refuses a watch on a pull request that has merged or closed already',async()=>{
 const f=await bodyFixture(clean);
 await f.send('Tell me when #7 is done.','start');
 addPump7(f,{state:'merged',checks:'running'});
 const set=await setChangeWatch(f,'watch-ended');
 expect(set.status).toBe(400);
 expect(await set.text()).toContain('no end left');
});
