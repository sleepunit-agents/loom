import { and, asc, eq, isNotNull, lte } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { changeReviewRounds as rounds, inbox, jobs } from '../data/schema.js';
import { commsKeepDays } from '../data/comms-days.js';
import { handoffDeadline, handoffEnvelope } from './handoff-words.js';
import { contractDeadline, openReviewContract } from './review-contract.js';
import type { WordsKey } from './words.js';

export const refereeLines=(answer:string)=>answer.split(/\r?\n/).filter(line=>/\b(?:MUST-FIX|POLISH|WRONG)\b/i.test(line));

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
    if(!held.words && row.ruling && row.conversation){
      const mail=db.select({at:inbox.at,words:inbox.words}).from(inbox).where(and(eq(inbox.source,'handoff'),eq(inbox.sourceId,'review:'+row.conversation),
        eq(inbox.toKind,'agent'),eq(inbox.to,row.agent))).get();
      if(mail){held=mail;legacy=true;}
    }
    let lines:string[]=[];
    if(held.words){
      const deadline=()=>handoffDeadline(held,commsKeepDays(db));
      try{
        if(deadline()>Date.parse(now())){
          const plain=await key.open(Buffer.from(handoffEnvelope(held.words)!.cipher,'base64'));
          if(deadline()>Date.parse(now())){
            retain?.(deadline());
            const parsed:unknown=legacy?refereeLines(plain.slice(plain.indexOf('\n\n',plain.indexOf('\n\n')+2)+2)):JSON.parse(plain);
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
