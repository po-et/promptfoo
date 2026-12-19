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
  let active;
  const event=(kind)=>appendFile(process.argv[4],JSON.stringify({kind,pid:process.pid,t:Date.now()})+'\n');
  mcp.setRequestHandler(CallToolRequestSchema,async({params}, extra)=>{
    if(params.arguments.sku==='slow'){
      active=extra.signal;
      let release;
      const done=new Promise(r=>release=r);
      extra.signal.addEventListener('abort',()=>{void event('cancelled');release()}, {once:true});
      await event('started');
      const timer=setTimeout(release,8300);
      await done;
      clearTimeout(timer);
      await event(extra.signal.aborted?'stopped':'finished-work');
      return {content:[{type:'text',text:'late'}]};
    }
    assert.equal(params.arguments.sku,'probe');
    await event('probe');
    for(let i=0;active&&!active.aborted&&i<40;i++) await new Promise(r=>setTimeout(r,25));
    const state=active?(active.aborted?'cancelled':'uncancelled'):'different-server';
    await event('observed-'+state);
    return {content:[{type:'text',text:state}]};
  });
  await mcp.connect(new StdioServerTransport());
}else{
  const tmp=await mkdtemp(join(process.env.RUNNER_TEMP,'mcp-cancel-'));
  const execution=join(tmp,'actual.txt'),capture=[];
  const api=createServer(async(r,s)=>{
    let chunk='';for await(const b of r)chunk+=b;
    const b=JSON.parse(chunk);
    const which=JSON.stringify(b.messages[0]).includes('slow')?'slow':'probe';
    const step=b.messages.filter(m=>m.role==='assistant').length;
    capture.push({which,step,url:r.url,last:b.messages.at(-1),names:b.tools?.map(t=>t.name),t:Date.now()});
    s.writeHead(200,{'Content-Type':'application/json'});
    s.end(JSON.stringify({
      id:'msg_'+which+step,type:'message',role:'assistant',model:b.model,
      content:step?[{type:'text',text:'complete'}]:[{type:'tool_use',id:'toolu_'+which,name:'lookup',input:{sku:which}}],
      usage:{input_tokens:10,output_tokens:5},stop_reason:step?'end_turn':'tool_use',stop_sequence:null
    }));
  });
  api.listen(0,'127.0.0.1');await once(api,'listening');
  try{
    const base='http://127.0.0.1:'+api.address().port;
    const cfg=join(tmp,'eval.json'),report=join(tmp,'output.json');
    const env={PROMPTFOO_EVAL_TIMEOUT_MS:'6000',HOME:tmp,CI:'1',NO_COLOR:'1',PATH:process.env.PATH,PROMPTFOO_CONFIG_DIR:join(tmp,'state'),PROMPTFOO_DISABLE_CACHE:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',ANTHROPIC_API_KEY:'offline',ANTHROPIC_BASE_URL:base};
    const server={command:process.execPath,args:[fileURLToPath(import.meta.url),'serve',root,execution]};
    await writeFile(cfg,JSON.stringify({sharing:false,providers:[{id:'anthropic:messages:claude-sonnet-4-6',config:{apiBaseUrl:base,apiKey:'offline',stream:false,mcp:{enabled:true,server}}}],prompts:['{{scenario}}'],tests:['slow','probe'].map(scenario=>({vars:{scenario}}))}));
    const child=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-progress-bar','-j','1','-o',report],{env,stdio:['ignore','pipe','pipe'],timeout:120000});
    let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);
    const [code,signal]=await once(child,'close');
    console.log('PROBE_CLI',code,signal,'WIRE_',JSON.stringify(capture).slice(0,1350));
    if(capture.length!==3)console.log('SETUP',out.slice(-1200));
    const events=(await readFile(execution,'utf8')).trim().split('\n').map(x=>JSON.parse(x));
    console.log('MCP_EVENTS',JSON.stringify(events));
    const rows=JSON.parse(await readFile(report,'utf8')).results.results;
    for(const row of rows)console.log('WIRE_ROW',JSON.stringify({vars:row.vars,success:row.success,error:row.error,output:row.response?.output}).slice(0,450));
    assert.equal(rows.length,2);
    const slow=rows.find(r=>r.vars.scenario==='slow'),probe=rows.find(r=>r.vars.scenario==='probe');
    assert.equal(slow.success,false);assert.match(slow.error||slow.response?.error,/timed out after 6000ms/i);
    assert.equal(probe.success,true);assert.equal(probe.response.output,'complete');
    assert.equal(events[0].kind,'started');
    assert.equal(new Set(events.map(e=>e.pid)).size,1);
    assert.deepEqual(capture.map(c=>[c.which,c.step]),[['slow',0],['probe',0],['probe',1]]);
    const toolResult=capture[2].last.content[0];
    assert.equal(toolResult.type,'tool_result');assert.equal(toolResult.tool_use_id,'toolu_probe');
    const state=events.find(e=>e.kind.startsWith('observed-')).kind.slice(9);
    assert.ok(['cancelled','uncancelled'].includes(state));assert.ok(toolResult.content.includes(state));
    assert.equal(state==='cancelled',events.some(e=>e.kind==='cancelled'));
    console.log('CONTROL same live server, first row timed out, no stale continuation, next row succeeded; first signal',state);
    assert.equal(state,process.argv[2]==='base'?'uncancelled':'cancelled');
    if(state==='cancelled')assert.ok(!events.some(e=>e.kind==='finished-work'));
  }finally{api.close()}
}
