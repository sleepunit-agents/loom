import {afterEach,expect,it,vi} from 'vitest';
import {fork} from 'node:child_process';
import {FakeClock} from './core/clock.js';
import {holderChannelPair} from '../test/fixtures/shared-holder.js';
import {startSharedHolder} from './shared-holder-process.js';
vi.mock('node:child_process',()=>({fork:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
it('uses only the fixed package executable and private inherited channel, and joins actual exit after its acknowledgment',async()=>{
 const {parent,child}=holderChannelPair(),clock=new FakeClock();const kill=vi.fn();Object.assign(parent,{kill});vi.mocked(fork).mockReturnValue(parent as unknown as ReturnType<typeof fork>);
 const pending=startSharedHolder('/private/home/secret-holder',clock);child.send({op:'ready',key:Buffer.alloc(32,3)},()=>{});const owner=await pending;
 const [entry,args,options]=vi.mocked(fork).mock.calls[0];expect(String(entry)).toMatch(/\/shared-holder-program\.js$/);expect(args).toEqual(['/private/home/secret-holder']);
 expect(options).toMatchObject({execPath:process.execPath,execArgv:[],env:{},cwd:'/',detached:true,stdio:['ignore','ignore','ignore','ipc'],serialization:'advanced'});
 let requested!:()=>void;const asked=new Promise<void>(yes=>{requested=yes;});child.on('message',(raw:any)=>{expect(raw.op).toBe('close');child.send({op:'result',seq:raw.seq,ok:true,value:null},()=>{child.disconnect();requested();});});
 let closed=false;const closing=owner.close().then(()=>{closed=true;});await asked;expect(closed).toBe(false);expect(kill).not.toHaveBeenCalled();parent.emit('close',0,null);await closing;
 expect(owner.fingerprintKey.every(byte=>byte===0)).toBe(true);await expect(owner.source.read('TOKEN')).rejects.toThrow('unavailable');
});
it('kills and joins the original process after a lost ready deadline without adopting a replacement',async()=>{
 const {parent}=holderChannelPair(),clock=new FakeClock();let killed!:()=>void;const signalled=new Promise<void>(yes=>{killed=yes;});const kill=vi.fn(()=>{parent.disconnect();killed();return true;});Object.assign(parent,{kill});vi.mocked(fork).mockReturnValue(parent as unknown as ReturnType<typeof fork>);
 const pending=startSharedHolder('/private/home/secret-holder',clock),failure=expect(pending).rejects.toThrow('unavailable');clock.advance(5000);await signalled;let settled=false;void pending.catch(()=>{settled=true;});await Promise.resolve();expect(settled).toBe(false);parent.emit('close',null,'SIGKILL');await failure;expect(kill).toHaveBeenCalledWith('SIGKILL');expect(fork).toHaveBeenCalledOnce();
});
it('retires the original owner on an unexpected post-ready exit and refuses IO until a new child may start',async()=>{
 const {parent,child}=holderChannelPair(),clock=new FakeClock();Object.assign(parent,{kill:vi.fn()});vi.mocked(fork).mockReturnValue(parent as unknown as ReturnType<typeof fork>);
 const starting=startSharedHolder('/private/home/secret-holder',clock);child.send({op:'ready',key:Buffer.alloc(32,3)},()=>{});const owner=await starting;
 parent.emit('close',1,null);await expect(owner.source.read('TOKEN')).rejects.toThrow('unavailable');await expect(owner.close()).rejects.toThrow('unavailable');expect(owner.fingerprintKey.every(byte=>byte===0)).toBe(true);expect(fork).toHaveBeenCalledOnce();
});

it.each(['timeout','malformed'] as const)('kills the original post-ready child on %s before another owner close is requested',async reason=>{
 const {parent,child}=holderChannelPair(),clock=new FakeClock(),kill=vi.fn(()=>true);Object.assign(parent,{kill});vi.mocked(fork).mockReturnValue(parent as unknown as ReturnType<typeof fork>);
 const starting=startSharedHolder('/private/home/secret-holder',clock);child.send({op:'ready',key:Buffer.alloc(32,3)},()=>{});const owner=await starting;
 if(reason==='malformed')child.on('message',(raw:{seq:number})=>{child.send({op:'result',seq:raw.seq,ok:true,value:false},()=>{});});
 const read=owner.source.read('TOKEN'),refused=expect(read).rejects.toThrow('unavailable');if(reason==='timeout')clock.advance(5000);await refused;expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');expect(parent.connected).toBe(true);expect(owner.fingerprintKey.some(byte=>byte!==0)).toBe(true);
 let settled=false;const closing=owner.close().finally(()=>{settled=true;}),failed=expect(closing).rejects.toThrow('unavailable');await Promise.resolve();expect(settled).toBe(false);parent.emit('close',null,'SIGKILL');await failed;expect(owner.fingerprintKey.every(byte=>byte===0)).toBe(true);expect(fork).toHaveBeenCalledOnce();
});
it('kills an acknowledged child at the original five-second deadline and still joins OS close before erasing its key',async()=>{
 const {parent,child}=holderChannelPair(),clock=new FakeClock(),kill=vi.fn(()=>true);Object.assign(parent,{kill});vi.mocked(fork).mockReturnValue(parent as unknown as ReturnType<typeof fork>);
 const starting=startSharedHolder('/private/home/secret-holder',clock);child.send({op:'ready',key:Buffer.alloc(32,3)},()=>{});const owner=await starting;let acknowledge!:()=>void;const acknowledged=new Promise<void>(resolve=>{acknowledge=resolve;});
 child.on('message',(raw:{seq:number})=>child.send({op:'result',seq:raw.seq,ok:true,value:null},()=>acknowledge()));
 let settled=false;const closing=owner.close().finally(()=>{settled=true;}),refused=expect(closing).rejects.toThrow('unavailable');await acknowledged;clock.advance(4999);expect(kill).not.toHaveBeenCalled();expect(settled).toBe(false);expect(owner.fingerprintKey.some(byte=>byte!==0)).toBe(true);
 clock.advance(1);expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');expect(parent.connected).toBe(true);expect(settled).toBe(false);expect(owner.fingerprintKey.some(byte=>byte!==0)).toBe(true);child.disconnect();parent.emit('close',null,'SIGKILL');await refused;expect(owner.fingerprintKey.every(byte=>byte===0)).toBe(true);expect(fork).toHaveBeenCalledOnce();
});

/** t-2465: one exchange that outlived its five seconds (an IO stall) retired the holder child, and nothing
 * started another, so every secret read failed until loom itself was restarted. */
it('starts a fresh holder after a read outlives its deadline, so reads come back without restarting loom',async()=>{
 const clock=new FakeClock(),pairs:ReturnType<typeof holderChannelPair>[]=[];
 vi.mocked(fork).mockImplementation((()=>{
  const pair=holderChannelPair();pairs.push(pair);
  Object.assign(pair.parent,{kill:vi.fn(()=>true)});
  // Every child after the first answers its reads.
  if(pairs.length>1)pair.child.on('message',(raw:{seq:number;op:string})=>{if(raw.op==='read')pair.child.send({op:'result',seq:raw.seq,ok:true,value:Buffer.from('value-bytes')},()=>{});});
  queueMicrotask(()=>pair.child.send({op:'ready',key:Buffer.alloc(32,3)},()=>{}));
  return pair.parent as unknown as ReturnType<typeof fork>;
 }) as unknown as typeof fork);
 const owner=await startSharedHolder('/private/home/secret-holder',clock);
 // The first child takes the read and never answers: the stall.
 const stalled=owner.source.read('TOKEN'),refused=expect(stalled).rejects.toThrow('unavailable');
 clock.advance(5000);await refused;
 expect((pairs[0].parent as unknown as {kill:ReturnType<typeof vi.fn>}).kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
 pairs[0].parent.emit('close',null,'SIGKILL');
 // The stall has passed. The next read is served, by a new child, with no restart of loom.
 clock.advance(1000);
 const served=owner.source.read('TOKEN');
 expect(Buffer.from(await served).toString()).toBe('value-bytes');
 expect(fork).toHaveBeenCalledTimes(2);
});
