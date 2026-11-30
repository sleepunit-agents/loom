import {mkdtemp, mkdir, rm, symlink, writeFile, readFile, realpath, cp, readdir, stat} from 'node:fs/promises';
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
      LOOM_INSTALL_ONE_UNIT:'test-worker.service', LOOM_INSTALL_ONE_SSH:'fixture-one', LOG:join(dir,'calls'), PIDS:dir, TEST_NODE:process.execPath};
    await mkdir(bin);
    const fake = async (name, body) => writeFile(join(bin,name),'#!/bin/bash\n'+body+'\n',{mode:0o700});
    await fake('git','echo '+target);
    await fake('systemctl',`
echo "$*" >> "$LOG"
shift
cmd=$1; shift
case "$cmd" in
  show)
    if [[ "$2" == --property=ActiveState && ! -f "$PIDS/$1.pid" ]]; then echo inactive;
    elif [[ -f "$PIDS/$1.pid" ]]; then cat "$PIDS/$1.pid"; else echo 0; fi;;
  stop)
    for unit in "$@"; do kill "$(cat "$PIDS/$unit.pid")"; rm "$PIDS/$unit.pid"; done;;
  restart)
    for unit in "$@"; do
      file="$PIDS/$unit.pid"
      [[ -f "$file" ]] && kill "$(cat "$file")" 2>/dev/null
      root="$LOOM_INSTALL_HOUSEHOLD_ROOT"
      [[ "$unit" == test-worker.service ]] && root="$LOOM_INSTALL_ONE_ROOT"
      if [[ "$unit" == loom-new.service ]]; then
        (cd "$root/current" && exec "$TEST_NODE" dist/index.js serve --home "$PIDS" --program "$PIDS/custom-program.json") </dev/null >/dev/null 2>&1 &
      else
        (cd "$root/current" && exec "$TEST_NODE" dist/worker.js "$PIDS/worker.json") </dev/null >/dev/null 2>&1 &
      fi
      echo $! > "$file"
    done;;
esac
`);
    await fake('curl','if [[ -f "$PIDS/page-warming" ]]; then rm "$PIDS/page-warming"; echo page-warming >> "$LOG"; exit 7; fi');

    await fake('ssh','while [[ "$1" == -o ]]; do shift 2; done; [[ "$1" == fixture-one ]] || exit 2; exec bash -c "$2"');
    for (const path of ['dist/runtime','dist/web','assets/data','house/core','scripts','src/core/data/shipped-shapes','node_modules']) await mkdir(join(checkout,path),{recursive:true});
    for (const path of ['package.json','package-lock.json','scripts/install-host.mjs','scripts/install-service-probe.mjs']) await writeFile(join(checkout,path),'fixture');
    for (const path of ['dist/index.js','dist/worker.js']) await writeFile(join(checkout,path),'setInterval(()=>{},60000)');
    const dbFile=join(dir,'data.db'), config=join(dir,'program.json');
    await writeFile(dbFile,'fixture');
    await symlink(dbFile,join(dir,'db-alias'));
    await writeFile(config,JSON.stringify({database:join(dir,'db-alias')}));
    await symlink(config,join(dir,'custom-program.json'));
    for (const [key,path] of [['DATABASE',dbFile],['HOME',dir],['PROGRAM',config]]) {
      const {dev,ino}=await stat(path,{bigint:true}); env['LOOM_INSTALL_'+key+'_ID']=dev+':'+ino;
    }
    await writeFile(join(checkout,'dist/index.js'),"import fs from 'node:fs';fs.openSync(JSON.parse(fs.readFileSync(process.argv.at(-1),'utf8')).database,'r');setInterval(()=>{},60000)");
    await writeFile(join(checkout,'dist/web/next.html'),'fixture');
    await writeFile(join(checkout,'assets/data/schema.sql'),'fixture');
    await writeFile(join(checkout,'package.json'),'{"type":"module"}');
    for (const name of ['worker-program','worker-http','worker-container','worker-left']) {
      const source=new URL('../dist/runtime/'+name+'.js',import.meta.url);
      await writeFile(join(checkout,'dist/runtime/'+name+'.js'),'export * from '+JSON.stringify(source.href));
    }
    await writeFile(join(checkout,'dist/shared-startup.js'),"import {readFileSync} from 'node:fs'; export function readSharedProgram(p){return JSON.parse(readFileSync(p,'utf8'))}");
    const workerConfig={reportOnly:true,url:'http://127.0.0.1:8790',box:'fixture',tokenFile:'../../../worker.token'};
    await writeFile(join(dir,'worker.json'),JSON.stringify(workerConfig));
    await writeFile(join(dir,'worker.token'),'fixture-token');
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
      // These both pass the JSON schema. The real worker refuses them before
      // its first control call, under both the old and candidate release.
      for (const invalid of [{...workerConfig,tokenFile:'missing-token-file'},{...workerConfig,reportOnly:undefined}]) {
        await writeFile(join(dir,'worker.json'),JSON.stringify(invalid));
        await expect(installHost(['stage',host,target,checkout],env)).rejects.toThrow();
        expect(await realpath(join(root,'current'))).toBe(previous);
      }
      // The old worker can still read this relative token; the selected
      // candidate would boot in a different release directory without it.
      await writeFile(join(previous,'only-in-previous.token'),'fixture-token');
      await writeFile(join(dir,'worker.json'),JSON.stringify({...workerConfig,tokenFile:'only-in-previous.token'}));
      await expect(installHost(['stage',host,target,checkout],env)).rejects.toThrow();
      expect(await realpath(join(root,'current'))).toBe(previous);
      await writeFile(join(dir,'worker.json'),JSON.stringify(workerConfig));
      await installHost(['stage',host,target,checkout],env);
      expect(await realpath(join(root,'current'))).toBe(previous);
      const selectedFile=join(root,'builds',target.slice(0,8),'dist/web/next.html');
      await rm(selectedFile);
      await expect(installHost(['stage',host,target,checkout],env)).rejects.toThrow();
      await expect(installHost(['activate',host,target],env)).rejects.toThrow();
      expect(await realpath(join(root,'current'))).toBe(previous);
      await writeFile(selectedFile,'fixture');
      if (host==='household') await writeFile(join(dir,'page-warming'),'1');
      await installHost(['activate',host,target],env);
      expect(JSON.parse(await installHost(['inspect',host],env))).toEqual({build:target,servicesActive:true,pageAnswers:host==='household'});
      expect(await readFile(join(root,'current/scripts/install-host.mjs'),'utf8')).toBe('fixture');
      if (host==='household') {
        const alias=join(dir,'custom-program.json');
        await rm(alias);
        await writeFile(alias,await readFile(config));
        expect(JSON.parse(await installHost(['inspect',host],env)).servicesActive).toBe(false);
        await rm(alias); await symlink(config,alias);
        const wrongDb=join(dir,'wrong.db'); await writeFile(wrongDb,'different');
        await writeFile(config,JSON.stringify({database:wrongDb}));
        const wrong=await stat(wrongDb,{bigint:true});
        expect(JSON.parse(await installHost(['inspect',host],{...env,LOOM_INSTALL_DATABASE_ID:wrong.dev+':'+wrong.ino})).servicesActive).toBe(false);
        await writeFile(config,JSON.stringify({database:dbFile}));
        expect(JSON.parse(await installHost(['inspect',host],{...env,LOOM_INSTALL_HOUSEHOLD_UNITS:'loom-new-worker.service loom-new.service'})).servicesActive).toBe(false);
      }
      await rm(join(root,'current')); await symlink(previous,join(root,'current'));
      expect(JSON.parse(await installHost(['inspect',host],env)).servicesActive).toBe(false);
      await installHost(['switch-code',host,old],env);
      expect(await realpath(join(root,'current'))).toBe(previous);
      await expect(installHost(['switch-code',host,old.slice(0,8)+'c'.repeat(32)],env)).rejects.toThrow();
      if (host==='household') {
        // The expected release changed since the engine's last inspection.
        // A name collision in the eight-character build slot is also stale.
        for (const stale of [target,old.slice(0,8)+'c'.repeat(32)]) {
          await expect(installHost(['stop',host,stale],env)).rejects.toThrow();
        }
        expect(await readFile(env.LOG,'utf8')).not.toMatch(/^--user stop /m);
        expect(JSON.parse(await installHost(['inspect',host],env)).servicesActive).toBe(true);
        await installHost(['stop',host,old],env);
        expect(await readFile(env.LOG,'utf8')).toContain('--user stop loom-new.service loom-new-worker.service');
      }
    }
    const calls = await readFile(env.LOG,'utf8');
    expect(calls).toContain('restart loom-new.service loom-new-worker.service');
    expect(calls).toContain('restart test-worker.service');
    expect(calls).toContain('page-warming');
    await fake('ssh','exit 255');
    let lost;
    try { execFileSync(process.execPath,['scripts/install-host.mjs','activate','one',target],{env,stdio:'ignore'}); }
    catch (e) { lost=e; }
    expect(lost?.status).toBe(75);
  } finally { for (const pid of (await readdir(dir)).filter(p=>p.endsWith('.pid'))) { try { process.kill(Number(await readFile(join(dir,pid),'utf8'))); } catch {} } await rm(dir,{recursive:true,force:true}); }
}, 30000);
