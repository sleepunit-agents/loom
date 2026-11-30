import {mkdtempSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {expect,it} from 'vitest';
import {installCommand} from './install-command.mjs';

it('kills a timed-out process group including a grandchild that ignores TERM',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'loom-command-')),late=join(dir,'late');
  try{
    const grandchild=`process.on('SIGTERM',()=>{});setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'late'),1200)`;
    const parent=`require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'ignore'});setInterval(()=>{},1000)`;
    await expect(installCommand(process.execPath,['-e',parent,grandchild,late],{timeoutMs:500})).rejects.toMatchObject({code:'INSTALL_UNCERTAIN'});
    await delay(1300);expect(existsSync(late)).toBe(false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
it('preserves explicit uncertain transport status without logging process output',async()=>{
  await expect(installCommand(process.execPath,['-e',"console.error('hidden');process.exit(75)"])).rejects.toMatchObject({code:'INSTALL_UNCERTAIN'});
  await expect(installCommand(process.execPath,['-e',"console.log(' verified ')"])).resolves.toBe('verified');
});
