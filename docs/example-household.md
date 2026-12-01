# Example household and rebuild measurement

Build with `npm run build`, then create an exclusively new home:

```sh
node scripts/example-home.mjs /tmp/loom-example-new
node dist/index.js serve --next --home /tmp/loom-example-new --port 8789
```

Startup prints no sign-in link. Ask for one from the same machine, as the OS
user who owns the home, while the program runs:

```sh
node dist/index.js signin --home /tmp/loom-example-new
```

It prints a link that is good once, for five minutes; `--member <id>` asks for
another current household owner than the configured one. Alex and Robin, Fern and Moss,
and the garden pump story are entirely fictitious. No GitHub, provider, worker,
or bridge is contacted by the example command. No body is launched.

The command uses the program's trusted application services, including its
normal encrypted Comms writer. For outside-only model-account creation it calls
the real HTTP API with a temporary Alex token, limited to one minute and revoked
in finally. The token never enters the manifest or program inventory. It never
writes rows itself. It refuses any
existing destination. `program.json` is the private normal-startup inventory;
`example.json` lists created records and any example-data gaps. Preserve the
whole directory while using it; the key is needed to read its conversation.

Current missing operations are deliberately visible: shared project setup and
machine enrollment cannot yet be populated through current application services.
The manifest reports these instead of inserting tables or invoking the retired
foundation. The model account is fictitious metadata with no provider login or
capacity. A sample PR is a local copy with no GitHub request.

After building, run the browser measurement with:

```sh
npx playwright-core install chromium
node scripts/rebuild-walkthrough.mjs /tmp/loom-walkthrough-report
```

`LOOM_TEST_CHROME` selects an existing Chromium binary. The walkthrough starts
`startSharedHome`, the same built entry used by `serve --next`, opens the normal
sign-in page, follows startup's one-time link, and discovers every launcher app. (It walks the desktop, which was
removed 2026-11-28, t-2428: it no longer finds its apps, and is to be rewritten for the boards page before the
browser suites are turned on again.)
It records each tile's actual text, screenshot, console/page/network errors and
GraphQL connection activity during that visit. Connection activity may also
include the shell and other open tiles; it is not proof of a specific app's query.
There are no injected sessions, mocked HTTP routes or sample UI components.
CI does not run this walkthrough any more: since t-2499 the built program walkthrough job (Rebuild
walkthrough) runs the boards page's browser suites (the vitest `browser` project) instead, so screenshots
and `walkthrough.json` come only from running the command above by hand.
App failures are measurements in that report; fatal startup/sign-in failures fail
the command. A run that completes means evidence was collected, not that all
product promises are fulfilled.

The walkthrough also regenerates `report.md` and `report.json` from the 18 page
checklists plus the front page in `docs/rebuild-checklists/`. Each promise is
**met**, **not met**, or **not checkable yet**, with the evidence or the precise
limit. Untested behavior is never silently treated as working. Page hashes make
a report flag changed approved pages instead of measuring stale checklists.
