import { randomUUID } from 'node:crypto';
import { lstat, realpath, symlink, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

/** Hold admission through the host restart and verification. Only the invocation
 * that created the marker releases it. A killed installer leaves admission closed. */
export async function withInstallDrain(databasePath, { timeoutMs }, install) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86_400_000)
    throw new Error('Install drain timeout must be between 1 ms and one day');
  const file = await realpath(databasePath);
  const marker = file + '.install-drain';
  const token = randomUUID(), acknowledgement = marker + '.' + token;
  const deadline = performance.now() + timeoutMs;
  await symlink(token, marker);
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const active = db.prepare("SELECT count(*) AS count FROM jobs WHERE state IN ('starting','running') AND started_by_kind <> 'terminal'");
      while (true) {
        if (performance.now() >= deadline) throw new Error('Timed out waiting for worker admission to close and active jobs to finish');
        const acknowledged = await lstat(acknowledgement).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (acknowledged && active.get().count === 0) break;
        await delay(Math.min(250, Math.max(1, deadline - performance.now())));
      }
    } finally { db.close(); }
    return await install();
  } finally {
    await unlink(marker);
    await unlink(acknowledgement).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}
