/** t-2465: jobs that fail one after another at the worker's input stage (exit 21: it could not fetch its private
 * inputs from loom) are loom's own trouble, shared by every job, and the owners hear of it once. Counted from the
 * jobs table at each end, so it holds across restarts and needs no counter to keep: the run is the last few
 * jobs that got as far as the input stage, and it is over when one of them gets past it. */
import { and, desc, eq, isNotNull, or } from 'drizzle-orm';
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
/** A job that reached its body, or finished its work, got past its inputs. Other ends say nothing either way. */
const pastInput = (job: Ended) => !failedInput(job) && (job.exitBy === 'body' || job.exitCode === 0);
const decisive = or(and(eq(jobs.exitBy, 'worker'), eq(jobs.exitCode, WORKER_EXIT.input)), eq(jobs.exitBy, 'body'), eq(jobs.exitCode, 0));

/** Called inside the transaction that ended `job`. A failure to write the notice never undoes the job's end: it
 * is tried again at the next input failure, since the run is read from the table each time. */
export function noteInputOutcome(db: DataDatabase, now: () => string, job: Ended): void {
  if (!failedInput(job) && !pastInput(job)) return;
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
      const run = db.select({ exitBy: jobs.exitBy, exitCode: jobs.exitCode }).from(jobs)
        .where(and(isNotNull(jobs.endedAt), decisive)).orderBy(desc(jobs.endedAt)).limit(INPUT_FAILURE_NOTICE_AFTER).all();
      if (run.length < INPUT_FAILURE_NOTICE_AFTER || !run.every(failedInput) || waiting()) return;
      for (const owner of householdOwners(db)) mail.send({ toKind: 'person', to: owner, member: owner, source: 'notice', sourceId: INPUT_FAILURE_NOTICE, fromKind: 'unknown',
        words: 'Jobs can\'t read their credentials',
        why: `The last ${INPUT_FAILURE_NOTICE_AFTER} jobs failed before they started because their worker could not fetch their private inputs from loom (exit ${WORKER_EXIT.input}). The service log says why each secret read failed. This notice clears itself when a job gets past that stage.` });
    });
  } catch {
    try { process.stderr.write('loom: jobs are failing at their input stage; owners could not be notified, trying again on the next failure\n'); } catch { /* nothing to do */ }
  }
}
