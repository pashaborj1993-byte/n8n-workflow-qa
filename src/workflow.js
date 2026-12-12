// Loading, normalising and graph helpers for n8n workflow JSON.
import { readFileSync } from 'node:fs';

/**
 * Accepts the shapes people actually paste around:
 *  - a plain export ({ name, nodes, connections, ... })
 *  - an n8n API response ({ data: { nodes, connections } } or { data: [workflow] })
 *  - an array with one workflow
 *  - a JSON string of any of the above
 */
export function parseWorkflow(input) {
  let wf = input;
  if (typeof wf === 'string') {
    try {
      wf = JSON.parse(wf);
    } catch (e) {
      throw new Error(`Workflow is not valid JSON: ${e.message}`);
    }
  }
  if (Array.isArray(wf)) wf = wf[0];
  if (wf && wf.data && !wf.nodes) wf = Array.isArray(wf.data) ? wf.data[0] : wf.data;
  if (!wf || typeof wf !== 'object') throw new Error('Workflow must be a JSON object');
  return wf;
}

export function loadWorkflowFile(path) {
  return parseWorkflow(readFileSync(path, 'utf8'));
}

const short = (type = '') => type.split('.').pop();

export const nodeShortType = (node) => short(node.type);
export const isSticky = (node) => short(node.type) === 'stickyNote';

const TRIGGER_TYPES = new Set([
  'webhook', 'emailReadImap', 'formTrigger', 'manualTrigger', 'scheduleTrigger', 'cron', 'interval',
  'errorTrigger', 'chatTrigger', 'executeWorkflowTrigger', 'start', 'mcpTrigger', 'n8nTrigger', 'sseTrigger',
]);

export const isTrigger = (node) => {
  const t = short(node.type);
  return TRIGGER_TYPES.has(t) || /Trigger$/.test(t);
};

/** Builds a graph over every connection type. `main` edges are the data flow; ai_* edges attach sub-nodes. */
export function buildGraph(wf) {
  const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const out = new Map(); // name -> [{ to, type, output, input }]
  const inc = new Map(); // name -> [{ from, type, output, input }]
  for (const n of nodes) {
    out.set(n.name, []);
    inc.set(n.name, []);
  }
  const conns = wf.connections && typeof wf.connections === 'object' ? wf.connections : {};
  for (const [from, byType] of Object.entries(conns)) {
    if (!byType || typeof byType !== 'object') continue;
    for (const [type, outputs] of Object.entries(byType)) {
      if (!Array.isArray(outputs)) continue;
      outputs.forEach((targets, output) => {
        for (const t of targets || []) {
          if (!t || typeof t.node !== 'string') continue;
          const edge = { from, to: t.node, type: t.type || type, output, input: t.index || 0 };
          if (!out.has(from)) out.set(from, []);
          if (!inc.has(t.node)) inc.set(t.node, []);
          out.get(from).push(edge);
          inc.get(t.node).push(edge);
        }
      });
    }
  }
  const mainOut = (name) => (out.get(name) || []).filter((e) => e.type === 'main');
  const mainIn = (name) => (inc.get(name) || []).filter((e) => e.type === 'main');
  return { nodes, byName, out, inc, mainOut, mainIn };
}

/**
 * Names reachable from `starts` along main edges. `blocked(node)` stops traversal *through* a node
 * (the node itself is still reported as reached).
 */
export function reachable(graph, starts, blocked = () => false) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const node = graph.byName.get(name);
    if (node && blocked(node) && !starts.includes(name)) continue;
    for (const e of graph.mainOut(name)) if (!seen.has(e.to)) stack.push(e.to);
  }
  return seen;
}

/** Walks every string inside a value, giving a JSON-path-ish location. */
export function* walkStrings(value, path = '') {
  if (typeof value === 'string') {
    yield [path, value];
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* walkStrings(value[i], `${path}[${i}]`);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) yield* walkStrings(v, path ? `${path}.${k}` : k);
  }
}

export const isExpression = (v) => typeof v === 'string' && v.startsWith('=');
