import { createHash } from 'node:crypto';
import { firedOutside, recordWatch, logTrigger } from '../tempo/triggers.js';
import { BUILD_ROLE } from './review-place.js';
import { refereeLines } from './review-evidence.js';
import { cutFindings, fileFindingTickets, findingTicketsWords, FINDINGS_UNFILED, givenFindings, refereeRulings, stepsAsked, type FindingToFile } from './review-tickets.js';
import { refereeParts, unseenBlocking } from './review-brief.js';
import { DAY_MS } from '../day.js';
import { and, desc, eq, gte, inArray, isNotNull, isNull, like, sql } from 'drizzle-orm';
import { commsKeepDays } from '../data/comms-days.js';
import { approvals, changes, changeReviewRounds, changeTasks, conversations, conversationTasks, frozenReviewResults, inbox, jobs, messages, triggers, triggerLog } from '../data/schema.js';
import { jobUnended } from '../data/job-states.js';
import type { CommsMessages } from './messages.js';
import { MESSAGE_WORDS_MAX } from './words.js';
import { jobMatchesConversation,reviewRequest,reviewThread,reviewBriefExpired,REVIEW_ROLE_CHANGED } from './review-place.js';
import { exitStage, LOOM_EXIT } from '../../runtime/job-exit.js';
import { failureOf, failureWords } from '../../runtime/job-failure.js';
import { householdTimezone } from '../data/household-settings.js';
import { frozenReview, reviewRequest as loopRequest, reviewSession, type ReviewLoop, type ReviewTarget } from './review-place.js';
import { blockingCitations, buildSession, changePaths, citedLine, familyOf, findingLines, heldFindings, listedFindings, ownChange, stoppedLoop, loopMergeAllowance, loopSteps, nextStep, carriesMigration, MIGRATION_ASKS, RELEASED_REVIEW_STOP, LOOP_STOPPED, NONE_IN_A_ROW, NONE_IN_ALL, replyRuling, severityCounts, type Step } from './review-loop.js';
import { handoffDeadline, handoffEnvelope, sealHandoff } from './handoff-words.js';
import { approvalService } from '../../apps/approvals.js';
import { lastChangeAnswer, loopStopCard } from '../../apps/approval-answer.js';
import { mergeTargetFor } from '../../apps/merge-target.js';
import { addressee, holds, rules, workPrincipal } from '../../policy.js';
import { sharedSharing } from '../../shared-sharing.js';
import { changeReviewStore, replyVerdict, NO_VERDICT, TREE_CHANGED } from '../../apps/change-reviews.js';
import { FROZEN_REVIEW_REPLY } from './review-confinement.js';
import { OperationError } from '../operations/index.js';
import { linkReviewCitations } from './review-citations.js';
import { briefChain, briefWord, capHolds, cappedNoticeKey, cappedWords, CAPPED_LOG, logCapped, triggerLogged, verdictWatchId, WOKE_LOG, chainColumns, deliverWake, handoffWatchId, memberChain, onward, sessionPulls, sessionEndWords, stopHandoffWatch, setApprovalWatch, wakeHeld, type Chain, type WakeFacts } from './wakes.js';

/** Why a frozen review has no verdict, in loom's fixed words, for the round and the asking thread. */
export const FROZEN_NO_TREE = 'The worker did not report the reviewed files at the end of the round, so loom cannot say the reviewer read the commit it was given.';
export const FROZEN_NO_ANSWER = 'The reviewer gave no answer.';
/** What the asking thread is told in place of an answer loom did not take as a verdict. */
export const FROZEN_ANSWER_WITHHELD = 'The reviewer gave an answer, which loom did not take as a verdict and does not relay.';
/** What a frozen review's round records in place of the reviewer's words, which are kept only sealed (finding 9). */
export const FROZEN_FINDINGS_SEALED = 'The reviewer\'s findings are kept sealed with the conversation that asked for this review.';

type EndedJob = Pick<typeof jobs.$inferSelect,'state'|'exitCode'|'exitBy'|'failedReason'|'failedDetail'|'endedNote'>;
/** How a frozen review ended, by one rule: a verdict exists only when its job ended with exit 0, the worker reported
 * the copy's fingerprints equal, and the body program's final answer ends with a verdict line. Every other ending is
 * no verdict, with the reason. Decided only once the job has ended (reportFrozenReviewEnd). */
export type FrozenEnding = { verdict: 'CLEAR' | 'BLOCKING' | 'SHIP' | 'FIX' } | { verdict: 'NONE'; reason: string };
/** Why a referee has no ruling: its answer's last line is not `VERDICT: SHIP` or `VERDICT: FIX`. */
export const NO_RULING = 'The referee did not return a final ruling.';
/** Why a referee's SHIP is no ruling: loom can no longer read the findings file it was given, so cannot show it saw
 * every CRITICAL and MAJOR finding (reportFrozenReviewEnd). The loop asks a referee again. */
export const REFEREE_FILE_UNREADABLE = 'The referee ruled SHIP, but loom can no longer read the findings file it was given, so it cannot show the referee saw every CRITICAL and MAJOR finding. Loom asks a referee again.';
/** `referee`: the review is a referee's (review-loop.ts), whose last line is `VERDICT: SHIP` or `VERDICT: FIX` and nothing
 * else; every other rule is the same. */
export function frozenReviewEnding(job: EndedJob, tree: string | null, answer: string | undefined, zone: string, referee = false): FrozenEnding {
  if (job.state !== 'done' || job.exitCode !== 0) {
    const unplaced = job.exitBy === 'loom' && job.exitCode === LOOM_EXIT.unplaced && job.endedNote;
    return { verdict: 'NONE', reason: unplaced ? job.endedNote! : `The review job did not finish (${reviewEndReason(job, zone)}).` };
  }
  if (tree === 'changed') return { verdict: 'NONE', reason: TREE_CHANGED };
  if (tree !== 'same') return { verdict: 'NONE', reason: FROZEN_NO_TREE };
  if (answer === undefined) return { verdict: 'NONE', reason: FROZEN_NO_ANSWER };
  if (referee) { const ruling = replyRuling(answer); return ruling ? { verdict: ruling } : { verdict: 'NONE', reason: NO_RULING }; }
  const verdict = replyVerdict(answer);
  return verdict ? { verdict } : { verdict: 'NONE', reason: NO_VERDICT };
}
/** What a round's verdict column holds for an ending: a referee's SHIP is filed CLEAR and its FIX BLOCKING, beside its ruling. */
export const storedVerdict = (verdict: FrozenEnding['verdict']): 'CLEAR' | 'BLOCKING' | 'NONE' => verdict === 'SHIP' ? 'CLEAR' : verdict === 'FIX' ? 'BLOCKING' : verdict;

/** What the asking thread is told of a frozen review, once it has ended: what was reviewed and the verdict loom filed,
 * then the reviewer's answer. With no verdict, the reason first, and the answer, if any, said to be none. Bounded like a
 * reply: the answer is cut by its end, never the line. The answer's citations of the container's copy become links to
 * the reviewed commit on the forge (review-citations.ts); the ending was decided before, from the answer as given. */
export function frozenReviewWords(target: Pick<ReviewTarget,'repository'|'head'>, ending: FrozenEnding, given?: string, loop?: { kind: 'review' | 'referee'; next: string }, tickets?: string): string {
  const answer = given === undefined ? undefined : linkReviewCitations(given, target);
  const what = `${loop?.kind === 'referee' ? 'Referee' : 'Frozen review'} of ${target.repository}@${target.head.slice(0, 12)}`;
  // The loop's line is loom's, and it goes first: the reviewer's answer is cut by its end, never loom's line.
  const told = (loop ? `Review loop: ${loop.next}\n\n` : '') + (tickets ? `${tickets}\n\n` : '');
  // With no verdict the reviewer's answer is not relayed at all: loom did not take it, so it reaches no turn as if it
  // were a result (it stays sealed with the review until its keep time, as every answer does).
  const words = ending.verdict !== 'NONE' ? `${what}: VERDICT ${ending.verdict}.\n\n${told}${answer ?? ''}`
    : `${what}: NO VERDICT. ${ending.reason}\n\n${told}` + (answer !== undefined ? FROZEN_ANSWER_WITHHELD : '');
  return words.trimEnd().slice(0, MESSAGE_WORDS_MAX);
}

/** What loom files on the change when a round's end makes the loop an owner's question (review-loop.ts): a merge
 * approval for the head, asked from the conversation that asked for the round. */
const installBeforeMerge = ' When authorized to install this change into the household, call conversation.installAfterMerge with the PR number and full reviewed head before merging into next. Wait until the receipt’s UTC mergeNotBefore instant before issuing the exact-head merge. Use GitHub’s squash method with --squash and --match-head-commit set to the full reviewed SHA.';
type LoopApproval = { change: string; head: string; why: string; details: string; receiptKey?: string };
/** What the asking session is told of the loop once this round is filed, in loom's words, and what loom files with it.
 * `filing`: this round's job and finding lines, which a referee's list must hold though they are not stored yet. */
async function loopTold(service: CommsMessages, target: ReviewTarget, steps: Step[], filing: { job: string; step: number; family: string | null; lines: readonly string[] }):
  Promise<{ next: string; releaseStop?: boolean; approval?: Omit<LoopApproval, 'change' | 'head'> }> {
  const { db } = service, next = nextStep(steps);
  const deciding = steps.at(-1);
  const answerDestination = deciding && deciding.step !== filing.step
    ? `The approval goes to the conversation that asked for step ${deciding.step}.` : 'Its answer comes back here.';
  if(deciding && (next.kind==='done'||next.kind==='approval')){
    const change=db.select({state:changes.state,head:changes.headCommit}).from(changes).where(eq(changes.id,target.change!)).get();
    if(change?.state!=='open'||change.head!==deciding.head)return {releaseStop: true, next:`The reviewed head ${deciding.head} is no longer the open pull request's head. Loom recorded the review and filed no merge approval.${change?.state==='open'?' Ask conversation.review again at the new head.':''}`};
  }
  const failed = `this round gave no verdict. Loom asks again only ${NONE_IN_A_ROW} times in a row and ${NONE_IN_ALL} times in all before the merge is an owner's approval.`;
  switch (next.kind) {
    case 'pending': return { next: steps.some(step => step.pending && step.step !== filing.step)
      ? 'another round of this pull request is still running. Its completion will decide the next step.'
      : 'the other seat of this round is still running; loom tells you when it has ended.' };
    case 'review': return { next: next.retry
      ? `${failed} Ask conversation.review again at the pull request's head${next.mustFix ? ', with the referee\'s MUST-FIX list as the contract' : ''}.`
      : next.mustFix
        ? 'the referee ruled FIX: one more round, on its MUST-FIX list only. Fix those, reply on the pull request to each, push, and ask conversation.review again at the new head with the MUST-FIX list as the contract.'
        : 'fix what is real, reply on the pull request to each finding, push, and ask conversation.review again at the new head.' };
    case 'referee': {
      const held = await heldFindings(db, service.key, target.change!, service.now(), steps, filing);
      const listed = listedFindings(held);
      return { next: `${next.retry ? failed + ' ' : ''}loom calls a referee next. ${next.why} Ask conversation.review again at the pull request's head. Loom gives the referee every finding of the rounds since the last CLEAR or SHIP (${held.findings.length}), listed below; you may add a note to any of them as \`notes\` ({finding: n, note}), and leave none out.` +
        (listed ? `\n\n${listed}` : '') };
    }
    case 'approval': return { next: `${next.why} Loom filed the merge as an approval for an owner and runs no further round: there is nothing more to ask. ${answerDestination}`,
      approval: { why: `The review loop did not settle: ${next.why.charAt(0).toLowerCase()}${next.why.slice(1)}`, details: `${next.why} Loom runs no further round: merge it as it is, or leave it open.` } };
    case 'done': {
      const allowed = carriesMigration(db,target.change!) ? {may:false as const,approval:true as const,reason:MIGRATION_ASKS} : loopMergeAllowance(db, target.change!, next.head, steps);
      const install = target.change?.startsWith('github:sleepunit-agents/loom#') ? installBeforeMerge : '';
      if (allowed.may) return { next: `${next.outcome} on ${next.head.slice(0, 12)}. Check approvals.rule now for kind merge and target ${mergeTargetFor(target.change!, next.head)}. Follow its current ruling. On do, if your instructions authorize merging, merge the ready PR at that exact head with green CI. For a squash merge, skip any session just to bring the base into the branch.` + install };
      if (allowed.approval) return { next: `${next.outcome} on ${next.head.slice(0, 12)}, but ${allowed.reason.charAt(0).toLowerCase()}${allowed.reason.slice(1)} Loom filed it as one; ${answerDestination[0].toLowerCase() + answerDestination.slice(1)}`,
        approval: { why: allowed.reason, details: `The review loop ended ${next.outcome} on this commit. ${allowed.reason}` } };
      return { next: `${next.outcome} on ${next.head.slice(0, 12)}. ${allowed.reason}` };
    }
  }
}

/** What the worker reported of a frozen review's copy at the end of its body (runtime.finish, shared-runtime.ts): its two
 * fingerprints the same, different, or not reported. Kept for the review's ending; this module is the table's one writer. */
export function recordFrozenReviewTree(db: CommsMessages['db'], job: string, tree: 'same' | 'changed' | 'unreported') {
  db.insert(frozenReviewResults).values({ job, tree }).onConflictDoUpdate({ target: frozenReviewResults.job, set: { tree } }).run();
}

/** A frozen review's reply (conversation.message, body-output.ts): the body program's final answer, under the one
 * clientId it is sent with. It is no verdict yet: it is sealed and held, and filed and relayed only once the job has
 * ended (reportFrozenReviewEnd). Held once: another answer for the same job is refused. */
export async function prepareFrozenAnswer(service: CommsMessages, job: string, clientId: string, words: string, model?: string) {
  if (clientId !== FROZEN_REVIEW_REPLY) throw new OperationError('invalid', 'A frozen review answers once, with its final answer');
  const { db } = service, sealed = await service.key.seal(words);
  return () => {
    const held = db.select({ answeredAt: frozenReviewResults.answeredAt, filedAt: frozenReviewResults.filedAt }).from(frozenReviewResults).where(eq(frozenReviewResults.job, job)).get();
    if (held?.answeredAt || held?.filedAt) throw new OperationError('conflict', 'This review has already answered');
    db.insert(frozenReviewResults).values({ job, answer: sealed, model: model ?? null, answeredAt: service.now() })
      .onConflictDoUpdate({ target: frozenReviewResults.job, set: { answer: sealed, model: model ?? null, answeredAt: service.now() } }).run();
    return { seq: 0 };
  };
}

/** A result written to the asking thread is the session's (`sender` its agent, kind reply): a handed-off session's own
 * reply as it gives it, a frozen review's verdict, loom's line about a failed approval. Only `wake` makes it mail: the
 * verdict a watch waits for, delivered by the one rule (wakes.ts, deliverWake) with its marker. Without it the row is in
 * the thread for the member to read and starts no turn. */
type Wake = { facts: Pick<WakeFacts, 'event' | 'outcome' | 'change' | 'number' | 'mergeTargets'>; job: Pick<typeof jobs.$inferSelect, 'id' | 'endedAt' | 'state'> };
const wakeEvent = (job: Wake['job']) => JSON.stringify(['job', job.id, job.endedAt, job.state]);
/** Seal the thread reply before entering the operation transaction. Retries and concurrent
 * attempts use one result per child. Only the originating private thread can receive it. */
export async function prepareReviewResult(service: CommsMessages, cv: typeof conversations.$inferSelect,
  run: string, words: string, model?: string, suffix = '', wake?: Wake) {
  const { db } = service, thread = reviewThread(db, cv);
  if (!thread || !cv.member) throw Error('Review destination unavailable');
  const clientId = 'review:' + cv.id + suffix;
  const message = await service.prepareSend({thread: thread.id, kind: 'reply', sender: cv.agent,
    run, clientId, words, turn: {model}});
  return () => {
    if (reviewThread(db, cv)?.id !== thread.id) throw Error('Review destination changed');
    const prior = db.select().from(messages).where(and(eq(messages.thread, thread.id), eq(messages.sender, cv.agent), eq(messages.clientId, clientId))).get();
    if (prior) return prior;
    const row = message();
    if (!wake) return row;
    const item = deliverWake(db, service.now(), { parent: thread.conversation, child: cv, event: wakeEvent(wake.job), facts: wake.facts, tell: tellMember(service, cv, thread.conversation),
      send: columns => service.threads.conversations.send({conversation:thread.conversation,toKind:'agent',to:cv.agent,
        source:'handoff',sourceId:clientId,fromKind:'agent',fromId:cv.agent,...columns,thread:thread.id,messageSeq:row.seq}) });
    return item ? service.attach(row, item) : row;
  };
}
const tellMember = (service: CommsMessages, cv: typeof conversations.$inferSelect, parent: string) => (words: string, key: string) => {
  service.threads.conversations.send({ toKind: 'person', to: cv.member!, member: cv.member!, source: 'notice', sourceId: key, fromKind: 'unknown', words, refs: [parent] });
};
/** A handed-off session's end, for the thread that asked: one piece of mail, whatever way its job ended, with loom's
 * words from the record (wakes.ts, sessionEndWords) and then the session's own reply when it gave one (it is in the
 * thread already, as it gave it, but it is no mail until now), or why it gave none. Delivered by the one rule (wakes.ts,
 * deliverWake); held, or with no watch standing, nothing is sent. Sealed outside the write. */
async function prepareSessionEnd(service: CommsMessages, cv: typeof conversations.$inferSelect, thread: { id: string; conversation: string },
  job: typeof jobs.$inferSelect, words: string, facts: Wake['facts'], watchId?:string) {
  const { db } = service, sealed = await sealHandoff(service.key, words.slice(0, MESSAGE_WORDS_MAX), service.now(), commsKeepDays(db));
  return () => deliverWake(db, service.now(), { parent: thread.conversation, child: cv, watchId, event: wakeEvent(job), facts, tell: tellMember(service, cv, thread.conversation),
    send: columns => service.threads.conversations.send({ conversation: thread.conversation, toKind: 'agent', to: cv.agent, source: 'handoff', sourceId: watchId ?? 'review:' + cv.id,
      fromKind: 'agent', fromId: cv.agent, words: sealed, ...columns, refs: [cv.id] }) });
}

// Restart may interrupt result encryption after the terminal job transaction committed.
export function recentReviewEnds(service: CommsMessages) {
  const cutoff = new Date(Date.parse(service.now()) - commsKeepDays(service.db) * DAY_MS).toISOString();
  return service.db.select({id: jobs.id}).from(conversations)
    .innerJoin(jobs, eq(jobs.conversation, conversations.id))
    .where(and(eq(conversations.venue, 'handoff'), like(conversations.place, '["codex-review",%'),
      inArray(jobs.state, ['done','failed','lost','stopped']), gte(jobs.endedAt, cutoff))).all();
}

const ENDED = ['done', 'failed', 'lost', 'stopped'] as const;
/** How long after its job ended a frozen review may stay unfiled before the sweep files it with no verdict. Filing
 * takes moments; this is long past any delivery or retry that is still going to succeed. */
export const FROZEN_FILE_GRACE_MS = 60 * 60_000;
/** Why a frozen review the sweep filed has no verdict. */
export const FROZEN_FILED_LATE = 'Loom did not file this review when its job ended, so it was filed later with no verdict.';
/** Every frozen review whose job ended before `before` (or has no end time) and whose result loom has not filed, however
 * long ago: a loom that died between a job's end and its filing and stayed down past the comms keep time, or a filing
 * that kept failing. The sweep files each as no verdict, with the reason, and erases its held answer
 * (shared-root.ts, sweepFrozenReviews; reportReviewEnd with `late`). */
export function unfiledFrozenReviewEnds(db: CommsMessages['db'], before: string): { id: string }[] {
  return db.select({ id: jobs.id, venue: conversations.venue, place: conversations.place, endedAt: jobs.endedAt }).from(jobs)
    .innerJoin(conversations, eq(jobs.conversation, conversations.id))
    .leftJoin(frozenReviewResults, eq(frozenReviewResults.job, jobs.id))
    .where(and(eq(conversations.venue, 'handoff'), like(conversations.place, '["codex-review",%'),
      inArray(jobs.state, ENDED), isNull(frozenReviewResults.filedAt))).all()
    .filter(row => frozenReview(row) && (row.endedAt === null || row.endedAt < before)).map(({ id }) => ({ id }));
}
/** Why a frozen review has no verdict when its job is not the asking conversation's (its agent, member or project
 * differ): never seen, as loom makes the job from the conversation, but filed all the same rather than left pending. */
export const FROZEN_JOB_MISMATCH = 'The review job did not belong to the conversation that asked for it.';
/** Why it has none when the held answer cannot be opened with the household's key. */
export const FROZEN_ANSWER_UNREADABLE = 'Loom could not read the reviewer\'s answer.';

/** Why a handed-off job returned nothing, for the line its parent thread is told: how it ended, the stage its exit
 * code names, and, where the job's row says why it failed (runtime/job-failure.ts), that in plain words. Those words
 * are built from a fixed reason and its numbers, never from anything the harness printed. Times are said in `zone`. */
export function reviewEndReason(job:Pick<typeof jobs.$inferSelect,'state'|'exitCode'|'exitBy'|'failedReason'|'failedDetail'>,zone:string):string{
  const stage=exitStage(job.exitCode,job.exitBy),failure=failureOf(job),why=failure?failureWords(failure,zone):undefined;
  return job.state==='lost'?'worker contact was lost':job.state==='stopped'?'the job was stopped':stage?(why?stage+': '+why:stage):why??'the job ended without returning findings';
}

/** A loop that stalled when its build session ended (t-2456): the change, its head, and what is missing there. */
export type LoopStall = { change: string; number: number; repository: string; head: string; missing: string };
/** The once-only watch that continues a stalled loop: one per change and head, whichever session ends there. */
export const loopStallId = (change: string, head: string): string =>
  'wake-' + createHash('sha256').update(JSON.stringify(['loop-stall', change, head])).digest('hex').slice(0, 32);
/** The loops `session` owns that nobody is left to drive, read once its last job has ended: an open pull request of its
 * own (ownChange) with at least one step, no step pending, no stop card or owner denial, and a loop that asks for a
 * review round or a referee at the head (nextStep), or a CLEAR/SHIP at an older head than the pull request's. Nothing
 * while any job of the session is unended or mail waits in it to start the next one: that job drives the loop. */
export function stalledLoops(db: CommsMessages['db'], session: typeof conversations.$inferSelect): LoopStall[] {
  if (!session.member || !buildSession(session)) return [];
  if (db.select({ state: jobs.state }).from(jobs).where(eq(jobs.conversation, session.id)).all().some(row => jobUnended(row.state))) return [];
  // Only a session whose latest job ended its work (`done`), as for the merge continuation in reportReviewEnd. A Stop
  // pressed by a person ends it `stopped`, and loom never starts that work again on its own (runtime/jobs.ts); a job
  // that failed or was lost is the runtime's to retry, and its end already reaches the owner's thread.
  const latest = db.select({ state: jobs.state }).from(jobs).where(eq(jobs.conversation, session.id)).orderBy(desc(jobs.queuedAt), desc(sql`jobs.rowid`)).limit(1).get();
  if (latest?.state !== 'done') return [];
  if (db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.conversation, session.id), eq(inbox.toKind, 'agent'), eq(inbox.state, 'waiting'), isNull(inbox.job))).limit(1).get()) return [];
  const tickets = db.select({ task: conversationTasks.task }).from(conversationTasks).where(eq(conversationTasks.conversation, session.id)).all().map(row => row.task);
  if (!tickets.length) return [];
  const ids = [...new Set(db.select({ id: changes.id }).from(changes).innerJoin(changeTasks, eq(changeTasks.change, changes.id))
    .where(and(inArray(changeTasks.task, tickets), eq(changes.agent, session.agent), eq(changes.state, 'open'))).all().map(row => row.id))].sort();
  return ids.flatMap(id => {
    const row = db.select().from(changes).where(eq(changes.id, id)).get();
    if (!row || !ownChange(db, session, id) || stoppedLoop(db, id) || lastChangeAnswer(db, id)?.event === 'deny') return [];
    const steps = loopSteps(db, id), last = steps.at(-1);
    if (!last) return [];
    const next = nextStep(steps), moved = row.headCommit !== last.head;
    if (next.kind === 'done' ? !moved : next.kind !== 'review' && next.kind !== 'referee') return [];
    // After new commits the next step is an ordinary round, whatever was due at the older head.
    const ask = moved || next.kind === 'review' ? 'review round' : 'referee';
    const ended = last.outcome ? ` and ended ${last.outcome}` : '';
    const missing = moved ? `no ${ask} was asked at this head; the last round, step ${last.step}, reviewed ${last.head.slice(0, 12)}${ended}`
      : `step ${last.step} reviewed this head${ended}, and no ${ask} was asked after it`;
    return [{ change: id, number: row.number, repository: row.repository.replace(/^github:/, ''), head: row.headCommit, missing }];
  });
}
const stallWords = (stall: LoopStall) => `Review loop stalled at ${stall.head} on ${stall.repository}#${stall.number}: ${stall.missing}.`;
/** What the build session's continuation says: loom's words, sealed like a brief. */
export const loopStallMail = (stall: LoopStall) =>
  `[From loom, not a person speaking: ${stallWords(stall)} The build session that owned the loop ended without asking for it. Ask conversation.review at head ${stall.head} now, or say in your reply why the loop cannot continue.]`;
/** Continue a stalled loop, once per change and head (loopStallId), in the write that handles the session's end: a
 * once-only watch on the build session's own conversation, fired here, whose mail starts the session's next job on its
 * brief's chain (deliverWake: the hourly cap and the chain hold as for every wake). A wake that is held, or a head whose
 * continuation was spent and that is still stalled, tells the member once instead. */
function continueStalledLoop(service: CommsMessages, session: typeof conversations.$inferSelect, stall: LoopStall, sealed: string) {
  const { db } = service, at = service.now(), id = loopStallId(stall.change, stall.head), member = session.member!;
  const notice = (why: string, key = JSON.stringify(['review-loop-stalled', stall.change, stall.head])) => service.threads.conversations.send({ toKind: 'person', to: member, member, project: session.project, agent: session.agent,
    source: 'notice', fromKind: 'unknown', sourceId: key,
    words: `${stallWords(stall)} ${why} Resume the build session to ask for it at the current head.`, refs: [session.id, stall.change] });
  // A continuation already spent at this head: say what it did, never that it woke the session when the cap held it.
  if (db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, id)).get())
    return notice(triggerLogged(db, id, WOKE_LOG) ? 'Loom woke the build session once at this head already, and it ended again without asking.'
      : triggerLogged(db, id, CAPPED_LOG) ? 'Loom held its one wake of the build session at this head at the wake limit, so it has not been woken here.'
      : 'Loom could not wake the build session at this head: its brief carries no member\'s chain.');
  recordWatch(db, at, { id, ownerKind: 'agent', owner: session.agent, sourceKind: 'job', watches: id, lifespan: 'once', targetKind: 'inbox', toKind: 'agent',
    to: session.agent, project: session.project, note: `Wake the build when its review loop stalls at ${stall.head.slice(0, 12)}`, conversation: session.id,
    askedByKind: 'member', askedBy: member });
  const brief = briefChain(db, session.id), held = wakeHeld(db, session.id, at, brief && onward(brief, session.id)), event = JSON.stringify(['loop-stall', stall.change, stall.head]);
  const item = deliverWake(db, at, { parent: session.id, child: session, watchId: id, event,
    facts: { event: 'ended', change: stall.change, number: stall.number }, tell: () => {},
    send: columns => service.threads.conversations.send({ conversation: session.id, toKind: 'agent', to: session.agent, source: 'handoff', sourceId: id,
      fromKind: 'agent', fromId: session.agent, words: sealed, ...columns, project: session.project, member: session.member, agent: session.agent, refs: [session.id] }) });
  // A hold at the cap is its own notice (wakes.ts, cappedNoticeKey), so the later notice of a spent continuation still reaches the member.
  if (held === 'capped') notice(cappedWords(session.id, 'the stalled loop'), cappedNoticeKey(id, event));
  else if (!item) notice('Loom could not wake the build session: its brief carries no member\'s chain.');
}

/** A build can finish its fix after the parent's once-only watch fired on an earlier turn.
 * Tell the member when this turn received the last blocking round and never requested its successor.
 * Read the admitted verdict mail, not the build's reply or an assumption that GitHub already saw its push. */
function flagMissingRound(service: CommsMessages, cv: typeof conversations.$inferSelect, job: typeof jobs.$inferSelect, continued: ReadonlySet<string> = new Set()) {
  if (!cv.member || reviewRequest(cv)?.role?.id !== BUILD_ROLE) return;
  const { db } = service;
  const attempts = buildAttempts(db,cv.id,job);
  const received = db.select({ source: inbox.sourceId }).from(inbox).where(and(inArray(inbox.job, [...attempts]),
    eq(inbox.conversation, cv.id), eq(inbox.source, 'handoff'), like(inbox.sourceId, 'review:%'))).all();
  for (const { source } of received) {
    const child = db.select().from(conversations).where(eq(conversations.id, source!.slice('review:'.length))).get();
    const request = child && reviewRequest(child);
    if (!request?.loop || !request.target?.change || reviewSession(db, child!)?.id !== cv.id) continue;
    const pull = db.select().from(changes).where(eq(changes.id, request.target.change)).get();
    if (pull?.state !== 'open' || pull.project !== cv.project || pull.agent !== cv.agent || continued.has(pull.id)) continue;
    const steps = loopSteps(db, pull.id), last = steps.at(-1);
    if (last?.step !== request.loop.step || last.outcome !== 'BLOCKING') continue;
    const next = nextStep(steps);
    if (next.kind !== 'review' && next.kind !== 'referee') continue;
    service.threads.conversations.send({ toKind: 'person', to: cv.member, member: cv.member,
      project: cv.project, agent: cv.agent, source: 'notice', fromKind: 'unknown',
      sourceId: JSON.stringify(['review-loop-stopped', cv.id, pull.id, last.step]),
      words: `The build session ended after receiving BLOCKING round ${last.step} for ${pull.repository}#${pull.number}. It did not request the next ${next.kind === 'referee' ? 'referee' : 'review round'}. Resume the build session to request it at the current head.`,
      refs: [cv.id, pull.id] });
  }
}

function buildAttempts(db: CommsMessages['db'], conversation: string, job: typeof jobs.$inferSelect) {
  // Confirmed mail stays on the attempt that read it when a retry finishes the same turn.
  const attempts = new Set([job.id]);
  let parent = job.retryOf;
  while (parent && !attempts.has(parent)) {
    const prior = db.select({ retryOf: jobs.retryOf }).from(jobs)
      .where(and(eq(jobs.id, parent), eq(jobs.conversation, conversation))).get();
    if (!prior) break;
    attempts.add(parent);
    parent = prior.retryOf;
  }
  return [...attempts];
}

/** `late`: the sweep's filing of a frozen review left unfiled (unfiledFrozenReviewEnds): no verdict, whatever it says. */
export async function reportReviewEnd(service:CommsMessages, id:string, allowed:(member:string,agent:string,project:string|null)=>boolean,
  commit:(write:()=>void)=>void, late=false) {
  const db=service.db;
  const ended=db.select({job:jobs,cv:conversations}).from(jobs).innerJoin(conversations,eq(jobs.conversation,conversations.id)).where(eq(jobs.id,id)).get();
  // No job or no conversation: nothing to file (a frozen review's record goes with its job, by its foreign key).
  if(!ended)return;
  const {job,cv}=ended;
  // A frozen review is filed whatever else holds: its round must not stay pending, nor its answer held.
  const frozen=frozenReview(cv);
  if(frozen)return reportFrozenReviewEnd(service,job,cv,frozen,allowed,commit,late);
  if(!cv.member || !jobMatchesConversation(job,cv) || !reviewThread(db,cv))return;
  if(!job.endedAt || Date.parse(service.now())-Date.parse(job.endedAt)>=commsKeepDays(db)*DAY_MS)return;
  const pending=()=>db.select({id:jobs.id}).from(jobs).where(eq(jobs.retryOf,id)).get();
  const thread=reviewThread(db,cv)!;
  if(pending() || !allowed(cv.member!,cv.agent,cv.project))return;
  // One wake for a watched session's end (wakes.ts): loom's end words, then the session's reply if it gave one. Its
  // reply was written to the thread as it was given, and was no mail: the parent acts on the session only once its last
  // attempt has ended, the same way whatever its exit. Only a genuine reply is found here: loom writes no reply for it.
  const end=sessionEndWords(db,cv,job),facts={event:'ended' as const,outcome:job.state,...(end.pulls.length===1?{change:end.pulls[0].id,number:end.pulls[0].number}:{})};
  const replied=db.select({words:messages.words,run:messages.run,keepUntil:messages.keepUntil}).from(messages).where(and(eq(messages.thread,thread.id),eq(messages.sender,cv.agent),eq(messages.kind,'reply'),eq(messages.clientId,'review:'+cv.id))).get();
  let reply:string|undefined;
  if(replied?.words)try{reply=await service.key.open(replied.words);}catch{reply=undefined;}
  const worker=reviewRequest(cv)?.role?.id??'Codex';
  const said=replied?(reply===undefined?'Its reply is no longer kept.':`Its reply${replied.run===job.id?'':' (given by an earlier attempt that was retried)'}:\n\n${reply}`)
    :(()=>{const reason=reviewEndReason(job,householdTimezone(db));
      const placementReason=job.exitBy==='loom'&&job.exitCode===LOOM_EXIT.unplaced&&(job.endedNote===REVIEW_ROLE_CHANGED||job.endedNote===reviewBriefExpired(cv))?job.endedNote:undefined;
      return worker+' returned no result for “'+cv.label+'”'+(placementReason?'. '+placementReason:' ('+reason+').');})();
  const attempts=buildAttempts(db,cv.id,job);
  const mail=db.select().from(inbox).where(and(inArray(inbox.job,attempts),eq(inbox.conversation,cv.id))).all();
  const actionsNow=()=>end.pulls.flatMap(p=>{
    const row=db.select().from(changes).where(eq(changes.id,p.id)).get();
    if(!row || !ownChange(db,cv,row.id) || !sessionPulls(db,cv,row.headCommit).some(pull=>pull.id===row.id)) return [];
    const steps=loopSteps(db,row.id), next=nextStep(steps);
    if(next.kind!=='done' || next.head!==row.headCommit) return [];
    const step=steps.at(-1)!.step;
    const seats=db.select({cv:jobs.conversation,at:changeReviewRounds.completedAt}).from(changeReviewRounds)
      .innerJoin(jobs,eq(jobs.id,changeReviewRounds.job)).where(and(eq(changeReviewRounds.change,row.id),eq(changeReviewRounds.step,step))).all();
    const received=seats.some(seat=>mail.some(item=>item.source==='handoff' && item.sourceId==='review:'+seat.cv));
    if(!seats.length || seats.some(seat=>!seat.at || seat.at>job.endedAt! || seat.at===job.endedAt && !received))return [];
    const allowed=loopMergeAllowance(db,row.id,row.headCommit,steps);
    if(!allowed.may && (allowed.approval || !row.draft && row.checks==='passing')) return [];
    const ready=row.draft?'The reviewed pull request is still a draft. If authorized to mark it ready, do so at this head, then recheck CI and the rule. ':'';
    const ci=row.checks==='passing'?'':'Watch CI on this exact head in this turn. Recheck approvals.rule when CI is green. ';
    const install=row.id.startsWith('github:sleepunit-agents/loom#') && row.baseBranch==='next'
      ? installBeforeMerge : '';
    return [{target:mergeTargetFor(row.id,row.headCommit),change:row.id,number:row.number,received,words:ready+ci+'Check approvals.rule for kind merge and target '+mergeTargetFor(row.id,row.headCommit)+'. On do, carry out the authorized merge at this exact head.'+install+' A squash merge needs no follow-on session to bring in the base.'}];
  });
  const actions=actionsNow(), targets=actions.map(action=>action.target);
  const deliver=await prepareSessionEnd(service,cv,thread,job,[end.words,...actions.map(action=>action.words),said].join('\n\n'),
    {...facts,...(targets.length?{mergeTargets:targets}:{})});
  const original=handoffWatchId(cv.id);
  const log=(event:string,note?:string)=>db.select({id:triggerLog.seq}).from(triggerLog).where(and(eq(triggerLog.trigger,original),
    eq(triggerLog.event,event),note===undefined?undefined:eq(triggerLog.note,note))).get();
  // A later attempt only continues a verdict actually assigned to that attempt. A sweep of an old
  // job cannot retroactively turn its end into a wake for a newer verdict, even at the same head.
  const chain=memberChain(db,cv,mail.map(item=>item.id));
  const continuations:{id:string;action:typeof actions[number];send:typeof deliver}[]=[];
  if(chain?.chain[0]===thread.conversation && job.state==='done')for(const action of actions){
    if(!action.received)continue;
    const id='merge-wake-'+createHash('sha256').update(JSON.stringify([cv.id,action.target])).digest('hex');
    const send=await prepareSessionEnd(service,cv,thread,job,action.words,{...facts,change:action.change,number:action.number,mergeTargets:[action.target]},id);
    continuations.push({id,action,send});
  }
  // A loop this session owned and left with nobody to drive it (t-2456): prepared here, as its words are sealed, and
  // continued in the write only if the record still says so.
  const stalls=await Promise.all(stalledLoops(db,cv).map(async stall=>({stall,sealed:await sealHandoff(service.key,loopStallMail(stall),service.now(),commsKeepDays(db))})));
  commit(()=>{
    if(pending() || !allowed(cv.member!,cv.agent,cv.project) || reviewThread(db,cv)?.id!==thread.id)return;
    // Encryption above is async. A push, a new round or a denial during that time must not grant a stale wake.
    if(JSON.stringify(actionsNow())!==JSON.stringify(actions))throw Error('The build’s merge targets changed during wake preparation');
    if(deliver()){
      for(const target of targets)logTrigger(db,service.now(),original,'merge-target',target);
    }else if(continuations.length && log('woke') && !log('fired',wakeEvent(job)) &&
        db.select({state:triggers.state}).from(triggers).where(eq(triggers.id,original)).get()?.state==='fired'){
      for(const {id,action,send} of continuations){
        if(log('merge-target',action.target) || db.select({id:triggers.id}).from(triggers).where(eq(triggers.id,id)).get())continue;
        recordWatch(db,service.now(),{id,ownerKind:'agent',owner:cv.agent,sourceKind:'job',watches:id,lifespan:'once',
          targetKind:'inbox',toKind:'agent',to:cv.agent,project:cv.project,note:'Wake for the completed build review',conversation:thread.conversation,
          askedByKind:'member',askedBy:cv.member!});
        send();
      }
    }
    const still=new Set(stalledLoops(db,cv).map(stall=>JSON.stringify(stall)));
    const continued=new Set<string>();
    for(const {stall,sealed} of stalls)if(still.has(JSON.stringify(stall))){continueStalledLoop(service,cv,stall,sealed);continued.add(stall.change);}
    flagMissingRound(service,cv,job,continued);
  });
}

/** The CRITICAL and MAJOR findings a referee's file left out, as loom named them in the file it sealed in the referee's
 * handoff (review-brief.ts, unseenBlocking); undefined when it left none out, or the handoff is one from before the
 * file (its findings inline, never cut); null when loom can no longer read the handoff. */
/** The finding lines of a review step's other filed seats (their sealed `openFindings`), with who reviewed them. A seat
 * whose lines loom no longer holds gives none. */
async function stepSeatLines(service:CommsMessages,change:string,step:number,except:string):Promise<{family:string|null;lines:string[]}[]>{
  const rows=service.db.select({job:changeReviewRounds.job,family:changeReviewRounds.family,openFindings:changeReviewRounds.openFindings,completedAt:changeReviewRounds.completedAt})
    .from(changeReviewRounds).where(and(eq(changeReviewRounds.change,change),eq(changeReviewRounds.kind,'review'),eq(changeReviewRounds.step,step))).all();
  const seats:{family:string|null;lines:string[]}[]=[];
  for(const row of rows){
    if(row.job===except||row.completedAt===null||!row.openFindings)continue;
    const sealed=handoffEnvelope(row.openFindings);
    if(!sealed||Date.parse(sealed.keepUntil)<=Date.parse(service.now()))continue;
    try{
      const parsed:unknown=JSON.parse(await service.key.open(Buffer.from(sealed.cipher,'base64')));
      seats.push({family:row.family,lines:Array.isArray(parsed)?parsed.filter((line):line is string=>typeof line==='string'):[]});
    }catch{/* A seat loom cannot open gives none. */}
  }
  return seats;
}
/** The findings file of a referee as it was given, from its own sealed handoff: null when loom can no longer read it,
 * undefined when its handoff holds no file. */
async function refereeGiven(service:CommsMessages,cv:typeof conversations.$inferSelect):Promise<string|null|undefined>{
  const request=loopRequest(cv);
  if(!request)return null;
  const item=service.db.select({words:inbox.words,at:inbox.at}).from(inbox).where(and(eq(inbox.conversation,cv.id),eq(inbox.source,'handoff'),
    eq(inbox.toKind,'agent'),eq(inbox.to,cv.agent),eq(inbox.sourceId,JSON.stringify([request.parent,request.clientId])))).get();
  if(!item||handoffDeadline(item,commsKeepDays(service.db))<=Date.parse(service.now()))return null;
  try{
    const envelope=handoffEnvelope(item.words);
    if(!envelope)return null;
    return refereeParts(await service.key.open(Buffer.from(envelope.cipher,'base64')))?.findings;
  }catch{return null;}
}
async function refereeUnseen(service:CommsMessages,cv:typeof conversations.$inferSelect):Promise<string|null|undefined>{
  // The referee's brief and nothing else: the same row the worker's fetch of the file reads (shared-runtime.ts).
  const file=await refereeGiven(service,cv);
  return file===null?null:file===undefined?undefined:unseenBlocking(file);
}
/** The ruling loom keeps for the CRITICAL and MAJOR findings a referee's file left out (refereeUnseen): MUST-FIX, not seen. */
export const unseenRuling=(unseen:string)=>`${unseen}: MUST-FIX, not seen: the referee's findings file left them out, so loom files its ruling as FIX.`;
/** A frozen review's ending, filed and relayed once its job has ended, whichever way it ended (Jobs.end tells loom of
 * every one: shared-root.ts, jobEnded; and recentReviewEnds after a restart). Its verdict is decided here and nowhere
 * else (frozenReviewEnding), filed on its round when it has one and on its own record always, and relayed to the asking
 * thread in the same write. Once: a record already filed is left as it is, and the relay is keyed by its conversation.
 * The round is filed even when the thread can no longer be told (it is gone, or past its keep time). */
async function reportFrozenReviewEnd(service:CommsMessages,ended:typeof jobs.$inferSelect,cv:typeof conversations.$inferSelect,target:ReviewTarget,
  allowed:(member:string,agent:string,project:string|null)=>boolean,commit:(write:()=>void)=>void,late:boolean){
  const db=service.db;
  // Every return below either files the result or leaves nothing that could be filed yet:
  //  - the job has not ended: its end (jobEnded) or the sweep (unfiledFrozenReviewEnds) asks again;
  //  - it is already filed: a filed record holds no answer (its CHECK), and its round was filed in the same write.
  // A write that finds the record moved under it (a late answer or tree, never seen: both need a claimed job) is
  // decided again from what is there now; one that keeps moving throws, and is asked again (shared-root.ts).
  const loopSnapshot=(change:string)=>JSON.stringify([loopSteps(db,change),db.select({head:changes.headCommit,state:changes.state}).from(changes).where(eq(changes.id,change)).get(),db.select({job:changeReviewRounds.job,completedAt:changeReviewRounds.completedAt,
    verdict:changeReviewRounds.verdict,ruling:changeReviewRounds.ruling}).from(changeReviewRounds).where(eq(changeReviewRounds.change,change)).orderBy(changeReviewRounds.job).all()]);
  for(let attempt=0;attempt<3;attempt++){
    const job=db.select().from(jobs).where(eq(jobs.id,ended.id)).get();
    if(!job||!(ENDED as readonly string[]).includes(job.state))return;
    const record=()=>db.select().from(frozenReviewResults).where(eq(frozenReviewResults.job,job.id)).get();
    const before=record();
    if(before?.filedAt)return;
    let answer:string|undefined,unreadable=false;
    if(before?.answer){try{answer=await service.key.open(before.answer);}catch{unreadable=true;}}
    const loop=loopRequest(cv)?.loop,referee=loop?.kind==='referee';
    const given:FrozenEnding=late?{verdict:'NONE',reason:FROZEN_FILED_LATE}:!jobMatchesConversation(job,cv)?{verdict:'NONE',reason:FROZEN_JOB_MISMATCH}
      :unreadable?{verdict:'NONE',reason:FROZEN_ANSWER_UNREADABLE}:frozenReviewEnding(job,before?.tree??null,answer,householdTimezone(db),referee);
    // A referee cannot clear findings it was not given: when the file it was given left out a CRITICAL or MAJOR finding
    // (review-brief.ts, refereeFindings), its SHIP is filed as FIX, with those findings as the MUST-FIX list, and the
    // answer relayed says why. Read from its own sealed handoff, the file as it was given, never rebuilt from what loom
    // holds now: findings can outlive the keep time while it runs. A handoff loom can no longer read cannot show what it
    // was given: the SHIP is no ruling, and the loop asks a referee again (a new handoff), never a MUST-FIX round with
    // nothing on its list.
    const unseen=referee&&given.verdict==='SHIP'?await refereeUnseen(service,cv):undefined;
    const ending:FrozenEnding=unseen===null?{verdict:'NONE',reason:REFEREE_FILE_UNREADABLE}:unseen!==undefined?{verdict:'FIX'}:given;
    if(typeof unseen==='string'&&answer!==undefined)answer=`[loom: this referee ruled SHIP, but its findings file left out CRITICAL or MAJOR findings it could not rule on. Loom files its ruling as FIX, and the MUST-FIX list is those findings: ${unseen}. Answer each of them, with the referee's MUST-FIX lines if it gave any.]\n\n${answer}`;
    const verdict=storedVerdict(ending.verdict);
    // What the loop keeps of the round: who reviewed (the harness the job ran on), and the findings loom counted in a
    // review's answer when it gave a verdict. A referee's counts are not a round's: its ruling is.
    const lines=!referee&&ending.verdict!=='NONE'&&answer!==undefined?findingLines(answer):undefined;
    const counted=lines&&answer!==undefined?severityCounts(answer):undefined;
    // Loom's churn measure: which of the change's files each CRITICAL and MAJOR finding cites (review-loop.ts, CITED_FILES),
    // kept in loom's own line on the round, so the next step can tell whittling from churn without opening sealed words.
    // Matched against the reviewed head's files only: when the change has moved on, its citations are unknown.
    const paths=lines&&target.change?changePaths(db,target.change,target.head):undefined;
    const cited=lines&&paths?blockingCitations(lines,paths):undefined;
    // Its finding lines, sealed, so a referee is given them by loom and not by the session (review-loop.ts, heldFindings).
    // A SHIP filed as FIX keeps the findings its file left out as its MUST-FIX list, whatever lines the referee gave.
    const evidence=referee&&answer&&ending.verdict!=='NONE'
      ?[...(typeof unseen==='string'?[unseenRuling(unseen)]:[]),...refereeLines(answer)]:lines?.map(one=>one.line);
    const openFindings=evidence?.length?await sealHandoff(service.key,JSON.stringify(evidence),service.now(),commsKeepDays(db)):undefined;
    const kept={family:familyOf(job.harness),...(counted??{}),...(openFindings?{openFindings}:{}),...(ending.verdict==='SHIP'||ending.verdict==='FIX'?{ruling:ending.verdict}:{})};
    // Where the asker is told: its thread, or the build session that asked (review-place.ts, reviewSession), as mail that
    // starts that session's next job. That mail is the loop's wake-up on the review's end.
    const thread=reviewThread(db,cv),session=thread?undefined:reviewSession(db,cv);
    // An ended job with no end time is told nobody (it cannot be said to be fresh) and filed all the same.
    const fresh=!!job.endedAt&&Date.parse(service.now())-Date.parse(job.endedAt)<commsKeepDays(db)*DAY_MS;
    const same=()=>thread?reviewThread(db,cv)?.id===thread.id:!!session&&reviewSession(db,cv)?.id===session.id;
    const tell=()=>(!!thread||!!session)&&!!cv.member&&fresh&&jobMatchesConversation(job,cv)&&allowed(cv.member,cv.agent,cv.project)&&same();
    const {openFindings:_sealed,...asFiled}=kept;
    // Encryption yields: another seat can finish before this write. Compare the whole loop snapshot
    // inside the write and prepare again if it moved, so exactly the final seat announces completion.
    const snapshot=loop&&target.change?loopSnapshot(target.change):undefined;
    const steps=loop&&target.change?loopSteps(db,target.change,{job:job.id,verdict,ruling:null,critical:null,major:null,minor:null,nit:null,...asFiled,...(cited?{cited}:{})}):undefined;
    const told=steps&&loop?await loopTold(service,target,steps,{job:job.id,step:loop.step,family:kept.family,lines:(lines??[]).map(one=>one.line)}):undefined;
    const deciding = steps?.at(-1);
    // The owner can request another round while this one runs. Its result may already be filed by the
    // time the older job ends. The latest step owns the merge question, its evidence and any release.
    const otherStep = deciding && loop && deciding.step !== loop.step && (told?.approval || told?.releaseStop);
    const previous = otherStep
      ? db.select({job:jobs.id,cv:conversations}).from(changeReviewRounds)
        .innerJoin(jobs,eq(jobs.id,changeReviewRounds.job)).innerJoin(conversations,eq(conversations.id,jobs.conversation))
        .innerJoin(frozenReviewResults,eq(frozenReviewResults.job,jobs.id))
        .where(and(eq(changeReviewRounds.change,target.change!),eq(changeReviewRounds.step,deciding.step),
          eq(changeReviewRounds.headCommit,deciding.head),eq(changeReviewRounds.verdict,frozenReviewResults.verdict),
          isNotNull(frozenReviewResults.filedAt))).orderBy(changeReviewRounds.seat).get() : undefined;
    if (otherStep && !previous)
      throw new Error('The deciding review step has no filed frozen result');
    const decisionCv=previous?.cv??cv,decisionLoop=previous?loopRequest(previous.cv)?.loop:loop;
    // The findings that do not block become tickets (review-tickets.ts): a CLEAR's MINOR and NIT findings, a SHIP's
    // POLISH ones and the MINOR and NIT it did not rule WRONG. Filed before the round, once a finding a change (a retry
    // finds them filed), and never in the way of the round: what fails is said in its words.
    let ticketWords:string|undefined;
    // Only findings whose own round's request asked for it (`fileFindings`): their words become tickets the change's
    // project members read. A review step files once its outcome is known: when its last seat files and every seat said
    // CLEAR, with every seat's findings. A referee's SHIP files the findings of the file it was given.
    const stepNow=loop&&steps?steps.find(one=>one.step===loop.step):undefined;
    const clearStep=!referee&&ending.verdict==='CLEAR'&&stepNow?.outcome==='CLEAR'&&!stepNow.pending;
    // Nothing at all when no request of the change asked: its findings stay sealed, and nothing is said of them.
    // The round's own request must have asked (directly, or carried on in its conversation: handoff.ts, loopFor), and
    // then each finding's own round too: a referee's asker who did not ask files nobody's findings.
    const asked=target.change&&loop?.fileFindings&&(clearStep||ending.verdict==='SHIP'&&referee&&unseen===undefined)?stepsAsked(db,target.change):undefined;
    if(target.change&&loop&&answer!==undefined&&asked){
      try{
        const headOf=new Map((steps??[]).map(one=>[one.step,one.head] as const));
        // Who reviewed each step: the agent of its review job, credited with its findings' tickets.
        const reviewerOf=new Map(db.select({step:changeReviewRounds.step,agent:jobs.agent}).from(changeReviewRounds).innerJoin(jobs,eq(jobs.id,changeReviewRounds.job))
          .where(and(eq(changeReviewRounds.change,target.change),eq(changeReviewRounds.kind,'review'))).all().flatMap(row=>row.step===null?[]:[[row.step,row.agent] as const]));
        let findings:FindingToFile[]|undefined,unasked=0,cut:string|undefined;
        const eligible=(line:string,step:number,family:string|null,polish:boolean):FindingToFile[]=>{
          const severity=findingLines(line)[0]?.severity;
          if(!severity)return [];
          if(asked.get(step)!==true){unasked++;return [];}
          return [{line,severity,step,family,...(polish?{polish:true}:{}),...(headOf.has(step)?{head:headOf.get(step)}:{}),...(reviewerOf.has(step)?{reviewer:reviewerOf.get(step)}:{})}];
        };
        if(referee){
          // The numbered list the referee ruled on, as it was given: never rebuilt from what loom holds now, which can
          // have lost a round to its keep time and so be numbered otherwise.
          const file=await refereeGiven(service,cv);
          const held=typeof file==='string'?givenFindings(file):undefined;
          const ruled=held?refereeRulings(refereeLines(answer),Math.max(0,...held.map(h=>h.n))):undefined;
          if(typeof file==='string')cut=cutFindings(file);
          findings=held&&ruled?held.flatMap(h=>{
            const severity=findingLines(h.line)[0]?.severity,ruling=ruled.get(h.n);
            const files=ruling==='POLISH'||(severity==='minor'||severity==='nit')&&ruling!=='WRONG'&&ruling!=='MUST-FIX';
            return files?eligible(h.line,h.step,h.family,ruling==='POLISH'):[];
          }):undefined;
        }
        else{
          // Every seat of this step, read from the step's own rounds (never from what loom holds since the last CLEAR,
          // which a later step filed first can have passed): the others as filed, this one as it files now, its whole lines.
          const seats=await stepSeatLines(service,target.change,loop.step,job.id);
          findings=[...seats,{family:kept.family,lines:(lines??[]).map(one=>one.full??one.line)}].flatMap(seat=>seat.lines.flatMap(line=>{
            const severity=findingLines(line)[0]?.severity;
            return severity==='minor'||severity==='nit'?eligible(line,loop.step,seat.family,false):[];
          }));
        }
        ticketWords=findings===undefined?FINDINGS_UNFILED
          :findingTicketsWords(fileFindingTickets(db,()=>service.now(),{change:target.change,head:target.head,reviewer:job.agent,asker:cv.agent,conversation:cv.id,findings}),{unasked,...(cut?{cut}:{})})||undefined;
      }catch{ticketWords=FINDINGS_UNFILED;}
    }
    const words=frozenReviewWords(target,ending,answer,told&&loop?{kind:loop.kind,next:told.next}:undefined,ticketWords),model=before?.model??undefined;
    // The sweep's relay is a courtesy: one that cannot be prepared does not keep the round pending.
    // The verdict is the asking thread's wake: its watch fires with it, once (wakes.ts).
    const prepare=()=>thread?prepareReviewResult(service,cv,job.id,words,model,'',{facts:{event:'verdict',outcome:ending.verdict,...(target.change?{change:target.change}:{})},job}):prepareSessionResult(service,cv,session!,words);
    const relay=!tell()?undefined:late?await prepare().catch(()=>undefined):await prepare();
    // Prepare truthful failure mail separately. A failed card leaves the round pending and retryable;
    // it must not consume the success receipt or announce an approval that does not exist.
    const failureWords = "Loom could not file the owner's merge approval. No approval card was filed; this review result remains pending and loom will retry filing it. No merge is permitted.";
    const failureRelay = told?.approval && tell() ? (thread
      // In the thread for the member to read; no mail and no wake: the round stays pending and loom files it again.
      ? await prepareReviewResult(service,cv,job.id,failureWords,model,':approval-failed')
      : await prepareSessionResult(service,cv,session!,failureWords,':approval-failed')) : undefined;
    let filed=false,approvalFailed=false;
    commit(()=>{
      const now=record();
      if(now?.filedAt){filed=true;return;}
      if((now?.answeredAt??null)!==(before?.answeredAt??null) || (now?.tree??null)!==(before?.tree??null))return;
      if(snapshot!==undefined&&target.change&&loopSnapshot(target.change)!==snapshot)return;
      if(told?.approval&&target.change&&loop){
        try{
          if(!decisionLoop||!deciding||decisionLoop.step!==deciding.step)throw new Error('The deciding review request is unavailable');
          fileLoopApproval(service,decisionCv,previous?reviewSession(db,decisionCv):session,decisionLoop,
            {change:target.change,head:deciding.head,...told.approval},briefChain(db,decisionCv.id));
        }
        catch{if(failureRelay&&tell())failureRelay();approvalFailed=true;return;}
      }
      const at=service.now();
      db.insert(frozenReviewResults).values({job:job.id,verdict,filedAt:at,answer:null})
        .onConflictDoUpdate({target:frozenReviewResults.job,set:{verdict,filedAt:at,answer:null}}).run();
      const line=ending.verdict==='NONE'?ending.reason:`VERDICT ${ending.verdict}.`+(counted?` Loom counted ${counted.critical} CRITICAL, ${counted.major} MAJOR, ${counted.minor} MINOR and ${counted.nit} NIT.`:'')+` ${FROZEN_FINDINGS_SEALED}`+(cited?citedLine(cited):'');
      // Reserve the first line for the coordinator even if a job's diagnostic text happens to begin with it.
      const findings = line.startsWith(RELEASED_REVIEW_STOP) ? 'Review result: ' + line : line;
      const store=changeReviewStore(db,service.now);
      store.fileFrozen(job.id,verdict,findings,kept);
      if(told?.releaseStop)store.releaseFiledStop(previous?.job ?? job.id);
      // A watch whose verdict can no longer be told never fires: it is stopped with the filing, not left standing.
      if(!relay&&thread)stopHandoffWatch(db,at,cv.id,'The review was filed, and its thread could not be told.');
      if(relay&&tell()){
        if(!late)relay();
        // Filed by the sweep even when the thread's destination moved under it: the round is what must not wait.
        else{try{db.transaction(()=>relay());}catch{}}
      }
      filed=true;
    });
    if(approvalFailed)throw new Error("Loom could not file the review approval; the result remains pending for retry");
    if(filed)return;
  }
  throw new Error('A frozen review\'s record kept changing while loom filed it');
}

/** The asking build session's copy of a frozen review's end (review-place.ts, reviewSession): mail in its conversation,
 * sealed like a handoff brief, from the agent, on its member's word. It waits for the session's job to end and starts
 * its next one, so the session that asked comes back to the verdict. Once: keyed by the review's conversation. Held,
 * like every wake, while the cap holds the session (wakes.ts, capHolds): no mail, so no job runs there, and the member
 * is told once for this verdict instead; the verdict stays filed on the loop for the session to read when resumed. */
async function prepareSessionResult(service:CommsMessages,cv:typeof conversations.$inferSelect,session:typeof conversations.$inferSelect,words:string,suffix=''){
  const {db}=service,sealed=await sealHandoff(service.key,words,service.now(),commsKeepDays(db)),sourceId='review:'+cv.id+suffix;
  return ()=>{
    const prior=db.select({id:inbox.id}).from(inbox).where(and(eq(inbox.conversation,session.id),eq(inbox.source,'handoff'),eq(inbox.sourceId,sourceId))).get();
    if(prior)return prior;
    if(capHolds(db,session.id,service.now())){
      // Filed as a once-only watch on the session, fired and held here, so the hold is logged on the session's conversation
      // like any other (wakes.ts, logCapped): it stands past the hour until the member writes there.
      const at=service.now(),watch=verdictWatchId(session.id,sourceId);
      if(!db.select({id:triggers.id}).from(triggers).where(eq(triggers.id,watch)).get()){
        recordWatch(db,at,{id:watch,ownerKind:'agent',owner:session.agent,sourceKind:'job',watches:watch,lifespan:'once',targetKind:'inbox',toKind:'agent',to:session.agent,
          project:session.project,note:`Wake the build with the verdict of “${cv.label}”`,conversation:session.id,askedByKind:'member',askedBy:cv.member!});
        firedOutside(db,at,watch,sourceId);
        logCapped(db,at,watch);
      }
      service.threads.conversations.send({toKind:'person',to:cv.member!,member:cv.member!,source:'notice',sourceId:cappedNoticeKey(watch,sourceId),
        fromKind:'unknown',words:cappedWords(session.id,'the verdict of “'+cv.label+'”'),refs:[session.id,cv.id]});
      return undefined;
    }
    // On the chain the review's brief came on, if any: the session that asked is on it, and its next job continues it.
    // Off a chain, it carries the word its brief carried and no other: loom never stamps a member's word it did not read.
    const chain=suffix?undefined:briefChain(db,cv.id),word=briefWord(db,cv.id);
    return service.threads.conversations.send({conversation:session.id,toKind:'agent',to:cv.agent,source:'handoff',sourceId,fromKind:'agent',fromId:cv.agent,
      words:sealed,...(chain&&!suffix?chainColumns(onward(chain,cv.id),cv.member!):word?{onWordKind:word.kind,onWord:word.id}:{}),project:session.project,member:session.member,agent:cv.agent,refs:[cv.id]});
  };
}

/** A merge the loop leaves to an owner (review-loop.ts): a change with a schema migration that ended CLEAR or SHIP, or a
 * second referee FIX. Filed as a merge approval for the head, from the conversation that asked for the round, so its
 * answer goes back there; never answered by a standing rule (the household's owners decide it). One per asking conversation and head: a card
 * already waiting or allowed for it is the same question. */
export function fileLoopApproval(service:CommsMessages,cv:typeof conversations.$inferSelect,session:typeof conversations.$inferSelect|undefined,loop:ReviewLoop,a:LoopApproval,chain?:Chain){
  const {db}=service,asker=session??(()=>{const parent=loopRequest(cv)?.parent;const row=parent?db.select({cv:conversations}).from(jobs).innerJoin(conversations,eq(conversations.id,jobs.conversation)).where(eq(jobs.id,parent)).get():undefined;return row?.cv;})();
  const change=db.select().from(changes).where(eq(changes.id,a.change)).get();
  if(!asker||!change)throw new Error('The review approval destination is unavailable');
  if(change.headCommit!==a.head||change.state!=='open')throw new OperationError('conflict','The reviewed head is no longer open');
  const target=mergeTargetFor(a.change,a.head);
  const existing=db.select().from(approvals).where(and(eq(approvals.agent,cv.agent),eq(approvals.kind,'merge'),eq(approvals.target,target),eq(approvals.conversation,asker.id),inArray(approvals.state,['pending','allowed']),a.why.startsWith(LOOP_STOPPED)?and(eq(approvals.why,a.why),loopStopCard(db,approvals.id)):undefined)).get();
  const watch=(row:typeof approvals.$inferSelect)=>{
    if(row.state==='pending'&&row.conversation===asker.id&&chain)setApprovalWatch(db,service.now(),asker,row.id,chain);
    return row;
  };
  if(existing){
    watch(existing);
    if(!a.why.startsWith(LOOP_STOPPED))approvalService(db,undefined,service.now).retainLoopEvidence(existing.id,loop.step);
    // Both preparations can pass admission before either writes. Keep each request's retry identity on the shared card.
    if(a.receiptKey)return approvalService(db,undefined,service.now).retainRequestReceipt(existing.id,a.receiptKey);
    return existing;
  }
  const what=`Merge ${change.repository}#${change.number} at ${a.head.slice(0,12)}`;
  // A session handed off from a member's project-less conversation (their Boards) has no project. Its card carries the
  // change's project, as a card that conversation files itself does on the chain (shared-work-body.ts, `merge`), when the
  // member reaches that project: an owner's Allow is held to the change's project (changes-answers.ts), and the session
  // acts on a merge card in a project its member reaches (`isMine`). With none, no Allow could ever match it (t-2479).
  const reached=(member:string|null,id:string|null):id is string=>{
    if(!member||!id)return false;
    const sharing=sharedSharing(db);
    return Object.hasOwn(sharing.projects,id)&&holds(rules.project,addressee(member),{id},sharing);
  };
  const project=asker.project??(reached(asker.member,change.project)?change.project:null);
  return db.transaction(()=>{
    const card=approvalService(db,undefined,service.now).request({kind:'merge',target,what,why:a.why,agent:cv.agent,askedFrom:asker.id,actingFor:workPrincipal(cv.agent,asker),
      project,member:asker.member,conversation:asker.id,minutes:1440,ask:`${what}?`,ifYes:'The session that asked merges it at that commit once CI is green.',ifNo:'It stays open.',
      details:`${a.details}${a.receiptKey?' '+a.receiptKey:''} Review loop step ${loop.step}; CI is ${change.checks} on this commit.`},undefined,false,a.why.startsWith(LOOP_STOPPED),loop.step);
    return watch(card);
  });
}
