import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matches, check, runCases } from '../src/fixtures.js';
import { node, chain, wf } from './helpers.js';

test('matchers', () => {
  assert.equal(matches({ a: 1, b: { c: 'hello world' } }, { b: { c: { $regex: '^hello' } } }), null);
  assert.match(matches({ a: 1 }, { a: 2 }), /\$\.a: expected 2, got 1/);
  assert.equal(matches([1, 2, 3], [1, 2]), null);
  assert.equal(matches({ list: ['x', 'y'] }, { list: { $contains: 'y', $length: 2 } }), null);
  assert.equal(matches({ n: 5 }, { n: { $gt: 1, $lte: 5, $type: 'number' } }), null);
  assert.equal(matches({}, { gone: { $exists: false } }), null);
  assert.match(matches('abc', { $not: { $regex: 'b' } }), /should not match/);
});

test('check reports every kind of failed expectation', () => {
  const result = { ok: true, executed: ['T', 'A'], calls: { T: 1, A: 1 }, outputs: { A: [[{ v: 1 }]] }, inputs: { A: [[{ in: 1 }]] }, params: {}, response: null };
  const f = check(result, { reached: ['B'], notReached: ['A'], calls: { A: 2 }, items: { A: 3 }, output: { A: { v: 2 } }, response: {}, error: true });
  assert.equal(f.length, 7);
});

test('runCases runs inline cases (used by the MCP server)', async () => {
  const w = wf([node('Hook', 'webhook'), node('Echo', 'respondToWebhook', { respondWith: 'firstIncomingItem' })], chain('Hook', 'Echo'));
  const [ok, bad] = await runCases(w, [
    { name: 'echo', webhook: { body: { x: 1 } }, expect: { response: { body: { x: 1 } } } },
    { webhook: { body: { x: 1 } }, expect: { response: { body: { x: 2 } } } },
  ]);
  assert.equal(ok.passed, true);
  assert.equal(bad.passed, false);
  assert.equal(bad.name, 'case 2');
});
