import { legacyLoopCard,reviewEvidence } from '../../core/conversations/review-evidence.js';
import { parseMergeTarget } from '../../apps/merge-target.js';
import { loopStopRecord } from '../../apps/approval-answer.js';
import { workAnswersAllowed } from '../../shared-work-access.js';
import { keepReadUntil } from '../../core/data/read-lease.js';
import { commsKeepDays } from '../../core/data/comms-days.js';
import { contractDeadline, openReviewContract } from '../../core/conversations/review-contract.js';
import type { WordsKey } from '../../core/conversations/words.js';
import { familyOf } from '../../core/conversations/review-loop.js';
import { and, desc, eq, getTableColumns, like, lt, or } from 'drizzle-orm';
import { GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString, type GraphQLFieldConfigMap } from 'graphql/index.js';
import { changeReviewStore } from '../../apps/change-reviews.js';
import type { DataDatabase } from '../../core/data/database.js';
import { changes, changeTasks, githubReviews, approvals, approvalRecord, changeReviewRounds as rounds, jobs } from '../../core/data/schema.js';
import type { Viewer } from '../../policy.js';
import { sqlVisibility } from '../../policy-sql.js';

export function changeReviewFields(db: DataDatabase, words?: { key: WordsKey; now: () => string }): GraphQLFieldConfigMap<unknown, { viewer: Viewer }> {
  const text = new GraphQLNonNull(GraphQLString);
  const reviewRoundType = new GraphQLObjectType({ name: 'ChangeReviewRound', fields: {
    change: { type: text }, job: { type: text }, headCommit: { type: text }, tier: { type: text },
    round: { type: new GraphQLNonNull(GraphQLInt) }, requestedAt: { type: text },
    completedAt: { type: GraphQLString }, verdict: { type: GraphQLString }, findings: { type: GraphQLString },
    // The session that reviewed it: a frozen review's handoff conversation (conversation.review). Null for a cold review.
    conversation: { type: GraphQLString },
    // The review loop's record of the round (core/conversations/review-loop.ts): review or referee, its step and seat, the
    // author's and the reviewer's model family, the findings loom counted by severity, and a referee's SHIP or FIX.
    kind: { type: text }, step: { type: GraphQLInt }, seat: { type: GraphQLInt },
    authorFamily: { type: GraphQLString }, family: { type: GraphQLString },
    critical: { type: GraphQLInt }, major: { type: GraphQLInt }, minor: { type: GraphQLInt }, nit: { type: GraphQLInt },
    ruling: { type: GraphQLString },
    contract: { type: GraphQLString, async resolve(row, _args, context) {
      const { viewer } = context;
      if (!words) return null;
      const opened = await openReviewContract(db, words.key, row.contract, words.now);
      // Opening private words yields: recheck both the change and job policy and the retained cell afterwards.
      const scope = sqlVisibility(viewer, ['changes', 'jobs']);
      const current = db.select({ contract: rounds.contract }).from(rounds).innerJoin(changes, eq(changes.id, rounds.change))
        .innerJoin(jobs, eq(jobs.id, rounds.job)).where(and(eq(rounds.job, row.job), scope.changes(getTableColumns(changes)), scope.jobs(getTableColumns(jobs)))).get();
      if (opened !== null) keepReadUntil(context, contractDeadline(row.contract, commsKeepDays(db)));
      return current?.contract === row.contract ? opened : null;
    } },
  } });
  const store = changeReviewStore(db);
  const submitted = new GraphQLObjectType({name:'SubmittedGithubReview',fields:{
    id:{type:text}, change:{type:text}, login:{type:GraphQLString}, submittedAt:{type:text},
    state:{type:text}, headCommit:{type:GraphQLString}, body:{type:text}, url:{type:text},
  }});
  const evidenceCard=new GraphQLObjectType({name:'LoopApprovalEvidence',fields:{approval:{type:text},words:{type:text}}});
  return { loopApprovalEvidence:{
    type:new GraphQLList(new GraphQLNonNull(evidenceCard)),args:{approval:{type:GraphQLString},change:{type:GraphQLString}},
    async resolve(_,args,context){
      const {viewer}=context;
      const cards=()=>{
        if(!workAnswersAllowed(db,viewer)||Boolean(args.approval)===Boolean(args.change))return [];
        const scope=sqlVisibility(viewer,['approvals']);
        return db.select({id:approvals.id,target:approvals.target,note:approvalRecord.note,details:approvals.details,conversation:approvals.conversation,askedFrom:approvals.askedFrom,askedAt:approvals.askedAt,agent:approvals.agent,member:approvals.member,project:approvals.project}).from(approvals)
          .innerJoin(approvalRecord,and(eq(approvalRecord.approval,approvals.id),eq(approvalRecord.event,'request')))
          .where(and(eq(approvals.kind,'merge'),args.approval?eq(approvals.id,args.approval):like(approvals.target,args.change+'@%'),
            scope.approvals(getTableColumns(approvals)))).all().flatMap(card=>{
            const change=parseMergeTarget(card.target)?.change;
            const legacy=card.note==='';
            const step=legacy||card.note===loopStopRecord?/Review loop step (\d+);/.exec(card.details)?.[1]:/^Review loop evidence through step (\d+)$/.exec(card.note)?.[1];
            return change&&step&&(!args.change||change===args.change)?[{...card,legacy,change,step:Number(step)}]:[];
          });
      };
      const result:{approval:string;words:string}[]=[];
      for(const card of cards().sort((a,b)=>b.step-a.step)){
        if(!words)break;
        let expiry=Infinity;
        if(card.legacy&&!await legacyLoopCard(db,words.key,words.now,card,card.step,at=>{expiry=Math.min(expiry,at);}))continue;
        if(result.some(row=>row.approval===card.id))continue;
        const rows=await reviewEvidence(db,words.key,words.now,card.change,card.step,true,at=>{expiry=Math.min(expiry,at);});
        if(expiry<=Date.parse(words.now())||!cards().some(c=>c.id===card.id&&c.step===card.step))continue;
        if(Number.isFinite(expiry))keepReadUntil(context,expiry);
        result.push({approval:card.id,words:rows.map(r=>['Step '+r.step+' · '+r.kind+' · '+(r.family??'unknown family')+' · '+(r.verdict??'no verdict'),...r.lines].join('\n')).join('\n\n')});
      }
      return result;
    },
  }, taskGithubReviews:{
    type:new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(submitted))),
    args:{task:{type:text},beforeAt:{type:GraphQLString},beforeId:{type:GraphQLString}},
    resolve(_,args,{viewer}){
      const scope=sqlVisibility(viewer,['changeTasks']);
      const cursor=args.beforeAt && args.beforeId
        ? or(lt(githubReviews.submittedAt,args.beforeAt),and(eq(githubReviews.submittedAt,args.beforeAt),lt(githubReviews.id,args.beforeId)))
        : undefined;
      return db.select(getTableColumns(githubReviews)).from(changeTasks)
        .innerJoin(githubReviews,eq(changeTasks.change,githubReviews.change))
        .where(and(eq(changeTasks.task,args.task),scope.changeTasks(getTableColumns(changeTasks)),cursor))
        .orderBy(desc(githubReviews.submittedAt),desc(githubReviews.id)).limit(31).all();
    },
  }, changeReviewHistory: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(reviewRoundType))),
    args: { change: { type: text } },
    resolve: (_source, args, { viewer }) => {
      const scope = sqlVisibility(viewer, ['changes', 'jobs']);
      return store.history(args.change, { change: scope.changes(getTableColumns(changes)), job: scope.jobs(getTableColumns(jobs)) });
    },
  }, taskReviewHistory: {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(reviewRoundType))),
    args: { task: { type: text } },
    resolve: (_source, args, { viewer }) => {
      const scope = sqlVisibility(viewer, ['changeTasks', 'jobs']);
      // The link policy checks both endpoints; review findings also belong to the review job.
      return db.select({ ...getTableColumns(rounds), conversation: jobs.conversation, placedHarness: jobs.harness }).from(changeTasks)
        .innerJoin(rounds, eq(rounds.change, changeTasks.change))
        .innerJoin(jobs, eq(jobs.id, rounds.job))
        .where(and(eq(changeTasks.task, args.task), scope.changeTasks(getTableColumns(changeTasks)), scope.jobs(getTableColumns(jobs))))
        .orderBy(rounds.requestedAt, rounds.job).all().map(({ placedHarness, ...row }) => ({ ...row, family: row.family ?? familyOf(placedHarness) }));
    },
  } };
}
