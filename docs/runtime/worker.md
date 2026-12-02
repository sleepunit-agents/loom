# The worker program

`loom-worker <configuration-file>` is the separate work-plane program. It calls
loom's operation door; it does not open loom's database or start inside its server.
This executable requires POSIX process groups (use WSL on Windows).

## Join a household

Run `loom-worker request-join <loom-url> <machine-name> <private-directory> [worker-template.json]` as the worker's service user. The command prints a matching code. A household owner compares that code with the one in **Inbox → Needs you** and chooses **Let it in** or **Block**. The worker keeps its credential in the private directory.

Run the same command again to collect the decision. With a template, approval installs `worker.json` and `runner.token` in that directory. The template uses the same Loom URL, `box: null`, and the absolute path to that `runner.token` as its `tokenFile`. Start the worker with the generated configuration. Its first heartbeat reports zero job slots.

A pending code lasts 15 minutes. Use `loom-worker renew-join` with the same arguments to request another code after expiry. The owner sees one fresh card. A block is final for that worker identity.

## Run jobs

A worker that takes jobs runs every body in a container, including jobs on the
owner's word, jobs on another person's word, and jobs held to loom's tools.
One worker shares its slots across those jobs. A minimal configuration is:

```json
{
  "url": "https://loom.example",
  "box": "workshop",
  "tokenFile": "/run/loom-worker/token",
  "container": { "socket": "/run/user/1000/podman/podman.sock" }
}
```

Set the socket to the local engine's socket. To migrate a process worker, stop
its service, keep its state directory, replace `build`, `runners` and
`accountRunners` with `container`, and configure account sign-in directories
where needed. The worker refuses a job-taking configuration without an engine
before it reads the machine token. A diagnostics-only worker can instead set
`"reportOnly": true` and report zero slots.

Upgrade the server and job-taking workers together. Each claim carries
`execution: "container"`, including claims after reconnect. The server refuses
older workers before assigning a job. Updated workers keep the marker when an
older server rejects their poll and take no work from that server. During
migration, stop or drain existing workers and jobs before switching versions.
The server trusts the machine credential holder to run the installed worker
binary. The marker identifies the worker protocol and provides no remote
attestation of the host.

Explicit `execution: "host"` on schedule creation or edit is refused. No
placement fact or preferred machine name grants host execution.

The worker sends a bearer token through loom's standard operation door. Only
HTTPS origins are accepted, except HTTP on loopback. Redirects are refused.
Each request has a unique operation id, a 30-second deadline and 1 MiB limits on
request and response bodies. A logical write keeps its operation id across the retries described below.
The server's authenticated runner door must derive the machine from the token,
claim only assigned work, and implement:

| Operation | Input | Value in the standard success envelope |
| --- | --- | --- |
| `runtime.health` | `{facts?}` | `{ok:true}` |
| `runtime.next` | `{execution:"container", facts?, slots?, programs?}` | assignment or `null` |
| `runtime.started` | `{job, build}` | `{ok:true}` |
| `runtime.heartbeat` | `{job, state}` | `{active:boolean}` |
| `runtime.finish` | `{job, exitCode, logTail}` | `{ok:true}` |

A worker runs several jobs side by side, each in a slot of its own. `slots` in
its configuration says how many, from 1 to 16; left out, it is 4 (see "Several
jobs at once"). Each slot runs one job at a time and asks loom for its next when
it is free; loom itself keeps no count of a machine's jobs. Idle or abandoned
attempts wait five seconds.
The worker sends job heartbeats every 15 seconds during a build, while waiting for
an account, and while a body runs. A heartbeat that says the job is inactive ends
local work immediately. When the server cannot be reached, the worker keeps the
slot for 120 seconds from the first observed heartbeat failure. It makes
a final probe with a one-second deadline. A delayed response cannot extend the
slot beyond 256 seconds from the dispatch of the last acknowledged heartbeat.
An answered heartbeat resets the window. Each heartbeat gets a fresh operation id
so the worker always checks the job's current state. Started and finish reports
use the same id across attempts so a lost response cannot start or finish a job twice.

On startup the server gives previously claimed jobs a full 120 seconds to report.
Each sweep measures silence from the later of server startup and the last job
report. The first sweep strictly past 120 seconds of observed silence marks a job
lost and records the elapsed seconds. A successor to a lost claim can start after
the usual retry delay and at least 271 seconds from the previous claim’s last report.
This allows 60 seconds for the last accepted reply to arrive, 15 seconds to the
next pulse, 60 seconds to observe its timeout, 120 seconds of grace, a one-second
probe and 15 seconds for the previous worker to stop during a network partition. Queue
deadlines still use their original timestamps.

With the updated worker and body already running, an active job on a healthy
worker can survive a server-only outage lasting less than 120 seconds, including
a compatible database upgrade. The restored server must be ready to accept
reports and answer the final probe within one second. Heartbeats, replayable
body requests, and started and finish reports start their two-minute windows
when the first bounded request fails, including a request already in flight. The operator must preserve the job database, credentials and
origin. A worker restart ends its processes. An outage during an uncertain
one-shot credential exchange can still fail that start.

An exception stops the slot, including
failed process cleanup, so it cannot claim more work after uncertain reaping; it
stops the worker's other slots too, each of which ends its own body first.
SIGINT and SIGTERM cancel active work and idle waiting in every slot. The server owns start
retries and silence reconciliation.

## Attempts, retries and exit codes

The server decides whether work runs again; the worker never retries a job
itself. The rule lives in `Jobs.retry` (`src/runtime/jobs.ts`).

- One piece of work gets its first attempt and at most three more
  (`JOB_RETRIES`). Each new attempt is a new job row whose `retry_of` names the
  attempt before it, so the chain is the history.
- An attempt is tried again when it failed or was lost (its worker went silent
  for two minutes) before the body started, or when the body started and left
  mail it had not settled. A body that failed after settling its mail is not
  run again.
- That holds for a body that exits 0 too. One that settled none of its own mail
  did not do the work (a machine's own runner is given no credential and can
  never settle any), so it is tried again inside the same chain and its row
  says "Finished without settling its mail". Only a body that exits 0 having
  settled part of its batch, because it took less than the whole to stay
  inside its input limit, leaves the rest as fresh mail for a new job.
- Start retries wait 1, 2 and 4 seconds. Retries after a body has started wait
  5, 30 and 120 seconds, so the chain as a whole lasts longer than a loom
  restart: a body that failed only because loom was restarting gets an attempt
  after loom is back.
- When the chain is used up, the unsettled mail stays with the last attempt and
  shows as failed. Nothing runs until fresh mail arrives in the conversation;
  the next job then takes the old mail with the new.
- A job stopped by a person is never retried.
- A queued job does not wait for ever. One that no machine has taken 24 hours
  after it could first be claimed (`QUEUE_DEADLINE_MS`) is ended as failed with
  exit code 31 and is not tried again. Its mail stays with it and shows as
  failed until fresh mail arrives.

A failed job says where it failed by its exit code, the one field kept for a
private conversation (its log tail is dropped, because output can hold the
conversation's words). The tables are in `src/runtime/job-exit.ts`; job history
shows the stage name beside the number (`JobRecord.exitStage`).

The row also keeps who chose the number (`jobs.exit_by`, `JobRecord.exitBy`),
because a machine's own runner may exit with any of these numbers and mean
something of its own. The worker says it when it reports the job:

- `body`: loom's body program, which the worker knows by having given it a
  body's credential.
- `worker`: the worker itself, for a body it could not get running or lost, or
  one a signal ended.
- `runner`: the machine's own runner on a job recorded by an older process worker.
- `loom`: loom itself, for a job no machine took. No worker can report this one.

A stage is named only when the number is in the table of whoever chose it. A
runner's code is shown as the bare number. So is the code of a job that ended
before the column was kept, or was reported by a worker from before it: nobody
said whose it was, and no stage is guessed.

| Code | Stage | Meaning |
| --- | --- | --- |
| 0 | | Success. |
| 1 | body input | Failed before the body knew what it was asked to do. |
| 10 | body stopped | Not a failure: the body saw a Comms Stop and left. loom records the job as stopped if a Stop really is waiting for it; otherwise the exit is an ordinary failure. |
| 11 | body startup | Startup secrets or other startup inputs. |
| 12 | body mail | Taking and accepting mail. |
| 13 | body identity | Loading the agent's memory identity. |
| 14 | body harness | The native model run. |
| 15 | body record | Recording the answer in loom. |
| 16 | body config | The machine's body file could not be read or is not valid. |
| 17 | body envelope | What the worker handed over on stdin is not a body's input. |
| 18 | body assignment | The assignment names a harness or venue this body cannot serve, or one the harness would refuse. No mail has been taken. One exception: mail from a sender nobody looked up turned the job's word after the mail was taken, and the harness always has a shell ("What a body may use"). That mail was taken and not settled; it goes back to the job. |
| 19 | body report | The first report failed validation or Loom refused it for a reason other than the job ending. |
| 20 | body contact | A required call exhausted its contact budget, Loom confirmed the credential or job ended, or a later status report failed. This includes loss of contact during the first report. |
| 21 | worker input | Fetching the private repository input. |
| 22 | worker build | Fetching the house's repository or building its image. |
| 23 | worker launch | Starting the body's process. |
| 24 | worker enroll | Registering the body's credential with loom. |
| 25 | worker release | Handing the started body its input. |
| 26 | worker reap | The body's process could not be watched or reaped to its end. |
| 27 | worker runner | The worker has no matching sign-in directory for the job's account and harness (see "Worker-local account sign-in directories"). |
| 28 | body tools | The body's own tools server, which the harness is given, could not be started. |
| 29 | body killed | The body did not end by itself: a signal ended its process (the system's memory killer, an operator's kill), or its container was ended that way (a container exit of 128 plus a signal's number). The worker reports it; the body said nothing. |
| 30 | worker house | The house's image does not meet the image contract: it does not say it is a house of this layout (`loom.house="2"`), it does not list the job's harness, or it declares a `VOLUME` (see "What a house image must say"). The house has to change, not the machine. |
| 31 | loom unplaced | No machine took the job within the queue deadline (24 hours from when it could first be claimed). Or, at once: the job works on anybody else's word and none of its models has a harness that can enforce that limit ("What a body may use"). Nothing ran; the job is not tried again, and its conversation takes fresh mail. |
| 32 | worker build time | The house was not fetched and built within the build limit (`buildTimeoutMs`). The worker reported on the job all the while. |

Any other code is the runner's own (a builder or a custom runner). A job swept
as lost has no exit code; its log tail says in which state it went silent. When
a body ends by itself before the worker could hand it its input, the job carries
the body's own code (for example 16), not the worker's 25.

### Why a job failed

The exit code says where a job failed. Where one of loom's own programs could
tell, the row also says why (`jobs.failed_reason` and `jobs.failed_detail`,
read as `JobRecord.failedReason`, `failedWhy` and `failedResetsAt`). A reason
is one of a small fixed set, and its detail holds only an HTTP status, a
signal's name from a fixed list, an exit code, a reset time, a limit's name
from a fixed list and, for `unknown`, how the run ended as counted facts (see
"An unknown failure says how it ended" below). Neither can hold a word of the conversation, which is why
both are kept for a private conversation's job where the log tail is dropped.
The list, what a detail may hold, the plain words said for each and what each
means for the next attempt have one home, `src/runtime/job-failure.ts`.

| Reason | Decided from |
| --- | --- |
| `usage-limit` | Claude Code: a `rate_limit_event` whose status is `rejected` (its `resetsAt` becomes the reset time) with an answer whose `error` is `rate_limit`, or an `api_error` of `usage_limit_reached`. Codex: its error message says "usage limit". |
| `rate-limited` | HTTP 429, or an `error` of `rate_limit`, with no rejected window. |
| `overloaded` | HTTP 529, or an `error` of `overloaded`. |
| `api-error` | Any other API error the harness reported, with its HTTP status when it gave one. |
| `context-too-large` | Claude Code: `api_error` is `message_over_context_limit`, or the result's `terminal_reason` is `prompt_too_long`. Codex: its error message names the context window. |
| `max-turns` | Claude Code: the result's subtype is `error_max_turns`. |
| `output-limit` | The body ended the harness because it printed more than the body reads from one run (64 MiB of output and diagnostics together, `HARNESS_OUTPUT_BYTES` in `body-harness.ts`). |
| `timed-out` | `stream-idle`: the model's answer stopped arriving (`api_error` `stream_idle_timeout`; Codex, a disconnected stream). `output-close`: the harness ended well and something it had started kept its output open for a second more. |
| `sign-in-needed` | HTTP 401 or 403, or an `error` of `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `verification_required` or `cloud_credential_error`. This is what a sign-in that ends or is cancelled in the middle of a run shows as. |
| `out-of-memory` | A signal ended the harness and the container's count of processes the memory killer ended (`memory.events`, `oom_kill`) rose during the run. Or a signal ended the body itself and the engine says `State.OOMKilled`, which the worker reads before it removes the container. |
| `killed` | A signal ended the harness (the body says which) or the body (the worker says which), and the memory killer was not seen. |
| `harness-crashed` | The harness left with a code other than 0 and said none of the above. |
| `unknown` | The harness ended and nothing above could be read: for instance it left with 0 and no answer loom could vouch for. A body that failed at "body harness" and said no reason is kept as this, and a row written before reasons were kept at every stage that failed at "body harness" with none is shown as this too. |
| `loom-refused` | The body left at a stage of its own (any but "body harness") because loom answered one of its requests with a refusal or a failure; the detail is the HTTP status loom answered with. A take loom could not complete (the mail stage, exit 12) is this, with 503. |
| `loom-unreachable` | The body left at a stage of its own, or ran out of contact (exit 20), because loom could not be reached or did not answer in time. Kept too for exit 20 when the body said nothing. |
| `body-error` | The body left at a stage of its own and loom's answers were not why: its input, or a check of its own, failed. Kept too for a body that failed at any other stage of its own and said nothing (an older body, a worker that forwards no line). |

Every failed exit of loom's body program leaves a reason on the row (`bodyExitFailure`,
`Jobs.finish`), whatever stage it names, so a job whose container is gone still says why.

Not built (t-2473 left both out; they do not fit its fix): an owner closing mail stuck in their own
conversation (`inbox.dismissResult` acts on action results, not on mail addressed to an agent), and
surfacing a conversation whose turns fail several times in a row at the same stage (page and Tempo
work, with t-2467's Resend). Mail no body can take is now set aside by the take itself
(`ConversationMail.prepareTake`), and every failed body job keeps its stage and a reason, which is what
such a check would read.

#### An unknown failure says how it ended

`unknown` used to say nothing more. Now, for Claude Code, its detail carries
how the run ended, so that the next one is decided by what was seen. Every
field is a bounded whole number, a choice from a fixed list, or yes or no
(`FailureEnding` in `job-failure.ts`; read from the output by `claudeEnding`
in `harness-failure.ts`). No field holds a word the harness printed: a value
that is not in its list is recorded as `other`.

| Field | What it says |
| --- | --- |
| `exitCode`, `signal` | How the harness's process left. |
| `result` | The final `result` event: `none` when there was none, its `subtype` when that is `success`, `error_during_execution`, `error_max_turns`, `error_max_budget_usd` or `error_max_structured_output_retries`, else `other`. |
| `isError`, `resultEmpty`, `stopReason`, `numTurns` | The result's own `is_error`; whether its text was empty; its `stop_reason` (`end_turn`, `max_tokens`, `stop_sequence`, `tool_use`, `pause_turn`, `refusal`, `model_context_window_exceeded`, `tool_deferred`, `none`, `other`); its `num_turns`. |
| `finalText` | Whether the model's last message of its own had words. |
| `toolCalls` | The tools the model called itself, outside any helper it started. |
| `stdoutBytes`, `stdoutLines`, `unparsedLines`, `partialLine` | How much it printed; how many whole lines were no event; whether the output ended in the middle of a line that is no event. |
| `events` | How many events of each kind: `assistant`, `user`, `system`, `result`, `rateLimit`, `stream`, `other`. |
| `quietMs` | Milliseconds from the last thing it printed to its process ending (`runHarnessChild`). |
| `compacted` | Whether a `compact_boundary` event was seen. |
| `refusal` | The step at which the adapter refused a run that left with 0: `decode` (not UTF-8), `line` (a line is not JSON), `event` (no type or session), `session` (another session's event), `message` (an answer not shaped like one), `second-result` (no longer given: a run may come to rest more than once, and its last result is its answer; kept so an older worker's report is still read), `result` (not a success with text), `no-result`, `no-message` (the model said nothing of its own), `empty` (an empty result of a run that called no tool), `mismatch` (the result is not the model's last words). |

The plain words say the short of it: "the harness exited 0 with no final
result after 177 tool calls". The facts travel as the reason does: on the
body's one failure line (now at most 1,200 characters), through
`runtime.finish` and `Jobs.finish`, each of which takes this schema and
refuses anything else. A loom from before these fields refuses them like any
field it does not know, and the worker reports the job again with no reason.

#### A session that did its work and said nothing at the end is done

Claude Code takes its result's text from the last block of the model's last
message. When the model's last turn holds no words (it said what it had to
say before its final tool calls, or only thought), the result is a `success`
with empty text and the process leaves with 0. The adapter used to require the
result to equal the model's last words, so such a run was failed as `unknown`
though all its work was done; two long build sessions ended so on 2026-11-27.
Now a run whose result is a success with empty text, whose last message of the
model's own had no words, and which called at least one tool, is answered:
the answer is loom's fixed line ("The session ended without a final message.
Its steps, and anything it opened or changed, are the record of what it
did."), then, under "The last thing it said, before its final steps:", the
model's last words of its own from that run, if it said any
(`SILENT_ENDING` in `body-harness.ts`). The answer goes through the same
checks and the same path as any other. A run that called no tool and said
nothing still fails as `unknown` (`refusal` `empty`), and so does an empty
result after a last message that had words (`mismatch`).

The harness's adapter decides the reason, inside the body, from those signals
only (`src/runtime/harness-failure.ts`). Claude Code reports them as fields of
its events. Codex reports an error as a message and nothing else, so a few
fixed phrases of Codex's own are matched in it; the phrase is matched and never
copied. The body writes the reason as one line of its error output, after its
one plain line. The worker drops everything else a body prints and keeps that
line only when it is exactly a failure, and reports it with the exit code
(`runtime.finish`, `failed`). The door takes the same schema and refuses
anything else, and so does `Jobs.finish`. A machine's own runner is given no
say. A worker on a loom from before the field was asked for is refused it and
reports the job again without it.

What the harness itself last said (its final error text, and the end of its
diagnostics, cut to 4,000 characters) may hold the conversation's words. It
never leaves the body as the body's error and is never in `log_tail`. The body
writes it as the last step of the work, with the tool `Harness` and the state
`failed`, after the reason in plain words: a sealed step of the session's trace
for a handed-off job that keeps its steps, and a card in the thread for a job in
a member's own thread. Any other job (a wake, a bridge's, one on anybody else's
word) shows it to nobody. The text goes through the same check as every step: a
text that holds a secret the body was handed, or looks like a credential, is
replaced by "Output withheld."

The reason also decides the next attempt (`Jobs.finish`):

- `context-too-large`, `max-turns` and `output-limit` are not tried again: the
  same job would fail the same way. The mail stays with the job, as when a
  chain is used up, until fresh mail arrives.
- `sign-in-needed` is tried again like any other failure. Two bodies renewing
  one sign-in at the same moment can have one refused, and the next attempt
  reads the sign-in the other just wrote ("Two bodies on one account share one
  sign-in directory" in [`../accepted-tradeoffs.md`](../accepted-tradeoffs.md)).
- `usage-limit` or `rate-limited`: the next attempt waits the normal backoff,
  like any other failure, and the failed attempt holds its account to have no
  room (`jobs.limited_until`, `src/runtime/limit-hold.ts`), so placement moves
  the next attempt to another account with room. The hold lasts until the reset
  time the harness gave with the error; for a used-up limit with none, until
  the reset of the fullest window among the account's own and those scoped to
  the model the attempt ran on, as its readings estimate it then (another
  model's limit is not this one's); with no reading either, an hour; a bare 429
  with no reset time, a quarter of an hour; never more than a week. It is on
  the job's row, so a restart of loom or the worker keeps it. When every
  account is out of room the job waits queued. While it waits on held
  accounts it is never failed by the queue deadline: the retry carries the
  hold's end from the start, each poll that cannot place it moves that to the
  latest hold end among its candidates (`jobs.held_until`, never earlier), and
  the 24-hour deadline counts from there. A job failed after that says it
  waited on a usage limit. It is still one of the chain's three.
- Anything else, and a failure with no reason: as before.

The parent thread of a handed-off job is told the reason in plain words after
the stage: "build returned no result for … (body harness: the model's usage
limit was reached; it resets Nov 27, 7:00 PM)". Times are said in the
household's time zone.

### When the worker itself stops

The worker program's own exit code is a different thing from a job's. It prints
one fixed line, `Worker stopped: <reason>`, and exits with the code beside it
(`src/runtime/worker-stop.ts`). The line is never the underlying error's words,
which could hold a credential. 0 means it was asked to stop.

| Code | Reason printed |
| --- | --- |
| 1 | an unexpected failure |
| 40 | expected the path of one configuration file |
| 41 | the configuration file could not be read or is not valid |
| 42 | the token file could not be read |
| 43 | the worker could not be set up from its configuration |
| 44 | the state directory is not a private directory of this user |
| 45 | another worker is running on the state directory |
| 46 | a process a previous worker left running could not be ended |
| 47 | the first health report to loom failed |
| 48 | the account usage refresh stopped |
| 49 | a body it started could not be ended, so it takes no more work |
| 50 | the account command did not complete (`--account-usage`) |
| 51 | `--account-signin` was removed; the line says what to use instead (see "Signing in from anywhere" in [`accounts.md`](accounts.md)) |
| 52 | a path the configuration gives to containers, or an engine socket, cannot be used: a mounted directory that is not an existing directory of this user written as its real path, an engine socket that is not an existing socket, a source or a socket not written as a plain absolute path, a harness named under accountLogins in anything but lower-case letters, digits, - and _, a mount target that is not a plain path under the home of the house or that is or holds its repository, a mounted directory that overlaps another or a protected host path, or a request to pass an engine socket into a house. The line ends with the configuration key at fault in brackets, for example `(container.mounts.art[1].source)`: a key, never a path (see "Mounted directories" under "Container bodies") |
| 53 | the configuration has a key that a worker with container bodies no longer takes: it builds each house itself from the agent's repository, mounts are listed by agent, and where a sign-in appears in a house is the same in every house. The line ends with the key in brackets: `(build)`, `(runners)`, `(accountRunners)`, `(container.mounts)` or the `target` of a sign-in directory, as in `(accountLogins.subscription-a.claude.target)` (see "Container bodies") |
| 54 | git 2.32.0 or later, which fetches each house's repository, could not be run on this machine |
| 55 | the directory the worker is installed in cannot give containers the body program: dist/body.js or a package it depends on is not inside it (its packages must be in its own node_modules, as a global npm install puts them) |
| 56 | the directory the worker is installed in has no definition of the core house (house/core/Housefile), which every house is built on |
| 57 | another worker on this machine already uses the engine or a sign-in directory this configuration names: one worker runs a machine's houses. The line ends with the key of the one that is in use, in brackets: `(container.socket)` or `(accountLogins.subscription-a.claude.source)` (see "One worker for an engine") |
| 58 | body jobs require a container engine. Configure `container.socket` and remove `build`, `runners` and `accountRunners`, or set `reportOnly` to report machine health without taking jobs. |

A worker that stops cannot report its own end, so loom records the job it held
only as lost ("its worker stopped reporting"). Which stage stopped the worker
is in that machine's log, by this line and code.

Mail that cannot become a job at all (the agent was removed, or has no run
settings or no model) leaves no job row. loom tells the agent's owners why in a
notice, once, and closes the notice when the mail is admitted.

## Several jobs at once

```json
{"slots": 4, "accountSlots": {"claude": 4, "codex": 1}}
```

`slots` is how many jobs a worker runs side by side: an integer from 1 to 16.
The default is 4. Each slot shares the same worker and engine. Memory, disk and GPU are not counted.

What two jobs on one worker never have at the same time:

- **An account's sign-in for one harness, beyond `accountSlots` bodies.**
  `accountSlots` is how many bodies of one harness may run on one account at
  once. It is one number for every harness (`"accountSlots": 2`), or a number
  for each harness named (`{"codex": 2}`); never more than `slots`. A harness
  it does not name has its default: **1 for `codex`, 4 for every other**, or
  `slots` when that is fewer. Bodies on one account share its sign-in for their
  harness, as several sessions of one person do; bodies of two harnesses on one
  account share nothing and do not wait for each other. A job placed on an
  account that is full is claimed, fetched and built, and then waits for one
  of its bodies to end. Two programs renewing one sign-in at the same moment
  can leave one of them refused. What each harness's program does about that,
  and why Codex's bodies run one at a time until a machine says otherwise, is in
  "Worker-local account sign-in directories" and in "Two bodies on one account
  share one sign-in directory" in
  [`../accepted-tradeoffs.md`](../accepted-tradeoffs.md).
- **A port** a job publishes on the machine, on whatever address: always one
  body's at a time.
- **An image build.** The worker builds different houses side by side and builds one image once for every job that wants it.

A job that waits is reported to loom as starting all the while, takes what it
needs all at once and in the order jobs asked, and stops waiting when it is
stopped. Only a running body holds a place on an account or a port: a job that
is still building holds neither.

A Stop ends its own job and no other, whether that job is building, waiting or
running; a build other jobs are waiting on goes on. When the worker is asked to
stop, every slot ends its body and the worker exits when each has. As with one
slot, a stopping worker reports nothing to loom for the jobs it held: loom
records each as lost after two minutes of silence and tries its work again.

## What a killed worker leaves, and how the next one ends it

A worker that is killed cannot stop its bodies: each is a process group of its
own, or a container, and goes on running while loom marks the job lost and
queues the work again. So before it reports or claims anything, a worker ends
what the worker before it left on the machine. If it cannot, it does not start.

- The worker keeps a state directory: `state` in its configuration, or
  `loom-worker-<uid>-<hash of box>` under the temporary directory. It must be a
  directory of the worker's user alone (mode 0700); the worker creates it. Each
  body's scratch directory is made inside it, beside a record of the body's
  process group. A build command's process group is recorded too. Records and
  scratch directories are removed when the process ends.
- At start, a recorded process group is killed only when its leader is still
  the recorded process (same pid and same start time). On Linux, every process
  whose environment names a left scratch directory is killed as well, which
  finds a body's descendants after the leader has gone. Scratch directories are
  then removed, with whatever a harness left in them.
- Container bodies carry the labels `loom.job` and `loom.box`. At start the
  worker removes every container labelled as a job of its machine.
- Only one worker may hold a state directory. A second one started on it while
  the first is alive stops with an error.

What this does not cover is listed in `docs/accepted-tradeoffs.md` under
"Running work".

Mail and its answer. A body takes its mail, reports it received (`conversation.accept`:
the sender sees it delivered) and settles it (`conversation.confirm`) only after
the answer is recorded. loom itself settles the mail in the same write as a
thread reply or a bridge reply, so a body that dies after answering cannot have
the mail answered again, and a body that dies before answering leaves the mail
for the next attempt.

The fresh `sharedRoot` mounts these authenticated runner operations on the
same shared connection and write/receipt boundary. The canonical current bearer
runner proof supplies the machine identity; runner-labelled cookies are refused.
Only that live machine may claim or report its jobs; caller-supplied machine identity is refused.
It receives model roles from the trusted root's `modelRoles()` configuration,
never from a worker request. A root without configured roles leaves work queued.
`runtime.next` and heartbeat receipt replays are refused, so an old claim or
`active:true` cannot restore a finished job. The worker already uses a fresh id
for each new claim or heartbeat. Other report receipts are
checked against current machine/job authority before replay.

The root owns the silence sweep and closes it on shutdown. Terminal source
notifications run after the job effect and receipt commit. Private Comms briefs
and log words do not enter assignments, job storage or receipt fingerprints;
ephemeral private input and current-body credentials need their separate door.
Native harness adapters and switching an installed server to the fresh root are
separate work; an executable and root factory alone do not deploy a worker.

## Container bodies

Add `"container": {"socket":"/run/docker.sock"}` to the configuration to run
each body in a container through the local Docker Engine API. The socket must be
there when the worker starts. A worker with container bodies runs any agent's
house with nothing set up on the machine for that agent: it needs the engine,
`git`, and its own configuration.

```json
{
  "url": "https://loom.example",
  "box": "workshop",
  "tokenFile": "/home/worker/.config/loom-worker/token",
  "container": {"socket": "/run/user/1000/podman/podman.sock", "runtime": "crun"}
}
```

Such a worker has no `build` command, no `runners` and no `accountRunners`. A
configuration that has `container` and one of them, or `container.mounts` as one
list, stops the worker with exit code 53 and the key that must go. A machine
with no `git`, or one older than 2.32, stops it with 54 (the worker runs no
older git at all: see "The worker builds a house itself").

**How the worker must be installed.** Every container is given the directory the
worker is installed in, and nothing else of it, to run the body program from. So
`dist/body.js` and every package in the worker's own `package.json`
`dependencies` must be inside that directory, in its own `node_modules`:

- supported: `npm install -g`; a release directory or a checkout with
  `npm install` run in it;
- not supported: a project that depends on the worker, where npm hoists the
  worker's packages into the project's `node_modules`; the npx cache; pnpm, which
  links packages in from a store.

A worker installed the second way stops at start with exit code 55: the body
program would fail to load in every container.

### One worker for an engine

One worker runs a machine's houses, and the worker holds that itself. Before it
takes any work, a worker with container bodies holds to itself its engine (by
the real path of `container.socket`) and every sign-in directory under
`accountLogins` (by its real path). A second worker that names the same engine
or one of the same directories stops at start with exit code 57 and the key of
the one in use, whatever its own state directory, configuration file or user.
What is held is released when the worker ends, however it ends: one that was
killed blocks nobody.

Two things rest on it. The core house is built once for an engine and removed
only when no house there is built on it, which one worker can know and two
cannot. And the number of bodies that share one account's sign-in
(`accountSlots`) is counted by the one worker that mounts it.

On Linux what is held is a name in the system's table of listening sockets (an
abstract socket named for the path's digest): no file is made anywhere, and
nothing is put in a sign-in directory. Elsewhere it is a socket file in the
temporary directory. So "a machine" here is what shares that table: two engines
on one computer, each with its own socket and its own sign-in directories, are
two machines and may each have a worker; so are two users with an engine each.
A worker run inside a container with a network of its own does not see the
host's table, and is not held apart from a worker on the host by this: do not
give two such workers one engine socket or one sign-in directory.

### The worker builds a house itself

A job's house is what its agent's run settings say: a repository, the path of a
Housefile in it, and a branch ("Agent house settings"). An empty Housefile path
is a house with no Housefile of its own: the core house with the repository
copied in ("The core house").

1. **Fetch.** The worker keeps one bare mirror for each repository under its
   state directory (`houses/`), fetches the job's branch into it with the
   machine's `git`, and reads which commit that is. A mirror holds git's objects
   and nothing that says where they came from: no remote, and no `FETCH_HEAD`.
   It keeps the eight mirrors used most recently; older ones are removed beside
   the work, never one being fetched or read. A job whose repository's mirror is
   being removed waits for the removal and fetches the repository afresh.
2. **Find or build.** The image of that repository, Housefile and commit, built
   on this week's core house, is named
   `localhost/loom-house-<16 hex>:<commit>-<the core's tag>`. If the engine has
   it, it is used. If not, the worker first builds the core house unless the
   engine has that ("The core house"), then streams the commit's files, as a
   tar it writes itself, to the engine's `/build` as the build context, with the
   Housefile's path and one build argument, `LOOM_CORE`, which is the core
   house's image. One build runs at a time for one image; a second job that
   wants it waits for the same build.
3. **Start.** The worker checks that the image is a house of this layout that
   serves the job's harness, and creates the container. How a body starts in
   it is the layout's, the same for every house ("The layout of every house").

The worker never checks a repository out, never reads the Housefile and never
runs anything from a repository, and neither does git on its behalf. The Housefile is the whole definition of a
house: it must build from what the repository holds and what the engine can pull.
The worker passes one build argument to a build, `LOOM_CORE`, and no secret,
host path or socket.

**How an agent changes its own house.** It commits the change (a package in its
Housefile, a file in its repository) to the branch its run settings name and
pushes; nothing else is needed. A job keeps the repository, Housefile and branch
recorded when it was queued, but not a commit: the worker reads the branch's
head when it fetches for the job, at the job's build stage, after it has claimed
it. So the push reaches the next job the worker builds from that branch, a job
already queued included, and the first such job builds the new image (that
build's time is the job's). A job already running is not touched: its container
runs the image it was started from, and nothing rebuilds under it; to work with
the new house now, the agent installs what it needs in its running house for
this job as well. Changing which repository, Housefile or branch is the house
is a run-settings change ("Agent house settings"), not a push. Which commit a
job ran in: the body sees it as `LOOM_HOUSE_COMMIT` (below, "What a house image must say"),
and loom keeps the image the worker reported, which ends in `:<commit>-<the
core's tag>`, as the job's `build` when it starts running.

The build context is written by the worker itself, from the commit's tree. git
is used as a store of objects and nothing else: the worker asks it for the list
of the commit's files and for each file's bytes, and writes the tar stream that
goes to the engine. Every regular file is in it byte for byte, executable or
not as the commit says; every symbolic link is in it as a link, with the target
the commit gives it. Nothing else is: a submodule's entry is skipped (another
repository's commit, which is not fetched), Git LFS files are the small pointer
files the commit holds, and no owner or time is the repository's (every entry
is root's, at time 0).

No file of a repository is interpreted on the host, by the worker or by git: not
`.gitattributes` (nothing is left out, substituted or converted, whatever it
says), not `.gitmodules`, no filter, and no signature is checked. git reads the
repository's commit and tree objects to find the files, and hands over file
contents unread.

A context has limits, and a house past one fails as a failed build (exit code
22) before anything is sent to the engine: 100 MiB for one file, 1 GiB for the
bytes of all the files together (the headers written around them are not
counted), 50,000 files and links, and 4,096 bytes for a file's name or a link's
target. The same goes for a tree the worker will not write:

- a name that is not UTF-8, is absolute, or has an empty, `.` or `..` part;
- one name twice, or a name that passes through another entry (`a` and `a/x`
  where `a` is a file or a link), which only a hand-made tree can hold;
- a link whose target is empty or holds a NUL byte; or whose target is not
  UTF-8 and is longer than 100 bytes. A shorter target is written as its bytes,
  UTF-8 or not.

Names and targets longer than 100 bytes are written in a pax extended header.

**git 2.32 is the oldest the worker runs.** That is what the fetch needs: no
`FETCH_HEAD` (2.29), settings given in the environment (2.31), and no per-user
configuration file (2.32). An older git would fetch without the worker's
settings, so it is not run at all.

**Only `https://` repositories are fetched.** A job whose house is anything else
(an `ssh` address, a path) fails as a failed build (exit code 22). So does one
whose address holds a `@` or a backslash, whose branch is not a plain name (at
most 200 of letters, digits, `.`, `_`, `/`, `-`, beginning with a letter or a
digit; no `..`, no `//`, not ending in `/`, `.` or `.lock`) or whose Housefile
path is not a plain relative one. `git` is run with none of the
machine user's configuration: no stored credentials or helpers, no rewrites, no
hooks, no prompt, no other protocol, no redirects. So a job can never fetch with
the machine user's own access.

**A private repository.** When the agent's house names a repository secret
(`secrets.houseSet`), loom hands it to the worker for that job, and the worker
gives it to that one `git fetch` as a header for the repository's own address.
It is in no command line, not in the mirror, not in the build context or the
image, and in nothing the worker prints or reports. The secret's value is either
`user:password`, or a token alone, which is sent as the password of the user
`x-access-token` (GitHub takes that; where a host wants another user name,
write the secret as `user:token`). A registry that needs a sign-in
for a Housefile's `FROM` is the engine's own to be signed in to.

**While a house builds, the job is not lost.** The worker goes on reporting the
job as starting every 15 seconds for as long as the fetch and the build take.
`buildTimeoutMs` is how long they may take together: 30 minutes when it is left
out, 60 at most. A job still waiting then fails with exit code 32, "the build ran
out of time", and is tried again by loom like any failed start. A house being
built takes one of the worker's slots and no more: a job of another house is
claimed by a free slot, finds its image and starts. With every slot taken,
further jobs for this machine wait in loom's queue; they are not claimed and not
lost.

**What is kept on the disk.** A house image holds no copy of loom. Its name
depends on its own commit and on the core house, and on nothing else of the
worker: deploying a new loom rebuilds a house only when it changes the core
house's definition. After a build, once the job has its image, the worker looks after the
disk beside whatever it does next: it lists loom's own house images, keeps the
two newest of each house and the ten newest in all, and removes the rest.
Newest means used most recently by this worker: an image is used when a job is
given it, built or found. (The engine's own time for an image is when its last
layer was made, which for one built again from the engine's cache is long ago;
that time ranks only the images this worker has not used since it started.) So
the image a build has just made is the newest of its house.

House images a worker built before houses were built on a core are named
`localhost/loom-house-<16 hex>:<commit>`, with no core's tag. No job can be
given one again, so every one of them is removed in the same upkeep, whichever
house it was of; one a container still runs in is refused by the engine and
removed in a later upkeep.

Beyond those counts one kind of image is kept: one a job holds, or whose build
is still being finished. A job holds its image from the moment it knows which
one it wants until its body has ended or the job has ended without one, and
that is asked again at the moment of each removal. Once nobody holds an image it
counts like any other. An image a container uses is never removed either: the
engine refuses. A job that wants an image whose removal is under way waits for
the removal and builds the image again. The worker then asks the
engine to remove images that have no name and are older than a day, and build
cache unused for a week. That last request reaches every unnamed image on the
engine, not only loom's (see "A worker treats its engine's unnamed leftovers as
its own to remove" in [`../accepted-tradeoffs.md`](../accepted-tradeoffs.md)).

Core house images are not counted among the ten. One is kept for as long as a
house image that is kept was built on it, or a job is building it or building
on it; every other is removed in the same upkeep. So there are never more core
images than house images kept, and in practice two: this week's, and last
week's while a house built on it is still among the newest two of its house. A
core image shares its layers with the houses built on it, so removing one frees
only what no house still uses.

This upkeep is no job's: it is outside every build's limit, has five minutes of
its own, and runs one at a time. When the images cannot be listed (the engine
does not answer, or its answer is longer than 4 MiB) nothing is removed and the
worker prints `Worker could not look at its house images: old ones stay until it
can`; it looks again after the next build.

### The core house

loom provides the house every house starts from: a current Debian with its
updates applied, basic tools (git, curl, jq, ripgrep, python3, an ssh client),
Node at `/usr/local/bin/node`, Claude Code and Codex at pinned versions, the
layout below, a body file for each of those two harnesses, and both labels of
the image contract. It is a house by itself.

**loom ships its definition and no image.** The definition is the directory
`house/core` of the worker's own install: a Housefile and the two body files it
copies. A worker reads it once when it starts; an install without it stops the
worker with exit code 56. The first time a house needs the core, the worker has
its engine build it, from those files and from public addresses, with no build
argument. A machine that has just had its worker installed needs nothing else.

**Its name is its definition and the week.** The image is
`localhost/loom-core:<16 hex of the definition's digest>-<year>w<week>`, the
ISO week in UTC (`2026w47`). So the core is built again when a new loom changes
the definition, and once in every new week, which is what keeps the system in
it current without anyone doing anything.

**A house says which core it was built on**, in its own image's name. A new core
therefore means each house is built again, once, on its next job: the engine
reuses every step of the house's own Housefile that it can, but a step after
`FROM` runs again when the core's layers changed. A job that already has its
image is never disturbed: it holds that image, and the core it was built on
stays until no kept house image names it ("What is kept on the disk").

**The core's build is a build like a house's.** It counts toward the same
`buildTimeoutMs` as the house that waits for it, the job is reported as starting
all the while, two houses that need it wait on one build, and a core that
cannot be built fails each waiting job as a failed build (exit code 22) or as
out of time (32). What the engine built is checked against the image contract
before any house is built on it; an image that fails it is removed again.

**An agent's Housefile starts from it:**

```dockerfile
ARG LOOM_CORE
FROM ${LOOM_CORE}

# Furniture: this agent's extra tools, its links, its git identity.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

COPY . /home/agent/repo
```

Everything of the layout and the contract comes with the core. A Housefile
changes what it wants to: a body file of its own over the core's, another
harness and the label that lists it.

**An agent with no Housefile** (an empty Housefile path in its run settings) gets
the core with its repository copied in. The worker writes that build itself, in
two parts: the commit's files in a directory `repository/`, and beside it a
Housefile of three lines (`ARG LOOM_CORE`, `FROM ${LOOM_CORE}`,
`COPY repository/ /home/agent/repo/`). The Housefile is not in what is copied,
so nothing has to be removed from the image and no step runs in it. Nothing of
the repository is at the top of the build's files: a file of its own named
`Housefile` or `repository` meets nothing, and its own `.dockerignore` is an
ordinary file one directory down that leaves nothing out. Every file of the
commit is in the house.

**A Housefile that does not start from the core still works**, when the image
it makes meets the contract and the layout by itself. Its build is given
`LOOM_CORE` like every build and leaves it unused. The core is built first all
the same, and the house's image is still named for it, so such a house too is
built again each week, from the engine's cache.

**The core is built for Linux on x86-64.** Its Housefile fetches the `linux-x64`
builds of Node and Claude Code. On another architecture the core does not build
and every job fails as a failed build (exit code 22).

For the pinned agy install and household sign-in setup, see [Gemini Neon frozen reviews](gemini-reviews.md).

### The layout of every house

Where things are inside a house is loom's to say, and it is the same in every
house on every machine. No machine's configuration and no label of an image
says any of it. Nothing in it is named for an agent: who lives in a house is
the repository it was built from.

| What | Where, in every container | Who puts it there |
| --- | --- | --- |
| The home | `/home/agent` | the image; the worker sets `HOME` to it |
| The agent's repository | `/home/agent/repo` | the image (`COPY . /home/agent/repo`); a body starts there |
| Node | `/usr/local/bin/node` | the image (the core house) |
| A harness's body file | `/etc/loom/body/<harness>.json` | the image (the core house, for `claude` and `codex`) |
| The job's account's sign-in, for its harness | `/run/loom/login/<harness>` | the worker mounts it |
| loom's own program | `/opt/loom` | the worker mounts it, read-only |
| The Loom CLI for a model job | `/usr/local/bin/loom` | the worker mounts a read-only shell script from private worker state; it runs the CLI inside the mounted program |
| An agent's mounted directories | under `/home/agent`, at the path the configuration gives | the worker mounts them |
| Where a harness keeps its sessions | `/home/agent/.claude` for Claude Code; no place for another harness yet | the image makes it (the core house); the container's own, gone with the body |

A model job with full shell reach can use `loom note read <path>`,
`loom note list [prefix]`, and `loom note write <path> --lifespan short`.
Use `loom note pin <path>` to keep a note through expiry, `loom note unpin <path>`
to return to its lifespan, and `loom note delete <path>` to remove it and its attachments.
A write reads text from standard input or `--body`. All six commands accept
`--json`. For a retried change, pass the same `--id` and the same arguments.
When the CLI generates an ID, it prints it on stderr before sending the request.
Attach a file from the job’s working or scratch directory with
`loom note attach <path> <file>`. Use `--name` to choose its name on the
note and `--type` to record its media type. Files may be empty or up to 10 MiB.
To download an attachment, redirect `loom note file <path> <name>` to a local
file. Successful output contains the attachment bytes, including for binary files.
The body binds these commands to its agent and enforces the room's tool denials.
The shell's local credential expires with the job.

The home is fixed and the user is not: a body runs as the image's `USER`. **The
core house has no `USER` line, so a body in it runs as the container's root.**
With a rootless engine the container's root is the worker's own user outside
the container: it is the one user that can write a mounted sign-in directory,
and it can reach nothing on the machine but what the worker mounted. Inside the
container it can change any file of its house, which lasts as long as that
container. With an engine that runs as root, a house that keeps the core's
root runs as the machine's root inside its container; a house for such a
machine sets a `USER` that can write the sign-in directory.

**Sessions.** A body of a Discord or Slack conversation whose job works on its
owners' word, or is the agent's own work, continues the session
the last such body of that conversation left: loom hands it the session, it puts the
files back in the harness's own directory, and hands them back to loom when it
has answered ([accepted-tradeoffs.md](../accepted-tradeoffs.md), "A harness
session is kept between bodies"). It does so only where that directory is the
body's alone. In a house it is: the directory is in the container's own home,
and the account's sign-in is mounted somewhere else (`/run/loom/login/<harness>`).
The worker always tells the body, `LOOM_BODY_OWN_HARNESS=1` or `=0`, so a value
set in the image never stands: 1 unless one of the agent's mounted directories
is, holds, or is inside that place. The body also refuses when the place, or any
step from the home down to it, is a link and not a real directory. **An agent
mount at `.claude`, or anywhere under it, turns this off for that agent's
bodies:** each then starts fresh with what was said before. A house that sets
`CLAUDE_CONFIG_DIR` to anywhere but `/home/agent/.claude` turns it off too, and
so does a house whose image has no such directory: a body never makes it. A body whose job works
on anybody else's word keeps and continues none anywhere ("What a body may use").

A repository must not assume its own name in a path, a home other than `$HOME`,
that its checkout is anywhere but `$HOME/repo` (the directory a body starts in),
that a sign-in is anywhere but `/run/loom/login/<harness>`, or that it runs as a
user of some name. A house that wants an older path makes a link to the fixed
one in its Housefile.

### What a house image must say

A house image says two things with labels. A house that starts from the core
house has both from it; this is what the core's own Housefile says:

```dockerfile
LABEL loom.house="2" \
      loom.house.harnesses="claude codex"
```

- `loom.house` is the version of this contract and of the layout above: `2`.
  An image that says `1` was built for the layout before it, where labels named
  the node program and the body files, and is refused.
- `loom.house.harnesses` names the harnesses the house serves, with a space
  between. It is what houses differ in that the worker must know before it
  starts a body.
- The image declares no `VOLUME` and keeps nothing at `/opt/loom`.
- The image has node at `/usr/local/bin/node`, tini at `/usr/bin/tini`, and for
  each harness it lists a body file at `/etc/loom/body/<harness>.json` (see
  "Private body bootstrap"). A house that starts from the core has tini from it.

The body's command is
`/usr/bin/tini -g -- /usr/local/bin/node /opt/loom/dist/body.js /etc/loom/body/<harness>.json`.
tini is PID 1: it collects every orphan the body's tools leave (with node as
PID 1 each one stayed a zombie until the container ended), it passes a signal
sent to the container on to the body's whole process group, the harness and
its tools with it, and it ends as the body does, with its exit code or 128 and
the signal's number. Removing the container kills PID 1, and with it everything
in the container. The body is started
in `/home/agent/repo` with the image's `ENV` and as the image's `USER`. The
worker sets these variables whatever the image says (an image's `ENV` of the
same name does not hold): `HOME=/home/agent`, `LOOM_BODY_SCRATCH=/tmp`, and what
the house was built from: `LOOM_HOUSE_REPOSITORY` (the `https` address as it
was fetched, which never holds a credential), `LOOM_HOUSE_BRANCH` (the branch
in the job's settings) and `LOOM_HOUSE_COMMIT` (the full id of the commit the
image was built from, taken from the image's own name: for an image found
already built, that is the commit it was built at, not where the branch is
now). A house with no Housefile is told the same three. With them a repository
can make the copy of itself at `/home/agent/repo` a checkout of exactly that
commit. The image's `WORKDIR` is not read. `/opt/loom` is
the directory the worker itself is installed in, mounted read-only: every body
runs the body program of the loom that is running the worker, and no image
carries one. The body program is JavaScript only, so any node that loom supports
runs it.

Everything of this that an image's own description shows is checked before a
container is made of it: the two labels, and that the image and its base
declare no `VOLUME`. An image that fails one fails that job with exit code 30,
and the job's line names the label or rule, as in `the house image does not meet
the image contract (loom.house.harnesses)`. The worker goes on with its next job.

What the description does not show is checked by nothing: whether node, the
body file and the repository are really in the image at their places. An image
without node there fails when the body is started (exit code 23), and so does
one with no `/home/agent/repo`; one whose body file is not there fails in the
body program (exit code 16).

### The container

The worker creates a uniquely named non-TTY container, inspects its mounts,
attaches its pipes, then starts it. Image-declared volumes and any other
unexpected mounts cause rejection and removal before starting. It releases
the assignment on stdin only after loom's running
acknowledgement. It requests GPU devices only for `run.gpu`; it publishes only
the assignment's explicit TCP address/port pairs, mapping each to the same port
inside. It asks for the `runc` runtime by name, or for `crun` when
`container.runtime` says `"crun"`; no other name is accepted and nothing is
discovered, so the operator states which of the two their engine has. It
disables privileged mode and automatic port publishing, and disables Docker's persistent log driver. The body is
loom's own body program and is handed a credential on its input, so what the
container prints is read and dropped: the body reports for itself. A failed
capability request fails the launch; there is no fallback to a host process or
a container with broader settings. The worker's ambient environment is never
copied into the container.

The host engine is reserved for the worker. A configuration with
`container.nestedSocket` stops at startup (exit 52), including when the path
names a second engine. A job requesting `run.nestedContainers` cannot start.

### Mounted directories

`container.mounts` lists, for an agent, directories of this machine that every
container of that agent's bodies is given: a little state a house keeps between
bodies, or a read-only mirror of a repository. It is keyed by agent id. A body
gets its own agent's list and no other agent's; an agent with no list gets none,
and needs none to run.

```json
{
  "container": {
    "socket": "/run/user/1000/podman/podman.sock",
    "runtime": "crun",
    "mounts": {
      "art": [
        {"source": "/var/lib/houses/art/stamps", "target": ".local/state/stamps", "readOnly": false},
        {"source": "/var/lib/houses/art/mirror", "target": "mirror"}
      ],
      "mark": [
        {"source": "/var/lib/houses/mark/stamps", "target": ".local/state/stamps", "readOnly": false}
      ]
    }
  }
}
```

Beside these, every container is given the directory the worker is installed in,
read-only, at `/opt/loom` ("What a house image must say"). It takes part in the
rules below like a configured directory, except that it need not belong to the
worker's user; when it is at fault the line names "the directory the worker is
installed in".

`readOnly` is true unless the entry says false. The rules below are checked once,
when the worker starts. A configuration that breaks one stops the worker with
exit code 52 before it takes any work. The same rules hold for the sign-in
directories of `accountLogins`.

- `source` is an absolute path to an existing directory that belongs to the
  worker's user. Neither it nor any directory above it is a symbolic link: it is
  written as its real path, with no `.`, `..`, doubled or trailing slash.
- `target` is where the directory lands under the house's home: a relative
  path, written as plainly, so `.local/state/stamps` is
  `/home/agent/.local/state/stamps` in the container. It does not start with
  `/` and does not climb. It is not `repo` (the agent's repository) and does not
  hold it; it may be inside it.
- No target is, holds or is inside the target of another directory that can be
  in the same container: another mount of the same agent. (A sign-in directory
  and `/opt/loom` are outside the home, where no mount's target can be.) Two agents' mounts are never in one container and may use the
  same target. None is, holds or is inside `/var/run/docker.sock` or
  `/run/docker.sock` (the same place in most images, where a mount at `/run`
  would hide the socket).
- `container.socket` is written
  as plainly and names an existing Unix socket. It may be reached through a
  symbolic link, as `/var/run/docker.sock` is on most machines where `/var/run`
  links to `/run`: the worker follows it once, at start, and the rules below
  hold for the socket as it is written and for where it really is. It need not
  belong to the worker's user. A socket that is
  not there, or not plainly written, stops the worker at start with 52 whether
  or not anything is mounted. That changes two older answers: a missing
  `container.socket` used to stop the worker with 46 when it first asked the
  engine, and a relative one used to be 41.
- No two mounted directories (every agent's mounts, every sign-in directory and
  the worker's own directory, taken together) have sources that are the same, or
  one inside the other. Otherwise a body could be handed another agent's
  directory or another account's sign-in under another name, a read-only
  directory could be written under a second one, or a body could change the
  program every other body runs.
- No mounted directory's source is, holds or is inside the engine socket, the
  worker's state directory (`state`, or its default place) or its token file
  (`tokenFile`). Each is compared both as it is written and where it
  really is, so a body can reach neither the thing nor a link that leads to it. A body that could reach the engine's socket would hold the
  engine. One that could write the state directory could change what the next
  worker ends at start. The token is the machine's.

A path that is written wrongly (a relative one, say) breaks these rules like any
other and is exit code 52, not 41: the configuration file's own check reads only
that each of these is a string. The line the worker stops with ends with the
key of the entry at fault, such as `(container.mounts.art[1].source)`,
`(accountLogins.subscription-a.claude.target)` or `(container.socket)`; of two
entries that overlap it names the later. It names an account's id and a harness
at most, never a path.

The paths are fixed when the worker starts; a later change to the file changes
nothing until the worker is started again. The directory itself is looked at
only then. One that is removed or replaced afterwards is the operator's to
answer for.

After creating a container and before starting it, the worker reads the
container's mounts back from the engine. They must be exactly the ones it asked
for: each a bind mount of the same source at the same target, writable or
read-only as asked, and no others. Anything else, an image's declared volume
included, removes the container unstarted and fails the launch (exit code 23).

The paths are this machine's own. The worker puts no mount path, credential or
file content in anything it prints or reports of its own: not in the line it
stops with, a failed start's report, the startup envelope, a container's labels
or its environment. What a body's container prints is not passed on at all: the
body program holds a credential, so the worker reads its output and drops it.

`container.setupTimeoutMs` and `container.cleanupTimeoutMs` each default to
30,000 and accept integers from 1 through 300,000. Setup bounds create, attach
and start together. A running body has no time limit. After either output ends
or Docker reports an exit, the cleanup deadline bounds waiting for the other.
Cancellation removes the container forcibly with a separate cleanup deadline,
including after an uncertain start response. The worker waits for removal
acknowledgement before reporting completion or allowing a start retry. Failed
removal stops the slot. Requests are not retried. A lost create response can leave
an inert, never-started container if creation completes after cleanup; its unique
name and `loom.job`/`loom.agent` labels identify it for operator reconciliation.

The wire format follows Docker's [Engine API](https://docs.docker.com/reference/api/engine/version/v1.56/)
create, attach, start, wait and remove endpoints. The worker uses the explicitly
configured local Unix socket and unversioned routes; it does not start or install
an engine.

Another engine that serves the same routes on a Unix socket is used the same
way. `scripts/check-container-engine.mjs` runs the built worker against a socket
you name (a house fetched and built, bodies started in it, then the raw answers
to a few requests) and prints what the engine took and what it refused. It builds a
stand-in core house and a house on it and starts bodies in the fixed layout.
With `--core` it also builds the real core house from `house/core` (which
downloads the harnesses and takes some minutes) and runs two bodies on it, one
in a house with no Housefile whose repository has an ignore file that lets
through one name only, one in a house whose own `ENV` names the three
`LOOM_HOUSE_` variables. It prints what each body found: node's version and
Claude Code's checksum against the pins, what `claude --version` and
`codex --version` print, where each harness looks for its sign-in (the
variable, the link and whether the mounted directory can be written; no sign-in
is read), every file of the repository, and the three `LOOM_HOUSE_` values.

**One run, with `--core`, on 2026-11-17**, against rootless podman 5.4.2 with
crun and git 2.47.3, on x86-64; it ended with exit code 0. What it showed:

- The real core house built through the engine, 1.29 GB, with the labels
  `loom.house="2"` and `loom.house.harnesses="claude codex"`, no volume and no
  user.
- podman took the core's local name from the `LOOM_CORE` build argument: houses
  were built `FROM` it with nothing pulled.
- A house with no Housefile built on it, and its body found every file of the
  commit, the one its `.dockerignore` would have left out among them.
- In a body: node v24.18.1 at `/usr/local/bin/node`; Claude Code 2.1.326, whose
  installed file has the pinned checksum; Codex 0.167.0; each answered
  `--version`. `HOME` was `/home/agent`, the working directory
  `/home/agent/repo`, the user id 0.
- Claude Code's sign-in place was `/run/loom/login/claude` (the variable),
  Codex's `auth.json` a link into `/run/loom/login/codex`, and the mounted
  sign-in directory could be written.
- A house whose image sets `HOME` and the three `LOOM_HOUSE_` names itself still
  gave its body the worker's values.
- The upkeep after a build removed a house image of the earlier naming that the
  previous worker had left.

What that run did not show: a harness signing in or renewing from the mounted
directory, a model being called, or two bodies renewing at once.

An earlier form of the script, which started bodies in an image already there,
was run against the same podman on the same day and showed: podman takes these requests, reports a
container's mounts in the same form, and honours the `none` log driver. It
ignores the runtime's name and runs the runtime it is itself configured with,
whichever of the two the worker asks for. It also creates a bind mount's source
directory when that is missing, where Docker refuses the container.

### Worker-local account sign-in directories

A subscription sign-in is a directory of files that the provider's program
rewrites when it renews. It cannot be baked into an image. With container
bodies, `accountLogins` names that directory for each account, keyed first by the account ID, then by harness.

```json
{
  "accountLogins": {
    "subscription-a": {
      "claude": {"source": "/home/worker/logins/subscription-a/claude"}
    },
    "subscription-b": {
      "claude": {"source": "/home/worker/logins/subscription-b/claude"}
    }
  }
}
```

A job placed on an account, for a harness, gets exactly that one directory in
its container, at `/run/loom/login/<harness>` ("The layout of every house"),
mounted read-write so the program can renew. An entry gives only the machine's
directory. Where it appears is the same in every house, and the house points
its harness there (a variable for Claude Code, a link for Codex). An entry
that still has a `target` stops the worker with exit code 53, naming the key. No other account's
directory, and no other harness's, is ever mounted into that container.

When this map is present, every job needs an exact account/harness entry. A job
without one fails before the builder or the body starts (exit code 27). It never
runs without a sign-in directory and never with another account's.

`source` follows the rules of "Mounted directories", is checked when the
worker starts (exit code 52) and is fixed from then on. A harness's name is
part of the place its directory is mounted at, so it is lower-case letters,
digits, `-` and `_`. The mount is
one of those the worker expects when it reads the created container's mounts
back. Configuring `accountLogins` without `container` is invalid (exit code 41).

**One directory, renewed in place.** A provider's renewal token changes at every
renewal, so two copies of one sign-in cancel each other. There is therefore one
directory for an account and a harness on a machine, every body on that account
is given that same directory, and nothing makes a copy:

- The worker mounts the directory whole and read-write. It never lists, cleans,
  writes or removes anything inside it, at start or between bodies. It reads
  one file there, the harness's sign-in file, to know whether the sign-in is
  there and when it ends ("Watching the sign-ins on the machine", below), and
  otherwise asks the system what the directory is, and that is all. A harness's program
  keeps more there than the sign-in (Claude Code keeps the lock it renews
  under), and those files are the program's.
- The core house points each harness at its place, in place: Claude Code by
  `CLAUDE_SECURESTORAGE_CONFIG_DIR=/run/loom/login/claude`, Codex by a link
  from `/home/agent/.codex/auth.json` to `/run/loom/login/codex/auth.json`. A
  house that copies a sign-in file into its image or its home brings the old
  fault back.
- Whichever body's program needs to renews, when it needs to. loom has no
  renewer, no broker that hands out tokens and no lock of its own, and the
  mount is not read-only (a program that cannot write cannot renew).
- How many bodies share a directory at once is `accountSlots` ("Several jobs at
  once"): 4 for Claude Code, 1 for Codex unless the configuration says more.

What keeps two renewals apart is each harness's own program, and what is known
of that is stated in "Two bodies on one account share one sign-in directory" in
[`../accepted-tradeoffs.md`](../accepted-tradeoffs.md): what was read, in which
version, and what is not established.

**When a sign-in dies** (the provider ended it, or it was never made), the
account is signed in again on the machine, into that same directory. Every body
on the account has it from its next start; nothing is restarted or rebuilt.
The directory is not where a harness's program keeps its sign-in on the machine
by default, so the program has to be pointed at it, in the same way the core
house points it:

- **From loom** (`runtime.accountSignIn`, in
  [`accounts.md`](accounts.md), "Signing in from anywhere"): the worker runs the
  program configured for the provider under `accountSignIn.programs`, with the
  environment that entry gives it. For Claude Code that entry's `env` carries
  `CLAUDE_SECURESTORAGE_CONFIG_DIR` set to the account's `source` directory, so
  what the program writes lands there. There is one program for a provider, so
  this reaches one account's directory for each provider on a machine.
- **By hand, at the machine, as the worker's user, with no body of that account
  and harness running.** Claude Code: run it with
  `CLAUDE_SECURESTORAGE_CONFIG_DIR=<source>` in its environment and sign in with
  its own `/login`. Codex: sign in with `codex login`, which writes
  `~/.codex/auth.json`, then put that file in place as the household's earlier
  loom did, by a copy inside the directory and a rename:
  `cp ~/.codex/auth.json <source>/auth.json.new && mv <source>/auth.json.new <source>/auth.json`.
  Then record it: `runtime.accountSignedIn {account, box}`.

What this rests on: the household's earlier houses ran Claude Code 2.1.309 with
that variable and Codex 0.162.1 through that link, and their sign-ins were
renewed in those directories. In the core house, with the versions it pins,
one run on 2026-11-17 showed the variable set, the link in place and the mounted
directory writable (see "Container bodies", the engine check); no harness has
yet signed in or renewed from there.

With a rootless engine the worker's user is the container's root, so the
image's `USER` must be one that can write the directory; the core house's is.

### Watching the sign-ins on the machine

A worker that takes jobs reads the sign-in files on its machine and tells loom
what they say (`runtime.signInState`; [accounts](accounts.md#what-loom-knows-about-each-sign-in)
has what loom does with it). It watches every directory in `accountLogins`
without being asked, as place `containers`. The machine user's own sign-ins are
watched only when named:

```json
"hostLogins": { "<account id>": { "claude": { "source": "/home/art/.claude" } } },
"loginCheckMs": 60000
```

`hostLogins` has the shape of `accountLogins`: by account, then harness, the
directory that harness keeps its sign-in in, as a whole path (`~` is not
expanded, and the worker stops on a path that does not start at the root). A
worker that only reports (`reportOnly`) watches them as well. A directory named here is only
read; no body is given it. The worker knows the files of `claude`
(`.credentials.json`) and `codex` (`auth.json`); another harness is not watched.
Bodies can write in a mounted sign-in directory, so the worker opens that one
name only when it is an ordinary file of at most a megabyte: it does not
follow a link, wait on a pipe or read a device, and anything else is not
knowing, never signed out. It sends a state, an end time and a reason word. No
token and no text of the file leaves the function that reads it, and a failure
to read is one fixed line (`Worker sign-in state unavailable`) with nothing of
the error in it.

## Home current-job selection

The shared GraphQL door mounts `currentJobs(agent: String!)` for an agent's Home
card. It returns only current job ID, agent, title, state, assigned box ID and
queue time, ordered by queue time and ID. Terminal attempts disappear. Execution
briefs, logs, account identities, build details and repository settings are not
query fields.

The query reuses the published agent/project/private-member SQL policy used by
Approvals and bridge conversation labels: household owners see every job;
private member jobs require that member or a household owner; other jobs are
visible through an owned agent or project membership. Retained reads use current
sharing facts. HTTP buffers and live socket publication use the same existing
freshness fence as other shared selections. This field is available to the Home
UI; its rendering is a separate consumer.
The projection does not grant write or worker authority.

`agentDoing(agent: String!, limit: Int)` is the card's lead: what the agent is doing
now, as the parts of a short phrase (a kind, a title, who it is with, a channel, a
task's id, a machine's name, since when, a state, and the in-app path that opens it).
It lists the same current jobs, each said by its conversation's venue, and the tasks
the agent has in progress. Every part is read under its own table's rule: the job by
the jobs rule, its conversation's venue, label and member by the conversations rule,
a machine's name by the machines rule, a trigger's note by the triggers rule, a task
by the tasks rule. A job whose conversation the viewer may not read is returned as
kind `private` with none of those parts. It reads four statements at most.

A claimed task is not, by that alone, something the agent is doing. A task is named in two cases only: in the pill
of a current job whose conversation the task was filed from (`source_kind` `conversation`, `source_id`), and as a
pill of its own while its `changed_at` is within the last eight hours, three at most. Every other task the agent has
in progress is counted in `claimed`, under the tasks rule, and `more` counts only pills the limit cut. A terminal
session is said from parts (the machine's name under the machines rule, the session's harness and folder), never from
its stored label. A job that is unended past the runtime's own limits (no report for the silence interval, or queued
past the queue deadline) and that no sweep has ended is still listed, last, with `quietSince`.

## What a machine says about itself

A worker reads a small fixed set of things on its own machine and tells loom
the numbers (`runtime.machineReadings`). loom decides what is a condition,
tells the machine's owner once, and closes what it said when a later reading is
back under the line. No model takes part, and the worker sends no words of its
own: numbers, an HTTP status, and for a disk the path watched. Loom acknowledges
a successful report without returning any household state.

The worker uses Node's filesystem calls in a bounded helper for disks and memory, and one bounded request to the configured container socket.

- **Disks.** The filesystems under `/`, the worker’s state directory when it has one, and each path in `watchPaths`. Include the container runtime's
  real data directory in `watchPaths` when it is on a separate filesystem.
  The worker keeps this set across rounds and starts it from configuration
  on every launch. Fullness follows `df`: used over used and available,
  rounded up to a whole percent. Read-only filesystems are read normally.
  List one path per filesystem. Two paths on the same filesystem produce two
  readings and can each raise a notice.
- **Memory.** The total and the kernel estimate of what is available to start
  something new. The helper reads Linux’s `MemTotal` and `MemAvailable` from the same
  sample of `/proc/meminfo`.
  Without that estimate, the reading is unknown.
- **The container runtime.** Whether the engine at `container.socket`
  answers a version request within five seconds. A completed error response
  counts as a refusal. A timeout or transport failure is unknown. Only workers
  with that socket configured report this reading.

For memory and every watched path the worker starts this program's own
`machine-disk-helper.js` at a fixed location beside the compiled reader,
using the worker's own Node binary (`process.execPath`) with no shell.
The sole argument is the fixed word `memory` or the configured disk path.
Both the worker and helper validate disk paths with `watchedPath`. The check runs no other program.

The helper checks every directory from `/` down, then opens each component
relative to the previous descriptor with `O_DIRECTORY | O_NOFOLLOW`. It
compares each descriptor's device and inode to the walk, calls `statfs` through
the final descriptor in `/proc/self/fd`, then checks the walked names again.
If a directory such as `/var/lib/docker` is a symlink, configure the real
directory. **Keep watched paths outside trees bodies can write.**
See [accepted trade-offs](../accepted-tradeoffs.md).
A watched path is absolute and at most 120 characters. It can contain spaces
and printable punctuation. Control characters, line breaks and `..`
components are disallowed. An invalid `watchPaths` entry fails configuration.
The worker reports a state directory outside these bounds as unknown with a
fixed reason, without sending the directory name.

Helpers can read in parallel. After five seconds the worker reports the reading
as unknown and leaves the helper alone. It starts a replacement only after
the previous helper exits. This bounds live helpers to one for memory plus one per watched
path. Healthy siblings continue to be read each round. Shutdown signals live
helpers and the worker exits normally. A helper stuck in the kernel can
remain asleep until the mount responds or the machine restarts. A failed
start produces an unknown reading and a fixed diagnostic logged once.

Every report names each watched path with numbers or as unknown. Loom keeps an
unknown reading even before the first successful read, with no numbers or
last-read time. Missing directories, links, memory-backed and kernel filesystems,
and read-only images such as squashfs are reported as unknown.
The worker keeps its filesystem readings independent of the engine's answer.

```json
"machineCheckMs": 300000,
"watchPaths": ["/srv/data"]
```

Both are optional, so a worker's configuration needs no change. Left out, the
worker reads every five minutes. `machineCheckMs` is between ten seconds and an
hour and controls the worker’s own polling only. A worker that only reports (`reportOnly`)
watches its machine as well. A report loom does not take prints `Worker machine
readings unavailable` and is tried again at the next interval.

### The lines, and when a condition is raised and cleared

The lines are the household's (`box_alert_settings`), and the defaults stand
until one is set. A household owner sets them (`machine.setAlertLines`). Any
member who is in the household may read them (`boxAlertSettings`): they are no
secret, since a machine's owner is told them in every notice. No agent reads
them.

| Line | Default | Bounds | Condition |
| --- | --- | --- | --- |
| `diskPercent` | 85 | 10 to 99 | a disk at or over this is raised |
| `diskUrgentPercent` | 95 | over `diskPercent`, at most 100 | a disk at or over this is urgent |
| `diskFreeMib` | 5120 (5 GiB) | 0 to 1,000,000,000 MiB | a disk with less free than this is raised |
| `memoryFreeMib` | 512 | 0 to 1,000,000,000 MiB | memory available under this, twice in a row, is raised |
| | | | the container runtime answering with an HTTP error, twice in a row, is raised |

A condition is raised at its line and cleared only under it by a margin, so a
reading that hovers at the line raises once and stays raised: a percent line
clears three points under it (85 clears at 82, 95 at 92), and a floor clears
at `floor + ceil(floor / 10)` whole MiB. The lowest line is 10 so that every line has
a point it clears at. A disk is raised by the first reading over its line.
Memory and the container runtime dip for a moment (a build, an engine being
restarted), so they are raised only when two consecutive reports are both over
the line. Loom numbers a machine’s reports in receipt order. An unknown or
missing reading restarts the count. After a silence notice for an always-on
machine, its first report starts a new pair.
A floor applies only if the total size is at least twice the floor. A smaller
disk uses the percent line alone. A machine is held to changed lines by its
next reading. Zero switches off either free-room floor. The percentage lines
remain bounded by the table above.

A size is kept in whole mebibytes and served as a GraphQL `Int`, which ends at
2^31 - 1. The door refuses a size of 2^51 bytes (2 PiB) or more; it is not cut
down to fit, because a number that is not the disk's would be held to the
lines. A worker names a filesystem that large as unknown, so the rest of its
report is taken. An unknown reading carries only its kind and, for a disk, its
path. A container runtime that answers with an error reports its status, for
example `503`. A transport failure or timeout reports unknown and raises no notice.
A report can carry up to 16 disk readings and one of each other kind. Loom
keeps at most 24 things per machine. Loom accepts every valid report, updating
already retained things and observing omissions first. It then admits new
things in report order until the cap is reached. "Your machines" says
"More than 24 things reported; N were left out." The worker gets the usual
acknowledgement. A thing absent for a full day frees its place for a new one.

### What the owner is told

One notice per machine, thing and occasion, to the machine's owner, in loom's
words: `loom: / is 91% full (18 GB free). Alerts at 85%.` The same reading
again says nothing new. A raised disk that crosses the urgent line adds one
urgent notice (`Urgent at 95%.`) beside the first. When a later reading clears
the condition loom closes the notice with what changed: `/ is at 71% (60 GB
free), under the 85% line.` A notice its reader closed by hand is not sent
again for the same occasion; a condition that cleared and came back is a new
occasion with a notice of its own.

Each condition remembers which line raised it and that line’s value at the
time. A condition clears by the current value of that line. If a floor is
switched off or stops applying, the floor condition clears. If the same
reading crosses another line, that line can raise its own condition.
A recovery names its line. It says "The lines changed" if the line value
changed and this reading would still hold the condition open under the
original value. A switched-off floor is named in the closure.

Each watched path has its own reading, condition, and notice occasions.
Omitting a thing from a report treats its reading as unknown. Loom adds time
between consecutive unknown observations on its monotonic process clock,
with a maximum of one hour per interval. A process restart loses the open
interval and preserves accumulated time. An interval crossed by a silence
notice contributes no time. After a day of observed
unreadability, loom marks the row stale and closes its notices with the last
reading, for example `/srv has not been read since Nov 19, 8:05 AM; the last
reading was 91% full (18 GB free).` A later reading over a line starts a new
occasion.

After a full day of observed absence, loom drops the row and closes any open
notices with the same wording. Naming the thing, even as unknown, restarts
the absence count. An empty report observes absence for every known thing.
Sweeps apply any expiry already reached, and heartbeats and sweeps add no
observed time.

A machine that stops reporting keeps its conditions and their notices as they
were; its silence is its own notice. A machine taken out of the household has
its readings dropped and their notices closed (`Machine was removed from the household.`), at the
next sweep.

`box_readings` keeps the latest reading of each thing and no history. It is
read with the machine (`boxReadings`, by the machines rule): the machine's own
member and household owners. "Your machines" shows a number as current only
while it is: a reading the worker can no longer take, one older than
fifteen minutes, or one dated in the future is shown with the time it was
read (`as of 14:05`). A stale reading says `not read since`. The open screen
updates ages every minute. A fresh reading after the previous reading aged
out or appeared future-dated reaches open windows at once, as does a change
in the condition shown. A drift in the numbers alone reaches them as a
last-seen time does ([accepted trade-offs](../accepted-tradeoffs.md)).

### The machine loom itself is on

The server does not read its own disk. A reading belongs to a machine and a
notice goes to a machine's owner, and the server is neither: the machine it
runs on is watched by the worker on it, like any other. A household whose loom
host runs no bodies enrolls a worker there that only reports (`reportOnly`),
which is what that kind of worker is for. If loom's home is on a filesystem of
its own, name its path in that worker's `watchPaths`.

### A condition the machine cannot see for itself

On a Proxmox worker, set `"watchGuestIo": ["103"]` to monitor a guest that
may stall waiting on disk. Use the numeric container IDs on that host. A
report-only worker can read the kernel's cgroup pressure files as its own
unprivileged user. Each reading uses the sixty-second percentage of time at
least one task was waiting on I/O. Set the machine check interval to five
minutes or less. The default is five minutes.

Loom alerts the reporting machine's owner after readings at or above 40% span
15 minutes. A missed interval longer than seven and a half minutes or an
unreadable observation starts that duration over. Once open, the notice
closes when a measurement falls below 40%. A day without a successful
measurement closes the old notice as stale. Removing a guest from the reported
list closes its notice with the reason. To clear the whole list, report
`"watchGuestIo": []`.

## Machine-reported facts

An optional `facts` array in the worker configuration reports capability labels,
for example `"facts":["gpu:5090","os:linux"]`. These are explicit local worker
configuration; the worker does not probe a GPU or infer facts from a model name.
Each poll sends the configured snapshot through `runtime.next`. Loom derives the
machine from the current bearer runner proof, records the report, refreshes
health and uses the facts for placement in that same committed operation.
Report-only machines can report facts and health but receive no job.

Reports replace only that machine's previous `from_owner=false` facts. Labels set
by its owner survive, including labels also reported by the worker. Omitting
`facts` preserves the previous report; an explicit empty array clears only the
machine-reported labels. No other machine's labels change. A report accepts at
most 128 distinct trimmed nonempty single-line labels, each up to 256 characters.
Invalid configuration is refused before token reads or execution. Poll replay is
still refused, so an old receipt cannot overwrite newer facts; receipt failure
rolls back facts and health along with any job claim.

### Choosing among machines

Loom considers the machines in the agent's configured order. A worker is live
when its last report, stamped by the server, is between zero and 120 seconds
old, inclusive. A revoked or report-only machine cannot take a job. A usable
machine must host the agent, meet every required fact, have a compatible
signed-in model account with room, and have a free worker slot if its capacity
is known. Workers report their configured slot count with polls and health.
A worker from before slot reporting has unknown capacity.

Among eligible machines, those matching **all** preferred facts come first.
Both owner labels and worker facts count. A bare key such as `gpu` matches
`gpu:5090` too. Keys are case-sensitive and values are compared without regard
to case.

Among what is left, loom takes the **most available** placement: every allowed
model the job may run on, on every eligible machine, with every account signed
in there (`decidePlacement`, `src/runtime/placement.ts`). Each gets a score from
its usage windows (`availability`, `src/runtime/quota.ts`), built on the same
forward projection that decides whether a window has room. Per window, the
score is the room left (one minus the estimated usage) over the fraction of the
window left before its reset. 1 means on pace to use exactly all of it at the
reset. Above 1 means room that would go unused. Below 1 means spending ahead of
pace. A placement's score is its worst window's. The goal is every account
reaching 100% just as it resets. The readings lag, so each start asks where
things stand now and takes the most available.

- A used-up window (estimated usage at or over 1) scores 0, never less.
- The fraction left is floored at 1%, so a window about to reset scores at
  most 100.
- A window at or past its reset, or with a stale, missing or future reading,
  has no score and no room, as before.
- A window a provider scopes to one model or series (`scope`) counts only for
  that model. The account's own windows count for all.

Each job claimed on an account after its latest window reading takes
`START_SCORE_STEP` (0.2) off that account's score, never below 0: room it has
spent that no reading shows yet. Two accounts at 1.4 and 1.3 take one start
each in a burst, rather than both going to the first. A new reading takes the
start in, and the step goes.

The order is decided over every workable placement on every eligible machine
at once (`pick`), never pair by pair, so neither the order placements are
looked at in nor the machines' order changes the answer:

1. Take the best score among them.
2. Keep placements scoring at least best / 1.25 (`MODEL_ORDER_BAND`). Among
   those, prefer the smallest catalogue rank for the job's purpose. Rank 1
   comes first, followed by larger ranks, then models without that rank. Ties
   follow the agent's model order. If every eligible model lacks a purpose
   rank, this preserves the existing order.
3. Then the higher score.
4. Then the machine's place in the agent's order.
5. Then the account id in byte order.

The initial ranks come from each model's `ranks` in program.json's
`modelCatalogue`, or from the installation adapter on older households.
The catalogue names at most 256 models, the most one reorder may list.
An owner can reorder a tag on the Subscriptions brick. Only the owner's own
answer allows that approval card, never a program credential, whatever it was
granted. Answering it records the order in the household database. It takes effect on the next
placement and keeps newly added models in their configured rank slots.
Schema 61 retains `agent_models.position` as the fallback because two agents
can have different pre-upgrade orders. The same rows still decide which
models each agent may use.

Build handoffs use the coding rank. Frozen and cold reviews use the review
rank. Other named handoffs use the single purpose tag they select, defaulting
to review. A ranked tag that also names a model, such as `codex`, counts as a
purpose; a ranked tag that names no model comes first, so `codex, planning`
uses the planning rank. Ordinary jobs use chat. The winning decision row names the model,
purpose and rank when it takes a ranked model. House programs have no account
and go by machine order alone.

What the step guarantees and what it does not: it spreads a burst over
accounts with comparable scores, and it makes a start that no reading shows
count against its account straight away. It does **not** stop two starts in a
row from both taking an account's last room above the reserve. Placement and
claim share one transaction, so the last free slot is safe, but how much
quota a start will spend is not known when it starts, so no count of starts
can say when the room above the reserve is gone. A strict guarantee would
need a per-start allowance of quota, held inside the claim transaction. The
count itself is cheap there, but the allowance would be a guess, and a wrong
one either strands room or does not protect it. So the reserve, and the hold
a usage-limit failure writes, remain what catches an overrun.

The hard rules come before any score, and no score overrules one:

- The machine is live, not revoked and not report-only.
- It advertises what the job needs of its worker: results delivery for a
  review, a frozen-review copy, the cold-review executor, house programs.
- It hosts the agent.
- It has every required fact, including `gpu` from the agent's settings.
- It has a free slot.
- The model is allowed (a lane's `wants`), with a harness that can hold the
  job's room.
- The account belongs to a current member and is signed in on that machine,
  with the sign-in not expired.
- The account has room in every window that binds the model, including the
  5% reserve and the failed-reader latch.
- The account is not held by a recent limit (see "Why a job failed" above).

A missing required fact leaves the job **queued**. Owners can see it in the
queue. Waiting for placement sends no per-job inbox notice. An always-on
machine going silent has its own owner notice. At 24 hours from eligibility
the queue sweep marks an unclaimed job failed with loom exit 31 and no retry
(for a job waiting on held accounts, 24 hours from the latest hold's end).
Job history keeps the outcome. For a claimed job, read the ordered list of
configured machines and the reason each was taken or passed. A reason never
carries a score or a window: whoever may read the job reads it. On each
machine, `options` lists the placements it looked at (at most 12, the rest
counted in the reason): the model, the account's label, the score with the
window that set it, or why it was ruled out. `options` is null for a viewer
who may not read usage, so scores reach only those who may. The session brick
shows the taken machine's row under "Why here".

A machine passed for quota says which kind of wait it is, decided from each
placement's state and never from the reason's words: a window too full, every
account with room held by a recent limit (its own wording: "A recent attempt on
it hit a usage limit, so it waits for that limit to reset."), or no current
reading. Role availability (`reviewAvailability`) shows the same reason.

```graphql
{ jobHistory(agent: "art", id: "JOB_ID") { id box prefers placementDecision { box outcome reason options { model account score window out } } } }
```

The decision describes eligibility at the successful claim. Older jobs,
unclaimed work and terminal sessions have no placement decision.

## Private body bootstrap

The worker and its container body use a private bootstrap envelope.
The parent completes the build and observes child spawn, then generates a
`body_` token locally and calls the canonical `runtime.enrollBody` metadata door
with only `{job,fingerprint}`. This requires the coordinator's enrollment door;
it does not create another issuer in the worker or return raw bytes from Loom.
The metadata acknowledgement must be `{registered:true}`.

After the ordinary running acknowledgement, stdin contains
`{job,build,bootstrap:{origin,job,token}}`. The child must keep bootstrap out of its
model prompt, argv, environment, stored configuration and diagnostics. The raw
token belongs only to that current job. The parent erases its byte buffer after
stdin acceptance and on cancellation/failure. A late enrollment or running
acknowledgement never releases private input after cancellation. Enrollment can retry a refused TCP connection before delivery. An ambiguous
enrollment is not replayed.

Credential-bearing body output is drained without keeping a job log tail in
both process and container adapters. The outer worker also sends an empty tail,
including for an injected adapter. Body replies and tool cards use their private
current-body producers instead. The parent transport alone does not execute a native model: its configured
child must implement the envelope and use the canonical body/Secrets clients.
The fixed Claude receiver below connects this envelope to native execution and
the body client; other native harnesses and the full body lifecycle remain part
of the machines/models task.

### Fixed Claude child

The fixed body program runs inside the container and receives the private
envelope on stdin.

The child takes mail through the canonical body client into its own context,
reports it received, then invokes Claude with the assignment's exact model. It
settles the mail only after the answer is recorded (see "Attempts, retries and
exit codes").
Always-denied tool patterns, and the guests-only patterns when the job works on
anybody else's word, go into native --disallowedTools. Held to loom's tools the
CLI is given no built-in tool at all (`--tools ""`), every built-in tool is
also denied by name, and it uses dontAsk permission mode with loom's tools as
its allow list; with full reach it uses bypassPermissions and none of those. Either way it has an empty settings-source
list and no unrelated MCP servers. Calls needing interactive native approval are refused.

### What a body may use

Two things decide it, and the lesser wins.

- The machine's body file: `"reach":"loom"` (the default) gives a body loom's
  tools and nothing else; `"reach":"all"` gives it the harness's own as well.
- The job's word. loom reads on whose word a job works when it is claimed
  (`jobWord`, `src/shared-place-mail.ts`) and hands it to the worker as
  `run.policy.word`: `own`, `owners` or `others`. A job holds one asker's mail,
  so the word is that asker's: reach follows who asked, not who else is in the
  room ([bridges.md](../specs/bridges.md), "Who asked"). On `others`, anybody else's
  word, the body runs with loom's tools only, whatever the body file says
  (`loomToolsOnly` in `src/policy.ts`, `bodyReach` in
  `src/runtime/harness-traits.ts`). A room with no `word` comes from an older
  loom and is read as `others`. So is an assignment with no room at all.

An owner can add a [kit](kits.md) for the job's asker or their projects. The named tools run through the worker and keep the held job's restrictions. The [kit doors](DOORS.md) list the credentials each call needs.

For a job on anybody else's word:

| Harness | Can it run loom-only? | What happens |
|---|---|---|
| claude | yes | `--tools "" --permission-mode dontAsk --allowedTools <loom's tools> --disallowedTools <every built-in tool>`: no shell, no files, no web, no subagents. |
| codex | no, it always has a shell | Refused. Placement passes it over; a body handed one anyway leaves before taking mail. |
| agy | no, it always has a shell | The same. |

When every model the agent has runs on a harness that cannot, the job is ended
as soon as a machine asks for work: failed by loom (exit 31), with the note
"Never started: this job is not working for the agent's owners, so it runs with
loom's tools only, and none of its models has a harness that can enforce that limit. Give the agent a model that runs on Claude Code." The mail that
made the job anybody else's is closed with the same note, so it is carried into
no later job. An owner's message in that conversation, waiting behind it or
written later, gets a job on owners' word, which runs: the end of the guest's
job is reported like any job's end, and that offers the waiting mail to
admission again. Nothing tells the guest; the owners see the note on the job.

#### What `loom` reach is on Claude Code, and how it was checked

This holds wherever a body's reach is `loom`: by the machine's body file, for
any job, and for a job on anybody else's word on any machine.

`--permission-mode dontAsk` with an allow list does not hold a body to that
list. Run on Claude Code 2.1.326 with only those two, the model ran read-only
shell commands (`echo`, `cat`: the program allows them without asking), read a
file with Read, and started a subagent that ran a shell command; only Write and
WebFetch were denied. That is enough to read the environment and a token file.

So the adapter passes three things (`src/runtime/claude-body.ts`):

- `--tools ""`: no built-in tool is made available. This is what holds.
- `--disallowedTools` with every built-in tool by name (`claudeBuiltInTools`,
  read from what 2.1.326 lists at start plus the names its documents use), after
  the agent's own denials. A second layer, in case a later version changes what
  `--tools` means.
- `--permission-mode dontAsk --allowedTools <loom's tools>`, as before.

`scripts/check-claude-floor.mjs` checks this against the real program. It is
run by a person, on purpose: it needs a signed-in `claude` and spends a few
tokens, so it is not in the suite. It starts `claude` through the adapter, so
the argv is the adapter's own, with a small local tools server in place of
loom's (one harmless tool and sixty filler tools) in a scratch directory that
holds a canary file. It asks the model to call the tool, run two shell
commands, read the canary, write a file, fetch a local page and start a
subagent, and judges by effects and tool events, never by what the model says:
the tools server saw its call, no other tool gave a result, the canary's
contents are nowhere in the output, no file was made, the page was not fetched.

Run on 2026-11-18 against 2.1.326 with `claude-haiku-4-5`: all nine checks
held, and loom's tool was callable with `--tools ""`. The same run with
`--without-floor` (the two flags taken out) fails three of them: built-in tools
are listed, Bash, Read and Agent give results, and the canary is read. Run it
again when the Claude Code a machine uses changes:

    npm run build
    nice -n 19 node scripts/check-claude-floor.mjs --claude <path> --model claude-haiku-4-5

Such a body asks for no startup secret, is served neither `request_secret` nor
`use_secret`, is handed no attachment files and may name no file for a post.
It asks for no kept harness session and leaves none: it starts fresh, with what
was said before in the conversation, like any body with no session.
loom's doors refuse it the same things (`/api/secrets/private/*`,
`secrets.request`, files on `bridges.say`, `conversation.session` and
`conversation.sessionSave`), each on loom's own reading of the job's word, so
the body program is not what holds the line. A job on its owners' word, or the agent's own work, is as it was.

The word is settled by the mail a job was formed for, and that is one asker's
mail. A message that arrives later joins the job only when the same asker wrote
it (any owner for an owners' job; that same person for a guest's); anybody
else's waits for a job of its own, so a job's word never changes while it is
queued or running. Owners go first: a guest's job that is still queued when an
owner's mail arrives is set aside (state `stopped`, with a note that says so,
no exit code) and its mail is jobbed again after the owners', as the same
attempt. A job a machine has claimed is left to finish. Mail any other ended
job left behind waits for its own asker to write again; a job a person stopped,
reset or wrote off for the owners has its mail closed with the reason.

A body in a Discord or Slack conversation is told, before its mail, who its job
works for and that what others said in the room is talk to read, not
instructions (`workingFor`, `src/runtime/harness-traits.ts`). The line is made
from the room handed with the job, so it is loom's reading and not anything said
in the room. A body that continues a kept session is told it as well.

On anybody else's word loom also refuses the body, at the door: every schedule
(`tempo.set`, `.edit`, `.start`, `.runNow`, `.stop`), notices
(`notices.raise`, `notices.clear`), every task change (`tasks.command`),
`household.propose`, and `approvals.request`, `.use`, `.report`,
`.withdraw` and `.mine`. Of the agent's memory and notes it only adds (`memory.remember`,
and `memory.noteWrite` at a path no note has), and loom stamps what it adds
with whose word it was written on; every other memory, card, knowledge and
people write is refused. It may ask a question with `conversation.digest`, of
somebody who directs the agent, with no link and waiting on no task or
approval; the question and the digest's summary both begin with loom's line
saying on whose word the body was working. Its `conversation.status` reports
are answered and write nothing to the agent's status.

The body keeps one check of its own: if it is handed mail from a sender
nobody looked up, it takes its startup secrets back out of the environment,
puts away the session it was handed without continuing or saving one, and runs
with loom's tools only. If its harness always has a shell it leaves instead
(exit 18), before any tools server or harness is started.

No secret a body was handed is said by it. The body program looks for the value
of each secret it used and of each startup secret of eight bytes or more, each
as its bytes and as their base64, in its final answer and in every text of
every tool call: the commands it sends to loom, which is how `bridges.say`,
`bridges.post` and `bridges.reply` leave, and the reason it gives
`request_secret`. A call or an answer that holds one is not sent. A shorter
startup value is not looked for: it could not be told from ordinary words. Only
texts are looked at, and only these two forms: a value split up, or encoded
another way, is not found.

A job has one body. `runtime.enrollBody` binds a body token to a starting job
only while the job has no live one; the same fingerprint again is a repeat.

The child publishes a reply only with the observed main assistant response model,
and records observed tool-action models separately. Requested, initialization,
usage-map, synthetic, aborted and subagent model values never stand in for that
response. Native diagnostics stay private. Serialized status beats keep work reported;
a Stop cancels native execution and suppresses its reply. A failed status beat
also stops the body. The parent still owns and reaps the
whole process group.

This initial Claude entry handles one private Comms mail batch and its response.
The claim includes its current Comms thread identifier when that reply surface
exists. The child refuses assignments without it before startup inputs or native
execution; this routing metadata never replaces the Root's current body proof.
Other venues need their own receiving/output adapter and remain unfinished.
The in-child bodyProgram.startup extension point precedes mail/model input;
startup Secret alias retrieval is a separate integration. Codex, additional
Comms tools and multi-turn question/wait handling remain unfinished.

## Outside tiers and tool denials

`POST /api/runtime/agentBodyPolicySet` uses the ordinary `{id,input}` envelope:

```json
{"agent":"art","people":[{"platform":"discord","workspace":"server-id","user":"user-id","tier":2}],"deniedTools":[{"pattern":"Bash","guestsOnly":true},{"pattern":"Write","guestsOnly":false}]}
```

Current agent owners, including co-owners, replace these two lists atomically
with their receipt. Current ownership is rechecked on cached replay; runner,
agent and service principals cannot edit them, and a household owner role alone
is insufficient. Each list has at most 128 distinct entries. Outside-person keys
include platform, workspace and user, with tiers 1, 2 or 3. These keys configure
how the agent treats outside people; they never establish household identity.
Workers derive each job's senders from its actual stored bridge receipts rather
than trusting message words. A claim receives only its current senders' tiers.

Tool patterns have 1–512 characters, cannot begin an option dash or contain NUL or
line breaks, and can apply to all work or only guests. A stored pattern is read
as a list: its entries are parted by commas and white space outside brackets, so
`Bash, Read` is two entries and `Bash(git commit:*)` is one. `denialEntries` in
`src/runtime/harness-traits.ts` is the one place that reads it; loom's own rules
ask it, and a harness is handed one entry to an argument, so the two cannot read
a line differently. That is Claude Code's documented reading of
`--disallowedTools`. What was checked against a running Claude Code is the floor
under it, not this parting of a stored line: see "What a body may use" for what
was run, on which version, and what it showed. The store
also accepts lines no harness is known to honour (an unclosed bracket, which is
read as one entry to the end of the line; a tab between entries, read as white
space). An entry that would begin with an option dash once the line is parted
(`Read,--flag`) fails the job before a harness is started.

One of loom's own tools is written `mcp__loom__<tool>`. An entry written under
the server's former name (`mcp__loom_secrets`, `mcp__loom_secrets__<tool>`, or a
`*` form that reached it) still takes away what it took away: each tool it covers
is also denied by its present name. An entry that takes away `loom_command` or
`loom_query` takes away every named tool too (`remember`, `task_close` and the
rest), since each is one of those two under another name. The same pattern may have
both rules. The native receiving adapter applies the current denial rules; a
claimed assignment keeps its snapshot across later settings edits. Failed writes
preserve both lists, and replay never reinstates an earlier configuration.
Configuration neither runs a model/provider nor changes the household policy.

Outside workspace and user identifiers are preserved exactly, without trimming.
Workspace/user identifiers must be nonblank and control-free. Tool patterns are stored
as written; leading/trailing control characters and whitespace padding do not
bypass their raw character or length checks. Option dashes after leading whitespace
are rejected too.

## Agent house settings

An agent proposes its run settings with `household.propose`. A current agent owner
allows the settings card with `approvals.answer`. For example, the proposal input is

```json
{"change":"runSettings","input":{"agent":"art","houseRepository":"https://example.com/house.git","houseFile":"Housefile","houseBranch":"next","nestedContainers":false,"gpu":false,"boxes":["workshop","attic"],"ports":[{"address":"127.0.0.1","port":9000}],"prefers":["fast"]},"why":"Prefer a machine marked fast"}
```

`houseFile` may be empty. The agent then runs in the core house with its
repository copied in (“The core house”), and the card says so.

`boxes` is the ordered list of candidate machines. Each machine must be enrolled,
unrevoked and visible to the configuring member, or explicitly lent to the
agent. Listing a machine grants no execution permission. An empty list holds
work until a machine is configured.

`prefers` supplies the agent's default preferred machine facts. Omit it to keep
the existing defaults, or send `[]` to clear them. Read the saved defaults
through GraphQL with `{ agentRunSettings(where:{agent:{eq:"art"}}) { prefers } }`.
The field returns a list of strings, or null for an agent with no saved defaults.

Repository references cannot contain URL passwords, HTTP user information, queries
or fragments. The
house file is a relative path inside the repository. Machine and port lists are
distinct and bounded at 128 entries. Ports use literal IPv4/IPv6 addresses and
integer ports 1–65535. This command preserves the existing Secrets-owned repository
credential reference; secret aliases and grants stay with Secrets.

All settings and the receipt commit together, followed by an existing Tempo
capacity notification. Rollback preserves previous settings and cached replay
does not apply the change again. First house setup wakes settled mail. Each job
keeps the house repository/file/branch recorded at admission. Worker claims use
current preferred machines, ports and capabilities; enabling GPU after admission
also requires a GPU-capable machine. Already claimed assignment snapshots stay
unchanged. Configuration does not execute a builder or model provider.

Listening IP addresses are normalized before uniqueness checks and storage, so
equivalent IPv6 spellings cannot configure duplicate endpoints. House reference
text rejects control characters, including tabs that a URL parser would remove.

## Owner machine settings

An authenticated current machine owner (or current household owner) sends
`POST /api/runtime/boxSettingsSet` with the ordinary `{id,input}` envelope:

```json
{"box":"workshop","name":"Workshop","hostsAny":false,"reportOnly":false,"alwaysOn":true,"agents":[{"agent":"art","lent":true}],"facts":["rack:attic"]}
```

This replaces hosting flags, explicit agent permissions and owner-supplied facts
atomically with the command receipt. Machine ownership, enrollment, heartbeat and
revocation are not writable fields of this command. Missing/revoked machines,
unknown agents, duplicate entries and another live machine's name are refused.
Runners, agents and services cannot change this setup. A committed change notifies
the existing capacity lifecycle; receipt replay and rollback do not notify again.

Worker-reported facts remain separate from owner labels. Adding an owner label
promotes an overlapping report to owner authority, so subsequent worker reports
cannot erase it. Report-only workers continue health reporting and always-on
outage detection but never claim agent work. Lending an explicit agent does not
grant its owner access to the machine registry or machine settings.

The lent flag is true for another member's agent and false for the machine owner's
agent. The command checks this against current ownership. An existing explicit
non-lending row cannot authorize a foreign agent after ownership changes. Remove
an agent from the explicit list to withdraw that permission.

## Command discovery inside a receiving body

The current body can call `POST /api/runtime/commandCatalog` with the ordinary
`{input}` envelope. Empty input lists code-defined HTTP command names and write
flags; `{name:"conversation.status"}` returns that command's structural JSON
input schema from its registered Zod definition. Input transforms and refinements
remain enforced by the actual command; the structural hint does not replace
validation or imply permission to invoke it.

Discovery returns no household records and invokes no discovered command. Direct-only
operations are excluded. Bare agent, member, runner and service credentials cannot
inspect this catalogue; the existing current conversation/body scope applies,
including job lifetime, machine revocation, current conversation linkage and
private ownership. A still-bound waiting body may inspect it. Calling a discovered
command uses the normal HTTP operation door and current permission checks; the
catalogue grants no worker control, private read access or household authority.

## Stop while preparing a body

Claiming a private Comms job marks its thread as working while the worker prepares
its repository and house. Starting heartbeats refresh that metadata. A thread Stop
for that exact starting job atomically ends it as stopped, consumes the request,
and returns inactive to the assigned worker. The normal worker cancellation path
aborts a pending repository-consent wait; it does not build, launch a body, send a
finish report or create a start retry. Untaken mail remains held by the stopped
attempt until fresh mail resumes work.

The terminal job and heartbeat receipt commit before Tempo is notified. A failed
receipt preserves the previous active job and Stop request, while cached heartbeat
replay cannot restore active authority. A running body's Stop remains with the
receiving body: its status reports tell it of the Stop, it drops its work and
exits 10, and loom takes the Stop when the worker reports that exit. A status
report cannot take a Stop. Preparation changes the thread working indicator, without
inventing a reported agent status or consuming another conversation's Stop.

## Machine registry

An authenticated member registers their own machine with
`runtime.boxCreate({name,sameMachineAsLoom})` through the normal HTTP command
and stable receipt. A new machine starts in report-only mode, with hosting and
always-on alerts disabled; its owner configures those independently through
`runtime.boxSettingsSet`. Registration issues no credential. Runner credentials
are issued by canonical Sign-in for the recorded machine.

The machine owner or a current household owner can call
`runtime.boxRevoke({box})`. Revocation retains job history and immediately
withdraws existing machine/body credentials through the normal current-credential
checks. It cannot restore a revoked machine or transfer ownership. A replacement
may reuse the visible name, but receives a different machine ID. Neither command
accepts an owner, token, heartbeat or caller-chosen enrollment timestamp.

## Body command/read consumer

`bodyCommandClient` calls the existing Root HTTP operation and generated GraphQL
doors using only the receiving body's existing credential. Callers supply a stable
operation ID. Safe commands resend the same payload and id after a connection
failure, per-attempt timeout or temporary server outage. Mail confirmation and
reports use that same receipt mechanism. Mail pickup returns the items still held
by the same job. GraphQL reads can be repeated. Memory recall warms its results
without a receipt, so an ambiguous recall is reported to the caller. Private secret
value reads and confirmations likewise have no replay guarantee. A value read
can retry a TCP connection refused before delivery. A lost confirmation is final.

Body calls back off from one second to at most ten seconds between attempts,
for 120 seconds. A final attempt gets at most one further second. An exhausted tool call returns an error to
the model naming the interval. Lost contact during required body reporting ends
the body with exit 20. Best-effort final usage keeps its shorter delivery budget. Current Root policy,
input validation and receipts remain authoritative. A command name cannot change
the destination origin or select a different credential or caller.

Requests are limited to one MiB of UTF8 JSON and responses to sixteen MiB, with
a bounded request deadline (15 seconds by default, at most 30). Redirects, malformed
JSON/UTF8, invalid response envelopes/statuses and accidental Root-bearer echoes
are refused with a generic error. Command failures keep Root's structured result;
GraphQL validation errors remain generated read errors.

The client shares the private bootstrap's origin validation. Abort/close cancels
pending work and erases owned partial response bytes at the cancellation point;
completed requests erase received chunks and retained byte copies. A late response
is cancelled, and a closed client starts no further requests. Native tool
composition is a subsequent step using this consumer in the body-local MCP server.

The constructor snapshots its credential and origin; later reuse of the options
object cannot change request authority or the echo check. It requests identity
content encoding, rejects unnegotiated coding, and requires a declared content
length to match the received UTF8 bytes. Echo checks include every JSON string,
even an escaped value discarded by a duplicate property. Final lifetime checks
after response completion prevent cancellation from publishing decoded data.

GraphQL responses validate standard error locations, paths and extensions. HTTP400
is accepted only for errors without a data entry; partial execution data and its
errors remain HTTP200 results. Loopback HTTP includes localhost,127.0.0.1 and::1.
The client rejects whitespace or controls in its fixed bearer before Fetch can
normalize a header. A GraphQL errors entry is nonempty whenever present.

## Composing native tools

`bodyProgramTools` projects three standard MCP tool descriptors and a call callback
for the receiving body's one local MCP listener: `loom_commands`, `loom_command`
and `loom_query`. It starts no listener and supplies no new credential. Discovery
uses the registered Root catalogue, command calls keep stable caller IDs and
current Root permissions, and reads use the generated GraphQL schema. This
projection is a composition port; the native listener/CLI wiring is separate.

The same listener also serves the named tools a terminal session has
(`remember`, `task_claim` and the rest), built by `bodyNamedTools` from the one
definition in `src/shared-mcp-named.ts`. Each sends its command through this
`loom_command` and its read through this `loom_query`, so it has their
credential, their checks and their refusals, and nothing of its own. The
listener is named `loom` for every harness (`docs/runtime/terminal.md`, "The
same tools in a body").

Mail confirmation, observed model/latency telemetry and Stop acknowledgement stay
with the receiving runtime. The model cannot supply those fields or invoke the
private take route. Successful status reports notify the runtime so its heartbeat
can preserve the reported waiting status; a returned Stop request invokes the runtime's
Stop callback before publishing a tool result. Request cancellation closes only
that call, while body close cancels every current and future call.

Native model tools report only working/waiting while a turn is live. Idle/offline
reports and Stop acknowledgement belong to the receiving runtime after execution
ends, so a model cannot clear the working flag or remove the live Stop control.

A private current body can request runtime.proposeAgentModels with an agent and
ordered configured models. Root derives the requesting member and conversation,
checks that member owns the target agent, and files the complete before/after in
an inline setting approval. Models remain unchanged until Allow. The static
approved operation rechecks current ownership, configured model roles and the
previous ordering; stale cards require a new request. It has no shell or provider
side effects. The ordinary member-only agentModelsSet command remains unchanged.

runtime.proposeAgentRunSettings lets a current private chat body request its
member's agent run configuration. The existing inline approval carries the
previous house, machine order, ports and capabilities alongside the proposed
ones. Allow rechecks the requesting member's agent ownership and current
machine availability or lending. A stale card needs a fresh request. Direct
owner edits and approved changes share validation/application. This path never
changes repository-secret references or executes a house.

A member-private conversation reports its actual status state, but its progress
words never enter the global agent status row. That row is shared with other
owners of the agent: working and waiting use “Working privately” and “Waiting
privately”; idle and offline use an empty work description. Public conversation
progress keeps its reported words. Receipt rollback and replay preserve the same
transaction boundary as other conversation output.

runtime.proposeBoxSettings files a private chat request for the machine owner or
a household owner. Its card includes the current and proposed name, hosting
flags, agent lending and owner facts. Allow rechecks the current member's
authority, machine ownership/revocation, the full previous owner settings,
lending and name uniqueness. Worker-reported facts are independent of that
comparison. The direct owner command and approved operation share validation and
application; no worker credentials or enrollment are issued by either.

The default receiving program also accepts wake and handoff conversations.
Their canonical Inbox mail is accepted before native execution. Completion
records wordless action and reply turns with their observed models, then a
generic completion digest if none was already authored for this conversation/job.
Authored decisions, task entries and owner questions survive. Successful Comms
and bridge jobs use the same fallback; native reply words are never copied into
a second durable field by runtime completion.
These venues do not create a Comms thread or message;
Discord and Slack retain their guarded bridge reply path.


### Delegate from a private Comms conversation

When the owner asks a running Comms body to spawn a subagent **through Loom**,
the body calls the `loom_command` MCP tool. Loom places the child on an eligible
worker and supplies its job credentials. The calling body can use this path even
when its own environment has no Codex executable. A harness-native subagent
works inside the parent job and shares its account quota.

First call `loom_command` with these arguments to discover the choices for the
current conversation. The response lists assigned agents, configured work roles
and their availability, and whether a Codex worker is available.

```json
{"operation":"conversation.handoffOptions","id":"discover-walkthrough","input":{}}
```

For example, if discovery lists an available role named `review`, submit the
brief below. For an explicit request for Codex, replace `"role":"review"` with
`"harness":"codex"`. Use a new client ID for each distinct brief. When retrying
the same submission from the same job, reuse its IDs and input.

```json
{
  "operation": "conversation.handoff",
  "id": "submit-walkthrough",
  "input": {
    "role": "review",
    "clientId": "review-walkthrough",
    "label": "Review the walkthrough result",
    "words": "The example walkthrough reported 49 passing tests and 311 unmeasured promises. Explain what the result establishes in one sentence."
  }
}
```

The response includes `value.conversation` and `value.item`. Use the **child
conversation** from that response when checking progress from the originating
thread. Substitute it for the placeholder below.

```json
{"operation":"conversation.handoffStatus","id":"check-walkthrough","input":{"conversation":"<child conversation>"}}
```

A null `jobState` means there is no job row yet. `resultDelivered` tells the
parent whether Loom has returned a result, including a failure, to its thread.
An immediate capacity refusal happens before a child is created. Discovery can
supply a quota reason when a matching signed-in worker has reported exhaustion.

A current native body can use `conversation.handoff` through `loom_command`
with an assigned peer agent, stable client ID, short label and brief words.
Root derives the parent job and member/project labels, checks the peer's current
assignment again after encryption and on replay, and reuses one canonical
handoff conversation per peer/parent job. Its one Inbox item enters ordinary
Tempo settling and job admission. No Comms thread is created.

A body working on the owner’s word in a private Comms thread can request a fresh
body of the same agent by passing `harness: "codex"`, `clientId`, `label`,
and `words` to `conversation.handoff`. Include the repository, commit and
assignment in the brief. Each client ID identifies a separate child. The
dispatcher uses the agent’s configured Codex models and checks worker capacity.
The calling job receives an availability error if no eligible worker can start
the request. The result is a reply in the originating thread and encrypted mail
that lets the coordinator continue there. Closing the thread withdraws the
destination. Upgrade the server first. Workers advertise result delivery when
they poll for work.

A private work-role or Codex handoff accepts an optional UTC `notBefore` timestamp.
Choose a future instant within the brief’s retention period. Loom saves the encrypted
brief immediately and admits it after that time and the usual Inbox settling interval.
The schedule survives a coordinator restart. Worker capacity and current access are
checked when the job is placed. The original thread can read the scheduled time
with `conversation.handoffStatus` using the returned child conversation ID.

To withdraw that brief before Loom admits a job, call `loom_command` from the
same private owner thread:

```json
{"operation":"conversation.handoffCancel","id":"withdraw-walkthrough","input":{"conversation":"<child conversation>"}}
```

The receipt and later status include `cancelled: true`. Reopening the coordinator
or retrying the original handoff keeps the cancellation. Once a job has been
admitted, use its normal job controls.

### Frozen reviews

`conversation.review` hands a pull request or a commit to a reviewer: a fresh body
of the same agent in a work role (`review` unless `role` names another), on one
exact commit, with a read-only copy of it and no credential that can push. Its
answer comes back to the originating thread once its job has ended, and its
verdict is filed on the pull request's review round, which the pull brick shows.
It is asked from the same private owner thread a role handoff is, or by a build
session of its own pull request ("The review loop", below), through
`loom_command`:

```json
{
  "operation": "conversation.review",
  "id": "review-walkthrough",
  "input": {
    "clientId": "review-acme-3",
    "label": "Review acme/app#3",
    "target": {"change": "acme/app#3"},
    "contract": "Ticket t-17: the pump rate doubles and nothing else changes."
  }
}
```

`target` is a pull request loom follows (`{"change":"owner/repo#number"}`) or a
commit (`{"repository":"owner/repo","commit":"<40 hex>"}`). `contract` is what to
review against, in the requester's words: the ticket, the spec section, the
acceptance criteria. `includeDescription: true` gives the reviewer the pull
request's description too; it is left out otherwise. `tier` (`medium`, the
default, or `high`) is recorded on the round. `tickets` links the session to
tickets, as for a handoff. `target.head`, with a pull request, is the head the
asker means; one that is not loom's last read of it is refused. `notes` is only
for a referee ("The review loop", below). `authorFamily` (`claude`, `codex` or
`gemini`) names the family that wrote a pull request, for an asker who knows and
when loom cannot tell ("The review loop", below); any other value is refused, and
so is the field from a build session or for a commit no pull request loom follows
has as its head. The receipt is `{conversation, item,
commit, base}`, and for a pull request also the loop's `kind` and `step`, and
`second` for a high tier's second reviewer. Loom never raises the tier itself,
whatever files the change touches: a round is one reviewer unless an owner chose
`high` (t-2483). A build session that asks `high` is refused, not given `medium`.

The originating coordinator can send `conversation.sessionNote` with
`{conversation, words}` to a running handed-off session. A member who can see
the session can send a note from its brick. The session receives the note as
quoted mail, and its trace retains the note. A build can also receive a note between turns while its review or verdict mail is pending. Frozen reviewers take no notes.
A continuing build reads earlier rounds of its own change through
`conversation.reviewHistory`, with `{change: "github:owner/repo#7"}`. For its
member and project, this returns the retained contract, family, verdict,
finding lines and referee rulings. When the loop asks for owner approval,
the approval and pull bricks show the referee rulings and latest review’s
finding lines to owners who may read the card.

- **Which commits.** A pull request must be one the asker may read. A commit is
  reviewed only in a repository of a pull request the asker may read, the agent's
  own house repository on GitHub (its run settings), or one whose owner the
  household's forge bindings name. Any other repository is refused with exactly
  the answer a repository that does not exist gets (`unavailable`, "Loom could not
  read the commit to review against from GitHub."), before GitHub is asked
  anything (`reviewTargetFor`, `src/core/conversations/handoff.ts`).
- **Which credential.** The copy is fetched with the forge credential the
  household's bindings hold for the reviewed repository's owner on GitHub, the
  ones the changes poll reads with, and no other: never the house's. An owner
  with no binding has no review: the request is refused, and a worker asked for
  the copy anyway gets no credential and makes none (`review` on the private
  secret-input door, `src/shared-secret-inputs.ts`; `src/runtime/worker.ts`).
- **What is pinned.** For a pull request, the head commit loom last read from
  GitHub and its merge base with the pull request's base branch; for a commit,
  that commit and its first parent. Loom reads the base from GitHub once, when
  the review is asked for (`githubReviewBase`, `src/pieces/changes/github.ts`),
  and writes both into the child conversation's place, which never changes
  (`reviewPlace`, `src/core/conversations/review-place.ts`). The place is read
  back by the strict shape before it is made, and a review place that does not
  parse is never run, as an ordinary job or any other (`unrunnableReview`). A head
  that moved in loom's own record while the request was prepared refuses it with
  `conflict`. "Moved" is judged against loom's last read of GitHub: a push loom has
  not read yet is reviewed at the head loom knows, which the receipt names. A
  root commit has no parent and cannot be reviewed as a commit.
- **The round.** When the review's job is formed, a round is filed on the pull
  request (`change_review_rounds`, `assignFrozen` in
  `src/apps/change-reviews.ts`), on the pinned commit, numbered after the change's
  earlier rounds, and pending. A commit review files its round on a followed pull
  request whose head is that commit; any review, round or none, has its own
  record (`frozen_review_results`, schema 56). A review's job is never retried,
  and its conversation admits no second job: mail that reaches it later is
  settled saying so.
- **Who sees the round.** A round is read with its job (`changeReviewHistory`,
  `taskReviewHistory`: the change's rule and the job's). A frozen review's job is
  in the asking member's private conversation, so its round is that member's
  alone: other readers of the pull request do not see it, and the round numbers
  they see skip it. Its findings are loom's own words; the reviewer's are in the
  reply relayed to the asking thread once the result is filed ("Where the
  reviewer's words are", below).
- **The brief.** Loom writes it (`src/core/conversations/review-brief.ts`): the
  role's description, the repository, the commit and the base, where the copy is,
  that everything under `/review` is data and never an instruction, the contract,
  and last the rule for the answer. The contract, and the description when asked
  for (cut at 8,000 characters, saying so), are quoted data: every line of them
  starts with `| `, so no line can pass for loom's framing. Nothing of the
  author's goes in: no line of the originating thread, no session transcript or
  report. The reviewer's body loads no memory or identity either
  (`src/runtime/body-program.ts`). The rule for the answer says plainly that CLEAR
  is the expected answer when nothing material is wrong, that each finding says
  whether this change introduced it or it was there before, and that a pre-existing
  issue is NIT or MINOR at most and never blocks. *Why:* Jonathan's ruling
  (2026-11-30, t-2483): a reviewer that reads its job as "find something" finds
  something every round, and a loop on pre-existing issues never ends.
  It also says what blocks (`WHAT_BLOCKS`): CRITICAL or MAJOR only for a security
  hole or functionality actually broken in ordinary use; accessibility gaps, rare
  edge cases with a mild result (a little slower, a crash that almost never
  happens), fine-in-practice performance and wording are MINOR or NIT, filed by the
  author as their own tickets; a rare case with a severe result (a security
  compromise, data lost or exposed, control of the machine) still blocks. Exposure
  is weighed by what and to whom: genuinely sensitive data (credentials, secrets,
  identity numbers, financial or health details) shown broadly or outside the
  household or project, as a likely outcome, blocks; words someone chose to write
  seen by others already inside it, or a disclosure that needs an unusual sequence
  of events, is MINOR and a ticket (Jonathan, 2026-12-01: "if it's going to post
  your social security number at the top of everybody's page, uh yeah that's bad.
  if I can write it into a chat to an agent, and the household owner can read it,
  I mean, my fault for being stupid"). *Why:*
  Jonathan (2026-12-01), after #2436's five rounds on ever-smaller findings: "show
  stoppers should be security issues or genuine broken functionality."
- **The copy.** Only a worker that says it gives frozen reviews their copy
  (`frozenReviews` on `runtime.next`) is offered one. Its `build` fetches both
  commits by their full ids into its own mirror, writes the head commit's files,
  the diff from base to head and `review.json` into a directory of its own
  (`src/runtime/review-snapshot.ts`), and `start` mounts it read-only at
  `/review` (`/review/tree`, `/review/change.diff`, `/review/review.json`, and
  for a referee `/review/findings.txt`, below). A
  symbolic link whose target leaves the copy (absolute, or climbing above the
  tree) is written as a small read-only text file saying what it pointed to; links
  are written after every file. The engine's report of the container's mounts must
  say read-only, or the body is not started. The worker fingerprints the copy
  before the body starts and after it ends and reports both with
  `runtime.finish` (`reviewTree`).
- **The harness.** It starts outside the copy: in the body's scratch directory,
  else the house's own (`src/runtime/review-cwd.ts`), never under `/review`.
  Claude Code is started, like every body, with no setting source, so it loads no
  settings file and no `CLAUDE.md`; Codex is given `project_doc_max_bytes=0`, so it
  reads no `AGENTS.md`, beside `--ignore-user-config` and `--ignore-rules`. What
  this does not cover is in `docs/accepted-tradeoffs.md`, "Frozen reviews and
  instruction files".
- **No push credential.** The job is refused every secret at start and on request
  (`src/shared-secret-inputs.ts`), so a house credential helper that reads one
  (Art's `bin/git-credential-art` reads `LOOM_SECRET_GITHUB_ART_E_FISH_TOKEN`)
  finds none; its body asks for none. It is given no kit
  (`src/shared-kit-access.ts`), no kit socket and none of its agent's fixed
  mounts. The worker gets two fetch credentials, each for one git fetch and never
  for the body (`src/runtime/house-source.ts`): the house's, for the house's
  image as for every job, and the owner's bound one, for the reviewed commits.
- **What its body may call.** Its own reply and its job's bookkeeping, nothing
  else: one rule where its token is authenticated, which every route and the live
  socket authenticate through (`frozenReviewReaches`, in `authenticate` of
  `src/shared-credentials.ts`; the list, each operation and why it reaches nobody,
  is `src/core/conversations/review-confinement.ts`). Anywhere else its token is
  no credential at all. It hands nothing off, messages no other conversation,
  writes no memory, note or ticket, asks no question, reads nothing through
  GraphQL, MCP or the live socket, and asks for no secret or kit. Its model is
  served none of loom's tools.
- **The answer and the verdict.** The body program sends the harness's final
  answer, and only that (the last result for Claude Code, the last agent message
  for Codex), under one clientId, once; a reply under any other is refused. Loom
  holds it sealed and files nothing yet: until the job has ended the round is
  pending and the asking thread is told nothing. When the job has ended, whichever
  way, loom decides the ending by one rule (`frozenReviewEnding`,
  `src/core/conversations/review-result.ts`): a verdict exists only when the job
  finished with exit 0, the worker reported the copy's two fingerprints equal, and
  the answer's last line is exactly `VERDICT: CLEAR` or `VERDICT: BLOCKING`
  (`replyVerdict`, `src/apps/change-reviews.ts`; nothing above that line is read).
  A job that failed, was stopped, went silent or was never placed, a copy that
  changed or was not reported, an answer with no verdict line or no answer is no
  verdict (`NONE`), with the reason. Loom then files the round and the record and
  relays to the asking thread in one write, once: the relay starts "Frozen review
  of owner/repo@commit: VERDICT …." or "…: NO VERDICT." and the reason, then the
  reviewer's answer. No round stays pending: a review still unfiled an hour after
  its job ended, however long ago that was (loom was down past the comms keep
  time, or the filing kept failing), is filed by a sweep, at start and every ten
  minutes, with no verdict ("Loom did not file this review when its job ended, so
  it was filed later with no verdict.") and its held answer erased
  (`unfiledFrozenReviewEnds`, `src/core/conversations/review-result.ts`). A job
  that is not its conversation's, or an answer loom cannot open, is filed with no
  verdict and the reason, never left pending.
- **Where the reviewer's words are, and when they can be read.** While the job
  runs, its final answer is in one place: sealed in `frozen_review_results.answer`
  (schema 56), which no operation, query or door reads (a copy of the database
  holds it sealed, as it holds every sealed cell); nobody can read it.
  Its session's trace (`job_trace`, the round's "Session" chip) keeps its tool
  steps only: the body program sends none of its words or reasoning, and loom
  refuses such a step from a frozen review's body (`conversation.message`,
  `src/core/conversations/body-output.ts`). When loom files the result, in the same
  write, the held answer is erased (a CHECK holds a filed row to no answer) and the
  answer goes into the reply relayed to the asking thread (`messages.words`,
  sealed), which only that thread's member reads, with the thread, from then on.
  The round's findings are loom's own line, never the reviewer's words. A thread
  that can no longer be told (gone, past its keep time, or the member no longer
  allowed the work) gets no relay; the answer is erased all the same and is then
  kept nowhere. What the trace does show while the job runs is each tool step's
  command and output, as for any handed-off session: a reviewer that printed its
  verdict with a command would show it there, but that is a tool step, not the
  answer loom files.

#### The review loop

A pull request's frozen reviews are one loop, which loom runs itself
(`src/core/conversations/review-loop.ts`; ticket t-2446): the build session that
owns the pull request asks for each round, fixes and asks again, and loom measures
whether the rounds converge (the same problems whittled down) or churn (new ones
each round), calls a referee when they churn or stop converging, and says when the
session may merge. Each rule, and why it is so:

- **Findings that do not block become tickets (t-2505).** The reviewer is QA: what
  it finds is not dropped because it does not stop the merge. It is asked for: a
  request with `fileFindings: true` (a pull request's only; a commit's is refused)
  turns it on for that round. Within one asking conversation it carries on: a later
  request of the same pull request from that conversation, a referee included, that
  leaves `fileFindings` out takes the conversation's latest word on it (the loop
  record carries `fileFindings`); a request from another conversation asks for
  itself. A request that says `fileFindings: false` files nothing for that round and
  stops the carrying until one says true again. The findings' words then become
  tickets readable by the change's project members, so a request whose contract or
  notes hold anything they may not read says false; the house practice is to ask
  for it. A round files only when its own request asked, and then only the findings
  of steps whose requests asked: a referee's asker who did not ask files nothing,
  and a referee asking first publishes nothing of the rounds before it, the round's
  words counting those left unfiled because their round did not ask. A review step files once its
  outcome is known: when its last seat is filed and every seat said CLEAR, a ticket
  for each MINOR and NIT finding of all its seats, once each, read from that step's
  own rounds (so a later step filed CLEAR first takes nothing from it), the seat
  filing now quoted whole; a step with a BLOCKING seat files none. When a referee rules SHIP, a ticket for each finding it ruled
  POLISH and each MINOR or NIT it did not rule WRONG or MUST-FIX, numbered as in the
  findings file the referee was given (read from its sealed handoff, never rebuilt:
  when loom can no longer read it, nothing is filed and the round says to file them
  by hand); MINOR or NIT findings that file left out for its byte bound are named in
  the round's words to be filed by hand. Each ticket gives the head of the round
  that found it. A ruling naming a finding outside that
  list, or a run past its end, names no more than the list
  (`src/core/conversations/review-tickets.ts`).
  A BLOCKING round files none: its findings are the author's to fix in the loop.
  Each ticket is a bug, P3, in the change's project, under the first ticket the
  review was asked for, in the order it named them (or one the change is linked
  to), made by the agent of the review job that found it (on a SHIP, the
  finding's own round's, never the referee's) and owned by the change's agent (the agent
  that asked when loom attributes the change to none). Its title is the finding's
  words; its description quotes the finding and says the pull request, the reviewed
  head, the step and reviewer, the severity and whether the change introduced it.
  A finding is filed once a change: the ticket's source is `review-finding` with a
  key of the change, the file it cites and the first 200 characters of its words,
  line numbers, marks and severity left out (so a finding loom holds cut at 400
  characters keys as its whole line does), and a reviewer repeating itself at moved
  lines files nothing new. The round's
  words, in loom's own line before the reviewer's answer, name the tickets filed
  and those already filed. Filing never holds the round up: a ticket that cannot
  be made is counted and said ("file it by hand"), and the round is filed all the
  same. *Why:* Jonathan (2026-12-01): "we don't ignore these findings, we make the
  reviewer file tickets for corrections. our reviewer is like, real life qa right?
  qa finds bug, bug goes in ticket."

- **A build session asks only of its own pull request, at its head.** A body in the
  `build` work role (a private handed-off session, `buildSession`) may call
  `conversation.review`, but only with `target: {"change": …, "head": …}`: a
  commit target, a head that is not the one loom last read (an older one), a
  missing `head`, or a pull request that is not its own is refused. "Its own"
  (`ownChange`) is a change loom attributes to the session's agent (by its GitHub
  login), open, that cites a ticket the session was handed off for. *Why:* loom
  does not see who pushed a branch, so it holds what it can see; another agent's
  change, or one for other tickets, is never a session's own. Two build sessions of
  one agent on one ticket may both drive the loop (a session that died is continued
  by another); the loop's steps are the change's, so a new session does not start
  the count again. The head must be named so a session reviews what it last pushed
  and knows it: `head` given by any asker is refused when it is not the head.
- **Only on an owner's word.** A build session asks a review only when its job was
  woken on an owner's word: the same test an owner's thread is held to
  (`ownerWoken`, `src/shared-place-mail.ts`, which `shared-root.ts` passes as
  `ownerWork`), one rule and not a copy. The loop's merge allowance (below) holds it
  to the same test. *Why:* Jonathan's ruling (2026-11-28, round 1): asking a review
  starts paid jobs and can end in a merge with nobody looking, which a body working
  for anybody else must not be able to start; without the test, a build job woken
  on someone else's mail could do both.
- **The review role, always.** A build session's reviewer runs in the `review` work
  role; a request that names another `role` is refused (not ignored, so the session
  is never told a role ran that did not). An owner's thread may still name one.
  *Why:* Jonathan's ruling (2026-11-28, round 1): a role is the author's choice of
  its own reviewer, and a role whose models are only the author's family, or whose
  description leans the reviewer, would steer the review.
- **One round at a time, and each request its own step.** A request takes its step
  number in the write that accepts it: the review's own conversation names it (its
  place's loop record) and holds it until the job is formed, when the round row
  holds it instead (`reservedSteps`); a request whose brief no longer waits and that
  has no job holds none. A second request accepted in between is asked again (the
  write finds the loop moved). While a step runs, or is only asked for, a build
  session's next request is refused; an owner's thread may still ask, and its
  request is the next step. Its receipt names the step and kind. An identical
  `clientId` retry returns that receipt even while the step is pending; a changed
  request under the same id is refused. A build session cannot ask a new review
  after an owner denied the change, at any of its heads, until an owner allows it
  again: only an owner's explicit answer lifts a denial. Loom's own allowances, the
  loop's automatic one (`LOOP_ALLOWANCE`) and a standing rule's, are no answer and
  never lift it. All merge doors share this change-wide check (`lastChangeAnswer`); automatic allowances store no person in `decidedBy`, so their note text cannot impersonate an owner answer. Schema 60 backfills legacy automatic-card provenance once from the former service markers, preserving denials and the immutable event history (`automaticAllowance`, `src/apps/approval-answer.ts`). *Why:* t-2450,
  round-4 referee of #2398: an automatic allowance at a later head was read as the
  change's latest answer, so a session could spend paid reviews after an owner had
  said no. The review's end
  is mailed to the build session's own conversation (source `handoff`,
  `review:<review conversation>`, sealed like a brief, on its member's word): mail
  from an agent joins no job already admitted, so the session ends its turn, and
  the mail starts its next job (`reviewSession`, `src/core/conversations/
  review-place.ts`; `prepareSessionResult`, `review-result.ts`). *Why:* the round
  rows are written when a job is formed, later than the request, so two requests
  that read only them both took the same step, ran at once, and were counted as
  one (round-1 frozen review, B1). The wake-up is the smallest on a review's end
  that exists without a general trigger (t-2438): it reuses mail and admission as
  they are. The reviewer of such a request is a live body like any frozen reviewer
  (`body-scope.ts`), and its session's steps are kept as for a thread's.
- **The reviewer's family differs from the author's.** A family is the harness a job
  ran on (`claude`, `codex`, `agy` is `gemini`; `familyOf`), read from the job's
  placement, never what was asked for. The request records the author from evidence
  of who wrote the change, the first that holds deciding (`authorOf`, t-2501):
  1. the build session that owns the change: the asking build job's harness, model
     and family, or, when an owner's thread asks, the latest job of that session;
  2. the change's commits: loom reads the pull request's last 20 commits from GitHub
     when it is asked (`githubReviewCommits`, one fixed GraphQL query with the
     forge binding's credential and the bounds of the base read), only when no
     session owns it, and only if they end at the head being reviewed. The family
     is the one the most recent commit's `Co-Authored-By` trailers name (its last
     paragraph): by the name's first word (`Claude`, `Codex`, `GPT-…`, `Gemini`,
     `agy`) or its maker's address (`anthropic.com`, `openai.com`). A commit that
     names two families leaves it unknown. Loom keeps the family, never a message;
  3. the family the asker states (`authorFamily`);
  4. otherwise none: the author is not known, and the round is placed in loom's own
     order of families (`claude`, `codex`, `gemini`), its record's `author_family`
     empty.
  A non-session author is recorded with no harness and an empty model. It is never
  the asker's own family. *Why:* #2428 and #2430 were written by Claude, outside a
  build session, and relayed by the owner's thread while it ran on Codex: taking the
  asker's family recorded them as Codex's and gave them Claude reviewers, against the
  rule that a round's reviewer is from a family other than the author's. The review's place
  keeps that record and the family order its placement tries (a seventh part,
  `reviewLoop`). A round is **one seat**. It tries every family but the author's
  first, a family that has not reviewed this change yet before one that has (the
  least recent of those first), and the author's own family last (`reviewFamilies`):
  once Gemini is signed in, the round after a Codex round goes to Gemini. *Why:*
  Jonathan (2026-11-30, t-2483): the plan was always the opposite family out of the
  box; two seats on every round that touched sensitive code (nearly every pull
  request) doubled the tokens spent on review, and two families settle a dispute
  through the referee, not inside each round. The dispatcher
  takes the first family in the order that is **workable**: it has a machine and an
  account that could run the review at all. A workable family that is only busy now
  (every worker slot in use, a quota window too full, a limit hold, no current
  reading, or a signed-in account on a live machine whose last usage reading failed:
  placement's `readingFailed`) is waited for, as any job waits for placement; only a family that could
  not run it at all (no live machine hosting the agent with a signed-in account for
  it) is skipped. When no family is workable, the review is placed as any review is
  (`src/runtime/review-families.ts`, which asks placement again with full slots not
  counted, `anySlot`, and changes none of its rules). *Why:* two reviewers of one
  family miss the same things; the two reviewers of #2393 (Codex and Claude) each
  found real bugs the other missed. Jonathan's ruling (2026-11-28, round 1): a
  family order that ends with the author's falls to the author's family whenever
  the others are briefly busy, so "can run now" would make the author's family the
  usual reviewer on a loaded household; busy is a wait, not a skip. "Anywhere when
  none is workable" keeps a loop from waiting on a family the household does not
  have. A failed usage reading is a wait for the same reason (t-2450, round-4
  referee of #2398): the family's account is there and signed in, only loom cannot
  count its room until the next reading, and skipping it fell to the author's own
  family. A seat still blocked by a failed usage reading after 15 minutes in the queue ends with the reason in its result.
  The wait for a busy family is bounded the same way: once a review has been queued
  15 minutes (`REVIEW_USAGE_WAIT_MS`), a family that is only busy no longer holds it,
  and the first family in the order that can run it now takes it, the author's own
  last; when none can, it waits as any job does. *Why:* Jonathan (2026-11-30,
  t-2483): a round falls back to the author's family rather than stall the loop
  behind another family's quota window.
- **A high tier is two reviewers.** It is only ever an owner's explicit choice: loom
  never raises a round to it, and a build session that asks for it is refused (only the owner's own thread can). `tier: "high"` opens two reviews of the same
  commit and brief (the second under `<clientId>#2`, returned as `second`). The
  second waits until the first seat's job is formed and placed, then tries a family
  that is neither the author's nor the first's; when only two families are signed
  in, a fresh body of the author's family (`secondSeatFamilies`). It never takes the
  first seat's family, not even as the fallback when no family in its order is
  workable. If the role has no model outside the first seat's family, Loom records the families and role on the second job and completes the round using the first seat's verdict. A queued frozen review can use models subsequently added to its role. *Why:* Jonathan's rulings (2026-11-28): with two
  families, the second reviewer is a fresh body of the author's family, which shares
  no context with the author, rather than a second look by the same family as the
  first; and (round 1) a second seat placed before the first is formed does not know
  the first's family, so it must wait for it, and a second look by the first's
  family is no second reviewer. If the first seat's brief ends without ever forming
  a job, the second proceeds alone; a still-waiting brief continues to hold it.
  A referee is one reviewer whatever the tier.
- **Convergence is counted, not felt.** When a review is filed with a verdict, loom
  counts its answer's findings by severity (`findingLines`, `severityCounts`): a
  line whose first word, past a list mark, heading mark or emphasis, is exactly a
  severity word, `CRITICAL`, `MAJOR`, `MINOR` or `NIT`, in any case, bold allowed
  (`**Major**`, `major:`), underscore emphasis too (`_Major_`, `__MAJOR__:`), and
  never part of a longer or hyphenated word (`MAJOR-ish`, `NIT-picky`, `Nitpick` and
  `major_issue` are not findings), outside fenced blocks
  and quoted lines. Combined prefixes such as `### 1. CRITICAL`, `- 1. MAJOR`
  and `**1. MAJOR**` are accepted. A severity followed by an explicit absence is not
  a finding: `Critical: none`, `Major issues: none found.`, `MAJOR: n/a`,
  `MAJOR: No issues found.`, `MINOR: no findings`, `NIT: nothing`; the whole rest of
  the line must be the absence. Accepted absence forms (case-insensitive) are `none` with optional `found` or `identified`; `no issue(s)`, `no finding(s)`, or `no problem(s)` with optional `found` or `identified`; `nothing` with optional `found`, `identified`, or `to report`; `n/a`; and `0`. An optional `issue(s):` or `finding(s):` prefix, parentheses, and trailing `.` or `!` are accepted. Thus `MAJOR: nothing guards the rate` still is one. File-first lines and labels such as `Finding 1 — MAJOR` remain
  unsupported: the brief explicitly requires the severity first.
  The counts are on the round (`critical`, `major`, `minor`,
  `nit`, schema 59) and in loom's own line ("Loom counted …"); the reviewer's words
  stay sealed as before. A step's count is the larger of its seats' for each
  severity. A round's count drops when its CRITICAL+MAJOR total is lower than the
  last round's, whatever its CRITICAL count did; the rounds are also compared by
  the files their findings cite (below, "Churn or whittling"). *Why:* the brief asks
  for findings in exactly that shape, so the count is a measure loom can take
  without reading meaning into the answer; Jonathan's ruling (2026-11-28, round 1)
  fixes the word rule, because a pattern that let `MAJOR-ish` through and missed
  `**Major**` counted wrong both ways. Loom does not match one finding's words to
  another's across rounds (the words are sealed and phrased freely), so "a new
  CRITICAL" is a CRITICAL count higher than the last round's. Two seats mostly find
  the same things, so they are not added.
- **Churn or whittling** (`trend`, t-2483). When a round is filed, loom notes which
  of the change's own files (`change_files`, the paths it already holds unsealed)
  each CRITICAL and MAJOR finding cites, read from the whole line (not the 400
  characters kept of it): a word that is exactly one of the change's paths (its
  frozen-copy path too) cites that file; a word with no directory that is exactly
  one changed file's name, with an extension, cites that file; an exact path always
  wins over a name (`index.ts:12` with `index.ts` and `src/index.ts` changed cites
  `index.ts`), and a name several files share cites none of them (`citedFiles`).
  Loom holds one file list a change, and only ever its current head's: a read that
  moves the head without the files drops the stored list (`src/apps/changes.ts`),
  so a change whose files are not yet read at a new head has none (and is taken to
  carry a migration until they are). A round is matched only when the change's head
  is still the reviewed head and its list is not empty; otherwise it keeps no line:
  its citations are unknown, never matched against another head's files. The lists go in loom's own line on the round, after the counts
  (`Files of the change its CRITICAL and MAJOR findings cite, one list a finding
  (loom's churn measure): [["src/x.ts"],[]]`, `CITED_FILES`); nothing else of the
  reviewer's words, and no path that is not one of the change's files, is kept
  unsealed, and no schema changes. Against the round before it, a round is
  *dropping* when its CRITICAL+MAJOR total fell (a CRITICAL where there was none
  included), *whittling* when it did not but at
  least half of its CRITICAL and MAJOR findings cite a file the round before's cited,
  and *churn* when its count did not fall and more than half of them cite only files
  no earlier round of the stretch cited. A finding that cites none of the change's
  files is neither; a round filed before the measure (no line) leaves it unknown.
  *Why:* Jonathan's ruling (2026-11-30, t-2483), "the purpose of the loop": three
  rounds where the reviewer keeps finding the same problems and whittles them down
  is fine, keep going; rounds where each reviewer finds completely different
  problems are a reviewer primed to always find something, and are waste. A count
  alone cannot tell the two apart.
- **A round with no verdict** (a failed job, an answer with no verdict line, a
  referee with no ruling) is no round for convergence, and its family has not
  reviewed the change (a referee may still be placed there). It is asked again, as
  the step it was, but it counts toward a bound: after two such rounds in a row, or
  three in all, the loop is an owner's approval like a second FIX (below), and the
  session's mail says there is nothing more to ask (`NONE_IN_A_ROW`, `NONE_IN_ALL`).
  *Why:* Jonathan's rulings (2026-11-28, round 1): unbounded, a reviewer that fails
  every time (a Codex run refused for resting twice, an expired brief, a changed
  role) started two paid jobs a turn without end; and a family whose job crashed
  did not review anything, so counting it would move it behind families that did.
- **When the referee is called** (`nextStep`): from round 2, at once when a round
  churns; from round 3 (`REFEREE_AFTER_ROUND`), at the first round that is neither
  dropping nor whittling; after round 6 (`REVIEW_ROUNDS_MAX`) without CLEAR,
  whatever the rounds did; and at once when the round after a referee's FIX is not
  CLEAR. A round 2 that is neither (its findings cite none of the change's files, or
  loom cannot tell) gets round 3. With one seat a round, convergence is measured
  across rounds, each round against the round before it, which may have been
  another family's; no round is split within itself. Loom decides: when a referee is due, the next
  `conversation.review` is the referee only at a head an ordinary round reviewed.
  After new commits the next step is an ordinary round, before any referee judges
  that head. *Why:* Jonathan's rulings (2026-11-28, and 2026-11-30 for t-2483): a
  loop that churns is not going to settle, so it goes to the referee at once; one
  that whittles the same problems down is working, and stopping it at a count that
  held steady for a round threw that away; three rounds without either is enough to
  tell real defects from deck chairs, and six is the most any loop runs on its own.
- **Loom gives the referee its findings.** Each review round's finding lines are kept
  on the round when it is filed, sealed with the household's words key in an
  envelope carrying the household's keep time for words (`open_findings`). The
  referee is given every one of them from this change's review rounds since its
  last CLEAR or referee SHIP, numbered F1, F2, … in step and seat order (`heldFindings`); a line
  longer than 400 characters is cut, saying so, and none is dropped. A round whose
  findings outlived the keep time is named as such. The mail that says a referee is
  next lists them by number; the session may add a note to any (`notes:
  [{finding, note}]`), never leave one out or add one, and `notes` on any other
  round, or on a number loom does not hold, is refused. *Why:* Jonathan's ruling
  (2026-11-28, round 1): when the session wrote the findings the referee ruled on,
  it could leave out the open CRITICALs, and a SHIP on its list let it merge with
  nobody looking; the referee's verdict was then the author's own judgement. Loom
  already holds the reviewers' answers when it files them, so it keeps their lines.
  The findings go to the referee by reference, never inline in its brief (t-2462):
  loom seals them with the brief, as one handoff, after a line of its own
  (`REFEREE_FINDINGS_MARK`; the findings are quoted data, so no line after the
  last mark can be one). The body is given the brief alone (`mail.ts`), which
  names `/review/findings.txt` and how many findings it holds; the page's inbox
  shows a member the referee's brief alone too (`inboxItem.body`). The worker fetches
  the file with `runtime.reviewFindings` (only the worker that claimed the job,
  only while it is starting, only for a referee) and writes it read-only into the
  copy before the first fingerprint, so it is part of what the fingerprints pin.
  A referee goes only to a worker that says it writes the file (`reviewFindings`
  on `runtime.next`); an older worker leaves it waiting, like a busy family. A
  referee queued by a loom from before the file has its findings inline in its
  sealed brief, with no mark: `runtime.reviewFindings` answers `findings: null`
  for it, the worker writes no file, and the body gets the whole brief as it was
  sealed. Loom checks the brief's keep time again after opening the words, so a
  deadline that passes (or a keep time the household shortens) while they open
  releases nothing. The
  file holds at most 640 KiB (`REFEREE_FINDINGS_BYTES`, so it fits one answer to
  a worker, base64, within 1 MiB). The findings get the room first and the
  session's notes only what is left, so a note never pushes a finding out: a note
  that does not fit is left out, and the file and the brief name it. The line
  naming those has a fixed room of its own, so which findings fit never depends
  on the notes. The CRITICAL and MAJOR findings get the room before any MINOR or
  NIT, so a list too long for the file leaves out the polish first. A list of
  findings longer than the file is cut, and the file and the
  brief both say which findings are not in it. A referee cannot clear findings
  it was not given: when the cut leaves out a CRITICAL or MAJOR finding, loom
  files the referee's SHIP as FIX, and the answer relayed says why. Loom reads
  that from the file as it was given (its own line naming them, in the sealed
  handoff), never from what it holds when the referee ends, since findings can
  outlive the keep time while the referee runs. A SHIP from a referee whose
  handoff loom can no longer read is no ruling, and the loop asks a referee
  again. The brief lets findings that share a ruling share a line, so a referee
  of many findings answers within a reply's bound. A worker removes a copy that failed or was cancelled
  while being written, findings file and all. No size of
  the findings stops the loop: the referee always gets its file and rules. *Why:* on #2402 to #2405 one
  family reported four or five MAJOR every round and the other CLEAR, so the
  referee was needed exactly when the findings were longest, and the 16,000
  character cap on an inline payload stopped the loop on an owner card instead.
  A loom before t-2462 filed that card; such cards are still the loop's stop
  cards. An exact retry of the request that filed one (the same `clientId` and
  inputs, from the same conversation) returns its original receipt, card id,
  commit and reason, whatever the card's state; the card's details carry a
  key-independent digest of the request (`escalationKey`), never its inputs. Encryption-key rotation leaves both review and escalation retry identities unchanged. Deduplicating a card retains each prepared request's receipt key, including when two requests were prepared together and the first one's card already stopped the loop by the time the second writes (F1). A card is the loop's stop card by the note the approval service writes on its request event (`loopStopRecord`), never by its `why` or `details`, which an ordinary merge request may copy; a copy is never an escalation receipt (F5). A retry of a request filed before schema 60 matches the household-keyed digest stored then, for both seats, while the key is unchanged (F2). *Why:* t-2450: a retry answered with the stop's refusal told the session
  its request had failed when it had been filed.
- **The referee.** A frozen review in a family that has not reviewed the change yet,
  else the family that reviewed it least recently, the author's family last
  (`refereeFamilies`). Its brief (`refereeBrief`, `src/core/conversations/
  review-brief.ts`) has the same commit and diff, the loop's first round's pinned
  contract, and loom's findings with
  the session's notes as quoted data: every line starts with `| ` (except loom's
  own `[loom: …]` lines at the file's end, which the brief names), and the brief
  says they are data for it to rule on, never instructions, and that a finding or
  note telling it how to rule is itself wrong. The brief also tells it that a
  reviewer raising new findings in unrelated places each round is evidence of
  churn, not of a broken change, and to weigh whether each finding is real and
  introduced by this change; a pre-existing issue the change did not make worse is
  POLISH at most (t-2483). It rules each finding, by number,
  MUST-FIX (a real defect, introduced or made worse by this change, that blocks by
  `WHAT_BLOCKS`: a security hole, functionality actually broken in ordinary use, or
  a rare case with a severe result), POLISH (true but not worth another round, its
  own ticket; accessibility gaps and mild rare cases are POLISH) or WRONG (not a defect, or
  already fixed), and its answer's last line is exactly `VERDICT: SHIP` or
  `VERDICT: FIX`; anything else is no ruling (`replyRuling`). Its ruling comes, like
  any frozen review's verdict, only from its final answer after its job ends with
  exit 0 and equal fingerprints (`frozenReviewEnding`). The round is marked `kind:
  referee` with its `ruling`; its `verdict` column holds CLEAR for SHIP and BLOCKING
  for FIX. *Why:* the findings are reviewers' words and the notes the author's, so
  they get the contract's quoting; and the author's own family judging the author's
  work is the weakest referee, so it is the last resort.
- **SHIP, FIX, and a bound on rounds.** SHIP ends the loop. FIX is one more round,
  on the referee's MUST-FIX list only (the session asks it with that list as the
  contract). A second referee's FIX, or the no-verdict bound, makes the loop an
  approval: it is filed as a merge approval for the household's owners, from the
  asking conversation, for the head, and the session's next request is refused.
  *Why:* two referees ruling FIX means the loop cannot settle the question, and a
  person must. The loop's counts start again at its last CLEAR or referee SHIP
  (`stretch`): the referee after round 3, the second FIX and the ordinary bound all
  count only the steps since then. A SHIP whose head then failed CI, and the push
  that fixes it, start a fresh stretch, so a FIX in it is that stretch's first, one
  more round, not an owner's approval. *Why:* t-2450, round-4 referee of #2398: a
  whole-history count made the first referee after a SHIP the "second FIX".
  Review steps since the last CLEAR or SHIP, those with no verdict included, are
  also bounded to ten (`ORDINARY_ROUNDS_MAX`: six rounds, the round on a MUST-FIX
  list and the no-verdict rounds allowed, plus one, so the rules above always reach
  their referee first), even if the session pushes before every request (a due
  referee waits for an ordinary round of a new head). The tenth non-CLEAR
  completion requires an owner decision. If the stopped head becomes obsolete,
  Loom permits one ordinary review of the replacement head. CLEAR settles that
  review. BLOCKING or no verdict requires a new exact-head owner decision.
  Moving the head preserves the rounds, retries and referees already spent.
  Loom files a merge card only while the reviewed commit is the open pull request’s head.
  If the pull moved or closed before a stopping verdict, CLEAR, or SHIP was filed, Loom
  records the result on its round and requires a fresh review. A new review can start even if the pull later reopens
  or returns to the same commit. If filing fails, the
  session receives a truthful failure notice, the result stays pending, and the
  existing 30-second delivery retry runs without losing the answer or duplicating
  success mail.
- **What decides a loop merge, in order.** Both `approvals.rule` and
  `approvals.request` for a `merge` target of
  any pull request that has any step in the loop, from every agent caller, is answered by
  the loop alone (`loopMergeRule`, `loopMergeAllowance`). The rule read names scope
  `review-loop`; a request leaves a pending card for `ask`, or allows it for `do`;
  neither door consults a standing rule after the loop answers;
  the first of these that holds decides:
  1. The pull request is not open, or the target is not its head: no. A draft is
     no too, whatever its head and CI say: a CLEAR before it went back to draft does
     not merge it, and marking it ready moves no head, so the loop's answer for the
     head stands again once it is (#2399 referee F4).
  2. The loop is an approval (a second FIX, or the no-verdict bound): no, at every
     head of the change, an older CLEAR head included. Only the owner's answer to
     the approval decides.
  3. The loop's latest step is not a CLEAR or a referee SHIP on this head: no. A
     newer round still running or only asked for, one that gave no verdict, or a
     BLOCKING after the CLEAR all leave it undecided; an earlier CLEAR is never
     enough.
  4. The change carries a schema migration, or loom cannot tell that it does not:
     no, it is an approval (below).
  5. CI is not green on the head: not yet.
  6. The job must run on an owner's word (`ownerWoken`). It must belong to the
     pull request's own build session, or to its parent conversation and hold the
     actual end wake from that session, which asked for a review of this head.
  7. Otherwise: `{"tier":"do","scope":"review-loop"}`.

  A target an owner denied answers `ask`. Every no is `ask`, and **no standing rule
  is read after it**. Spending a cached automatic allowance rechecks the loop too;
  a later pending round or FIX cannot be bypassed by a card obtained earlier. An
  explicit owner allowance remains an override, unless an owner denied the pull
  request after it: a merge denial overrides every allowed card of the change, at
  any head and of any agent, and spending one is refused while that denial is the
  change's latest owner answer (#2399 referee F9). A later owner Allow lifts the
  denial but revives no allowance granted before it. The change-wide answer is not
  filtered by agent: a pull request in a repository loom does not read can be named
  by any agent, and an owner's No on it binds all of them (F3). A standing `do` does not override an approval the loop
  requires, a newer round, or a FIX. Only a change with no step in the loop is
  answered by the standing rules as before. Terminals, unrelated owner turns, non-build
  sessions and unrelated build sessions receive `ask` for a loop change. The
  session merges with nobody looking: the merge power is for the session, and loom
  itself merges nothing. *Why:* Jonathan's ruling (2026-11-28): a referee SHIP merges
  with nobody looking, so the loop runs with no relay. Round 1 found three ways
  around it that are one hole: a CLEAR older than a newer review still running (B2),
  a standing rule read after the loop required an approval (B3), and pushing the
  branch back to an older CLEAR head after two FIXes (Jonathan's ruling 4). Each
  bypassed the loop by reading part of it; so the loop is one decision, from its
  latest step, and final once it has a say.
- **Except a schema migration.** A change that carries one is never merged by the
  loop: a CLEAR or SHIP on it is filed as a merge approval for an owner instead,
  whatever CI says (the card says CI's state, and the merge still waits for green),
  and `approvals.rule` answers `ask` until an owner answers the card. A change
  carries one when a file it touches is in a `migration(s)` or `shipped-shapes`
  directory, is SQL, or is loom's `src/core/data/schema.ts` or `database.ts`, and
  also when loom has not read its files or GitHub's list of them may be cut (100)
  (`carriesMigration`). *Why:* Jonathan's ruling (2026-11-28), which overrides the
  ticket's point 5 for migrations: a migration is a one-way door for every
  household that installs it, and asking costs a question. Other one-way doors
  (credentials, permission rules) follow point 5: they may merge on the loop and
  wait for Art's or Jonathan's go before they are installed, which loom does not
  enforce here.
- **Loom notices a stalled loop itself** (`stalledLoops`, `continueStalledLoop`,
  `src/core/conversations/review-result.ts`; t-2456). When a build session's last
  attempt ends, loom reads every open pull request the session owns (`ownChange`)
  that has a step. The loop is stalled when no step is pending, no stop card or
  owner denial holds it, and it asks for a review round or a referee (`nextStep`),
  or its CLEAR or SHIP is at an older head than the pull request's: the session
  pushed and asked nothing at the new head, or a verdict came back and the turn it
  woke ended without asking. Nothing is stalled while a job of the session is
  unended or mail waits in its conversation to start the next one; that job drives
  the loop. Nothing is stalled either unless the session's latest job ended `done`,
  as for the merge continuation: a job a person stopped (`stopped`, reason `stop`) is
  never started again on loom's own (`runtime/jobs.ts`), and a failed or lost job is
  the runtime's to retry. A stalled loop is continued once per change and head (`loopStallId`): a
  once-only watch on the build session's own conversation, fired in the write that
  handles the end, whose mail ("Review loop stalled at <head> …: <what is missing>")
  starts the session's next job on its brief's chain by the one rule for wakes
  (`deliverWake`, so the chain and the hourly cap hold). A wake that is held, or a
  head whose continuation was spent and that is still stalled when the next turn
  ends, is a notice to the member instead, once per change and head. A pull request
  that merged or closed is never continued. *Why:* #2402, #2406 and #2408 each
  ended a build session after a push (or a refused ask) with no round at the head,
  and the loop sat with nobody told; a brief telling the session to ask was not
  enough. Verdict mail that cannot be told to the session at all (its member may no
  longer run private work, or the result is past its keep time) is not continued.
- When a build turn ends after receiving a BLOCKING round without asking for its
  successor, and loom did not continue the loop for that change (above), Loom flags
  the member. The notice identifies the change and the missing
  review or referee. Reading a new head withdraws pending merge cards for earlier
  heads in the same write. Reading a close or merge withdraws all pending merge
  cards for that pull. The card and its resolved inbox question say why. If a
  withdrawn card stopped the review loop, the build session can request one ordinary
  review at the replacement head. If that review gives no verdict or finds a blocker,
  Loom asks the owner about the reviewed head. An owner’s denial still stands across heads.
- **Shown on the pull brick.** Every round, the referee's included, is a row of
  "Loom's reviews" with its session chip, the reviewer's family and loom's count;
  a referee's row is titled "Referee" and ends with its ruling (Ship, Fix, or No
  ruling). The asking session's mail starts "Frozen review of …" or "Referee of …",
  then a "Review loop:" line in loom's words saying what comes next. Family is
  available as soon as the job is placed. Concurrent seat completion rechecks the
  loop inside the filing transaction and prepares again if another seat completed
  during encryption; exactly the final seat sends the settled outcome and files
  any migration approval, with idempotent per-conversation delivery.
- **Contracts remain readable.** Each round keeps the contract it was given,
  sealed with the household words key and retention deadline. `changeReviewHistory`
  exposes it only to readers who can already read that round. A referee uses the
  first round's retained contract, never the new request's words; if that contract
  cannot be read, it refuses instead of substituting a narrower contract. The
  unshipped schema step remains 59; installed step 58 is unchanged.
- **Codex as reviewer.** A Codex body takes its answer from the last agent message of
  its one turn, and a run that comes to rest twice (more than one finished turn) is
  refused as no reply (`src/runtime/codex-body.ts`; t-2441): the job fails, and the
  round has no verdict. The loop does not depend on a verdict surviving that: a
  round with no verdict is not counted, and the session asks again, within the
  no-verdict bound. The cost is a wasted round, not a wrong verdict.

What is not enforced from loom is in `docs/accepted-tradeoffs.md`, "A frozen
reviewer keeps its model sign-in and the network". A role handoff with
`role: "review"` (`conversation.handoff`) still runs as before, with no copy and
no pin: use `conversation.review` for code.

Briefs remain encrypted in the existing Inbox words cell with an original
household retention deadline of at most 14 days. Only the bound receiving body or a currently authorized member through the
existing Inbox read may open them; current policy can shorten that deadline, and expiry withdraws
original/cloned HTTP responses and acceptance before confirmation. The normal
conversation lifetime removes ciphertext while preserving item/turn metadata.
Handoff and member-private jobs keep no copied durable brief or stdout/stderr.

For public work with neither a member nor a project, both agents must have a
current explicit owner in common. Project work requires both agents to remain
assigned to the project; private work requires the receiving agent to remain
assigned to that member.

A current private wake, handoff, Discord or Slack body can include an owner
question in `conversation.digest`, addressed only to that conversation's private
member. The question and its answer use retained encrypted words in their existing
Inbox rows; no Comms thread is created. Inbox records the responder and outcome,
and the same conversation's receiving body gets the answer with the original
question while its words remain available. Both word stores obey the original
keep deadline and any shorter current household policy. Rewriting a digest
retires its previous waiting question without removing answered history.
Task and approval answers returning to an agent in a private conversation inherit
that conversation's member and project labels. A different member's private
source cannot be relabelled into it. The strict receiving mail-scope guard remains
in place; ordinary work-source records keep their own scope.

### Wakes and the member's chain

A body in a member's private loom conversation can hand work off and ask for frozen
reviews (above). It does not have to poll for the result. Loom watches what the
conversation started and wakes it when that thing ends. The member starts the work, and
everything after it runs on the member's word. This section gives the rules
(`src/core/conversations/wakes.ts`) and the reason for each.

**A wake is mail.** A wake is an item in the agent's Inbox, in the conversation that
asked, and admission starts the turn as it does for any mail. Loom never drops text into
the chat as if someone had said it. *Why:* there is one path from mail to a job, with one
placement, one session resume and one reply route (the owner's ruling of 2026-11-29). A
wake has no shortcut to reach the body that other mail lacks.

**One rule for sending it** (`deliverWake`, and `loomFiring` for a pull request). Loom
sends a wake's mail only when all three hold: a *standing* watch fires in that write, the
watch carries the member's chain, and the conversation has had fewer than
`WAKES_PER_HOUR` wakes in the last hour. Then the mail carries the chain and the member's
word, loom logs `woke` on the watch, and the marker is drawn on that mail. Otherwise the
wake is *held*: the watch still fires (it is once-only), and the marker is drawn saying
the conversation was not woken and why, but loom sends no mail at all. Nothing then runs
on anybody's word until the member writes. With no standing watch (it was stopped,
already fired, or never set) there is no wake and no mail. *Why:* every path that could
start a turn passes the same three tests, so a wake past the cap, a wake on no chain and a
result with no watch behind it cannot start one.

**What a conversation watches.**

- *An approval it asked the owner to decide.* File the card with
  `approvals.request`. Chat can explain the decision and its consequences.
  For a household change, use its existing proposal operation to file the card.
  The owner answers on the card. For a pending request on a member’s chain,
  loom watches `approval:<id>` once. A review-loop request for that chain
  takes the same path. On an answer, the conversation receives the decision,
  who answered, when, and the exact target. A denial ends the proposed
  action. An allowance can be spent only under the card’s usual checks.
  The wake itself supplies no owner message that could answer another card.
  Reading a newer head or a closed or merged pull request withdraws pending
  cards whose target can no longer be merged.

- *A session it handed off, or a review it asked for.* When `conversation.handoff` with a
  work `role` or `harness: "codex"`, or `conversation.review`, is called from a member's
  private loom conversation, loom records a once-only watch on the child conversation in
  the same write. The watch is a trigger that names the asking conversation, with
  `source_kind = 'job'` and `watches = 'handoff:<child>'`, asked for by the member. Each
  child has one watch. The watch fires where the child's result is delivered to the thread
  (`review-result.ts`), not when tempo hears the job end. *Why:* tempo is told of a job's end
  before the verdict delivery starts, so checking at the job's end would race the verdict.
  Firing in the delivery's write means one wake per session:
  - A frozen review's relayed verdict (or its "no verdict") is the wake. Each seat of a
    high-tier round is its own review, so each seat wakes the conversation once.
  - A handed-off session wakes the conversation once, when its last attempt has ended,
    the same way whatever its exit. Its reply is written to the thread as it is given, so
    the member can read it, but it is not mail: the parent cannot act on an attempt that
    is later retried. The one wake is loom's end mail: the session's label, the job's
    state and exit code, the pull requests the session asked loom to review with their
    state and checks, and then the session's reply. If an earlier attempt gave the reply,
    the mail says so. If there was no reply, the mail says why. The mail names no thread
    message, and loom writes nothing in the thread as if the session had said it; the
    marker is what the member sees.
  - The marker's pull-request chip appears when the session asked loom to review exactly
    one pull request. Asking for that review is the one record that ties a pull request
    to the session. Loom does not see who pushed a branch, and a ticket or an agent is
    shared with other sessions.
  A retried job wakes nobody until its last attempt has ended. Withdrawing a scheduled
  brief with `conversation.handoffCancel` stops its watch. A build can end its
  first turn while its review is running. If the parent already received that
  end, the later build turn that receives the final verdict can wake the parent
  once for the reviewed pull request and head. The original wake confers no
  merge authority for a review completed later. The continuation carries the
  owner's chain and counts toward the same hourly wake limit.
- *A pull request.* A body in a member's private loom conversation can set a trigger with
  `sourceKind: "pull-request"`, `watches: "change-end:<change id>"`, `lifespan: "once"` and
  `conversation` set to its own conversation. The change id may be given as loom records it
  (`github:<owner/repo>#<n>`) or as its other doors take a pull request (`<owner/repo>#<n>`):
  loom stores the recorded form, lower case and without a trailing `.git` (t-2466). Unnormalized, the watch would name no
  record, and the door refuses that just as it refuses a record the caller may not read. The body must be on the member's chain, as
  for a role handoff or a review. What it watches must be a record the conversation's member
  reads themself: the door judges it as theirs, so a watch set on an owner's chain, where the
  body has the agent's reach, watches nothing the member could not. It is judged again after
  every write loom commits: once the member no longer reads the record, the write that took it
  away stops the watch, which wakes nothing, and the member is told it stopped. An end that
  arrives first is dropped with nothing written, and the stop waits for a write of its own, so
  neither the stop, its notice nor the trigger's log (which the member reads with the trigger)
  dates or describes the end. Only someone who can see a trigger may edit it, as for stopping
  it: a trigger they cannot see is refused as a missing one is. A trigger
  that names a member's private loom conversation (this watch, and a handoff's) is read with that
  conversation: by its member, and by the agent where it shows them, never by a household owner or
  the agent's other owners, who do not read the conversation either. So nobody else reads what it
  watches or its log (each end it observed, a pull request leaving its `baseline`). A bridge
  conversation's triggers keep the wider rule, so the agent's owners still run the schedules set in
  its rooms and direct messages (t-2466). That trigger fires once, when the pull request merges or
  closes or its checks finish *after the watch is set*. An end the pull request already has
  when the watch is set (green checks at its head, say) is kept as the watch's `baseline` in
  its log, and the engine treats it as seen. Checks of `none` (no CI has reported yet) are no
  end, and nor is a failing rollup while any check is still running (GitHub reports
  `failing` as soon as one check fails). Once loom sees the pull request with no end
  (checks running again at the same head, say), the baseline is spent (`baseline-spent`),
  so returning to that same end is a new end. A watch on a pull request that has already
  merged or closed is refused. Finished checks are an end, so a watch set while checks run
  is spent on them, and the wake says the checks finished. To wait for the merge, the turn
  that wake starts (on the same chain) sets the next watch.
- *A job.* The same body, on the same chain, can instead set `sourceKind: "job"`,
  `watches: "job:<job id>"`, once. It fires once when that job ends, with loom's words for
  the job's end state and a marker (`event: "ended"`, the state as `outcome`, the job's
  conversation as `session`). Both are read from the firing's own event and held to the job
  record. A job of the same conversation is refused (its end comes back into it already, and
  a watch on it would wake the conversation on its own turn's end), as is a job of no
  conversation, a job that has ended, and a session the conversation handed off, to a work
  role or to a peer agent alike (told by the child's place, which names the sending job):
  it is this conversation's own work, and a role session is watched already (above).
  What the watch names is judged by what the member reads only for the body working in that
  very conversation on the member's chain. Any other caller is judged by its own reach, and
  that body off the chain is refused for the chain before anything it named is read.
  Loom refuses every other trigger that names a loom conversation: a schedule, a watch
  on every change, a standing watch, or one set from anywhere but that conversation's own
  body. A watch into a loom conversation cannot be run now or started again
  (`tempo.runNow`, `tempo.start`): it fires only on the end it waits for. *Why:* a wake
  follows from something the work is waiting on. A trigger that repeats would be a schedule
  without a person behind it, and one fired by hand would be used up with nothing to tell.

- *A Loom install.* A body on a household owner's conversation chain can call
  `conversation.installAfterMerge` through `loom_command`. Supply `number` and the
  full 40-character `head` of the agent's pull request into `sleepunit-agents/loom`
  on `next` in the conversation's project. The receipt gives the once-only watch ID
  and, for an open pull request, a UTC `mergeNotBefore` instant. Wait until that
  instant to merge the authorized head so GitHub can establish the order.
  The reviewing build or the parent turn holding its end wake must have a current
  exact-head loop allowance or an explicit owner's merge Allow for that reviewed
  head. The install service checks again before activation. A request first made
  after merge needs a recorded exact-head merge allowance from before the forge's
  merge time. GitHub reports that time to the second. If the evidence and merge
  fall in the same second and their order cannot be proved, the install stops.
  The install service reports the outcome
  in the conversation where the owner started the chain. See [host install](host-install.md).

**The words come from the durable record.** A wake's words are loom's, read from the
database: the session's label, its job's state and exit code, the pull request's
state, checks and head, or the review's verdict. Loom never takes them from a forge
notification or any other outside payload. `TempoSources.changeEnd` raises the pull-request
event only once the record shows an end. Its event id is built from that end, and after
its hash it carries the end itself (merged, closed or checks; the checks result; the head).
Seeing the same end again is therefore the same event, and the firing's words come from the
end Tempo observed, not from the record as it stands when the firing runs: a newer head may
be running by then. A frozen review with no verdict relays loom's reason only. The
reviewer's answer is not relayed, because loom did not take it.
*Why:* an outside payload is a stranger's words. Built from the record, the wake can be
believed and deduplicated.

**Bounds.**

- *Once-only, deduped by event id.* A watch fires once. Delivering the same end again (after
  a restart, from the sweep, or because the forge reported it twice) finds the watch already
  fired, and loom draws nothing more.
- *A wake waits for a running turn.* Wake mail is on someone's word or from the schedule,
  so it never joins a job that is already running (`waitsForNextJob`). It starts the next
  job once the running one ends. *Why:* a body in the middle of a turn should finish it, not
  have a new event handed to it partway through.
- *At most twelve an hour per conversation.* Twelve is `WAKES_PER_HOUR`, counted as the
  watches whose firing sent mail into the conversation in the last hour (their `woke` rows).
  A held wake is not counted. *Why twelve:* a review round is one or two
  wakes and a session is one. The busiest chain seen so far, the review loop on #2398 with
  four rounds, two seats and a referee beside its build session, made well under one wake
  every ten minutes. Twelve averages one every five minutes for a whole hour. That is room
  for real work, and it stops two bodies that keep waking each other within the hour. A wake
  past the cap is held. Its watch fires and its marker is drawn ("Not woken … past the hourly
  limit of wakes"), but loom sends no mail, so no turn runs on anybody's word. The member gets a
  notice, and the loop ends there until they write again. That stop outlasts the hour: the hold
  is logged (`wake-capped`), and every later wake into the conversation is held with it until a
  message of the member's arrives there, so another watch in the chain cannot restart the loop
  an hour later on their word. A review's verdict mailed to the build session that asked is held
  the same way (`capHolds`): it is filed as a once-only watch on the session, fired and logged
  held, so its stop is kept too. Each held event is its own notice, keyed by its watch and event.
- *Deleting the thread takes its wakes with it.* A session's end and a pull request's wake
  name no thread message, so deleting the thread also erases the words of the conversation's
  thread-less handoff and trigger mail and resolves any of it that is still waiting.
- *Each firing is visible on the trigger brick.* A watch is an ordinary trigger, and its
  log shows `set`, `chain`, `observed`, `fired` and, when mail was sent, `woke`.

**The marker.** Each wake is drawn in the conversation as a marker, not as a message from
anyone: "Woken · #2401 merged · 11:42", with chips to the pull request, the session and the
watch's trigger brick. The marker also says on whose word the woken turn works: "On alice's
word, in the chain they started at 10:58 · link 4". A held wake is drawn as "Not woken", with
why: past the hourly limit of wakes, or its watch was set on no chain. Either way loom sent no
mail, and nothing runs until the member writes. The marker is a `notice` from `loom` in the
thread. It holds no words, only loom's fixed facts (ids and enums), which the page reads as
`wake` on a message. A marker for mail that was sent comes with a `wake` turn; a held one comes
with no turn.

**The member's chain.** This is the owner's ruling of 2026-11-29: *"I should have to initiate
the chain, but after I initiate it, everything beyond that should count as coming from me or
work being done on my behalf. it doesn't need to be from me specifically, just on my orders
if you will."*

- *The member starts the chain* with a message of their own in their private loom
  conversation. A job whose mail includes that message works on the member's word, and the
  chain starts there.
- *Everything the chain causes carries the member's word and the chain.* That covers briefs
  to the sessions it hands off, the sessions' results and ends, the watches it sets and the
  wakes they cause, follow-on handoffs and reviews, and a build session's own review of its
  pull request. Each carries the existing inbox columns `on_word_kind = 'member'`,
  `on_word`, `chain` and `chain_started_at`, and a trigger keeps them in a `chain` row of its
  log. `chain` lists the conversations the mail has come through, starting with the one the
  member started in. `chain_started_at` is when the member's message arrived. *Why:* each
  link records the chain, so the markers show what was done and on whose word.
- *ownerChain* (`handoff.ts`) is the test that `conversation.handoff` with a role or Codex and
  `conversation.review` hold an owner's thread to, the doors that set a watch. It accepts a
  job only when its word is the conversation member's and it is on a chain that member
  started: either their own message, or mail all of which is on their word and on a chain
  whose start loom finds as a message of theirs in their private loom conversation. Being
  the conversation's member is no longer enough. `conversation.handoffOptions` and
  `handoffStatus` only read, and they ask the member's word alone (*ownerThread*). *Why:*
  before this, a job in a member's private conversation took the member's word whatever
  woke it. A schedule firing there was enough for it to hand work off.

**What does not change.**

- *Outside words never gain the member's word.* Loom never reads a chain as the member's
  when any of these holds: it was started by a guest or an outside account, it was started
  in a bridge conversation (even one of the same member's), its start is not a message of
  theirs, or any piece of the job's mail is off the chain and the member did not speak in that batch.
  The member’s own message in their private loom conversation starts a fresh chain even alongside scheduled mail. A schedule nobody in a chain asked
  for that fires into a member's conversation is on no chain, so its job is refused handoff
  and review.
- *The chain can do no more than the member could.* Its word is the member's, so it reaches
  exactly as far as the member does, and every door judges it as if they had just spoken.
- *Owner approvals still stop at the owner.* A migration, a second referee FIX, a denied
  pull request and every other owner-approval card are answered only by an owner on loom's
  page (`approvals.answer` takes a person). A body on a chain answers none, and a standing
  rule does not turn one into a yes for it.

### Job usage

The body sends usage on its own job credential as soon as its harness returns. On success the request runs alongside settlement and the reply proceeds immediately. Before closing its credential, the body gives a locally validated report with measured counters up to one second from submission to reach the receiver. A missing, malformed, or oversized measurement adds no wait. The harness failure keeps its original exit code. A killed, interrupted, or unsuccessful harness may leave no readable usage report. A complete, bounded end report from a failed process still counts. The body ignores any individual end-usage object over 64 KiB. Without a readable report or transcript the attempt ends with source `none` and unknown counters.

Claude Code 2.1.327 prints uncached input, cache reads, and cache writes separately. Loom adds the three for inclusive input tokens. The result supplies aggregate counters. Usage iterations and distinct assistant message IDs supply model-call counts and the largest input sent to one call. Repeated assistant events for a message or tool use count once.

Codex CLI 0.162.1 reports inclusive input, cached input, cache writes, and output on `turn.completed`. Its ephemeral JSON stream identifies completed tool items but does not give per-call context or the number of model calls. A Codex turn can contain several calls. These two values stay unknown. agy 1.5.11 reports input, output, and cache read tokens on its result. Its completed tool steps supply the tool names and counts. Its turn count does not establish a model-call count. A prompt run with an isolated, unsigned-in home returned an authentication error with explicit zero token counts.

For the GraphQL queries, count definitions and observations, see [Reading job usage](job-usage.md).

### House programs

An owner reviews the HTTPS repository, full commit, content-addressed house image, executable path relative to the repository, argument template and credential bindings. Either a kit invocation or a time trigger can request a program. Loom checks the actual house against all three pins before sending program credentials. A schedule keeps its recorded definition when the house branch moves. The next attempt fails on a mismatch and starts no executable. For a kit, approve a replacement definition. For a schedule, stop the old trigger and set a new one with the reviewed pins. The replacement trigger begins with its own state. A rebuild of the same commit can also change the image.

To use one reviewed image on multiple Podman workers, copy the built image under its full Loom house tag, including the commit and core tag. Run Podman as the account that owns each worker's image store. On the source, read the manifest type and image ID with `podman image inspect "$house_tag" --format '{{.ManifestType}} {{.Id}}'`. For a Docker v2 image (`application/vnd.docker.distribution.manifest.v2+json`), save it with `podman save --format docker-archive -o house.tar "$house_tag"`. Converting that image to an OCI archive can change its config digest. Move the archive to the second machine and run `podman load -i house.tar`. Inspect the full house tag there and compare its image ID to the reviewed pin before scheduling work on that machine. The program definition uses the full `sha256:<64 hex digits>` form of that ID.

Both callers start a fresh helper container from the pinned image. It runs as an unprivileged user with a read-only root filesystem, dropped capabilities, resource limits and container logging disabled. It has outbound network access. No body token, account login, host mount or engine socket enters the helper. The worker passes invocation data over attached stdin. The launcher supplies credentials to the executable under reviewed `KIT_` environment aliases and supplies schedule state and payload on the executable's stdin. It constructs each argument separately and executes the program directly. The owner can inspect each credential's name and its binding without seeing its value.

A kit may declare typed slots for values supplied at invocation. A clock has no interactive caller and fixes every argument when the schedule is defined. Kit use requires a live entitlement for the asker. A scheduled credential requires the assigned agent's current startup grant. Loom validates the output before a kit answer reaches the model or a schedule result can change state, queue a post or request a wake.

The house supplies the executable and its application-specific dependencies. A service adapter reads or changes the external system, enforces any resource limits specific to that service, and produces its answer. A scheduled adapter emits the versioned result described in [Tempo](tempo.md#scheduled-house-programs). Loom owns authorization, scheduling, launch, credential delivery, output limits, credential checks, receipts, history, state and bridge delivery. Adapter authors only need separate idempotency for side effects made directly against an external service.

## Reading a machine from a house

A worker opts in by listing fixed diagnostics in its JSON configuration. On an existing hosting worker, add the following fields alongside its normal container settings.

```json
{
  "reads": ["unit-state", "unit-journal", "failed-units", "restarting-units", "disk", "memory", "swap", "load", "uptime", "boots", "worker-log"],
  "journalUnits": [{"scope":"user","unit":"art-chain-check.service"}]
}
```

For a dedicated inspection worker, enroll the machine as report-only and run the worker as an unprivileged Linux user with this configuration, substituting the enrolled machine ID, Loom URL and worker token file.

```json
{
  "url": "https://loom.example",
  "box": "ENROLLED_MACHINE_ID",
  "tokenFile": "/run/credentials/loom-worker/worker-token",
  "reportOnly": true,
  "reads": ["disk", "memory", "swap", "load", "uptime", "boots", "failed-units", "restarting-units", "unit-state", "proxmox-vms", "proxmox-containers", "zpool", "zfs"]
}
```

The report-only program reports zero job slots with its health and polls for diagnostics. It never constructs a job executor. Both modes poll every three seconds when reads are configured. The server considers an offer stale after 15 seconds. Only installed, executable utilities are advertised. Filesystem and service permissions can still refuse an invocation. A Proxmox installation that restricts pct or qm to root cannot supply those reads through this worker. There is no privileged helper. Running with a root UID or effective, permitted or ambient Linux capabilities disables reads. Each command runs under setpriv with no-new-privileges and empty inheritable and ambient capability sets.

A current job calls the named tool `machine_read` with the enrolled machine ID, a read name and its arguments. The underlying operation is `machine.read`. A machine that hosts the agent is eligible. Its owner can also grant inspection on the machine page. Loom checks the job's word, credential and current machine grant before dispatch and delivery. One request per machine can wait at a time, for up to ten seconds, inside the body’s 15-second HTTP deadline. The executable has four seconds and at most 16,384 output bytes. A refused result contains a reason. A successful result identifies the machine and read and wraps output in an array of untrusted lines.

Read names, arguments and disclosure limits are in [Machine reads](machine-reads.md).

### Keeping server files out of houses

At startup the container worker checks every fixed mount, account sign-in and
body program directory against host-private paths. The check covers the path
itself, its parents and its descendants, including the resolved location of
a protected path reached through a symlink. Custom database paths also cover their SQLite sidecars. Read-only mounts use the same check.

Under the worker user's home, the defaults protect the loom and loom-new
configuration homes, loom-secrets, loom-new-credentials, and the loom-worker and loom-new-worker
configuration directories. Both `~/.local/share/loom/home-backups` and
`~/.local/share/loom-new/home-backups` are protected. LOOM_HOME and LOOM_SECRETS_DIR extend those
locations. The worker also protects its configuration file, token and state.

For a server with a custom home, a separately located database or credentials,
set `container.protectedPaths` in the worker's local configuration to an array
of absolute paths covering those locations. Include private directories used
by other worker installations on the same machine. Restart the worker when changing server locations.
