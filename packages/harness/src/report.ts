import type { RunReport } from "./run"

export function renderReportMarkdown(report: RunReport): string {
  const lines = [
    `# OpenCode Harness run`,
    ``,
    `- Workflow: ${report.workflow}`,
    `- Status: ${report.status}`,
    `- Task: ${report.task}`,
    `- Directory: ${report.directory}`,
    `- Started: ${report.startedAt}`,
    report.completedAt ? `- Completed: ${report.completedAt}` : undefined,
    ``,
    `## Stages`,
    ``,
    `| Stage | Status | Agent | Cost | Tokens (in/out/reasoning) | Session | Error |`,
    `| --- | --- | --- | --- | --- | --- | --- |`,
    ...report.stages.map(
      (stage) =>
        `| ${cell(stage.id)} | ${stage.status} | ${cell(stage.agent)} | ${cost(stage.cost)} | ${tokens(stage.tokens)} | ${cell(stage.sessionID ?? "")} | ${cell(stage.error ?? "")} |`,
    ),
  ]

  const gates = [
    ...report.stages.flatMap((stage) => stage.gates.map((gate) => ({ ...gate, scope: `stage:${stage.id}` }))),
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
  return value.replaceAll("|", "\\|").replaceAll("\n", " ")
}

function cost(value: number | undefined) {
  if (value === undefined) return ""
  return `$${value.toFixed(4)}`
}

function tokens(value: RunReport["stages"][number]["tokens"]) {
  if (!value) return ""
  return `${value.input}/${value.output}/${value.reasoning}`
}
