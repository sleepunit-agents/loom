import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {it,expect} from 'vitest';
import {FakeClock} from './core/clock.js';
import {initializeSharedHome} from './shared-initialize.js';
import {validateSharedHome} from './shared-startup.js';

it('preflights the existing home without starting services or changing live data',async()=>{
  const home=mkdtempSync(join(tmpdir(),'loom-install-preflight-'));
  try{
    await initializeSharedHome(home,new FakeClock());
    const config=join(home,'program.json');
    const initial=JSON.parse(readFileSync(config,'utf8'));
    const bytes=readFileSync(initial.database);
    expect((await validateSharedHome({home})).program.database).toBe(initial.database);
    await expect(validateSharedHome({home,webRoot:home})).rejects.toThrow('overlap');
    const misplaced={agent:'fern',directory:join(home,'elsewhere'),memories:join(home,'elsewhere/memories.db')};
    const moved=structuredClone(initial);moved.memory.sources.agents=[misplaced];
    writeFileSync(config,JSON.stringify(moved));
    await expect(validateSharedHome({home})).rejects.toThrow('Memory outside');
    writeFileSync(config,JSON.stringify(initial));
    writeFileSync(initial.commsKey,'AGE-SECRET-KEY-invalid');
    await expect(validateSharedHome({home})).rejects.toThrow('valid X25519');
    rmSync(initial.commsKey);
    await expect(validateSharedHome({home})).rejects.toMatchObject({code:'ENOENT'});
    expect(readFileSync(initial.database).equals(bytes)).toBe(true);
  }finally{rmSync(home,{recursive:true,force:true});}
});
