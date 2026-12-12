// The lint rules. Each rule gets a context and returns findings:
//   { node?: string, message: string, fix?: string, path?: string, severity?: 'error'|'warning'|'info' }
import { nodeShortType, isSticky, isTrigger, reachable, walkStrings, isExpression } from '../workflow.js';
import { isExternalCall, isLlmCall, riskOf, isApproval, isAiTool, llmHost } from '../classify.js';

const SECRET_PATTERNS = [
  ['Anthropic API key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe secret key', /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/],
  ['HubSpot private app token', /\bpat-(?:na|eu)\d-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/],
  ['SendGrid API key', /\bSG\.[\w-]{22}\.[\w-]{43}\b/],
  ['Telegram bot token', /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/],
  ['JSON Web Token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ['URL with embedded password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]{3,}@/i],
];
const SECRET_NAME = /^(authorization|x-api-key|api[-_]?key|apikey|x-auth-token|access[-_]?token|token|secret|client[-_]?secret|password|passwd|bearer|private[-_]?key)$/i;
const PLACEHOLDER = /^(|<.*>|\{\{.*\}\}|x+|\*+|your[-_ ].*|changeme|todo|placeholder|\.\.\.|example.*)$/i;

const DEFAULT_NAMES = /^(HTTP Request|Code|Set|Edit Fields|IF|If|Switch|Merge|Function|Function Item|Webhook|No Operation, do nothing|Wait|Filter|Execute Command|Send Email|Gmail|Slack|OpenAI|Anthropic|AI Agent|Basic LLM Chain|Google Sheets|Postgres|Item Lists|Split In Batches|Loop Over Items)\d*$/;

const live = (ctx) => ctx.nodes.filter((n) => !isSticky(n));

function literalSecretParam(name, value) {
  if (!SECRET_NAME.test(String(name || '').trim())) return false;
  if (typeof value !== 'string' || isExpression(value)) return false;
  const v = value.trim();
  if (PLACEHOLDER.test(v)) return false;
  if (/^Bearer\s*(<.*>)?$/i.test(v)) return false;
  return v.length >= 8;
}

export const rules = [
  {
    id: 'invalid-structure',
    severity: 'error',
    description: 'The JSON is not an importable n8n workflow: missing nodes, duplicate names, or connections to nodes that do not exist.',
    check(ctx) {
      const f = [];
      if (!Array.isArray(ctx.wf.nodes)) return [{ message: 'Workflow has no "nodes" array.', fix: 'Export the workflow from n8n (⋯ → Download) or include { "nodes": [], "connections": {} }.' }];
      if (!ctx.wf.connections || typeof ctx.wf.connections !== 'object') f.push({ message: 'Workflow has no "connections" object.', fix: 'Add "connections": {} even if nodes are unconnected.' });
      const seen = new Set();
      for (const [i, n] of ctx.wf.nodes.entries()) {
        if (!n || typeof n !== 'object') { f.push({ message: `nodes[${i}] is not an object.` }); continue; }
        if (!n.name) f.push({ message: `nodes[${i}] has no name.` });
        if (!n.type) f.push({ node: n.name, message: 'Node has no "type".' });
        if (n.name && seen.has(n.name)) f.push({ node: n.name, message: 'Duplicate node name; connections are keyed by name, so one of these will be miswired.', fix: 'Give every node a unique name.' });
        seen.add(n.name);
        if (n.parameters !== undefined && (typeof n.parameters !== 'object' || n.parameters === null)) f.push({ node: n.name, message: '"parameters" must be an object.' });
      }
      for (const [from, byType] of Object.entries(ctx.wf.connections || {})) {
        if (!seen.has(from)) f.push({ message: `Connection from "${from}", which is not a node.`, fix: 'Rename the connection key to match the node name exactly.' });
        for (const outputs of Object.values(byType || {})) {
          for (const targets of Array.isArray(outputs) ? outputs : []) {
            for (const t of targets || []) {
              if (t && !seen.has(t.node)) f.push({ node: from, message: `Connects to "${t.node}", which is not a node.`, fix: 'Node names in connections must match "name" exactly, including case and spaces.' });
            }
          }
        }
      }
      return f;
    },
  },
  {
    id: 'no-trigger',
    severity: 'warning',
    description: 'Nothing can start the workflow: no trigger, webhook or "Execute Workflow Trigger" node.',
    check(ctx) {
      if (!live(ctx).length) return [];
      return ctx.triggers.length ? [] : [{ message: 'Workflow has no enabled trigger node, so it can only run when opened in the editor.', fix: 'Add a Webhook, Schedule, app trigger, or "When Executed by Another Workflow" node.' }];
    },
  },
  {
    id: 'unreachable-node',
    severity: 'warning',
    description: 'A node that no trigger leads to. It will never run.',
    check(ctx) {
      if (!ctx.triggers.length) return [];
      const reached = reachable(ctx.graph, ctx.triggers.map((n) => n.name));
      const subNodeNames = ctx.subNodes;
      return live(ctx)
        .filter((n) => !reached.has(n.name) && !isTrigger(n) && !n.disabled && !subNodeNames.has(n.name))
        .map((n) => ({ node: n.name, message: 'No trigger leads to this node, so it never runs.', fix: 'Connect it, or delete it.' }));
    },
  },
  {
    id: 'hardcoded-secret',
    severity: 'error',
    description: 'An API key, token, password or private key is written into the workflow instead of an n8n credential.',
    check(ctx) {
      const f = [];
      for (const n of ctx.nodes) {
        for (const [path, value] of walkStrings(n.parameters || {}, 'parameters')) {
          for (const [label, re] of SECRET_PATTERNS) {
            if (re.test(value)) f.push({ node: n.name, path, message: `${path} contains what looks like a secret (${label}).`, fix: 'Move it into an n8n credential (or $env) and rotate the key: anyone with this JSON has it.' });
          }
        }
        // name/value pairs: headers, query parameters, Set node assignments
        for (const [path, value] of walkStrings(n.parameters || {}, 'parameters')) {
          if (!/\.(value)$/.test(path)) continue;
          const parentPath = path.replace(/\.value$/, '');
          const parent = getPath(n, parentPath);
          if (parent && literalSecretParam(parent.name, value)) {
            f.push({ node: n.name, path, message: `"${parent.name}" is set to a literal value in ${parentPath}.`, fix: 'Use an n8n credential (Header Auth, Query Auth, or the app\'s own credential type) instead of a hardcoded header or field.' });
          }
        }
        if (nodeShortType(n) === 'httpRequest') {
          const url = String(n.parameters?.url || '');
          const m = !isExpression(url) && url.match(/[?&](api[_-]?key|key|token|access_token|apikey|secret)=([^&#]{8,})/i);
          if (m && !PLACEHOLDER.test(m[2])) f.push({ node: n.name, path: 'parameters.url', message: `URL carries a literal "${m[1]}" query parameter.`, fix: 'Use a Query Auth credential instead.' });
        }
      }
      return dedupe(f);
    },
  },
  {
    id: 'unpinned-credential',
    severity: 'warning',
    description: 'A credential is referenced by name only, without its id, so n8n cannot bind it on import and the node fails at runtime.',
    check(ctx) {
      const f = [];
      for (const n of live(ctx)) {
        for (const [type, ref] of Object.entries(n.credentials || {})) {
          if (!ref || typeof ref !== 'object' || !ref.id) {
            f.push({ node: n.name, message: `Credential "${type}" has no id${ref?.name ? ` (only the name "${ref.name}")` : ''}.`, fix: 'Select the credential in the n8n editor and re-export, or remove the reference so the importer is asked to pick one.' });
          }
        }
      }
      return f;
    },
  },
  {
    id: 'missing-credential',
    severity: 'warning',
    description: 'An HTTP Request node is set to use a credential but none is attached, or calls a known API with no authentication at all.',
    check(ctx) {
      const f = [];
      for (const n of live(ctx)) {
        if (nodeShortType(n) !== 'httpRequest' || n.disabled) continue;
        const p = n.parameters || {};
        const auth = p.authentication || 'none';
        const hasCreds = n.credentials && Object.keys(n.credentials).length > 0;
        if (auth !== 'none' && !hasCreds) {
          f.push({ node: n.name, message: `Uses authentication "${p.genericAuthType || p.nodeCredentialType || auth}" but no credential is attached.`, fix: 'Attach the credential in n8n before activating. Fine to ignore for a template you are sharing.' });
        }
        const headers = (p.headerParameters?.parameters || []).map((h) => String(h.name || '').toLowerCase());
        const hasAuthHeader = headers.some((h) => SECRET_NAME.test(h));
        if (auth === 'none' && !hasAuthHeader && (llmHost(p.url) || /api\.hubapi\.com|api\.stripe\.com|api\.github\.com|slack\.com\/api|graph\.microsoft\.com|googleapis\.com/.test(String(p.url || '')))) {
          f.push({ node: n.name, message: `Calls ${String(p.url).replace(/^=/, '').slice(0, 60)} with no authentication.`, fix: 'Set Authentication to a credential (e.g. Header Auth with x-api-key / Authorization).' });
        }
      }
      return f;
    },
  },
  {
    id: 'missing-error-workflow',
    severity: 'warning',
    description: 'No error workflow is set, so failed production runs go unnoticed.',
    check(ctx) {
      if (!ctx.triggers.length) return [];
      if (ctx.wf.settings?.errorWorkflow) return [];
      if (ctx.nodes.some((n) => nodeShortType(n) === 'errorTrigger')) return [];
      return [{ message: 'No error workflow is set in the workflow settings.', fix: 'Create a workflow that starts with an Error Trigger and alerts you (email/Slack), then pick it under Workflow settings → Error workflow.' }];
    },
  },
  {
    id: 'unhandled-external-call',
    severity: 'warning',
    description: 'A node that calls an external service has no retry and no error branch, so one flaky response kills the run.',
    check(ctx) {
      const hasErrorWorkflow = Boolean(ctx.wf.settings?.errorWorkflow) || ctx.nodes.some((n) => nodeShortType(n) === 'errorTrigger');
      const f = [];
      for (const n of live(ctx)) {
        if (n.disabled || !isExternalCall(n) || ctx.subNodes.has(n.name)) continue;
        const handled = n.retryOnFail === true || n.continueOnFail === true || ['continueErrorOutput', 'continueRegularOutput'].includes(n.onError) ||
          n.parameters?.options?.response?.response?.neverError === true;
        if (handled) continue;
        f.push({
          node: n.name,
          severity: hasErrorWorkflow ? 'info' : undefined,
          message: `Calls ${isLlmCall(n) ? 'an LLM' : 'an external service'} with no retry and no error branch.`,
          fix: 'Turn on Settings → Retry On Fail (e.g. 3 tries, 2000 ms) and/or set On Error → "Continue (using error output)" and handle the error branch.',
        });
      }
      return f;
    },
  },
  {
    id: 'error-output-unconnected',
    severity: 'warning',
    description: 'On Error is set to use the error output, but nothing is connected to it, so errors are silently dropped.',
    check(ctx) {
      return live(ctx)
        .filter((n) => n.onError === 'continueErrorOutput')
        .filter((n) => {
          const outs = ctx.graph.mainOut(n.name).map((e) => e.output);
          const errorIndex = nodeShortType(n) === 'if' ? 2 : nodeShortType(n) === 'switch' ? null : 1;
          return errorIndex === null ? false : !outs.includes(errorIndex);
        })
        .map((n) => ({ node: n.name, message: 'Error output is enabled but not connected; failed items vanish.', fix: 'Connect the red error output to an alert or a dead-letter step.' }));
    },
  },
  {
    id: 'http-no-timeout',
    severity: 'info',
    description: 'HTTP Request without an explicit timeout. LLM calls in particular can hang for minutes.',
    check(ctx) {
      return live(ctx)
        .filter((n) => nodeShortType(n) === 'httpRequest' && !n.disabled && !n.parameters?.options?.timeout)
        .map((n) => ({ node: n.name, message: 'No timeout set.', fix: `Set Options → Timeout${isLlmCall(n) ? ' (60000-120000 ms is sensible for LLM calls)' : ''}.` }));
    },
  },
  {
    id: 'risky-node-without-approval',
    severity: 'warning',
    description: 'A node that sends messages, writes to a system of record, moves money, deletes data or runs commands can run without a human approving it first.',
    check(ctx) {
      const f = [];
      const triggers = ctx.triggers.map((n) => n.name);
      if (!triggers.length) return f;
      const unapproved = reachable(ctx.graph, triggers, isApproval);
      for (const n of live(ctx)) {
        const risk = riskOf(n);
        if (!risk || !unapproved.has(n.name)) continue;
        // A node that feeds straight into an approval step is the approval request itself.
        if (ctx.graph.mainOut(n.name).some((e) => isApproval(ctx.graph.byName.get(e.to)))) continue;
        const aiUpstream = live(ctx).some((m) => isLlmCall(m) && unapproved.has(m.name) && reachable(ctx.graph, [m.name], isApproval).has(n.name) && m.name !== n.name);
        f.push({
          node: n.name,
          severity: risk.severity,
          message: `${capital(risk.reason)}${aiUpstream ? ' using AI output' : ''}, with no human approval on the way.`,
          fix: 'Put a human step before it: Wait (resume on webhook/form) behind an approval email, or a "Send and Wait for Response" node (Gmail, Slack, Telegram…). Suppress with "n8n-qa-disable risky-node-without-approval" in the node notes if this is intended.',
        });
      }
      return f;
    },
  },
  {
    id: 'ai-agent-risky-tool',
    severity: 'warning',
    description: 'An AI Agent can call a tool with side effects (send, write, delete, run code) on its own.',
    check(ctx) {
      const f = [];
      for (const edges of ctx.graph.out.values()) {
        for (const e of edges) {
          if (e.type !== 'ai_tool') continue;
          const tool = ctx.graph.byName.get(e.from);
          if (!tool || tool.disabled) continue;
          const risk = riskOf(tool) || (isAiTool(tool) && /toolWorkflow|mcpClientTool/.test(tool.type) ? { severity: 'info', reason: 'runs another workflow or MCP server whose actions this linter cannot see' } : null);
          if (!risk) continue;
          f.push({ node: tool.name, severity: risk.severity, message: `AI agent "${e.to}" can call this tool, which ${risk.reason}, without a human in the loop.`, fix: 'Give the agent read-only tools and route writes through an approval step, or switch the tool to a "send and wait" operation.' });
        }
      }
      return f;
    },
  },
  {
    id: 'webhook-no-auth',
    severity: 'warning',
    description: 'A public webhook accepts requests from anyone on the internet.',
    check(ctx) {
      return live(ctx)
        .filter((n) => ['webhook', 'formTrigger'].includes(nodeShortType(n)) && !n.disabled)
        .filter((n) => !n.parameters?.authentication || n.parameters.authentication === 'none')
        .map((n) => ({ node: n.name, message: 'Webhook has no authentication; anyone who finds the URL can trigger it.', fix: 'Set Authentication to Header Auth or Basic Auth, or validate a signature in the first Code node.' }));
    },
  },
  {
    id: 'pinned-data',
    severity: 'warning',
    description: 'The workflow ships with pinned test data, which can leak personal data and masks real node output in manual runs.',
    check(ctx) {
      const pins = Object.keys(ctx.wf.pinData || {}).filter((k) => (ctx.wf.pinData[k] || []).length);
      return pins.map((name) => ({ node: name, message: 'Has pinned data in the export.', fix: 'Unpin the data before sharing or deploying (or strip "pinData").' }));
    },
  },
  {
    id: 'dangerous-code',
    severity: 'warning',
    description: 'Code node uses child processes, eval, or process.env (which n8n blocks by default).',
    check(ctx) {
      const f = [];
      for (const n of live(ctx)) {
        if (!['code', 'function', 'functionItem', 'toolCode'].includes(nodeShortType(n))) continue;
        const code = String(n.parameters?.jsCode || n.parameters?.functionCode || n.parameters?.pythonCode || n.parameters?.code || '');
        if (/require\(\s*['"](child_process|node:child_process)['"]\s*\)|\bsubprocess\b|os\.system\(/.test(code)) f.push({ node: n.name, severity: 'error', message: 'Spawns processes from a Code node.', fix: 'Avoid shell access from workflows; if needed, isolate it behind an approval step.' });
        if (/\beval\s*\(|new\s+Function\s*\(/.test(code)) f.push({ node: n.name, message: 'Uses eval / new Function.', fix: 'Parse data explicitly (JSON.parse) instead of evaluating it, especially LLM output.' });
        if (/process\.env\b/.test(code)) f.push({ node: n.name, message: 'Reads process.env, which n8n blocks in Code nodes unless N8N_BLOCK_ENV_ACCESS_IN_NODE=false.', fix: 'Use $env.NAME or a credential.' });
        if (/JSON\.parse\(/.test(code) && isLlmFed(ctx, n) && !/try\s*\{/.test(code)) f.push({ node: n.name, message: 'Parses LLM output with JSON.parse but without try/catch.', fix: 'Wrap it in try/catch and route malformed answers to review instead of failing the run.' });
      }
      return f;
    },
  },
  {
    id: 'disabled-node-in-flow',
    severity: 'info',
    description: 'A disabled node is still wired into the flow. n8n passes data straight through it.',
    check(ctx) {
      return live(ctx)
        .filter((n) => n.disabled && !isTrigger(n) && (ctx.graph.mainIn(n.name).length || ctx.graph.mainOut(n.name).length))
        .map((n) => ({ node: n.name, message: 'Disabled but connected; items pass through unchanged.', fix: 'Delete it or re-enable it before going live.' }));
    },
  },
  {
    id: 'default-node-name',
    severity: 'info',
    description: 'Default node names like "HTTP Request1" make executions and errors hard to read.',
    check(ctx) {
      return live(ctx).filter((n) => DEFAULT_NAMES.test(n.name || '')).map((n) => ({ node: n.name, message: 'Uses a default name.', fix: 'Rename it to say what it does, e.g. "Claude: Classify Ticket".' }));
    },
  },
  {
    id: 'legacy-execution-order',
    severity: 'info',
    description: 'Workflow uses the legacy (v0) execution order, which runs branches breadth-first and surprises most people.',
    check(ctx) {
      if (!live(ctx).length) return [];
      return ctx.wf.settings?.executionOrder === 'v1' ? [] : [{ message: 'settings.executionOrder is not "v1".', fix: 'Set Workflow settings → Execution order → v1 (recommended).' }];
    },
  },
];

function isLlmFed(ctx, node) {
  return ctx.graph.mainIn(node.name).some((e) => isLlmCall(ctx.graph.byName.get(e.from) || {}));
}

function getPath(obj, path) {
  const parts = path.match(/[^.[\]]+/g) || [];
  return parts.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function dedupe(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    const k = `${f.node}|${f.path}|${f.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export const ruleById = new Map(rules.map((r) => [r.id, r]));
