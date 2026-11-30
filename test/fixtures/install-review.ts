import {sealHandoff} from '../../src/core/conversations/handoff-words.js';
import { eq } from 'drizzle-orm';
import type {bodyFixture} from './conversation-body.js';
import * as s from '../../src/core/data/schema.js';
import { reviewPlace } from '../../src/core/conversations/review-place.js';
import {drawWake} from '../../src/core/conversations/wakes.js';

/** A build for this ticket, its frozen review and the end wake assigned to the owner’s current turn. */
export async function installReview(f:Awaited<ReturnType<typeof bodyFixture>>,number:number,head:string) {
  const at=new Date(f.clock.now()).toISOString(),repository='sleepunit-agents/loom',change='github:'+repository+'#'+number;
  const parent=f.db.select().from(s.jobs).where(eq(s.jobs.id,'job')).get()!;
  const ticket='t-'+number;
  f.db.insert(s.tasks).values({id:ticket,title:'Install change',project:'pond',ownerKind:'household',createdByKind:'member',createdBy:'alice',createdAt:at,changedAt:at}).run();
  const session=(place:string)=>f.root.services.conversations.open({agent:'art',member:'alice',project:'pond',venue:'handoff',place,label:'Install fixture',direct:false});
  const build=session(reviewPlace('job','build-'+number,{id:'build',revision:'r1'}));
  const job=(id:string,cv:string)=>f.db.insert(s.jobs).values({...parent,id,conversation:cv,state:'done',endedAt:at}).run();
  job('build-'+number,build.id);
  f.db.insert(s.changeTasks).values({task:ticket,change}).run();
  f.db.insert(s.conversationTasks).values({task:ticket,conversation:build.id}).run();
  const reviewer=session(reviewPlace('build-'+number,'review-'+number,{id:'review',revision:'r1'},
    {change,head,repository,base:'c'.repeat(40),tier:'medium'}));
  const reviewJob='review-'+number;
  job(reviewJob,reviewer.id);
  f.db.insert(s.changeFiles).values({change,path:'readme.md',additions:1,deletions:0}).run();
  f.db.insert(s.changeReviewRounds).values({job:reviewJob,change,headCommit:head,tier:'medium',round:1,step:1,seat:1,
    requestedAt:at,completedAt:at,verdict:'CLEAR',findings:''}).run();
  const item=f.root.services.conversations.send({conversation:f.thread.conversation,toKind:'agent',to:'art',
    source:'handoff',sourceId:'review:'+build.id,fromKind:'agent',fromId:'art',words:await sealHandoff(f.key,'Build ended',at,7),onWordKind:'member',onWord:'alice',
    chain:JSON.stringify([f.thread.conversation,build.id]),chainStartedAt:at});
  f.db.update(s.inbox).set({job:'job',state:'taken'}).where(eq(s.inbox.id,item.id)).run();
  drawWake(f.db,at,f.thread.conversation,{event:'ended',mergeTargets:[change+'@'+head],session:build.id,word:'alice',trigger:'watched-'+number},item.id);
  return build.id;
}
