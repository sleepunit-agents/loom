# Install a merged build

The host runs the install process outside the household and worker services it restarts. Its configuration selects the source repository, household home and host adapter. Each request has its own private evidence directory. Only the full merge commit comes from the install request.

The installer reads the household's private, validated `program.json`, checks the current builds and services, and runs the backup service synchronously. It clones the configured checkout's origin into a temporary directory. Both installed commits must be ancestors of the target, and the target must be on `origin/next`. The installer builds the detached target with its locked dependencies and compares the build's schema number with the live database's migration number.

A schema increase requires a successful rehearsal and owner card. A pending card leaves admission open. Reprocessing that request uses its saved evidence. The candidate build validates the private program file during preparation and again under the admission drain. The installer checks both builds, spends the matching Allow, and confirms the owner's active conversation and standing install watch immediately before activation. The household database is authoritative for the exact rehearsal's decision, including after an installer crash or denial. Both releases are staged before draining. The gate stays closed while the installer activates the household and then the worker on one. Afterward it reads the full build IDs, checks service and page health, compares the schema number, and runs SQLite integrity and foreign-key checks.

If code-only activation or verification fails, the installer switches each attempted host back to its own previous commit and verifies both. A migration failure opens a recovery card and keeps admission closed. If both releases and the schema are still at the previous version, the installer restarts the previous household services. Admission also stays closed when the installer cannot verify a code rollback. If a mutating command times out or loses its SSH response, admission stays closed and no competing switch or rollback starts. Commands run under process-group deadlines. The owner Allow is consumed only after the installer reserves the drain and durably records its intent. The installer never restores the live database. The private request's `install-started` file records that activation began. If the installer process dies in that interval, the operator inspects the two releases, drain marker, database and request outcome before authorizing any recovery. Replaying the same request cannot start another activation.

The host adapter takes argument vectors:

| Operation | Arguments after the executable | Contract |
| --- | --- | --- |
| Inspect | `inspect household` or `inspect one` | Return JSON with the full `build` SHA and boolean `servicesActive`. The household also returns boolean `pageAnswers`. Read the installed release and actual running services. |
| Stage | `stage HOST SHA CHECKOUT` | Prepare and check the exact built release without switching the running service. |
| Activate | `activate HOST SHA` | Switch to that staged release and wait for the service restart. |
| Switch code | `switch-code HOST SHA` | Switch to that previously installed code release and restart only the affected services. Preserve every database. |

The adapter's absolute path is selected by the host service. The shipped default is `scripts/install-host.mjs`. An adapter must honor the selected commit and report any failure with a nonzero exit status. Host tools that restore a database or drop tables cannot implement `switch-code`.

## Connecting the household

The user timer and oneshot service in `house/install/` run independently of the household and worker. One service activation processes pending requests serially. A subsequent timer tick rechecks GitHub and any pending migration card. The state directory comes from systemd and is private to the service account. A watch retains the PR number and head. The host reads the squash commit from GitHub, checks the base is still `next`, and refuses a changed head. Completion fires the watch back into the original owner conversation.

Provision the user units and `~/.config/loom-install/environment` during the first host rollout. Set `LOOM_INSTALL_HOME` to the absolute household configuration directory and `LOOM_INSTALL_REPOSITORY` to a checkout whose origin is the household's Loom repository. The service account needs read access to that repository through Git and GitHub CLI. The timer launches the watcher from the configured household release root. Its default is `~/.local/share/loom-new`. Set `LOOM_INSTALL_HOUSEHOLD_ROOT` to an absolute path to override it for both the service and adapter. The default adapter ships in the release. Configure the remote worker's existing release root and user unit as described in [Host configuration](../install-host.md). The timer's first activation requires a running household that acknowledges the admission drain. A pre-drain dispatcher times out before activation.

The implementation uses the existing backup unit and release layout. The build house had no copy of the deployed `install-build`, `install-on-one`, or migration-specific rollback scripts. The shipped adapter stages a release, activates it and checks it directly. Migration rehearsal tests a snapshot restore against a disposable database. Live database restoration requires a separate owner decision.

The timer retries a preparation failure up to four more times, with delays of one, two, four and eight minutes. Once live activation has begun, it preserves the recorded outcome for inspection. If verification fails, each host is probed independently for the result wake. A selected release whose process identity cannot be verified is labeled accordingly.
