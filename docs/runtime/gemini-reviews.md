# Gemini Neon frozen reviews

The core house installs Google's Linux x86-64 agy 1.5.20 release. Its Housefile pins the archive URL and the SHA-512 from the [Linux AMD64 manifest](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json). Only the sign-in file points into the mounted account directory. Conversations, settings and logs stay in each body's home.

## Household setup

Update the server before the worker so it accepts agy in a sign-in report. Use the existing Google subscription's actual account ID in place of ACCOUNT. Provision two new directories owned by the worker, mode 0700, one for the sign-in helper's HOME and one for the household login mount. For example, with HOME at /home/art/.local/share/loom/agy-home and source at /home/art/.local/share/loom/logins/agy, create .gemini/antigravity-cli inside that dedicated HOME. Inside that subdirectory link antigravity-oauth-token to /home/art/.local/share/loom/logins/agy/antigravity-oauth-token. Leave the target absent until the owner signs in. The helper and the houses then use the same isolated credential. Keep the machine user's own home out of both settings.

Configure the sign-in helper first, and leave `accountLogins` alone for now. An `accountLogins` entry whose token is still absent is reported `signed-out`, and that holds every existing agy model on the account and machine. The sign-in doesn't need the entry: it writes through the link above into the source directory. Add this program to the worker configuration, preserving its other providers. The command path assumes the household's existing ~/Art/bin/loom-signin helper and agy in /home/art/.local/bin.

```json
{
  "accountSignIn": {
    "programs": [{
      "provider": "google", "account": "ACCOUNT",
      "command": {
        "command": "/home/art/Art/bin/loom-signin", "args": ["agy"],
        "cwd": "/home/art/.local/share/loom/agy-home",
        "env": {
          "HOME": "/home/art/.local/share/loom/agy-home",
          "PATH": "/home/art/.local/bin:/usr/local/bin:/usr/bin:/bin",
          "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "true",
          "AGY_CLI_DISABLE_AUTO_UPDATE": "true"
        }
      }
    }]
  }
}
```

In **Subscriptions**, open **Gemini subscription**, select the configured machine, press **Sign in on this machine**, then follow the Google link and code instructions in Loom's Inbox. When it finishes, check that /home/art/.local/share/loom/logins/agy/antigravity-oauth-token now exists as a regular file and that the helper HOME's antigravity-oauth-token is still a link to it. If the link was replaced by a file, the sign-in never reached the mount: stop and fix that before going on.

Only then register the login mount, merging this into the existing `accountLogins` for the account:

```json
{
  "accountLogins": {
    "ACCOUNT": {"agy": {"source": "/home/art/.local/share/loom/logins/agy"}}
  }
}
```

Keep the current quota reader active through all of this. Once the token is in place, probe loom-agy-usage separately with the dedicated HOME, file-storage setting and the usage group covering Neon. Switch the configured reader only after the probe returns a current weekly window and a valid reset time. A failed usage reading can hold placement. Configure each additional Google subscription with its own account-specific program and isolated directories, in the same order; Google requests always require an exact account match. A provider-wide Google program cannot handle them.

Append these rows beside the existing Gemini entries in the household model catalogue (adapters.mjs for the existing installation, or modelCatalogue in program.json). Review ranks are positive and unique across the catalogue. Reserve these two positions, or use the next two free positions if already assigned.

```json
[
  {"model":"gemini-4-neon-xhigh","provider":"google","harness":"agy","series":"gemini-4-neon","ranks":{"review":101}},
  {"model":"gemini-4-neon-high","provider":"google","harness":"agy","series":"gemini-4-neon","ranks":{"review":102}}
]
```

Keep these models outside the agent's permissions and review role during setup. After the login mount is registered, wait for a current signed-in report for agy on that machine at place containers and a successful quota reading. Then append both model IDs to Art's allowed models and the review role's models. Leave build permissions as configured.

Run a frozen review against a pinned PR head. Check the placed harness and actual Neon model in the job. On a referee round following a Claude/Codex split, verify the history records the Gemini family and its SHIP or FIX ruling. A passing selector test alone cannot establish that either live job ran.
