import { parseWorkflow, buildGraph, isTrigger, isSticky } from './workflow.js';
import { rules } from './rules/index.js';

const ORDER = { error: 0, warning: 1, info: 2 };
const LEVELS = new Set(['error', 'warning', 'info', 'off']);

/** Parses "n8n-qa-disable rule-a, rule-b" (or bare "n8n-qa-disable" for all rules) from node notes. */
function suppressions(node) {
  const text = `${node.notes || ''}`;
  const m = text.match(/n8n-qa-disable(?:[ \t:]+([a-z0-9,\- \t]+))?/i);
  if (!m) return null;
  const list = (m[1] || '').split(/[,\s]+/).filter(Boolean);
  return list.length ? new Set(list) : 'all';
}

/**
 * Lints a workflow.
 * @param {object|string} input workflow JSON (object or string)
 * @param {object} [options]
 * @param {Record<string,'error'|'warning'|'info'|'off'>} [options.rules] per-rule severity overrides
 * @returns {{ name: string, findings: Array, summary: { error: number, warning: number, info: number } }}
 */
export function lint(input, options = {}) {
  const wf = parseWorkflow(input);
  const overrides = options.rules || {};
  for (const [id, level] of Object.entries(overrides)) {
    if (!LEVELS.has(level)) throw new Error(`Invalid severity "${level}" for rule ${id}`);
  }
  const graph = buildGraph(wf);
  const nodes = graph.nodes.filter((n) => n && typeof n === 'object');
  // Sub-nodes (chat models, memory, AI tools) hang off a root node through ai_* connections.
  const subNodes = new Set();
  for (const edges of graph.out.values()) for (const e of edges) if (e.type !== 'main') subNodes.add(e.from);
  const ctx = { wf, graph, nodes, subNodes, triggers: nodes.filter((n) => isTrigger(n) && !n.disabled && !isSticky(n)) };

  const findings = [];
  for (const rule of rules) {
    if (overrides[rule.id] === 'off') continue;
    let out;
    try {
      out = rule.check(ctx) || [];
    } catch (e) {
      if (rule.id === 'invalid-structure') throw e;
      // A broken workflow can trip later rules; invalid-structure already reports why.
      continue;
    }
    for (const f of out) {
      const node = f.node ? graph.byName.get(f.node) : null;
      const sup = node ? suppressions(node) : null;
      if (sup === 'all' || (sup && sup.has(rule.id))) continue;
      findings.push({
        rule: rule.id,
        severity: overrides[rule.id] || f.severity || rule.severity,
        node: f.node || null,
        message: f.message,
        fix: f.fix || null,
        ...(f.path ? { path: f.path } : {}),
      });
    }
    if (rule.id === 'invalid-structure' && out.some((f) => /no "nodes" array/.test(f.message))) break;
  }
  findings.sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || (a.node || '').localeCompare(b.node || ''));
  const summary = { error: 0, warning: 0, info: 0 };
  for (const f of findings) summary[f.severity]++;
  return { name: wf.name || '(unnamed workflow)', findings, summary };
}

export { rules };
