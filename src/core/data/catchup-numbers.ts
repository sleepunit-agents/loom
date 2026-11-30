import {and,eq,getTableColumns,gte,isNotNull,or,isNull,sql} from 'drizzle-orm';
import {GraphQLInt,GraphQLNonNull,GraphQLObjectType,GraphQLString,type GraphQLFieldConfigMap} from 'graphql/index.js';
import type {Viewer} from '../../policy.js';
import {sqlVisibility} from '../../policy-sql.js';
import type {DataDatabase} from './database.js';
import {approvals,changeReviewRounds as rounds,changes,conversations,jobs,tasks} from './schema.js';

/** The catch-up brick's numbers for a period (docs/specs/boards.md, "The catch-up's numbers"): how many of each kind
 * of record loom keeps happened since `since`, counted from the records themselves and only those the viewer may read,
 * each by its own table's rule (policy.ts), never wider. One aggregate statement a figure, so the read is the same
 * size whatever the period holds. Loom keeps no record of installs, so there is no figure for them. */
export type CatchupNumbers = {
  since:string;
  /** Pull requests loom follows: opened in the period, and merged in it. */
  pullsOpened:number; pullsMerged:number;
  /** Review rounds finished in the period (each seat of a high tier is one), by verdict: CLEAR, BLOCKING, or none (the
   * reviewer gave no verdict loom could file). The three add up to `reviews`. */
  reviews:number; reviewsClear:number; reviewsBlocking:number; reviewsNone:number;
  /** Referee rounds finished in the period with a ruling, by ruling. */
  rulings:number; rulingsShip:number; rulingsFix:number;
  /** Handed-off sessions (a work role, a build session, a Codex brief or another agent's handoff; not a frozen review,
   * which is a review round) that ran in the period, each once, by how its latest turn in the period stands. */
  sessions:number; sessionsDone:number; sessionsFailed:number; sessionsStopped:number; sessionsRunning:number;
  /** Tickets closed in the period and still closed. */
  ticketsClosed:number;
  /** Approval cards a person answered in the period, and cards waiting for an answer now. */
  approvalsAnswered:number; approvalsPending:number;
};

function instant(value:string) {
  const time=Date.parse(value);
  if(!Number.isFinite(time)||new Date(time).toISOString()!==value)throw Error('Use a UTC timestamp with milliseconds');
  return value;
}
const n=(value:unknown)=>Number(value??0);

export function catchupNumbers(db:DataDatabase,viewer:Viewer,since:string):CatchupNumbers|null {
  instant(since);
  if(viewer.kind!=='member')return null;
  const scope=sqlVisibility(viewer,['changes','jobs','tasks','approvals']);
  const seenChange=scope.changes(getTableColumns(changes)),seenJob=scope.jobs(getTableColumns(jobs));

  const pulls=db.select({
    opened:sql<number>`coalesce(sum(${changes.openedAt} >= ${since}),0)`,
    merged:sql<number>`coalesce(sum(${changes.state} = 'merged' and ${changes.closedAt} >= ${since}),0)`,
  }).from(changes).where(and(or(gte(changes.openedAt,since),gte(changes.closedAt,since)),seenChange)).get();

  // A round is read with its pull request and its job, each by its own rule, as the review history reads it
  // (pieces/changes/review-query.ts).
  const review=db.select({
    reviews:sql<number>`coalesce(sum(${rounds.kind} = 'review'),0)`,
    clear:sql<number>`coalesce(sum(${rounds.kind} = 'review' and ${rounds.verdict} = 'CLEAR'),0)`,
    blocking:sql<number>`coalesce(sum(${rounds.kind} = 'review' and ${rounds.verdict} = 'BLOCKING'),0)`,
    none:sql<number>`coalesce(sum(${rounds.kind} = 'review' and ${rounds.verdict} = 'NONE'),0)`,
    rulings:sql<number>`coalesce(sum(${rounds.kind} = 'referee' and ${rounds.ruling} is not null),0)`,
    ship:sql<number>`coalesce(sum(${rounds.kind} = 'referee' and ${rounds.ruling} = 'SHIP'),0)`,
    fix:sql<number>`coalesce(sum(${rounds.kind} = 'referee' and ${rounds.ruling} = 'FIX'),0)`,
  }).from(rounds).innerJoin(changes,eq(changes.id,rounds.change)).innerJoin(jobs,eq(jobs.id,rounds.job))
    .where(and(gte(rounds.completedAt,since),seenChange,seenJob)).get();

  // A session ran in the period when one of its turns (a job) was placed and had not ended before it. A frozen review's
  // place is a codex-review array of six or seven parts (core/conversations/review-place.ts, reviewPlace): it is a review
  // round above, not a session here. Each session is counted once, by the latest of its turns in the period.
  const frozen=sql`(${conversations.place} like '["codex-review",%' and json_valid(${conversations.place}) and json_array_length(${conversations.place}) >= 6)`;
  const turns=db.select({conversation:jobs.conversation,state:jobs.state,
    latest:sql<number>`row_number() over (partition by ${jobs.conversation} order by ${jobs.queuedAt} desc, ${jobs.id} desc)`.as('latest')})
    .from(jobs).innerJoin(conversations,eq(conversations.id,jobs.conversation))
    .where(and(eq(conversations.venue,'handoff'),sql`not ${frozen}`,isNotNull(jobs.claimedAt),or(isNull(jobs.endedAt),gte(jobs.endedAt,since)),seenJob))
    .as('turns');
  const session=db.select({
    sessions:sql<number>`count(*)`,
    done:sql<number>`coalesce(sum(${turns.state} = 'done'),0)`,
    failed:sql<number>`coalesce(sum(${turns.state} in ('failed','lost')),0)`,
    stopped:sql<number>`coalesce(sum(${turns.state} = 'stopped'),0)`,
    running:sql<number>`coalesce(sum(${turns.state} in ('queued','starting','running')),0)`,
  }).from(turns).where(eq(turns.latest,1)).get();

  const ticket=db.select({closed:sql<number>`count(*)`}).from(tasks)
    .where(and(eq(tasks.status,'closed'),gte(tasks.closedAt,since),scope.tasks(getTableColumns(tasks)))).get();

  // Answered by a person: a standing rule's answer has no one who decided it (apps/approvals.ts).
  const card=db.select({
    answered:sql<number>`coalesce(sum(${approvals.decidedBy} is not null and ${approvals.decidedAt} >= ${since}),0)`,
    pending:sql<number>`coalesce(sum(${approvals.state} = 'pending'),0)`,
  }).from(approvals).where(and(or(eq(approvals.state,'pending'),gte(approvals.decidedAt,since)),scope.approvals(getTableColumns(approvals)))).get();

  return {since,
    pullsOpened:n(pulls?.opened),pullsMerged:n(pulls?.merged),
    reviews:n(review?.reviews),reviewsClear:n(review?.clear),reviewsBlocking:n(review?.blocking),reviewsNone:n(review?.none),
    rulings:n(review?.rulings),rulingsShip:n(review?.ship),rulingsFix:n(review?.fix),
    sessions:n(session?.sessions),sessionsDone:n(session?.done),sessionsFailed:n(session?.failed),sessionsStopped:n(session?.stopped),sessionsRunning:n(session?.running),
    ticketsClosed:n(ticket?.closed),
    approvalsAnswered:n(card?.answered),approvalsPending:n(card?.pending)};
}

export function catchupNumbersFields(db:DataDatabase):GraphQLFieldConfigMap<unknown,{viewer:Viewer}> {
  const int={type:new GraphQLNonNull(GraphQLInt)};
  const names=['pullsOpened','pullsMerged','reviews','reviewsClear','reviewsBlocking','reviewsNone','rulings','rulingsShip','rulingsFix',
    'sessions','sessionsDone','sessionsFailed','sessionsStopped','sessionsRunning','ticketsClosed','approvalsAnswered','approvalsPending'] as const;
  return {catchupNumbers:{
    type:new GraphQLObjectType({name:'CatchupNumbers',fields:{since:{type:new GraphQLNonNull(GraphQLString)},...Object.fromEntries(names.map(name=>[name,int]))}}),
    args:{since:{type:new GraphQLNonNull(GraphQLString)}},
    resolve:(_row,{since},{viewer})=>catchupNumbers(db,viewer,since),
  }};
}
