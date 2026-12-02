import { randomUUID } from 'node:crypto';
import { lstat, open, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import {closeSync,fsyncSync,openSync,readFileSync,readlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

function missing(operation){
  try{return operation();}catch(error){if(error.code!=='ENOENT')throw error;}
}
function syncDirectory(path){
  const fd=openSync(dirname(path),'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function acquireOwner(marker){
  // A separate SQLite file holds only a kernel-backed write lock. Never unlink
  // it: a later process must lock the same inode. Death releases the lock.
  const path=marker+'.owner';
  closeSync(openSync(path,'a',0o600));
  const lock=new DatabaseSync(path);
  try{lock.exec('BEGIN IMMEDIATE');return lock;}
  catch(error){lock.close();if(error.errcode===5)return null;throw error;}
}
function reclaimPreparing(marker){
  const token=missing(()=>readlinkSync(marker));
  if(!token || !/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(token))return;
  const preparing=marker+'.preparing';
  if(missing(()=>readFileSync(preparing,'utf8'))!==token)return;
  // Only the lock holder can acquire or retire a drain. This proof is removed
  // durably before any approval is spent or mutation begins.
  unlinkSync(marker);
  missing(()=>unlinkSync(marker+'.'+token));
  unlinkSync(preparing);
  syncDirectory(marker);
}
export async function recoverAbandonedDrain(databasePath){
  const marker=await realpath(databasePath)+'.install-drain';
  const owner=acquireOwner(marker);
  if(!owner)return;
  try{reclaimPreparing(marker);}finally{owner.close();}
}

/** Hold admission through the host restart and verification. Only the invocation
 * holding the owner lock may retire it. Uncertain activation keeps admission closed. */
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
  const owner=acquireOwner(marker);
  if(!owner)throw Object.assign(Error('Another installer owns the drain'),{code:'EEXIST'});
  let acquired=false;
  const preparing=marker+'.preparing';
  try {
    reclaimPreparing(marker);
    if(missing(()=>readlinkSync(marker))!==undefined)throw Object.assign(Error('Drain requires recovery'),{code:'EEXIST'});
    writeFileSync(preparing,token,{mode:0o600,flush:true});
    syncDirectory(marker);
    await symlink(token, marker);
    acquired=true;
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
        beginMutation(){
          checkDeadline();
          unlinkSync(preparing);syncDirectory(marker);
          clearTimeout(timer);retain=true;
        },
        verified(){retain=false;},
      })]);
    }finally{clearTimeout(timer);}
  } finally {
    try{
      if(acquired && !retain){
        const current=await readlink(marker).catch(error=>{if(error.code!=='ENOENT')throw error;});
        if(current===token)await unlink(marker);
        await unlink(acknowledgement).catch(error => { if (error.code !== 'ENOENT') throw error; });
        missing(()=>unlinkSync(preparing));
        syncDirectory(marker);
      }
    }finally{owner.close();}
  }
}
