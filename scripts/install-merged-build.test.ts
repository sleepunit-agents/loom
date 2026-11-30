import {it,expect,vi} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performInstall,validateTargetProgram} from './install-merged-build.mjs';

const old='a'.repeat(40),target='b'.repeat(40), checkout='/clean/checkout';
function example(schema=1) {
  const before={household:old,one:old,schema:1}, state={...before};
  type Host='household'|'one';
  const events:string[]=[];
  let gated=false;
  const lease={checkDeadline:vi.fn(),beginMutation:vi.fn(),verified:vi.fn()};
  const host={
    quiesce:vi.fn(),
    observe:vi.fn(async():Promise<{household:string;one:string}>=>({household:state.household,one:state.one})),
    inspect:vi.fn(async()=>({...state})),
    backup:vi.fn(async()=>{events.push('backup');}),
    stage:vi.fn(async(name:Host)=>{expect(gated).toBe(false);events.push('stage '+name);}),
    activate:vi.fn(async(name:Host,build:string)=>{expect(gated).toBe(true);events.push('install '+name);state[name]=build;if(name==='household')state.schema=schema;}),
    rollback:vi.fn(async(name:Host,build:string)=>{expect(gated).toBe(true);events.push('restore '+name);state[name]=build;}),
  };
  const migration={
    cached:()=>null,
    apply:vi.fn(),
    rehearse:vi.fn(async()=>({from:1,to:schema})),
    authorize:vi.fn(async({reserve}:{reserve?:()=>void})=>{if(reserve){reserve();events.push('spend');}return 'allowed';}),
    failed:vi.fn(async()=>{}),
  };
  const stillAuthorized=vi.fn(()=>true),validate=vi.fn(async()=>{});
  const run=()=>performInstall({target,checkout,host,migration,validate,stillAuthorized,
    prepare:async()=>{events.push('prepare');return schema;},
    drain:async(install:(l:typeof lease)=>Promise<unknown>)=>{gated=true;try{return await install(lease);}finally{gated=false;}},
    mark:()=>{events.push('record');},unmark:()=>{events.push('unmark');},
  });
  return {old,target,before,state,host,migration,events,run,stillAuthorized,validate,lease};
}
it('backs up, installs and verifies both hosts inside the drain',async()=>{
  const x=example();expect(await x.run()).toEqual({status:'installed',before:x.before,after:{schema:1,household:target,one:target}});
  expect(x.events).toEqual(['backup','prepare','stage household','stage one','record','install household','install one']);
  expect(x.migration.rehearse).not.toHaveBeenCalled();
});
it('restores both prior code builds after a partial switch and verifies the result',async()=>{
  const x=example();
  x.host.activate.mockImplementationOnce(async()=>{x.state.household=target;}).mockImplementationOnce(async()=>{x.state.one=target;throw Error('worker unhealthy');});
  expect(await x.run()).toEqual({status:'rolled-back',before:x.before,after:x.before});
  expect(x.events.slice(-2)).toEqual(['restore one','restore household']);
});
it('stops a failed backup or rehearsal before draining',async()=>{
  const x=example(2);x.host.backup.mockRejectedValueOnce(Error('backup'));
  await expect(x.run()).rejects.toThrow('backup');
  x.migration.rehearse.mockRejectedValueOnce(Error('rehearsal'));
  await expect(x.run()).rejects.toThrow('rehearsal');expect(x.host.activate).not.toHaveBeenCalled();expect(x.migration.authorize).not.toHaveBeenCalled();
});
it.each(['pending','denied'])('leaves both builds alone when migration approval is %s',async decision=>{
  const x=example(2);x.migration.authorize.mockResolvedValue(decision);
  expect(await x.run()).toEqual({status:decision,before:x.before,after:x.before});
  expect(x.host.activate).not.toHaveBeenCalled();
});
it('restarts an unchanged household after a failed migration and refers recovery to the owner',async()=>{
  const x=example(2);x.host.activate.mockRejectedValueOnce(Error('install'));
  expect((await x.run()).status).toBe('owner-required');expect(x.migration.failed).toHaveBeenCalledOnce();expect(x.host.rollback).toHaveBeenCalledExactlyOnceWith('household',old);
});
it('refuses changed installed state after acquiring the gate',async()=>{
  const x=example();x.host.inspect.mockResolvedValueOnce(x.before).mockResolvedValueOnce({...x.before,one:'c'.repeat(40)});
  await expect(x.run()).rejects.toThrow('changed');expect(x.host.activate).not.toHaveBeenCalled();
});
it('polls an existing card without repeating the build or backup',async()=>{
  const x=example(2);
  Object.assign(x.migration,{cached:()=>({from:1,to:2})});
  x.migration.authorize.mockResolvedValue('pending');
  expect((await x.run()).status).toBe('pending');expect(x.events).toEqual([]);
});

it.each([1,2])('rechecks the watch and owner immediately before switching schema %s',async schema=>{
  const x=example(schema);
  x.stillAuthorized.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect((await x.run()).status).toBe('stopped');expect(x.host.activate).not.toHaveBeenCalled();
});
it('reads the candidate program schema again under the drain before opening a service',async()=>{
  const x=example();
  x.validate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('Candidate refused the current program'));
  await expect(x.run()).rejects.toThrow('Candidate refused');
  expect(x.host.activate).not.toHaveBeenCalled();
});
it('validates the installed program file with the selected build and rejects a database path change',async()=>{
  const home=mkdtempSync(join(tmpdir(),'candidate-program-'));
  try {
    mkdirSync(join(home,'dist'));
    writeFileSync(join(home,'dist','shared-startup.js'), `import {readFileSync} from 'node:fs';
      export function validateSharedHome({home}){
        const config=JSON.parse(readFileSync(home+'/program.json'));
        if(config.format!==2)throw Error('Unsupported candidate setting');
        return {program:config};
      }`);
    const config=join(home,'program.json');
    writeFileSync(config,JSON.stringify({database:'/db',format:1}));
    await expect(validateTargetProgram(home,home,'/db')).rejects.toThrow('Unsupported candidate setting');
    writeFileSync(config,JSON.stringify({database:'/elsewhere',format:2}));
    await expect(validateTargetProgram(home,home,'/db')).rejects.toThrow('database changed');
    writeFileSync(config,JSON.stringify({database:'/db',format:2}));
    await expect(validateTargetProgram(home,home,'/db')).resolves.toBeUndefined();
  }finally{rmSync(home,{recursive:true,force:true});}
});

it('keeps both hosts running their previous builds when worker staging fails',async()=>{
  const x=example();x.host.stage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('stage'));
  await expect(x.run()).rejects.toThrow('stage');
  expect(x.host.activate).not.toHaveBeenCalled();expect(x.host.rollback).not.toHaveBeenCalled();
});

it('keeps admission closed if a migration fails or code rollback cannot be verified',async()=>{
  const migrated=example(2);
  migrated.host.activate.mockRejectedValueOnce(Error('failure'));
  expect((await migrated.run()).status).toBe('owner-required');
  expect(migrated.lease.beginMutation).toHaveBeenCalledOnce();
  expect(migrated.lease.verified).not.toHaveBeenCalled();
  const code=example();code.host.activate.mockRejectedValueOnce(Error('failure'));
  code.host.rollback.mockRejectedValueOnce(Error('rollback failed'));
  expect(await code.run()).toMatchObject({status:'owner-required',recovery:{household:'rollback failed',one:'unchanged'}});
  expect(code.lease.beginMutation).toHaveBeenCalledOnce();
  expect(code.lease.verified).not.toHaveBeenCalled();
});

it('reserves the drain and persists intent before spending the migration Allow',async()=>{
  const x=example(2);
  x.lease.beginMutation.mockImplementation(()=>{throw Error('Deadline elapsed');});
  await expect(x.run()).rejects.toThrow('Deadline elapsed');
  expect(x.events).not.toContain('record');expect(x.events).not.toContain('spend');
  expect(x.host.quiesce).not.toHaveBeenCalled();
});
it('never issues a competing rollback after a lost activation response',async()=>{
  const x=example();
  x.host.activate.mockRejectedValueOnce(Object.assign(Error('transport lost'),{code:'INSTALL_UNCERTAIN'}));
  expect((await x.run()).status).toBe('owner-required');
  expect(x.host.rollback).not.toHaveBeenCalled();expect(x.lease.verified).not.toHaveBeenCalled();
});

it.each(['activation','rollback'])('restores the household independently of an uncertain worker %s',async phase=>{
  const x=example(),lost=Object.assign(Error('lost worker response'),{code:'INSTALL_UNCERTAIN'});
  x.host.activate.mockImplementation(async(name,build)=>{
    x.state[name]=build;
    if(name==='one')throw phase==='activation'?lost:Error('worker failed verification');
  });
  x.host.rollback.mockImplementation(async(name,build)=>{
    if(name==='one')throw lost;
    x.state[name]=build;
  });
  const result=await x.run();
  expect(result).toMatchObject({status:'owner-required',recovery:{household:'rollback completed',one:phase+' uncertain'}});
  expect(x.host.rollback.mock.calls.map(([name])=>name)).toEqual(phase==='rollback'?['one','household']:['household']);
  expect(x.state.household).toBe(old);expect(x.state.one).toBe(target);
  expect(x.lease.verified).not.toHaveBeenCalled();
});

it('reports independent host observations when verification of the completed code rollback fails',async()=>{
  const x=example();
  x.host.activate.mockRejectedValueOnce(Error('bad release'));
  x.host.inspect.mockResolvedValueOnce(x.before).mockResolvedValueOnce(x.before).mockRejectedValueOnce(Error('household health unavailable'));
  x.host.observe.mockResolvedValueOnce({household:'unverified',one:old});
  expect(await x.run()).toMatchObject({status:'owner-required',after:{household:'unverified',one:old},recovery:{household:'rollback completed, verification failed'}});
  expect(x.lease.verified).not.toHaveBeenCalled();
});

it('releases admission and removes the reservation if the migration Allow spend throws before host changes',async()=>{
  const x=example(2);
  x.migration.authorize.mockImplementation(async({reserve})=>{
    if(reserve){reserve();throw Error('Approval transaction rolled back');}
    return 'allowed';
  });
  await expect(x.run()).rejects.toThrow('Approval transaction rolled back');
  expect(x.events.slice(-2)).toEqual(['record','unmark']);
  expect(x.lease.beginMutation).toHaveBeenCalledOnce();
  expect(x.lease.verified).toHaveBeenCalledOnce();
  expect(x.host.quiesce).not.toHaveBeenCalled();
  expect(x.host.activate).not.toHaveBeenCalled();
  expect(x.migration.apply).not.toHaveBeenCalled();
});
