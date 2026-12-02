import {realpathSync} from 'node:fs';

// The service invokes the entry through the mutable "current" release symlink.
// Node resolves the module's filename before evaluation but preserves argv[1].
export function installEntry(filename) {
  try{return !!process.argv[1] && realpathSync(process.argv[1])===filename;}
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}
