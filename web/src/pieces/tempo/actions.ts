import { FILE_READER_UNAVAILABLE } from '../../../../src/core/tempo/lane-file.js';
import type { NewTrigger } from '../../../../src/core/tempo/triggers.js';
/** Root supplies authenticated callbacks; the tile supplies only intent. */
export interface TempoActions {
  create?(input: NewTrigger): Promise<void>;
  runNow(id: string): Promise<void>;
  start?(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  pause(agent: string): Promise<void>;
  resume(agent: string): Promise<void>;
  /** tempo.edit: saved now, or `waits` says whose word it waits on first (an owner's card). */
  edit?(id: string, change: TriggerChange): Promise<{ saved: boolean; waits?: string }>;
}
/** What the board's editor changes of a trigger: its times and days, or its words. */
export type TriggerChange = { times?: string; days?: string | null; instructions?: string | null; note?: string };

export function tempoFailureMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message === FILE_READER_UNAVAILABLE ? FILE_READER_UNAVAILABLE : fallback;
}
