/** Why a conversation's mail did not reach its agent, in plain words, for the page beside the conversation
 * (t-2467, t-2473): the job that last failed holding mail that still waits, whether loom is already trying again,
 * and a run of turns that failed at the same stage. Built from the job rows' exit code, who chose it and their
 * fixed failure reason only (job-exit.ts, job-failure.ts): never from a log or anything the harness printed, so
 * it holds no words of the conversation. */
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { DataDatabase } from '../core/data/database.js';
import { conversations, inbox, jobs } from '../core/data/schema.js';
import { householdTimezone } from '../core/data/household-settings.js';
import { unendedJobStates } from '../core/data/job-states.js';
import { exitStage } from './job-exit.js';
import { failsAgain, failureOf, failureWords, limitFailure, mayPass, onlyItsStage } from './job-failure.js';

/** How many turns in a row must fail at the same stage before the page says the conversation is stuck. */
export const STUCK_TURNS = 3;
/** How far back a run of failures is counted. A longer run reads as this many. */
const STREAK_LOOKBACK = 50;

type Row = Pick<typeof jobs.$inferSelect, 'id' | 'state' | 'exitCode' | 'exitBy' | 'failedReason' | 'failedDetail' | 'startedByKind' | 'retryOf' | 'retryAt' | 'endedNote'>;
/** Each stage loom's programs name (exitStage), as a short name for "failed at …" and a sentence of what went wrong. */
const STAGES: Record<string, readonly [label: string, words: string, fixedElsewhere?: true]> = {
  'worker input': ['start-up (credentials)', "the agent couldn't start (credentials unavailable)"],
  'worker build': ['the build', "the agent couldn't start (its house didn't build)"],
  'worker build time': ['the build', "the agent couldn't start (its house took too long to build)"],
  'worker launch': ['launch', "the agent couldn't start (its process didn't launch)"],
  'worker enroll': ['start-up (enrolment)', "the agent couldn't start (it couldn't register with loom)"],
  'worker release': ['start-up (hand-over)', "the agent couldn't start (it couldn't be handed its work)"],
  'worker reap': ['the machine', "the machine lost track of the agent's session"],
  'worker runner': ['placement', "the machine isn't set up to run this agent's harness", true],
  'worker house': ['the house image', "the agent's house image doesn't meet loom's image contract", true],
  'body killed': ['a signal', "the agent's session was ended by a signal"],
  'loom unplaced': ['placement', 'no machine took the work in time'],
  'body input': ['start-up', 'the agent failed before reading its work'],
  'body startup': ['start-up', 'the agent failed while starting up'],
  'body mail': ['mail', "the agent couldn't take its mail"],
  'body identity': ['identity', "the agent couldn't load its identity"],
  'body harness': ['the harness', "the agent's harness failed"],
  'body record': ['recording', "the agent couldn't record its reply"],
  'body config': ['the machine', "the machine's body settings are invalid", true],
  'body envelope': ['start-up', "the agent was handed input it couldn't read"],
  'body assignment': ['the machine', "the machine can't serve this agent's harness", true],
  'body report': ['start-up', "loom refused the agent's first report"],
  'body contact': ['contact', 'the agent lost contact with loom'],
  'body tools': ['tools', "the agent's tools couldn't start"],
};
const LOST = ['contact', "the agent's session went silent and loom stopped waiting for it"] as const;

export interface FailedTurn {
  job: string;
  /** Where it failed, short ("mail"); null where loom cannot say. */
  stage: string | null;
  /** What went wrong, in plain words. */
  why: string;
  /** Whether trying again now is likely to help, where loom can tell. */
  hint: string | null;
}
export interface DeliveryTrouble {
  /** loom is trying again by itself: its next attempt is queued, to start no earlier than `at`, after the attempt
   * described in `after`. */
  retrying: { job: string; at: string | null; after: FailedTurn | null } | null;
  /** A turn is under way, or queued, and it is not one of loom's own retries. */
  working: boolean;
  /** The conversation's mail for its agent that waits with no job left to take it: its last job failed or was
   * lost. Ids only. What Resend sends again, and what Dismiss settles. */
  stuck: string[];
  /** The ended job that last failed holding stuck mail. */
  failed: FailedTurn | null;
  /** The conversation's latest turns, all failed at one stage, when there are STUCK_TURNS or more of them. */
  streak: (FailedTurn & { count: number }) | null;
}

const stageOf = (row: Row) => row.state === 'lost' ? 'lost' : exitStage(row.exitCode, row.exitBy);
function describe(row: Row, zone: string): FailedTurn {
  const stage = stageOf(row), named = stage === 'lost' ? LOST : stage ? STAGES[stage] : undefined;
  const failure = failureOf(row);
  // A reason that only repeats the stage (the body's own check failed, the body lost loom) adds nothing to its words.
  const reason = failure && !onlyItsStage(failure, stage === 'body contact') ? failureWords(failure, zone) : undefined;
  const base = named?.[1] ?? (row.endedNote && row.exitBy === 'loom' ? row.endedNote : 'the turn failed');
  const why = reason ? (named ? `${base}; ${reason}` : reason) : base;
  const hint = failsAgain(failure) ? 'Resending will most likely fail the same way.'
    : limitFailure(failure) ? (failure?.resetsAt ? 'Resending before the limit resets will most likely hit it again.' : 'Resending right away may hit the limit again.')
    : named?.[2] ? 'Resending will not help until that is fixed on the machine or the house.'
    : stage === 'worker input' || stage === 'lost' || stage === 'body contact' || stage === 'loom unplaced' || mayPass(failure)
      ? 'Resending may work if that was passing trouble.' : null;
  return { job: row.id, stage: named?.[0] ?? null, why, hint };
}

/** The conversation's delivery trouble, read from its jobs and its waiting mail. */
export function deliveryTrouble(db: DataDatabase, conversationId: string): DeliveryTrouble {
  const conversation = db.select({ agent: conversations.agent }).from(conversations).where(eq(conversations.id, conversationId)).get();
  const none: DeliveryTrouble = { retrying: null, working: false, stuck: [], failed: null, streak: null };
  if (!conversation) return none;
  const columns = { id: jobs.id, state: jobs.state, exitCode: jobs.exitCode, exitBy: jobs.exitBy, failedReason: jobs.failedReason, failedDetail: jobs.failedDetail,
    startedByKind: jobs.startedByKind, retryOf: jobs.retryOf, retryAt: jobs.retryAt, endedNote: jobs.endedNote };
  const unended = db.select(columns).from(jobs).where(and(eq(jobs.conversation, conversationId), inArray(jobs.state, unendedJobStates))).get();
  const zone = householdTimezone(db);
  const waiting = db.select({ id: inbox.id, job: inbox.job, state: jobs.state }).from(inbox).leftJoin(jobs, eq(jobs.id, inbox.job))
    .where(and(eq(inbox.conversation, conversationId), eq(inbox.toKind, 'agent'), eq(inbox.to, conversation.agent), eq(inbox.state, 'waiting'), ne(inbox.volume, 'mute')))
    .orderBy(asc(inbox.seq)).all();
  const stuck = waiting.filter(item => item.state === 'failed' || item.state === 'lost');
  const recent = db.select(columns).from(jobs).where(and(eq(jobs.conversation, conversationId), ne(jobs.startedByKind, 'program')))
    .orderBy(desc(jobs.queuedAt), desc(sql`${jobs}.rowid`)).limit(STREAK_LOOKBACK).all();
  const holding = new Set(stuck.map(item => item.job));
  const last = recent.find(row => holding.has(row.id));
  // The run of failures counts the latest ended turns; a retry queued on top of them is not yet a turn.
  const ended = recent.filter(row => !(unendedJobStates as readonly string[]).includes(row.state));
  const before = unended?.retryOf ? db.select(columns).from(jobs).where(eq(jobs.id, unended.retryOf)).get() : undefined;
  let count = 0;
  const key = (row: Row) => row.state === 'lost' ? 'lost' : `${row.exitBy}:${row.exitCode}`;
  for (const row of ended) {
    if ((row.state !== 'failed' && row.state !== 'lost') || key(row) !== key(ended[0])) break;
    count++;
  }
  return {
    retrying: unended?.retryOf ? { job: unended.id, at: unended.retryAt, after: before ? describe(before, zone) : null } : null,
    working: !!unended && !unended.retryOf,
    stuck: stuck.map(item => item.id),
    failed: last ? describe(last, zone) : null,
    streak: count >= STUCK_TURNS ? { ...describe(ended[0], zone), count } : null,
  };
}
