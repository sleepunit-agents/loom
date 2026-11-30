// Run outside both services. Only the merge SHA comes from the request; executable,
// repository, program home and evidence directory are host service configuration.
import {hostTimeouts,observeInstallHosts} from './install-host-command.mjs';
import {installCommand} from './install-command.mjs';
import {closeSync,fsyncSync,openSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import {pathToFileURL,fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';
import {withInstallDrain} from './install-drain.mjs';
import {migrationStorePorts} from './install-store.mjs';
import {createMigrationPorts} from './install-migration.mjs';

const sha=value=>typeof value==='string' && /^[0-9a-f]{40}$/.test(value);
const hosts=['household','one'];

const command=(file,args,cwd)=>installCommand(file,args,{cwd,timeoutMs:file==='npm'?900_000:120_000});
function fileId(path){
  const {dev,ino}=statSync(path,{bigint:true});
  return dev+':'+ino;
}

export function installFileIdentities(home,databasePath){
  const paths={LOOM_INSTALL_DATABASE_ID:databasePath,LOOM_INSTALL_PROGRAM_ID:join(home,'program.json'),LOOM_INSTALL_HOME_ID:home};
  return Object.fromEntries(Object.entries(paths).map(([key,path])=>[key,fileId(path)]));
}

// The last commit of a multi-commit rebase has one parent too. GitHub's ref
// update records what next pointed at immediately before the entire PR landed.
export async function mergeActivityBase(target,run=installCommand) {
  const query='repos/sleepunit-agents/loom/activity?ref=refs%2Fheads%2Fnext&per_page=100&activity_type=pr_merge';
  const seen=new Set();
  const deadline=performance.now()+60_000;
  let cursor='';
  while(!seen.has(cursor)) {
    seen.add(cursor);
    const timeoutMs=Math.ceil(deadline-performance.now());
    if(timeoutMs<1)break;
    const endpoint=query+(cursor?'&after='+encodeURIComponent(cursor):'');
    const raw=await run('gh',['api','--include',endpoint],{timeoutMs});
    const split=/\r?\n\r?\n/.exec(raw);
    if(!split)throw Error('Missing GitHub ref activity headers');
    const headers=raw.slice(0,split.index);
    const rows=JSON.parse(raw.slice(split.index+split[0].length));
    const match=rows.find(row=>row.after===target && row.ref==='refs/heads/next' && row.activity_type==='pr_merge');
    if(match && sha(match.before))return match.before;
    const next=/<([^>]+)>;\s*rel="next"/i.exec(headers);
    if(!next)break;
    cursor=new URL(next[1]).searchParams.get('after');
    if(!cursor)break;
  }
  throw Error('GitHub has not confirmed the PR merge ref update on next');
}

// GitHub creates unsigned rewritten commits for Rebase and Merge. A one-commit
// rebase has the same parent shape as a squash, so check who signed the object.
export async function githubSignedCommit(target,run=installCommand) {
  const query='query($oid:GitObjectID!){repository(owner:"sleepunit-agents",name:"loom"){object(oid:$oid){... on Commit{oid signature{isValid wasSignedByGitHub state}}}}}';
  const raw=await run('gh',['api','graphql','-f','query='+query,'-f','oid='+target],{timeoutMs:30_000});
  const reply=JSON.parse(raw);
  const commit=reply.data?.repository?.object, signature=commit?.signature;
  return !reply.errors?.length && commit?.oid===target && signature?.isValid===true &&
    signature.wasSignedByGitHub===true && signature.state==='VALID';
}

export async function requireSquashCommit(git,target,readBase=mergeActivityBase,signed=githubSignedCommit) {
  const [commit,...parents]=(await git('rev-list','--parents','-n','1',target)).split(/\s+/);
  if(commit!==target || parents.length!==1 || !sha(parents[0]) || parents[0]!==await readBase(target) || !await signed(target))
    throw Error('Expected a GitHub-signed squash commit adding one commit to next');
}

async function checkoutTarget(repository,target,checkout,before){
  const remote=await command('git',['remote','get-url','origin'],repository);
  await command('git',['clone','--no-local','--no-checkout','--single-branch','--branch','next','--',remote,checkout]);
  const git=(...args)=>command('git',args,checkout);
  await git('merge-base','--is-ancestor',target,'refs/remotes/origin/next');
  await requireSquashCommit(git,target);
  for(const host of hosts)await git('merge-base','--is-ancestor',before[host],target);
  await git('checkout','--detach',target);
  if(await git('rev-parse','HEAD')!==target || await git('status','--porcelain','--untracked-files=all'))throw Error('Target checkout is not clean');
  await command('npm',['ci','--no-audit','--no-fund'],checkout);
  await command('npm',['run','build'],checkout);
  if(await git('status','--porcelain','--untracked-files=all'))throw Error('Build changed the checkout');
  const {dataSchemaNumber}=await import(pathToFileURL(join(checkout,'dist/core/data/database.js')).href);
  return dataSchemaNumber;
}

export async function validateTargetProgram(checkout,home,databasePath){
  const {validateSharedHome}=await import(pathToFileURL(join(checkout,'dist/shared-startup.js')).href);
  const {program:candidate}=await validateSharedHome({home});
  if(candidate.database!==databasePath)throw Error('Configured household database changed during preparation');
}

function databaseSchema(databasePath,verify){
  const db=new Database(databasePath,{readonly:true,fileMustExist:true});
  try{
    if(verify && (JSON.stringify(db.pragma('integrity_check'))!==JSON.stringify([{integrity_check:'ok'}]) || db.pragma('foreign_key_check').length))throw Error('Household database integrity check failed');
    return db.prepare('select max(number) from migrations').pluck().get();
  }finally{db.close();}
}

export async function runHouseholdBackup(run=installCommand,env=process.env){
  const unit=env.LOOM_INSTALL_BACKUP_UNIT??'art-loom-new-backup.service';
  if(!/^[A-Za-z0-9][A-Za-z0-9@_.-]*\.service$/.test(unit))throw Error('Invalid household backup unit');
  const property=name=>run('systemctl',['--user','show',unit,'--property='+name,'--value']);
  const previous=await property('ExecMainStartTimestampMonotonic');
  await run('systemctl',['--user','start',unit],{timeoutMs:900_000});
  const fields=['ExecMainStartTimestampMonotonic','ExecMainExitTimestampMonotonic','ExecMainCode','ExecMainStatus','MainPID','ActiveState','SubState','Result'];
  const report=await run('systemctl',['--user','show',unit,...fields.map(field=>'--property='+field)]);
  const state=Object.fromEntries(report.split('\n').map(line=>line.split('=')));
  const started=state.ExecMainStartTimestampMonotonic,ended=state.ExecMainExitTimestampMonotonic;
  const completed=(state.ActiveState==='inactive' && state.SubState==='dead') || (state.ActiveState==='active' && state.SubState==='exited');
  if(!completed || state.MainPID!=='0' || state.ExecMainCode!=='1' || state.ExecMainStatus!=='0' || state.Result!=='success' ||
      !/^[1-9][0-9]*$/.test(started) || !/^[1-9][0-9]*$/.test(ended) || BigInt(ended)<BigInt(started) || started===previous)
    throw Error('A fresh successful household backup could not be verified');
}

function hostPorts(adapter,databasePath,ids){
  const call=(action,...args)=>installCommand(adapter,[action,...args],{
    env:{...process.env,...ids},timeoutMs:hostTimeouts(action).engineMs,
  });
  return {
    observe:()=>observeInstallHosts(adapter,ids),
    backup:()=>runHouseholdBackup(),
    async inspect(verify){
      const state={schema:databaseSchema(databasePath,verify)};
      for(const host of hosts){
        const reply=JSON.parse(await call('inspect',host));
        if(!sha(reply.build) || (verify && (reply.servicesActive!==true || (host==='household' && reply.pageAnswers!==true))))throw Error(`Cannot verify ${host}`);
        state[host]=reply.build;
      }
      return state;
    },
    quiesce:target=>call('stop','household',target),
    stage:(host,target,checkout)=>call('stage',host,target,checkout),
    activate:(host,target)=>call('activate',host,target),
    rollback:(host,target)=>call('switch-code',host,target),
  };
}

function validState(state){
  if(!sha(state.household)||!sha(state.one)||!Number.isSafeInteger(state.schema)||state.schema<1)throw Error('Invalid installed build or schema');
  return state;
}
function matches(a,b){return a.household===b.household && a.one===b.one && a.schema===b.schema;}

export async function performInstall({target,checkout,host,prepare,validate,migration,drain,mark,unmark,stillAuthorized}){
  if(!sha(target))throw Error('Expected a full merge commit');
  const before=validState(await host.inspect(true));
  const cached=migration.cached({target,before});
  if(cached){
    const answer=await migration.authorize({target,before,evidence:cached,spend:false});
    if(answer==='pending'||answer==='denied')return {status:answer,before,after:before};
    if(answer!=='allowed')throw Error('Owner decision unavailable');
  }
  await host.backup();
  const schema=await prepare(before);
  if(!Number.isSafeInteger(schema)||schema<before.schema)throw Error('Target schema cannot be installed');
  await validate();
  const migrating=schema>before.schema;
  let evidence;
  const finish=(status,after)=>({status,before,after});
  if(migrating){
    evidence=await migration.rehearse({target,checkout,before});
    if(evidence?.to!==schema || evidence?.from!==before.schema)throw Error('Rehearsal schema mismatch');
    const answer=await migration.authorize({target,before,evidence,spend:false});
    if(answer==='pending'||answer==='denied')return finish(answer,before);
    if(answer!=='allowed')throw Error('Owner decision unavailable');
  }
  for(const name of hosts){
    if(before[name]!==target)await host.stage(name,target,checkout);
  }
  return drain(async lease=>{
    if(!matches(before,await host.inspect(true)))throw Error('Installed build changed while preparing');
    await validate();
    if(stillAuthorized()!==true)return finish('stopped',before);
    let reserved=false;
    const reserve=()=>{
      if(stillAuthorized()!==true)throw Object.assign(Error('Install authority changed before activation'),{code:'INSTALL_STOPPED'});
      lease.beginMutation();
      try{mark();reserved=true;}catch(error){lease.verified();throw error;}
    };
    const releaseReservation=()=>{
      if(!reserved)return;
      reserved=false;
      try{unmark();}finally{lease.verified();}
    };
    try{
      if(migrating){
        const decision=await migration.authorize({target,before,evidence,spend:true,reserve});
        if(decision!=='allowed'){
          releaseReservation();
          return finish('denied',before);
        }
        if(!reserved)throw Error('Migration authority was not reserved');
      }else reserve();
    }catch(error){
      // Admission was reserved inside the Allow transaction, but no host or schema operation ran.
      releaseReservation();
      if(error.code==='INSTALL_STOPPED')return finish('stopped',before);
      throw error;
    }
    const attempted=[];
    let activating;
    try{
      if(migrating){
        await host.quiesce(before.household);
        await validate();
        await migration.apply({target,checkout,before,evidence});
      }
      for(const name of hosts){
        if(before[name]===target && !(migrating && name==='household'))continue;
        attempted.push(name);
        activating=name;
        await host.activate(name,target);
        activating=undefined;
      }
      const after=await host.inspect(true);
      if(!matches(after,{schema,household:target,one:target}))throw Error('Installed build or schema differs from target');
      lease.verified();
      return finish('installed',after);
    }catch(error){
      if(migrating && error.code==='INSTALL_UNCERTAIN'){
        await migration.failed({target,before,evidence});
        return finish('owner-required',await host.observe());
      }
      if(migrating){
        // If the live transaction never committed and neither pointer moved, the
        // old household service can start again. Admission stays closed for review.
        const observed=await host.inspect(false).catch(()=>null);
        if(before.household!==target && observed && matches(before,observed)){
          try{await host.rollback('household',before.household);await host.inspect(true);}catch{/* Recovery card covers an unavailable service. */}
        }
        await migration.failed({target,before,evidence});
        return finish('owner-required',await host.observe());
      }
      // A timed-out mutation may still be running on its destination. It bars
      // a second switch there, while the other host can restore its prior code.
      const recovery={household:'unchanged',one:'unchanged'};
      let incomplete=false;
      for(const name of attempted.reverse()){
        if(name===activating && error.code==='INSTALL_UNCERTAIN'){
          recovery[name]='activation uncertain';
          incomplete=true;
          continue;
        }
        try{
          await host.rollback(name,before[name]);
          recovery[name]='rollback completed';
        }catch(problem){
          recovery[name]=problem.code==='INSTALL_UNCERTAIN'?'rollback uncertain':'rollback failed';
          incomplete=true;
        }
      }
      const after=await host.inspect(true).catch(()=>null);
      if(incomplete || !after || !matches(before,after)){
        for(const name of attempted){
          const verified=after && after[name]===before[name] && (name==='one' || after.schema===before.schema);
          if(!verified && recovery[name]==='rollback completed')recovery[name]='rollback completed, verification failed';
        }
        return {...finish('owner-required',await host.observe()),recovery};
      }
      lease.verified();
      return finish('rolled-back',after);
    }
  });
}

export async function installMergedBuild(options){
  const {target,home,repository,adapter=fileURLToPath(new URL('./install-host.mjs',import.meta.url)),evidenceDirectory,drainTimeoutMs=900_000}=options;
  if(!sha(target)||![home,repository,adapter,evidenceDirectory].every(p=>typeof p==='string'&&isAbsolute(p)))throw Error('Invalid install configuration');
  if(typeof options.stillAuthorized!=='function')throw Error('A live owner and install watch are required');
  const {readSharedProgram}=await import('../dist/shared-startup.js');
  const {database:databasePath}=readSharedProgram(join(home,'program.json'));
  const ids=installFileIdentities(home,databasePath);
  const checkIds=()=>{
    const fresh=installFileIdentities(home,databasePath);
    if(Object.keys(ids).some(key=>fresh[key]!==ids[key]))throw Error('Installed household identity changed');
  };
  const marker=join(evidenceDirectory,'install-started');
  // A daemon/process crash may have switched just one host or applied a migration.
  // Never reinterpret that intermediate state as a fresh code-only deployment.
  try{await readFile(marker);throw Error('Install already began; inspect its recorded outcome before retrying');}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const directory=await mkdtemp(join(tmpdir(),'loom-install-'));
  const checkout=join(directory,'checkout');
  try{
    const portOptions={...options,databasePath,databaseId:ids.LOOM_INSTALL_DATABASE_ID};
    const migration=createMigrationPorts(portOptions);
    return await performInstall({target,checkout,host:hostPorts(adapter,databasePath,ids),
      stillAuthorized:options.stillAuthorized,validate:async()=>{checkIds();await validateTargetProgram(checkout,home,databasePath);checkIds();},
      prepare:before=>checkoutTarget(repository,target,checkout,before),
      migration:migrationStorePorts(portOptions,migration),
      drain:run=>withInstallDrain(databasePath,{timeoutMs:drainTimeoutMs},run),
      mark:()=>{
        checkIds();
        const fd=openSync(marker,'wx',0o600);
        try{writeFileSync(fd,target+'\n');fsyncSync(fd);}catch(error){unlinkSync(marker);throw error;}finally{closeSync(fd);}
        try{
          const parent=openSync(evidenceDirectory,'r');
          try{fsyncSync(parent);}finally{closeSync(parent);}
        }catch(error){unlinkSync(marker);throw error;}
      },
      unmark:()=>{
        unlinkSync(marker);
        const fd=openSync(evidenceDirectory,'r');
        try{fsyncSync(fd);}finally{closeSync(fd);}
      },
    });
  }finally{await rm(directory,{recursive:true,force:true});}
}
