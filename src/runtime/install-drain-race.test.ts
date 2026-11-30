import {mkdtempSync,rmSync,unlinkSync,writeFileSync,symlinkSync,readlinkSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {installDraining} from './install-drain.js';
import type {DataDatabase} from '../core/data/database.js';

vi.mock('node:fs',async original=>{
  const fs=await original<typeof import('node:fs')>();
  return {...fs,writeFileSync:vi.fn(fs.writeFileSync)};
});
it.each([false,true])('cleans up an acknowledgement written after its drain retired (replacement=%s)',replaced=>{
  const dir=mkdtempSync(join(tmpdir(),'drain-race-')),file=join(dir,'db'),marker=file+'.install-drain';
  const previous=randomUUID(),next=randomUUID();
  try{
    writeFileSync(file,'');symlinkSync(previous,marker);
    const original=vi.mocked(writeFileSync).getMockImplementation()!;
    vi.mocked(writeFileSync).mockImplementationOnce((path,data,options)=>{
      unlinkSync(marker);
      if(replaced){symlinkSync(next,marker);original(marker+'.'+next,'');}
      original(path,data,options);
    });
    expect(installDraining({$client:{name:file}} as DataDatabase)).toBe(true);
    expect(existsSync(marker+'.'+previous)).toBe(false);
    if(replaced){expect(readlinkSync(marker)).toBe(next);expect(existsSync(marker+'.'+next)).toBe(true);}
  }finally{rmSync(dir,{recursive:true,force:true});}
});
