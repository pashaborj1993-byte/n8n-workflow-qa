#!/usr/bin/env node
// Minimal MCP server (stdio, JSON-RPC 2.0, newline-delimited) exposing n8n-qa to Claude and other MCP clients.
// No dependencies on purpose, so `npx` starts it instantly.
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { lint, rules } from '../src/lint.js';
import { simulate } from '../src/sim/engine.js';
import { runCases, loadFixtureFile, runFixture } from '../src/fixtures.js';

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const workflowArg = {
  workflow: { description: 'The workflow JSON, as an object or a JSON string (an n8n export).', type: ['object', 'string'] },
  path: { description: 'Alternatively, a path to a workflow .json file on this machine.', type: 'string' },
};

const caseSchema = {
  type: 'object',
  description: 'One test case: { name, trigger?, webhook?: { body, query, headers }, input?: items, mocks: { "Node name": response | { "$error": "msg" } | { "passthrough": true } | { "sequence": [...] } }, env?, expect?: { reached, notReached, path, calls, items, output, input, params, response, error } }',
};

const TOOLS = [
  {
    name: 'lint_workflow',
    title: 'Lint an n8n workflow',
    description: 'Checks an n8n workflow for hardcoded secrets, missing error handling, unbound credentials, risky nodes (email, CRM writes, payments, deletes, shell) that run without human approval, AI agents with dangerous tools, unauthenticated webhooks and broken wiring. Run it on every workflow you create or edit, fix the errors and warnings, then run it again.',
    inputSchema: { type: 'object', properties: { ...workflowArg, rules: { type: 'object', description: 'Per-rule overrides, e.g. { "webhook-no-auth": "off" }.', additionalProperties: { enum: ['error', 'warning', 'info', 'off'] } } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'test_workflow',
    title: 'Run fixture tests on an n8n workflow',
    description: 'Runs the workflow offline: Code, Set, IF, Filter, Switch, Merge and Respond to Webhook nodes execute for real, and every node that talks to the outside world (HTTP, LLMs, email, CRMs, Wait-for-approval) returns the mock you give it. Checks each case\'s expectations and reports pass/fail. Use it to prove routing and parsing logic before importing a workflow into n8n. Pass "cases" inline, or "fixture_path" to a *.fixture.json file.',
    inputSchema: { type: 'object', properties: { ...workflowArg, cases: { type: 'array', items: caseSchema }, fixture_path: { type: 'string', description: 'Path to a fixture file ({ workflow, mocks, cases }).' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'simulate_workflow',
    title: 'Trace one simulated n8n run',
    description: 'Runs one case offline and returns the full trace: which nodes ran in what order, each node\'s output items, the resolved parameters of mocked nodes (what would have been sent), the webhook response, and any error. Use it to debug a failing test or to see what a workflow does with a given input.',
    inputSchema: { type: 'object', properties: { ...workflowArg, case: caseSchema }, required: ['case'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_rules',
    title: 'List lint rules',
    description: 'Lists every lint rule with its default severity and what it checks.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function getWorkflow(args) {
  if (args.workflow) return args.workflow;
  if (args.path) return readFileSync(resolve(args.path), 'utf8');
  throw new Error('Pass "workflow" (the JSON) or "path" (a file).');
}

function lintText(r) {
  const lines = [`${r.name}: ${r.summary.error} error(s), ${r.summary.warning} warning(s), ${r.summary.info} info`];
  for (const f of r.findings) lines.push(`- [${f.severity}] ${f.rule}${f.node ? ` @ "${f.node}"` : ''}: ${f.message}${f.fix ? ` Fix: ${f.fix}` : ''}`);
  return lines.join('\n');
}

function testText(results) {
  const passed = results.filter((r) => r.passed).length;
  const lines = [`${passed}/${results.length} passed`];
  for (const r of results) {
    lines.push(`${r.passed ? '✓' : '✗'} ${r.name}`);
    for (const f of r.failures) lines.push(`    ${f}`);
    if (!r.passed && r.executed.length) lines.push(`    ran: ${r.executed.join(' → ')}`);
  }
  return lines.join('\n');
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'lint_workflow': {
      const r = lint(getWorkflow(args), { rules: args.rules });
      return { content: [{ type: 'text', text: lintText(r) }], structuredContent: r };
    }
    case 'test_workflow': {
      let results;
      if (args.fixture_path) {
        const fx = loadFixtureFile(resolve(args.fixture_path), args.path ? resolve(args.path) : undefined);
        if (args.workflow) fx.workflow = typeof args.workflow === 'string' ? JSON.parse(args.workflow) : args.workflow;
        results = await runFixture(fx);
      } else {
        if (!Array.isArray(args.cases) || !args.cases.length) throw new Error('Pass "cases" (an array) or "fixture_path".');
        results = await runCases(getWorkflow(args), args.cases);
      }
      return { content: [{ type: 'text', text: testText(results) }], structuredContent: { results }, isError: false };
    }
    case 'simulate_workflow': {
      const r = await simulate(getWorkflow(args), args.case || {});
      return { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }], structuredContent: r };
    }
    case 'list_rules': {
      const list = rules.map(({ id, severity, description }) => ({ id, severity, description }));
      return { content: [{ type: 'text', text: list.map((r) => `${r.id} (${r.severity}): ${r.description}`).join('\n') }], structuredContent: { rules: list } };
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      return {
        protocolVersion: SUPPORTED.includes(requested) ? requested : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'n8n-workflow-qa', title: 'n8n Workflow QA', version: pkg.version },
        instructions: 'Use lint_workflow on every n8n workflow you write or change and fix what it reports. Use test_workflow with mocks for external nodes to prove the routing and parsing logic.',
      };
    }
    case 'ping': return {};
    case 'tools/list': return { tools: TOOLS };
    case 'tools/call':
      try {
        return await callTool(params?.name, params?.arguments);
      } catch (e) {
        if (e.code === -32602) throw e;
        return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
      }
    default:
      if (id === undefined) return undefined; // notification
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  try {
    const result = await handle(msg);
    if (msg.id !== undefined && result !== undefined) send({ jsonrpc: '2.0', id: msg.id, result });
  } catch (e) {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code || -32603, message: e.message } });
  }
});
