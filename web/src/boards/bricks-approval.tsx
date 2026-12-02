/** The `approval` brick: one approval request, read and answered as the desktop reads and answers it.
 *
 * The request is read with the selection the desktop's card in a conversation uses (web/src/data/work-query.ts,
 * inlineApprovalQuery) and drawn, with its answer, by ./approval-card.tsx, which the `approvals` list draws too
 * where a row is opened. The compact form is one line and answers nothing: it reads the request and nothing else.
 * The desktop's standing answer for a merge ("Always for <project>") is offered under the desktop's own rule for it
 * (useStandingAnswer in web/src/data/work-approvals.ts) and, being a standing permission, only as a question first.
 *
 * The board is told that the member allowed, denied or gave the standing answer, after loom took it, and nothing
 * more: a reason typed here goes to `approvals.answer` and never to `boards.act`.
 *
 * A request that is gone (or never readable), expired, or withdrawn with no word of why has nothing left to show or
 * answer: the brick is the kit's `Empty`, and the board folds it out of the layout. A withdrawal that says why (a
 * merge whose pull request moved on) stays, to say it. */
import { useDataQuery } from '../data/graphql';
import { inlineApprovalQuery, type ApprovalsResult } from '../data/work-query';
import { approvalTitle } from '../pieces/approval-view/model';
import { ApprovalCard, approvalTone } from './approval-card';
import { Empty, Loading, State, Unavailable, words, type Act, type Params } from './brick-kit';
import type { Form } from './layout';

export function Approval({ params, form, act }: { params: Params; form: Form; act: Act }) {
  const id = words(params.approval);
  const read = useDataQuery<Pick<ApprovalsResult, 'approvals' | 'approvalRecord'>>(inlineApprovalQuery, { id }, { keep: true });
  const a = read.data?.approvals.find((row) => row.id === id);
  if (read.status === 'loading') return <Loading />;
  if (read.status !== 'live') return <Unavailable what="approval" />;
  if (!a) return <Empty>This approval is gone.</Empty>;
  // Over, with nothing to answer: folded away, unless a withdrawal says why (a merge whose pull request moved on).
  const why = read.data?.approvalRecord.filter((r) => r.approval === id && r.event === 'withdraw').at(-1)?.note;
  if (a.state === 'expired' || (a.state === 'withdrawn' && !why)) return <Empty>{a.state === 'expired' ? 'This approval expired.' : 'This approval was withdrawn.'}</Empty>;
  if (form === 'compact') return <p className="board-brief"><State tone={approvalTone(a.state)}>{a.state}</State> {approvalTitle(a)}</p>;
  return <ApprovalCard key={id} stored={a} record={read.data?.approvalRecord ?? []} form={form} act={act} />;
}
