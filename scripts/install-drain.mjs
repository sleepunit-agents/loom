import { randomUUID } from 'node:crypto';
import { lstat, open, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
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
  let retain=false;
  function checkDeadline(){
    if(performance.now()>=deadline)throw Error('Timed out before install activation');
  }
  await symlink(token, marker);
  try {
    // The marker must survive a machine crash once code or data starts changing.
    const parent=await open(dirname(file),'r');
    try{await parent.sync();}finally{await parent.close();}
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
    let timer;
    const expired=new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Timed out before install activation')),Math.max(0,Math.ceil(deadline-performance.now())));
    });
    try{
      return await Promise.race([expired,install({
        checkDeadline,
        beginMutation(){checkDeadline();clearTimeout(timer);retain=true;},
        verified(){retain=false;},
      })]);
    }finally{clearTimeout(timer);}
  } finally {
    if(!retain){
      const current=await readlink(marker).catch(error=>{if(error.code!=='ENOENT')throw error;});
      if(current===token)await unlink(marker);
      await unlink(acknowledgement).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}
