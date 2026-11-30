import {it,expect,vi} from 'vitest';
import {runHouseholdBackup} from './install-merged-build.mjs';

it.each([[{},'art-loom-new-backup.service'],[{LOOM_INSTALL_BACKUP_UNIT:'nightly@house.service'},'nightly@house.service']])('starts and verifies the host-selected backup unit',async(env,expected)=>{
  const run=vi.fn().mockResolvedValueOnce('110').mockResolvedValueOnce('').mockResolvedValueOnce('220').mockResolvedValueOnce('success').mockResolvedValueOnce('0');
  await runHouseholdBackup(run,env);
  expect(run.mock.calls.map(call=>call[1][2])).toEqual(Array(5).fill(expected));
  expect(run.mock.calls[1][1]).toEqual(['--user','start',expected]);
});
it('rejects a unit option or multiple names before starting anything',async()=>{
  const run=vi.fn();
  for(const unit of ['--foo.service','backup.service another.service']){
    await expect(runHouseholdBackup(run,{LOOM_INSTALL_BACKUP_UNIT:unit})).rejects.toThrow('Invalid');
  }
  expect(run).not.toHaveBeenCalled();
});
