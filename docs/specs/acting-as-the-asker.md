# Acting as the asker

*Proposed 2026-12-01 (t-2520). Built so far: the records (schema 66) and the reach rule of rules 1 and 7
(`src/shared-service-reach.ts`); no broker, no card and no body tool yet. Folds in t-2516 (kits orphaned by house rebuilds) and t-2517 (pond
account reads for Slack askers). Builds on [kits](../runtime/kits.md), whose ideas about who may ask stay as they are.*

## Why

When someone asks an agent to do something, the agent is that person's fingers on the keyboard. Jonathan, 2026-12-01:
"when I'm asking you to go out and do crazy shit, I'm asking you to do it *as me* … it feels like that is the
proper answer for this kind of stuff in general, and makes auditing easy to understand. why did you do X? loren asked
me to and as far as I could tell, she should be able to do it."

Two things go wrong today:

1. **Authority is the agent's, not the asker's.** A job's tools are fixed by who the agent is and which kits are
   granted. Whose word started the job decides little else. So a colleague the owner trusts with pond gets
   "can't see it" for a question they could answer themselves in pond's own app, while an owner's body holds
   credentials far broader than any one request needs.
2. **Kits are not reusable.** A kit tool pins a repository, a commit and a house image id. The weekly house rebuild
   makes a new image id, and so do two machines building the same commit. Every kit stops working until an owner
   re-pins it. That happened to every pond kit from about 2026-11-28 to 2026-12-01. Adding a service means writing a
   helper program, building a house and approving a pin, and a credential works only for the one tool that names it.

## What this changes

- **Every action has an asker.** Loom already records the asker of a job from its admitted mail. From now on,
  each action an agent takes on an outside service is checked against what *that person* may do. Every audit
  row names that person.
- **A service connection replaces the image-pinned kit tool.** It holds one credential and lists the verbs that may
  be done with it. It belongs to loom, not to a house image, so a rebuild cannot orphan it, and one connection serves
  every verb and every agent it is granted to.
- **Where a service knows people, the asker's own account is used.** Where the service can act as an individual
  (GitHub, Azure, Slack and anything with delegated sign-in), a person links their own account once. The agent
  acts with that person's token, so the service itself enforces their permissions. A shared credential is the
  fallback. With a shared credential, loom enforces the asker's scope.

## Words

- **Asker**: the person whose word started the work. A household member, or an outside account an owner has
  placed (a Slack colleague). A scheduled run's asker is the owner who made the schedule. Review and other loom-made
  jobs have loom as the asker, with only the authority loom's own rules give them.
- **Service connection**: one outside service, one credential and its verbs, approved by an owner. Record
  `service_connections`.
- **Verb**: one thing a connection can do, with fixed parts and typed inputs. For HTTP services a verb is a method,
  a path template and an allowed shape of query and body. For a program it is a program named by content (below).
- **Linked account**: a person's own credential for a service, given by that person through the service's sign-in
  and kept by loom's secret holder under that person. Record `service_links`.
- **Reach**: what an asker may do through a connection. For a member, reach comes from their household role and the
  connection's grants. For an outside account, it comes from the project grants that kits already use.

## Rules

1. **The asker's reach bounds every call.** A call is allowed only if all three hold:
   - The agent's grants include the connection and the verb.
   - The asker's reach includes them.
   - For a linked account, the service itself allows it.

   The agent gains nothing from the asker beyond the asker's reach. The asker gains nothing from the agent beyond
   what the agent already holds. An asker with no reach hears what they asked for and why it is refused, not "can't".
2. **One connection, many verbs.** A connection holds one credential set: one or more secrets, each under the alias
   the service or program expects. A verb names the connection it uses. It never names a raw secret. Adding a verb
   to a connection is an owner card that shows the verb's exact shape. So is any change to an existing verb: its
   method, path template, base URL, program entry point, argument template, fixed parts or allowed inputs. Until
   that card is allowed, the verb's old shape is the only one callable under its grants. Changing a secret's value
   is a secret rotation and needs no card. The approval covers each alias's mapping to its key in loom's secret
   holder: adding or removing an alias, or pointing an alias at a different key, is a card. Rotating the value
   stored at the approved key is not.
3. **No pin to the weekly house image.** An HTTP verb runs inside loom's broker, which is part of loom and upgraded
   with it, so it has no image at all. Most services need only HTTP verbs. A program verb runs in a **kept image**:
   loom builds it once from the approved repository and commit, records its digest, and keeps it. The owner approves
   that digest, which covers the whole image: interpreter, dependencies and program, as kit pins do today
   (accepted-tradeoffs, "A kit trusts the approved house image"). Loom copies the kept image to each worker that may
   run the verb by digest (save and load, never a rebuild), so the machine it was built on does not matter and the
   weekly house rebuild never touches it (t-2516). A worker that cannot load an image with exactly that digest does
   not run the verb. A new interpreter or dependency means a new kept image and a new card.
4. **The credential never reaches the model or the job.** The broker adds the credential to the outgoing request,
   just as a kit helper receives it over stdin today. Results cross back through the same secret-byte check. A
   linked account's token is used only for its own owner's requests. It is never used for another asker, even one
   in the same conversation.
5. **Asking for more is a card, not a dead end.** A call outside the asker's reach can become a card to the owner:
   "Loren asked Art to read her pond QC permissions; she is not on pond's roster. Allow once / add her / no." A
   member's own request that only needs their own linked account becomes a prompt to link it.
6. **Audit says who, what and why.** Every call records every asker bound to it (rule 7), the agent, job,
   conversation, connection, verb, time, outcome, and a link to each bound asker's request in the conversation
   (not a copy, so conversation retention still holds). An asker bound without a request of their own is recorded
   with what bound them: a guest bound by joining the room links their joining; a scheduled run links its schedule. "Why did you do X?" is answered by "Loren asked, here; her reach included
   it."
7. **Owners' sessions are not a loophole.** The asker of a call is not read from whoever started the job. It is
   bound by loom:
   - A job started by an admitted message is bound to that message. Its asker is the message's author.
   - A job of any kind, including one an owner starts or holds, that answers into a conversation or room where an
     outside account takes part is bound to those outside accounts.
   - Loom works out the binding **at every call**, not once when the job starts. It counts every outside account
     whose message the job has been given, and every outside account taking part in the conversation at the time
     of the call. A guest who joins mid-job binds the job's next call. The model cannot set or clear a binding.
   - With more than one outside asker, the call's reach is the **intersection** of their grants, down to the
     resource: the same connection, the same verb and the same fixed parts (a deployment, a tenant). Two guests
     granted the same pond verb for different deployments share no reach, and the call is refused.
   - A linked account is used only when the call has exactly one asker and the account is theirs. With two or more
     askers, only shared connections serve, within the intersection.
   - A message from a second household member, delivered to a running job, binds that member too: the job's
     calls from then on are bound to both, as for outside accounts. A linked account is used only when the call
     has exactly one bound asker, so neither member's token serves the other's request.
   - Every call must fall within the reach of **every** asker bound to it: the author of the message that started
     the job, and each outside account bound as above. Nobody's grant authorizes anyone else's request, so joining
     a room never confers access in either direction.
   - Only a job in a conversation of household members alone acts with a member's reach.
   - When anyone else (an outside account or a second member) is first bound to a running job whose body started
     with one member's credentials, loom stops that body before it receives the new asker's message. The work continues in a fresh body started under rule 8, so nothing an
     owner-only shell already read is available to guest work.
8. **No other way around.** A job bound to an outside asker gets no credential path except the broker. Its body
   starts without the owner's terminal credentials, harness logins, cloud sign-ins or a wrapper that picks an org
   token. The existing rule that a body on another person's word starts without a stored harness session extends
   to every credential the body could reach. Owner-only jobs keep their terminal. A service that moves to a
   connection has its terminal credential retired, or kept for owner-only jobs only.

   The existing kit rule ("a kit must never elevate a held job to an owners' session") becomes this general one.

## Records

- `service_connections`: id, agent-independent name (`pond-read`, `github-onterris`), service kind (`http`,
  `program`), base URL or program pin, the secret it uses, whether people may link their own accounts, state, and
  who approved it when.
- `service_verbs`: connection, name, description, shape (HTTP: method, path template, allowed query and body
  fields with types; program: argument template and typed parameters), and whether it writes.
- `service_grants`: connection and verb (or every verb) to an agent, and from there to a project, a member or an
  outside account, as kit grants are today. A grant holds its own fixed resource values (a deployment, a tenant),
  which are part of what the owner approved: changing them is a card, as for a verb's shape.
- `service_links`: member or outside account, connection, and the secret holder key of their token, with the
  scopes the service reported and when it expires.
- `service_uses`: the audit rows of rule 6.

Kits keep working unchanged until each is converted, except for who may call them: from the start of the migration,
rule 7's binding and per-call intersection also decide every call to an unconverted kit tool. An owner-started job
answering a guest cannot reach a kit on the owner's grant either. For each kit tool, loom proposes a connection, holding the
same secrets under the same aliases, and a program verb whose kept image is the tool's approved image if a worker
still has it (else a fresh build from the pinned commit, shown as new). Each kit is its own card, and an owner's
Allow converts that kit's convertible tools, copies the kit's grants to them, and retires only those tools' old
definitions. A tool that cannot be converted stays in the kit, with the kit's grants unchanged, and the card names it
and says why. A No, or no answer, leaves the kit exactly as it is. No old definition or grant is retired without its
own Allow. After a conversion, exactly the same people may call exactly the same tools as before, each through
either the kit or the connection, never both and never neither.

## The first users

1. **Pond (t-2517).** `pond-read` is a shared, read-only pond credential with HTTP verbs `status`, `alerts`,
   `station` and `my-account`.
   - `status`, `alerts` and `station` read one deployment. The deployment is a fixed part of the **grant**, never
     an input: the grant of these verbs to the et-livonia project names et-livonia's deployment, and a project
     entitled to two deployments has two grants. A roster member asking about another deployment's station is
     refused by loom before any call.
   - `my-account` requires exactly one asker and is refused otherwise. It returns the asker's own role, data-manager flag, recent QC refusals and last MotherBase sync
     change. The asker's identity (their email from their Slack link) is a fixed part of the call, added by loom,
     and pond's own endpoint returns only that account.

   Reach: the pond project roster. An et-livonia user asking "why can't I QC" gets an answer with no human in the
   loop.
2. **GitHub.** Today the terminal uses one token per org and a wrapper picks it. Under this spec, a member links
   their GitHub account, and the agent acts as them on that member's requests. Outside accounts get a shared token
   connection. The terminal wrapper stays for owner-only jobs and is never available to a job bound to an outside
   asker (rule 8). The `onterris` rule ("Jonathan in the loop") stays an owner rule about which verbs need a card.
3. **Azure (pond infrastructure).** A shared connection holding a service principal with Reader on pond's dev
   resource group only, with read verbs for metrics and log queries. Reach: pond's operators. They can then answer
   "is the database overloaded" without a terminal. PIM activation changes privileges, so it is a write and not in
   this connection. It stays an owner's own request through the owner's own linked account.

## Not in this spec

- Writing on a guest's word. Every first-user verb above reads, except GitHub on a member's own request. Writes for
  outside accounts need their own owner decision per verb.
- How a person links an account. That is the boards page's job: a `connections` brick with "link my account"
  through the service's own sign-in. It comes after the records.
- Replacing loom's secret holder or the house program executor. Both are reused.

## Owner decisions needed

1. Does a scheduled run act as the owner who made it, or as loom with no asker? Proposed: as its maker, so its
   audit reads like a request.
2. When an asker's reach and a linked account disagree (the service would allow it but loom's grant would not),
   loom's grant wins. Proposed: yes, always.
3. Should a member's *own* request use their linked account even when a shared connection would also work?
   Proposed: yes. The service's own audit then names them too.
4. Program verbs run in a kept image, built once and copied by digest (rule 3), rather than a pin that accepts any
   rebuild of the same program. Proposed: yes. It keeps what an owner approved exactly, and stops the rebuilds
   that broke kits.

## Checks

- A kit whose conversion card was allowed still runs after the weekly house rebuild, on both machines, with no
  re-pin.
- A kit whose card is pending or refused keeps its original pin and grants, unchanged.
- An outside asker on pond's roster gets `my-account` for themselves only. Asking for someone else's account is
  refused, and so is the same request from an account off the roster.
- An owner's body answering a held guest request cannot call a verb outside the guest's reach.
- An owner starts a job in a conversation with a guest, and only the owner has the grant and a linked token. The
  job's call is refused, and the owner's token is not used.
- Each authorization condition fails alone and refuses the call: no agent grant; no asker reach; the service
  refusing the asker's linked token, even where a broader shared connection holds the verb.
- A grant revoked after a body was told its verbs refuses the next call.
- A pond roster member asking about a station in a deployment their project is not granted is refused.
- A worker whose kept image does not have the approved digest does not run the verb. A rebuild with a changed
  interpreter produces a new digest, which needs its own card.
- A kit with two secrets converts to a connection with both aliases. A kit whose card is refused keeps working.
- A two-tool kit where one tool converts: after the Allow, who may call each tool is the same as before.
- A guest joins an owner-only conversation while a job runs. The job's next call is bound to the guest, and the
  owner's token is never chosen.
- Two guests with grants for different deployments and their own linked tokens: a call for either deployment is
  refused, and neither token is used.
- A job bound to a guest cannot reach GitHub or Azure through the terminal, a wrapper or a harness login.
- A guest joins while an owner-only body runs: that body is stopped before the guest's message reaches it, and the
  fresh body has no credential the old shell read.
- A member without a grant asks in a room with a guest who holds it: the call is refused.
- Pointing an approved alias at a different secret-holder key is not used until its card is allowed. Rotating the
  value at the approved key takes effect with no card.
- Two pond roster members with the same deployment grant in one conversation: `my-account` is refused.
- A second member's message reaches a running job in a members-only conversation: the job's next call is bound to
  both, neither member's linked token is used, and the first member's terminal credentials are gone with the old
  body.
- A guest who has joined but not spoken: the next call is bound to them, and its audit row links their joining.
- Changing one grant's deployment is not used until its card is allowed, while another grant of the same verb keeps
  working.
- An owner-started job answering a guest calls an unconverted kit tool, with the kit's conversion card pending or
  refused: the call is refused unless the guest's reach includes it.
- A call bound to two askers writes one `service_uses` row naming both and linking both requests.
- An edit to an existing verb's fixed deployment, under an existing grant, is not callable until its card is
  allowed. Until then the old shape is used.
- A linked token is never used for a request from anyone but its owner, including in a shared room.
- Every call writes one `service_uses` row naming the asker and linking the request, with no arguments or output
  stored.
- A credential value never appears in a job's environment, transcript or result.
