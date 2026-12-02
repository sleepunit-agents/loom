/** Who a job's next service call is bound to (docs/specs/acting-as-the-asker.md, rule 7).
 *
 * The asker is not read from whoever started the job. It is everyone whose word the job holds now: the author
 * of each piece of mail it was given (read from the authenticated receipt, as the job's room is), the person
 * each was sent on the word of, and the member whose conversation it answers into. Asked again at every call,
 * so mail delivered to a running job binds its next call. The model can neither set nor clear it.
 *
 * Somebody loom cannot name leaves the whole job unbound, whoever else is in the room: a stranger, an outside
 * account no owner has placed with this agent, a member since removed, a note from a body with nobody's word
 * on it, and a bridge message whose account no longer names the member it was filed under.
 *
 * Not yet bound here: an outside account that is present in the place and has written nothing to this job.
 * Loom keeps no record of who is in a channel, only of who wrote; the broker must not treat this list as
 * that rule's last word until it does. */
import { eq, inArray } from 'drizzle-orm';
import type { DataDatabase } from './core/data/database.js';
import { conversations, inbox, inboxRefs, triggers, type ServiceAsker } from './core/data/schema.js';
import { linkedBridgeReceipt } from './linked-bridge-receipt.js';
import { inHousehold } from './policy.js';
import { jobMail } from './runtime/body-policy.js';
import { jobRoom } from './shared-place-mail.js';
import { sharedSharing } from './shared-sharing.js';

export type ServiceBinding =
  | { bound: true; askers: ServiceAsker[] }
  /** Somebody behind this job cannot be named. Nothing is done on such a word, whoever else is in the room. */
  | { bound: false; reason: 'unknown' };

export function serviceAskers(db: DataDatabase, job: { id: string; agent: string; conversation: string | null }): ServiceBinding {
  const room = jobRoom(db, job), sharing = sharedSharing(db), unbound = { bound: false, reason: 'unknown' } as const;
  const askers = new Map<string, ServiceAsker>();
  const add = (asker: ServiceAsker) => { const key = JSON.stringify([asker.kind, asker.id]); if (!askers.has(key)) askers.set(key, asker); };
  const items = room.mail?.length ? db.select({ id: inbox.id, source: inbox.source, sourceId: inbox.sourceId, fromKind: inbox.fromKind, fromId: inbox.fromId,
    onWordKind: inbox.onWordKind, onWord: inbox.onWord }).from(inbox).where(inArray(inbox.id, room.mail)).all().sort((a, b) => a.id < b.id ? -1 : 1) : [];
  // Each piece of mail binds the people it brings (runtime/body-policy.ts reads them from the authenticated
  // receipt), and is the request the audit links for them.
  const mail = jobMail(db, job);
  for (const item of items) {
    // A note from a body carries the word it was sent on. One with nobody's word is nobody's request.
    if (item.fromKind === 'agent' && !(item.onWordKind && item.onWord)) return unbound;
    // A linked member's bridge message speaks for that member only while that account still names them (as for kits).
    if (item.fromKind === 'person' && (item.source === 'slack' || item.source === 'discord') && !linkedBridgeReceipt(db, job, item)) return unbound;
    for (const who of mail.room([item.id]).people) {
      // An outside account no owner has placed with this agent is a stranger, as somebody unnamed is.
      if (who.kind === 'unknown' || who.person === null || (who.kind === 'outside' && who.tier === null)) return unbound;
      add({ kind: who.kind === 'person' ? 'member' : 'outside', id: who.person, boundBy: 'request', ref: item.id });
    }
    if (item.fromKind !== 'schedule') continue;
    // A schedule a member made acts as its maker (tempo.ts sends a firing in its owner's name, with the schedule
    // among its references). The owner is read from the schedule itself: an agent's or the household's schedule
    // is loom's own work and binds nobody, even where its owner's id is also a member's.
    const made = db.select({ id: triggers.id, ownerKind: triggers.ownerKind, owner: triggers.owner }).from(inboxRefs)
      .innerJoin(triggers, eq(triggers.id, inboxRefs.ref)).where(eq(inboxRefs.item, item.id)).all();
    for (const schedule of made) {
      if (schedule.ownerKind !== 'member' || !schedule.owner) continue;
      if (!inHousehold({ kind: 'member', id: schedule.owner }, sharing)) return unbound;
      add({ kind: 'member', id: schedule.owner, boundBy: 'schedule', ref: schedule.id });
    }
  }
  const member = job.conversation ? db.select({ member: conversations.member }).from(conversations).where(eq(conversations.id, job.conversation)).get()?.member : null;
  if (member) {
    if (!inHousehold({ kind: 'member', id: member }, sharing)) return unbound;
    add({ kind: 'member', id: member, boundBy: 'joined', ref: job.conversation! });
  }
  // The word is anybody else's and nobody is named for it.
  if (room.word === 'others' && !askers.size) return unbound;
  if (askers.size) return { bound: true, askers: [...askers.values()] };
  // The agent's own work, with no person behind it.
  return { bound: true, askers: [{ kind: 'loom', id: job.id, boundBy: 'loom' }] };
}
