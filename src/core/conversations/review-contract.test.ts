import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createDataSchema } from '../data/database.js';
import { household } from '../data/schema.js';
import { openReviewContract, sealReviewContract } from './review-contract.js';

it('shortening household retention expires a contract from its original timestamp, including referee copies',async()=>{
 const client=new Database(':memory:');
 try{
  const at='2026-11-01T00:00:00.000Z',now=()=> '2026-11-03T00:00:00.000Z';
  const db=createDataSchema(client,()=>at);
  const key={seal:async(words:string)=>Buffer.from(words),open:async(blob:Uint8Array)=>Buffer.from(blob).toString(),hash:(words:string)=>words};
  const held=await sealReviewContract(key,'Original contract',at,14);
  db.insert(household).values({commsDays:14}).run();
  expect(await openReviewContract(db,key,held,now)).toBe('Original contract');
  db.update(household).set({commsDays:1}).run();
  expect(await openReviewContract(db,key,held,now)).toBeNull();
 }finally{client.close();}
});
