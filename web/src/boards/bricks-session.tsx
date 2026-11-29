/** The `session` brick (docs/specs/boards.md, "The first bricks"). */
import { useEffect, useState } from 'react';
import { useDataQuery } from '../data/graphql';
import { memberOperation } from '../data/operation';
import { Chip, Confirm, Excerpt, Fact, Facts, Lead, Loading, Problem, Section, State, Unavailable, useOwnFlag, words, type BodyProps, type Tone } from './brick-kit';
import { SessionLatestStep, SessionTrace } from './session-trace';

type SessionJob = { id: string; title: string; state: string; queuedAt: string; usage: { model: string | null; harness: string | null; tools: { name: string; count: number | null }[] | null } | null };
type PlacementOption = { model: string; account: string | null; score: number | null; window: string | null; out: string | null };
type SessionDetail = { brief: string | null; logTail: string | null; endedNote: string | null; failedWhy?: string | null; claimedAt: string | null; endedAt: string | null;
  placementDecision?: { outcome: string; reason: string; options: PlacementOption[] | null }[] | null };
/** One placement looked at, in a line: model, account, and its score with the window that set it, or why it was ruled out. */
export const placementLine = (o: PlacementOption) => [o.model, o.account ?? 'another account'].join(' · ')
  + (o.score !== null ? ` · ${o.score}${o.window ? ` (${o.window})` : ''}` : o.out ? ` · ${o.out.replace(/\.$/, '').toLowerCase()}` : '');
const running = (state: string) => state === 'queued' || state === 'starting' || state === 'running';
const tone = (state: string): Tone => (running(state) ? 'working' : state === 'done' ? 'good' : state === 'stopped' ? 'muted' : 'bad');
const lasted = (from: string, to: number) => { const m = Math.max(0, Math.round((to - Date.parse(from)) / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
/** One session of agent work, by its conversation: the latest job there. It shows where it stands and which tools it
 * has used, and in the big form reads as a conversation the member was not in (session-trace.tsx): what it was asked,
 * then, for work handed off from the member's own thread, the words, reasoning and tool steps its body reported, live,
 * and its final report once there is one (the server's sessionReport read); and why it failed, where it did. */
export function Session({ params, form, act, raise }: BodyProps) {
  const conversation = words(params.session);
  const read = useDataQuery<{ jobs: SessionJob[]; sessionAcceptsNotes:boolean; cv: { agent: string; label: string | null; venue: string } | null }>(
    'query BrickSession($c:String!){sessionAcceptsNotes(conversation:$c) jobs:conversationJobUsage(conversation:$c){id title state queuedAt usage{model harness tools{name count}}} cv:conversationsSingle(where:{id:{eq:$c}}){agent label venue}}',
    { c: conversation }, { keep: true });
  const job = [...(read.data?.jobs ?? [])].sort((a, b) => a.queuedAt.localeCompare(b.queuedAt)).at(-1);
  const agent = read.data?.cv?.agent ?? '';
  const report = useDataQuery<{ report: { words: string | null } | null }>(
    'query BrickSessionReport($c:String!){report:sessionReport(conversation:$c){words}}',
    { c: conversation }, { keep: true, pause: form !== 'primary' || read.data?.cv?.venue !== 'handoff' });
  const more = useDataQuery<{ rows: SessionDetail[] }>(
    'query BrickSessionJob($agent:String!,$id:String!){rows:jobHistory(agent:$agent,id:$id){brief logTail endedNote failedWhy claimedAt endedAt placementDecision{outcome reason options{model account score window out}}}}',
    { agent, id: job?.id ?? '' }, { keep: true, pause: !agent || !job || form !== 'primary' });
  const own = useOwnFlag(job?.state, raise, (was, now) => (!running(was) ? null : now === 'done' ? 'Finished' : now === 'stopped' ? 'Stopped' : running(now) ? null : 'Failed'));
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [note,setNote]=useState(''), [sent,setSent]=useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  if (read.status === 'loading') return <Loading />;
  if (read.status !== 'live' || !job) return <Unavailable what="session" />;
  const detail = more.data?.rows[0], reported = report.status === 'live' ? report.data?.report?.words : null;
  // Why this machine, model and account: the decision row of the machine that took it (runtime/placement.ts).
  const taken = detail?.placementDecision?.find((row) => row.outcome === 'taken');
  const tools = [...(job.usage?.tools ?? [])].filter((t) => t.count).sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  const stop = async () => {
    setBusy(true); setError('');
    try { own(); await memberOperation('runtime.jobStop', { job: job.id, reason: 'write-off' }); act('stop', {}); return true; }
    catch { setError('That did not stop it.'); return false; }
    finally { setBusy(false); }
  };
  if (form === 'compact') return <p className="board-brief"><State tone={tone(job.state)}>{job.state}</State> {job.title}</p>;
  const big = form === 'primary', handoff = read.data?.cv?.venue === 'handoff';
  const span = running(job.state) ? 'for ' + lasted(job.queuedAt, now) : detail?.endedAt ? 'ran ' + lasted(detail.claimedAt ?? job.queuedAt, Date.parse(detail.endedAt)) : '';
  return (
    <>
      {big ? <Lead>{job.title || read.data?.cv?.label || 'Session'}</Lead> : <Excerpt lines={2}><Lead>{job.title || read.data?.cv?.label || 'Session'}</Lead></Excerpt>}
      <div className="board-meta">
        <State tone={tone(job.state)}>{job.state}</State>
        {agent && <Chip place={{ brick: 'agent', params: { agent } }}>{agent}</Chip>}
        {span && <span>{span}</span>}
      </div>
      {big && (detail?.endedNote || (!running(job.state) && job.state !== 'done' && detail?.logTail)) && (
        <Facts>
          {detail?.endedNote && <Fact wide label="How it ended">{detail.endedNote}</Fact>}
          {!running(job.state) && job.state !== 'done' && detail?.logTail && <Fact wide label="Last output"><pre className="board-tail">{detail.logTail}</pre></Fact>}
        </Facts>
      )}
      {big && (
        <Facts>
          <Fact label="Result"><span className="board-note">{job.state === 'done' ? 'Its answer is in the conversation.' : running(job.state) ? 'Its answer will arrive in the conversation.' : 'It gave no answer.'}</span></Fact>
          {job.usage?.model && <Fact label="Running on">{[job.usage.harness, job.usage.model].filter(Boolean).join(' · ')}</Fact>}
          {taken && <Fact wide label="Why here"><span className="board-note">{taken.reason}</span>
            {taken.options?.length ? <span className="board-placements">{taken.options.map((o, i) => <span key={i}>{placementLine(o)}</span>)}</span> : null}</Fact>}
          {tools.length > 0 && <Fact label="Tools"><span className="board-tool-counts">{tools.slice(0, 12).map((t) => <span key={t.name}>{t.name} ×{t.count}</span>)}</span></Fact>}
        </Facts>
      )}
      {big && (
        <Section title="Conversation">
          <SessionTrace key={job.id} conversation={conversation} job={job.id} running={running(job.state)} failed={job.state === 'failed'} trace={handoff}
            talk={{ agent, brief: detail?.brief ?? null, briefAt: detail?.claimedAt ?? job.queuedAt, report: handoff ? reported ?? null : null, endedAt: detail?.endedAt ?? null,
              failure: job.state === 'failed' && detail?.failedWhy ? detail.failedWhy.charAt(0).toUpperCase() + detail.failedWhy.slice(1) + '.' : null }} />
        </Section>
      )}
      {!big && handoff && <SessionLatestStep conversation={conversation} job={job.id} />}
      {big && read.data?.sessionAcceptsNotes && running(job.state) && <form onSubmit={async e=>{
        e.preventDefault(); if(!note.trim() || busy)return;
        setBusy(true);setError('');setSent(false);
        try { await memberOperation('conversation.sessionNote',{conversation,words:note});setNote('');setSent(true); }
        catch { setError('The note could not be delivered.'); }
        finally { setBusy(false); }
      }}>
        <label>Note to this session<textarea value={note} disabled={busy} onChange={e=>{setNote(e.target.value);setSent(false);}} /></label>
        <button disabled={busy||!note.trim()}>Send note</button>{sent && <span role="status">Note delivered.</span>}
      </form>}
      {running(job.state) && <div className="board-actions"><Confirm ask="Stop…" yes="Stop this session" no="Keep it running" busy={busy} act={stop} /></div>}
      <Problem>{error}</Problem>
    </>
  );
}
