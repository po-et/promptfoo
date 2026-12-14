import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const home=await mkdtemp(join(process.env.RUNNER_TEMP,'summary-'));
const env={HOME:home,PATH:process.env.PATH,CI:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',PROMPTFOO_CONFIG_DIR:join(home,'state'),PROMPTFOO_DISABLE_CACHE:'1'};
const reference='City officials reopened the central railway station on Monday after engineers completed safety inspections and confirmed that all passenger platforms were ready for regular service again';
const long='City officials reopened the central railway station on Monday after engineers completed safety inspections and confirmed that all passenger platforms were safe to use following several weeks of repair work';
const short='City officials reopened the central railway station on Monday after engineers completed safety inspections and cleared all platforms for safe public use';
const cases=[];
function test(label,output,value,expected,threshold,inverse=false){
  // Independent multiset match for these punctuation-free, ASCII fixtures.
  const rest=value.toLowerCase().split(' ');
  const tokens=output.toLowerCase().split(' ');
  const total=rest.length+tokens.length;
  let matched=0;
  for(const word of tokens){
    const i=rest.indexOf(word);
    if(i!==-1){rest.splice(i,1);matched++;}
  }
  assert.equal(2*matched/total,expected);
  cases.push({label,output,value,expected,threshold,inverse,matched,total});
}
test('long',long,reference,0.75);
test('short',short,reference,0.75);
test('inverse',long,reference,0.75,undefined,true);
test('stricter',short,reference,0.75,0.7500000000000001);
test('manual','a red train arrives before noon today','red train arrives at midnight',0.5,0.5);
test('control','red train arrives','red train arrives',1);
test('clipped','cat cat','cat dog',0.5);
test('disjoint','cat','dog',0);
const tests=cases.map(({label,output,value,threshold,inverse})=>({vars:{label,summary:output},assert:[{type:inverse?'not-rouge-n':'rouge-n',value,threshold}]}));
const cfg=join(home,'cases.json'), report=join(home,'report.json');
await writeFile(cfg,JSON.stringify({providers:['echo'],prompts:['{{summary}}'],tests}));
const command=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-write','--no-progress-bar','-o',report],{stdio:'inherit',env});
const [exit,signal]=await once(command,'exit');
assert.equal(signal,null);
const rows=JSON.parse(await readFile(report,'utf8')).results.results;
assert.equal(rows.length,cases.length);
const failed=[];
for(const t of cases){
  const row=rows.find(r=>r.vars.label===t.label);
  assert.equal(row.response.output,t.output);
  const verdict=row.gradingResult.componentResults[0];
  assert.ok(verdict.reason.includes('ROUGE-N')||verdict.reason==='Assertion passed');
  const pass=(t.expected >= (t.threshold??0.75))!==t.inverse;
  const score=t.inverse ? 1-t.expected:t.expected;
  console.log('Summary verdict',JSON.stringify({label:t.label,matched:t.matched,total:t.total,score,pass,actualScore:verdict.score,actualPass:row.success,reason:verdict.reason}));
  if(row.success!==pass||verdict.score!==score)failed.push(t.label);
}
assert.equal(exit,100); // negative controls deliberately fail their evals
assert.deepEqual(failed,[],'ROUGE-N disagrees with clipped word counts');
