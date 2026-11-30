import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {deferPreparation,observeInstallHosts,processInstall} from './install-watch.mjs';

it('retains the household release when one cannot be reached after failed rollback',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'install-observe-'));
  try{
    const adapter=join(dir,'adapter'), selected='a'.repeat(40);
    writeFileSync(adapter,`#!/bin/sh
[ "$1" = inspect ] && [ "$2" = household ] || exit 1
echo '{"build":"${selected}","servicesActive":false}'
`,{mode:0o700});
    expect(await observeInstallHosts(adapter)).toEqual({household:selected+' selected (running build unverified)',one:'unverified'});
  }finally{rmSync(dir,{recursive:true,force:true});}
});

it('retries a bounded number of preparation failures and never retries uncertain activation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'install-retry-'));
  try{
    expect(await deferPreparation(dir)).toBe(true);
    expect(await deferPreparation(dir)).toBe(true);
    expect(await deferPreparation(dir)).toBe(true);
    expect(await deferPreparation(dir)).toBe(true);
    expect(await deferPreparation(dir)).toBe(false);
    rmSync(join(dir,'retry.json'));
    writeFileSync(join(dir,'install-started'),'activation began');
    expect(await deferPreparation(dir)).toBe(false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

it.each(['GitHub unavailable','merge SHA missing'])('bounds pull lookup retries and records both host observations when %s',async fault=>{
  const dir=mkdtempSync(join(tmpdir(),'install-lookup-'));
  try{
    const adapter=join(dir,'adapter'),home='a'.repeat(40),worker='b'.repeat(40);
    writeFileSync(adapter,`#!/bin/sh
case "$2" in household) build=${home};; one) build=${worker};; *) exit 2;; esac
echo "{\\"build\\":\\"$build\\",\\"servicesActive\\":true}"
`,{mode:0o700});
    const r={id:'install-42',number:42,head:'c'.repeat(40)}, messages=[];
    let attempts=0;
    const pull=async()=>{
      attempts++;
      if(fault==='GitHub unavailable')throw Error(fault);
      return {headRefOid:r.head,baseRefName:'next',state:'MERGED',mergedAt:new Date().toISOString(),mergeCommit:{}};
    };
    const watch={installOwnerPresent:()=>true,reportInstall:(_db,_request,status,words)=>messages.push({status,words})};
    const run=()=>processInstall({},r,{state:dir,adapter},pull,()=>{throw Error('unexpected activation');},watch);
    const retry=join(dir,r.id,'retry-forge.json');
    for(let i=1;i<5;i++){
      await run();await run();
      expect(attempts).toBe(i);expect(messages).toEqual([]);
      const backoff=JSON.parse(readFileSync(retry,'utf8'));
      expect(backoff.attempts).toBe(i);
      writeFileSync(retry,JSON.stringify({...backoff,notBefore:0}));
    }
    await run();
    expect(attempts).toBe(5);
    expect(messages).toHaveLength(1);
    expect(messages[0].status).toBe('failed');
    expect(messages[0].words).toContain('No activation attempted.');
    expect(messages[0].words).toContain('Before: household '+home+', one '+worker+'. After: household '+home+', one '+worker+'.');
    expect(JSON.parse(readFileSync(join(dir,r.id,'result.json'),'utf8'))).toMatchObject({status:'failed',after:{household:home,one:worker}});
  }finally{rmSync(dir,{recursive:true,force:true});}
});

it.each(['lost result','partial rollback'])('reports recovery in the owner wake after %s',async mode=>{
  const dir=mkdtempSync(join(tmpdir(),'install-reserved-'));
  try{
    const r={id:'request',number:3,head:'a'.repeat(40)}, target='b'.repeat(40), outcome=[];
    const watch={installOwnerPresent:()=>true,installReviewPresent:()=>true,
      reportInstall:(_db,_r,status,words)=>outcome.push({status,words})};
    const install=async({evidenceDirectory})=>{
      writeFileSync(join(evidenceDirectory,'install-started'),target+'\n');
      if(mode==='lost result')throw Error('Lost recovery response');
      return {status:'owner-required',before:{household:r.head,one:r.head},after:{household:r.head,one:target},
        recovery:{household:'rollback completed',one:'activation uncertain'}};
    };
    const pull=async()=>({state:'MERGED',baseRefName:'next',headRefOid:r.head,mergedAt:new Date().toISOString(),mergeCommit:{oid:target}});
    await processInstall({},r,{state:dir},pull,install,watch);
    expect(outcome[0].status).toBe('owner-required');
    if(mode==='lost result')expect(outcome[0].words).toContain('Review the host journal and admission state');
    else expect(outcome[0].words).toContain('Recovery: household rollback completed, one activation uncertain.');
    await processInstall({},r,{state:dir},()=>{throw Error('Unexpected lookup');},()=>{throw Error('Unexpected retry');},watch);
    expect(outcome[1]).toEqual(outcome[0]);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
