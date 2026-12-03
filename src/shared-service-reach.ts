/** Whose word a service call may be made on (docs/specs/acting-as-the-asker.md, rules 1 and 7).
 *
 * A call names an agent, a connection and a verb, and loom has bound it to one or more askers. It is allowed
 * only when the agent holds a grant of the verb and that grant lies within the reach of every asker. Nobody's
 * grant authorizes anyone else's request, so with several askers only the grants they share remain, down to
 * the grant's fixed parts (a deployment, a tenant).
 *
 * This reads records and decides. It makes no call, holds no credential and writes nothing: the broker asks
 * it at every call, so a grant revoked a moment ago refuses the next one. */
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { DataDatabase } from './core/data/database.js';
import { projectRefusal } from './core/data/project-in-use.js';
import { stillKnown } from './shared-place-mail.js';
import { bridgeConnections, bridgePeople, members, projectMembers, projectOutsidePeople, serviceConnections, serviceGrants, serviceVerbs,
  type ServiceFixed } from './core/data/schema.js';

/** Who a call is bound to. An outside account's id is its `[platform, workspace, user]` as JSON, as loom
 * writes it wherever a person outside the household is named. `loom` is a job loom started for itself. */
export type ServiceAskerRef = { kind: 'member' | 'outside' | 'loom'; id: string };
export type ServiceRefusal =
  | { reason: 'connection' | 'verb' | 'no-asker' | 'agent' | 'ambiguous' }
  /** This asker has no reach to the verb at all. */
  | { reason: 'asker'; asker: ServiceAskerRef }
  /** Each asker has some reach, and they share none. */
  | { reason: 'intersection' };
export type ServiceReach =
  | { allowed: true; grant: string; fixed: ServiceFixed }
  | ({ allowed: false } & ServiceRefusal);

const outside = z.tuple([z.enum(bridgeConnections.platform.enumValues), z.string(), z.string()]);
/** One spelling for a grant's fixed parts, whatever order its keys were written in. */
export const fixedKey = (fixed: ServiceFixed) => JSON.stringify(Object.keys(fixed).sort().map(key => [key, fixed[key]]));

type Grant = typeof serviceGrants.$inferSelect;
function within(db: DataDatabase, agent: string, asker: ServiceAskerRef, grants: Grant[]): Grant[] {
  // A job loom started for itself (a review, a sweep) has no person behind it and no reach through a grant.
  if (asker.kind === 'loom') return [];
  const liveProject = (project: string | null) => !!project && !projectRefusal(db, project);
  if (asker.kind === 'member') {
    const member = db.select({ role: members.role, removedAt: members.removedAt }).from(members).where(eq(members.id, asker.id)).get();
    if (!member || member.removedAt) return [];
    // An owner approved every grant the agent holds, so each is within an owner's own reach.
    if (member.role === 'owner') return grants.filter(grant => grant.toKind !== 'project' || liveProject(grant.project));
    const roster = new Set(db.select({ project: projectMembers.project }).from(projectMembers).where(eq(projectMembers.member, asker.id)).all().map(row => row.project));
    return grants.filter(grant => grant.toKind === 'member' ? grant.member === asker.id
      : grant.toKind === 'project' && roster.has(grant.project!) && liveProject(grant.project));
  }
  let identity: unknown;
  try { identity = JSON.parse(asker.id); } catch { return []; }
  const parsed = outside.safeParse(identity);
  if (!parsed.success) return [];
  const [platform, workspace, user] = parsed.data;
  // The agent must know this account itself (an owner placed it with this agent), as for kits: a guest placed
  // with one agent has no reach through another's grants, and none once this agent's placement is removed.
  if (!stillKnown(db, agent, { kind: 'outside', id: asker.id })) return [];
  // An account since linked to a member no longer speaks on the outside identity's grants (as for kits).
  if (db.select({ member: bridgePeople.member }).from(bridgePeople).where(and(eq(bridgePeople.platform, platform),
    eq(bridgePeople.workspace, workspace), eq(bridgePeople.user, user))).get()?.member) return [];
  const roster = new Set(db.select({ project: projectOutsidePeople.project }).from(projectOutsidePeople).where(and(eq(projectOutsidePeople.platform, platform),
    eq(projectOutsidePeople.workspace, workspace), eq(projectOutsidePeople.user, user))).all().map(row => row.project));
  return grants.filter(grant => grant.toKind === 'outside' ? grant.platform === platform && grant.workspace === workspace && grant.user === user
    : grant.toKind === 'project' && roster.has(grant.project!) && liveProject(grant.project));
}

/** Decide one call. `fixed` is given only when the askers share more than one grant of the verb (a project
 * with two deployments): it picks among grants already within reach and can never widen it. */
export function serviceReach(db: DataDatabase, input: { agent: string; connection: string; verb: string; askers: readonly ServiceAskerRef[]; fixed?: ServiceFixed }): ServiceReach {
  const connection = db.select({ state: serviceConnections.state }).from(serviceConnections).where(eq(serviceConnections.id, input.connection)).get();
  if (!connection || connection.state !== 'active') return { allowed: false, reason: 'connection' };
  if (!db.select({ name: serviceVerbs.name }).from(serviceVerbs).where(and(eq(serviceVerbs.connection, input.connection), eq(serviceVerbs.name, input.verb), isNull(serviceVerbs.removedAt))).get())
    return { allowed: false, reason: 'verb' };
  if (!input.askers.length) return { allowed: false, reason: 'no-asker' };
  // The agent's own grants of this verb: one that names it, or one of every verb of the connection.
  const held = db.select().from(serviceGrants).where(and(eq(serviceGrants.agent, input.agent), eq(serviceGrants.connection, input.connection),
    isNull(serviceGrants.revokedAt))).all().filter(grant => grant.verb === null || grant.verb === input.verb);
  if (!held.length) return { allowed: false, reason: 'agent' };
  // Each asker's reach as the fixed parts they may act on; the call's is what every asker shares.
  let shared: Map<string, Grant> | undefined;
  for (const asker of input.askers) {
    const own = new Map(within(db, input.agent, asker, held).map(grant => [fixedKey(grant.fixed), grant] as const));
    if (!own.size) return { allowed: false, reason: 'asker', asker };
    shared = shared ? new Map([...shared].filter(([key]) => own.has(key))) : own;
  }
  if (!shared!.size) return { allowed: false, reason: 'intersection' };
  if (input.fixed) {
    const chosen = shared!.get(fixedKey(input.fixed));
    // Naming fixed parts outside the shared reach is refused as having none: it says nothing of what exists.
    return chosen ? { allowed: true, grant: chosen.id, fixed: chosen.fixed } : { allowed: false, reason: 'intersection' };
  }
  if (shared!.size > 1) return { allowed: false, reason: 'ambiguous' };
  const [only] = shared!.values();
  return { allowed: true, grant: only.id, fixed: only.fixed };
}
