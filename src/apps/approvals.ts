import { approvalWatchId, stopApprovalWatch } from '../core/conversations/wakes.js';
import {shellCommandRecord} from './shell-command-record.js';
import {sameCommandForm,shellRequestRecord,automaticAllowance,lastApprovalAnswer,lastChangeAnswer,loopStopRecord} from './approval-answer.js';
import { parseMergeTarget } from './merge-target.js';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DataDatabase } from '../core/data/database.js';
import { approvals, approvalRecord, approvalNotices, triggers } from '../core/data/schema.js';
import { Conversations, lateMailWaits } from '../core/conversations/index.js';
import { householdOwners } from '../shared-sharing.js';

export type Approval = typeof approvals.$inferSelect;
/** What a card's `asked_from` says when it was filed from no conversation, by an agent's terminal credential. */
export const ASKED_FROM_TERMINAL = 'terminal';
const request = z.object({
  kind: z.enum(approvals.kind.enumValues), target: z.string().trim().min(1),
  what: z.string().trim().min(1), why: z.string().trim().min(1), agent: z.string().min(1),
  askedFrom: z.string().min(1), actingFor: z.string().min(1), project: z.string().min(1).nullable().default(null),
  member: z.string().min(1).nullable().default(null), conversation: z.string().min(1).nullable().default(null),
  minutes: z.number().int().positive().default(30), ask: z.string().trim().min(1),
  ifYes: z.string().trim().min(1), ifNo: z.string().trim().min(1), details: z.string().default(''),
  operation: z.string().min(1).nullable().default(null), changeSummary: z.string().trim().min(1).nullable().default(null),
});
export type ApprovalRequest = z.input<typeof request>;
/** These handlers are synchronous database operations on the same connection.
 * They must perform no network, filesystem or other outside side effects. A
 * producer names a prepared operation and includes its exact before/after on
 * the card. Unknown operations are refused; no shell text is ever executed.
 */
export type ApprovedOperations = ReadonlyMap<string, (approval: Approval, review?: string) => void>;

/** Trusted application interface. Authenticated person/agent checks belong at
 * the external door; this service still binds a spend to agent, kind and target.
 */
export function approvalService(db: DataDatabase, operations: ApprovedOperations = new Map(), now: () => string = () => new Date().toISOString()) {
  const mail = new Conversations(db, now, lateMailWaits);
  const answer = (row: Approval, member: string, allowed: boolean, reason?: string) => {
    const scope=mail.answerScope(row.conversation,row.agent,{project:row.project,member:row.member})??{project:row.project,member:row.member};
    const questions = mail.resolve('approval', row.id, allowed ? 'Allowed' : 'Denied');
    // One answer returns to the asking agent, even if several owners saw it.
    // A later denial of an allowance is a new event, not a replay of its answer.
    // For a watched card only the one-shot wake may admit a turn. Keep all receipts readable,
    // including a revocation after the wake fired or an answer after its member stopped it.
    const watched = db.select({ id: triggers.id }).from(triggers).where(eq(triggers.id, approvalWatchId(row.id))).get();
    mail.send({ toKind: 'agent', to: row.agent, conversation: row.conversation,
      source: questions.length ? 'answer' : 'approval', sourceId: questions[0]?.id ?? `${row.id}:denied`,
      fromKind: 'person', fromId: member, words: [allowed ? 'Allow' : 'Deny', row.ask, allowed ? row.ifYes : row.ifNo, ...(reason ? [reason] : [])].join('\n'),
      ...scope, agent: row.agent, ...(watched && reason ? { why: reason } : {}), refs: [row.id, ...questions.map(q => q.id)] }, watched ? 'done' : 'waiting');
  };
  const get = (id: string) => {
    const row = db.select().from(approvals).where(eq(approvals.id, id)).get();
    if (!row) throw new Error('Approval not found');
    return row;
  };
  const record = (row: Approval, event: typeof approvalRecord.$inferInsert['event'], note = '') => {
    const seq = db.select({ n: sql<number>`coalesce(max(${approvalRecord.seq}), 0) + 1` }).from(approvalRecord).get()!.n;
    db.insert(approvalRecord).values({ seq, at: now(), event, approval: row.id, agent: row.agent, note }).run();
  };
  const isShell = (row: Approval) => row.kind === 'command' && !!shellRequestRecord(db,row.id).get();
  const expire = (row: Approval) => {
    if (row.state === 'allowed' && row.expiresAt && Date.parse(row.expiresAt) <= Date.parse(now())) {
      db.update(approvals).set({ state: 'expired' }).where(eq(approvals.id, row.id)).run();
      return get(row.id);
    }
    return row;
  };
  return {
    /** `loopStop`: the review loop's own stop card (review-result.ts, fileLoopApproval). Only that caller passes it; the
     * service writes it on the immutable request event, which no request input can, so a card's words never make one. */
    request(input: ApprovalRequest, machineOwner?: string, literalShell = false, loopStop = false, evidenceStep?: number) {
      const value = request.parse(input);
      if (value.kind === 'merge' && !parseMergeTarget(value.target)) throw new Error('A merge approval must name one exact commit');
      if ((value.kind === 'setting' || value.kind === 'dangerous') && (!value.operation || !value.changeSummary)) throw new Error('A proposed change needs an operation and before/after summary');
      if (value.operation && !operations.has(value.operation)) throw new Error('Unknown approved operation');
      return db.transaction(() => {
        const row = db.insert(approvals).values({ ...value, id: `a-${randomUUID()}`, state: 'pending', askedAt: now() }).returning().get();
        const owners = machineOwner ? [machineOwner] : householdOwners(db);
        if (!owners.length) throw new Error('No household owner can answer this approval');
        for (const owner of owners) mail.send({ toKind: 'person', to: owner, source: 'approval', sourceId: row.id,
          fromKind: 'agent', fromId: row.agent, conversation: row.conversation, project: row.project, agent: row.agent, member: row.member,
          words: row.ask, why: row.why, answers: 'yes-no', ifYes: row.ifYes, ifNo: row.ifNo,
          waitsOnKind: 'approval', waitsOnId: row.id, refs: [row.id] });
        record(row, 'request', literalShell ? shellCommandRecord : loopStop && row.kind === 'merge' ? loopStopRecord : evidenceStep ? 'Review loop evidence through step '+evidenceStep : ''); return row;
      });
    },
    retainLoopEvidence(id:string,step:number){
      const note='Review loop evidence through step '+step;
      if(!db.select({seq:approvalRecord.seq}).from(approvalRecord).where(and(eq(approvalRecord.approval,id),eq(approvalRecord.note,note))).get())
        record(get(id),'request',note);
    },
    /** A deduplicated request keeps its own retry identity on the existing card, without answering it. */
    retainRequestReceipt(id: string, key: string) {
      return db.transaction(() => {
        const row = get(id);
        if (!row.details.includes(key)) db.update(approvals).set({details:row.details+' '+key}).where(eq(approvals.id,id)).run();
        return get(id);
      });
    },
    get(id: string) { return db.transaction(() => expire(get(id))); },
    list() {
      return db.transaction(() => db.select().from(approvals).orderBy(asc(approvals.askedAt), asc(approvals.id)).all().map(expire));
    },
    allow(id: string, member: string, basis?: string, review?: string, automatic = false) {
      return db.transaction(() => {
        const row = get(id);
        if (row.state !== 'pending') throw new Error('Approval is already answered');
        const at = now(), expiresAt = new Date(Date.parse(at) + row.minutes * 60000).toISOString();
        db.update(approvals).set({ state: 'allowed', decidedBy: automatic ? null : member, decidedAt: at, expiresAt }).where(eq(approvals.id, id)).run();
        record(row, 'allow', review ? member+' approved the refreshed request' : basis ?? member);
        if (row.operation) {
          const execute = operations.get(row.operation);
          if (!execute) throw new Error('Unknown approved operation');
          execute(get(id), review);
          db.update(approvals).set({ state: 'used', usedAt: at }).where(eq(approvals.id, id)).run();
          record(row, 'use', row.operation);
        }
        answer(row, member, true);
        return get(id);
      });
    },
    deny(id: string, member: string, basis?: string, reason?: string) {
      return db.transaction(() => {
        const row = expire(get(id));
        if (row.state !== 'pending' && row.state !== 'allowed') throw new Error('Approval cannot be denied now');
        db.update(approvals).set({ state: 'denied', decidedBy: member, decidedAt: now(), expiresAt: null }).where(eq(approvals.id, id)).run();
        record(row, 'deny', basis ?? member);
        // A merge denial is the owner's No for the whole pull request (approval-answer.ts, lastChangeAnswer): every
        // allowance for any head of it, any agent's, is overridden, not only this head's.
        const change = row.kind === 'merge' ? parseMergeTarget(row.target)?.change : undefined;
        const older = (change
          ? db.select().from(approvals).where(and(eq(approvals.kind, 'merge'), eq(approvals.state, 'allowed'))).all().filter(card => parseMergeTarget(card.target)?.change === change)
          : db.select().from(approvals).where(and(eq(approvals.agent, row.agent), eq(approvals.kind, row.kind), eq(approvals.target, row.target), row.kind === 'command' ? sameCommandForm(db,isShell(row)) : undefined, eq(approvals.state, 'allowed'))).all())
          .filter(card => card.id !== id);
        for (const previous of older) {
          db.update(approvals).set({ state: 'denied', overriddenBy: id, expiresAt: null }).where(eq(approvals.id, previous.id)).run();
          record(previous, 'deny', `Overridden by ${id}`);
        }
        answer(row, member, false, reason);
        return get(id);
      });
    },
    /** Note on a card's record that a standing rule was granted from it. The record has one writer: this service. */
    recordGrant(id: string, note: string) { record(get(id), 'grant', note); },
    withdraw(id: string, agent: string, reason = '') {
      return db.transaction(() => {
        const row = expire(get(id));
        if (row.state === 'withdrawn' && row.agent === agent && reason) {
          // The requester withdrew the question earlier. This source read now withdraws its loop stop.
          record(row, 'withdraw', reason);
          return row;
        }
        if (row.agent !== agent || !['pending', 'allowed'].includes(row.state)) throw new Error('Approval cannot be withdrawn');
        db.update(approvals).set({ state: 'withdrawn', expiresAt: null }).where(eq(approvals.id, id)).run();
        if (row.state === 'pending') stopApprovalWatch(db, now(), id);
        mail.resolve('approval', id, reason || 'Withdrawn');
        record(row, 'withdraw', reason); return get(id);
      });
    },
    /** Append-only hook for an outside refusal after its effect transaction rolls back. */
    refuseUse(id: string, agent: string, note: string) {
      return db.transaction(() => {
        const row = get(id);
        if (row.agent !== agent) throw new Error('Approval belongs to another agent');
        record(row, 'refused-use', note);
      });
    },
    /** A refused spend is a result rather than an exception so its audit commits. */
    use(id: string, agent: string, kind: Approval['kind'], target: string, literalShell = false): { ok: boolean; approval: Approval } {
      return db.transaction(() => {
        const row = expire(get(id));
        if (row.agent !== agent || row.kind !== kind || row.target !== target || literalShell !== isShell(row) || row.state !== 'allowed' || row.operation) {
          record(row, 'refused-use', 'Agent, kind, target or allowance does not match');
          return { ok: false, approval: row };
        }
        // An owner's later No for the pull request at any head outranks every earlier allowance, an owner's own included:
        // returning to an allowed head after a denial at another spends nothing. Only a later owner Allow lifts it.
        const change = kind === 'merge' ? parseMergeTarget(target)?.change : undefined;
        if (change && lastChangeAnswer(db, change)?.event === 'deny') {
          record(row, 'refused-use', 'An owner denied this pull request after this allowance; only a later owner Allow lifts that answer');
          return { ok: false, approval: row };
        }
        if (kind === 'merge' && automaticAllowance(row) && lastApprovalAnswer(db,agent,kind,target)?.event === 'deny') {
          record(row, 'refused-use', 'An owner denied this pull request; an automatic allowance cannot override that answer');
          return { ok: false, approval: row };
        }
        db.update(approvals).set({ state: 'used', usedAt: now() }).where(eq(approvals.id, id)).run();
        record(row, 'use'); return { ok: true, approval: get(id) };
      });
    },
    record(id: string) { get(id); return db.select().from(approvalRecord).where(eq(approvalRecord.approval, id)).orderBy(asc(approvalRecord.seq)).all(); },
    /** A body reports the step against the allowance it spent. Private words
     * stay on that approval's labelled permanent record; the unlabelled notices
     * table is used only for non-private steps. One report per allowance. */
    reportUsed(id: string, agent: string, what: string) {
      const text = z.string().trim().min(1).max(2000).parse(what);
      return db.transaction(() => {
        const row = get(id);
        if (row.agent !== agent || row.state !== 'used' || row.operation) throw new Error('A spent body allowance is required');
        const history = db.select().from(approvalRecord).where(eq(approvalRecord.approval,id)).orderBy(asc(approvalRecord.seq)).all();
        if (!history.some(event => event.event === 'allow' && event.note.startsWith('Standing tell rule '))) throw new Error('A tell-rule allowance is required');
        const old = history.find(event => event.event === 'use' && event.note.startsWith('Reported step: '));
        if (old) {
          if (old.note !== 'Reported step: '+text) throw new Error('Step was already reported');
          return;
        }
        record(row,'use','Reported step: '+text);
        if (!row.member) db.insert(approvalNotices).values({id:`an-${randomUUID()}`,agent:row.agent,kind:row.kind,target:row.target,what:text,at:now()}).run();
      });
    },
    tellAnswer(row: Approval, member: string, through: string, decision: 'allow' | 'deny', basis: string, full: boolean) {
      // The quote belongs in the signer's labelled inbox, including when the card is public.
      mail.send({
        toKind: 'person', to: member, member, agent: through,
        fromKind: 'agent', fromId: through, source: 'approval', sourceId: row.id + ':tell:' + decision,
        words: row.what + ' — ' + basis, refs: [row.id], volume: full ? 'full' : 'dim',
      });
    },
    notices() { return db.select().from(approvalNotices).orderBy(asc(approvalNotices.at), asc(approvalNotices.id)).all(); },
  };
}

/** Every approval card filed under one project is filed under another: for a merge of the two (shared-projects.ts). */
export function refileApprovals(db: DataDatabase, from: string, into: string): void {
  db.update(approvals).set({ project: into }).where(eq(approvals.project, from)).run();
}
