import { readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { TokenUsageInfo } from "@opencode/client"
import { plainText } from "./text"

export type RunStageSummary = {
  readonly id: string
  readonly status: "passed" | "failed" | "skipped"
  readonly attempts: number
  readonly cost?: number
  readonly tokens?: TokenUsageInfo
}

export type RunSummary = {
  readonly id: string
  readonly workflow: string
  readonly task: string
  readonly status: "passed" | "failed"
  readonly startedAt: string
  readonly completedAt?: string
  readonly durationMs?: number
  readonly attempts: number
  readonly stages: ReadonlyArray<RunStageSummary>
  readonly cost?: number
  readonly tokens?: TokenUsageInfo
  readonly runDirectory: string
}

export type ArtifactScan = {
  readonly directory: string
  readonly runs: ReadonlyArray<RunSummary>
  readonly invalid: ReadonlyArray<string>
}

export async function scanRunArtifacts(input?: string): Promise<ArtifactScan> {
  const directory = path.resolve(input ?? path.join(process.cwd(), ".opencode-harness"))
  const entries = await readdir(directory, { withFileTypes: true }).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      throw new Error(`Harness artifacts directory does not exist: ${directory}`)
    }
    throw cause
  })
  const [directReport, directWorkflow, directStages] = await Promise.all([
    pathExists(path.join(directory, "run.json"), "file"),
    pathExists(path.join(directory, "workflow.json"), "file"),
    pathExists(path.join(directory, "stages"), "directory"),
  ])
  if (directReport && (directWorkflow || directStages)) {
    const direct = await readRunSummary(directory)
    return { directory, runs: direct ? [direct] : [], invalid: direct ? [] : [directory] }
  }
  const invalid: string[] = []
  const runs = (
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => {
          const runDirectory = path.join(directory, entry.name)
          const run = await readRunSummary(runDirectory)
          if (!run) invalid.push(runDirectory)
          return run
        }),
    )
  )
    .filter((run): run is RunSummary => run !== undefined)
    .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))
  return { directory, runs, invalid: invalid.sort() }
}

export function renderArtifactMarkdown(scan: ArtifactScan): string {
  if (scan.runs.length === 0) {
    const invalid = scan.invalid.length > 0 ? `\nIgnored invalid artifact directories: ${scan.invalid.length}\n` : ""
    return `# OpenCodex Harness runs\n\nNo valid harness runs found in \`${scan.directory}\`.\n${invalid}`
  }
  const totals = scanTotals(scan)
  return `${[
    `# OpenCodex Harness runs`,
    ``,
    `- Artifacts: \`${scan.directory}\``,
    `- Runs: ${scan.runs.length} (${totals.passed} passed, ${totals.failed} failed, ${percent(totals.passed, scan.runs.length)} pass rate)`,
    `- Attempts: ${totals.attempts}`,
    totals.cost !== undefined || totals.tokens
      ? `- Model usage: ${[cost(totals.cost), tokens(totals.tokens)].filter(Boolean).join(", ")}`
      : undefined,
    scan.invalid.length > 0 ? `- Ignored invalid artifact directories: ${scan.invalid.length}` : undefined,
    ``,
    `| Started | Workflow | Status | Task | Stages | Attempts | Duration | Cost | Tokens |`,
    `| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |`,
    ...scan.runs.map(
      (run) =>
        `| ${run.startedAt} | ${markdownCell(run.workflow)} | ${run.status} | ${markdownCell(run.task)} | ${run.stages.length} | ${run.attempts} | ${duration(run.durationMs)} | ${cost(run.cost)} | ${tokenCount(run.tokens)} |`,
    ),
    ``,
    `## Workflow reliability`,
    ``,
    `| Workflow | Runs | Passed | Failed | Pass rate | Attempts | Cost | Tokens |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
    ...workflowSummaries(scan).map(
      (summary) =>
        `| ${markdownCell(summary.workflow)} | ${summary.runs} | ${summary.passed} | ${summary.failed} | ${percent(summary.passed, summary.runs)} | ${summary.attempts} | ${cost(summary.cost)} | ${tokenCount(summary.tokens)} |`,
    ),
    ``,
    `## Stage outcomes`,
    ``,
    `| Workflow | Stage | Status | Attempts | Cost | Tokens | Run |`,
    `| --- | --- | --- | ---: | ---: | ---: | --- |`,
    ...scan.runs.flatMap((run) =>
      run.stages.map(
        (stage) =>
          `| ${markdownCell(run.workflow)} | ${markdownCell(stage.id)} | ${stage.status} | ${stage.attempts} | ${cost(stage.cost)} | ${tokenCount(stage.tokens)} | ${markdownCell(run.id)} |`,
      ),
    ),
    ``,
  ]
    .filter((line) => line !== undefined)
    .join("\n")}\n`
}

export function renderArtifactJson(scan: ArtifactScan): string {
  return `${JSON.stringify(scan, null, 2)}\n`
}

export function renderArtifactHtml(scan: ArtifactScan): string {
  const totals = scanTotals(scan)
  const workflows = [...new Set(scan.runs.map((run) => escapeHtml(run.workflow)))].sort()
  const attributes = (run: RunSummary) => `data-workflow="${escapeHtml(run.workflow)}" data-status="${run.status}"`
  const rows = scan.runs.map(
    (run) => `<tr ${attributes(run)}>
<td>${escapeHtml(run.startedAt)}</td>
<td>${escapeHtml(run.workflow)}</td>
<td><span class="status ${run.status}">${run.status}</span></td>
<td>${escapeHtml(run.task)}</td>
<td>${run.stages.length}</td>
<td>${run.attempts}</td>
<td>${duration(run.durationMs)}</td>
<td>${cost(run.cost)}</td>
<td>${tokenCount(run.tokens)}</td>
<td><code>${escapeHtml(run.id)}</code></td>
</tr>`,
  )
  const stageRows = scan.runs.flatMap((run) =>
    run.stages.map(
      (stage) => `<tr ${attributes(run)}>
<td>${escapeHtml(run.workflow)}</td>
<td>${escapeHtml(stage.id)}</td>
<td><span class="status ${stage.status}">${escapeHtml(stage.status)}</span></td>
<td>${stage.attempts}</td>
<td>${cost(stage.cost)}</td>
<td>${tokenCount(stage.tokens)}</td>
<td><code>${escapeHtml(run.id)}</code></td>
</tr>`,
    ),
  )
  const workflowRows = workflowSummaries(scan).map((summary) => {
    const rate = Math.round((summary.passed / summary.runs) * 100)
    const color = rate >= 80 ? "#3fb950" : rate >= 50 ? "#d29922" : "#f85149"
    return `<tr>
<td>${escapeHtml(summary.workflow)}</td>
<td>${summary.runs}</td>
<td>${summary.passed}</td>
<td>${summary.failed}</td>
<td><div class="meter" aria-hidden="true"><span style="width: ${rate}%; background: ${color}"></span></div><span style="color: ${color}">${rate}%</span></td>
<td>${summary.attempts}</td>
<td>${cost(summary.cost)}</td>
<td>${tokenCount(summary.tokens)}</td>
</tr>`
  })
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenCodex Harness dashboard</title>
<style>
:root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #0d1117; color: #e6edf3; }
body { margin: 0; padding: 32px; }
main { max-width: 1200px; margin: 0 auto; }
h1, h2 { margin: 0 0 16px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin: 24px 0 32px; }
.card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 16px; }
.card strong { display: block; font-size: 28px; margin-top: 8px; }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 14px; }
select, button { background: #161b22; color: inherit; font: inherit; border: 1px solid #30363d; border-radius: 6px; padding: 6px 10px; cursor: pointer; }
select { max-width: 55vw; }
button:hover { border-color: #a5d6ff; }
table { width: 100%; border-collapse: collapse; margin: 12px 0 32px; font-size: 14px; }
th, td { border-bottom: 1px solid #30363d; padding: 9px 8px; text-align: left; vertical-align: top; }
th { color: #9da7b3; font-weight: 600; }
code { color: #a5d6ff; }
.meter { display: inline-block; width: 72px; height: 8px; margin-right: 8px; overflow: hidden; vertical-align: middle; background: #30363d; border-radius: 999px; }
.meter span { display: block; height: 100%; background: #3fb950; border-radius: inherit; }
.status { border-radius: 999px; padding: 2px 8px; font-size: 12px; font-weight: 700; }
.passed { color: #3fb950; background: rgb(63 185 80 / 12%); }
.failed { color: #f85149; background: rgb(248 81 73 / 12%); }
.skipped { color: #9da7b3; background: rgb(157 167 179 / 12%); }
.empty, .note { color: #9da7b3; }
</style>
</head>
<body>
<main>
<h1>OpenCodex Harness dashboard</h1>
<p class="note">Artifacts: <code>${escapeHtml(scan.directory)}</code></p>
<section class="cards">
<div class="card">Runs<strong>${scan.runs.length}</strong></div>
<div class="card">Pass rate<strong>${percent(totals.passed, scan.runs.length)}</strong></div>
<div class="card">Attempts<strong>${totals.attempts}</strong></div>
<div class="card">Model cost<strong>${cost(totals.cost) || "—"}</strong></div>
<div class="card">Tokens<strong>${tokenCount(totals.tokens) || "—"}</strong></div>
</section>
${
  scan.runs.length === 0
    ? `<p class="empty">No valid harness runs found.</p>`
    : `<h2>Workflow reliability</h2>
<table>
<thead><tr><th>Workflow</th><th>Runs</th><th>Passed</th><th>Failed</th><th>Pass rate</th><th>Attempts</th><th>Cost</th><th>Tokens</th></tr></thead>
<tbody>${workflowRows.join("\n")}</tbody>
</table>
<h2>Runs</h2>
<div class="filters">
<label>Workflow <select id="workflow">
<option value="">All workflows</option>
${workflows.map((name) => `<option value="${name}">${name}</option>`).join("\n")}
</select></label>
<label>Status <select id="outcome">
<option value="">All statuses</option>
<option value="passed">Passed</option>
<option value="failed">Failed</option>
</select></label>
<button type="button" id="reset">Reset filters</button>
<output class="note" id="count" aria-live="polite"></output>
</div>
<p class="empty" id="empty" hidden>No runs match these filters.</p>
<div id="results">
<table>
<thead><tr><th>Started</th><th>Workflow</th><th>Status</th><th>Task</th><th>Stages</th><th>Attempts</th><th>Duration</th><th>Cost</th><th>Tokens</th><th>Run</th></tr></thead>
<tbody id="runs">${rows.join("\n")}</tbody>
</table>
<h2>Stage outcomes</h2>
<table>
<thead><tr><th>Workflow</th><th>Stage</th><th>Status</th><th>Attempts</th><th>Cost</th><th>Tokens</th><th>Run</th></tr></thead>
<tbody id="stages">${stageRows.join("\n")}</tbody>
</table>
</div>
<script>
const workflow = document.getElementById("workflow")
const outcome = document.getElementById("outcome")
const runs = Array.from(document.getElementById("runs").rows)
const stages = Array.from(document.getElementById("stages").rows)
function update() {
  const filter = row => {
    row.hidden = (workflow.value !== "" && row.dataset.workflow !== workflow.value) ||
      (outcome.value !== "" && row.dataset.status !== outcome.value)
    return !row.hidden
  }
  const matches = runs.filter(filter).length
  stages.forEach(filter)
  document.getElementById("count").textContent = matches + " of " + runs.length + (runs.length === 1 ? " run" : " runs")
  document.getElementById("empty").hidden = matches !== 0
  document.getElementById("results").hidden = matches === 0
}
workflow.onchange = update
outcome.onchange = update
document.getElementById("reset").onclick = () => {
  workflow.value = ""
  outcome.value = ""
  update()
}
update()
</script>`
}
${scan.invalid.length > 0 ? `<p class="note">Ignored ${scan.invalid.length} invalid artifact directories.</p>` : ""}
</main>
</body>
</html>
`
}

export function renderArtifactScan(scan: ArtifactScan, format: "markdown" | "json" | "html") {
  if (format === "json") return renderArtifactJson(scan)
  if (format === "html") return renderArtifactHtml(scan)
  return renderArtifactMarkdown(scan)
}

async function pathExists(input: string, kind: "file" | "directory") {
  return stat(input)
    .then((entry) => (kind === "file" ? entry.isFile() : entry.isDirectory()))
    .catch(() => false)
}

async function readRunSummary(runDirectory: string) {
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(runDirectory, "run.json"), "utf8"))
    return parseRunSummary(raw, runDirectory)
  } catch {
    return undefined
  }
}

function parseRunSummary(input: unknown, runDirectory: string): RunSummary | undefined {
  if (!record(input)) return undefined
  const workflow = stringValue(input.workflow)
  const task = stringValue(input.task)
  const status = input.status === "passed" || input.status === "failed" ? input.status : undefined
  const startedAt = stringValue(input.startedAt)
  const stagesInput = Array.isArray(input.stages) ? input.stages : undefined
  if (!workflow || task === undefined || !status || !startedAt || !stagesInput) return undefined
  const stages = stagesInput.flatMap((stage): RunStageSummary[] => {
    if (!record(stage)) return []
    const id = stringValue(stage.id)
    const stageStatus =
      stage.status === "passed" || stage.status === "failed" || stage.status === "skipped" ? stage.status : undefined
    if (!id || !stageStatus) return []
    return [
      {
        id,
        status: stageStatus,
        attempts: Array.isArray(stage.attempts) ? stage.attempts.length : stageStatus === "skipped" ? 0 : 1,
        cost: numberValue(stage.cost),
        tokens: tokensValue(stage.tokens),
      },
    ]
  })
  if (stages.length !== stagesInput.length) return undefined
  const started = Date.parse(startedAt)
  if (!Number.isFinite(started)) return undefined
  const completedAt = stringValue(input.completedAt)
  const completed = completedAt === undefined ? Number.NaN : Date.parse(completedAt)
  return {
    id: stringValue(input.id) ?? path.basename(runDirectory),
    workflow,
    task,
    status,
    startedAt,
    completedAt,
    durationMs:
      Number.isFinite(started) && Number.isFinite(completed) && completed >= started ? completed - started : undefined,
    attempts: stages.reduce((sum, stage) => sum + stage.attempts, 0),
    stages,
    cost: numberValue(input.cost),
    tokens: tokensValue(input.tokens),
    runDirectory,
  }
}

function workflowSummaries(scan: ArtifactScan) {
  const grouped = new Map<string, RunSummary[]>()
  for (const run of scan.runs) {
    const runs = grouped.get(run.workflow) ?? []
    runs.push(run)
    grouped.set(run.workflow, runs)
  }
  return [...grouped.entries()]
    .map(([workflow, runs]) => {
      const passed = runs.filter((run) => run.status === "passed").length
      return {
        workflow,
        runs: runs.length,
        passed,
        failed: runs.length - passed,
        attempts: runs.reduce((sum, run) => sum + run.attempts, 0),
        cost: sumNumbers(runs.map((run) => run.cost)),
        tokens: sumTokens(runs.map((run) => run.tokens)),
      }
    })
    .sort((left, right) => left.workflow.localeCompare(right.workflow))
}

function scanTotals(scan: ArtifactScan) {
  return {
    passed: scan.runs.filter((run) => run.status === "passed").length,
    failed: scan.runs.filter((run) => run.status === "failed").length,
    attempts: scan.runs.reduce((sum, run) => sum + run.attempts, 0),
    cost: sumNumbers(scan.runs.map((run) => run.cost)),
    tokens: sumTokens(scan.runs.map((run) => run.tokens)),
  }
}

function record(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
}

function stringValue(input: unknown) {
  return typeof input === "string" && input !== "" ? input : undefined
}

function numberValue(input: unknown) {
  return typeof input === "number" && Number.isFinite(input) ? input : undefined
}

function tokensValue(input: unknown): TokenUsageInfo | undefined {
  if (!record(input)) return undefined
  const inputTokens = numberValue(input.input)
  const output = numberValue(input.output)
  const reasoning = numberValue(input.reasoning)
  const cache = record(input.cache) ? input.cache : undefined
  const cacheRead = numberValue(cache?.read)
  const cacheWrite = numberValue(cache?.write)
  if (
    inputTokens === undefined ||
    output === undefined ||
    reasoning === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined
  }
  return {
    input: inputTokens,
    output,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
  }
}

function sumNumbers(values: ReadonlyArray<number | undefined>) {
  const present = values.filter((value): value is number => value !== undefined)
  if (present.length === 0) return undefined
  return present.reduce((sum, value) => sum + value, 0)
}

function sumTokens(values: ReadonlyArray<TokenUsageInfo | undefined>) {
  const present = values.filter((value): value is TokenUsageInfo => value !== undefined)
  if (present.length === 0) return undefined
  return present.reduce<TokenUsageInfo>(
    (sum, value) => ({
      input: sum.input + value.input,
      output: sum.output + value.output,
      reasoning: sum.reasoning + value.reasoning,
      cache: {
        read: sum.cache.read + value.cache.read,
        write: sum.cache.write + value.cache.write,
      },
    }),
    { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  )
}

function tokenCount(tokens: TokenUsageInfo | undefined) {
  if (!tokens) return ""
  return String(tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write)
}

function cost(value: number | undefined) {
  if (value === undefined) return ""
  return `$${value.toFixed(4)}`
}

function tokens(value: TokenUsageInfo | undefined) {
  const count = tokenCount(value)
  return count === "" ? "" : `${count} tokens`
}

function percent(part: number, total: number) {
  if (total === 0) return "0%"
  return `${Math.round((part / total) * 100)}%`
}

function duration(value: number | undefined) {
  if (value === undefined) return ""
  if (value < 1_000) return `${value}ms`
  if (value < 60_000) return `${(value / 1_000).toFixed(1)}s`
  return `${Math.floor(value / 60_000)}m ${Math.round((value % 60_000) / 1_000)}s`
}

function markdownCell(value: string) {
  return plainText(value)
    .replaceAll("|", "\\|")
    .replaceAll("\r\n", " ")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\t", " ")
}

function escapeHtml(value: string) {
  return plainText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}
