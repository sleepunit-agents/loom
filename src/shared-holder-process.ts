/** Default shared-program composition owns one holder child at a time. */
import {fork} from 'node:child_process';
import {timingSafeEqual} from 'node:crypto';
import {isAbsolute} from 'node:path';
import type {Clock} from './core/clock.js';
import {sharedHolderClient,type HolderChannel} from './shared-holder-channel.js';
import type {RecoverableSecretMutations} from './pieces/secrets/shared-values.js';
const failed=()=>new Error('Shared secret holder unavailable');
/** The soonest a new child is started after the one before it, so a child that fails on start is not
 * forked in a tight loop. A call that comes sooner is refused, as it would have been before. */
export const HOLDER_RESTART_MS=1000;
/** Each start that fails doubles the wait before the next, up to this: a fault that does not pass (a store that
 * will not open, a key that is not loom's) is not one fork a second for as long as jobs keep asking. */
export const HOLDER_RESTART_MAX_MS=60_000;
/** One child and its channel. A channel is never reconnected or retried (shared-holder-channel.ts): a lost,
 * timed-out or malformed exchange retires it, and its child is killed and joined at its OS close. */
function launch(directory:string,clock:Clock){
 // A terminal interrupt belongs to Root first. Parent IPC loss still retires
 // this child; detachment never permits adoption or reconnection.
 const child=fork(new URL('./shared-holder-program.js',import.meta.url),[directory],{execPath:process.execPath,execArgv:[],env:{},cwd:'/',detached:true,stdio:['ignore','ignore','ignore','ipc'],serialization:'advanced'});
 let exited=false,fault=false,closing:Promise<void>|undefined,finish!:()=>void;
 const done=new Promise<void>(yes=>{finish=yes;});
 // A fault must end the child, not actively close the parent IPC
 // pipe: Node24 can then omit ChildProcess.close even after OS exit. Let the
 // killed child produce EOF; graceful acknowledgment lets it close itself.
 const channel:HolderChannel={
  get connected(){return child.connected;},
  send:(value,callback)=>child.send(value as object,callback),
  on:(event,fn)=>child.on(event,fn),off:(event,fn)=>child.off(event,fn),
  disconnect(){fault=true;terminate();},
 };
 const client=sharedHolderClient(channel,clock);
 const lost=()=>{if(!closing){fault=true;terminate();}};
 const error=()=>{fault=true;client.stop();terminate();};
 child.once('close',(code,signal)=>{exited=true;if(code!==0||signal!==null||!closing)fault=true;client.stop();child.off('disconnect',lost);child.off('error',error);finish();});
 child.on('disconnect',lost);child.on('error',error);
 function terminate(){if(!exited)try{child.kill('SIGKILL');}catch{fault=true;}}
 /** Orderly close. The OS close event, not a protocol acknowledgment, proves exit. False when it was not orderly. */
 function close(){return closing??=Promise.resolve().then(async()=>{
  const cancelKill=clock.at(clock.now()+5000,terminate);
  try{if(fault)terminate();try{await client.close();}catch{fault=true;terminate();}await done;}
  finally{cancelKill();child.off('disconnect',lost);child.off('error',error);}
 });}
 /** Refused by its owner: no call is sent to it again, and it is killed and joined at its OS close. */
 function retire(){fault=true;terminate();}
 return {client,done,close,get healthy(){return !fault&&!exited;},get fault(){return fault;},terminate,retire};
}
type Child=ReturnType<typeof launch>;
export async function startSharedHolder(directory:string,clock:Clock,options:{note?(line:string):void}={}){
 if(!isAbsolute(directory)||directory.includes('\0'))throw failed();
 const note=(line:string)=>{try{options.note?.(line);}catch{}};
 let current:Child=launch(directory,clock),startedAt=clock.now(),failedStarts=0,closed=false,starting:Promise<Child>|undefined;
 let fingerprintKey:Uint8Array;
 try{
  fingerprintKey=await current.client.ready;
  if(!current.healthy){fingerprintKey.fill(0);throw failed();}
 }catch{current.terminate();try{await current.close();}catch{}throw failed();}
 const key=fingerprintKey;
 /** The child to send this call to. A child that faulted after it was ready (an exchange past its deadline,
  * a crash) is killed and joined, and a fresh one is started in its place: the same program on the same
  * private directory, which is what restarting loom would do. Its fingerprint key must be the first one's,
  * since the secret writer was made with that. Nothing is adopted and no channel is reused. */
 function child():Promise<Child>{
  if(closed)return Promise.reject(failed());
  if(starting)return starting;
  if(current.healthy)return Promise.resolve(current);
  if(clock.now()-startedAt<Math.min(HOLDER_RESTART_MS*2**failedStarts,HOLDER_RESTART_MAX_MS))return Promise.reject(failed());
  const dead=current;
  return starting=(async()=>{
   try{
    // Joined at its OS close before another child opens the store. A child held in an IO stall can take a
    // while to die: this call is refused after a bounded wait, and a later one waits again.
    dead.terminate();
    let cancel=()=>{};
    try{await Promise.race([dead.done,new Promise<never>((_yes,no)=>{cancel=clock.at(clock.now()+5000,()=>no(failed()));})]);}finally{cancel();}
    if(closed)throw failed();
    note('Secret holder child stopped answering; starting a new one');
    // The new child takes calls only once its fingerprint key is proven the first one's: until then every
    // call waits on this start, and a child that fails it is retired, never sent a call. It becomes `current`
    // either way, so that the next start, and close, join it at its OS close.
    // The attempt counts from here, so a fork that throws (EAGAIN under load) waits like any failed start.
    startedAt=clock.now();
    let next:Child;
    try{next=launch(directory,clock);}catch{failedStarts=Math.min(failedStarts+1,16);throw failed();}
    const refuse=()=>{next.retire();current=next;failedStarts=Math.min(failedStarts+1,16);return failed();};
    let fresh:Uint8Array|undefined;
    try{fresh=await next.client.ready;}catch{throw refuse();}
    try{
     if(closed||!next.healthy||fresh.byteLength!==key.byteLength||!timingSafeEqual(fresh,key)){note('Secret holder restart refused: the new child is not the one loom started with');throw refuse();}
    }finally{fresh.fill(0);}
    current=next;failedStarts=0;
    note('Secret holder child restarted');
    return next;
   }finally{starting=undefined;}
  })();
 }
 // A healthy child takes the call at once, so its deadline counts from the call, as it always has.
 const use=<T>(work:(client:Child['client'])=>Promise<T>):Promise<T>=>!closed&&!starting&&current.healthy?work(current.client):child().then(found=>work(found.client));
 const holder:RecoverableSecretMutations={
  set:(who,name,value,mode)=>use(client=>client.holder.set(who,name,value,mode)),
  remove:(who,name)=>use(client=>client.holder.remove(who,name)),
  hasReceipt:who=>use(client=>client.holder.hasReceipt(who)),
  recover:who=>use(client=>client.holder.recover(who)),
 };
 const source={read:(name:string)=>use(client=>client.source.read(name)),generation:()=>use(client=>client.source.generation())};
 let closing:Promise<void>|undefined;
 function close(){return closing??=(async()=>{
  closed=true;
  try{await starting?.catch(()=>{});}catch{}
  const last=current;
  try{await last.close();}finally{key.fill(0);}
  if(last.fault)throw failed();
 })();}
 return {holder,source,fingerprintKey:key,close};
}
