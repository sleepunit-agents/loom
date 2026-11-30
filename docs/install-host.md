# Install host adapter

The detached install service runs `scripts/install-host.mjs` under the deployment account. It uses the local user service manager and the existing noninteractive SSH alias `one-wsl`. Both hosts need Bash, GNU coreutils, tar, a compatible Node runtime and the deployment account's user service manager. The household also needs curl. The two machines must support the native dependencies in the prepared release. Each machine uses its running service’s Node executable to load the delivered SQLite, vector, tokenizer and ONNX modules. Staging checks the current and candidate program or worker configuration parsers against the files used by the active processes. All checks finish before activation.

Configure these two values in the detached service environment after checking the worker host:

- `LOOM_INSTALL_ONE_ROOT` is the worker release root containing `current` and `builds`. An absolute path or a path relative to the remote deployment account's home is accepted.
- `LOOM_INSTALL_ONE_UNIT` is the active worker's systemd user service name, including `.service`.

The household defaults to `~/.local/share/loom-new`, the user units `loom-new.service loom-new-worker.service`, and the page at `http://127.0.0.1:8790/`. The deployment service can override them with `LOOM_INSTALL_HOUSEHOLD_ROOT`, `LOOM_INSTALL_HOUSEHOLD_UNITS` and `LOOM_INSTALL_PAGE_URL`.

Both hosts must already use the release layout `builds/<first eight SHA characters>/deploy-commit` with the full commit recorded in that file and `current` pointing at the selected release. The adapter packages the exact prepared checkout and sends the worker's release over SSH. It validates the full identity before replacing the current symlink, restarts the configured units and waits for readiness. Code rollback selects the recorded previous release and restarts the same units. Service verification reads systemd’s MainPID and checks its executable entry against the selected release using Linux procfs. An entry reached through a mutable symlink also needs a matching physical working directory or native module mapping. Wrapper services whose MainPID does not run the Loom Node entry must supply an adapter that can identify the actual process. The household retries page readiness after restarts. Database recovery is an owner decision.
