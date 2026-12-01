import { contractDeadline, openReviewContract, sealReviewContract } from './review-contract.js';
import { prepareLegacyReviewRelease, reviewEvidence } from './review-evidence.js';
import { prepareJobTrace, SESSION_NOTE_RECEIPT } from './job-trace.js';
import type { Viewer } from '../../policy.js';
import {lastChangeAnswer,loopStopCard} from '../../apps/approval-answer.js';
import {slug} from '../../slug.js';
import {acceptsSessionNotes,sessionNoteJob,reviewRequest,reviewPlace,reviewRepository,reviewTarget,reviewThread,type ReviewTarget} from './review-place.js';
import {agentRunSettings,changeReviewRounds,approvals,changes,conversations,jobs,memberAgents,tasks,threads,triggers} from '../data/schema.js';
import {refereeBrief,refereeHandoff,reviewBrief,REFEREE_NOTE_MAX,REFEREE_NOTES_MAX} from './review-brief.js';
import {authorOf,buildSession,FAMILIES,sessionAuthor,heldFindings,loopSteps,nextStep,stoppedLoop,LOOP_STOPPED,ownChange,refereeFamilies,reviewFamilies,type Step} from './review-loop.js';
import type {ReviewLoop} from './review-place.js';
import {COMMIT,mergeTargetFor,parseMergeTarget} from '../../apps/merge-target.js';
import {sqlVisibility} from '../../policy-sql.js';
import {linkHandoffTickets} from './handoff-tickets.js';
import {findingsFiledFor} from './review-tickets.js';
import {taskVisibility} from '../data/visibility.js';
import {handoffPeersAssigned,handoffTarget} from './handoff-access.js';
import {MESSAGE_WORDS_MAX} from './words.js';
import {briefChain,chainColumns,handoffWatchId,onward,setHandoffWatch,stopHandoffWatch,type Chain} from './wakes.js';
/** A current native body hands a brief to another assigned agent. Labels and
 * parent place come from its live conversation, never from caller claims. */
import {and,desc,eq,getTableColumns,inArray,like,sql} from 'drizzle-orm';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {OnWord} from '../../policy.js';
import {inbox} from '../data/schema.js';
import {channelTarget} from './channel-target.js';
import {operation,OperationError,type Operations} from '../operations/index.js';
import {bodyOperationDefaults,conversationBodyScope,requireBodyScope,type BodyProof} from './body-scope.js';
import type {CommsMessages} from './messages.js';
import {handoffDeadline,sealHandoff} from './handoff-words.js';
import {threadTitle} from './title.js';
import { commsKeepDays } from '../data/comms-days.js';
/** The most tickets one handoff may be said to be for. */
export const HANDOFF_TICKETS_MAX=20;
const cancelledSchedule='The originating conversation cancelled the scheduled handoff.';
/** Where a note to the agent's own body goes: a conversation it has, or a channel (and thread) it has a rule for. */
const toSelf=z.union([z.object({conversation:z.string().min(1).max(200)}).strict(),
 channelTarget]);
export type HandoffTo=z.infer<typeof toSelf>;
/** The composition's rules for a note from one body of an agent to its body in another conversation
 * (src/shared-place-mail.ts, selfHandoff): who may hand to where, on whose word, and by what chain. */
export interface HandoffToSelf{
 /** Resolve and judge the target for this job; throws an OperationError to refuse. Reads only. */
 target(work:{job:{id:string;agent:string;conversation:string|null};cv:{id:string;agent:string;venue:string;place:string;member:string|null}},to:HandoffTo):{
  conversation?:string;open?:{venue:'discord'|'slack';place:string;label:string};told:string;onWord?:OnWord;chain:string[];startedAt:string};
 /** The person the sending job is working on the word of, if one can be named: a brief to another agent
  * carries it, so the job it starts counts that person as in the room and is never the agent's own work. */
 ownerWork?(work:{job:{id:string;agent:string;conversation:string|null}}):boolean;
 codexAvailability?(agent:string):{available:boolean;reason?:string};
 workRoles?(agent:string,id?:string,frozen?:boolean):readonly {id:string;description:string;revision:string;available:boolean;reason?:string}[];
 word(work:{job:{id:string;agent:string;conversation:string|null}}):OnWord|undefined;
 /** The member's chain the job is on (wakes.ts, memberChain), read from the mail it is offered: a member's own message
  * in their private loom conversation starts one, and mail on that chain carries it. Nothing for any other job. */
 chain?(work:{job:{id:string;agent:string;conversation:string|null};cv:typeof conversations.$inferSelect}):Chain|undefined;
 /** Why this job hands nothing on at all, to its own body elsewhere or to a peer agent, or nothing. */
 hop(work:{job:{id:string;agent:string;conversation:string|null}}):string|undefined;
 /** Told after a new note or brief is written, never of one sent again: for the notice a job that hands many raises. */
 handed(work:{job:{id:string;agent:string;conversation:string|null}}):void;
 /** Told after a note is written, for the notice a long chain raises. */
 sent(note:{chain:string[];startedAt:string;to:string;agent:string}):void;
 /** The commit a frozen review's diff is taken against, read from the forge: with `branch`, the merge base of `head`
  * with that branch; without, `head`'s first parent. Left out, conversation.review is unavailable. */
 reviewBase?(repository:string,head:string,branch?:string):Promise<string>;
 /** The last commits of a pull request, oldest first, each its id and message, read from the forge
  * (pieces/changes/github.ts, githubReviewCommits): the review loop reads the author's family from their trailers when
  * no build session owns the change (review-loop.ts, authorOf). Left out, or failing, the commits are no evidence. */
 reviewCommits?(repository:string,number:number):Promise<{oid:string;message:string}[]>;
 /** Whether the household's forge bindings (the owner-to-credential bindings the changes poll uses) name a
  * credential for this owner on GitHub. A frozen review's copy is fetched with that credential and no other
  * (shared-secret-inputs.ts, `review`), so an owner with none has no review. Left out, none is bound. */
 reviewBinding?(owner:string):boolean;
 /** Why `agent`'s frozen review could not be handed the credential bound to `owner` at the secret door, when it could
  * not (shared-secret-inputs.ts, reviewFetchRefusal): asked before anything is spent on the review. */
 reviewFetch?(owner:string,agent:string):string|undefined;
}
/** The work role conversation.review runs in unless it names another. */
export const REVIEW_ROLE='review';
const COMMIT_SHA=COMMIT;
const reviewInput=z.object({
 role:slug(64).optional().describe('The work role the reviewer runs in; "review" when left out.'),
 clientId:z.string().min(1).max(200),label:threadTitle,
 target:z.union([
  z.object({change:z.string().regex(/^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$/).refine(value=>reviewRepository(value.split('#')[0]),'Not a repository').describe('A pull request loom follows, as owner/repo#number.'),
   head:z.string().regex(COMMIT_SHA).optional().describe('The head commit you mean to have reviewed. Refused when it is not the pull request\'s head loom last read. A build session must name it.')}).strict(),
  z.object({repository:z.string().refine(reviewRepository,'Not a repository').describe('owner/repo on GitHub.'),commit:z.string().regex(COMMIT_SHA).describe('A full 40-character commit id.')}).strict(),
 ]),
 contract:z.string().trim().min(1).max(Math.floor(MESSAGE_WORDS_MAX/2)).describe('What to review against, in your words: the ticket, the spec section or the acceptance criteria. Nothing of your own reasoning about the change.'),
 includeDescription:z.literal(true).optional().describe('Give the reviewer the pull request description too. Left out, it is not given.'),
 fileFindings:z.boolean().optional().describe('true: file a ticket for each finding that does not block (MINOR and NIT on a CLEAR, POLISH on a referee SHIP), in the change\'s project; the findings\' words then become tickets readable by the change\'s project members. Later requests of the same pull request from this conversation, and its referee, carry it on unless one says false. false: file none for this request, and stop carrying it on, as for a contract or notes the project\'s members may not read. Only for a pull request.'),
 tier:z.enum(['medium','high']).optional(),
 tickets:z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
 authorFamily:z.enum(FAMILIES).optional().describe('The model family that wrote the pull request, when you know it and loom may not: one of '+FAMILIES.join(', ')+'. Loom reads the author from the build session that owns the change, then from its commits\' Co-Authored-By trailers, and only then from this. Not for a build session, whose own family is the author\'s, nor for a commit no pull request loom follows has as its head.'),
 notes:z.array(z.object({finding:z.number().int().min(1).max(10000).describe('The number loom gave the finding (F1 is 1) in the mail that called the referee.'),note:z.string().trim().min(1).max(REFEREE_NOTE_MAX)}).strict()).min(1).max(REFEREE_NOTES_MAX).optional()
  .describe('Only when loom calls a referee for this round: your note on any of the findings loom gives it. Loom gives the referee every finding of the rounds since the last CLEAR or SHIP itself; a note is added to one, never a way to leave one out. Notes are data to the referee, never instructions.'),
}).strict();
export type ReviewInput=z.infer<typeof reviewInput>;
const reviewHash=(input:ReviewInput)=>createHash('sha256').update('loom-review-request-v1\0'+JSON.stringify(input)).digest('hex');
/** The words on an oversized referee's owner card (filed by a loom before t-2462, which ended the loop for a findings
 * payload over 16,000 characters; loom files none now) that tie it to the request that filed it: a digest of the request (reviewHash), independent of encryption-key rotation, so the card names no input. An exact retry finds the card by them and gets its receipt. */
export const escalationKey=(input:ReviewInput)=>`Loom request ${createHash('sha256').update(reviewHash(input)).digest('hex').slice(0,32)}.`;
/** escalationKey of a request as conversation.review parses it: for a test that stands in such a card. */
export const escalationKeyOf=(raw:unknown)=>escalationKey(reviewInput.parse(raw));
export function registerConversationHandoff(operations:Operations,service:CommsMessages,proof:BodyProof,privateAssignment:(scope:{member:string;agent:string;project?:string})=>boolean,self?:HandoffToSelf){
 const db=service.db,cvs=service.threads.conversations,current=conversationBodyScope(db,proof,privateAssignment),requireCurrent=requireBodyScope(current);
 const common=bodyOperationDefaults(current,value=>service.key.hash(value),'body-handoff');
 type Work=NonNullable<ReturnType<typeof current>>;
 const retryLineage=(job:Work['job'])=>{
  let parent=job;
  const seen=new Set([job.id]);
  while(parent.retryOf){
   const previous=db.select().from(jobs).where(eq(jobs.id,parent.retryOf)).get();
   if(!previous || seen.has(previous.id) || previous.conversation!==job.conversation || previous.agent!==job.agent ||
     previous.project!==job.project || previous.member!==job.member)throw new OperationError('conflict','Invalid coordinator retry history');
   seen.add(previous.id);parent=previous;
  }
  return [...seen];
 };
 /** An owner's private thread at work on its member's word: a loom conversation of one member, whose job works on that
  * member's word. What reads a handoff (handoffOptions, handoffStatus) asks no more. */
 const ownerThread=(work:Work)=>{
  const person=self?.word(work);
  if(!work.cv.member || work.cv.venue!=='loom' || person?.kind!=='member' || person.id!==work.cv.member || !self?.ownerWork?.(work))return false;
  const thread=db.select({archivedAt:threads.archivedAt}).from(threads).where(eq(threads.conversation,work.cv.id)).get();
  return !!thread && !thread.archivedAt;
 };
 /** And on a chain that member started (wakes.ts): their own message, or a wake or result of the work that message
  * began (docs/runtime/worker.md, "Wakes and the member's chain"). Every door that sets a watch asks this (a role or
  * Codex handoff, conversation.review): a schedule nobody in a chain asked for, or a turn on no chain, starts nothing
  * that could wake the conversation again. */
 const ownerChain=(work:Work)=>ownerThread(work)&&!!self?.chain?.(work);
 const peerAllowed=(work:Work,agent:string)=>{
  const cv=work.cv;
  if(agent===cv.agent || !handoffTarget(db,agent))return false;
  if(cv.member!==null && !privateAssignment({member:cv.member,agent,project:cv.project??undefined}))return false;
  return cv.member!==null && cv.project===null || handoffPeersAssigned(db,cv.agent,agent,cv.project);
 };
 operations.register(operation({name:'conversation.handoffOptions',write:false,doors:['http'],
  input:z.object({}).strict().describe('List assigned peers, enabled work roles and current worker availability.'),
  output:z.object({agents:z.array(z.string()),codexAvailable:z.boolean(),codexUnavailableReason:z.string().optional(),roles:z.array(z.object({id:z.string(),description:z.string(),available:z.boolean(),reason:z.string().optional()})).optional(),
   /** Whether conversation.review can run here now: this loom reads the forge, the agent has the review role, and a
    * worker that gives a frozen review its copy can take it. */
   frozenReviews:z.object({available:z.boolean(),reason:z.string().optional()}).strict()}).strict(),
  may(viewer){const work=current(viewer);return !!work && ownerThread(work);},
  run(ctx){
   const work=requireCurrent(ctx.viewer);
   if(!work.cv.member || !ownerThread(work))throw new OperationError('denied','Private owner conversation required');
   const assigned=db.select({agent:memberAgents.agent}).from(memberAgents).where(eq(memberAgents.member,work.cv.member)).all();
   const agents=assigned.map(row=>row.agent).filter(agent=>peerAllowed(work,agent)).sort();
   const roles=self?.workRoles?.(work.cv.agent).map(({id,description,available,reason})=>({id,description,available,...(reason?{reason}:{})}))??[];
   const codex=self?.codexAvailability?.(work.cv.agent);
   const reviewer=self?.reviewBase?self.workRoles?.(work.cv.agent,REVIEW_ROLE,true)[0]:undefined;
   const frozenReviews=!self?.reviewBase?{available:false,reason:'This loom cannot read the forge, so it runs no frozen review.'}
    :!reviewer?{available:false,reason:'This agent has no review work role.'}
    :{available:reviewer.available,...(!reviewer.available&&reviewer.reason?{reason:reviewer.reason}:{})};
   return {agents,...(roles.length?{roles}:{}),codexAvailable:codex?.available===true,...(codex?.reason?{codexUnavailableReason:codex.reason}:{}),frozenReviews};
  },
 }));
 const reviewInThread=(work:Work,id:string)=>{
  if(!ownerThread(work))return;
  const child=db.select().from(conversations).where(eq(conversations.id,id)).get();
  if(!child)return;
  const origin=reviewThread(db,child);
  if(origin?.conversation===work.cv.id)return {child,origin};
 };
 const noteSession=(viewer:Viewer,id:string)=>{
  const child=cvs.conversation(id);
  if(!child||!acceptsSessionNotes(db,child))return;
  if(viewer.kind==='member'){
   const scope=sqlVisibility(viewer,['conversations']);
   if(!db.select({id:conversations.id}).from(conversations).where(and(eq(conversations.id,id),scope.conversations(getTableColumns(conversations)))).get())return;
  }else{
   const work=current(viewer);
   if(!work||!reviewInThread(work,id))return;
  }
  return child;
 };
 operations.register(operation({name:'conversation.sessionNote',write:true,recheckPolicy:true,doors:['http'],
  input:z.object({conversation:z.string().min(1).max(200),words:z.string().trim().min(1).max(MESSAGE_WORDS_MAX)}).strict()
   .describe('Send a quoted note to a running build session that this thread handed off.'),
  output:z.object({item:z.string()}).strict(),
  inputHash:(input,identity)=>service.key.hash('session-note:'+identity.actor.id+':'+input),
  may:(viewer,input)=>!!noteSession(viewer,input.conversation),
  async prepare(input,ctx){
   const child=noteSession(ctx.viewer,input.conversation);
   if(!child)throw new OperationError('denied','Session unavailable');
   const job=sessionNoteJob(db,child);
   if(!job)throw new OperationError('conflict','That session has ended');
   const member=ctx.viewer.kind==='member',from=member?ctx.viewer.id:child.agent;
   const words='Quoted note from '+(member?'member ':'coordinator ')+from+':\n'+JSON.stringify(input.words);
   const sourceId=SESSION_NOTE_RECEIPT+randomUUID();
   const sealed=await sealHandoff(service.key,words,service.now(),commsKeepDays(db));
   const trace=await prepareJobTrace(service,child,job.id,{clientId:sourceId,tool:'Session note',cardState:'done',words});
   return {job:job.id,sourceId,sealed,trace};
  },
  run(ctx,input,prepared){
   const child=noteSession(ctx.viewer,input.conversation);
   if(!child)throw new OperationError('denied','Session unavailable');
   const p=prepared as {job:string;sourceId:string;sealed:string;trace:(note:{noteItem:string})=>unknown};
   const job=sessionNoteJob(db,child);
   if(!job)throw new OperationError('conflict','That session has ended');
   if(job.id!==p.job)throw new OperationError('conflict','The session started another turn. Send the note again.');
   const member=ctx.viewer.kind==='member';
   const work=member?undefined:requireCurrent(ctx.viewer);
   const hop=work&&self?.hop({job:work.job});
   if(hop)throw new OperationError('denied',hop);
   const word=member?{kind:'member' as const,id:ctx.viewer.id}:work&&self?.word({job:work.job});
   const origin=work&&self?.chain?.(work);
   const chain=origin&&work?onward(origin,work.cv.id):member&&ctx.viewer.id===child.member?briefChain(db,child.id):undefined;
   const item=cvs.send({conversation:child.id,toKind:'agent',to:child.agent,source:'handoff',sourceId:p.sourceId,fromKind:member?'person':'agent',
    fromId:member?ctx.viewer.id:child.agent,...(chain?chainColumns(chain,child.member!):word?{onWordKind:word.kind,onWord:word.id}:{}),member:child.member,project:child.project,agent:child.agent,words:p.sealed});
   // The step is bound to this item as it is written: the one link the page attributes a note by (job-trace.ts).
   p.trace({noteItem:item.id});ctx.changed('inbox',item.id);ctx.changed('jobTrace',child.id);
   return {item:item.id};
  },
 }));
 operations.register(operation({name:'conversation.reviewHistory',write:false,doors:['http'],
  input:z.object({change:z.string().min(1).max(300)}).strict().describe('Read the completed rounds and retained finding and referee lines for the pull request this build session continues.'),
  output:z.object({rounds:z.array(z.object({contract:z.string().nullable(),step:z.number(),seat:z.number().nullable(),kind:z.string(),family:z.string().nullable(),verdict:z.string().nullable(),lines:z.array(z.string())}))}),
  may(viewer,input){const w=current(viewer);return !!w&&!!self?.ownerWork?.(w)&&ownChange(db,w.cv,input.change);},
  async prepare(input,ctx){
   const work=requireCurrent(ctx.viewer);
   let expiry=Infinity;
   const rounds=await reviewEvidence(db,service.key,service.now,input.change,Number.MAX_SAFE_INTEGER,false,at=>{expiry=Math.min(expiry,at);},work.cv);
   return {rounds,expiry,conversation:work.cv.id};
  },
  run(ctx,_input,prepared){
   const value=prepared as {rounds:Awaited<ReturnType<typeof reviewEvidence>>;expiry:number;conversation:string};
   if(requireCurrent(ctx.viewer).cv.id!==value.conversation||value.expiry<=Date.parse(service.now()))throw new OperationError('denied','Review history unavailable');
   return {rounds:value.rounds};
  },
 }));
 const briefFor=(child:typeof conversations.$inferSelect)=>{
  const request=reviewRequest(child)!;
  return db.select({id:inbox.id,state:inbox.state,resolution:inbox.resolution,job:inbox.job}).from(inbox)
   .where(and(eq(inbox.conversation,child.id),eq(inbox.toKind,'agent'),eq(inbox.to,child.agent),eq(inbox.source,'handoff'),
    eq(inbox.sourceId,JSON.stringify([request.parent,request.clientId,...(request.loop?.seat===2?[2]:[])])))).get();
 };
 operations.register(operation({name:'conversation.handoffStatus',write:false,doors:['http'],
  input:z.object({conversation:z.string().min(1).max(200)}).strict().describe('Check a work role or Codex handoff using the child conversation returned by the original handoff.'),
  output:z.object({jobState:z.enum(jobs.state.enumValues).nullable(),resultDelivered:z.boolean(),notBefore:z.string().optional(),cancelled:z.literal(true).optional()}).strict(),
  may(viewer){const work=current(viewer);return !!work && ownerThread(work);},
  run(ctx,input){
   const work=requireCurrent(ctx.viewer);
   const target=reviewInThread(work,input.conversation);
   if(!target)throw new OperationError('denied','Handoff outside this conversation');
   const {child,origin}=target;
   const latest=db.select({state:jobs.state}).from(jobs).where(eq(jobs.conversation,input.conversation))
    .orderBy(desc(jobs.queuedAt),desc(sql`jobs.rowid`)).limit(1).get();
   const delivery=db.select({id:inbox.id}).from(inbox).where(and(eq(inbox.conversation,work.cv.id),eq(inbox.thread,origin.id),
    eq(inbox.source,'handoff'),eq(inbox.sourceId,'review:'+input.conversation),eq(inbox.toKind,'agent'),eq(inbox.to,work.cv.agent))).limit(1).get();
   const brief=child.handoffNotBefore && !latest ? briefFor(child) : undefined;
   // Delivered: its mail sent, or its watch fired (a wake held past the cap or on no chain is told in the thread, not as mail).
   const fired=db.select({state:triggers.state}).from(triggers).where(eq(triggers.id,handoffWatchId(input.conversation))).get()?.state==='fired';
   return {jobState:latest?.state??null,resultDelivered:!!delivery||fired,...(child.handoffNotBefore?{notBefore:child.handoffNotBefore}:{}),
    ...(brief?.state==='resolved' && brief.resolution===cancelledSchedule?{cancelled:true as const}:{})};
  },
 }));
 operations.register(operation({...common,name:'conversation.handoffCancel',
  input:z.object({conversation:z.string().min(1).max(200)}).strict().describe('Withdraw a scheduled role or Codex brief before a job is admitted.'),
  output:z.object({cancelled:z.literal(true)}).strict(),
  may(viewer,input){const work=current(viewer);return !!work && !!reviewInThread(work,input.conversation);},
  run(ctx,input){
   const target=reviewInThread(requireCurrent(ctx.viewer),input.conversation);
   if(!target)throw new OperationError('denied','Handoff outside this conversation');
   if(!target.child.handoffNotBefore)throw new OperationError('conflict','This handoff was not scheduled.');
   const brief=briefFor(target.child);
   if(brief?.state==='resolved' && brief.resolution===cancelledSchedule)return {cancelled:true};
   // A failed job can release its waiting mail. The job row still proves it was admitted.
   const admitted=db.select({id:jobs.id}).from(jobs).where(eq(jobs.conversation,input.conversation)).limit(1).get();
   if(admitted || !brief || brief.job!==null || !cvs.resolveItem(brief.id,cancelledSchedule))
    throw new OperationError('conflict','This brief is no longer waiting for a job.');
   stopHandoffWatch(db,service.now(),input.conversation);ctx.changed('triggers',handoffWatchId(input.conversation));
   ctx.changed('inbox',brief.id);
   return {cancelled:true};
  },
 }));
 operations.register(operation({...common,name:'conversation.handoff',
  // To another agent (`agent`), as a brief in a conversation of its own; or to this agent's own body in
  // another conversation (`to`), as mail there that starts its job like any message.
  input:z.object({notBefore:z.iso.datetime().refine(value=>!/\.\d{4,}Z$/.test(value),'Use at most millisecond precision').transform(value=>new Date(value).toISOString()).optional().describe('Earliest UTC start for a private work role or Codex handoff. Its brief must still be retained then.'),role:slug(64).optional(),harness:z.literal('codex').optional(),agent:z.string().min(1).max(200).optional(),to:toSelf.optional(),clientId:z.string().min(1).max(200),label:threadTitle,words:z.string().trim().min(1).max(MESSAGE_WORDS_MAX),
   tickets:z.array(z.string().min(1).max(200)).min(1).max(HANDOFF_TICKETS_MAX).optional().describe('Ids of the tickets this work is for, when it is for any. Recorded with the session so the ticket can show it; not for a note to your own body (to).')}).strict()
   .refine(value=>[value.agent,value.to,value.harness,value.role].filter(v=>v!==undefined).length===1 && (!value.notBefore || !!(value.role || value.harness)) && (!value.tickets || !value.to)),
  output:z.object({conversation:z.string(),item:z.string()}).strict(),
  may(viewer,input){
   const found=current(viewer);if(!found)return false;
   // To itself: the rule is the composition's and is asked in full when the note is prepared and written.
   if(input.harness || input.role)return ownerChain(found);
   if(input.to)return !!self;
   return !!input.agent && peerAllowed(found,input.agent);
  },
  // A note to itself is sealed with what the receiving body is told about it: where it came from and by what chain.
  async prepare(input,context){
   const work=input.to?current(context.viewer):undefined;
   const resolved=work&&self?self.target(work,input.to!):undefined;
   const agent=input.role?current(context.viewer)?.cv.agent:undefined;
   const role=agent?self?.workRoles?.(agent,input.role)[0]:undefined;
   const words=role?`Assigned work role: ${role.id}\n${role.description}\n\n${input.words}`:input.words;
   const sealed=await sealHandoff(service.key,resolved?`${resolved.told}\n\n${input.words}`:words,service.now(),commsKeepDays(db));
   return resolved?{sealed,resolved}:sealed;},
  run(ctx,input,prepared){
   const {job,cv}=requireCurrent(ctx.viewer);
   const sourceFor=(parent:string)=>JSON.stringify([parent,input.clientId]);
   if(input.to){
    const sourceId=sourceFor(job.id);
    if(!self)throw new OperationError('denied','This program hands no note to an agent\'s own body');
    const before=db.select().from(inbox).where(and(eq(inbox.toKind,'agent'),eq(inbox.to,cv.agent),eq(inbox.source,'handoff'),eq(inbox.sourceId,sourceId))).get();
    if(before?.conversation)return {conversation:before.conversation,item:before.id};
    // Resolved once, when the words were sealed. It is judged again here, and must still be the same: what the
    // receiving body is told and what the row says cannot disagree.
    const {sealed,resolved:how}=prepared as {sealed:string;resolved:ReturnType<HandoffToSelf['target']>},again=self.target({job,cv},input.to);
    if(JSON.stringify([again.conversation,again.open,again.onWord,again.chain])!==JSON.stringify([how.conversation,how.open,how.onWord,how.chain]))throw new OperationError('conflict','The note\'s place or word changed; send it again');
    const target=how.conversation??cvs.open({agent:cv.agent,venue:how.open!.venue,place:how.open!.place,label:how.open!.label}).id;
    const chain=[...how.chain,cv.id];
    const item=cvs.send({conversation:target,toKind:'agent',to:cv.agent,source:'handoff',sourceId,fromKind:'agent',fromId:cv.agent,words:sealed,refs:[cv.id],
     chain:JSON.stringify(chain),chainStartedAt:how.startedAt,...(how.onWord?{onWordKind:how.onWord.kind,onWord:how.onWord.id}:{})});
    cvs.turn({conversation:target,kind:'message',fromKind:'agent',fromId:cv.agent,outcome:'progressed'});
    self.sent({chain,startedAt:how.startedAt,to:target,agent:cv.agent});self.handed({job});
    ctx.changed('conversations',target);ctx.changed('inbox',item.id);ctx.changed('turns',target);
    return {conversation:target,item:item.id};
   }
   const delegated=!!(input.harness || input.role);
   const recipient=delegated?cv.agent:input.agent;
   if(!recipient)throw new OperationError('invalid','A hand-off names an agent or a place');
   // Earlier builds keyed an immediate brief to the attempt that submitted it. Search the whole
   // retry line before creating a child so a lost receipt survives worker failure and upgrades.
   const parents=delegated?retryLineage(job):[job.id];
   const parent=input.notBefore?parents[parents.length-1]:job.id,sourceId=sourceFor(parent);
   const receipts=db.select().from(inbox).where(and(eq(inbox.toKind,'agent'),eq(inbox.to,recipient),
    eq(inbox.source,'handoff'),inArray(inbox.sourceId,parents.map(sourceFor)))).limit(2).all();
   if(receipts.length>1)throw new OperationError('conflict','Multiple handoffs already exist for this request');
   const [existing]=receipts;
   if(existing){
    const target=existing.conversation?cvs.conversation(existing.conversation):undefined;
    const request=target && reviewRequest(target);
    // A frozen review (conversation.review) under the same clientId is not this handoff: its receipt is not returned for it.
    const same=delegated?!!request && !request.target && existing.sourceId===sourceFor(request.parent) && request.clientId===input.clientId && request.role?.id===input.role && target?.handoffNotBefore===(input.notBefore??null):target?.place===job.id;
    if(!target||target.venue!=='handoff'||!same||target.agent!==recipient||target.project!==cv.project||target.member!==cv.member||target.direct!==cv.direct)throw new OperationError('conflict','Handoff scope changed');
    return {conversation:target.id,item:existing.id};
   }
   // The handoff carries every label that says who may read the words it came from: the project, the member,
   // and whether it was a direct message.
   // The composition's rule for a hand-off of any kind: one hop on anybody else's word.
   const hop=self?.hop({job});if(hop)throw new OperationError('denied',hop);
   // The tickets the work is for are stated by the agent, never read out of its words. Each must be one this
   // body may read now, working for this conversation's member; an unknown or unreadable id refuses the handoff.
   const tickets=[...new Set(input.tickets??[])];
   if(tickets.length){
    const readable=new Set(db.select({id:tasks.id}).from(tasks).where(and(inArray(tasks.id,tickets),taskVisibility(ctx.viewer).tasks!(getTableColumns(tasks)))).all().map(row=>row.id));
    const unknown=tickets.filter(id=>!readable.has(id));
    if(unknown.length)throw new OperationError('invalid','Unknown ticket: '+unknown.join(', '));
   }
   if(input.notBefore){
    const start=Date.parse(input.notBefore),now=service.now();
    if(start<=Date.parse(now) || start>=handoffDeadline({at:now,words:prepared as string},commsKeepDays(db)))
      throw new OperationError('invalid','Choose a future time before the private brief expires');
   }
   if(!input.notBefore && input.harness){
    const codex=self?.codexAvailability?.(recipient);
    if(!codex?.available)throw new OperationError('unavailable',codex?.reason??'No eligible Codex worker with a signed-in account and free capacity is available for this job.');
   }
   const role=input.role?self?.workRoles?.(recipient,input.role)[0]:undefined;
   if(input.role && !role)throw new OperationError('invalid','Unknown work role for this agent');
   if(role && !input.notBefore && !role.available)throw new OperationError('unavailable',role.reason??'No eligible worker is available for this work role');
   const place=delegated?reviewPlace(parent,input.clientId,role):job.id;
   const target=cvs.open({agent:recipient,venue:'handoff',place,label:input.label,project:cv.project,member:cv.member,direct:cv.direct,handoffNotBefore:input.notBefore});
   if(target.handoffNotBefore!==(input.notBefore??null)||target.project!==cv.project||target.member!==cv.member||target.direct!==cv.direct)throw new OperationError('conflict','Handoff scope changed');
   linkHandoffTickets(db,target.id,tickets);
   const word=self?.word({job});
   // On a member's chain the brief carries it on, and a role or Codex session is watched: its end wakes this conversation.
   const chain=cv.member&&ownerChain({job,cv})?self?.chain?.({job,cv}):undefined;
   const item=cvs.send({conversation:target.id,toKind:'agent',to:recipient,source:'handoff',sourceId,fromKind:'agent',fromId:cv.agent,words:prepared as string,
    ...(chain?chainColumns(onward(chain,cv.id),cv.member!):word?{onWordKind:word.kind,onWord:word.id}:{})});
   if(delegated&&cv.member&&cv.venue==='loom'&&chain){setHandoffWatch(db,service.now(),cv,target,onward(chain,cv.id));ctx.changed('triggers',handoffWatchId(target.id));}
   cvs.turn({conversation:target.id,kind:'message',fromKind:'agent',fromId:cv.agent,outcome:'progressed'});self?.handed({job});
   ctx.changed('conversations',target.id);ctx.changed('inbox',item.id);ctx.changed('turns',target.id);
   return {conversation:target.id,item:item.id};
  },
 }));
 /** A frozen review (docs/runtime/worker.md, "Frozen reviews"): a handed-off session in a work role, on one exact commit
  * and its diff, which the worker gives the body as a read-only copy, with no credential that can push, and a brief loom
  * writes itself (review-brief.ts). Its answer is held until its job has ended, then filed and relayed once, and its verdict filed on the round. */
 /** The one answer for a commit loom will not look at: one in a repository that does not exist, or one the asker has
  * no right to read. They are told apart by nothing, and GitHub is not asked about the second. */
 const unreadable=()=>new OperationError('unavailable','Loom could not read the commit to review against from GitHub.');
 /** The GitHub repository (`owner/name`, lower case) an agent's house is fetched from, when it is one on GitHub. */
 const houseOnGitHub=(agent:string)=>{
  const house=db.select({repository:agentRunSettings.houseRepository}).from(agentRunSettings).where(eq(agentRunSettings.agent,agent)).get()?.repository;
  const found=house && /^https:\/\/github\.com\/([A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(house);
  return found && reviewRepository(found[1]) ? found[1].toLowerCase() : undefined;
 };
 const reviewTargetFor=(viewer:Parameters<typeof current>[0],agent:string,input:ReviewInput)=>{
  const visible=sqlVisibility(viewer,['changes']).changes(getTableColumns(changes));
  if('change' in input.target){
   const [repository,number]=input.target.change.split('#');
   const id='github:'+repository.toLowerCase()+'#'+number;
   const row=db.select().from(changes).where(and(eq(changes.id,id),visible)).get();
   if(!row)throw new OperationError('invalid','Loom does not follow that pull request, or it is not one you may read');
   if(!COMMIT_SHA.test(row.headCommit))throw new OperationError('conflict','The pull request has no head commit loom has read');
   return {repository:row.repository.replace(/^github:/,''),head:row.headCommit,change:row.id,pull:{number:row.number,baseBranch:row.baseBranch},body:row.body};
  }
  if(input.fileFindings===true)throw new OperationError('invalid','`fileFindings` is for a pull request\'s review: a commit has no project to file tickets in.');
  const repository=input.target.repository.toLowerCase(),head=input.target.commit,owner=repository.split('/')[0];
  // A commit is reviewed only in a repository the asker may already read: one a pull request it may read is in, the
  // agent's own house, or one whose owner the household's forge bindings name. Anything else is refused as a
  // repository that does not exist is, before GitHub is asked anything (docs/runtime/worker.md, "Frozen reviews").
  const readable=!!db.select({id:changes.id}).from(changes).where(and(eq(changes.repository,repository),visible)).limit(1).get()
   || houseOnGitHub(agent)===repository || self?.reviewBinding?.(owner)===true;
  if(!readable)throw unreadable();
  // The pull request whose head this commit is, when loom follows one the asker may read: the round is filed on it.
  const row=db.select().from(changes).where(and(eq(changes.repository,repository),eq(changes.headCommit,head),visible)).orderBy(desc(changes.updatedAt)).limit(1).get();
  return {repository,head,change:row?.id??null,pull:undefined,body:undefined};
 };
 /** What the review loop (review-loop.ts) makes of a request for a pull request: a review or a referee, the step it is,
  * the author's family and the families to place it by. A build session asks only of its own change at its head
  * (`ownChange`), and never while a round runs or once the loop is an owner's approval. Judged when the request is
  * prepared and again inside its write, where it must come out the same. */
 const loopFor=(work:Work,change:string,input:ReviewInput,build:boolean,steps=loopSteps(db,change),commits?:readonly string[])=>{
  const stopped=stoppedLoop(db,change);
  if(stopped)throw new OperationError('conflict',stopped+' The merge is an approval for an owner. Loom runs no further round.');
  const next=nextStep(steps);
  const head=db.select({head:changes.headCommit}).from(changes).where(eq(changes.id,change)).get()?.head;
  const reviewedHead=steps.some(step=>step.kind==='review'&&!step.pending&&step.outcome!=='NONE'&&step.head===head);
  if(build&&next.kind==='pending')throw new OperationError('conflict','A round of this pull request\'s review is still running. Loom tells this session when it ends.');
  if(build&&next.kind==='approval')throw new OperationError('conflict',`${next.why} The merge is an approval for an owner. Loom runs no further round.`);
  const kind=next.kind==='referee'&&reviewedHead?'referee' as const:'review' as const;
  if(kind==='review'&&input.notes!==undefined)throw new OperationError('invalid','`notes` are for a referee, and loom calls none for this round.');
  const author=authorOf(db,change,work,{...(commits?{commits}:{}),...(input.authorFamily?{stated:input.authorFamily}:{})});
  // The step is the one after every step there is, those asked for whose job is not formed yet included (review-loop.ts,
  // reservedSteps): two requests never share one, and this request's conversation reserves it in the same write.
  const step=Math.max(0,...steps.map(one=>one.step))+1;
  // Filing findings as tickets is asked once and holds for the same asker's later rounds of the change and its referee;
  // another asker's request files only if it asks itself (its contract and notes are its own).
  const fileFindings=input.fileFindings===true||input.fileFindings===undefined&&findingsFiledFor(db,change,work.cv.id);
  const loop:ReviewLoop={kind,step,seat:1,author,families:kind==='referee'?refereeFamilies(author.family,steps):reviewFamilies(author.family,steps),sibling:null,...(fileFindings?{fileFindings:true as const}:{})};
  return {loop,steps,why:next.kind==='referee'?next.why:''};
 };
 const reviewsDone=(steps:readonly Step[])=>steps.filter(step=>step.kind==='review'&&step.outcome!=='NONE'&&!step.pending).length;
 /** The asker: an owner's private thread, or a build session asking of its own pull request (review-loop.ts). Either way
  * the job must have been woken on an owner's word: one test (ownerWork, shared-root.ts), not a copy of it. */
 const asker=(work:Work|undefined)=>!work?undefined:ownerChain(work)?'owner' as const:buildSession(work.cv)&&!!self?.ownerWork?.(work)?'build' as const:undefined;
 /** A build session's request, held to its own pull request at its head: a commit, another change, or any head but the
  * one loom last read is refused. */
 const confined=(work:Work,input:ReviewInput,found:{change:string|null;head:string})=>{
  if(!('change' in input.target)||!found.change)throw new OperationError('denied','A build session asks a review only of its own pull request.');
  if(!input.target.head)throw new OperationError('invalid','A build session names the head commit it asks a review of.');
  // An owner's latest answer for any head of the change. Loom's own allowances (the loop's, a standing rule's) are no
  // answer: an automatic allowance after a denial, at a later head say, never lifts it (approval-answer.ts).
  const lastAnswer=lastChangeAnswer(db,found.change);
  const denied=lastAnswer?.event==='deny';
  if(denied)throw new OperationError('denied','An owner denied this pull request. A build session cannot restart its review loop.');
  if(!ownChange(db,work.cv,found.change))throw new OperationError('denied','That pull request is not this build session\'s own.');
 };
 // Exact retries are answered before asking the loop or forge again. The key-independent digest includes every input,
 // so changing head, contract, notes, role or tickets under a used id cannot evade validation.
 // A clientId belongs to the originating job. Use the recorded parent on retries, including a retry from its successor.
 const scopedHash=(parent:string,input:ReviewInput)=>createHash('sha256').update(JSON.stringify(['loom-review-request-v2',parent,input])).digest('hex');
 // Earlier releases stored the unscoped digest, and before schema 60 the household-keyed digest.
 const sameRequest=(stored:string|null,parent:string,input:ReviewInput)=>stored!==null&&(stored===scopedHash(parent,input)||stored===reviewHash(input)||stored===service.key.hash(JSON.stringify(input)));
 const reviewReceipt=(work:Work,input:ReviewInput)=>{
  const parents=retryLineage(work.job),cv=work.cv;
  const rows=db.select().from(inbox).where(and(eq(inbox.toKind,'agent'),eq(inbox.to,cv.agent),eq(inbox.source,'handoff'),
   inArray(inbox.sourceId,parents.map(id=>JSON.stringify([id,input.clientId]))))).limit(2).all();
  if(!rows.length)return undefined;
  if(rows.length!==1)throw new OperationError('conflict','Multiple handoffs already exist for this request');
  const existing=rows[0],child=existing.conversation?cvs.conversation(existing.conversation):undefined,request=child&&reviewRequest(child);
  if(!child||!request?.target||!parents.includes(request.parent)||request.loop?.seat===2||request.clientId!==input.clientId||child.agent!==cv.agent||child.project!==cv.project||child.member!==cv.member||child.direct!==cv.direct)
   throw new OperationError('conflict','Handoff scope changed');
  if(!sameRequest(existing.reviewRequestHash,request.parent,input))throw new OperationError('conflict','This clientId was used for another target or with different review inputs');
  const others=db.select().from(inbox).where(and(eq(inbox.toKind,'agent'),eq(inbox.to,cv.agent),eq(inbox.source,'handoff'),
   eq(inbox.sourceId,JSON.stringify([request.parent,input.clientId,2])))).limit(2).all();
  const other=others[0],sibling=other?.conversation?cvs.conversation(other.conversation):undefined,siblingRequest=sibling&&reviewRequest(sibling);
  if(others.length>1||other&&(!sibling||sibling.agent!==cv.agent||sibling.project!==cv.project||sibling.member!==cv.member||sibling.direct!==cv.direct||
   !request.loop||request.loop.kind!=='review'||request.target.tier!=='high'||siblingRequest?.parent!==request.parent||siblingRequest.clientId!==input.clientId||
   JSON.stringify(siblingRequest.target)!==JSON.stringify(request.target)||JSON.stringify(siblingRequest.role)!==JSON.stringify(request.role)||
   JSON.stringify(siblingRequest.loop)!==JSON.stringify({...request.loop,seat:2,families:[],sibling:child.id})||!sameRequest(other.reviewRequestHash,request.parent,input)))
   throw new OperationError('conflict','The second review receipt does not belong to this request');
  return {conversation:child.id,item:existing.id,commit:request.target.head,base:request.target.base,
   ...(request.loop?{kind:request.loop.kind,step:request.loop.step}:{}),...(other?.conversation?{second:{conversation:other.conversation,item:other.id}}:{})};
 };
 /** The receipt of a request that ended in an oversized referee's owner card (LOOP_STOPPED), for an exact retry of it
  * from the same conversation: the original card, head and reason, whatever the card's state is now. Kept for the cards
  * such a loom left: a retry of their request is still told what it was told then. */
 const escalationReceipt=(work:Work,input:ReviewInput)=>{
  const card=db.select({id:approvals.id,target:approvals.target,why:approvals.why}).from(approvals).where(and(eq(approvals.agent,work.cv.agent),eq(approvals.kind,'merge'),
   eq(approvals.conversation,work.cv.id),like(approvals.why,LOOP_STOPPED+'%'),loopStopCard(db,approvals.id),sql`instr(${approvals.details},${escalationKey(input)})>0`)).limit(1).get();
  const head=card&&parseMergeTarget(card.target)?.head;
  return card&&head?{kind:'approval' as const,approval:card.id,commit:head,reason:card.why}:undefined;
 };
 operations.register(operation({...common,name:'conversation.review',
  input:reviewInput.describe('Hand a pull request or a commit to a reviewer: loom pins the exact commit and its diff, gives the reviewer a read-only copy and no credential that can push, and relays its answer here once its job has ended. Its verdict is filed then, on the pull request\'s round, which only the member of this conversation sees. A build session may ask it of its own pull request at its head; its answer comes back to the session as mail.'),
  output:z.union([z.object({conversation:z.string(),item:z.string(),commit:z.string(),base:z.string(),
   kind:z.enum(['review','referee']).optional(),step:z.number().int().optional(),second:z.object({conversation:z.string(),item:z.string()}).strict().optional()}).strict(),
   z.object({kind:z.literal('approval'),approval:z.string(),commit:z.string(),reason:z.string()}).strict()]),
  may(viewer){return !!asker(current(viewer));},
  async prepare(input,context){
   const work=current(context.viewer),who=asker(work);
   if(!work || !who)throw new OperationError('denied','Private owner conversation required');
   const receipt=reviewReceipt(work,input)??escalationReceipt(work,input);if(receipt)return {receipt};
   if(who==='build'&&!('change' in input.target))throw new OperationError('denied','A build session asks a review only of its own pull request.');
   // A build session's reviewer runs in the review role, always: a role it chose could be one whose models are only its
   // own family's, or whose description steers the reviewer. Refused rather than ignored, so it is never told a role ran
   // that did not.
   // A high tier is two seats, and two seats are an owner's choice (t-2483): a build session that asks one is refused,
   // not quietly given medium, so it is never told a second reviewer ran that did not.
   if(who==='build'&&input.tier==='high')throw new OperationError('denied','A build session asks one reviewer a round; a second seat (tier high) is an owner\'s choice.');
   // A build session's author is itself (review-loop.ts, authorOf): refused rather than ignored, so it is never told a
   // family it named was used.
   if(who==='build'&&input.authorFamily!==undefined)throw new OperationError('denied','A build session is its own pull request\'s author; it names no author family.');
   if(who==='build'&&input.role!==undefined&&input.role!==REVIEW_ROLE)throw new OperationError('denied',`A build session's review runs in the ${REVIEW_ROLE} role; it names no other.`);
   if(!self?.reviewBase)throw new OperationError('unavailable','This loom cannot read the forge, so it runs no frozen review.');
   const role=self.workRoles?.(work.cv.agent,input.role??REVIEW_ROLE,true)[0];
   if(!role)throw new OperationError('invalid','Unknown work role for this agent');
   const found=reviewTargetFor(context.viewer,work.cv.agent,input);
   if('change' in input.target&&input.target.head&&input.target.head!==found.head)
    throw new OperationError('conflict','That commit is not the pull request\'s head loom last read.');
   if(who==='build')confined(work,input,found);
   const steps=found.change?loopSteps(db,found.change):[],last=steps.at(-1);
   const release=found.change&&last&&nextStep(steps).kind==='approval'
    ?await prepareLegacyReviewRelease(db,service.key,service.now,found.change,last.head,last.step):undefined;
   if(release&&last)last.released=true;
   const looped=found.change?loopFor(work,found.change,input,who==='build',steps):undefined;
   if(!looped&&input.notes!==undefined)throw new OperationError('invalid','`notes` are for a referee, and loom calls none for this round.');
   if(!looped&&input.authorFamily!==undefined)throw new OperationError('invalid','`authorFamily` is for a pull request loom follows, and this commit is no such pull request\'s head.');
   // A referee is given loom's findings, every one of them, with the session's notes on any (review-loop.ts, heldFindings).
   const held=looped?.loop.kind==='referee'?await heldFindings(db,service.key,found.change!,service.now(),looped.steps):undefined;
   const notes=new Map<number,string>();
   for(const one of input.notes??[]){
    if(!held||one.finding>held.findings.length)throw new OperationError('invalid',`There is no finding F${one.finding}: loom holds ${held?.findings.length??0} for this referee.`);
    if(notes.has(one.finding))throw new OperationError('invalid',`Two notes on F${one.finding}: give one.`);
    notes.set(one.finding,one.note);
   }
   // Asked before the forge is: a job that may hand nothing on spends no request of GitHub's.
   const hop=self.hop({job:work.job});if(hop)throw new OperationError('denied',hop);
   // The copy is fetched with the credential the forge bindings hold for this owner, and no other: none, no review.
   if(self.reviewBinding?.(found.repository.split('/')[0])!==true)
    throw new OperationError('unavailable','Loom holds no forge credential for this repository\'s owner, so it runs no review of it.');
   // And the door would hand it to this agent's review: no value, or no rule for it, and the review is refused here,
   // before GitHub, a job or a round is spent on one that could only end with no verdict.
   const fetchRefused=self.reviewFetch?.(found.repository.split('/')[0],work.cv.agent);
   if(fetchRefused)throw new OperationError('unavailable',fetchRefused);
   let base:string;
   try{base=await self.reviewBase(found.repository,found.head,found.pull?.baseBranch);}
   catch{throw unreadable();}
   if(!COMMIT_SHA.test(base))throw unreadable();
   // No build session owns the change: its author is read from its commits' trailers (review-loop.ts, authorOf), the
   // last REVIEW_COMMITS of them up to the head being reviewed. A failed read, or commits that end anywhere but at that
   // head (a push since loom's last read), are no evidence: the author falls to the stated family, else to none.
   if(looped&&!sessionAuthor(db,found.change!,work)&&self.reviewCommits){
    const number=db.select({number:changes.number}).from(changes).where(eq(changes.id,found.change!)).get()?.number;
    const read=number===undefined?undefined:await self.reviewCommits(found.repository,number).catch(()=>undefined);
    const commits=read?.at(-1)?.oid===found.head?read.map(commit=>commit.message):undefined;
    if(commits)looped.loop=loopFor(work,found.change!,input,false,looped.steps,commits).loop;
   }
   const target=reviewTarget({repository:found.repository,head:found.head,base,change:found.change,tier:input.tier??'medium'});
   if(!target)throw unreadable();
   let contract=input.contract,storedContract:string;
   if(looped?.loop.kind==='referee'){
    const first=db.select().from(changeReviewRounds).where(and(eq(changeReviewRounds.change,found.change!),sql`${changeReviewRounds.step} is not null`)).orderBy(changeReviewRounds.step,changeReviewRounds.seat,changeReviewRounds.requestedAt).limit(1).get();
    const original=first?.step===1&&first.contract?await openReviewContract(db,service.key,first.contract,service.now):null;
    if(!original)throw new OperationError('unavailable','Loom no longer holds the first review contract. An owner must decide this change.');
    contract=original;storedContract=first!.contract!;
   }else storedContract=await sealReviewContract(service.key,contract,service.now(),commsKeepDays(db));
   // A referee's findings go in a file of its copy, sealed here with its brief (review-brief.ts, refereeHandoff): no
   // number or size of them stops the loop (t-2462).
   const words=looped?.loop.kind==='referee'
    ?refereeHandoff(refereeBrief({role,target,...(found.pull?{pull:found.pull}:{}),contract,findings:held!.findings,expired:held!.expired,notes,why:looped.why,rounds:reviewsDone(looped.steps)}))
    :reviewBrief({role,target,...(found.pull?{pull:found.pull}:{}),contract,
     ...(input.includeDescription && found.body!==undefined?{description:found.body}:{})});
   const seal=()=>sealHandoff(service.key,words,service.now(),commsKeepDays(db));
   // A round is one reviewer. Only a high tier an owner chose is two (review-loop.ts, secondSeatFamilies); loom never
   // raises a tier itself (t-2483). A referee is one, whatever the tier.
   const two=!!looped&&looped.loop.kind==='review'&&target.tier==='high';
   return {storedContract,sealed:await seal(),...(two?{second:await seal()}:{}),target,role,loop:looped?.loop,release};
  },
  run(ctx,input,prepared){
   const work=requireCurrent(ctx.viewer),{job,cv}=work,who=asker(work);
   if(!who)throw new OperationError('denied','Private owner conversation required');
   const receipt=reviewReceipt(work,input)??escalationReceipt(work,input);if(receipt)return receipt;
   if('receipt' in (prepared as object))throw new OperationError('conflict','The review receipt changed; ask again');
   const {storedContract,sealed,second,target,role:asked,loop,release}=prepared as {storedContract:string;sealed:string;second?:string;target:ReviewTarget;role:{id:string;revision:string};loop?:ReviewLoop;release?:()=>void};
   const parent=job.id;
   const hop=self?.hop({job});if(hop)throw new OperationError('denied',hop);
   // Judged again inside the write: the role, its revision and the pull request's head as the brief named them.
   const role=self?.workRoles?.(cv.agent,asked.id,true)[0];
   if(!role || role.revision!==asked.revision)throw new OperationError('conflict','The work role changed; ask again');
   if(!role.available)throw new OperationError('unavailable',role.reason??'No worker that gives a frozen review its read-only copy is available for this work role');
   const again=reviewTargetFor(ctx.viewer,cv.agent,input);
   if(again.head!==target.head || again.change!==target.change)throw new OperationError('conflict','The pull request moved while the review was prepared; ask again');
   if(who==='build')confined(work,input,again);
   // Write-time forge access and tickets are judged before any receipt is kept: a request that would be refused gets no
   // durable success, the shared stop card's included.
   const fetchRefused=self?.reviewFetch?.(target.repository.split('/')[0],cv.agent);
   if(fetchRefused)throw new OperationError('unavailable',fetchRefused);
   const tickets=[...new Set(input.tickets??[])];
   if(tickets.length){
    const readable=new Set(db.select({id:tasks.id}).from(tasks).where(and(inArray(tasks.id,tickets),taskVisibility(ctx.viewer).tasks!(getTableColumns(tasks)))).all().map(row=>row.id));
    const unknown=tickets.filter(id=>!readable.has(id));
    if(unknown.length)throw new OperationError('invalid','Unknown ticket: '+unknown.join(', '));
   }
   const chain=cv.member?self?.chain?.({job,cv}):undefined;
   release?.();
   // And the loop: the same step of the same kind, or the request is asked again.
   const now=again.change?loopFor(work,again.change,input,who==='build').loop:undefined;
   if(JSON.stringify(now?[now.kind,now.step]:null)!==JSON.stringify(loop?[loop.kind,loop.step]:null))throw new OperationError('conflict','The review loop moved while the review was prepared; ask again');
   if(contractDeadline(storedContract,commsKeepDays(db))<=Date.parse(service.now()))throw new OperationError('unavailable','The review contract expired while the request was prepared.');
   if(loop?.kind==='referee'){
    const first=db.select({contract:changeReviewRounds.contract,step:changeReviewRounds.step}).from(changeReviewRounds).where(and(eq(changeReviewRounds.change,target.change!),sql`${changeReviewRounds.step} is not null`)).orderBy(changeReviewRounds.step,changeReviewRounds.seat,changeReviewRounds.requestedAt).limit(1).get();
    if(first?.step!==1||first.contract!==storedContract)throw new OperationError('conflict','The first review contract changed; ask again.');
   }
   const word=self?.word({job});
   // A review asked on a member's chain carries it on: from their thread, and from the build session it handed off. One
   // asked from the thread is watched; its verdict is the wake (review-result.ts).
   const open=(words:string,seat?:ReviewLoop)=>{
    // Seat two uses a three-part source; no caller clientId can produce it. The place keeps
    // the caller id and its seat record, so conversation identity is disjoint as well.
    const clientId=input.clientId,sourceId=JSON.stringify([parent,clientId,...(seat?.seat===2?[2]:[])]);
    const place=reviewPlace(parent,clientId,role,target,seat);
    const previous=db.select().from(inbox).where(and(eq(inbox.toKind,'agent'),eq(inbox.to,cv.agent),eq(inbox.source,'handoff'),eq(inbox.sourceId,sourceId))).get();
    const prior=previous?.conversation?cvs.conversation(previous.conversation):undefined;
    if(previous&&(!prior||prior.place!==place||prior.agent!==cv.agent||prior.project!==cv.project||prior.member!==cv.member||prior.direct!==cv.direct||!sameRequest(previous.reviewRequestHash,parent,input)))
     throw new OperationError('conflict','The review receipt does not belong to this request');
    const child=cvs.open({agent:cv.agent,venue:'handoff',place,label:input.label,project:cv.project,member:cv.member,direct:cv.direct});
    if(child.project!==cv.project||child.member!==cv.member||child.direct!==cv.direct||child.handoffNotBefore!==null)throw new OperationError('conflict','Handoff scope changed');
    linkHandoffTickets(db,child.id,tickets);
    const item=cvs.send({conversation:child.id,toKind:'agent',to:cv.agent,source:'handoff',sourceId,fromKind:'agent',fromId:cv.agent,words,
     ...(chain?chainColumns(onward(chain,cv.id),cv.member!):word?{onWordKind:word.kind,onWord:word.id}:{})});
    db.update(inbox).set({reviewContract:storedContract,reviewRequestHash:scopedHash(parent,input)}).where(eq(inbox.id,item.id)).run();
    if(who==='owner'&&chain){setHandoffWatch(db,service.now(),cv,child,onward(chain,cv.id));ctx.changed('triggers',handoffWatchId(child.id));}
    cvs.turn({conversation:child.id,kind:'message',fromKind:'agent',fromId:cv.agent,outcome:'progressed'});
    ctx.changed('conversations',child.id);ctx.changed('inbox',item.id);ctx.changed('turns',child.id);
    return {conversation:child.id,item:item.id};
   };
   const first=open(sealed,loop);
   const other=second&&loop?open(second,{...loop,seat:2,families:[],sibling:first.conversation}):undefined;
   self?.handed({job});
   return {...first,commit:target.head,base:target.base,...(loop?{kind:loop.kind,step:loop.step}:{}),...(other?{second:other}:{})};
  },
 }));
}
