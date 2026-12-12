// A small evaluator for n8n expressions ("={{ $json.x }}") and Code node bodies.
// It runs workflow code in a fresh node:vm context. That keeps globals apart; it is NOT a
// security sandbox, so only test workflows you would also run in your own n8n.
import vm from 'node:vm';

const TIMEOUT_MS = 2000;

/** Brings values created inside the vm back into this realm (plain JSON, like n8n stores item data). */
export function toHostRealm(v) {
  if (v === null || typeof v !== 'object') return v;
  try {
    return JSON.parse(JSON.stringify(v));
  } catch {
    return v;
  }
}

/** Builds the $-variables n8n exposes, for one item of one node run. */
export function dataProxies(run, { items, itemIndex = 0, nodeName }) {
  const json = items[itemIndex]?.json ?? {};
  const nodeAccess = (name) => {
    const list = run.lastOutput(name);
    if (!list) throw new Error(`Expression references node "${name}", which has not run yet in this test`);
    const pick = list[itemIndex] || list[0] || { json: {} };
    return {
      all: () => list,
      first: () => list[0],
      last: () => list[list.length - 1],
      item: pick,
      itemMatching: (i) => list[i],
      json: pick.json,
      isExecuted: true,
      params: run.wf.nodes.find((n) => n.name === name)?.parameters || {},
    };
  };
  const now = new Date(run.now);
  return {
    $json: json,
    $binary: items[itemIndex]?.binary ?? {},
    $input: {
      all: () => items,
      first: () => items[0],
      last: () => items[items.length - 1],
      item: items[itemIndex],
      params: run.wf.nodes.find((n) => n.name === nodeName)?.parameters || {},
    },
    $: nodeAccess,
    $node: new Proxy({}, { get: (_, name) => (typeof name === 'string' ? nodeAccess(name) : undefined) }),
    $items: (name) => (name ? run.lastOutput(name) : items) || [],
    $env: run.env,
    $vars: run.vars,
    $execution: { id: run.executionId, mode: 'test', resumeUrl: `https://n8n.test/webhook-waiting/${run.executionId}`, resumeFormUrl: `https://n8n.test/form-waiting/${run.executionId}`, customData: { set() {}, get() {}, setAll() {}, getAll: () => ({}) } },
    $workflow: { id: run.wf.id || 'test', name: run.wf.name || '', active: false },
    $prevNode: { name: run.prevNode(nodeName) },
    $now: now,
    $today: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
    $runIndex: 0,
    $itemIndex: itemIndex,
    $position: itemIndex,
    $jmespath: () => { throw new Error('$jmespath is not supported by the n8n-qa simulator; mock this node'); },
  };
}

function context(globals) {
  return vm.createContext({ ...globals, console: { log() {}, warn() {}, error() {}, info() {} } });
}

/** Evaluates a parameter value. Non-expressions are returned unchanged. */
export function evaluate(value, run, scope) {
  if (Array.isArray(value)) return value.map((v) => evaluate(v, run, scope));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, evaluate(v, run, scope)]));
  }
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const tpl = value.slice(1);
  const ctx = context(dataProxies(run, scope));
  const parts = [];
  let i = 0;
  let whole = null;
  const re = /\{\{([\s\S]*?)\}\}/g;
  let m;
  while ((m = re.exec(tpl))) {
    if (m.index > i) parts.push(tpl.slice(i, m.index));
    const result = new vm.Script(`(${m[1]})`).runInContext(ctx, { timeout: TIMEOUT_MS });
    if (m.index === 0 && re.lastIndex === tpl.length) whole = { result };
    parts.push(result);
    i = re.lastIndex;
  }
  if (whole) return toHostRealm(whole.result);
  if (i < tpl.length) parts.push(tpl.slice(i));
  return parts.map((p) => (p === null || p === undefined ? '' : typeof p === 'object' ? JSON.stringify(p) : String(p))).join('');
}

const AsyncFunctionSrc = (body) => `(async function () {\n${body}\n})`;

/** Runs a Code node body. Returns whatever the code returns. */
export async function runCode(code, run, scope, helpers = {}) {
  const globals = dataProxies(run, scope);
  const ctx = context({ ...globals, helpers, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, setTimeout, structuredClone });
  const fn = new vm.Script(AsyncFunctionSrc(code)).runInContext(ctx, { timeout: TIMEOUT_MS });
  return toHostRealm(await fn.call({ helpers, getNodeParameter: () => undefined }));
}
