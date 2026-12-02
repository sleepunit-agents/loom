import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { createDataSchema } from './core/data/database.js';
import { agentPeople, agents, bridgePeople, members, projectMembers, projectOutsidePeople, projects, serviceConnections, serviceGrants, serviceVerbs } from './core/data/schema.js';
import { serviceReach, type ServiceAskerRef } from './shared-service-reach.js';

const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });
const at = '2026-12-02T16:00:00Z';
const slack = (user: string): ServiceAskerRef => ({ kind: 'outside', id: JSON.stringify(['slack', 'T1', user]) });
const owner: ServiceAskerRef = { kind: 'member', id: 'jonathan' }, amelia: ServiceAskerRef = { kind: 'member', id: 'amelia' };
function fixture() {
  const client = new Database(':memory:'); clean.push(() => client.close());
  const db = createDataSchema(client);
  db.insert(members).values([{ id: 'jonathan', role: 'owner', joinedAt: at }, { id: 'amelia', role: 'member', joinedAt: at }]).run();
  db.insert(agents).values([{ id: 'art', about: '', markBg: '', markFg: '', faceShape: 'pebble', faceEyes: 'dot' }, { id: 'mark', about: '', markBg: '', markFg: '', faceShape: 'pebble', faceEyes: 'dot' }]).run();
  db.insert(projects).values([{ id: 'et-livonia', name: 'ET Livonia' }, { id: 'boyle', name: 'Boyle' }]).run();
  db.insert(projectOutsidePeople).values([
    { project: 'et-livonia', platform: 'slack', workspace: 'T1', user: 'loren' },
    { project: 'boyle', platform: 'slack', workspace: 'T1', user: 'dana' },
    { project: 'et-livonia', platform: 'slack', workspace: 'T1', user: 'both' }, { project: 'boyle', platform: 'slack', workspace: 'T1', user: 'both' }]).run();
  // Each guest is placed with art. Nobody is placed with mark.
  for (const user of ['loren', 'dana', 'both']) db.insert(agentPeople).values({ agent: 'art', person: slack(user).id, tier: 2 }).run();
  db.insert(serviceConnections).values({ id: 'pond-read', kind: 'http', baseUrl: 'https://pond.example', secrets: { TOKEN: 'pond-read' }, approvedBy: 'jonathan', approvedAt: at }).run();
  const verb = { connection: 'pond-read', description: '', shape: { kind: 'http' as const, method: 'GET' as const, path: '/api/status' }, approvedBy: 'jonathan', approvedAt: at };
  db.insert(serviceVerbs).values([{ ...verb, name: 'status' }, { ...verb, name: 'alerts' }]).run();
  const grant = { connection: 'pond-read', agent: 'art', approvedBy: 'jonathan', approvedAt: at };
  db.insert(serviceGrants).values([
    { ...grant, id: 'g-livonia', verb: 'status', toKind: 'project', project: 'et-livonia', fixed: { deployment: 'et-livonia' } },
    { ...grant, id: 'g-boyle', verb: 'status', toKind: 'project', project: 'boyle', fixed: { deployment: 'boyle' } }]).run();
  const ask = (askers: ServiceAskerRef[], more: Partial<Parameters<typeof serviceReach>[1]> = {}) =>
    serviceReach(db, { agent: 'art', connection: 'pond-read', verb: 'status', askers, ...more });
  return { db, ask, grant };
}

it('allows a roster member the deployment their project is granted, and fixes it from the grant', () => {
  const { ask } = fixture();
  expect(ask([slack('loren')])).toEqual({ allowed: true, grant: 'g-livonia', fixed: { deployment: 'et-livonia' } });
  expect(ask([slack('dana')])).toEqual({ allowed: true, grant: 'g-boyle', fixed: { deployment: 'boyle' } });
});

it('refuses each condition alone: the connection, the verb, an asker, the agent\'s grant, and the asker\'s reach', () => {
  const { db, ask } = fixture();
  expect(ask([slack('loren')], { connection: 'github' })).toEqual({ allowed: false, reason: 'connection' });
  expect(ask([slack('loren')], { verb: 'delete' })).toEqual({ allowed: false, reason: 'verb' });
  expect(ask([])).toEqual({ allowed: false, reason: 'no-asker' });
  // The verb exists and nobody granted it to this agent, or the grants are another agent's.
  expect(ask([slack('loren')], { verb: 'alerts' })).toEqual({ allowed: false, reason: 'agent' });
  expect(ask([slack('loren')], { agent: 'mark' })).toEqual({ allowed: false, reason: 'agent' });
  // Off the roster, an unreadable identity, and a job loom started for itself.
  for (const asker of [slack('stranger'), { kind: 'outside' as const, id: 'not json' }, { kind: 'loom' as const, id: 'review' }])
    expect(ask([asker])).toEqual({ allowed: false, reason: 'asker', asker });
  db.update(serviceConnections).set({ state: 'retired' }).run();
  expect(ask([slack('loren')])).toEqual({ allowed: false, reason: 'connection' });
});

it('refuses the next call once a grant is revoked, a project is retired, or the account is linked to a member', () => {
  const { db, ask } = fixture();
  db.update(serviceGrants).set({ revokedAt: at }).where(eq(serviceGrants.id, 'g-boyle')).run();
  expect(ask([slack('dana')])).toEqual({ allowed: false, reason: 'asker', asker: slack('dana') });
  db.update(projects).set({ retiredAt: at }).where(eq(projects.id, 'et-livonia')).run();
  expect(ask([slack('loren')])).toEqual({ allowed: false, reason: 'asker', asker: slack('loren') });
  db.update(projects).set({ retiredAt: null }).run();
  expect(ask([slack('loren')])).toMatchObject({ allowed: true });
  db.insert(bridgePeople).values({ platform: 'slack', workspace: 'T1', user: 'loren', member: 'amelia' }).run();
  expect(ask([slack('loren')])).toEqual({ allowed: false, reason: 'asker', asker: slack('loren') });
});

it('binds a call to every asker: two guests of different deployments share no reach, and one without reach refuses it', () => {
  const { ask } = fixture();
  expect(ask([slack('loren'), slack('dana')])).toEqual({ allowed: false, reason: 'intersection' });
  expect(ask([slack('loren'), slack('both')])).toEqual({ allowed: true, grant: 'g-livonia', fixed: { deployment: 'et-livonia' } });
  // An owner in the room widens nothing for the guest, and the guest's presence narrows the owner.
  expect(ask([owner, slack('loren')])).toEqual({ allowed: true, grant: 'g-livonia', fixed: { deployment: 'et-livonia' } });
  expect(ask([owner, slack('stranger')])).toEqual({ allowed: false, reason: 'asker', asker: slack('stranger') });
});

it('gives a guest no reach through an agent that does not know them, and none once that agent\'s placement is removed', () => {
  const { db, ask, grant } = fixture();
  // mark holds the same grant to the same project; loren is on its roster and was placed with art alone.
  db.insert(serviceGrants).values({ ...grant, id: 'g-mark', agent: 'mark', verb: 'status', toKind: 'project', project: 'et-livonia', fixed: { deployment: 'et-livonia' } }).run();
  expect(ask([slack('loren')], { agent: 'mark' })).toEqual({ allowed: false, reason: 'asker', asker: slack('loren') });
  // A direct grant does not stand in for the placement either.
  db.insert(serviceGrants).values({ ...grant, id: 'g-direct', agent: 'mark', verb: 'status', toKind: 'outside', platform: 'slack', workspace: 'T1', user: 'loren', fixed: { deployment: 'et-livonia' } }).run();
  expect(ask([slack('loren')], { agent: 'mark' })).toEqual({ allowed: false, reason: 'asker', asker: slack('loren') });
  expect(ask([slack('loren')])).toMatchObject({ allowed: true });
  db.delete(agentPeople).where(eq(agentPeople.person, slack('loren').id)).run();
  expect(ask([slack('loren')])).toEqual({ allowed: false, reason: 'asker', asker: slack('loren') });
});

it('holds a member who started the work to their own reach: a guest\'s grant does not serve them, nor one member\'s another', () => {
  const { db, ask, grant } = fixture();
  // The guest holds the deployment and the member who started the job does not.
  expect(ask([amelia, slack('loren')])).toEqual({ allowed: false, reason: 'asker', asker: amelia });
  expect(ask([slack('loren'), amelia])).toEqual({ allowed: false, reason: 'asker', asker: amelia });
  // Two members: each needs the grant. Lee has it directly and amelia has nothing.
  db.insert(members).values({ id: 'lee', role: 'member', joinedAt: at }).run();
  db.insert(serviceGrants).values({ ...grant, id: 'g-lee', verb: 'status', toKind: 'member', member: 'lee', fixed: { deployment: 'et-livonia' } }).run();
  expect(ask([{ kind: 'member', id: 'lee' }])).toMatchObject({ allowed: true, grant: 'g-lee' });
  expect(ask([{ kind: 'member', id: 'lee' }, amelia])).toEqual({ allowed: false, reason: 'asker', asker: amelia });
});

it('asks which deployment when the askers share more than one, and takes only one within their reach', () => {
  const { ask } = fixture();
  expect(ask([slack('both')])).toEqual({ allowed: false, reason: 'ambiguous' });
  expect(ask([owner])).toEqual({ allowed: false, reason: 'ambiguous' });
  expect(ask([slack('both')], { fixed: { deployment: 'boyle' } })).toEqual({ allowed: true, grant: 'g-boyle', fixed: { deployment: 'boyle' } });
  // Naming a deployment outside the asker's reach reads the same as one that does not exist.
  expect(ask([slack('loren')], { fixed: { deployment: 'boyle' } })).toEqual({ allowed: false, reason: 'intersection' });
  expect(ask([slack('loren')], { fixed: { deployment: 'nowhere' } })).toEqual({ allowed: false, reason: 'intersection' });
});

it('gives a member reach through their own grant or their project, and a grant of every verb covers each one', () => {
  const { db, ask, grant } = fixture();
  expect(ask([amelia])).toEqual({ allowed: false, reason: 'asker', asker: amelia });
  db.insert(projectMembers).values({ project: 'boyle', member: 'amelia' } as typeof projectMembers.$inferInsert).run();
  expect(ask([amelia])).toEqual({ allowed: true, grant: 'g-boyle', fixed: { deployment: 'boyle' } });
  db.insert(serviceGrants).values({ ...grant, id: 'g-all', verb: null, toKind: 'member', member: 'amelia', fixed: { deployment: 'lab' } }).run();
  expect(ask([amelia], { verb: 'alerts' })).toEqual({ allowed: true, grant: 'g-all', fixed: { deployment: 'lab' } });
  db.update(members).set({ removedAt: at }).where(eq(members.id, 'amelia')).run();
  expect(ask([amelia], { verb: 'alerts' })).toEqual({ allowed: false, reason: 'asker', asker: amelia });
});

it('carries a project grant to the project it is merged into: that roster reaches it, and the removed project\'s guests do not', async () => {
  const { db, ask } = fixture();
  const { sharedProjects } = await import('./shared-projects.js');
  expect(ask([slack('dana')], { fixed: { deployment: 'et-livonia' } })).toEqual({ allowed: false, reason: 'intersection' });
  sharedProjects(db).merge({ from: 'et-livonia', into: 'boyle' });
  expect(db.select({ project: serviceGrants.project }).from(serviceGrants).where(eq(serviceGrants.id, 'g-livonia')).get()).toEqual({ project: 'boyle' });
  // dana is on boyle and now shares both deployments; loren was a guest of the removed project alone.
  expect(ask([slack('dana')], { fixed: { deployment: 'et-livonia' } })).toEqual({ allowed: true, grant: 'g-livonia', fixed: { deployment: 'et-livonia' } });
  expect(ask([slack('loren')])).toEqual({ allowed: false, reason: 'asker', asker: slack('loren') });
});
