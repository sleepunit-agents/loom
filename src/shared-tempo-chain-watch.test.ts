/** t-2466: an agent on its member's chain sets its own once-only watch on a pull request or a job, woken in that loom
 * conversation when it ends, and reads the approval cards it filed and how they were answered. Through the real Root;
 * every person, body and word here is fictional. */
import {afterEach,expect,it,vi} from 'vitest';
import {and,eq} from 'drizzle-orm';
import {bodyFixture,bodyCredentials,credentialHash} from '../test/fixtures/conversation-body.js';
import * as s from './core/data/schema.js';
import {wakeFacts} from './core/conversations/wakes.js';
import {mergeTargetFor} from './apps/merge-target.js';
import {canonicalWatch} from './core/tempo/triggers.js';
import {handoffWatchId,setHandoffWatch} from './core/conversations/wakes.js';
import {LOOM_WATCH_ENDED_REFUSAL,LOOM_WATCH_OWN_JOB_REFUSAL} from './shared-place-triggers.js';

const clean:(()=>void|Promise<void>)[]=[];
afterEach(async()=>{for(const close of clean.splice(0).reverse())await close();});
type F=Awaited<ReturnType<typeof bodyFixture>>;
const PUMP7='github:fictional/pump#7',HEAD='c'.repeat(40);
const at=(f:F)=>new Date(f.clock.now()).toISOString();
const addPump7=(f:F,set:Partial<typeof s.changes.$inferInsert>={})=>f.db.insert(s.changes).values({id:PUMP7,repository:'fictional/pump',number:7,title:'Pump page',body:'',url:'https://example.invalid/7',
 state:'open',draft:false,authorLogin:'art',project:'pond',agent:'art',branch:'b',headCommit:HEAD,baseBranch:'next',checks:'running',review:'not_required',mergeable:'yes',waitingOn:'ci',openedAt:at(f),updatedAt:at(f),...set}).run();
/** A running job of art in `conversation`, and a body token bound to it. */
function bodyFor(f:F,job:string,conversation:string,mark:string,project:string|null='pond'){
 const token='body_'+mark.repeat(64);
 f.db.insert(s.jobs).values({id:job,agent:'art',box:'box',member:'alice',project,conversation,title:'Fictional '+job,state:'running',brief:'',model:'fixture',startedByKind:'member',startedBy:'alice',
  houseRepository:'fixture',houseFile:'HOUSE.md',houseBranch:'next',queuedAt:at(f),heardAt:at(f)}).run();
 f.db.insert(s.tokens).values({fingerprint:credentialHash(token),label:'Fictional body '+mark,kind:'agent',agent:'art',job,createdAt:at(f)}).run();
 return token;
}
const post=(f:F,path:string,id:string,input:unknown,token:string=bodyCredentials.body)=>f.root.http.request(path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({id,input})});
const sendIn=(f:F,thread:string,words:string,clientId:string)=>f.root.http.request('/api/comms/send',{method:'POST',headers:{'content-type':'application/json',cookie:'loom_ui='+bodyCredentials.memberCookie},body:JSON.stringify({input:{thread,words,clientId},id:'send-'+clientId})});
const watch=(conversation:string,sourceKind:'pull-request'|'job',watches:string)=>({ownerKind:'agent',owner:'art',sourceKind,watches,lifespan:'once',targetKind:'inbox',toKind:'agent',to:'art',note:'Wake me when it ends',instructions:'',conversation});
const wakes=(f:F,conversation:string)=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,conversation),eq(s.inbox.source,'trigger'))).all();
const markers=(f:F,thread:string)=>f.db.select().from(s.messages).where(and(eq(s.messages.thread,thread),eq(s.messages.sender,'loom'))).all().map(wakeFacts).filter(Boolean);
/** A schedule nobody in a chain asked for has woken the fixture's job: its turn is on no member's chain. */
const unchained=(f:F)=>{const wake=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'trigger',sourceId:'nobody-asked',fromKind:'schedule',fromId:'a-schedule',words:'Time to look around.'});
 f.db.update(s.inbox).set({job:'job'}).where(eq(s.inbox.id,wake.id)).run();};

it('names a pull request the way loom\'s other doors do, and keeps every other watch as sent',()=>{
 expect(canonicalWatch('change-end:Fictional/Pump#7')).toBe('change-end:'+PUMP7);
 expect(canonicalWatch('change:fictional/pump#7')).toBe('change:'+PUMP7);
 expect(canonicalWatch('change-end:github:Fictional/Pump#7')).toBe('change-end:'+PUMP7);
 expect(canonicalWatch('change-end:Fictional/Pump.git#7')).toBe('change-end:'+PUMP7);
 for(const kept of ['job:job-1','approval:a-1','change-end:#7','change-end:fictional/pump#0',null,undefined])expect(canonicalWatch(kept)).toBe(kept);
});

it('lets Art set a pull-request watch from a chain turn, named as owner/repo#n: woken when checks finish, and again on merge by a watch its wake sets',async()=>{
 const f=await bodyFixture(clean);
 addPump7(f);
 await f.send('Start the next ticket when #7 merges.','start');
 // The incident's shape: the pull request named as conversation.review names it, with no `github:` and the owner's capitals.
 const set=await post(f,'/api/tempo/set','watch-7',watch(f.thread.conversation,'pull-request','change-end:Fictional/Pump#7'));
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string;
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({watches:'change-end:'+PUMP7,conversation:f.thread.conversation,askedByKind:'member',askedBy:'alice',lifespan:'once'});
 const tempo=f.root.services.tempo;
 // change-end is the pull request's next end, and finished checks are one (wakes.ts, changeEnd): the once-only watch is
 // spent on them, and the wake says so, while the pull request is still open.
 f.db.update(s.changes).set({checks:'passing'}).where(eq(s.changes.id,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 const first=wakes(f,f.thread.conversation);
 expect(first).toHaveLength(1);
 expect(first[0].words).toContain('the checks of the pull request fictional/pump#7 you watch finished');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'fired',enabled:false});
 // That wake is a turn on the member's chain: a fresh job whose only input is that wake (no message of the member's)
 // sets the next watch, and the merge wakes it again.
 f.db.update(s.jobs).set({state:'done',endedAt:at(f)}).where(eq(s.jobs.id,'job')).run();
 const woken=bodyFor(f,'woken-job',f.thread.conversation,'w');
 f.db.update(s.inbox).set({job:'woken-job'}).where(eq(s.inbox.id,first[0].id)).run();
 expect(f.db.select().from(s.inbox).where(eq(s.inbox.job,'woken-job')).all().map(item=>item.id)).toEqual([first[0].id]);
 const again=await post(f,'/api/tempo/set','watch-7-again',watch(f.thread.conversation,'pull-request','change-end:'+PUMP7),woken);
 expect(again.status,await again.clone().text()).toBe(200);
 const id2=(await again.json()).value.id as string;
 f.db.update(s.changes).set({state:'merged',closedAt:at(f)}).where(eq(s.changes.id,PUMP7)).run();
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 const woke=wakes(f,f.thread.conversation);
 expect(woke).toHaveLength(2);
 const merged=woke.find(w=>w.id!==first[0].id)!;
 expect(merged.words).toContain('the pull request fictional/pump#7 you watch was merged');
 expect(merged).toMatchObject({onWordKind:'member',onWord:'alice'});
 expect(markers(f,f.thread.id)).toMatchObject([{event:'checks',outcome:'passing',change:PUMP7,trigger:id,word:'alice'},{event:'merged',change:PUMP7,trigger:id2,word:'alice'}]);
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id2)).get()).toMatchObject({state:'fired',enabled:false});
});

it('wakes nobody when the member can no longer read what the watch names by the time it ends',async()=>{
 const f=await bodyFixture(clean);
 addPump7(f);
 await f.send('Tell me when #7 merges.','start');
 const set=await post(f,'/api/tempo/set','watch-7',watch(f.thread.conversation,'pull-request','change-end:'+PUMP7));
 expect(set.status,await set.clone().text()).toBe(200);
 // The pull request's labels move to bob's work with another agent, which alice does not read, then it merges.
 f.db.update(s.changes).set({agent:'mark',member:'bob',project:'other',state:'merged',checks:'passing',closedAt:at(f)}).where(eq(s.changes.id,PUMP7)).run();
 const tempo=f.root.services.tempo;
 tempo.sources.changeEnd(PUMP7);tempo.triggers.tick();
 expect(wakes(f,f.thread.conversation)).toHaveLength(0);
 expect(markers(f,f.thread.id)).toEqual([]);
 // The end is dropped with nothing written: the trigger, its log and alice's inbox are as they were before #7 merged, so
 // nothing alice reads dates the end she may no longer see.
 const id=(await set.json()).value.id as string;
 const notices=()=>f.db.select().from(s.inbox).where(and(eq(s.inbox.to,'alice'),eq(s.inbox.source,'notice'))).all().map(item=>item.words).join('\n');
 const events=()=>f.db.select().from(s.triggerLog).where(eq(s.triggerLog.trigger,id)).all();
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'standing',enabled:true});
 expect(events().map(row=>row.event).filter(event=>event!=='chain'&&event!=='baseline')).toEqual(['set']);
 expect(notices()).not.toContain('no longer reads');
 // A committed write stops it, apart from the end: alice is told it stopped, and why, and its log holds nothing of #7's end.
 tempo.committed();
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'stopped',enabled:false});
 const log=events();
 expect(log.map(row=>row.event).filter(event=>event!=='chain'&&event!=='baseline')).toEqual(['set','stopped']);
 expect(log.find(row=>row.event==='stopped')?.note).toBe('its member no longer reads what it watches');
 expect(JSON.stringify(log)).not.toContain('merged');
 expect(notices()).toContain('its member no longer reads what it watches');
});

it('stops a watch on the write that takes its record away, before that record ends',async()=>{
 const f=await bodyFixture(clean);
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other work'});
 bodyFor(f,'other-job',other.conversation,'o');
 await f.send('Tell me when the other job is done.','start');
 const set=await post(f,'/api/tempo/set','watch-job',watch(f.thread.conversation,'job','job:other-job'));
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string;
 // The job, still running, moves to bob's private conversation: the write that does it stops the watch.
 const bobs=f.root.services.conversations.open({agent:'art',venue:'loom',place:'fictional-bob',label:'Bob',member:'bob'});
 f.db.update(s.jobs).set({conversation:bobs.id,member:'bob',project:null}).where(eq(s.jobs.id,'other-job')).run();
 const tempo=f.root.services.tempo;
 tempo.committed();
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'stopped',enabled:false});
 const stoppedAt=f.db.select().from(s.triggerLog).where(and(eq(s.triggerLog.trigger,id),eq(s.triggerLog.event,'stopped'))).all();
 expect(stoppedAt).toHaveLength(1);
 // alice is told it is the watch that stopped, not some schedule of hers.
 const notice=f.db.select().from(s.inbox).where(and(eq(s.inbox.to,'alice'),eq(s.inbox.source,'notice'),eq(s.inbox.sourceId,`place-trigger-stopped:${id}:unread`))).get();
 expect(notice?.words).toBe('A watch was stopped and did not fire: its member no longer reads what it watches. Its note, in the words of whoever set it and not loom\'s: "Wake me when it ends"');
 // Its end, much later, adds nothing alice reads: no second stop, no event, no further notice.
 f.clock.advance(3_600_000);
 f.db.update(s.jobs).set({state:'failed',endedAt:at(f)}).where(eq(s.jobs.id,'other-job')).run();
 const told=f.db.select().from(s.inbox).where(and(eq(s.inbox.to,'alice'),eq(s.inbox.source,'notice'))).all().length;
 tempo.sources.job('other-job');tempo.committed();
 const log=f.db.select().from(s.triggerLog).where(eq(s.triggerLog.trigger,id)).all();
 expect(log.map(row=>row.event).filter(event=>event!=='chain')).toEqual(['set','stopped']);
 expect(f.db.select().from(s.inbox).where(and(eq(s.inbox.to,'alice'),eq(s.inbox.source,'notice'))).all()).toHaveLength(told);
 expect(wakes(f,f.thread.conversation)).toHaveLength(0);
});

it('logs no end of a watched job the member has lost by the time it ends',async()=>{
 const f=await bodyFixture(clean);
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other work'});
 bodyFor(f,'other-job',other.conversation,'o');
 await f.send('Tell me when the other job is done.','start');
 const set=await post(f,'/api/tempo/set','watch-job',watch(f.thread.conversation,'job','job:other-job'));
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string;
 // The job moves to bob's private conversation, which alice does not read, then ends.
 const bobs=f.root.services.conversations.open({agent:'art',venue:'loom',place:'fictional-bob',label:'Bob',member:'bob'});
 f.clock.advance(60_000);const endedAt=at(f);
 f.db.update(s.jobs).set({conversation:bobs.id,member:'bob',project:null,state:'failed',endedAt}).where(eq(s.jobs.id,'other-job')).run();
 const tempo=f.root.services.tempo;
 tempo.sources.job('other-job');tempo.triggers.tick();
 expect(wakes(f,f.thread.conversation)).toHaveLength(0);
 expect(f.db.select().from(s.triggerLog).where(eq(s.triggerLog.trigger,id)).all().map(row=>row.event).filter(event=>event!=='chain')).toEqual(['set']);
 tempo.committed();
 const log=f.db.select().from(s.triggerLog).where(eq(s.triggerLog.trigger,id)).all();
 expect(log.map(row=>row.event).filter(event=>event!=='chain')).toEqual(['set','stopped']);
 const notes=JSON.stringify(log.map(row=>row.note));
 expect(notes).not.toContain(endedAt);
 expect(notes).not.toContain('failed');expect(log.some(row=>row.event==='observed')).toBe(false);
});

it('lets Art watch a job of another of the member\'s conversations, and wakes it once when that job ends',async()=>{
 const f=await bodyFixture(clean);
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other work'});
 bodyFor(f,'other-job',other.conversation,'o');
 await f.send('Tell me when the other job is done.','start');
 const set=await post(f,'/api/tempo/set','watch-job',watch(f.thread.conversation,'job','job:other-job'));
 expect(set.status,await set.clone().text()).toBe(200);
 const id=(await set.json()).value.id as string,tempo=f.root.services.tempo;
 // Not yet ended: nothing.
 tempo.sources.job('other-job');tempo.triggers.tick();
 expect(wakes(f,f.thread.conversation)).toHaveLength(0);
 f.db.update(s.jobs).set({state:'done',endedAt:at(f)}).where(eq(s.jobs.id,'other-job')).run();
 // The same end told twice, as recovery after a restart tells it again, is one wake.
 tempo.sources.job('other-job');tempo.sources.job('other-job');tempo.triggers.tick();
 const woke=wakes(f,f.thread.conversation);
 expect(woke).toHaveLength(1);
 expect(woke[0].words).toContain('the job other-job you watch');
 expect(woke[0].words).toContain('ended: done');
 expect(woke[0]).toMatchObject({onWordKind:'member',onWord:'alice'});
 expect(markers(f,f.thread.id)).toMatchObject([{event:'ended',outcome:'done',session:other.conversation,trigger:id,word:'alice'}]);
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,id)).get()).toMatchObject({state:'fired',enabled:false});
});

it('still refuses a watch from a turn on no chain',async()=>{
 const f=await bodyFixture(clean);
 addPump7(f);
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other work'});
 bodyFor(f,'other-job',other.conversation,'o');
 const none=()=>expect(f.db.select().from(s.triggers).where(eq(s.triggers.conversation,f.thread.conversation)).all()).toHaveLength(0);
 // A turn on no chain: a schedule nobody in a chain asked for woke it.
 unchained(f);
 for(const [kind,watches] of [['pull-request','change-end:fictional/pump#7'],['job','job:other-job']] as const){
  const refused=await post(f,'/api/tempo/set','unchained-'+kind,watch(f.thread.conversation,kind,watches));
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain('set only on its member');
 }
 none();
});

it('refuses a watch from a chain turn once mail on an outside account\'s word is part of it',async()=>{
 const f=await bodyFixture(clean);
 addPump7(f);
 await f.send('Tell me when #7 merges.','start');
 // The turn is on alice's chain; then mail on an outside account's word is bound to the same job.
 const outside=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'trigger',sourceId:'guest',fromKind:'schedule',fromId:'a-schedule',words:'x',onWordKind:'outside',onWord:'discord:guest'});
 f.db.update(s.inbox).set({job:'job'}).where(eq(s.inbox.id,outside.id)).run();
 const refused=await post(f,'/api/tempo/set','outside',watch(f.thread.conversation,'pull-request','change-end:'+PUMP7));
 expect(refused.status).toBe(403);
 expect(await refused.text()).toContain('not working for the agent\'s owners sets and changes no schedule');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.conversation,f.thread.conversation)).all()).toHaveLength(0);
});

it('refuses a chain turn\'s watch on its own conversation\'s job, on another conversation, on an ended job, and on a job the member does not read',async()=>{
 const f=await bodyFixture(clean);
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other work'});
 bodyFor(f,'other-job',other.conversation,'o');
 // A member who does not have art, in a private conversation of art's: alice does not read its jobs.
 const bobs=f.root.services.conversations.open({agent:'art',venue:'loom',place:'fictional-bob',label:'Bob',member:'bob'});
 f.db.insert(s.jobs).values({id:'bob-job',agent:'art',box:'box',member:'bob',project:null,conversation:bobs.id,title:'Bob work',state:'running',brief:'',model:'fixture',startedByKind:'member',startedBy:'bob',
  houseRepository:'fixture',houseFile:'HOUSE.md',houseBranch:'next',queuedAt:at(f)}).run();
 await f.send('Watch something.','start');
 const own=await post(f,'/api/tempo/set','own',watch(f.thread.conversation,'job','job:job'));
 expect(own.status).toBe(400);expect(await own.text()).toContain('ends into it already');
 // Another conversation's watch is judged by the body's own reach, not the member's: refused either way.
 const elsewhere=await post(f,'/api/tempo/set','elsewhere',watch(other.conversation,'job','job:other-job'));
 // The door's own refusal, which tells nothing of the job named: not the body-of-this-conversation rule, which would.
 expect(elsewhere.status).toBe(403);expect(await elsewhere.json()).toEqual({ok:false,code:'denied',message:'Permission denied'});
 expect((await post(f,'/api/tempo/set','bob',watch(f.thread.conversation,'job','job:bob-job'))).status).toBe(403);
 f.db.update(s.jobs).set({state:'done',endedAt:at(f)}).where(eq(s.jobs.id,'other-job')).run();
 const ended=await post(f,'/api/tempo/set','ended',watch(f.thread.conversation,'job','job:other-job'));
 expect(ended.status).toBe(400);expect(await ended.text()).toContain('ended already');
 // A session this conversation handed off: its end wakes the conversation already.
 const handed=f.root.services.conversations.open({agent:'art',venue:'handoff',place:'fictional-handoff',label:'Handed',member:'alice',project:'pond'});
 bodyFor(f,'handed-job',handed.id,'h');
 setHandoffWatch(f.db,at(f),f.db.select().from(s.conversations).where(eq(s.conversations.id,f.thread.conversation)).get()!,{id:handed.id,label:'Handed'},undefined);
 const twice=await post(f,'/api/tempo/set','handed',watch(f.thread.conversation,'job','job:handed-job'));
 expect(twice.status).toBe(400);expect(await twice.text()).toContain('handed off');
 // A job that belongs to no conversation is none this thread waits on.
 f.db.insert(s.jobs).values({id:'loose-job',agent:'art',box:'box',member:'alice',project:'pond',conversation:null,title:'Loose',state:'running',brief:'',model:'fixture',startedByKind:'member',startedBy:'alice',
  houseRepository:'fixture',houseFile:'HOUSE.md',houseBranch:'next',queuedAt:at(f)}).run();
 const loose=await post(f,'/api/tempo/set','loose',watch(f.thread.conversation,'job','job:loose-job'));
 expect(loose.status,await loose.clone().text()).toBe(400);expect(await loose.text()).toContain(JSON.stringify(LOOM_WATCH_OWN_JOB_REFUSAL).slice(1,-1));
 // Nothing was set but the handoff's own watch.
 expect(f.db.select().from(s.triggers).all().map(t=>t.id)).toEqual([handoffWatchId(handed.id)]);
});

it('refuses a watch on a session this conversation handed off to a peer agent, which records no watch of its own',async()=>{
 const f=await bodyFixture(clean);
 f.db.insert(s.memberAgents).values({member:'alice',agent:'mark'}).run();
 f.db.insert(s.projectAgents).values({project:'pond',agent:'mark'}).run();
 f.db.insert(s.agentModels).values({agent:'mark',model:'fixture',position:0}).run();
 f.db.insert(s.agentRunSettings).values({agent:'mark',houseRepository:'fixture',houseFile:'Housefile',houseBranch:'next',nestedContainers:false,gpu:false}).run();
 await f.send('Have Mark look at the pump, and tell me when he is done.','start');
 const handed=await f.call('handoff',{agent:'mark',clientId:'pump',label:'Inspect pump',words:'Look at the pump.'},'handoff');
 expect(handed.status,await handed.clone().text()).toBe(200);
 const child=(await handed.json()).value.conversation as string;
 f.clock.advance(60_000);
 const job=f.db.select().from(s.jobs).where(eq(s.jobs.conversation,child)).get()!;
 f.db.update(s.jobs).set({box:'box',state:'running',heardAt:at(f)}).where(eq(s.jobs.id,job.id)).run();
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.id,handoffWatchId(child))).get()).toBeUndefined();
 const twice=await post(f,'/api/tempo/set','peer',watch(f.thread.conversation,'job','job:'+job.id));
 expect(twice.status,await twice.clone().text()).toBe(400);expect(await twice.text()).toContain('handed off');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.conversation,f.thread.conversation)).all()).toHaveLength(0);
});

it('judges a watch by its own reach when the caller is not the chained body of the conversation it names',async()=>{
 const f=await bodyFixture(clean);
 // A body of art in another of alice's conversations, on her chain there, names this conversation.
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Other work'});
 const token=bodyFor(f,'other-job',other.conversation,'o',null);
 expect((await sendIn(f,other.id,'Look around.','other-start')).status).toBe(200);
 // A job of alice's private thread, which she reads and art's body working there need not.
 const third=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Third'});
 bodyFor(f,'third-job',third.conversation,'t',null);
 const real=await post(f,'/api/tempo/set','real',watch(f.thread.conversation,'job','job:third-job'),token);
 const missing=await post(f,'/api/tempo/set','missing',watch(f.thread.conversation,'job','job:no-such-job'),token);
 // Told apart by nothing the member's reach adds: the same answer whether or not alice reads it.
 expect([real.status,missing.status],await real.clone().text()).toEqual([403,403]);
 expect(f.db.select().from(s.triggers).all()).toHaveLength(0);
});

it('lets a chain turn in the member\'s own project-less conversation file a merge card, and read it back with its answer',async()=>{
 const f=await bodyFixture(clean);
 // A household owner, as the incident's member was: only an owner answers a card.
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'alice')).run();
 addPump7(f);
 // The member's Boards: their own conversation with art, in no project, as the incident's was.
 const boards=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Boards'});
 const token=bodyFor(f,'boards-job',boards.conversation,'q',null);
 expect((await sendIn(f,boards.id,'Ask me for the merge of #7.','boards-start')).status).toBe(200);
 const target=mergeTargetFor(PUMP7,HEAD);
 const request={kind:'merge',target,what:'Merge fictional/pump#7',why:'The review loop stopped at its round limit.',ask:'Merge #7?',ifYes:'It is merged.',ifNo:'It stays open.'};
 const filed=await post(f,'/api/approvals/request','file',request,token);
 expect(filed.status,await filed.clone().text()).toBe(200);
 const id=(await filed.json()).value.id as string;
 // The card carries the change's project and the member, as a terminal's card carries its change's project.
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,id)).get()).toMatchObject({project:'pond',member:'alice',conversation:boards.conversation,state:'pending'});
 // The loop's rule is read for that change too, instead of refusing the target.
 const rule=await post(f,'/api/approvals/rule','rule',{kind:'merge',target},token);
 expect(rule.status,await rule.clone().text()).toBe(200);
 const mine=async(input:Record<string,unknown>,key:string,as=token)=>{const r=await post(f,'/api/approvals/mine',key,input,as);expect(r.status,await r.clone().text()).toBe(200);return (await r.json()).value.cards as Record<string,unknown>[];};
 expect(await mine({},'list-pending')).toMatchObject([{id,kind:'merge',target,state:'pending',answeredBy:null,answeredAt:null}]);
 // The member allows it on their page.
 const answer=await f.root.http.request('/api/approvals/answer',{method:'POST',headers:{'content-type':'application/json',cookie:'loom_ui='+bodyCredentials.memberCookie},body:JSON.stringify({id:'allow-7',input:{id,answer:'allow'}})});
 expect(answer.status,await answer.clone().text()).toBe(200);
 const [card]=await mine({id},'one');
 expect(card).toMatchObject({id,state:'allowed',answeredBy:'alice'});
 expect((card.record as {event:string}[]).map(event=>event.event)).toEqual(['request','allow']);
 expect(await mine({state:'pending'},'none-pending')).toEqual([]);
 expect(await mine({state:'allowed'},'allowed')).toMatchObject([{id,state:'allowed'}]);
 // An allowance whose time has passed is read as expired, by the state filter too, with nothing written.
 f.db.update(s.approvals).set({expiresAt:new Date(f.clock.now()-1000).toISOString()}).where(eq(s.approvals.id,id)).run();
 expect(await mine({state:'allowed'},'lapsed-allowed')).toEqual([]);
 expect(await mine({state:'expired'},'lapsed-expired')).toMatchObject([{id,state:'expired'}]);
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,id)).get()!.state).toBe('allowed');
 // A long history is read a page at a time up to the limit, across pages, newest first.
 const filedRow=f.db.select().from(s.approvals).where(eq(s.approvals.id,id)).get()!;
 for(let i=0;i<60;i++)f.db.insert(s.approvals).values({...filedRow,id:`old-${String(i).padStart(2,'0')}`,state:'pending',decidedAt:null,decidedBy:null,expiresAt:null,
  askedAt:new Date(Date.parse(filedRow.askedAt)-(i+1)*1000).toISOString()}).run();
 expect((await mine({limit:1},'newest')).map(c=>c.id)).toEqual([id]);
 const pending=await mine({state:'pending',limit:50},'pending-page');
 expect(pending).toHaveLength(50);expect(pending[0].id).toBe('old-00');
 // A later denial by another owner overrides the allowance: the card says who denied it and when, not who allowed it.
 f.db.update(s.approvals).set({expiresAt:new Date(f.clock.now()+3_600_000).toISOString()}).where(eq(s.approvals.id,id)).run();
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'bob')).run();
 f.clock.advance(60_000);
 const later=f.db.insert(s.approvals).values({...filedRow,id:'a-later',state:'pending',decidedAt:null,decidedBy:null,expiresAt:null,askedAt:at(f)}).returning().get();
 f.clock.advance(60_000);
 f.root.services.approvals.deny(later.id,'bob');
 const [overridden]=await mine({id},'overridden');
 expect(overridden).toMatchObject({id,state:'denied',overriddenBy:later.id,answeredBy:'bob',answeredAt:f.db.select().from(s.approvals).where(eq(s.approvals.id,later.id)).get()!.decidedAt});
 // Another conversation's body reads none of this conversation's cards.
 expect(await mine({},'other-body',bodyCredentials.body)).toEqual([]);
 expect((await post(f,'/api/approvals/mine','other-one',{id},bodyCredentials.body)).status).toBe(403);
});

it('files no merge card from a project-less conversation for a project the member is not in, nor from a turn on no chain',async()=>{
 const f=await bodyFixture(clean);
 // Somebody answers cards; alice stays a member who is not in every project.
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'bob')).run();
 addPump7(f,{project:'other'});
 const boards=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Boards'});
 const token=bodyFor(f,'boards-job',boards.conversation,'q',null);
 await sendIn(f,boards.id,'Ask me for the merge of #7.','boards-start');
 const request={kind:'merge',target:mergeTargetFor(PUMP7,HEAD),what:'Merge fictional/pump#7',why:'Fictional.',ask:'Merge #7?',ifYes:'It is merged.',ifNo:'It stays open.'};
 // alice is not in `other`: the chain reaches no further than she does.
 expect((await post(f,'/api/approvals/request','other-project',request,token)).status).toBe(403);
 // In `pond`, but on no chain: a schedule nobody in a chain asked for woke a second project-less conversation's job.
 f.db.update(s.changes).set({project:'pond'}).where(eq(s.changes.id,PUMP7)).run();
 const quiet=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Quiet'});
 const quietToken=bodyFor(f,'quiet-job',quiet.conversation,'u',null);
 const wake=f.root.services.conversations.send({conversation:quiet.conversation,toKind:'agent',to:'art',source:'trigger',sourceId:'nobody-asked',fromKind:'schedule',fromId:'a-schedule',words:'Look around.'});
 f.db.update(s.inbox).set({job:'quiet-job'}).where(eq(s.inbox.id,wake.id)).run();
 expect((await post(f,'/api/approvals/request','unchained',request,quietToken)).status).toBe(403);
 // Nor for a change in no project, nor one in a repository loom does not read: off the chain, no merge card at all.
 f.db.update(s.changes).set({project:null}).where(eq(s.changes.id,PUMP7)).run();
 expect((await post(f,'/api/approvals/request','unchained-no-project',request,quietToken)).status).toBe(403);
 expect((await post(f,'/api/approvals/request','unchained-untracked',{...request,target:mergeTargetFor('github:fictional/elsewhere#3',HEAD)},quietToken)).status).toBe(403);
 f.db.update(s.changes).set({project:'pond'}).where(eq(s.changes.id,PUMP7)).run();
 expect(f.db.select().from(s.approvals).all()).toHaveLength(0);
 // A card in that conversation labelled with the change's project (as a chain turn, or the loop, files one) is not this
 // chain-less turn's to read, withdraw or spend.
 const card=f.root.services.approvals.request({...request,agent:'art',askedFrom:quiet.conversation,actingFor:'art',member:'alice',project:'pond',conversation:quiet.conversation});
 const listed=await post(f,'/api/approvals/mine','unchained-mine',{},quietToken);
 expect(listed.status).toBe(200);expect((await listed.json()).value.cards).toEqual([]);
 expect((await post(f,'/api/approvals/withdraw','unchained-withdraw',{id:card.id},quietToken)).status).toBe(403);
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,card.id)).get()?.state).toBe('pending');
 // Nor a merge card with no project (an earlier chain turn's, filed before t-2466 held them to a project): off the
 // chain this turn withdraws none of them either.
 const loose=f.root.services.approvals.request({...request,agent:'art',askedFrom:quiet.conversation,actingFor:'art',member:'alice',project:null,conversation:quiet.conversation});
 expect((await post(f,'/api/approvals/withdraw','unchained-withdraw-loose',{id:loose.id},quietToken)).status).toBe(403);
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,loose.id)).get()?.state).toBe('pending');
});

it('files no merge card on the chain from a project-less conversation for a change in no project, or a repository loom does not read',async()=>{
 const f=await bodyFixture(clean);
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'bob')).run();
 addPump7(f,{project:null});
 const boards=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Boards'});
 const token=bodyFor(f,'boards-job',boards.conversation,'q',null);
 expect((await sendIn(f,boards.id,'Ask me for the merge of #7.','boards-start')).status).toBe(200);
 const request={kind:'merge',target:mergeTargetFor(PUMP7,HEAD),what:'Merge fictional/pump#7',why:'Fictional.',ask:'Merge #7?',ifYes:'It is merged.',ifNo:'It stays open.'};
 // On alice's chain, but the change is in no project: nothing shows it is one she reaches.
 const none=await post(f,'/api/approvals/request','no-project',request,token);
 expect(none.status,await none.clone().text()).toBe(403);
 // A repository loom does not read has no project to hold it to at all.
 const untracked=await post(f,'/api/approvals/request','untracked',{...request,target:mergeTargetFor('github:fictional/elsewhere#3',HEAD)},token);
 expect(untracked.status,await untracked.clone().text()).toBe(403);
 expect((await post(f,'/api/approvals/rule','untracked-rule',{kind:'merge',target:mergeTargetFor('github:fictional/elsewhere#3',HEAD)},token)).status).toBe(409);
 expect(f.db.select().from(s.approvals).all()).toHaveLength(0);
 // A chain turn's card with no project, from before, is not this conversation's to act on either.
 const loose=f.root.services.approvals.request({...request,agent:'art',askedFrom:boards.conversation,actingFor:'art',member:'alice',project:null,conversation:boards.conversation});
 expect((await post(f,'/api/approvals/withdraw','loose-withdraw',{id:loose.id},token)).status).toBe(403);
});

it('refuses a chain turn\'s watch on a pull request the member does not read or one already ended, and an outside word\'s job watch',async()=>{
 const f=await bodyFixture(clean);
 // alice is in pond, not in `other`, and the change is no agent's of hers: nothing lets her read it.
 addPump7(f,{project:'other',agent:null});
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other work'});
 bodyFor(f,'other-job',other.conversation,'o');
 await f.send('Tell me when #7 merges.','start');
 // Set-time: a pull request alice does not read is refused by the door, as a missing one is, telling nothing of it.
 const hidden=await post(f,'/api/tempo/set','hidden-pr',watch(f.thread.conversation,'pull-request','change-end:'+PUMP7));
 expect(hidden.status).toBe(403);expect(await hidden.json()).toEqual({ok:false,code:'denied',message:'Permission denied'});
 const missing=await post(f,'/api/tempo/set','missing-pr',watch(f.thread.conversation,'pull-request','change-end:github:fictional/pump#8'));
 expect(missing.status).toBe(403);expect(await missing.json()).toEqual({ok:false,code:'denied',message:'Permission denied'});
 // One she reads that has merged already has no end left to wake on.
 f.db.update(s.changes).set({project:'pond',agent:'art',state:'merged'}).where(eq(s.changes.id,PUMP7)).run();
 const ended=await post(f,'/api/tempo/set','ended-pr',watch(f.thread.conversation,'pull-request','change-end:'+PUMP7));
 expect(ended.status).toBe(400);expect(await ended.text()).toContain(JSON.stringify(LOOM_WATCH_ENDED_REFUSAL).slice(1,-1));
 // Mail on an outside account's word bound to the turn: a job watch is refused as a pull-request watch is.
 const outside=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',source:'trigger',sourceId:'guest',fromKind:'schedule',fromId:'a-schedule',words:'x',onWordKind:'outside',onWord:'discord:guest'});
 f.db.update(s.inbox).set({job:'job'}).where(eq(s.inbox.id,outside.id)).run();
 const job=await post(f,'/api/tempo/set','outside-job',watch(f.thread.conversation,'job','job:other-job'));
 expect(job.status).toBe(403);expect(await job.text()).toContain('not working for the agent\'s owners sets and changes no schedule');
 expect(f.db.select().from(s.triggers).where(eq(s.triggers.conversation,f.thread.conversation)).all()).toHaveLength(0);
});

it('keeps a bridge direct message\'s merge cards to the rule it had: a change in no project, on the member\'s word',async()=>{
 const f=await bodyFixture(clean);
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'bob')).run();
 addPump7(f,{project:null});
 // alice's Discord direct message with art: a member's conversation in no project, but never on a loom chain.
 const dm=f.root.services.conversations.open({agent:'art',venue:'discord',place:'fictional-dm',label:'alice DM',member:'alice'});
 const token=bodyFor(f,'dm-job',dm.id,'d',null);
 const said=f.root.services.conversations.send({conversation:dm.id,toKind:'agent',to:'art',source:'thread',fromKind:'person',fromId:'alice',words:'Ask me for the merge of #7.',onWordKind:'member',onWord:'alice'});
 f.db.update(s.inbox).set({job:'dm-job'}).where(eq(s.inbox.id,said.id)).run();
 const request={kind:'merge',target:mergeTargetFor(PUMP7,HEAD),what:'Merge fictional/pump#7',why:'Fictional.',ask:'Merge #7?',ifYes:'It is merged.',ifNo:'It stays open.'};
 const filed=await post(f,'/api/approvals/request','dm-file',request,token);
 expect(filed.status,await filed.clone().text()).toBe(200);
 const id=(await filed.json()).value.id as string;
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,id)).get()).toMatchObject({project:null,conversation:dm.id,member:'alice'});
 const listed=await post(f,'/api/approvals/mine','dm-mine',{},token);
 expect((await listed.json()).value.cards.map((c:{id:string})=>c.id)).toEqual([id]);
});

it('reads one page of a project-less conversation\'s cards off the chain, however many merge cards it holds',async()=>{
 const f=await bodyFixture(clean);
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'bob')).run();
 addPump7(f);
 const quiet=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Quiet'});
 const token=bodyFor(f,'quiet-job',quiet.conversation,'u',null);
 const wake=f.root.services.conversations.send({conversation:quiet.conversation,toKind:'agent',to:'art',source:'trigger',sourceId:'nobody-asked',fromKind:'schedule',fromId:'a-schedule',words:'Look around.'});
 f.db.update(s.inbox).set({job:'quiet-job'}).where(eq(s.inbox.id,wake.id)).run();
 const request={kind:'merge',target:mergeTargetFor(PUMP7,HEAD),what:'Merge fictional/pump#7',why:'Fictional.',ask:'Merge #7?',ifYes:'It is merged.',ifNo:'It stays open.'};
 // Its one card a chain-less turn reads (no merge card, no project), older than 500 merge cards it acts on none of.
 const first=f.root.services.approvals.request({...request,kind:'command',target:'npm test',agent:'art',askedFrom:quiet.conversation,actingFor:'art',member:'alice',project:null,conversation:quiet.conversation});
 const row=f.db.select().from(s.approvals).where(eq(s.approvals.id,first.id)).get()!;
 const read=async(key:string)=>{
  // The pages of approvals read: each a statement over the approvals table with a limit.
  const prepared=vi.spyOn(f.db.$client,'prepare');
  const listed=await post(f,'/api/approvals/mine',key,{},token);
  const reads=prepared.mock.calls.filter(([sql])=>/from "approvals"/.test(String(sql))&&/ limit /.test(String(sql))).length;prepared.mockRestore();
  expect(listed.status,await listed.clone().text()).toBe(200);
  expect((await listed.json()).value.cards.map((c:{id:string})=>c.id)).toEqual([first.id]);
  return reads;
 };
 const alone=await read('quiet-mine-alone');
 for(let i=0;i<500;i++)f.db.insert(s.approvals).values({...row,id:`merge-${i}`,kind:'merge',target:request.target,project:'pond',askedAt:new Date(Date.parse(row.askedAt)+(i+1)*1000).toISOString()}).run();
 // Ten more pages of 50 would be read, and dropped, if the database were not asked to leave the merge cards out.
 expect(await read('quiet-mine-many')).toBe(alone);
});
