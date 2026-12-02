import type { Viewer } from '../../policy.js';
import { sqlVisibility } from '../../policy-sql.js';
import type { QueryVisibility } from './queries.js';

/** Read filters for approvals and changes. Outside read policy only: no write authority.
 * The rules are stated in policy.ts. `approvals` is the `approval` rule: the labelled-record rule, and the agent
 * reading the merge and command cards it raised for the member it works for (t-2479). An inbox item that waits on a
 * card reads it by this rule (waitsOnReadable); linking a question to a card is held to `labelled` alone
 * (shared-conversation-questions.ts). */
export function workVisibility(viewer: Viewer): QueryVisibility {
  return sqlVisibility(viewer, ['approvals', 'approvalRecord', 'approvalNotices', 'approvalRules', 'changeSync', 'changes', 'changeChecks', 'changePeople', 'changeFiles', 'changeTasks']);
}
