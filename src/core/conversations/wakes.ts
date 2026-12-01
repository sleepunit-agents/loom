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
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, like, or } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { approvals, changeChecks, changes, conversations, inbox, inboxRefs, jobs, messages, threads, triggerLog, triggers, turns } from '../data/schema.js';
import { frozenReview, jobMatchesConversation, reviewRequest, reviewThread } from './review-place.js';
import { COMMIT, parseMergeTarget } from '../../apps/merge-target.js';
import { appendThreadMessage } from './message-store.js';
import { firedOutside, logTrigger, recordWatch, stoppedOutside } from '../tempo/triggers.js';

/** How many wakes one conversation takes in an hour. A review loop round is one or two wakes (a verdict per seat), a
 * handed-off session one, a watched pull request one: the busiest chain seen so far (the review loop on #2398, four
 * rounds with two seats and a referee, beside its build session) made well under one every ten minutes. Twelve is one
 * every five minutes, on average, for a whole hour: room for real work, and a stop within the hour for two bodies that
 * keep waking each other. Past it a watch still fires (it is once-only) and its marker is drawn, saying it did not wake
 * the conversation, but no mail is sent: nothing starts a turn, on anybody's word, until the member writes there. That
 * holds past the hour too: a hold at the cap is logged (CAPPED_LOG), and every later wake into the conversation is held
 * with it until a message of the member's arrives there after it, so the chain's other watches cannot pick the loop up
 * again an hour later on the member's word (t-2459). */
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
    if (cv.venue === 'handoff') {
      const brief = row.source === 'handoff' && (row.fromKind === 'agent' || row.fromKind === 'person' && row.fromId === member);
      if (!brief && !(row.source === 'trigger' && row.conversation === cv.id && approvalWakeItem(db, cv.id, row.id))) return undefined;
    }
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

/** The word a handed-off conversation's brief carried, if any: what its results carry back when they are on no chain. */
export function briefWord(db: DataDatabase, child: string): { kind: 'member' | 'outside'; id: string } | undefined {
  const brief = db.select({ kind: inbox.onWordKind, id: inbox.onWord }).from(inbox).where(and(eq(inbox.conversation, child), eq(inbox.source, 'handoff'),
    eq(inbox.toKind, 'agent'), eq(inbox.fromKind, 'agent'))).orderBy(asc(inbox.seq)).limit(1).get();
  return brief?.kind && brief.id ? { kind: brief.kind, id: brief.id } : undefined;
}

/** The trigger log row written in the write that delivers a wake's mail: what the hourly cap counts. A watch that fired
 * without waking (past the cap, or set on no chain) has none. */
export const WOKE_LOG = 'woke';
export const logWoke = (db: DataDatabase, at: string, trigger: string, item: string): void => logTrigger(db, at, trigger, WOKE_LOG, item);
/** The trigger log row written where a wake is held at the cap: the stop that stands until the member writes there. Its
 * note is the last inbox sequence number in the trigger's conversation when it was held, so what came after the hold is
 * told by the conversation's own order, not by a clock that can give the hold and a message the same millisecond. */
export const CAPPED_LOG = 'wake-capped';
export function logCapped(db: DataDatabase, at: string, trigger: string): void {
  const conversation = db.select({ conversation: triggers.conversation }).from(triggers).where(eq(triggers.id, trigger)).get()?.conversation;
  const last = conversation ? db.select({ seq: inbox.seq }).from(inbox).where(eq(inbox.conversation, conversation)).orderBy(desc(inbox.seq)).limit(1).get()?.seq : undefined;
  logTrigger(db, at, trigger, CAPPED_LOG, String(last ?? 0));
}
/** The member's notice for one held event: a watch and the event it fired on (or a mail's own key), so each held event
 * is told once and a later one is never folded into an earlier notice. */
export const cappedNoticeKey = (watch: string, event: string): string => 'wake-capped:' + JSON.stringify([watch, event]);
/** Whether the conversation's loop stopped at the cap and its member has not written there since: the last hold at the
 * cap (CAPPED_LOG on a trigger into this conversation) with no message of the member's after it in the conversation. */
function stoppedAtCap(db: DataDatabase, conversation: string): boolean {
  const last = db.select({ note: triggerLog.note }).from(triggerLog).innerJoin(triggers, eq(triggers.id, triggerLog.trigger))
    .where(and(eq(triggers.conversation, conversation), eq(triggerLog.event, CAPPED_LOG))).orderBy(desc(triggerLog.seq)).limit(1).get();
  if (!last) return false;
  const member = db.select({ member: conversations.member }).from(conversations).where(eq(conversations.id, conversation)).get()?.member;
  if (!member) return true;
  return !db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.conversation, conversation), eq(inbox.fromKind, 'person'), eq(inbox.fromId, member),
    gt(inbox.seq, Number(last.note) || 0))).limit(1).get();
}
/** How many wakes this conversation has had in the hour before `now`: watches whose firing put mail in its inbox. */
export function wakesInHour(db: DataDatabase, conversation: string, now: string): number {
  const since = new Date(Date.parse(now) - HOUR_MS).toISOString();
  return db.select({ seq: triggerLog.seq }).from(triggerLog).innerJoin(triggers, eq(triggers.id, triggerLog.trigger))
    .where(and(eq(triggers.conversation, conversation), eq(triggerLog.event, WOKE_LOG), gte(triggerLog.at, since))).all().length;
}
/** Why a watch's firing wakes nobody, or nothing when it wakes the conversation: `unchained` when it carries no member's
 * chain (a watch set on none), `capped` when the conversation has had WAKES_PER_HOUR wakes in the last hour. A wake that
 * is held sends no mail at all (deliverWake), so no turn runs on anybody's word; once one is held at the cap (logCapped),
 * every later one is too, until the member writes there. Asked before the wake is counted. */
export function wakeHeld(db: DataDatabase, conversation: string, now: string, chain: Chain | undefined): 'unchained' | 'capped' | undefined {
  if (!chain) return 'unchained';
  return capHolds(db, conversation, now) ? 'capped' : undefined;
}
/** Whether the cap holds the conversation now: WAKES_PER_HOUR wakes in the last hour, or a hold at the cap its member
 * has not written there since. Also asked of mail that starts a job there without a watch (a review's verdict to the
 * build session that asked, review-result.ts). */
export const capHolds = (db: DataDatabase, conversation: string, now: string): boolean =>
  wakesInHour(db, conversation, now) >= WAKES_PER_HOUR || stoppedAtCap(db, conversation);
/** The member's notice when the cap holds a wake: the one place they hear the loop has stopped. True whenever it is
 * said, in the hour the cap was reached or after it. */
export const cappedWords = (conversation: string, what: string): string =>
  `Conversation ${conversation} reached its limit of ${WAKES_PER_HOUR} wakes an hour, so ${what} did not wake it: loom sent no mail and nothing runs there until you write there again.`;

/** The fixed facts a wake marker shows: ids and loom's own words, never anybody's. Kept in the marker's `tool` column
 * as JSON; the page draws "Woken · #2401 merged · 11:42", with chips to the pull request and the session, and on
 * whose word the chain runs. */
export type WakeFacts = {
  /** What happened. */
  event: 'merged' | 'closed' | 'checks' | 'ended' | 'verdict' | 'install' | 'approval';
  approval?: string; approvalKind?: string; answeredBy?: string;
  /** The outcome loom read: for a pull request its checks (passing, failing, none); for a session its job's state
   * (done, failed, lost, stopped); for a review its verdict (CLEAR, BLOCKING, SHIP, FIX, NONE). */
  outcome?: string;
  change?: string; number?: number; session?: string; trigger: string;
  /** Exact merge targets actionable when this particular build end was delivered. */
  mergeTargets?: string[];
  /** The member on whose word the woken turn works, and when their chain started: present exactly when loom sent the
   * wake's mail. */
  word?: string; chainAt?: string; links?: number;
  /** Why loom sent no mail, so nothing ran (wakeHeld): past the hourly cap, or a watch set on no chain. */
  held?: 'capped' | 'unchained';
};
export const markerClient = (trigger: string): string => 'wake:' + trigger;
/** Read a marker's facts back, for the page: only a loom notice with the marker's tool and client id is one. */
export function wakeFacts(row: Pick<typeof messages.$inferSelect, 'kind' | 'sender' | 'tool' | 'clientId'>): WakeFacts | null {
  if (row.kind !== 'notice' || row.sender !== 'loom' || !row.clientId?.startsWith('wake:') || !row.tool) return null;
  try { const facts = JSON.parse(row.tool) as WakeFacts; return typeof facts?.event === 'string' && typeof facts.trigger === 'string' ? facts : null; }
  catch { return null; }
}
/** Draw a wake in the conversation: a marker in its thread, once per watch (the marker's client id is the watch's), and
 * a `wake` turn when loom sent its mail (`item`). A held wake (facts.held) is drawn with no turn: nothing woke. Nothing
 * when the conversation has no thread (only a loom conversation has one). */
export function drawWake(db: DataDatabase, at: string, conversation: string, facts: WakeFacts, item: string | null, turn = true): void {
  const thread = db.select({ id: threads.id }).from(threads).where(eq(threads.conversation, conversation)).get();
  if (!thread) return;
  const clientId = markerClient(facts.trigger);
  if (db.select({ seq: messages.seq }).from(messages).where(and(eq(messages.thread, thread.id), eq(messages.sender, 'loom'), eq(messages.clientId, clientId))).get()) return;
  appendThreadMessage(db, at, {thread: thread.id, kind: 'notice', sender: 'loom', clientId,
    tool: JSON.stringify(facts), inboxItem: item}, [facts.trigger, facts.change, facts.session, facts.approval].filter((id): id is string => !!id));
  // A schedule's firing records its own wake turn (Conversations.send, `turn` false); a session's end is recorded here.
  const cv = db.select({ turnCount: conversations.turnCount }).from(conversations).where(eq(conversations.id, conversation)).get();
  if (!cv || !turn || !item) return;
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
/** Deliver a session's end or a review's verdict to the conversation that watched it, in the write that files it: the
 * one rule for every such wake. Only a standing watch wakes anybody: it fires here, once. Then the wake is held
 * (wakeHeld: no chain, or past the cap) or loom sends its mail (`send`, given the chain's inbox columns), logs it
 * `woke` and draws the marker on it. A held wake sends no mail, draws its marker as held, and past the cap tells the
 * member. Answers the mail, or nothing: no watch standing (stopped, fired already, never set) is no wake and no mail. */
export function deliverWake(db: DataDatabase, at: string, input: { parent: string; child: Pick<typeof conversations.$inferSelect, 'id' | 'label' | 'member'>;
  watchId?: string; event: string; facts: Omit<WakeFacts, 'trigger' | 'session' | 'word' | 'chainAt' | 'links' | 'held'>; tell(words: string, key: string): void;
  send(columns: ReturnType<typeof chainColumns>): typeof inbox.$inferSelect }): typeof inbox.$inferSelect | undefined {
  const watch = input.watchId ? db.select().from(triggers).where(and(eq(triggers.id,input.watchId),eq(triggers.enabled,true))).get() : handoffWatch(db, input.child.id);
  if (!watch || !input.child.member) return undefined;
  firedOutside(db, at, watch.id, input.event);
  const brief = briefChain(db, input.child.id), chain = brief && onward(brief, input.child.id);
  const held = wakeHeld(db, input.parent, at, chain);
  const item = held ? undefined : input.send(chainColumns(chain!, input.child.member));
  if (item) logWoke(db, at, watch.id, item.id);
  if (held === 'capped') logCapped(db, at, watch.id);
  if (held === 'capped') input.tell(cappedWords(input.parent, `the end of “${input.child.label}”`), cappedNoticeKey(watch.id, input.event));
  drawWake(db, at, input.parent, { ...input.facts, session: input.child.id, trigger: watch.id,
    ...(item ? { word: input.child.member, chainAt: chain!.startedAt, links: chain!.chain.length } : { held }) }, item?.id ?? null);
  return item;
}
/** The chain a trigger was set inside, kept in its log (CHAIN_LOG). */
export function triggerChain(db: DataDatabase, trigger: string): Chain | undefined {
  const row = db.select({ note: triggerLog.note }).from(triggerLog).where(and(eq(triggerLog.trigger, trigger), eq(triggerLog.event, CHAIN_LOG))).orderBy(desc(triggerLog.seq)).get();
  if (!row) return undefined;
  try { const [chain, startedAt] = JSON.parse(row.note) as [string[], string]; return parse({ chain: JSON.stringify(chain), chainStartedAt: startedAt }); } catch { return undefined; }
}
export const recordTriggerChain = (db: DataDatabase, at: string, trigger: string, chain: Chain): void => logTrigger(db, at, trigger, CHAIN_LOG, JSON.stringify([chain.chain, chain.startedAt]));

/** The pull requests a session asked loom to review: the changes its own jobs asked a frozen review of. That is the one
 * record that ties a pull request to the session itself (loom does not see who pushed a branch, and a ticket or an
 * agent is shared with other sessions); a session that asked no review has none. */
export function sessionPulls(db: DataDatabase, session: Pick<typeof conversations.$inferSelect, 'id' | 'agent' | 'startedAt'>, reviewedHead?: string): { id: string; number: number; repository: string; state: string; checks: string }[] {
  const asked = new Set(db.select({ id: jobs.id }).from(jobs).where(eq(jobs.conversation, session.id)).all().map(row => row.id));
  if (!asked.size) return [];
  const ids = new Set<string>();
  for (const cv of db.select({ venue: conversations.venue, place: conversations.place }).from(conversations).where(and(eq(conversations.agent, session.agent),
    eq(conversations.venue, 'handoff'), like(conversations.place, '["codex-review",%'), gte(conversations.startedAt, session.startedAt))).all()) {
    const target = frozenReview(cv), parent = reviewRequest(cv)?.parent;
    if (target?.change && (!reviewedHead || target.head === reviewedHead) && parent && asked.has(parent)) ids.add(target.change);
  }
  return ids.size ? db.select({ id: changes.id, number: changes.number, repository: changes.repository, state: changes.state, checks: changes.checks })
    .from(changes).where(inArray(changes.id, [...ids])).orderBy(asc(changes.id)).all() : [];
}
/** A session's end in loom's words, from the durable record: its label, how its job ended and with what exit, and the
 * pull requests it asked loom to review (sessionPulls), with their state and checks. */
export function sessionEndWords(db: DataDatabase, child: typeof conversations.$inferSelect, job: Pick<typeof jobs.$inferSelect, 'state' | 'exitCode'>): { words: string; pulls: { id: string; number: number }[] } {
  const pulls = sessionPulls(db, child);
  const said = pulls.map(pull => `${pull.repository.replace(/^github:/, '')}#${pull.number} (${pull.state}, checks ${pull.checks})`);
  return { pulls: pulls.map(({ id, number }) => ({ id, number })),
    words: `[From loom, not a person speaking: the session “${child.label.replace(/[\[\]“”]/g, '')}” (conversation ${child.id}) ended: ${job.state}${job.exitCode === null ? '' : `, exit ${job.exitCode}`}.`
      + `${said.length ? ` Pull requests it asked loom to review: ${said.join('; ')}.` : ''}]` };
}
/** A pull request's end as the record shows it now, or nothing when it has not ended: open with any check still running
 * (GitHub's rollup says `failing` as soon as one check fails, while others run), or with no checks reported yet. */
export type ChangeEnd = { event: 'merged' | 'closed' | 'checks'; outcome: 'passing' | 'failing' | 'running' | 'none'; head: string };
export function changeEnd(db: DataDatabase, id: string): ChangeEnd | undefined {
  const row = db.select({ state: changes.state, checks: changes.checks, head: changes.headCommit }).from(changes).where(eq(changes.id, id)).get();
  if (!row) return undefined;
  if (row.state === 'merged' || row.state === 'closed') return { event: row.state, outcome: row.checks, head: row.head };
  if (row.checks === 'running' || row.checks === 'none') return undefined;
  if (db.select({ name: changeChecks.name }).from(changeChecks).where(and(eq(changeChecks.change, id), eq(changeChecks.state, 'running'))).limit(1).get()) return undefined;
  return { event: 'checks', outcome: row.checks, head: row.head };
}
/** The event id of a pull request's end: the same end seen again is the same event (TempoSources.changeEnd). It carries
 * the end itself after its hash, in loom's own enums and the head's hex, so the firing tells of the end Tempo observed
 * (changeEndOf), never of whatever the record says by the time the firing runs. */
export const changeEndEvent = (id: string, end: ChangeEnd): string =>
  `change-end:${createHash('sha256').update(JSON.stringify(['change-end', id, end.event, end.outcome, end.head])).digest('hex').slice(0, 32)}:${end.event}:${end.outcome}:${end.head}`;
const ENDS = new Set<string>(['merged', 'closed', 'checks']), OUTCOMES = new Set<string>(changes.checks.enumValues);
/** The end an event id was raised for (changeEndEvent), or nothing for one that is not such an id or not this change's. */
export function changeEndOf(id: string, event: string): ChangeEnd | undefined {
  const [kind, , what, outcome, head, ...rest] = event.split(':');
  if (kind !== 'change-end' || rest.length || !ENDS.has(what) || !OUTCOMES.has(outcome) || !COMMIT.test(head ?? '')) return undefined;
  const end = { event: what, outcome, head } as ChangeEnd;
  return changeEndEvent(id, end) === event ? end : undefined;
}
/** An end in loom's words, for the pull request `name` (owner/repo#n). */
export function changeEndWords(name: string, end: ChangeEnd): string {
  return end.event === 'checks' ? `[From loom, not a person speaking: the checks of the pull request ${name} you watch finished at ${end.head.slice(0, 12)}: ${end.outcome}.]`
    : `[From loom, not a person speaking: the pull request ${name} you watch was ${end.event} (its checks at ${end.head.slice(0, 12)}: ${end.outcome}).]`;
}
/** The trigger log row that keeps the end a pull request already had when a watch on it was set. The engine treats it as
 * seen (triggers.ts, event), so a watch fires on an end that comes after it is set, never on one already there: "the
 * first observation establishes a baseline rather than firing old work", as for every other change watch. Once loom
 * sees the pull request with no end (checks running again at the same head, say), the baseline is spent
 * (BASELINE_SPENT_LOG): the same end reached again is a new one. */
export const BASELINE_LOG = 'baseline';
export const BASELINE_SPENT_LOG = 'baseline-spent';
export function recordChangeBaseline(db: DataDatabase, at: string, trigger: string, change: string): void {
  const end = changeEnd(db, change);
  if (end) logTrigger(db, at, trigger, BASELINE_LOG, changeEndEvent(change, end));
}
/** Spend the baselines of the watches on `change` that still hold one, when the record shows it with no end. */
export function spendChangeBaselines(db: DataDatabase, at: string, change: string): void {
  for (const t of db.select({ id: triggers.id }).from(triggers).where(and(eq(triggers.enabled, true), eq(triggers.sourceKind, 'pull-request'), eq(triggers.watches, wakeWatch.changeEnd(change)))).all()) {
    const rows = db.select({ seq: triggerLog.seq, event: triggerLog.event }).from(triggerLog).where(and(eq(triggerLog.trigger, t.id), inArray(triggerLog.event, [BASELINE_LOG, BASELINE_SPENT_LOG]))).orderBy(desc(triggerLog.seq)).limit(1).get();
    if (rows?.event === BASELINE_LOG) logTrigger(db, at, t.id, BASELINE_SPENT_LOG, '');
  }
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

/** The once-only watch a verdict's wake into the build session that asked is filed under when the cap holds it
 * (review-result.ts, prepareSessionResult): that mail has no watch of its own, and a hold needs one to be logged on. */
export const verdictWatchId = (session: string, mail: string): string =>
  'wake-' + createHash('sha256').update('verdict\0' + session + '\0' + mail).digest('hex').slice(0, 32);
/** Whether a watch's firing was held at the cap (CAPPED_LOG), or woke its conversation (WOKE_LOG). */
export const triggerLogged = (db: DataDatabase, trigger: string, event: typeof CAPPED_LOG | typeof WOKE_LOG): boolean =>
  !!db.select({ seq: triggerLog.seq }).from(triggerLog).where(and(eq(triggerLog.trigger, trigger), eq(triggerLog.event, event))).limit(1).get();

export const approvalWatchId = (approval: string): string =>
  'wake-' + createHash('sha256').update('approval\0' + approval).digest('hex').slice(0, 32);

/** Role handoffs name their parent in a review place. A peer-agent handoff names the sending job
 * directly. Only a private Loom thread can send a peer brief on a member's chain (handoff.ts). */
export function approvalHandoffThread(db: DataDatabase, cv: typeof conversations.$inferSelect, chain?: Chain) {
  if (cv.venue !== 'handoff' || !cv.member || !chain || chain.chain.at(-1) !== cv.id || !anchored(db, chain, cv.member)) return;
  const role = reviewRequest(cv);
  if (role) {
    const thread = reviewThread(db, cv);
    if (!thread || role.target) return;
    // The initial brief is keyed by the immutable role request. A later coordinator turn can instead offer
    // a sessionNote on a new member message. Only that door writes session-note ids and it verifies the
    // coordinator is working in this session's originating thread.
    const notes = db.select({ chain: inbox.chain, chainStartedAt: inbox.chainStartedAt }).from(inbox)
      .where(and(eq(inbox.conversation, cv.id), eq(inbox.toKind, 'agent'), eq(inbox.to, cv.agent),
        eq(inbox.source, 'handoff'), or(eq(inbox.sourceId, JSON.stringify([role.parent, role.clientId])), like(inbox.sourceId, 'session-note:%')),
        eq(inbox.fromKind, 'agent'), eq(inbox.fromId, cv.agent), eq(inbox.onWordKind, 'member'), eq(inbox.onWord, cv.member),
        eq(inbox.chainStartedAt, chain.startedAt))).all();
    if (notes.some(row => {
      const note = parse(row);
      return note?.chain.at(-1) === thread.conversation && note.chain.every((id, i) => id === chain.chain[i]);
    })) return thread;
    return;
  }
  const origin = db.select({ job: { id: jobs.id, agent: jobs.agent, member: jobs.member, project: jobs.project },
    cv: conversations, thread: threads }).from(jobs)
    .innerJoin(conversations, eq(conversations.id, jobs.conversation)).innerJoin(threads, eq(threads.conversation, conversations.id))
    .where(eq(jobs.id, cv.place)).get();
  if (!origin || origin.cv.venue !== 'loom' || origin.thread.archivedAt || !jobMatchesConversation(origin.job, origin.cv) ||
      origin.cv.member !== cv.member || origin.cv.project !== cv.project || origin.cv.direct !== cv.direct || origin.cv.agent === cv.agent) return;
  // One sending job may leave several briefs in the same peer conversation. Match the actual member chain and receipt.
  const briefs = db.select({ sourceId: inbox.sourceId, chain: inbox.chain, chainStartedAt: inbox.chainStartedAt }).from(inbox)
    .where(and(eq(inbox.conversation, cv.id), eq(inbox.source, 'handoff'), eq(inbox.toKind, 'agent'), eq(inbox.to, cv.agent),
      eq(inbox.fromKind, 'agent'), eq(inbox.fromId, origin.cv.agent), eq(inbox.onWordKind, 'member'), eq(inbox.onWord, cv.member),
      eq(inbox.chainStartedAt, chain.startedAt))).all();
  for (const row of briefs) {
    const brief = parse(row);
    if (!brief || brief.chain.at(-1) !== origin.cv.id || !brief.chain.every((id, i) => id === chain.chain[i])) continue;
    try {
      const receipt: unknown = JSON.parse(row.sourceId ?? 'null');
      if (Array.isArray(receipt) && receipt.length === 2 && receipt[0] === origin.job.id && typeof receipt[1] === 'string') return origin.thread;
    } catch { /* A handoff note with a different source is not this job's brief. */ }
  }
}

/** Called in the transaction that records an ask. The chain already includes the asking conversation. */
export function setApprovalWatch(db: DataDatabase, at: string, cv: typeof conversations.$inferSelect, approval: string, chain?: Chain): void {
  if (!cv.member || !chain || chain.chain.at(-1) !== cv.id || !anchored(db, chain, cv.member)) return;
  if (cv.venue === 'handoff') {
    if (!approvalHandoffThread(db, cv, chain)) return;
  } else if (cv.venue !== 'loom') return;
  const id = approvalWatchId(approval);
  if (db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, id)).get()) return;
  recordWatch(db, at, { id, ownerKind: 'agent', owner: cv.agent, sourceKind: 'answer', watches: 'approval:' + approval,
    lifespan: 'once', targetKind: 'inbox', toKind: 'agent', to: cv.agent, project: cv.project, note: 'Wake when the approval is answered',
    conversation: cv.id, askedByKind: 'member', askedBy: cv.member });
  recordTriggerChain(db, at, id, chain);
}

/** Only the mail the automatic watch delivered may continue a handoff on the member's word. */
function approvalWakeItem(db: DataDatabase, conversation: string, item: string): boolean {
  const watch = db.select({ id: triggers.id, watches: triggers.watches }).from(triggers)
    .innerJoin(triggerLog, eq(triggerLog.trigger, triggers.id)).where(and(eq(triggers.conversation, conversation),
      eq(triggers.sourceKind, 'answer'), eq(triggerLog.event, WOKE_LOG), eq(triggerLog.note, item))).get();
  return !!watch?.watches?.startsWith('approval:') && watch.id === approvalWatchId(watch.watches.slice('approval:'.length));
}

export function stopApprovalWatch(db: DataDatabase, at: string, approval: string): void {
  const id = approvalWatchId(approval);
  if (db.select({ id: triggers.id }).from(triggers).where(and(eq(triggers.id, id), eq(triggers.enabled, true))).get())
    stoppedOutside(db, at, id, 'The approval was withdrawn.');
}

export function approvalWake(db: DataDatabase, trigger: typeof triggers.$inferSelect, occurrence: string) {
  if (trigger.sourceKind !== 'answer' || !trigger.watches?.startsWith('approval:')) return;
  const id = trigger.watches.slice('approval:'.length);
  if (trigger.id !== approvalWatchId(id) || trigger.lifespan !== 'once') return;
  const card = db.select().from(approvals).where(eq(approvals.id, id)).get();
  if (!card || card.agent !== trigger.to || card.conversation !== trigger.conversation || !card.decidedAt) return;
  if (!occurrence.startsWith(trigger.id + ':')) return;
  const event = occurrence.slice(trigger.id.length + 1);
  // A held watch can observe an allow followed by a denial before it runs. Deliver the current durable decision.
  if (!db.select({ seq: triggerLog.seq }).from(triggerLog).where(and(eq(triggerLog.trigger, trigger.id),
    eq(triggerLog.event, 'observed'), eq(triggerLog.note, event))).get()) return;
  const decision = card.overriddenBy ? db.select().from(approvals).where(eq(approvals.id, card.overriddenBy)).get() : card;
  if (!decision?.decidedBy || !decision.decidedAt) return;
  const outcome = card.overriddenBy ? 'overridden' : card.state === 'denied' ? 'deny' : ['allowed', 'used', 'expired', 'withdrawn'].includes(card.state) ? 'allow' : undefined;
  if (!outcome) return;
  const reason = outcome === 'deny' ? db.select({ why: inbox.why }).from(inbox)
    .innerJoin(inboxRefs, eq(inboxRefs.item, inbox.id)).where(and(eq(inboxRefs.ref, id), eq(inbox.toKind, 'agent'),
      eq(inbox.to, card.agent), eq(inbox.conversation, trigger.conversation!), inArray(inbox.source, ['answer', 'approval']),
      eq(inbox.fromKind, 'person'), eq(inbox.fromId, decision.decidedBy), isNotNull(inbox.why))).orderBy(desc(inbox.seq)).get()?.why : undefined;
  const change = card.kind === 'merge' ? parseMergeTarget(card.target)?.change : undefined;
  const facts: WakeFacts = { event: 'approval', outcome, approval: id, approvalKind: card.kind, answeredBy: decision.decidedBy, trigger: trigger.id,
    ...(change ? { change, number: Number(change.split('#').at(-1)) } : {}) };
  const answer = card.overriddenBy
    ? { answer: outcome, decision: { id: decision.id, target: decision.target, answer: 'deny', answeredBy: decision.decidedBy, answeredAt: decision.decidedAt } }
    : { answer: outcome, answeredBy: decision.decidedBy, answeredAt: decision.decidedAt, ...(reason ? { reason } : {}) };
  return { facts, what: 'the answer to approval ' + id,
    told: '[From loom, not a person speaking: ' + JSON.stringify({ approval: id, kind: card.kind, target: card.target, state: card.state, ...answer }) + ']' };
}
