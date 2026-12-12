import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const root = fileURLToPath(new URL('..', import.meta.url));

test('MCP server: initialize, list tools, lint and test over stdio', async () => {
  const proc = spawn(process.execPath, ['mcp/server.js'], { cwd: root });
  const rl = createInterface({ input: proc.stdout });
  const pending = new Map();
  rl.on('line', (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  let id = 0;
  const call = (method, params) => new Promise((res) => { const i = ++id; pending.set(i, res); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const tools = await call('tools/list');
    assert.deepEqual(tools.result.tools.map((t) => t.name), ['lint_workflow', 'test_workflow', 'simulate_workflow', 'list_rules']);
    const lint = await call('tools/call', { name: 'lint_workflow', arguments: { path: 'examples/workflows/support-agent-unsafe.json' } });
    assert.equal(lint.result.structuredContent.summary.error, 3);
    const tests = await call('tools/call', { name: 'test_workflow', arguments: { fixture_path: 'examples/fixtures/lead-to-crm.fixture.json' } });
    assert.match(tests.result.content[0].text, /^5\/5 passed/);
    const bad = await call('tools/call', { name: 'lint_workflow', arguments: {} });
    assert.equal(bad.result.isError, true);
    const unknown = await call('nope/nope');
    assert.equal(unknown.error.code, -32601);
  } finally {
    proc.kill();
  }
});
