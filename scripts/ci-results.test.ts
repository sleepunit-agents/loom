import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {ciPassed,type CiResults} from './ci-results.js';
const passing:CiResults={test:'success',package:'success',walkthrough:'success',required:true};
const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
const browser=readFileSync(new URL('../.github/workflows/rebuild-walkthrough.yml',import.meta.url),'utf8');
it.each(['failure','cancelled','skipped',undefined])('a %s built walkthrough cannot pass next CI results',walkthrough=>{
 expect(ciPassed({...passing,walkthrough})).toBe(false);
});
it('requires tests and packaging, refuses missing scope/results, and preserves intentional non-next skips',()=>{
 expect(ciPassed(passing)).toBe(true);
 for(const field of ['test','package','required'])expect(ciPassed({...passing,[field]:undefined})).toBe(false);
 expect(ciPassed({...passing,test:'failure'})).toBe(false);
 expect(ciPassed({...passing,package:'cancelled'})).toBe(false);
 expect(ciPassed({...passing,required:false,walkthrough:'skipped'})).toBe(true);
 expect(ciPassed({...passing,required:false,walkthrough:'failure'})).toBe(false);
});
const indent=(line:string)=>line.length-line.trimStart().length;
function blockAt(lines:string[],start:number):string[]{
 let end=start+1;
 for(;end<lines.length;end++){
  if(!lines[end].trim()||lines[end].trimStart().startsWith('#'))continue;
  if(indent(lines[end])<=indent(lines[start]))break;
 }
 return lines.slice(start,end);
}
function block(text:string,header:string):string{
 const lines=text.split('\n'),start=lines.indexOf(header);
 if(start<0)throw Error('Workflow block missing: '+header);
 return blockAt(lines,start).join('\n');
}
it('wires the hosted browser into the required result with the exact next scope and no path filters',()=>{
 // The browser suites are behind one switch while the web app waits its turn; with it on, the scope is next, exactly.
 const scope="vars.LOOM_BROWSER_TESTS == 'on' && (github.base_ref == 'next' || github.ref == 'refs/heads/next')";
 const call=block(ci,'  walkthrough:');
 const results=block(ci,'  results:');
 const gate=block(ci,'      - name: Require every shard, deploy build and next walkthrough to pass');
 expect(results).toContain('needs: [test, package, walkthrough]');
 expect(call).toContain('uses: ./.github/workflows/rebuild-walkthrough.yml');
 expect(call).toContain('if: '+scope);
 expect(gate).toContain('WALKTHROUGH_RESULT: ${{ needs.walkthrough.result }}');
 expect(gate).toContain('REBUILD_REQUIRED: ${{ '+scope+' }}');
 expect(gate).toMatch(/^        run: node scripts\/ci-results.ts$/m);
 expect(gate).not.toContain('continue-on-error');
 expect(browser).toContain('workflow_call:');
 expect(browser).toContain('runs-on: ubuntu-latest');
 for(const workflow of [ci,browser])expect(workflow).not.toMatch(/^\s+paths(?:-ignore)?:/m);
});
it('uses a fresh report and fails empty/failed suites in the actual proof step',()=>{
 // The desktop walkthrough went with the desktop page (t-2428); the proof is the browser project, the boards suites.
 const proof=block(browser,'      - name: The boards page in a real browser');
 const lines=proof.split('\n').map(line=>line.trim());
 const executable=lines.indexOf('test -x "$LOOM_TEST_CHROME"');
 const fresh=lines.indexOf('test ! -e "$report"');
 const run=lines.findIndex(line=>line.startsWith('nice -n 19 npx vitest run --project browser ')&&line.includes('--outputFile.json="$report"'));
 const passes=lines.findIndex(line=>line.startsWith('node -e ')&&line.includes('!r.numPassedTests')&&line.includes('r.numFailedTests')&&line.endsWith('"$report"'));
 expect(executable).toBeGreaterThan(0);
 expect(fresh).toBeGreaterThan(executable);
 expect(run).toBeGreaterThan(fresh);
 expect(passes).toBeGreaterThan(run);
 expect(lines).toContain('set -euo pipefail');
 expect(proof).toContain("LOOM_BROWSER_TESTS: 'on'");
 expect(proof).not.toMatch(/continue-on-error|^\s+if:/m);
 expect(browser).not.toMatch(/^\s*continue-on-error:/m);
 expect(block(ci,'  walkthrough:')).not.toMatch(/^\s*continue-on-error:/m);
 // It names no suite file: every file it ran (src/ui/rebuild-walkthrough, account-next, programme-home) is gone.
 expect(browser).not.toMatch(/src\/ui\/[\w-]+\.integration\.test\.ts/);
});
it('gates the walkthrough on LOOM_BROWSER_TESTS from both entry points: a manual run and CI\'s call',()=>{
 // Off means off: the owner's switch holds for a dispatch too (review of #2432, round 2).
 expect(browser).toMatch(/^  workflow_dispatch:$/m);
 expect(block(browser,'  walkthrough:')).toContain("if: vars.LOOM_BROWSER_TESTS == 'on'");
 expect(block(ci,'  walkthrough:')).toContain("if: vars.LOOM_BROWSER_TESTS == 'on'");
});
it('fails the nightly browser run unless its report shows passes and no failure',()=>{
 const nightly=readFileSync(new URL('../.github/workflows/browser-nightly.yml',import.meta.url),'utf8');
 const lines=block(nightly,'      - name: Browser project').split('\n').map(line=>line.trim());
 const run=lines.findIndex(line=>line.startsWith('npx vitest run --project browser ')&&line.includes('--outputFile.json="$report"'));
 const passes=lines.findIndex(line=>line.startsWith('node -e ')&&line.includes('!r.numPassedTests')&&line.includes('r.numFailedTests')&&line.endsWith('"$report"'));
 expect(lines).toContain('set -euo pipefail');
 expect(lines.indexOf('test ! -e "$report"')).toBeGreaterThan(0);
 expect(run).toBeGreaterThan(lines.indexOf('test ! -e "$report"'));
 expect(passes).toBeGreaterThan(run);
});
it('leaves cancellation with the caller instead of taking a second reusable-workflow lock',()=>{
 expect(browser).not.toMatch(/^\s*concurrency:/m);
 expect(block(ci,'concurrency:')).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
});
it('keeps explicit global and job permissions limited to read-only contents',()=>{
 for(const text of [ci,browser]){
  const lines=text.split('\n');
  let global=false;
  for(let i=0;i<lines.length;i++){
   if(!/^\s*["']?permissions["']?:/.test(lines[i]))continue;
   expect(lines[i].trim()).toBe('permissions:');
   if(indent(lines[i])===0)global=true;
   const children=blockAt(lines,i).slice(1).filter(line=>!line.trimStart().startsWith('#')).map(line=>line.replace(/\s+#.*$/,'').trim()).filter(Boolean);
   expect(children).toEqual(['contents: read']);
  }
  expect(global).toBe(true);
 }
});
