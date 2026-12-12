import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../src/sim/engine.js';
import { node, chain, wf } from './helpers.js';

const ifEq = (left, right, type = 'string', operation = 'equals') => ({
  conditions: { options: { caseSensitive: true }, conditions: [{ leftValue: left, rightValue: right, operator: { type, operation } }], combinator: 'and' },
});

test('runs Code, Set and IF for real and follows the right branch', async () => {
  const w = wf([
    node('Start', 'manualTrigger'),
    node('Double', 'code', { jsCode: 'return $input.all().map(i => ({ json: { n: i.json.n * 2 } }))' }),
    node('Tag', 'set', { includeOtherFields: true, assignments: { assignments: [{ name: 'meta.label', value: '=n is {{ $json.n }}', type: 'string' }, { name: 'big', value: '={{ $json.n > 5 }}', type: 'boolean' }] } }, { typeVersion: 3.4 }),
    node('Big?', 'if', ifEq('={{ $json.big }}', '', 'boolean', 'true'), { typeVersion: 2.2 }),
    node('Yes', 'noOp'),
    node('No', 'noOp'),
  ], { ...chain('Start', 'Double', 'Tag', 'Big?'), 'Big?': { main: [[{ node: 'Yes', type: 'main', index: 0 }], [{ node: 'No', type: 'main', index: 0 }]] } });
  const r = await simulate(w, { input: [{ n: 1 }, { n: 4 }] });
  assert.equal(r.ok, true, r.error?.message);
  assert.deepEqual(r.outputs.Tag[0], [{ n: 2, meta: { label: 'n is 2' }, big: false }, { n: 8, meta: { label: 'n is 8' }, big: true }]);
  assert.deepEqual(r.outputs.Yes[0].map((x) => x.n), [8]);
  assert.deepEqual(r.outputs.No[0].map((x) => x.n), [2]);
});

test('external nodes need mocks; mocks see resolved params', async () => {
  const w = wf([node('Hook', 'webhook'), node('Mail', 'emailSend', { toEmail: '={{ $json.body.email }}', subject: '=Hi {{ $json.body.name }}' })], chain('Hook', 'Mail'));
  let r = await simulate(w, { webhook: { body: { email: 'a@b.example', name: 'Ann' } } });
  assert.equal(r.ok, false);
  assert.equal(r.error.needsMock, true);
  assert.match(r.error.message, /Add it to "mocks"/);
  r = await simulate(w, { webhook: { body: { email: 'a@b.example', name: 'Ann' } }, mocks: { Mail: { passthrough: true } } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.params.Mail[0], { toEmail: 'a@b.example', subject: 'Hi Ann' });
});

test('$("Node") references, $env, and runOnceForEachItem', async () => {
  const w = wf([
    node('Start', 'manualTrigger'),
    node('Config', 'set', { assignments: { assignments: [{ name: 'greeting', value: 'Hallo', type: 'string' }] } }, { typeVersion: 3.4 }),
    node('Each', 'code', { mode: 'runOnceForEachItem', jsCode: "return { json: { text: $('Config').first().json.greeting + ' ' + $env.WHO } }" }),
  ], chain('Start', 'Config', 'Each'));
  const r = await simulate(w, { env: { WHO: 'Welt' } });
  assert.deepEqual(r.outputs.Each[0], [{ text: 'Hallo Welt' }]);
});

test('errors: stop the run, or follow onError settings; retries consume mock sequences', async () => {
  const mk = (extra) => wf([node('Start', 'manualTrigger'), node('API', 'httpRequest', { url: 'https://x.example' }, extra), node('OK', 'noOp'), node('Failed', 'noOp')],
    { ...chain('Start', 'API'), API: { main: [[{ node: 'OK', type: 'main', index: 0 }], [{ node: 'Failed', type: 'main', index: 0 }]] } });
  let r = await simulate(mk({}), { mocks: { API: { $error: 'boom' } } });
  assert.equal(r.ok, false);
  assert.equal(r.error.node, 'API');

  r = await simulate(mk({ onError: 'continueErrorOutput' }), { mocks: { API: { $error: 'boom' } } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.executed.slice(-1), ['Failed']);
  assert.equal(r.outputs.Failed[0][0].error, 'boom');

  r = await simulate(mk({ retryOnFail: true, maxTries: 3 }), { mocks: { API: { sequence: [{ $error: '503' }, { $error: '503' }, { ok: 1 }] } } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.outputs.OK[0], [{ ok: 1 }]);
});

test('Switch v3 with fallback, Merge append, Respond to Webhook', async () => {
  const rule = (v) => ({ conditions: { conditions: [{ leftValue: '={{ $json.kind }}', rightValue: v, operator: { type: 'string', operation: 'equals' } }], combinator: 'and' } });
  const w = wf([
    node('Hook', 'webhook'),
    node('Split', 'code', { jsCode: 'return $json.body.items' }),
    node('Route', 'switch', { rules: { values: [rule('a'), rule('b')] }, options: { fallbackOutput: 'extra' } }, { typeVersion: 3.2 }),
    node('A', 'set', { includeOtherFields: true, assignments: { assignments: [{ name: 'via', value: 'A', type: 'string' }] } }, { typeVersion: 3.4 }),
    node('B', 'set', { includeOtherFields: true, assignments: { assignments: [{ name: 'via', value: 'B', type: 'string' }] } }, { typeVersion: 3.4 }),
    node('Other', 'noOp'),
    node('Join', 'merge', { mode: 'append' }, { typeVersion: 3 }),
    node('Respond', 'respondToWebhook', { respondWith: 'json', responseBody: '={{ { count: $input.all().length } }}' }),
  ], {
    ...chain('Hook', 'Split', 'Route'),
    Route: { main: [[{ node: 'A', type: 'main', index: 0 }], [{ node: 'B', type: 'main', index: 0 }], [{ node: 'Other', type: 'main', index: 0 }]] },
    A: { main: [[{ node: 'Join', type: 'main', index: 0 }]] },
    B: { main: [[{ node: 'Join', type: 'main', index: 1 }]] },
    Join: { main: [[{ node: 'Respond', type: 'main', index: 0 }]] },
  });
  const r = await simulate(w, { webhook: { body: { items: [{ kind: 'a' }, { kind: 'b' }, { kind: 'z' }] } } });
  assert.equal(r.ok, true, r.error?.message);
  assert.deepEqual(r.outputs.Join[0].map((x) => x.via), ['A', 'B']);
  assert.deepEqual(r.outputs.Other[0], [{ kind: 'z' }]);
  assert.deepEqual(r.response.body, { count: 2 });
});

test('Wait for a human must be mocked; disabled nodes pass data through', async () => {
  const w = wf([node('Start', 'manualTrigger'), node('Off', 'set', { assignments: { assignments: [{ name: 'x', value: 1 }] } }, { disabled: true, typeVersion: 3.4 }), node('Approve', 'wait', { resume: 'webhook' })], chain('Start', 'Off', 'Approve'));
  let r = await simulate(w, { input: [{ a: 1 }] });
  assert.match(r.error.message, /waits for a human/);
  r = await simulate(w, { input: [{ a: 1 }], mocks: { Approve: { query: { decision: 'approve' } } } });
  assert.deepEqual(r.outputs.Off[0], [{ a: 1 }]);
  assert.deepEqual(r.outputs.Approve[0], [{ query: { decision: 'approve' } }]);
});

test('infinite loops are stopped', async () => {
  const w = wf([node('Start', 'manualTrigger'), node('Loop', 'noOp')], { ...chain('Start', 'Loop'), Loop: { main: [[{ node: 'Loop', type: 'main', index: 0 }]] } });
  const r = await simulate(w, {});
  assert.match(r.error.message, /loops forever/);
});

test('mocking a node that does not exist is an error', async () => {
  await assert.rejects(simulate(wf([node('Start', 'manualTrigger')]), { mocks: { Nope: {} } }), /not in the workflow/);
});
