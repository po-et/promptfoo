import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
const mode = process.argv[2];
assert.ok(['baseline', 'fixed'].includes(mode));
const root = resolve('.');
const require = createRequire(join(root, 'package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const tmp = await mkdtemp(join(process.env.RUNNER_TEMP, 'cost-eval-'));
const env = {
  PATH: process.env.PATH, HOME: tmp, CI: '1',
  PROMPTFOO_CONFIG_DIR: join(tmp, 'state'), PROMPTFOO_DISABLE_TELEMETRY: '1',
  PROMPTFOO_DISABLE_UPDATE: '1', PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
  PROMPTFOO_DISABLE_CACHE: '1',
};
const providerPath = join(tmp, 'fixed-price.cjs');
await writeFile(providerPath, [
  'module.exports = class FixedPriceProvider {',
  '  id() { return "fixed-price"; }',
  '  async callApi(prompt) { return { output: "quote: " + prompt, cost: 0.025 }; }',
  '};'
].join('\n'));
const provider = 'file://' + providerPath;
const prompt = 'test invoice';
const output = 'quote: ' + prompt;
const limit = { type: 'cost', threshold: 0.01 };
const config = join(tmp, 'config.json');
const target = join(tmp, 'cli.json');
await writeFile(config, JSON.stringify({ prompts: [prompt], providers: [provider], tests: [{assert: [limit]}] }));
const proc = spawn('npm', ['run', 'local', '--', 'eval', '-c', config, '--no-cache', '--no-write', '--no-progress-bar', '-o', target], { cwd: root, env, stdio: 'inherit' });
const [status, signal] = await once(proc, 'exit');
assert.equal(signal, null);
const { results } = JSON.parse(await readFile(target, 'utf8'));
assert.equal(results.results.length, 1);
const row = results.results[0];
console.log('CLI verdict', JSON.stringify({status, output:row.response?.output, cost:row.cost, success:row.success, failureReason:row.failureReason, reason:row.error}));
assert.equal(row.response.output, output);
assert.equal(row.cost, 0.025);
assert.equal(row.success, false);
assert.equal(row.failureReason, 1);
const transport = new StdioClientTransport({command:join(root,'node_modules/.bin/tsx'),args:[join(root,'src/main.ts'),'mcp','--transport','stdio'],cwd:root,env,stderr:'inherit'});
const client = new Client({name:'cost-replay',version:'1.0.0'});
async function call(name,args) {
  const response = await client.callTool({name, arguments:args});
  const text = response.content[0].text;
  if(response.isError) return { error:text };
  const report = JSON.parse(text);
  assert.equal(report.tool, name);
  assert.equal(report.success, true);
  return report.data;
}
try {
  await client.connect(transport);
  const tool = (await client.listTools()).tools.find(t=>t.name==='run_assertion');
  const probe = await call('test_provider', {provider, testPrompt:prompt});
  console.log('Provider measurement', JSON.stringify({cost:probe.cost, output:probe.response}));
  assert.equal(probe.cost, row.cost);
  assert.equal(probe.response, row.response.output);
  const grade = (assertion, data={}) => call('run_assertion', {output:probe.response, assertion, ...data});
  const over = await grade(limit, {cost:probe.cost});
  const missing = await grade(limit);
  const free = await grade({type:'cost',threshold:0}, {cost:0});
  const exact = await grade({type:'cost',threshold:probe.cost},{cost:probe.cost});
  const inverse = await grade({...limit,type:'not-cost'}, {cost:probe.cost});
  const raw = await grade({type:'cost',metric:'inference_cost',weight:0}, {cost:probe.cost});
  const control = await grade({type:'equals', value:output});
  const observed = {schema:!!tool.inputSchema.properties.cost, over:over.result?.pass, missing:missing.error??missing.result?.pass, free:free.result?.pass, exact:exact.result?.pass, inverse:inverse.result?.pass, metric:raw.result?.namedScores?.inference_cost, weight:raw.assertion?.weight, equals:control.result?.pass};
  console.log('MCP verdicts', JSON.stringify(observed));
  assert.equal(observed.equals,true);
  assert.equal(observed.free,true);
  assert.equal(observed.exact,true);
  if(mode==='baseline') {
    assert.equal(observed.over,true);
    assert.equal(observed.missing,true);
    assert.equal(observed.metric,0);
  }
  assert.equal(observed.over,row.success,'Over-budget MCP verdict must match CLI grading');
  assert.equal(observed.schema,true);
  assert.match(observed.missing,/cost/i);
  assert.equal(observed.inverse,true);
  assert.equal(observed.metric,probe.cost);
  assert.equal(observed.weight,0);
  assert.equal(over.input.cost,probe.cost);
  assert.equal(free.input.cost,0);
  assert.ok((await grade(limit, {cost:-1})).error);
  assert.ok((await grade({type:'not-cost',threshold:0})).error);
} finally { await client.close(); }
