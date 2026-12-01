import { and, desc, eq, isNull, like, or, sql } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { COMMIT } from '../../apps/merge-target.js';
import { jobUnended } from '../data/job-states.js';
import { changeReviewRounds, conversations, inbox, jobs, threads } from '../data/schema.js';

export const NO_SECOND_FAMILY = 'No eligible family for the second review seat';
export const REVIEW_ROLE_CHANGED = 'The requested work role changed or was removed.';
export const reviewBriefExpired = (cv: {handoffNotBefore: string | null}) =>
  cv.handoffNotBefore ? 'The scheduled handoff brief expired.' : 'The handoff brief expired.';

type ConversationScope = Pick<typeof conversations.$inferSelect, 'agent' | 'member' | 'project'>;

export function jobMatchesConversation(job: ConversationScope, cv: ConversationScope) {
  return job.agent === cv.agent && job.member === cv.member && job.project === cv.project;
}

/** What a frozen review (conversation.review) looks at, fixed when it was asked for and kept in the child
 * conversation's place, which never changes: the repository (`owner/name` on GitHub), the exact commit, the commit its
 * diff is taken against (a pull request's merge base with its base branch, or a commit's first parent), the pull
 * request loom follows when it is one (`changes.id`, the round is filed on it), and the round's tier. */
export interface ReviewTarget { repository: string; head: string; base: string; change: string | null; tier: 'medium' | 'high' }
const SHA = COMMIT, REPOSITORY = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
/** A repository as a frozen review names it: `owner/name`, each part 1 to 100 of GitHub's characters, neither `.` nor `..`. */
export function reviewRepository(value: string): boolean {
  // GitHub gives no repository a name ending in `.git`; one asked for so would be fetched as `….git.git`.
  return REPOSITORY.test(value) && !value.split('/').some(part => part === '.' || part === '..') && !/\.git$/i.test(value);
}
export function reviewTarget(value: unknown): ReviewTarget | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join() !== 'base,change,head,repository,tier') return;
  if (typeof v.repository !== 'string' || !reviewRepository(v.repository)) return;
  if (typeof v.head !== 'string' || !SHA.test(v.head) || typeof v.base !== 'string' || !SHA.test(v.base)) return;
  if (v.change !== null && (typeof v.change !== 'string' || !v.change.length || v.change.length > 300)) return;
  if (v.tier !== 'medium' && v.tier !== 'high') return;
  return { repository: v.repository, head: v.head, base: v.base, change: v.change as string | null, tier: v.tier };
}

/** What the review loop (review-loop.ts) fixed of a frozen review of a pull request when it was asked for: a review or a
 * referee, the loop step and seat it is, the change's author (the harness, model and family of the author's job), and
 * the model families its placement tries in order (none for a high tier's second seat, whose order is decided once its
 * `sibling`, the first seat's conversation, is placed). Kept in the place, so it never changes. */
export interface ReviewLoop {
  kind: 'review' | 'referee'; step: number; seat: 1 | 2;
  author: { harness: string | null; model: string; family: string | null };
  families: string[]; sibling: string | null;
  /** The request asked that the findings that do not block become tickets (review-tickets.ts), or an earlier request of
   * the same change did: the round's findings are then readable by the change's project members. */
  fileFindings?: true;
}
const FAMILY = /^[a-z0-9-]{1,40}$/;
export function reviewLoop(value: unknown): ReviewLoop | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).filter(key => key !== 'fileFindings').sort().join() !== 'author,families,kind,seat,sibling,step') return;
  if (v.fileFindings !== undefined && v.fileFindings !== true) return;
  if (v.kind !== 'review' && v.kind !== 'referee') return;
  if (typeof v.step !== 'number' || !Number.isSafeInteger(v.step) || v.step < 1 || (v.seat !== 1 && v.seat !== 2)) return;
  if (!Array.isArray(v.families) || v.families.length > 10 || !v.families.every(f => typeof f === 'string' && FAMILY.test(f))) return;
  if (v.sibling !== null && (typeof v.sibling !== 'string' || !v.sibling.length || v.sibling.length > 200)) return;
  if ((v.seat === 2) !== (v.sibling !== null) || v.seat === 2 && v.kind === 'referee') return;
  const a = v.author as Record<string, unknown> | null;
  if (!a || typeof a !== 'object' || Object.keys(a).sort().join() !== 'family,harness,model') return;
  if (a.harness !== null && (typeof a.harness !== 'string' || a.harness.length > 100) || typeof a.model !== 'string' || a.model.length > 200
    || a.family !== null && (typeof a.family !== 'string' || !FAMILY.test(a.family))) return;
  return { kind: v.kind, step: v.step, seat: v.seat, author: { harness: a.harness as string | null, model: a.model, family: a.family as string | null },
    families: [...v.families as string[]], sibling: v.sibling as string | null, ...(v.fileFindings === true ? { fileFindings: true as const } : {}) };
}

/** A distinct child conversation for each request, including parallel requests from one job. A frozen review's
 * target is its sixth part, so what it reviews is fixed with the conversation itself; the loop's record of it, when
 * it is a pull request's, is its seventh. */
export function reviewPlace(parent: string, clientId: string, role?:{id:string;revision:string}, target?: ReviewTarget, loop?: ReviewLoop) {
  if (target && !role) throw new Error('A frozen review runs in a work role');
  if (loop && !target?.change) throw new Error('A review loop is a pull request\'s');
  // The target is read back by the strict shape before the place is made: a place loom writes is one it can read.
  if (target && !reviewTarget(target)) throw new Error('Invalid frozen review target');
  if (loop && !reviewLoop(loop)) throw new Error('Invalid review loop');
  return JSON.stringify(['codex-review', parent, clientId, ...(role?[role.id,role.revision]:[]), ...(target?[JSON.stringify(target)]:[]), ...(loop?[JSON.stringify(loop)]:[])]);
}

/** A handed-off review's place that loom cannot read: it starts as one, but it is no request loom made, or its
 * frozen target does not parse by the strict shape (reviewTarget). Such a conversation is never an ordinary
 * handoff: its job is unrunnable and ended unplaced (dispatcher.ts), so it gets no secret, kit or mount. */
export const REVIEW_PLACE_UNREADABLE = 'The review this session was asked for could not be read, so it was not run.';
export function unrunnableReview(cv: {venue: string; place: string}): boolean {
  return cv.venue === 'handoff' && cv.place.startsWith('["codex-review",') && !reviewRequest(cv);
}

export function reviewRequest(cv: {venue: string; place: string}) {
  if (cv.venue !== 'handoff' || !cv.place.startsWith('["codex-review",')) return;
  try {
    const parts: unknown = JSON.parse(cv.place);
    if (Array.isArray(parts) && (parts.length === 3 || parts.length === 5 || parts.length === 6 || parts.length === 7) && parts.every(p => typeof p === 'string')) {
      let target: ReviewTarget | undefined, loop: ReviewLoop | undefined;
      if (parts.length >= 6) { try { target = reviewTarget(JSON.parse(parts[5] as string)); } catch { return; } }
      if (parts.length === 7) { try { loop = reviewLoop(JSON.parse(parts[6] as string)); } catch { return; } }
      // A sixth part that is not a whole target, or a seventh that is not a whole loop record of a pull request's
      // review, is no request loom made: nothing is run for it (unrunnableReview).
      if (parts.length >= 6 && !target || parts.length === 7 && (!loop || !target?.change)) return;
      return {parent:parts[1] as string, clientId:parts[2] as string, role:parts.length>=5?{id:parts[3] as string,revision:parts[4] as string}:undefined,
        ...(target ? {target} : {}), ...(loop ? {loop} : {})};
    }
  } catch { /* An ordinary handoff place has no review destination. */ }
}

/** The frozen review a conversation is, if it is one: what conversation.review pinned. */
export function frozenReview(cv: {venue: string; place: string}): ReviewTarget | undefined {
  return reviewRequest(cv)?.target;
}

export function reviewParent(cv: {venue: string; place: string}) {
  return reviewRequest(cv)?.parent;
}

export function reviewThread(db: DataDatabase, cv: typeof conversations.$inferSelect) {
  const parent = reviewParent(cv);
  if (!parent || !cv.member) return;
  const origin = db.select({cv: conversations, thread: threads, agent: jobs.agent, member: jobs.member, project: jobs.project}).from(jobs)
    .innerJoin(conversations, eq(jobs.conversation, conversations.id))
    .innerJoin(threads, eq(threads.conversation, conversations.id))
    .where(and(eq(jobs.id, parent), eq(jobs.agent, cv.agent))).get();
  if (origin?.cv.venue === 'loom' && jobMatchesConversation(origin,origin.cv) && origin.cv.agent === cv.agent && origin.cv.project === cv.project &&
      origin.cv.member === cv.member && origin.cv.direct === cv.direct && !origin.thread.archivedAt) return origin.thread;
}

/** The work role whose session drives its own pull request's review loop (review-loop.ts). */
export const BUILD_ROLE = 'build';
/** The build session a frozen review of a pull request was asked from, when it was not asked from a thread: its parent
 * job's conversation, a private handed-off session in the build role (not itself a review) of the same agent, member,
 * project and room. The review's end goes to it as mail, which starts that session's next job (review-result.ts). */
export function reviewSession(db: DataDatabase, cv: typeof conversations.$inferSelect) {
  const request = reviewRequest(cv);
  if (!request?.target?.change || !cv.member) return;
  const origin = db.select({cv: conversations, agent: jobs.agent, member: jobs.member, project: jobs.project}).from(jobs)
    .innerJoin(conversations, eq(jobs.conversation, conversations.id)).where(and(eq(jobs.id, request.parent), eq(jobs.agent, cv.agent))).get();
  const asked = origin && reviewRequest(origin.cv);
  if (origin && asked && !asked.target && asked.role?.id === BUILD_ROLE && jobMatchesConversation(origin, origin.cv) && origin.cv.agent === cv.agent &&
      origin.cv.project === cv.project && origin.cv.member === cv.member && origin.cv.direct === cv.direct) return origin.cv;
}

/** A note can reach a running session with an originating member thread. Frozen reviews stay isolated. */
export function acceptsSessionNotes(db:DataDatabase,cv:typeof conversations.$inferSelect){
  const request=reviewRequest(cv);
  return !!request&&!request.target&&!!reviewThread(db,cv);
}

/** Anchor the trace to the current turn, or the last build turn while its review or verdict mail is pending. */
export function sessionNoteJob(db:DataDatabase,cv:typeof conversations.$inferSelect){
  const latest=db.select({id:jobs.id,state:jobs.state}).from(jobs).where(eq(jobs.conversation,cv.id))
    .orderBy(desc(jobs.queuedAt),desc(sql`jobs.rowid`)).limit(1).get();
  if(!latest || jobUnended(latest.state))return latest;
  if(reviewRequest(cv)?.role?.id!==BUILD_ROLE)return;
  const verdict=db.select({id:inbox.id}).from(inbox).where(and(eq(inbox.conversation,cv.id),eq(inbox.toKind,'agent'),
    eq(inbox.to,cv.agent),eq(inbox.source,'handoff'),like(inbox.sourceId,'review:%'),eq(inbox.state,'waiting'),isNull(inbox.job))).get();
  if(verdict)return latest;
  // The brief reserves the round before a reviewer has a job. Once placed, its round stays pending until filed.
  const reviews=db.select({child:conversations}).from(conversations)
    .innerJoin(inbox,eq(inbox.conversation,conversations.id))
    .leftJoin(jobs,eq(jobs.conversation,conversations.id))
    .leftJoin(changeReviewRounds,eq(changeReviewRounds.job,jobs.id))
    .where(and(eq(conversations.agent,cv.agent),eq(conversations.venue,'handoff'),eq(inbox.source,'handoff'),
      or(and(isNull(jobs.id),eq(inbox.state,'waiting'),isNull(inbox.job)),
        and(sql`${changeReviewRounds.job} is not null`,isNull(changeReviewRounds.completedAt))))).all();
  if(reviews.some(({child})=>reviewSession(db,child)?.id===cv.id))return latest;
}
