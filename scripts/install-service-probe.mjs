// Executed with the running service's Node binary, on that service's host.
// No database, listener, worker or configured adapter is started by the probe.
import {readFileSync, realpathSync, statSync, readdirSync, lstatSync} from 'node:fs';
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
      if (statSync(processDir).uid !== process.getuid() || argv[2].startsWith('--')) throw Error();
      // Relative config and token paths use the service working directory. When
      // the unit runs inside its selected release, predict its new physical cwd.
      const nextCwd = cwd === running || cwd.startsWith(running+'/') ? candidate + cwd.slice(running.length) : cwd;
      process.chdir(nextCwd);
      const environment = readFileSync(join(processDir,'environ'),'utf8').split('\0');
      for (const key of ['HOME','TMPDIR','PATH']) {
        const setting = environment.find(line=>line.startsWith(key+'='));
        if (setting) process.env[key] = setting.slice(key.length+1);
        else delete process.env[key];
      }
      const {workerProgram,workerConfigSchema} = await load('dist/runtime/worker-program.js');
      const {httpWorkerControl,workerMachineReads} = await load('dist/runtime/worker-http.js');
      const configFile = argv[2];
      const read = async path => readFileSync(path,'utf8');
      const config = workerConfigSchema.parse(JSON.parse(await read(configFile)));
      // Exercise this release's real startup, through its mode, legacy-key,
      // token and remote-address checks. Stop at the injected first control
      // port, before a heartbeat, request, engine connection or work claim.
      const boundary = new Error('Validated worker setup');
      let reachedControl = false;
      const stopAfter = factory => remote => {
        factory(remote);
        reachedControl = true;
        throw boundary;
      };
      await workerProgram({args:[configFile],read,on(){},off(){},error(){},
        control:stopAfter(httpWorkerControl),readRemote:stopAfter(workerMachineReads)});
      if (!reachedControl) throw Error();
      if (!config.reportOnly) {
        const {containerWorkerExecutor} = await load('dist/runtime/worker-container.js');
        const {defaultWorkerState} = await load('dist/runtime/worker-left.js');
        // The container executor checks mounts, socket, program, git and core
        // before the first mutable action, opening its worker state directory.
        try {
          containerWorkerExecutor({...config,configFile,state:config.state ?? defaultWorkerState(config.box)},
            {left(state){
              // The active worker owns the state lock. Match workerLeft's
              // existing-directory checks without taking or replacing it.
              try {
                const stat=lstatSync(state);
                if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error();
              } catch (error) { if (error.code !== 'ENOENT') throw error; }
              throw boundary;
            }});
          throw Error();
        } catch (error) { if (error !== boundary) throw error; }
      }
    }
  }
} catch {
  process.stderr.write('Cannot verify service release identity or boot configuration.\n');
  process.exitCode = 1;
}
