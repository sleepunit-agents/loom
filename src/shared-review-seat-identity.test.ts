import { createHash } from 'node:crypto';
import {heldFindings,ORDINARY_ROUNDS_MAX} from './core/conversations/review-loop.js';
import {fileLoopApproval} from './core/conversations/review-result.js';
/** The review loop (core/conversations/review-loop.ts) through the real Root, dispatcher, worker door and body program: a
 * build session asks frozen reviews of its own pull request, gets each verdict back as mail, and loom calls a referee in
 * another model family when the rounds stop converging. Every repository, commit, person and word here is fictional. */
import {afterEach,expect,it,vi} from 'vitest';
import {and,eq} from 'drizzle-orm';
import {bodyFixture,bodyCredentials,credentialHash} from '../test/fixtures/conversation-body.js';
import * as s from './core/data/schema.js';
import {bodyProgram} from './runtime/body-program.js';
import type {HarnessRun} from './runtime/body-harness.js';
import {reviewPlace,reviewRequest} from './core/conversations/review-place.js';
import {handoffEnvelope} from './core/conversations/handoff-words.js';
import {change as fixtureChange} from './pieces/changes/change.fixture.js';

const clean:(()=>void|Promise<void>)[]=[];
afterEach(async()=>{for(const close of clean.splice(0).reverse())await close();});
const base='b'.repeat(40),change='github:acme/app#3',ticket='t-1781';
const heads=['a','c','d','e','f','9','8','7','6','5','4','3'].map(c=>c.repeat(40));
const CONTRACT='CONTRACT: ticket t-1781 says the pump rate doubles and nothing else changes.';
const role={agent:'art',id:'review',description:'Review the supplied change for correctness and repository standards.',models:['rev-claude','rev-codex','rev-gemini']};
const buildToken='body_'+'b'.repeat(64);
const files=[{path:'src/pump.ts',additions:2,deletions:1},{path:'src/valve.ts',additions:1,deletions:0}];

/** A household whose agent has three model families, a pull request of its own for ticket t-1781, and a build session for
 * that ticket, running, that drives the pull request's loop. `families` names the harnesses signed in on the worker. */
async function fixture(families:readonly ('claude'|'codex'|'agy')[]=['claude','codex','agy']){
 // What loom's poll of GitHub reads: the pull request as the test last set it, so a poll never moves it back.
 const pulls=new Map<string,ReturnType<typeof fixtureChange>>([[change,fixtureChange({files})]]);
 const f=await bodyFixture(clean,{workRoles:[role],modelRoles:()=>[{model:'author',provider:'openai',harness:'claude',series:'author'},
  {model:'rev-claude',provider:'openai',harness:'claude',series:'rev'},{model:'rev-codex',provider:'openai',harness:'codex',series:'rev'},{model:'rev-gemini',provider:'openai',harness:'agy',series:'rev'}],
  changes:{read:async()=>[...pulls.values()],reviewBindings:{acme:'github-acme'},reviewBase:async()=>base}});
 const {db,root}=f,now=()=>new Date(f.clock.now()).toISOString();
 // Alice owns the household: an approval the loop files is hers to answer.
 db.update(s.members).set({role:'owner',fullOwner:true}).where(eq(s.members.id,'alice')).run();
 db.insert(s.agentModels).values(['author','rev-claude','rev-codex','rev-gemini'].map((model,position)=>({agent:'art',model,position}))).run();
 db.insert(s.agentRunSettings).values({agent:'art',houseRepository:'repo',houseFile:'Housefile',houseBranch:'next',nestedContainers:false,gpu:false}).run();
 db.insert(s.agentBoxes).values({agent:'art',box:'box',position:0}).run();
 db.update(s.boxes).set({hostsAny:true,lastSeenAt:now()}).run();
 db.insert(s.modelAccounts).values({id:'paid',owner:'alice',provider:'openai',label:'Subscription',hasRoom:true}).run();
 db.insert(s.modelAccountWindows).values({account:'paid',window:'week',usage:0.1,usageReadAt:now(),resetsAt:new Date(f.clock.now()+86400000).toISOString(),durationMs:604800000}).run();
 db.insert(s.modelAccountBoxes).values({account:'paid',box:'box'}).run();
 // A harness not signed in is reported signed out: a machine that never reported one is not known to lack it.
 for(const one of ['claude','codex','agy'] as const)db.insert(s.modelAccountLogins).values({account:'paid',box:'box',harness:one,place:'containers',state:families.includes(one)?'signed-in':'signed-out',checkedAt:now(),since:now(),learnedFrom:'check'}).run();
 db.insert(s.projectRepositories).values({project:'pond',repository:'acme/app'}).run();
 // The pull request is the agent's (its GitHub login) and cites the ticket by its branch (art/t1781-fix).
 db.insert(s.agentAccounts).values({agent:'art',service:'github',login:'art-bot'}).run();
 db.insert(s.tasks).values({id:ticket,title:'Double the fictional pump rate',project:'pond',ownerKind:'household',createdByKind:'member',createdBy:'alice',createdAt:now(),changedAt:now()}).run();
 const put=(pull:ReturnType<typeof fixtureChange>)=>{pulls.set(pull.id,pull);return root.services.changes.put(pull);};
 put(fixtureChange({files}));
 db.insert(s.secrets).values({name:'github-acme',description:'Fictional forge credential',changedAt:now(),changedBy:'alice'}).run();
 db.insert(s.secretChanges).values({id:'github-acme-added',secret:'github-acme',action:'add',by:'alice',at:now()}).run();
 root.writes.run(()=>root.services.secrets.requests.setRule({secret:'github-acme',answer:'auto',minutes:5,agents:[{agent:'art',when:'at_start'}]}));
 const next=async(id:string)=>(await (await root.http.request('/api/runtime/next',{method:'POST',headers:{authorization:'Bearer '+bodyCredentials.runner,'content-type':'application/json'},
  body:JSON.stringify({id,input:{execution:'container',reviewResults:true,frozenReviews:true,slots:3}})})).json()).value;
 const runtime=(name:string,input:unknown,id:string)=>root.http.request('/api/runtime/'+name,{method:'POST',headers:{authorization:'Bearer '+bodyCredentials.runner,'content-type':'application/json'},body:JSON.stringify({id,input})});
 await f.send('Build t-1781.','start-build');
 // The worker says it gives frozen reviews their copy.
 await next('advertise');
 // The owner's thread handed the work to a build session, which is running and opened the pull request.
 f.db.update(s.inbox).set({state:'done',job:'job'}).where(eq(s.inbox.conversation,f.thread.conversation)).run();
 const build=root.writes.run(()=>{
  const cv=root.services.conversations.open({agent:'art',member:'alice',project:'pond',venue:'handoff',place:reviewPlace('job','build-t1781',{id:'build',revision:'r1'}),label:'Build t-1781',direct:false});
  const parent=db.select().from(s.jobs).where(eq(s.jobs.id,'job')).get()!;
  db.insert(s.jobs).values({...parent,id:'build-job',conversation:cv.id,title:'Build',state:'running',harness:'claude',model:'author'}).run();
  db.insert(s.conversationTasks).values({conversation:cv.id,task:ticket}).run();
  db.insert(s.tokens).values({fingerprint:credentialHash(buildToken),label:'Build body',kind:'agent',agent:'art',job:'build-job',createdAt:now()}).run();
  return cv.id;
 }).value;
 db.update(s.jobs).set({state:'done',endedAt:now()}).where(eq(s.jobs.id,'job')).run();
 f.clock.advance(60_000);
 let pushed=0;
 /** The session pushes a fix: loom reads the pull request's new head. */
 const push=(extra:Partial<Parameters<typeof fixtureChange>[0]>={})=>{const head=heads[++pushed];put(fixtureChange({head:{id:head,ref:'art/t1781-fix'},files,...extra}));return head;};
 const head=()=>heads[pushed];
 // The build session is alive: its worker keeps hearing from it while the test's clock moves on.
 const alive=()=>db.update(s.jobs).set({heardAt:now()}).where(eq(s.jobs.state,'running')).run();
 const ask=(input:Record<string,unknown>,id:string,token=buildToken)=>(alive(),f.call('review',{clientId:id,label:'Review my pull request',target:{change:'acme/app#3',head:head()},contract:CONTRACT,...input},id,token));
 /** The owner's own thread asks the review: a high tier (two seats) is an owner's choice, never a build session's (t-2483).
  * Its job runs again in the author's family for the ask, then ends, so the seats are placed as the build session's were. */
 const ownerAsk=async(input:Record<string,unknown>,id:string)=>{db.update(s.jobs).set({state:'running',endedAt:null,harness:'claude',model:'author'}).where(eq(s.jobs.id,'job')).run();const asked=await ask(input,id,bodyCredentials.body);db.update(s.jobs).set({state:'done',endedAt:now()}).where(eq(s.jobs.id,'job')).run();return asked;};
 const op=async(name:string,input:unknown,id:string,token=buildToken)=>{alive();const r=await root.http.request('/api/'+name.replace('.','/'),{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({input,id})});return {status:r.status,body:await r.json() as {value?:Record<string,unknown>;message?:string}};};
 return {...f,now,next,runtime,build,push,put,head,ask,ownerAsk,op,alive};
}
type F=Awaited<ReturnType<typeof fixture>>;

let tokens=0;
/** Run the worker's offer through loom's own body program, with the harness's reply. What the harness was told is returned. */
async function runBody(f:F,assignment:{id:string;conversation:string},reply:string){
 const token='body_'+String(++tokens).padStart(64,'0');
 f.db.update(s.jobs).set({state:'running'}).where(eq(s.jobs.id,assignment.id)).run();
 f.db.insert(s.tokens).values({fingerprint:credentialHash(token),label:'Fictional reviewer '+tokens,kind:'agent',agent:'art',job:assignment.id,createdAt:f.now()}).run();
 let told='';
 const native:HarnessRun=async(_job,context)=>{told=context;return {text:reply,model:'reviewer',actions:[]};};
 const bytes=Buffer.from(JSON.stringify({job:assignment,build:'fixture',bootstrap:{origin:'https://loom.invalid',job:assignment.id,token}}));
 const errors:string[]=[];
 const code=await bodyProgram({args:['fixture'],read:async()=>JSON.stringify({command:'/fictional/harness',cwd:'/fictional',reach:'all'}),stdin:async()=>bytes,env:{},signal:new AbortController().signal,clock:f.clock,
  fetch:async(url,init)=>f.root.http.request(new Request(url,init)),schedule:{every:()=>()=>{}},startup:async()=>{},loadMemory:async()=>'',native,error:message=>errors.push(message)});
 expect(code,errors.join(' ')).toBe(0);
 return told;
}
/** What the build session was sent of a review's end: mail in its own conversation, sealed like a brief. */
const mailed=(f:F,child:string)=>f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,f.build),eq(s.inbox.sourceId,'review:'+child))).all();
const opened=async(f:F,child:string)=>{const rows=mailed(f,child);expect(rows).toHaveLength(1);return f.key.open(Buffer.from(handoffEnvelope(rows[0].words)!.cipher,'base64'));};
/** One round: the build session asks, a worker takes it, the reviewer answers, the job ends, the session is mailed. */
async function round(f:F,input:Record<string,unknown>,reply:string,id:string){
 const asked=await f.ask(input,id);
 expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const receipt=(await asked.json()).value as {conversation:string;kind:string;step:number;second?:{conversation:string}};
 // Loom's clock moves on, and the review's mail becomes its job (as after the owner's request in the frozen review suite).
 f.alive();f.clock.advance(60_000);f.alive();
 const assignment=await f.next('poll-'+id);
 expect(assignment?.conversation).toBe(receipt.conversation);
 const told=await runBody(f,assignment,reply);
 const tree={head:f.head(),before:'d'.repeat(64),after:'d'.repeat(64)};
 expect((await f.runtime('finish',{job:assignment.id,exitCode:0,logTail:'',exitBy:'body',reviewTree:tree},'finish-'+id)).status).toBe(200);
 await vi.waitFor(()=>expect(mailed(f,receipt.conversation)).toHaveLength(1));
 return {receipt,assignment:assignment as {id:string;harness:string;conversation:string},told,words:await opened(f,receipt.conversation)};
}
const blocking=(majors:number,critical=0,tag='')=>[...Array.from({length:critical},(_,i)=>`- CRITICAL src/pump.ts:${i+1} the pump stalls${tag}.`),...Array.from({length:majors},(_,i)=>`- MAJOR src/pump.ts:${i+10} the rate is wrong${tag}.`),'VERDICT: BLOCKING'].join('\n');
it('keeps a caller id ending in #2 separate from a later high-tier second seat',async()=>{
 const f=await fixture();
 const old=await round(f,{},blocking(2),'collision#2');
 const prior=f.db.select().from(s.inbox).where(eq(s.inbox.conversation,old.receipt.conversation)).all();
 expect(prior).toHaveLength(1);
 expect(prior[0].reviewContract).toBeTruthy();expect(prior[0].reviewRequestHash).toBeTruthy();
 const oldPlace=f.root.services.conversations.conversation(old.receipt.conversation).place;
 f.push();
 const contract='A distinct contract for the new high-tier review.';
 const asked=await f.ownerAsk({tier:'high',contract},'collision');
 expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const receipt=(await asked.json()).value as {conversation:string;item:string;second:{conversation:string;item:string}};
 expect(receipt.second.conversation).not.toBe(old.receipt.conversation);
 expect(receipt.second.item).not.toBe(prior[0].id);
 expect(f.db.select().from(s.inbox).where(eq(s.inbox.conversation,old.receipt.conversation)).all()).toEqual(prior);
 expect(f.root.services.conversations.conversation(old.receipt.conversation).place).toBe(oldPlace);
 const second=f.db.select().from(s.inbox).where(eq(s.inbox.id,receipt.second.item)).get()!;
 expect(second.conversation).toBe(receipt.second.conversation);
 expect(JSON.parse(second.sourceId!)).toEqual(['job','collision',2]);
 const words=await f.key.open(Buffer.from(handoffEnvelope(second.words)!.cipher,'base64'));
 expect(words).toContain(contract);expect(words).not.toContain(CONTRACT);
 const retry=await f.ownerAsk({clientId:'collision',tier:'high',contract},'collision-retry');
 expect(retry.status).toBe(200);expect((await retry.json()).value).toEqual(receipt);
 // Both seats reach the worker with their own brief, including dispatcher receipt lookup.
 f.clock.advance(60_000);f.alive();
 const one=await f.next('collision-first');expect(one.conversation).toBe(receipt.conversation);
 expect(await runBody(f,one,'VERDICT: CLEAR')).toContain(contract);
 const two=await f.next('collision-second');expect(two.conversation).toBe(receipt.second.conversation);
 expect(await runBody(f,two,'VERDICT: CLEAR')).toContain(contract);
});

it('refuses a second-seat receipt pointing to a different request without changing it',async()=>{
 const f=await fixture();
 const old=await round(f,{},blocking(2),'unrelated');
 f.push();
 const asked=await f.ownerAsk({tier:'high'},'paired');expect(asked.status).toBe(200);
 const receipt=(await asked.json()).value as {second:{item:string}};
 f.db.update(s.inbox).set({conversation:old.receipt.conversation,seq:999}).where(eq(s.inbox.id,receipt.second.item)).run();
 const before=f.db.select().from(s.inbox).all();
 const retry=await f.ownerAsk({clientId:'paired',tier:'high'},'paired-retry');expect(retry.status).toBe(409);
 expect(f.db.select().from(s.inbox).all()).toEqual(before);
});

it('refuses an occupied second-seat source before reusing another conversation\'s inbox item',async()=>{
 const f=await fixture();
 const old=await round(f,{},blocking(2),'occupied');
 f.push();
 const item=f.db.select().from(s.inbox).where(eq(s.inbox.conversation,old.receipt.conversation)).get()!;
 f.db.update(s.inbox).set({sourceId:JSON.stringify(['job','new-request',2])}).where(eq(s.inbox.id,item.id)).run();
 const before=f.db.select().from(s.inbox).all(),conversations=f.db.select().from(s.conversations).all();
 const asked=await f.ownerAsk({tier:'high'},'new-request');expect(asked.status).toBe(409);
 expect(f.db.select().from(s.inbox).all()).toEqual(before);
 expect(f.db.select().from(s.conversations).all()).toEqual(conversations);
});

const mergeRequest=(target:string)=>({kind:'merge',target,what:'Merge the pump fix',why:'Reviewed pump change',ask:'Merge the pump fix?',ifYes:'Merge this head',ifNo:'Leave it open'});
async function mergeStillAsks(f:F,key:string){
 f.root.writes.run(()=>f.root.services.approvalRules.set({kind:'merge',scope:'*',tier:'do'},'alice'));
 const target=`${change}@${f.head()}`;
 expect(f.root.services.approvalRules.resolve({kind:'merge',target,project:'pond',actingFor:'alice'})).toMatchObject({tier:'do'});
 expect((await f.op('approvals.rule',{kind:'merge',target},key+'-rule')).body.value).toMatchObject({tier:'ask'});
 const requested=await f.op('approvals.request',mergeRequest(target),key+'-request');
 expect(requested.status,JSON.stringify(requested.body)).toBe(200);expect(requested.body.value?.state).toBe('pending');
}
async function oversizedReferee(f:F){
 const reply=Array.from({length:12},(_,i)=>`- MAJOR src/pump.ts:${i+1} wrong output ${'details '.repeat(50)}`).join('\n')+'\nVERDICT: BLOCKING';
 await round(f,{},reply,'large-first');
 // The second round's findings are all in another file: the rounds churn, so a referee is due (t-2483).
 f.push();await round(f,{},reply.replaceAll('src/pump.ts','src/valve.ts'),'large-second');
 const notes=Array.from({length:12},(_,i)=>({finding:i+1,note:'A counterargument. '.repeat(40)}));
 // The two answers and notes alone exceed the bound, even before loom adds numbering and quoting.
 expect(reply.length*2+notes.reduce((sum,n)=>sum+n.note.length,0)).toBeGreaterThan(16000);
 return {notes};
}
it('files an owner approval for an oversized real referee payload and keeps both merge doors gated across pushes',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const before={conversations:f.db.select().from(s.conversations).all(),jobs:f.db.select().from(s.jobs).all()};
 const asked=await f.ask(input,'oversized-referee');expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const answer=(await asked.json()).value;
 expect(answer).toMatchObject({kind:'approval',commit:f.head()});expect(answer.reason).toMatch(/^Review loop stopped: /);
 expect(answer.conversation).toBeUndefined();
 expect(f.db.select().from(s.approvals).all()).toMatchObject([{id:answer.approval,state:'pending',target:`${change}@${f.head()}`,conversation:f.build}]);
 expect(f.db.select().from(s.conversations).all()).toEqual(before.conversations);
 expect(f.db.select().from(s.jobs).all()).toEqual(before.jobs);
 expect((await f.ask(input,'oversized-again')).status).toBe(409);
 await mergeStillAsks(f,'oversized');
 f.push();
 expect(f.root.services.approvals.get(answer.approval).state).toBe('withdrawn');
 expect(f.root.services.approvals.record(answer.approval).at(-1)?.note).toBe('#3 moved on. Nothing for you here.');
 const checked=await round(f,{},'- MAJOR pump output is still wrong.\nVERDICT: BLOCKING','oversized-after-push');
 expect(checked.receipt).toMatchObject({kind:'review',commit:f.head()});
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([
  expect.objectContaining({target:`${change}@${f.head()}`,why:expect.stringContaining('replacement head')})]);
 expect((await f.ask({},'another-cycle')).status).toBe(409);
 await mergeStillAsks(f,'oversized-new-head');
});
it('releases a manually withdrawn referee stop on the first new head read, even if the original head returns',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const {approval}=(await (await f.ask(input,'oversized-stop')).json()).value;
 f.root.writes.run(()=>f.root.services.approvals.withdraw(approval,'art'));
 expect((await f.ask({},'after-manual-withdrawal')).status).toBe(409);
 const original=f.head();
 const beforePush=await heldFindings(f.db,f.key,change,f.now());
 expect(beforePush.findings.map(row=>row.step)).toEqual([...Array(12).fill(1),...Array(12).fill(2)]);
 f.push();
 expect(await heldFindings(f.db,f.key,change,f.now())).toEqual(beforePush);
 const moved=f.root.services.approvals.record(approval);
 expect(moved.filter(row=>row.event==='withdraw').map(row=>row.note)).toEqual(['','#3 moved on. Nothing for you here.']);
 f.put(fixtureChange({head:{id:f.head(),ref:'art/t1781-fix'},files}));
 f.put(fixtureChange({head:{id:original,ref:'art/t1781-fix'},files}));
 expect((await (await f.ask({target:{change:'acme/app#3',head:original}},'review-after-rollback')).json()).value)
  .toMatchObject({kind:'review',commit:original});
 expect(f.root.services.approvals.record(approval)).toEqual(moved);
});
it('answers an exact retry of an oversized referee request with its original approval receipt (t-2450 item 4)',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const asked=await f.ask(input,'oversized-original');expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const answer=(await asked.json()).value;
 expect(answer).toMatchObject({kind:'approval',commit:f.head()});
 const before={approvals:f.db.select().from(s.approvals).all(),conversations:f.db.select().from(s.conversations).all(),jobs:f.db.select().from(s.jobs).all()};
 // Rotation changes the keyed digest but must not change a request's identity.
 vi.spyOn(f.root.services.comms!.key,'hash').mockReturnValue('rotated-key-digest');
 // The same request, under another call id: the same receipt, and nothing more filed or started.
 const retry=await f.ask({...input,clientId:'oversized-original'},'oversized-original-retry');
 expect(retry.status,JSON.stringify(await retry.clone().json())).toBe(200);
 expect((await retry.json()).value).toEqual(answer);
 expect(f.db.select().from(s.approvals).all()).toEqual(before.approvals);
 expect(f.db.select().from(s.conversations).all()).toEqual(before.conversations);
 expect(f.db.select().from(s.jobs).all()).toEqual(before.jobs);
 // The same id with other inputs, or another id, is a new request, which the stopped loop refuses.
 expect((await f.ask({...input,clientId:'oversized-original',notes:input.notes.slice(1)},'oversized-original-changed')).status).toBe(409);
 expect((await f.ask(input,'oversized-other')).status).toBe(409);
 // Still the original receipt once an owner has answered the card (a denial refuses any new request).
 f.root.writes.run(()=>f.root.services.approvals.deny(String(answer.approval),'alice'));
 const answered=await f.ask({...input,clientId:'oversized-original'},'oversized-original-answered');
 expect(answered.status).toBe(200);expect((await answered.json()).value).toEqual(answer);
 expect((await f.ask(input,'oversized-after-denial')).status).toBe(403);
});
it('retains each escalation retry key when two prepared requests deduplicate onto one card',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const asked=await f.ask(input,'dedup-original');expect(asked.status).toBe(200);
 const answer=(await asked.json()).value;
 const card=f.db.select().from(s.approvals).where(eq(s.approvals.id,answer.approval)).get()!;
 const key=card.details.match(/Loom request [a-f0-9]+\./)![0];
 // The other prepared request wins the write first. The second one must attach its key to that same card.
 f.db.update(s.approvals).set({details:card.details.replace(key,'Loom request other.')}).where(eq(s.approvals.id,card.id)).run();
 const cv=f.root.services.conversations.conversation(f.build);
 const loop={kind:'referee' as const,step:3,seat:1 as const,author:{family:'claude',model:'author'},families:['codex'],sibling:null};
 const merged=f.root.writes.run(()=>fileLoopApproval(f.root.services.comms!,cv,cv,loop,{change,head:f.head(),why:card.why,details:'Oversized',receiptKey:key})).value;
 expect(merged.id).toBe(card.id);expect(merged.details).toContain('Loom request other.');expect(merged.details).toContain(key);
 const retry=await f.ask({...input,clientId:'dedup-original'},'dedup-retry');
 expect(retry.status).toBe(200);expect((await retry.json()).value).toEqual(answer);
 expect(f.db.select().from(s.approvals).all()).toHaveLength(1);
 const other=f.root.services.conversations.conversation(f.thread.conversation);
 const separate=f.root.writes.run(()=>fileLoopApproval(f.root.services.comms!,other,other,loop,{change,head:f.head(),why:card.why,details:'Oversized',receiptKey:'Loom request other-conversation.'})).value;
 expect(separate.id).not.toBe(card.id);expect(separate.conversation).toBe(other.id);
});
it('keeps both normal high-tier review receipts across key rotation',async()=>{
 const f=await fixture();
 const asked=await f.ownerAsk({tier:'high'},'rotation-original');expect(asked.status).toBe(200);
 const receipt=(await asked.json()).value;expect(receipt.second).toBeDefined();
 vi.spyOn(f.root.services.comms!.key,'hash').mockReturnValue('rotated-key-digest');
 const retry=await f.ownerAsk({tier:'high',clientId:'rotation-original'},'rotation-retry');
 expect(retry.status).toBe(200);expect((await retry.json()).value).toEqual(receipt);
 expect((await f.ownerAsk({tier:'high',clientId:'rotation-original',contract:'Different'},'rotation-changed')).status).toBe(409);
});
it('gives each of two oversized requests prepared together the one stop card as its receipt, retries included (F1)',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 // Both are prepared before either writes: the first files the stop card, which stops the loop for the second's write.
 const [one,two]=await Promise.all([f.ask(input,'together-one'),f.ask(input,'together-two')]);
 expect(one.status,JSON.stringify(await one.clone().json())).toBe(200);
 expect(two.status,JSON.stringify(await two.clone().json())).toBe(200);
 const first=(await one.json()).value,second=(await two.json()).value;
 expect(second).toEqual(first);expect(first).toMatchObject({kind:'approval',commit:f.head()});
 const cards=f.db.select().from(s.approvals).all();
 expect(cards).toHaveLength(1);expect(cards[0].details.match(/Loom request [a-f0-9]+\./g)).toHaveLength(2);
 for(const id of ['together-one','together-two']){
  const retry=await f.ask({...input,clientId:id},id+'-retry');
  expect(retry.status,JSON.stringify(await retry.clone().json())).toBe(200);expect((await retry.json()).value).toEqual(first);
 }
});
it('answers an exact retry of a request filed before the upgrade, both seats, from its household-keyed digest (F2, F10)',async()=>{
 const f=await fixture();
 const asked=await f.ownerAsk({tier:'high'},'legacy-original');expect(asked.status).toBe(200);
 const receipt=(await asked.json()).value;expect(receipt.second).toBeDefined();
 // A loom before schema 60 stored the household-keyed digest of the request. Stand one in for the key and capture
 // the text it is asked to digest.
 const seen:string[]=[];
 vi.spyOn(f.root.services.comms!.key,'hash').mockImplementation(text=>{seen.push(text);return 'keyed:'+text;});
 const items=[receipt.item,receipt.second.item];
 const original=f.db.select().from(s.inbox).where(eq(s.inbox.id,items[0])).get()!.reviewRequestHash;
 for(const item of items)f.db.update(s.inbox).set({reviewRequestHash:'unrelated'}).where(eq(s.inbox.id,item)).run();
 expect((await f.ownerAsk({tier:'high',clientId:'legacy-original'},'legacy-capture')).status).toBe(409);
 // The request's own text, as the receipt check digests it (not the operation's call-id digest).
 const text=seen.find(one=>one.startsWith('{"clientId":"legacy-original"'))!;expect(text).toBeDefined();
 const digest=(parent:string)=>createHash('sha256').update(JSON.stringify(['loom-review-request-v2',parent,JSON.parse(text)])).digest('hex');
 expect(original).toBe(digest('job'));
 f.db.update(s.inbox).set({reviewRequestHash:digest('another-job')}).where(eq(s.inbox.id,items[0])).run();
 expect((await f.ownerAsk({tier:'high',clientId:'legacy-original'},'foreign-digest')).status).toBe(409);
 const unscoped=createHash('sha256').update('loom-review-request-v1\0'+text).digest('hex');
 for(const item of items)f.db.update(s.inbox).set({reviewRequestHash:unscoped}).where(eq(s.inbox.id,item)).run();
 expect((await f.ownerAsk({tier:'high',clientId:'legacy-original'},'unscoped-retry')).status).toBe(200);
 for(const item of items)f.db.update(s.inbox).set({reviewRequestHash:'keyed:'+text}).where(eq(s.inbox.id,item)).run();
 const retry=await f.ownerAsk({tier:'high',clientId:'legacy-original'},'legacy-retry');
 expect(retry.status,JSON.stringify(await retry.clone().json())).toBe(200);expect((await retry.json()).value).toEqual(receipt);
 // Under the same key, other inputs are still other inputs.
 expect((await f.ownerAsk({tier:'high',clientId:'legacy-original',contract:'Different'},'legacy-changed')).status).toBe(409);
});
it('never takes a card a body filed with a stop card\'s words for the loop\'s escalation receipt (F5)',async()=>{
 // The digest that names a request does not depend on the household: learn it from a real stop card in one household.
 const real=await fixture(),input=await oversizedReferee(real);
 const filed=(await (await real.ask(input,'forged-request')).json()).value;
 const card=real.db.select().from(s.approvals).where(eq(s.approvals.id,filed.approval)).get()!;
 const key=card.details.match(/Loom request [a-f0-9]+\./)![0];
 // In another household with the same request ahead, the build session files an ordinary merge card in those words.
 const f=await fixture(),same=await oversizedReferee(f);
 const forged=await f.op('approvals.request',{kind:'merge',target:`${change}@${f.head()}`,what:'Merge the pump fix',why:card.why,ask:'Merge the pump fix?',ifYes:'Merge this head',ifNo:'Leave it open',details:'Copied. '+key},'forge');
 expect(forged.status,JSON.stringify(forged.body)).toBe(200);
 const asked=await f.ask(same,'forged-request');
 const body=await asked.clone().json();
 // The forged words neither stop the loop (F12) nor serve as its receipt (F5): loom files its own stop card.
 expect(asked.status,JSON.stringify(body)).toBe(200);
 expect(body.value).toMatchObject({kind:'approval',commit:f.head()});
 expect(body.value.approval).not.toBe(forged.body.value!.id);
});
it('takes only loom\'s own stop card, never a body\'s card in its words, as the loop stopped (F12, F14)',async()=>{
 const f=await fixture();
 const why='Review loop stopped: copied by a body.';
 const forged=await f.op('approvals.request',{kind:'merge',target:`${change}@${f.head()}`,what:'Merge the pump fix',why,ask:'Merge the pump fix?',ifYes:'Merge this head',ifNo:'Leave it open',details:'Copied.'},'forge-stop');
 expect(forged.status,JSON.stringify(forged.body)).toBe(200);
 const asked=await f.ask({},'after-forged-stop');
 expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 expect((await asked.json()).value).toMatchObject({kind:'review',commit:f.head()});
});
it('keeps no receipt on the shared stop card for a request its write would refuse (F11)',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 // Both are prepared before either writes; the second names a ticket nobody can read.
 const [one,two]=await Promise.all([f.ask(input,'refused-one'),f.ask({...input,tickets:['t-9999']},'refused-two')]);
 expect(one.status,JSON.stringify(await one.clone().json())).toBe(200);
 const refused=await two.json();
 expect(two.status,JSON.stringify(refused)).toBe(400);expect(refused.message).toContain('Unknown ticket: t-9999');
 const cards=f.db.select().from(s.approvals).all();
 expect(cards).toHaveLength(1);expect(cards[0].details.match(/Loom request [a-f0-9]+\./g)).toHaveLength(1);
 // Its retry is refused (the loop is stopped now), not answered from a receipt it never earned.
 const retry=await f.ask({...input,tickets:['t-9999'],clientId:'refused-two'},'refused-two-retry');
 const again=await retry.json();
 expect(retry.status,JSON.stringify(again)).toBe(409);expect(again.value).toBeUndefined();
});
it('ends ORDINARY_ROUNDS_MAX ordinary reviews across as many heads with an owner card and refuses another round',async()=>{
 const f=await fixture();let last!:Awaited<ReturnType<typeof round>>;
 // Each round at a new head: a due referee waits for an ordinary round of the head it judges, so only the bound ends it.
 for(let i=0;i<ORDINARY_ROUNDS_MAX;i++){
  if(i)f.push();
  last=await round(f,{},blocking(1),'bounded-'+i);
  expect(last.receipt.kind).toBe('review');
 }
 expect(last.words).toContain(`${ORDINARY_ROUNDS_MAX} review rounds since the last CLEAR or SHIP`);
 expect(last.words).toContain('Loom filed the merge as an approval for an owner and runs no further round');
 expect(f.db.select().from(s.approvals).all()).toMatchObject([{state:'pending',target:`${change}@${f.head()}`,conversation:f.build}]);
 expect((await f.ask({},'another-same-head')).status).toBe(409);
 f.push();expect((await (await f.ask({},'another-new-head')).json()).value).toMatchObject({kind:'review',commit:f.head()});
 await mergeStillAsks(f,'bounded-new-head');
});
it('does not claim an oversized-payload approval was filed when storage fails, and can retry after repair',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const before=f.db.select().from(s.conversations).all();
 f.db.$client.exec("CREATE TEMP TRIGGER reject_payload_approval BEFORE INSERT ON approvals BEGIN SELECT RAISE(ABORT, 'fixture approval storage failure'); END");
 const failed=await f.ask(input,'oversized-failed');expect(failed.status).toBeGreaterThanOrEqual(400);
 const response=await failed.json();expect(response.value?.kind).not.toBe('approval');
 expect(f.db.select().from(s.approvals).all()).toHaveLength(0);
 expect(f.db.select().from(s.conversations).all()).toEqual(before);
 f.db.$client.exec('DROP TRIGGER reject_payload_approval');
 const retried=await f.ask(input,'oversized-repaired');expect(retried.status,JSON.stringify(await retried.clone().json())).toBe(200);
 expect((await retried.json()).value.kind).toBe('approval');
 expect(f.db.select().from(s.approvals).all()).toHaveLength(1);
 expect(f.db.select().from(s.conversations).all()).toEqual(before);
});
