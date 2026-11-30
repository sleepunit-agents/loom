// A user timer runs this process outside the two services that an install restarts.
import {installEntry} from './install-entry.mjs';
import {openInstallStore} from './install-store.mjs';
import {installCommand} from './install-command.mjs';
import {access,mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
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
  await writeFile(file+'.tmp',JSON.stringify(value),{mode:0o600});
  await rename(file+'.tmp',file);
}
// Only a failure before the first live switch may retry. Repeated failures eventually
// produce a result wake instead of silently backing up and rebuilding forever.
export async function deferPreparation(directory,now=Date.now()) {
  try {await access(join(directory,'install-started'));return false;}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const file=join(directory,'retry.json'), previous=await saved(file);
  const attempts=(previous?.attempts??0)+1;
  if(attempts>=5)return false;
  await save(file,{attempts,notBefore:now+60_000*2**(attempts-1)});
  return true;
}
async function reportStopped(db,r,settings,reason,reportInstall) {
  const observed=builds(await observeInstallHosts(settings.adapter,settings.identities));
  reportInstall(db,r,'stopped',reason+' No activation attempted. Builds observed at cancellation: '+observed+'.');
}
export async function processInstall(db,r,settings,pull=readPull,install=installMergedBuild,watch=runningWatch) {
  const {installOwnerPresent,installReviewPresent,reportInstall,waitingInstalls}=watch;
  if (!installOwnerPresent(db,r)) {
    reportInstall(db,r,'stopped','The asking owner or conversation is unavailable.');
    return;
  }
  const pr=await pull(r.number);
  if (pr.headRefOid!==r.head || pr.baseRefName!=='next' || pr.state==='CLOSED') {
    await reportStopped(db,r,settings,'The pull request closed or its reviewed head or base changed.',reportInstall);
    return;
  }
  if (pr.state!=='MERGED') return;
  const target=pr.mergeCommit?.oid;
  if (typeof target!=='string'||!COMMIT.test(target)) throw Error('GitHub did not return the merge commit');
  const authorizedReview=()=>typeof pr.mergedAt==='string' && installReviewPresent(db,r,new Date().toISOString(),pr.mergedAt);
  if (!authorizedReview()) {
    await reportStopped(db,r,settings,'The reviewed head no longer has its pre-merge allowance.',reportInstall);
    return;
  }
  const evidenceDirectory=join(settings.state,r.id);
  await mkdir(evidenceDirectory,{recursive:true,mode:0o700});
  const receipt=join(evidenceDirectory,'result.json');
  let result=await saved(receipt);
  const stillAuthorized=()=>installOwnerPresent(db,r)&&authorizedReview()&&waitingInstalls(db).some(request=>request.id===r.id);
  if(!result){
    if((await saved(join(evidenceDirectory,'retry.json')))?.notBefore>Date.now())return;
    const beforeFile=join(evidenceDirectory,'observed-before.json');
    let before=await saved(beforeFile);
    if(!before){
      before=await observeInstallHosts(settings.adapter,settings.identities);
      await save(beforeFile,before);
    }
    try {
      result=await install({...settings,...r,target,evidenceDirectory,stillAuthorized});
      if(result.status==='pending')return;
      if(result.status==='owner-required')result={...result,after:await observeInstallHosts(settings.adapter,settings.identities)};
    } catch(error) {
      // The host journal keeps the failure. The wake carries only host observations.
      console.error('Install failed for',r.id,error.name);
      if(await deferPreparation(evidenceDirectory))return;
      result={status:'failed',before,after:await observeInstallHosts(settings.adapter,settings.identities)};
    }
    // A journal write failure leaves the watch open; activation has its own crash marker.
    await save(receipt,result);
  }
  const store=settings.openStore?await settings.openStore():{db,watch,close(){}};
  const recovery=result.recovery ? ' Recovery: household '+result.recovery.household+', one '+result.recovery.one+'.' : '';
  try{store.watch.reportInstall(store.db,r,result.status,`Install of #${r.number} at ${target}: ${result.status}. Before: ${builds(result.before)}. After: ${builds(result.after)}.${recovery}`);}finally{store.close();}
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
