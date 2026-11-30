import { realpathSync, readlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import type { DataDatabase } from '../core/data/database.js';

const markers = new WeakMap<object, string>();
/** Called under the placement write transaction. Acknowledging here proves that an
 * earlier claim committed and that the serving dispatcher understands this drain. */
export function installDraining(db: DataDatabase): boolean {
  if (db.$client.memory) return false;
  let marker = markers.get(db.$client);
  if (!marker) {
    marker = realpathSync(db.$client.name) + '.install-drain';
    markers.set(db.$client, marker);
  }
  let token: string;
  try { token = readlinkSync(marker); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(token)) throw new Error('Invalid install drain marker');
  try { writeFileSync(marker + '.' + token, '', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  // The installer may have retired its marker between our readlink and write.
  // Remove only this token's late acknowledgement. A replacement drain owns its own.
  let current: string | undefined;
  try { current=readlinkSync(marker); }
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(current!==token){
    try { unlinkSync(marker+'.'+token); }
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  return true;
}
