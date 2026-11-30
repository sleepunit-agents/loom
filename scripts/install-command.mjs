// The install service runs on Linux. A separate process group lets the deadline
// stop helper processes as well as their parent. Commands never receive a shell.
import {spawn} from 'node:child_process';
import {openSync,closeSync} from 'node:fs';
import {basename} from 'node:path';

export function installCommand(file,args,{cwd,env=process.env,timeoutMs=120_000,stdinFile}={}){
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>3_600_000)throw Error('Invalid install command deadline');
  return new Promise((resolve,reject)=>{
    let input;
    let child;
    try{
      if(stdinFile)input=openSync(stdinFile,'r');
      child=spawn(file,args,{cwd,env,detached:true,stdio:[input??'ignore','pipe','ignore']});
    }finally{if(input!==undefined)closeSync(input);}
    let size=0;
    const output=[];
    let uncertain=false;
    const error=()=>Object.assign(Error('Install command '+basename(file)+(uncertain?' has an uncertain outcome':' failed')),{code:uncertain?'INSTALL_UNCERTAIN':'INSTALL_FAILED'});
    const killGroup=()=>{
      if(uncertain)return;
      uncertain=true;
      if(child.pid){
        try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')return reject(error());}
      }
      child.stdout.destroy();
      reject(error());
    };
    const timer=setTimeout(killGroup,timeoutMs);
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if(size>16*1024*1024)killGroup();else output.push(chunk);
    });
    child.once('error',()=>{clearTimeout(timer);reject(error());});
    child.once('close',(code,signal)=>{
      clearTimeout(timer);
      if(uncertain)return;
      // A wrapper can exit while one of its children still owns a live operation.
      // Do not start a rollback on the strength of the wrapper's exit status.
      if(child.pid){
        try{process.kill(-child.pid,0);killGroup();return;}catch(err){if(err.code!=='ESRCH'){killGroup();return;}}
      }
      if(code===0)return resolve(Buffer.concat(output).toString('utf8').trim());
      if(signal||[75,124,137,255].includes(code)){killGroup();return;}
      reject(error());
    });
  });
}
