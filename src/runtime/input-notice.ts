/** t-2465: jobs that fail one after another at the worker's input stage (exit 21: it could not fetch its private
 * inputs from loom) are loom's own trouble, shared by every job, and the owners hear of it once. Counted from the
 * order jobs end in, checked against the committed jobs each time; it is over when a job gets past that stage. */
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
 * again, then these), and a signal that ended a body that was running. A failure at build or launch comes between
 * two input fetches, so it says nothing. */
const AFTER_INPUT: readonly number[] = [WORKER_EXIT.enroll, WORKER_EXIT.release, WORKER_EXIT.reap, WORKER_EXIT.killed];
/** A job that reached its body (or a program's runner), finished its work, or failed at a worker stage after its
 * inputs got past them. Other ends say nothing either way. */
const pastInput = (job: Ended) => !failedInput(job) && (job.exitBy === 'body' || job.exitBy === 'runner' || job.exitCode === 0
  || (job.exitBy === 'worker' && job.exitCode !== null && AFTER_INPUT.includes(job.exitCode)));
const decisive = or(and(eq(jobs.exitBy, 'worker'), inArray(jobs.exitCode, [WORKER_EXIT.input, ...AFTER_INPUT])),
  eq(jobs.exitBy, 'body'), eq(jobs.exitBy, 'runner'), eq(jobs.exitCode, 0));

/** The jobs that ended with a say on the inputs, oldest first, in the order their ends ran (each one transaction,
 * so the order is exact even within a millisecond). Only ids are kept: each time the run is read, every id is
 * looked up again, so an end whose transaction was undone, a success or a failure, is not counted, and a job
 * counts once however often its end is made. After a restart the log is started from the jobs table by `endedAt`. */
const LOG_MAX = 64;
const logs = new WeakMap<DataDatabase, string[]>();
function logFor(db: DataDatabase, ending: string): string[] {
  let log = logs.get(db);
  if (!log) {
    log = db.select({ id: jobs.id }).from(jobs).where(and(isNotNull(jobs.endedAt), ne(jobs.id, ending), decisive))
      .orderBy(desc(jobs.endedAt)).limit(LOG_MAX).all().map(row => row.id).reverse();
    logs.set(db, log);
  }
  return log;
}
/** How many committed input failures in a row end the log, back to the last committed job that got past them. */
function committedRun(db: DataDatabase, log: readonly string[]): number {
  const rows = new Map(db.select({ id: jobs.id, exitBy: jobs.exitBy, exitCode: jobs.exitCode, endedAt: jobs.endedAt }).from(jobs)
    .where(inArray(jobs.id, [...new Set(log)])).all().map(row => [row.id, row]));
  const seen = new Set<string>();
  let run = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    const row = rows.get(log[i]);
    if (!row?.endedAt || seen.has(log[i])) continue;
    seen.add(log[i]);
    if (pastInput(row)) break;
    if (failedInput(row)) run++;
  }
  return run;
}

/** Called inside the transaction that ended `job`. A failure to write the notice never undoes the job's end: it
 * is tried again at the next input failure, since the run is still long enough and no notice is open. */
export function noteInputOutcome(db: DataDatabase, now: () => string, job: Ended & { id: string }): void {
  if (!failedInput(job) && !pastInput(job)) return;
  const log = logFor(db, job.id);
  log.push(job.id); if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
  try {
    db.transaction(() => {
      const mail = new Conversations(db, now, lateMailWaits);
      if (pastInput(job)) {
        // Settled whether it waits or was dismissed: a dismissed one still holds the key until it is retired.
        mail.resolveSource('notice', INPUT_FAILURE_NOTICE, 'Jobs are reading their credentials again');
        mail.retireNotice(INPUT_FAILURE_NOTICE);
        return;
      }
      if (committedRun(db, log) < INPUT_FAILURE_NOTICE_AFTER) return;
      // One notice an outage: an open one, waiting or dismissed, is not sent again until a job gets past.
      if (db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.source, 'notice'), eq(inbox.sourceId, INPUT_FAILURE_NOTICE))).get()) return;
      for (const owner of householdOwners(db)) mail.send({ toKind: 'person', to: owner, member: owner, source: 'notice', sourceId: INPUT_FAILURE_NOTICE, fromKind: 'unknown',
        words: 'Jobs can\'t read their credentials',
        why: `Jobs are failing one after another before they start: their worker could not fetch their private inputs from loom (exit ${WORKER_EXIT.input}). The service log says why each secret read failed. This notice clears itself when a job gets past that stage.` });
    });
  } catch {
    try { process.stderr.write('loom: jobs are failing at their input stage; owners could not be notified, trying again on the next failure\n'); } catch { /* nothing to do */ }
  }
}
