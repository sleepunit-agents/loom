import { createHash } from 'node:crypto';
import {heldFindings,FINDING_LINE_MAX,ORDINARY_ROUNDS_MAX} from './core/conversations/review-loop.js';
import {fileLoopApproval,REFEREE_FILE_UNREADABLE,unseenRuling} from './core/conversations/review-result.js';
import {LOOP_STOPPED} from './core/conversations/review-loop.js';
import {escalationKeyOf} from './core/conversations/handoff.js';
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
import {handoffEnvelope,sealHandoff} from './core/conversations/handoff-words.js';
import {refereeParts,REFEREE_FINDINGS_MARK} from './core/conversations/review-brief.js';
import {commsKeepDays} from './core/data/comms-days.js';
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
  body:JSON.stringify({id,input:{execution:'container',reviewResults:true,frozenReviews:true,reviewFindings:true,slots:3}})})).json()).value;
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
 const lines=Array.from({length:24},(_,i)=>`- MAJOR src/pump.ts:${i+1} wrong output ${'details '.repeat(50)}`);
 const reply=lines.join('\n')+'\nVERDICT: BLOCKING';
 await round(f,{},reply,'large-first');
 // The second round's findings are all in another file: the rounds churn, so a referee is due (t-2483).
 f.push();await round(f,{},reply.replaceAll('src/pump.ts','src/valve.ts'),'large-second');
 const notes=Array.from({length:12},(_,i)=>({finding:i+1,note:'A counterargument. '.repeat(40)}));
 // The findings alone exceed the bound, as loom keeps them (each line cut at FINDING_LINE_MAX), before any note,
 // numbering or quoting (step 4, Codex MINOR).
 expect(2*lines.reduce((sum,line)=>sum+Math.min(line.length,FINDING_LINE_MAX),0)).toBeGreaterThan(16000);
 return {notes};
}
/** A stop card an older loom filed for an oversized referee payload (before t-2462 it filed one instead of starting the
 * referee): the same card, note and receipt key the old path wrote, for the cards such a loom left behind. */
function legacyStop(f:F,input:Record<string,unknown>,clientId:string){
 const why=LOOP_STOPPED+'The referee findings payload exceeds 16000 characters including numbering, quoting and session notes. No findings were dropped. An owner must resolve the review.';
 const cv=f.root.services.conversations.conversation(f.build);
 const loop={kind:'referee' as const,step:3,seat:1 as const,author:{family:'claude',model:'author'},families:['codex'],sibling:null};
 const receiptKey=escalationKeyOf({clientId,label:'Review my pull request',target:{change:'acme/app#3',head:f.head()},contract:CONTRACT,...input});
 const card=f.root.writes.run(()=>fileLoopApproval(f.root.services.comms!,cv,cv,loop,{change,head:f.head(),why,details:why+' No referee was started and no findings were omitted.',receiptKey})).value!;
 return {approval:card.id,commit:f.head(),reason:why,key:receiptKey};
}
it('gives a referee with more than 16,000 characters of findings its findings file and takes its ruling (t-2462)',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const asked=await f.ask(input,'oversized-referee');expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const receipt=(await asked.json()).value;
 expect(receipt).toMatchObject({kind:'referee',step:3,commit:f.head()});
 expect(f.db.select().from(s.approvals).all()).toEqual([]);
 f.alive();f.clock.advance(60_000);f.alive();
 // A worker from before the findings file is never handed the referee: it would start it with no file.
 const older=await f.runtime('next',{execution:'container',reviewResults:true,frozenReviews:true,slots:3},'older-worker-poll');
 expect((await older.json()).value).toBeNull();
 const assignment=await f.next('oversized-referee-poll');
 expect(assignment).toMatchObject({conversation:receipt.conversation,frozenReview:{head:f.head(),findings:true}});
 // The worker's fetch of the file: only the worker that claimed it, only while it starts, only of a referee.
 const file=await f.runtime('reviewFindings',{job:assignment.id},'oversized-findings');
 expect(file.status,await file.clone().text()).toBe(200);
 const findings=Buffer.from((await file.json()).value.findings,'base64').toString('utf8');
 expect(findings.length).toBeGreaterThan(16000);
 for(let n=1;n<=48;n++)expect(findings).toContain(`| F${n} (step ${n<=24?1:2}, `);
 expect(findings).toContain("|   The session's note on F12: A counterargument.");
 expect((await f.runtime('reviewFindings',{job:'job'},'not-a-referee')).status).toBe(403);
 // The page's inbox shows a member the referee's brief alone: the file is the claimed worker's to fetch (F6).
 const ownerToken='o'.repeat(48);
 f.db.insert(s.tokens).values({fingerprint:credentialHash(ownerToken),label:'Fictional owner',kind:'owner',member:'alice',createdAt:f.now()}).run();
 const item=f.db.select({id:s.inbox.id}).from(s.inbox).where(and(eq(s.inbox.conversation,receipt.conversation),eq(s.inbox.source,'handoff'))).get()!.id;
 const shown=await (await f.root.http.request('http://loom/graphql',{method:'POST',headers:{authorization:'Bearer '+ownerToken,'content-type':'application/json'},
  body:JSON.stringify({query:'query($id:String!){inboxItem(id:$id){body{words}}}',variables:{id:item}})})).json();
 const words=shown.data?.inboxItem?.body?.words as string;
 expect(words,JSON.stringify(shown)).toContain('The findings are in /review/findings.txt');
 expect(words).not.toContain('wrong output');expect(words).not.toContain('A counterargument.');expect(words).not.toContain(REFEREE_FINDINGS_MARK);
 const told=await runBody(f,assignment,'- F1 to F48: POLISH, the same nit restated.\nVERDICT: SHIP');
 expect((await f.runtime('reviewFindings',{job:assignment.id},'after-start')).status).toBe(403);
 expect(told).toContain('The findings are in /review/findings.txt');expect(told).toContain('48 in all');
 expect(told).not.toContain('wrong output');expect(told).not.toContain('A counterargument.');
 const tree={head:f.head(),before:'d'.repeat(64),after:'d'.repeat(64)};
 expect((await f.runtime('finish',{job:assignment.id,exitCode:0,logTail:'',exitBy:'body',reviewTree:tree},'oversized-finish')).status).toBe(200);
 await vi.waitFor(()=>expect(mailed(f,receipt.conversation)).toHaveLength(1));
 expect(await opened(f,receipt.conversation)).toMatch(/^Referee of acme\/app@[0-9a-f]{12}: VERDICT SHIP\./);
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([]);
});
it('files a referee\'s SHIP as FIX when its findings file left out a CRITICAL or MAJOR finding (t-2462, step 3)',async()=>{
 await floodedReferee(false);
});
it('files the SHIP as FIX from the file the referee was given, though the findings it left out expire while it runs (t-2462, step 5)',async()=>{
 // Step 1's findings outlive the keep time during the run: what loom holds then would fit the file, the file given did not.
 await floodedReferee(true);
});
async function floodedReferee(expireStepOne:boolean){
 const f=await fixture();
 // Two rounds of short MAJOR lines: each answer within a message's bound, together past the findings file's.
 const reply=Array.from({length:12000},()=>'MAJOR x').join('\n')+'\nVERDICT: BLOCKING';
 expect(reply.length).toBeLessThan(100_000);
 // Each round's findings cite another of the change's files (`x`, then `y`): the rounds churn, so a referee is due at
 // round 2 (t-2483), with lines as short as before.
 const flooded=[...files,{path:'x',additions:1,deletions:0},{path:'y',additions:1,deletions:0}];
 f.put(fixtureChange({files:flooded}));
 await round(f,{},reply,'flood-first');
 f.push({files:flooded});await round(f,{},reply.replaceAll('MAJOR x','MAJOR y'),'flood-second');
 const asked=await f.ask({},'flood-referee');expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const receipt=(await asked.json()).value;
 expect(receipt).toMatchObject({kind:'referee',step:3,commit:f.head()});
 f.alive();f.clock.advance(60_000);f.alive();
 const assignment=await f.next('flood-referee-poll');
 const file=await f.runtime('reviewFindings',{job:assignment.id},'flood-findings');
 expect(file.status,await file.clone().text()).toBe(200);
 const findings=Buffer.from((await file.json()).value.findings,'base64').toString('utf8');
 expect(findings).toMatch(/findings are not in it, \d+ of them CRITICAL or MAJOR/);
 await runBody(f,assignment,'- F1 to F24000: POLISH, the same nit restated.\nVERDICT: SHIP');
 if(expireStepOne){
  const first=f.db.select({job:s.changeReviewRounds.job,sealed:s.changeReviewRounds.openFindings}).from(s.changeReviewRounds).where(eq(s.changeReviewRounds.step,1)).get()!;
  const lines=await f.key.open(Buffer.from(handoffEnvelope(first.sealed)!.cipher,'base64'));
  f.db.update(s.changeReviewRounds).set({openFindings:await sealHandoff(f.key,lines,'2000-01-01T00:00:00.000Z',1)}).where(eq(s.changeReviewRounds.job,first.job)).run();
 }
 const tree={head:f.head(),before:'d'.repeat(64),after:'d'.repeat(64)};
 expect((await f.runtime('finish',{job:assignment.id,exitCode:0,logTail:'',exitBy:'body',reviewTree:tree},'flood-finish')).status).toBe(200);
 await vi.waitFor(()=>expect(mailed(f,receipt.conversation)).toHaveLength(1));
 const told=await opened(f,receipt.conversation);
 expect(told).toMatch(/^Referee of acme\/app@[0-9a-f]{12}: VERDICT FIX\./);
 expect(told).toMatch(/\[loom: this referee ruled SHIP, but its findings file left out CRITICAL or MAJOR findings it could not rule on\. Loom files its ruling as FIX, and the MUST-FIX list is those findings: F\d+/);
 const ruled=f.db.select({ruling:s.changeReviewRounds.ruling,verdict:s.changeReviewRounds.verdict,sealed:s.changeReviewRounds.openFindings}).from(s.changeReviewRounds).where(eq(s.changeReviewRounds.step,3)).get()!;
 expect({ruling:ruled.ruling,verdict:ruled.verdict}).toEqual({ruling:'FIX',verdict:'BLOCKING'});
 // The evidence kept is the MUST-FIX list the session is told: the findings left out, and the referee's grouped line (step 9).
 const kept=JSON.parse(await f.key.open(Buffer.from(handoffEnvelope(ruled.sealed)!.cipher,'base64'))) as string[];
 const unseen=/the MUST-FIX list is those findings: (.+?)\. Answer each of them/.exec(told)![1];
 expect(kept).toEqual([unseenRuling(unseen),'- F1 to F24000: POLISH, the same nit restated.']);
}
/** A referee's job, asked and claimed, with its sealed handoff: the inbox row the worker's fetch reads. */
async function claimedReferee(f:F,id:string){
 const input=await oversizedReferee(f);
 const asked=await f.ask(input,id);expect(asked.status,JSON.stringify(await asked.clone().json())).toBe(200);
 const receipt=(await asked.json()).value;
 f.alive();f.clock.advance(60_000);f.alive();
 const assignment=await f.next(id+'-poll');
 expect(assignment).toMatchObject({conversation:receipt.conversation,frozenReview:{findings:true}});
 const handoff=f.db.select().from(s.inbox).where(and(eq(s.inbox.conversation,receipt.conversation),eq(s.inbox.source,'handoff'))).get()!;
 return {receipt,assignment,handoff};
}
it('takes no ruling from a referee whose brief loom can no longer read, and asks a referee again (t-2462, step 8)',async()=>{
 const f=await fixture(),{receipt,assignment,handoff}=await claimedReferee(f,'unreadable-referee');
 await runBody(f,assignment,'- F1 to F48: POLISH, the same nit restated.\nVERDICT: SHIP');
 // The brief outlives its keep time while the referee runs: loom cannot show what the referee was given.
 const words=await f.key.open(Buffer.from(handoffEnvelope(handoff.words)!.cipher,'base64'));
 f.db.update(s.inbox).set({words:await sealHandoff(f.key,words,'2000-01-01T00:00:00.000Z',1)}).where(eq(s.inbox.id,handoff.id)).run();
 const tree={head:f.head(),before:'d'.repeat(64),after:'d'.repeat(64)};
 expect((await f.runtime('finish',{job:assignment.id,exitCode:0,logTail:'',exitBy:'body',reviewTree:tree},'unreadable-finish')).status).toBe(200);
 await vi.waitFor(()=>expect(mailed(f,receipt.conversation)).toHaveLength(1));
 const told=await opened(f,receipt.conversation);
 expect(told).toMatch(/^Referee of acme\/app@[0-9a-f]{12}: NO VERDICT\./);expect(told).toContain(REFEREE_FILE_UNREADABLE);
 expect(f.db.select({ruling:s.changeReviewRounds.ruling,verdict:s.changeReviewRounds.verdict}).from(s.changeReviewRounds).where(eq(s.changeReviewRounds.step,3)).get()).toEqual({ruling:null,verdict:'NONE'});
 // Not a MUST-FIX round with nothing on its list: the referee again.
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([]);
 const again=await f.ask({},'unreadable-again');
 expect(again.status,JSON.stringify(await again.clone().json())).toBe(200);
 expect((await again.json()).value).toMatchObject({kind:'referee',commit:f.head()});
});
it('runs a referee queued before the findings file with its findings inline, writing no file (t-2462)',async()=>{
 const f=await fixture(),{receipt,assignment,handoff}=await claimedReferee(f,'legacy-referee');
 // The handoff as a loom from before the file sealed it: the findings in the brief itself, with no mark.
 const parts=refereeParts(await f.key.open(Buffer.from(handoffEnvelope(handoff.words)!.cipher,'base64')))!;
 const legacy=`${parts.brief}\n${parts.findings}`;
 f.db.update(s.inbox).set({words:await sealHandoff(f.key,legacy,handoff.at,commsKeepDays(f.db))}).where(eq(s.inbox.id,handoff.id)).run();
 const file=await f.runtime('reviewFindings',{job:assignment.id},'legacy-findings');
 expect(file.status,await file.clone().text()).toBe(200);
 expect((await file.json()).value).toEqual({findings:null});
 const told=await runBody(f,assignment,'- F1 to F48: POLISH, the same nit restated.\nVERDICT: SHIP');
 expect(told).toContain('wrong output');expect(told).toContain('A counterargument.');
 const tree={head:f.head(),before:'d'.repeat(64),after:'d'.repeat(64)};
 expect((await f.runtime('finish',{job:assignment.id,exitCode:0,logTail:'',exitBy:'body',reviewTree:tree},'legacy-finish')).status).toBe(200);
 await vi.waitFor(()=>expect(mailed(f,receipt.conversation)).toHaveLength(1));
 expect(await opened(f,receipt.conversation)).toMatch(/^Referee of acme\/app@[0-9a-f]{12}: VERDICT SHIP\./);
});
it('releases no findings whose keep time passes while loom opens them (t-2462)',async()=>{
 const f=await fixture(),{assignment,handoff}=await claimedReferee(f,'expiring-referee');
 // The deadline passes while the words are opened (here the brief is made older than any keep time, its sealed words
 // unchanged): loom asks again before it sends the bytes.
 const aged=new Date(Date.parse(handoff.at)-30*86_400_000).toISOString();
 f.openGate(async()=>{f.db.update(s.inbox).set({at:aged}).where(eq(s.inbox.id,handoff.id)).run();});
 const file=await f.runtime('reviewFindings',{job:assignment.id},'expiring-findings');
 f.openGate(async()=>{});
 const said=await file.text();
 expect(file.status,said).not.toBe(200);
 expect(said).toContain('outlived the household');
});
it('withdraws an older loom\'s oversized stop card when the head moves, and reviews the new head',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const stop=legacyStop(f,input,'oversized-stop');
 expect((await f.ask({},'while-stopped')).status).toBe(409);
 f.push();
 expect(f.root.services.approvals.get(stop.approval).state).toBe('withdrawn');
 expect(f.root.services.approvals.record(stop.approval).at(-1)?.note).toBe('#3 moved on. Nothing for you here.');
 const checked=await round(f,{},'- MAJOR pump output is still wrong.\nVERDICT: BLOCKING','oversized-after-push');
 expect(checked.receipt).toMatchObject({kind:'review',commit:f.head()});
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([
  expect.objectContaining({target:`${change}@${f.head()}`,why:expect.stringContaining('replacement head')})]);
 expect((await f.ask({},'another-cycle')).status).toBe(409);
 await mergeStillAsks(f,'oversized-new-head');
});
it('releases a manually withdrawn referee stop on the first new head read, even if the original head returns',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const {approval}=legacyStop(f,input,'oversized-stop');
 f.root.writes.run(()=>f.root.services.approvals.withdraw(approval,'art'));
 expect((await f.ask({},'after-manual-withdrawal')).status).toBe(409);
 const original=f.head();
 const beforePush=await heldFindings(f.db,f.key,change,f.now());
 expect(beforePush.findings.map(row=>row.step)).toEqual([...Array(24).fill(1),...Array(24).fill(2)]);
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
it('answers an exact retry of an older loom\'s oversized referee request with its original approval receipt (t-2450 item 4)',async()=>{
 const f=await fixture(),input=await oversizedReferee(f);
 const {key:_key,...answer}={kind:'approval' as const,...legacyStop(f,input,'oversized-original')};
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
 const {key,...stop}=legacyStop(f,input,'dedup-original'),answer={kind:'approval' as const,...stop};
 const card=f.db.select().from(s.approvals).where(eq(s.approvals.id,answer.approval)).get()!;
 expect(card.details).toContain(key);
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
 const filed=legacyStop(real,input,'forged-request');
 const card=real.db.select().from(s.approvals).where(eq(s.approvals.id,filed.approval)).get()!;
 const key=card.details.match(/Loom request [a-f0-9]+\./)![0];expect(key).toBe(filed.key);
 // In another household with the same request ahead, the build session files an ordinary merge card in those words.
 const f=await fixture(),same=await oversizedReferee(f);
 const forged=await f.op('approvals.request',{kind:'merge',target:`${change}@${f.head()}`,what:'Merge the pump fix',why:card.why,ask:'Merge the pump fix?',ifYes:'Merge this head',ifNo:'Leave it open',details:'Copied. '+key},'forge');
 expect(forged.status,JSON.stringify(forged.body)).toBe(200);
 const asked=await f.ask(same,'forged-request');
 const body=await asked.clone().json();
 // The forged words neither stop the loop (F12) nor serve as its receipt (F5): loom starts the referee.
 expect(asked.status,JSON.stringify(body)).toBe(200);
 expect(body.value).toMatchObject({kind:'referee',commit:f.head()});
 expect(body.value.approval).toBeUndefined();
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
/** Five ordinary rounds without CLEAR: the loop's own owner card, pending on the head of the fifth. */
async function fiveRoundStop(f:F){
 for(let i=0;i<ORDINARY_ROUNDS_MAX;i++){if(i)f.push();await round(f,{},blocking(1),'stop-'+i);}
 const [card]=f.db.select().from(s.approvals).all();
 expect(card).toMatchObject({state:'pending',target:`${change}@${f.head()}`,conversation:f.build});
 return card;
}
it('withdraws a pending loop card when loom reads a new head, saying why, and requests the next round at that head (t-2462)',async()=>{
 const f=await fixture(),card=await fiveRoundStop(f);
 expect((await f.ask({},'stopped-same-head')).status).toBe(409);
 const old=f.head(),head=f.push();
 // Withdrawn by the read itself, before anyone opens it, with words the owner can read.
 expect(f.root.services.approvals.get(card.id).state).toBe('withdrawn');
 expect(f.root.services.approvals.record(card.id).at(-1)).toMatchObject({event:'withdraw',note:'#3 moved on. Nothing for you here.'});
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([]);
 // An owner who still had it open and answers it is told the same words, never "Open it again".
 for(const answer of ['allow','deny']){
  const late=await f.op('approvals.answer',{id:card.id,answer},'late-'+answer,bodyCredentials.member);
  expect(late.status).toBe(409);expect(late.body.message).toBe('#3 moved on. Nothing for you here.');
 }
 expect(old).not.toBe(head);
 // The loop goes on at the new head: the next round is requested there.
 const next=await round(f,{},'VERDICT: CLEAR','after-move');
 expect(next.receipt).toMatchObject({kind:'review',commit:head});expect(next.assignment).toBeDefined();
 expect(f.head()).toBe(head);
 expect(next.words).toContain('VERDICT CLEAR');
});
for(const state of ['merged','closed'] as const)it(`withdraws a pending loop card when its change is ${state}, saying why (t-2462)`,async()=>{
 const f=await fixture(),card=await fiveRoundStop(f);
 f.put(fixtureChange({head:{id:f.head(),ref:'art/t1781-fix'},files,state,closed:'2026-11-12T01:00:00Z'}));
 expect(f.root.services.approvals.get(card.id).state).toBe('withdrawn');
 expect(f.root.services.approvals.record(card.id).at(-1)).toMatchObject({event:'withdraw',note:`#3 ${state}. Nothing for you here.`});
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([]);
 const late=await f.op('approvals.answer',{id:card.id,answer:'allow'},'late-'+state,bodyCredentials.member);
 expect(late.status).toBe(409);expect(late.body.message).toBe(`#3 ${state}. Nothing for you here.`);
 // Nothing more is asked of an ended change: no round, and no card in the card's place.
 expect((await f.ask({},'after-'+state)).status).not.toBe(200);
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.state,'pending')).all()).toEqual([]);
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
