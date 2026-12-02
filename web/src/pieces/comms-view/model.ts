/** Canonical Comms rows supplied by shared queries, with conversation labels
 * joined to each thread. These types own no store or transport. */
export interface CommsThread {
  id: string; conversation: string; venue?: string; title: string; agent: string; project?: string | null; member: string;
  pinned: boolean; archivedAt?: string | null; lastAt: string; readSeq: number;
  working: boolean; stopRequested: boolean;
  /** Something in it has not been read. The list's reading carries no last sequence today, so nothing sets this yet. */
  unread?: boolean;
}
export interface CommsMessage {
  hasFiles?: boolean;
  clientId?: string|null;
  thread: string; seq: number; kind: 'message' | 'reply' | 'card' | 'ask' | 'answer' | 'notice';
  sender: string; at: string; wordsKeepUntil?: string | null; words: string | null; inboxItem?: string | null;
  verdict?: 'yes' | 'no' | null; tool?: string | null; cardState?: 'running' | 'done' | 'failed' | null;
  notice?: { error:string; attempt?:number|null; settled?:boolean|null; retryAt?:string|null }|null;
  stepInfo?: { exit?:number|null; limit?:number|null; parent?:string|null; t0?:string|null; t1?:string|null }|null;
  stepDetails?: { detail?:string|null; body?:string|null; result?:string|null; items?:{text:string;state:string}[]|null }|null;
  delivery?: 'sending' | 'held' | 'failed' | 'delivered' | null;
  /** A wake's marker: loom's fixed facts about what woke the conversation, and on whose word it works (src/core/conversations/wakes.ts). */
  wake?: CommsWake | null;
}
export interface CommsWake {
  event: 'merged' | 'closed' | 'checks' | 'ended' | 'verdict' | 'install' | 'approval'; approvalKind?: string | null; answeredBy?: string | null; trigger: string; outcome?: string | null; change?: string | null; number?: number | null;
  session?: string | null; word?: string | null; chainAt?: string | null; links?: number | null; held?: 'capped' | 'unchained' | null;
}
export type Status = 'live' | 'loading' | 'offline' | 'denied';
/** `settling`: the rows and counts are the previous folder's, search's or page's, shown while the next loads.
 * `archived`: the folder the rows were read for, where the reading says; while settling it is still the last one. */
export interface CommsSnapshot { folders?: { threads: number; archived: number }; status: Status; settling?: boolean; archived?: boolean; member: string; threads: readonly CommsThread[]; agents: readonly { id: string; name: string }[];
  /** Display names of agents that are not this person's own (another member's thread an owner can read), by id. */
  names?: Readonly<Record<string, string>> }
export interface CommsDetail { status: Status; thread: CommsThread | null; messages: readonly CommsMessage[]; refs: readonly { ref: string; messageSeq: number }[] }
export type ThreadChange = { change: 'rename'; title: string } | { change: 'pin'; pinned: boolean } | { change: 'archive'; archived: boolean } | { change: 'stop' } | { change: 'delete' };
export interface CommsActions {
  open(agent: string, thread: string): Promise<void>;
  send(thread: string, words: string, clientId: string): Promise<void>;
  read(thread: string, seq: number): Promise<void>;
  change(thread: string, change: ThreadChange): Promise<void>;
}
export function threadRows(snapshot: CommsSnapshot, archived: boolean, query: string): CommsThread[] {
  if (snapshot.status !== 'live') return [];
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return snapshot.threads.filter(thread => !!thread.archivedAt === archived
    && terms.every(term => [thread.title, thread.agent, thread.project].filter(Boolean).join(' ').toLowerCase().includes(term)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || Date.parse(b.lastAt) - Date.parse(a.lastAt) || a.id.localeCompare(b.id));
}
