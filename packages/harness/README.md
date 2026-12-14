# OpenCodex Harness

Experimental autonomous coding-workflow harness built on OpenCode/OpenCodex.

OpenCode already provides model access, tools, agents, permissions and session execution. The harness adds the missing outer loop for repeatable engineering work:

- declarative multi-stage workflows (`plan → implement → review`)
- explicit permission presets per role
- template variables for passing stage outputs forward
- quality gates executed through the same OpenCode service after stages or the whole run
- per-stage execution timeouts with session interruption
- cancellation propagation: interrupting the CLI interrupts the active session and gate
- durable artifacts: final report, cost/token metrics, stage outputs and event traces
- a small API and CLI that can be embedded in other tools

This package is a fork experiment and is not an official OpenCode feature.

## Why this exists

Most agent demos stop at one prompt and an informal transcript. The harness treats agentic coding as an engineering system: explicit roles, constrained permissions, deterministic inputs, verifiable gates and durable evidence. That makes runs easier to reproduce, compare, debug and present.

```mermaid
flowchart LR
  Workflow[JSON workflow] --> Runner[Harness runner]
  Runner --> Plan[Plan session\nread-only]
  Runner --> Build[Build session\nworkspace-write]
  Runner --> Review[Review session\nread-only]
  Build --> Gates[Shell quality gates]
  Plan --> Artifacts[run.json + run.md + traces]
  Build --> Artifacts
  Review --> Artifacts
  Gates --> Artifacts
```

## Quick start

From the repository root:

```bash
bun install
opencode harness validate packages/harness/examples/autonomous-feature.json
opencode harness run packages/harness/examples/autonomous-feature.json \
  --task "add a small utility and tests" \
  --directory /path/to/project
```

The integrated `opencode harness` command uses the running OpenCode service, so sessions stay visible with the rest of the project's sessions. The standalone `opencode-harness` binary and API can also start an embedded OpenCode host through `@opencode/sdk` when no service client is supplied.

## Workflow contract

Workflows are JSON documents validated by [`workflow.schema.json`](./workflow.schema.json) and by `opencode-harness validate`.

```json
{
  "version": 1,
  "name": "autonomous-feature",
  "agents": {
    "planner": { "agent": "plan", "permissions": "read-only" },
    "builder": { "agent": "build", "permissions": "workspace-write" },
    "reviewer": { "agent": "plan", "permissions": "read-only" }
  },
  "stages": [
    {
      "id": "plan",
      "agent": "planner",
      "prompt": "Plan this task: {{task}}"
    },
    {
      "id": "implement",
      "agent": "builder",
      "prompt": "Implement using this plan:\n{{stage.plan.output}}"
    }
  ]
}
```

### Template variables

- `{{task}}` — task passed to the CLI or API
- `{{run.directory}}` — target project directory
- `{{workflow.name}}` — workflow name
- `{{stage.<id>.output}}` — final assistant text from a completed stage

Unknown variables fail validation before the stage starts.

### Permission presets

| Preset            | Behavior                                                 |
| ----------------- | -------------------------------------------------------- |
| `read-only`       | denies everything, then allows `read`, `glob` and `grep` |
| `workspace-write` | read-only tools plus `edit` and unrestricted `shell`     |
| `unrestricted`    | allows every action on every resource                    |

`workspace-write` is autonomous but not sandboxed: shell access can still modify the machine. Use custom permission rules for stricter workflows. Because harness runs are non-interactive, `ask` permission requests are automatically rejected with feedback to the agent.

Quality gates are trusted workflow-author commands executed through the OpenCode shell service; agent permission presets do not constrain them.

## Artifacts

Every run writes a unique directory under `.opencode-harness/` in the target project unless `--artifacts` overrides it:

```text
.opencode-harness/<run-id>/
  workflow.json            # exact workflow copy for reproducibility
  run.json                 # machine-readable status, timings, sessions, prompts and gate results
  run.md                   # human-readable run summary
  stages/
    plan.md                # final planner output
    plan.events.json       # filtered OpenCode event trace
    implement.md
    implement.events.json
    review.md
    review.events.json
```

`run.json` is the portfolio-grade contract: it makes runs inspectable, comparable and suitable for future eval dashboards.

## API

```ts
import { runWorkflow } from "@opencode/harness"

const report = await runWorkflow({
  workflow: "packages/harness/examples/autonomous-feature.json",
  task: "add input validation",
  directory: process.cwd(),
})

console.log(report.status)
```

## Current limitations

This is an MVP, not a finished product:

- stages run sequentially; there is no DAG or parallelism yet
- workflow definitions are JSON, not YAML
- retries, cost budgets and human approval gates are not implemented yet (`ask` requests are rejected)
- model-dependent end-to-end execution requires configured provider credentials

## Roadmap

1. DAG execution with parallel independent stages and deterministic merge/review steps.
2. Cost and token budgets per stage and per run.
3. Structured verdicts (`approved`, `changes-requested`) instead of free-text-only review.
4. Eval suites and regression dashboards for comparing models, prompts and policies.
5. Optional human-in-the-loop approval gates.
6. YAML workflows with editor completion and migration tooling.
