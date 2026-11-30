import {it,expect,vi} from 'vitest';
import {performInstall} from './install-merged-build.mjs';

const old='a'.repeat(40),target='b'.repeat(40), checkout='/clean/checkout';
function example(schema=1) {
  const before={household:old,one:old,schema:1}, state={...before};
  type Host='household'|'one';
  const events:string[]=[];
  let gated=false;
  const host={
    inspect:vi.fn(async()=>({...state})),
    backup:vi.fn(async()=>{events.push('backup');}),
    activate:vi.fn(async(name:Host,build:string)=>{expect(gated).toBe(true);events.push('install '+name);state[name]=build;if(name==='household')state.schema=schema;}),
    rollback:vi.fn(async(name:Host,build:string)=>{expect(gated).toBe(true);events.push('restore '+name);state[name]=build;}),
  };
  const migration={
    cached:()=>null,
    rehearse:vi.fn(async()=>({from:1,to:schema})),
    authorize:vi.fn(async()=>'allowed'),
    failed:vi.fn(async()=>{}),
  };
  const run=()=>performInstall({target,checkout,host,migration,
    prepare:async()=>{events.push('prepare');return schema;},
    drain:async(install:()=>Promise<unknown>)=>{gated=true;try{return await install();}finally{gated=false;}},
    mark:async()=>{events.push('record');},
  });
  return {old,target,before,state,host,migration,events,run};
}
it('backs up, installs and verifies both hosts inside the drain',async()=>{
  const x=example();expect(await x.run()).toEqual({status:'installed',before:x.before,after:{schema:1,household:target,one:target}});
  expect(x.events).toEqual(['backup','prepare','record','install household','install one']);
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
it('refers a failed migration install to the owner without restoring any code or data',async()=>{
  const x=example(2);x.host.activate.mockRejectedValueOnce(Error('install'));
  expect((await x.run()).status).toBe('owner-required');expect(x.migration.failed).toHaveBeenCalledOnce();expect(x.host.rollback).not.toHaveBeenCalled();
});
it('refuses changed installed state after acquiring the gate',async()=>{
  const x=example();x.host.inspect.mockResolvedValueOnce(x.before).mockResolvedValueOnce(x.before).mockResolvedValueOnce({...x.before,one:'c'.repeat(40)});
  await expect(x.run()).rejects.toThrow('changed');expect(x.host.activate).not.toHaveBeenCalled();
});
it('polls an existing card without repeating the build or backup',async()=>{
  const x=example(2);
  Object.assign(x.migration,{cached:()=>({from:1,to:2})});
  x.migration.authorize.mockResolvedValue('pending');
  expect((await x.run()).status).toBe('pending');expect(x.events).toEqual([]);
});
