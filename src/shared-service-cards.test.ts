/** A service connection exists, and a verb is callable, only by an owner's card (docs/specs/acting-as-the-asker.md, rule 2). */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { FakeClock } from './core/clock.js';
import { createDataSchema } from './core/data/database.js';
import { agentPeople, agents, approvals, conversations, members, projectMembers, projectOutsidePeople, projects, serviceConnections, serviceGrants, serviceVerbs, tokens } from './core/data/schema.js';
import { sharedRoot } from './shared-root.js';
import { serviceReach } from './shared-service-reach.js';

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); });
const credentials = { sam: 'a'.repeat(64), lee: 'b'.repeat(64), art: 'c'.repeat(64) };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const visual = { about: 'Fixture agent', markBg: '#000000', markFg: '#ffffff', faceShape: 'pebble' as const, faceEyes: 'dot' as const };
const loren = { platform: 'slack' as const, workspace: 'T1', user: 'loren' }, guest = JSON.stringify(['slack', 'T1', 'loren']);
const pondRead = { id: 'pond-read', define: { baseUrl: 'https://pond.example/api', secrets: { TOKEN: 'pond-read-token' }, verbs: {
  status: { description: 'How a deployment is doing', writes: false, method: 'GET', path: '/deployments/{deployment}/status', headers: { authorization: 'Bearer {TOKEN}' } },
  station: { description: 'One station', writes: false, method: 'GET', path: '/deployments/{deployment}/stations/{station}', params: { station: { type: 'string', description: 'Station id' } } } } } };

function fixture() {
  const client = new Database(':memory:'); clean.push(() => { client.close(); });
  const clock = new FakeClock(), at = new Date(clock.now()).toISOString(), db = createDataSchema(client, () => new Date(clock.now()).toISOString());
  db.insert(members).values([{ id: 'sam', role: 'owner', joinedAt: at }, { id: 'lee', role: 'member', joinedAt: at }]).run();
  db.insert(agents).values({ id: 'art', ...visual }).run();
  db.insert(projects).values({ id: 'et-livonia', name: 'ET Livonia' }).run();
  db.insert(projectOutsidePeople).values({ project: 'et-livonia', ...loren }).run();
  db.insert(agentPeople).values({ agent: 'art', person: guest, tier: 2 }).run();
  for (const member of ['sam', 'lee'] as const) db.insert(tokens).values({ fingerprint: hash(credentials[member]), label: member, kind: 'owner', member, createdAt: at }).run();
  db.insert(tokens).values({ fingerprint: hash(credentials.art), label: 'Art', kind: 'agent', agent: 'art', createdAt: at }).run();
  const root = sharedRoot({ db, clock, originAllowed: () => true, reportError: () => {} }); clean.push(() => root.close());
  let seq = 0;
  const call = async (path: string, input: unknown, actor: keyof typeof credentials) => {
    const response = await root.http.request('http://loom/api/' + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credentials[actor] }, body: JSON.stringify({ input, id: 'r' + (++seq) }) });
    return (await response.json()) as { ok?: boolean; message?: string; value?: { id: string; state?: string; summary?: string; problem?: string | null } };
  };
  const propose = async (change: string, input: unknown) => (await call('household/propose', { change, input, why: 'Fixture' }, 'art')).value!.id;
  const allow = (id: string) => call('approvals/answer', { id, answer: 'allow', confirm: true }, 'sam');
  const reach = () => serviceReach(db, { agent: 'art', connection: 'pond-read', verb: 'status', askers: [{ kind: 'outside', id: guest }] });
  return { db, root, call, propose, allow, reach };
}

it('makes nothing callable until an owner allows the card, which shows the exact shape it approves', async () => {
  const f = fixture(), connection = await f.propose('serviceConnection', pondRead);
  expect(f.db.select().from(serviceConnections).all()).toEqual([]);
  expect(f.db.select().from(approvals).where(eq(approvals.id, connection)).get()).toMatchObject({ ask: 'Set up service connection pond-read?', state: 'pending' });
  const shown = (await f.call('household/proposal', { id: connection }, 'sam')).value!;
  expect(shown.summary).toContain('Calls go to https://pond.example/api.');
  expect(shown.summary).toContain('Loom adds these credentials itself: pond-read-token as TOKEN.');
  expect(shown.summary).toContain('station: GET /deployments/{deployment}/stations/{station}, reads, takes station (path, string).');
  expect(shown.summary).toContain('status: GET /deployments/{deployment}/status, reads, sends authorization: Bearer {TOKEN}.');
  // An agent's own Allow is no owner's.
  expect((await f.call('approvals/answer', { id: connection, answer: 'allow', confirm: true }, 'art')).ok).not.toBe(true);
  expect((await f.allow(connection)).ok).toBe(true);
  expect(f.db.select({ id: serviceConnections.id, baseUrl: serviceConnections.baseUrl, secrets: serviceConnections.secrets, approvedBy: serviceConnections.approvedBy }).from(serviceConnections).all())
    .toEqual([{ id: 'pond-read', baseUrl: 'https://pond.example/api', secrets: { TOKEN: 'pond-read-token' }, approvedBy: 'sam' }]);
  expect(f.db.select({ name: serviceVerbs.name, shape: serviceVerbs.shape }).from(serviceVerbs).all().find(row => row.name === 'status'))
    .toEqual({ name: 'status', shape: { kind: 'http', method: 'GET', path: '/deployments/{deployment}/status', headers: { authorization: 'Bearer {TOKEN}' } } });
  // The connection alone gives nobody anything: a grant is its own card.
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  const input = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  const grant = await f.propose('serviceGrant', input);
  expect(f.db.select().from(approvals).where(eq(approvals.id, grant)).get()).toMatchObject({ ask: 'Grant art status on pond-read to project et-livonia, fixed to deployment=et-livonia?' });
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  expect((await f.allow(grant)).ok).toBe(true);
  expect(f.reach()).toMatchObject({ allowed: true, fixed: { deployment: 'et-livonia' } });
  // Withdrawn by its own card, it refuses the next call and the record of it is kept.
  expect((await f.allow(await f.propose('serviceGrant', { ...input, grant: false }))).ok).toBe(true);
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  expect(f.db.select().from(serviceGrants).all()).toHaveLength(1);
});

it('changes a verb only by a new card, and tells the owner why a card cannot be allowed', async () => {
  const f = fixture();
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  const grant = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  // A new path is proposed: the old shape is the one in force until the card is allowed.
  const moved = { ...pondRead, define: { ...pondRead.define, verbs: { status: { ...pondRead.define.verbs.status, path: '/v2/deployments/{deployment}/status' } } } };
  const change = await f.propose('serviceConnection', moved), path = () => (f.db.select({ shape: serviceVerbs.shape }).from(serviceVerbs).where(eq(serviceVerbs.name, 'status')).get()!.shape as { path: string }).path;
  expect(path()).toBe('/deployments/{deployment}/status');
  expect((await f.call('household/proposal', { id: change }, 'sam')).value!.summary).toContain('Removed, with their grants: station.');
  expect((await f.allow(change)).ok).toBe(true);
  expect(path()).toBe('/v2/deployments/{deployment}/status');
  expect(f.db.select({ name: serviceVerbs.name }).from(serviceVerbs).all()).toEqual([{ name: 'status' }]);
  expect(f.reach()).toMatchObject({ allowed: true });
  // What cannot be allowed is said to the owner in a line, and Allow refuses it.
  const blocked = async (change: string, input: unknown, why: string) => {
    const id = await f.propose(change, input);
    expect((await f.call('household/proposal', { id }, 'sam')).value!.problem).toBe('This cannot be allowed: ' + why + '.');
    expect((await f.allow(id)).ok).not.toBe(true);
    expect((await f.call('approvals/answer', { id, answer: 'deny' }, 'sam')).ok).toBe(true);
  };
  await blocked('serviceGrant', { ...grant, verb: 'purge' }, 'the connection has no verb called purge');
  await blocked('serviceGrant', { ...grant, to: { platform: 'slack', workspace: 'T1', user: 'stranger' } }, 'an owner has not placed this account with the agent');
  await blocked('serviceGrant', grant, 'that is how it already is');
  await blocked('serviceConnection', { ...moved, define: { ...moved.define, baseUrl: 'http://pond.example' } }, 'a connection calls an https address with nothing but a host and a path');
  await blocked('serviceConnection', { ...moved, define: { ...moved.define, secrets: {} } }, 'verb status names a credential, TOKEN, that the connection does not hold');
  // A read that would not use GET is not a card at all.
  expect((await f.call('household/propose', { change: 'serviceConnection', input: { ...moved, define: { ...moved.define, verbs: { purge: { description: '', writes: false, method: 'DELETE', path: '/x' } } } }, why: 'Fixture' }, 'art')).ok).not.toBe(true);
  // Nor is a GET that would send a body.
  expect((await f.call('household/propose', { change: 'serviceConnection', input: { ...moved, define: { ...moved.define, verbs: { look: { description: '', writes: false, method: 'GET', path: '/x', body: { note: { type: 'string', description: '' } } } } } }, why: 'Fixture' }, 'art')).ok).not.toBe(true);
  // Retired, every verb on it is refused from the next call.
  expect((await f.allow(await f.propose('serviceConnection', { id: 'pond-read', define: null }))).ok).toBe(true);
  expect(f.reach()).toEqual({ allowed: false, reason: 'connection' });
});

it('lets an owner file a connection card, and asks again when what a waiting grant covers has changed', async () => {
  const f = fixture();
  // An owner sets a connection up themselves: the card is filed and theirs to allow.
  const own = (await f.call('household/propose', { change: 'serviceConnection', input: pondRead, why: 'Fixture' }, 'sam')).value!.id;
  expect((await f.allow(own)).ok).toBe(true);
  const input = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  const grant = await f.propose('serviceGrant', input);
  expect((await f.call('household/proposal', { id: grant }, 'sam')).value!.summary).toContain('status: GET /deployments/{deployment}/status, reads.');
  // The verb is changed while the grant waits: the grant is not allowed on the old reading.
  const moved = { ...pondRead, define: { ...pondRead.define, verbs: { ...pondRead.define.verbs, status: { ...pondRead.define.verbs.status, path: '/everything/{deployment}' } } } };
  expect((await f.allow(await f.propose('serviceConnection', moved))).ok).toBe(true);
  expect(await f.allow(grant)).toMatchObject({ ok: false, message: 'This has changed since the card was filed. Open the updated card to review it.' });
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  // So is a grant whose project gained a person while it waited.
  expect((await f.call('approvals/answer', { id: grant, answer: 'deny' }, 'sam')).ok).toBe(true);
  const second = await f.propose('serviceGrant', input);
  f.db.insert(projectMembers).values({ project: 'et-livonia', member: 'lee' }).run();
  expect((await f.allow(second)).ok).not.toBe(true);
  // A denied card leaves nothing callable.
  expect((await f.call('approvals/answer', { id: second, answer: 'deny' }, 'sam')).ok).toBe(true);
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
});

it('asks an owner before a project that holds a service grant gains a person, whatever standing rule there is', async () => {
  const f = fixture(), joined = () => f.db.select({ member: projectMembers.member }).from(projectMembers).where(eq(projectMembers.project, 'et-livonia')).all().map(row => row.member);
  // Asked in an owner's own conversation: a card with a known person behind it, which a standing rule may answer.
  const at = new Date().toISOString();
  f.db.insert(conversations).values({ id: 'cv-sam', agent: 'art', member: 'sam', venue: 'loom', place: 'th', label: 'Sam', startedAt: at, lastAt: at, turnCount: 0 }).run();
  const roster = async (members: string[]) => ({ value: f.root.writes.run(() => f.root.services.setup.propose('art', { change: 'project', input: { id: 'et-livonia', name: 'ET Livonia', members, agents: ['art'], repositories: [] }, why: 'Fixture' },
    { conversation: 'cv-sam', member: 'sam', project: null })).value as { id: string; state: string } });
  f.root.writes.run(() => f.root.services.setup.rule({ kind: 'setting', scope: '*', person: '', tier: 'do' }, 'sam'));
  // With no service grant on the project, the standing rule makes the change.
  expect((await roster(['sam'])).value).toMatchObject({ state: 'used' });
  expect(joined()).toEqual(['sam']);
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  const grant = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  // A card that would add someone is filed first, and the grant is allowed while it waits.
  f.root.writes.run(() => f.root.services.setup.rule({ kind: 'setting', scope: '*', person: '', tier: null }, 'sam'));
  const early = (await roster(['lee', 'sam'])).value!;
  expect(early).toMatchObject({ state: 'pending' });
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  expect(await f.allow(early.id)).toMatchObject({ ok: false, message: 'This has changed since the card was filed. Open the updated card to review it.' });
  expect((await f.call('approvals/answer', { id: early.id, answer: 'deny' }, 'sam')).ok).toBe(true);
  // With the grant in place the same change waits for an owner under the standing rule, and nobody is added until Allow.
  f.root.writes.run(() => f.root.services.setup.rule({ kind: 'setting', scope: '*', person: '', tier: 'do' }, 'sam'));
  const asked = (await roster(['lee', 'sam'])).value!;
  expect(asked).toMatchObject({ state: 'pending' });
  expect(joined()).toEqual(['sam']);
  const lee = () => serviceReach(f.db, { agent: 'art', connection: 'pond-read', verb: 'status', askers: [{ kind: 'member', id: 'lee' }] });
  expect(lee()).toMatchObject({ allowed: false });
  expect((await f.allow(asked.id)).ok).toBe(true);
  expect(lee()).toMatchObject({ allowed: true });
});

it('shows the owner, on the card they answer, where a grant calls and every request it covers', async () => {
  const f = fixture();
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  const id = await f.propose('serviceGrant', { connection: 'pond-read', verb: null, agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true });
  const card = ((await f.call('household/proposalPreview', { id }, 'sam')).value as unknown as { card: { title: string; facts: { label: string; value: string }[] } }).card;
  const lines = card.facts.map(fact => fact.label + ': ' + fact.value);
  expect(card.title).toBe('Let Art call every verb on pond-read for everyone on the et-livonia project');
  for (const line of ['Calls go to: https://pond.example/api', 'Fixed deployment: et-livonia', 'Covers: station: GET /deployments/{deployment}/stations/{station}, reads', 'Takes: station (path, string)',
    'Covers: status: GET /deployments/{deployment}/status, reads', 'Sends: authorization: Bearer {TOKEN}']) expect(lines).toContain(line);
});
