import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const home=await mkdtemp(join(process.env.RUNNER_TEMP,'trace-cli-'));
const env={HOME:home,PATH:process.env.PATH,CI:'1',NO_COLOR:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',PROMPTFOO_CONFIG_DIR:join(home,'state'),PROMPTFOO_DISABLE_CACHE:'1'};
const {detectResources,processDetector}=createRequire(join(process.cwd(),'package.json'))('@opentelemetry/resources');
const resource=await detectResources({detectors:[processDetector]});
await resource.waitForAsyncAttributes?.();
const launch=resource.attributes['process.command'];
assert.equal(typeof launch,'string');
assert.ok(launch.length);
console.log('OTEL_DETECTOR process.command='+launch);
const argList=resource.attributes['process.command_args'];
assert.ok(Array.isArray(argList) && argList.length>0);
console.log('OTEL_ARGS count',argList.length);
const agent={'gen_ai.tool.name':'exec_command','agent.input':'{"cmd":"git status"}'};
const marker={'service.name':'test-host'};
const cases=[
  ['arrayFallback',{...marker,'process.command_args':argList},agent,{pattern:'git status',min:1},true],
  ['arrayControl',marker,agent,{pattern:'git status',min:1},true],
];
const seen=[];
const attrs=obj=>Object.entries(obj).map(([key,stringValue])=>({key,value:Array.isArray(stringValue)?{arrayValue:{values:stringValue.map(s=>({stringValue:s}))}}:{stringValue}}));
const server=createServer(async(req,res)=>{
  try {
    let raw='';for await(const data of req)raw+=data;
    const name=JSON.parse(raw).name;
    const [,resourceAttrs,spanAttrs]=cases.find(c=>c[0]===name);
    const [,traceId,parentSpanId]=req.headers.traceparent.split('-');
    const ns=BigInt(Date.now())*1000000n;
    const span={name:'fixture '+name,kind:1,traceId,parentSpanId,spanId:randomBytes(8).toString('hex'),startTimeUnixNano:String(ns-1000000n),endTimeUnixNano:String(ns),attributes:attrs(spanAttrs)};
    const otlp=await fetch('http://127.0.0.1:4318/v1/traces',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({resourceSpans:[{resource:{attributes:attrs(resourceAttrs)},scopeSpans:[{scope:{name:'fixture'},spans:[span]}]}]})});
    assert.equal(otlp.status,200,await otlp.text());
    seen.push(name);
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({answer:'done'}));
  } catch(err){console.log('PROBE_SERVER',String(err).slice(0,240));res.writeHead(500);res.end('fixture failed');}
});
server.listen(0,'127.0.0.1');await once(server,'listening');
try{
  const config={sharing:false,tracing:{enabled:true,failOnReceiverStartFailure:true,otlp:{http:{enabled:true,port:4318,host:'127.0.0.1'}}},
    providers:[{id:'http://127.0.0.1:'+server.address().port+'/answer',config:{method:'POST',headers:{'Content-Type':'application/json'},body:{name:'{{prompt}}'},transformResponse:'json.answer'}}],
    prompts:['{{name}}'],tests:cases.map(([name,resourceAttrs,spanAttrs,limits])=>({vars:{name},assert:[
      {type:'equals',value:'done'},
      {type:'trace-span-count',value:{pattern:'fixture '+name,min:1,max:1,attributes:marker}},
      {type:'trajectory:step-count',value:{type:'command',...limits}},
    ]}))};
  const cfg=join(home,'config.json'),report=join(home,'results.json');
  await writeFile(cfg,JSON.stringify(config));
  const child=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-progress-bar','-j','1','-o',report],{env,stdio:['ignore','pipe','pipe'],timeout:160000});
  let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);
  const [code,signal]=await once(child,'close');
  console.log('PROBE_EXIT',code,signal,seen.join(','));
  if(seen.length!==cases.length || ![0,100].includes(code)) console.log('SETUP',out.slice(-1300));
  assert.equal(signal,null);assert.deepEqual(seen.sort(),cases.map(c=>c[0]).sort());
  const rows=JSON.parse(await readFile(report,'utf8')).results.results;
  assert.equal(rows.length,cases.length);
  const misses=[];
  for(const row of rows){
    const [name,,,limits,expected]=cases[row.testIdx];
    const [answer,span,step]=row.gradingResult.componentResults;
    console.log('TRAJECTORY_PROBE '+JSON.stringify({name,expected,pass:row.success,answer:answer.pass,received:span.pass,reason:step.reason.slice(0,190)}));
    if(!span.pass)console.log('SPAN_NOT_FOUND',span.reason);
    assert.equal(answer.pass,true);assert.equal(span.pass,true);assert.equal(step.pass,row.success);
    assert.match(step.reason,/Matched \d+ trajectory step/);
    if(expected!==row.success)misses.push(name);
  }
  const old=process.argv[2]==='old';assert.deepEqual(misses,old?['arrayFallback']:[]);assert.equal(code,old?100:0);
}finally{server.close();}

