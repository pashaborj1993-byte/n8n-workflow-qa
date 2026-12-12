import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, ['bin/n8n-qa.js', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

test('lint exits 1 on errors and 0 when clean', () => {
  const bad = cli('lint', 'examples/workflows/support-agent-unsafe.json');
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /3 error\(s\)/);
  const ok = cli('lint', 'examples/workflows/lead-to-crm.json');
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(cli('lint', 'examples/workflows/lead-to-crm.json', '--max-warnings', '0').status, 1);
});

test('lint formats: json, github, sarif', () => {
  const json = JSON.parse(cli('lint', 'examples/workflows/support-agent-unsafe.json', '--format', 'json').stdout);
  assert.equal(json.summary.error, 3);
  assert.match(cli('lint', 'examples/workflows', '--format', 'github').stdout, /^::(error|warning|notice) file=/m);
  const sarif = JSON.parse(cli('lint', 'examples/workflows', '--format', 'sarif').stdout);
  assert.equal(sarif.version, '2.1.0');
  assert.ok(sarif.runs[0].results.length > 0);
});

test('--rule overrides and unknown rules', () => {
  const r = cli('lint', 'examples/workflows/support-agent-unsafe.json', '--rule', 'hardcoded-secret=off', '--rule', 'ai-agent-risky-tool=warning', '--rule', 'risky-node-without-approval=off', '--format', 'json');
  assert.equal(JSON.parse(r.stdout).summary.error, 0);
  assert.equal(r.status, 0);
  assert.equal(cli('lint', 'x.json', '--rule', 'nope=off').status, 2);
});

test('test command runs the example fixtures', () => {
  const r = cli('test', 'examples/fixtures');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /11 passed, 0 failed/);
});

test('rules and help', () => {
  assert.match(cli('rules').stdout, /risky-node-without-approval/);
  assert.match(cli('--help').stdout, /Usage/);
});
