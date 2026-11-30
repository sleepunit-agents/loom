// A user timer runs this process outside the two services that an install restarts.
import Database from 'better-sqlite3';
import {execFile} from 'node:child_process';
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {dataDatabase} from '../dist/core/data/database.js';
import {installOwnerPresent,reportInstall,waitingInstalls} from '../dist/core/conversations/install-watch.js';
import {readSharedProgram} from '../dist/shared-startup.js';
import {installMergedBuild} from './install-merged-build.mjs';

const execute=promisify(execFile);
async function readPull(number) {
  const {stdout}=await execute('gh',['pr','view',String(number),'--repo','sleepunit-agents/loom','--json','state,headRefOid,baseRefName,mergeCommit'],{timeout:30000});
  return JSON.parse(stdout);
}
function builds(state) {
  return state ? `household ${state.household}, one ${state.one}, schema ${state.schema}` : 'unverified';
}
export async function processInstall(db,r,settings,pull=readPull,install=installMergedBuild) {
  if (!installOwnerPresent(db,r)) {
    reportInstall(db,r,'stopped','The asking owner or conversation is unavailable.');
    return;
  }
  const pr=await pull(r.number);
  if (pr.headRefOid!==r.head || pr.baseRefName!=='next' || pr.state==='CLOSED') {
    reportInstall(db,r,'stopped','The pull request closed or its reviewed head or base changed.');
    return;
  }
  if (pr.state!=='MERGED') return;
  const target=pr.mergeCommit?.oid;
  if (typeof target!=='string'||!(/^[0-9a-f]{40}$/).test(target)) throw Error('GitHub did not return the merge commit');
  const evidenceDirectory=join(settings.state,r.id);
  await mkdir(evidenceDirectory,{recursive:true,mode:0o700});
  const receipt=join(evidenceDirectory,'result.json');
  let result;
  try {result=JSON.parse(await readFile(receipt,'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const stillAuthorized=()=>installOwnerPresent(db,r)&&waitingInstalls(db).some(request=>request.id===r.id);
  try {
    if(!result){
      result=await install({...settings,...r,target,evidenceDirectory,stillAuthorized});
      if(result.status==='pending')return;
      await writeFile(receipt+'.tmp',JSON.stringify(result),{mode:0o600});
      await rename(receipt+'.tmp',receipt);
    }
  } catch(error) {
    // Raw subprocess output can contain credentials. Record only the step, locally.
    console.error('Install failed for',r.id,error.message);
    reportInstall(db,r,'failed',`Install of ${target} failed. Check the host install journal and build IDs before retrying.`);
    return;
  }
  if (result.status==='pending') return;
  reportInstall(db,r,result.status,`Install of #${r.number} at ${target}: ${result.status}. Before: ${builds(result.before)}. After: ${builds(result.after)}.`);
}

async function main() {
  const {LOOM_INSTALL_HOME:home,LOOM_INSTALL_REPOSITORY:repository,LOOM_INSTALL_ADAPTER:adapter=fileURLToPath(new URL('./install-host.mjs',import.meta.url)),STATE_DIRECTORY:state}=process.env;
  if (![home,repository,adapter,state].every(p=>p && p===resolve(p))) throw Error('The install service needs absolute home, repository, adapter, and state paths');
  const client=new Database(readSharedProgram(join(home,'program.json')).database,{fileMustExist:true});
  try {
    const db=dataDatabase(client);
    for (const r of waitingInstalls(db)) {
      try {await processInstall(db,r,{home,repository,adapter,state});}
      catch(error){console.error('Install watch will retry',r.id,error.name);}
    }
  } finally {client.close();}
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) await main();
