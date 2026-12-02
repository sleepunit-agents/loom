// The watcher can outlive the server it replaces. Only the schema ledger is read
// before choosing a release. Its own database binding, watch and approval writers
// then handle the whole operation (including their SQL and inbox side effects).
import {readFile,realpath,rename,writeFile} from 'node:fs/promises';
import {closeSync,fsyncSync,openSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openMigrationSource} from './household-migration-rehearsal.mjs';
import {COMMIT} from '../dist/apps/merge-target.js';

async function releaseAt(root,target) {
  if(typeof target!=='string'||!COMMIT.test(target))throw Error('Invalid schema writer release');
  const path=join(await realpath(join(root,'builds')),target.slice(0,8));
  if(await realpath(path)!==path || (await readFile(join(path,'deploy-commit'),'utf8')).trim()!==target)
    throw Error('Schema writer release identity mismatch');
  return path;
}
async function modules(path) {
  const load=file=>import(pathToFileURL(join(path,file)).href);
  const database=await load('dist/core/data/database.js');
  const watch=await load('dist/core/conversations/install-watch.js');
  const migration=await load('scripts/install-migration.mjs');
  if(typeof database.dataDatabase!=='function'||typeof database.recogniseDataSchema!=='function'||
     ['waitingInstalls','installReviewPresent','installOwnerPresent','reportInstall'].some(name=>typeof watch[name]!=='function')||
     typeof migration.createMigrationPorts!=='function')throw Error('Release lacks the install store contract');
  return {path,database,watch,migration};
}

// Persist the verified staged build before a migration can commit. Even if
// activation never moves "current", the next timer can write its recovery wake.
export async function stageInstallWriter({state,releaseRoot},target,schema) {
  const release=await modules(await releaseAt(releaseRoot,target));
  if(release.database.dataSchemaNumber!==schema)throw Error('Staged writer schema differs from the candidate');
  const file=join(state,'schema-writer.json');
  await writeFile(file+'.tmp',JSON.stringify({target,schema}),{mode:0o600,flush:true});
  await rename(file+'.tmp',file);
  const fd=openSync(state,'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}

export async function openInstallStore({databasePath,databaseId,state,releaseRoot}) {
  const client=openMigrationSource(databasePath,{},databaseId);
  try{
    const schema=client.prepare('SELECT max(number) FROM migrations').pluck().get();
    const current=await realpath(join(releaseRoot,'current'));
    const target=(await readFile(join(current,'deploy-commit'),'utf8')).trim();
    if(current!==await releaseAt(releaseRoot,target))throw Error('Invalid selected install release');
    let release=await modules(current);
    if(release.database.dataSchemaNumber!==schema){
      const proof=JSON.parse(await readFile(join(state,'schema-writer.json'),'utf8'));
      if(proof.schema!==schema)throw Error('No staged writer for the live database schema');
      release=await modules(await releaseAt(releaseRoot,proof.target));
    }
    if(release.database.dataSchemaNumber!==schema || release.database.recogniseDataSchema(client)!==schema)
      throw Error('Live database does not match the release schema');
    client.pragma('foreign_keys = ON');
    return {db:release.database.dataDatabase(client),watch:release.watch,migration:release.migration,
      installer:()=>import(pathToFileURL(join(release.path,'scripts/install-merged-build.mjs')).href),close:()=>client.close()};
  }catch(error){client.close();throw error;}
}

export function migrationStorePorts(options,running) {
  return {...running,
    async apply(input){
      await stageInstallWriter(options,input.target,input.evidence.to);
      await running.apply(input);
    },
    async failed(input){
      const store=await openInstallStore(options);
      try{return await store.migration.createMigrationPorts(options).failed(input);}
      finally{store.close();}
    },
  };
}
