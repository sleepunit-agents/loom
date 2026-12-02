import {afterEach, expect, it} from 'vitest';
import {eq} from 'drizzle-orm';
import {bodyFixture, bodyCredentials, credentialHash} from '../test/fixtures/conversation-body.js';
import {approvalWatchId, approvalHandoffThread, memberChain, triggerChain} from './core/conversations/wakes.js';
import * as s from './core/data/schema.js';

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close(); });

it('wakes the peer that owns the card and shows the marker in the sending member thread', async () => {
  const f = await bodyFixture(clean), {db, root} = f;
  const now = () => new Date(f.clock.now()).toISOString();
  db.update(s.members).set({role:'owner'}).where(eq(s.members.id,'alice')).run();
  db.insert(s.memberAgents).values({member:'alice',agent:'mark'}).run();
  db.insert(s.projectAgents).values({project:'pond',agent:'mark'}).run();
  db.insert(s.agentModels).values({agent:'mark',model:'fixture',position:0}).run();
  db.insert(s.agentRunSettings).values({agent:'mark',houseRepository:'fixture',houseFile:'Housefile',houseBranch:'next',nestedContainers:false,gpu:false}).run();
  await f.send('Have Mark ask for my decision.','start');
  const handed = await f.call('handoff',{agent:'mark',clientId:'pump',label:'Inspect pump',words:'Ask before starting.'},'handoff');
  expect(handed.status,await handed.clone().text()).toBe(200);
  const {conversation, item} = (await handed.json()).value;
  const cv = root.services.conversations.conversation(conversation);
  f.clock.advance(60_000);
  const job = db.select().from(s.jobs).where(eq(s.jobs.conversation,cv.id)).get()!;
  const token = 'body_' + 'd'.repeat(64);
  db.update(s.jobs).set({box:'box',state:'running',heardAt:now()}).where(eq(s.jobs.id,job.id)).run();
  db.insert(s.tokens).values({fingerprint:credentialHash(token),label:'Mark body',kind:'agent',agent:'mark',job:job.id,createdAt:now()}).run();
  const call = (action: string, input: object, bearer: string) => root.http.request('/api/approvals/' + action, {method:'POST',
    headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},body:JSON.stringify({id:action,input})});
  const asked = await call('request',{kind:'command',target:'inspect-pump',what:'Inspect pump',why:'Check it',ask:'Inspect it?',ifYes:'Inspect',ifNo:'Wait'},token);
  expect(asked.status,await asked.clone().text()).toBe(200);
  const id = (await asked.json()).value.id, watch = approvalWatchId(id), chain = triggerChain(db,watch);
  expect(chain?.chain).toEqual([f.thread.conversation,cv.id]);
  expect(approvalHandoffThread(db,cv,chain)?.id).toBe(f.thread.id);
  const original = db.select().from(s.inbox).where(eq(s.inbox.id,item)).get()!;
  // Matching member labels alone cannot route a marker. The parent job and exact brief receipt must agree.
  db.update(s.inbox).set({sourceId:JSON.stringify(['another-job','pump'])}).where(eq(s.inbox.id,item)).run();
  expect(approvalHandoffThread(db,cv,chain)).toBeUndefined();
  db.update(s.inbox).set({sourceId:original.sourceId}).where(eq(s.inbox.id,item)).run();
  const answer = await call('answer',{id,answer:'allow'},bodyCredentials.member);
  expect(answer.status,await answer.clone().text()).toBe(200);
  const mail = db.select().from(s.inbox).where(eq(s.inbox.source,'trigger')).all();
  expect(mail).toHaveLength(1);
  expect(mail[0]).toMatchObject({conversation:cv.id,to:'mark',onWord:'alice'});
  expect(memberChain(db,cv,[mail[0].id])).toEqual(chain);
  const marker = db.select().from(s.messages).where(eq(s.messages.clientId,'wake:' + watch)).get()!;
  expect(marker).toMatchObject({thread:f.thread.id,inboxItem:mail[0].id});
  expect(JSON.parse(marker.tool!)).toMatchObject({event:'approval',approval:id,session:cv.id});
});
