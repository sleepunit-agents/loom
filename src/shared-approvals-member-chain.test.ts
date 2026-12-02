/** t-2479: the review loop files a merge card in a build session its member's conversation handed off. The member reads
 * and answers it on their page, and the agent working on that member's word lists it, newest first, beside the older
 * cards that carried no member. Another member's card stays theirs. Through the real Root; everyone here is fictional. */
import {afterEach,expect,it} from 'vitest';
import {eq} from 'drizzle-orm';
import {bodyFixture,bodyCredentials,credentialHash} from '../test/fixtures/conversation-body.js';
import * as s from './core/data/schema.js';
import {mergeTargetFor} from './apps/merge-target.js';
import {CommsMessages} from './core/conversations/messages.js';
import {fileLoopApproval} from './core/conversations/review-result.js';
import type {ReviewLoop} from './core/conversations/review-place.js';

const clean:(()=>void|Promise<void>)[]=[];
afterEach(async()=>{for(const close of clean.splice(0).reverse())await close();});
type F=Awaited<ReturnType<typeof bodyFixture>>;
const PUMP7='github:fictional/pump#7',HEAD='c'.repeat(40);
const at=(f:F)=>new Date(f.clock.now()).toISOString();

/** A running job of art in `conversation` on `member`'s word, and a body token bound to it. */
function bodyFor(f:F,job:string,conversation:string,mark:string,member='alice'){
 const token='body_'+mark.repeat(64);
 f.db.insert(s.jobs).values({id:job,agent:'art',box:'box',member,project:null,conversation,title:'Fictional '+job,state:'running',brief:'',model:'fixture',startedByKind:'member',startedBy:member,
  houseRepository:'fixture',houseFile:'HOUSE.md',houseBranch:'next',queuedAt:at(f),heardAt:at(f)}).run();
 f.db.insert(s.tokens).values({fingerprint:credentialHash(token),label:'Fictional body '+mark,kind:'agent',agent:'art',job,createdAt:at(f)}).run();
 return token;
}
const graphql=async(f:F,query:string,auth:{cookie:string}|{token:string})=>{
 const response=await f.root.http.request('/graphql',{method:'POST',headers:{'content-type':'application/json',
  ...('cookie' in auth?{cookie:'loom_ui='+auth.cookie}:{authorization:'Bearer '+auth.token})},body:JSON.stringify({query})});
 const body=await response.json() as {data?:{approvals:{id:string;kind:string;state:string}[]};errors?:unknown};
 expect(body.errors).toBeUndefined();
 return body.data!.approvals;
};
// The approvals brick's pending selection (web/src/boards/bricks-approvals.tsx), and the agent's list (shared-mcp-named.ts, `approvals`).
const PAGE='query BrickApprovals { approvals { id kind state member conversation askedAt } approvalRecord { approval event } }';
const AGENT=(limit:number)=>`{ approvals(limit:${limit},orderBy:{askedAt:{direction:desc,priority:1}}) { id kind state } }`;

async function scene(){
 const f=await bodyFixture(clean);
 // The incident's member is a household owner; bob is another member, who also has art on his own list.
 f.db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'alice')).run();
 f.db.insert(s.memberAgents).values({member:'bob',agent:'art'}).run();
 f.db.insert(s.changes).values({id:PUMP7,repository:'fictional/pump',number:7,title:'Pump page',body:'',url:'https://example.invalid/7',state:'open',draft:false,authorLogin:'art',
  project:'pond',agent:'art',branch:'b',headCommit:HEAD,baseBranch:'next',checks:'passing',review:'not_required',mergeable:'yes',waitingOn:'author',openedAt:at(f),updatedAt:at(f)}).run();
 // Older cards, from before cards carried their member: unlabelled, the agent's own.
 for(let i=0;i<30;i++)f.root.writes.run(()=>{f.clock.advance(1000);return f.root.services.approvals.request({kind:'command',target:'old-'+i,what:'Old '+i,why:'Old.',agent:'art',
  askedFrom:'terminal',actingFor:'unknown',ask:'Old '+i+'?',ifYes:'Done.',ifNo:'Not done.'});});
 // The member's Boards conversation, and the build session it handed off (the review loop's asker, review-result.ts).
 const boards=f.root.services.comms!.threads.open({member:'alice',agent:'art',title:'Boards'});
 const session=f.db.insert(s.conversations).values({id:'cv-session',agent:'art',project:null,member:'alice',venue:'handoff',place:'session-1',label:'Build #7',
  startedAt:at(f),lastAt:at(f),turnCount:1}).returning().get();
 f.clock.advance(60_000);
 // A command card the Boards conversation filed for alice, and the loop's merge card filed in the session, as fileLoopApproval files it.
 const command=f.root.writes.run(()=>f.root.services.approvals.request({kind:'command',target:'loom:fictional',what:'Run it',why:'Asked.',agent:'art',askedFrom:boards.conversation,
  actingFor:'alice',member:'alice',conversation:boards.conversation,ask:'Run it?',ifYes:'Run.',ifNo:'Not run.'})).value;
 f.clock.advance(60_000);
 // Filed by the review loop itself, as it is when the session needs its owner (review-result.ts, fileLoopApproval).
 const mail=new CommsMessages(f.db,f.key,()=>at(f));
 const merge=f.root.writes.run(()=>fileLoopApproval(mail,session,session,{step:3} as ReviewLoop,{change:PUMP7,head:HEAD,why:'The review loop stopped at its round limit.',details:'Fictional.'})).value;
 // The session has no project, so the card carries the change's, which alice is in: an Allow is held to it.
 expect(merge).toMatchObject({kind:'merge',target:mergeTargetFor(PUMP7,HEAD),member:'alice',conversation:session.id,project:'pond',state:'pending'});
 f.clock.advance(60_000);
 // Bob's own card with art, in his own conversation.
 const bobs=f.root.services.comms!.threads.open({member:'bob',agent:'art',title:'Bob'});
 const bob=f.root.writes.run(()=>f.root.services.approvals.request({kind:'command',target:'loom:bob',what:'Bob\'s',why:'Bob asked.',agent:'art',askedFrom:bobs.conversation,
  actingFor:'bob',member:'bob',conversation:bobs.conversation,ask:'Bob\'s?',ifYes:'Yes.',ifNo:'No.'})).value;
 const bobToken='n'.repeat(64),bobCookie='q'.repeat(64);
 f.db.insert(s.tokens).values({fingerprint:credentialHash(bobToken),label:'Other member',kind:'owner',member:'bob',createdAt:at(f)}).run();
 f.db.insert(s.sessions).values({id:credentialHash(bobCookie),token:credentialHash(bobToken),device:'Other browser',via:'link',isAgent:false,issuedAt:at(f),seenAt:at(f),provedAt:at(f)}).run();
 return {f,boards,bobs,session,command,merge,bob,bobCookie};
}

it('shows the loop\'s merge card from a handed-off session on the member\'s page beside their command card, and answers it there',async()=>{
 const {f,command,merge,bob,bobCookie}=await scene();
 const page=await graphql(f,PAGE,{cookie:bodyCredentials.memberCookie});
 const pending=page.filter(card=>card.state==='pending').map(card=>card.id);
 expect(pending).toEqual(expect.arrayContaining([command.id,merge.id]));
 expect(page.find(card=>card.id===merge.id)).toMatchObject({kind:'merge',state:'pending'});
 // A member who is no household owner reads none of alice's cards, and alice's none of his but as an owner.
 const bobsPage=(await graphql(f,PAGE,{cookie:bobCookie})).map(card=>card.id);
 expect(bobsPage).toContain(bob.id);
 expect(bobsPage).not.toContain(merge.id);
 expect(bobsPage).not.toContain(command.id);
 // Answered from the page, by the approval brick's operation.
 const answer=await f.root.http.request('/api/approvals/answer',{method:'POST',headers:{'content-type':'application/json',cookie:'loom_ui='+bodyCredentials.memberCookie},
  body:JSON.stringify({id:'allow-merge',input:{id:merge.id,answer:'allow'}})});
 expect(answer.status,await answer.clone().text()).toBe(200);
 expect(f.db.select().from(s.approvals).where(eq(s.approvals.id,merge.id)).get()).toMatchObject({state:'allowed',decidedBy:'alice'});
 expect((await graphql(f,PAGE,{cookie:bodyCredentials.memberCookie})).find(card=>card.id===merge.id)).toMatchObject({state:'allowed'});
});

it('lets the agent on its member\'s word list that member\'s newest cards, the session\'s merge card included, and no other member\'s',async()=>{
 const {f,boards,bobs,command,merge,bob}=await scene();
 const token=bodyFor(f,'boards-job',boards.conversation,'q');
 // The incident: the list, newest first and limited, stopped at the cards that carried no member.
 const newest=await graphql(f,AGENT(3),{token});
 expect(newest.map(card=>card.id)).toEqual([merge.id,command.id,newest[2].id]);
 expect(newest[2].id).not.toBe(bob.id);
 const all=(await graphql(f,AGENT(50),{token})).map(card=>card.id);
 expect(all).toHaveLength(32);
 expect(all).not.toContain(bob.id);
 // The pending ones, as the agent's `approvals` tool narrows them.
 const pending=await graphql(f,'{ approvals(where:{state:{eq:pending}},limit:2,orderBy:{askedAt:{direction:desc,priority:1}}) { id kind state } }',{token});
 expect(pending).toMatchObject([{id:merge.id,kind:'merge'},{id:command.id,kind:'command'}]);
 // A body on bob's word reads bob's card and none of alice's.
 const bobsBody=bodyFor(f,'bob-job',bobs.conversation,'r','bob');
 const bobsList=(await graphql(f,AGENT(50),{token:bobsBody})).map(card=>card.id);
 expect(bobsList).toContain(bob.id);
 expect(bobsList).not.toContain(merge.id);
 expect(bobsList).not.toContain(command.id);
 // The agent's own credential, working for nobody, reads no member's card.
 const own=(await graphql(f,AGENT(50),{token:bodyCredentials.agent})).map(card=>card.id);
 expect(own).toHaveLength(30);
 expect(own).not.toContain(merge.id);
});

it('keeps a member\'s card of any other kind, or with a prepared operation, from the agent on their word',async()=>{
 const {f,boards,merge}=await scene();
 const token=bodyFor(f,'boards-job',boards.conversation,'q');
 const card=(id:string,kind:'setting'|'dangerous'|'command',operation:string|null)=>f.db.insert(s.approvals).values({id,kind,target:id,what:id,why:id,agent:'art',actingFor:'alice',member:'alice',project:null,
  conversation:boards.conversation,askedFrom:boards.conversation,operation,changeSummary:operation?'Before and after':null,state:'pending',minutes:5,ask:id+'?',ifYes:'Yes.',ifNo:'No.',details:'',askedAt:at(f)}).run();
 // A household change, as household.propose files one for the member it is about; a setting card with no operation
 // (no producer files one, but the rule is about the kind); and a command card that names a prepared operation.
 card('household-change','setting','household.change');card('bare-setting','setting',null);card('dangerous-one','dangerous','household.change');card('prepared-command','command','household.change');
 const closed=['household-change','bare-setting','dangerous-one','prepared-command'];
 const listed=(await graphql(f,AGENT(50),{token})).map(row=>row.id);
 expect(listed).toContain(merge.id);
 for(const id of closed)expect(listed,id).not.toContain(id);
 const pending=(await graphql(f,'{ approvals(where:{state:{eq:pending}},limit:50,orderBy:{askedAt:{direction:desc,priority:1}}) { id kind state } }',{token})).map(row=>row.id);
 for(const id of closed)expect(pending,id).not.toContain(id);
 // The member and the household's owners read them as before: alice is both.
 const page=(await graphql(f,PAGE,{cookie:bodyCredentials.memberCookie})).map(row=>row.id);
 for(const id of closed)expect(page,id).toContain(id);
});

it('lets a body link a question to a card of its own conversation only, though it reads its member\'s others',async()=>{
 const f=await bodyFixture(clean);
 const card=(id:string,conversation:string|null)=>f.db.insert(s.approvals).values({id,kind:'command',target:id,what:id,why:id,agent:'art',actingFor:'alice',member:'alice',project:'pond',
  conversation,askedFrom:conversation??'terminal',state:'pending',minutes:5,ask:id+'?',ifYes:'Yes.',ifNo:'No.',details:'',askedAt:at(f)}).run();
 const other=f.root.services.comms!.threads.open({member:'alice',agent:'art',project:'pond',title:'Other'});
 card('own',f.thread.conversation);card('other-conversation',other.conversation);card('registry',null);
 // The body (bound to the fixture's job, on alice's word) reads all three under the approval rule.
 expect((await graphql(f,AGENT(50),{token:bodyCredentials.body})).map(row=>row.id)).toEqual(expect.arrayContaining(['own','other-conversation','registry']));
 const input=(id:string)=>({summary:'Work',question:{to:'alice',answers:'yes-no',words:'Continue?',waitsOnKind:'approval',waitsOnId:id}});
 expect((await f.call('digest',input('other-conversation'),'other')).status).toBe(403);
 expect((await f.call('digest',input('registry'),'registry')).status).toBe(403);
 expect(f.db.select().from(s.digests).all()).toEqual([]);
 const own=await f.call('digest',input('own'),'own');
 expect(own.status,await own.clone().text()).toBe(200);
 expect(f.db.select().from(s.inbox).where(eq(s.inbox.id,f.db.select().from(s.digests).get()!.inboxItem!)).get()).toMatchObject({waitsOnKind:'approval',waitsOnId:'own'});
});
