// Fixture files: run workflow test cases offline and check expectations.
import { readFileSync, statSync, readdirSync } from 'node:fs';
import { dirname, resolve, join, basename } from 'node:path';
import { simulate } from './sim/engine.js';
import { parseWorkflow } from './workflow.js';

/**
 * Subset matching with a few operators:
 *   { "$regex": "..." } { "$contains": x } { "$exists": bool } { "$gt"|"$gte"|"$lt"|"$lte": n }
 *   { "$type": "string" } { "$length": n } { "$not": matcher }
 * Objects match if every listed key matches; arrays match element by element (extra actual elements allowed
 * only with "$partial"); everything else is compared with ===.
 */
export function matches(actual, expected, path = '$') {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    const keys = Object.keys(expected);
    if (keys.length && keys.every((k) => k.startsWith('$'))) {
      for (const k of keys) {
        const v = expected[k];
        const fail = (why) => `${path}: ${why} (got ${short(actual)})`;
        switch (k) {
          case '$regex': if (!new RegExp(v, 's').test(String(actual ?? ''))) return fail(`does not match /${v}/`); break;
          case '$contains':
            if (Array.isArray(actual) ? !actual.some((a) => matches(a, v) === null) : !String(actual ?? '').includes(String(v))) return fail(`does not contain ${short(v)}`);
            break;
          case '$exists': if ((actual !== undefined && actual !== null) !== v) return fail(v ? 'is missing' : 'should not exist'); break;
          case '$gt': if (!(actual > v)) return fail(`is not > ${v}`); break;
          case '$gte': if (!(actual >= v)) return fail(`is not >= ${v}`); break;
          case '$lt': if (!(actual < v)) return fail(`is not < ${v}`); break;
          case '$lte': if (!(actual <= v)) return fail(`is not <= ${v}`); break;
          case '$type': if ((Array.isArray(actual) ? 'array' : actual === null ? 'null' : typeof actual) !== v) return fail(`is not of type ${v}`); break;
          case '$length': if ((actual?.length ?? -1) !== v) return fail(`does not have length ${v}`); break;
          case '$not': if (matches(actual, v, path) === null) return fail(`should not match ${short(v)}`); break;
          case '$partial': break;
          default: return `${path}: unknown matcher ${k}`;
        }
      }
      return null;
    }
    if (!actual || typeof actual !== 'object') return `${path}: expected an object, got ${short(actual)}`;
    for (const k of keys) {
      const r = matches(actual[k], expected[k], `${path}.${k}`);
      if (r) return r;
    }
    return null;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected an array, got ${short(actual)}`;
    if (actual.length < expected.length) return `${path}: expected at least ${expected.length} items, got ${actual.length}`;
    for (let i = 0; i < expected.length; i++) {
      const r = matches(actual[i], expected[i], `${path}[${i}]`);
      if (r) return r;
    }
    return null;
  }
  return actual === expected ? null : `${path}: expected ${short(expected)}, got ${short(actual)}`;
}

const short = (v) => {
  const s = v === undefined ? 'undefined' : JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

/** Checks a simulation result against a case's "expect" block. Returns a list of failure messages. */
export function check(result, expect = {}) {
  const failures = [];
  const ran = new Set(result.executed);
  if (expect.error) {
    if (result.ok) failures.push('expected the run to fail, but it succeeded');
    else if (typeof expect.error === 'string' && !result.error.message.includes(expect.error)) failures.push(`expected error containing "${expect.error}", got "${result.error.message}"`);
    else if (expect.errorNode && result.error.node !== expect.errorNode) failures.push(`expected the error in "${expect.errorNode}", got "${result.error.node}"`);
  } else if (!result.ok) {
    failures.push(`run failed${result.error.node ? ` at "${result.error.node}"` : ''}: ${result.error.message}`);
  }
  for (const n of expect.reached || []) if (!ran.has(n)) failures.push(`expected "${n}" to run, but it did not`);
  for (const n of expect.notReached || []) if (ran.has(n)) failures.push(`expected "${n}" not to run, but it did`);
  if (expect.path) {
    const filtered = result.executed.filter((n) => expect.path.includes(n));
    if (JSON.stringify(filtered) !== JSON.stringify(expect.path)) failures.push(`expected path ${expect.path.join(' → ')}, got ${filtered.join(' → ')}`);
  }
  for (const [n, count] of Object.entries(expect.calls || {})) {
    const got = result.calls[n] || 0;
    if (got !== count) failures.push(`expected "${n}" to run ${count} time(s), ran ${got}`);
  }
  for (const [n, count] of Object.entries(expect.items || {})) {
    const got = (result.outputs[n] || [])[0]?.length ?? 0;
    if (got !== count) failures.push(`expected "${n}" to output ${count} item(s), got ${got}`);
  }
  for (const [n, m] of Object.entries(expect.output || {})) {
    const outs = result.outputs[n];
    if (!outs) { failures.push(`expected output from "${n}", but it did not run`); continue; }
    const items = outs[expect.outputIndex?.[n] ?? 0] || [];
    const r = Array.isArray(m) ? matches(items, m, n) : items.some((it) => matches(it, m) === null) ? null : `${n}: no output item matches ${short(m)}${items[0] ? `; first item: ${short(items[0])}` : ''}`;
    if (r) failures.push(r);
  }
  for (const [n, m] of Object.entries(expect.input || {})) {
    const list = result.inputs[n];
    if (!list) { failures.push(`expected "${n}" to receive input, but it did not run`); continue; }
    const items = list.at(-1);
    const r = Array.isArray(m) ? matches(items, m, `${n} (input)`) : items.some((it) => matches(it, m) === null) ? null : `${n}: no input item matches ${short(m)}${items[0] ? `; first item: ${short(items[0])}` : ''}`;
    if (r) failures.push(r);
  }
  for (const [n, m] of Object.entries(expect.params || {})) {
    const list = result.params[n];
    if (!list) { failures.push(`expected "${n}" to be called (it must be mocked to check params), but it was not`); continue; }
    const r = Array.isArray(m) ? matches(list, m, `${n} (params)`) : list.some((p) => matches(p, m) === null) ? null : `${n}: no call has params matching ${short(m)}; first: ${short(list[0])}`;
    if (r) failures.push(r);
  }
  if (expect.response !== undefined) {
    if (!result.response) failures.push('expected a webhook response, but no Respond to Webhook node ran');
    else {
      const r = matches(result.response.body, expect.response, 'response');
      if (r) failures.push(r);
    }
  }
  return failures;
}

/** Loads a fixture file: { workflow, mocks?, env?, cases: [...] } or a single case with "workflow". */
export function loadFixtureFile(path, workflowOverride) {
  const spec = JSON.parse(readFileSync(path, 'utf8'));
  const base = dirname(path);
  const wfPath = workflowOverride || (spec.workflow && typeof spec.workflow === 'string' ? resolve(base, spec.workflow) : null);
  const workflow = spec.workflow && typeof spec.workflow === 'object' ? parseWorkflow(spec.workflow) : wfPath ? parseWorkflow(readFileSync(wfPath, 'utf8')) : null;
  if (!workflow) throw new Error(`${path}: set "workflow" to the workflow JSON path (relative to the fixture) or pass --workflow`);
  const cases = spec.cases || [spec];
  return { path, workflowPath: wfPath, workflow, cases: cases.map((c, i) => resolveCase(c, spec, base, i)) };
}

function resolveCase(c, spec, base, i) {
  const loadRef = (v) => (v && typeof v === 'object' && !Array.isArray(v) && typeof v.$file === 'string' ? JSON.parse(readFileSync(resolve(base, v.$file), 'utf8')) : v);
  const mocks = Object.fromEntries(Object.entries({ ...(spec.mocks || {}), ...(c.mocks || {}) }).map(([k, v]) => [k, loadRef(v)]));
  // Binary properties may point at a file: { "file": "data/invoice.pdf", "mimeType": "application/pdf" }
  const loadBinary = (bin) => bin && Object.fromEntries(Object.entries(bin).map(([k, v]) => [k, v && v.file ? { mimeType: v.mimeType || 'application/octet-stream', fileName: v.fileName || basename(v.file), data: readFileSync(resolve(base, v.file)).toString('base64') } : v]));
  const webhook = c.webhook && { ...c.webhook, body: loadRef(c.webhook.body), binary: loadBinary(c.webhook.binary) };
  const binary = Array.isArray(c.binary) ? c.binary.map(loadBinary) : loadBinary(c.binary);
  return { name: c.name || `case ${i + 1}`, ...c, webhook, binary, input: loadRef(c.input), mocks, env: { ...(spec.env || {}), ...(c.env || {}) }, vars: { ...(spec.vars || {}), ...(c.vars || {}) }, now: c.now || spec.now };
}

/** Expands paths: directories become every *.fixture.json / *.test.json inside (recursive). */
export function findFixtureFiles(paths) {
  const out = [];
  const visit = (p) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const e of readdirSync(p).sort()) {
        const full = join(p, e);
        if (statSync(full).isDirectory()) visit(full);
        else if (/\.(fixture|test)\.json$/.test(e)) out.push(full);
      }
    } else out.push(p);
  };
  paths.forEach(visit);
  return out;
}

/** Runs every case of a loaded fixture. */
export async function runFixture(fx) {
  const results = [];
  for (const c of fx.cases) {
    const started = Date.now();
    let result, failures;
    try {
      result = await simulate(fx.workflow, c);
      failures = check(result, c.expect);
    } catch (e) {
      result = null;
      failures = [e.message];
    }
    results.push({ name: c.name, passed: failures.length === 0, failures, ms: Date.now() - started, executed: result?.executed || [] });
  }
  return results;
}

/** Runs cases given inline (used by the MCP server). */
export async function runCases(workflow, cases) {
  return runFixture({ workflow: parseWorkflow(workflow), cases: cases.map((c, i) => ({ name: c.name || `case ${i + 1}`, ...c })) });
}
