/** Tempo authority at the outside door. Services themselves remain trusted.
 * Every decision here is a rule from policy.ts, read for one trigger, recipient or record. */
import {conversationQuestionPolicy} from './shared-conversation-questions.js';
import { parkedSource, parkedDestination } from './core/tempo/parked.js';
import { eq } from 'drizzle-orm';
import { addressee, holds, inHousehold, maySetTrigger, mayStartTrigger, rules, tableRules, triggerAsSet, triggerWorksFor, type Viewer } from './policy.js';
import { sharedSharing } from './shared-sharing.js';
import type { DataDatabase } from './core/data/database.js';
import { triggers, approvals, changes, conversations, inbox, jobs, secretRequests } from './core/data/schema.js';
import type { TempoAccess } from './core/tempo/operations.js';
import type { NewTrigger } from './core/tempo/triggers.js';

/** Whether `viewer` reads the record a trigger watches. What is watched must be a record the caller reads. Nobody is
 * let past that: a household owner reads every change, approval card and secret request by those records' own rules,
 * and does not read a job of another member's private thread, so cannot watch one to learn when it ends. A watch that
 * names no record is refused the same way as one the caller may not read: the two are told apart by nothing. */
/** The conversation a rule reads a record with (`seenWith('conversations', …)`): the jobs rule, and a trigger that names
 * a member's private loom conversation (policy.ts, `trigger`). */
const conversationOf = (db: DataDatabase) => (_table: string, id: string) => db.select().from(conversations).where(eq(conversations.id, id)).get();
export function watchReadable(db: DataDatabase, viewer: Viewer, kind: string, watch: string | null | undefined): boolean {
  if (kind === 'time') return true;
  if (!watch) return false;
  const sharing = sharedSharing(db);
  const colon = watch.indexOf(':'), prefix = watch.slice(0, colon), id = watch.slice(colon + 1);
  if (kind === 'answer' && prefix === 'question') {
    const row = db.select().from(inbox).where(eq(inbox.id, id)).get();
    return !!row && holds(rules.recipient, viewer, { toKind: row.toKind, to: row.to }, sharing) && conversationQuestionPolicy(db).sourceAllowsItem(viewer, id);
  }
  const row = kind === 'pull-request' && (prefix === 'change' || prefix === 'change-end') ? db.select().from(changes).where(eq(changes.id, id)).get()
    : kind === 'job' && prefix === 'job' ? db.select().from(jobs).where(eq(jobs.id, id)).get()
    : kind === 'answer' && prefix === 'approval' ? db.select().from(approvals).where(eq(approvals.id, id)).get()
    : kind === 'answer' && prefix === 'secret-request' ? db.select().from(secretRequests).where(eq(secretRequests.id, id)).get() : undefined;
  // A job is read by the rule of its conversation; the others by the labels they carry.
  if (!row) return false;
  if (kind === 'job') return holds(tableRules.jobs, viewer, row, sharing, conversationOf(db));
  return holds(rules.labelled, viewer, { member: 'member' in row ? row.member : null, project: 'project' in row ? row.project : null, agent: row.agent }, sharing);
}

/** `chatMember` is the door's proof that the caller is the current body of a member's chat, and names that
 * member. Only the volume command uses it: a body sets its member's volume on that member's word. */
/** `loomBody` is the door's proof of the member's loom conversation the caller is the body of, and whether its turn is on
 * that member's chain (shared-tempo.ts): the only conversation whose member's reach a watch is judged by. */
export function tempoCommandAllowed(db: DataDatabase, viewer: Viewer, access: TempoAccess, chatMember?: (viewer: Viewer) => string | undefined, loomBody?: () => { conversation: string; chained: boolean } | undefined): boolean {
  const sharing = sharedSharing(db);
  if (!inHousehold(viewer, sharing)) return false;
  const recipient = (kind: 'person' | 'agent', id: string) => holds(rules.recipient, viewer, { toKind: kind, to: id }, sharing);
  // Directing an agent takes the agent on the member's own list, or being that agent. The owner role alone
  // does not: a full owner has every agent on their list.
  const directs = (id: string) => recipient('agent', id);
  const visibleItem = (id:string, who: Viewer = viewer) => conversationQuestionPolicy(db).sourceAllowsItem(who,id);
  const sourceAllowed = (kind: string, watch: string | null | undefined) => watchReadable(db, viewer, kind, watch);
  switch (access.action) {
    case 'volume': {
      // In the caller's own right: they may address the recipient, and the item is one they read.
      if (holds(rules.addressesRecipient, viewer, access.item, sharing) && visibleItem(access.item.id)) return true;
      // On its member's word: the volume rule says when. The member is the one on the body's credential,
      // the door must hold proof of that member's current chat, and the item must be one that member reads.
      const member = viewer.kind === 'agent' ? viewer.workingFor : undefined;
      return member !== undefined && chatMember?.(viewer) === member && holds(rules.inboxVolume, viewer, access.item, sharing)
        && visibleItem(access.item.id, addressee(member));
    }
    case 'pause': case 'resume': return directs(access.agent);
    // Setting, rewording and starting are policy.ts's ("Scheduled work"). Stopping is the read rule: whoever sees a trigger may stop it.
    // Every one of them first reads the stored trigger, by the rule its list is read by (a member's private loom
    // conversation's included): one the caller does not see is refused as a missing id is, so neither tells them apart.
    case 'edit': case 'stop': case 'start': case 'runNow': {
      const stored = db.select().from(triggers).where(eq(triggers.id, access.trigger.id)).get();
      if (!stored || !holds(rules.trigger, viewer, stored, sharing, conversationOf(db))) return false;
      return access.action === 'edit' ? maySetTrigger(viewer, access.trigger, sharing) : access.action === 'stop' || mayStartTrigger(viewer, stored, sharing);
    }
    // Judged as it will be recorded: see recordedTrigger.
    case 'set': {
      const t = triggerAsSet(viewer, access.trigger, sharing);
      const park = parkedSource(t);
      if (park) return t.sourceKind === 'answer' && t.toKind === 'agent' && !!t.to
        && sourceAllowed('answer', (park.approval ? 'approval:' : 'secret-request:') + park.id)
        && maySetTrigger(viewer, t, sharing)
        && parkedDestination(db, park, {agent:t.to, member:triggerWorksFor(t, sharing), project:t.project, conversation:t.conversation});
      // A watch that wakes one member's private loom conversation reaches as far as that member does: what it watches is
      // judged as theirs. Their body may read less (a job of their own private thread is the member's to read, not the
      // agent's), and the watch reaches no further than they do. Who may set one at all is shared-place-triggers.ts's
      // (loomWatchAsker): only the body working in that conversation, on that member's word and chain.
      // Borrowed only once the credential is proved to be the body working in that very conversation (t-2466). Any other
      // caller is judged by its own reach, so the member's reach tells it nothing. That body off its member's chain reads
      // nothing here: loomWatchAsker, which every set of a trigger naming a conversation passes, refuses it for the chain
      // before any record is read, so it is told why and learns nothing of what it named.
      const body = t.conversation ? loomBody?.() : undefined;
      const member = body?.conversation === t.conversation ? loomWatchMember(db, viewer, t) : undefined;
      if (member !== undefined && !body!.chained) return maySetTrigger(viewer, t, sharing);
      return (member !== undefined ? watchReadable(db, addressee(member), t.sourceKind, t.watches) : sourceAllowed(t.sourceKind, t.watches)) && maySetTrigger(viewer, t, sharing);
    }
  }
}

/** The member whose private loom conversation a trigger set by this agent names, if it names one. */
function loomWatchMember(db: DataDatabase, viewer: Viewer, trigger: { conversation?: string | null }): string | undefined {
  if (viewer.kind !== 'agent' || !trigger.conversation) return undefined;
  const cv = db.select({ venue: conversations.venue, member: conversations.member, agent: conversations.agent }).from(conversations).where(eq(conversations.id, trigger.conversation)).get();
  return cv?.venue === 'loom' && cv.member !== null && cv.agent === viewer.id ? cv.member : undefined;
}

/** A new trigger as `tempo.set` records it for this caller (policy.ts, triggerAsSet): work a member who is
 * not a household owner schedules for an agent, themselves or through their body, is recorded as theirs. */
export function recordedTrigger<T extends NewTrigger>(db: DataDatabase, viewer: Viewer, trigger: T): { trigger: T; member?: string } {
  const recorded = triggerAsSet(viewer, trigger, sharedSharing(db));
  // The member its work is for (`triggers.member`): a trigger a member owns that puts an agent to work is
  // that member's direction, whoever typed it. Stored once here; a firing reads it (shared-tempo.ts).
  return recorded.toKind === 'agent' && recorded.ownerKind === 'member' && recorded.owner ? { trigger: recorded, member: recorded.owner } : { trigger: recorded };
}
