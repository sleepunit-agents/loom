import {it,expect,vi} from 'vitest';
import {runHouseholdBackup} from './install-merged-build.mjs';

const completed='ExecMainStartTimestampMonotonic=220\nExecMainExitTimestampMonotonic=350\nExecMainCode=1\nExecMainStatus=0\nMainPID=0\nActiveState=inactive\nSubState=dead\nResult=success';

it.each([[{},'art-loom-new-backup.service'],[{LOOM_INSTALL_BACKUP_UNIT:'nightly@house.service'},'nightly@house.service']])('starts and verifies the host-selected backup unit',async(env,expected)=>{
  const run=vi.fn().mockResolvedValueOnce('110').mockResolvedValueOnce('').mockResolvedValueOnce(completed);
  await runHouseholdBackup(run,env);
  expect(run.mock.calls.map(call=>call[1][2])).toEqual(Array(3).fill(expected));
  expect(run.mock.calls[1][1]).toEqual(['--user','start',expected]);
});
it('rejects a unit option or multiple names before starting anything',async()=>{
  const run=vi.fn();
  for(const unit of ['--foo.service','backup.service another.service']){
    await expect(runHouseholdBackup(run,{LOOM_INSTALL_BACKUP_UNIT:unit})).rejects.toThrow('Invalid');
  }
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ['still running after Type=simple start',completed.replace('MainPID=0','MainPID=234').replace('SubState=dead','SubState=running')],
  ['stale exit from a previous invocation',completed.replace('TimestampMonotonic=350','TimestampMonotonic=170')],
  ['process died by signal',completed.replace('ExecMainCode=1','ExecMainCode=2')],
])('refuses a backup with optimistic result fields but %s',async(_reason,report)=>{
  const run=vi.fn().mockResolvedValueOnce('110').mockResolvedValueOnce('').mockResolvedValueOnce(report);
  await expect(runHouseholdBackup(run,{})).rejects.toThrow('successful household backup');
});
