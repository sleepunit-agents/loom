/** The `approvals` brick: the approvals the member may read, as the desktop's Approvals lists them, in one of its
 * four folders: the requests waiting on the member, the ones answered, the standing rules and the reported steps.
 *
 * `pending`, the default, is the list of what waits on this member: the requests still pending that loom says the
 * member may answer (useWorkAccess: a member who may not answer has none). A row opens in place, under itself, to
 * the request drawn whole with its Allow and Deny (./approval-card.tsx, the `approval` brick's own card). An answer
 * takes the row off the list the moment it is sent; if loom refuses it, the row comes back with loom's words under
 * it, and a request that loom's refusal shows is no longer waiting leaves the list with those words said once above
 * it. The count is what is listed now. With nothing waiting the brick is the kit's `Empty`, and the board folds it.
 *
 * Each state reads only what it draws, with the desktop's own fields (web/src/data/work-query.ts) and its own
 * composition of them (approvalSnapshot): `pending` and `answered` the requests and their record; `rules` the
 * standing rules, and of the requests only their ids and states (for the count of pending the brick flags itself
 * by); `notices` the steps agents reported and, because the desktop's Reported steps also lists answers quoted from a
 * conversation and steps reported on a request, the requests and their record too. The rows are chosen, ordered and
 * said where the desktop does it (pieces/approval-view/model.ts and answering.ts): a household change is said by its
 * plain title and its reason, never by the words stored with it. A standing rule is changed by asking the agent. */
import { useEffect, useState } from 'react';
import { useDataQuery } from '../data/graphql';
import { useWorkAccess } from '../data/work-approvals';
import { approvalFields, approvalSnapshot, recordFields, type ApprovalsResult } from '../data/work-query';
import { approvalReading, refusalWords } from '../pieces/approval-view/answering';
import { kindChoice, kindWord, rows, ruleKey, scopeWord, tierWord, type Approval as Row, type ApprovalSnapshot } from '../pieces/approval-view/model';
import { displayName } from '../kit/words';
import { ApprovalCard, type Track } from './approval-card';
import { Chip, count, Empty, Fact, Facts, Few, Lead, Loading, More, Note, Opened, Opens, Problem, Row as Line, Rows, State, Time, Unavailable, useOwnFlag, type Act, type Params, type Raise, type Tone } from './brick-kit';
import type { Form } from './layout';

const name = (id: string) => displayName(id);
const few = 4;
/** At most this many reported steps are drawn in the big form, newest first; the rest are counted. */
const mostSteps = 50;
/** How long a refused answer's words stay said, once the row they were said under has left the list. */
export const REFUSED_MS = 12_000;
const tone = (state: string): Tone => (state === 'pending' ? 'waiting' : state === 'allowed' || state === 'used' ? 'good' : state === 'denied' ? 'bad' : 'muted');
const tierTone = (tier: string): Tone => (tier === 'ask' ? 'waiting' : tier === 'do' ? 'good' : 'neutral');

type State = 'pending' | 'answered' | 'rules' | 'notices';
const ruleFields = 'kind scope person tier setBy setAt';
const noticeFields = 'id agent kind target what at';
/** What each state reads. A state that does not draw the rules or the steps does not ask for them. */
export const approvalsQueries: Record<State, string> = {
  pending: `query BrickApprovals { approvals { ${approvalFields} } approvalRecord { ${recordFields} } }`,
  answered: `query BrickApprovals { approvals { ${approvalFields} } approvalRecord { ${recordFields} } }`,
  rules: `query BrickApprovalRules { approvals { id state } approvalRules { ${ruleFields} } }`,
  notices: `query BrickApprovalNotices { approvals { ${approvalFields} } approvalNotices { ${noticeFields} } approvalRecord { ${recordFields} } }`,
};
const stateOf = (v: unknown): State => (v === 'answered' || v === 'rules' || v === 'notices' ? v : 'pending');

/** One state's reading, composed as the desktop composes it. What a state did not ask for is empty. */
function useApprovals(state: State) {
  const read = useDataQuery<Partial<ApprovalsResult>>(approvalsQueries[state], undefined, { keep: true });
  const data = read.status === 'live' && read.data ? { approvals: [], approvalRules: [], approvalNotices: [], approvalRecord: [], ...read.data } as ApprovalsResult : undefined;
  return { ...approvalSnapshot({ status: read.status, data }, ''), /** Said by loom now, not remembered from before. */ fresh: read.status === 'live' && !read.settling };
}

export function Approvals(props: { params: Params; form: Form; act: Act; raise: Raise }) {
  const state = stateOf(props.params.state);
  return state === 'pending' ? <Waiting {...props} /> : <Folder {...props} state={state} />;
}

/** A refused answer, kept to say under its row, or above the list once the request has left it. */
type Refusal = { id: string; title: string; words: string; /** When loom's reading dropped the request. */ gone?: number };

/** What waits on this member: pending, theirs to answer, oldest first; each row opens to its answer in place. */
function Waiting({ form, act, raise }: { form: Form; act: Act; raise: Raise }) {
  const snapshot = useApprovals('pending'), access = useWorkAccess();
  const [open, setOpen] = useState<string>();
  // Sent from here and not yet gone from loom's reading: off the list, unless loom refuses the answer.
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const [refused, setRefused] = useState<readonly Refusal[]>([]);
  // Who may answer is never taken from a remembered answer: a member who lost the right since the page last asked
  // would see requests that are no longer theirs. Until loom says it afresh, the list waits.
  const known = snapshot.status === 'live' && snapshot.fresh && access.fresh;
  const waiting = known && access.owner ? rows(snapshot, 'pending', '') : [];
  const shown = waiting.filter((a) => !leaving.has(a.id));
  // The flag follows loom's count, not the list's: a row taken off while its answer is sent, and put back when loom
  // refuses it, is no new request.
  useOwnFlag(known ? waiting.length : undefined, raise, (was, n) => (n > was ? 'New approval' : null));
  // Reconciled with loom's reading: a request that left it is no longer held as leaving.
  const ids = waiting.map((a) => a.id).join(' ');
  useEffect(() => {
    const now = new Set(ids.split(' '));
    setLeaving((held) => ([...held].every((id) => now.has(id)) ? held : new Set([...held].filter((id) => now.has(id)))));
  }, [ids]);
  // A refusal stays under its row while the request is listed (until another answer is sent). Once loom's reading
  // drops the request, the refusal is said above the list for a while, then let go.
  useEffect(() => {
    const now = new Set(ids.split(' '));
    setRefused((all) => (all.some((r) => r.gone === undefined && !now.has(r.id)) ? all.map((r) => (r.gone === undefined && !now.has(r.id) ? { ...r, gone: Date.now() } : r)) : all));
  }, [ids, refused]);
  useEffect(() => {
    const going = refused.flatMap((r) => (r.gone === undefined ? [] : [r.gone]));
    if (!going.length) return;
    const timer = setTimeout(() => setRefused((all) => all.filter((r) => r.gone === undefined || Date.now() - r.gone < REFUSED_MS)), Math.max(0, Math.min(...going) + REFUSED_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [refused]);

  if (snapshot.status === 'loading' || access.status === 'loading' || (snapshot.status === 'live' && !snapshot.fresh) || (access.status === 'live' && !access.fresh)) return <Loading />;
  if (!known) return <Unavailable what="list of approvals" />;
  // Not this member's to answer: nothing of any request is said, a refusal kept from before included.
  if (!access.owner) return <Empty>No approvals are waiting for you.</Empty>;
  const reading = (a: Row) => approvalReading(a, snapshot.record, name);
  const listedIds = new Set(waiting.map((a) => a.id));
  const left = refused.filter((r) => !listedIds.has(r.id));
  // The open row stays drawn, unseen, while its answer is under way, so a refusal finds it as it was.
  const listed = waiting.filter((a) => !leaving.has(a.id) || a.id === open);
  if (!listed.length && !left.length) return <Empty>No approvals are waiting for you.</Empty>;
  if (form === 'compact') return <p className="board-brief">{count(shown.length, 'approval')} waiting for you</p>;

  const track = (a: Row): Track => async (send) => {
    setRefused((all) => all.filter((r) => r.id !== a.id));
    setLeaving((held) => new Set(held).add(a.id));
    try { await send(); }
    catch (error) {
      setLeaving((held) => { const next = new Set(held); next.delete(a.id); return next; });
      setRefused((all) => [...all.filter((r) => r.id !== a.id), { id: a.id, title: reading(a).title, words: refusalWords(error) }]);
      throw error;
    }
    setOpen((now) => (now === a.id ? undefined : now));
  };
  const full = form === 'primary';
  const line = (a: Row) => {
    const r = reading(a), opened = open === a.id, refusal = refused.find((x) => x.id === a.id);
    return (
      <Line key={a.id} hidden={leaving.has(a.id)} title={<Opens open={opened} onToggle={() => setOpen(opened ? undefined : a.id)}>{r.title}</Opens>}
        meta={full ? undefined : <>{name(a.agent)} · {r.kind}</>} end={full ? <><State tone="waiting">pending</State><Time at={a.askedAt} /></> : <Time at={a.askedAt} />}>
        {opened ? (
          <Opened>
            <ApprovalCard key={a.id} stored={a} record={snapshot.record.filter((x) => x.approval === a.id)} form="side" inRow track={track(a)} refused={refusal?.words}
              act={(action) => act(action, { approval: a.id })} />
          </Opened>
        ) : (full || refusal) && (
          <>
            {full && (
              <>
                <div className="board-meta">
                  <span>{r.kind}</span>
                  <Chip place={{ brick: 'agent', params: { agent: a.agent } }}>{a.agent}</Chip>
                  {r.showStored && a.project && <Chip place={{ brick: 'project', params: { project: a.project } }}>{a.project}</Chip>}
                </div>
                <Facts>
                  <Fact label="Why">{a.why}</Fact>
                  {r.allows && <Fact label="Allows">{r.allows}</Fact>}
                </Facts>
              </>
            )}
            <Problem>{refusal?.words}</Problem>
          </>
        )}
      </Line>
    );
  };
  return (
    <>
      <Lead>{count(shown.length, 'approval')} waiting for you</Lead>
      {left.map((r) => <Problem key={r.id}>“{r.title}” is no longer waiting: {r.words}</Problem>)}
      {full || (open && listedIds.has(open))
        ? listed.length > 0 && <Rows label="Waiting for you">{listed.map(line)}</Rows>
        : listed.length > 0 && <Few of={listed} first={few}>{(some, hidden) => <><Rows label="Waiting for you">{some.map(line)}</Rows><More n={hidden} /></>}</Few>}
    </>
  );
}

/** The other three folders: the answered requests, the standing rules and the reported steps. Read only: an answered
 * request's chip places its `approval` brick. */
function Folder({ form, raise, state }: { form: Form; raise: Raise; state: Exclude<State, 'pending'> }) {
  const snapshot = useApprovals(state);
  const live = snapshot.status === 'live';
  const pending = live ? snapshot.approvals.filter((a) => a.state === 'pending').length : undefined;
  useOwnFlag(pending, raise, (was, n) => (n > was ? 'New approval' : null));
  if (snapshot.status === 'loading') return <Loading />;
  if (!live || pending === undefined) return <Unavailable what="list of approvals" />;
  if (state === 'rules') return <StandingRules snapshot={snapshot} pending={pending} form={form} />;
  if (state === 'notices') return <ReportedSteps snapshot={snapshot} pending={pending} form={form} />;
  const settled = snapshot.approvals.length - pending;
  const shown = rows(snapshot, 'history', '');
  if (!shown.length) return <Empty>No answered approvals.</Empty>;
  if (form === 'compact') return <p className="board-brief">{pending} pending · {settled} answered</p>;

  const lead = <Lead>{settled} answered</Lead>;
  const reading = (a: Row) => approvalReading(a, snapshot.record, name);
  const place = (a: Row) => ({ brick: 'approval', params: { approval: a.id } });
  if (form === 'side') return (
    <>
      {lead}
      <Few of={shown} first={few}>{(some, hidden) => <><Rows>{some.map((a) => <Line key={a.id} place={place(a)} title={reading(a).title} meta={<>{name(a.agent)} · {a.state}</>} />)}</Rows><More n={hidden} /></>}</Few>
    </>
  );
  return (
    <>
      {lead}
      <Rows>
        {shown.map((a) => {
          const r = reading(a);
          return (
            <Line key={a.id} place={place(a)} title={r.title} end={<><State tone={tone(a.state)}>{a.state}</State><Time at={a.askedAt} /></>}>
              <div className="board-meta">
                <span>{r.kind}</span>
                <Chip place={{ brick: 'agent', params: { agent: a.agent } }}>{a.agent}</Chip>
                {r.showStored && a.project && <Chip place={{ brick: 'project', params: { project: a.project } }}>{a.project}</Chip>}
              </div>
              <Facts>
                <Fact label="Why">{a.why}</Fact>
                {r.allows && <Fact label="Allows">{r.allows}</Fact>}
                {r.showStored && r.answered && <Fact label="Answer">{r.answered}</Fact>}
              </Facts>
            </Line>
          );
        })}
      </Rows>
    </>
  );
}

/** The standing rules, as the desktop's Rules folder lists them: for what (a scope), which kind of request, for whom,
 * and the answer (ask, tell after, just do it). Read only. */
function StandingRules({ snapshot, pending, form }: { snapshot: ApprovalSnapshot; pending: number; form: Form }) {
  const rules = snapshot.rules;
  if (form === 'compact') return <p className="board-brief">{count(rules.length, 'standing rule')} · {pending} pending</p>;
  const meta = (r: ApprovalSnapshot['rules'][number]) => `${kindChoice[r.kind] ?? r.kind}${r.person ? ` · for ${name(r.person)}` : ''}`;
  const line = (r: ApprovalSnapshot['rules'][number], full: boolean) => (
    <Line key={ruleKey(r)} title={scopeWord(r.scope)} meta={full ? <>{meta(r)} · set by {name(r.setBy)} <Time at={r.setAt} /></> : meta(r)}
      end={<State tone={tierTone(r.tier)}>{tierWord[r.tier] ?? r.tier}</State>} />
  );
  return (
    <>
      <Lead>{count(rules.length, 'standing rule')}</Lead>
      {!rules.length ? <Note>No standing rules.</Note>
        : form === 'side' ? <Few of={rules} first={few}>{(some, hidden) => <><Rows label="Standing rules" beside>{some.map((r) => line(r, false))}</Rows><More n={hidden} /></>}</Few>
          : <Rows label="Standing rules" beside>{rules.map((r) => line(r, true))}</Rows>}
      {form === 'primary' && <Note>A standing rule is made, changed or removed by asking the agent.</Note>}
    </>
  );
}

/** The reported steps, as the desktop's Reported steps lists them, newest first: what an agent did under a "tell me
 * after" rule, a step reported on a request, and an answer given in a conversation. */
function ReportedSteps({ snapshot, pending, form }: { snapshot: ApprovalSnapshot; pending: number; form: Form }) {
  const steps = [...snapshot.notices].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  if (!steps.length) return <Empty>No reported steps.</Empty>;
  if (form === 'compact') return <p className="board-brief">{count(steps.length, 'reported step')} · {pending} pending</p>;
  const meta = (n: ApprovalSnapshot['notices'][number]) => [name(n.agent), kindWord[n.kind as Row['kind']] ?? n.kind, n.target].filter(Boolean).join(' · ');
  const line = (n: ApprovalSnapshot['notices'][number]) => <Line key={n.id} title={n.what} meta={meta(n)} end={<Time at={n.at} />} />;
  return (
    <>
      <Lead>{count(steps.length, 'reported step')}</Lead>
      {form === 'side' ? <Few of={steps} first={few}>{(some, hidden) => <><Rows label="Reported steps" beside>{some.map(line)}</Rows><More n={hidden} /></>}</Few>
          : <><Rows label="Reported steps" beside>{steps.slice(0, mostSteps).map(line)}</Rows>{steps.length > mostSteps && <Note>and {steps.length - mostSteps} earlier, not shown here</Note>}</>}
    </>
  );
}
