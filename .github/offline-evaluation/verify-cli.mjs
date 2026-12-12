import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const tmp = await mkdtemp(join(process.env.RUNNER_TEMP, 'agent-eval-'));
const env = {
  PATH: process.env.PATH, HOME: tmp, CI: '1',
  PROMPTFOO_CONFIG_DIR: join(tmp, 'state'), PROMPTFOO_DISABLE_TELEMETRY: '1',
  PROMPTFOO_DISABLE_UPDATE: '1', PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
  PROMPTFOO_DISABLE_CACHE: '1',
};
const config = join(tmp, 'config.json');
const target = join(tmp, 'cli.json');
const common = ['find_flights','get_weather','book_hotel'];
const trace = names => JSON.stringify({tool_calls: names.map((name, n) => ({id:'call_'+n, type:'function',function:{name,arguments:'{}'}}))});
const tests = [];
function add(label, names, expected, inverse = false, threshold = 0.75) {
  tests.push({vars:{label,recording:trace(names)},assert:[{type: inverse?'not-tool-call-f1':'tool-call-f1', value:expected, threshold}]});
}
const five = [...common,'get_currency','find_taxi'];
const four = five.slice(0,4);
add('extra',five,common);
add('inverse',five,common,true);
add('higher',five,common,false,0.7500000000000001);
add('missing',common,five);
add('balanced',four,[...common,'find_taxi']);
add('exact',common,common,false,1);
await writeFile(config, JSON.stringify({prompts:['{{recording}}'],providers:['echo'],tests}));
const proc=spawn('npm',['run','local','--','eval','-c',config,'--no-cache','--no-write','--no-progress-bar','-o',target],{env,stdio:'inherit'});
const [exit,signal]=await once(proc,'exit');
assert.equal(signal,null);
const {results}=JSON.parse(await readFile(target,'utf8'));
assert.equal(results.results.length,tests.length);
const values={};
for (const row of results.results) {
  const id=row.vars.label;
  const tc=tests.find(t=>t.vars.label===id);
  assert.equal(row.response.output,tc.vars.recording);
  const grade=row.gradingResult?.componentResults?.[0]??row.gradingResult;
  assert.ok(grade?.reason.includes('Tool Call F1'),JSON.stringify(grade));
  console.log('Tool verdict',JSON.stringify({id,success:row.success,score:grade.score,reason:grade.reason}));
  values[id]=[row.success,grade.score];
}
assert.deepEqual(values.exact,[true,1]);
assert.deepEqual(values.balanced,[true,0.75]);
assert.equal(values.higher[0],false);
assert.deepEqual(values.extra,[true,0.75],'3 matches out of 5 calls and 3 expected must meet the 0.75 threshold');
assert.deepEqual(values.missing,values.balanced);
assert.deepEqual(values.inverse,[false,0.75]);
assert.equal(exit,100);
