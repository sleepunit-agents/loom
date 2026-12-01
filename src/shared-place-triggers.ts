/** A trigger that names a conversation (`triggers.conversation`): its firing is mail from the schedule in
 * that Discord or Slack conversation, starting a job there like any message, on the word of whoever asked
 * for it. Set, bounded and fired by the rules here; who may is policy.ts's (maySetTrigger, maySchedule). */
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { DataDatabase } from './core/data/database.js';
import { conversations, inbox, inboxRefs, jobs, triggerLog, triggers } from './core/data/schema.js';
import { jobUnended } from './core/data/job-states.js';
import { watchReadable } from './shared-tempo-access.js';
import { OperationError } from './core/operations/index.js';
import { z } from 'zod';
import { editsWords, logTrigger, wordsChanged, triggerEdit, triggerInput, type NewTrigger, type Trigger, type TriggerAsked, type TriggerEdit, type TriggerEngine } from './core/tempo/triggers.js';
import { nextTime } from './core/tempo/calendar.js';
import { householdTimezone } from './core/data/household-settings.js';
import { WORD_SCHEDULE_REFUSAL, addressee, isSharedPlace, maySchedule, type Asker, type OnWord, type Viewer } from './policy.js';
import { approvalHandoffThread, approvalWake, handoffWatchId, cappedNoticeKey, cappedWords, logCapped, changeEndOf, changeEndWords, drawWake, logWoke, onward, recordChangeBaseline, recordTriggerChain, triggerChain, wakeHeld } from './core/conversations/wakes.js';
import { changes, threads } from './core/data/schema.js';
import { reviewParent } from './core/conversations/review-place.js';
import { PRIVATE_PLACE_REFUSAL, PLACE_TRIGGERS_NOTICE_EVERY, isBridgeVenue, jobMemberChain, jobWord, named, describePlace, placeClosed, privateRefusal, stillKnown, tellOwners, wordReach } from './shared-place-mail.js';

type Work = { cv: typeof conversations.$inferSelect; job: { id: string; agent: string; conversation: string | null } };
/** Why a body working for anybody but owners may not make this change to a trigger it may otherwise touch (one naming its own conversation). */
export const WORD_FILE_REFUSAL = 'A schedule set or reworded by a job that is not working for the agent\'s owners carries its own words, never a file.';
export const WORD_ASKER_REFUSAL = 'Somebody else asked for this schedule: only they, or somebody the agent works for, may change, stop, start or run it.';
export const RUN_NOW_REFUSAL = 'You are awake: do the work now. Only a body working for the agent\'s owners, or the agent\'s own work, fires a schedule by hand.';
export const WORD_EVENT_REFUSAL = 'A schedule set by a job that is not working for the agent\'s owners fires at listed times, never on an event.';
export const WORD_PART_REFUSAL = 'Somebody with less reach than you asked for this schedule, and a firing never carries one person\'s text on another\'s word: give both a new note and new instructions (or a file), or leave its words alone.';
export const WOKEN_BY_MAIL_REFUSAL = 'A firing or a note woke this job, and it is not working for the agent\'s owners: it may set a one-time schedule to come back to its work here, and it sets, changes and starts no repeating one. It may stop one the same person asked for.';
/** Why a job on anybody else's word may not pause or resume its agent, or set the volume of mail, is said with the
 * other doors such a job is refused at (shared-place-mail.ts, heldRefusal). */
export { WORD_PAUSE_REFUSAL, WORD_VOLUME_REFUSAL, heldRefusal } from './shared-place-mail.js';
export const REFIRE_REFUSAL = 'This schedule\'s own firing woke this job: it does not fire or start it again.';
/** Why this job may not do this to a trigger, by whose word it works on (jobWord) and never by where it sits.
 * For every job: it does not fire or start again the trigger whose firing is in its mail. A job working for
 * owners, and the agent's own work, is held to nothing else here, in a shared place as anywhere. A job
 * on anybody else's word touches only what fires into the shared place it is working in (policy.ts,
 * maySchedule), fires nothing by hand, keeps to triggers the same person asked for, names no file, and
 * sets one only for listed times. How often one repeats is refused by no number: a repeating one is an
 * owner's to allow (ownersFirst). */
export function wordRefusal(db: DataDatabase, work: Work | undefined, action: 'set' | 'edit' | 'stop' | 'start' | 'runNow', trigger: TriggerAsked, change?: { times?: string; file?: string | null }): string | undefined {
  if (!work) return undefined;
  const word = jobWord(db, work.job), stored = action !== 'set';
  // No job fires again the trigger whose firing woke it: that would be a loop nobody is in.
  if ((action === 'runNow' || action === 'start') && trigger.id && db.select({ id: inbox.id }).from(inbox).innerJoin(inboxRefs, eq(inboxRefs.item, inbox.id))
    .where(and(eq(inbox.job, work.job.id), eq(inbox.source, 'trigger'), eq(inboxRefs.ref, trigger.id))).get()) return REFIRE_REFUSAL;
  // Reach follows the person: on owners' word, or as the agent's own work, the body does what it could from its own thread.
  if (word.woke !== 'others') return undefined;
  // A guest, a member who does not have the agent, nobody loom can name: only what fires into the shared place it
  // is working in. In a brief's conversation or a wake that is nothing at all.
  if (!maySchedule(word.woke, work.cv, trigger)) return WORD_SCHEDULE_REFUSAL;
  // A body working for anybody but owners is awake and does its work now.
  if (action === 'runNow') return RUN_NOW_REFUSAL;
  // A firing or a note woke it: nobody is speaking. It may come back to work it is doing, with a one-time trigger, as
  // often as the work needs; a chain of those is made loud to the agent's people (comeBack) and refused at no length.
  // A repeating one is for a person to ask for: it sets, changes and starts none. It may stop what the same person
  // asked for (below).
  if (action !== 'stop' && repeats(action === 'edit' ? { lifespan: trigger.lifespan, times: change?.times ?? trigger.times } : trigger)
    && db.select({ id: inbox.id }).from(inbox).where(and(eq(inbox.job, work.job.id), inArray(inbox.source, ['trigger', 'handoff']))).get()) return WOKEN_BY_MAIL_REFUSAL;
  // A trigger keeps to its asker: such a body touches only what the same person asked for.
  if (stored && !(word.person && word.person.kind === trigger.askedByKind && word.person.id === trigger.askedBy)) return WORD_ASKER_REFUSAL;
  // Words only: a file is the household repository's, and what it says is not this body's to bring into the conversation.
  if (action === 'edit' ? change?.file != null : action === 'set' && trigger.file != null) return WORD_FILE_REFUSAL;
  // Listed times only: nobody but owners sets a trigger that watches an event.
  return action === 'set' && trigger.sourceKind !== undefined && trigger.sourceKind !== 'time' ? WORD_EVENT_REFUSAL : undefined;
}
/** Each time a chain of come-backs has grown by this many firings, the agent's people are told. It refuses nothing. */
export const COME_BACK_NOTICE_EVERY = 5;
const COMES_BACK = 'comes back';
/** Where a trigger's firing stands in a chain of come-backs: the trigger the chain began with, and which firing in
 * a row this one is. A trigger nothing is recorded for begins a chain: a person's message, or an owner, asked for it. */
function comeBack(db: DataDatabase, trigger: string): { root: string; count: number } {
  const noted = db.select({ note: triggerLog.note }).from(triggerLog).where(and(eq(triggerLog.trigger, trigger), eq(triggerLog.event, COMES_BACK))).orderBy(desc(triggerLog.seq)).get();
  if (noted) try { const [root, count] = JSON.parse(noted.note) as [string, number]; if (typeof root === 'string' && Number.isInteger(count) && count > 0) return { root, count }; } catch { /* a row this program did not write begins a chain */ }
  return { root: trigger, count: 1 };
}
/** Record that a trigger continues a chain of come-backs: a job on anybody else's word that a firing woke has set it,
 * or moved it, so its firing follows that one with nobody speaking. Kept in the trigger's own log (event
 * `comes back`, note `[first trigger, which firing in a row]`), in the write that sets or changes the trigger.
 * Nothing for any other job. */
export function continueComeBack(db: DataDatabase, now: string, work: Work | undefined, trigger: string): void {
  if (!work || jobWord(db, work.job).woke !== 'others') return;
  const woke = db.select({ ref: inboxRefs.ref }).from(inbox).innerJoin(inboxRefs, eq(inboxRefs.item, inbox.id)).where(and(eq(inbox.job, work.job.id), eq(inbox.source, 'trigger'))).all()
    .filter(row => row.ref !== trigger && db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, row.ref)).get()).map(row => comeBack(db, row.ref)).sort((a, b) => b.count - a.count)[0];
  if (!woke || comeBack(db, trigger).count > woke.count) return;
  logTrigger(db, now, trigger, COMES_BACK, JSON.stringify([woke.root, woke.count + 1]));
}
/** Whether a trigger fires more than once: it is not once-only and its time is not one date. The one statement of
 * "repeating", for what a body may set on anybody else's word without an owner (ownersFirst). */
export const repeats = (trigger: { times?: string | null; lifespan?: string }): boolean => !(trigger.lifespan === 'once' || /^\d{4}-/.test(trigger.times ?? ''));
/** What a body is told when what it asked went to the owners instead of being set or changed. */
export const SCHEDULE_ASKED = 'Not done yet. A repeating schedule asked for by somebody who is not one of the agent\'s owners needs an owner\'s answer, so loom sent the request to them as a card, with who asked, the times and the words in full. Nothing is set or changed until an owner allows it. Say so to the person; the answer comes to this conversation.';
export const NO_OWNER_TO_ASK = 'A repeating schedule asked for by somebody who is not one of the agent\'s owners needs an owner\'s answer, and this program cannot ask one. Set a one-time schedule, or have an owner set it.';
const asker = z.object({ kind: z.enum(['member', 'outside']), id: z.string().min(1) }).strict();
const asked = { agent: z.string().min(1), conversation: z.string().min(1), place: z.string().min(1).max(500), asker };
/** A repeating schedule in a shared place, asked for there on the word of somebody who is not one of the agent's
 * owners: the card an owner answers (shared-household-proposals.ts, `placeSchedule`). It holds the trigger as it
 * would have been recorded, or the change to one that stands, and who asked. loom files it and nobody proposes it,
 * so the asker on it is loom's reading of the job's mail and never a caller's claim. */
export const placeScheduleAsk = z.discriminatedUnion('action', [
  z.object({ action: z.literal('set'), ...asked, trigger: triggerInput.extend({ id: z.string().min(1), sourceKind: z.literal('time'), targetKind: z.literal('inbox'), toKind: z.literal('agent'), file: z.null().optional() }).strict() }).strict(),
  // `standing`: the note, words and times as they stood when it was asked, for the card to show beside the change.
  z.object({ action: z.literal('edit'), ...asked, id: z.string().min(1), change: triggerEdit.extend({ file: z.null().optional() }).strict(),
    standing: z.object({ note: z.string(), instructions: z.string().nullable(), times: z.string().nullable(), days: z.string().nullable() }).strict().optional() }).strict(),
]);
export type PlaceScheduleAsk = z.infer<typeof placeScheduleAsk>;
/** The card's words, for everyone who may read it: who asked, where, the times, and the note and words in full. The
 * note and the words are a body's, written for somebody who is not an owner, and are quoted as such. */
/** A trigger's id as loom's own lines show it: quoted, and cut at a length, like any text a caller chose. An id is any
 * text (core/tempo/triggers.ts), so unquoted it could read as loom's words, or as somebody speaking. */
export const shownId = (id: string): string => JSON.stringify(id.length > 80 ? id.slice(0, 80) + '…' : id);
export function placeScheduleWords(ask: PlaceScheduleAsk): string {
  const quoted = (value: string | null | undefined) => value == null ? 'none' : JSON.stringify(value);
  const who = `asked for there by ${named(ask.asker)}, who is not one of ${ask.agent}'s owners`, where = `conversation ${ask.conversation} (${ask.place})`;
  if (ask.action === 'set') { const t = ask.trigger;
    return `Set a repeating schedule for ${ask.agent} in ${where}, ${who}. Times: ${t.times}${t.days ? `, on ${t.days}` : ', every day'}, ${t.lifespan === 'today' ? 'today only' : 'until it is stopped'}. `
      + `Its note, in the words of the body that asked and not loom's: ${quoted(t.note)}. What each firing tells the body, in the same body's words: ${quoted(t.instructions)}.${t.wantsModel ? ` Model wanted: ${quoted(t.wantsModel)}.` : ''}${t.needs ? ` Machine needs: ${JSON.stringify(t.needs)}.` : ''}${t.prefers ? ` Machine preferences: ${JSON.stringify(t.prefers)}.` : ''}`; }
  const c = ask.change, parts = [c.times !== undefined ? `times ${c.times}` : '', c.days !== undefined ? `days ${c.days ?? 'every day'}` : '', c.note !== undefined ? `its note ${quoted(c.note)}` : '',
    c.instructions !== undefined ? `what each firing tells the body ${quoted(c.instructions)}` : '', c.wantsModel !== undefined ? `model wanted ${quoted(c.wantsModel)}` : '',
    c.needs !== undefined ? `machine needs ${c.needs === null ? 'cleared' : JSON.stringify(c.needs)}` : '', c.prefers !== undefined ? `machine preferences ${c.prefers === null ? 'inherited from the agent' : JSON.stringify(c.prefers)}` : ''].filter(Boolean);
  // What stands is shown with what changes: an owner who allows a change of times allows the words that will then repeat.
  const s = ask.standing, stands = s ? ` As it stands: times ${s.times ?? 'none'}${s.days ? `, on ${s.days}` : ''}; its note ${quoted(s.note)}; what each firing tells the body ${quoted(s.instructions)}.` : '';
  return `Change schedule ${shownId(ask.id)} of ${ask.agent} in ${where}, ${who}. It repeats once changed. Changed, with the note and words in the words of the body that asked and not loom's: ${parts.join('; ')}.${stands}`;
}
/** What the owner is asked, and told the answer does. None of it is a body's words: the answer is mail to the agent
 * on the owner's word, and carries these lines. */
export function placeScheduleCard(ask: PlaceScheduleAsk): { ask: string; ifYes: string; ifNo: string } {
  const where = `conversation ${ask.conversation}`, who = named(ask.asker);
  return ask.action === 'set'
    ? { ask: `Set a repeating schedule for ${ask.agent} in ${where}, asked for by ${who}?`, ifYes: `The schedule is set as the card shows, on the word of ${who}: each firing starts a job in that conversation with loom's tools only.`, ifNo: 'Nothing is set.' }
    : { ask: `Change schedule ${shownId(ask.id)} in ${where} so that it repeats, asked for by ${who}?`, ifYes: `The schedule is changed as the card shows, and stays on the word of ${who}.`, ifNo: 'The schedule stays as it is.' };
}
/** When what a body asks needs an owner's answer first, the card to file: a job on anybody else's word sets no
 * repeating trigger and changes none that repeats once changed (the owner's ruling, 2026-11-18: a body coming back
 * to its own work may, any time; a schedule somebody who is not an owner wants set up is asked of an owner).
 * Asked after wordRefusal, so what reaches here names the job's own shared place, carries words and no file, fires
 * at listed times, and, for a change, is the same person's. Nothing for any other job, and for a one-time trigger. */
export function ownersFirst(db: DataDatabase, now: number, work: Work | undefined, ask: { action: 'set'; trigger: NewTrigger; asked: Asker | undefined } | { action: 'edit'; trigger: Trigger; change: TriggerEdit }): PlaceScheduleAsk | undefined {
  if (!work || jobWord(db, work.job).woke !== 'others') return undefined;
  const after = ask.action === 'set' ? ask.trigger : { lifespan: ask.trigger.lifespan, times: ask.change.times ?? ask.trigger.times, days: ask.change.days !== undefined ? ask.change.days : ask.trigger.days };
  if (!repeats(after)) return undefined;
  // Times that could never fire are the asker's to hear now, not an owner's to find on Allow.
  try { nextTime(after.times ?? '', after.days ?? null, now, householdTimezone(db)); } catch (error) { throw new OperationError('invalid', error instanceof Error ? error.message : 'Invalid times'); }
  const place = describePlace(db, work.cv);
  const who = ask.action === 'set' ? ask.asked : ask.trigger.askedByKind && ask.trigger.askedBy ? { kind: ask.trigger.askedByKind, id: ask.trigger.askedBy } : undefined;
  if (!who || who.kind === 'agent') throw new OperationError('denied', 'Nobody loom knows asked for this');
  const base = { agent: work.cv.agent, conversation: work.cv.id, place, asker: who as OnWord };
  // Only what was sent goes on the card: JSON drops what is not there.
  return placeScheduleAsk.parse(JSON.parse(JSON.stringify(ask.action === 'set' ? { action: 'set', ...base, trigger: ask.trigger } : { action: 'edit', ...base, id: ask.trigger.id, change: ask.change, standing: { note: ask.trigger.note, instructions: ask.trigger.instructions ?? null, times: ask.trigger.times ?? null, days: ask.trigger.days ?? null } })));
}
/** Why an allowed card can no longer be carried out, in words for the owner who allowed it, or nothing: asked on
 * what is there when they answer. The conversation is still a shared place of the agent that can be posted to,
 * the asker is still known to the agent, and a trigger to change still stands for that conversation and asker. */
export function placeScheduleRefusal(db: DataDatabase, ask: PlaceScheduleAsk): string | undefined {
  const cv = db.select().from(conversations).where(eq(conversations.id, ask.conversation)).get();
  if (!cv || cv.agent !== ask.agent || !isSharedPlace(cv)) return 'Its conversation is gone';
  const closed = placeClosed(db, cv); if (closed) return `Nothing can be posted there: ${closed}`;
  if (!stillKnown(db, ask.agent, ask.asker)) return `${named(ask.asker)}, who asked for it, is no longer known to ${ask.agent}`;
  if (ask.action === 'set') return ask.trigger.conversation === cv.id && ask.trigger.to === cv.agent ? undefined : 'A trigger names a Discord or Slack conversation of the agent it puts to work';
  const stored = db.select().from(triggers).where(eq(triggers.id, ask.id)).get();
  return stored && !stored.scheduleRemovedAt && stored.conversation === cv.id && stored.askedByKind === ask.asker.kind && stored.askedBy === ask.asker.id ? undefined : 'The schedule is gone, or somebody else has reworded it since';
}
/** Carry out an allowed card: the trigger is made with the person who asked as its asker, exactly as the door would
 * have made it, or the change is made as that person's body would have made it. */
export function applyPlaceSchedule(db: DataDatabase, engine: Pick<TriggerEngine, 'set' | 'edit'>, ask: PlaceScheduleAsk): Trigger {
  const refused = placeScheduleRefusal(db, ask); if (refused) throw new OperationError('invalid', refused);
  if (ask.action === 'set') return engine.set(ask.trigger, undefined, ask.asker);
  engine.edit(ask.id, ask.change, { kind: 'agent', id: ask.agent }, ask.asker);
  return db.select().from(triggers).where(eq(triggers.id, ask.id)).get()!;
}
/** Why this caller may not reword a trigger that names one member's private conversation: the words would
 * become the caller's and fire there on the caller's word. Asked of every caller, a person too. The firing
 * asks again (placeFiring); this is the early refusal. */
export function privateRewordRefusal(db: DataDatabase, viewer: Viewer, work: Work | undefined, trigger: TriggerAsked, change?: { instructions?: string | null; file?: string | null; note?: string }): string | undefined {
  if (!trigger.conversation || !change || !editsWords(change, trigger)) return undefined;
  const cv = db.select({ agent: conversations.agent, member: conversations.member }).from(conversations).where(eq(conversations.id, trigger.conversation)).get();
  return cv && cv.member !== null && privateRefusal(cv.member, asking(db, viewer, cv.agent, work)) ? PRIVATE_PLACE_REFUSAL : undefined;
}
/** Why this caller may not change only part of a trigger's words: a firing never carries one person's text
 * on another's word. Changed words re-stamp the asker to the editor (shared-tempo.ts, reasked), so an edit
 * that left the note or the instructions as the old asker wrote them would fire that text on the editor's
 * word. The rule bites only when the old asker's reach is lower than the editor's, said once here: the
 * asker changing their own trigger, and owners' reach changing what the agent or an owner asked for, are
 * free. Otherwise the edit replaces all of it (the note, and the instructions or a file) or is refused. Replaced
 * means different from what is stored: words sent back as they stand are the old asker's still, so an edit that
 * sends everything and changes one part is refused like one that sends one part, and one that changes nothing is
 * no reword at all. */
export function partRewordRefusal(db: DataDatabase, viewer: Viewer, work: Work | undefined, trigger: TriggerAsked, change?: { instructions?: string | null; file?: string | null; note?: string }): string | undefined {
  const changed = change && wordsChanged(change, trigger);
  if (!trigger.conversation || !trigger.askedByKind || !trigger.askedBy || !changed || !(changed.note || changed.said)) return undefined;
  const agent = db.select({ agent: conversations.agent }).from(conversations).where(eq(conversations.id, trigger.conversation)).get()?.agent;
  if (!agent) return undefined;
  const was = { kind: trigger.askedByKind, id: trigger.askedBy } as Asker, editor = asking(db, viewer, agent, work);
  if (editor.kind === was.kind && editor.id === was.id) return undefined;
  if (!(wordReach(db, agent, was) === 'others' && wordReach(db, agent, editor) !== 'others')) return undefined;
  return changed.note && changed.said ? undefined : WORD_PART_REFUSAL;
}
/** The notice a conversation raises when one more trigger has come to stand for it, by being set or turned back
 * on, and that makes PLACE_TRIGGERS_NOTICE_EVERY of them or a further multiple: whom to tell and in what words.
 * Loud, not a stop: no number is refused. One mark is told once a day, so stopping and starting one at the mark
 * tells nobody twice. */
export function placeCrowded(db: DataDatabase, conversation: string, now: string): { tell: string[]; key: string; words: string } | undefined {
  const count = db.select({ id: triggers.id }).from(triggers).where(and(eq(triggers.conversation, conversation), eq(triggers.enabled, true))).all().length;
  if (!count || count % PLACE_TRIGGERS_NOTICE_EVERY !== 0) return undefined;
  const agent = db.select({ agent: conversations.agent }).from(conversations).where(eq(conversations.id, conversation)).get()?.agent;
  return agent ? { tell: tellOwners(db, agent), key: `place-schedules:${JSON.stringify([conversation, count, now.slice(0, 10)])}`,
    words: `${count} schedules now stand for one conversation of ${agent} (${conversation}). Nothing was refused: stop any that should not stand.` } : undefined;
}
/** Who is asking, for a trigger that names this conversation, as it is set or its words, file or times are
 * changed. By a shared place's body, the person its job is working on the word of, or the
 * agent itself when the work is the agent's own; never somebody nobody can name. By a person, that
 * member; by the agent anywhere else, the member it works for or the agent. */
export function asking(db: DataDatabase, viewer: Viewer, agent: string, work: Work | undefined): Asker {
  if (work && isSharedPlace(work.cv)) {
    const word = jobWord(db, work.job);
    if (word.person) return word.person;
    if (word.woke === 'own') return { kind: 'agent', id: agent };
    throw new OperationError('denied', 'Nobody loom knows asked for this');
  }
  if (viewer.kind === 'member') return { kind: 'member', id: viewer.id };
  // The agent is the asker only when the work is its own: a body anywhere asks on the word it works on.
  if (viewer.kind === 'agent' && viewer.id === agent) {
    if (viewer.workingFor) return { kind: 'member', id: viewer.workingFor };
    const word = work ? jobWord(db, work.job) : { woke: 'own' as const, person: undefined };
    if (word.person) return word.person;
    if (word.woke === 'own') return { kind: 'agent', id: agent };
    throw new OperationError('denied', 'Nobody loom knows asked for this');
  }
  throw new OperationError('denied', 'Only a person or the agent itself asks for a schedule in a conversation');
}
/** Who asked, for a new trigger that names a conversation, after checking it may be set: the conversation is
 * a bridge conversation of the agent the trigger puts to work. */
export function placeTriggerAsker(db: DataDatabase, viewer: Viewer, trigger: NewTrigger, work: Work | undefined): Asker {
  const cv = db.select().from(conversations).where(eq(conversations.id, trigger.conversation!)).get();
  if (cv?.venue === 'loom') return loomWatchAsker(db, viewer, trigger, work, cv);
  if (!cv || !isBridgeVenue(cv.venue) || trigger.targetKind !== 'inbox' || trigger.toKind !== 'agent' || trigger.to !== cv.agent)
    throw new OperationError('invalid', 'A trigger names a Discord or Slack conversation of the agent it puts to work');
  const asker = asking(db, viewer, cv.agent, work);
  // One member's private conversation is named only on that member's word, or by the agent's own work.
  if (privateRefusal(cv.member, asker)) throw new OperationError('denied', PRIVATE_PLACE_REFUSAL);
  return asker;
}
/** Asked as such a trigger fires (core/tempo/tempo.ts): the one place every firing into a conversation
 * passes, whatever door set or changed the trigger. It is stopped, with a notice, when its conversation is
 * gone or closed, when its asker is no longer known, and when the conversation is one member's private one
 * and the asker is anybody else. No firing is put off or held back for how soon it follows another; a long chain of
 * come-backs is answered with `loud`, a notice for the agent's people. */
export function placeFiring(db: DataDatabase, trigger: Trigger, at = new Date().toISOString(), occurrence = ''): ReturnType<typeof loomFiring> | { stop: string; tell: string[] } | { told: string; onWord?: { kind: 'member' | 'outside'; id: string }; loud?: { tell: string[]; key: string; words: string } } {
  const agent = trigger.to!, asker = { kind: trigger.askedByKind!, id: trigger.askedBy! };
  const cv = db.select().from(conversations).where(eq(conversations.id, trigger.conversation!)).get();
  if (cv?.agent === agent && (cv.venue === 'loom' || cv.venue === 'handoff' && trigger.sourceKind === 'answer')) return loomFiring(db, trigger, cv, at, occurrence);
  const others = wordReach(db, agent, asker) === 'others';
  const why = !cv || cv.agent !== agent || !isBridgeVenue(cv.venue) ? 'its conversation is gone' : placeClosed(db, cv)?.replace(/^its/, "its conversation's")
    ?? (stillKnown(db, agent, asker) ? undefined : `${named(asker)}, who asked for it, is no longer known to ${agent}`)
    ?? privateRefusal(cv.member, asker)
    // The doors let nobody but owners set a trigger that watches an event; one that stands on another word is stopped here.
    ?? (others && trigger.sourceKind !== 'time' ? `it watches an event, and ${named(asker)}, who asked for it, is not one of ${agent}'s owners` : undefined);
  if (why) return { stop: why, tell: tellOwners(db, agent) };
  // Loud, not a stop: a chain of come-backs on anybody else's word, each set by the job the one before woke, is told
  // to the agent's people each time it has grown by COME_BACK_NOTICE_EVERY.
  const back = others ? comeBack(db, trigger.id) : undefined;
  const loud = back && back.count % COME_BACK_NOTICE_EVERY === 0 ? { tell: tellOwners(db, agent), key: `come-back-chain:${JSON.stringify([back.root, back.count])}`,
    words: `Bodies of ${agent} have come back to their work in conversation ${cv!.id} ${back.count} times in a row, each on a schedule set by the job the one before woke, on the word of ${named(asker)}. Nothing was stopped: say stop in that conversation if it should end.` } : undefined;
  return { ...(loud ? { loud } : {}), told: `[From the schedule, not from a person speaking now: ${JSON.stringify(trigger.note.replace(/[\[\]]/g, ''))}. ${asker.kind === 'agent' ? 'You set it yourself' : `Asked for by ${named(asker)}`} at ${trigger.askedAt}. What you answer is posted in this conversation as a new message.]`,
    ...(asker.kind === 'agent' ? {} : { onWord: { kind: asker.kind, id: asker.id } }) };
}

/** Why a watch may name this loom conversation, or a refusal: the body of a job in that very conversation, one member's
 * private one, waking it once when a pull request ends (core/conversations/wakes.ts) or when a job ends. Nothing else
 * names a loom conversation: not a schedule (a wake is mail an event causes), not another conversation's body, not a
 * person at the door. Set on the member's word and chain only, the same rule a Discord or Slack conversation's trigger
 * keeps (core/tempo/triggers.ts, set: a trigger that names a conversation records who asked, and is mail for its agent),
 * and it reaches no further than that member: what it watches is a record the member reads themself (t-2466). */
export const LOOM_WATCH_REFUSAL = 'A trigger names a loom conversation only to wake it once when a pull request or a job ends: set by the body working there, watching change-end:<pull request> or job:<job>, once.';
function loomWatchAsker(db: DataDatabase, viewer: Viewer, trigger: NewTrigger, work: Work | undefined, cv: typeof conversations.$inferSelect): Asker {
  const pull = trigger.sourceKind === 'pull-request' && !!trigger.watches?.startsWith('change-end:');
  const job = trigger.sourceKind === 'job' && !!trigger.watches?.startsWith('job:');
  if (!work || work.cv.id !== cv.id || !cv.member || !(pull || job) || trigger.lifespan !== 'once'
    || trigger.targetKind !== 'inbox' || trigger.toKind !== 'agent' || trigger.to !== cv.agent || trigger.file) throw new OperationError('invalid', LOOM_WATCH_REFUSAL);
  const asker = asking(db, viewer, cv.agent, work);
  // On the member's word only: the conversation is theirs.
  if (asker.kind !== 'member' || asker.id !== cv.member) throw new OperationError('denied', PRIVATE_PLACE_REFUSAL);
  // And on their chain, as a role handoff or a review is: a turn on no chain (a wake past the hourly cap, a schedule
  // nobody in a chain asked for) sets no watch, so nothing it does wakes the conversation again (wakes.ts, WAKES_PER_HOUR).
  if (!jobMemberChain(db, work)) throw new OperationError('denied', LOOM_WATCH_CHAIN_REFUSAL);
  // No more than the member could: the body may read more than they do (an owner's chain runs with the agent's reach),
  // and a wake tells of the end of what it watches, so it watches only a record the member reads.
  if (!watchReadable(db, addressee(cv.member), trigger.sourceKind, trigger.watches)) throw new OperationError('denied', LOOM_WATCH_MEMBER_REFUSAL);
  if (job) {
    const row = db.select({ conversation: jobs.conversation, state: jobs.state, endedAt: jobs.endedAt }).from(jobs).where(eq(jobs.id, trigger.watches!.slice('job:'.length))).get();
    // A job of another conversation only: this conversation's own jobs end into it already (a watch on one would wake it
    // on its own turn's end, a loop nobody is in), and a job of no conversation is none the member's thread asked for.
    if (!row || !row.conversation || row.conversation === cv.id) throw new OperationError('invalid', LOOM_WATCH_OWN_JOB_REFUSAL);
    // Nor a session this conversation handed off, of any kind: a role session's end is delivered here already (wakes.ts,
    // setHandoffWatch), and a peer agent's session is this conversation's own work handed on. Told by the child's place,
    // which names the job that sent it (handoff.ts: a peer brief's place is that job, a role's is its review place),
    // and by the watch a role handoff records, so neither path is missed.
    if (handedOffBy(db, row.conversation, cv.id) || db.select({ id: triggers.id }).from(triggers).where(and(eq(triggers.id, handoffWatchId(row.conversation)), eq(triggers.conversation, cv.id))).get())
      throw new OperationError('invalid', LOOM_WATCH_HANDED_OFF_REFUSAL);
    if (row.endedAt || !jobUnended(row.state)) throw new OperationError('invalid', LOOM_WATCH_JOB_ENDED_REFUSAL);
    return asker;
  }
  // A pull request that has merged or closed already has no end left to wait for.
  const state = db.select({ state: changes.state }).from(changes).where(eq(changes.id, trigger.watches!.slice('change-end:'.length))).get()?.state;
  if (state === 'merged' || state === 'closed') throw new OperationError('invalid', LOOM_WATCH_ENDED_REFUSAL);
  return asker;
}
/** Whether this conversation handed off that one: a handoff child whose place names a job of this conversation (handoff.ts). */
function handedOffBy(db: DataDatabase, child: string, parent: string): boolean {
  const cv = db.select({ venue: conversations.venue, place: conversations.place }).from(conversations).where(eq(conversations.id, child)).get();
  if (cv?.venue !== 'handoff') return false;
  const sender = reviewParent(cv) ?? cv.place;
  return db.select({ conversation: jobs.conversation }).from(jobs).where(eq(jobs.id, sender)).get()?.conversation === parent;
}
export const LOOM_WATCH_ENDED_REFUSAL = 'That pull request has merged or closed already: there is no end left to wake on.';
export const LOOM_WATCH_JOB_ENDED_REFUSAL = 'That job has ended already: there is no end left to wake on.';
export const LOOM_WATCH_OWN_JOB_REFUSAL = 'A job watch names a job of another conversation: a job of this one ends into it already, and a job of no conversation is not one to wait on here. Watch a job of another conversation, or a pull request.';
export const LOOM_WATCH_HANDED_OFF_REFUSAL = 'This conversation handed off that session: its end wakes the conversation already.';
export const LOOM_WATCH_MEMBER_REFUSAL = 'A watch that wakes a loom conversation watches only what its member may read themself.';
export const LOOM_WATCH_CHAIN_REFUSAL = 'A watch that wakes a loom conversation is set only on its member\'s chain: by a turn their own message started, or one that chain woke. Ask the member to write here first.';
/** Why a watch into a loom conversation may not be run now or started again: it fires only on the end it waits for, once.
 * Run by hand it would be consumed with no end to tell (a pull request's checks still running), and a handoff's watch is
 * fired by its session's delivery alone. Set a new one instead. */
export const LOOM_WATCH_RUN_REFUSAL = 'A watch that wakes a loom conversation fires only on the end it waits for, once: it cannot be run now or started again. Set a new watch instead.';
export function loomWatchRefusal(db: DataDatabase, action: 'set' | 'edit' | 'stop' | 'start' | 'runNow', trigger: { conversation?: string | null; sourceKind?: string; watches?: string | null }): string | undefined {
  if ((action !== 'runNow' && action !== 'start') || !trigger.conversation) return undefined;
  const venue = db.select({ venue: conversations.venue }).from(conversations).where(eq(conversations.id, trigger.conversation)).get()?.venue;
  return venue === 'loom' || venue === 'handoff' && trigger.sourceKind === 'answer' ? LOOM_WATCH_RUN_REFUSAL : undefined;
}
/** The chain a watch set by this body is set inside, kept in its log so its firing carries it (wakes.ts): asked as the
 * trigger is recorded. Nothing for a body on no member's chain. */
export function recordWatchChain(db: DataDatabase, now: string, work: Work | undefined, trigger: { id: string; conversation?: string | null; watches?: string | null }): void {
  if (!work || work.cv.venue !== 'loom' || trigger.conversation !== work.cv.id) return;
  const chain = jobMemberChain(db, work);
  if (chain) recordTriggerChain(db, now, trigger.id, onward(chain, work.cv.id));
  // The end the pull request already has is no wake: only an end after this write is (wakes.ts, recordChangeBaseline).
  if (trigger.watches?.startsWith('change-end:')) recordChangeBaseline(db, now, trigger.id, trigger.watches.slice('change-end:'.length));
}
/** Whether a watch into a member's private loom conversation has lost what it watches: the member no longer reads it.
 * Tempo then drops its events unlogged (a job's end time and state, a pull request's outcome never reach the trigger's
 * log, which the member reads with the trigger), and stops it and tells the member only after a committed write, apart
 * from those events (triggers.ts, stopUnseen; t-2466). The firing checks again (loomFiring). */
export function placeObserves(db: DataDatabase, trigger: Trigger): { stop: string; tell: string[] } | undefined {
  if (!trigger.conversation || (trigger.sourceKind !== 'job' && trigger.sourceKind !== 'pull-request')) return undefined;
  const cv = db.select({ venue: conversations.venue, member: conversations.member, agent: conversations.agent }).from(conversations).where(eq(conversations.id, trigger.conversation)).get();
  if (cv?.venue !== 'loom' || !cv.member) return undefined;
  // Only a record the member can lose: a job or a pull request loom holds now. A watch of another form (a handoff's,
  // which loom fires itself) or of a record not yet written (a session's job before it is queued) is no lost access, and
  // asked after every write (stopUnseen) it must not be stopped for one (t-2466).
  const watches = trigger.watches ?? '', id = watches.slice(watches.indexOf(':') + 1);
  const held = trigger.sourceKind === 'job' ? watches.startsWith('job:') && !!db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, id)).get()
    : (watches.startsWith('change:') || watches.startsWith('change-end:')) && !!db.select({ id: changes.id }).from(changes).where(eq(changes.id, id)).get();
  if (!held) return undefined;
  return watchReadable(db, addressee(cv.member), trigger.sourceKind, trigger.watches) ? undefined : { stop: 'its member no longer reads what it watches', tell: [cv.member] };
}
/** The end of a watched job, read from the firing's own event id (core/tempo/sources.ts, job: `["job", id, endedAt, state]`)
 * and held to the record: the job it names, ended then and in that state. Nothing for an event loom did not write. */
function jobEndOf(db: DataDatabase, trigger: Trigger, occurrence: string) {
  const id = trigger.watches!.slice('job:'.length);
  if (!occurrence.startsWith(trigger.id + ':')) return undefined;
  let event: unknown; try { event = JSON.parse(occurrence.slice(trigger.id.length + 1)); } catch { return undefined; }
  if (!Array.isArray(event) || event.length !== 4 || event[0] !== 'job' || event[1] !== id) return undefined;
  const row = db.select({ id: jobs.id, title: jobs.title, state: jobs.state, endedAt: jobs.endedAt, conversation: jobs.conversation }).from(jobs).where(eq(jobs.id, id)).get();
  if (!row?.endedAt || jobUnended(row.state) || row.endedAt !== event[2] || row.state !== event[3]) return undefined;
  return { told: `[From loom, not a person speaking: the job ${row.id} you watch (${JSON.stringify(row.title)}) ended: ${row.state}.]`,
    what: `a watched job (${row.id})`, facts: { event: 'ended' as const, outcome: row.state, trigger: trigger.id, ...(row.conversation ? { session: row.conversation } : {}) } };
}
/** A watch firing into a member's private loom conversation: a wake, with loom's words for the end Tempo observed (read
 * from the firing's own event id, never from the record as it is by now: a newer head may be running), and its marker.
 * Sent on the member's word and the chain it was set inside; held, with no mail, when it was set on no chain or the
 * conversation has had its hourly cap of wakes (wakes.ts, wakeHeld), the member told of the cap. Stopped when the
 * conversation is archived or gone, or the watch is not the one shape a loom conversation takes. */
function loomFiring(db: DataDatabase, trigger: Trigger, cv: typeof conversations.$inferSelect, at: string, occurrence: string) {
  const member = cv.member;
  const stop = (reason: string) => ({ stop: reason, tell: member ? [member] : tellOwners(db, cv.agent) });
  if (!member || trigger.askedByKind !== 'member' || trigger.askedBy !== member)
    return stop(privateRefusal(member, { kind: trigger.askedByKind!, id: trigger.askedBy! } as Asker) ?? "it was not asked for by the conversation's member");
  const chain = triggerChain(db, trigger.id);
  const thread = cv.venue === 'handoff' ? approvalHandoffThread(db, cv, chain)
    : db.select({ conversation: threads.conversation, archivedAt: threads.archivedAt }).from(threads).where(eq(threads.conversation, cv.id)).get();
  if (!thread || thread.archivedAt) return stop('its conversation is archived or gone');

  let observed = approvalWake(db, trigger, occurrence);
  if (!observed) {
    if (trigger.sourceKind === 'answer') return stop('it fired on no answer to its approval loom can tell');
    if (trigger.sourceKind === 'job' && trigger.watches?.startsWith('job:')) {
      const ended = jobEndOf(db, trigger, occurrence);
      if (!ended) return stop('it fired on no end of its job loom can tell');
      observed = ended;
    } else {
      if (trigger.sourceKind !== 'pull-request' || !trigger.watches?.startsWith('change-end:')) return stop('it watches no pull request, job or approval');
      const change = trigger.watches.slice('change-end:'.length);
      const end = occurrence.startsWith(trigger.id + ':') ? changeEndOf(change, occurrence.slice(trigger.id.length + 1)) : undefined;
      const row = db.select({ repository: changes.repository, number: changes.number }).from(changes).where(eq(changes.id, change)).get();
      if (!end || !row) return stop('it fired on no end of its pull request loom can tell');
      observed = { told: changeEndWords(`${row.repository.replace(/^github:/, '')}#${row.number}`, end),
        what: `a watched pull request (#${row.number})`, facts: { event: end.event, outcome: end.outcome, number: row.number, change, trigger: trigger.id } };
    }
    // Read again at the end, not only when set: a member who has lost the record since is told nothing of it.
    if (!watchReadable(db, addressee(member), trigger.sourceKind, trigger.watches)) return stop('its member no longer reads what it watches');
  }
  const held = wakeHeld(db, cv.id, at, chain);
  const loud = held === 'capped' ? { tell: [member!], key: cappedNoticeKey(trigger.id, occurrence), words: cappedWords(cv.id, observed.what) } : undefined;
  const facts = observed.facts;
  const drew = (item: string | null, when: string) => {
    if (item) logWoke(db, when, trigger.id, item);
    else if (held === 'capped') logCapped(db, when, trigger.id);
    drawWake(db, when, thread.conversation, { ...facts, ...(cv.venue === 'handoff' ? { session: cv.id } : {}), ...(item ? { word: member!, chainAt: chain!.startedAt, links: chain!.chain.length } : { held }) }, item, false);
  };
  return { told: observed.told, onWord: { kind: 'member' as const, id: member! },
    ...(held ? { held: true as const } : { chain: chain! }), ...(loud ? { loud } : {}), drew };
}
