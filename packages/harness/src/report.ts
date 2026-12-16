import type { RunReport } from "./run"
import { plainText } from "./text"

export function renderReportMarkdown(report: RunReport): string {
  const lines = [
    `# OpenCodex Harness run`,
    ``,
    `- Workflow: ${plainText(report.workflow)}`,
    `- Status: ${report.status}`,
    report.error ? `- Error: ${plainText(report.error).replaceAll("\n", " ")}` : undefined,
    `- Task: ${plainText(report.task)}`,
    `- Directory: ${plainText(report.directory)}`,
    `- Started: ${report.startedAt}`,
    report.completedAt ? `- Completed: ${report.completedAt}` : undefined,
    report.cost !== undefined || report.tokens
      ? `- Model usage: ${[cost(report.cost), tokens(report.tokens)].filter((value) => value !== "").join(", ")}`
      : undefined,
    ``,
    `## Stages`,
    ``,
    `| Stage | Status | Agent | Attempts | Cost | Tokens (in/out/reasoning) | Session | Error |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
    ...report.stages.map(
      (stage) =>
        `| ${cell(stage.id)} | ${stage.status} | ${cell(stage.agent)} | ${stage.attempts.length} | ${cost(stage.cost)} | ${tokens(stage.tokens)} | ${cell(stage.sessionID ?? "")} | ${cell(stage.error ?? "")} |`,
    ),
  ]

  const retried = report.stages.filter((stage) => stage.attempts.length > 1)
  if (retried.length > 0) {
    lines.push(
      ``,
      `## Repair attempts`,
      ``,
      `| Stage | Attempt | Session | Cost | Tokens (in/out/reasoning) | Error |`,
      `| --- | --- | --- | --- | --- | --- |`,
      ...retried.flatMap((stage) =>
        stage.attempts.map(
          (attempt) =>
            `| ${cell(stage.id)} | ${attempt.index} | ${cell(attempt.sessionID ?? "")} | ${cost(attempt.cost)} | ${tokens(attempt.tokens)} | ${cell(attempt.error ?? "")} |`,
        ),
      ),
    )
  }

  const gates = [
    ...report.stages.flatMap((stage) =>
      stage.attempts.flatMap((attempt) =>
        attempt.gates.map((gate) => ({ ...gate, scope: `stage:${stage.id}#${attempt.index}` })),
      ),
    ),
    ...report.gates.map((gate) => ({ ...gate, scope: "workflow" })),
  ]
  if (gates.length > 0) {
    lines.push(
      ``,
      `## Quality gates`,
      ``,
      `| Scope | Command | Status | Exit |`,
      `| --- | --- | --- | --- |`,
      ...gates.map(
        (gate) => `| ${gate.scope} | ${cell(gate.command)} | ${gate.status} | ${gate.exitCode?.toString() ?? ""} |`,
      ),
    )
  }
  return `${lines.filter((line) => line !== undefined).join("\n")}\n`
}

function cell(value: string) {
  return plainText(value).replaceAll("|", "\\|").replaceAll("\n", " ")
}

function cost(value: number | undefined) {
  if (value === undefined) return ""
  return `$${value.toFixed(4)}`
}

function tokens(value: RunReport["stages"][number]["tokens"]) {
  if (!value) return ""
  const base = `${value.input}/${value.output}/${value.reasoning}`
  if (value.cache.read + value.cache.write === 0) return base
  return `${base} (cache ${value.cache.read}/${value.cache.write})`
}
