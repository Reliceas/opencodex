# OpenCodex Harness

Experimental autonomous coding-workflow harness built on OpenCode/OpenCodex.

OpenCode already provides model access, tools, agents, permissions and session execution. The harness adds the missing outer loop for repeatable engineering work:

- declarative multi-stage workflows (`plan → implement → review`)
- explicit permission presets per role
- template variables for passing stage outputs forward
- quality gates executed through the same OpenCode service after stages or the whole run
- per-attempt and whole-workflow execution timeouts with session interruption
- self-healing retries: failed required gates, execution errors or invalid assistant output can trigger repair attempts with the previous failure context
- declarative output validation for JSON, regex and required-string contracts before stage gates run
- optional human-in-the-loop tool approval through connected OpenCodex clients such as the TUI or Telegram
- structured review verdicts that can send implementation back through review-driven repair loops
- cost and token budgets that stop runaway retry loops and later stages once usage crosses configured limits
- cancellation propagation: interrupting the CLI interrupts the active session and gate
- durable artifacts written through temporary-file renames: final report, per-attempt cost/token metrics, outputs and event traces
- terminal-control-safe markdown and HTML rendering for run metadata, commands and errors
- quality-gate diagnostics read the tail of verbose logs, where compiler and test failures usually appear
- regression comparisons between baseline and candidate run artifacts, including status, duration, attempts, cost, tokens and per-stage outcomes
- a small API and CLI that can be embedded in other tools

This package is a fork experiment and is not an official OpenCode feature.

## Why this exists

Most agent demos stop at one prompt and an informal transcript. The harness treats agentic coding as an engineering system: explicit roles, constrained permissions, deterministic inputs, verifiable gates and durable evidence. That makes runs easier to reproduce, compare, debug and present.

```mermaid
flowchart LR
  Workflow[JSON/YAML workflow] --> Runner[Harness runner]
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

## Reproducible scripted demos

No provider credentials are needed to inspect the control-plane artifact contract:

```bash
bun run --cwd packages/harness demo:self-healing
bun run --cwd packages/harness demo:review-loop
bun run --cwd packages/harness demo:dashboard
```

The self-healing demo scripts the client boundary, forces the first quality gate to fail, then lets the second repair attempt pass. It prints a durable artifact directory containing both attempt outputs, event traces, gate diagnostics, aggregated cost/token metrics and the exact repair prompt in `run.json`. `demo:dashboard` copies the self-healing and review-loop run artifacts into one artifact root and renders them into a self-contained HTML report.

The review-loop demo scripts a `changes-requested` verdict, then shows implementation repair, verification rerun and reviewer approval as six linked sessions with continuous per-stage attempt numbering and aggregate cost/token usage. These are deterministic orchestration demos, not model-quality benchmarks.

## Workflow contract

Workflows are JSON or YAML documents validated by [`workflow.schema.json`](./workflow.schema.json) and by `opencode-harness validate`. Files ending in `.yaml` or `.yml` are parsed as YAML; other files keep the existing JSON parsing behavior.

```json
{
  "version": 1,
  "name": "autonomous-feature",
  "timeout": 600000,
  "budget": { "cost": 1, "tokens": 200000 },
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
      "prompt": "Implement using this plan:\n{{stage.plan.output}}",
      "attempts": 2,
      "budget": { "cost": 0.5, "tokens": 100000 },
      "validate": { "contains": ["summary"] },
      "gates": [{ "command": "bun test", "timeout": 120000 }]
    },
    {
      "id": "review",
      "agent": "reviewer",
      "prompt": "Review this implementation:\n{{stage.implement.output}}",
      "review": { "target": "implement", "maxRepairs": 1 }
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

### Self-healing attempts

`attempts` is the maximum number of executions within one stage execution or review repair round and defaults to `1`. A stage retries when its execution errors, output validation fails or a non-optional quality gate fails. Optional gates are only recorded. Each retry receives the original prompt plus a repair section containing the previous execution or validation error, failed gate diagnostics and previous assistant output, so the agent can fix the existing workspace instead of starting over.

Stage `timeout` applies per attempt. Top-level stage cost and token totals aggregate every attempt; `run.json` also keeps each attempt's session, prompt, output, trace and gate results.

Workflow `timeout` applies to the whole run across stages, repairs, reviews and workflow gates. Crossing it aborts the shared workflow signal, interrupts the active session where possible, prevents retry loops from starting another attempt and still writes final run artifacts. It is a cooperative control-plane timeout: provider work that does not respond to session interruption is outside the harness's hard real-time control.

### Output validation

A stage can declare a `validate` contract for the final assistant text before quality gates run. The harness appends that contract to the stage prompt so the first attempt already knows the required shape. `pattern` is a JavaScript regular expression that must match, `contains` lists strings that must all appear, and `json: true` requires the entire output to parse as JSON without surrounding prose. Failed validation marks the attempt failed, records the exact missing contract in `run.json` and uses the normal self-healing repair path when another `attempts` budget is available. Gates are skipped for an invalid attempt because its output contract has already failed.

```json
{
  "id": "implement",
  "agent": "builder",
  "prompt": "Return the implementation summary as JSON",
  "attempts": 2,
  "validate": {
    "json": true,
    "pattern": "summary",
    "contains": ["status"]
  }
}
```

### Review-driven repair loops

A stage with `review` is a structured reviewer. The harness automatically appends a verdict contract to its prompt: the reviewer must end with exactly one `OPENCODEX_REVIEW: approved` or `OPENCODEX_REVIEW: changes-requested` line. A missing or ambiguous verdict fails the review stage.

When the verdict requests changes, the harness reruns `review.target` with the original instructions, the review feedback and the previous assistant output, reruns any completed stages between the target and reviewer in their original order, then reruns the reviewer against the repaired workspace. Workflows cannot repair across a nested review stage. `maxRepairs` bounds these review-driven target repairs and defaults to `1`; exhausting it fails the review stage and skips later stages. Reused stages keep continuous attempt numbers, prompts, traces, outputs and aggregated cost/token usage in the same stage artifact entry.

`attempts` remains the self-healing budget within one execution of a stage or repair round. Use stage/workflow `budget` for the cumulative cost ceiling across the whole loop.

### Cost and token budgets

`budget` can be set at the workflow root and on an individual stage. `cost` is measured in USD; `tokens` is the sum of recorded input, output, reasoning and cache tokens. Stage budgets count all attempts of that stage. Workflow budgets count all completed stage sessions in the run.

While a stage is running, the harness polls the session's accumulated usage and interrupts execution when a configured limit is crossed. Budgets are evaluated again when final usage becomes available after the attempt. Crossing either budget fails the stage, prevents further repair attempts and skips later stages. The live watcher is best-effort rather than a provider-side hard cap: usage is only observable when OpenCode records it, and work can finish between polls. Sessions that do not report cost or token usage cannot be counted toward the corresponding budget.

### Permission presets

| Preset            | Behavior                                                 |
| ----------------- | -------------------------------------------------------- |
| `read-only`       | denies everything, then allows `read`, `glob` and `grep` |
| `workspace-write` | read-only tools plus `edit` and unrestricted `shell`     |
| `unrestricted`    | allows every action on every resource                    |

`workspace-write` is autonomous but not sandboxed: shell access can still modify the machine. Use custom permission rules for stricter workflows. Because harness runs are autonomous by default, `ask` permission requests are automatically rejected with feedback to the agent. A stage can opt into supervised execution with `humanApproval: true`; the harness then leaves permission requests unanswered so a connected OpenCodex client can decide them. The TUI shows the normal prompt, and the Telegram plugin exposes Once/Always/Reject buttons when configured.

```json
{
  "id": "implement",
  "agent": "builder",
  "prompt": "Implement this task: {{task}}",
  "humanApproval": true,
  "timeout": 600000
}
```

Use human approval with custom permission rules that set sensitive actions to `ask`; the preset `workspace-write` already allows shell commands without asking. A human-approved stage must have a stage timeout or a workflow timeout, so an unattended standalone run cannot wait forever without writing its final report. Human approval is a pause point, not a separate UI: run through the integrated `opencode harness run` command while the session is visible in a TUI or Telegram client. In a standalone embedded run with no connected client, the request waits until that timeout. Timeouts, budgets, artifacts and repair loops still apply.

Quality gates are trusted workflow-author commands executed through the OpenCode shell service; agent permission presets do not constrain them.

## Artifacts

Every run writes a unique directory under `.opencode-harness/` in the target project unless `--artifacts` overrides it:

```text
.opencode-harness/<run-id>/
  workflow.json            # normalized JSON workflow copy for reproducibility
  run.json                 # machine-readable status, timings, sessions, prompts and gate results
  run.md                   # human-readable run summary
  stages/
    plan.md                # final planner output
    plan.events.json       # filtered OpenCode event trace
    implement.attempt-1.md # first repairable implementation attempt
    implement.attempt-1.events.json
    implement.attempt-2.md # repair attempt, when needed
    implement.attempt-2.events.json
    review.md
    review.events.json
```

`run.json` is the portfolio-grade contract: it makes runs inspectable, comparable and suitable for eval dashboards.

Harness publishes `run.json` only after `run.md` and the stage artifacts have been written. A run directory with `workflow.json` and `stages/` but no `run.json` is reported as incomplete, including if it is still running. Incomplete runs are listed by path in the JSON report and excluded from pass rates and comparisons. Existing stage outputs remain available for inspection; the report command does not resume execution.

Resume an incomplete run after inspecting its checkpoint prefix:

```bash
opencode harness resume .opencode-harness/<run-id>
```

Resume requires `run.context.json` and atomically written `stages/<stage-id>.checkpoint.json` files. It takes a per-run lock, skips only the contiguous successful checkpoint prefix, continues at the first missing stage, and refuses already published runs or non-contiguous checkpoints. A completed stage is never started again by resume.

`run.md` lists stages, quality gates and usage. When a gate fails, a dedicated Failed gates section records the attempt scope, required/optional label, exit code or timeout, and a sanitized, bounded tail of the captured error and output, so a failed run can be debugged from the report alone.

Summarize a directory of runs locally, as JSON for automation, or as a self-contained HTML dashboard:

```bash
opencode harness report .opencode-harness
opencode harness report .opencode-harness --format json
opencode harness report .opencode-harness --format html --output harness-dashboard.html
```

The report includes pass rate, attempts, durations, cost/token totals, per-workflow reliability summaries, per-run rows, stage outcomes, quality-gate attempt timelines (`passed`, `recovered`, `unresolved` and `not-rechecked`), interrupted-run diagnostics with their cause, and a count of ignored malformed artifact directories. The HTML dashboard is fully offline and filters runs by workflow and status, showing a matching/total count, an empty state and a reset control. An interrupted run retains the failed status for CI while its interruption state remains separately inspectable.

Artifact directories are durable evidence, but local experiment sweeps can accumulate them quickly. Clean old valid runs while retaining the newest evidence:

```bash
opencode harness clean .opencode-harness --keep 10
opencode harness clean .opencode-harness --keep 10 --older-than 7d
opencode harness clean .opencode-harness --keep 10 --older-than 7d --dry-run
opencode harness clean .opencode-harness --keep 10 --dry-run --format json
```

Cleanup only deletes valid completed runs outside the newest `--keep` count. Incomplete or malformed artifact directories are left untouched and reported as ignored, so an active or corrupted run is not mistaken for disposable evidence. `--older-than` accepts `ms`, `s`, `m`, `h` and `d` durations; `--dry-run` prints the same deletion plan without removing files, and `--format json` makes that plan machine-readable for automation.

Compare a baseline run with a candidate run locally, as JSON for automation, or as a self-contained HTML comparison dashboard:

```bash
opencode harness compare .opencode-harness/baseline-run .opencode-harness/candidate-run
opencode harness compare baseline-artifacts candidate-artifacts --format json
opencode harness compare baseline-artifacts candidate-artifacts --format html --output harness-comparison.html
opencode harness compare baseline-artifacts candidate-artifacts --fail-on-regression
```

Each side can be one run directory or an artifact root; artifact roots compare their newest valid run and the output says which run was selected. Lower attempts, cost and tokens count as improvements, while increases count as regressions. Duration changes count only when they are material (at least 500ms and 10%), so small wall-clock scheduling noise does not become a false regression. Status regressions such as `passed → failed` are always reported before metric changes. `--fail-on-regression` makes the CLI usable as a simple eval gate in CI or local model/prompt experiments.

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
- live budget interruption is best-effort polling, not provider-enforced streaming cancellation
- dedicated workflow-level approval gates are not implemented yet; human supervision currently applies to tool permission requests
- model-dependent end-to-end execution requires configured provider credentials

## Roadmap

1. DAG execution with parallel independent stages and deterministic merge/review steps.
2. Streaming-native budget cancellation, plus richer cost attribution for background model work.
3. Eval suites for models, prompts and policies.
4. Dedicated workflow-level human approval gates.
5. YAML editor completion and migration tooling.
