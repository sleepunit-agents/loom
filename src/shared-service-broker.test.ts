import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { bodyFixture } from '../test/fixtures/conversation-body.js';
import * as s from './core/data/schema.js';
import type { Operations } from './core/operations/index.js';
import { applyServiceChange } from './shared-service-cards.js';
import { registerServiceCalls, serviceRequest, SERVICE_ANSWER_BYTES } from './shared-service-broker.js';

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); });
const at = '2026-12-02T16:00:00Z', token = 'pond-token-4f9a1c77d2';
type Sent = { url: string; method?: string; headers: Record<string, string>; body?: unknown };

/** A member's own conversation with art, a pond connection with one grant to that member, and the broker's one
 * operation with the network and the secret holder stood in for. */
async function fixture(answer: () => Response = () => Response.json({ stations: 3 })) {
  const f = await bodyFixture(clean), db = f.db, sent: Sent[] = [];
  db.update(s.members).set({ role: 'member' }).where(eq(s.members.id, 'alice')).run();
  const owner = db.select({ id: s.members.id }).from(s.members).where(eq(s.members.role, 'owner')).get()?.id
    ?? (db.insert(s.members).values({ id: 'olive', role: 'owner', joinedAt: at }).run(), 'olive');
  const approved = { approvedBy: owner, approvedAt: at };
  db.insert(s.serviceConnections).values({ id: 'pond-read', kind: 'http', baseUrl: 'https://pond.example/api', secrets: { TOKEN: 'pond-read-token' }, ...approved }).run();
  db.insert(s.serviceVerbs).values([
    { connection: 'pond-read', name: 'station', description: '', ...approved, shape: { kind: 'http', method: 'GET', path: '/deployments/{deployment}/stations/{station}',
      params: { station: { type: 'string', description: 'Station id' } }, query: { hours: { type: 'integer', description: 'Hours back', optional: true } }, headers: { authorization: 'Bearer {TOKEN}' } } },
    { connection: 'pond-read', name: 'purge', description: '', ...approved, shape: { kind: 'http', method: 'DELETE', path: '/deployments/{deployment}' } },
  ]).run();
  db.insert(s.serviceGrants).values({ id: 'g-alice', connection: 'pond-read', verb: null, agent: 'art', toKind: 'member', member: 'alice', fixed: { deployment: 'et-livonia' }, ...approved }).run();
  const job = db.select().from(s.jobs).get()!;
  let held: string | undefined = token, bound = true, reading = () => {};
  const registered = new Map<string, Parameters<Operations['register']>[0]>();
  registerServiceCalls({ register: (operation: Parameters<Operations['register']>[0]) => { registered.set(operation.name, operation); } } as unknown as Operations,
    db, () => at, (() => bound ? { job, cv: { id: job.conversation } } : undefined) as never, {
      source: { read: async () => { reading(); if (!held) throw Error('gone'); return new TextEncoder().encode(held); } },
      request: (async (url: URL, init: RequestInit) => { sent.push({ url: String(url), method: init.method, headers: init.headers as Record<string, string>, body: init.body }); return answer(); }) as never,
    });
  const operation = registered.get('service.call')!;
  const call = async (input: Record<string, unknown>) => {
    const prepared = await operation.prepare!(input as never, { viewer: { kind: 'agent', id: 'art' }, signal: new AbortController().signal } as never);
    return operation.run({} as never, input as never, prepared) as { refusal?: string; status?: number; body?: string };
  };
  const uses = () => db.select().from(s.serviceUses).all().map(({ id: _id, ...row }) => row);
  const verbs = () => (registered.get('service.verbs')!.run({ viewer: { kind: 'agent', id: 'art' } } as never, {} as never, undefined) as { verb: string }[]).map(row => row.verb);
  return { db, job, sent, call, uses, verbs, drop: () => { held = undefined; }, whileReading: (fn: () => void) => { reading = fn; }, unbind: () => { bound = false; } };
}

it('makes the approved request itself, with the grant\'s fixed part and the credential, and keeps one audit row with no argument or answer', async () => {
  const f = await fixture();
  const result = await f.call({ connection: 'pond-read', verb: 'station', input: { station: 'S 1/a', hours: 6 } });
  expect(result).toEqual({ status: 200, body: '{"stations":3}' });
  expect(f.sent).toEqual([{ url: 'https://pond.example/api/deployments/et-livonia/stations/S%201%2Fa?hours=6', method: 'GET', body: undefined,
    headers: { accept: 'application/json', authorization: 'Bearer ' + token } }]);
  expect(f.uses()).toEqual([{ at, agent: 'art', job: f.job.id, conversation: f.job.conversation, connection: 'pond-read', verb: 'station', grantId: 'g-alice', linked: false,
    askers: [{ kind: 'member', id: 'alice', boundBy: 'joined', ref: f.job.conversation }], outcome: 'ran', refusal: null }]);
  expect(JSON.stringify([result, f.uses()])).not.toContain(token);
});

it('refuses before any request, in words that say what was asked and why, and records each refusal', async () => {
  const f = await fixture();
  const said = async (input: Record<string, unknown>) => (await f.call({ connection: 'pond-read', verb: 'station', ...input })).refusal;
  // What the job is told it may call is what a call would make: the verb that writes is not offered.
  expect(f.verbs()).toEqual(['station']);
  expect(await said({ verb: 'nothing', input: {} })).toMatch(/Refused nothing on pond-read: the connection has no verb of that name/);
  // The deployment is the owner's: it comes from the grant, and a caller who gives one is refused.
  expect(await said({ input: { station: 'S1', deployment: 'boyle' } })).toMatch(/"deployment" is fixed by the grant/);
  expect(await said({ input: { station: 'S1', token: 'x' } })).toMatch(/"token" is not an input/);
  expect(await said({ input: { station: 7 } })).toMatch(/"station" must be a string/);
  expect(await said({ input: {} })).toMatch(/"station" is required/);
  expect(await said({ input: { station: '..' } })).toMatch(/the path is not usable/);
  expect(await said({ input: { station: '\ud800' } })).toMatch(/"station" must be a string/);
  // Nothing is written yet, whatever the verb's card says.
  expect(await said({ verb: 'purge' })).toMatch(/reading calls only/);
  // Where the one asker has linked their own account, the shared credential does not stand in for it.
  f.db.insert(s.serviceLinks).values({ id: 'l1', connection: 'pond-read', personKind: 'member', person: 'alice', secret: 'alice-pond', scopes: [], linkedAt: at }).run();
  expect(await said({ input: { station: 'S1' } })).toMatch(/linked their own account/);
  expect(f.verbs()).toEqual([]);
  f.db.delete(s.serviceLinks).run();
  f.db.update(s.serviceGrants).set({ revokedAt: at }).run();
  expect(await said({ input: { station: 'S1' } })).toMatch(/no owner has granted this agent that verb/);
  expect(f.sent).toEqual([]);
  expect(f.uses().map(row => row.outcome)).toEqual(Array(10).fill('refused'));
  expect(f.uses().every(row => row.refusal && row.askers.length === 1)).toBe(true);
  // The audit keeps loom's own word for the reason, never the caller's text.
  expect(f.uses().map(row => row.refusal)).toEqual(['verb', 'fixed-input', 'unknown-input', 'input-type', 'missing-input', 'path', 'input-type', 'writes', 'linked account', 'agent']);
});

it('withholds a call it cannot credential, an answer that carries the credential, and one too long to read', async () => {
  const leaking = await fixture(() => new Response(`{"echo":"${token}"}`));
  expect((await leaking.call({ connection: 'pond-read', verb: 'station', input: { station: 'S1' } })).refusal).toMatch(/looks like a credential/);
  expect(leaking.uses().map(row => row.outcome)).toEqual(['failed']);
  const long = await fixture(() => new Response('x'.repeat(SERVICE_ANSWER_BYTES + 1)));
  expect((await long.call({ connection: 'pond-read', verb: 'station', input: { station: 'S1' } })).refusal).toMatch(/more than loom reads/);
  const down = await fixture(() => new Response('{"error":"no such station"}', { status: 404 }));
  expect(await down.call({ connection: 'pond-read', verb: 'station', input: { station: 'S1' } })).toEqual({ status: 404, body: '{"error":"no such station"}' });
  expect(down.uses().map(row => row.outcome)).toEqual(['failed']);
  down.drop();
  expect((await down.call({ connection: 'pond-read', verb: 'station', input: { station: 'S1' } })).refusal).toMatch(/credential is unavailable/);
  expect(down.sent).toHaveLength(1);
});

it('sends nothing when the job, the grant or the verb changed while the credential was read', async () => {
  const call = { connection: 'pond-read', verb: 'station', input: { station: 'S1' } };
  // The same grant now fixes another deployment: the request built for the old one is not sent.
  const moved = await fixture();
  moved.whileReading(() => { moved.db.update(s.serviceGrants).set({ fixed: { deployment: 'boyle' } }).run(); });
  expect((await moved.call(call)).refusal).toMatch(/changed while loom was preparing/);
  const ended = await fixture();
  ended.whileReading(() => ended.unbind());
  expect((await ended.call(call)).refusal).toMatch(/changed while loom was preparing/);
  const reshaped = await fixture();
  reshaped.whileReading(() => { reshaped.db.update(s.serviceVerbs).set({ shape: { kind: 'http', method: 'GET', path: '/elsewhere/{deployment}/{station}', params: { station: { type: 'string', description: '' } } } }).where(eq(s.serviceVerbs.name, 'station')).run(); });
  expect((await reshaped.call(call)).refusal).toMatch(/changed while loom was preparing/);
  // The asker links their own account while the credential is read: the shared one is not used for them.
  const linking = await fixture();
  linking.whileReading(() => { linking.db.insert(s.serviceLinks).values({ id: 'l1', connection: 'pond-read', personKind: 'member', person: 'alice', secret: 'alice-pond', scopes: [], linkedAt: at }).onConflictDoNothing().run(); });
  expect((await linking.call(call)).refusal).toMatch(/linked their own account/);
  expect(linking.sent).toEqual([]);
  expect(linking.uses().map(row => [row.outcome, row.refusal])).toEqual([['refused', 'linked account']]);
  for (const f of [moved, ended, reshaped]) { expect(f.sent).toEqual([]); expect(f.uses().map(row => [row.outcome, row.refusal])).toEqual([['refused', 'changed']]); }
});

it('offers and makes a call only between a card\'s Allow and its withdrawal', async () => {
  const f = await fixture(), owner = f.db.select({ id: s.members.id }).from(s.members).where(eq(s.members.role, 'owner')).get()!.id;
  f.db.delete(s.serviceGrants).run();
  const call = { connection: 'pond-read', verb: 'station', input: { station: 'S1' } };
  const grant = { connection: 'pond-read', verb: 'station', agent: 'art', to: { member: 'alice' }, fixed: { deployment: 'et-livonia' }, grant: true };
  // A grant card that is filed and never allowed changes nothing: the job is offered nothing and a call is refused.
  expect(f.verbs()).toEqual([]);
  expect((await f.call(call)).refusal).toMatch(/no owner has granted this agent that verb/);
  // Allowed, the same card's change is what both operations read.
  applyServiceChange(f.db, { change: 'serviceGrant', input: grant }, owner, () => at);
  expect(f.verbs()).toEqual(['station']);
  expect(await f.call(call)).toMatchObject({ status: 200 });
  // Withdrawn by its card, it is offered and made no longer.
  applyServiceChange(f.db, { change: 'serviceGrant', input: { ...grant, grant: false } }, owner, () => at);
  expect(f.verbs()).toEqual([]);
  expect((await f.call(call)).refusal).toMatch(/no owner has granted this agent that verb/);
  expect(f.sent).toHaveLength(1);
  // A verb its connection's card leaves out is neither offered nor made, whatever grant names it.
  applyServiceChange(f.db, { change: 'serviceGrant', input: grant }, owner, () => at);
  f.db.update(s.serviceVerbs).set({ removedAt: at }).where(eq(s.serviceVerbs.name, 'station')).run();
  expect(f.verbs()).toEqual([]);
  expect((await f.call(call)).refusal).toMatch(/no verb of that name/);
});

it('builds no request that leaves its connection or leaves a fixed part unused', () => {
  const shape = { kind: 'http' as const, method: 'GET' as const, path: '/status' };
  expect(serviceRequest('https://pond.example', shape, { deployment: 'et-livonia' }, {})).toEqual({ invalid: 'the grant fixes "deployment", which this verb does not use', code: 'unused-fixed' });
  // A service that takes the fixed part as a query field gets it from the grant, never from the caller.
  const asked = { ...shape, path: '/api/stations', query: { project: { type: 'string' as const, description: '' } } };
  expect(serviceRequest('https://pond.example', asked, { project: 'et-livonia' }, {})).toEqual({ url: new URL('https://pond.example/api/stations?project=et-livonia') });
  expect(serviceRequest('https://pond.example', asked, { project: 'et-livonia' }, { project: 'boyle' })).toMatchObject({ code: 'fixed-input' });
  expect(serviceRequest('https://pond.example', asked, {}, {})).toMatchObject({ code: 'missing-input' });
  expect(serviceRequest('http://pond.example', shape, {}, {})).toEqual({ invalid: 'the connection address is not https', code: 'address' });
  expect(serviceRequest('https://pond.example', { ...shape, path: '//evil.example/x' }, {}, {})).toMatchObject({ code: 'leaves-connection' });
  // Text beside a part cannot finish a dot segment, which the address would normalize into dropping the fixed part before it.
  const beside = { ...shape, path: '/deployments/{deployment}/.{part}/status', params: { part: { type: 'string' as const, description: '' } } };
  expect(serviceRequest('https://pond.example', beside, { deployment: 'et-livonia' }, { part: '.' })).toMatchObject({ code: 'path' });
  expect(serviceRequest('https://pond.example', beside, { deployment: 'et-livonia' }, { part: 'x' })).toMatchObject({ url: new URL('https://pond.example/deployments/et-livonia/.x/status') });
  expect(serviceRequest('https://pond.example', { ...shape, path: '/deployments/{deployment}/%2e%2e/status' }, { deployment: 'et-livonia' }, {})).toMatchObject({ code: 'path' });
  expect(serviceRequest('https://pond.example/base/', { ...shape, method: 'POST', body: { note: { type: 'string', description: '' } } }, {}, { note: 'hi' }))
    .toEqual({ url: new URL('https://pond.example/base/status'), body: '{"note":"hi"}' });
});
