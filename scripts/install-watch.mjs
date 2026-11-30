// A user timer runs this process outside the two services that an install restarts.
import {installEntry} from './install-entry.mjs';
import {openInstallStore} from './install-store.mjs';
import {installCommand} from './install-command.mjs';
import {access,mkdir,open,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname,join,resolve} from 'node:path';
import {COMMIT} from '../dist/apps/merge-target.js';
import * as runningWatch from '../dist/core/conversations/install-watch.js';
import {readSharedProgram} from '../dist/shared-startup.js';
import {installFileIdentities,installMergedBuild} from './install-merged-build.mjs';

async function readPull(number) {
  const stdout=await installCommand('gh',['pr','view',String(number),'--repo','sleepunit-agents/loom','--json','state,headRefOid,baseRefName,mergeCommit,mergedAt'],{timeoutMs:30000});
  return JSON.parse(stdout);
}
/** Probe each host even when its peer or the household database is unavailable. */
export async function observeInstallHosts(adapter,ids={}) {
  const observed = await Promise.all(['household','one'].map(async host=>{
    try {
      const stdout=await installCommand(adapter,['inspect',host],{timeoutMs:30000,env:{...process.env,...ids}});
      const state=JSON.parse(stdout);
      if (typeof state.build==='string' && COMMIT.test(state.build)) {
        return [host,state.servicesActive===true ? state.build : state.build+' selected (running build unverified)'];
      }
    } catch { /* The other host still has an independent observation. */ }
    return [host,'unverified'];
  }));
  return Object.fromEntries(observed);
}
function builds(state) {
  return `household ${state?.household??'unverified'}, one ${state?.one??'unverified'}`+
    (state?.schema===undefined?'':`, schema ${state.schema}`);
}
async function saved(file) {
  try {return JSON.parse(await readFile(file,'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;return null;}
}
async function save(file,value){
  await writeFile(file+'.tmp',JSON.stringify(value),{mode:0o600,flush:true});
  await rename(file+'.tmp',file);
  const directory=await open(dirname(file),'r');
  try{await directory.sync();}finally{await directory.close();}
}
// Only a failure before the first live switch may retry. Repeated failures eventually
// produce a result wake instead of silently backing up and rebuilding forever.
export async function deferPreparation(directory,now=Date.now(),fileName='retry.json') {
  try {await access(join(directory,'install-started'));return false;}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const file=join(directory,fileName), previous=await saved(file);
  const attempts=(previous?.attempts??0)+1;
  if(attempts>=5)return false;
  await save(file,{attempts,notBefore:now+60_000*2**(attempts-1)});
  return true;
}
export async function processInstall(db,r,settings,pull=readPull,install=installMergedBuild,watch=runningWatch) {
  const evidenceDirectory=join(settings.state,r.id);
  await mkdir(evidenceDirectory,{recursive:true,mode:0o700});
  const receipt=join(evidenceDirectory,'result.json');
  const observe=()=>observeInstallHosts(settings.adapter,settings.identities);
  async function deliver(result){
    const store=settings.openStore?await settings.openStore():{db,watch,close(){}};
    try{
      // reportInstall checks recipient privacy in the same write as the wake.
      // Older receipts omit the target. Their recorded outcome remains authoritative.
      const target=result.target ? ' at '+result.target : '';
      const reason=result.reason ? ' '+result.reason : '';
      const words=`Install of #${r.number}${target}: ${result.status}.${reason} Before: ${builds(result.before)}. After: ${builds(result.after)}.`;
      store.watch.reportInstall(store.db,r,result.status,words);
    }finally{store.close();}
  }
  async function finish(result){
    await save(receipt,result);
    await deliver(result);
  }
  const completed=await saved(receipt);
  if(completed)return deliver(completed);
  if (!watch.installOwnerPresent(db,r)) {
    watch.reportInstall(db,r,'stopped','The asking owner or conversation is unavailable.');
    return;
  }
  const beforeFile=join(evidenceDirectory,'observed-before.json');
  async function observedBefore(){
    const previous=await saved(beforeFile);
    if(previous)return previous;
    const before=await observe();
    await save(beforeFile,before);
    return before;
  }
  // After a crash the reservation alone cannot say how far activation progressed.
  // Report the observations without asserting that activation never happened.
  let reservedTarget;
  try{reservedTarget=(await readFile(join(evidenceDirectory,'install-started'),'utf8')).trim();}
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(reservedTarget!==undefined){
    return finish({status:'owner-required',target:COMMIT.test(reservedTarget)?reservedTarget:null,
      reason:'Installation began, but no final result was recorded. Review the host journal.',before:await saved(beforeFile),after:await observe()});
  }
  const forgeRetry='retry-forge.json', forgeFile=join(evidenceDirectory,forgeRetry);
  const lastFailure=await saved(forgeFile);
  if(lastFailure?.notBefore>Date.now())return;
  let pr;
  try{
    pr=await pull(r.number);
    if(!pr || !['OPEN','CLOSED','MERGED'].includes(pr.state) || typeof pr.baseRefName!=='string' ||
       !COMMIT.test(pr.headRefOid) || pr.state==='MERGED' && (!COMMIT.test(pr.mergeCommit?.oid) || !Number.isFinite(Date.parse(pr.mergedAt))))
      throw Error('Incomplete pull request record');
  }catch(error){
    console.error('Install pull request lookup failed for',r.id,error.name);
    const before=await observedBefore();
    if(await deferPreparation(evidenceDirectory,Date.now(),forgeRetry))return;
    return finish({status:'failed',reason:'GitHub did not confirm the pull request and its merge commit after repeated attempts. No activation attempted.',
      before,after:await observe()});
  }
  if(lastFailure)await rm(forgeFile,{force:true});
  async function stopped(reason){
    const state=await observe();
    return finish({status:'stopped',reason:reason+' No activation attempted.',before:state,after:state});
  }
  if (pr.headRefOid!==r.head || pr.baseRefName!=='next' || pr.state==='CLOSED')
    return stopped('The pull request closed or its reviewed head or base changed.');
  if (pr.state!=='MERGED')return;
  const target=pr.mergeCommit.oid;
  const authorizedReview=()=>watch.installReviewPresent(db,r,new Date().toISOString(),pr.mergedAt);
  if (!authorizedReview()) return stopped('The reviewed head no longer has its pre-merge allowance.');
  const stillAuthorized=()=>watch.installOwnerPresent(db,r)&&authorizedReview()&&watch.waitingInstalls(db).some(request=>request.id===r.id);
  if((await saved(join(evidenceDirectory,'retry.json')))?.notBefore>Date.now())return;
  const before=await observedBefore();
  let result;
  try {
    result=await install({...settings,...r,target,evidenceDirectory,stillAuthorized});
    if(result.status==='pending')return;
    if(result.status==='owner-required')result={...result,after:await observe()};
  }catch(error){
    console.error('Install failed for',r.id,error.name);
    if(await deferPreparation(evidenceDirectory))return;
    result={status:'failed',before,after:await observe()};
  }
  await finish({...result,target});
}

async function main() {
  const {LOOM_INSTALL_HOME:home,LOOM_INSTALL_REPOSITORY:repository,LOOM_INSTALL_ADAPTER:adapter=fileURLToPath(new URL('./install-host.mjs',import.meta.url)),STATE_DIRECTORY:state}=process.env;
  if (![home,repository,adapter,state].every(p=>p && p===resolve(p))) throw Error('The install service needs absolute home, repository, adapter, and state paths');
  const {database:databasePath}=readSharedProgram(join(home,'program.json'));
  const identities=installFileIdentities(home,databasePath);
  const releaseRoot=process.env.LOOM_INSTALL_HOUSEHOLD_ROOT;
  if(!releaseRoot||releaseRoot!==resolve(releaseRoot))throw Error('An absolute staged household release root is required');
  const databaseId=identities.LOOM_INSTALL_DATABASE_ID;
  const openStore=()=>openInstallStore({state,releaseRoot,databasePath,databaseId});
  const initial=await openStore();
  let ids;
  try{ids=initial.watch.waitingInstalls(initial.db).map(r=>r.id);}finally{initial.close();}
  for(const id of ids){
    const store=await openStore();
    try{
      const request=store.watch.waitingInstalls(store.db).find(r=>r.id===id);
      if(request){
        const {installMergedBuild:install}=await store.installer();
        await processInstall(store.db,request,{home,repository,adapter,state,releaseRoot,identities,openStore},readPull,install,store.watch);
      }
    }catch(error){console.error('Install watch will retry',id,error.name);}
    finally{store.close();}
  }
}
if (installEntry(import.meta.filename)) await main();
