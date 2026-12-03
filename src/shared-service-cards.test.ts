/** A service connection exists, and a verb is callable, only by an owner's card (docs/specs/acting-as-the-asker.md, rule 2). */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { FakeClock } from './core/clock.js';
import { createDataSchema } from './core/data/database.js';
import { agentPeople, agents, approvals, conversations, members, projectMembers, projectOutsidePeople, projects, serviceConnections, serviceGrants, serviceUses, serviceVerbs, tokens } from './core/data/schema.js';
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
  // The verb left out is marked removed and its row kept; nothing can be granted on it.
  expect(f.db.select({ name: serviceVerbs.name, removed: serviceVerbs.removedAt }).from(serviceVerbs).orderBy(serviceVerbs.name).all()).toEqual([{ name: 'station', removed: expect.any(String) }, { name: 'status', removed: null }]);
  // The grant was for the request its owner read. The changed verb is granted again by its own card, and the old grant's record is kept.
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  expect(f.db.select({ revoked: serviceGrants.revokedAt }).from(serviceGrants).all()).toEqual([{ revoked: expect.any(String) }]);
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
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

it('shows the owner, on the card they answer, where a grant calls and the request it covers', async () => {
  const f = fixture();
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  // There is no every-verb grant: a card approves one request an owner has read.
  const grant = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  expect((await f.call('household/propose', { change: 'serviceGrant', input: { ...grant, verb: null }, why: 'Fixture' }, 'art')).ok).not.toBe(true);
  const id = await f.propose('serviceGrant', grant);
  const card = ((await f.call('household/proposalPreview', { id }, 'sam')).value as unknown as { card: { title: string; exact: string; facts: { label: string; value: string }[] } }).card;
  const lines = card.facts.map(fact => fact.label + ': ' + fact.value);
  expect(card.title).toBe('Let Art call status on pond-read for everyone on the et-livonia project');
  for (const line of ['Calls go to: https://pond.example/api', 'Fixed deployment: et-livonia', 'Covers: status: GET /deployments/{deployment}/status, reads', 'Sends: authorization: Bearer {TOKEN}']) expect(lines).toContain(line);
  expect(lines.filter(line => line.startsWith('Covers: '))).toHaveLength(1);
  expect(card.exact).toContain('/deployments/{deployment}/status');
});

it('reviews again any waiting card whose service access changed underneath it', async () => {
  const f = fixture(), stale = { ok: false, message: 'This has changed since the card was filed. Open the updated card to review it.' };
  const deny = (id: string) => f.call('approvals/answer', { id, answer: 'deny' }, 'sam');
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  const grant = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' } as object, fixed: { deployment: 'et-livonia' }, grant: true };
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  const moved = { ...pondRead, define: { ...pondRead.define, verbs: { ...pondRead.define.verbs, status: { ...pondRead.define.verbs.status, path: '/v2/{deployment}/status' } } } };
  // The same definition filed again, its inputs written in another order, changes nothing and withdraws nothing.
  const reordered = { ...pondRead, define: { ...pondRead.define, secrets: { ...pondRead.define.secrets }, verbs: { station: { ...pondRead.define.verbs.station }, status: { headers: pondRead.define.verbs.status.headers, path: pondRead.define.verbs.status.path, method: 'GET', writes: false, description: pondRead.define.verbs.status.description } } } };
  expect((await f.allow(await f.propose('serviceConnection', reordered))).ok).toBe(true);
  expect(f.reach()).toMatchObject({ allowed: true });
  // A change to another verb leaves this verb's grant alone.
  expect((await f.allow(await f.propose('serviceConnection', { ...pondRead, define: { ...pondRead.define, verbs: { ...pondRead.define.verbs, station: { ...pondRead.define.verbs.station, description: 'One station, newly worded' } } } }))).ok).toBe(true);
  expect(f.reach()).toMatchObject({ allowed: true });
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  // A definition change names the grants it withdraws. One recipient's grant is swapped for another's while it waits: the card is stale.
  const change = await f.propose('serviceConnection', moved);
  const facts = ((await f.call('household/proposalPreview', { id: change }, 'sam')).value as unknown as { card: { facts: { label: string; value: string }[] } }).card.facts;
  expect(facts).toContainEqual({ label: 'Grant this withdraws', value: 'Art: status for project et-livonia' });
  expect((await f.allow(await f.propose('serviceGrant', { ...grant, grant: false }))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceGrant', { ...grant, to: { member: 'lee' } }))).ok).toBe(true);
  expect(await f.allow(change)).toMatchObject(stale);
  await deny(change);
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  // A roster card waits while the verb the project's grant covers changes: the change withdraws the grant, and the roster card is reviewed again.
  const roster = await f.propose('project', { id: 'et-livonia', name: 'ET Livonia', members: ['lee'], agents: ['art'], repositories: [] });
  expect((await f.allow(await f.propose('serviceConnection', moved))).ok).toBe(true);
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  expect(await f.allow(roster)).toMatchObject(stale);
  await deny(roster);
  // A new address or a retirement withdraws every grant, so a connection brought back elsewhere serves nobody until granted again.
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceConnection', { id: 'pond-read', define: null }))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceConnection', { ...moved, define: { ...moved.define, baseUrl: 'https://elsewhere.example' } }))).ok).toBe(true);
  expect(f.reach()).toEqual({ allowed: false, reason: 'agent' });
  // A merge is refused while either project holds a live grant.
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  f.db.insert(projects).values({ id: 'boyle', name: 'Boyle' }).run();
  const merge = await f.propose('projectMerge', { from: 'boyle', into: 'et-livonia' });
  expect(await f.allow(merge)).toMatchObject({ ok: false, message: 'Withdraw the service grants on both projects before merging them' });
});

it('asks an owner, and shows the grants that follow, before an account is placed with an agent or anyone is brought back', async () => {
  const f = fixture(), at = new Date().toISOString();
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceGrant', { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true }))).ok).toBe(true);
  f.db.insert(conversations).values({ id: 'cv-sam', agent: 'art', member: 'sam', venue: 'loom', place: 'th', label: 'Sam', startedAt: at, lastAt: at, turnCount: 0 }).run();
  f.root.writes.run(() => f.root.services.setup.rule({ kind: 'setting', scope: '*', person: '', tier: 'do' }, 'sam'));
  const ask = (change: string, input: unknown) => f.root.writes.run(() => f.root.services.setup.propose('art', { change, input, why: 'Fixture' }, { conversation: 'cv-sam', member: 'sam', project: null })).value as { id: string; state: string };
  const exact = async (id: string) => ((await f.call('household/proposalPreview', { id }, 'sam')).value as unknown as { card: { exact: string } }).card.exact;
  // loren is on the project's roster and not yet known to art: placing them is what brings the grant within reach.
  f.db.delete(agentPeople).run();
  expect(f.reach()).toMatchObject({ allowed: false });
  const placed = await f.propose('colleague', { agent: 'art', ...loren, tier: 2 });
  expect(await exact(placed)).toContain('/deployments/{deployment}/status');
  // A grant allowed while that card waits makes it stale.
  expect((await f.allow(await f.propose('serviceGrant', { connection: 'pond-read', verb: 'station', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true }))).ok).toBe(true);
  expect((await f.allow(placed)).message).toContain('changed since');
  // Nor does a standing rule change whom the agent knows while it holds a grant: the card waits, and says which listed account is within which grant.
  const policy = ask('bodyPolicy', { agent: 'art', people: [{ ...loren, tier: 2 }], deniedTools: [] });
  expect(policy).toMatchObject({ state: 'pending' });
  expect(f.reach()).toMatchObject({ allowed: false });
  const told = JSON.parse(await exact(policy.id)) as { reachedBy: { user: string; grants: { verb: string }[] }[] };
  expect(told.reachedBy).toEqual([expect.objectContaining({ user: 'loren', grants: [expect.objectContaining({ verb: 'station' }), expect.objectContaining({ verb: 'status' })] })]);
  // The account leaves the project's roster while that card waits: what the card said is no longer so, and it is reviewed again.
  f.db.delete(projectOutsidePeople).run();
  expect((await f.allow(policy.id)).message).toContain('changed since');
  // A removed agent with a grant is not brought back by a standing rule either.
  f.db.insert(agents).values({ id: 'mark', ...visual }).run();
  f.db.insert(serviceGrants).values({ id: 'g-mark', connection: 'pond-read', verb: 'status', agent: 'mark', toKind: 'member', member: 'sam', fixed: {}, approvedBy: 'sam', approvedAt: at }).run();
  f.db.update(agents).set({ removedAt: at }).where(eq(agents.id, 'mark')).run();
  expect(ask('restore', { of: 'agent', id: 'mark' })).toMatchObject({ state: 'pending' });
  // A removed member with a grant of their own is not brought back by a standing rule.
  expect((await f.allow(await f.propose('serviceGrant', { connection: 'pond-read', verb: 'status', agent: 'art', to: { member: 'lee' }, fixed: { deployment: 'et-livonia' }, grant: true }))).ok).toBe(true);
  f.db.update(members).set({ removedAt: at }).where(eq(members.id, 'lee')).run();
  const back = ask('restore', { of: 'member', id: 'lee' });
  expect(back).toMatchObject({ state: 'pending' });
  expect(await exact(back.id)).toContain('pond-read');
});

it('holds a connection to what its card can show in full', async () => {
  const f = fixture(), names = Array.from({ length: 10 }, (_unused, index) => 'verb-' + String(index).padStart(2, '0'));
  const long = Object.fromEntries(Array.from({ length: 20 }, (_unused, index) => ['q' + index, { type: 'string', description: 'x'.repeat(300), optional: true }]));
  const verbs = Object.fromEntries(names.map(name => [name, { description: '', writes: false, method: 'GET', path: '/deployments/{deployment}/' + name, query: long }]));
  // No more verbs than the card lists, no input name twice, and no header that says where a request goes.
  const refused = async (define: object) => expect((await f.call('household/propose', { change: 'serviceConnection', input: { id: 'wide', define: { baseUrl: 'https://wide.example', secrets: {}, verbs, ...define } }, why: 'Fixture' }, 'art')).ok).not.toBe(true);
  await refused({ verbs: { ...verbs, extra: verbs['verb-00'] } });
  await refused({ verbs: { twice: { ...verbs['verb-00'], params: { x: { type: 'string', description: '' } }, query: { x: { type: 'string', description: '' } } } } });
  await refused({ verbs: { hosted: { ...verbs['verb-00'], headers: { Host: 'elsewhere.example' } } } });
  // The largest connection there can be is shown whole: every verb in the facts, and every one in the exact details, unclipped.
  const id = await f.propose('serviceConnection', { id: 'wide', define: { baseUrl: 'https://wide.example', secrets: {}, verbs } });
  const card = ((await f.call('household/proposalPreview', { id }, 'sam')).value as unknown as { card: { exact: string; facts: { label: string; value: string }[] } }).card;
  for (const name of names) {
    expect(card.exact, name).toContain('/deployments/{deployment}/' + name);
    expect(card.facts.some(fact => fact.label === 'Verb' && fact.value.startsWith(name + ': GET')), name).toBe(true);
  }
  expect(card.exact).not.toContain('Display clipped');
});

it('withdraws a live grant when its address, its credential or its verb goes, and keeps every record', async () => {
  const grant = { connection: 'pond-read', verb: 'station', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  const station = (f: ReturnType<typeof fixture>) => serviceReach(f.db, { agent: 'art', connection: 'pond-read', verb: 'station', askers: [{ kind: 'outside', id: guest }] });
  const cases: [string, object][] = [
    ['a new address', { ...pondRead.define, baseUrl: 'https://pond.example/v2' }],
    ['a credential under another secret', { ...pondRead.define, secrets: { TOKEN: 'another-token' } }],
    ['the verb left out', { ...pondRead.define, verbs: { status: pondRead.define.verbs.status } }],
  ];
  for (const [what, define] of cases) {
    const f = fixture();
    expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
    expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
    expect(station(f), what).toMatchObject({ allowed: true });
    // A call was made under the grant: its use names the grant.
    const made = f.db.select().from(serviceGrants).get()!.id;
    f.db.$client.pragma('foreign_keys = OFF');
    f.db.insert(serviceUses).values({ id: 'u1', at: new Date().toISOString(), agent: 'art', job: 'j1', connection: 'pond-read', verb: 'station', grantId: made, askers: [], outcome: 'ran' }).run();
    f.db.$client.pragma('foreign_keys = ON');
    expect((await f.allow(await f.propose('serviceConnection', { id: 'pond-read', define }))).ok, what).toBe(true);
    expect(station(f), what).toMatchObject({ allowed: false });
    expect(f.db.select({ grant: serviceUses.grantId }).from(serviceUses).get(), what).toEqual({ grant: made });
    // The grant is withdrawn, not erased: a use that names it can still say who it was for.
    const kept = f.db.select().from(serviceGrants).all();
    expect(kept, what).toEqual([expect.objectContaining({ id: made, project: 'et-livonia', fixed: { deployment: 'et-livonia' }, revokedAt: expect.any(String) })]);
  }
});

it('does not let an old withdrawal end a grant made after it was filed', async () => {
  const f = fixture(), grant = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  const withdrawal = await f.propose('serviceGrant', { ...grant, grant: false });
  // The verb is changed, which withdraws the grant, and the changed verb is granted to the same people.
  const moved = { ...pondRead, define: { ...pondRead.define, verbs: { ...pondRead.define.verbs, status: { ...pondRead.define.verbs.status, path: '/v2/{deployment}/status' } } } };
  expect((await f.allow(await f.propose('serviceConnection', moved))).ok).toBe(true);
  // A grant whose fixed part the verb uses nowhere is refused before Allow, in words.
  const typo = await f.propose('serviceGrant', { ...grant, fixed: { deploymnet: 'et-livonia' } });
  expect((await f.call('household/proposal', { id: typo }, 'sam')).value!.problem).toBe('This cannot be allowed: the verb has no part called deploymnet for the grant to fix.');
  expect((await f.allow(typo)).ok).not.toBe(true);
  // While the withdrawal waits no second card for the same grant is filed.
  expect(await f.call('household/propose', { change: 'serviceGrant', input: grant, why: 'Fixture' }, 'art')).toMatchObject({ ok: false, message: 'A card for this is already waiting for an answer' });
  // Were another grant to stand in its place all the same, the withdrawal names the grant it was filed against, and is reviewed again.
  f.db.insert(serviceGrants).values({ id: 'g-new', connection: 'pond-read', verb: 'status', agent: 'art', toKind: 'project', project: 'et-livonia', fixed: { deployment: 'et-livonia' }, approvedBy: 'sam', approvedAt: new Date().toISOString() }).run();
  expect((await f.allow(withdrawal)).message).toContain('changed since');
  expect(f.reach()).toMatchObject({ allowed: true });
});

it('reviews a retirement again when a grant it would end was replaced while it waited', async () => {
  const f = fixture(), grant = { connection: 'pond-read', verb: 'status', agent: 'art', to: { project: 'et-livonia' }, fixed: { deployment: 'et-livonia' }, grant: true };
  expect((await f.allow(await f.propose('serviceConnection', pondRead))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  const retire = await f.propose('serviceConnection', { id: 'pond-read', define: null });
  // The same access is withdrawn and granted again: every field the card shows is as it was, and the grant is another.
  expect((await f.allow(await f.propose('serviceGrant', { ...grant, grant: false }))).ok).toBe(true);
  expect((await f.allow(await f.propose('serviceGrant', grant))).ok).toBe(true);
  expect((await f.allow(retire)).message).toContain('changed since');
  expect(f.reach()).toMatchObject({ allowed: true });
});
