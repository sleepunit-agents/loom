# Install a merged build

The host runs the install process outside the household and worker services it restarts. Its configuration selects the source repository, household home and host adapter. Each request has its own private evidence directory. Only the full merge commit comes from the install request.

The installer reads the household's private, validated `program.json`, checks the current builds and services, and runs the backup service synchronously. It clones the configured checkout's origin into a temporary directory. Both installed commits must be ancestors of the target, and the target must be on `origin/next`. The installer builds the detached target with its locked dependencies and compares the build's schema number with the live database's migration number.

A schema increase requires a successful rehearsal and owner card. A pending card leaves admission open. Reprocessing that request uses its saved evidence. The candidate build validates the private program file during preparation and again under the admission drain. The installer checks both builds, spends the matching Allow, and confirms the owner's active conversation and standing install watch immediately before activation. The household database is authoritative for the exact rehearsal's decision, including after an installer crash or denial. Both releases are staged before draining. The gate stays closed while the installer activates the household and then the worker on one. Afterward it reads the full build IDs, checks service and page health, compares the schema number, and runs SQLite integrity and foreign-key checks.

If code-only activation or verification fails, the installer switches each attempted host back to its own previous commit and verifies both. A migration failure opens a recovery card. The installer never restores the live database. The private request's `install-started` file records that activation began. If the installer process dies in that interval, the operator inspects the two releases, drain marker, database and request outcome before authorizing any recovery. Replaying the same request cannot start another activation.

The host adapter takes argument vectors:

| Operation | Arguments after the executable | Contract |
| --- | --- | --- |
| Inspect | `inspect household` or `inspect one` | Return JSON with the full `build` SHA and boolean `servicesActive`. The household also returns boolean `pageAnswers`. Read the installed release and actual running services. |
| Stage | `stage HOST SHA CHECKOUT` | Prepare and check the exact built release without switching the running service. |
| Activate | `activate HOST SHA` | Switch to that staged release and wait for the service restart. |
| Switch code | `switch-code HOST SHA` | Switch to that previously installed code release and restart only the affected services. Preserve every database. |

The adapter's absolute path is selected by the host service. The shipped default is `scripts/install-host.mjs`. An adapter must honor the selected commit and report any failure with a nonzero exit status. Host tools that restore a database or drop tables cannot implement `switch-code`.
