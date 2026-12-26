// Run in the source checkout on the disposable runner:
// node /absolute/path/to/verify-offline.mjs baseline|fixed
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const mode = process.argv[2];
assert.ok(['baseline', 'fixed'].includes(mode));
const inputs = [
  { label: 'ordinary output', entry: 'Payment received.' },
  { label: 'ordinary tagged output', entry: { output: 'Please send an invoice.', tags: ['billing'] } },
  { label: 'defined tag expression', entry: { output: 'Hello {{ tags }}!', tags: ['billing'] } },
  { label: 'final newline', entry: 'Invoice ready.\n' },
  { label: 'unbound placeholder', entry: 'Dear {{ customer }}, your statement is ready.' },
  { label: 'quoted JSON artifact', entry: { output: JSON.stringify({ template: 'Hello "{{ tags }}"', count: 2 }, null, 2), tags: ['billing'] } },
  { label: 'multiline text template', entry: { output: 'Subject: Invoice template\n\nDear {{ customer }},\nGroup: {{ tags }}\nThank you.', tags: ['onboarding', 'billing'] } },
  { label: 'template code', entry: { output: "const template = 'Hi {{ tags }}!';\nrender(template);", tags: ['code'] } },
];
const root = resolve('.');
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'promptfoo-offline-text-'));
const inputPath = join(scratch, 'model-outputs.json');
const assertionPath = join(scratch, 'assertions.yaml');
const resultPath = join(scratch, 'results.json');
writeFileSync(inputPath, JSON.stringify(inputs.map((item) => item.entry)), 'utf8');
// Generate the expected values from the actual file. Encode them solely to keep template
// syntax out of the assertion itself. Equality covers every literal code point and newline.
const disk = JSON.parse(readFileSync(inputPath, 'utf8')).map((v) => typeof v === 'string' ? v : v.output);
const signatures = disk.map((v) => [...v].map((c) => c.codePointAt(0).toString(16)).join('-'));
assert.equal(new Set(signatures).size, disk.length);
const rule = "typeof output === 'string' && " + JSON.stringify(signatures)
  + ".includes([...output].map(c => c.codePointAt(0).toString(16)).join('-'))";
writeFileSync(assertionPath, JSON.stringify([{ type: 'javascript', value: rule }]), 'utf8');
const args = [join(root, 'src/main.ts'), 'eval', '--assertions', assertionPath,
  '--model-outputs', inputPath, '--output', resultPath, '--no-cache', '--no-write',
  '--max-concurrency', '1', '--no-table'];
const cli = spawnSync(join(root, 'node_modules/.bin/tsx'), args, {
  cwd: scratch, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
  env: { PATH: process.env.PATH, HOME: scratch, CI: '1',
    PROMPTFOO_CONFIG_DIR: join(scratch, 'config'),
    PROMPTFOO_DISABLE_TELEMETRY: '1', PROMPTFOO_DISABLE_UPDATE: '1' },
});
if (cli.error) throw cli.error;
assert.equal(cli.signal, null);
console.log(JSON.stringify({ mode, exit: cli.status }));
let report;
try {
  report = JSON.parse(readFileSync(resultPath, 'utf8'));
} catch (error) {
  console.error('CLI did not write a valid report:', cli.stdout.slice(-3500), cli.stderr.slice(-3500));
  throw error;
}
const rows = Array.isArray(report.results) ? report.results : report.results.results;
assert.equal(rows.length, disk.length);
const found = new Set();
let mismatches = 0;
for (const row of rows) {
  const i = row.testIdx;
  assert.ok(Number.isInteger(i) && i >= 0 && i < disk.length && !found.has(i));
  found.add(i);
  const original = disk[i];
  const actual = row.response?.output;
  const same = actual === original;
  console.log(JSON.stringify({ label: inputs[i].label, original, actual, same,
    success: row.success, score: row.score, failureReason: row.failureReason,
    assertion: row.gradingResult?.reason, error: row.error ?? row.response?.error ?? null }));
  assert.equal(typeof actual, 'string', inputs[i].label + ': missing echo provider response');
  // This also rejects a red caused by configuration, assertion syntax or a provider error.
  assert.equal(row.success, same, inputs[i].label + ': grade should match exact comparison');
  assert.equal(row.score, same ? 1 : 0, inputs[i].label + ': grade score');
  assert.equal(row.failureReason, same ? 0 : 1, inputs[i].label + ': expected normal verdict or assertion failure');
  if (i < 2) assert.ok(same, inputs[i].label + ': positive control');
  if (!same) mismatches++;
}
assert.equal(cli.status === 0, mismatches === 0, 'exit code should agree with the verified grades');
if (mode === 'fixed') assert.equal(mismatches, 0, 'every recorded output must survive verbatim');
if (mode === 'baseline') assert.ok(mismatches > 0, 'the diagnosed baseline did not reproduce any changes');
console.log(JSON.stringify({ mode, rows: rows.length, changed: mismatches, exit: cli.status }));
