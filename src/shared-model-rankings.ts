import { GraphQLFloat, GraphQLList, GraphQLObjectType, GraphQLString } from 'graphql/index.js';
import { z } from 'zod';
import type { DataDatabase } from './core/data/database.js';
import { modelRankingOrders } from './core/data/schema.js';
import { lineName } from './core/line-name.js';
import { OperationError } from './core/operations/index.js';
import type { Viewer } from './policy.js';
import type { ModelRole } from './runtime/placement.js';
import { MODEL_CATALOGUE_MAX } from './runtime/model-catalog.js';
import { currentMember } from './shared-sharing.js';

export const modelRankingInput = z.object({ tag: lineName, models: z.array(lineName).min(1).max(MODEL_CATALOGUE_MAX) }).strict();
type Order = z.infer<typeof modelRankingInput>;

export function modelRankings(catalog: readonly ModelRole[]): Array<Order & { ranks: number[] }> {
  const tags = new Map<string, Array<{model: string; rank: number}>>();
  for (const role of catalog) {
    for (const [tag, rank] of Object.entries(role.ranks ?? {})) {
      const entries = tags.get(tag) ?? [];
      entries.push({model: role.model, rank});
      tags.set(tag, entries);
    }
  }
  return [...tags.keys()].sort().map(tag => {
    const rows = tags.get(tag)!.sort((a,b) => a.rank - b.rank);
    return { tag, models: rows.map(row => row.model), ranks: rows.map(row => row.rank) };
  });
}

export function validateModelRanking(input: Order, catalog: readonly ModelRole[]) {
  const current = modelRankings(catalog).find(row => row.tag === input.tag);
  const chosen = new Set(input.models);
  if (!current || current.models.length !== input.models.length || !current.models.every(id => chosen.has(id)))
    throw new OperationError('invalid', 'Choose every model currently ranked for this tag exactly once');
}

export function saveModelRanking(db: DataDatabase, input: Order, catalog: readonly ModelRole[]) {
  validateModelRanking(input, catalog);
  db.insert(modelRankingOrders).values(input).onConflictDoUpdate({
    target: modelRankingOrders.tag, set: {models: input.models},
  }).run();
}

/** An approved order permutes the rank slots of its surviving models.
 * A later catalogue addition keeps its configured rank, even ahead of the owner's first choice. */
export function effectiveModelCatalog(db: DataDatabase, catalog: readonly ModelRole[]): readonly ModelRole[] {
  const orders = db.select().from(modelRankingOrders).all();
  if (!orders.length) return catalog;
  const rows = catalog.map(role => ({...role, ranks: {...role.ranks}}));
  const byName = new Map(rows.map(role => [role.model, role]));
  for (const {tag, models} of orders) {
    const present = models.flatMap(id => {
      const row = byName.get(id);
      return row && Object.hasOwn(row.ranks, tag) ? [row] : [];
    });
    const slots = present.map(role => role.ranks[tag]!).sort((a,b) => a-b);
    present.forEach((role, i) => { role.ranks[tag] = slots[i]!; });
  }
  return rows;
}

const ranking = new GraphQLObjectType({name:'ModelRanking',fields:{
  tag:{type:GraphQLString}, models:{type:new GraphQLList(GraphQLString)}, ranks:{type:new GraphQLList(GraphQLFloat)},
}});
export function modelRankingQueries(db: DataDatabase, roles: () => readonly ModelRole[]) {
  const readers = new WeakSet<Viewer>();
  return {
    fields: {modelRankings: {type:new GraphQLList(ranking), resolve(_: unknown, __: unknown, {viewer}: {viewer: Viewer}) {
      if (!currentMember(db, viewer)) return null;
      readers.add(viewer);
      return modelRankings(roles());
    }}},
    valid: (viewer: Viewer) => !readers.has(viewer) || currentMember(db, viewer),
  };
}
