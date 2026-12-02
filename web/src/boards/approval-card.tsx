/** One approval request drawn with its answer, as the desktop reads and answers it: the `approval` brick's whole
 * primary and side forms, and the request a row of the `approvals` brick opens in place (docs/specs/boards.md,
 * "Adding a brick": a list brick opens its record in place, with the record's own actions). Shared, so the two
 * cannot offer different answers; neither brick imports the other.
 *
 * Nothing about the answer is decided in this file. Who may answer, the commands an answer sends and the owner's
 * reading of a household change come from the desktop's own composition (web/src/data/work-approvals.ts). What is
 * said before an answer, the reviewed version an Allow names, the second yes a dangerous action takes, the reason
 * for denying and the words of a refused answer come from the desktop's own logic
 * (web/src/pieces/approval-view/answering.ts). This file is the markup. */
import { LoopEvidence } from './loop-evidence';
import { ownerApprovalActions, useProposalNow, useStandingAnswer, useViewer, useWorkAccess } from '../data/work-approvals';
import { answerKey, approvalReading, cautionWords, forWhom, reasonLimit, secondYesWords, standingWords, useAnswering, type ApprovalActions, type ChangeRow, type ChangeWords } from '../pieces/approval-view/answering';
import { recordWord, type Approval as Row, type ApprovalSnapshot } from '../pieces/approval-view/model';
import { tempoChangeWords } from '../pieces/tempo/change';
import { measuringChangeWords } from '../pieces/measuring/change';
import { displayName } from '../kit/words';
import { Action, Actions, Asking, Chip, Fact, Facts, Lead, Note, Problem, Row as Line, Rows, Section, State, Time, useSettling, type Act, type Tone, Textarea } from './brick-kit';
import type { Form } from './layout';

const name = (id: string) => displayName(id);
/** A change the program can check, as the desktop's card draws it: the same list, in the same order
 * (web/src/data/work-views.tsx, renderChange). */
const changeWords = (a: Row): ChangeWords | null => (a.operation === 'household.change' ? null : tempoChangeWords(a) ?? measuringChangeWords(a));
const Values = ({ rows }: { rows: readonly ChangeRow[] }) => <Facts>{rows.map((row) => <Fact key={row.label} label={row.label}>{row.value}</Fact>)}</Facts>;
/** An approval's own state words, as tones: it waits on an answer, it was allowed, it was refused, or it is over. */
export const approvalTone = (state: string): Tone => (state === 'pending' ? 'waiting' : state === 'allowed' || state === 'used' ? 'good' : state === 'denied' ? 'bad' : 'muted');

/** Allow and Deny, drawn from the shared steps. Keyed by the reading it answers (answerKey): a request read again
 * in a new version starts over. */
function Answer({ approval, actions, refused }: { approval: Row; actions?: ApprovalActions; refused?: string }) {
  // An answer is never given to a request the page only remembers: the controls wait for the fresh reading.
  const answer = useAnswering(approval, actions, { askStanding: true }), stale = useSettling(), busy = answer.busy || stale;
  const caution = cautionWords(approval), always = answer.always;
  return (
    <>
      {!answer.allowed && caution && <p role="note" className="board-approval-caution">{caution}</p>}
      {answer.open && (
        <div className="board-form">
          {/* The steps are the shared ones (answering.ts); the questions are drawn by the kit's own, as every brick's are. */}
          {answer.confirming && <Asking label="Second yes" kind="primary" yes="Yes, allow it" disabled={busy} onYes={answer.confirm} onNo={answer.cancel}>{secondYesWords}</Asking>}
          <Actions label="Answer approval">
            {!answer.confirming && <Action kind="primary" disabled={busy} onClick={answer.allow}>Allow</Action>}
            {always && !always.asking && <Action disabled={busy} onClick={always.ask}>{always.label}…</Action>}
            <Action disabled={busy} onClick={answer.deny}>Deny</Action>
          </Actions>
          {always?.asking && <Asking label="Standing answer" kind="primary" yes="Yes, always allow" disabled={busy} onYes={always.run} onNo={always.cancel}>{always.label}? {standingWords}</Asking>}
          <details className="board-approval-reason">
            <summary>Add a reason for denying</summary>
            <Textarea aria-label="Reason for the requesting agent" value={answer.reason} maxLength={reasonLimit} disabled={busy} onChange={(e) => answer.setReason(e.target.value)} />
          </details>
        </div>
      )}
      {answer.busy && <p role="status" className="board-note">Saving answer…</p>}
      {/* `refused`: a refusal kept by the list, which outlives this part being drawn anew for a new version. */}
      <Problem>{answer.error || (answer.busy ? '' : refused)}</Problem>
    </>
  );
}

/** How an answer sent from here is carried: the `approvals` list takes the request off the list while it is sent and
 * puts it back if loom refuses it. It awaits `send` and throws what `send` throws. */
export type Track = (send: () => Promise<void>) => Promise<void>;
const untracked: Track = (send) => send();

/** The primary and side forms. Only these ask loom whether the member may answer. `inRow`: drawn under a list's row,
 * which already says its title. */
export function ApprovalCard({ stored, record, form, act, track = untracked, inRow, refused }: { stored: Row; record: ApprovalSnapshot['record']; form: Form; act: Act; track?: Track; inRow?: boolean;
  /** loom's words for the last answer it refused here, kept by the list: said under the answer until another is sent. */ refused?: string }) {
  const access = useWorkAccess(), owner = access.owner, viewer = useViewer();
  // For an owner, a household change is read as it stands now, and read again when the window is looked at, every
  // minute, and after a refused Allow. The row drawn below is the one that reading produced, version and all.
  const { snapshot, refresh } = useProposalNow({ status: 'live', approvals: [stored], rules: [], notices: [], record, timezone: '' }, stored.id, owner);
  const a = snapshot.approvals[0];
  const commands = ownerApprovalActions(owner, useStandingAnswer(a, access));
  const standing = commands?.always;
  const actions: ApprovalActions | undefined = commands && {
    refreshProposal: refresh,
    ...(standing ? { always: { ...standing, run: async (id: string) => { await track(() => standing.run(id)); act('always', {}); } } } : {}),
    allow: async (...sent) => { await track(() => commands.allow(...sent)); act('approve', {}); },
    deny: async (...sent) => { await track(() => commands.deny(...sent)); act('refuse', {}); },
  };
  const change = changeWords(a);
  const r = approvalReading(a, record, name, { change: !!change });
  const whom = forWhom(a, viewer, name);
  const facts = (
    <>
      <Facts>
        <Fact label="Why">{a.why}</Fact>
        {r.card?.facts.map((fact, index) => <Fact key={index} label={fact.label}><span className={fact.small ? 'font-mono' : undefined}>{fact.value}</span></Fact>)}
        {r.showStored && <Fact label="If you allow">{r.ifYes}</Fact>}
        {r.showStored && <Fact label="If you deny">{r.ifNo}</Fact>}
        {r.storedSummary && <Fact wide label="Exactly what will change">{r.storedSummary}</Fact>}
        {r.allows && <Fact wide label="Exactly what this allows">{r.allows}</Fact>}
        {r.fullCommand && <Fact wide label="Full command"><pre className="board-tail">{r.fullCommand}</pre></Fact>}
        {r.details && <Fact wide label="Details"><pre className="board-tail">{r.details}</pre></Fact>}
        {r.exact && <Fact wide label="Exact request"><pre className="board-tail">{r.exact}</pre></Fact>}
      </Facts>
      {owner && a.kind==='merge' && (/Review loop step \d+;/.test(a.details) || record.some(r=>r.approval===a.id && r.event==='request' &&
        (r.note==='Review loop stop card' || r.note.startsWith('Review loop evidence through step ')))) && <LoopEvidence approval={a.id} />}
      {change && (
        <section className="board-approval-change" aria-label={change.label}>
          <p className="board-approval-ask">{change.heading}</p>
          <Section title="Before"><Values rows={change.before} /></Section>
          <Section title="After"><Values rows={change.after} /></Section>
          <Note>{change.note}</Note>
        </section>
      )}
    </>
  );
  const answer = <Answer key={JSON.stringify([answerKey(a), a.state])} approval={a} actions={actions} refused={refused} />;
  return (
    <>
      {!inRow && <Lead>{r.title}</Lead>}
      {r.ask && <p className="board-approval-ask">{r.ask}</p>}
      <div className="board-meta">
        <State tone={approvalTone(a.state)}>{a.state}</State>
        <span>{r.kind}</span>
        {r.showStored && <Chip place={{ brick: 'agent', params: { agent: a.agent } }}>{a.agent}</Chip>}
        {r.showStored && a.project && <Chip place={{ brick: 'project', params: { project: a.project } }}>{a.project}</Chip>}
        {r.showStored && whom && <span>{whom}</span>}
      </div>
      {/* Everything it is weighed by comes before the answer, in every form. */}
      {r.withdrawal && <p role="status">{r.withdrawal}</p>}
      {facts}
      {answer}
      {r.showStored && (r.answered || a.expiresAt) && (
        <Facts>
          {r.answered && <Fact label="Answer">{r.answered}</Fact>}
          {a.expiresAt && <Fact label="Allowance ends"><Time at={a.expiresAt} /></Fact>}
        </Facts>
      )}
      {form === 'primary' && r.showStored && r.record.length > 0 && (
        <Section title="History">
          <Rows>{r.record.map((row) => <Line key={row.seq} title={recordWord(row, name)} end={<Time at={row.at} />} />)}</Rows>
        </Section>
      )}
    </>
  );
}
