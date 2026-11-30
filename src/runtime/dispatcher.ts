/** Trusted control plane for a runner door. The outside door must derive box
 * from the authenticated runner; installed callers use this directly. Nothing
 * here executes a process, opens credentials or invents another transport. */
import { PAIR_THREAD } from './pair-thread.js';
import { BUILD_ROLE, frozenReview, jobMatchesConversation, reviewThread, reviewRequest, reviewSession, reviewBriefExpired, NO_SECOND_FAMILY, REVIEW_ROLE_CHANGED, REVIEW_PLACE_UNREADABLE, unrunnableReview } from '../core/conversations/review-place.js';
import { familyOf, secondSeatFamilies } from '../core/conversations/review-loop.js';
import { placeByFamily, REVIEW_USAGE_WAIT_MS } from './review-families.js';
import { handoffDeadline } from '../core/conversations/handoff-words.js';
import { commsKeepDays } from '../core/data/comms-days.js';
import {eligibleModels,frozenRoleRevision,matchesFrozenRole,rolePurpose,roleRevision,type WorkRole} from './work-roles.js';
import { Threads } from '../core/conversations/threads.js';
import { lateMailWaits } from '../core/conversations/index.js';
import { describePlace, jobRoom, othersMail } from '../shared-place-mail.js';
import { loomToolsOnly, mayRunPrivateWork } from '../policy.js';
import { sharedSharing } from '../shared-sharing.js';
import { wakePlaceTriggers } from '../core/tempo/tempo.js';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { agentModels, agentRunSettings, agentHousePorts, boxes, programFirings, changes, changeReviewRounds, jobNeeds, jobs, inbox, conversations, modelAccountBoxes, modelAccounts, threads, triggers } from '../core/data/schema.js';
import { Jobs, workingIn, type Job } from './jobs.js';
import { Machines } from './machines.js';
import { decidePlacement, type ModelPurpose, type ModelRole } from './placement.js';
import type { WorkerRunPolicy } from './worker.js';
import type { WorkerExitBy } from './job-exit.js';
import type { JobFailure } from './job-failure.js';
import { SILENCE_MS } from './silence.js';
import { rowsWritten } from '../core/data/rows-written.js';
/** What loom records on a job on anybody else's word that no harness the agent has can run. */
export const UNHELD_NOTE = 'Never started: this job is not working for the agent\'s owners, so it runs with loom\'s tools only, and none of its models has a harness that can enforce that limit. Give the agent a model that runs on Claude Code.';
/** The purpose a job's models are ranked by: a review round or frozen review is review, a build handoff coding, another
 * named handoff its role's purpose tag (rolePurpose), and ordinary work chat. */
export function jobPurpose(job: {round?: boolean; frozen?: boolean; review?: boolean; role?: WorkRole}, catalog: readonly ModelRole[]): ModelPurpose {
  if (job.round || job.frozen) return 'review';
  if (!job.review) return 'chat';
  if (job.role?.id === BUILD_ROLE) return 'coding';
  return job.role ? rolePurpose(job.role, catalog) : 'review';
}
export class Dispatcher {
  readonly jobs: Jobs;
  readonly machines: Machines;
  // A protocol handshake belongs to the connected worker. Owner labels describe machines and cannot supply it.
  private readonly pairingBoxes = new Set<string>();
  private readonly coldReviewBoxes = new Set<string>();
  /** Boxes whose worker gives a frozen review its read-only copy (runtime/review-snapshot.ts). Only they take one. */
  private readonly frozenReviewBoxes = new Set<string>();
  /** Boxes whose worker also writes a referee's findings file into its copy (runtime.reviewFindings). A referee waits for one. */
  private readonly reviewFindingsBoxes = new Set<string>();
  private readonly reviewBoxes = new Set<string>();
  private readonly programBoxes = new Set<string>();
  /** `cannotRun` answers whether a harness would refuse a job with this room (harnessCannotRun in
   * body-harnesses.ts). It is handed in because the harness adapters start processes, and nothing this
   * file imports may. */
  constructor(readonly db: DataDatabase, readonly now: () => string, readonly roles: () => readonly ModelRole[],
    private readonly cannotRun: (harness: string, policy: WorkerRunPolicy | undefined) => boolean, private readonly workRoles:readonly WorkRole[] = [], private readonly nativeHarnesses:ReadonlySet<string> = new Set(),
    private readonly admissionClosed: () => boolean = () => false) {
    this.jobs = new Jobs(db, now); this.machines = new Machines(db, now);
  }
  /** `frozen`: whether a worker that gives a frozen review its read-only copy can take the role's work now. */
  availableWorkRoles(agent:string,id?:string,frozen=false) {
    const boxes=frozen?new Set([...this.reviewBoxes].filter(box=>this.frozenReviewBoxes.has(box))):this.reviewBoxes;
    return this.workRoles.filter(role=>role.agent===agent && (id===undefined || role.id===id)).map(role=>({
      id:role.id,description:role.description,revision:frozen?frozenRoleRevision(role):roleRevision(role),
      ...this.reviewAvailability(agent,eligibleModels(role,this.roles(),this.nativeHarnesses),boxes,jobPurpose({frozen,review:true,role},this.roles())),
    }));
  }
  reviewAvailability(agent:string, models=this.roles().filter(role=>role.harness==='codex'), boxes:ReadonlySet<string>=this.reviewBoxes, purpose:ModelPurpose='review') {
    const settings=this.db.select().from(agentRunSettings).where(eq(agentRunSettings.agent,agent)).get();
    if (!settings) return {available:false};
    const decision=decidePlacement(this.db,{agent,now:this.now(),roles:models,purpose,
      eligibleBoxes:boxes,needs:settings.gpu?['gpu']:[]});
    if (decision.placement) return {available:true};
    return decision.quotaWaitReason ? {available:false,reason:decision.quotaWaitReason} : {available:false};
  }
  private currentThread(job:Pick<Job,'id'|'agent'|'conversation'>){
    if(!job.conversation)return undefined;
    return this.db.select({id:threads.id}).from(threads)
      .innerJoin(conversations,eq(conversations.id,threads.conversation)).innerJoin(jobs,workingIn(job.id))
      .where(and(eq(conversations.id,job.conversation),eq(conversations.agent,job.agent),eq(conversations.venue,'loom'))).get();
  }
  /** Polls also report machine health when idle or report-only. Placement and
   * claim share one transaction, so a second poll cannot receive the same job.
   * `ended` is given the id of each job this poll ended as one no harness can hold. The caller tells of those
   * ends once the write is committed, as of any job's end: one job holds one asker's mail, so another asker's
   * mail may be waiting behind such a job for a job of its own. */
  next(box: string, facts?: readonly string[], ended?: string[], slots?: number, programs = false, poll?: { stampOnly?: boolean }, reviewResults = false, coldReviews = false, pairEvents = false, frozenReviews = false, reviewFindings = false) {
    if(frozenReviews)this.frozenReviewBoxes.add(box);else this.frozenReviewBoxes.delete(box);
    if(frozenReviews&&reviewFindings)this.reviewFindingsBoxes.add(box);else this.reviewFindingsBoxes.delete(box);
    if(pairEvents)this.pairingBoxes.add(box);else this.pairingBoxes.delete(box);
    const { stampOnly } = this.machines.report(box, facts, slots ?? null), written = rowsWritten(this.db);
    if (coldReviews) this.coldReviewBoxes.add(box); else this.coldReviewBoxes.delete(box);
    if(reviewResults)this.reviewBoxes.add(box);else this.reviewBoxes.delete(box);
    const assignment = this.placeNext(box, ended, programs);
    // A poll that found no work and wrote no row but the machine's last-seen time: its caller may say so.
    if (poll) poll.stampOnly = stampOnly && !assignment && rowsWritten(this.db) === written;
    return assignment;
  }
  private placeNext(box: string, ended: string[] | undefined, programs: boolean) {
    return this.db.transaction(() => {
      const machine = this.liveMachine(box);
      // Capability is negotiated by this poll. A downgraded worker clears its previous advertisement.
      if (programs) this.programBoxes.add(box);
      else this.programBoxes.delete(box);
      if (this.admissionClosed() || machine.reportOnly) return;
      const at = this.now(), roles = this.roles();
      const queued = this.db.select({ job: jobs, round: { change: changeReviewRounds.change, headCommit: changeReviewRounds.headCommit }, source: { repository: changes.repository, branch: changes.branch } }).from(jobs)
        .leftJoin(changeReviewRounds, eq(jobs.id, changeReviewRounds.job)).leftJoin(changes, eq(changeReviewRounds.change, changes.id)).where(eq(jobs.state, 'queued')).orderBy(asc(jobs.queuedAt), asc(jobs.id)).all();
      let sharing: ReturnType<typeof sharedSharing> | undefined;
      for (const { job, round: filed, source } of queued) {
        // A frozen review's round (conversation.review): its body is an ordinary handed-off body, placed below. Any
        // other round is a cold review, for a worker's own review executor.
        const filedIn = job.conversation ? this.db.select({ venue: conversations.venue, place: conversations.place }).from(conversations).where(eq(conversations.id, job.conversation)).get() : undefined;
        // A review's place loom cannot read is never run: not as a cold review, not as an ordinary job (review-place.ts).
        if (filedIn && unrunnableReview(filedIn)) {
          if (this.jobs.unplaceable(job.id, REVIEW_PLACE_UNREADABLE)) ended?.push(job.id);
          continue;
        }
        const round = filed && !(filedIn && frozenReview(filedIn)) ? filed : null;
        if (round && (!source || !this.coldReviewBoxes.has(box) || job.startedByKind === 'program')) continue;
        if (job.retryAt && job.retryAt > at) continue;
        const needs = this.db.select().from(jobNeeds).where(eq(jobNeeds.job, job.id)).all().map(row => row.need);
        const settings = this.db.select().from(agentRunSettings).where(eq(agentRunSettings.agent, job.agent)).get();
        // Settings may gain GPU after admission; never claim an incapable box.
        if (settings?.gpu && !needs.includes('gpu')) needs.push('gpu');
        if (job.startedByKind === 'program') {
          if (!programs) continue;
          const firing = this.db.select().from(programFirings).where(eq(programFirings.job, job.id)).get();
          if (firing?.status !== 'pending') continue;
          const { placement, decision } = decidePlacement(this.db, { agent: job.agent, now: at, roles: [],
            programBoxes: this.programBoxes, needs, prefers: job.prefers ?? [] });
          if (!placement && JSON.stringify(job.placementDecision) !== JSON.stringify(decision))
            this.db.update(jobs).set({ placementDecision: decision }).where(eq(jobs.id, job.id)).run();
          if (placement?.box !== box || !this.jobs.claim(job.id, box)) continue;
          this.db.update(jobs).set({ placementDecision: decision }).where(eq(jobs.id, job.id)).run();
          return { id: job.id, box, agent: job.agent, conversation: job.conversation, model: '', account: '',
            harness: 'house-program', brief: '', program: firing.program,
            house: { repository: job.houseRepository, file: job.houseFile, branch: job.houseBranch } };
        }
        // Who is in the job's room decides which tools its body is not given, and so which harnesses can run it.
        // And the word the job works on goes with it: on anybody else's the body is held to loom's tools (policy.ts, loomToolsOnly).
        const cv=job.conversation?this.db.select().from(conversations).where(eq(conversations.id,job.conversation)).get():undefined;
        const review=cv && reviewRequest(cv);
        if (cv && review) {
          if (cv.handoffNotBefore && Date.parse(cv.handoffNotBefore) > Date.parse(at)) continue;
          const brief = this.db.select({at:inbox.at,words:inbox.words}).from(inbox).where(and(
            eq(inbox.conversation,cv.id),eq(inbox.source,'handoff'),eq(inbox.sourceId,JSON.stringify([review.parent,review.clientId,...(review.loop?.seat===2?[2]:[])])))).get();
          if (!brief || handoffDeadline(brief,commsKeepDays(this.db)) <= Date.parse(at)) {
            if (this.jobs.unplaceable(job.id,reviewBriefExpired(cv))) ended?.push(job.id);
            continue;
          }
        }
        // A frozen review goes only to a worker that gives it its read-only copy: any other would start the body
        // without one. It waits for such a worker, like a job no machine can take yet.
        const frozen=review?.target;
        if (frozen && !this.frozenReviewBoxes.has(box)) continue;
        // A referee's findings are a file of its copy: only a worker that writes it takes one. One queued before the
        // file has them inline instead; the worker learns that when it asks (runtime.reviewFindings answers none).
        const findings=!!frozen&&review?.loop?.kind==='referee';
        if (findings && !this.reviewFindingsBoxes.has(box)) continue;
        const selected=review?.role;
        const workRole=selected && this.workRoles.find(role=>role.agent===job.agent && role.id===selected.id && (frozen ? matchesFrozenRole(role,selected.revision) : roleRevision(role)===selected.revision));
        if(selected && !workRole){
          if(this.jobs.unplaceable(job.id,REVIEW_ROLE_CHANGED))ended?.push(job.id);
          continue;
        }
        // A frozen review of a pull request may also be asked by the build session that owns it (review-loop.ts): its end
        // goes back to that session as mail, so it needs the session, not a thread.
        if(review && !reviewThread(this.db,cv!) && !(frozen && reviewSession(this.db,cv!))){
          if(this.jobs.unplaceable(job.id,'The originating Comms thread closed.'))ended?.push(job.id);
          continue;
        }
        if (cv && review && (!jobMatchesConversation(job,cv) || !mayRunPrivateWork({member: cv.member ?? undefined, agent: cv.agent, project: cv.project ?? undefined}, sharing ??= sharedSharing(this.db)))) {
          if (this.jobs.unplaceable(job.id, 'The assignment for the private handoff ended.')) ended?.push(job.id);
          continue;
        }
        const policy = jobRoom(this.db, job);
        const candidates:Parameters<typeof decidePlacement>[1] = { agent: job.agent, now: at,
          purpose: jobPurpose({round:!!round,frozen:!!frozen,review:!!review,role:workRole},roles),
          eligibleBoxes: round ? this.coldReviewBoxes : frozen ? new Set([...this.reviewBoxes].filter(one => this.frozenReviewBoxes.has(one) && (!findings || this.reviewFindingsBoxes.has(one)))) : review ? this.reviewBoxes : undefined, roles: workRole ? eligibleModels(workRole,roles,this.nativeHarnesses) : review ? roles.filter(role=>role.harness==='codex') : roles, needs, prefers: job.prefers ?? [], wants: this.wants(job.conversation),
          cannotRun: harness => this.cannotRun(harness, policy) };
        // Prefer an eligible runner that can publish native work events for this room.
        const pairing = cv?.venue==='loom' && PAIR_THREAD.test(cv.place||'') && this.pairingBoxes.size
          ? decidePlacement(this.db,{...candidates,eligibleBoxes:this.pairingBoxes}) : undefined;
        // A review in the loop goes to the families its record names, in order (review-families.ts). A high tier's second
        // seat waits while its first seat can still be placed, then avoids both the author's family and the first
        // seat's, which it never takes, not even as the fallback. A first seat whose brief ended without a job
        // has no family to avoid and must not strand the remaining seat.
        const loop=review?.loop;
        let families=loop?.families,never:string[]=[];
        if(loop?.sibling){
          const first=this.db.select({state:jobs.state,harness:jobs.harness}).from(jobs).where(eq(jobs.conversation,loop.sibling)).orderBy(asc(jobs.queuedAt)).limit(1).get();
          if(first?.state==='queued')continue;
          if(!first && this.db.select({id:inbox.id}).from(inbox).where(and(eq(inbox.conversation,loop.sibling),
            eq(inbox.source,'handoff'),eq(inbox.state,'waiting'),isNull(inbox.job))).limit(1).get())continue;
          const taken=familyOf(first?.harness);
          families=secondSeatFamilies(loop.author.family,taken);
          never=taken?[taken]:[];
        }
        const decide=(input:typeof candidates)=>decidePlacement(this.db,input);
        // A family that is only busy holds a loop review for REVIEW_USAGE_WAIT_MS at most; past that, any family in the
        // order that can run it now takes it, the author's own last (review-families.ts; t-2483). Only a loop review has
        // `families`, so no other job is placed by family, or affected by this bound.
        const patient=Date.parse(at)-Date.parse(job.queuedAt)<REVIEW_USAGE_WAIT_MS;
        const {placement,decision,signInBlocked,heldUntil,readingFailed}=pairing?.placement?pairing:families?placeByFamily(decide,candidates,families,never,patient):decide(candidates);
        if (!placement) {
          const exhausted = loop?.seat === 2 && never.length > 0 && candidates.roles.every(role => never.includes(familyOf(role.harness) ?? ''));
          const reason = exhausted
            ? `${NO_SECOND_FAMILY} in role ${selected!.id}. Tried ${families!.join(', ')}. Seat one used ${never.join(', ')}.`
            : loop && readingFailed && Date.parse(at) - Date.parse(job.queuedAt) >= REVIEW_USAGE_WAIT_MS
              ? `Review placement timed out after ${REVIEW_USAGE_WAIT_MS / 60_000} minutes in the queue because account usage could not be read.` : undefined;
          const recorded = reason ? decision.map(entry => ({ ...entry, reason })) : decision;
          if (JSON.stringify(job.placementDecision) !== JSON.stringify(recorded))
            this.db.update(jobs).set({ placementDecision: recorded }).where(eq(jobs.id, job.id)).run();
          if (reason) {
            if (this.jobs.unplaceable(job.id, reason)) ended?.push(job.id);
            continue;
          }
        }
        // A job on anybody else's word runs with loom's tools only, and a harness that always has a shell does
        // not run it. When every model the agent has is on such a harness, no machine will ever take the job:
        // it is ended now and says why. Any other job that cannot be placed waits, as before.
        // The mail that made it anybody else's is closed with the same reason, so it is not jobbed again in vain: an
        // owner's message in that conversation gets a job on owners' word, which runs.
        if (!placement && loomToolsOnly(policy.word) && this.unheld(job.agent, roles, policy)) { if (this.jobs.unplaceable(job.id, UNHELD_NOTE, othersMail(this.db, job))) ended?.push(job.id); continue; }
        // Remember the obstruction without retaining anyone's account or machine identifiers.
        // Idle polls only write on a transition, including when a different worker can take the job.
        if (job.signInBlocked !== signInBlocked)
          this.db.update(jobs).set({signInBlocked}).where(eq(jobs.id, job.id)).run();
        // The queue deadline counts from the latest hold it waited on (Jobs.sweep): moved later, never earlier.
        if (!placement && heldUntil && (!job.heldUntil || Date.parse(heldUntil) > Date.parse(job.heldUntil)))
          this.db.update(jobs).set({heldUntil}).where(eq(jobs.id, job.id)).run();
        if (!placement || placement.box !== box) continue;
        const claimed = this.jobs.claim(job.id, box);
        if (!claimed) continue;
        // Placement is decided here and nowhere else. The model a queued job carries is only what the
        // column needs before that (the agent's first model, also on a retry); this records the model,
        // account and harness the worker is actually asked for.
        this.db.update(jobs).set({ placementDecision: decision, model: placement.model, account: placement.account, harness: placement.harness }).where(eq(jobs.id, job.id)).run();
        if(loop)this.db.update(changeReviewRounds).set({family:familyOf(placement.harness)}).where(eq(changeReviewRounds.job,job.id)).run();
        if (round && source) return { id: claimed.id, box, agent: claimed.agent, conversation: null, thread: null, coldReview: round,
          model: placement.model, account: placement.account, accountChoices: this.accountChoices(box, placement.account), harness: placement.harness,
          brief: '', house: { repository: `https://github.com/${source.repository}.git`, file: '', branch: source.branch } };
        const ports = this.db.select({ address: agentHousePorts.address, port: agentHousePorts.port })
          .from(agentHousePorts).where(eq(agentHousePorts.agent, claimed.agent))
          .orderBy(asc(agentHousePorts.address), asc(agentHousePorts.port)).all();
        const thread = this.currentThread(claimed);
        if(thread)new Threads(this.db,this.now,lateMailWaits).working(thread.id,true);

        const venue=cv?.venue;
        return { ...(review && {review:true}), ...(frozen && {frozenReview:{repository:frozen.repository,head:frozen.head,base:frozen.base,...(findings?{findings:true as const}:{})}}), venue:venue??null, ...(cv?.venue==='discord' && { venueDescription: describePlace(this.db, cv) }), thread:thread?.id ?? null, run: { nestedContainers: settings?.nestedContainers ?? false, gpu: settings?.gpu ?? false, ports, policy }, id: claimed.id, box, agent: claimed.agent, conversation: claimed.conversation,
          model: placement.model, account: placement.account, accountChoices: this.accountChoices(box, placement.account), harness: placement.harness,
          brief: this.jobs.workerBrief(claimed.id), house: { repository: claimed.houseRepository ?? '',
            file: claimed.houseFile ?? '', branch: claimed.houseBranch ?? '' } };
      }
    }, { behavior: 'immediate' });
  }
  /** Whether the agent has models, and every one of them runs on a harness that would refuse this job. */
  private unheld(agent: string, roles: readonly ModelRole[], policy: WorkerRunPolicy): boolean {
    const harnesses = this.db.select({ model: agentModels.model }).from(agentModels).where(eq(agentModels.agent, agent)).all()
      .flatMap(row => roles.filter(role => role.model === row.model).map(role => role.harness));
    return harnesses.length > 0 && harnesses.every(harness => this.cannotRun(harness, policy));
  }
  /** A lane's work runs in the conversation its trigger opened, whose place names the trigger (wakePlace). What that trigger
   * wants to run on is read when the job is placed, so an edit to the lane takes effect at once. */
  private wants(conversation: string | null): string | null {
    if (!conversation) return null;
    const row = this.db.select({ venue: conversations.venue, place: conversations.place }).from(conversations).where(eq(conversations.id, conversation)).get();
    if (row?.venue !== 'wake' || !row.place) return null;
    for (const id of wakePlaceTriggers(row.place)) {
      const trigger = this.db.select({ wants: triggers.wantsModel }).from(triggers).where(eq(triggers.id, id)).get();
      if (trigger) return trigger.wants ?? null;
    }
    return null;
  }
  /** How many accounts of the placed account's provider are signed in on the machine. Placement checked the
   * placed one for room; only the worker knows whether its command can be held to it (see workerRunner). */
  private accountChoices(box: string, account: string): number {
    const provider = this.db.select({ provider: modelAccounts.provider }).from(modelAccounts).where(eq(modelAccounts.id, account)).get()?.provider;
    return this.db.select({ id: modelAccounts.id }).from(modelAccountBoxes).innerJoin(modelAccounts, eq(modelAccounts.id, modelAccountBoxes.account))
      .where(and(eq(modelAccountBoxes.box, box), eq(modelAccounts.provider, provider ?? ''))).all().length || 1;
  }
  private liveMachine(box: string) {
    const machine = this.db.select().from(boxes).where(eq(boxes.id, box)).get();
    if (!machine || machine.revokedAt) throw new Error('Machine not available');
    return machine;
  }
  started(box: string, job: string, build: string) {
    this.machines.heartbeat(box);
    return this.db.transaction(() => {
      this.liveMachine(box);
      this.jobs.started(job, box, build);
      return { ok: true as const };
    }, { behavior: 'immediate' });
  }
  heartbeat(box: string, id: string, state: 'starting' | 'running', report?: { stampOnly?: boolean }) {
    const machine = this.machines.report(box);
    return this.db.transaction(() => {
      this.liveMachine(box);
      const job = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
      if (!job || job.startedByKind === 'terminal' || job.box !== box || job.state !== state) return { active: false };
      if (state === 'starting') {
        // Nothing is running yet, so a Comms Stop ends the job here. Once a body runs, the Stop is the body's
        // to notice: it drops its work cleanly, and Jobs.finish records the stop when the worker reports.
        if (this.jobs.takeStop(job.id)) return { active: false, stopped: true as const };
        const thread = this.currentThread(job);
        if (thread) new Threads(this.db, this.now, lateMailWaits).working(thread.id, true);
      }
      // The worker reports a live process in the state the job is already in; its report moves no job.
      const updated = this.jobs.heartbeat(id, box, state);
      if (report && state === 'running' && machine.stampOnly && updated.heardAt && job.heardAt) {
        const elapsed = Date.parse(updated.heardAt) - Date.parse(job.heardAt);
        report.stampOnly = elapsed >= 0 && elapsed < SILENCE_MS;
      }
      return { active: true };
    }, { behavior: 'immediate' });
  }
  /** Root reports job/retry source changes to Tempo after this transaction
   * commits. The HTTP adapter returns only {ok:true} to the worker. */
  finish(box: string, job: string, exitCode: number, logTail: string, exitBy?: WorkerExitBy, failure?: JobFailure) {
    this.machines.heartbeat(box);
    return this.db.transaction(() => {
      this.liveMachine(box);
      return this.jobs.finish(job, box, exitCode, logTail, exitBy, failure, model => this.roles().find(role => role.model === model)?.series);
    }, { behavior: 'immediate' });
  }
}
