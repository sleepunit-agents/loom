import { wordsKept } from './retention.js';
import {handoffEnvelope,handoffDeadline} from './handoff-words.js';
import {privateInboxEnvelope,privateInboxDeadline,hasPrivateInboxPayload,hasPrivateInboxWords} from './private-inbox-words.js';
/** Trusted in-process body delivery. Decrypted words are ephemeral output:
 * never save them in jobs.brief, generic operation receipts or Inbox columns.
 * External runner doors must recheck their current authentication after await
 * and before committing. This service does not authenticate a machine. */
import {prepareHistoryContext,type HistoryLine} from './history-context.js';
import {prepareBridgeHistory} from './bridge-history.js';
import {prepareAnswerContext,type AnswerContext} from './answer-context.js';
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { changes, conversations as conversationRows, inbox, inboxRefs, messages, threads, triggerAcceptances } from '../data/schema.js';
import { frozenReview, reviewRequest } from './review-place.js';
import { mailWords } from './volume.js';
import { CommsMessages } from './messages.js';
import { commsKeepDays } from '../data/comms-days.js';
import { refereeParts } from './review-brief.js';

type Item = typeof inbox.$inferSelect;
/** loom's note on a private item whose message is not where the item says it is: no body can ever be handed it. */
export const MAIL_UNREADABLE = 'Loom could not find the message this mail carries, so it was set aside; the rest of the conversation\'s mail went on.';
/** loom's note on an item whose words, or the question it answers, loom could not read with the household key it has
 * shown to be the right one (ConversationMail.keyOpensStored). */
export const MAIL_WORDS_UNREADABLE = 'Loom could not read the words this mail carries, so it was set aside; the rest of the conversation\'s mail went on.';
export type Delivery = { item: Item; words: string | null; answerContext?:AnswerContext; history?:HistoryLine[] };
// Taking a prepared batch changes only its lease bookkeeping. Changes to any
// content, reference, recipient or label require a fresh preparation.
const content = (item: Item) => JSON.stringify({ ...item, state: null, job: null, takenAt: null, firstAcceptedAt: null, takenVolume:null, changedAt: null });

export class ConversationMail {
  constructor(readonly comms: CommsMessages) {}

  /** The message each private item carries: the one at the item's own place in its thread. Other lines may name the
   * same item (a wake's marker does: wakes.ts, drawWake), and are not what it carries. */
  private privateMessages(items: Item[]): Map<string, { message: typeof messages.$inferSelect; conversation: string }> {
    const ids = items.filter(item => item.thread !== null).map(item => item.id);
    if (!ids.length) return new Map();
    const rows = this.comms.db.select({ message: messages, conversation: threads.conversation }).from(messages)
      .innerJoin(threads, eq(threads.id, messages.thread))
      .innerJoin(inbox, and(eq(inbox.id, messages.inboxItem), eq(inbox.thread, messages.thread), eq(inbox.messageSeq, messages.seq)))
      .where(inArray(messages.inboxItem, ids)).all();
    return new Map(rows.map(row => [row.message.inboxItem!, row]));
  }

  /** Whether the household key opens words loom stored for this conversation before: a few of its newest sealed lines,
   * thread messages and private or handed-off mail, none of the items in question. Sealing and opening a fresh value would
   * pass with any working key, even one the stored mail was never sealed with. */
  private async keyOpensStored(conversation: string, exclude: ReadonlySet<string>): Promise<boolean> {
    const { db, key } = this.comms, sealed: Buffer[] = [];
    for (const row of db.select({ words: messages.words, item: messages.inboxItem }).from(messages).innerJoin(threads, eq(threads.id, messages.thread))
      .where(and(eq(threads.conversation, conversation), isNotNull(messages.words))).orderBy(desc(messages.seq)).limit(10).all())
      if (!row.item || !exclude.has(row.item)) sealed.push(Buffer.from(row.words!));
    for (const row of db.select().from(inbox).where(eq(inbox.conversation, conversation)).orderBy(desc(inbox.seq)).limit(20).all()) {
      if (exclude.has(row.id) || row.thread) continue;
      try { const envelope = hasPrivateInboxWords(row.words) ? privateInboxEnvelope(row.words) : row.source === 'handoff' ? handoffEnvelope(row.words) : undefined; if (envelope) sealed.push(Buffer.from(envelope.cipher, 'base64')); } catch { /* not sealed words */ }
    }
    for (const blob of sealed.slice(0, 5)) { try { await key.open(blob); return true; } catch { /* the next */ } }
    return false;
  }

  /** Why a body is not handed this item, in loom's own words, or nothing. A frozen review's verdict for a pull request
   * that has since merged asks nothing of anybody: it is settled with this note rather than handed over. */
  private lateVerdict(item: Item): string | undefined {
    if (item.source !== 'handoff' || !item.sourceId?.startsWith('review:')) return undefined;
    const { db } = this.comms;
    const child = db.select({ venue: conversationRows.venue, place: conversationRows.place }).from(conversationRows)
      .where(eq(conversationRows.id, item.sourceId.slice('review:'.length).split(':')[0])).get();
    const target = child && frozenReview(child);
    if (!target?.change) return undefined;
    const pull = db.select({ state: changes.state, repository: changes.repository, number: changes.number }).from(changes).where(eq(changes.id, target.change)).get();
    if (pull?.state !== 'merged') return undefined;
    return `The review of ${pull.repository.replace(/^github:/, '')}#${pull.number} at ${target.head.slice(0, 12)} arrived after it merged; nothing to act on.`;
  }

  /** Preparation has no durable effects. The returned commit is synchronous
   * and can join the caller's transaction after its current auth check. Mail
   * arriving later is left waiting for the next preparation. */
  async prepareTake(conversation: string, job: string, limit = 50, historyKeys = false): Promise<() => Delivery[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid mail batch size');
    const { db, key, now, threads: { conversations } } = this.comms;
    if (db.$client.inTransaction) throw new Error('Prepare mail outside a transaction');
    const keepDays = () => commsKeepDays(db);
    const retained = (message: typeof messages.$inferSelect) => {
      const days = keepDays();
      return !!message.words && wordsKept(message, days, now());
    };
    const items = conversations.pending(conversation, job).slice(0,limit), privateRows = this.privateMessages(items);
    const refs = () => items.length ? db.select().from(inboxRefs).where(inArray(inboxRefs.item, items.map(item => item.id)))
      .orderBy(asc(inboxRefs.item), asc(inboxRefs.ref)).all() : [];
    const beforeRefs = refs();
    const prepared = new Map<string, string | null>();
    // Mail no body can be handed, with loom's note on why: it is settled with the note, in the take's own write, and
    // the rest of the conversation's mail goes on without it. One item must never stop every turn that follows (t-2473).
    const aside = new Map<string, string>();
    // A referee's body is given its brief alone: its findings are a file of its copy (review-brief.ts, refereeHandoff).
    const referee = reviewRequest(conversations.conversation(conversation))?.loop?.kind === 'referee';
    // Words loom could not open, or a question it could not read for an answer: the item's own fault only when the household
    // key is shown to be the one loom's mail was sealed with (keyOpensStored). Until then nothing is set aside for it, and
    // the take fails as before, to be tried again: a wrong or replaced key never closes good mail.
    const unopened: { item: Item; error: unknown }[] = [];
    let opened = false;
    const open = async (blob: Buffer) => { const words = await key.open(blob); opened = true; return words; };
    const contexts=new Map<string,()=>AnswerContext|null>();
    for (const item of items) {
      const late = this.lateVerdict(item);
      if (late) { aside.set(item.id, late); continue; }
      let envelope: { cipher: string } | undefined;
      try { envelope = !item.thread && hasPrivateInboxPayload(db, item) ? privateInboxEnvelope(item.words) : !item.thread && item.source === 'handoff' ? handoffEnvelope(item.words) : undefined; }
      // An envelope that does not parse never will: the item alone is at fault, whatever the key.
      catch { aside.set(item.id, MAIL_WORDS_UNREADABLE); continue; }
      try {
        if (!item.thread) {
          if(hasPrivateInboxPayload(db,item))prepared.set(item.id,privateInboxDeadline(item,keepDays())>Date.parse(now())?await open(Buffer.from(envelope!.cipher,'base64')):null);
          else if(envelope){
            const words=handoffDeadline(item,keepDays())>Date.parse(now())?await open(Buffer.from(envelope.cipher,'base64')):null;
            prepared.set(item.id,words!==null&&referee?refereeParts(words)?.brief??words:words);
          } else prepared.set(item.id,item.source==='handoff'?null:item.words);
        } else {
          const row = privateRows.get(item.id);
          // A private item whose message is not where it says can never be read: it is set aside, not retried forever.
          if (!row || row.conversation !== conversation || row.message.thread !== item.thread || row.message.seq !== item.messageSeq) { aside.set(item.id, MAIL_UNREADABLE); continue; }
          prepared.set(item.id, retained(row.message) && row.message.words ? await open(row.message.words) : null);
        }
        if(item.volume==='full'&&prepared.get(item.id)!==null)contexts.set(item.id,await prepareAnswerContext(this.comms,item));
      } catch (error) { prepared.delete(item.id); unopened.push({ item, error }); }
    }
    if (unopened.length) {
      if (!opened && !await this.keyOpensStored(conversation, new Set(unopened.map(({ item }) => item.id)))) throw unopened[0].error;
      for (const { item } of unopened) aside.set(item.id, MAIL_WORDS_UNREADABLE);
    }
    const usable = items.filter(item => !aside.has(item.id));
    const ordinary=(item:Item,words:string|null|undefined)=>(item.source==='thread'||item.source==='handoff')&&!!item.thread&&item.volume==='full'&&words!==null&&words!==undefined;
    const cutoff=Math.min(Number.MAX_SAFE_INTEGER,...usable.filter(item=>item.thread&&item.messageSeq!==null).map(item=>item.messageSeq!));
    const history=usable.some(item=>ordinary(item,prepared.get(item.id)))?await prepareHistoryContext(this.comms,conversation,cutoff,historyKeys):()=>[];
    // A bridge conversation has no thread; what was said earlier in it is its own kept words (bridge-history.ts).
    // A firing or a note in a bridge's conversation starts a job there like any message, and that body is told what was said there too.
    const venue=conversations.conversation(conversation).venue,inBridge=venue==='discord'||venue==='slack';
    const bridged=(item:Item,words:string|null|undefined)=>(item.source==='discord'||item.source==='slack'||inBridge&&(item.source==='trigger'||item.source==='handoff'))&&!item.thread&&item.volume==='full'&&words!==null&&words!==undefined;
    const earlier=usable.some(item=>bridged(item,prepared.get(item.id)))?prepareBridgeHistory(db,now,conversation,historyKeys):()=>[];
    return () => db.transaction(() => {
      if (JSON.stringify(refs()) !== JSON.stringify(beforeRefs)) throw new Error('Mail references changed; prepare again');
      const current = new Map(conversations.pending(conversation, job).map(item => [item.id, item]));
      const currentRows = this.privateMessages(items);
      const words = new Map(prepared);
      for (const item of items) {
        const live = current.get(item.id);
        if (!live || content(live) !== content(item)) throw new Error('Mail changed; prepare again');
        if (aside.has(item.id)) continue;
        // A pull request can merge while the words were being opened: its verdict is settled now, not handed over.
        const late = this.lateVerdict(live);
        if (late) { aside.set(item.id, late); continue; }
        if (!item.thread) {if(item.source==='handoff'&&handoffDeadline(live,keepDays())<=Date.parse(now())||hasPrivateInboxPayload(db,item)&&privateInboxDeadline(live,keepDays())<=Date.parse(now()))words.set(item.id,null);continue;}
        const before = privateRows.get(item.id)!, after = currentRows.get(item.id);
        if (!after || after.conversation !== conversation || after.message.thread !== item.thread || after.message.seq !== item.messageSeq) throw new Error('Private mail reference differs');
        // Retention is checked at release, even if ciphertext was swept during
        // decryption. Expired mail keeps its metadata with unavailable words.
        if (!retained(after.message)) words.set(item.id, null);
        else if (!before.message.words || !after.message.words || !Buffer.from(after.message.words).equals(before.message.words)
          || JSON.stringify({ ...after.message, words: null }) !== JSON.stringify({ ...before.message, words: null }))
          throw new Error('Private message changed; prepare again');
      }
      const answerContexts=new Map(usable.map(item=>[item.id,contexts.get(item.id)?.()]));
      const dialogue=history(),said=earlier();
      for (const [id, note] of aside) conversations.setAside(id, job, note);
      const taken=conversations.take(conversation, job, usable.filter(item => !aside.has(item.id)).map(item => item.id));
      if(taken.length)db.update(messages).set({delivery:'sending'}).where(and(eq(messages.kind,'message'),inArray(messages.inboxItem,taken.map(item=>item.id)))).run();
      let historyAttached=false;
      return taken.map(item => {const visible=mailWords(item.volume,words.get(item.id)??null),answerContext=visible!==null?answerContexts.get(item.id):null,includeHistory=!historyAttached&&ordinary(item,visible)&&dialogue.length>0,includeSaid=!historyAttached&&!includeHistory&&bridged(item,visible)&&said.length>0;if(includeHistory||includeSaid)historyAttached=true;return {item,words:visible,...(answerContext?{answerContext}:{}),...(includeHistory?{history:dialogue}:includeSaid?{history:said}:{})};});
    });
  }

  /** The checks every report about one taken item shares: it is this conversation's agent mail, and a private
   * item still points at the message it carried. Whether this job holds it is the caller's next check. */
  private held(conversation: string, job: string, itemId: string): Item {
    const { threads: { conversations } } = this.comms;
    conversations.pending(conversation, job); // also validates done-item retries
    const item = conversations.item(itemId), cv = conversations.conversation(conversation);
    if (item.conversation !== conversation || item.toKind !== 'agent' || item.to !== cv.agent) throw new Error('Mail differs from conversation');
    if(item.thread){const message=this.privateMessages([item]).get(item.id);if(!message||message.conversation!==conversation||message.message.thread!==item.thread||message.message.seq!==item.messageSeq)throw new Error('Private mail reference differs');}
    return item;
  }
  private delivered(item: Item): void {
    if (item.thread && item.messageSeq !== null) this.comms.db.update(messages).set({ delivery: 'delivered' })
      .where(and(eq(messages.thread, item.thread), eq(messages.seq, item.messageSeq), eq(messages.inboxItem, item.id), eq(messages.kind, 'message'))).run();
  }

  /** The body has the mail: its sender sees it delivered. Call only after the body accepts the mail, never
   * on enqueue or take. This settles nothing. Mail is settled by its answer (settle, confirm), so a body
   * that dies before answering leaves it to the job's next attempt, where it shows as held again. So an
   * agent can be handed the same mail twice, and is never left with mail nobody answered
   * (docs/accepted-tradeoffs.md, "Mail is delivered at least once"). */
  accept(conversation: string, job: string, itemId: string): Item {
    return this.comms.db.transaction(() => {
      const item = this.held(conversation, job, itemId);
      if (item.job !== job || !['taken', 'done'].includes(item.state)) throw new Error('Item is not held by this job');
      this.delivered(item);
      if (item.source === 'trigger' && item.fromKind === 'schedule') {
        this.comms.db.insert(triggerAcceptances).values({item: item.id, job})
          .onConflictDoUpdate({target: triggerAcceptances.item, set: {job}}).run();
      }
      if (item.firstAcceptedAt !== null) return item;
      return this.comms.db.update(inbox).set({firstAcceptedAt:this.comms.now()})
        .where(eq(inbox.id,item.id)).returning().get()!;
    });
  }

  /** The mail is dealt with: done, and never handed to another body. A body calls this once the answer to
   * the mail is recorded, or for mail that needs none. */
  confirm(conversation: string, job: string, itemId: string): Item {
    const { db, threads: { conversations } } = this.comms;
    return db.transaction(() => {
      const item = this.held(conversation, job, itemId);
      const result = conversations.confirm(itemId, job);
      this.delivered(item);
      return result;
    });
  }

  /** A recorded reply is the answer to everything this job took before it. Settling that mail in the reply's
   * own write means a body that dies before its own confirmation cannot have it answered a second time.
   * Mail still waiting (it arrived while the body worked) is not touched. Returns the items settled. */
  settle(conversation: string, job: string): string[] {
    const { db } = this.comms;
    return db.transaction(() => db.select({ id: inbox.id }).from(inbox)
      .where(and(eq(inbox.conversation, conversation), eq(inbox.job, job), eq(inbox.state, 'taken'))).all()
      .map(({ id }) => this.confirm(conversation, job, id).id));
  }
}
