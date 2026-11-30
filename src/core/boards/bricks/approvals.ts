import { z } from 'zod';
import { brick, ref } from './kit.js';

// `pending` (the default) is what waits on the member: each row opens in place to the request with Allow and Deny,
// drawn by the page's shared approval card (web/src/boards/approval-card.tsx) with the `approval` brick's safeguards.
// The board is told which request was answered, by its id, an id loom sent and nobody typed. The other three states
// are read only: a standing rule is made, changed or removed by asking the agent.
const answered = z.object({ approval: ref }).strict();
export default brick({ name: 'approvals', big: true, flags: ['new approval'],
  shows: 'The approvals the member may read, in one of four states: pending (the default: only the requests still waiting that this member may answer, oldest first; each opens in place to be allowed or denied, and leaves the list once answered; with none waiting the brick folds away), those answered with their outcome, the standing rules (what is always asked, told after or just done, for what and whom), or the reported steps (what agents did under a "tell me after" rule, and answers given in a conversation). A rule is changed by asking the agent.',
  params: z.object({ state: z.enum(['pending', 'answered', 'rules', 'notices']).default('pending') }).strict(), references: {},
  actions: { approve: { operation: 'approvals.answer', detail: answered }, refuse: { operation: 'approvals.answer', detail: answered },
    always: { operation: 'approvals.always', detail: answered } } });
