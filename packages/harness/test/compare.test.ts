import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  compareRunArtifacts,
  compareRunSummaries,
  renderComparisonHtml,
  renderComparisonMarkdown,
  renderRunComparison,
} from "../src/compare"
import type { RunStageSummary, RunSummary } from "../src/summary"

test("compares run status, metrics and stage outcomes", () => {
  const comparison = compareRunSummaries(
    run({
      id: "baseline",
      status: "passed",
      durationMs: 2_000,
      cost: 0.02,
      tokens: usage(200),
      stages: [stage("implement", "passed", 1, 0.01, 100), stage("review", "passed", 1, 0.01, 100)],
    }),
    run({
      id: "candidate",
      status: "failed",
      durationMs: 5_000,
      cost: 0.04,
      tokens: usage(400),
      stages: [stage("implement", "passed", 2, 0.02, 200), stage("review", "failed", 1, 0.02, 200)],
    }),
  )

  expect(comparison.direction).toBe("regressed")
  expect(comparison.metrics.durationMs.delta).toBe(3_000)
  expect(comparison.metrics.cost.direction).toBe("regressed")
  expect(comparison.stages.find((stage) => stage.id === "implement")?.attempts.delta).toBe(1)
  expect(comparison.regressions).toContain("Run: passed → failed")
  expect(comparison.regressions).toContain("Stage review: passed → failed")
  expect(comparison.improvements).toHaveLength(0)
})

test("reports a failed run before increased duration and cost in every format", () => {
  const comparison = compareRunSummaries(
    run({ id: "baseline", status: "passed", durationMs: 1_000, cost: 0.01 }),
    run({ id: "candidate", status: "failed", durationMs: 2_000, cost: 0.02 }),
  )

  expectRegressions(comparison, ["Run: passed → failed", "Run duration: 1.0s → 2.0s", "Run cost: $0.0100 → $0.0200"])
})

test("reports a failed stage before run metrics and earlier stage metrics in every format", () => {
  const comparison = compareRunSummaries(
    run({
      id: "baseline",
      stages: [stage("implement", "passed", 1, 0.01, 100), stage("review", "passed", 1, 0.01, 100)],
    }),
    run({
      id: "candidate",
      status: "failed",
      stages: [stage("implement", "passed", 2, 0.01, 200), stage("review", "failed", 1, 0.02, 100)],
    }),
  )

  expectRegressions(comparison, [
    "Run: passed → failed",
    "Stage review: passed → failed",
    "Run attempts: 2 → 3",
    "Stage implement attempts: 1 → 2",
    "Stage implement tokens: 100 → 200",
    "Stage review cost: $0.0100 → $0.0200",
  ])
})

test("reports mixed outcomes when quality improves but usage regresses", () => {
  const comparison = compareRunSummaries(
    run({
      id: "baseline",
      status: "failed",
      cost: 0.01,
      tokens: usage(100),
      stages: [stage("implement", "failed", 1, 0.01, 100)],
    }),
    run({
      id: "candidate",
      status: "passed",
      cost: 0.02,
      tokens: usage(150),
      stages: [stage("implement", "passed", 2, 0.02, 150)],
    }),
  )

  expect(comparison.direction).toBe("mixed")
  expect(comparison.improvements).toContain("Run: failed → passed")
  expect(comparison.regressions).toContain("Run cost: $0.0100 → $0.0200")
})

test("does not turn subthreshold wall-clock noise into a regression", () => {
  const comparison = compareRunSummaries(
    run({ id: "baseline", durationMs: 1_000 }),
    run({ id: "candidate", durationMs: 1_400 }),
  )

  expect(comparison.metrics.durationMs.direction).toBe("unchanged")
  expect(comparison.direction).toBe("unchanged")
  expect(comparison.regressions).toHaveLength(0)
})

test("treats a previously passed stage missing from the candidate as a regression", () => {
  const comparison = compareRunSummaries(
    run({
      id: "baseline",
      status: "failed",
      stages: [stage("implement", "passed", 1, 0.01, 100), stage("review", "failed", 1, 0.01, 100)],
    }),
    run({
      id: "candidate",
      status: "failed",
      stages: [stage("review", "failed", 1, 0.01, 100)],
    }),
  )

  expect(comparison.stages.find((stage) => stage.id === "implement")?.direction).toBe("regressed")
  expect(comparison.regressions).toContain("Stage implement: passed → missing")
})

test("compares newest valid artifact runs and records selection notes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-compare-artifacts-test-"))
  try {
    const baseline = path.join(root, "baseline")
    const candidate = path.join(root, "candidate")
    await writeRun(baseline, "old", run({ id: "old", status: "failed", startedAt: "2026-01-01T00:00:00.000Z" }))
    await writeRun(baseline, "new", run({ id: "new", status: "passed", startedAt: "2026-01-02T00:00:00.000Z" }))
    await writeRun(candidate, "candidate", run({ id: "candidate", status: "passed", startedAt: "2026-01-03T00:00:00.000Z" }))

    const comparison = await compareRunArtifacts(baseline, candidate)

    expect(comparison.baseline.id).toBe("new")
    expect(comparison.direction).toBe("unchanged")
    expect(comparison.notes).toContain("Baseline uses newest of 2 runs: new")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("ignores artifact runs with unparseable start times when selecting the newest run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-compare-invalid-time-test-"))
  try {
    const baseline = path.join(root, "baseline")
    const candidate = path.join(root, "candidate")
    const invalid = path.join(baseline, "invalid")
    await mkdir(invalid, { recursive: true })
    await writeFile(
      path.join(invalid, "run.json"),
      JSON.stringify({
        id: "invalid",
        workflow: "demo",
        task: "add validation",
        status: "passed",
        startedAt: "zzzz",
        stages: [{ id: "implement", status: "passed", attempts: [{}] }],
      }),
    )
    await writeRun(baseline, "valid", run({ id: "valid", startedAt: "2026-01-01T00:00:00.000Z" }))
    await writeRun(candidate, "candidate", run({ id: "candidate", startedAt: "2026-01-02T00:00:00.000Z" }))

    const comparison = await compareRunArtifacts(baseline, candidate)

    expect(comparison.baseline.id).toBe("valid")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("fails clearly when a comparison side has no valid runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-compare-empty-test-"))
  try {
    const baseline = path.join(root, "baseline")
    const candidate = path.join(root, "candidate")
    await mkdir(path.join(baseline, "broken"), { recursive: true })
    await writeFile(path.join(baseline, "broken", "run.json"), "not json")
    await writeRun(candidate, "candidate", run({ id: "candidate" }))

    await expect(compareRunArtifacts(baseline, candidate)).rejects.toThrow("No valid baseline harness runs found")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("renders escaped markdown comparison details", () => {
  const comparison = compareRunSummaries(
    run({
      id: "baseline",
      workflow: "demo|unsafe",
      status: "passed",
      durationMs: 1_000,
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    }),
    run({
      id: "candidate",
      workflow: "demo|unsafe",
      status: "passed",
      durationMs: 500,
      stages: [stage("implement", "passed", 1, 0.005, 50)],
    }),
  )

  const markdown = renderComparisonMarkdown(comparison)

  expect(markdown).toContain("# OpenCodex Harness comparison")
  expect(markdown).toContain("- Result: **improved**")
  expect(markdown).toContain("| Duration | 1.0s | 500ms | -500ms | improved |")
  expect(markdown).toContain("Stage implement cost")
  expect(markdown).not.toContain("\u001b")
})

test("escapes untrusted artifact content in html comparison", () => {
  const comparison = compareRunSummaries(
    run({ id: 'baseline<script>alert("x")</script>', status: "passed" }),
    run({ id: "candidate", status: "passed" }),
  )

  const html = renderComparisonHtml(comparison)

  expect(html).not.toContain('<script>alert("x")</script>')
  expect(html).toContain("baseline&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;")
  expect(html).toContain("OpenCodex Harness comparison")
})

test("rejects another option as a missing compare output value", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      path.resolve(import.meta.dir, "../src/cli.ts"),
      "compare",
      "baseline",
      "candidate",
      "--output",
      "--fail-on-regression",
    ],
    {
      cwd: path.resolve(import.meta.dir, ".."),
      stdout: "ignore",
      stderr: "pipe",
    },
  )

  expect(await child.exited).toBe(1)
  expect(await new Response(child.stderr).text()).toContain("Missing value for --output")
})

function expectRegressions(comparison: ReturnType<typeof compareRunSummaries>, expected: string[]) {
  expect(comparison.regressions).toEqual(expected)
  expect(JSON.parse(renderRunComparison(comparison, "json")).regressions).toEqual(expected)
  const markdown = renderRunComparison(comparison, "markdown")
  const html = renderRunComparison(comparison, "html")
  expect(markdown).toContain(`## Regressions\n\n- ${expected.join("\n- ")}\n\n`)
  expect(markdown.indexOf("## Regressions")).toBeLessThan(markdown.indexOf("| Metric |"))
  expect(html).toContain(`<h2>Regressions</h2><ul><li>${expected.join("</li><li>")}</li></ul>`)
  expect(html.indexOf("<h2>Regressions")).toBeLessThan(html.indexOf("<h2>Metrics"))
}

async function writeRun(root: string, directory: string, report: RunSummary) {
  const runDirectory = path.join(root, directory)
  await mkdir(path.join(runDirectory, "stages"), { recursive: true })
  await writeFile(path.join(runDirectory, "workflow.json"), "{}")
  await writeFile(path.join(runDirectory, "run.json"), JSON.stringify(report))
}

function run(input: {
  readonly id: string
  readonly workflow?: string
  readonly status?: "passed" | "failed"
  readonly startedAt?: string
  readonly durationMs?: number
  readonly cost?: number
  readonly tokens?: ReturnType<typeof usage>
  readonly stages?: ReadonlyArray<RunStageSummary>
}): RunSummary {
  const startedAt = input.startedAt ?? "2026-01-01T00:00:00.000Z"
  const durationMs = input.durationMs ?? 1_000
  return {
    id: input.id,
    workflow: input.workflow ?? "demo",
    task: "add validation",
    status: input.status ?? "passed",
    startedAt,
    completedAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
    durationMs,
    attempts: (input.stages ?? [stage("implement", "passed", 1, 0.01, 100)]).reduce((sum, stage) => sum + stage.attempts, 0),
    stages: input.stages ?? [stage("implement", "passed", 1, 0.01, 100)],
    ...(input.cost !== undefined ? { cost: input.cost } : {}),
    ...(input.tokens ? { tokens: input.tokens } : {}),
    runDirectory: `/tmp/${input.id}`,
  }
}

function usage(total: number) {
  return {
    input: total,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  }
}

function stage(id: string, status: RunStageSummary["status"], attempts: number, cost: number, tokens: number): RunStageSummary {
  return {
    id,
    status,
    attempts,
    cost,
    tokens: usage(tokens),
  }
}
