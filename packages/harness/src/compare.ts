import path from "node:path"
import type { TokenUsageInfo } from "@opencode/client"
import { scanRunArtifacts } from "./summary"
import type { RunStageSummary, RunSummary } from "./summary"
import { plainText } from "./text"

const SIGNIFICANT_DURATION_DELTA_MS = 500
const SIGNIFICANT_DURATION_RATIO = 0.1

export type ComparisonDirection = "improved" | "regressed" | "unchanged" | "changed" | "unknown" | "mixed"

export type ComparisonMetric = {
  readonly baseline?: number
  readonly candidate?: number
  readonly delta?: number
  readonly direction: Exclude<ComparisonDirection, "mixed" | "changed">
}

export type StageComparison = {
  readonly id: string
  readonly baselineStatus?: RunStageSummary["status"]
  readonly candidateStatus?: RunStageSummary["status"]
  readonly direction: Exclude<ComparisonDirection, "mixed">
  readonly attempts: ComparisonMetric
  readonly cost: ComparisonMetric
  readonly tokens: ComparisonMetric
}

export type RunComparison = {
  readonly baseline: RunSummary
  readonly candidate: RunSummary
  readonly direction: Exclude<ComparisonDirection, "unknown">
  readonly metrics: {
    readonly durationMs: ComparisonMetric
    readonly attempts: ComparisonMetric
    readonly cost: ComparisonMetric
    readonly tokens: ComparisonMetric
  }
  readonly stages: ReadonlyArray<StageComparison>
  readonly regressions: ReadonlyArray<string>
  readonly improvements: ReadonlyArray<string>
  readonly changes: ReadonlyArray<string>
  readonly notes: ReadonlyArray<string>
}

export async function compareRunArtifacts(baselineDirectory: string, candidateDirectory: string): Promise<RunComparison> {
  const [baselineScan, candidateScan] = await Promise.all([
    scanRunArtifacts(baselineDirectory),
    scanRunArtifacts(candidateDirectory),
  ])
  const baseline = newestRun(baselineScan.runs, "baseline", baselineScan.directory, baselineScan.invalid.length)
  const candidate = newestRun(candidateScan.runs, "candidate", candidateScan.directory, candidateScan.invalid.length)
  const comparison = compareRunSummaries(baseline, candidate)
  const notes = [
    ...comparison.notes,
    baselineScan.runs.length > 1 ? `Baseline uses newest of ${baselineScan.runs.length} runs: ${baseline.id}` : undefined,
    candidateScan.runs.length > 1 ? `Candidate uses newest of ${candidateScan.runs.length} runs: ${candidate.id}` : undefined,
  ].filter((note): note is string => note !== undefined)
  return { ...comparison, notes }
}

export function compareRunSummaries(baseline: RunSummary, candidate: RunSummary): RunComparison {
  const metrics = {
    durationMs: compareDurationMetric(baseline.durationMs, candidate.durationMs),
    attempts: compareMetric(baseline.attempts, candidate.attempts),
    cost: compareMetric(baseline.cost, candidate.cost),
    tokens: compareMetric(tokenCountValue(baseline.tokens), tokenCountValue(candidate.tokens)),
  }
  const stages = compareStages(baseline.stages, candidate.stages)
  const regressions: string[] = []
  const improvements: string[] = []
  const changes: string[] = []
  const notes: string[] = []

  collectStatus("Run", baseline.status, candidate.status, regressions, improvements, changes)

  for (const stage of stages) {
    if (stage.direction === "regressed") {
      regressions.push(`Stage ${stage.id}: ${stage.baselineStatus ?? "missing"} → ${stage.candidateStatus ?? "missing"}`)
    }
    if (stage.direction === "improved") {
      improvements.push(`Stage ${stage.id}: ${stage.baselineStatus ?? "missing"} → ${stage.candidateStatus ?? "missing"}`)
    }
    if (stage.direction === "changed") {
      changes.push(`Stage ${stage.id}: ${stage.baselineStatus ?? "missing"} → ${stage.candidateStatus ?? "missing"}`)
    }
  }

  collectMetric("Run duration", metrics.durationMs, regressions, improvements, duration)
  collectMetric("Run attempts", metrics.attempts, regressions, improvements, integer)
  collectMetric("Run cost", metrics.cost, regressions, improvements, cost)
  collectMetric("Run tokens", metrics.tokens, regressions, improvements, integer)

  for (const stage of stages) {
    collectMetric(`Stage ${stage.id} attempts`, stage.attempts, regressions, improvements, integer)
    collectMetric(`Stage ${stage.id} cost`, stage.cost, regressions, improvements, cost)
    collectMetric(`Stage ${stage.id} tokens`, stage.tokens, regressions, improvements, integer)
  }

  if (baseline.workflow !== candidate.workflow) changes.push(`Workflow differs: ${baseline.workflow} → ${candidate.workflow}`)
  if (baseline.task !== candidate.task) notes.push("Task differs between baseline and candidate")

  return {
    baseline,
    candidate,
    direction: overallDirection(regressions, improvements, changes),
    regressions,
    metrics,
    stages,
    improvements,
    changes,
    notes,
  }
}

export function renderComparisonMarkdown(comparison: RunComparison): string {
  return `${[
    `# OpenCodex Harness comparison`,
    ``,
    `- Baseline: \`${plainText(comparison.baseline.id)}\` (${comparison.baseline.status}) from \`${plainText(comparison.baseline.runDirectory)}\``,
    `- Candidate: \`${plainText(comparison.candidate.id)}\` (${comparison.candidate.status}) from \`${plainText(comparison.candidate.runDirectory)}\``,
    `- Result: **${comparison.direction}**`,
    ``,
    listSection("Regressions", comparison.regressions),
    `## Metrics`,
    ``,
    `| Metric | Baseline | Candidate | Delta | Direction |`,
    `| --- | ---: | ---: | ---: | --- |`,
    metricRow("Duration", comparison.metrics.durationMs, duration),
    metricRow("Attempts", comparison.metrics.attempts, integer),
    metricRow("Cost", comparison.metrics.cost, cost),
    metricRow("Tokens", comparison.metrics.tokens, integer),
    ``,
    `## Stage comparison`,
    ``,
    `| Stage | Baseline | Candidate | Attempts Δ | Cost Δ | Tokens Δ | Direction |`,
    `| --- | --- | --- | ---: | ---: | ---: | --- |`,
    ...comparison.stages.map(
      (stage) =>
        `| ${markdownCell(stage.id)} | ${stage.baselineStatus ?? "—"} | ${stage.candidateStatus ?? "—"} | ${delta(stage.attempts, integer)} | ${delta(stage.cost, cost)} | ${delta(stage.tokens, integer)} | ${stage.direction} |`,
    ),
    ``,
    listSection("Improvements", comparison.improvements),
    listSection("Changes", comparison.changes),
    listSection("Notes", comparison.notes),
  ]
    .filter((line) => line !== undefined)
    .join("\n")}\n`
}

export function renderComparisonJson(comparison: RunComparison): string {
  return `${JSON.stringify(comparison, null, 2)}\n`
}

export function renderComparisonHtml(comparison: RunComparison): string {
  const metricRows = [
    htmlMetricRow("Duration", comparison.metrics.durationMs, duration),
    htmlMetricRow("Attempts", comparison.metrics.attempts, integer),
    htmlMetricRow("Cost", comparison.metrics.cost, cost),
    htmlMetricRow("Tokens", comparison.metrics.tokens, integer),
  ]
  const stageRows = comparison.stages.map(
    (stage) => `<tr>
<td>${escapeHtml(stage.id)}</td>
<td>${escapeHtml(stage.baselineStatus ?? "—")}</td>
<td>${escapeHtml(stage.candidateStatus ?? "—")}</td>
<td>${escapeHtml(delta(stage.attempts, integer) || "—")}</td>
<td>${escapeHtml(delta(stage.cost, cost) || "—")}</td>
<td>${escapeHtml(delta(stage.tokens, integer) || "—")}</td>
<td><span class="status ${stage.direction}">${escapeHtml(stage.direction)}</span></td>
</tr>`,
  )
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenCodex Harness comparison</title>
<style>
:root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #0d1117; color: #e6edf3; }
body { margin: 0; padding: 32px; }
main { max-width: 1100px; margin: 0 auto; }
h1, h2 { margin: 0 0 16px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin: 24px 0 32px; }
.card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 16px; }
.card strong { display: block; font-size: 24px; margin-top: 8px; }
table { width: 100%; border-collapse: collapse; margin: 12px 0 32px; font-size: 14px; }
th, td { border-bottom: 1px solid #30363d; padding: 9px 8px; text-align: left; vertical-align: top; }
th { color: #9da7b3; font-weight: 600; }
code { color: #a5d6ff; overflow-wrap: anywhere; }
.status { border-radius: 999px; padding: 2px 8px; font-size: 12px; font-weight: 700; }
.improved { color: #3fb950; background: rgb(63 185 80 / 12%); }
.regressed { color: #f85149; background: rgb(248 81 73 / 12%); }
.mixed, .changed { color: #d29922; background: rgb(210 153 34 / 12%); }
.unchanged, .unknown { color: #9da7b3; background: rgb(157 167 179 / 12%); }
.note { color: #9da7b3; }
ul { line-height: 1.7; }
</style>
</head>
<body>
<main>
<h1>OpenCodex Harness comparison</h1>
<section class="cards">
<div class="card">Baseline<strong>${escapeHtml(comparison.baseline.status)}</strong><code>${escapeHtml(comparison.baseline.id)}</code></div>
<div class="card">Candidate<strong>${escapeHtml(comparison.candidate.status)}</strong><code>${escapeHtml(comparison.candidate.id)}</code></div>
<div class="card">Result<strong><span class="status ${comparison.direction}">${escapeHtml(comparison.direction)}</span></strong></div>
</section>
${htmlList("Regressions", comparison.regressions)}
<h2>Metrics</h2>
<table>
<thead><tr><th>Metric</th><th>Baseline</th><th>Candidate</th><th>Delta</th><th>Direction</th></tr></thead>
<tbody>${metricRows.join("\n")}</tbody>
</table>
<h2>Stages</h2>
<table>
<thead><tr><th>Stage</th><th>Baseline</th><th>Candidate</th><th>Attempts Δ</th><th>Cost Δ</th><th>Tokens Δ</th><th>Direction</th></tr></thead>
<tbody>${stageRows.join("\n")}</tbody>
</table>
${htmlList("Improvements", comparison.improvements)}
${htmlList("Changes", comparison.changes)}
${htmlList("Notes", comparison.notes)}
<p class="note">Baseline: <code>${escapeHtml(comparison.baseline.runDirectory)}</code><br>Candidate: <code>${escapeHtml(comparison.candidate.runDirectory)}</code></p>
</main>
</body>
</html>
`
}

export function renderRunComparison(comparison: RunComparison, format: "markdown" | "json" | "html") {
  if (format === "json") return renderComparisonJson(comparison)
  if (format === "html") return renderComparisonHtml(comparison)
  return renderComparisonMarkdown(comparison)
}

function newestRun(runs: ReadonlyArray<RunSummary>, label: string, directory: string, invalid: number) {
  const run = runs[0]
  if (run) return run
  const suffix = invalid > 0 ? ` (${invalid} invalid artifact director${invalid === 1 ? "y" : "ies"} ignored)` : ""
  throw new Error(`No valid ${label} harness runs found in ${path.resolve(directory)}${suffix}`)
}

function compareStages(
  baseline: ReadonlyArray<RunStageSummary>,
  candidate: ReadonlyArray<RunStageSummary>,
): StageComparison[] {
  const ids = [
    ...baseline.map((stage) => stage.id),
    ...candidate.flatMap((stage) => (baseline.some((baselineStage) => baselineStage.id === stage.id) ? [] : [stage.id])),
  ]
  return ids.map((id) => {
    const before = baseline.find((stage) => stage.id === id)
    const after = candidate.find((stage) => stage.id === id)
    return {
      id,
      ...(before ? { baselineStatus: before.status } : {}),
      ...(after ? { candidateStatus: after.status } : {}),
      direction: statusDirection(before?.status, after?.status),
      attempts: compareMetric(before?.attempts, after?.attempts),
      cost: compareMetric(before?.cost, after?.cost),
      tokens: compareMetric(tokenCountValue(before?.tokens), tokenCountValue(after?.tokens)),
    }
  })
}

function compareDurationMetric(baseline: number | undefined, candidate: number | undefined): ComparisonMetric {
  const metric = compareMetric(baseline, candidate)
  if (metric.baseline === undefined || metric.delta === undefined || metric.direction === "unchanged") return metric
  const significant =
    Math.abs(metric.delta) >= SIGNIFICANT_DURATION_DELTA_MS &&
    Math.abs(metric.delta) >= metric.baseline * SIGNIFICANT_DURATION_RATIO
  return { ...metric, direction: significant ? metric.direction : "unchanged" }
}

function compareMetric(baseline: number | undefined, candidate: number | undefined): ComparisonMetric {
  if (baseline === undefined || candidate === undefined) {
    return {
      ...(baseline !== undefined ? { baseline } : {}),
      ...(candidate !== undefined ? { candidate } : {}),
      direction: "unknown",
    }
  }
  const delta = candidate - baseline
  return {
    baseline,
    candidate,
    delta,
    direction: Math.abs(delta) < 1e-9 ? "unchanged" : delta < 0 ? "improved" : "regressed",
  }
}

function statusDirection(
  baseline: RunStageSummary["status"] | undefined,
  candidate: RunStageSummary["status"] | undefined,
): Exclude<ComparisonDirection, "mixed"> {
  if (baseline === candidate) return "unchanged"
  if (baseline === undefined) return "changed"
  if (candidate === undefined) return baseline === "passed" ? "regressed" : "changed"
  if (baseline === "passed" && candidate !== "passed") return "regressed"
  if (candidate === "passed" && baseline !== "passed") return "improved"
  return "changed"
}

function collectMetric(
  label: string,
  metric: ComparisonMetric,
  regressions: string[],
  improvements: string[],
  format: (value: number) => string,
) {
  if (metric.direction === "regressed" && metric.baseline !== undefined && metric.candidate !== undefined) {
    regressions.push(`${label}: ${format(metric.baseline)} → ${format(metric.candidate)}`)
  }
  if (metric.direction === "improved" && metric.baseline !== undefined && metric.candidate !== undefined) {
    improvements.push(`${label}: ${format(metric.baseline)} → ${format(metric.candidate)}`)
  }
}

function collectStatus(
  label: string,
  baseline: RunStageSummary["status"],
  candidate: RunStageSummary["status"],
  regressions: string[],
  improvements: string[],
  changes: string[],
) {
  const direction = statusDirection(baseline, candidate)
  const text = `${label}: ${baseline} → ${candidate}`
  if (direction === "regressed") regressions.push(text)
  if (direction === "improved") improvements.push(text)
  if (direction === "changed") changes.push(text)
}

function overallDirection(regressions: ReadonlyArray<string>, improvements: ReadonlyArray<string>, changes: ReadonlyArray<string>) {
  if (regressions.length > 0 && improvements.length > 0) return "mixed"
  if (regressions.length > 0) return "regressed"
  if (improvements.length > 0) return "improved"
  if (changes.length > 0) return "changed"
  return "unchanged"
}

function tokenCountValue(tokens: TokenUsageInfo | undefined) {
  if (!tokens) return undefined
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

function metricRow(label: string, metric: ComparisonMetric, format: (value: number) => string) {
  return `| ${label} | ${metric.baseline === undefined ? "—" : format(metric.baseline)} | ${metric.candidate === undefined ? "—" : format(metric.candidate)} | ${delta(metric, format) || "—"} | ${metric.direction} |`
}

function htmlMetricRow(label: string, metric: ComparisonMetric, format: (value: number) => string) {
  return `<tr><td>${escapeHtml(label)}</td><td>${escapeHtml(metric.baseline === undefined ? "—" : format(metric.baseline))}</td><td>${escapeHtml(metric.candidate === undefined ? "—" : format(metric.candidate))}</td><td>${escapeHtml(delta(metric, format) || "—")}</td><td><span class="status ${metric.direction}">${escapeHtml(metric.direction)}</span></td></tr>`
}

function delta(metric: ComparisonMetric, format: (value: number) => string) {
  if (metric.delta === undefined) return ""
  const prefix = metric.delta > 0 ? "+" : ""
  return `${prefix}${format(metric.delta)}`
}

function integer(value: number) {
  return String(Math.round(value))
}

function cost(value: number) {
  const sign = value < 0 ? "-" : ""
  return `${sign}$${Math.abs(value).toFixed(4)}`
}

function duration(value: number) {
  const sign = value < 0 ? "-" : ""
  const absolute = Math.abs(value)
  if (absolute < 1_000) return `${sign}${absolute}ms`
  if (absolute < 60_000) return `${sign}${(absolute / 1_000).toFixed(1)}s`
  return `${sign}${Math.floor(absolute / 60_000)}m ${Math.round((absolute % 60_000) / 1_000)}s`
}

function listSection(title: string, entries: ReadonlyArray<string>) {
  if (entries.length === 0) return undefined
  return [`## ${title}`, ``, ...entries.map((entry) => `- ${markdownCell(entry)}`), ``].join("\n")
}

function htmlList(title: string, entries: ReadonlyArray<string>) {
  if (entries.length === 0) return ""
  return `<h2>${escapeHtml(title)}</h2><ul>${entries.map((entry) => `<li>${escapeHtml(entry)}</li>`).join("")}</ul>`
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
