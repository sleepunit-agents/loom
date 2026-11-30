import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {expect,it} from 'vitest';
import {requireSquashCommit} from './install-merged-build.mjs';

it('executes the watcher and adapter when current is a release symlink',()=>{
  const dir=mkdtempSync(join(tmpdir(),'install-entry-'));
  try{
    symlinkSync(resolve('.'),join(dir,'current'));
    for(const [script,message] of [['install-watch','install service needs absolute'],['install-host','Host install action failed']]){
      const result=spawnSync(process.execPath,[join(dir,'current/scripts/'+script+'.mjs')],{env:{},encoding:'utf8'});
      expect(result.status).toBe(1);expect(result.stderr).toContain(message);
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});
it('requires the exact non-root, single-parent merge result',async()=>{
  const target='a'.repeat(40),parent='b'.repeat(40),other='c'.repeat(40);
  await expect(requireSquashCommit(async()=>[target,parent].join(' '),target)).resolves.toBeUndefined();
  for(const graph of [[target,parent,other],[other,parent],[target]])await expect(requireSquashCommit(async()=>graph.join(' '),target)).rejects.toThrow('squash commit');
});
