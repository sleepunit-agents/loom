import { createHash } from 'node:crypto';
import { z } from 'zod';
import { householdId, slug } from '../slug.js';
import { lineName } from '../core/line-name.js';
import type { ModelPurpose, ModelRole } from './placement.js';
import { familyOf } from '../core/conversations/review-loop.js';

/** The household names the jobs each agent may request and the model pool for each. */
export const workRoleId = slug(64);
export const workRoleCatalog = z.array(z.object({
  agent: householdId, id: workRoleId, description: z.string().trim().min(1).max(2000),
  tags: z.array(lineName).min(1).max(32).optional(),
  models: z.array(lineName).max(32).default([]), providers: z.array(lineName).max(8).default([]),
}).strict().refine(role => role.models.length + role.providers.length + (role.tags?.length ?? 0) > 0, 'Name an eligible model, provider or tag'))
  .max(256).refine(rows => new Set(rows.map(row => row.agent + '/' + row.id)).size === rows.length, 'Duplicate work role');
export type WorkRoleConfig = z.input<typeof workRoleCatalog>;
export type WorkRole = z.infer<typeof workRoleCatalog>[number];
export function roleRevision(role: WorkRole) {
  const selectors = (values: string[]) => [...new Set(values)].sort();
  const {agent, id, description, models, providers} = role;
  return createHash('sha256').update(JSON.stringify([agent, id, description, selectors(models), selectors(providers), ...(role.tags ? [selectors(role.tags)] : [])])).digest('hex');
}
export function eligibleModels(role: WorkRole, catalog: readonly ModelRole[], native: ReadonlySet<string>) {
  return catalog.filter(model => native.has(model.harness) &&
    (role.models.includes(model.model) || role.providers.includes(model.provider) ||
      role.tags?.every(tag => names(model, tag) || Object.hasOwn(model.ranks ?? {}, tag))));
}
/** Whether a tag names the model itself (its provider, harness, family, series or legacy tag) rather than a purpose. */
function names(model: ModelRole, tag: string) {
  return tag === model.provider || tag === model.harness || tag === familyOf(model.harness) || tag === model.series || tag === model.tag;
}
const PURPOSES: readonly string[] = ['coding', 'review', 'chat'];
/** The purpose a named role's work is ranked by: a role tag that some catalogue model is ranked for (or a standard purpose)
 * and that names no model. With none, or more than one, the role's work is ranked as review. */
export function rolePurpose(role: Pick<WorkRole, 'tags'>, catalog: readonly ModelRole[]): ModelPurpose {
  const purposes = [...new Set(role.tags ?? [])].filter(tag => !catalog.some(model => names(model, tag)) &&
    (PURPOSES.includes(tag) || catalog.some(model => Object.hasOwn(model.ranks ?? {}, tag))));
  return purposes.length === 1 ? purposes[0]! : 'review';
}
