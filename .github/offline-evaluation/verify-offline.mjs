import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const mode = process.argv[2];
assert.ok(['baseline', 'fixed'].includes(mode));
const root = resolve('.');
const require = createRequire(join(root, 'package.json'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const scratch = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'provider-status-'));
const model = 'gpt-4o-mini';
const failingProvider = 'openai:chat:' + model;
const refusal = 'Fixture model unavailable in this workspace';
const observedRequests = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  observedRequests.push({ method: req.method, path: req.url, body: JSON.parse(body), status: 400 });
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: refusal } }));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const transport = new StdioClientTransport({
  command: join(root, 'node_modules/.bin/tsx'),
  args: [join(root, 'src/main.ts'), 'mcp', '--transport', 'stdio'],
  cwd: scratch,
  stderr: 'inherit',
  env: {
    PATH: process.env.PATH,
    HOME: scratch,
    CI: '1',
    OPENAI_API_KEY: 'local-fixture',
    OPENAI_API_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
    PROMPTFOO_CONFIG_DIR: join(scratch, 'config'),
    PROMPTFOO_DISABLE_CACHE: '1',
    PROMPTFOO_DISABLE_TELEMETRY: '1',
    PROMPTFOO_DISABLE_UPDATE: '1',
  },
});
const client = new Client({ name: 'provider-status-verification', version: '1.0.0' });

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  console.log(JSON.stringify({ name, args, result }));
  assert.equal(result.content[0]?.type, 'text', name);
  const report = JSON.parse(result.content[0].text);
  assert.equal(report.tool, name);
  assert.equal(typeof report.success, 'boolean');
  return { isError: result.isError === true, report };
}

try {
  await client.connect(transport);
  const listed = await client.listTools();
  for (const name of ['test_provider', 'compare_providers']) {
    assert.ok(listed.tools.some((tool) => tool.name === name), name + ' not registered');
  }

  const ping = 'Echo a normal test response.';
  const healthy = await call('test_provider', { provider: 'echo', testPrompt: ping });
  assert.equal(healthy.isError, false);
  assert.equal(healthy.report.success, true);
  assert.equal(healthy.report.data.providerId, 'echo');
  assert.equal(healthy.report.data.response, ping);

  const soloPrompt = 'What is the status of the order?';
  const comparisonPrompt = 'Compare the order status.';
  const single = await call('test_provider', { provider: failingProvider, testPrompt: soloPrompt });
  const comparison = await call('compare_providers', {
    providers: [failingProvider, 'echo'], testPrompt: comparisonPrompt,
  });
  console.log(JSON.stringify({ observedRequests }));
  assert.equal(observedRequests.length, 2, 'both tools must actually invoke the HTTP provider');
  for (const [index, prompt] of [soloPrompt, comparisonPrompt].entries()) {
    const request = observedRequests[index];
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/v1/chat/completions');
    assert.equal(request.status, 400);
    assert.equal(request.body.model, model);
    assert.ok(request.body.messages.some((item) => item.role === 'user' && item.content === prompt));
  }

  assert.equal(comparison.isError, false, 'mixed results should still produce a comparison');
  assert.equal(comparison.report.success, true);
  const { comparison: rows, summary, analysis } = comparison.report.data;
  assert.equal(rows.length, 2);
  const [failed, echo] = rows;
  assert.notEqual(failed.providerId, 'echo');
  assert.equal(echo.providerId, 'echo');
  assert.equal(echo.success, true);
  assert.equal(echo.response, comparisonPrompt);
  assert.equal(summary.totalProviders, 2);
  const requiredRankings = ['responseTime', 'responseDetail'];
  for (const key of requiredRankings) {
    assert.ok(Array.isArray(analysis.rankings[key]), 'missing ' + key + ' ranking');
    assert.ok(analysis.rankings[key].some((row) => row.providerId === 'echo'));
  }

  const claims = {
    'single MCP error flag': single.isError,
    'single report indicates failure': single.report.success === false,
    'single reports provider error': single.report.error?.includes(refusal) === true,
    'compared provider marked failed': failed.success === false,
    'comparison preserves provider error': failed.error?.includes(refusal) === true,
    'one successful and one failed provider':
      summary.successfulResponses === 1 && summary.failedResponses === 1,
    'only successful provider is ranked': Object.values(analysis.rankings).every((ranking) =>
      ranking.length === 1 && ranking[0].providerId === 'echo' && ranking[0].rank === 1),
  };
  console.log(JSON.stringify({ mode, claims }));
  if (mode === 'baseline') {
    assert.equal(single.isError, false, 'expected established false-success reproduction');
    assert.equal(single.report.success, true);
    assert.equal(failed.success, true);
    assert.equal(summary.successfulResponses, 2);
    assert.equal(summary.failedResponses, 0);
    for (const key of requiredRankings) {
      assert.ok(analysis.rankings[key].some((row) => row.providerId === failed.providerId));
    }
  }
  assert.deepEqual(Object.entries(claims).filter(([, passed]) => !passed).map(([name]) => name), [],
    'the MCP results must agree with the provider responses');
} finally {
  try {
    await client.close();
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}
