/** The catch-up's numbers (./catchup-numbers.ts): exact counts for a period, each by its own table's rule. */
import Database from 'better-sqlite3';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {createDataSchema,type DataDatabase} from './database.js';
import {catchupNumbers} from './catchup-numbers.js';
import * as s from './schema.js';

const day=(n:number,hour=12)=>`2026-11-${String(n).padStart(2,'0')}T${String(hour).padStart(2,'0')}:00:00.000Z`;
const since=day(20,0);
const sam={kind:'member' as const,id:'sam'},lee={kind:'member' as const,id:'lee'},owner={kind:'member' as const,id:'owner'};
let client:Database.Database,db:DataDatabase,at=day(1,0);

beforeEach(()=>{
  client=new Database(':memory:');
  db=createDataSchema(client,()=>at);
  db.insert(s.members).values(['owner','sam','lee'].map(id=>({id,role:id==='owner'?'owner' as const:'member' as const,joinedAt:at}))).run();
  db.insert(s.agents).values({id:'fern',about:'',markBg:'#fff',markFg:'#000',faceShape:'pebble',faceEyes:'dot'}).run();
  db.insert(s.projects).values([{id:'garden',name:'Garden'},{id:'pond',name:'Pond'}] as (typeof s.projects.$inferInsert)[]).run();
  // Sam and Lee are both on the garden; only the owner reads the pond.
  db.insert(s.projectMembers).values([{project:'garden',member:'sam'},{project:'garden',member:'lee'}]).run();

  // Pull requests: one opened before and merged in the period, one opened in it, one merged before it, one in the pond.
  const change=(id:string,project:string,state:'open'|'merged'|'closed',openedAt:string,closedAt:string|null)=>db.insert(s.changes).values({
    id,repository:'o/r',number:Number(id.slice(1)),title:id,body:'',url:'',state,draft:false,authorLogin:'a',project,branch:'b',headCommit:'0'.repeat(40),
    baseBranch:'next',checks:'passing',review:'not_required',mergeable:'yes',waitingOn:'done',openedAt,updatedAt:closedAt??openedAt,closedAt}).run();
  change('c1','garden','merged',day(18),day(20,3));
  change('c2','garden','open',day(20,4),null);
  change('c3','garden','merged',day(10),day(19));
  change('c4','pond','merged',day(20,1),day(20,2));

  // Conversations and their jobs: Sam's private build session, Lee's private one, a frozen review of Sam's, and an
  // ordinary handoff in the garden whose place is no JSON at all.
  const cv=(id:string,member:string|null,venue:'handoff'|'loom',place:string,project='garden')=>db.insert(s.conversations).values({
    id,agent:'fern',project,member,venue,place,label:id,startedAt:day(1),lastAt:day(1),turnCount:0}).run();
  cv('build-sam','sam','handoff',JSON.stringify(['codex-review','j0','x','build','r1']));
  cv('build-lee','lee','handoff',JSON.stringify(['codex-review','j0','y','build','r1']));
  cv('review-sam','sam','handoff',JSON.stringify(['codex-review','j0','z','review','r1','{}']));
  cv('relay','sam','handoff','job-123');
  cv('old','sam','handoff',JSON.stringify(['codex-review','j0','w','build','r1']));
  cv('thread','sam','loom','t1');
  const job=(id:string,conversation:string,member:string|null,state:typeof s.jobs.$inferInsert['state'],queuedAt:string,endedAt:string|null,project='garden')=>db.insert(s.jobs).values({
    id,agent:'fern',project,member,conversation,title:id,state,brief:'',model:'m',startedByKind:'member',startedBy:'sam',houseRepository:'',houseFile:'',houseBranch:'',
    queuedAt,claimedAt:queuedAt,endedAt}).run();
  // Sam's build session: two turns in the period, the latest failed; it is one session.
  job('b1','build-sam','sam','done',day(20,1),day(20,2));
  job('b2','build-sam','sam','failed',day(20,3),day(20,4));
  job('l1','build-lee','lee','done',day(20,1),day(20,2));
  job('r1','review-sam','sam','done',day(20,5),day(20,6));
  job('r2','review-sam','sam','done',day(20,6),day(20,7));
  job('r3','review-sam','sam','failed',day(20,7),day(20,8));
  job('h1','relay','sam','running',day(19),null);
  job('o1','old','sam','done',day(10),day(11));
  job('t1','thread','sam','done',day(20,1),day(20,2));

  // Review rounds on c1, run by Sam's review jobs: a CLEAR and a referee's SHIP in the period. Lee's round is on a job
  // only Lee reads, so it counts for Lee alone; one round finished before the period.
  db.insert(s.jobs).values([{id:'lr',conv:'build-lee',m:'lee'},{id:'old-r',conv:'review-sam',m:'sam'}].map(j=>({id:j.id,agent:'fern',project:'garden',member:j.m,conversation:j.conv,
    title:j.id,state:'done' as const,brief:'',model:'m',startedByKind:'member',startedBy:j.m,houseRepository:'',houseFile:'',houseBranch:'',queuedAt:day(5),endedAt:day(5)}))).run();
  const round=(job:string,kind:'review'|'referee',completedAt:string,verdict:'CLEAR'|'BLOCKING'|'NONE',ruling:'SHIP'|'FIX'|null=null,change='c1')=>db.insert(s.changeReviewRounds).values({
    job,change,headCommit:'a'.repeat(40),tier:'medium',round:1,requestedAt:completedAt,completedAt,verdict,findings:'',kind,ruling}).run();
  round('r1','review',day(20,6),'CLEAR');
  round('r2','referee',day(20,7),'NONE','SHIP');
  // A review whose reviewer gave no verdict: in the total, as no verdict.
  round('r3','review',day(20,8),'NONE');
  round('lr','review',day(20,8),'BLOCKING');
  round('old-r','review',day(10),'BLOCKING');

  // Tickets: two garden tickets closed in the period, one closed before, one closed then reopened, one in the pond.
  const task=(id:string,project:string,status:'open'|'closed',closedAt:string|null)=>db.insert(s.tasks).values({id,title:id,project,status,closedAt,
    ownerKind:'household',owner:null,createdByKind:'member',createdBy:'sam',createdAt:day(1),changedAt:closedAt??day(1)}).run();
  task('t-1','garden','closed',day(20,2)); task('t-2','garden','closed',day(21)); task('t-3','garden','closed',day(19));
  task('t-4','garden','open',null); task('t-5','pond','closed',day(20,2));

  // Approval cards: Sam answered one in the period, a rule answered one, one waits; Lee's own card waits too.
  const card=(id:string,member:string|null,state:typeof s.approvals.$inferInsert['state'],decidedBy:string|null,decidedAt:string|null,project:string|null='garden')=>db.insert(s.approvals).values({
    id,kind:'command',target:'x',what:'w',why:'y',agent:'fern',askedFrom:'thread',actingFor:'sam',project,member,state,minutes:10,ask:'a',ifYes:'y',ifNo:'n',details:'',
    decidedBy,decidedAt,askedAt:day(19)}).run();
  card('a1',null,'allowed','sam',day(20,3));
  card('a2',null,'allowed',null,day(20,3));
  card('a3',null,'pending',null,null);
  card('a4','lee','pending',null,null);
  card('a5',null,'denied','sam',day(19));
});
afterEach(()=>client.close());

it('counts exactly what happened in the period, of what Sam may read, and none of Lee\'s private work', ()=>{
  expect(catchupNumbers(db,sam,since)).toEqual({since,
    pullsOpened:1,pullsMerged:1,
    reviews:2,reviewsClear:1,reviewsBlocking:0,reviewsNone:1,rulings:1,rulingsShip:1,rulingsFix:0,
    // Sam's build session once (by its failed latest turn) and the relay still running; not the review, the thread, the old session or Lee's.
    sessions:2,sessionsDone:0,sessionsFailed:1,sessionsStopped:0,sessionsRunning:1,
    ticketsClosed:2,
    approvalsAnswered:1,approvalsPending:1});
});

it('gives Lee Lee\'s own session and round, and none of Sam\'s private ones', ()=>{
  expect(catchupNumbers(db,lee,since)).toMatchObject({pullsMerged:1,reviews:1,reviewsBlocking:1,rulings:0,sessions:1,sessionsDone:1,sessionsFailed:0,ticketsClosed:2,approvalsPending:2});
});

it('reads every project and every card for a household owner, but no member\'s private talk', ()=>{
  expect(catchupNumbers(db,owner,since)).toMatchObject({pullsOpened:2,pullsMerged:2,reviews:0,rulings:0,sessions:0,ticketsClosed:3,approvalsAnswered:1,approvalsPending:2});
});

it('is all zeros for a quiet period, nothing for anyone but a member, and refuses a time that is not one', ()=>{
  // What is still so is still counted: the card that waits, and the session still running since before.
  const later=catchupNumbers(db,sam,day(25,0))!;
  expect(Object.entries(later).filter(([,v])=>v!==0)).toEqual([['since',day(25,0)],['sessions',1],['sessionsRunning',1],['approvalsPending',1]]);
  expect(catchupNumbers(db,{kind:'agent',id:'fern'},since)).toBeNull();
  for(const bad of ['today','2026-11-20','2026-11-20T00:00:00Z'])expect(()=>catchupNumbers(db,sam,bad)).toThrow('UTC timestamp');
});

it('reads the pull requests of a short period through the opened and closed indexes, never the whole table (schema 62)', ()=>{
  // Catch the statement catchupNumbers runs over changes, and ask SQLite how it would read it.
  const statements:string[]=[],prepare=client.prepare.bind(client);
  client.prepare=((source:string)=>{statements.push(source);return prepare(source);}) as typeof client.prepare;
  catchupNumbers(db,sam,day(29,0));
  client.prepare=prepare;
  const pulls=statements.filter(source=>/from "changes"/.test(source));
  expect(pulls).toHaveLength(1);
  // The plan does not depend on the values bound, so every parameter can be the period's start.
  const params=Array.from({length:(pulls[0].match(/\?/g)??[]).length},()=>day(29,0));
  const plan=(client.prepare('EXPLAIN QUERY PLAN '+pulls[0]).all(...params) as {detail:string}[]).map(row=>row.detail);
  expect(plan.join('\n')).toMatch(/MULTI-INDEX OR/);
  expect(plan.some(detail=>/SEARCH changes USING INDEX changes_opened_at_idx \(opened_at>\?\)/.test(detail))).toBe(true);
  expect(plan.some(detail=>/SEARCH changes USING INDEX changes_closed_at_idx \(closed_at>\?\)/.test(detail))).toBe(true);
  expect(plan.filter(detail=>/^SCAN changes\b/.test(detail))).toEqual([]);
});
