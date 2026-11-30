import type { ColdReviewReport } from './cold-review-report.js';
import type { ReviewTreeReport } from './review-snapshot-report.js';
import type { HouseProgram, ProgramResult } from './house-program.js';
import { eraseBootstrap, type BodyBootstrap } from './body-bootstrap.js';
import { WORKER_EXIT, type WorkerExitBy } from './job-exit.js';
import { CONTACT_PROBE_MS, REPORT_MS, SILENCE_MS, WORKER_FAILURE_OBSERVATION_MS, WORKER_REQUEST_MAX_MS } from './silence.js';
import { logTail } from './log-tail.js';
import type { JobFailure } from './job-failure.js';
import { turnsOf, type WorkerTurns } from './worker-turns.js';
/** Work-plane execution only. Loom's control plane supplies a claimed assignment;
 * builds and bodies run through the executor in the separate worker program. */
export interface WorkerRunPolicy {
  /** Stored tool patterns; the configured runner applies always/guest rules. */
  deniedTools: { pattern: string; guestsOnly: boolean }[];
  /** Only senders for this job, not the agent's whole people configuration. */
  people: { kind: 'person' | 'outside' | 'unknown'; person: string | null; tier: 1 | 2 | 3 | null }[];
  /** The inbox items `people` was read from, at claim. Mail the body takes that is not among them arrived
   * later and its sender was never looked up. Absent from a loom older than this field. */
  mail?: string[];
  /** On whose word the job works (shared-place-mail.ts, jobWord), read at claim from the mail the job is
   * offered: one asker's, since a job is formed for one asker's mail. Anybody else's holds the body to loom's tools (policy.ts, loomToolsOnly). Absent from
   * a loom older than this field, and then read as anybody else's: closed, not open. */
  word?: 'own' | 'owners' | 'others';
}
export interface WorkerRunOptions {
  policy?: WorkerRunPolicy;
  nestedContainers: boolean;
  gpu: boolean;
  ports: { address: string; port: number }[];
}
export interface WorkerAssignment {
  id: string;
  box: string;
  agent: string;
  conversation: string | null;
  /** Current Comms reply surface, when present; not an authority witness. */
  thread?: string | null;
  /** Saved conversation venue for selecting a receiving adapter; not authority. */
  venue?: string | null;
  venueDescription?: string;
  review?: true;
  coldReview?: { change: string; headCommit: string };
  /** A frozen review (conversation.review): the repository on GitHub (`owner/name`), the commit under review and
   * the commit its diff is taken against. The worker gives the body a read-only copy of them (review-snapshot.ts). */
  /** `findings`: the review is a referee's, whose findings file the worker writes into the copy (review-snapshot.ts). */
  frozenReview?: { repository: string; head: string; base: string; findings?: true };
  model: string;
  account: string;
  /** How many accounts of this job's provider are signed in on this machine, the placed one included.
   * With more than one, a worker that has one command for the harness cannot hold the job to the placed
   * account, and refuses it (workerRunner). Absent from a loom older than this field. */
  accountChoices?: number;
  harness: string;
  brief: string;
  program?: HouseProgram;
  /** Current agent configuration at claim; absent means no extra capabilities. */
  run?: WorkerRunOptions;
  house: { repository: string; file: string; branch: string };
}
export interface WorkerBody {
  /** Resolves only after the child has actually spawned, rejects on launch failure. */
  spawned: Promise<void>;
  /** `own` is true when the body ended by itself with this code, and not because it was killed. An
   * executor that cannot tell leaves it out. `signalled` is true when a signal ended it, so the code is
   * the executor's word for that (WORKER_EXIT.killed) and not the body's. */
  /** `failure` is why it failed, as one of the fixed reasons (job-failure.ts): the body program's own word, read
   * from the one line it writes for that, or the executor's for a body a signal ended. Never text. */
  exited: Promise<{ exitCode: number; logTail: string; own?: boolean; signalled?: boolean; failure?: JobFailure; programResult?: ProgramResult; coldReview?: ColdReviewReport; reviewTree?: ReviewTreeReport }>;
  /** Releases the brief only after loom acknowledges running. */
  /** Only explicit fixed-child adapters receive a private credential. */
  acceptsBootstrap?: boolean;
  releaseProgram?(secrets: Record<string, string>): Promise<void>;
  release(bootstrap?: BodyBootstrap): Promise<void>;
  /** Must stop and reap every child belonging to this attempt. Idempotent. `exited` settles once this has. */
  stop(): Promise<void>;
}
export interface WorkerExecutor {
  /** `reviewInput`: for a frozen review, the forge credential bound to the reviewed repository's owner, which the
   * executor gives to the fetch of the reviewed commits and nothing else (never `repositoryInput`, the house's). */
  build(job: WorkerAssignment, signal: AbortSignal, repositoryInput?: Uint8Array, reviewInput?: Uint8Array, findings?: Uint8Array): Promise<string>;
  start(job: WorkerAssignment, build: string, signal: AbortSignal): WorkerBody;
  /** Told of a build this job was given and will never start a body from: the job was stopped, cancelled
   * or abandoned after `build` and before `start`. An executor that keeps something for a built job (an
   * image it will not remove meanwhile) lets go of it here. Not called once `start` has been called: what
   * the body held is let go when the body is stopped. */
  discard?(job: WorkerAssignment, build: string): void;
  /** Called once, before the worker takes any work: end every build and body a worker before this one
   * left running on this machine, and remove what they kept. A killed worker cannot stop its bodies, and
   * loom queues a lost job's work again; without this the same work would run twice side by side.
   * Rejects when something left could not be ended; the worker then does not start. `unverified` counts
   * what is still running and could not be shown to be a previous worker's, and so was left. */
  endLeft?(signal: AbortSignal): Promise<{ unverified: number }>;
  /** Give up what the executor holds for the life of the worker, when the worker stops in good order. */
  close?(): void;
}
export interface WorkerControl {
  /** Claims once on the server. An uncertain response is never retried locally. */
  next(coldReviews?: true): Promise<WorkerAssignment | undefined>;
  /** Private one-attempt input, never part of the assignment/receipt. */
  repositoryInput?(id:string,signal:AbortSignal):Promise<Uint8Array|undefined>;
  /** A frozen review's fetch credential: the one loom's forge bindings hold for the reviewed repository's owner. */
  reviewInput?(id:string,signal:AbortSignal):Promise<Uint8Array|undefined>;
  /** A referee's findings file (runtime.reviewFindings), for its copy: asked only of an assignment whose frozenReview says `findings`. */
  reviewFindings?(id:string,signal:AbortSignal):Promise<Uint8Array|undefined>;
  /** Parent generates raw bytes locally; the server receives only a fingerprint. */
  programInputs?(id: string, aliases: readonly string[], signal: AbortSignal): Promise<Map<string, Buffer>>;
  enrollBody?(id: string, signal: AbortSignal): Promise<BodyBootstrap>;
  started(id: string, build: string, signal?: AbortSignal): Promise<void>;
  /** false means revoked/stopped/lost: cease execution without a finish report. */
  heartbeat(id: string, state: 'starting' | 'running', signal?: AbortSignal): Promise<boolean>;
  /** `by` says whose code it is (job-exit.ts): this worker's own, or the program it ran. */
  /** `failure` says why a failed job failed, where loom's body program or this worker could tell (job-failure.ts). */
  finish(id: string, exitCode: number, logTail: string, by: WorkerExitBy, programResult?: ProgramResult, coldReview?: ColdReviewReport, failure?: JobFailure, reviewTree?: ReviewTreeReport): Promise<void>;
}
export interface WorkerSchedule {
  every(ms: number, callback: () => void): () => void;
}
const schedule: WorkerSchedule = {
  every(ms, callback) { const timer = setInterval(callback, ms); return () => clearInterval(timer); },
};
export type WorkerResult = 'idle' | 'finished' | 'abandoned';
/** Thrown by an executor for a job this worker is not configured to serve, for the reasons WORKER_EXIT.runner
 * lists (job-exit.ts). Reported as that code, apart from a build that failed. */
export class UnservedJobError extends Error {}
/** Thrown by an executor for a job whose house image does not meet the image contract. Reported as
 * WORKER_EXIT.house: the job fails and the worker goes on. */
export class UnmetHouseError extends Error {
  /** @param rule Which part of the image contract the image breaks: the name of one of its labels
   * (house-image.ts), or `VOLUME`. A name from the contract, never a path and never text from the image. */
  constructor(readonly rule: string) { super('House image does not meet the image contract'); }
}
/** Thrown by an executor for a job whose house was not fetched and built within the build limit. Reported
 * as WORKER_EXIT.buildTime: the job fails, with the reason that the build ran out of time. */
export class BuildTimeError extends Error {}
/** What a failed start says for a stage whose name alone would not say it. */
const STAGE_SAID: Partial<Record<keyof typeof WORKER_EXIT, string>> = {
  buildTime: 'the build ran out of time' };

/** One assignment per invocation, never a local launch retry. The server owns
 * start retries, terminal states and placement. While loom is unreachable the worker
 * gives a heartbeat one final second at the silence deadline. A late first failure cannot move
 * that deadline past the bounds of the last good reply, next pulse and first failed request.
 * A fresh positive heartbeat clears the outage. An explicit loss of authority cancels at once.
 * Only a body that could not be reaped throws.
 * A failed start is reported with the WORKER_EXIT code of the stage that failed.
 * A worker process can call again after this resolves, or run several independent
 * slots. Never call this from loom's server/composition root. */
export async function workOnce(input: {
  box: string; control: WorkerControl; executor: WorkerExecutor; coldReviewExecutor?: WorkerExecutor; signal: AbortSignal;
  schedule?: WorkerSchedule; heartbeatMs?: number;
  /** A clock that only goes forward, in milliseconds; a test names its own. */
  now?: () => number;
  /** Local observation when repeated unanswered heartbeats exhaust the grace period. */
  silenceExpired?: (elapsedMs: number) => void;
  /** Whose turn it is for what two bodies cannot have at once (worker-turns.ts), shared by every slot of
   * one worker. Left out, the job waits for nothing: right for a worker with one slot. */
  turns?: WorkerTurns;
}): Promise<WorkerResult> {
  const { control } = input;
  const interval = input.heartbeatMs ?? REPORT_MS;
  if (!Number.isFinite(interval) || interval <= 0 || interval >= SILENCE_MS) throw new Error('Invalid worker heartbeat interval');
  if (input.signal.aborted) return 'abandoned';
  let job: WorkerAssignment | undefined;
  const now = input.now ?? (() => performance.now());
  let unreachableSince: number | undefined;
  // An unanswered poll may have claimed a job nobody will run; the sweep finds it. Nothing is running here.
  let lastDispatch = now();
  try { job = input.coldReviewExecutor ? await control.next(true) : await control.next(); } catch { return 'abandoned'; }
  if (!job) return 'idle';
  if (job.box !== input.box) throw new Error('Assignment belongs to another worker');
  // Snapshot input before giving asynchronous adapters control of it.
  const assignment = structuredClone(job);
  const executor = assignment.coldReview ? input.coldReviewExecutor : input.executor;
  if (!executor || (assignment.coldReview && assignment.program)) {
    try { await control.finish(assignment.id, WORKER_EXIT.runner, '', 'worker'); return 'finished'; }
    catch { return 'abandoned'; }
  }
  const abort = new AbortController();
  let bootstrap: BodyBootstrap | undefined;
  let programInputs: Map<string, Buffer> | undefined;
  const eraseProgramInputs = () => { for (const bytes of programInputs?.values() ?? []) bytes.fill(0); programInputs?.clear(); };
  const cancel = () => { eraseBootstrap(bootstrap); eraseProgramInputs(); abort.abort(); };
  input.signal.addEventListener('abort', cancel, { once: true });
  if (input.signal.aborted) cancel();
  let state: 'starting' | 'running' = 'starting';
  let body: WorkerBody | undefined;
  // What `build` gave this job, until `start` has been called with it: the executor is told if it never is.
  let unused: string | undefined;
  // What this job's body holds to itself (its account, its ports) from before it is started until it has ended.
  let giveUp = () => {};
  let reporting = false;
  let abandoned = false;
  let heartbeat: Promise<void> | undefined;
  const abandon = () => { abandoned = true; cancel(); };
  let probeTimer: ReturnType<typeof setTimeout>, expiryTimer: ReturnType<typeof setTimeout>;
  let beatAbort: AbortController | undefined;
  const deadline = () => Math.min(lastDispatch + SILENCE_MS + WORKER_FAILURE_OBSERVATION_MS, (unreachableSince ?? Infinity) + SILENCE_MS);
  const expire = () => {
    if (abandoned) return;
    abandon();
    input.silenceExpired?.(Math.floor(now() - (unreachableSince ?? lastDispatch)));
  };
  const expired = () => {
    if (now() < deadline() + CONTACT_PROBE_MS) return false;
    expire(); return true;
  };
  let probing = false;
  const arm = () => {
    probing = false;
    clearTimeout(probeTimer); clearTimeout(expiryTimer);
    const left = deadline() - now();
    probeTimer = setTimeout(() => {
      if (abort.signal.aborted || reporting) return;
      // A request dispatched while Loom was down can still be pending when it returns.
      pulse();
    }, Math.max(0, Math.ceil(left)));
    expiryTimer = setTimeout(() => { if (!abort.signal.aborted && !expired()) arm(); }, Math.max(0, Math.ceil(left + CONTACT_PROBE_MS)));
  };
  const pulse = () => {
    if (abort.signal.aborted || expired() || reporting || probing) return;
    const probe = now() >= deadline();
    if (probe) { probing = true; beatAbort?.abort(); }
    else if (heartbeat) return;
    const sent = now(), flight = new AbortController();
    beatAbort = flight;
    heartbeat = control.heartbeat(assignment.id, state, AbortSignal.any([abort.signal, flight.signal])).then(ok => {
      if (flight.signal.aborted || abort.signal.aborted) return;
      if (!ok) abandon();
      else if (!expired()) { lastDispatch = sent; unreachableSince = undefined; arm(); }
    }, () => {
      if (flight.signal.aborted || abort.signal.aborted) return;
      if (probe) { expire(); return; }
      if (unreachableSince === undefined) {
        unreachableSince = now();
        if (!expired()) arm();
      }
    }).finally(() => { if (beatAbort === flight) { heartbeat = undefined; beatAbort = undefined; } });
  };
  arm();
  const dispose = (input.schedule ?? schedule).every(interval, pulse);
  // The body has ended and been reaped, so a report loom did not answer leaves nothing to undo here.
  // The job goes silent and the sweep ends it; this worker goes on to its next poll.
  const report = async (exitCode: number, logTail: string, by: WorkerExitBy, result?: ProgramResult, review?: ColdReviewReport, failure?: JobFailure, tree?: ReviewTreeReport): Promise<WorkerResult> => {
    try {
      if (assignment.coldReview) await control.finish(assignment.id, exitCode, '', by, undefined, review);
      // Only a loom that sent a frozen review is told of its copy: it is the loom that asks.
      else if (tree) await control.finish(assignment.id, exitCode, logTail, by, undefined, undefined, failure, tree);
      else if (result) await control.finish(assignment.id, exitCode, logTail, by, result);
      else if (failure) await control.finish(assignment.id, exitCode, logTail, by, undefined, undefined, failure);
      else await control.finish(assignment.id, exitCode, logTail, by);
      return 'finished';
    }
    catch { return 'abandoned'; }
  };
  try {
    let build: string;
    let stage: keyof typeof WORKER_EXIT = 'input';
    try {
      if (abort.signal.aborted) return 'abandoned';
      const repositoryInput=assignment.coldReview ? undefined : await control.repositoryInput?.(assignment.id,abort.signal);
      // A frozen review's copy is fetched with the credential bound to its repository's owner, never the house's.
      // None: no copy, so no review (the build is not tried).
      let reviewInput: Uint8Array | undefined, findings: Uint8Array | undefined;
      try {
        reviewInput = assignment.frozenReview ? await control.reviewInput?.(assignment.id,abort.signal) : undefined;
        // A referee's findings are a file of its copy (t-2462): refused, no copy, so no ruling (the build is not tried).
        // None: a referee queued before the file has its findings inline in its brief, so its copy has no file.
        if (assignment.frozenReview?.findings) {
          if (!control.reviewFindings) throw new Error('This worker cannot fetch a referee\'s findings');
          findings = await control.reviewFindings(assignment.id,abort.signal);
        }
      }
      catch (error) { repositoryInput?.fill(0); reviewInput?.fill(0); throw error; }
      stage = 'build';
      try {
        if(abort.signal.aborted)return 'abandoned';
        if(assignment.frozenReview && !reviewInput?.length)throw new Error('Review fetch credential unavailable');
        build = findings?await executor.build(assignment,abort.signal,repositoryInput,reviewInput,findings)
          :reviewInput?await executor.build(assignment,abort.signal,repositoryInput,reviewInput)
          :repositoryInput?await executor.build(assignment,abort.signal,repositoryInput):await executor.build(assignment,abort.signal);
      } finally { repositoryInput?.fill(0); reviewInput?.fill(0); findings?.fill(0); }
      // The executor's to hear of from here, whatever comes next: a cancel can land as the build is handed over.
      unused = build.trim() ? build : undefined;
      if (abort.signal.aborted) return 'abandoned';
      if (!build.trim()) throw new Error('Build returned no artifact');
      stage = 'launch';
      // Built: now the job waits its turn, reported as starting all the while. A Stop or a worker stop ends the wait.
      if (input.turns && !assignment.program) giveUp = await input.turns.take(turnsOf(assignment), abort.signal);
      if (abort.signal.aborted) return 'abandoned';
      // From here the build is the executor's again, whether or not the start works.
      unused = undefined;
      body = executor.start(assignment, build, abort.signal);
      // Attach a handler immediately: a fast exit may precede spawned/started.
      void body.exited.catch(() => {});
      await body.spawned;
      if (assignment.program && !body.releaseProgram) throw new UnservedJobError('Worker cannot serve program');
      if (assignment.program && Object.keys(assignment.program.secrets).length) {
        const aliases = Object.keys(assignment.program.secrets);
        stage = 'input';
        programInputs = await control.programInputs?.(assignment.id, aliases, abort.signal);
        if (!programInputs || programInputs.size !== aliases.length ||
            !aliases.every(name => programInputs!.has(name))) throw new Error('Program secrets unavailable');
      }
      if (assignment.coldReview && body.acceptsBootstrap) throw new UnservedJobError('Cold review cannot use a body credential');
      if (!assignment.program && body.acceptsBootstrap) {
        stage = 'enroll';
        if (!control.enrollBody) throw new Error('Body enrollment unavailable');
        bootstrap = await control.enrollBody(assignment.id, abort.signal);
      }
    } catch (error) {
      if (abort.signal.aborted) return 'abandoned';
      if (error instanceof UnservedJobError) stage = 'runner';
      if (error instanceof UnmetHouseError) stage = 'house';
      if (error instanceof BuildTimeError) stage = 'buildTime';
      // Reap a partly launched process before allowing the server's start retry.
      if (body) await body.stop();
      giveUp();
      reporting = true;
      await heartbeat;
      if (abandoned || abort.signal.aborted) return 'abandoned';
      // The stage is named twice: the code survives where a private conversation's log tail is dropped.
      const said = error instanceof UnmetHouseError ? `the house image does not meet the image contract (${error.rule})` : STAGE_SAID[stage] ?? `${stage} failed`;
      return await report(WORKER_EXIT[stage], `Worker could not start the body: ${said}`, 'worker');
    }
    if (abort.signal.aborted) return 'abandoned';
    reporting = true;
    await heartbeat;
    if (abort.signal.aborted) return 'abandoned';
    // The HTTP control retries this report with one receipt. If it cannot establish that
    // the job is running, reap the body without releasing the brief or reporting a failed start.
    const startedAt = now();
    try {
      await control.started(assignment.id, build, abort.signal);
      if (abort.signal.aborted) return 'abandoned';
      // A replay acknowledges the current claim. Its final request was sent no
      // earlier than one request timeout before this reply, even after earlier retries.
      lastDispatch = Math.max(startedAt, now() - WORKER_REQUEST_MAX_MS);
      unreachableSince = undefined;
      arm();
    }
    catch { abandon(); return 'abandoned'; }
    // Shutdown can arrive while the acknowledgement is in flight. A successful
    // reply does not restore this worker's authority to release the body.
    if (abort.signal.aborted) return 'abandoned';
    state = 'running';
    reporting = false;
    let result: Awaited<WorkerBody['exited']>, failed: 'release' | 'reap' | undefined = 'release';
    try {
      try {
        if (assignment.program) {
          const secrets = Object.fromEntries(Array.from(programInputs ?? [], ([key, bytes]) => [key, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)]));
          await body.releaseProgram!(secrets);
        } else if (bootstrap) await body.release(bootstrap);
        else await body.release();
      }
      finally { eraseBootstrap(bootstrap); eraseProgramInputs(); }
      failed = 'reap';
      result = await body.exited;
      failed = undefined;
    }
    catch {
      result = { exitCode: WORKER_EXIT[failed!], logTail: `Worker lost the body: ${failed} failed` };
      // Input cannot be handed to a body that has already ended, and a body that ended before reading its
      // input did so for a reason of its own (its arguments, its body file). That reason is the one to
      // record: once the body is reaped, a non-zero exit it made by itself replaces the worker's code.
      if (failed === 'release') {
        await body.stop();
        const ended = await body.exited.catch(() => undefined);
        if (ended?.own && ended.exitCode !== 0) { result = ended; failed = undefined; }
      }
    }
    // Reap the entire process group before a terminal report can admit more work.
    await body.stop();
    // The body is gone: what it held is the next job's, without waiting for loom to answer this one's report.
    giveUp();
    reporting = true;
    await heartbeat;
    if (abort.signal.aborted) return 'abandoned';
    // A private body's output is never reported; the worker's own words about a failure are not the body's.
    // Whose code it is: the worker's own when it lost the body or a signal ended it. Otherwise the program's:
    // loom's body program is the one given a body's credential, anything else is the machine's own runner.
    const by = failed || result.signalled ? 'worker' : bootstrap ? 'body' : 'runner';
    if (assignment.program) return await report(result.exitCode, failed ? logTail(result.logTail) : '', by, result.exitCode === 0 ? result.programResult : undefined);
    // Why it failed is said only for loom's own body program, or by this worker for a body a signal ended: a
    // machine's own runner is given no say, and neither is a body that reported success.
    const failure = !failed && result.exitCode !== 0 && (by === 'body' || by === 'worker' && result.signalled && bootstrap) ? result.failure : undefined;
    return await report(result.exitCode, bootstrap && !failed ? '' : logTail(result.logTail), by, undefined, result.coldReview, failure, assignment.frozenReview ? result.reviewTree : undefined);
  } finally {
    eraseBootstrap(bootstrap); eraseProgramInputs();
    clearTimeout(probeTimer!); clearTimeout(expiryTimer!);
    dispose();
    input.signal.removeEventListener('abort', cancel);
    cancel();
    // Executor cancellation must settle build/exit; stop also reaps an already
    // exited process. Do not leave work behind when the worker loses authority.
    if (body) await body.stop();
    if (unused !== undefined) executor.discard?.(assignment, unused);
    // Only once the body is known to have ended. One that could not be ended keeps what it held: the throw
    // above stops the worker, and nothing is started beside it meanwhile.
    giveUp();
    await heartbeat;
  }
}
