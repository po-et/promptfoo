import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const home=await mkdtemp(join(process.env.RUNNER_TEMP,'pass-rate-'));
const env={HOME:home,PATH:process.env.PATH,CI:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',PROMPTFOO_CONFIG_DIR:join(home,'state'),PROMPTFOO_DISABLE_CACHE:'1'};
const cases=[[119,125,'95.2',100],[29,50,'58',42],[119,125,'95.20000000000002',42],[118,125,'95.2',100],[120,125,'95.2',100]];
const misses=[];
for(const [index,[successes,total,threshold,fail]] of cases.entries()){
  const [whole,frac='']=threshold.split('.');
  const expected=BigInt(successes)*100n*10n**BigInt(frac.length)>=BigInt(total)*BigInt(whole+frac)?0:fail;
  const cfg=join(home,'cases'+index+'.json'),report=join(home,'results'+index+'.json');
  const config={providers:['echo'],prompts:['{{label}}'],tests:Array.from({length:total},(_,i)=>({vars:{label:'row'+i},assert:[{type:'equals',value:i<successes?'row'+i:'wrong'}]}))};
  await writeFile(cfg,JSON.stringify(config));
  const child=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-write','--no-progress-bar','-j','4','-o',report],{env:{...env,NO_COLOR:'1',PROMPTFOO_PASS_RATE_THRESHOLD:threshold,...fail!==100?{PROMPTFOO_FAILED_TEST_EXIT_CODE:String(fail)}:{}},stdio:['ignore','pipe','pipe'],timeout:120000});
  let out='';
  child.stdout.on('data',b=>out+=b);
  child.stderr.on('data',b=>out+=b);
  const [code,signal]=await once(child,'close');
  assert.equal(signal,null);
  if(code!==0 && code!==fail)console.log(out.slice(-1100));
  const rows=JSON.parse(await readFile(report,'utf8')).results.results;
  assert.equal(rows.length,total);
  assert.equal(rows.filter(r=>r.success===true).length,successes);
  assert.equal(rows.filter(r=>r.success===false).length,total-successes);
  const why=out.replace(/\x1b\[[0-9;]*m/g,'').split(/\r?\n/).find(s=>s.includes('is below the threshold'))?.trim().slice(0,170);
  console.log('RATE_PROBE '+JSON.stringify({successes,total,threshold,expected,code,why}));
  if(expected!==code)misses.push(index);
}
assert.deepEqual(misses,[]);
