import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
const home=await mkdtemp(join(process.env.RUNNER_TEMP,'trace-cli-'));
const env={HOME:home,PATH:process.env.PATH,CI:'1',NO_COLOR:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',PROMPTFOO_CONFIG_DIR:join(home,'state'),PROMPTFOO_DISABLE_CACHE:'1'};

// Reproduce a Spring Data repository child span, without a database or model service.
const repo = 'JpaCustomerRepository.findByLastName';
const source = { 'code.function.name': 'example.' + repo };
const db = { name: repo, attributes: source };
const first = { name: 'execute_tool', attributes: { 'gen_ai.tool.name': 'search_orders' } };
const final = { name: 'reply', attributes: { 'function.name': 'compose_reply' } };
const exact = {type:'trajectory:tool-sequence',value:{mode:'exact',steps:['search_orders','compose_reply']}};
const cases = [
  ['control', [first,final], exact, true],
  ['spring', [first, {...db, child:true},final], exact, true],
  ['no-tools', [db], {type:'not-trajectory:tool-used',value:source['code.function.name']}, true],
  ['mcp', [{name:'mcp shop/search_orders',attributes:source},final], exact, true],
  ['explicit', [{name:'lookup',attributes:{...source,'function.name':'search_orders'}},final], exact, true],
  ['extra', [first,{name:'execute_tool',attributes:{'tool.name':'extra'}},final],exact,false],
];
const seen = [];
const attrs = obj => Object.entries(obj).map(([key,stringValue])=>({key,value:{stringValue}}));
const server = createServer(async (req,res) => {
  try {
    let raw = ''; for await(const data of req)raw+=data;
    const name = JSON.parse(raw).name;
    const [,inputs] = cases.find(c=>c[0]===name);
    const [,traceId,parentSpanId] = req.headers.traceparent.split('-');
    const ns = BigInt(Date.now()-20)*1000000n;
    const ids = inputs.map(()=>randomBytes(8).toString('hex'));
    const spans = inputs.map((s,i)=>({
      name:s.name, kind:1, traceId, parentSpanId:s.child ? ids[0] : parentSpanId, spanId:ids[i],
      startTimeUnixNano:String(ns+BigInt(i*4000000)), endTimeUnixNano:String(ns+BigInt(i*4000000+(inputs[1]?.child && i===0 ? 7000000 : 2000000))),
      attributes:attrs(s.attributes),
    }));
    const otlp = await fetch('http://127.0.0.1:4318/v1/traces',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({resourceSpans:[{resource:{attributes:attrs({'service.name':'test-host'})},scopeSpans:[{scope:{name:'fixture'},spans}]}]})});
    assert.equal(otlp.status,200,await otlp.text());
    seen.push(name);
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({answer:'done'}));
  } catch(err){console.log('PROBE_SERVER',String(err).slice(0,240));res.writeHead(500);res.end('fixture failed');}
});
server.listen(0,'127.0.0.1');await once(server,'listening');
try{
  const config={sharing:false,tracing:{enabled:true,failOnReceiverStartFailure:true,otlp:{http:{enabled:true,port:4318,host:'127.0.0.1'}}},
    providers:[{id:'http://127.0.0.1:'+server.address().port+'/answer',config:{method:'POST',headers:{'Content-Type':'application/json'},body:{name:'{{prompt}}'},transformResponse:'json.answer'}}],
    prompts:['{{name}}'],tests:cases.map(([name,inputs,check])=>{
      const raw = inputs.find(s=>s.attributes['code.function.name']) || inputs[0];
      return {vars:{name},assert:[
        {type:'equals',value:'done'},
        {type:'trace-span-count',value:{pattern:raw.name,min:1,max:1,attributes:raw.attributes}},
        check,
      ]};
    })};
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
    const [name,,,expected]=cases[row.testIdx];
    const [answer,raw,grade]=row.gradingResult.componentResults;
    console.log('SOURCE_PROBE '+JSON.stringify({name,expected,pass:row.success,answer:answer.pass,received:raw.pass,reason:grade.reason.slice(0,276)}));
    if(!raw.pass) console.log('RAW_CHECK',raw.reason);
    assert.equal(answer.pass,true);assert.equal(raw.pass,true);assert.equal(grade.pass,row.success);
    if(expected!==row.success)misses.push(name);
  }
  const before=process.argv[2]==='base';
  assert.deepEqual(misses.sort(),before?['mcp','no-tools','spring']:[]);
  assert.equal(code,100); // deliberately reject a real extra tool in both runs
}finally{server.close();}
