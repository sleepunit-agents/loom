/** Trusted one-attempt handoff engine. External doors bind a real body/worker;
 * installed code needs no service grant. Values are never receipts or records. */
import {secretUseId} from './use-id.js';
import {and,eq} from 'drizzle-orm';
import {z} from 'zod';
import type {Clock} from '../../core/clock.js';
import type {DataDatabase} from '../../core/data/database.js';
import {jobs,secretUses,secretWriteJournal,agentHouseSecrets,secretRequests} from '../../core/data/schema.js';
import type {SecretValueSource} from './role.js';
import {SecretRequests,startupRequestId} from './requests.js';
import {secretName,isHouseSecretAlias,secretValueSize} from './input.js';
export class PrivateInputError extends Error {
 constructor(readonly code:'denied'|'conflict'|'unavailable'){super('Private secret input unavailable');}
}
/** One hand-off. `standing` is asked each time the grant is checked: may a standing answer serve this
 * job's work now (policy.ts, standingSecretAnswerServes)? The door says. `request` is the request whose
 * grant this hand-off rests on, for the two that have their own (a startup alias, the repository);
 * without it any grant a body may use counts (SecretRequests.grantFor). */
export interface SecretHandOff {job:string;secret:string;attempt:string;request?:string;standing():boolean}
const failed=(code:'denied'|'conflict'|'unavailable'='unavailable')=>new PrivateInputError(code);
/** Why one use failed, in loom's own words. Never the value, and nothing read from it. */
type FailedUse='malformed'|'storage'|'no-source'|'closed'|'busy'|'not-current'|'too-many'|'no-job'|'denied'|'conflict'|'source-failed'|'deadline'|'not-bytes'|'late'|'size'|'capture';
/** Jobs that fail one after another for want of their inputs tell the owners from the jobs' ends, whatever the
 * cause (runtime/input-notice.ts); this engine says why each use failed. */
export interface SecretPrivateInputsOptions {
 /** One line per failed use, for the service log. Defaults to standard error. */
 note?(line:string):void;
}
export class SecretPrivateInputs {
 private closed=false;
 private readonly active=new Set<Promise<unknown>>();
 private readonly bytes=new Set<Uint8Array>();
 private readonly delivered=new Map<string,number>();
 private closing?:Promise<void>;
 readonly requests:SecretRequests;
 constructor(private db:DataDatabase,private clock:Clock,private source:SecretValueSource|undefined,
  private commit:<T>(write:()=>T)=>T,options:SecretPrivateInputsOptions={}){
  this.requests=new SecretRequests(db,()=>new Date(clock.now()).toISOString());
  this.note=options.note??(line=>{process.stderr.write(line+'\n');});
 }
 private readonly note:(line:string)=>void;
 /** The worker's grant to fetch the house's repository with this secret, asking for it when it has not been asked. */
 programGrant(job:string,secret:string){if(this.closed)throw failed();return this.commit(()=>this.requests.grantAtStart(job,[secret],true));}
 repositoryGrant(job:string,secret:string){if(this.closed)throw failed();return this.commit(()=>this.requests.grantAtStart(job,[secret],true,'repository'));}
 /** The worker's grant to fetch a frozen review's repository with the forge credential bound to its owner. */
 reviewGrant(job:string,secret:string){if(this.closed)throw failed();return this.commit(()=>this.requests.grantAtStart(job,[secret],true,'review'));}
 /** `standing`: may a standing answer serve this job's work (policy.ts, standingSecretAnswerServes)? The door says. */
 startup(job:string,standing:boolean):{aliases:{alias:string}[];pending?:true}{
  if(this.closed)throw failed();
  return this.commit(()=>{
   const target=this.db.select().from(jobs).where(eq(jobs.id,job)).get();if(!target)throw failed('denied');
   // An alias stored before the door held it to the one rule (input.ts, isHouseSecretAlias) is left out:
   // the body refuses its whole batch for one name it cannot take, and that would fail every job of the agent.
   const stored=this.db.select().from(agentHouseSecrets).where(eq(agentHouseSecrets.agent,target.agent)).all();
   if(stored.length>128)throw failed();
   const configured=stored.filter(row=>isHouseSecretAlias(row.alias));
   const allowed=new Set(this.requests.grantAtStart(job,configured.map(row=>row.secret),standing).map(grant=>grant.secret));
   const pending=configured.some(row=>this.db.select({state:secretRequests.state}).from(secretRequests).where(eq(secretRequests.id,startupRequestId(job,row.secret))).get()?.state==='pending');
   return {aliases:configured.filter(row=>allowed.has(row.secret)).map(({alias})=>({alias})),...(pending?{pending:true as const}:{})};
  });
 }
 dispatch<T>(input:SecretHandOff,current:()=>boolean,capture:(id:string,bytes:Uint8Array)=>T):Promise<T>{
  if(this.closed||this.active.size>=1024||this.db.$client.inTransaction){this.failedUse(input,undefined,this.closed?'closed':this.active.size>=1024?'too-many':'busy');return Promise.reject(failed());}
  let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;
  const work=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});this.active.add(work);void work.finally(()=>this.active.delete(work)).catch(()=>{});
  void this.perform(input,current,capture).then(resolve,reject);return work;
 }
 private async perform<T>(input:SecretHandOff,current:()=>boolean,capture:(id:string,bytes:Uint8Array)=>T):Promise<T>{
  const refuse=(reason:FailedUse,code?:'denied'|'conflict'|'unavailable')=>{this.failedUse(input,undefined,reason);return failed(code);};
  if(!secretName.safeParse(input.secret).success||!z.string().min(1).max(300).safeParse(input.attempt).success)throw refuse('malformed','denied');
  if(!this.source)throw refuse('no-source');if(!this.available(current))throw refuse('not-current');
  for(const [key,until] of this.delivered)if(until<=this.clock.now())this.delivered.delete(key);
  if(this.delivered.size>=4096)throw refuse('too-many');
  let found:typeof jobs.$inferSelect|undefined;
  try{found=this.db.select().from(jobs).where(eq(jobs.id,input.job)).get();}catch{throw refuse('storage');}
  if(!found)throw refuse('no-job','denied');
  const target=found;
  const id=secretUseId(target.agent,target.id,input.attempt);
  // A grant check the database could not answer is storage's failure, not a refusal (stalled, below).
  let stalled=false;
  const permitted=()=>{try{return allowed();}catch(error){stalled=true;throw error;}};
  const allowed=()=>this.available(current)&&this.db.select({agent:jobs.agent}).from(jobs).where(eq(jobs.id,target.id)).get()?.agent===target.agent&&!!this.requests.grantFor(input.secret,target.agent,target.id,input.request,input.standing())
   &&!this.db.select({id:secretWriteJournal.id}).from(secretWriteJournal).where(and(eq(secretWriteJournal.secret,input.secret),eq(secretWriteJournal.state,'prepared'))).get();
  let why:FailedUse|undefined;
  try{this.commit(()=>{
   if(!permitted()){why='denied';throw failed('denied');}
   if(this.db.select().from(secretUses).where(eq(secretUses.id,id)).get()){why='conflict';throw failed('conflict');}
   this.db.insert(secretUses).values({id,secret:input.secret,agent:target.agent,job:target.id,at:new Date(this.clock.now()).toISOString(),state:'started'}).run();
  });}catch(error){
   // A throw that is not one of the two refusals above is the database's: say so, not denied.
   this.failedUse(input,id,why??'storage');throw why?error:failed();}
  let reason:FailedUse='denied';
  let owned:Uint8Array|undefined,expired=false,cancel!:()=>void;
  const deadlineAt=this.clock.now()+5000;
  const deadline=new Promise<never>((_resolve,reject)=>{cancel=this.clock.at(deadlineAt,()=>{expired=true;reason='deadline';reject(failed());});});
  const read=Promise.resolve().then(()=>{if(!permitted())throw failed('denied');reason='source-failed';return this.source!.read(input.secret);}).then(value=>{
   if(!(value instanceof Uint8Array)){reason='not-bytes';throw failed();}
   if(expired||this.closed){value.fill(0);reason=this.closed?'not-current':'deadline';throw failed();}owned=value;this.bytes.add(value);return value;
  });
  // A read the deadline beat may still fail later; that is the deadline's failure, already counted.
  void read.catch(()=>{});
  try{
   const value=await Promise.race([read,deadline]);
   if(this.clock.now()>=deadlineAt){reason='late';throw failed('denied');}
   if(!permitted()){reason='denied';throw failed('denied');}
   if(!secretValueSize(value.byteLength)){reason='size';throw failed('denied');}
   // capture is synchronous and private: Response copies bytes before this
   // borrowed buffer is erased. No common operation result carries a value.
   reason='capture';
   const result=capture(id,value);if(result&&typeof (result as {then?:unknown}).then==='function')throw failed();
   if(!this.available(current)){reason='not-current';throw failed('denied');}
   for(const [key,until] of this.delivered)if(until<=this.clock.now())this.delivered.delete(key);
   this.delivered.set(id,this.clock.now()+300000);return result;
  }catch{
   // Failure means no completed recipient acknowledgement, never proof that
   // no bytes escaped. Started/failed/released IDs never dispatch again.
   // The reason is logged even when the audit row cannot be written: an IO stall can take both at once.
   try{this.commit(()=>this.db.update(secretUses).set({state:'failed'}).where(and(eq(secretUses.id,id),eq(secretUses.state,'started'))).run());}
   finally{this.failedUse(input,id,stalled?'storage':reason);}
   throw failed();
  }finally{expired=true;cancel();if(owned){owned.fill(0);this.bytes.delete(owned);}}
 }
 confirm(job:string,id:string,current:()=>boolean){
  if(!this.available(current))throw failed('denied');
  return this.commit(()=>{
   const row=this.db.select().from(secretUses).where(and(eq(secretUses.id,id),eq(secretUses.job,job))).get();
   if(!row||this.db.select({agent:jobs.agent}).from(jobs).where(eq(jobs.id,job)).get()?.agent!==row.agent)throw failed('denied');if(row.state==='released')return;
   if(row.state!=='started'||(this.delivered.get(id)??0)<=this.clock.now())throw failed('conflict');
   this.db.update(secretUses).set({state:'released'}).where(eq(secretUses.id,id)).run();this.delivered.delete(id);
  });
 }
 /** Log why one use failed. Never the value, and never throws. */
 private failedUse(input:SecretHandOff,id:string|undefined,reason:FailedUse){
  // Only names that pass loom's own rules go in the log: a caller's string could otherwise forge a line.
  const shown=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9._:@-]{1,300}$/.test(value)?value:'(unreadable)';
  try{this.note(`loom: secret use ${id??'(none)'} of ${shown(input.secret)} for job ${shown(input.job)} failed: ${reason}`);}catch{}
 }
 private available(current:()=>boolean){if(this.closed)return false;try{return current()===true;}catch{return false;}}
 close(){if(this.closing)return this.closing;this.closed=true;this.delivered.clear();for(const bytes of this.bytes)bytes.fill(0);return this.closing=Promise.allSettled([...this.active]).then(()=>{});}
}
