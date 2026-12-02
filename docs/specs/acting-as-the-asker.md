# Acting as the asker

*Proposed 2026-12-01 (t-2520). Not built. Folds in t-2516 (kits orphaned by house rebuilds) and t-2517 (pond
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
2. **One credential, many verbs.** A verb names the connection it uses. It never names a raw secret. Adding a verb
   to a connection is an owner card that shows the verb's exact shape. Changing the credential's value is a secret
   rotation and needs no card.
3. **No pin to a house image.** An HTTP verb runs inside loom's broker, which is part of loom and upgraded with it.
   A program verb names its program by repository, commit and the hash of the program file (with its lockfile, if it
   has one), plus a base image *family*. Any house image built from that commit with that family satisfies the pin,
   on any machine. The pin still guarantees that the owner approved exactly this program. It no longer depends on
   build reproducibility (t-2516).
4. **The credential never reaches the model or the job.** The broker adds the credential to the outgoing request,
   just as a kit helper receives it over stdin today. Results cross back through the same secret-byte check. A
   linked account's token is used only for its own owner's requests. It is never used for another asker, even one
   in the same conversation.
5. **Asking for more is a card, not a dead end.** A call outside the asker's reach can become a card to the owner:
   "Loren asked Art to read her pond QC permissions; she is not on pond's roster. Allow once / add her / no." A
   member's own request that only needs their own linked account becomes a prompt to link it.
6. **Audit says who, what and why.** Every call records the asker, agent, job, conversation, connection, verb, time,
   outcome, and the words of the request that led to it, as a link to the conversation message (not a copy, so
   conversation retention still holds). "Why did you do X?" is answered by "Loren asked, here; her reach included
   it."
7. **Owners' sessions are not a loophole.** An owner's body working on a guest's request still acts with the
   guest's reach. That covers a job held for the owner or a reply drafted in an owners' session. The existing kit
   rule ("a kit must never elevate a held job to an owners' session") becomes this general one.

## Records

- `service_connections`: id, agent-independent name (`pond-read`, `github-onterris`), service kind (`http`,
  `program`), base URL or program pin, the secret it uses, whether people may link their own accounts, state, and
  who approved it when.
- `service_verbs`: connection, name, description, shape (HTTP: method, path template, allowed query and body
  fields with types; program: argument template and typed parameters), and whether it writes.
- `service_grants`: connection and verb (or every verb) to an agent, and from there to a project, a member or an
  outside account, as kit grants are today.
- `service_links`: member or outside account, connection, and the secret holder key of their token, with the
  scopes the service reported and when it expires.
- `service_uses`: the audit rows of rule 6.

Kits stay readable as they are. A migration turns each kit tool into a program-verb connection with its pin
converted to the content form of rule 3. Owners see one card listing the converted kits, and the old records stay
until the card is answered.

## The first users

1. **Pond (t-2517).** `pond-read` is a shared, read-only pond credential with verbs `status`, `alerts`, `station` and
   `my-account`. `my-account` returns the asker's own role, data-manager flag, recent QC refusals and last
   MotherBase sync change. It is scoped server-side to the asker's email from their Slack link. Reach: the pond
   project roster. An et-livonia user asking "why can't I QC" gets an answer with no human in the loop.
2. **GitHub.** Today the terminal uses one token per org and a wrapper picks it. Under this spec, a member links
   their GitHub account, and the agent acts as them on that member's requests. Outside accounts get a shared token
   connection. The `onterris` rule ("Jonathan in the loop") stays an owner rule about which verbs need a card.
3. **Azure (pond infrastructure).** An owner's linked Azure account, with PIM activation as a verb that needs the
   owner's own card each time. Pond's operators can then answer "is the database overloaded" without a terminal.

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
4. Is the content-form pin of rule 3 enough for program verbs, or should program verbs move to their own image
   built once and kept? Proposed: content form. Rebuilding is what broke kits.

## Checks

- A kit approved before the migration still runs after the weekly house rebuild, on both machines, with no re-pin.
- An outside asker on pond's roster gets `my-account` for themselves only. Asking for someone else's account is
  refused, and so is the same request from an account off the roster.
- An owner's body answering a held guest request cannot call a verb outside the guest's reach.
- A linked token is never used for a request from anyone but its owner, including in a shared room.
- Every call writes one `service_uses` row naming the asker and linking the request, with no arguments or output
  stored.
- A credential value never appears in a job's environment, transcript or result.
