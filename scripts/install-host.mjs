#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {join, isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';

const exec = promisify(execFile);
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// This program runs with the service account on each machine. Resolve and verify
// the complete release id even though the historical directory names are short.
const hostScript = `
set -euo pipefail
action=$1; root=$2; target=$3; page=$4; shift 4
[[ "$root" == /* ]] || root="$HOME/$root"
builds="$root/builds"
verify_release() {
  [[ -d "$1" && ! -L "$1" && -f "$1/deploy-commit" && "$(cat "$1/deploy-commit")" == "$2" ]]
}
if [[ "$action" == inspect ]]; then
  current=$(realpath -e "$root/current")
  build=$(cat "$current/deploy-commit")
  [[ "$build" =~ ^[0-9a-f]{40}$ && "$current" == "$(realpath -e "$builds")/\${build:0:8}" ]]
  verify_release "$current" "$build"
  active=true
  for unit in "$@"; do systemctl --user is-active --quiet "$unit" || active=false; done
  answers=false
  if [[ -n "$page" ]] && curl --silent --show-error --fail --max-time 8 -o /dev/null "$page"; then answers=true; fi
  printf '{"build":"%s","servicesActive":%s,"pageAnswers":%s}\\n' "$build" "$active" "$answers"
  exit
fi
[[ "$target" =~ ^[0-9a-f]{40}$ ]]
release="$builds/\${target:0:8}"
temp=$(mktemp -d "$builds/.install-XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
if [[ "$action" == install ]]; then
  mkdir "$temp/release"
  tar -xf - -C "$temp/release"
  verify_release "$temp/release" "$target"
  (cd "$temp/release" && node -e "const db = new (require('better-sqlite3'))(':memory:'); db.close()" && test -d dist && test -d house/core)
  if [[ ! -e "$release" && ! -L "$release" ]]; then mv -T "$temp/release" "$release"; fi
fi
verify_release "$release" "$target"
ln -s "$release" "$temp/current"
mv -Tf "$temp/current" "$root/current"
systemctl --user restart "$@"
for ((n=0; n<30; n++)); do
  ready=true
  for unit in "$@"; do systemctl --user is-active --quiet "$unit" || ready=false; done
  if [[ "$ready" == true ]] && { [[ -z "$page" ]] || curl --silent --fail --max-time 2 -o /dev/null "$page"; }; then exit 0; fi
  sleep 1
done
exit 1
`;

function required(env, key) {
  if (!env[key]) throw Error('Missing install host setting ' + key);
  return env[key];
}

export async function installHost([action, host, target = '', checkout], env = process.env) {
  if (!['install','inspect','switch-code'].includes(action) || !['household','one'].includes(host)) throw Error('Invalid host action');
  if (action !== 'inspect' && !/^[0-9a-f]{40}$/.test(target)) throw Error('Expected full build commit');
  const local = host === 'household';
  const root = local ? env.LOOM_INSTALL_HOUSEHOLD_ROOT || '.local/share/loom-new' : required(env,'LOOM_INSTALL_ONE_ROOT');
  const units = (local ? env.LOOM_INSTALL_HOUSEHOLD_UNITS || 'loom-new.service loom-new-worker.service' : required(env,'LOOM_INSTALL_ONE_UNIT')).trim().split(/\s+/);
  if (units.length !== (local ? 2 : 1) || units.some(unit => !/^[a-zA-Z0-9][a-zA-Z0-9@_.-]*\.service$/.test(unit))) throw Error('Expected configured user service units');
  const page = local ? env.LOOM_INSTALL_PAGE_URL || 'http://127.0.0.1:8790/' : '';
  if (local && !['http:', 'https:'].includes(new URL(page).protocol)) throw Error('Invalid household page URL');
  const args = ['-c',hostScript,'loom-install-host',action,root,target,page,...units];
  const file = local ? 'bash' : 'ssh';
  const argv = local ? args : ['-o','BatchMode=yes','one-wsl','bash '+args.map(shellQuote).join(' ')];
  if (action !== 'install') return (await exec(file,argv,{env})).stdout.trim();

  if (!checkout || !isAbsolute(checkout)) throw Error('Expected a prepared checkout');
  if ((await exec('git',['rev-parse','HEAD'],{cwd:checkout,env})).stdout.trim() !== target) throw Error('Prepared checkout differs from target');
  const stage = await mkdtemp(join(tmpdir(),'loom-release-'));
  try {
    await writeFile(join(stage,'deploy-commit'),target+'\n');
    await writeFile(join(stage,'deploy-protocol'),'loom-daemon-v2\n');
    const archive = join(stage,'release.tar');
    await exec('tar',['-cf',archive,'-C',checkout,'dist','assets','house','scripts','src/core/data/shipped-shapes','package.json','package-lock.json','node_modules','-C',stage,'deploy-commit','deploy-protocol'], {env});
    const receiver = spawn(file,argv,{env,stdio:['pipe','inherit','inherit']});
    const finished = proc => new Promise((resolve,reject) => {
      proc.once('error',reject);
      proc.once('close',code => code === 0 ? resolve() : reject(Error('Release transfer failed')));
    });
    try { await Promise.all([finished(receiver),pipeline(createReadStream(archive),receiver.stdin)]); }
    finally { receiver.kill(); }
  } finally { await rm(stage,{recursive:true,force:true}); }
  return '';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await installHost(process.argv.slice(2)));
}
