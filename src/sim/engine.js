// An offline simulator for n8n workflows. It runs the logic nodes for real (Code, Set/Edit Fields,
// IF, Filter, Switch, Merge, Limit, NoOp, Respond to Webhook) and replaces everything that would
// touch the outside world with mocks from a fixture. It is meant for regression tests of the
// workflow's own logic, not as a full n8n runtime.
import { buildGraph, nodeShortType, isSticky, isTrigger, parseWorkflow } from '../workflow.js';
import { evaluate, runCode } from './expressions.js';
import { matchConditions, matchFilter } from './conditions.js';

const MAX_NODE_RUNS = 2000;

export class NeedsMockError extends Error {}

const wrap = (items) =>
  (Array.isArray(items) ? items : [items]).filter((x) => x !== undefined && x !== null).map((it) => (it && typeof it === 'object' && 'json' in it && Object.keys(it).every((k) => ['json', 'binary', 'pairedItem', 'error'].includes(k)) ? { ...it, json: it.json ?? {} } : { json: it }));

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function setPath(obj, path, value, dotNotation = true) {
  if (!dotNotation || !path.includes('.')) {
    obj[path] = value;
    return;
  }
  const parts = path.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (!o[p] || typeof o[p] !== 'object') o[p] = {};
    o = o[p];
  }
  o[parts.at(-1)] = value;
}

function castValue(type, v) {
  switch (type) {
    case 'number': case 'numberValue': return typeof v === 'number' ? v : Number(v);
    case 'boolean': case 'booleanValue': return v === true || v === 'true';
    case 'array': case 'arrayValue': case 'object': case 'objectValue':
      if (typeof v === 'string') { try { return JSON.parse(v); } catch { return v; } }
      return v;
    default: return v === undefined || v === null ? v : typeof v === 'object' ? v : String(v);
  }
}

/** Built-in node implementations: (ctx) => outputs (array of item arrays, one per output). */
const builtins = {
  async code({ node, items, run }) {
    const p = node.parameters || {};
    if (p.language && p.language !== 'javaScript') throw new NeedsMockError(`Code node "${node.name}" uses ${p.language}; the simulator only runs JavaScript. Mock it.`);
    const code = p.jsCode ?? p.functionCode ?? '';
    const helpers = run.helpersFor(node.name);
    if (p.mode === 'runOnceForEachItem') {
      const out = [];
      for (let i = 0; i < items.length; i++) {
        const r = await runCode(code, run, { items, itemIndex: i, nodeName: node.name }, helpers);
        if (r !== undefined && r !== null) out.push(...wrap(r));
      }
      return [out];
    }
    const r = await runCode(code, run, { items, itemIndex: 0, nodeName: node.name }, helpers);
    return [r === undefined || r === null ? [] : wrap(r)];
  },
  async function(ctx) { return builtins.code({ ...ctx, node: { ...ctx.node, parameters: { jsCode: ctx.node.parameters?.functionCode } } }); },

  async set({ node, items, run }) {
    const p = node.parameters || {};
    const v = Number(node.typeVersion || 1);
    const dot = p.options?.dotNotation !== false;
    return [items.map((item, i) => {
      const scope = { items, itemIndex: i, nodeName: node.name };
      let keep;
      if (v >= 3) {
        const include = v >= 3.3 ? (p.includeOtherFields ? (p.include || 'all') : 'none') : (p.include || 'none');
        keep = include === 'all' ? clone(item.json) : {};
        if (include === 'selected') for (const f of String(p.includeFields || '').split(',').map((s) => s.trim()).filter(Boolean)) keep[f] = clone(item.json[f]);
        if (include === 'except') { keep = clone(item.json); for (const f of String(p.excludeFields || '').split(',').map((s) => s.trim())) delete keep[f]; }
        if (p.mode === 'raw') {
          let obj = evaluate(p.jsonOutput, run, scope);
          if (typeof obj === 'string') obj = JSON.parse(obj);
          Object.assign(keep, clone(obj));
        } else if (p.assignments?.assignments) {
          for (const a of p.assignments.assignments) setPath(keep, evaluate(a.name, run, scope), castValue(a.type, evaluate(a.value, run, scope)), dot);
        } else if (p.fields?.values) {
          for (const f of p.fields.values) {
            const key = Object.keys(f).find((k) => k.endsWith('Value'));
            setPath(keep, evaluate(f.name, run, scope), castValue(f.type, evaluate(f[key], run, scope)), dot);
          }
        }
      } else {
        keep = p.keepOnlySet ? {} : clone(item.json);
        for (const type of ['string', 'number', 'boolean']) {
          for (const f of p.values?.[type] || []) setPath(keep, evaluate(f.name, run, scope), castValue(type, evaluate(f.value, run, scope)), dot);
        }
      }
      return { json: keep };
    })];
  },

  async if({ node, items, run }) {
    const t = [], f = [];
    items.forEach((item, i) => (matchConditions(node.parameters || {}, node.typeVersion, run, { items, itemIndex: i, nodeName: node.name }) ? t : f).push(item));
    return [t, f];
  },

  async filter({ node, items, run }) {
    const kept = [], dropped = [];
    items.forEach((item, i) => (matchConditions(node.parameters || {}, node.typeVersion, run, { items, itemIndex: i, nodeName: node.name }) ? kept : dropped).push(item));
    return [kept, dropped];
  },

  async switch({ node, items, run }) {
    const p = node.parameters || {};
    if (Number(node.typeVersion || 1) < 3) throw new NeedsMockError(`Switch node "${node.name}" is typeVersion ${node.typeVersion}; the simulator supports v3+. Mock it.`);
    const rules = p.rules?.values || [];
    const fallback = p.options?.fallbackOutput ?? 'none';
    const outCount = p.mode === 'expression' ? Number(p.numberOutputs || 4) : rules.length + (fallback === 'extra' ? 1 : 0);
    const outs = Array.from({ length: Math.max(outCount, 1) }, () => []);
    items.forEach((item, i) => {
      const scope = { items, itemIndex: i, nodeName: node.name };
      if (p.mode === 'expression') {
        const idx = Number(evaluate(p.output, run, scope));
        if (outs[idx]) outs[idx].push(item);
        return;
      }
      let matched = false;
      for (const [r, rule] of rules.entries()) {
        const filter = { ...rule.conditions, options: { ...(rule.conditions?.options || {}), caseSensitive: p.options?.ignoreCase ? false : rule.conditions?.options?.caseSensitive } };
        if (matchFilter(filter, run, scope)) {
          outs[r].push(item);
          matched = true;
          if (!p.options?.allMatchingOutputs) break;
        }
      }
      if (!matched) {
        if (fallback === 'extra') outs[rules.length].push(item);
        else if (typeof fallback === 'number' || /^\d+$/.test(String(fallback))) outs[Number(fallback)]?.push(item);
      }
    });
    return outs;
  },

  async merge({ node, inputs }) {
    const p = node.parameters || {};
    const mode = p.mode || 'append';
    const a = inputs[0] || [], b = inputs[1] || [];
    if (mode === 'append') return [inputs.flatMap((x) => x || [])];
    if (mode === 'chooseBranch') return [(p.chooseBranchMode === 'waitForBoth' || !p.output || p.output === 'input1' ? a : b)];
    if ((mode === 'combine' && (p.combineBy === 'combineByPosition' || p.combinationMode === 'mergeByPosition')) || mode === 'mergeByIndex') {
      const n = Math.max(a.length, b.length);
      return [Array.from({ length: n }, (_, i) => ({ json: { ...(a[i]?.json || {}), ...(b[i]?.json || {}) } }))];
    }
    throw new NeedsMockError(`Merge node "${node.name}" uses mode "${mode}${p.combineBy ? '/' + p.combineBy : ''}", which the simulator does not implement. Mock it.`);
  },

  async limit({ node, items }) {
    const max = Number(node.parameters?.maxItems ?? 1);
    return [node.parameters?.keep === 'lastItems' ? items.slice(-max) : items.slice(0, max)];
  },

  async noOp({ items }) { return [items]; },
  async executionData({ items }) { return [items]; },

  async respondToWebhook({ node, items, run }) {
    const p = node.parameters || {};
    const scope = { items, itemIndex: 0, nodeName: node.name };
    let body;
    switch (p.respondWith) {
      case 'json': body = evaluate(p.responseBody, run, scope); if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep string */ } } break;
      case 'text': body = evaluate(p.responseBody, run, scope); break;
      case 'noData': body = null; break;
      case 'firstIncomingItem': body = items[0]?.json; break;
      default: body = items.map((i) => i.json); // allIncomingItems (default)
    }
    run.response = { node: node.name, status: Number(p.options?.responseCode || 200), body };
    return [items];
  },

  async stopAndError({ node, items, run }) {
    const msg = evaluate(node.parameters?.errorMessage, run, { items, itemIndex: 0, nodeName: node.name }) || 'Stopped by Stop and Error node';
    throw new Error(String(msg));
  },

  async wait({ node, items }) {
    if (['webhook', 'form'].includes(node.parameters?.resume)) {
      throw new NeedsMockError(`"${node.name}" waits for a human (${node.parameters.resume}). Add a mock with what the person sends back, e.g. { "query": { "decision": "approve" } }.`);
    }
    return [items];
  },
};

/** Normalises a fixture mock into a function that returns outputs for one call. */
function mockRunner(spec, name) {
  let calls = 0;
  const resolve = (s, items) => {
    if (s && typeof s === 'object' && !Array.isArray(s)) {
      if ('$error' in s) {
        const e = new Error(typeof s.$error === 'string' ? s.$error : JSON.stringify(s.$error));
        e.mockError = true;
        throw e;
      }
      if (s.passthrough) return [items];
      if (Array.isArray(s.outputs)) return s.outputs.map((o) => wrap(o));
      if ('output' in s && typeof s.output === 'number') {
        const outs = [];
        outs[s.output] = s.items ? wrap(s.items) : items;
        for (let i = 0; i < outs.length; i++) outs[i] = outs[i] || [];
        return outs;
      }
      if (s.perItem !== undefined) return [items.map((it) => ({ json: { ...it.json, ...clone(s.perItem) } }))];
    }
    return [wrap(clone(s))];
  };
  return (items) => {
    const i = calls++;
    if (spec && typeof spec === 'object' && Array.isArray(spec.sequence)) {
      if (i >= spec.sequence.length) throw new Error(`Mock for "${name}" has a sequence of ${spec.sequence.length} responses but was called ${i + 1} times`);
      return resolve(spec.sequence[i], items);
    }
    return resolve(spec, items);
  };
}

/**
 * Runs one fixture case against a workflow.
 * @param {object} workflow parsed workflow
 * @param {object} fixture { trigger?, input?, webhook?, mocks?, env?, vars?, now?, binary? }
 */
export async function simulate(workflowInput, fixture = {}) {
  const wf = parseWorkflow(workflowInput);
  const graph = buildGraph(wf);
  const mocks = new Map(Object.entries(fixture.mocks || {}).map(([k, v]) => [k, mockRunner(v, k)]));
  for (const name of mocks.keys()) {
    if (!graph.byName.has(name)) throw new Error(`Fixture mocks node "${name}", which is not in the workflow`);
  }

  const outputs = new Map(); // name -> outputs[][]
  const calls = new Map(); // name -> [inputItems]
  const executed = [];
  const parentOf = new Map();
  const params = new Map(); // mocked node -> parameters as n8n would resolve them, per item
  const run = {
    wf,
    env: fixture.env || {},
    vars: fixture.vars || {},
    now: fixture.now ? new Date(fixture.now).getTime() : Date.UTC(2026, 0, 15, 9, 0, 0),
    executionId: 'qa-1',
    response: null,
    lastOutput(name) {
      const o = outputs.get(name);
      if (!o) return null;
      return o[0]?.length ? o[0] : o.flat();
    },
    prevNode(name) { return parentOf.get(name) || null; },
    helpersFor(name) {
      return {
        getBinaryDataBuffer: async (itemIndex, prop) => {
          const items = calls.get(name)?.at(-1) || [];
          const bin = items[itemIndex]?.binary?.[prop];
          if (!bin) throw new Error(`No binary property "${prop}" on item ${itemIndex}`);
          return Buffer.from(bin.data, 'base64');
        },
        httpRequest: async () => { throw new NeedsMockError(`Code node "${name}" calls this.helpers.httpRequest; mock the node instead.`); },
        httpRequestWithAuthentication: async () => { throw new NeedsMockError(`Code node "${name}" calls helpers.httpRequestWithAuthentication; mock the node instead.`); },
      };
    },
  };

  // Pick the trigger.
  const triggers = graph.nodes.filter((n) => isTrigger(n) && !isSticky(n));
  let start;
  if (fixture.trigger) {
    start = graph.byName.get(fixture.trigger);
    if (!start) throw new Error(`Fixture trigger "${fixture.trigger}" is not a node in the workflow`);
  } else {
    start = triggers.find((n) => !n.disabled) || triggers[0];
    if (!start) throw new Error('Workflow has no trigger node; set "trigger" in the fixture to the node to start from');
  }

  let startItems;
  if (fixture.webhook) {
    const w = fixture.webhook;
    startItems = [{ json: { headers: w.headers || {}, params: w.params || {}, query: w.query || {}, body: w.body ?? {} }, ...(w.binary ? { binary: w.binary } : {}) }];
  } else {
    startItems = wrap(fixture.input === undefined ? [{}] : clone(fixture.input));
  }
  if (fixture.binary) startItems = startItems.map((it, i) => ({ ...it, binary: Array.isArray(fixture.binary) ? fixture.binary[i] : fixture.binary }));

  const result = { ok: true, error: null, trigger: start.name, executed, outputs: {}, calls: {}, inputs: {}, params: {}, response: null };
  const pendingMerge = new Map(); // name -> inputs[]
  const stack = [];

  const finishNode = (name, outs) => {
    outputs.set(name, outs);
    // Depth-first in the order n8n v1 uses: output 0 first, then by vertical position.
    const children = [];
    for (const e of graph.mainOut(name)) {
      const items = outs[e.output] || [];
      if (!items.length) continue;
      children.push({ e, items });
    }
    const pos = (n) => graph.byName.get(n)?.position?.[1] ?? 0;
    children.sort((a, b) => a.e.output - b.e.output || pos(a.e.to) - pos(b.e.to));
    for (const c of children.reverse()) stack.push({ name: c.e.to, input: c.e.input, items: c.items.map((x) => ({ ...x, json: clone(x.json) })), from: name });
  };

  // Resolve a mocked node's parameters so tests can assert what would have been sent.
  const evalParams = (node, items) => (items.length ? items : [{ json: {} }]).map((_, i) => {
    try {
      return evaluate(node.parameters || {}, run, { items, itemIndex: i, nodeName: node.name });
    } catch (e) {
      return { $evalError: e.message };
    }
  });

  const runNode = async (node, inputs) => {
    const items = inputs[0] || inputs.find((x) => x?.length) || [];
    executed.push(node.name);
    if (!calls.has(node.name)) calls.set(node.name, []);
    calls.get(node.name).push(items);
    if (executed.length > MAX_NODE_RUNS) throw new Error(`Stopped after ${MAX_NODE_RUNS} node runs; the workflow probably loops forever`);

    const useItems = node.executeOnce ? items.slice(0, 1) : items;
    if (node.disabled) return [useItems];
    const maxTries = node.retryOnFail ? Math.max(1, Number(node.maxTries || 3)) : 1;
    let lastErr;
    for (let attempt = 0; attempt < maxTries; attempt++) {
      try {
        let outs;
        if (mocks.has(node.name)) {
          params.set(node.name, evalParams(node, useItems));
          outs = mocks.get(node.name)(useItems);
        }
        else if (builtins[nodeShortType(node)]) outs = await builtins[nodeShortType(node)]({ node, items: useItems, inputs, run });
        else throw new NeedsMockError(`"${node.name}" (${node.type}) talks to the outside world or is not simulated. Add it to "mocks" in the fixture.`);
        if (node.alwaysOutputData && !(outs[0] || []).length) outs[0] = [{ json: {} }];
        return outs;
      } catch (e) {
        lastErr = e;
        if (e instanceof NeedsMockError) break;
      }
    }
    const handling = node.onError || (node.continueOnFail ? 'continueRegularOutput' : 'stopWorkflow');
    if (!(lastErr instanceof NeedsMockError) && handling === 'continueErrorOutput') {
      const t = nodeShortType(node);
      const errIndex = t === 'if' || t === 'filter' ? 2 : 1;
      const outs = Array.from({ length: errIndex + 1 }, () => []);
      outs[errIndex] = (useItems.length ? useItems : [{ json: {} }]).map((it) => ({ json: { ...it.json, error: lastErr.message } }));
      return outs;
    }
    if (!(lastErr instanceof NeedsMockError) && handling === 'continueRegularOutput') return [[{ json: { error: lastErr.message } }]];
    lastErr.node = node.name;
    throw lastErr;
  };

  try {
    executed.push(start.name);
    calls.set(start.name, [startItems]);
    finishNode(start.name, mocks.has(start.name) ? mocks.get(start.name)(startItems) : [startItems]);

    for (;;) {
      while (stack.length) {
        const { name, input, items, from } = stack.pop();
        const node = graph.byName.get(name);
        if (!node || isSticky(node)) continue;
        if (!parentOf.has(name)) parentOf.set(name, from);
        const connectedInputs = new Set(graph.mainIn(name).map((e) => e.input));
        if (nodeShortType(node) === 'merge' && connectedInputs.size > 1) {
          const buf = pendingMerge.get(name) || [];
          buf[input] = [...(buf[input] || []), ...items];
          pendingMerge.set(name, buf);
          if ([...connectedInputs].every((i) => buf[i])) {
            pendingMerge.delete(name);
            finishNode(name, await runNode(node, buf));
          }
          continue;
        }
        finishNode(name, await runNode(node, [items]));
      }
      // Merges that only got one side run with what they have once nothing else is left.
      const next = pendingMerge.entries().next();
      if (next.done) break;
      const [name, buf] = next.value;
      pendingMerge.delete(name);
      const node = graph.byName.get(name);
      if ((node.parameters?.mode || 'append') === 'append' || node.parameters?.chooseBranchMode) finishNode(name, await runNode(node, buf));
    }
  } catch (e) {
    result.ok = false;
    result.error = { node: e.node || null, message: e.message, needsMock: e instanceof NeedsMockError };
  }

  for (const [name, outs] of outputs) result.outputs[name] = outs.map((o) => (o || []).map((i) => i.json));
  for (const [name, list] of calls) {
    result.calls[name] = list.length;
    result.inputs[name] = list.map((items) => items.map((i) => i.json));
  }
  for (const [name, list] of params) result.params[name] = list;
  result.response = run.response;
  return result;
}
