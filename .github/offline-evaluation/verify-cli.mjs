import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
const mode = process.argv[2];
assert.ok(['baseline','fixed'].includes(mode));
const root=resolve('.');
const require=createRequire(join(root,'package.json'));
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const tmp=await mkdtemp(join(process.env.RUNNER_TEMP,'eval-filter-'));
const requests=[];
const server=createServer(async (req,res)=>{
 let body='';
 for await(const c of req) body+=c;
 const data=JSON.parse(body);
 const key=data.messages.at(-1).content;
 const bad=key==='unavailable';
 const answer=key==='correct'?'Paris':'Lyon';
 const status=bad?400:200;
 requests.push([key,req.url,status]);
 res.writeHead(status,{'Content-Type':'application/json'});
 res.end(JSON.stringify(bad?{error:{message:'Fixture model unavailable',type:'invalid_request_error'}}:
 {id:'chatcmpl-local',object:'chat.completion',created:1700000000,model:data.model,choices:[{index:0,message:{role:'assistant',content:answer},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const env={
 PATH:process.env.PATH,HOME:tmp,CI:'1',
 PROMPTFOO_CONFIG_DIR:join(tmp,'state'), PROMPTFOO_DISABLE_TELEMETRY:'1',
 PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',
 PROMPTFOO_DISABLE_CACHE:'1', OPENAI_API_KEY:'local-fixture',
 OPENAI_API_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1'
};
const config=join(tmp,'config.json');
const cases=['correct','incorrect','unavailable'];
await writeFile(config,JSON.stringify({
 prompts:['{{sample}}'],providers:['openai:chat:gpt-4o-mini'],
 tests:cases.map(sample=>({vars:{sample},assert:[{type:'equals',value:'Paris'}]}))
}));
const keys=rows=>rows.map(r=>r.vars.sample).sort();
async function evaluate(filename,extra=[]){
 const target=join(tmp,filename);
 const child=spawn('npm',['run','local','--','eval','-c',config,'--no-cache','--no-progress-bar','-o',target,...extra],{cwd:root,env,stdio:'inherit'});
 const [status,signal]=await once(child,'exit');
 assert.equal(signal,null);
 console.log('Eval exit code',status);
 const data=JSON.parse(await readFile(target,'utf8'));
 const rows=data.results.results;
 console.log('CLI results',JSON.stringify(rows.map(r=>({sample:r.vars.sample,success:r.success,score:r.score,output:r.response?.output,error:r.error?.slice(0,140),failureReason:r.failureReason}))));
 return rows;
}
const transport=new StdioClientTransport({command:join(root,'node_modules/.bin/tsx'),args:[join(root,'src/main.ts'),'mcp','--transport','stdio'],cwd:root,env,stderr:'inherit'});
const client=new Client({name:'promptfoo-saved-results-check',version:'1.0.0'});
async function call(name,args){
 const result=await client.callTool({name,arguments:args});
 const report=JSON.parse(result.content[0].text);
 assert.equal(result.isError===true,false,report.error);
 assert.equal(report.success,true,report.error);
 return report.data;
}
try{
 const full=await evaluate('original.json');
 assert.deepEqual(keys(full),cases);
 const byCase=Object.fromEntries(full.map(r=>[r.vars.sample,r]));
 assert.equal(byCase.correct.success,true);
 assert.equal(byCase.incorrect.success,false);
 assert.equal(byCase.incorrect.response.output,'Lyon');
 assert.equal(byCase.incorrect.failureReason,1);
 assert.ok(byCase.incorrect.error);
 assert.equal(byCase.unavailable.failureReason,2);
 assert.match(byCase.unavailable.error,/Fixture model unavailable/);
 const errorsOnly=await evaluate('errors.json',['--filter-errors-only',join(tmp,'original.json'),'--no-write']);
 console.log('HTTP requests',JSON.stringify(requests));
 assert.deepEqual(keys(errorsOnly),['unavailable']);
 assert.deepEqual(requests.filter(r=>r[2]===400).map(r=>r[0]),['unavailable','unavailable']);
 assert.equal(requests.length,4);
 await client.connect(transport);
 const listed=await call('list_evaluations',{});
 assert.equal(listed.evaluations.length,1);
 const id=listed.evaluations[0].evalId;
 const actual={};
 for(const filter of ['all','passes','failures','errors']){
  const data=await call('get_evaluation_details',{id,filter});
  assert.equal(data.summary.totalTests,3);
  assert.equal(data.summary.passedTests,1);
  assert.equal(data.summary.failedTests,2);
  actual[filter]=keys(data.evaluation.results.results);
 }
 console.log('Saved eval MCP filters',JSON.stringify({id,actual,cliErrorsOnly:keys(errorsOnly)}));
 assert.deepEqual(actual.all,cases);
 assert.deepEqual(actual.passes,['correct']);
 assert.deepEqual(actual.failures,['incorrect','unavailable']);
 if(mode==='baseline') assert.deepEqual(actual.errors,['incorrect','unavailable']);
 assert.deepEqual(actual.errors,keys(errorsOnly),'MCP errors must agree with CLI --filter-errors-only');
}finally{
 await client.close();
 server.closeAllConnections();
 await new Promise(done=>server.close(done));
}
