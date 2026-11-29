import { eq, max } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { messages, threads } from '../data/schema.js';
import { commsKeepDays } from '../data/comms-days.js';
import { keepUntilFor, validKeepDays } from './retention.js';
import { recordThreadRef } from './thread-ref-store.js';

/** Append the thread row alongside the caller’s conversation turn in the same transaction. */
export function appendThreadMessage(db: DataDatabase, at: string,
  input: Omit<typeof messages.$inferInsert, 'seq' | 'at' | 'keepUntil'>, refs: string[]) {
  const days = commsKeepDays(db);
  if (!validKeepDays(days)) throw new Error('Invalid Comms keep time');
  const seq = (db.select({ seq: max(messages.seq) }).from(messages).where(eq(messages.thread, input.thread)).get()?.seq ?? 0) + 1;
  const row = db.insert(messages).values({ ...input, seq, at, keepUntil: keepUntilFor(at, days) }).returning().get();
  db.update(threads).set({ lastAt: at }).where(eq(threads.id, input.thread)).run();
  for (const ref of new Set(refs)) recordThreadRef(db, input.thread, ref, seq);
  return row;
}
