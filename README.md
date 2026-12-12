# n8n-workflow-qa

**Lint and test n8n workflows before they go live, especially the ones an AI wrote.**

Claude, ChatGPT and the n8n AI builder can produce a working-looking workflow in seconds. The problems show up later: an API key pasted into a header, a CRM write that runs on raw LLM output with nobody checking, an HTTP call that fails once and silently kills the run, a credential that does not bind on import. `n8n-qa` catches those in the JSON, before you import it, and lets you prove the workflow's routing and parsing logic with offline tests.

- **Linter:** 18 rules covering secrets, error handling, credentials, human approval, AI agent tools, webhooks and wiring. Text, JSON, GitHub annotations or SARIF output.
- **Fixture tests:** run the workflow offline. Code, Set, IF, Filter, Switch, Merge and Respond to Webhook execute for real, and everything that talks to the outside world returns your mocks. Assert which branch ran and what would have been sent.
- **MCP server and Claude skill**, so Claude checks its own workflows while it builds them.
- No dependencies, Node 18+, MIT.

```text
$ npx -y github:pashaborj1993-byte/n8n-workflow-qa lint examples/workflows/support-agent-unsafe.json --quiet

examples/workflows/support-agent-unsafe.json  Support inbox AI agent (unsafe, for demo)
  error   Delete old tickets: AI agent "AI Agent" can call this tool, which runs "deleteTable", without a human in the loop.  ai-agent-risky-tool
          → Give the agent read-only tools and route writes through an approval step, or switch the tool to a "send and wait" operation.
  error   HTTP Request: "x-api-key" is set to a literal value in parameters.headerParameters.parameters[0].  hardcoded-secret
          → Use an n8n credential (Header Auth, Query Auth, or the app's own credential type) instead of a hardcoded header or field.
  error   Stripe: Refund: Touches payments or accounting using AI output, with no human approval on the way.  risky-node-without-approval
          → Put a human step before it: Wait (resume on webhook/form) behind an approval email, or a "Send and Wait for Response" node (Gmail, Slack, Telegram…). ...

3 error(s), 12 warning(s), 8 info in 1 workflow(s)
```

```text
$ npx -y github:pashaborj1993-byte/n8n-workflow-qa test examples/fixtures/lead-to-crm.fixture.json

examples/fixtures/lead-to-crm.fixture.json
  ✓ hot lead is approved by the reviewer, saved to HubSpot and answered (18 ms)
  ✓ hot lead rejected by the reviewer never touches the CRM (7 ms)
  ✓ spam is archived without asking anyone (3 ms)
  ✓ a Claude refusal fails safe to human review (7 ms)
  ✓ an Anthropic API error also goes to a human instead of crashing (7 ms)

5 passed, 0 failed
```

## Install

Run it straight from GitHub:

```bash
npx -y github:pashaborj1993-byte/n8n-workflow-qa lint my-workflow.json
```

or clone it and use `node bin/n8n-qa.js` (no `npm install` needed, there are no dependencies).

## Lint

```bash
n8n-qa lint workflow.json             # one file
n8n-qa lint workflows/                # every *.json in a folder (fixtures are skipped)
n8n-qa lint workflows/ --format github --max-warnings 0   # CI
n8n-qa lint workflow.json --format sarif > n8n-qa.sarif   # GitHub code scanning
n8n-qa rules                          # list the rules
```

It accepts a plain n8n export, an n8n API response (`{ "data": ... }`) or an array with one workflow. The exit code is 1 when there are errors (or more warnings than `--max-warnings`).

### Rules

| Rule | Default | What it catches |
|---|---|---|
| `invalid-structure` | error | Not importable: no `nodes`, duplicate node names, connections to nodes that do not exist. |
| `hardcoded-secret` | error | Anthropic/OpenAI/GitHub/Slack/AWS/Google/Stripe/HubSpot/SendGrid/Telegram keys, JWTs, private keys, passwords in URLs, literal `Authorization` / `x-api-key` headers, `?api_key=` query strings, Set fields named like secrets. |
| `risky-node-without-approval` | warning / error | Nodes that send messages, write to a CRM, database, sheet or repo, move money, delete data or run shell commands, reachable from a trigger without passing a human step (Wait on webhook/form, Form, or any "Send and Wait" operation). Payments, deletes and shell are errors. The message says when AI output feeds the node. |
| `ai-agent-risky-tool` | warning / error | An AI Agent with tools that send, write, delete or run code on their own. |
| `unhandled-external-call` | warning | HTTP, LLM and app nodes with no Retry On Fail, no error output and no "never error". Drops to info when the workflow has an error workflow. |
| `error-output-unconnected` | warning | On Error is "continue (using error output)" but nothing is connected, so failures disappear. |
| `missing-error-workflow` | warning | No error workflow in the settings and no Error Trigger. |
| `unpinned-credential` | warning | Credential referenced by name only, without an id, so it does not bind on import. |
| `missing-credential` | warning | HTTP Request set to use a credential with none attached, or calling a known API (Anthropic, OpenAI, HubSpot, Stripe…) with no auth at all. Expected in templates you share. |
| `webhook-no-auth` | warning | Webhook or Form trigger without authentication. |
| `pinned-data` | warning | Pinned test data left in the export. |
| `dangerous-code` | warning / error | Code nodes spawning processes, using `eval` / `new Function`, reading `process.env`, or `JSON.parse`-ing LLM output without `try`. |
| `unreachable-node` | warning | Nodes no trigger leads to. |
| `no-trigger` | warning | Nothing can start the workflow. |
| `http-no-timeout` | info | HTTP Request without a timeout. |
| `disabled-node-in-flow` | info | Disabled node still wired in; data passes straight through. |
| `default-node-name` | info | "HTTP Request1", "Code", "Edit Fields2"… |
| `legacy-execution-order` | info | `executionOrder` is not `v1`. |

### Turning rules off

For one node, put `n8n-qa-disable <rule-id>` (or just `n8n-qa-disable` for every rule) in the node's **Notes**, ideally with the reason:

```text
Internal notification to our own accounting inbox. n8n-qa-disable risky-node-without-approval
```

For a project, add `.n8n-qa.json` (picked up from the current folder, or pass `--config`):

```json
{ "rules": { "webhook-no-auth": "off", "default-node-name": "warning" } }
```

or on the command line: `--rule webhook-no-auth=off`.

## Fixture tests

A fixture file sits next to the workflow and lists test cases. Each case says how the run starts, what every external node returns, and what you expect:

```json
{
  "workflow": "../workflows/lead-to-crm.json",
  "mocks": {
    "Email Reviewer": { "passthrough": true },
    "HubSpot: Upsert Contact": { "status": "COMPLETE" },
    "Send Reply to Lead": { "passthrough": true }
  },
  "cases": [
    {
      "name": "hot lead is approved by the reviewer, saved to HubSpot and answered",
      "webhook": { "body": { "$file": "data/lead-01-hot-shop-relaunch-de.json" } },
      "mocks": {
        "Claude: Qualify Lead": { "$file": "data/claude-01-hot-shop-relaunch-de.json" },
        "Wait for Decision": { "query": { "decision": "approve" } }
      },
      "expect": {
        "path": ["Parse Qualification", "Email Reviewer", "Wait for Decision", "HubSpot: Upsert Contact", "Send Reply to Lead"],
        "output": { "Parse Qualification": { "route": "review", "score": { "$gte": 60 } } },
        "params": { "Send Reply to Lead": { "toEmail": "j.krueger@kaffeerösterei-nord.example", "text": { "$regex": "Herr Krüger" } } }
      }
    }
  ]
}
```

```bash
n8n-qa test examples/fixtures            # every *.fixture.json / *.test.json in the folder
n8n-qa test my.fixture.json --workflow other.json
```

**Starting a run:** `webhook: { body, query, headers, binary }` builds the item a Webhook node emits; `input: [...]` gives the trigger's output items directly; `trigger: "Node name"` picks the trigger when there are several (default: the first enabled one). `env`, `vars` and `now` set `$env`, `$vars` and `$now`. Binary properties can load files: `"binary": { "data": { "file": "data/invoice.pdf", "mimeType": "application/pdf" } }`.

**Mocks** (keyed by node name, set per file and/or per case):

| Mock | Effect |
|---|---|
| `{ ... }` or `[ {...}, {...} ]` | The node outputs these items. |
| `{ "passthrough": true }` | The node outputs its input unchanged (handy for "send email"). |
| `{ "$error": "503 Service Unavailable" }` | The node fails. Retry On Fail and On Error settings are honoured. |
| `{ "sequence": [ {"$error": "503"}, { "ok": true } ] }` | One response per call, for testing retries. |
| `{ "output": 1, "items": [...] }` / `{ "outputs": [[...], [...]] }` | Emit on a specific output. |
| `{ "$file": "data/response.json" }` | Load any of the above from a file (also works for `webhook.body` and `input`). |

A Wait node that resumes on a webhook or form must be mocked with what the person sends back, for example `{ "query": { "decision": "approve" } }`. Any node the simulator does not implement fails with a message telling you to mock it, so a test never silently skips a call.

**Expectations:**

| Key | Checks |
|---|---|
| `reached` / `notReached` | These nodes ran / did not run. |
| `path` | These nodes ran in this order (other nodes in between are ignored). |
| `calls` | `{ "Node": 1 }`: how many times a node ran. |
| `items` | `{ "Node": 3 }`: how many items a node output. |
| `output` | Subset match on a node's output items. An object must match at least one item; an array is matched item by item. |
| `input` | The same, for the items a node received. |
| `params` | The resolved parameters of a mocked node: the email address, subject, URL or body it would have sent. |
| `response` | The body sent by Respond to Webhook. |
| `error` / `errorNode` | The run is expected to fail (optionally with this message, at this node). Without it, any failure fails the case. |

Matchers can be used anywhere inside an expected value: `$regex`, `$contains`, `$exists`, `$gt`, `$gte`, `$lt`, `$lte`, `$type`, `$length`, `$not`.

### What the simulator runs

Real execution: Code (JavaScript, both modes), Function, Set / Edit Fields (v1-v3.4, manual and JSON mode, dot notation), IF and Filter (v1 and v2 conditions), Switch v3 (rules and expression mode, fallback output), Merge (append, combine by position, choose branch), Limit, No Op, Respond to Webhook, Stop and Error, Wait with a time interval, and disabled nodes (pass-through). Expressions (`={{ ... }}`) support `$json`, `$input`, `$('Node')`, `$node`, `$env`, `$vars`, `$execution`, `$workflow`, `$now`, `$today`, `$itemIndex`. Retry On Fail, On Error, Always Output Data and Execute Once are honoured.

Not simulated (mock them): every node that calls a service, LLM and LangChain nodes, Python Code nodes, Loop Over Items / Split in Batches, Merge "combine by field", Luxon `DateTime` and `$jmespath`. Paired-item lookups (`$('Node').item`) use the item at the same index, which is right for linear flows but not for every fan-out.

Workflow code runs in a separate `node:vm` context. That isolates globals but is not a security sandbox: only test workflows you would also run in your own n8n.

## Use it from Claude

### MCP server

Tools: `lint_workflow`, `test_workflow`, `simulate_workflow` (full trace of one run) and `list_rules`.

Claude Code:

```bash
claude mcp add n8n-qa -- npx -y -p github:pashaborj1993-byte/n8n-workflow-qa n8n-qa-mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "n8n-qa": { "command": "npx", "args": ["-y", "-p", "github:pashaborj1993-byte/n8n-workflow-qa", "n8n-qa-mcp"] }
  }
}
```

### Skill

[`skill/n8n-workflow-qa/SKILL.md`](skill/n8n-workflow-qa/SKILL.md) tells Claude to lint every workflow it writes, how to fix each kind of finding (including the approval-email + Wait pattern), and how to write fixtures. Copy the folder into `~/.claude/skills/` (Claude Code) or zip it and upload it as a custom skill in claude.ai's settings.

## Use it in CI

```yaml
- uses: actions/setup-node@v4
  with: { node-version: 22 }
- run: npx -y github:pashaborj1993-byte/n8n-workflow-qa lint workflows/ --format github
- run: npx -y github:pashaborj1993-byte/n8n-workflow-qa test workflows/
```

Findings show up as annotations on the pull request.

## Use it as a library

```js
import { lint, simulate, runCases } from 'n8n-workflow-qa';

const { findings, summary } = lint(workflowJson);
const trace = await simulate(workflowJson, { webhook: { body: {...} }, mocks: {...} });
```

## Examples

`examples/workflows/` has two real templates, [n8n-ai-lead-to-crm](https://github.com/pashaborj1993-byte/n8n-ai-lead-to-crm) and [n8n-german-invoice-extraction](https://github.com/pashaborj1993-byte/n8n-german-invoice-extraction), plus `support-agent-unsafe.json`, a deliberately bad AI-built workflow. `examples/fixtures/` has 11 tests for them, including one that documents a real bug in the unsafe workflow (its Code node crashes when Claude wraps the JSON in a sentence).

## Development

```bash
npm test                 # unit tests (node:test)
npm run test:examples    # fixture tests for the examples
npm run lint:examples
```

## License

MIT
