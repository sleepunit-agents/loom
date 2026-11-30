import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {observeInstallHosts} from './install-watch.mjs';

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
