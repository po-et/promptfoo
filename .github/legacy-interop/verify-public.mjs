// Invoked by verify-sdk.py from a Promptfoo source checkout with its dependencies.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, url] = process.argv.slice(2);
assert.ok(['baseline', 'fixed'].includes(mode));
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
const load = (file) => import(pathToFileURL(resolve(file)).href);
const { evaluate } = await load('src/node/index.ts');
const { ResultFailureReason } = await load('src/types/results.ts');
const rows = [];
for (const probe of ['send', 'stream', 'poll']) {
  const text = 'promptfoo-' + probe;
  const expected = 'reply: ' + text;
  const run = await evaluate({
    prompts: ['{{text}}'],
    providers: [{ id: 'a2a', config: {
      agentCardUrl: url + '/.well-known/agent-card.json',
      mode: probe === 'stream' ? 'stream' : 'send',
      polling: { enabled: true, intervalMs: 20, timeoutMs: 3000 },
      timeoutMs: 5000,
    } }],
    tests: [{ vars: { text }, assert: [{ type: 'equals', value: expected }] }],
    writeLatestResults: false,
  }, { cache: false, maxConcurrency: 1 });
  const summary = await run.toEvaluateSummary();
  assert.equal(summary.results.length, 1);
  const result = summary.results[0];
  rows.push({ probe, expected, success: result.success, failureReason: result.failureReason,
    output: result.response?.output, error: result.response?.error ?? result.error ?? null });
}
console.log(JSON.stringify({ promptfoo: rows }, null, 2));
for (const row of rows) {
  if (mode === 'baseline') {
    assert.equal(row.success, false, row.probe);
    assert.equal(row.failureReason, ResultFailureReason.ERROR, row.probe);
    assert.match(row.error ?? '', /HTTP 404/, row.probe);
  } else {
    assert.equal(row.success, true, row.probe);
    assert.equal(row.failureReason, ResultFailureReason.NONE, row.probe);
    assert.equal(row.output, row.expected, row.probe);
    assert.equal(row.error, null, row.probe);
  }
}
