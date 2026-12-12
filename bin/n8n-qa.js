#!/usr/bin/env node
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lint, rules } from '../src/lint.js';
import { formatText, formatJson, formatGithub, formatSarif, formatTestText } from '../src/report.js';
import { findFixtureFiles, loadFixtureFile, runFixture } from '../src/fixtures.js';

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));

const HELP = `n8n-qa ${pkg.version}: lint and test n8n workflows

Usage
  n8n-qa lint <workflow.json|dir>...   Check workflows for risky or broken patterns
  n8n-qa test <fixture.json|dir>...    Run offline fixture tests (*.fixture.json / *.test.json)
  n8n-qa rules                         List every rule

Lint options
  --format text|json|github|sarif      Output format (default: text)
  --config <file>                      Config file (default: ./.n8n-qa.json if present)
  --rule <id>=<error|warning|info|off> Override a rule (repeatable)
  --max-warnings <n>                   Fail when there are more than n warnings
  --quiet                              Only print errors

Test options
  --workflow <file>                    Use this workflow for every fixture file
  --format text|json

Exit code is 1 when there are errors, failing tests, or too many warnings.
Suppress a rule for one node by writing "n8n-qa-disable <rule-id>" in the node's notes.`;

function parseArgs(argv) {
  const args = { _: [], rule: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quiet' || a === '-q') args.quiet = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--version' || a === '-v') args.version = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined) fail(`Missing value for --${k}`);
      if (k === 'rule') args.rule.push(v);
      else args[k.replace(/-([a-z])/g, (_, x) => x.toUpperCase())] = v;
    } else args._.push(a);
  }
  return args;
}

function fail(msg) {
  process.stderr.write(`n8n-qa: ${msg}\n`);
  process.exit(2);
}

function workflowFiles(paths) {
  const out = [];
  const visit = (p) => {
    if (!existsSync(p)) fail(`No such file or directory: ${p}`);
    if (statSync(p).isDirectory()) {
      for (const e of readdirSync(p).sort()) {
        if (e === 'node_modules' || e.startsWith('.')) continue;
        const full = join(p, e);
        if (statSync(full).isDirectory()) visit(full);
        else if (e.endsWith('.json') && !/\.(fixture|test)\.json$|^(package|package-lock|tsconfig)\.json$/.test(e)) out.push(full);
      }
    } else out.push(p);
  };
  paths.forEach(visit);
  return out;
}

function loadConfig(args) {
  const path = args.config || (existsSync('.n8n-qa.json') ? '.n8n-qa.json' : null);
  const cfg = path ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const ruleOverrides = { ...(cfg.rules || {}) };
  for (const r of args.rule) {
    const [id, level] = r.split('=');
    if (!rules.some((x) => x.id === id)) fail(`Unknown rule "${id}". Run "n8n-qa rules" to list them.`);
    ruleOverrides[id] = level;
  }
  return { rules: ruleOverrides };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = args._;
  if (args.version) return console.log(pkg.version);
  if (args.help || !cmd) return console.log(HELP);

  if (cmd === 'rules') {
    if (args.format === 'json') return console.log(JSON.stringify(rules.map(({ id, severity, description }) => ({ id, severity, description })), null, 2));
    for (const r of rules) console.log(`${r.id.padEnd(28)} ${r.severity.padEnd(8)} ${r.description}`);
    return;
  }

  if (cmd === 'lint') {
    if (!rest.length) fail('lint needs at least one workflow file or directory');
    const config = loadConfig(args);
    const files = workflowFiles(rest);
    if (!files.length) fail('No workflow JSON files found');
    const results = [];
    let parseErrors = 0;
    for (const file of files) {
      try {
        results.push({ file: relative(process.cwd(), resolve(file)) || file, ...lint(readFileSync(file, 'utf8'), config) });
      } catch (e) {
        parseErrors++;
        results.push({ file, name: '', findings: [{ rule: 'invalid-structure', severity: 'error', node: null, message: e.message, fix: null }], summary: { error: 1, warning: 0, info: 0 } });
      }
    }
    const fmt = args.format || 'text';
    const out = fmt === 'json' ? formatJson(results) : fmt === 'github' ? formatGithub(results) : fmt === 'sarif' ? formatSarif(results, pkg.version) : formatText(results, { quiet: args.quiet });
    if (out) console.log(out);
    const errors = results.reduce((s, r) => s + r.summary.error, 0);
    const warnings = results.reduce((s, r) => s + r.summary.warning, 0);
    const maxW = args.maxWarnings !== undefined ? Number(args.maxWarnings) : Infinity;
    process.exitCode = errors > 0 || warnings > maxW ? 1 : 0;
    return;
  }

  if (cmd === 'test') {
    if (!rest.length) fail('test needs at least one fixture file or directory');
    const files = findFixtureFiles(rest);
    if (!files.length) fail('No fixture files found (expected *.fixture.json or *.test.json)');
    const report = [];
    for (const file of files) {
      const rel = relative(process.cwd(), resolve(file)) || file;
      try {
        const fx = loadFixtureFile(file, args.workflow && resolve(args.workflow));
        report.push({ file: rel, results: await runFixture(fx) });
      } catch (e) {
        report.push({ file: rel, error: e.message, results: [] });
      }
    }
    console.log(args.format === 'json' ? JSON.stringify(report, null, 2) : formatTestText(report));
    process.exitCode = report.some((f) => f.error || f.results.some((r) => !r.passed)) ? 1 : 0;
    return;
  }

  fail(`Unknown command "${cmd}". Run "n8n-qa --help".`);
}

main().catch((e) => {
  process.stderr.write(`n8n-qa: ${e.stack || e.message}\n`);
  process.exit(2);
});
