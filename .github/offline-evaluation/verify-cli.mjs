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
const {z}=req('zod');
const {default:Ajv2020}=req('ajv/dist/2020.js');
const Ajv=req('ajv');
const address=z.strictObject({city:z.string()});
const cart=z.strictObject({from:address,to:address});
const good={from:{city:'Rome'},to:{city:'Paris'}};
const bad={...good,to:{city:9}};
const tools=['draft-2020-12','draft-7'].map((target,i)=>({name:i?'transfer_legacy':'transfer',description:'Find a route',inputSchema:z.toJSONSchema(cart,{target,reused:'ref'})}));
tools.push({name:'plain',description:'Simple',inputSchema:{type:'object',properties:{city:{type:'string'}},required:['city'],additionalProperties:false}},{name:'empty',description:'No args',inputSchema:{type:'object'}});
if(process.argv[2]==='serve'){
  const {Server}=req('@modelcontextprotocol/sdk/server/index.js');
  const {StdioServerTransport}=req('@modelcontextprotocol/sdk/server/stdio.js');
  const {ListToolsRequestSchema,CallToolRequestSchema}=req('@modelcontextprotocol/sdk/types.js');
  const mcp=new Server({name:'local-refs',version:'1.0.0'},{capabilities:{tools:{}}});
  mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools}));
  mcp.setRequestHandler(CallToolRequestSchema,async({params})=>{
    assert.equal(params.name,'transfer');
    const args=cart.parse(params.arguments);
    return {content:[{type:'text',text:args.from.city+' to '+args.to.city}]};
  });
  await mcp.connect(new StdioServerTransport());
}else{
  const tmp=await mkdtemp(join(process.env.RUNNER_TEMP,'tool-wire-'));
  const capture=[];
  const api=createServer(async(r,s)=>{
    let body='';for await (const b of r) body+=b;
    capture.push({url:r.url,tools:JSON.parse(body).tools});
    s.writeHead(200,{'Content-Type':'application/json'});
    s.end(JSON.stringify({id:'local',object:'chat.completion',model:'gpt-4o',choices:[{index:0,message:{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'transfer',arguments:JSON.stringify(good)}}]},finish_reason:'tool_calls'}]}));
  });
  api.listen(0,'127.0.0.1');await once(api,'listening');
  try{
    const base='http://127.0.0.1:'+api.address().port+'/v1';
    const cfg=join(tmp,'eval.json'),report=join(tmp,'output.json');
    const env={HOME:tmp,CI:'1',NO_COLOR:'1',PATH:process.env.PATH,PROMPTFOO_CONFIG_DIR:join(tmp,'state'),PROMPTFOO_DISABLE_CACHE:'1',PROMPTFOO_DISABLE_TELEMETRY:'1',PROMPTFOO_DISABLE_UPDATE:'1',PROMPTFOO_DISABLE_REMOTE_GENERATION:'true',OPENAI_BASE_URL:base,OPENAI_API_KEY:'offline'};
    const server={command:process.execPath,args:[fileURLToPath(import.meta.url),'serve',root]};
    await writeFile(cfg,JSON.stringify({sharing:false,providers:[{id:'openai:chat:gpt-4o',config:{apiBaseUrl:base,apiKey:'offline',mcp:{enabled:true,server}}}],prompts:['Find the route'],tests:[{assert:[{type:'contains',value:'Rome to Paris'}]}]}));
    const child=spawn('npm',['run','local','--','eval','-c',cfg,'--no-cache','--no-progress-bar','-j','1','-o',report],{env,stdio:['ignore','pipe','pipe'],timeout:120000});
    let out='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>out+=b);
    const [code,signal]=await once(child,'close');
    console.log('PROBE_CLI',code,signal,capture.length,capture[0]?.url);
    if(code!==0)console.log('SETUP',out.slice(-1300));
    assert.equal(code,0);
    const rows=JSON.parse(await readFile(report,'utf8')).results.results;
    assert.equal(rows.length,1);assert.equal(rows[0].success,true);
    assert.equal(capture.length,1);assert.equal(capture[0].url,'/v1/chat/completions');
    const sent=capture[0].tools;
    assert.equal(sent.length,4);
    const payload=name=>sent.find(t=>t.function.name===name).function.parameters;
    assert.deepEqual(payload('plain'),tools[2].inputSchema);
    assert.deepEqual(payload('empty'),{type:'object',properties:{}});
    console.log('CONTROL plain, empty, actual MCP call Rome to Paris OK');
    const failures=[];
    for (const [i,key] of ['$defs','definitions'].entries()){
      const src=tools[i].inputSchema;
      const wire=payload(tools[i].name);
      const Validator=i===0?Ajv2020:Ajv;
      const compile=s=>new Validator({strict:false}).compile(s);
      const original=compile(src);
      assert.equal(original(good),true);assert.equal(original(bad),false);
      assert.ok(src[key]);assert.ok(src.properties.to.$ref.startsWith('#/'+key+'/'));
      assert.deepEqual(wire.properties,src.properties);assert.deepEqual(wire.required,src.required);
      assert.equal(wire.additionalProperties,false);assert.equal('$schema' in wire,false);
      try{
        const validate=compile(wire);
        assert.equal(validate(good),true);assert.equal(validate(bad),false);assert.deepEqual(wire[key],src[key]);
        console.log('WIRE_OK',key,wire.properties.to.$ref,'valid=true invalid=false');
      }catch(e){console.log('WIRE_FAIL',key,wire.properties.to.$ref,e.message.slice(0,200));failures.push(key)}
    }
    assert.deepEqual(failures,[]);
  }finally{api.close()}
}
