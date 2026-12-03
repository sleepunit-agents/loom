/** The owner cards of service connections (docs/specs/acting-as-the-asker.md, rule 2): defining a connection
 * with its verbs, retiring one, and granting or withdrawing a verb. Each card shows the exact shape it would
 * approve, and nothing is callable until its card is allowed. Who may be granted to, and why not, is the kit
 * cards' own rule (shared-kit-cards.ts), not a second copy of it. */
import { and, asc, eq, isNull } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DataDatabase } from './core/data/database.js';
import { projectState } from './core/data/project-in-use.js';
import { agents, members, projectMembers, projectOutsidePeople, serviceConnections, serviceGrants, serviceVerbs, type ServiceVerbShape } from './core/data/schema.js';
import { OperationError } from './core/operations/index.js';
import { secretHasValue } from './pieces/secrets/presence.js';
import { verbHeaders, verbInputs } from './proposal-words.js';
import { knownOutside, link, live, recipient, recipientRefusal } from './shared-kit-cards.js';
import { fixedKey } from './shared-service-reach.js';
import { householdId } from './slug.js';

const id = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._-]*$/), field = z.string().min(1).max(60).regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const input = z.object({ type: z.enum(['string', 'integer', 'boolean']), description: z.string().max(300), optional: z.literal(true).optional() }).strict();
const inputs = z.record(field, input).refine(value => Object.keys(value).length <= 20);
const verb = z.object({ description: z.string().max(500), writes: z.boolean(), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().min(1).max(500).regex(/^\/[^\s?#]*$/), params: inputs.optional(), query: inputs.optional(), body: inputs.optional(),
  headers: z.record(z.string().min(1).max(60).regex(/^[A-Za-z0-9-]+$/), z.string().max(300)).optional() }).strict()
  .refine(value => value.writes || value.method === 'GET', 'A verb that does not write uses GET')
  .refine(value => value.method !== 'GET' || !value.body, 'A GET verb sends no body')
  // One name is one input: the same name in two places would send one value to both.
  .refine(value => { const names = [value.params, value.query, value.body].flatMap(group => Object.keys(group ?? {})); return new Set(names).size === names.length; }, 'An input name is used once in a verb')
  // Headers that say where a request goes or how it is framed are loom's, never a verb's.
  .refine(value => !Object.keys(value.headers ?? {}).some(name => ['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'content-type'].includes(name.toLowerCase())), 'A verb does not set that header');
const fixed = z.record(field, z.string().min(1).max(200)).refine(value => Object.keys(value).length <= 8);
export const serviceChanges = {
  /** One connection whole: where it calls, which secrets it holds under which alias, and every verb. `null` retires it. */
  serviceConnection: z.object({ id, define: z.object({ baseUrl: z.url().max(500), secrets: z.record(field, z.string().min(1).max(200)).refine(value => Object.keys(value).length <= 8),
    // No more verbs than the owner's card lists in full.
    verbs: z.record(id, verb).refine(value => Object.keys(value).length <= 10, 'A connection has at most ten verbs') }).strict().nullable() }).strict(),
  /** One verb to one recipient. There is no every-verb grant: a card approves requests an owner has read. */
  serviceGrant: z.object({ connection: id, verb: id, agent: householdId, to: recipient, fixed, grant: z.boolean() }).strict(),
};
type Change = { [K in keyof typeof serviceChanges]: { change: K; input: z.infer<(typeof serviceChanges)[K]> } }[keyof typeof serviceChanges];
export function serviceChange(value: { change: string }): value is Change { return Object.hasOwn(serviceChanges, value.change); }

const whom = (to: z.infer<typeof recipient>) => 'project' in to ? 'project ' + to.project : 'member' in to ? 'member ' + to.member : to.platform + ' user ' + to.user + ' in ' + to.workspace;
const parts = (value: Record<string, string>) => Object.keys(value).sort().map(key => key + '=' + value[key]).join(', ');
export function serviceCardName(value: Change): string {
  return value.change === 'serviceConnection' ? value.input.id
    : [value.input.agent, value.input.connection, value.input.verb, JSON.stringify(value.input.to), fixedKey(value.input.fixed)].join(' ');
}
export function serviceQuestion(value: Change): string {
  if (value.change === 'serviceConnection') return (value.input.define ? 'Set up service connection ' : 'Retire service connection ') + value.input.id;
  const { agent, connection, verb: name, to, fixed: held, grant } = value.input;
  return (grant ? 'Grant ' : 'Withdraw ') + agent + ' ' + name + ' on ' + connection + (grant ? ' to ' : ' from ') + whom(to) + (Object.keys(held).length ? ', fixed to ' + parts(held) : '');
}
const shapeOf = (value: z.infer<typeof verb>): ServiceVerbShape => ({ kind: 'http', method: value.method, path: value.path,
  ...(value.params && { params: value.params }), ...(value.query && { query: value.query }), ...(value.body && { body: value.body }), ...(value.headers && { headers: value.headers }) });
/** One text for one value, whatever order its keys were written in: the same definition filed again changes nothing. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, part: unknown) => part && typeof part === 'object' && !Array.isArray(part)
  ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : part);
const sortedRecord = (value: Record<string, string>) => Object.keys(value).sort().map(key => [key, value[key]]);
const toColumns = (to: z.infer<typeof recipient>) => 'project' in to ? { toKind: 'project' as const, project: to.project }
  : 'member' in to ? { toKind: 'member' as const, member: to.member } : { toKind: 'outside' as const, platform: to.platform, workspace: to.workspace, user: to.user };

function rows(db: DataDatabase, value: Change, by: string, now: () => string) {
  if (value.change === 'serviceConnection') {
    const { id: connection, define } = value.input;
    const current = db.select().from(serviceConnections).where(eq(serviceConnections.id, connection)).get();
    const verbs = db.select().from(serviceVerbs).where(and(eq(serviceVerbs.connection, connection), isNull(serviceVerbs.removedAt))).orderBy(asc(serviceVerbs.name)).all();
    // Every live grant is sealed, not their number: who a changed verb would become callable for is part of the card.
    const held = liveGrants(db, eq(serviceGrants.connection, connection)), grants = held;
    // A grant is for the request its owner read. So a grant does not outlive a change to what it covers: a
    // retired connection, a new address or credential, and a verb that is changed or left out each withdraw
    // the grants they touch, and the card names every one. Nobody is re-pointed by a card about something else.
    const whole = !define || !current || current.state !== 'active' || current.baseUrl !== define.baseUrl || JSON.stringify(sortedRecord(current.secrets)) !== JSON.stringify(sortedRecord(define.secrets));
    const changed = new Set(verbs.filter(row => { const next = define?.verbs[row.name]; return !next || next.writes !== row.writes || next.description !== row.description || canonical(row.shape) !== canonical(shapeOf(next)); }).map(row => row.name));
    const lost = held.filter(row => whole || row.verb === null || changed.has(row.verb));
    const withdraws = lost.map(({ id: _id, connection: _connection, ...row }) => row);
    const state = { connection: current ? { baseUrl: current.baseUrl, secrets: current.secrets, state: current.state } : null,
      verbs: verbs.map(row => ({ name: row.name, description: row.description, writes: row.writes, shape: row.shape })),
      // The very grants it would end are sealed: one withdrawn and granted again while the card waits is not ended unread.
      grants: grants.length, withdraws, ends: lost.map(row => row.id).sort(), ...(define && { missingSecrets: Object.values(define.secrets).filter(name => !secretHasValue(db, name)).sort() }) };
    return { state, apply() {
      const approved = { approvedBy: by, approvedAt: now() };
      for (const row of lost) db.update(serviceGrants).set({ revokedAt: approved.approvedAt }).where(eq(serviceGrants.id, row.id)).run();
      if (!define) { db.update(serviceConnections).set({ state: 'retired' }).where(eq(serviceConnections.id, connection)).run(); return; }
      const whole = { kind: 'http' as const, baseUrl: define.baseUrl, secrets: define.secrets, state: 'active' as const, ...approved };
      db.insert(serviceConnections).values({ id: connection, ...whole }).onConflictDoUpdate({ target: serviceConnections.id, set: whole }).run();
      for (const [name, next] of Object.entries(define.verbs)) {
        const row = { description: next.description, writes: next.writes, shape: shapeOf(next), removedAt: null, ...approved };
        db.insert(serviceVerbs).values({ connection, name, ...row }).onConflictDoUpdate({ target: [serviceVerbs.connection, serviceVerbs.name], set: row }).run();
      }
      // A verb the new definition leaves out is marked removed, not deleted: its withdrawn grants, and the uses
      // that name them, keep their record. Its name may be defined again by a later card, and is granted afresh.
      for (const row of verbs) if (!Object.hasOwn(define.verbs, row.name)) db.update(serviceVerbs).set({ removedAt: approved.approvedAt }).where(and(eq(serviceVerbs.connection, connection), eq(serviceVerbs.name, row.name))).run();
    } };
  }
  const { connection, verb: name, agent, to, fixed: held, grant } = value.input, columns = toColumns(to);
  // What the grant would hand over is sealed with the card: the address, the credentials and every verb it covers,
  // so a verb changed while the card waits is reviewed again before Allow.
  const { calls: current, covers } = covered(db, connection, name);
  const known = !!db.select({ name: serviceVerbs.name }).from(serviceVerbs).where(and(eq(serviceVerbs.connection, connection), eq(serviceVerbs.name, name), isNull(serviceVerbs.removedAt))).get();
  const same = db.select().from(serviceGrants).where(and(eq(serviceGrants.connection, connection), eq(serviceGrants.agent, agent), isNull(serviceGrants.revokedAt))).all()
    .filter(row => row.verb === name && row.toKind === columns.toKind && fixedKey(row.fixed) === fixedKey(held)
      && ('project' in to ? row.project === to.project : 'member' in to ? row.member === to.member : row.platform === to.platform && row.workspace === to.workspace && row.user === to.user));
  const state = { agentLive: live(db, agents, agent), connection: current?.state ?? null, verb: known, on: same.length > 0,
    // The very grants a withdrawal would end: one made after the card was filed is not ended by it.
    ...(!grant && { ends: same.map(row => row.id).sort() }),
    ...(grant && { calls: current ? { baseUrl: current.baseUrl, secrets: current.secrets } : null, covers }),
    // As a kit grant does: everyone the project would bring within reach is sealed with the card.
    ...('project' in to ? { project: projectState(db, to.project) ?? null,
      members: db.select({ member: projectMembers.member }).from(projectMembers).where(eq(projectMembers.project, to.project)).orderBy(asc(projectMembers.member)).all(),
      outside: db.select().from(projectOutsidePeople).where(eq(projectOutsidePeople.project, to.project))
        .orderBy(asc(projectOutsidePeople.platform), asc(projectOutsidePeople.workspace), asc(projectOutsidePeople.user)).all() } : 'member' in to ? { memberLive: live(db, members, to.member) } : { known: knownOutside(db, to, agent), linked: link(db, to) }) };
  return { state, apply() {
    if (grant) db.insert(serviceGrants).values({ id: randomUUID(), connection, verb: name, agent, ...columns, fixed: held, approvedBy: by, approvedAt: now() }).run();
    else for (const row of same) db.update(serviceGrants).set({ revokedAt: now() }).where(eq(serviceGrants.id, row.id)).run();
  } };
}
/** A merge is refused while either project holds a live grant (shared-projects.ts). The records of withdrawn
 * grants are filed under the project that survives, as every record of a merged project is. */
export function moveProjectGrants(db: DataDatabase, from: string, into: string) {
  db.update(serviceGrants).set({ project: into }).where(and(eq(serviceGrants.toKind, 'project'), eq(serviceGrants.project, from))).run();
}
/** What a connection's grants hand over as it stands: where calls go, which credentials, and each verb's whole
 * definition. Sealed into every card that would give someone a grant, so a change to any of it is reviewed. */
function covered(db: DataDatabase, connection: string, verb: string | null) {
  const current = db.select({ state: serviceConnections.state, baseUrl: serviceConnections.baseUrl, secrets: serviceConnections.secrets }).from(serviceConnections).where(eq(serviceConnections.id, connection)).get();
  const covers = db.select({ name: serviceVerbs.name, description: serviceVerbs.description, writes: serviceVerbs.writes, shape: serviceVerbs.shape }).from(serviceVerbs)
    .where(and(eq(serviceVerbs.connection, connection), isNull(serviceVerbs.removedAt))).orderBy(asc(serviceVerbs.name)).all().filter(row => verb === null || row.name === verb);
  return { calls: current ? { baseUrl: current.baseUrl, secrets: current.secrets, state: current.state } : null, covers };
}
const liveGrants = (db: DataDatabase, where: Parameters<typeof and>[0]) => db.select({ id: serviceGrants.id, agent: serviceGrants.agent, connection: serviceGrants.connection, verb: serviceGrants.verb,
  toKind: serviceGrants.toKind, project: serviceGrants.project, member: serviceGrants.member, platform: serviceGrants.platform, workspace: serviceGrants.workspace, user: serviceGrants.user, fixed: serviceGrants.fixed })
  .from(serviceGrants).where(and(where, isNull(serviceGrants.revokedAt))).orderBy(asc(serviceGrants.agent), asc(serviceGrants.connection), asc(serviceGrants.verb), asc(serviceGrants.id)).all();
/** The live service grants a project holds, each with everything it covers: whoever joins the project comes within their reach. */
export const projectServiceGrants = (db: DataDatabase, project: string) => liveGrants(db, and(eq(serviceGrants.toKind, 'project'), eq(serviceGrants.project, project)))
  .map(({ agent, connection, verb, fixed }) => ({ agent, connection, verb, fixed, ...covered(db, connection, verb) }));
/** Every live grant of one agent, with what it covers: what comes back with the agent, or with whoever it is told to know. */
export const agentServiceGrants = (db: DataDatabase, agent: string) => liveGrants(db, eq(serviceGrants.agent, agent)).map(({ id: _id, ...row }) => ({ ...row, ...covered(db, row.connection, row.verb) }));
/** Every live grant a member is within: their own, their projects', and every one where they are an owner. */
export function memberServiceGrants(db: DataDatabase, member: string) {
  const owner = db.select({ role: members.role }).from(members).where(eq(members.id, member)).get()?.role === 'owner';
  const theirs = new Set(db.select({ project: projectMembers.project }).from(projectMembers).where(eq(projectMembers.member, member)).all().map(row => row.project));
  return liveGrants(db, undefined).filter(row => owner || row.toKind === 'member' && row.member === member || row.toKind === 'project' && theirs.has(row.project!))
    .map(({ id: _id, ...row }) => ({ ...row, ...covered(db, row.connection, row.verb) }));
}
/** Every live grant an outside account is within once an agent knows it: its own, and those of projects that list it. */
export function outsideServiceGrants(db: DataDatabase, who: { platform: string; workspace: string; user: string }) {
  const theirs = new Set(db.select({ project: projectOutsidePeople.project }).from(projectOutsidePeople)
    .where(and(eq(projectOutsidePeople.platform, who.platform), eq(projectOutsidePeople.workspace, who.workspace), eq(projectOutsidePeople.user, who.user))).all().map(row => row.project));
  return liveGrants(db, undefined).filter(row => row.toKind === 'project' ? theirs.has(row.project!) : row.toKind === 'outside' && row.platform === who.platform && row.workspace === who.workspace && row.user === who.user)
    .map(({ id: _id, ...row }) => ({ ...row, ...covered(db, row.connection, row.verb) }));
}
export const serviceBefore = (db: DataDatabase, value: Change) => rows(db, value, '', () => '').state;
/** Why Allow would refuse this card, read without changing anything. */
export function serviceRefusal(value: Change, state: ReturnType<typeof serviceBefore>): string | undefined {
  if (value.change === 'serviceConnection') {
    if (!('grants' in state)) return undefined;
    if (!value.input.define) return state.connection?.state === 'active' ? undefined : 'there is no such connection in use';
    // The address is the one the broker would call, written as it is called: nothing for a reader to normalize in their head.
    const origin = (() => { try { const given = value.input.define.baseUrl, url = new URL(given); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && (url.href === given || url.href === given + '/'); } catch { return false; } })();
    if (!origin) return 'a connection calls an https address with nothing but a host and a path';
    const aliases = new Set(Object.keys(value.input.define.secrets));
    for (const [name, next] of Object.entries(value.input.define.verbs))
      for (const template of Object.values(next.headers ?? {}))
        for (const [, alias] of template.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) if (!aliases.has(alias)) return 'verb ' + name + ' names a credential, ' + alias + ', that the connection does not hold';
    return undefined;
  }
  if (!('on' in state)) return undefined;
  if (!value.input.grant) return state.on ? undefined : 'there is no such grant';
  if (!state.agentLive) return 'the agent is not in use';
  if (state.connection !== 'active') return 'there is no such connection in use';
  if (!state.verb) return 'the connection has no verb called ' + value.input.verb;
  // A fixed part the verb uses nowhere would make a grant that every call refuses.
  const shape = 'covers' in state ? state.covers?.[0]?.shape : undefined;
  if (shape?.kind === 'http') for (const key of Object.keys(value.input.fixed))
    if (!shape.path.includes('{' + key + '}') && !Object.hasOwn(shape.query ?? {}, key)) return 'the verb has no part called ' + key + ' for the grant to fix';
  const recipient = recipientRefusal(state);
  if (recipient) return recipient.cause === 'project' ? 'the project is not in use' : recipient.cause === 'member' ? 'that person is not a member of the household now'
    : recipient.cause === 'linked' ? 'this account is linked to ' + recipient.member + '. Name the member instead' : 'an owner has not placed this account with the agent';
  if (state.on) return 'that is how it already is';
  return undefined;
}
export function applyServiceChange(db: DataDatabase, value: Change, by: string, now: () => string) {
  const { state, apply } = rows(db, value, by, now), refusal = serviceRefusal(value, state);
  if (refusal) throw new OperationError(refusal === 'that is how it already is' ? 'conflict' : 'invalid', 'This cannot be allowed: ' + refusal + '.');
  apply();
}
/** What the owner reads above the sealed details: the exact shape the card would approve. */
export function serviceReview(value: Change, before: unknown): string {
  const lines = [serviceQuestion(value) + '.'];
  if (value.change === 'serviceGrant') {
    lines.push(value.input.grant ? 'Whoever is within that reach may have ' + value.input.agent + ' call it for them, and nobody else.' : 'Calls under it are refused from the next one.');
    const held = before as { calls?: { baseUrl: string | null } | null; covers?: { name: string; writes: boolean; shape: ServiceVerbShape }[] };
    if (value.input.grant && held.calls) lines.push('Calls go to ' + held.calls.baseUrl + '.');
    for (const row of value.input.grant ? held.covers ?? [] : []) if (row.shape.kind === 'http') lines.push(row.name + ': ' + row.shape.method + ' ' + row.shape.path + (row.writes ? ', writes' : ', reads') + '.');
    return lines.join('\n');
  }
  const was = before as ReturnType<typeof serviceBefore> & { verbs?: { name: string }[]; grants?: number };
  const withdrawn = ((before as { withdraws?: unknown[] }).withdraws ?? []).length;
  if (!value.input.define) { lines.push('Every verb on it is refused from the next call, and its ' + withdrawn + ' live grants are withdrawn.'); return lines.join('\n'); }
  const { baseUrl, secrets, verbs } = value.input.define;
  const held = Object.entries(secrets).map(([alias, name]) => name + ' as ' + alias);
  lines.push('Calls go to ' + baseUrl + '.', held.length ? 'Loom adds these credentials itself: ' + held.join(', ') + '.' : 'It holds no credential.');
  for (const [name, next] of Object.entries(verbs)) {
    const taken = verbInputs(next), sent = verbHeaders(next);
    lines.push(name + ': ' + next.method + ' ' + next.path + (next.writes ? ', writes' : ', reads') + (taken.length ? ', takes ' + taken.join(', ') : '') + (sent.length ? ', sends ' + sent.join('; ') : '') + '.');
  }
  const dropped = (was.verbs ?? []).map(row => row.name).filter(name => !Object.hasOwn(verbs, name));
  if (dropped.length) lines.push('Removed, with their grants: ' + dropped.join(', ') + '.');
  if (withdrawn) lines.push('Withdraws ' + withdrawn + ' live grants on what it changes. Each is granted again by its own card.');
  return lines.join('\n');
}
