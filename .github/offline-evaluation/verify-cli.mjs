import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=process.argv[2]==='serve'?process.argv[3]:process.cwd();
const req=createRequire(join(root,'package.json'));
import { appendFile } from 'node:fs/promises';
const tools=[{name:'lookup',description:'Get a quote',inputSchema:{type:'object',properties:{sku:{type:'string'}},required:['sku']}}];
if(process.argv[2]==='serve'){
  const {Server}=req('@modelcontextprotocol/sdk/server/index.js');
  const {StdioServerTransport}=req('@modelcontextprotocol/sdk/server/stdio.js');
  const {ListToolsRequestSchema,CallToolRequestSchema}=req('@modelcontextprotocol/sdk/types.js');
  const mcp=new Server({name:'local-inventory',version:'1.0.0'},{capabilities:{tools:{}}});
  mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools}));
  mcp.setRequestHandler(CallToolRequestSchema,async({params})=>{
    assert.equal(params.name,'lookup');
    const sku=params.arguments.sku;
    await appendFile(process.argv[4],sku+'\n');
    return {content:[{type:'text',text:'stock-'+sku}]};
  });
  await mcp.connect(new StdioServerTransport());
}else{
  const tmp=await mkdtemp(join(process.env.RUNNER_TEMP,'mcp-history-'));
  const execution=join(tmp,'actual.txt'),capture=[];
  const api=createServer(async(r,s)=>{
    let chunk='';for await(const b of r)chunk+=b;
    const b=JSON.parse(chunk);
    const which=JSON.stringify(b.messages[0]).includes('successful')?'ok':JSON.stringify(b.messages[0]).includes('initial')?'first':'later';
    const step=b.messages.filter(m=>m.role==='assistant').length;
    const fail=which==='first'||(which==='later'&&step===2);
    const reply=which==='ok'&&step===1;
    capture.push({which,step,url:r.url,last:b.messages.at(-1),names:b.tools?.map(t=>t.name)});
    s.writeHead(fail?400:200,{'Content-Type':'application/json'});
    s.end(JSON.stringify(fail?{type:'error',error:{type:'invalid_request_error',message:'controlled '+which+' request failure'}}:{
      id:'msg_'+which+step,type:'message',role:'assistant',model:b.model,
      content:reply?[{type:'text',text:'complete'}]:[{type:'tool_use',id:'toolu_'+which+step,name:'lookup',input:{sku:which+step}}],
      usage:{input_tokens:10,output_tokens:5},stop_reason:reply?'end_turn':'tool_use',stop_sequence:null
    }));
  });
  api.listen(0,'127.0.0.1');await once(api,'listening');
  try{
    const base='http://127.0.0.1:'+api.address().port;
    const cfg=join(tmp,'eval.json'),report=join(tmp,'output.json');
    const env={HOME:tmp,CI:'1',NO_COLOR:'1',PATH:process.env.PATH,PROMPTFOO_CONFIG_DIR:join(tmp,'state'),PROMPTFOO_DISABLE_CACHE:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',ANTHROPIC_API_KEY:'offline',ANTHROPIC_BASE_URL:base};
    const server={command:process.execPath,args:[fileURLToPath(import.meta.url),'serve',root,execution]};
    await writeFile(cfg,JSON.stringify({sharing:false,providers:[{id:'anthropic:messages:claude-sonnet-4-6',config:{apiBaseUrl:base,apiKey:'offline',stream:false,mcp:{enabled:true,server}}}],prompts:['{{scenario}}'],tests:['later','successful','initial'].map(scenario=>({vars:{scenario}}))}));
    const child=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-progress-bar','-j','1','-o',report],{env,stdio:['ignore','pipe','pipe'],timeout:120000});
    let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);
    const [code,signal]=await once(child,'close');
    console.log('PROBE_CLI',code,signal,'WIRE_',JSON.stringify(capture).slice(0,1450));
    if(!capture.length||capture.length!==6)console.log('SETUP',out.slice(-1400));
    const rows=JSON.parse(await readFile(report,'utf8')).results.results;
    assert.equal(rows.length,3);
    for(const row of rows)console.log('WIRE_ROW',JSON.stringify({vars:row.vars,success:row.success,error:row.error,response:row.response}).slice(0,880));
    const pick=s=>rows.find(r=>r.vars.scenario===s);
    const later=pick('later'),ok=pick('successful'),first=pick('initial');
    const actual=(await readFile(execution,'utf8')).trim().split('\n').sort();
    console.log('WIRE_EXECUTED',actual);
    assert.deepEqual(actual,['later0','later1','ok0']);
    assert.equal(capture.length,6);
    for(const call of capture){
      assert.ok(call.url.startsWith('/v1/messages'));
      assert.deepEqual(call.names,['lookup']);
      if(call.step){
        const c=call.last.content[0],key=call.which+(call.step-1);
        assert.equal(c.type,'tool_result');assert.equal(c.tool_use_id,'toolu_'+key);assert.ok(c.content.includes('stock-'+key));
      }
    }
    assert.equal(ok.success,true);assert.equal(ok.response.output,'complete');
    assert.equal(ok.response.metadata.toolCalls.length,1);
    assert.equal(first.success,false);assert.match(first.error||first.response?.error,/controlled first request failure/);assert.equal(first.response?.metadata?.toolCalls,undefined);
    assert.equal(later.success,false);assert.match(later.error||later.response?.error,/controlled later request failure/);
    assert.equal(later.response.tokenUsage.total,30);
    assert.ok(later.response.cost>0);
    console.log('CONTROL success has one record, initial failure none, continuation error and accounting preserved',later.response.cost);
    const recorded=later.response.metadata?.toolCalls??[];
    assert.deepEqual(recorded.map(c=>[c.id,c.name,c.input.sku,c.is_error]),['later0','later1'].map(key=>['toolu_'+key,'lookup',key,false]));
    assert.ok(recorded.every(c=>c.output.includes('stock-'+c.input.sku)));
    console.log('WIRE_OK continuation error retained both actual calls in execution order');
  }finally{api.close()}
}
