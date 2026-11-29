/** Operator configuration, never inferred from model names or outside callers.
 * JSON loading is kept separate so the server entry owns file access. */
import { z } from 'zod';
import type { ModelRole } from './placement.js';
import { lineName as name } from '../core/line-name.js';
/** The most models a catalogue ranks under any one tag. The catalogue itself is unbounded in rows (beyond
 * the file-size cap), so unranked and adapter-only models never make an existing installation invalid. */
export const MODEL_CATALOGUE_MAX = 256;
export const modelCatalogueSchema = z.array(z.object({ model:name, provider:name, harness:name, series:name, tag:name.optional(),
  ranks:z.record(name,z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).optional() }).strict())
  .refine(rows => new Set(rows.map(row => row.model)).size === rows.length)
  .superRefine((rows, ctx) => {
    const slots = new Map<string, Set<number>>();
    for (const row of rows) for (const [tag, rank] of Object.entries(row.ranks ?? {})) {
      const taken = slots.get(tag) ?? new Set<number>();
      if (taken.has(rank)) ctx.addIssue({code:"custom", message:"Duplicate model rank for tag " + tag});
      taken.add(rank);
      slots.set(tag, taken);
    }
    // The same bound as an owner's reorder (shared-model-rankings.ts), which names every model ranked for its
    // tag: a tag ranking more models could never be reordered.
    for (const [tag, taken] of slots) if (taken.size > MODEL_CATALOGUE_MAX)
      ctx.addIssue({code:"custom", message:"Too many models ranked for tag " + tag});
  });
export function modelCatalog(input: unknown): readonly Readonly<ModelRole>[] {
  const parsed = modelCatalogueSchema.safeParse(input);
  if (!parsed.success) throw new Error('Invalid model role catalog');
  return Object.freeze(parsed.data.map(row => Object.freeze(row.ranks ? {...row, ranks:Object.freeze(row.ranks)} : row)));
}
export function modelCatalogJson(input: string): readonly Readonly<ModelRole>[] {
  try {
    if (Buffer.byteLength(input) > 1_048_576) throw new Error();
    return modelCatalog(JSON.parse(input));
  } catch { throw new Error('Invalid model role catalog'); }
}
