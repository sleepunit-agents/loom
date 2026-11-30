import {installReview} from '../test/fixtures/install-review.js';
import {eq} from 'drizzle-orm';
import {expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {bodyFixture} from '../test/fixtures/conversation-body.js';
import {processInstall} from '../scripts/install-watch.mjs';
import {performInstall} from '../scripts/install-merged-build.mjs';
import {waitingInstalls} from './core/conversations/install-watch.js';
import {wakeFacts} from './core/conversations/wakes.js';
import {changes,inbox,members,messages} from './core/data/schema.js';

it('installs the reviewed pull’s squash commit once and wakes the asking conversation with both build IDs',async()=>{
  const clean:(()=>void|Promise<void>)[]=[];
  const state=mkdtempSync(join(tmpdir(),'loom-install-watch-'));
  try{
    const f=await bodyFixture(clean);
    const reviewed='a'.repeat(40),squash='b'.repeat(40),prior='c'.repeat(40),changedHead='d'.repeat(40);
    const repository='sleepunit-agents/loom',at=new Date(f.clock.now()).toISOString();
    f.db.update(members).set({role:'owner'}).where(eq(members.id,'alice')).run();
    await f.send('Install both changes when their reviewed heads merge.','ask');
    for(const number of [7,8]){
      f.db.insert(changes).values({id:`github:${repository}#${number}`,repository,number,title:'Install fixture',body:'',
        url:'https://example.invalid/'+number,state:'open',draft:false,authorLogin:'art',project:'pond',agent:'art',
        branch:'build-'+number,headCommit:reviewed,baseBranch:'next',checks:'passing',review:'not_required',mergeable:'yes',
        waitingOn:'agent',openedAt:at,updatedAt:at}).run();
      await installReview(f,number,reviewed);
      const response=await f.call('installAfterMerge',{number,head:reviewed},'request-'+number);
      expect(response.status,await response.clone().text()).toBe(200);
    }
    const pending=waitingInstalls(f.db);
    const approved=pending.find(r=>r.number===7)!,stale=pending.find(r=>r.number===8)!;
    expect(pending).toHaveLength(2);
    const deployed={household:prior,one:prior,schema:1};
    const host={
      inspect:vi.fn(async()=>({...deployed})),backup:vi.fn(),stage:vi.fn(),
      activate:vi.fn(async(name:'household'|'one',target:string)=>{deployed[name]=target;}),
    };
    const install=vi.fn(({target,stillAuthorized}:{target:string;stillAuthorized:()=>boolean})=>performInstall({
      target,stillAuthorized,host,checkout:'/fixture',prepare:()=>1,validate:vi.fn(),mark:vi.fn(),
      drain:async(run:(lease:Record<string,()=>void>)=>Promise<unknown>)=>run({checkDeadline:vi.fn(),beginMutation:vi.fn(),verified:vi.fn()}),migration:{cached:()=>null},
    }));
    let merged=false;
    const pull=async(number:number)=>({
      state:merged?'MERGED':'OPEN',mergedAt:new Date(f.clock.now()+1000).toISOString(),headRefOid:merged && number===8?changedHead:reviewed,baseRefName:'next',mergeCommit:merged?{oid:squash}:null,
    });
    const poll=async()=>{for(const r of waitingInstalls(f.db))await processInstall(f.db,r,{state},pull,install);};
    await poll();await poll();
    expect(install).not.toHaveBeenCalled();expect(waitingInstalls(f.db)).toHaveLength(2);
    merged=true;
    // Activation succeeded, but the write delivering the result could not open its database.
    await expect(processInstall(f.db,approved,{state,openStore:async()=>{throw Error('Wake write interrupted');}},pull,install))
      .rejects.toThrow('Wake write interrupted');
    expect(waitingInstalls(f.db)).toHaveLength(2);
    // A later denial and an unavailable forge cannot change the outcome already recorded.
    const card=f.root.services.approvals.request({kind:'merge',target:'github:'+repository+'#7@'+reviewed,agent:'art',
      member:'alice',project:'pond',actingFor:'alice',conversation:f.thread.conversation,askedFrom:f.thread.conversation,
      what:'Merge reviewed head',why:'Fixture',ask:'Merge?',ifYes:'Merge',ifNo:'Keep open'});
    f.root.services.approvals.deny(card.id,'alice');
    const unavailable=vi.fn(async()=>{throw Error('Forge unavailable');});
    await processInstall(f.db,approved,{state},unavailable,install);
    await processInstall(f.db,approved,{state},unavailable,install);
    expect(unavailable).not.toHaveBeenCalled();
    await poll();
    expect(install).toHaveBeenCalledTimes(1);
    expect(host.activate.mock.calls).toEqual([['household',squash],['one',squash]]);
    expect(host.inspect).toHaveBeenLastCalledWith(true);
    expect(deployed).toEqual({household:squash,one:squash,schema:1});
    expect(waitingInstalls(f.db)).toEqual([]);
    const wakes=f.db.select().from(inbox).where(eq(inbox.sourceId,approved.id)).all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({conversation:f.thread.conversation,onWord:'alice',chain:JSON.stringify([f.thread.conversation])});
    expect(wakes[0].words).toContain('Before: household '+prior+', one '+prior+', schema 1. After: household '+squash+', one '+squash+', schema 1.');
    const marker=f.db.select().from(messages).where(eq(messages.inboxItem,wakes[0].id)).get()!;
    expect(wakeFacts(marker)).toMatchObject({event:'install',number:7,outcome:'installed'});
    const rejected=f.db.select().from(inbox).where(eq(inbox.sourceId,stale.id)).all();
    expect(rejected).toHaveLength(1);expect(rejected[0].words).toContain('reviewed head or base changed');
  }finally{
    for(const close of clean.reverse())await close();
    rmSync(state,{recursive:true,force:true});
  }
});
