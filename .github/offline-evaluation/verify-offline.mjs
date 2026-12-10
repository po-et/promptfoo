// Run on the disposable runner, in the exact Promptfoo source checkout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const mode = process.argv[2];
assert.ok(['baseline', 'fixed'].includes(mode));
const root = resolve('.');
const scratch = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'recorded-report-name-'));
const recordedUri = 'file://reports/December.txt';
const ordinary = ['Report is ready.', { output: 'December.txt', tags: ['billing'] }];
const uri = [{ output: recordedUri, tags: ['billing'] }];
assert.equal(existsSync(join(scratch, 'reports', 'December.txt')), false);

function observe(group, entries) {
  const input = join(scratch, group + '-answers.json');
  const assertions = join(scratch, group + '-assertions.yaml');
  const report = join(scratch, group + '-report.json');
  writeFileSync(input, JSON.stringify(entries), 'utf8');
  const disk = JSON.parse(readFileSync(input, 'utf8')).map((item) =>
    typeof item === 'string' ? { output: item } : item);
  // Use per-record literal output equality, without including a URI in a config field.
  const signatures = disk.map(({ output }) => [...output].map((c) => c.codePointAt(0)).join(','));
  assert.equal(new Set(signatures).size, disk.length);
  const predicate = "typeof output === 'string' && " + JSON.stringify(signatures)
    + ".includes([...output].map(c => c.codePointAt(0)).join(','))";
  writeFileSync(assertions, JSON.stringify([{ type: 'javascript', value: predicate }]), 'utf8');
  const result = spawnSync(join(root, 'node_modules/.bin/tsx'), [join(root, 'src/main.ts'),
    'eval', '--assertions', assertions, '--model-outputs', input, '--output', report,
    '--no-cache', '--no-write', '--max-concurrency', '1', '--no-table'], {
    cwd: scratch, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: scratch, CI: '1',
      PROMPTFOO_CONFIG_DIR: join(scratch, 'config'),
      PROMPTFOO_DISABLE_TELEMETRY: '1', PROMPTFOO_DISABLE_UPDATE: '1' },
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  if (!existsSync(report)) {
    const diagnostic = result.stdout + result.stderr;
    const reason = diagnostic.split('\n').find((line) => /No files found for variable output/i.test(line));
    if (reason) console.log(JSON.stringify({ mode, group, diagnostic: reason.trim(), exit: result.status }));
    assert.ok(group === 'uri' && mode === 'baseline' && result.status !== 0
        && diagnostic.includes('December.txt')
        && /not found|no such file|no files found|ENOENT|does not exist/i.test(diagnostic),
      'CLI failed before producing comparable results (status ' + result.status + ')');
    console.log(JSON.stringify({ mode, group, outcome: 'literal filename rejected before grading',
      exit: result.status, actual: null, score: null }));
    return 'rejected';
  }
  const saved = JSON.parse(readFileSync(report, 'utf8'));
  const rows = Array.isArray(saved.results) ? saved.results : saved.results.results;
  assert.equal(rows.length, disk.length);
  const seen = new Set();
  let changed = 0;
  for (const row of rows) {
    const i = row.testIdx;
    assert.ok(Number.isInteger(i) && i >= 0 && i < rows.length && !seen.has(i));
    seen.add(i);
    assert.equal(row.vars?.tags, disk[i].tags?.join(', '), 'record tags must survive export');
    const actual = row.response?.output;
    const same = actual === disk[i].output;
    const outcome = { mode, group, i, expected: disk[i].output, actual, tags: row.vars?.tags,
      exact: same, pass: row.success, score: row.score, failureReason: row.failureReason, exit: result.status };
    console.log(JSON.stringify(outcome));
    assert.equal(typeof actual, 'string', 'no comparable model output');
    assert.equal(row.success, same, 'grade did not match the on-disk literal');
    assert.equal(row.score, same ? 1 : 0);
    assert.equal(row.failureReason, same ? 0 : 1, 'expected a literal mismatch, not a provider error');
    if (group === 'control' || mode === 'fixed') assert.ok(same, JSON.stringify(outcome));
    if (!same) changed++;
  }
  assert.equal(result.status === 0, changed === 0);
  return changed ? 'mismatch' : 'exact';
}

assert.equal(observe('control', ordinary), 'exact');
const actual = observe('uri', uri);
assert.equal(existsSync(join(scratch, 'reports', 'December.txt')), false);
console.log(JSON.stringify({ mode, uriOutcome: actual, controlsPassed: 2,
  conclusion: actual === 'exact' && mode === 'baseline' ? 'hypothesis not reproduced' : actual }));
if (mode === 'fixed') assert.equal(actual, 'exact');
