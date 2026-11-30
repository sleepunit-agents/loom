import { and, asc, eq, gte, isNotNull, lte, or, ne } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { approvals, approvalRecord, changes, changeReviewRounds as rounds, conversations, inbox, jobs, messages, threads } from '../data/schema.js';
import { reviewRequest, reviewThread } from './review-place.js';
import { wordsDeadline } from './retention.js';
import { approvalService } from '../../apps/approvals.js';
import { movedLoopCard } from '../../apps/approval-answer.js';
import { movedPull } from '../../apps/stale-merge-cards.js';
import { mergeTargetFor, parseMergeTarget } from '../../apps/merge-target.js';
import { commsKeepDays } from '../data/comms-days.js';
import { handoffDeadline, handoffEnvelope } from './handoff-words.js';
import { contractDeadline, openReviewContract } from './review-contract.js';
import type { WordsKey } from './words.js';

/** A referee's ruling lines: one finding (`F2: POLISH`, `**F2** MUST-FIX`), or findings that share a ruling named as a run
 * or a list, as its brief allows (`F3 to F9, F12: POLISH`, review-brief.ts), or a ruling with no finding named. */
const FINDING=String.raw`\*{0,2}F\d+\*{0,2}`,RUN=String.raw`${FINDING}(?:\s*(?:to|-|–|—)\s*${FINDING})?`;
const RULING=new RegExp(String.raw`^\s*(?:[-*]\s+)?(?:${RUN}(?:\s*(?:,\s*and|,|and)\s*${RUN})*(?:\s*[:—–-]\s*|\s+))?(?:MUST-FIX|POLISH|WRONG)(?=[\s,:]|$)`);
export const refereeLines=(answer:string)=>answer.split(/\r?\n/).filter(line=>RULING.test(line));

/** Each seat keeps only its own lines. Old referee rounds can still have their answer in the sealed result mail. */
export async function reviewEvidence(db:DataDatabase,key:WordsKey,now:()=>string,change:string,through:number,latestOnly:boolean,retain?:(at:number)=>void,scope?:{member:string|null;agent:string;project:string|null}){
  const rows=db.select({job:rounds.job,step:rounds.step,kind:rounds.kind,seat:rounds.seat,family:rounds.family,ruling:rounds.ruling,
    verdict:rounds.verdict,at:rounds.completedAt,contract:rounds.contract,words:rounds.openFindings,conversation:jobs.conversation,member:jobs.member,project:jobs.project,agent:jobs.agent})
    .from(rounds).innerJoin(jobs,eq(jobs.id,rounds.job)).where(and(eq(rounds.change,change),lte(rounds.step,through),isNotNull(rounds.completedAt)))
    .orderBy(asc(rounds.step),asc(rounds.seat)).all();
  const latest=Math.max(0,...rows.filter(row=>row.kind==='review').map(row=>row.step!));
  const result=[];
  for(const row of rows){
    if(scope&&(row.agent!==scope.agent||row.member!==scope.member||row.project!==scope.project))continue;
    if(latestOnly && row.kind==='review' && row.step!==latest)continue;
    let held={at:row.at!,words:row.words},legacy=false;
    let reply:Pick<typeof messages.$inferSelect,'at'|'words'|'keepUntil'>|undefined;
    if(!held.words && row.ruling && row.conversation){
      const mail=db.select({at:inbox.at,words:inbox.words,thread:inbox.thread,seq:inbox.messageSeq,conversation:inbox.conversation}).from(inbox).where(and(eq(inbox.source,'handoff'),eq(inbox.sourceId,'review:'+row.conversation),
        eq(inbox.toKind,'agent'),eq(inbox.to,row.agent),eq(inbox.fromKind,'agent'),eq(inbox.fromId,row.agent))).get();
      if(mail?.words)held=mail;
      else {
        const child=db.select().from(conversations).where(eq(conversations.id,row.conversation)).get();
        const thread=mail?.thread??(child&&reviewThread(db,child)?.id);
        if(thread)reply=db.select({at:messages.at,words:messages.words,keepUntil:messages.keepUntil}).from(messages)
          .innerJoin(threads,eq(threads.id,messages.thread))
          .where(and(eq(messages.thread,thread),mail?.conversation?eq(threads.conversation,mail.conversation):undefined,eq(messages.kind,'reply'),eq(messages.run,row.job),eq(messages.sender,row.agent),
            eq(messages.clientId,'review:'+row.conversation),
            mail?.seq!=null?eq(messages.seq,mail.seq):undefined)).get();
      }
      legacy=true;
    }
    let lines:string[]=[];
    if(held.words||reply?.words){
      const deadline=()=>reply?wordsDeadline(reply,commsKeepDays(db)):handoffDeadline(held,commsKeepDays(db));
      try{
        if(deadline()>Date.parse(now())){
          const plain=await key.open(reply?.words??Buffer.from(handoffEnvelope(held.words)!.cipher,'base64'));
          if(deadline()>Date.parse(now())){
            retain?.(deadline());
            const parsed:unknown=legacy?refereeLines(plain.split('\n\n').slice(2).join('\n\n')):JSON.parse(plain);
            if(Array.isArray(parsed))lines=parsed.filter((s):s is string=>typeof s==='string');
          }
        }
      }catch{ /* Unreadable or expired evidence leaves the verdict visible. */ }
    }
    const contract=scope?await openReviewContract(db,key,row.contract,now):null;
    if(contract!==null)retain?.(contractDeadline(row.contract,commsKeepDays(db)));
    result.push({contract,step:row.step!,kind:row.kind,seat:row.seat,family:row.family,verdict:row.ruling??row.verdict,lines});
  }
  return result;
}

/** Before ordinary loop approvals had an immutable request marker, their filing still produced a
 * server-authored result in the asking conversation. Prove the job, head, step, destination and
 * time of filing, then check only loom's paragraph before the quoted reviewer's answer. */
export async function legacyLoopCard(db:DataDatabase,key:WordsKey,now:()=>string,card:{
  target:string;conversation:string|null;askedFrom:string;askedAt:string;agent:string;member:string|null;project:string|null;
},step:number,retain:(at:number)=>void):Promise<boolean>{
  const target=parseMergeTarget(card.target);
  if(!target||!card.conversation||card.askedFrom!==card.conversation)return false;
  const seats=db.select({cv:conversations,job:jobs.id}).from(rounds).innerJoin(jobs,eq(jobs.id,rounds.job))
    .innerJoin(conversations,eq(conversations.id,jobs.conversation)).where(and(eq(rounds.change,target.change),eq(rounds.step,step),
      eq(rounds.headCommit,target.head),lte(jobs.endedAt,card.askedAt),gte(rounds.completedAt,card.askedAt))).all();
  for(const {cv,job} of seats){
    const request=reviewRequest(cv);
    if(cv.agent!==card.agent||cv.member!==card.member||cv.project!==card.project||request?.target?.head!==target.head||
      request.target.change!==target.change||request.loop?.step!==step)continue;
    const parent=db.select({id:jobs.id}).from(jobs).where(and(eq(jobs.id,request.parent),eq(jobs.conversation,card.conversation))).get();
    if(!parent)continue;
    const resultId='review:'+cv.id;
    const mail=db.select({at:inbox.at,words:inbox.words}).from(inbox).where(and(eq(inbox.conversation,card.conversation),
      eq(inbox.source,'handoff'),eq(inbox.sourceId,resultId),eq(inbox.toKind,'agent'),eq(inbox.to,cv.agent),eq(inbox.fromKind,'agent'),eq(inbox.fromId,cv.agent))).get();
    const reply=mail?.words?undefined:db.select({at:messages.at,words:messages.words,keepUntil:messages.keepUntil}).from(messages)
      .innerJoin(threads,eq(threads.id,messages.thread)).where(and(eq(threads.conversation,card.conversation),eq(messages.sender,cv.agent),
        eq(messages.kind,'reply'),eq(messages.run,job),eq(messages.clientId,resultId))).get();
    const deadline=()=>mail?.words?handoffDeadline(mail,commsKeepDays(db)):reply?.keepUntil?wordsDeadline(reply,commsKeepDays(db)):-Infinity;
    if(deadline()<=Date.parse(now()))continue;
    try{
      const cipher=mail?.words?Buffer.from(handoffEnvelope(mail.words)!.cipher,'base64'):reply?.words;
      if(!cipher)continue;
      const [,announcement]=(await key.open(cipher)).split('\n\n',2);
      if(deadline()>Date.parse(now())&&announcement?.startsWith('Review loop: ')&&
        (announcement.includes('Loom filed the merge as an approval for an owner')||announcement.includes('Loom filed it as one; its answer comes back here.'))){
        retain(deadline());return true;
      }
    }catch{ /* A result no longer held cannot establish a legacy card. */ }
  }
  return false;
}

/** An older installation kept the loop's filing in sealed mail. Verify that filing before upgrading
 * a withdrawn card's audit trail in the write that admits a new review. */
export async function prepareLegacyReviewRelease(db:DataDatabase,key:WordsKey,now:()=>string,change:string,head:string,step:number){
  const candidates=()=>db.select({card:approvals,moved:movedLoopCard(db).mapWith(Boolean),state:changes.state,number:changes.number}).from(approvals)
    .innerJoin(approvalRecord,and(eq(approvalRecord.approval,approvals.id),eq(approvalRecord.event,'request'),eq(approvalRecord.note,'')))
    .innerJoin(changes,eq(changes.id,change))
    .where(and(eq(approvals.kind,'merge'),eq(approvals.target,mergeTargetFor(change,head)),eq(approvals.state,'withdrawn'),
      or(movedLoopCard(db),ne(changes.headCommit,head),ne(changes.state,'open')))).all();
  for(const {card} of candidates()){
    if(Number(/Review loop step (\d+);/.exec(card.details)?.[1])!==step)continue;
    let expires=Infinity;
    if(!await legacyLoopCard(db,key,now,card,step,at=>{expires=at;}))continue;
    return ()=>{
      const current=candidates().find(row=>row.card.id===card.id);
      if(!current||expires<=Date.parse(now()))return;
      const service=approvalService(db,undefined,now);
      service.retainLoopEvidence(card.id,step);
      if(!current.moved)service.withdraw(card.id,card.agent,movedPull(current.number,current.state));
    };
  }
}
