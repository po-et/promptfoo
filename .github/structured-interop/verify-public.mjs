// Run from the checked-out Promptfoo source tree with its dependencies installed:
// ./node_modules/.bin/tsx /absolute/path/to/verify-public.mjs baseline|fixed
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const mode = process.argv[2];
assert.ok(['baseline', 'fixed'].includes(mode));
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
const require = createRequire(resolve('package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const launch = { command: process.execPath, args: [fileURLToPath(new URL('./balance-server.mjs', import.meta.url))] };
const sdk = new Client({ name: 'independent-balance-client', version: '1.0.0' });
const tools = ['get_balance', 'empty_object', 'balance_with_text', 'text_only', 'empty_result'];
const wire = new Map();
await sdk.connect(new StdioClientTransport(launch));
try {
  const { tools: listed } = await sdk.listTools();
  assert.deepEqual(listed.map((tool) => tool.name).sort(), [...tools].sort());
  for (const name of tools) {
    const result = await sdk.callTool({ name, arguments: {} });
    assert.ok(!result.isError, name);
    wire.set(name, result);
  }
} finally {
  await sdk.close();
}

const expected = { account: 'demo-731', available: { cents: 1425, currency: 'USD' }, overdue: false };
const fallback = [{ type: 'text', text: 'Account checked' }];
assert.deepEqual(wire.get('get_balance').structuredContent, expected);
assert.deepEqual(wire.get('get_balance').content, []);
assert.deepEqual(wire.get('empty_object').structuredContent, {});
assert.deepEqual(wire.get('empty_object').content, []);
assert.deepEqual(wire.get('balance_with_text').structuredContent, expected);
assert.deepEqual(wire.get('balance_with_text').content, fallback);
assert.deepEqual(wire.get('text_only').content, fallback);
assert.deepEqual(wire.get('empty_result').content, []);
for (const name of ['text_only', 'empty_result']) assert.equal(wire.get(name).structuredContent, undefined);

const load = (path) => import(pathToFileURL(resolve(path)).href);
const { evaluate } = await load('src/node/index.ts');
const { ResultFailureReason } = await load('src/types/results.ts');
const target = { get_balance: expected, empty_object: {}, balance_with_text: fallback, text_only: fallback, empty_result: [] };
const tests = tools.map((name) => ({
  vars: { tool_name: name, prompt: JSON.stringify({ tool: name, args: {} }) },
  assert: [{ type: 'is-json', value: { const: target[name] } }],
}));
const run = await evaluate({
  providers: [{ id: 'mcp', config: { enabled: true, server: { ...launch, name: 'balance' } } }],
  prompts: ['{{prompt}}'], tests, writeLatestResults: false,
}, { cache: false, maxConcurrency: 1 });
const { results } = await run.toEvaluateSummary();
assert.equal(results.length, tools.length);
const seen = new Set();
for (const result of results) {
  const name = result.vars.tool_name;
  assert.ok(tools.includes(name) && !seen.has(name), name);
  seen.add(name);
  const baselineLoss = mode === 'baseline' && ['get_balance', 'empty_object'].includes(name);
  const response = result.response;
  assert.ok(response && !response.error, JSON.stringify([name, result.error, response?.error]));
  const value = JSON.parse(response.output);
  console.log(JSON.stringify({ mode, tool: name, sdkContent: wire.get(name).content,
    sdkStructured: wire.get(name).structuredContent, evaluated: value,
    assertionPass: result.success, failureReason: result.failureReason }));
  assert.deepEqual(value, baselineLoss ? [] : target[name], name);
  assert.equal(result.success, !baselineLoss, name);
  assert.equal(result.failureReason, baselineLoss ? ResultFailureReason.ASSERT : ResultFailureReason.NONE, name);
}
