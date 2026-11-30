import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { installDraining } from '../src/runtime/install-drain.js';
import { withInstallDrain } from './install-drain.mjs';

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-install-'));
  const file = join(await realpath(dir), 'loom.db'), db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE jobs(state TEXT NOT NULL, started_by_kind TEXT NOT NULL)');
    await run({ file, db, poll: () => installDraining({ $client: { name: file } }) });
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
}

it('fences a late poll and waits for both starting and running workers, holding through restart', () => fixture(async ({file, db, poll}) => {
  db.exec("INSERT INTO jobs VALUES ('starting','member'),('running','agent'),('running','terminal')");
  let restarted = false;
  const work = withInstallDrain(file, { timeoutMs: 5000 }, async () => {
    expect(poll()).toBe(true);
    restarted = true;
    throw new Error('Restart failed');
  });
  const checked = expect(work).rejects.toThrow('Restart failed');
  await expect.poll(poll).toBe(true);
  await expect(withInstallDrain(file, { timeoutMs: 500 }, () => {})).rejects.toMatchObject({code:'EEXIST'});
  db.exec("INSERT INTO jobs VALUES ('queued','member'); UPDATE jobs SET state='done' WHERE state='running' AND started_by_kind='agent'");
  await delay(300);
  expect(restarted).toBe(false);
  db.exec("UPDATE jobs SET state='running' WHERE state='starting'");
  await delay(300);
  expect(restarted).toBe(false);
  db.exec("UPDATE jobs SET state='done' WHERE started_by_kind='member' AND state='running'");
  await checked;
  expect(restarted).toBe(true);
  expect(poll()).toBe(false);
}));

it('times out on an older dispatcher even when idle', () => fixture(async ({file, poll}) => {
  await expect(withInstallDrain(file, { timeoutMs: 50 }, () => { throw Error('unexpected restart'); })).rejects.toThrow('Timed out');
  expect(poll()).toBe(false);
}));

it('leaves an active worker alone on timeout', () => fixture(async ({file, db, poll}) => {
  db.exec("INSERT INTO jobs VALUES ('running','member')");
  const work = withInstallDrain(file, { timeoutMs: 500 }, () => { throw Error('unexpected restart'); });
  const checked = expect(work).rejects.toThrow('Timed out');
  await expect.poll(poll).toBe(true);
  await checked;
  expect(db.prepare('SELECT state FROM jobs').get().state).toBe('running');
  expect(poll()).toBe(false);
}));

it('retains the gate on uncertain activation until an operator verifies recovery',()=>fixture(async({file,poll})=>{
  const work=withInstallDrain(file,{timeoutMs:3000},async lease=>{
    lease.beginMutation();
    throw Error('Could not verify both services');
  });
  const failed=expect(work).rejects.toThrow('Could not verify both services');
  await expect.poll(poll).toBe(true);await failed;
  expect(poll()).toBe(true);
  await expect(withInstallDrain(file,{timeoutMs:20},()=>{})).rejects.toMatchObject({code:'EEXIST'});
}));

it('refuses to start a mutation after a lengthy final preflight exceeds the drain deadline',()=>fixture(async({file,poll})=>{
  let activated=false;
  const work=withInstallDrain(file,{timeoutMs:700},async lease=>{
    await delay(750);
    lease.beginMutation();
    activated=true;
  });
  const failed=expect(work).rejects.toThrow('Timed out before install activation');
  await expect.poll(poll).toBe(true);await failed;
  expect(activated).toBe(false);expect(poll()).toBe(false);
}));

it.each([false,true])('reclaims only an abandoned pre-reservation drain after process death (reserved=%s)',reserved=>fixture(async({file,poll})=>{
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {recoverAbandonedDrain}=await import('./install-drain.mjs');
  const script=`import {withInstallDrain} from ${JSON.stringify(new URL('./install-drain.mjs',import.meta.url).href)};
    await withInstallDrain(process.argv[1],{timeoutMs:10000},async lease=>{
      if(process.argv[2]==='true')lease.beginMutation();
      process.send('ready');
      await new Promise(()=>setInterval(()=>{},1000));
    });`;
  const child=spawn(process.execPath,['--input-type=module','-e',script,file,String(reserved)],{stdio:['ignore','ignore','inherit','ipc']});
  const closed=once(child,'exit'), ready=once(child,'message');
  try{
    await expect.poll(poll).toBe(true);
    await ready;
    await recoverAbandonedDrain(file);
    expect(poll()).toBe(true);
    child.kill('SIGKILL');
    await closed;
    await recoverAbandonedDrain(file);
    expect(poll()).toBe(reserved);
  }finally{if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');await closed;}
}));
