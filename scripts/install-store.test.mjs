import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {expect,it,vi} from 'vitest';
import {migrationStorePorts,openInstallStore} from './install-store.mjs';
import {processInstall} from './install-watch.mjs';
import {performInstall} from './install-merged-build.mjs';

async function release(root,target,version){
  const path=join(root,'builds',target.slice(0,8));
  await mkdir(path,{recursive:true});
  await writeFile(join(path,'deploy-commit'),target+'\n');
  await writeFile(join(path,'package.json'),'{"type":"module"}');
  for(const dir of ['dist/core/data','dist/core/conversations','scripts'])await mkdir(join(path,dir),{recursive:true});
  await writeFile(join(path,'dist/core/data/database.js'),`
    export const dataSchemaNumber=${version};
    export function recogniseDataSchema(client){client.prepare("SELECT * FROM inbox_v${version}");return ${version};}
    export function dataDatabase(client){return {client,version:${version}};}
  `);
  await writeFile(join(path,'dist/core/conversations/install-watch.js'),`
    export const waitingInstalls=()=>[],installReviewPresent=()=>true,installOwnerPresent=()=>true;
    export function reportInstall({client,version},r,status){if(version!==${version})throw Error('Mismatched database binding');
      client.prepare("INSERT INTO inbox_v${version} VALUES (?)").run(status);}
  `);
  await writeFile(join(path,'scripts/install-migration.mjs'),`
    import {DatabaseSync} from 'node:sqlite';
    export function createMigrationPorts({databasePath}){return {failed(){
      const db=new DatabaseSync(databasePath);try{db.exec("INSERT INTO approvals_v${version} VALUES ('recovery')");}finally{db.close();}
    }};}
  `);
  return path;
}

it.each(['after-quiesce','after-upgrade','installed'])('uses the actual schema for recovery and result delivery (%s)',async phase=>{
  const root=await mkdtemp(join(tmpdir(),'loom-writer-')),state=join(root,'state'),databasePath=join(root,'household.db');
  const old='a'.repeat(40),target='b'.repeat(40),r={id:'test-install',number:2,head:'c'.repeat(40)};
  const client=new Database(databasePath);
  try{
    await mkdir(state);
    const installed=await release(root,old,1);
    const staged=await release(root,target,2);
    await symlink(installed,join(root,'current'));
    client.exec('CREATE TABLE migrations(number INTEGER);INSERT INTO migrations VALUES (1); CREATE TABLE approvals_v1(status); CREATE TABLE inbox_v1(status)');
    const {dev,ino}=statSync(databasePath,{bigint:true});
    const options={state,releaseRoot:root,databasePath,databaseId:dev+':'+ino};
    const openStore=()=>openInstallStore(options);
    const initial=await openStore();
    let active=old,quiesced=false;
    const observe=vi.fn(async()=>({household:active,one:old}));
    const ports=migrationStorePorts(options,{
      cached:()=>null,rehearse:async()=>({from:1,to:2}),authorize:async({reserve})=>{reserve?.();return 'allowed';},
      apply:async()=>{client.exec('BEGIN;INSERT INTO migrations VALUES (2); ALTER TABLE approvals_v1 RENAME TO approvals_v2; ALTER TABLE inbox_v1 RENAME TO inbox_v2;COMMIT');},
      failed(){throw Error('Used original module without selecting schema');},
    });
    try{
      const result=vi.fn(async()=>performInstall({target,checkout:'/unused',prepare:async()=>2,
        validate:async()=>{if(quiesced && phase==='after-quiesce')throw Error('Failure after service stop');},
        stillAuthorized:()=>true,drain:run=>run({beginMutation(){},verified(){}}),mark(){},unmark(){},migration:ports,
        host:{observe,backup(){},stage(){},quiesce(){quiesced=true;},rollback(){},async activate(name){
          if(phase==='after-upgrade')throw Error('Activation failed after SQLite committed');
          if(name==='household'){await rm(join(root,'current'));await symlink(staged,join(root,'current'));}
          active=target;
        },async inspect(){return {household:active,one:active,schema:client.prepare('SELECT MAX(number) FROM migrations').pluck().get()};}},
      }));
      await processInstall(initial.db,r,{state,openStore},async()=>({state:'MERGED',headRefOid:r.head,baseRefName:'next',
        mergedAt:new Date().toISOString(),mergeCommit:{oid:target}}),result,initial.watch);
      expect(result).toHaveBeenCalledOnce();
      expect(observe).toHaveBeenCalledTimes(phase==='installed'?0:1);
      const version=phase==='after-quiesce'?1:2;
      expect(client.prepare('SELECT status FROM inbox_v'+version).pluck().all()).toEqual([phase==='installed'?'installed':'owner-required']);
      expect(client.prepare('SELECT status FROM approvals_v'+version).pluck().all()).toEqual(phase==='installed'?[]:['recovery']);
      // A fresh timer can also recover when activation failed before changing the release pointer.
      const fresh=await openStore();
      try{expect(fresh.db.version).toBe(version);}finally{fresh.close();}
    }finally{initial.close();}
  }finally{client.close();await rm(root,{recursive:true,force:true});}
});
