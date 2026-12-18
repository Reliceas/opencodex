import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runInNewContext } from "node:vm"
import { renderArtifactHtml, renderArtifactMarkdown, scanRunArtifacts } from "../src/summary"

test("scans harness artifacts newest first and ignores invalid runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-test-"))
  try {
    await writeRun(root, "old", {
      id: "old",
      workflow: "self-healing-demo",
      task: "add validation",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:02.500Z",
      cost: 0.01,
      tokens: usage(100),
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })
    await writeRun(root, "new", {
      id: "new",
      workflow: "review-loop-demo",
      task: "add validation | keep it safe",
      status: "failed",
      startedAt: "2026-01-02T00:00:00.000Z",
      completedAt: "2026-01-02T00:00:04.000Z",
      cost: 0.02,
      tokens: usage(200),
      stages: [stage("implement", "passed", 2, 0.015, 150), stage("review", "failed", 1, 0.005, 50)],
    })
    await mkdir(path.join(root, "broken"), { recursive: true })
    await writeFile(path.join(root, "broken", "run.json"), "not json")

    const scan = await scanRunArtifacts(root)

    expect(scan.runs.map((run) => run.id)).toEqual(["new", "old"])
    expect(scan.invalid).toHaveLength(1)
    expect(scan.runs[0]?.attempts).toBe(3)
    expect(scan.runs[0]?.durationMs).toBe(4_000)
    expect(scan.runs[0]?.stages.map((item) => [item.id, item.attempts])).toEqual([
      ["implement", 2],
      ["review", 1],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("orders runs by timestamp rather than lexicographic offset text", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-order-test-"))
  try {
    await writeRun(root, "offset", {
      id: "offset",
      workflow: "demo",
      task: "add validation",
      status: "passed",
      startedAt: "2026-01-01T02:00:00.000+02:00",
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })
    await writeRun(root, "utc", {
      id: "utc",
      workflow: "demo",
      task: "add validation",
      status: "passed",
      startedAt: "2026-01-01T01:00:00.000Z",
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })

    const scan = await scanRunArtifacts(root)

    expect(scan.runs.map((run) => run.id)).toEqual(["utc", "offset"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("renders aggregate markdown and escapes table content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-markdown-test-"))
  try {
    await writeRun(root, "run", {
      id: "run",
      workflow: "demo",
      task: "add validation | keep it safe\r\nwith windows lines",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:02.500Z",
      cost: 0.01,
      tokens: usage(100),
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })

    const markdown = renderArtifactMarkdown(await scanRunArtifacts(root))

    expect(markdown).toContain("1 passed, 0 failed, 100% pass rate")
    expect(markdown).toContain("$0.0100")
    expect(markdown).toContain("100 tokens")
    expect(markdown).toContain("add validation \\| keep it safe with windows lines")
    expect(markdown).toContain("2.5s")
    expect(markdown).toContain("## Workflow reliability")
    expect(markdown).toContain("| demo | 1 | 1 | 0 | 100% | 1 | $0.0100 | 100 |")
    expect(markdown).toContain("## Stage outcomes")
    expect(markdown).toContain("| demo | implement | passed | 1 | $0.0100 | 100 | run |")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("strips terminal controls from markdown output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-terminal-test-"))
  try {
    await writeRun(root, "run", {
      id: "run",
      workflow: "demo",
      task: "add \u001b[31mred\u001b[0m \u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })

    const markdown = renderArtifactMarkdown(await scanRunArtifacts(root))

    expect(markdown).not.toContain("\u001b")
    expect(markdown).not.toContain("evil.example")
    expect(markdown).toContain("add red link")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("preserves meaningful whitespace and unicode joiners in markdown output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-unicode-test-"))
  try {
    await writeRun(root, "run", {
      id: "run",
      workflow: "demo",
      task: "add\tvalidation with joiner:\u200d",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })

    const markdown = renderArtifactMarkdown(await scanRunArtifacts(root))

    expect(markdown).toContain("add validation with joiner:\u200d")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("escapes untrusted workflow content in html dashboards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-html-test-"))
  try {
    await writeRun(root, "run", {
      id: "run",
      workflow: "demo",
      task: 'add \u001b]8;;https://evil.example\u0007<script>alert("x")</script>\u001b]8;;\u0007',
      status: "failed",
      startedAt: "2026-01-01T00:00:00.000Z",
      cost: 0.01,
      tokens: usage(100),
      stages: [stage("implement", "failed", 1, 0.01, 100)],
    })

    const html = renderArtifactHtml(await scanRunArtifacts(root))

    expect(html).not.toContain('<script>alert("x")</script>')
    expect(html).not.toContain("evil.example")
    expect(html).not.toContain("\u001b")
    expect(html).toContain("add &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;")
    expect(html).toContain("OpenCodex Harness dashboard")
    expect(html).toContain("0%")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test("reports gate recovery from attempts without counting the final stage snapshot twice", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness-gates-"))
  try {
    const check = { command: "check <api> | lint", optional: false, status: "passed", stdout: "private log" }
    const failed = { ...check, status: "failed" }
    await writeRun(root, "demo", {
      workflow: "build",
      task: "validate",
      startedAt: "2026-01-01T00:00:00Z",
      status: "passed",
      stages: [{
        id: "implement",
        status: "passed",
        gates: [check, check],
        attempts: [
          { index: 1, gates: [failed, check] },
          { index: 2, gates: [] },
          { index: 3, gates: [check, check] },
        ],
      }],
      gates: [{ ...check, status: "timed-out", optional: true }],
    })
    const scan = await scanRunArtifacts(root)
    expect(scan.runs[0]?.gateHistory?.map((gate) => gate.outcome)).toEqual(["recovered", "passed", "unresolved"])
    expect(JSON.stringify(scan)).not.toContain("private log")
    const markdown = renderArtifactMarkdown(scan)
    expect(markdown).toContain("#1 failed → #3 passed")
    expect(markdown).toContain("check <api> \\| lint")
    expect(markdown).toContain("optional | timed-out | unresolved")
    const html = renderArtifactHtml(scan)
    expect(html).toContain("check &lt;api&gt; | lint")
    expect(html).toContain("#1 failed → #3 passed")
    const page = dashboard(html)
    expect(page.gates?.rows).toHaveLength(3)
    page.outcome.value = "failed"
    page.outcome.onchange()
    expect(page.gates?.rows.every((row) => row.hidden)).toBe(true)
    page.reset.onclick()
    expect(page.gates?.rows.every((row) => !row.hidden)).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a later failure or an attempt that skips checks cannot count as a recovery", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness-recheck-"))
  try {
    const gate = { command: "test", status: "passed", optional: false }
    await writeRun(root, "demo", {
      workflow: "build",
      task: "validate",
      startedAt: "2026-01-01T00:00:00Z",
      status: "failed",
      stages: [{
        id: "repair",
        status: "failed",
        attempts: [
          { gates: [{ ...gate, status: "failed" }, gate] },
          { gates: [gate, { ...gate, status: "interrupted" }] },
          { gates: [] },
        ],
      }],
    })
    const scan = await scanRunArtifacts(root)
    expect(scan.runs[0]?.gateHistory?.map((gate) => gate.outcome)).toEqual(["not-rechecked", "unresolved"])
    expect(renderArtifactMarkdown(scan)).toContain("#1 passed → #2 interrupted")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("preserves interrupted state and reason in run summaries and dashboards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "harness-interrupted-summary-"))
  try {
    await writeRun(root, "stopped", {
      workflow: "build",
      task: "validate",
      startedAt: "2026-01-01T00:00:00Z",
      status: "failed",
      interrupted: true,
      error: "Workflow interrupted: timed out after 20ms",
      stages: [],
    })

    const scan = await scanRunArtifacts(root)
    expect(scan.runs[0]).toMatchObject({
      status: "failed",
      interrupted: true,
      error: "Workflow interrupted: timed out after 20ms",
    })
    expect(renderArtifactMarkdown(scan)).toContain("Workflow interrupted: timed out after 20ms")
    expect(renderArtifactHtml(scan)).toContain("Workflow interrupted: timed out after 20ms")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("filters runs and their stages by workflow and run status together", () => {
  const page = dashboard()
  expect(page.count.textContent).toBe("3 of 3 runs")
  page.workflow.value = "build"
  page.workflow.onchange()
  expect(page.count.textContent).toBe("2 of 3 runs")
  page.outcome.value = "failed"
  page.outcome.onchange()
  expect(page.count.textContent).toBe("1 of 3 runs")
  expect(page.rows.map((row) => row.hidden)).toEqual([true, false, true, true, false, true])
})

test("shows an empty state when no run matches", () => {
  const page = dashboard()
  page.workflow.value = "review"
  page.outcome.value = "passed"
  page.outcome.onchange()
  expect(page.count.textContent).toBe("0 of 3 runs")
  expect(page.rows.every((row) => row.hidden)).toBe(true)
  expect(page.empty.hidden).toBe(false)
  expect(page.html).toContain("No runs match")
})

test("reset clears both filters and restores all rows", () => {
  const page = dashboard()
  page.workflow.value = "review"
  page.outcome.value = "passed"
  page.workflow.onchange()
  expect(page.count.textContent).toBe("0 of 3 runs")
  page.reset.onclick()
  expect([page.workflow.value, page.outcome.value]).toEqual(["", ""])
  expect(page.count.textContent).toBe("3 of 3 runs")
  expect(page.rows.every((row) => !row.hidden)).toBe(true)
  expect(page.empty.hidden).toBe(true)
})

test("dashboard summarizes reliability by workflow", () => {
  const html = mixedRuns()

  expect(html).toContain("<h2>Workflow reliability</h2>")
  expect(html).toMatch(/<td>build<\/td>\s*<td>2<\/td>\s*<td>1<\/td>\s*<td>1<\/td>/)
  expect(html).toContain('style="width: 50%; background: #d29922"')
  expect(html).toContain('style="color: #d29922">50%')
  expect(html).toContain('style="color: #f85149">0%')
  expect(html).toMatch(/<td>review<\/td>\s*<td>1<\/td>\s*<td>0<\/td>\s*<td>1<\/td>/)
})

test("dashboard filters are self-contained and list each workflow once", () => {
  const html = mixedRuns()
  expect(html).not.toMatch(/https?:\/\//i)
  expect(html.match(/<option value="build">/g)).toHaveLength(1)
  expect(html).toContain('<option value="review">')
  expect(html).toContain('<option value="passed">')
  expect(html).toContain('<option value="failed">')
})

function mixedRuns() {
  const run = {
    workflow: "build",
    task: "validate",
    startedAt: "2026-01-01T00:00:00.000Z",
    attempts: 1,
    stages: [{ id: "check", status: "passed", attempts: 1 }],
    runDirectory: ".",
  } as const
  return renderArtifactHtml({
    directory: ".",
    invalid: [],
    runs: [
      { ...run, id: "a", status: "passed" },
      { ...run, id: "b", status: "failed" },
      { ...run, id: "c", workflow: "review", status: "failed" },
    ],
  })
}

function dashboard(html = mixedRuns()) {
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  if (!script) throw new Error("Missing inline dashboard script")
  // Bun has no browser DOM. Drive the emitted script with the rendered controls and rows.
  const controls = Object.fromEntries(
    Array.from(html.matchAll(/<[^>]+ id="([^"]+)"[^>]*>/g), (match) => {
      const body = match[0].startsWith("<tbody") ? html.slice(match.index).split("</tbody>")[0] : ""
      const rows = Array.from(body.matchAll(/<tr data-workflow="([^"]+)" data-status="([^"]+)"/g), (row) => ({
        dataset: { workflow: row[1], status: row[2] },
        hidden: false,
      }))
      const element = { value: "", textContent: "", hidden: match[0].includes("hidden"), rows, onchange() {}, onclick() {} }
      return [match[1], element] as const
    }),
  )
  runInNewContext(script, { document: { getElementById: (id: string) => controls[id] } })
  const { workflow, outcome, count, empty, reset, runs, stages } = controls
  return { workflow, outcome, count, empty, reset, html, gates: controls.gates, rows: [...runs.rows, ...stages.rows] }
}

test("accepts a single run directory as well as an artifact root", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-single-test-"))
  try {
    await writeRun(root, "run", {
      id: "run",
      workflow: "demo",
      task: "add validation",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })

    const scan = await scanRunArtifacts(path.join(root, "run"))

    expect(scan.runs.map((run) => run.id)).toEqual(["run"])
    expect(scan.invalid).toHaveLength(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("marks runs with malformed stages invalid instead of undercounting them", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-stage-invalid-test-"))
  try {
    await writeRun(root, "run", {
      id: "run",
      workflow: "demo",
      task: "add validation",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      stages: [{ id: "implement", attempts: [{ index: 1 }] }],
    })

    const scan = await scanRunArtifacts(root)

    expect(scan.runs).toHaveLength(0)
    expect(scan.invalid).toHaveLength(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("does not confuse a saved json report with a run artifact", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-collision-test-"))
  try {
    await writeRun(root, "child", {
      id: "child",
      workflow: "demo",
      task: "add validation",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      stages: [stage("implement", "passed", 1, 0.01, 100)],
    })
    await writeFile(path.join(root, "run.json"), JSON.stringify({ directory: root, runs: [], invalid: [] }))

    const scan = await scanRunArtifacts(root)

    expect(scan.runs.map((run) => run.id)).toEqual(["child"])
    expect(scan.invalid).toHaveLength(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("reports a malformed single run directory as invalid", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-malformed-test-"))
  try {
    const runDirectory = path.join(root, "run")
    await mkdir(path.join(runDirectory, "stages"), { recursive: true })
    await writeFile(path.join(runDirectory, "run.json"), "not json")

    const scan = await scanRunArtifacts(runDirectory)

    expect(scan.runs).toHaveLength(0)
    expect(scan.invalid).toEqual([runDirectory])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("reports invalid artifact counts when no valid runs exist", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-empty-invalid-test-"))
  try {
    await mkdir(path.join(root, "broken"), { recursive: true })
    await writeFile(path.join(root, "broken", "run.json"), "not json")

    const markdown = renderArtifactMarkdown(await scanRunArtifacts(root))

    expect(markdown).toContain("No valid harness runs found")
    expect(markdown).toContain("Ignored invalid artifact directories: 1")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("fails clearly when the artifact directory is missing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-summary-missing-test-"))
  try {
    const missing = path.join(root, "missing")
    await expect(scanRunArtifacts(missing)).rejects.toThrow("Harness artifacts directory does not exist")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function writeRun(root: string, directory: string, report: Record<string, unknown>) {
  const runDirectory = path.join(root, directory)
  await mkdir(path.join(runDirectory, "stages"), { recursive: true })
  await writeFile(path.join(runDirectory, "workflow.json"), "{}")
  await writeFile(path.join(runDirectory, "run.json"), JSON.stringify(report))
}

function usage(total: number) {
  return {
    input: total,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  }
}

function stage(id: string, status: string, attempts: number, cost: number, tokens: number) {
  return {
    id,
    status,
    attempts: Array.from({ length: attempts }, (_, index) => ({ index: index + 1 })),
    cost,
    tokens: usage(tokens),
  }
}
