/** Wakes and the member's chain (docs/runtime/worker.md, "Wakes and the member's chain").
 *
 * A wake is mail in an agent's inbox, in a member's private loom conversation, written by loom when something the
 * conversation was watching has happened: a session it handed off or a frozen review it asked for has ended, or a
 * pull request it watches has merged, closed or finished its checks. Admission starts the turn, as for any mail; the
 * page draws a marker for it. A wake's words are loom's, read from the durable record, never from an outside payload.
 *
 * The member's chain (the owner's ruling, 2026-11-29: "I should have to initiate the chain, but after I initiate it,
 * everything beyond that should count as coming from me or work being done on my behalf"): a member starts a chain
 * with a message of their own in their private loom conversation. Every piece of mail the chain then causes (a brief,
 * a session's result, a wake) carries the member's word and the chain (inbox.on_word_kind = 'member', on_word, chain,
 * chain_started_at). The chain is the list of conversations the mail has come through, its first the conversation the
 * member started it in; chain_started_at is when the member's message arrived. A job whose mail is all on such a chain
 * works on that member's word, as if they had just spoken; mail on no chain (a schedule nobody in a chain asked for,
 * a guest, a bridge message) never does. */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, isNotNull, like, notInArray, or } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { changes, conversations, inbox, jobs, messages, threads, triggerLog, triggers, turns, conversationTasks, changeTasks } from '../data/schema.js';
import { appendThreadMessage } from './message-store.js';
import { firedOutside, logTrigger, recordWatch, stoppedOutside } from '../tempo/triggers.js';

/** How many wakes one conversation takes on a chain's word in an hour. A review loop round is one or two wakes (a
 * verdict per seat), a handed-off session one, a watched pull request one: the busiest chain seen so far (the
 * review loop on #2398, four rounds with two seats and a referee, beside its build session) made well under one
 * every ten minutes. Twelve is one every five minutes, on average, for a whole hour: room for real work, and a
 * stop within the hour for two bodies that keep waking each other. Past it a wake is still delivered and drawn,
 * but on no chain. Its turn works on the member's word as any turn in their conversation does, so it may report,
 * answer a peer or note its own body; but every door that sets a watch asks for the chain (a role or Codex handoff,
 * conversation.review, a pull-request watch), so nothing it does can wake the conversation again until the member
 * writes. The cap bounds wakes, not the member's word. */
export const WAKES_PER_HOUR = 12;
const HOUR_MS = 60 * 60_000;

/** A chain as mail carries it. */
export type Chain = { chain: string[]; startedAt: string };
/** What a watch is waiting for, as its trigger's `watches` says it. A session or a review: `handoff:<child
 * conversation>`, consumed where the session's result is delivered (review-result.ts). A pull request: `change-end:<id>`,
 * an event TempoSources raises once the pull request has merged, closed or finished its checks. */
export const wakeWatch = {
  handoff: (child: string) => `handoff:${child}`,
  changeEnd: (change: string) => `change-end:${change}`,
};
/** The one watch a handed-off conversation has: its id is the child's, so asking again finds the same one. */
export const handoffWatchId = (child: string): string => 'wake-' + createHash('sha256').update('handoff\0' + child).digest('hex').slice(0, 32);
/** The trigger log row a trigger set inside a chain keeps it in: written in the write that sets it. */
export const CHAIN_LOG = 'chain';

type Row = Pick<typeof inbox.$inferSelect, 'id' | 'at' | 'source' | 'fromKind' | 'fromId' | 'onWordKind' | 'onWord' | 'chain' | 'chainStartedAt' | 'conversation'>;
const parse = (row: Pick<Row, 'chain' | 'chainStartedAt'>): Chain | undefined => {
  if (!row.chain || !row.chainStartedAt) return undefined;
  try { const chain = JSON.parse(row.chain) as unknown; return Array.isArray(chain) && chain.length > 0 && chain.every(id => typeof id === 'string') ? { chain: chain as string[], startedAt: row.chainStartedAt } : undefined; }
  catch { return undefined; }
};
/** The member's own message, in their private loom conversation, that a chain is said to start at. Asked of every
 * chain a job is said to be on: a chain whose start loom cannot find there is no member's. */
function anchored(db: DataDatabase, chain: Chain, member: string): boolean {
  const origin = db.select({ venue: conversations.venue, member: conversations.member }).from(conversations).where(eq(conversations.id, chain.chain[0])).get();
  if (origin?.venue !== 'loom' || origin.member !== member) return false;
  return !!db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.conversation, chain.chain[0]), eq(inbox.source, 'thread'), eq(inbox.fromKind, 'person'),
    eq(inbox.fromId, member), eq(inbox.at, chain.startedAt))).get();
}
/** The member's chain a job in this conversation is on, read from the mail it is offered (`mail`, ids), or nothing.
 *
 * - In a member's private loom conversation: a message from that member starts a chain here (its first is this
 *   conversation and it starts when the member's message arrived). Without one, every piece of the job's mail must
 *   be on that member's word and on a chain they started (anchored); the longest is the job's.
 * - In a handed-off session's conversation (venue `handoff`) of that member: its brief's chain, when the brief is on
 *   the member's word.
 * Anything else is on no chain: a job woken by mail nobody in a member's chain asked for never gains their word. */
export function memberChain(db: DataDatabase, cv: Pick<typeof conversations.$inferSelect, 'id' | 'venue' | 'member'>, mail: readonly string[]): Chain | undefined {
  const member = cv.member;
  if (!member || !mail.length || (cv.venue !== 'loom' && cv.venue !== 'handoff')) return undefined;
  const rows: Row[] = db.select({ id: inbox.id, at: inbox.at, source: inbox.source, fromKind: inbox.fromKind, fromId: inbox.fromId, onWordKind: inbox.onWordKind,
    onWord: inbox.onWord, chain: inbox.chain, chainStartedAt: inbox.chainStartedAt, conversation: inbox.conversation }).from(inbox).where(inArray(inbox.id, [...mail])).orderBy(asc(inbox.at)).all();
  if (cv.venue === 'loom') {
    const spoke = rows.find(row => row.source === 'thread' && row.fromKind === 'person' && row.fromId === member && row.conversation === cv.id);
    if (spoke) return { chain: [], startedAt: spoke.at };
  }
  let found: Chain | undefined;
  for (const row of rows) {
    const chain = parse(row);
    if (!chain || row.onWordKind !== 'member' || row.onWord !== member || !anchored(db, chain, member)) return undefined;
    if (cv.venue === 'handoff' && (row.source !== 'handoff' || row.fromKind !== 'agent')) return undefined;
    if (!found || chain.chain.length > found.chain.length) found = chain;
  }
  return found;
}
/** The chain mail leaving `from` carries: the one it came on, with `from` added. */
export const onward = (chain: Chain, from: string): Chain => ({ chain: [...chain.chain, from], startedAt: chain.startedAt });
/** As inbox columns, with the member's word. */
export const chainColumns = (chain: Chain, member: string) => ({ chain: JSON.stringify(chain.chain), chainStartedAt: chain.startedAt, onWordKind: 'member' as const, onWord: member });

/** The chain a handed-off conversation's brief carried, if any: what its result and its end carry back. */
export function briefChain(db: DataDatabase, child: string): Chain | undefined {
  const brief = db.select({ chain: inbox.chain, chainStartedAt: inbox.chainStartedAt }).from(inbox).where(and(eq(inbox.conversation, child), eq(inbox.source, 'handoff'),
    eq(inbox.toKind, 'agent'), eq(inbox.fromKind, 'agent'), isNotNull(inbox.chain))).orderBy(asc(inbox.seq)).limit(1).get();
  return brief ? parse(brief) : undefined;
}

/** How many wakes this conversation has had in the hour before `now`: watches that fired into it. */
export function wakesInHour(db: DataDatabase, conversation: string, now: string): number {
  const since = new Date(Date.parse(now) - HOUR_MS).toISOString();
  return db.select({ seq: triggerLog.seq }).from(triggerLog).innerJoin(triggers, eq(triggers.id, triggerLog.trigger))
    .where(and(eq(triggers.conversation, conversation), or(eq(triggerLog.event, 'reply-wake'),
      and(eq(triggerLog.event, 'fired'), notInArray(triggers.id, db.select({id: triggerLog.trigger}).from(triggerLog).where(eq(triggerLog.event, 'reply-ended'))))), gte(triggerLog.at, since),
      inArray(triggers.sourceKind, ['job', 'pull-request']), like(triggers.watches, '%:%'))).all()
    .length;
}
/** The chain a wake into this conversation carries, or nothing: none when the watch was set on no chain, and none when
 * the conversation has had WAKES_PER_HOUR wakes in the last hour (`capped`). Asked before the wake is counted. */
export function wakeChain(db: DataDatabase, conversation: string, now: string, chain: Chain | undefined): { chain?: Chain; capped: boolean } {
  if (!chain) return { capped: false };
  return wakesInHour(db, conversation, now) >= WAKES_PER_HOUR ? { capped: true } : { chain, capped: false };
}

// A reply can reach the parent before its job ends. Count it at delivery,
// count a separate failure wake, but never count a clean end again. The receipt keeps the relay decision for the end marker.
export function recordReplyWake(db: DataDatabase, child: string, at: string, capped: boolean) {
  const watch = handoffWatch(db, child);
  if (watch) logTrigger(db, at, watch.id, 'reply-wake', capped ? 'capped' : 'delivered');
}
export function finishReplyWake(db: DataDatabase, child: string, at: string): boolean {
  const receipt = db.select({note:triggerLog.note}).from(triggerLog).where(and(eq(triggerLog.trigger,handoffWatchId(child)),
    eq(triggerLog.event,'reply-wake'))).get();
  if (receipt) logTrigger(db, at, handoffWatchId(child), 'reply-ended', 'Clean end of the relayed reply');
  return receipt?.note === 'capped';
}
/** The fixed facts a wake marker shows: ids and loom's own words, never anybody's. Kept in the marker's `tool` column
 * as JSON; the page draws "Woken · #2401 merged · 11:42", with chips to the pull request and the session, and on
 * whose word the chain runs. */
export type WakeFacts = {
  /** What happened. */
  event: 'merged' | 'closed' | 'checks' | 'ended' | 'verdict';
  /** The outcome loom read: for a pull request its checks (passing, failing, none); for a session its job's state
   * (done, failed, lost, stopped); for a review its verdict (CLEAR, BLOCKING, SHIP, FIX, NONE). */
  outcome?: string;
  change?: string; number?: number; session?: string; trigger: string;
  /** The member on whose word the woken turn works, and when their chain started; absent when the wake is on no chain. */
  word?: string; chainAt?: string; links?: number;
  /** The conversation had WAKES_PER_HOUR wakes in the hour: this one is on nobody's word. */
  capped?: true;
};
export const markerClient = (trigger: string): string => 'wake:' + trigger;
/** Read a marker's facts back, for the page: only a loom notice with the marker's tool and client id is one. */
export function wakeFacts(row: Pick<typeof messages.$inferSelect, 'kind' | 'sender' | 'tool' | 'clientId'>): WakeFacts | null {
  if (row.kind !== 'notice' || row.sender !== 'loom' || !row.clientId?.startsWith('wake:') || !row.tool) return null;
  try { const facts = JSON.parse(row.tool) as WakeFacts; return typeof facts?.event === 'string' && typeof facts.trigger === 'string' ? facts : null; }
  catch { return null; }
}
/** Draw a wake in the conversation: a `wake` turn and a marker in its thread, once per watch (the marker's client id
 * is the watch's). Nothing when the conversation has no thread (only a loom conversation has one). */
export function drawWake(db: DataDatabase, at: string, conversation: string, facts: WakeFacts, item: string | null, turn = true): void {
  const thread = db.select({ id: threads.id }).from(threads).where(eq(threads.conversation, conversation)).get();
  if (!thread) return;
  const clientId = markerClient(facts.trigger);
  if (db.select({ seq: messages.seq }).from(messages).where(and(eq(messages.thread, thread.id), eq(messages.sender, 'loom'), eq(messages.clientId, clientId))).get()) return;
  appendThreadMessage(db, at, {thread: thread.id, kind: 'notice', sender: 'loom', clientId,
    tool: JSON.stringify(facts), inboxItem: item}, [facts.trigger, facts.change, facts.session].filter((id): id is string => !!id));
  // A schedule's firing records its own wake turn (Conversations.send, `turn` false); a session's end is recorded here.
  const cv = db.select({ turnCount: conversations.turnCount }).from(conversations).where(eq(conversations.id, conversation)).get();
  if (!cv || !turn) return;
  db.insert(turns).values({ conversation, seq: cv.turnCount + 1, at, kind: 'wake', fromKind: 'schedule', fromId: facts.trigger }).run();
  db.update(conversations).set({ turnCount: cv.turnCount + 1, lastAt: at }).where(eq(conversations.id, conversation)).run();
}

/** The standing watch on a handed-off conversation, if loom set one: the trigger its end fires. */
export function handoffWatch(db: DataDatabase, child: string): typeof triggers.$inferSelect | undefined {
  return db.select().from(triggers).where(and(eq(triggers.id, handoffWatchId(child)), eq(triggers.enabled, true))).get();
}
/** Fire a session's watch, once, in the write that delivers its result: logged `observed` and `fired` with the event
 * id, and done with (a watch is once-only). Answers the trigger when it was standing; nothing when there is none, or it
 * has fired already (a second delivery of the same end finds it fired, and draws nothing again). */
export function fireHandoffWatch(db: DataDatabase, at: string, child: string, event: string): typeof triggers.$inferSelect | undefined {
  const watch = handoffWatch(db, child);
  if (!watch) return undefined;
  firedOutside(db, at, watch.id, event);
  return watch;
}
/** Stop a session's watch that will never fire: its brief was withdrawn before a job took it, or its result was filed
 * where the thread could not be told. */
export function stopHandoffWatch(db: DataDatabase, at: string, child: string, why = 'The handoff was cancelled.'): void {
  const watch = handoffWatch(db, child);
  if (!watch) return;
  stoppedOutside(db, at, watch.id, why);
}
/** The chain a trigger was set inside, kept in its log (CHAIN_LOG). */
export function triggerChain(db: DataDatabase, trigger: string): Chain | undefined {
  const row = db.select({ note: triggerLog.note }).from(triggerLog).where(and(eq(triggerLog.trigger, trigger), eq(triggerLog.event, CHAIN_LOG))).orderBy(desc(triggerLog.seq)).get();
  if (!row) return undefined;
  try { const [chain, startedAt] = JSON.parse(row.note) as [string[], string]; return parse({ chain: JSON.stringify(chain), chainStartedAt: startedAt }); } catch { return undefined; }
}
export const recordTriggerChain = (db: DataDatabase, at: string, trigger: string, chain: Chain): void => logTrigger(db, at, trigger, CHAIN_LOG, JSON.stringify([chain.chain, chain.startedAt]));

/** A session's end in loom's words, from the durable record: its label, how its job ended and with what exit, and the
 * pull requests of its tickets this agent has, with their state and checks. */
export function sessionEndWords(db: DataDatabase, child: typeof conversations.$inferSelect, job: Pick<typeof jobs.$inferSelect, 'state' | 'exitCode'>): { words: string; pulls: { id: string; number: number }[] } {
  const tickets = db.select({ task: conversationTasks.task }).from(conversationTasks).where(eq(conversationTasks.conversation, child.id)).all().map(row => row.task);
  const pulls = tickets.length ? db.selectDistinct({ id: changes.id, number: changes.number, repository: changes.repository, state: changes.state, checks: changes.checks, openedAt: changes.openedAt })
    .from(changes).innerJoin(changeTasks, eq(changeTasks.change, changes.id)).where(and(inArray(changeTasks.task, tickets), eq(changes.agent, child.agent))).orderBy(desc(changes.openedAt)).limit(3).all() : [];
  const said = pulls.map(pull => `${pull.repository.replace(/^github:/, '')}#${pull.number} (${pull.state}, checks ${pull.checks})`);
  return { pulls: pulls.map(({ id, number }) => ({ id, number })),
    words: `[From loom, not a person speaking: the session “${child.label.replace(/[\[\]“”]/g, '')}” (conversation ${child.id}) ended: ${job.state}${job.exitCode === null ? '' : `, exit ${job.exitCode}`}.`
      + `${said.length ? ` Pull requests of its tickets: ${said.join('; ')}.` : ''}]` };
}
/** A pull request's end in loom's words, from the durable record, and the facts the marker shows; nothing when it has
 * not ended (it is open with checks running, or loom does not follow it). */
export function changeEnd(db: DataDatabase, id: string): { key: string; event: 'merged' | 'closed' | 'checks'; outcome: string; number: number; words: string } | undefined {
  const row = db.select().from(changes).where(eq(changes.id, id)).get();
  if (!row) return undefined;
  const name = `${row.repository.replace(/^github:/, '')}#${row.number}`;
  if (row.state === 'merged' || row.state === 'closed') return { key: row.state, event: row.state, outcome: row.checks, number: row.number,
    words: `[From loom, not a person speaking: the pull request ${name} you watch was ${row.state} (its checks: ${row.checks}).]` };
  // Checks still running, or none registered yet (a new pull request before CI has reported): no end to wake on.
  if (row.checks === 'running' || row.checks === 'none') return undefined;
  return { key: `checks:${row.headCommit}:${row.checks}`, event: 'checks', outcome: row.checks, number: row.number,
    words: `[From loom, not a person speaking: the checks of the pull request ${name} you watch finished at ${row.headCommit.slice(0, 12)}: ${row.checks}.]` };
}
/** The event id of a pull request's end: the same end seen again is the same event (TempoSources.changeEnd). */
export const changeEndEvent = (id: string, key: string): string => `change-end:${createHash('sha256').update(JSON.stringify(['change-end', id, key])).digest('hex')}`;
/** The trigger log row that keeps the end a pull request already had when a watch on it was set. The engine treats it as
 * seen (triggers.ts, event), so a watch fires on an end that comes after it is set, never on one already there: "the
 * first observation establishes a baseline rather than firing old work", as for every other change watch. */
export const BASELINE_LOG = 'baseline';
export function recordChangeBaseline(db: DataDatabase, at: string, trigger: string, change: string): void {
  const end = changeEnd(db, change);
  if (end) logTrigger(db, at, trigger, BASELINE_LOG, changeEndEvent(change, end.key));
}
/** Record the watch on a session a loom conversation handed off or a review it asked for, in the write that hands it:
 * a once-only trigger naming the asking conversation, asked for by its member, and the chain it was set inside. It is
 * fired where the session's result is delivered (fireHandoffWatch), never by an event of its own: tempo is told a job
 * has ended before the result is delivered, and a review's verdict is the wake. Set once per session. */
export function setHandoffWatch(db: DataDatabase, at: string, parent: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'project' | 'member'>, child: Pick<typeof conversations.$inferSelect, 'id' | 'label'>, chain: Chain | undefined): void {
  const id = handoffWatchId(child.id);
  if (!parent.member || db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, id)).get()) return;
  recordWatch(db, at, { id, ownerKind: 'agent', owner: parent.agent, sourceKind: 'job', watches: wakeWatch.handoff(child.id), lifespan: 'once', targetKind: 'inbox',
    toKind: 'agent', to: parent.agent, project: parent.project, note: `Wake when “${child.label}” ends`, conversation: parent.id, askedByKind: 'member', askedBy: parent.member });
  if (chain) recordTriggerChain(db, at, id, chain);
}
