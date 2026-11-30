/** t-2465: jobs that fail one after another at the worker's input stage (exit 21: it could not fetch its private
 * inputs from loom) are loom's own trouble, shared by every job, and the owners hear of it once. Counted from the
 * order jobs end in (one transaction each), picking up a run left by an earlier process from the jobs table;
 * it is over when a job gets past that stage. */
import { and, desc, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { inbox, jobs } from '../core/data/schema.js';
import { Conversations, lateMailWaits } from '../core/conversations/index.js';
import { householdOwners } from '../shared-sharing.js';
import { WORKER_EXIT } from './job-exit.js';

/** How many jobs in a row failing at their input stage raise the owners' notice. One is not news; a run is. */
export const INPUT_FAILURE_NOTICE_AFTER = 3;
/** The notice's key: one waits at a time, and it is settled and retired when a job gets past its inputs. */
export const INPUT_FAILURE_NOTICE = 'job-input-failing';

type Ended = Pick<typeof jobs.$inferSelect, 'exitBy' | 'exitCode'>;
const failedInput = (job: Ended) => job.exitBy === 'worker' && job.exitCode === WORKER_EXIT.input;
/** The worker's stages that come after its last fetch of private inputs (worker.ts: input, build, launch, input
 * again, then these). A failure at build or launch comes between two input fetches, so it says nothing. */
const AFTER_INPUT: readonly number[] = [WORKER_EXIT.enroll, WORKER_EXIT.release, WORKER_EXIT.reap];
/** A job that reached its body, finished its work or failed at a worker stage after its inputs got past them.
 * Other ends say nothing either way. */
const pastInput = (job: Ended) => !failedInput(job) && (job.exitBy === 'body' || job.exitCode === 0
  || (job.exitBy === 'worker' && job.exitCode !== null && AFTER_INPUT.includes(job.exitCode)));
const decisive = or(and(eq(jobs.exitBy, 'worker'), inArray(jobs.exitCode, [WORKER_EXIT.input, ...AFTER_INPUT])), eq(jobs.exitBy, 'body'), eq(jobs.exitCode, 0));

/** The current run of input failures, in the order jobs ended, for each database. Job ends are serialised by
 * their transactions, so this order is exact even when ends share a millisecond; `endedAt` is read only once,
 * to pick up a run left by an earlier process. */
const runs = new WeakMap<DataDatabase, Set<string>>();
/** The run is the jobs in it, not a count: an end whose transaction was undone and is made again counts once. */
function runFor(db: DataDatabase, ending: string): Set<string> {
  let run = runs.get(db);
  if (!run) {
    const last = db.select({ id: jobs.id, exitBy: jobs.exitBy, exitCode: jobs.exitCode }).from(jobs)
      .where(and(isNotNull(jobs.endedAt), ne(jobs.id, ending), decisive)).orderBy(desc(jobs.endedAt)).limit(INPUT_FAILURE_NOTICE_AFTER).all();
    const seeded = last.findIndex(job => !failedInput(job));
    run = new Set(last.slice(0, seeded === -1 ? last.length : seeded).map(row => row.id)); runs.set(db, run);
  }
  return run;
}

/** Called inside the transaction that ended `job`. A failure to write the notice never undoes the job's end: it
 * is tried again at the next input failure, since the run is still long enough and no notice waits. */
export function noteInputOutcome(db: DataDatabase, now: () => string, job: Ended & { id: string }): void {
  if (!failedInput(job) && !pastInput(job)) return;
  const run = runFor(db, job.id);
  if (pastInput(job)) run.clear(); else run.add(job.id);
  const waiting = () => db.select({ id: inbox.id }).from(inbox)
    .where(and(eq(inbox.source, 'notice'), eq(inbox.sourceId, INPUT_FAILURE_NOTICE), eq(inbox.state, 'waiting'))).get();
  try {
    db.transaction(() => {
      const mail = new Conversations(db, now, lateMailWaits);
      if (pastInput(job)) {
        if (!waiting()) return;
        mail.resolveSource('notice', INPUT_FAILURE_NOTICE, 'Jobs are reading their credentials again');
        mail.retireNotice(INPUT_FAILURE_NOTICE);
        return;
      }
      if (run.size < INPUT_FAILURE_NOTICE_AFTER || waiting()) return;
      for (const owner of householdOwners(db)) mail.send({ toKind: 'person', to: owner, member: owner, source: 'notice', sourceId: INPUT_FAILURE_NOTICE, fromKind: 'unknown',
        words: 'Jobs can\'t read their credentials',
        why: `The last ${run.size} jobs failed before they started because their worker could not fetch their private inputs from loom (exit ${WORKER_EXIT.input}). The service log says why each secret read failed. This notice clears itself when a job gets past that stage.` });
    });
  } catch {
    try { process.stderr.write('loom: jobs are failing at their input stage; owners could not be notified, trying again on the next failure\n'); } catch { /* nothing to do */ }
  }
}
