import { and, desc, eq, getTableColumns, isNull, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { changes, conversations, inbox, jobs, changeReviewRounds as rounds } from '../core/data/schema.js';
import { familyOf, RELEASED_REVIEW_STOP } from '../core/conversations/review-loop.js';
import { frozenReview, type ReviewLoop, type ReviewTarget } from '../core/conversations/review-place.js';

type Review = typeof rounds.$inferSelect;
type Assignment = Pick<Review, 'job' | 'change' | 'headCommit' | 'tier' | 'round'>;
type Receipt = Pick<Assignment, 'job' | 'change' | 'headCommit'> & {
  verdict: NonNullable<Review['verdict']>;
  findings: string;
};

export function hasChangeReview(db: DataDatabase, job: string): boolean {
  return !!db.select({ job: rounds.job }).from(rounds).where(eq(rounds.job, job)).get();
}

/** A cold review: a round that is not a frozen review's, run by a worker's own review executor and filed with the
 * job's finish (shared-runtime.ts). A frozen review (below) has a body of its own; its round is filed once its job has ended. */
export function coldReviewJob(db: DataDatabase, job: string): boolean {
  return hasChangeReview(db, job) && !frozenReviewOf(db, job);
}

/** What a job reviews when it is a frozen review (conversation.review): the target pinned in its conversation's place. */
export function frozenReviewOf(db: DataDatabase, job: string): ReviewTarget | undefined {
  const cv = db.select({ venue: conversations.venue, place: conversations.place }).from(jobs)
    .innerJoin(conversations, eq(conversations.id, jobs.conversation)).where(eq(jobs.id, job)).get();
  return cv ? frozenReview(cv) : undefined;
}

/** A job handed no secret, no kit and no retry: any review, cold or frozen. */
export function reviewJob(db: DataDatabase, job: string): boolean {
  return hasChangeReview(db, job) || !!frozenReviewOf(db, job);
}

/** The reviewer's verdict, by one rule for every harness and from the last line alone: trimmed of trailing space, it is
 * exactly `VERDICT: CLEAR` or `VERDICT: BLOCKING`. Nothing above it is read for a verdict, so a line the reviewer
 * quotes (a `- MAJOR version bump`) cannot change one. No such line: no verdict. */
export function replyVerdict(reply: string): 'CLEAR' | 'BLOCKING' | undefined {
  const last = reply.trimEnd().split('\n').at(-1)?.trimEnd();
  return last === 'VERDICT: CLEAR' ? 'CLEAR' : last === 'VERDICT: BLOCKING' ? 'BLOCKING' : undefined;
}
/** What a round records of a reply that gave no verdict. */
export const NO_VERDICT = 'The reviewer did not return a final verdict.';
export const TREE_CHANGED = 'The reviewed files changed during the round.';

/** A cold review's round still open when its job ends is closed with no verdict. Not a frozen review's: its round is
 * filed once its job has ended, from its held answer and how it ended (core/conversations/review-result.ts). */
export function closePendingReview(db: DataDatabase, job: string, at: string) {
  if (frozenReviewOf(db, job)) return;
  db.update(rounds).set({ verdict: 'NONE', findings: 'The job ended without a reviewer report.', completedAt: at })
    .where(and(eq(rounds.job, job), isNull(rounds.completedAt))).run();
}

/** Internal coordinator storage. Caller authenticates the reporting job before filing its receipt. */
export function changeReviewStore(db: DataDatabase, now = () => new Date().toISOString()) {
  function assign(input: Assignment) {
    return db.transaction(tx => {
      const existing = tx.select().from(rounds).where(eq(rounds.job, input.job)).get();
      if (existing) {
        if (existing.change !== input.change || existing.headCommit !== input.headCommit ||
            existing.tier !== input.tier || existing.round !== input.round) throw new Error('Review job already assigned');
        return existing;
      }
      const job = tx.select({ state: jobs.state, kind: jobs.startedByKind }).from(jobs).where(eq(jobs.id, input.job)).get();
      if (!job || job.state !== 'queued' || job.kind === 'program' || job.kind === 'terminal')
        throw new Error('Review needs an unclaimed model job');
      const change = tx.select({ head: changes.headCommit }).from(changes).where(eq(changes.id, input.change)).get();
      if (change?.head !== input.headCommit) throw new Error('Review commit is not the current change head');
      return tx.insert(rounds).values({ job: input.job, change: input.change, headCommit: input.headCommit,
        tier: input.tier, round: input.round, requestedAt: now() }).returning().get();
    }, { behavior: 'immediate' });
  }
  function finish(input: Receipt) {
    return db.transaction(tx => {
      const match = and(eq(rounds.job, input.job), eq(rounds.change, input.change), eq(rounds.headCommit, input.headCommit));
      const row = tx.select().from(rounds).where(match).get();
      if (!row) throw new Error('Receipt does not match review assignment');
      if (row.completedAt !== null) {
        if (row.verdict !== input.verdict || row.findings !== input.findings) throw new Error('Review result already filed');
        return row;
      }
      return tx.update(rounds).set({ verdict: input.verdict, findings: input.findings, completedAt: now() })
        .where(match).returning().get();
    }, { behavior: 'immediate' });
  }
  /** A frozen review's round, filed when its job is formed (Jobs.admission). It is kept on the commit the review
   * was pinned to, which need not be the change's head by then: the history says whether it is. */
  function assignFrozen(input: { job: string; target: ReviewTarget; loop?: ReviewLoop }) {
    const change = input.target.change;
    if (!change) return;
    const existing = db.select().from(rounds).where(eq(rounds.job, input.job)).get();
    if (existing) return existing;
    const job = db.select({ state: jobs.state, conversation: jobs.conversation }).from(jobs).where(eq(jobs.id, input.job)).get();
    if (job?.state !== 'queued' || !db.select({ id: changes.id }).from(changes).where(eq(changes.id, change)).get()) return;
    const contract = job.conversation ? db.select({ contract: inbox.reviewContract }).from(inbox).where(and(eq(inbox.conversation, job.conversation), eq(inbox.source, 'handoff'))).get()?.contract ?? null : null;
    const round = (db.select({ round: rounds.round }).from(rounds).where(eq(rounds.change, change)).orderBy(desc(rounds.round)).limit(1).get()?.round ?? 0) + 1;
    const loop = input.loop ? { kind: input.loop.kind, step: input.loop.step, seat: input.loop.seat, authorFamily: input.loop.author.family } : {};
    return db.insert(rounds).values({ job: input.job, change, headCommit: input.target.head, tier: input.target.tier, round, requestedAt: now(), contract, ...loop }).returning().get();
  }
  /** A frozen review's round, filed once its job has ended (core/conversations/review-result.ts, reportFrozenReviewEnd).
   * `findings` is loom's own words, never the reviewer's: those are kept only sealed, in the reply to the asking thread. */
  /** `loop`: what the review loop keeps of it (core/conversations/review-loop.ts): the family of the reviewer that ran,
   * the findings loom counted in its answer, a referee's ruling, and the answer's finding lines, sealed, for a referee. */
  function fileFrozen(job: string, verdict: NonNullable<Review['verdict']>, findings: string,
    loop: Partial<Pick<Review, 'family' | 'critical' | 'major' | 'minor' | 'nit' | 'ruling' | 'openFindings'>> = {}) {
    db.update(rounds).set({ verdict, findings, completedAt: now(), ...loop }).where(and(eq(rounds.job, job), isNull(rounds.completedAt))).run();
  }
  /** A later step finished before an older job. The stale decision belongs on that already-filed step. */
  function releaseFiledStop(job: string) {
    const prefix = RELEASED_REVIEW_STOP + '\n';
    db.update(rounds).set({findings: sql`${prefix} || ${rounds.findings}`})
      .where(and(eq(rounds.job,job),isNotNull(rounds.completedAt),sql`instr(${rounds.findings}, ${prefix}) != 1`)).run();
  }
  function history(change: string, visibility?: { change: SQL; job: SQL }) {
    return db.select({ ...getTableColumns(rounds), currentHead: changes.headCommit, conversation: jobs.conversation, placedHarness: jobs.harness }).from(rounds)
      .innerJoin(changes, eq(rounds.change, changes.id)).innerJoin(jobs, eq(rounds.job, jobs.id))
      .where(and(eq(rounds.change, change), visibility?.change, visibility?.job))
      .orderBy(desc(rounds.requestedAt), desc(rounds.job)).all()
      .map(({ currentHead, placedHarness, ...row }) => ({ ...row, family: row.family ?? familyOf(placedHarness), current: row.headCommit === currentHead }));
  }
  return { assign, finish, assignFrozen, fileFrozen, releaseFiledStop, history };
}
