// Run outside both services. Only the merge SHA comes from the request; executable,
// repository, program home and evidence directory are host service configuration.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isAbsolute, join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, rm, open, readFile} from 'node:fs/promises';
import {pathToFileURL,fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';
import {withInstallDrain} from './install-drain.mjs';
import {createMigrationPorts} from './install-migration.mjs';

const execute=promisify(execFile);
const sha=value=>typeof value==='string' && /^[0-9a-f]{40}$/.test(value);
const hosts=['household','one'];

async function command(file,args,cwd){
  try{
    const {stdout}=await execute(file,args,{cwd,maxBuffer:16*1024*1024,encoding:'utf8'});
    return stdout.trim();
  }catch{throw Error(`Install command failed: ${file.split('/').pop()} ${args[0]??''}`);}
}

export async function requireSquashCommit(git,target) {
  const [commit,...parents]=(await git('rev-list','--parents','-n','1',target)).split(/\s+/);
  if(commit!==target || parents.length!==1 || !sha(parents[0]))throw Error('Expected a single-parent squash commit on next');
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

function hostPorts(adapter,databasePath){
  const call=(...args)=>command(adapter,args);
  return {
    async backup(){
      const unit='art-loom-new-backup.service';
      const property=name=>command('systemctl',['--user','show',unit,'--property='+name,'--value']);
      const previous=await property('ExecMainStartTimestampMonotonic');
      await command('systemctl',['--user','start',unit]);
      const started=await property('ExecMainStartTimestampMonotonic');
      if(!/^[1-9][0-9]*$/.test(started) || started===previous || await property('Result')!=='success' || await property('ExecMainStatus')!=='0')throw Error('A fresh successful household backup could not be verified');
    },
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

export async function performInstall({target,checkout,host,prepare,validate,migration,drain,mark,stillAuthorized}){
  if(!sha(target))throw Error('Expected a full merge commit');
  const before=validState(await host.inspect(false));
  const cached=migration.cached({target,before});
  if(cached){
    const answer=await migration.authorize({target,before,evidence:cached,spend:false});
    if(answer==='pending'||answer==='denied')return {status:answer,before,after:before};
    if(answer!=='allowed')throw Error('Owner decision unavailable');
  }
  if(!matches(before,await host.inspect(true)))throw Error('Installed build changed before backup');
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
    lease.checkDeadline();
    if(migrating && await migration.authorize({target,before,evidence,spend:true})!=='allowed')throw Error('Migration approval could not be spent');
    const attempted=[];
    await mark();
    if(stillAuthorized()!==true)return finish('stopped',before);
    lease.beginMutation();
    try{
      if(migrating){
        await host.quiesce(before.household);
        await migration.apply({target,checkout,before,evidence});
      }
      for(const name of hosts){
        if(before[name]===target && !(migrating && name==='household'))continue;
        attempted.push(name);
        await host.activate(name,target);
      }
      const after=await host.inspect(true);
      if(!matches(after,{schema,household:target,one:target}))throw Error('Installed build or schema differs from target');
      lease.verified();
      return finish('installed',after);
    }catch(error){
      if(migrating){
        // If the live transaction never committed and neither pointer moved, the
        // old household service can start again. Admission stays closed for review.
        const observed=await host.inspect(false).catch(()=>null);
        if(before.household!==target && observed && matches(before,observed)){
          try{await host.rollback('household',before.household);await host.inspect(true);}catch{/* Recovery card covers an unavailable service. */}
        }
        await migration.failed({target,before,evidence});
        return finish('owner-required',await host.inspect(false).catch(()=>null));
      }
      // Even a failed activation may have switched code. Restore every affected host.
      const failures=[];
      for(const name of attempted.reverse()){
        try{await host.rollback(name,before[name]);}catch(problem){failures.push(problem);}
      }
      const after=await host.inspect(true);
      if(failures.length || !matches(before,after))throw Error('Code rollback could not be verified',{cause:error});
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
  const marker=join(evidenceDirectory,'install-started');
  // A daemon/process crash may have switched just one host or applied a migration.
  // Never reinterpret that intermediate state as a fresh code-only deployment.
  try{await readFile(marker);throw Error('Install already began; inspect its recorded outcome before retrying');}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const directory=await mkdtemp(join(tmpdir(),'loom-install-'));
  const checkout=join(directory,'checkout');
  try{
    return await performInstall({target,checkout,host:hostPorts(adapter,databasePath),
      stillAuthorized:options.stillAuthorized,validate:()=>validateTargetProgram(checkout,home,databasePath),
      prepare:before=>checkoutTarget(repository,target,checkout,before),
      migration:createMigrationPorts({...options,databasePath}),
      drain:run=>withInstallDrain(databasePath,{timeoutMs:drainTimeoutMs},run),
      mark:async()=>{const file=await open(marker,'wx',0o600);try{await file.writeFile(target+'\n');await file.sync();}finally{await file.close();}},
    });
  }finally{await rm(directory,{recursive:true,force:true});}
}
