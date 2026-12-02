# Conversation mutation composition

`registerConversationOperations(operations, commsMessages, {authorize})` registers
the shared-schema `comms.open`, `comms.send`, `comms.change`, `inbox.answer` and
`inbox.read` and `inbox.dismissResult` operations. Both services must use the same SQLite connection. The
root installs this instead of the old Comms/Attention operation registrations;
installing both would duplicate operation names. This adapter does not bootstrap
the data schema or switch the root. The root supplies OperationResults and DataWrites to Operations on that same
shared database; no legacy core retry-table bootstrap is needed.

All six are writes from a signed-in member window, through the shared HTTP or socket
door. The HTTP root admits a window only from a current member cookie; a bearer,
including one accompanying a cookie, is not a window. Dispatch with `callAsync` and the door's current-authentication predicate.
The predicate is essential: a captured Viewer alone cannot prove that a session
remains signed in after encryption. The adapter uses the same member identity for
message sender, thread creator, answerer and Inbox read mark; these identities are
not input fields.

`authorize(viewer, access)` is a required synchronous current-policy callback.
The adapter resolves existing thread/conversation or Inbox records on each call;
thread changes include their exact change kind so read and stop can use distinct
authorization rules.
The callback receives current records, not input-supplied scope. It runs before
encryption, after encryption inside the final operation transaction, and before
receipt replay. It must be read-only and must apply the approved policy for each
action, including recipient-only answers, private-thread scope, current agent
ownership for sending work, and task-source project precedence. The adapter does
not supply an allow policy. Missing/deleted targets fail closed, including retries
after deletion. Root authorization and authentication are separate obligations.
Open requests include the target ID and any current thread/conversation; retries
reject tombstones and changed thread identities before consulting creation policy.

Prepared private writes encrypt outside the transaction and commit inside the
operation transaction. The adapter selects `CommsMessages.prepareAnswer` for
private questions and the shared Inbox answer service for ordinary questions.
Task/approval/secret questions are answered at their source, not through this
adapter. `inbox.read` marks only the item that was opened; answering never marks
it read. Thread read sequence is an explicit `comms.change` action.

Inputs use the injected key's keyed retry fingerprint. Outputs contain only IDs,
sequence or `{saved:true}`. Neither plaintext nor ciphertext enters a generic
operation result or retry receipt. Prepared closures remain in process. Changes
are collected through `Context.changed` and publish only after commit; the root
maps these shared table names to its generated subscriptions and Tempo hooks.
Deletion invalidates messages, Inbox and references as well as thread metadata.

Agent production and worker delivery use the typed `CommsMessages` and
`ConversationMail` interfaces, not these member-window operations. Never put
decrypted worker deliveries in an Operations result or a persisted job brief.

`src/shared-conversations.ts` installs the member operations and the GraphQL
fields used by Comms and Inbox. It also installs `inbox.discuss`, which opens or
reopens a private thread for a standalone FYI. The notice becomes context for
the recipient’s question. The first message they send starts delivery.
`src/shared-action-results.ts` records the member’s action outcomes for Inbox.

In a private Work discussion, the opening notice identifies the project or
ticket. The current member and their assigned chat agent must be able to read
the subject for it to appear in the agent’s delivery context.

For a direction to pause after the current ticket, read
`projectClaimStates(project: $project)` for the agent and its current revision.
Apply `work.setProjectClaims` with `project`, `agent`, `paused`, and
`expectedRevision`. A successful result records when new claims became paused
or enabled. Work already claimed can finish. If the revision changed, read
the latest direction before acting. The same controls are on the project in Work.

The shared readers replaced the old Attention/Needs readers, the per-venue
Comms, Discord and Slack inboxes, and the per-agent digest resolver and fold
timer. New Memory stores keep conversation history in the household database.
Older Memory stores retain their conversation tables and indexes for offline
import. See [the migration plan](../migration-plan.md).

`inbox.dismissResult({id})` acknowledges the current signed-in member's own
`action_results` row. It cannot dismiss someone else's result, preserves the
first read timestamp, returns only `{saved:true}`, and publishes `actionResults`
after its receipt commits. Ownership is checked again before receipt replay.

The same operation settles stuck mail in the member's own conversation (t-2473): an inbox item addressed to the
conversation's agent that still waits with no job left to take it (its last job failed, was lost or finished
without settling it; never mail a turn holds), in a conversation whose member is the caller (the rule of any change to the
thread). It is closed as `resolved`, with the answer `dismiss`, `answered_by` the member and the resolution
"Dismissed by <member>". A repeat by the same member says saved and changes nothing. Nobody else's mail, no
other kind of item and no other conversation is opened by it: another member with the agent and the household's
owner are refused.

`comms.resend({thread, job})` (t-2467, registered when the composition gives `resend`) is Resend for "Delivery
failed". `job` is the failure the page showed: the job that last left the conversation's mail undelivered (it
failed, was lost, or finished without settling its mail). In one transaction with the admission (`Jobs.resend`)
loom checks that it still is. If a newer turn has failed since, or the mail was settled, the Resend is refused
(`conflict`, "A newer turn has failed since. Resend that one."). Otherwise that mail is admitted again as it is: the
same inbox rows, with their words, chain and on-word fields, and no new message, on a new chain of attempts. If
admission starts no turn (no model, no run settings, a removed agent), the Resend is refused (`conflict`, "loom did
not start a turn: <why>.") and the mail stays with the job that left it. A refusal rolls the transaction back and
keeps no receipt, so the same command works once the cause is gone. While the conversation has a job that has not
ended, nothing is done and the answer names that job. Who may is who may send to the thread. It answers `{resent,
job, started}`. The page names the command after the failure (`resend:<job>`), so a second press that went through
replays the receipt. What the page shows
beside the failure, and the banner for turns failed in a row at one stage, are read from `commsDeliveryTrouble`
(`src/runtime/delivery-trouble.ts`): loom's fixed exit stages and failure reasons only, for the thread's member only.
