// Output formats for lint results.
import { rules } from './rules/index.js';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const SEV = { error: (s) => c('31', s), warning: (s) => c('33', s), info: (s) => c('36', s) };

export function formatText(results, { quiet = false } = {}) {
  const lines = [];
  const total = { error: 0, warning: 0, info: 0 };
  for (const r of results) {
    const shown = r.findings.filter((f) => !quiet || f.severity === 'error');
    for (const k of Object.keys(total)) total[k] += r.summary[k];
    lines.push(`${c('1', r.file)}  ${c('2', r.name)}`);
    if (!shown.length) {
      lines.push(`  ${c('32', '✓')} no problems${quiet && r.summary.warning ? ` (${r.summary.warning} warnings hidden)` : ''}`);
    }
    for (const f of shown) {
      lines.push(`  ${SEV[f.severity](f.severity.padEnd(7))} ${f.node ? c('1', f.node) + ': ' : ''}${f.message}  ${c('2', f.rule)}`);
      if (f.fix) lines.push(`          ${c('2', '→ ' + f.fix)}`);
    }
    lines.push('');
  }
  lines.push(`${total.error ? SEV.error(`${total.error} error(s)`) : '0 errors'}, ${total.warning} warning(s), ${total.info} info in ${results.length} workflow(s)`);
  return lines.join('\n');
}

export const formatJson = (results) => JSON.stringify(results.length === 1 ? results[0] : results, null, 2);

/** GitHub Actions workflow commands: findings show up as annotations on the PR. */
export function formatGithub(results) {
  const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const level = { error: 'error', warning: 'warning', info: 'notice' };
  return results
    .flatMap((r) => r.findings.map((f) => `::${level[f.severity]} file=${esc(r.file)},title=${esc(`${f.rule}${f.node ? ` (${f.node})` : ''}`)}::${esc(f.message + (f.fix ? ` Fix: ${f.fix}` : ''))}`))
    .join('\n');
}

/** SARIF 2.1.0 for GitHub code scanning and other tools. */
export function formatSarif(results, version) {
  const level = { error: 'error', warning: 'warning', info: 'note' };
  return JSON.stringify({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'n8n-workflow-qa', version, informationUri: 'https://github.com/pashaborj1993-byte/n8n-workflow-qa', rules: rules.map((r) => ({ id: r.id, shortDescription: { text: r.description }, defaultConfiguration: { level: level[r.severity] } })) } },
      results: results.flatMap((r) => r.findings.map((f) => ({
        ruleId: f.rule,
        level: level[f.severity],
        message: { text: `${f.node ? `${f.node}: ` : ''}${f.message}${f.fix ? ` Fix: ${f.fix}` : ''}` },
        locations: [{ physicalLocation: { artifactLocation: { uri: r.file } } }],
      }))),
    }],
  }, null, 2);
}

export function formatTestText(files) {
  const lines = [];
  let passed = 0, failed = 0;
  for (const f of files) {
    lines.push(c('1', f.file));
    if (f.error) {
      lines.push(`  ${SEV.error('✗')} ${f.error}`);
      failed++;
      continue;
    }
    for (const r of f.results) {
      if (r.passed) { passed++; lines.push(`  ${c('32', '✓')} ${r.name} ${c('2', `(${r.ms} ms)`)}`); }
      else {
        failed++;
        lines.push(`  ${SEV.error('✗')} ${r.name}`);
        for (const m of r.failures) lines.push(`      ${m}`);
        if (r.executed.length) lines.push(`      ${c('2', 'ran: ' + r.executed.join(' → '))}`);
      }
    }
    lines.push('');
  }
  lines.push(`${passed} passed, ${failed ? SEV.error(`${failed} failed`) : '0 failed'}`);
  return lines.join('\n');
}
