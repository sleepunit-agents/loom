/** Who a job's next service call is bound to (docs/specs/acting-as-the-asker.md, rule 7).
 *
 * The asker is not read from whoever started the job. It is everyone whose word the job holds now: the author
 * of each piece of mail it was given (read from the authenticated receipt, as the job's room is), the person
 * each was sent on the word of, and the member whose conversation it answers into. Asked again at every call,
 * so mail delivered to a running job binds its next call. The model can neither set nor clear it.
 *
 * Not yet bound here: an outside account that is present in the place and has written nothing to this job.
 * Loom keeps no record of who is in a channel, only of who wrote; the broker must not treat this list as
 * that rule's last word until it does. */
import { eq, inArray } from 'drizzle-orm';
import type { DataDatabase } from './core/data/database.js';
import { conversations, inbox, type ServiceAsker } from './core/data/schema.js';
import { inHousehold } from './policy.js';
import { jobRoom } from './shared-place-mail.js';
import { sharedSharing } from './shared-sharing.js';

export type ServiceBinding =
  | { bound: true; askers: ServiceAsker[] }
  /** Somebody behind this job cannot be named (a stranger, a member since removed, a body with nobody's word
   * on its note). Nothing is done on such a word, whoever else is in the room. */
  | { bound: false; reason: 'unknown' };

export function serviceAskers(db: DataDatabase, job: { id: string; agent: string; conversation: string | null }): ServiceBinding {
  const room = jobRoom(db, job);
  const askers = new Map<string, ServiceAsker>();
  const add = (asker: ServiceAsker) => { const key = JSON.stringify([asker.kind, asker.id]); if (!askers.has(key)) askers.set(key, asker); };
  for (const who of room.people) {
    if (who.kind === 'unknown' || who.person === null) return { bound: false, reason: 'unknown' };
    add({ kind: who.kind === 'person' ? 'member' : 'outside', id: who.person, boundBy: 'request' });
  }
  const member = job.conversation ? db.select({ member: conversations.member }).from(conversations).where(eq(conversations.id, job.conversation)).get()?.member : null;
  if (member) {
    if (!inHousehold({ kind: 'member', id: member }, sharedSharing(db))) return { bound: false, reason: 'unknown' };
    add({ kind: 'member', id: member, boundBy: 'joined', ref: job.conversation! });
  }
  // People are named and the word is still anybody else's with nobody on it: a note from a body nobody vouches for.
  if (room.word === 'others' && !askers.size) return { bound: false, reason: 'unknown' };
  if (askers.size) return { bound: true, askers: [...askers.values()] };
  // The agent's own work. A schedule a member made acts as its maker; anything else is loom's own.
  // (tempo.ts sends a firing from its schedule, in the name of whoever owns the schedule.)
  const fired = room.mail?.length ? db.select({ fromKind: inbox.fromKind, fromId: inbox.fromId, sourceId: inbox.sourceId }).from(inbox).where(inArray(inbox.id, room.mail)).all() : [];
  const sharing = sharedSharing(db);
  if (fired.length && fired.every(item => item.fromKind === 'schedule' && item.fromId && inHousehold({ kind: 'member', id: item.fromId }, sharing))) {
    for (const item of fired) add({ kind: 'member', id: item.fromId!, boundBy: 'schedule', ...(item.sourceId && { ref: item.sourceId }) });
    return { bound: true, askers: [...askers.values()] };
  }
  return { bound: true, askers: [{ kind: 'loom', id: job.id, boundBy: 'loom' }] };
}
