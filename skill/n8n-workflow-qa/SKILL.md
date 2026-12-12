---
name: n8n-workflow-qa
description: Use whenever you create, edit or review an n8n workflow JSON. Lints it for hardcoded secrets, missing error handling, unbound credentials and risky nodes without human approval, and writes offline fixture tests that prove its routing and parsing logic.
---

# n8n workflow QA

Run this every time you produce or change an n8n workflow (`*.json` with `nodes` and `connections`).
A workflow is not done until the linter has no errors and the fixture tests pass.

## 1. Lint

```bash
npx -y github:pashaborj1993-byte/n8n-workflow-qa lint path/to/workflow.json
```

(Or call the `lint_workflow` tool if the n8n-workflow-qa MCP server is connected.)

Fix findings in this order:

1. **error** findings: always fix. Typical fixes:
   - `hardcoded-secret`: remove the literal key, set the node's Authentication to a credential (Header Auth / the app's credential type), and tell the user to rotate the key.
   - `risky-node-without-approval`: insert a human step before the node. Usual pattern: Code node builds an approval email containing `$execution.resumeUrl + '?decision=approve'` and `...=reject` links → Send Email → Wait (Resume: On Webhook Call, limit 48 h) → IF `{{ $json.query.decision }}` equals `approve`. Or use a Gmail/Slack/Telegram "Send and Wait for Response" node.
   - `ai-agent-risky-tool`: give the agent read-only tools; move writes after an approval step.
2. **warning** findings: fix unless the user has said otherwise. `unhandled-external-call` → set `"retryOnFail": true, "maxTries": 3, "waitBetweenTries": 2000` on the node, and for LLM calls also `"onError": "continueErrorOutput"` with the error branch routed to review. `missing-error-workflow` → tell the user to set an error workflow (you cannot pick their workflow id).
   `missing-credential` is expected in templates meant for sharing: mention it, don't "fix" it by adding fake ids.
3. **info**: fix the cheap ones (timeouts, node names).

If a finding is intended, add `n8n-qa-disable <rule-id>` to that node's `notes` and say why in the same note.

## 2. Test with fixtures

Write `<workflow-name>.fixture.json` next to the workflow:

```json
{
  "workflow": "./workflow.json",
  "mocks": { "Send Email": { "passthrough": true } },
  "cases": [
    {
      "name": "spam is discarded without emailing anyone",
      "webhook": { "body": { "from": "x@spam.example", "text": "Buy SEO" } },
      "mocks": { "Claude: Classify": { "content": [{ "type": "text", "text": "{\"intent\":\"spam\"}" }] } },
      "expect": { "reached": ["Discard"], "notReached": ["Send Email"] }
    }
  ]
}
```

- Every node that talks to the outside world (HTTP Request, LLM nodes, email, CRMs, databases, Wait-for-approval) needs a mock: a response object/array, `{ "passthrough": true }`, `{ "$error": "message" }` to simulate a failure, or `{ "sequence": [ ... ] }` for retries. Code, Set, IF, Filter, Switch, Merge, Limit and Respond to Webhook run for real.
- For a Wait node that resumes on webhook, mock what the human sends back, e.g. `{ "query": { "decision": "approve" } }`.
- Expectations: `reached`, `notReached`, `path` (ordered subset), `calls`, `items`, `output` (subset match on a node's output items), `input`, `params` (resolved parameters of a mocked node, i.e. what would have been sent), `response`, `error`. Matchers: `$regex`, `$contains`, `$exists`, `$gt/$gte/$lt/$lte`, `$type`, `$length`, `$not`.
- Cover at least: the happy path, each IF/Switch branch, a malformed or refused LLM answer, and an external API error. Every risky node should have one test proving it does **not** run when the human rejects.

Run:

```bash
npx -y github:pashaborj1993-byte/n8n-workflow-qa test path/to/workflow.fixture.json
```

(Or the `test_workflow` tool. Use `simulate_workflow` to see the full trace when a case fails.)

## 3. Report

Tell the user the lint summary (errors/warnings left and why) and the test results, and list anything they must do in n8n themselves: attach credentials, set the error workflow, add webhook authentication.
