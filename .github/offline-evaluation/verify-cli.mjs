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
const broken={...tool('lookup','https://example.test/broken').function.parameters,required:['city','city']};
const clean=tool('ok','https://example.test/clean').function.parameters;
function wrap(name,parameters){return {type:'function',function:{name,parameters}}}
const tools=[wrap('parent',{type:'object',definitions:{lookup:broken}}),wrap('lookup',broken),
  wrap('parentOk',{type:'object',definitions:{ok:clean}}),wrap('ok',clean)];
const call=(name,fields)=>({name,arguments:JSON.stringify(fields)});
const cases=[
  ['rejectedRoot',[call('parent',{})],false,false],
  ['reusedInvalid',[call('lookup',{city:'A'})],false,false],
  ['negatedInvalid',[call('lookup',{city:12})],true,false],
  ['goodRoot',[call('parentOk',{})],false,true],
  ['goodChild',[call('ok',{city:'A'})],false,true],
  ['goodInverse',[call('ok',{city:12})],true,true],
].map(([label,calls,inverse,pass])=>({label,calls,inverse,pass}));
const seen=[];
const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  const label=body.messages.at(-1).content.trim();
  const t=cases.find(c=>c.label===label);
  assert.ok(t);assert.equal(req.url,'/v1/chat/completions');
  assert.deepEqual(body.tools[1].function.parameters.required,['city','city']);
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
    if(t.label==='rejectedRoot'||(process.argv[2]==='fixed'&&t.label.endsWith('Invalid')))assert.match(result.reason,/schema is invalid/i);
  }
  assert.equal(exit,100);
  console.log('MISMATCHES',misses.join(','));
  if(process.argv[2]==='baseline')assert.deepEqual(misses,['reusedInvalid','negatedInvalid']);
  else assert.deepEqual(misses,[],'Mismatch in tool-call grading');
}finally{server.close();}

