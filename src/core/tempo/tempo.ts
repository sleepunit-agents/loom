import { parkedDestination, parkedSource } from './parked.js';
import type { OnWord } from '../../policy.js';
import type { DataDatabase } from '../data/database.js';
import type { Clock } from '../clock.js';
import { SettledInbox, type AdmitInbox } from './settle.js';
import { TriggerEngine, type Trigger } from './triggers.js';
import { INDEPENDENT_KNOWLEDGE_CHECKS, Sweep } from './sweep.js';
import { TempoSources } from './sources.js';

/** Structural slice of Conversations: built-ins share one service/connection.
 * Kept small so Tempo does not own Inbox or conversation lifecycle. */
export interface TempoConversations {
  open(input: { agent: string; venue: 'wake'; place: string; label: string; project?: string | null; member?: string }): { id: string; member?: string | null; project?: string | null };
  send(input: { toKind: 'person' | 'agent'; to: string; conversation?: string; source: 'trigger' | 'notice'; sourceId: string;
    fromKind: 'schedule'; fromId?: string; words: string; project?: string | null; agent?: string; member?: string; refs?: string[];
    onWordKind?: OnWord['kind']; onWord?: string; chain?: string; chainStartedAt?: string }): unknown;
}
export interface TempoOptions {
  conversations: TempoConversations;
  admit: AdmitInbox;
  /** Commit a synchronous built-in operation on this same database. */
  operation(name: string, trigger: Trigger, occurrence: string): void;
  program?(trigger: Trigger, words: string): string | undefined;
  /** Names of further operations the composition can run, beside tempo.sweep. */
  knows?(name: string): boolean;
  instructions?(file: string): string;
  /** The member a firing of this trigger is private work for, or nobody when it is the agent's own
   * (read from `triggers.member`; src/shared-tempo.ts). Throws when that member may no longer be worked for; the firing then
   * fails. Without it every firing is the agent's own. */
  worksFor?(trigger: Trigger): string | undefined;
  /** For a trigger that names a conversation, asked as it fires: either why it can no longer fire (its
   * asker is no longer known, or the conversation is gone or cannot be posted to) and whom to tell, or how
   * its mail is sent: the words it is told under and the person on whose word, with a notice (`loud`) for the people it
   * names when the firing is one the agent's people should hear of. A notice stops nothing.
   * Without it such a trigger fails. */
  placeFiring?(trigger: Trigger, at: string, occurrence: string): { stop: string; tell: string[] } | { told: string; onWord?: OnWord; loud?: { tell: string[]; key: string; words: string };
    /** A wake into a member's loom conversation (core/conversations/wakes.ts): the chain its mail carries, and its marker,
     * drawn once the mail is written (with the mail's id) or, for a wake that is `held`, with none: a held wake sends no
     * mail, so no turn runs. */
    chain?: { chain: string[]; startedAt: string }; held?: true; drew?(item: string | null, at: string): void };
  /** For a trigger that names a conversation: why it may no longer see what it watches (its member has lost the record)
   * and whom to tell, or nothing. Its events are then dropped unlogged, and it is stopped and they are told only after a
   * committed write, apart from those events (TriggerEffects.observes, stopUnseen). */
  placeObserves?(trigger: Trigger): { stop: string; tell: string[] } | undefined;
  /** Read Changes' persisted occurrence revision during source recovery. */
  changeRevision?(id: string): string | undefined;
  /** Publish committed table changes to the generated query subscriptions. */
  changed?(): void;
}

/** The place of the conversation a trigger's firings run in: the trigger, and for a member's private work
 * the member too. The one statement of it, for the firing and for whoever reads a trigger back from a
 * conversation (the dispatcher, for the model a lane wants). */
export const wakePlace = (trigger: string, member?: string): string => member === undefined ? trigger : `${trigger}:for:${member}`;
/** The trigger ids a wake conversation's place may name: itself, and what stands before `:for:`. */
export const wakePlaceTriggers = (place: string): string[] => { const at = place.lastIndexOf(':for:'); return at > 0 ? [place, place.slice(0, at)] : [place]; };

export function createTempo(db: DataDatabase, clock: Clock, options: TempoOptions) {
  let closed = false;
  const settled = new SettledInbox(db, clock, options.admit, options.changed);
  const sweep = new Sweep(clock, delivery => {
    const conversation = delivery.who.kind === 'agent' ? options.conversations.open({ agent: delivery.who.id, venue: 'wake', place: `sweep:${delivery.who.id}`, label: 'The sweep' }).id : undefined;
    options.conversations.send({ toKind: delivery.who.kind, to: delivery.who.id, conversation, source: 'notice', sourceId: delivery.id, fromKind: 'schedule', member: delivery.who.kind === 'person' ? delivery.who.id : undefined, words: delivery.words });
  });
  const engine = new TriggerEngine(db, clock, {
    inbox(t, occurrence, words) {
      const park = parkedSource(t);
      if (park && (!t.to || !parkedDestination(db, park, {agent:t.to, project:t.project, conversation:t.conversation, member:options.worksFor?.(t)})))
        return 'stop';
      // A trigger that names a conversation is mail there, on its asker's word, and opens no wake. One that
      // can no longer fire is stopped here, in the firing's transaction, and its agent's owners are told once.
      if (t.conversation) {
        if (!options.placeFiring) throw new Error('This program cannot fire a trigger into a conversation');
        const at = new Date(clock.now()).toISOString(), how = options.placeFiring(t, at, occurrence);
        if ('stop' in how) {
          for (const member of how.tell) options.conversations.send({ toKind: 'person', to: member, member, source: 'notice', sourceId: `place-trigger-stopped:${occurrence}`, fromKind: 'schedule',
            // loom's words first, and the trigger's note last and named as somebody's: a body working for anybody may have written it.
            words: `A schedule was stopped and did not fire: ${how.stop}. Its note, in the words of whoever set it and not loom's: ${JSON.stringify(t.note)}`, refs: [t.id] });
          return 'stop';
        }
        for (const member of how.loud?.tell ?? []) options.conversations.send({ toKind: 'person', to: member, member, source: 'notice', sourceId: how.loud!.key, fromKind: 'schedule', words: how.loud!.words, refs: [t.id] });
        if (how.held) { how.drew?.(null, at); return; }
        const item = options.conversations.send({ toKind: 'agent', to: t.to!, conversation: t.conversation, source: 'trigger', sourceId: occurrence, fromKind: 'schedule', fromId: t.owner ?? undefined,
          words: how.drew ? how.told : `${how.told}\n\n${words}`, agent: t.to!, refs: [t.id], ...(how.onWord ? { onWordKind: how.onWord.kind, onWord: how.onWord.id } : {}),
          ...(how.chain ? { chain: JSON.stringify(how.chain.chain), chainStartedAt: how.chain.startedAt } : {}) });
        if (how.drew) how.drew((item as { id: string }).id, at);
        return;
      }
      // Work for a member is that member's private conversation with the agent, so the job it starts is
      // theirs (runtime/jobs.ts copies the conversation's member). It has its own place: the trigger's
      // own conversation, if it has fired as the agent's before, stays the agent's.
      const member = t.toKind === 'agent' ? options.worksFor?.(t) : undefined;
      const opened = t.toKind === 'agent' ? options.conversations.open({ agent: t.to!, venue: 'wake', place: wakePlace(t.id, member), label: t.note, project: t.project, ...(member === undefined ? {} : { member }) }) : undefined;
      // A place is found, not made, when it exists. One that is somebody else's must not take this work.
      if (opened && (opened.member ?? undefined) !== member) throw new Error('The conversation at this trigger\'s place belongs to other work');
      if (park && opened && (opened.project ?? null) !== t.project) throw new Error('The wake conversation belongs to another project');
      const conversation = opened?.id;
      options.conversations.send({ toKind: t.toKind!, to: t.to!, conversation, source: 'trigger', sourceId: occurrence,
        fromKind: 'schedule', fromId: t.owner ?? undefined, member: t.toKind === 'person' ? t.to! : member, words, project: t.project, agent: t.toKind === 'agent' ? t.to! : undefined, refs: [t.id] });
    },
    observes: t => (t.conversation ? options.placeObserves?.(t) : undefined)?.stop,
    lapsed(t, reason) {
      const how = t.conversation ? options.placeObserves?.(t) : undefined;
      for (const member of how?.tell ?? []) options.conversations.send({ toKind: 'person', to: member, member, source: 'notice', sourceId: `place-trigger-stopped:${t.id}:unread`, fromKind: 'schedule',
        words: `A schedule was stopped and did not fire: ${reason}. Its note, in the words of whoever set it and not loom's: ${JSON.stringify(t.note)}`, refs: [t.id] });
    },
    program: options.program,
    operation(name, t, occurrence) {
      // An operation gathers by the agent's whole reach; it is not a member's to fire (policy.ts, "Scheduled work").
      if (options.worksFor?.(t) !== undefined) throw new Error('A member who is not a household owner schedules words for an agent, not an operation');
      if (name === 'tempo.sweep' || name === 'tempo.knowledgeSweep') {
        if (!t.toKind || !t.to) throw new Error('A sweep needs a recipient');
        sweep.run({ kind: t.toKind, id: t.to }, occurrence, name === 'tempo.knowledgeSweep' ? INDEPENDENT_KNOWLEDGE_CHECKS : undefined);
      } else options.operation(name, t, occurrence);
    },
    // Without a list from the composition, any name it handles is taken on trust, as before.
    knows: name => name === 'tempo.sweep' || name === 'tempo.knowledgeSweep' || (options.knows ? options.knows(name) : true),
    instructions: options.instructions,
    changed() { if (closed) return; settled.changed(); if (!closed) options.changed?.(); },
  });
  const sources = new TempoSources(db, engine);
  return {
    triggers: engine, inbox: settled, volume: settled.volume, sweep, sources,
    /** Start after all sweep contributors and operation targets are installed. */
    start() { if (closed) return; engine.stopUnseen(); sources.recover(options.changeRevision); if (!closed) engine.tick(); },
    /** Call after committed Inbox writes or a runtime capacity change. */
    changed() { if (closed || db.$client.inTransaction) return; settled.changed(); if (!closed) options.changed?.(); },
    /** Shared writer's post-commit hook: recover watched source outcomes, then
     * rescan trigger configuration, quiet deadlines and waiting inbox batches.
     * Never call this from a provisional savepoint or inside an operation.
     */
    committed() {
      if (closed) return;
      if (db.$client.inTransaction) throw new Error('Refresh Tempo after commit');
      // First the watches that lost what they watch to this write, before any event it ended is recovered (stopUnseen).
      engine.stopUnseen();
      sources.recover(options.changeRevision);
      if (!closed) engine.tick();
    },
    close() { closed = true; sources.close(); engine.close(); settled.close(); },
  };
}
