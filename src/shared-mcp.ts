import {presentedCredential} from './core/data/authentication.js';
import {guardedResponse,isGuardedCommandRead,responseAvailability} from './core/data/guarded-response.js';
/** MCP is an adapter over the canonical shared HTTP operations and query door. */
import {McpServer,WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/server';
import {programToolDefinitions} from './runtime/body-program-tools.js';
import {bodyCommandClient} from './runtime/body-command-client.js';
import {randomUUID} from 'node:crypto';
import {sameRequestOrigin} from './core/data/origin.js';
import {hostServed,requestHostName} from './core/data/served-hosts.js';
import type {Clock} from './core/clock.js';
import {registerNamedTools} from './shared-mcp-named.js';
/** Tools reach the program's own doors through `options.fetch`, in this process. The address is only a base
 * for their paths, so it is a fixed loopback one: the client refuses to hold a credential for a plain-http
 * address that is not this machine, which is what the request's own Host is behind a proxy or on the LAN. */
const IN_PROCESS_ORIGIN='http://127.0.0.1';
export async function sharedMcpRequest(options:{request:Request;clock:Clock;fetch:typeof fetch;valid():boolean;agent?:string;command(name:string,input:unknown,id?:string):Promise<unknown>;publicOrigin?:string;servedHosts?:readonly string[]}){
 const {request}=options;
 if(!hostServed(request,{publicOrigin:options.publicOrigin,hosts:options.servedHosts}))return Response.json({error:`Host not allowed: ${requestHostName(request)}. This door answers on loopback names, on the host of LOOM_PUBLIC_URL and on the names in LOOM_ALLOWED_HOSTS.`},{status:403});
 if(!sameRequestOrigin(request,options.publicOrigin))return Response.json({error:'Cross-origin request refused'},{status:403});
 const token=presentedCredential(request)?.bearer;
 if(!token||!options.valid())return Response.json({error:'Authentication required'},{status:401});
 if(request.method!=='POST')return new Response(null,{status:405,headers:{allow:'POST'}});
 const guards:Array<()=>boolean>=[];
 const guardedFetch:typeof fetch=async(input,init)=>{
  const response=await options.fetch(input,init);
  const path = new URL(input instanceof Request?input.url:String(input)).pathname;
  if(path === '/graphql' || isGuardedCommandRead(path.replace(/^\/api\//, '').replace('/', '.'))){
   const lease=responseAvailability(response);
   if(response.ok&&!lease){await response.body?.cancel();throw Error('Query release guard unavailable');}
   if(lease)guards.push(lease);
  }
  return response;
 };
 const client=bodyCommandClient({url:IN_PROCESS_ORIGIN,token,clock:options.clock,fetch:guardedFetch,signal:request.signal});
 const server=new McpServer({name:'loom',version:'1'}),transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
 for(const [name,description,inputSchema] of programToolDefinitions)server.registerTool(name,{description,inputSchema},async(args:Record<string,unknown>)=>{
  if(!options.valid())return {isError:true,content:[{type:'text' as const,text:'Authentication ended'}]};
  try{
   let value;
   if(name==='loom_query')value=await client.query(programToolDefinitions[2][2].parse(args));
   else if(name==='loom_commands')value=await options.command('runtime.commandCatalog',programToolDefinitions[0][2].parse(args),randomUUID());
   else{const input=programToolDefinitions[1][2].parse(args);value=isGuardedCommandRead(input.operation)?await client.command(input.operation,input.input,input.id):await options.command(input.operation,input.input,input.id);}
   return {content:[{type:'text' as const,text:JSON.stringify(value)}],...(value&&typeof value==='object'&&'ok'in value&&value.ok===false?{isError:true}:{})};
  }catch{return {isError:true,content:[{type:'text' as const,text:'Tool unavailable; outcome may be uncertain'}]};}
 });
 registerNamedTools(server,{agent:options.agent,valid:options.valid,query:input=>client.query(input),command:options.command});
 try{await server.connect(transport);const response=await transport.handleRequest(request),body=await response.text();return guardedResponse(body,{status:response.status,headers:response.headers},()=>options.valid()&&guards.every(guard=>guard()));}
 finally{client.close();await transport.close();await server.close();}
}
