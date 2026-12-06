/** The MCP door answers under every name loom is served by, and under no other. */
import {request as httpRequest} from 'node:http';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {sharedUiProgram} from '../test/fixtures/shared-ui-program.js';
import {FakeClock} from './core/clock.js';
import {allowedHosts,hostServed} from './core/data/served-hosts.js';
import * as s from './core/data/schema.js';
import {StartupRefusal} from './core/startup-refusal.js';
vi.mock('./backends/fastembed.js',()=>({FastEmbedProvider:class{readonly dimensions=4;async embed(){return [1,0,0,0];}async embedBatch(texts:string[]){return texts.map(()=>[1,0,0,0]);}}}));

let p:Awaited<ReturnType<typeof sharedUiProgram>>,token:string;
beforeAll(async()=>{
 p=await sharedUiProgram({clock:new FakeClock(Date.now()),env:{LOOM_PUBLIC_URL:'https://loom.example.test',LOOM_ALLOWED_HOSTS:'192.0.2.30, Loom.Tailnet.Example'},
  seed(db,now){db.insert(s.members).values({id:'alice',role:'owner',joinedAt:now()}).run();db.insert(s.agents).values({id:'art',about:'',markBg:'',markFg:'',faceShape:'pebble',faceEyes:'dot'}).run();db.insert(s.memberAgents).values({member:'alice',agent:'art'}).run();}});
 token=p.composition.writes.run(()=>p.composition.services.signin.issue({kind:'agent',agent:'art',label:'Fictional host names'})).value.token;
});
afterAll(()=>p?.close());

const headers=(bearer?:string)=>({...(bearer?{authorization:'Bearer '+bearer}:{}),'x-loom-agent':'art','content-type':'application/json',accept:'application/json, text/event-stream'});
const initialize=JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fictional-host-check',version:'1'}}});
const identity=JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'loom_query',arguments:{query:'{memoryIdentity(agent:"art"){creed}}'}}});
/** What the HTTP listener hands the door for a request whose Host header is `host`. */
const ask=(host:string,body=initialize,bearer:string|null=token)=>p.composition.http.request(`http://${host}/mcp`,{method:'POST',headers:headers(bearer??undefined),body});
/** The same over the real listener, with the Host header a proxy or a LAN client would send. */
const overSocket=(host:string)=>new Promise<{status:number;body:string}>((resolve,reject)=>{
 const url=new URL(p.url),call=httpRequest({host:url.hostname,port:url.port,path:'/mcp',method:'POST',headers:{...headers(token),host}},response=>{
  const chunks:Buffer[]=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode!,body:Buffer.concat(chunks).toString()}));});
 call.on('error',reject);call.end(initialize);
});

it.each(['127.0.0.1:8790','localhost:8790','[::1]:8790','localhost'])('answers on the loopback name %s',async host=>{
 expect((await ask(host)).status).toBe(200);
});
it('answers on the host of LOOM_PUBLIC_URL, behind a proxy that ends TLS, and its tools work there',async()=>{
 expect((await ask('loom.example.test')).status).toBe(200);
 const called=await ask('loom.example.test',identity);expect(called.status).toBe(200);
 const result=(await called.json()).result;expect(result.isError).not.toBe(true);expect(JSON.parse(result.content[0].text)).toMatchObject({data:{memoryIdentity:expect.anything()}});
});
it.each(['192.0.2.30:8790','loom.tailnet.example:8790','LOOM.TAILNET.EXAMPLE'])('answers on the configured name %s',async host=>{
 expect((await ask(host)).status).toBe(200);
});
it('answers over the real listener for a configured Host header and refuses an unknown one',async()=>{
 expect((await overSocket('192.0.2.30:8790')).status).toBe(200);
 expect((await overSocket('loom.example.test')).status).toBe(200);
 const refused=await overSocket('evil.example');expect(refused.status).toBe(403);expect(JSON.parse(refused.body).error).toContain('evil.example');
});
it.each(['evil.example','evil.example:8790','loom.example.test.evil.example','192.0.2.31:8790','localhost.evil.example'])('refuses the unknown Host %s with a clear 403',async host=>{
 const refused=await ask(host);expect(refused.status).toBe(403);
 expect(await refused.json()).toEqual({error:`Host not allowed: ${new URL('http://'+host).hostname}. This door answers on loopback names, on the host of LOOM_PUBLIC_URL and on the names in LOOM_ALLOWED_HOSTS.`});
});
it('still requires a credential on a served name, and an unknown Host is refused with or without one',async()=>{
 for(const host of ['127.0.0.1:8790','loom.example.test','192.0.2.30:8790']){
  expect((await ask(host,initialize,null)).status).toBe(401);expect((await ask(host,initialize,'not-a-token')).status).toBe(401);
 }
 expect((await ask('evil.example',initialize,null)).status).toBe(403);
});
it('refuses to start on a configured name that is not a host name',async()=>{
 const starting=sharedUiProgram({clock:new FakeClock(Date.now()),env:{LOOM_ALLOWED_HOSTS:'192.0.2.30:8790'},seed(db,now){db.insert(s.members).values({id:'alice',role:'owner',joinedAt:now()}).run();}});
 await expect(starting).rejects.toThrow(StartupRefusal);await expect(starting).rejects.toThrow('LOOM_ALLOWED_HOSTS: "192.0.2.30:8790" is not a host name or address');
});
it('reads the configured names strictly',()=>{
 expect(allowedHosts({})).toEqual([]);
 expect(allowedHosts({LOOM_ALLOWED_HOSTS:' 192.0.2.30,Loom.Tailnet.Example  [::1] '})).toEqual(['192.0.2.30','loom.tailnet.example','[::1]']);
 for(const bad of ['http://loom.example','loom.example:8790','loom.example/path','*','user@loom.example','*.example'])expect(()=>allowedHosts({LOOM_ALLOWED_HOSTS:bad}),bad).toThrow('LOOM_ALLOWED_HOSTS');
 const at=(host:string)=>new Request(`http://${host}/mcp`);
 expect(hostServed(at('localhost:1'),{})).toBe(true);
 expect(hostServed(at('loom.example.test'),{})).toBe(false);
 expect(hostServed(at('loom.example.test'),{publicOrigin:'https://loom.example.test'})).toBe(true);
 expect(hostServed(at('192.0.2.30:8790'),{hosts:['192.0.2.30']})).toBe(true);
});
