// Run from the Promptfoo checkout with its own installed dependencies:
// node --import tsx /path/to/verify-public.mjs [baseline|fixed]
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mode = process.argv[2] ?? 'fixed';
assert.ok(['baseline', 'fixed'].includes(mode), 'Specify baseline or fixed');
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
const loadSource = (path) => import(pathToFileURL(resolve(path)).href);
// src/index.ts re-exports this public library function from ./node.
const { evaluate } = await loadSource('src/node/index.ts');
const { ResultFailureReason } = await loadSource('src/types/results.ts');
const probes = ['healthy', 'literal-brackets', 'heartbeat', 'empty'];
const requests = [];

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/message:stream');
    assert.match(req.headers.accept ?? '', /text\/event-stream/);
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    const probe = JSON.parse(body).message.parts[0].text;
    assert.ok(probes.includes(probe), 'Unexpected prompt: ' + probe);
    requests.push(probe);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (probe === 'heartbeat') {
      res.end(': keep-alive\n\n');
    } else if (probe === 'empty') {
      res.end();
    } else {
      const text = probe === 'healthy' ? 'agent answered' : '[]';
      const message = {
        role: 'ROLE_AGENT',
        contextId: 'context-' + probe,
        messageId: 'message-' + probe,
        parts: [{ text }],
      };
      res.end('data: ' + JSON.stringify({ message }) + '\n\n');
    }
  } catch (error) {
    console.error('Unexpected HTTP request:', error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const url = 'http://127.0.0.1:' + server.address().port;
  const run = await evaluate({
    prompts: ['{{probe}}'],
    providers: [{ id: 'a2a:' + url, config: { mode: 'stream' } }],
    tests: probes.map((probe) => ({
      vars: { probe },
      // Same assertion as examples/provider-a2a/promptfooconfig.yaml.
      assert: [{ type: 'not-contains', value: 'A2A Provider error' }],
    })),
    writeLatestResults: false,
  }, { cache: false, maxConcurrency: 1 });
  const { results } = await run.toEvaluateSummary();
  const rows = results.map((r) => ({
    probe: r.vars.probe,
    success: r.success,
    failureReason: r.failureReason,
    output: r.response?.output,
    error: r.response?.error ?? r.error ?? null,
  }));
  console.log(JSON.stringify({ mode, requests, rows }, null, 2));
  assert.deepEqual([...requests].sort(), [...probes].sort(), 'Expected four real POSTs');
  assert.deepEqual(rows.map((r) => r.probe).sort(), [...probes].sort());
  for (const row of rows) {
    const hasEvent = row.probe === 'healthy' || row.probe === 'literal-brackets';
    if (hasEvent || mode === 'baseline') {
      assert.equal(row.success, true, row.probe);
      assert.equal(row.failureReason, ResultFailureReason.NONE, row.probe);
      assert.equal(row.output, row.probe === 'healthy' ? 'agent answered' : '[]', row.probe);
      assert.equal(row.error, null, row.probe);
    } else {
      assert.equal(row.success, false, row.probe);
      assert.equal(row.failureReason, ResultFailureReason.ERROR, row.probe);
      assert.match(row.error ?? '', /A2A Provider error:.*(?:stream|event)/i, row.probe);
      assert.notEqual(row.output, '[]', row.probe);
    }
  }
} finally {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}
