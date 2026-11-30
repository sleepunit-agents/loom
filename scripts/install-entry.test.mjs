import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {expect,it} from 'vitest';
import {mergeActivityBase,requireSquashCommit} from './install-merged-build.mjs';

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
  await expect(requireSquashCommit(async()=>[target,parent].join(' '),target,async()=>parent)).resolves.toBeUndefined();
  // Rebase-and-merge of two commits: GitHub's original next points to parent,
  // but the reported final commit points to the other rebased commit.
  await expect(requireSquashCommit(async()=>[target,other].join(' '),target,async()=>parent)).rejects.toThrow('squash commit');
  for(const graph of [[target,parent,other],[other,parent],[target]])await expect(requireSquashCommit(async()=>graph.join(' '),target,async()=>parent)).rejects.toThrow('squash commit');
});

it('uses the matching GitHub PR ref update on next across paginated activity',async()=>{
  const target='a'.repeat(40),before='b'.repeat(40),calls=[];
  const gh=async(_file,args)=>{
    calls.push(args.at(-1));
    if(calls.length===1)return 'HTTP/2 200 OK\r\nLink: <https://api.github.com/repositories/1/activity?after=cursor>; rel="next"\r\n\r\n[]';
    return 'HTTP/2 200 OK\n\n'+JSON.stringify([{before,after:target,ref:'refs/heads/next',activity_type:'pr_merge'}]);
  };
  expect(await mergeActivityBase(target,gh)).toBe(before);
  expect(calls[1]).toContain('&after=cursor');
});
