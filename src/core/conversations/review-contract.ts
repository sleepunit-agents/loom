/** A round's contract has the private words' retention and reader scope. The original timestamp travels with a
 * referee's copy, so a later round never renews the first contract's lifetime. */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { DataDatabase } from '../data/database.js';
import { changeReviewRounds, inbox } from '../data/schema.js';
import { commsKeepDays } from '../data/comms-days.js';
import { handoffDeadline, handoffEnvelope, sealHandoff } from './handoff-words.js';
import type { WordsKey } from './words.js';

function envelope(value: string | null): { at: string; words: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(value ?? 'null');
    if (!parsed || typeof parsed !== 'object' || !('at' in parsed) || !('words' in parsed)
      || typeof parsed.at !== 'string' || !Number.isFinite(Date.parse(parsed.at)) || typeof parsed.words !== 'string') return;
    return { at: parsed.at, words: parsed.words };
  } catch { return; }
}
export async function sealReviewContract(key: WordsKey, words: string, at: string, days: number): Promise<string> {
  return JSON.stringify({ at, words: await sealHandoff(key, words, at, days) });
}
export function contractDeadline(value: string | null, days: number): number {
  const held = envelope(value);
  return held ? handoffDeadline(held, days) : -Infinity;
}
export async function openReviewContract(db: DataDatabase, key: WordsKey, value: string | null, now: () => string): Promise<string | null> {
  if (contractDeadline(value, commsKeepDays(db)) <= Date.parse(now())) return null;
  try {
    const sealed = handoffEnvelope(envelope(value)!.words)!;
    const words = await key.open(Buffer.from(sealed.cipher, 'base64'));
    return contractDeadline(value, commsKeepDays(db)) > Date.parse(now()) ? words : null;
  } catch { return null; }
}
export function expireReviewContracts(db: DataDatabase, now: string, days: number): number {
  let count = 0;
  for (const row of db.select({ job: changeReviewRounds.job, contract: changeReviewRounds.contract }).from(changeReviewRounds).where(isNotNull(changeReviewRounds.contract)).all())
    if (contractDeadline(row.contract, days) <= Date.parse(now)) {
      db.update(changeReviewRounds).set({ contract: null }).where(eq(changeReviewRounds.job, row.job)).run(); count++;
    }
  for (const row of db.select({ id: inbox.id, contract: inbox.reviewContract }).from(inbox).where(and(eq(inbox.source, 'handoff'), isNotNull(inbox.reviewContract))).all())
    if (contractDeadline(row.contract, days) <= Date.parse(now)) {
      db.update(inbox).set({ reviewContract: null }).where(eq(inbox.id, row.id)).run(); count++;
    }
  return count;
}

/** Contracts can outlive their brief row; their own deadline also wakes the ciphertext sweep. */
export function nextReviewContractExpiry(db: DataDatabase, days: number): number {
  let next = Infinity;
  for (const row of db.select({ contract: changeReviewRounds.contract }).from(changeReviewRounds).where(isNotNull(changeReviewRounds.contract)).all())
    next = Math.min(next, contractDeadline(row.contract, days));
  for (const row of db.select({ contract: inbox.reviewContract }).from(inbox).where(isNotNull(inbox.reviewContract)).all())
    next = Math.min(next, contractDeadline(row.contract, days));
  return next;
}
