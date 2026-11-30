import {mkdtemp, mkdir, rm, symlink, writeFile, readFile, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it, expect} from 'vitest';
import {installHost} from './install-host.mjs';

it('stages the prepared release, restarts, inspects and switches code back on both hosts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-adapter-'));
  try {
    const bin = join(dir,'bin'), checkout = join(dir,'checkout');
    const old = 'a'.repeat(40), target = 'b'.repeat(40);
    const local = join(dir,'local'), remote = join(dir,"one's releases");
    const env = {...process.env, PATH:bin+':'+process.env.PATH,
      LOOM_INSTALL_HOUSEHOLD_ROOT:local, LOOM_INSTALL_ONE_ROOT:remote,
      LOOM_INSTALL_ONE_UNIT:'test-worker.service', LOG:join(dir,'calls')};
    await mkdir(bin);
    const fake = async (name, body) => writeFile(join(bin,name),'#!/bin/bash\n'+body+'\n',{mode:0o700});
    await fake('git','echo '+target);
    await fake('systemctl','echo "$*" >> "$LOG"');
    await fake('curl','exit 0');
    await fake('node','exit 0');
    await fake('ssh','[[ "$1 $2 $3" == "-o BatchMode=yes one-wsl" ]] || exit 2; exec bash -c "$4"');
    for (const path of ['dist','assets','house/core','scripts','src/core/data/shipped-shapes','node_modules']) await mkdir(join(checkout,path),{recursive:true});
    for (const path of ['package.json','package-lock.json','scripts/install-host.mjs']) await writeFile(join(checkout,path),'fixture');
    for (const [host,root] of [['household',local],['one',remote]]) {
      const previous = join(root,'builds',old.slice(0,8));
      await mkdir(previous,{recursive:true});
      await writeFile(join(previous,'deploy-commit'),old);
      await symlink(previous,join(root,'current'));
      await installHost(['install',host,target,checkout],env);
      expect(JSON.parse(await installHost(['inspect',host],env))).toEqual({build:target,servicesActive:true,pageAnswers:host==='household'});
      expect(await readFile(join(root,'current/scripts/install-host.mjs'),'utf8')).toBe('fixture');
      await installHost(['switch-code',host,old],env);
      expect(await realpath(join(root,'current'))).toBe(previous);
      await expect(installHost(['switch-code',host,old.slice(0,8)+'c'.repeat(32)],env)).rejects.toThrow();
    }
    const calls = await readFile(env.LOG,'utf8');
    expect(calls).toContain('restart loom-new.service loom-new-worker.service');
    expect(calls).toContain('restart test-worker.service');
  } finally { await rm(dir,{recursive:true,force:true}); }
});
