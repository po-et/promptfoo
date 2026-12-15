import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
const root = resolve('.');
const require = createRequire(join(root, 'package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const home = await mkdtemp(join(process.env.RUNNER_TEMP,'mcp-json-'));
const env = {
  PATH:process.env.PATH, HOME:home, CI:'1', PROMPTFOO_CONFIG_DIR:join(home,'state'),
  PROMPTFOO_DISABLE_TELEMETRY:'1', PROMPTFOO_DISABLE_UPDATE:'1',
  PROMPTFOO_DISABLE_REMOTE_GENERATION:'true', PROMPTFOO_DISABLE_CACHE:'1'
};
const replies = {
  '/answer': '{"answer":"Paris","sources":["geography"]}',
  '/list': '[{"answer":"Paris"},{"answer":"Lyon"}]',
  '/text': 'Paris',
};
const hits = [];
const server=createServer((req,res)=>{
  req.resume();
  hits.push([req.method,req.url]);
  const path=new URL(req.url,'http://localhost').pathname;
  if (!Object.hasOwn(replies,path)) {res.writeHead(404).end();return;}
  res.writeHead(200,{'Content-Type':path==='/text'?'text/plain':'application/json'}).end(replies[path]);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const url='http://127.0.0.1:'+server.address().port;
const testPrompt='Capital of France?';
const transport = new StdioClientTransport({command:join(root,'node_modules/.bin/tsx'),args:[join(root,'src/main.ts'),'mcp','--transport','stdio'],cwd:root,env,stderr:'inherit'});
const client = new Client({name:'provider-probe',version:'1.0.0'});
async function tool(name,args) {
  const response = await client.callTool({name,arguments:args});
  const report = JSON.parse(response.content[0].text);
  return {isError:!!response.isError,success:report.success,error:report.error,...report.data};
}
try {
  await client.connect(transport);
  const paths = Object.keys(replies), results={};
  for (const path of paths) {
    const r=await tool('test_provider',{provider:url+path,testPrompt});
    results[path]=r;
    console.log('Probe', JSON.stringify({path,isError:r.isError,error:r.error,output:r.response,quality:r.metadata?.responseQuality,length:r.metadata?.responseLength,wireLength:replies[path].length}));
  }
  const comparison=await tool('compare_providers',{providers:paths.slice().reverse().map(path=>url+path+'?op=compare'),testPrompt});
  console.log('Comparison',JSON.stringify({data:comparison.comparison?.map(r=>[r.providerId,r.success,r.response,r.error]),ranking:comparison.analysis?.rankings?.responseDetail,error:comparison.error}));
  console.log('Requests',JSON.stringify(hits));
  assert.equal(results['/text'].response,'Paris');
  assert.equal(results['/text'].metadata.responseLength,5);
  assert.equal(results['/text'].metadata.responseQuality,'poor');
  assert.equal(comparison.summary.successfulResponses,3);
  assert.equal(comparison.summary.failedResponses,0);
  assert.deepEqual(hits.map(r=>r[1]).sort(),paths.flatMap(p=>[p,p+'?op=compare']).sort());
  const expected=paths.map(p=>replies[p].length);
  for (const [i,path] of paths.slice().reverse().entries()) {
    const value=path==='/text'?'Paris':JSON.parse(replies[path]);
    assert.deepEqual(comparison.comparison[i].response,value);
  }
  const failures=[];
  for (const path of paths) {
    const r=results[path];
    if (r.isError) { failures.push([path,r.error]);continue; }
    assert.equal(r.isError,false,'healthy endpoint '+path+' rejected: '+r.error);
    assert.equal(r.success,true);
    assert.deepEqual(r.response,path==='/text'?'Paris':JSON.parse(replies[path]));
    assert.equal(r.metadata.responseLength,replies[path].length);
  }
  const actual=comparison.analysis.rankings.responseDetail.map(r=>r.responseLength);
  if (JSON.stringify(actual)!==JSON.stringify(expected)) failures.push({expected,actual});
  assert.deepEqual(failures,[],'MCP diagnostics must preserve JSON replies and rank by response text length');
  console.log('Validated JSON objects, arrays, preserved text and consistent length ranks');
} finally {
  await client.close();
  server.close();
}
