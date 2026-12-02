import { readPlacementAccounts } from '../core/data/model-account-read.js';
import { reportedAccountCapacity } from './account-windows.js';
import { heldAccounts } from './limit-hold.js';
import { availability, windowsFor } from './quota.js';
import { SILENCE_MS } from './silence.js';
import { and, asc, count, eq, gte, inArray, isNotNull, ne } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { agentBoxes, agentModels, boxes, boxAgents, boxFacts, jobs, modelAccountBoxes, modelAccountLogins } from '../core/data/schema.js';
import { claimedJobStates } from '../core/data/job-states.js';
import { machineMayHost, namesCurrent } from '../policy.js';
import { sharedSharing } from '../shared-sharing.js';

/** `tag` is the operator's word for what kind of model this is within its family, such as best, normal or low.
 * Work that wants a tag runs on any allowed model carrying it, whichever family has room. */
export interface ModelRole { model: string; provider: string; harness: string; series: string; tag?: string; ranks?: Record<string, number> }
export interface Placement { box: string; model: string; account: string; harness: string }

/** Both reported and owner-labelled capabilities describe the worker. */
export function meetsNeed(facts: readonly string[], need: string): boolean {
  const [key, ...value] = need.split(':');
  return facts.some(fact => {
    const [candidate, ...actual] = fact.split(':');
    return candidate === key && (!value.length || actual.join(':').toLowerCase() === value.join(':').toLowerCase());
  });
}

/** The ranked tag a job's models are ordered by: coding, review, chat, or any other tag the catalogue ranks. */
export type ModelPurpose = string;

interface PlacementInput {
  agent: string; now: string; roles: readonly ModelRole[]; needs?: readonly string[]; prefers?: readonly string[];
  purpose?: ModelPurpose;
  eligibleBoxes?: ReadonlySet<string>;
  /** A model name or a tag carried by an allowed model. */
  wants?: string | null;
  /** Machines that advertised the clock-program protocol on their most recent poll. */
  programBoxes?: ReadonlySet<string>;
  cannotRun?: (harness: string) => boolean;
  /** Asked whether a machine could take the job at all, not whether it can now: a machine with every worker slot in use
   * is not passed for that (runtime/review-families.ts tells a busy model family from one that cannot run a review). */
  anySlot?: boolean;
}

export const QUOTA_WAIT_REASON='An eligible worker reported a signed-in account. Its quota window leaves too little room to start this job.';

export const QUOTA_REFRESH_REASON = 'An eligible worker reported a signed-in account. Loom needs a current quota reading before it can start this job.';

/** Every signed-in account with room here is held: a recent attempt on it hit a usage limit (limit-hold.ts). */
export const HOLD_WAIT_REASON = 'An eligible worker reported a signed-in account. A recent attempt on it hit a usage limit, so it waits for that limit to reset.';

const expiredLoginReason = 'A sign-in for an allowed model has expired on this machine.';
const signedOutReason = 'An account for an allowed model is signed out on this machine.';

/** One model and account placement looked at on a machine: its availability score and worst window (quota.ts,
 * availability), or why it was ruled out. Account is the account's id; the job read shows its label. */
export interface PlacementOption { model: string; account: string; score: number | null; window: string | null; out?: string }
export type Workable = { placement: Placement; score: number; window: string; rank?: number; order: number; boxOrder: number };
/** Why a machine with a signed-in account could not start the job for quota, worst first: a window too full, every
 * account with room held by a recent limit, no current reading. Decided from each placement's state, never from words. */
type QuotaWait = 'full' | 'held' | 'refresh';
const QUOTA_WAITS: readonly QuotaWait[] = ['full', 'held', 'refresh'];
const QUOTA_WORDS: Record<QuotaWait, string> = { full: QUOTA_WAIT_REASON, held: HOLD_WAIT_REASON, refresh: QUOTA_REFRESH_REASON };
const worse = (a: QuotaWait | undefined, b: QuotaWait | undefined) => !a ? b : !b ? a : QUOTA_WAITS.indexOf(a) <= QUOTA_WAITS.indexOf(b) ? a : b;
type Candidate = { box: string; reason: string; signInBlocked?: boolean; quota?: QuotaWait; readingFailed?: boolean; options?: PlacementOption[] }
  | { box: string; placement: Placement; missingPreferred: string[]; workable?: Workable[]; options?: PlacementOption[] };
export type Decision = { box: string; outcome: 'taken' | 'passed'; reason: string; options?: PlacementOption[] };

/** How many placements a machine's decision row keeps; the rest are summed up in its reason. */
export const OPTIONS_KEPT = 12;
/** The purpose rank and then the agent's model order hold among placements within this factor of the most available one: a later model
 * wins only when no earlier one comes within it (pick). */
export const MODEL_ORDER_BAND = 1.25;
/** What each start on an account since its last reading takes off its score, so that a burst of starts read
 * against the same readings spreads over the accounts instead of all landing on the top one (recentStarts). */
export const START_SCORE_STEP = 0.2;
const rounded = (score: number | null) => score === null ? null : Math.round(score * 1000) / 1000;
const text = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
/** The one placement to take from a set of workable ones, whatever order they come in: the best score among them;
 * then, of those scoring at least best / MODEL_ORDER_BAND, the smallest purpose rank, then the earliest model in the agent's order; then the higher
 * score; then the machine's place in the agent's order; then the account id in byte order. It reads the set as a
 * whole, never pairs of it: a pairwise band is not transitive (1.0, 1.2 and 1.45 would go round in a circle). */
export function pick(workable: readonly Workable[]): Workable | undefined {
  if (!workable.length) return undefined;
  const best = Math.max(...workable.map(one => one.score));
  return workable.filter(one => one.score >= best / MODEL_ORDER_BAND).reduce((a, b) => {
    if (a.rank !== b.rank) return (b.rank ?? Infinity) < (a.rank ?? Infinity) ? b : a;
    const tie = b.order - a.order || a.score - b.score || b.boxOrder - a.boxOrder || text(b.placement.account, a.placement.account);
    return tie < 0 ? b : a;
  });
}

/** How many jobs were claimed on each account after its latest window reading: starts the readings cannot show yet. */
function recentStarts(db: DataDatabase, accounts: readonly { id: string; modelAccountWindowsByAccount: readonly { usageReadAt: string | null }[] }[]) {
  const readAt = new Map<string, number>();
  for (const account of accounts) {
    const reads = account.modelAccountWindowsByAccount.map(row => row.usageReadAt ? Date.parse(row.usageReadAt) : NaN).filter(Number.isFinite);
    if (reads.length) readAt.set(account.id, Math.max(...reads));
  }
  const starts = new Map<string, number>();
  if (!readAt.size) return starts;
  // Stamps are compared as times: a bound cut to the second is at or before every stamp in that second, either form.
  const since = new Date(Math.min(...readAt.values())).toISOString().slice(0, 19);
  for (const row of db.select({ account: jobs.account, claimedAt: jobs.claimedAt }).from(jobs)
    .where(and(inArray(jobs.account, [...readAt.keys()]), isNotNull(jobs.claimedAt), gte(jobs.claimedAt, since))).all())
    if (row.account && Date.parse(row.claimedAt!) > readAt.get(row.account)!) starts.set(row.account, (starts.get(row.account) ?? 0) + 1);
  return starts;
}

/** Keep a claim explanation bounded even if every configured machine lacks a long list of facts. */
function describeFacts(facts: readonly string[]): string {
  return facts.length === 1 ? facts[0] : `${facts[0]} and ${facts.length - 1} more`;
}

/** Decide once from the household as it stands. The hard rules come first and are unchanged: a machine must be
 * live, advertise what the job needs of its worker (eligibleBoxes), host the agent, have the required facts and a
 * free slot; a model must be allowed (wants) with a harness that can hold the job (cannotRun); an account must
 * belong to a current member, be signed in on that machine, have room in every window that binds the model (with
 * a current reading: a stale or failed one has none) and not be held by a recent limit (limit-hold.ts). Among
 * what is left: machines meeting every preference first, then the most available placement (quota.ts,
 * availability, less START_SCORE_STEP for each start since the account's last reading; chosen by pick).
 * `heldUntil`, when nothing is placed: the latest end of a hold that ruled out a placement otherwise workable.
 * `readingFailed`, when nothing is placed: a live machine that could host the job has an account signed in for an
 * allowed model whose last usage reading failed (or that has none yet). The job waits for a reading as before; a frozen
 * review in the loop reads it as its family being busy, not unable to run it (review-families.ts). */
export function decidePlacement(db: DataDatabase, input: PlacementInput): { placement?: Placement; decision: Decision[]; signInBlocked: boolean; quotaLimited: boolean; quotaWaitReason?: string; heldUntil?: string; readingFailed?: true } {
  const now = Date.parse(input.now);
  if (!Number.isFinite(now)) throw new Error('Invalid placement time');
  // Whether a machine may be handed this agent's work is policy.ts's (machineMayHost), on the household as it is now.
  const sharing = sharedSharing(db);
  const listed = new Map(db.select().from(boxAgents).where(eq(boxAgents.agent, input.agent)).all().map(row => [row.box, row]));
  const preferences = db.select({ id: agentBoxes.box, box: boxes }).from(agentBoxes)
    .leftJoin(boxes, eq(boxes.id, agentBoxes.box)).where(eq(agentBoxes.agent, input.agent))
    .orderBy(asc(agentBoxes.position), asc(agentBoxes.box)).all();
  const factsByBox = new Map<string, string[]>();
  if (input.needs?.length || input.prefers?.length) {
    const facts = db.select({ box: boxFacts.box, fact: boxFacts.fact }).from(agentBoxes)
      .innerJoin(boxFacts, eq(boxFacts.box, agentBoxes.box)).where(eq(agentBoxes.agent, input.agent)).all();
    for (const { box, fact } of facts) {
      const existing = factsByBox.get(box);
      if (existing) existing.push(fact);
      else factsByBox.set(box, [fact]);
    }
  }
  const occupiedByBox = new Map<string, number>();
  if (preferences.some(({ box }) => box?.slots != null)) {
    const counts = db.select({ box: agentBoxes.box, occupied: count() }).from(agentBoxes)
      .innerJoin(jobs, eq(jobs.box, agentBoxes.box)).where(and(eq(agentBoxes.agent, input.agent),
        ne(jobs.startedByKind, 'terminal'), inArray(jobs.state, claimedJobStates))).groupBy(agentBoxes.box).all();
    for (const row of counts) occupiedByBox.set(row.box, row.occupied);
  }
  const models = input.programBoxes ? [] : db.select().from(agentModels).where(eq(agentModels.agent, input.agent)).orderBy(asc(agentModels.position), asc(agentModels.model)).all()
    .filter(row => !input.wants || row.model === input.wants || input.roles.some(role => role.model === row.model && role.tag === input.wants));
  // A removed member's account pays for nothing, like their machine runs nothing.
  const accounts = input.programBoxes ? [] : readPlacementAccounts(db)
    .filter(account => namesCurrent('member', account.owner, sharing));
  const starts = recentStarts(db, accounts);
  const bindings = input.programBoxes ? [] : db.select().from(modelAccountBoxes).all();
  // Host and container logins can differ. Placement uses only reports from the houses.
  const logins = input.programBoxes ? [] : db.select().from(modelAccountLogins).where(eq(modelAccountLogins.place, 'containers')).all();
  const roles = models.flatMap(model => {
    const role = input.roles.find(role => role.model === model.model);
    return role && !input.cannotRun?.(role.harness) ? [role] : [];
  });
  // Accounts a recent attempt found out of room, held until their reset (limit-hold.ts).
  const held = input.programBoxes ? new Map<string, string>() : heldAccounts(db, input.now);
  let heldUntil: string | undefined;
  const candidates = preferences.map(({ id, box }, boxOrder): Candidate => {
    const silence = box?.lastSeenAt ? now - Date.parse(box.lastSeenAt) : NaN;
    if (!box || box.revokedAt || !Number.isFinite(silence) || silence < 0 || silence > SILENCE_MS)
      return { box: id, reason: 'Machine is not live.' };
    if (input.eligibleBoxes && !input.eligibleBoxes.has(id)) return {box:id,reason:'Worker has not advertised delegated result delivery.'};
    if (box.reportOnly || !machineMayHost(box, listed.get(id), input.agent, sharing))
      return { box: id, reason: `Machine does not host ${input.agent}.` };
    const facts = factsByBox.get(id) ?? [];
    const missing = (input.needs ?? []).filter(need => !meetsNeed(facts, need));
    if (missing.length) return { box: id, reason: `Missing required facts: ${describeFacts(missing)}.` };
    if (box.slots != null && !input.anySlot) {
      const occupied = occupiedByBox.get(id) ?? 0;
      if (occupied >= box.slots) return { box: id, reason: `No free worker slot (${occupied}/${box.slots} in use).` };
    }
    if (input.programBoxes && !input.programBoxes.has(id)) return { box: id, reason: 'Worker has not advertised house programs.' };
    if (input.programBoxes) return { box: id, placement: { box: id, model: '', account: '', harness: 'house-program' },
      missingPreferred: (input.prefers ?? []).filter(fact => !meetsNeed(facts, fact)) };
    if (!roles.length) return { box: id, reason: 'No allowed model and harness can run this job.' };
    let signInReason: string | undefined;
    let quota: QuotaWait | undefined;
    let readingFailed = false;
    const options: PlacementOption[] = [], workable: Workable[] = [];
    roles.forEach((role, order) => {
      const rank = role.ranks?.[input.purpose ?? 'chat'];
      const enabled = accounts.filter(account => account.provider === role.provider && bindings.some(binding => binding.account === account.id && binding.box === id));
      for (const account of enabled) {
        const login = logins.find(row => row.account === account.id && row.box === id && row.harness === role.harness);
        // The reported end remains binding between worker checks.
        const expired = login?.expiresAt != null && Date.parse(login.expiresAt) <= now;
        const loggedIn = login?.state === 'signed-in' && Date.parse(login.checkedAt) <= now && !expired;
        const signedIn = account.usageReadSucceeded && loggedIn;
        // The account's own windows, and any scoped to this model or its series (quota.ts, windowsFor).
        const capacity = reportedAccountCapacity(account.hasRoom, account.modelAccountWindowsByAccount, input.now, role);
        const option: PlacementOption = { model: role.model, account: account.id, score: null, window: null };
        options.push(option);
        // A hold counts toward the job's deadline whatever else keeps the account out now: a full or stale reading
        // beside it must not let the 24 h queue deadline fail a job the hold is still waiting out (round 4 referee).
        const until = held.get(account.id);
        if (until && (!heldUntil || Date.parse(until) > Date.parse(heldUntil))) heldUntil = until;
        if (!capacity.hasRoom) {
          if (signedIn) {
            const windows = capacity.windows;
            if (windows.some(window => window.estimatedUsage !== null && !window.hasRoom)) quota = worse(quota, 'full');
            else if (windows.some(window => window.estimatedUsage === null)) quota = worse(quota, 'refresh');
          }
          const full = capacity.windows.find(window => window.estimatedUsage !== null && !window.hasRoom);
          const unread = capacity.windows.find(window => window.estimatedUsage === null);
          option.window = full?.name ?? unread?.name ?? null;
          option.out = full ? 'Window too full.' : capacity.windows.length && !unread && !account.hasRoom ? 'Last reading failed.' : 'No current reading.';
          // A failed usage read sets hasRoom:false, so it reaches this no-capacity branch.
          // Signed in, with no reading loom can use: its account is there, only its reading is not (round 4).
          if (loggedIn && !account.usageReadSucceeded) readingFailed = true;
          continue;
        }
        if (login?.state === 'signed-out' || expired) {
          signInReason ??= expired ? expiredLoginReason : signedOutReason;
          option.out = expired ? 'Sign-in expired.' : 'Signed out.';
          continue;
        }
        if (until) {
          // A recent attempt on it ran out of room (limit-hold.ts). The readings may not show it yet.
          if (signedIn) quota = worse(quota, 'held');
          option.out = `Held until ${until}: an attempt on it hit a usage limit.`;
          continue;
        }
        const score = availability(windowsFor(account.modelAccountWindowsByAccount, role).map(row => ({ name: row.window, usage: row.usage,
          readAt: row.usageReadAt, resetsAt: row.resetsAt, durationMs: row.durationMs, reserve: row.reserve })), input.now);
        if (score.score === null) { option.out = 'No current reading.'; option.window = score.window; continue; }
        // Each start since the last reading spends room the reading cannot show yet.
        const scored = Math.max(0, score.score - START_SCORE_STEP * (starts.get(account.id) ?? 0));
        option.score = rounded(scored); option.window = score.window;
        workable.push({ placement: { box: id, model: role.model, account: account.id, harness: role.harness }, score: scored, window: score.window!, rank, order, boxOrder });
      }
    });
    const best = pick(workable);
    if (best) return { box: id, placement: best.placement, workable, options,
      missingPreferred: (input.prefers ?? []).filter(fact => !meetsNeed(facts, fact)) };
    return { box: id, signInBlocked: !!signInReason, quota, readingFailed, options, reason: (quota && QUOTA_WORDS[quota]) ?? signInReason ?? 'No signed-in account with room for an allowed model.' };
  });
  const eligible = candidates.filter(candidate => 'placement' in candidate);
  // Machines meeting every preference first; among them the most available placement over all of their placements
  // at once (pick), so the machines' order changes nothing; house programs, which have no account, by the agent's
  // machine order.
  const group = eligible.some(candidate => !candidate.missingPreferred.length) ? eligible.filter(candidate => !candidate.missingPreferred.length) : eligible;
  const chosen = pick(group.flatMap(candidate => candidate.workable ?? []));
  const winner = chosen ? group.find(candidate => candidate.box === chosen.placement.box) : group[0];
  const kept = (options?: PlacementOption[]) => options?.length ? { options: options.slice(0, OPTIONS_KEPT) } : {};
  // No score or window ever goes into a reason: reasons are read by whoever may read the job, scores only where
  // usage may be (job-summary.ts). Scores are in options alone.
  const more = (options?: PlacementOption[]) => options && options.length > OPTIONS_KEPT ? ` ${options.length - OPTIONS_KEPT} more placements not kept.` : '';
  const decision = candidates.map((candidate): Decision => {
    const { box } = candidate;
    if ('reason' in candidate) return { box, outcome: 'passed', reason: candidate.reason + more(candidate.options), ...kept(candidate.options) };
    let facts = '';
    if (candidate.missingPreferred.length) facts = `Missing preferred facts: ${describeFacts(candidate.missingPreferred)}. `;
    else if (input.prefers?.length) facts = `Matches preferred facts: ${describeFacts(input.prefers)}. `;
    const tail = more(candidate.options);
    if (candidate === winner) return { box, outcome: 'taken', ...kept(candidate.options), reason: facts + (chosen?.rank !== undefined
      ? `Took ${chosen.placement.model} at ${input.purpose ?? 'chat'} rank ${chosen.rank} within the availability band.` : chosen
      ? 'The most available placement among equally preferred eligible machines.' : "First in the agent's order among equally preferred eligible machines.") + tail };
    const order = candidate.missingPreferred.length && !winner!.missingPreferred.length ? 'Another eligible machine meets every preference.'
      : chosen?.rank !== undefined ? 'Another eligible machine was preferred by purpose rank and availability.'
      : candidate.workable ? 'Another eligible machine has a more available placement, or one earlier in the agent\'s order.' : "Another eligible machine comes first in the agent's order.";
    return { box, outcome: 'passed', reason: facts + order + tail, ...kept(candidate.options) };
  });
  if (winner) return { placement: chosen?.placement ?? winner.placement, decision, signInBlocked:false, quotaLimited: false };
  // From each machine's quota state, not from its words, which may carry more after them.
  const quota = candidates.reduce<QuotaWait | undefined>((worst, candidate) => 'reason' in candidate ? worse(worst, candidate.quota) : worst, undefined);
  const signInBlocked = candidates.some(candidate => 'reason' in candidate && candidate.signInBlocked);
  const readingFailed = candidates.some(candidate => 'reason' in candidate && candidate.readingFailed);
  return { decision, signInBlocked, quotaLimited: quota === 'full' || quota === 'held', ...(quota && { quotaWaitReason: QUOTA_WORDS[quota] }), ...(heldUntil && { heldUntil }),
    ...(readingFailed && { readingFailed: true as const }) };
}

export function selectPlacement(db: DataDatabase, input: PlacementInput): Placement | undefined {
  return decidePlacement(db, input).placement;
}
