import {shellCommandRequest, shellCommandSpend} from './apps/shell-command-approval.js';
import {COMMIT,parseMergeTarget} from './apps/merge-target.js';
import {changeAnswers} from './apps/changes-answers.js';
import {requestApprovalWithRules} from './apps/approval-request.js';
/** Work commands for an agent's own credential (a current body, or its terminal), never input-selected actors.
 * Prepared settings/dangerous actions stay with their typed proposal producers. */
import {and,asc,desc,eq,gt,inArray,isNotNull,isNull,lte,ne,or} from 'drizzle-orm';
import {z} from 'zod';
import type {DataDatabase} from './core/data/database.js';
import {approvalRecord,approvals,changes} from './core/data/schema.js';
import {bodyOperationDefaults,type conversationBodyScope} from './core/conversations/body-scope.js';
import {operation,OperationError,type Operations} from './core/operations/index.js';
import {ASKED_FROM_TERMINAL,type approvalService} from './apps/approvals.js';
import {approvalRuleKind,approvalTier,type approvalRulesService} from './apps/approval-rules.js';
import {automaticAllowance,lastApprovalAnswer,LOOP_ALLOWANCE} from './apps/approval-answer.js';
import {addressee,holds,rules as policyRules,workPrincipal,type Viewer} from './policy.js';
import {sharedSharing} from './shared-sharing.js';
import {readsRepository} from './apps/changes.js';
import {MESSAGE_WORDS_MAX} from './core/conversations/words.js';
import {loopMergeRule} from './core/conversations/review-loop.js';
import {requestInstall} from './core/conversations/install-watch.js';
import {jobMemberChain,ownerWoken,watchBodyApproval} from './shared-place-mail.js';
/** The scope approvals.rule names when the review loop, not a standing rule, answers a merge. */
export const LOOP_SCOPE='review-loop';

/** Who is asking, taken from the credential and never from input.
 *  - A body in its conversation: the conversation's labels, and its principal (policy.ts, `workPrincipal`).
 *  - The agent's terminal credential, bound to no job: the agent's own work, in no conversation. */
export function registerSharedWorkBody(operations:Operations,db:DataDatabase,service:ReturnType<typeof approvalService>,rules:ReturnType<typeof approvalRulesService>,current:ReturnType<typeof conversationBodyScope>,hash:(text:string)=>string,
 terminal:(viewer:Viewer)=>Readonly<{agent:string}>|undefined,
 /** Why this caller asks for no approval and uses none, in words for the caller: the body of a job on anybody else's
  * word (shared-place-mail.ts, heldRefusal). An allowed card is an allowance to act, and a standing rule may allow
  * one with no owner looking: neither is a guest's job's to get, to spend or to take away. Reading a rule is left. */
 held:(viewer:Viewer)=>string|undefined=()=>undefined){
 const refuseHeld=(viewer:Viewer)=>{const refused=held(viewer);if(refused)throw new OperationError('denied',refused);};
 // The terminal credential is its agent while the agent is in the household (rule `agentItself`).
 const session=(viewer:Viewer)=>{const own=current(viewer)?undefined:terminal(viewer);return own&&holds(policyRules.agentItself,viewer,{agent:own.agent},sharedSharing(db))?own:undefined;};
 const defaults=bodyOperationDefaults(current,hash,'body-work');
 const common={...defaults,may:(viewer:Viewer)=>!!current(viewer)||!!session(viewer),inputHash:(input:string,identity:Readonly<{actor:Viewer}>)=>{const bound=current(identity.actor);return hash(JSON.stringify(['body-work',bound?.job.id??(session(identity.actor)?'terminal:'+identity.actor.id:undefined),bound?.cv.id,bound?.cv.agent,bound?.cv.project,bound?.cv.member,input]));}};
 operations.register(operation({...defaults,name:'conversation.installAfterMerge',
  input:z.object({number:z.number().int().positive(),head:z.string().regex(COMMIT)}).strict(),output:z.object({watch:z.string(),mergeNotBefore:z.string().nullable()}).strict(),
  run(ctx,input){
   const work=current(ctx.viewer),chain=work&&jobMemberChain(db,work);
   if(!work||!chain||!ownerWoken(db,work.job))throw new OperationError('denied','An owner-started conversation chain is required');
   return requestInstall(db,new Date(ctx.now).toISOString(),work.cv,work.job.id,chain,input.number,input.head);
  },
 }));
 const boundedText=z.string().trim().min(1).max(2000),target=z.object({kind:approvalRuleKind,target:boundedText}).strict();
 const namedRequest = target.extend({
   kind: z.enum(['merge','command']), what: boundedText, why: boundedText, ask: boundedText,
   ifYes: boundedText, ifNo: boundedText, minutes: z.number().int().min(1).max(1440).optional(),
   details: z.string().max(MESSAGE_WORDS_MAX).optional(),
 }).strict();
 const namedSpend = target.extend({id:z.string().min(1)}).strict();
 type Source={own:boolean;agent:string;conversation:string|null;askedFrom:string;actingFor:string;project:string|null;member:string|null;chained:boolean;venue:string|null};
 const source=(viewer:Viewer):Source=>{
  const bound=current(viewer);
  if(bound){const {cv}=bound;return {own:false,agent:cv.agent,conversation:cv.id,askedFrom:cv.id,actingFor:workPrincipal(cv.agent,cv),project:cv.project,member:cv.member,chained:!!jobMemberChain(db,bound),venue:cv.venue};}
  const own=session(viewer);if(!own)throw new OperationError('denied','An agent\'s own credential is required');
  return {own:true,agent:own.agent,conversation:null,askedFrom:ASKED_FROM_TERMINAL,actingFor:workPrincipal(own.agent,undefined),project:null,member:null,chained:false,venue:null};
 };
 // A member's own conversation that belongs to no project (their Boards, and the sessions it hands off) works across
 // the projects that member is in. On that member's chain (shared-place-mail.ts, jobMemberChain) its body holds a merge
 // target in such a project as a project's conversation holds one in its own, and the card carries the change's project,
 // as a terminal's does: never a project the member is not in, so the chain does no more than the member could (t-2466).
 // The cards such a conversation filed so are its own on the chain alone too (`isMine`): off it, it acts on none of them.
 // Only a loom conversation and the sessions it hands off carry a member's chain (wakes.ts, memberChain): a bridge's
 // direct message with a member keeps the project rule it always had, as it can never be on the chain.
 const memberRoams=(context:Source)=>!context.own&&context.project===null&&context.member!==null&&(context.venue==='loom'||context.venue==='handoff');
 const memberReaches=(context:Source,project:string|null):project is string=>{
  if(!memberRoams(context)||project===null||context.member===null)return false;
  const sharing=sharedSharing(db);
  return Object.hasOwn(sharing.projects,project)&&holds(policyRules.project,addressee(context.member),{id:project},sharing);
 };
 const reaches=(context:Source,project:string|null)=>context.chained&&memberReaches(context,project);
 // What a merge target is held to, for a rule read, a card filed and a card spent alike.
 // A repository loom reads (apps/changes.ts, `readsRepository`): in a conversation, this agent's change at
 // that head in the conversation's project, as it always was, which keeps a card's project label true; from
 // a terminal, this agent's own change at that head, whose project the card then carries.
 // A repository loom does not read: there is nothing to hold it to but the target's own words, which name
 // one exact commit. It has no project, so a project's rule never answers for it and its card carries none.
 const merge=(context:Source,kind:string,value:string,open=false):{change?:typeof changes.$inferSelect;project:string|null}=>{
  if(kind!=='merge')return {project:context.project};
  // A member's project-less conversation holds a merge target on that member's chain alone, and there only for a change
  // loom tracks in a project that member is in: off the chain it files and acts on no merge card, and on it, none for a
  // repository loom does not read or a change in no project, which would show nothing the member reaches (t-2466).
  const roaming=memberRoams(context);
  if(roaming&&!context.chained)throw new OperationError('conflict','Merge target is not the current conversation change');
  const target=parseMergeTarget(value);
  if(target&&!readsRepository(db,target.repository)){
   if(roaming)throw new OperationError('conflict','Merge target is not the current conversation change');
   return {project:null};
  }
  const row=target&&db.select().from(changes).where(eq(changes.id,target.change)).get();
  if(!row||row.headCommit!==target!.head||row.agent!==context.agent||!context.own&&(roaming?!reaches(context,row.project):row.project!==context.project)||open&&row.state!=='open')
   throw new OperationError('conflict',context.own?'Merge target is not this agent\'s own open change at that commit':'Merge target is not the current conversation change');
  return {change:row,project:context.own?row.project:context.project??row.project};
 };
 // The cards a caller may act on: a body, its conversation's; a terminal credential, its own agent's merge
 // and command cards filed from no conversation. Never a household change, and never each other's.
 const isMine=(context:Source,row:typeof approvals.$inferSelect)=>row.agent===context.agent&&row.conversation===context.conversation&&row.member===context.member
  &&(context.own?row.askedFrom===ASKED_FROM_TERMINAL&&row.operation===null&&(row.kind==='merge'||row.kind==='command')
   // A member's project-less conversation acts on a merge card on that member's chain alone, whatever project it carries.
   :memberRoams(context)&&row.kind==='merge'?reaches(context,row.project)
   :row.project===context.project||row.project===null||reaches(context,row.project));
 const card=(viewer:Viewer,id:string)=>{
  const context=source(viewer),row=db.select().from(approvals).where(eq(approvals.id,id)).get();
  if(!row||!isMine(context,row))throw new OperationError('denied',context.own?'Approval is not one this agent filed from a terminal':'Approval does not belong to this body conversation');
  return row;
 };
 const belongs=(viewer:Viewer,id:string,checkHead=false)=>{try{if(!current(viewer)&&!session(viewer))return false;const row=card(viewer,id);if(checkHead)merge(source(viewer),row.kind,row.target);return true;}catch{return false;}};
 operations.register(operation({...common,name:'approvals.request',
  input:z.union([shellCommandRequest, namedRequest]),
  output:z.object({id:z.string(),state:z.string()}).strict(),
  may(viewer,input){try{merge(source(viewer),input.kind,input.target,true);return true;}catch{return false;}},
  run(ctx,input){
   refuseHeld(ctx.viewer);
   const context=source(ctx.viewer),binding=merge(context,input.kind,input.target,true);
   const request={...input,agent:context.agent,conversation:context.conversation,askedFrom:context.askedFrom,actingFor:context.actingFor,member:context.member,project:binding.project};
   const bound=current(ctx.viewer),target=input.kind==='merge'?parseMergeTarget(input.target):undefined;
   const loop=target?loopMergeRule(db,bound?.cv,target.change,target.head,!!bound&&ownerWoken(db,bound.job),bound?.job.id):undefined;
   // The same final decision as approvals.rule: once the loop answers, never consult a standing rule.
   const row=loop?service.request(request):requestApprovalWithRules(db,service,rules,request,'literalShell' in input);
   if(loop?.tier==='do'&&binding.change&&target&&context.member&&lastApprovalAnswer(db,context.agent,input.kind,input.target)?.event!=='deny')
    changeAnswers(db,service).answer({change:binding.change.id,head:target.head,approval:row.id,member:context.member,allow:true,basis:LOOP_ALLOWANCE,automatic:true});
   const card=service.get(row.id),state=card.state;
   watchBodyApproval(db,new Date(ctx.now).toISOString(),bound,card);
   if(binding.change&&state==='allowed')ctx.changed('changes',binding.change.id);
   ctx.changed('approvals',row.id);return {id:row.id,state};
  },
 }));
 operations.register(operation({...common,write:false,name:'approvals.rule',input:target,
  output:z.object({tier:approvalTier,scope:z.string().nullable(),person:z.string().nullable()}).strict(),
  // A read: nothing is filed. A project's rule is read with the project `merge` gives the target. For which
  // kinds the agent's own work reads a rule at all is policy's (`rulesPerson`), asked by the rule service.
  run(ctx,input){
   const context=source(ctx.viewer);
   // Held to the same target a card would be: for a repository loom reads, a wrong head, another agent's
   // change or a closed one is refused here as it is at filing, never answered on its words.
   const project=merge(context,input.kind,input.target,true).project;
   const denied=lastApprovalAnswer(db,context.agent,input.kind,input.target)?.event==='deny';
   // The review loop (core/conversations/review-loop.ts, loopMergeRule): for every caller of a pull request with a
   // step in the loop, the loop's answer is final. Its build session or the parent turn holding its end wake may receive `do`: the latest step is CLEAR
   // or referee SHIP on this head, CI green, no migration or approval, and the job woke on an owner's word; `ask` otherwise, and
   // no standing rule is read after it. An owner's deny still answers ask.
   if(input.kind==='merge'){
    const bound=current(ctx.viewer),target=parseMergeTarget(input.target);
    const loop=target?loopMergeRule(db,bound?.cv,target.change,target.head,!!bound&&ownerWoken(db,bound.job),bound?.job.id):undefined;
    if(loop)return {tier:denied?'ask' as const:loop.tier,scope:LOOP_SCOPE,person:null};
   }
   const rule=denied?undefined:rules.resolve({...input,project,actingFor:context.actingFor});
   return {tier:rule?.tier??'ask',scope:rule?.scope??null,person:rule?.person??null};
  },
 }));
 // The cards this caller may act on (`card`), and how each was answered, read from loom's record and never from chat: so
 // what a member's page or a relayed message says of a card is checked against what loom kept (t-2466). A read: an
 // allowance whose time has passed is shown expired, as approvals.get would make it, with nothing written.
 const MINE_PAGE=50;
 const cardState=(row:typeof approvals.$inferSelect,now:number)=>row.state==='allowed'&&row.expiresAt&&Date.parse(row.expiresAt)<=now?'expired' as const:row.state;
 const mineOutput=z.object({id:z.string(),kind:z.string(),target:z.string(),what:z.string(),ask:z.string(),state:z.enum(approvals.state.enumValues),
  askedAt:z.string(),answeredBy:z.string().nullable(),answeredAt:z.string().nullable(),expiresAt:z.string().nullable(),usedAt:z.string().nullable(),overriddenBy:z.string().nullable(),
  record:z.array(z.object({event:z.string(),at:z.string(),note:z.string()}).strict())}).strict();
 operations.register(operation({...common,write:false,name:'approvals.mine',
  input:z.object({id:z.string().min(1).optional(),state:z.enum(approvals.state.enumValues).optional(),limit:z.number().int().min(1).max(50).optional()}).strict()
   .describe('The approval cards this conversation filed (or, from a terminal, this agent filed from one), newest first, with their state, who answered and when, and their record. Give id for one card.'),
  output:z.object({cards:z.array(mineOutput)}).strict(),
  run(ctx,input){
   // The same as acting on a card: a body on anybody else's word reads none (an answer can carry an owner's reason).
   refuseHeld(ctx.viewer);
   const context=source(ctx.viewer);
   const want=input.limit??20;
   let rows:(typeof approvals.$inferSelect)[];
   if(input.id)rows=[card(ctx.viewer,input.id)].filter(row=>!input.state||cardState(row,ctx.now)===input.state);
   else{
    // Bounded: the agent, conversation, member and effective state are asked of the database, and pages are read only
    // until `limit` of them are the caller's (isMine), so a long-lived conversation's history is never loaded whole.
    const at=new Date(ctx.now).toISOString();
    const lapsed=and(eq(approvals.state,'allowed'),isNotNull(approvals.expiresAt),lte(approvals.expiresAt,at));
    const state=input.state===undefined?undefined:input.state==='expired'?or(eq(approvals.state,'expired'),lapsed)
     :input.state==='allowed'?and(eq(approvals.state,'allowed'),or(isNull(approvals.expiresAt),gt(approvals.expiresAt,at))):eq(approvals.state,input.state);
    // As much of isMine as the database can judge, so no page is read whole only to be dropped: a terminal's own
    // cards; off the chain, a roaming conversation's cards that are no merge card and carry no project; and any other
    // conversation's cards in its project or none. Only the member's reach of a project (`reaches`) is left to isMine.
    const own=context.own?and(eq(approvals.askedFrom,ASKED_FROM_TERMINAL),isNull(approvals.operation),inArray(approvals.kind,['merge','command']))
     :memberRoams(context)?(context.chained?undefined:and(ne(approvals.kind,'merge'),isNull(approvals.project)))
     :or(isNull(approvals.project),context.project===null?undefined:eq(approvals.project,context.project));
    const where=and(eq(approvals.agent,context.agent),context.conversation===null?isNull(approvals.conversation):eq(approvals.conversation,context.conversation),
     context.member===null?isNull(approvals.member):eq(approvals.member,context.member),own,state);
    rows=[];
    for(let offset=0;rows.length<want;offset+=MINE_PAGE){
     const page=db.select().from(approvals).where(where).orderBy(desc(approvals.askedAt),desc(approvals.id)).limit(MINE_PAGE).offset(offset).all();
     for(const row of page)if(rows.length<want&&isMine(context,row))rows.push(row);
     if(page.length<MINE_PAGE)break;
    }
   }
   const cards=rows.map(row=>({row,state:cardState(row,ctx.now)}));
   // A card a later denial overrode was answered by that denial: who gave it and when, as approvalWake reads it (wakes.ts),
   // never the allowance it overrode.
   const decision=(row:typeof approvals.$inferSelect)=>row.overriddenBy?db.select({decidedBy:approvals.decidedBy,decidedAt:approvals.decidedAt}).from(approvals).where(eq(approvals.id,row.overriddenBy)).get()??{decidedBy:null,decidedAt:null}:row;
   return {cards:cards.map(({row,state})=>({id:row.id,kind:row.kind,target:row.target,what:row.what,ask:row.ask,state,askedAt:row.askedAt,
    answeredBy:decision(row).decidedBy,answeredAt:decision(row).decidedAt,expiresAt:row.expiresAt,usedAt:row.usedAt,overriddenBy:row.overriddenBy,
    record:db.select({event:approvalRecord.event,at:approvalRecord.at,note:approvalRecord.note}).from(approvalRecord).where(eq(approvalRecord.approval,row.id)).orderBy(asc(approvalRecord.seq)).all()}))};
  },
 }));
 operations.register(operation({...common,name:'approvals.report',input:z.object({id:z.string().min(1),what:boundedText}).strict(),output:z.object({id:z.string(),reported:z.literal(true)}).strict(),
  may:(viewer,input)=>belongs(viewer,input.id),
  run(ctx,input){refuseHeld(ctx.viewer);const row=card(ctx.viewer,input.id);service.reportUsed(row.id,row.agent,input.what);ctx.changed('approvals',row.id);return {id:row.id,reported:true as const};},
 }));
 operations.register(operation({...common,name:'approvals.withdraw',input:z.object({id:z.string().min(1)}).strict(),output:z.object({id:z.string(),state:z.literal('withdrawn')}).strict(),
  may:(viewer,input)=>belongs(viewer,input.id),
  run(ctx,input){refuseHeld(ctx.viewer);const row=card(ctx.viewer,input.id);service.withdraw(row.id,row.agent);ctx.changed('approvals',row.id);return {id:row.id,state:'withdrawn' as const};},
 }));
 operations.register(operation({...common,name:'approvals.use',input:z.union([shellCommandSpend, namedSpend]),output:z.object({id:z.string(),used:z.boolean()}).strict(),
  may:(viewer,input)=>belongs(viewer,input.id,true),
  // A body that is refused this door for its job's word writes nothing on the card, an audit line included.
  rejected(viewer,input,failure){if(held(viewer))return;if(failure.code==='denied'&&belongs(viewer,input.id)&&!belongs(viewer,input.id,true)){const row=card(viewer,input.id);service.refuseUse(row.id,row.agent,'Cached merge target no longer matches');}},
  run(ctx,input){
   refuseHeld(ctx.viewer);const row=card(ctx.viewer,input.id);
   const bound=current(ctx.viewer),target=row.kind==='merge'?parseMergeTarget(row.target):undefined;
   const loop=target?loopMergeRule(db,bound?.cv,target.change,target.head,!!bound&&ownerWoken(db,bound.job),bound?.job.id):undefined;
   const answer=loop?service.record(row.id).filter(event=>event.event==='allow').at(-1):undefined;
   // A cached automatic allowance is not an owner's override of a newer loop state.
   if(loop?.tier==='ask'&&answer&&automaticAllowance(row)){
    service.refuseUse(row.id,row.agent,loop.reason??'The review loop no longer permits this merge');
    ctx.changed('approvals',row.id);return {id:row.id,used:false};
   }
   const result=service.use(row.id,row.agent,input.kind,input.target,'literalShell' in input);ctx.changed('approvals',row.id);return {id:row.id,used:result.ok};
  },
 }));
}
