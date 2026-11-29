import { createHash } from 'node:crypto';
import { z } from 'zod';
import { householdId, slug } from '../slug.js';
import { SHA256_HEX } from '../core/sha256-hex.js';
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
export function frozenRoleRevision(role: WorkRole) {
  return JSON.stringify([roleRevision(role), [...new Set(role.models)].sort()]);
}

/** A frozen review keeps its role while that role gains models. Earlier releases kept just the
 * hash. Check possible prior model sets without allowing a large catalog to stall dispatch. */
export function matchesFrozenRole(role: WorkRole, revision: string) {
  const withModels = (models: string[]) => roleRevision({ ...role, models });
  if (SHA256_HEX.test(revision)) {
    const models = [...new Set(role.models)];
    if (withModels(models) === revision) return true;
    // Preserve the cheap path for a long list with additions at the end.
    if (models.some((_, index) => withModels(models.slice(0, index)) === revision)) return true;
    // Legacy hashes carry no selectors. Try the smallest changes first. At the catalog
    // maximum (32 models), an exhaustive negative lookup would take 2^32 hashes.
    let remaining = 4096;
    const omitted = new Set<number>();
    function matchesSubset(start: number, count: number): boolean {
      if (count === 0) {
        remaining--;
        return withModels(models.filter((_, index) => !omitted.has(index))) === revision;
      }
      for (let i = start; i <= models.length - count && remaining > 0; i++) {
        omitted.add(i);
        if (matchesSubset(i + 1, count - 1)) return true;
        omitted.delete(i);
      }
      return false;
    }
    for (let count = 1; count < models.length && remaining > 0; count++) {
      if (matchesSubset(0, count)) return true;
    }
    return false;
  }
  try {
    const [prior, models] = JSON.parse(revision);
    return Array.isArray(models) && models.every(model => role.models.includes(model)) && withModels(models) === prior;
  } catch { return false; }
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
/** The purpose a named role's work is ranked by: the one role tag that some catalogue model is ranked for (or a standard
 * purpose). A tag that also names a model (a harness such as `codex`) still counts when it is ranked, but a ranked tag that
 * names no model comes first, so `["codex","planning"]` ranks by `planning`. With none, or more than one at the same
 * standing, the role's work is ranked as review. */
export function rolePurpose(role: Pick<WorkRole, 'tags'>, catalog: readonly ModelRole[]): ModelPurpose {
  const tags = [...new Set(role.tags ?? [])];
  const ranked = (tag: string) => catalog.some(model => Object.hasOwn(model.ranks ?? {}, tag));
  const naming = (tag: string) => catalog.some(model => names(model, tag));
  const plain = tags.filter(tag => !naming(tag) && (PURPOSES.includes(tag) || ranked(tag)));
  const purposes = plain.length ? plain : tags.filter(tag => ranked(tag));
  return purposes.length === 1 ? purposes[0]! : 'review';
}
