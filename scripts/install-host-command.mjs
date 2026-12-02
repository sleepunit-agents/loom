import {installCommand} from './install-command.mjs';
import {COMMIT} from '../dist/apps/merge-target.js';

// Each outer deadline includes time for the inner timeout to kill its command
// and send back its status. Staging first checks the checkout and packs the tar.
export function hostTimeouts(action){
  const grace=5;
  const destination=action==='stage'?900:action==='inspect'?30:120;
  const transport=destination+grace+20;
  const checkout=30,archive=900;
  const preparation=action==='stage'?checkout+archive+2*grace:0;
  const engineMs=1000*(preparation+transport+grace+30);
  return {grace,destination,transport,checkout,archive,engineMs};
}

/** Probe each host even when its peer or the household database is unavailable. */
export async function observeInstallHosts(adapter,ids={}) {
  const observed = await Promise.all(['household','one'].map(async host=>{
    try {
      const stdout=await installCommand(adapter,['inspect',host],{timeoutMs:hostTimeouts('inspect').engineMs,env:{...process.env,...ids}});
      const state=JSON.parse(stdout);
      if (typeof state.build==='string' && COMMIT.test(state.build)) {
        return [host,state.servicesActive===true ? state.build : state.build+' selected (running build unverified)'];
      }
    } catch { /* The other host still has an independent observation. */ }
    return [host,'unverified'];
  }));
  return Object.fromEntries(observed);
}
