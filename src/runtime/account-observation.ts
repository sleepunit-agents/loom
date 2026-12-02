/** Structured observations only; provider credentials never enter this schema. */
import { z } from 'zod';
export const quotaWindows = z.array(z.object({
  name: z.string().min(1), usage: z.number().min(0).max(1).nullable(),
  readAt: z.string().datetime({ offset: true }).nullable(),
  resetsAt: z.string().datetime({ offset: true }).nullable(),
  durationMs: z.number().positive(), reserve: z.number().min(0).max(1).optional(),
  /** The model or model series the limit belongs to; absent or null for the whole account's (quota.ts). */
  scope: z.string().min(1).max(128).nullable().optional(),
}).strict()).max(128);
