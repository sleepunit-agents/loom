/** Loom's broker for service calls (docs/specs/acting-as-the-asker.md, rules 1, 3, 4, 6 and 7).
 *
 * A running job names a connection and a verb. Loom works out who the call is bound to, decides whether it lies
 * within every asker's reach, and only then makes the request itself: the credential is read from the secret
 * holder here, added to the outgoing request here, and never reaches the job, its body or the model. Every call
 * writes one `service_uses` row naming every asker, with no argument and no answer kept.
 *
 * HTTP verbs on a shared credential only. A program verb, a linked account and a verb that names the asker's
 * own email are refused until they are built. */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { conversationBodyScope } from './core/conversations/body-scope.js';
import type { DataDatabase } from './core/data/database.js';
import { serviceConnections, serviceGrants, serviceUses, serviceVerbs, type ServiceAsker, type ServiceFixed, type ServiceInput, type ServiceVerbShape } from './core/data/schema.js';
import { OperationError, type Operations } from './core/operations/index.js';
import { secretValueSize } from './pieces/secrets/input.js';
import type { SecretValueSource } from './pieces/secrets/role.js';
import { looksLikeCredential } from './runtime/fixed-program.js';
import { serviceAskers } from './shared-service-askers.js';
import { serviceReach, type ServiceRefusal } from './shared-service-reach.js';

/** One answer is read whole or not at all. */
export const SERVICE_ANSWER_BYTES = 256 * 1024, SERVICE_CALL_MS = 15_000;
const name = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._-]*$/);
const value = z.union([z.string().max(2000), z.number().int().safe(), z.boolean()]);
export const serviceCallInput = z.object({ connection: name, verb: name, input: z.record(z.string().max(60), value).optional(),
  fixed: z.record(z.string().max(60), z.string().max(200)).optional() }).strict();
const answer = z.union([z.object({ refusal: z.string() }), z.object({ status: z.number().int(), body: z.string() })]);
type Call = z.infer<typeof serviceCallInput>;
type Prepared = { use?: string; result: z.infer<typeof answer> };

/** What an asker hears when a call is refused: what was asked and why, never "can't" (rule 1). */
function refusalWords(call: Call, refusal: ServiceRefusal | { reason: 'unbound' }): string {
  const what = `${call.verb} on ${call.connection}`;
  switch (refusal.reason) {
    case 'connection': return `Refused ${what}: no service connection of that name is set up.`;
    case 'verb': return `Refused ${what}: the connection has no verb of that name.`;
    case 'agent': return `Refused ${what}: no owner has granted this agent that verb.`;
    case 'no-asker': case 'unbound': return `Refused ${what}: loom cannot name everyone this job is acting for, so nothing is done on its word.`;
    case 'asker': return `Refused ${what}: it is outside the reach of ${refusal.asker.kind === 'loom' ? 'a job loom started for itself' : 'one of the people this job is acting for'}. An owner can grant it.`;
    case 'intersection': return `Refused ${what}: the people this job is acting for share no grant of it${call.fixed ? ' for those fixed parts' : ''}.`;
    case 'ambiguous': return `Refused ${what}: more than one grant applies. Name which with "fixed" (for example the deployment).`;
  }
}

const typed = (kind: ServiceInput['type'], given: unknown) => kind === 'string' ? typeof given === 'string' : kind === 'integer' ? typeof given === 'number' : typeof given === 'boolean';
/** The request a verb's approved shape makes of these inputs and the grant's fixed parts, or why it makes none. */
export function serviceRequest(baseUrl: string, shape: Extract<ServiceVerbShape, { kind: 'http' }>, fixed: ServiceFixed, input: Record<string, string | number | boolean>):
  { url: URL; body?: string } | { invalid: string } {
  const groups = { params: shape.params ?? {}, query: shape.query ?? {}, body: shape.body ?? {} };
  const declared = new Map(Object.entries(groups).flatMap(([group, fields]) => Object.entries(fields).map(([key, field]) => [key, { group, field }] as const)));
  for (const [key, given] of Object.entries(input)) {
    const known = declared.get(key);
    // A part the grant fixes is the owner's, and is never taken from the caller.
    if (Object.hasOwn(fixed, key)) return { invalid: `"${key}" is fixed by the grant and cannot be given` };
    if (!known) return { invalid: `"${key}" is not an input of this verb` };
    if (!typed(known.field.type, given)) return { invalid: `"${key}" must be a ${known.field.type}` };
  }
  for (const [key, { field }] of declared) if (!field.optional && !Object.hasOwn(input, key) && !Object.hasOwn(fixed, key)) return { invalid: `"${key}" is required` };
  const used = new Set<string>();
  let missing: string | undefined;
  const path = shape.path.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_whole, key: string) => {
    const part = Object.hasOwn(fixed, key) ? fixed[key] : groups.params[key] && Object.hasOwn(input, key) ? String(input[key]) : undefined;
    if (part === undefined || part === '' || part === '.' || part === '..') { missing ??= key; return ''; }
    used.add(key);
    return encodeURIComponent(part);
  });
  if (missing) return { invalid: `the path needs "${missing}"` };
  // Every part the grant fixes must bind this request. One the verb never uses would bound nothing.
  const loose = Object.keys(fixed).find(key => !used.has(key));
  if (loose) return { invalid: `the grant fixes "${loose}", which this verb does not use` };
  let base: URL, url: URL;
  try { base = new URL(baseUrl); url = new URL(base.pathname.replace(/\/$/, '') + path, base.origin); } catch { return { invalid: 'the connection address is not usable' }; }
  const local = base.hostname === 'localhost' || base.hostname === '127.0.0.1';
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) return { invalid: 'the connection address is not https' };
  if (url.origin !== base.origin || base.username || base.password || !path.startsWith('/')) return { invalid: 'the verb leaves its connection' };
  for (const key of Object.keys(groups.query)) if (Object.hasOwn(input, key)) url.searchParams.set(key, String(input[key]));
  const sent = Object.fromEntries(Object.keys(groups.body).filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
  return { url, ...(Object.keys(sent).length && { body: JSON.stringify(sent) }) };
}

export function registerServiceCalls(operations: Operations, db: DataDatabase, now: () => string, body: ReturnType<typeof conversationBodyScope>,
  options: { source?: SecretValueSource; request?: typeof fetch } = {}) {
  // A call loom was making when it stopped never finished.
  db.update(serviceUses).set({ outcome: 'failed' }).where(eq(serviceUses.outcome, 'authorized')).run();
  const secret = async (key: string) => {
    if (!options.source) throw Error('No holder');
    const bytes = await options.source.read(key);
    try {
      if (!(bytes instanceof Uint8Array) || !secretValueSize(bytes.byteLength) || bytes.includes(0)) throw Error('Unusable');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } finally { bytes.fill(0); }
  };
  const decide = (work: NonNullable<ReturnType<typeof body>>, call: Call) => {
    const binding = serviceAskers(db, work.job);
    if (!binding.bound) return { askers: [] as ServiceAsker[], refusal: refusalWords(call, { reason: 'unbound' }) };
    const reach = serviceReach(db, { agent: work.job.agent, connection: call.connection, verb: call.verb, askers: binding.askers, fixed: call.fixed });
    return reach.allowed ? { askers: binding.askers, reach } : { askers: binding.askers, refusal: refusalWords(call, reach) };
  };
  /** What this job may call now: each verb the agent holds that lies within the reach of everyone it acts for,
   * with the fixed parts it may be called for. Asked again whenever the job wants to know; nothing is promised. */
  operations.register({ name: 'service.verbs', doors: ['http'], input: z.object({}).strict(), output: z.array(z.unknown()),
    may: viewer => !!body(viewer),
    run(ctx) {
      const work = body(ctx.viewer);
      if (!work) throw new OperationError('denied', 'Current conversation body required');
      const binding = serviceAskers(db, work.job);
      if (!binding.bound) return [];
      const held = db.select().from(serviceGrants).where(and(eq(serviceGrants.agent, work.job.agent), isNull(serviceGrants.revokedAt))).all();
      return db.select().from(serviceVerbs).all().flatMap(verb => {
        const fixed = held.filter(grant => grant.connection === verb.connection && (grant.verb === null || grant.verb === verb.name))
          .filter(grant => serviceReach(db, { agent: work.job.agent, connection: verb.connection, verb: verb.name, askers: binding.askers, fixed: grant.fixed }).allowed)
          .map(grant => grant.fixed);
        if (!fixed.length || verb.shape.kind !== 'http') return [];
        const { params, query, body: sent } = verb.shape;
        return [{ connection: verb.connection, verb: verb.name, description: verb.description, writes: verb.writes, input: { ...params, ...query, ...sent },
          fixed: [...new Map(fixed.map(parts => [JSON.stringify(parts), parts])).values()] }];
      });
    } });
  operations.register({ name: 'service.call', doors: ['http'], input: serviceCallInput, output: answer,
    may: viewer => !!body(viewer),
    async prepare(call, { viewer, signal }): Promise<Prepared> {
      const work = body(viewer);
      if (!work) throw new OperationError('denied', 'Current conversation body required');
      const use = randomUUID(), decided = decide(work, call);
      const record = (outcome: typeof serviceUses.$inferInsert.outcome, refusal?: string, grantId?: string) => db.insert(serviceUses).values({ id: use, at: now(),
        agent: work.job.agent, job: work.job.id, conversation: work.job.conversation, connection: call.connection, verb: call.verb, grantId, askers: decided.askers, outcome, refusal }).run();
      const refuse = (words: string, reason: string, grantId?: string): Prepared => { record('refused', reason, grantId); return { result: { refusal: words } }; };
      if (!decided.reach) return refuse(decided.refusal, decided.refusal);
      const { grant, fixed } = decided.reach;
      const connection = db.select().from(serviceConnections).where(eq(serviceConnections.id, call.connection)).get()!;
      const shape = db.select({ shape: serviceVerbs.shape, writes: serviceVerbs.writes }).from(serviceVerbs)
        .where(and(eq(serviceVerbs.connection, call.connection), eq(serviceVerbs.name, call.verb))).get()!;
      const what = `${call.verb} on ${call.connection}`;
      if (connection.kind !== 'http' || shape.shape.kind !== 'http' || !connection.baseUrl) return refuse(`Refused ${what}: loom runs HTTP verbs only so far.`, 'not http', grant);
      if (shape.shape.askerEmail) return refuse(`Refused ${what}: verbs about the asker's own account are not built yet.`, 'asker email', grant);
      if (!shape.writes && shape.shape.method !== 'GET') return refuse(`Refused ${what}: the verb is approved as a read and does not use GET.`, 'read that writes', grant);
      const request = serviceRequest(connection.baseUrl, shape.shape, fixed, call.input ?? {});
      if ('invalid' in request) return refuse(`Refused ${what}: ${request.invalid}.`, request.invalid, grant);
      const secrets: Record<string, string> = Object.create(null);
      try { for (const [alias, key] of Object.entries(connection.secrets)) secrets[alias] = await secret(key); }
      catch { return refuse(`Refused ${what}: its credential is unavailable. An owner can set it.`, 'credential unavailable', grant); }
      const headers: Record<string, string> = { accept: 'application/json', ...(request.body && { 'content-type': 'application/json' }) };
      for (const [header, template] of Object.entries(shape.shape.headers ?? {})) {
        let unknown = false;
        headers[header] = template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_whole, alias: string) => { if (!Object.hasOwn(secrets, alias)) unknown = true; return secrets[alias] ?? ''; });
        if (unknown) return refuse(`Refused ${what}: the verb names a credential its connection does not hold.`, 'unknown alias', grant);
      }
      // The people and the grant are read again after the credential: either may have changed while it was fetched.
      const again = decide(work, call);
      if (!again.reach || again.reach.grant !== grant || JSON.stringify(again.askers) !== JSON.stringify(decided.askers)) return refuse(again.refusal ?? `Refused ${what}: who this job acts for changed. Ask again.`, 'changed', grant);
      record('authorized', undefined, grant);
      const finish = (outcome: 'ran' | 'failed', result: z.infer<typeof answer>): Prepared => {
        db.update(serviceUses).set({ outcome }).where(and(eq(serviceUses.id, use), eq(serviceUses.outcome, 'authorized'))).run();
        return { use, result };
      };
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await (options.request ?? fetch)(request.url, { method: shape.shape.method, headers, body: request.body, redirect: 'error',
          signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(SERVICE_CALL_MS)]) });
        reader = response.body?.getReader();
        const chunks: Buffer[] = []; let size = 0;
        for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
          size += part.value.byteLength;
          if (size > SERVICE_ANSWER_BYTES) return finish('failed', { refusal: `${what} answered with more than loom reads in one answer. Ask for less.` });
          chunks.push(Buffer.from(part.value));
        }
        const text = Buffer.concat(chunks).toString('utf8');
        // The same check a kit's result crosses: an answer that carries a credential is withheld whole (rule 4).
        if (looksLikeCredential(text, Object.values(secrets))) return finish('failed', { refusal: `${what} answered with something that looks like a credential, so the answer is withheld.` });
        return finish(response.ok ? 'ran' : 'failed', { status: response.status, body: text });
      } catch { return finish('failed', { refusal: `${what} did not answer.` }); }
      finally { try { void reader?.cancel().catch(() => {}); } catch { /* already closed */ } }
    },
    run(_ctx, _call, prepared) {
      if (!prepared) throw new OperationError('unavailable', 'A service call requires an asynchronous request');
      return (prepared as Prepared).result;
    } });
}
