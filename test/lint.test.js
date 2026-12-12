import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lint } from '../src/lint.js';
import { node, chain, wf, rulesOf } from './helpers.js';

const hook = () => node('Hook', 'webhook', { path: 'x', authentication: 'headerAuth' });

test('invalid JSON and missing nodes are reported, not thrown', () => {
  assert.throws(() => lint('{nope'), /not valid JSON/);
  assert.deepEqual(rulesOf(lint({})), ['invalid-structure']);
});

test('connections to unknown nodes and duplicate names', () => {
  const r = lint(wf([hook(), node('A', 'noOp'), node('A', 'noOp')], chain('Hook', 'Ghost')));
  const msgs = r.findings.filter((f) => f.rule === 'invalid-structure').map((f) => f.message).join('\n');
  assert.match(msgs, /Duplicate node name/);
  assert.match(msgs, /"Ghost", which is not a node/);
});

test('secrets: known token formats, literal auth headers, keys in URLs; expressions and placeholders are fine', () => {
  const anthropic = 'sk-' + 'ant-api03-' + 'A'.repeat(40);
  const r = lint(wf([
    hook(),
    node('Call', 'httpRequest', {
      url: 'https://example.com/v1?api_key=' + 'abcdef1234567890',
      headerParameters: { parameters: [{ name: 'Authorization', value: 'Bearer abcdefghijklmnop' }, { name: 'x-api-key', value: '={{ $env.KEY }}' }, { name: 'X-Api-Key', value: '<your key>' }] },
      jsonBody: `{"key":"${anthropic}"}`,
    }),
  ], chain('Hook', 'Call')));
  const secrets = r.findings.filter((f) => f.rule === 'hardcoded-secret');
  assert.equal(secrets.length, 3, secrets.map((s) => s.message).join('\n'));
  assert.ok(secrets.every((s) => s.severity === 'error'));
  assert.ok(secrets.some((s) => /Anthropic/.test(s.message)));
  assert.ok(secrets.some((s) => /Authorization/.test(s.message)));
  assert.ok(secrets.some((s) => /api_key/.test(s.message)));
});

test('Set node assignments named like secrets are flagged', () => {
  const r = lint(wf([hook(), node('Cfg', 'set', { assignments: { assignments: [{ name: 'openai_api_key', value: 'abc123def456ghi' }, { name: 'api_key', value: 'abc123def456ghi' }] } })], chain('Hook', 'Cfg')));
  assert.equal(r.findings.filter((f) => f.rule === 'hardcoded-secret').length, 1);
});

test('unpinned and missing credentials', () => {
  const r = lint(wf([
    hook(),
    node('Mail', 'gmail', { operation: 'getAll' }, { credentials: { gmailOAuth2: { name: 'My Gmail' } } }),
    node('Claude', 'httpRequest', { url: 'https://api.anthropic.com/v1/messages', authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth' }),
    node('Claude2', 'httpRequest', { url: 'https://api.anthropic.com/v1/messages' }),
  ], { ...chain('Hook', 'Mail', 'Claude', 'Claude2') }));
  assert.ok(rulesOf(r).includes('unpinned-credential@Mail'));
  assert.equal(r.findings.filter((f) => f.rule === 'missing-credential').length, 2);
});

test('error handling: error workflow, retries, unconnected error output', () => {
  const base = [hook(), node('Call', 'httpRequest', { url: 'https://example.com', options: { timeout: 1000 } })];
  let r = lint(wf(base, chain('Hook', 'Call')));
  assert.ok(rulesOf(r).includes('missing-error-workflow'));
  assert.ok(rulesOf(r).includes('unhandled-external-call@Call'));

  r = lint(wf([hook(), node('Call', 'httpRequest', { url: 'https://example.com', options: { timeout: 1000 } }, { retryOnFail: true })], chain('Hook', 'Call'), { settings: { executionOrder: 'v1', errorWorkflow: '12' } }));
  assert.ok(!rulesOf(r).some((x) => /missing-error-workflow|unhandled-external-call/.test(x)));

  r = lint(wf([hook(), node('Call', 'httpRequest', { url: 'https://example.com' }, { onError: 'continueErrorOutput' })], chain('Hook', 'Call')));
  assert.ok(rulesOf(r).includes('error-output-unconnected@Call'));
  assert.ok(rulesOf(r).includes('http-no-timeout@Call'));
});

test('risky nodes need an approval step on every path', () => {
  const nodes = [
    hook(),
    node('Claude', 'httpRequest', { url: 'https://api.anthropic.com/v1/messages', method: 'POST' }),
    node('Ask Reviewer', 'emailSend', {}),
    node('Wait', 'wait', { resume: 'webhook' }),
    node('Pay', 'stripe', { resource: 'charge', operation: 'create' }),
    node('Reply', 'emailSend', {}),
  ];
  // Hook -> Claude -> Ask Reviewer -> Wait -> Pay ; Claude -> Reply (no approval)
  const c = chain('Hook', 'Claude', 'Ask Reviewer', 'Wait', 'Pay');
  c.Claude.main[0].push({ node: 'Reply', type: 'main', index: 0 });
  const r = lint(wf(nodes, c));
  const risky = r.findings.filter((f) => f.rule === 'risky-node-without-approval');
  assert.deepEqual(risky.map((f) => f.node), ['Reply']); // Pay is behind Wait; Ask Reviewer is the approval request itself
  assert.match(risky[0].message, /using AI output/);
});

test('destructive operations and shell are errors; reads are fine', () => {
  const r = lint(wf([
    hook(),
    node('Read', 'postgres', { operation: 'select' }),
    node('Lookup', 'hubspot', { operation: 'get' }),
    node('Drop', 'postgres', { operation: 'deleteTable' }),
    node('Shell', 'executeCommand', { command: 'ls' }),
  ], chain('Hook', 'Read', 'Lookup', 'Drop', 'Shell')));
  const risky = r.findings.filter((f) => f.rule === 'risky-node-without-approval');
  assert.deepEqual(risky.map((f) => [f.node, f.severity]).sort(), [['Drop', 'error'], ['Read', 'warning'], ['Shell', 'error']]);
});

test('send-and-wait nodes count as approval', () => {
  const r = lint(wf([hook(), node('Ask', 'slack', { operation: 'sendAndWait' }), node('Write', 'hubspot', { operation: 'upsert' })], chain('Hook', 'Ask', 'Write')));
  assert.ok(!rulesOf(r).some((x) => x.startsWith('risky-node-without-approval')));
});

test('AI agent tools with side effects are flagged', () => {
  const nodes = [hook(), node('Agent', '@n8n/n8n-nodes-langchain.agent'), node('Send mail', 'gmailTool', { operation: 'send' }), node('Search', 'gmailTool', { operation: 'getAll' })];
  const c = { ...chain('Hook', 'Agent'), 'Send mail': { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] }, Search: { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] } };
  const r = lint(wf(nodes, c));
  assert.deepEqual(r.findings.filter((f) => f.rule === 'ai-agent-risky-tool').map((f) => f.node), ['Send mail']);
  assert.ok(!rulesOf(r).includes('unreachable-node@Send mail'));
  assert.ok(!rulesOf(r).includes('unhandled-external-call@Send mail'));
});

test('webhook auth, pinned data, unreachable nodes, dangerous code, names', () => {
  const r = lint(wf([
    node('Webhook', 'webhook', { path: 'x' }),
    node('Claude', 'httpRequest', { url: 'https://api.openai.com/v1/chat/completions', method: 'POST' }),
    node('Parse', 'code', { jsCode: 'return [{json: JSON.parse($json.text)}]; process.env.X; eval("1")' }),
    node('Orphan', 'noOp'),
  ], chain('Webhook', 'Claude', 'Parse'), { pinData: { Webhook: [{ json: { a: 1 } }] } }));
  const ids = rulesOf(r);
  for (const x of ['webhook-no-auth@Webhook', 'pinned-data@Webhook', 'unreachable-node@Orphan', 'default-node-name@Webhook']) assert.ok(ids.includes(x), x);
  assert.equal(r.findings.filter((f) => f.rule === 'dangerous-code').length, 3);
});

test('no-trigger and legacy execution order', () => {
  const r = lint({ nodes: [node('A', 'noOp')], connections: {} });
  assert.ok(rulesOf(r).includes('no-trigger'));
  assert.ok(rulesOf(r).includes('legacy-execution-order'));
});

test('suppressions in node notes and rule overrides', () => {
  const w = wf([node('Hook', 'webhook', { path: 'x' }, { notes: 'Public form. n8n-qa-disable webhook-no-auth' }), node('Mail', 'emailSend', {}, { notes: 'n8n-qa-disable' })], chain('Hook', 'Mail'));
  const r = lint(w, { rules: { 'missing-error-workflow': 'off', 'default-node-name': 'error' } });
  assert.deepEqual(rulesOf(r), []);
  assert.throws(() => lint(w, { rules: { 'webhook-no-auth': 'loud' } }), /Invalid severity/);
});

test('accepts n8n API response shapes', () => {
  const inner = wf([hook()], {});
  assert.equal(lint({ data: inner }).name, 'test');
  assert.equal(lint([inner]).name, 'test');
});

test('example workflows: the two published templates have no errors, the unsafe demo does', () => {
  const load = (f) => lint(readFileSync(new URL(`../examples/workflows/${f}`, import.meta.url), 'utf8'));
  assert.equal(load('lead-to-crm.json').summary.error, 0);
  assert.equal(load('invoice-extraction.json').summary.error, 0);
  const bad = load('support-agent-unsafe.json');
  assert.deepEqual(bad.findings.filter((f) => f.severity === 'error').map((f) => f.rule).sort(), ['ai-agent-risky-tool', 'hardcoded-secret', 'risky-node-without-approval']);
});
