/** Loom's own review loop for a pull request (docs/runtime/worker.md, "Frozen reviews", "The review loop"): the build
 * session asks frozen reviews of its own change, fixes and asks again, and loom measures whether the rounds converge.
 * When they stop converging, or after the third round without CLEAR, loom calls a referee in a model family that has
 * not reviewed the change yet. A CLEAR or a referee SHIP on the head being merged, with CI green, is the session's
 * allowance to merge; a change with a schema migration, or a second referee FIX, is an approval for an owner instead.
 *
 * Everything here reads loom's own records (the rounds, the change, its files and jobs) and decides nothing from the
 * reviewer's words but the counts loom took from them when the round was filed and the verdict line. */
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { changeFiles, changeReviewRounds as rounds, changes, changeTasks, conversations, conversationTasks, jobs } from '../data/schema.js';
import { BUILD_ROLE, reviewRequest } from './review-place.js';

export { BUILD_ROLE };

/** A model family: whose models a harness runs. A family is judged by the harness a job actually ran on (jobs.harness,
 * written when it was placed), so it is what the reviewer was, never what was asked for. */
const HARNESS_FAMILY: Readonly<Record<string, string>> = Object.freeze({ claude: 'claude', codex: 'codex', agy: 'gemini' });
/** The families loom knows, in the order it tries them when nothing else orders them. */
export const FAMILIES: readonly string[] = Object.freeze(['claude', 'codex', 'gemini']);
export function familyOf(harness: string | null | undefined): string | null {
  if (!harness || harness === 'house-program') return null;
  return HARNESS_FAMILY[harness] ?? harness;
}

/** The findings of one answer, counted by severity. */
export interface Severity { critical: number; major: number; minor: number; nit: number }
const SEVERITY = /^(CRITICAL|MAJOR|MINOR|NIT)(?![A-Za-z])/;
/** Count an answer's findings by severity: a finding is a line whose first word, past a list mark, a heading mark or
 * emphasis, is CRITICAL, MAJOR, MINOR or NIT in capitals (the brief asks for exactly that). Lines inside a fenced
 * block, quoted lines (`>`, `|`) and the verdict line are not findings. It is loom's measure of the answer, not the
 * reviewer's word: a reviewer that lists its findings in another shape is counted as having none of that shape. */
export function severityCounts(answer: string): Severity {
  const counts: Severity = { critical: 0, major: 0, minor: 0, nit: 0 };
  let fenced = false;
  for (const raw of answer.split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || line.startsWith('>') || line.startsWith('|')) continue;
    const word = line.replace(/^(?:[-*+]\s+|\d{1,3}[.)]\s+|#{1,6}\s+)?/, '').replace(/^[*_`[(]+/, '');
    const found = SEVERITY.exec(word)?.[1];
    if (found) counts[found.toLowerCase() as keyof Severity]++;
  }
  return counts;
}

/** A round converges when its CRITICAL+MAJOR count is lower than the last round's and no new CRITICAL appears. Loom
 * cannot tell one finding from another across rounds (the reviewers' words are sealed, and phrased freely), so "a new
 * CRITICAL" is a CRITICAL count higher than the last round's. */
export function converging(previous: Severity, current: Severity): boolean {
  return current.critical + current.major < previous.critical + previous.major && current.critical <= previous.critical;
}

/** A referee's ruling, by the same rule as a reviewer's verdict: the last line alone, exactly `VERDICT: SHIP` or
 * `VERDICT: FIX`. Anything else is no ruling. */
export function replyRuling(reply: string): 'SHIP' | 'FIX' | undefined {
  const last = reply.trimEnd().split('\n').at(-1)?.trimEnd();
  return last === 'VERDICT: SHIP' ? 'SHIP' : last === 'VERDICT: FIX' ? 'FIX' : undefined;
}

type Round = Pick<typeof rounds.$inferSelect, 'job' | 'kind' | 'step' | 'seat' | 'verdict' | 'ruling' | 'critical' | 'major' | 'minor' | 'nit' | 'family' | 'headCommit' | 'requestedAt' | 'completedAt'>;
/** One step of the loop: a request, with its one round (two for a high tier). */
export interface Step {
  step: number; kind: 'review' | 'referee'; head: string; requestedAt: string; pending: boolean;
  /** A review's: CLEAR only when every seat said CLEAR; NONE when any seat gave no verdict. A referee's: its ruling. */
  outcome: 'CLEAR' | 'BLOCKING' | 'SHIP' | 'FIX' | 'NONE' | null;
  /** The larger count of its seats for each severity: two reviewers mostly find the same things. */
  severity: Severity;
  families: string[];
}
/** `filing`: a round being filed now, read as it will be once filed (review-result.ts tells the asker of the loop in the
 * words it seals before the write that files the round). */
export type Filing = Pick<Round, 'job' | 'verdict' | 'ruling' | 'critical' | 'major' | 'minor' | 'nit' | 'family'>;
export function loopSteps(db: DataDatabase, change: string, filing?: Filing): Step[] {
  const read: Round[] = db.select({ job: rounds.job, kind: rounds.kind, step: rounds.step, seat: rounds.seat, verdict: rounds.verdict, ruling: rounds.ruling,
    critical: rounds.critical, major: rounds.major, minor: rounds.minor, nit: rounds.nit, family: rounds.family, headCommit: rounds.headCommit,
    requestedAt: rounds.requestedAt, completedAt: rounds.completedAt }).from(rounds)
    .where(eq(rounds.change, change)).orderBy(asc(rounds.step), asc(rounds.seat), asc(rounds.requestedAt)).all();
  const rows = filing ? read.map(row => row.job === filing.job && row.completedAt === null ? { ...row, ...filing, completedAt: row.requestedAt } : row) : read;
  const steps = new Map<number, Round[]>();
  for (const row of rows) if (row.step !== null) steps.set(row.step, [...steps.get(row.step) ?? [], row]);
  return [...steps.entries()].sort(([a], [b]) => a - b).map(([step, seats]) => {
    const pending = seats.some(seat => seat.completedAt === null);
    const kind = seats[0].kind;
    const outcome: Step['outcome'] = pending ? null : kind === 'referee'
      ? (seats[0].verdict === 'NONE' || !seats[0].ruling ? 'NONE' : seats[0].ruling)
      : seats.some(seat => seat.verdict === 'NONE') ? 'NONE' : seats.every(seat => seat.verdict === 'CLEAR') ? 'CLEAR' : 'BLOCKING';
    const most = (key: keyof Severity) => Math.max(0, ...seats.map(seat => seat[key] ?? 0));
    return { step, kind, head: seats[0].headCommit, requestedAt: seats[0].requestedAt, pending, outcome,
      severity: { critical: most('critical'), major: most('major'), minor: most('minor'), nit: most('nit') },
      families: seats.flatMap(seat => seat.family ? [seat.family] : []) };
  });
}

/** What the loop asks for next, decided from its steps alone:
 * - `pending`: a step has not ended yet; nothing more is asked until it has.
 * - `review`: an ordinary round. After a referee's FIX, it is the one round on the MUST-FIX list.
 * - `referee`: after the third review round without CLEAR, or from round 2 at the first round that does not converge,
 *   and at once when the round after a referee's FIX is not CLEAR.
 * - `done`: the last step was CLEAR or a referee's SHIP.
 * - `approval`: a second referee FIX. Never a fifth round: an owner decides.
 * A step that gave no verdict (a failed job, an answer with no verdict line) is not a round: it is asked again. */
export type Next = { kind: 'pending' } | { kind: 'review'; mustFix: boolean } | { kind: 'referee'; why: string } | { kind: 'done'; outcome: 'CLEAR' | 'SHIP'; head: string } | { kind: 'approval' };
export const REFEREE_AFTER_ROUND = 3;
export function nextStep(steps: readonly Step[]): Next {
  if (steps.some(step => step.pending)) return { kind: 'pending' };
  const counted = steps.filter(step => step.outcome !== 'NONE');
  const last = counted.at(-1);
  if (!last) return { kind: 'review', mustFix: false };
  const referees = counted.filter(step => step.kind === 'referee');
  if (last.kind === 'referee') {
    if (last.outcome === 'SHIP') return { kind: 'done', outcome: 'SHIP', head: last.head };
    return referees.length >= 2 ? { kind: 'approval' } : { kind: 'review', mustFix: true };
  }
  if (last.outcome === 'CLEAR') return { kind: 'done', outcome: 'CLEAR', head: last.head };
  if (referees.length) return { kind: 'referee', why: 'The round on the referee\'s MUST-FIX list was not CLEAR.' };
  const reviews = counted.filter(step => step.kind === 'review');
  if (reviews.length >= REFEREE_AFTER_ROUND) return { kind: 'referee', why: `Round ${reviews.length} ended without CLEAR.` };
  const previous = reviews.at(-2);
  if (previous && !converging(previous.severity, last.severity))
    return { kind: 'referee', why: `Round ${reviews.length} did not converge: CRITICAL+MAJOR went from ${previous.severity.critical + previous.severity.major} to ${last.severity.critical + last.severity.major}` +
      (last.severity.critical > previous.severity.critical ? ', with a new CRITICAL.' : '.') };
  return { kind: 'review', mustFix: false };
}

/** The family order a referee is placed by: families that have not reviewed this change yet, then those that have,
 * the least recent first, and the author's own family last (a referee of the author's family is the last resort).
 * Placement takes the first family it can run now (runtime/review-families.ts). */
export function refereeFamilies(author: string | null, steps: readonly Step[]): string[] {
  const last = new Map<string, string>();
  for (const step of steps) for (const family of step.families) if ((last.get(family) ?? '') < step.requestedAt) last.set(family, step.requestedAt);
  const fresh = FAMILIES.filter(family => family !== author && !last.has(family));
  const reviewed = [...last.entries()].filter(([family]) => family !== author).sort(([, a], [, b]) => a.localeCompare(b)).map(([family]) => family);
  return [...new Set([...fresh, ...reviewed, ...(author ? [author] : [])])];
}
/** The family order a review's first seat is placed by: any family but the author's, then the author's. */
export function reviewFamilies(author: string | null): string[] {
  return [...FAMILIES.filter(family => family !== author), ...(author ? [author] : [])];
}
/** The order for a high tier's second seat, once its first seat is placed: a family that is neither the author's nor
 * the first seat's; else a fresh body of the author's family (when only two families are signed in); else the first
 * seat's family again. */
export function secondSeatFamilies(author: string | null, first: string | null): string[] {
  return [...new Set([...FAMILIES.filter(family => family !== author && family !== first), ...(author ? [author] : []), ...(first ? [first] : [])])];
}

/** A file of a change that is (or may be) a schema migration: a migrations directory, a pinned shape, SQL, or loom's
 * own schema and upgrade steps. */
export function migrationPath(path: string): boolean {
  return /(^|\/)(migrations?|shipped-shapes)\//i.test(path) || /\.sql$/i.test(path) || path === 'src/core/data/database.ts' || path === 'src/core/data/schema.ts';
}
/** The most files GitHub lists for a change (pieces/changes/github.ts): a change with that many may have more. */
const FILES_LISTED = 100;
/** Whether a change carries a schema migration, as far as loom can tell from the files it read. A change whose files loom
 * has not read, or whose list may be cut, is taken to carry one: the cost of asking is a question, of not asking a
 * one-way door. */
export function carriesMigration(db: DataDatabase, change: string): boolean {
  const files = db.select({ path: changeFiles.path }).from(changeFiles).where(eq(changeFiles.change, change)).all();
  return !files.length || files.length >= FILES_LISTED || files.some(file => migrationPath(file.path));
}

/** What the loop allows for merging `change` at `head`: CI green on that head, and the latest step at that head a CLEAR or
 * a referee SHIP. A change with a schema migration is an approval for an owner, never merged with nobody looking. */
export type MergeAllowance = { may: true; outcome: 'CLEAR' | 'SHIP' } | { may: false; reason: string; approval?: true };
export const MIGRATION_ASKS = 'The change carries a schema migration, so it is an approval for an owner, not a merge with nobody looking.';
/** The migration is asked of an owner whatever CI says: the owner's card says CI's state, and the merge itself still
 * waits for green. */
export function loopMergeAllowance(db: DataDatabase, change: string, head: string, steps: readonly Step[] = loopSteps(db, change)): MergeAllowance {
  const row = db.select().from(changes).where(eq(changes.id, change)).get();
  if (!row || row.state !== 'open') return { may: false, reason: 'The pull request is not open.' };
  if (row.headCommit !== head) return { may: false, reason: 'That commit is not the pull request\'s head.' };
  const at = steps.filter(step => step.head === head && !step.pending && step.outcome !== 'NONE').at(-1);
  if (at?.outcome !== 'CLEAR' && at?.outcome !== 'SHIP') return { may: false, reason: 'No CLEAR or referee SHIP is filed on this commit.' };
  if (carriesMigration(db, change)) return { may: false, approval: true, reason: MIGRATION_ASKS };
  if (row.checks !== 'passing') return { may: false, reason: 'CI is not green on this commit yet: merge once it is.' };
  return { may: true, outcome: at.outcome };
}

/** A build session: a private handed-off conversation in the build work role (not itself a review). */
export function buildSession(cv: Pick<typeof conversations.$inferSelect, 'venue' | 'place' | 'member'>): boolean {
  const request = reviewRequest(cv);
  return !!request && !request.target && request.role?.id === BUILD_ROLE && cv.member !== null;
}
/** The conversation that asked for the round of a review job: its child's parent job's conversation. */
export function askedFrom(db: DataDatabase, reviewJob: string): string | undefined {
  const child = db.select({ venue: conversations.venue, place: conversations.place }).from(jobs)
    .innerJoin(conversations, eq(conversations.id, jobs.conversation)).where(eq(jobs.id, reviewJob)).get();
  const parent = child && reviewRequest(child)?.parent;
  return parent ? db.select({ conversation: jobs.conversation }).from(jobs).where(eq(jobs.id, parent)).get()?.conversation ?? undefined : undefined;
}
/** Whether `change` is the build session `cv`'s own pull request: a change loom attributes to the session's agent, open,
 * and citing a ticket the session was handed off for. Loom does not see who pushed a branch, so this is what it can
 * hold: another agent's change, or one for other tickets, is never a session's own. Two build sessions of one agent on
 * one ticket may both drive its loop (a session that died is continued by another); its steps are the change's, so a
 * new session does not start the count again, and no two rounds run at once (`pending`). */
export function ownChange(db: DataDatabase, cv: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'venue' | 'place' | 'member'>, change: string): boolean {
  if (!buildSession(cv)) return false;
  const row = db.select({ agent: changes.agent, state: changes.state }).from(changes).where(eq(changes.id, change)).get();
  if (!row || row.agent !== cv.agent || row.state !== 'open') return false;
  const tickets = db.select({ task: conversationTasks.task }).from(conversationTasks).where(eq(conversationTasks.conversation, cv.id)).all().map(row => row.task);
  return !!tickets.length && !!db.select({ task: changeTasks.task }).from(changeTasks).where(and(eq(changeTasks.change, change), inArray(changeTasks.task, tickets))).limit(1).get();
}

/** The family of the author of `change`, for a request from `asker`'s job: the asking job's own when a build session asks
 * of its own change; for any other asker (an owner's thread relaying a round), the latest job of the build session that
 * owns the change, when loom finds one, else the asker's. */
export function authorOf(db: DataDatabase, change: string, asker: { job: Pick<typeof jobs.$inferSelect, 'harness' | 'model'>; cv: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'venue' | 'place' | 'member'> }):
  { harness: string | null; model: string; family: string | null } {
  const of = (job: Pick<typeof jobs.$inferSelect, 'harness' | 'model'>) => ({ harness: job.harness ?? null, model: job.model, family: familyOf(job.harness) });
  if (buildSession(asker.cv)) return of(asker.job);
  const sessions = db.select({ cv: conversations }).from(conversations).where(and(eq(conversations.agent, asker.cv.agent), eq(conversations.venue, 'handoff'))).all()
    .map(row => row.cv).filter(cv => ownChange(db, cv, change)).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  for (const cv of sessions) {
    const job = db.select({ harness: jobs.harness, model: jobs.model, queuedAt: jobs.queuedAt }).from(jobs).where(eq(jobs.conversation, cv.id)).all()
      .filter(job => job.harness).sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))[0];
    if (job) return of(job);
  }
  return of(asker.job);
}
