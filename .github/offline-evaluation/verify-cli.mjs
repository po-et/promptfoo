import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
const home=await mkdtemp(join(process.env.RUNNER_TEMP,'tool-schema-'));
const env={HOME:home,PATH:process.env.PATH,CI:'1',OPENAI_API_KEY:'loopback-only',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',PROMPTFOO_CONFIG_DIR:join(home,'state'),PROMPTFOO_DISABLE_CACHE:'1'};
const uri='https://schemas.example.org/forecast.json';
function tool(name,id,field='city'){
  const parameters={...id?{$id:id}:{},type:'object',properties:{[field]:{type:'string'}},required:[field],additionalProperties:false};
  return {type:'function',function:{name,parameters}};
}
const tools=[{type:'function',function:{name:'ping'}},tool('hash','#'),tool('slash','#/'),tool('forecast',uri),tool('plain'),tool('lookup','https://schemas.example.org/lookup.json'),tool('other','https://schemas.example.org/lookup.json','zip')];
const call=(name,fields)=>({name,arguments:JSON.stringify(fields)});
const weather=city=>call('forecast',{city});
const a=weather('Paris'),b=weather('London'),bad=weather(42);
const ping=call('ping',{}), ok=call('hash',{city:'Paris'}), wrong=call('hash',{city:9}),slash=call('slash',{city:'Rome'});
const cases=[
  ['emptyFragment',[ping,ok],false,true],
  ['emptySlashFragment',[ping,slash],false,true],
  ['checkWrong',[ping,wrong],false,false],
  ['checkInverse',[ping,wrong],true,true],
  ['parallel',[a,b],false,true],
  ['singleLater',[b],false,true],
  ['invalid',[a,bad],false,false],
  ['inverse',[a,bad],true,true],
  ['anonymous',[call('plain',{city:'Paris'}),call('plain',{city:'London'})],false,true],
  ['conflict',[call('lookup',{city:'Paris'}),call('other',{zip:'10001'})],true,false]
].map(([label,calls,inverse,pass])=>({label,calls,inverse,pass}));
const seen=[];
const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  const label=body.messages.at(-1).content.trim();
  const t=cases.find(c=>c.label===label);
  assert.ok(t);assert.equal(req.url,'/v1/chat/completions');
  assert.equal(body.tools[1].function.parameters.$id,'#');
  assert.equal(body.tools[2].function.parameters.$id,'#/');
  seen.push(label);
  res.writeHead(200,{'Content-Type':'application/json'});
  res.end(JSON.stringify({id:'chatcmpl-'+label,object:'chat.completion',created:1750000000,model:'gpt-4o',choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:t.calls.map((fn,i)=>({type:'function',id:'call_'+i,function:fn}))}}],usage:{prompt_tokens:10,completion_tokens:20,total_tokens:30}}));
});
server.listen(0,'127.0.0.1');await once(server,'listening');
try {
  const tests=cases.map(({label,inverse})=>({vars:{label},assert:[{type:(inverse?'not-':'')+'is-valid-openai-tools-call'}]}));
  const cfg=join(home,'cases.json'),report=join(home,'results.json');
  const config={providers:[{id:'openai:chat:gpt-4o',config:{apiBaseUrl:'http://127.0.0.1:'+server.address().port+'/v1',tools}}],prompts:['{{label}}'],tests};
  await writeFile(cfg,JSON.stringify(config));
  const child=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-write','--no-progress-bar','-j','1','-o',report],{env,stdio:'inherit',timeout:120000});
  const [exit,signal]=await once(child,'exit');
  console.log('CLI status',exit,signal,seen.join(','));
  assert.equal(signal,null);
  const rows=JSON.parse(await readFile(report,'utf8')).results.results;
  const misses=[];
  assert.equal(rows.length,cases.length);
  assert.deepEqual(seen,cases.map(t=>t.label));
  for(const t of cases){
    const r=rows.find(x=>x.vars.label===t.label);
    assert.deepEqual(r.response.output.map(x=>x.function),t.calls);
    const result=r.gradingResult.componentResults[0];
    console.log('Tool verdict',JSON.stringify({label:t.label,expected:t.pass,pass:r.success,score:result.score,reason:result.reason}));
    if(r.success!==t.pass||result.score!==Number(t.pass))misses.push(t.label);
    if(t.label==='conflict')assert.match(result.reason,/already exists/i);
    if(['invalid','checkWrong'].includes(t.label) && process.argv[2]==='fixed')assert.match(result.reason,/does not match schema/);
  }
  assert.equal(exit,100);
  console.log('MISMATCHES',misses.join(','));
  if(process.argv[2]==='baseline')assert.ok(misses.includes('emptyFragment'));
  else assert.deepEqual(misses,[],'Mismatch in tool-call grading');
}finally{server.close();}

