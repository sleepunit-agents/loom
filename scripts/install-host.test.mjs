import {mkdtemp, mkdir, rm, symlink, writeFile, readFile, realpath, cp, readdir} from 'node:fs/promises';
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
      LOOM_INSTALL_ONE_UNIT:'test-worker.service', LOG:join(dir,'calls'), PIDS:dir, TEST_NODE:process.execPath};
    await mkdir(bin);
    const fake = async (name, body) => writeFile(join(bin,name),'#!/bin/bash\n'+body+'\n',{mode:0o700});
    await fake('git','echo '+target);
    await fake('systemctl',`
echo "$*" >> "$LOG"
shift
cmd=$1; shift
case "$cmd" in
  show) cat "$PIDS/$1.pid";;
  restart)
    for unit in "$@"; do
      file="$PIDS/$unit.pid"
      [[ -f "$file" ]] && kill "$(cat "$file")" 2>/dev/null
      root="$LOOM_INSTALL_HOUSEHOLD_ROOT"
      [[ "$unit" == test-worker.service ]] && root="$LOOM_INSTALL_ONE_ROOT"
      if [[ "$unit" == loom-new.service ]]; then
        (cd "$root/current" && exec "$TEST_NODE" dist/index.js serve --home "$PIDS") </dev/null >/dev/null 2>&1 &
      else
        (cd "$root/current" && exec "$TEST_NODE" dist/worker.js "$PIDS/worker.json") </dev/null >/dev/null 2>&1 &
      fi
      echo $! > "$file"
    done;;
esac
`);
    await fake('curl','if [[ -f "$PIDS/page-warming" ]]; then rm "$PIDS/page-warming"; echo page-warming >> "$LOG"; exit 7; fi');

    await fake('ssh','[[ "$1 $2 $3" == "-o BatchMode=yes one-wsl" ]] || exit 2; exec bash -c "$4"');
    for (const path of ['dist/runtime','dist/web','assets/data','house/core','scripts','src/core/data/shipped-shapes','node_modules']) await mkdir(join(checkout,path),{recursive:true});
    for (const path of ['package.json','package-lock.json','scripts/install-host.mjs','scripts/install-service-probe.mjs']) await writeFile(join(checkout,path),'fixture');
    for (const path of ['dist/index.js','dist/worker.js']) await writeFile(join(checkout,path),'setInterval(()=>{},60000)');
    await writeFile(join(checkout,'dist/web/next.html'),'fixture');
    await writeFile(join(checkout,'assets/data/schema.sql'),'fixture');
    await writeFile(join(checkout,'package.json'),'{"type":"module"}');
    await writeFile(join(checkout,'dist/runtime/worker-program.js'),'export const workerConfigSchema={parse(v){if(!v.ok) throw Error()}}');
    await writeFile(join(checkout,'dist/shared-startup.js'),'export function readSharedProgram(){}');
    await writeFile(join(dir,'worker.json'),'{"ok":true}');
    for (const [name,code] of [['better-sqlite3','module.exports=class {close(){}}'],['sqlite-vec','exports.load=()=>{}'],['onnxruntime-node',''],['@anush008/tokenizers','']]) {
      const pkg=join(checkout,'node_modules',name); await mkdir(pkg,{recursive:true}); await writeFile(join(pkg,'index.js'),code);
    }
    const {execFileSync}=await import('node:child_process');
    for (const [host,root] of [['household',local],['one',remote]]) {
      const previous = join(root,'builds',old.slice(0,8));
      await mkdir(previous,{recursive:true});
      await cp(checkout,previous,{recursive:true});
      await writeFile(join(previous,'deploy-commit'),old);
      await symlink(previous,join(root,'current'));
      const units=host==='one'?['test-worker.service']:['loom-new.service','loom-new-worker.service'];
      execFileSync(join(bin,'systemctl'),['--user','restart',...units],{env});
      await writeFile(join(dir,'worker.json'),'{"ok":false}');
      await expect(installHost(['stage',host,target,checkout],env)).rejects.toThrow();
      expect(await realpath(join(root,'current'))).toBe(previous);
      await writeFile(join(dir,'worker.json'),'{"ok":true}');
      await installHost(['stage',host,target,checkout],env);
      expect(await realpath(join(root,'current'))).toBe(previous);
      if (host==='household') await writeFile(join(dir,'page-warming'),'1');
      await installHost(['activate',host,target],env);
      expect(JSON.parse(await installHost(['inspect',host],env))).toEqual({build:target,servicesActive:true,pageAnswers:host==='household'});
      expect(await readFile(join(root,'current/scripts/install-host.mjs'),'utf8')).toBe('fixture');
      await rm(join(root,'current')); await symlink(previous,join(root,'current'));
      expect(JSON.parse(await installHost(['inspect',host],env)).servicesActive).toBe(false);
      await installHost(['switch-code',host,old],env);
      expect(await realpath(join(root,'current'))).toBe(previous);
      await expect(installHost(['switch-code',host,old.slice(0,8)+'c'.repeat(32)],env)).rejects.toThrow();
    }
    const calls = await readFile(env.LOG,'utf8');
    expect(calls).toContain('restart loom-new.service loom-new-worker.service');
    expect(calls).toContain('restart test-worker.service');
    expect(calls).toContain('page-warming');
  } finally { for (const pid of (await readdir(dir)).filter(p=>p.endsWith('.pid'))) { try { process.kill(Number(await readFile(join(dir,pid),'utf8'))); } catch {} } await rm(dir,{recursive:true,force:true}); }
});
