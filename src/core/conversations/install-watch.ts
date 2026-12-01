import { createHash } from 'node:crypto';
import { and, asc, eq, isNull, inArray } from 'drizzle-orm';
import { type DataDatabase } from '../data/database.js';
import { approvals, approvalRecord, changeReviewRounds, changes, conversations, threads, triggerLog, triggers } from '../data/schema.js';
import { firedOutside, logTrigger, recordWatch } from '../tempo/triggers.js';
import { OperationError } from '../operations/index.js';
import { Conversations } from './index.js';
import { cappedNoticeKey, cappedWords, chainColumns, logCapped, drawWake, logWoke, onward, recordTriggerChain, triggerChain, wakeHeld, type Chain } from './wakes.js';
import { askedFrom, heldBuild, loopSteps, loopMergeAllowance, ownChange } from './review-loop.js';
import { sessionPulls } from './wakes.js';
import { lastChangeAnswer, LOOP_ALLOWANCE } from '../../apps/approval-answer.js';
import { mergeTargetFor } from '../../apps/merge-target.js';
import { householdOwner, sharedSharing } from '../../shared-sharing.js';
import { addressee, holds, rules } from '../../policy.js';

const repository = 'sleepunit-agents/loom';
const requested = 'install-requested';
/** The project a conversation acts in for a change: its own, or, when it has none (a member's Boards, or a build
 * session handed off from them), the change's project when its member reaches that project (an owner, or a member
 * of it), as a loop merge card from such a session takes it (review-result.ts, t-2479). Otherwise its own (none). */
function actingProject(db: DataDatabase, cv: { project: string | null; member: string | null }, project: string | null) {
  if (cv.project !== null || !cv.member || !project) return cv.project;
  const sharing = sharedSharing(db);
  return Object.hasOwn(sharing.projects, project) && holds(rules.project, addressee(cv.member), {id:project}, sharing) ? project : null;
}
export type InstallRequest = { id: string; number: number; head: string; conversation: string; agent: string; member: string; project: string | null; build: string; enrolledOpenAt: string | null };

/** Enrollment on an open PR records its live allowance. After merge, require that enrollment
 * or an exact merge card decided before the forge's merge timestamp. Re-read the latest round,
 * owner answer and head on every consumption, including immediately before host activation. */
export function installReviewPresent(db: DataDatabase, r: InstallRequest, now: string, forgeMergedAt?: string) {
  if (!r.build) return false;
  const id = `github:${repository}#${r.number}`;
  const change = db.select().from(changes).where(eq(changes.id,id)).get();
  const build = db.select().from(conversations).where(eq(conversations.id,r.build)).get();
  if (!change || !build || build.member !== r.member || build.agent !== r.agent || actingProject(db,build,r.project) !== r.project ||
      change.agent !== r.agent || change.project !== r.project || change.baseBranch !== 'next' ||
      change.headCommit !== r.head || change.draft || change.checks !== 'passing' ||
      !ownChange(db,build,id,true) || !sessionPulls(db,build,r.head).some(pull=>pull.id===id)) return false;
  const answer = lastChangeAnswer(db,id);
  const steps = loopSteps(db,id), last = steps.at(-1);
  if (!last || last.pending || last.head !== r.head || !last.outcome || last.outcome==='NONE' || answer?.event === 'deny') return false;
  const seats = db.select({at:changeReviewRounds.completedAt,job:changeReviewRounds.job}).from(changeReviewRounds)
    .where(and(eq(changeReviewRounds.change,id),eq(changeReviewRounds.step,last.step))).all();
  if (!seats.length || seats.some(seat=>!seat.at || askedFrom(db,seat.job)!==build.id)) return false;
  const reviewed = Math.max(...seats.map(seat=>Date.parse(seat.at!)));
  const merged = forgeMergedAt !== undefined || change.state === 'merged';
  const cutoff = merged ? Math.min(...[forgeMergedAt,change.state==='merged'?change.closedAt:undefined]
    .filter((at):at is string=>at!=null).map(Date.parse)) : Date.parse(now);
  if (!Number.isFinite(cutoff) || reviewed > cutoff) return false;
  const normal = loopMergeAllowance(db,id,r.head,steps,true).may;
  if (normal && (!merged || r.enrolledOpenAt && reviewed <= Date.parse(r.enrolledOpenAt) && Date.parse(r.enrolledOpenAt) < cutoff)) return true;
  const cards = db.select({card:approvals,at:approvalRecord.at,note:approvalRecord.note}).from(approvals)
    .innerJoin(approvalRecord,eq(approvalRecord.approval,approvals.id))
    .where(and(eq(approvals.kind,'merge'),eq(approvals.agent,r.agent),eq(approvals.target,mergeTargetFor(id,r.head)),
      inArray(approvals.state,['allowed','used']),eq(approvalRecord.event,'allow'))).all();
  // A card is held to the request's project exactly, never by the requester's reach: a Boards session's card already
  // files the change's project (review-result.ts), and an owner's Allow may come from another conversation.
  return cards.some(({card,at,note})=>{
    const when=Date.parse(at);
    if (when < reviewed || (merged ? when >= cutoff : when > cutoff) || card.project !== r.project || card.operation || card.overriddenBy ||
        (card.state !== 'used' && (!card.expiresAt || Date.parse(card.expiresAt) <= cutoff))) return false;
    if (card.decidedBy) return answer?.approval === card.id && answer.event === 'allow' && householdOwner(db,{kind:'member',id:card.decidedBy});
    return normal && note === LOOP_ALLOWANCE && (card.conversation === r.build || card.conversation === r.conversation);
  });
}

/** The request and its one-shot wake commit with the operation receipt. Only this
 * operation records install-requested. An ordinary user-editable watch never runs code. */
export function requestInstall(db: DataDatabase, at: string, cv: typeof conversations.$inferSelect, job: string, chain: Chain, number: number, head: string) {
  const change = db.select().from(changes).where(eq(changes.id, `github:${repository}#${number}`)).get();
  // A request from a conversation with no project (the owner's Boards) is held to the change's project from here on.
  const project = change ? actingProject(db, cv, change.project) : cv.project;
  if (!change || change.baseBranch !== 'next' || change.headCommit !== head || change.state === 'closed' ||
      change.agent !== cv.agent || change.project !== project || !cv.member || !householdOwner(db, {kind:'member',id:cv.member}))
    throw new OperationError('denied', 'Installation requires a household owner and the current head of this project’s Loom pull request into next');
  const path = onward(chain, cv.id);
  const conversation = path.chain[0];
  const thread = db.select().from(threads).where(and(eq(threads.conversation, conversation), isNull(threads.archivedAt))).get();
  const origin = db.select().from(conversations).where(eq(conversations.id, conversation)).get();
  if (!thread || origin?.venue !== 'loom' || origin.member !== cv.member || origin.agent !== cv.agent) throw new OperationError('denied','An active asking conversation is required');
  const id = 'install-' + createHash('sha256').update(JSON.stringify([number,head,conversation])).digest('hex');
  const build = cv.venue==='loom' ? heldBuild(db,cv.id,job,change.id,head,true) : cv;
  if (!build) throw new OperationError('denied','The install must come from the reviewing build or the parent holding its end wake');
  const previous = db.select({note:triggerLog.note}).from(triggerLog).where(and(eq(triggerLog.trigger,id),eq(triggerLog.event,requested))).get();
  const request: InstallRequest = {id, number, head, conversation, agent:cv.agent, member:cv.member, project, build:build.id,
    enrolledOpenAt:previous ? JSON.parse(previous.note).enrolledOpenAt : change.state==='open' ? at : null};
  if (!installReviewPresent(db,request,at)) throw new OperationError('denied','No current, exact-head review and merge allowance for this build');

  if (!previous) {
    recordWatch(db,at,{id,ownerKind:'agent',owner:cv.agent,sourceKind:'job',watches:id,lifespan:'once',targetKind:'inbox',toKind:'agent',to:cv.agent,
      project:cv.project,note:`Install Loom after #${number} merges into next`,conversation,askedByKind:'member',askedBy:cv.member});
    recordTriggerChain(db,at,id,path);
    logTrigger(db,at,id,requested,JSON.stringify(request));
  }
  // GitHub truncates mergedAt to a whole second. Waiting until this instant makes
  // the recorded authorization strictly earlier than GitHub's earliest possible timestamp.
  const mergeNotBefore = change.state === 'open'
    ? new Date((Math.floor(Date.parse(at) / 1000) + 1) * 1000).toISOString() : null;
  return {watch:id,mergeNotBefore};
}

export function waitingInstalls(db: DataDatabase): InstallRequest[] {
  return db.select({note:triggerLog.note}).from(triggerLog).innerJoin(triggers,eq(triggers.id,triggerLog.trigger))
    .where(and(eq(triggerLog.event,requested),eq(triggers.enabled,true),eq(triggers.state,'standing'))).orderBy(asc(triggerLog.seq)).all()
    .map(row=>JSON.parse(row.note) as InstallRequest);
}

export function installOwnerPresent(db: DataDatabase, r: InstallRequest) {
  return householdOwner(db,{kind:'member',id:r.member}) && !!db.select({id:threads.id}).from(threads)
    .innerJoin(conversations,eq(threads.conversation,conversations.id)).where(and(eq(conversations.id,r.conversation),
      eq(conversations.agent,r.agent),eq(conversations.member,r.member),isNull(threads.archivedAt))).get();
}

export function reportInstall(db: DataDatabase, r: InstallRequest, status: string, words: string) {
  db.transaction(()=>{
    const watch = db.select().from(triggers).where(eq(triggers.id,r.id)).get();
    if (!watch?.enabled || watch.state !== 'standing') return;
    const at = new Date().toISOString(), chain = triggerChain(db,r.id);
    const held = wakeHeld(db,r.conversation,at,chain), mail = new Conversations(db,()=>at);
    firedOutside(db,at,r.id,status);
    if (!installOwnerPresent(db,r)) return;
    const change = `github:${repository}#${r.number}`;
    // The wake is filed under the asking conversation's own project (none for Boards), not the change's.
    const item = held ? undefined : mail.send({conversation:r.conversation,toKind:'agent',to:r.agent,member:r.member,agent:r.agent,
      fromKind:'schedule',fromId:r.id,source:'trigger',sourceId:r.id,words,...chainColumns(chain!,r.member),refs:[change]});
    if (item) logWoke(db,at,r.id,item.id);
    if (held === 'capped') logCapped(db,at,r.id);
    if (held === 'capped') mail.send({toKind:'person',to:r.member,source:'notice',sourceId:cappedNoticeKey(r.id,status),fromKind:'unknown',words:cappedWords(r.conversation,'the install result')+' '+words});
    drawWake(db,at,r.conversation,{event:'install',number:r.number,change,outcome:status,trigger:r.id,
      ...(item?{word:r.member,chainAt:chain!.startedAt,links:chain!.chain.length}:{held})},item?.id??null,false);
  });
}
