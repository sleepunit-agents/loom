// Executed with the running service's Node binary, on that service's host.
// No database, listener, worker or configured adapter is started by the probe.
import {readFileSync, realpathSync, statSync, readdirSync} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const [pid, running, candidate, role, databaseId, programId, homeId] = process.argv.slice(1);
try {
  const processDir = '/proc/' + pid;
  const cwd = realpathSync(join(processDir,'cwd'));
  const argv = readFileSync(join(processDir,'cmdline'),'utf8').split('\0').slice(0,-1);
  const entry = argv[1];
  const entryFile = realpathSync(resolve(cwd,entry));
  const server = entryFile === join(running,'dist/index.js');
  if ((role === 'server') !== server) throw Error();
  if (!server && entryFile !== join(running,'dist/worker.js')) throw Error();
  // An argv path through 'current' follows a later symlink change. Require a
  // pinned entry, the kernel's pinned cwd, or an addon mapped from this release.
  const pinned = isAbsolute(entry) && entry === entryFile;
  const maps = readFileSync(join(processDir,'maps'),'utf8');
  if (!pinned && cwd !== running && !maps.split('\n').some(line => line.includes(' '+running+'/node_modules/') && !line.endsWith(' (deleted)'))) throw Error();
  if (server || candidate) {
    const load = path => import(pathToFileURL(join(candidate || running,path)).href);
    if (server) {
      if (argv[2] !== 'serve') throw Error();
      const {values} = parseArgs({args:argv.slice(3),options:{home:{type:'string'},program:{type:'string'},host:{type:'string'},port:{type:'string'},http:{type:'boolean'},next:{type:'boolean'}}});
      const setting = name => readFileSync(join(processDir,'environ'),'utf8').split('\0').find(item=>item.startsWith(name+'='))?.slice(name.length+1);
      const home = values.home ?? setting('LOOM_HOME') ?? join(setting('HOME'),'.config/loom');
      const program = resolve(cwd,values.program ?? join(home,'program.json'));
      const identity = path => {
        const {dev,ino}=statSync(path,{bigint:true}); return dev+':'+ino;
      };
      if (identity(resolve(cwd,home)) !== homeId || identity(program) !== programId) throw Error();
      const {database} = (await load('dist/shared-startup.js')).readSharedProgram(program);
      if (identity(database) !== databaseId) throw Error();
      // Re-reading program.json alone would follow a changed symlink or an
      // edited DB setting. Verify that this PID still holds the expected file.
      const descriptors = join(processDir,'fd');
      if (!readdirSync(descriptors).some(fd => {
        try { return identity(join(descriptors,fd)) === databaseId; } catch { return false; }
      })) throw Error();
    } else {
      if (argv.length !== 3) throw Error();
      const {workerConfigSchema} = await load('dist/runtime/worker-program.js');
      workerConfigSchema.parse(JSON.parse(readFileSync(resolve(cwd,argv[2]),'utf8')));
    }
  }
} catch {
  process.stderr.write('Cannot verify service release identity or boot configuration.\n');
  process.exitCode = 1;
}
