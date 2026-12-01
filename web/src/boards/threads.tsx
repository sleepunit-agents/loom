/** More than one conversation on the boards page: Comms' search of the member's threads, one thread as a line, and
 * the open thread's header (its rename, pin, archive and delete, its Stop, its bridge receipt). The list of threads
 * itself is the command menu's (./command-menu.tsx). Which thread is shown is the address and nothing else. The
 * reads, the order and the calls are Comms' own. */
import { useState, type FormEvent } from 'react';
import { useDataOnce, useDataQuery } from '../data/graphql';
import { memberOperation } from '../data/operation';
import { threadFields } from '../pieces/comms/thread-fields';
import { threadRows, type CommsThread } from '../pieces/comms-view/model';
import { type ThreadsReading } from './agents-data';
import { bridgeReceiptQuery, type BridgeReceiptData } from '../pieces/comms/conversation-query';
import { Action, Asking, Input, State, Time } from './brick-kit';

/** Comms' own search of the member's threads in one folder (`commsThreads(search:)`, as the desktop's Comms asks
 * it), with `unread`. It is asked once each time a search is submitted, by one request (`useDataOnce`), never as a
 * live selection: a search answer does not follow later changes, and asking again is submitting again. Its rows are
 * in Comms' order. What was typed is held by the drawn control alone: never a parameter, a detail or a board's. */
export const threadSearchQuery = `query BoardsThreadSearch($archived:Boolean!,$search:String!){homeComms{member} commsThreads(archived:$archived,search:$search,offset:0,limit:51){${threadFields} unread}}`;
export function useThreadSearch(search: string, archived = false): ThreadsReading {
  const read = useDataOnce<{ homeComms: { member: string } | null; commsThreads: CommsThread[] }>(threadSearchQuery, { archived, search }, { pause: !search });
  if (!search || read.status === 'loading') return { status: 'loading', agents: [], rows: [], more: false };
  const home = read.data?.homeComms, threads = read.data?.commsThreads;
  if (read.status !== 'live' || !home || !Array.isArray(threads)) return { status: 'unavailable', agents: [], rows: [], more: false };
  return { status: 'live', agents: [], more: threads.length > 50, rows: threadRows({ status: 'live', member: home.member, threads: threads.slice(0, 50), agents: [] }, archived, '') };
}
/** What is sent for a search: the words typed, trimmed and with their spaces made single, at most 200 characters. */
export const searchWords = (typed: string) => typed.trim().split(/\s+/).filter(Boolean).join(' ').slice(0, 200);
/** The search box: asked on submit (Enter or Search), never on a keystroke. Emptying it goes back to the list. */
export function ThreadSearch({ asked, ask }: { asked: string; ask(words: string): void }) {
  const [typed, setTyped] = useState(asked);
  const submit = (e: FormEvent) => { e.preventDefault(); ask(searchWords(typed)); };
  return (
    <form className="board-search" role="search" onSubmit={submit}>
      <Input type="search" aria-label="Search conversations" placeholder="Search conversations…" maxLength={200} value={typed}
        onChange={(e) => { setTyped(e.target.value); if (!e.target.value.trim()) ask(''); }} />
      <Action submit disabled={!searchWords(typed)}>Search</Action>
      {asked && <Action kind="quiet" onClick={() => { setTyped(''); ask(''); }}>Show the list</Action>}
    </form>
  );
}
/** Comms' words for what a search found nothing for, and for a search that could not be asked. */
export const searchNone = 'No conversations match.', searchFailed = 'Search is unavailable. Try again.';

/** Pin or unpin one thread, or delete it, as Comms' More menu does (`comms.change`). `done` hears which, once it is saved. */
export type ThreadAct = 'pin' | 'unpin' | 'delete';
export const changeFor = (act: ThreadAct) => (act === 'delete' ? { change: 'delete' as const } : { change: 'pin' as const, pinned: act === 'pin' });
/** The question before a delete, naming the conversation by its title. Nothing is sent until it is answered yes. */
export const deleteQuestion = (title: string) => `Delete “${title}” and its private words? It cannot be undone.`;

/** One thread as a line: its title, its agent, and whether the agent is working or has replied unread. */
export function ThreadLine({ thread, name }: { thread: CommsThread; name(id: string): string }) {
  return (
    <>
      <span>{thread.title}</span>
      <small> {name(thread.agent)}</small>
      {thread.working && <State tone="working">Working</State>}
      {thread.unread && <State tone="waiting">Unread</State>}
    </>
  );
}

export const threadHeadQuery = `query BoardsThreadHead($id:String!){thread:commsThread(id:$id){${threadFields}}}`;
type Change = { change: 'rename'; title: string } | { change: 'archive'; archived: boolean } | { change: 'pin'; pinned: boolean } | { change: 'delete' };
/** The open thread's title, and for the member whose thread it is, Comms' rename, pin, archive and delete
 * (`comms.change`); archive and delete are asked first. A deleted thread is left for the page's own address
 * (`visit('/app/boards')`), as Comms goes back to its list. */
export function ThreadHead({ thread, member, visit }: { thread: string; member: string; visit?(path: string): void }) {
  const read = useDataQuery<{ thread: CommsThread | null }>(threadHeadQuery, { id: thread }, { keep: true });
  const [mode, setMode] = useState<'rename' | 'archive' | 'delete' | null>(null), [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const t = read.status === 'live' && read.data?.thread?.id === thread ? read.data.thread : null;
  if (!t) return null;
  const run = async (change: Change) => {
    if (busy) return;
    setBusy(true); setError(false);
    try { await memberOperation('comms.change', { thread, ...change }); setMode(null); if (change.change === 'delete') visit?.('/app/boards'); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  const named = title.trim(), fits = !!named && [...named].length <= 60;
  const rename = (e: FormEvent) => { e.preventDefault(); if (fits) void run({ change: 'rename', title: named }); };
  return (
    <div className="boards-thread">
      <div className="board-line">
        <strong className="boards-thread-title">{t.title}</strong>
        {t.archivedAt && <State tone="muted">Archived</State>}
        {t.member === member && !mode && (
          <>
            <Action kind="quiet" disabled={busy} onClick={() => { setTitle(t.title); setMode('rename'); }}>Rename</Action>
            <Action kind="quiet" disabled={busy} onClick={() => void run(changeFor(t.pinned ? 'unpin' : 'pin'))}>{t.pinned ? 'Unpin' : 'Pin'}</Action>
            {t.archivedAt
              ? <Action kind="quiet" disabled={busy} onClick={() => void run({ change: 'archive', archived: false })}>Restore</Action>
              : <Action kind="quiet" disabled={busy} onClick={() => setMode('archive')}>Archive…</Action>}
            <Action kind="quiet" disabled={busy} onClick={() => setMode('delete')}>Delete…</Action>
          </>
        )}
      </div>
      {mode === 'rename' && (
        <form className="board-line" aria-label="Rename conversation" onSubmit={rename}>
          <Input aria-label="Conversation title" value={title} maxLength={120} autoFocus onChange={(e) => setTitle(e.target.value)} />
          <Action submit kind="primary" disabled={busy || !fits}>Save title</Action>
          <Action kind="quiet" disabled={busy} onClick={() => setMode(null)}>Cancel</Action>
        </form>
      )}
      {mode === 'archive' && (
        <Asking label="Archive conversation" kind="plain" yes="Archive conversation" no="Keep it" disabled={busy} onYes={() => void run({ change: 'archive', archived: true })} onNo={() => setMode(null)}>Archive this conversation? It leaves the list of conversations.</Asking>
      )}
      {mode === 'delete' && (
        <Asking label="Delete conversation" yes="Delete conversation" no="Keep it" disabled={busy} onYes={() => void run({ change: 'delete' })} onNo={() => setMode(null)}>{deleteQuestion(t.title)}</Asking>
      )}
      {error && <p role="alert" className="board-problem">Could not save. Try again.</p>}
    </div>
  );
}

/** The boards chat's Stop for the whole conversation: Comms' own thread stop (`comms.change {stop}`, as the desktop's
 * Comms header sends it), not one job's (`runtime.jobStop`, which the session and agent bricks send). Loom marks the
 * thread; the job working in it notices, stops its work, and ends as stopped by this member; a job that finishes
 * first keeps its work and the mark is dropped. It is drawn only while the agent is working in this conversation,
 * for the member whose conversation it is, and never in a terminal's; it asks first, naming the conversation, and
 * sends nothing on Keep it. It reads nothing of its own: the open thread's selection (`threadHeadQuery`) is the
 * header's and the panel's, which says whether the agent is working and whether a Stop is already asked. */
export function ThreadStop({ thread, member, name }: { thread: string; member: string; /** The agent's name, as the presence says it. */ name: string }) {
  const read = useDataQuery<{ thread: CommsThread | null }>(threadHeadQuery, { id: thread }, { keep: true });
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const t = read.status === 'live' && read.data?.thread?.id === thread ? read.data.thread : null;
  if (!t || t.member !== member || t.venue === 'terminal' || !t.working) return null;
  if (t.stopRequested) return <div className="boards-stop"><Action disabled>Stopping…</Action></div>;
  const stop = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try { await memberOperation('comms.change', { thread, change: 'stop' }); setAsking(false); }
    catch (e) { const status = (e as { status?: unknown } | null)?.status; setError(status === 401 || status === 403 ? 'You can’t stop this conversation.' : 'That did not stop it. Try again.'); }
    finally { setBusy(false); }
  };
  return (
    <div className="boards-stop">
      {asking
        ? <Asking label={`Stop conversation ${t.title}`} yes="Stop the conversation" no="Keep it going" busy={busy} onYes={() => void stop()} onNo={() => { setAsking(false); setError(''); }}>{stopQuestion(t.title, name)}</Asking>
        : <Action label={`Stop ${name} in ${t.title}…`} onClick={() => { setError(''); setAsking(true); }}>Stop…</Action>}
      {error && <p role="alert" className="board-problem">{error}</p>}
    </div>
  );
}
/** The question before a thread stop, naming the conversation and its agent. */
export const stopQuestion = (title: string, name: string) => `Stop ${name} in “${title}”? What it is doing in this conversation ends now; what it already did stays.`;

/** Which bridge a conversation came in by, in plain words: only Discord and Slack have a receipt. */
const bridges: Record<string, string> = { discord: 'Discord', slack: 'Slack' };
/** The bridge receipt, as the desktop's conversation activity draws it (pieces/comms/conversation.tsx): for a
 * conversation that came in by Discord or Slack, when the member's latest message there arrived, whether the agent
 * took it up, and whether a reply went back. Read only for such a conversation (`latestBridgeReceipt`, the
 * desktop's own read, which answers only the member's own messages), at a brick's relaxed pace: it is a receipt,
 * not the conversation, and a few seconds late is soon enough. Nothing of the bridge itself is shown or linked. */
export function BridgeReceipt({ thread, agentName }: { thread: string; agentName(id: string): string }) {
  const head = useDataQuery<{ thread: CommsThread | null }>(threadHeadQuery, { id: thread }, { keep: true });
  const t = head.status === 'live' && head.data?.thread?.id === thread ? head.data.thread : null;
  const by = t?.venue ? bridges[t.venue] : undefined;
  const read = useDataQuery<BridgeReceiptData>(bridgeReceiptQuery, { id: t?.conversation ?? '' }, { pause: !by || !t?.conversation, pace: 'relaxed' });
  const receipt = by && read.status === 'live' ? read.data?.latestBridgeReceipt : null;
  if (!by || !receipt) return null;
  return (
    <p className="boards-receipt board-note" data-bridge={t!.venue}>
      Your message by {by} <Time at={receipt.receivedAt} />
      {' · '}{receipt.acceptedAt ? <>{agentName(receipt.agent)} took it up <Time at={receipt.acceptedAt} /></> : `${agentName(receipt.agent)} has not taken it up yet`}
      {' · '}{receipt.replied ? 'Reply sent' : 'No reply sent yet'}
    </p>
  );
}
