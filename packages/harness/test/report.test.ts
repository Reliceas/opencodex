import { expect, test } from "bun:test"
import { renderReportMarkdown } from "../src/report"
import type { GateResult, RunReport } from "../src/run"

const report: RunReport = {
  id: "run",
  workflow: "checks",
  task: "verify",
  directory: ".",
  runDirectory: "artifacts",
  startedAt: "2026-01-01T00:00:00Z",
  status: "failed",
  stages: [],
  gates: [],
}
const gate: GateResult = {
  command: "bun test",
  cwd: ".",
  status: "failed",
  optional: false,
  stdout: "",
  stderr: "",
  durationMs: 200,
}

function failures(run: RunReport) {
  return renderReportMarkdown(run).split("## Failed gates\n")[1] ?? ""
}

test("required workflow gate shows the exit code and bounded tails of both streams", () => {
  const stdout = `start of log${"x".repeat(2_000_000)}\nfailed assertion`
  const text = failures({ ...report, gates: [{ ...gate, exitCode: 2, stdout, stderr: "stack trace" }] })
  expect(text).toContain("workflow")
  expect(text).toContain("bun test")
  expect(text).toContain("required")
  expect(text).toContain("exit 2")
  expect(text).toContain("failed assertion")
  expect(text).toContain("stack trace")
  expect(text).not.toContain("start of log")
  expect(text.length).toBeLessThan(5000)
})

test("timeout takes precedence over a termination exit code", () => {
  const text = failures({ ...report, gates: [{ ...gate, status: "timed-out", exitCode: 137 }] })
  expect(text).toContain("timed out")
  expect(text).not.toContain("exit 137")
})

test("optional failures remain visible on passing runs", () => {
  const text = failures({ ...report, status: "passed", gates: [{ ...gate, optional: true, error: "missing tool" }] })
  expect(text).toContain("optional")
  expect(text).toContain("missing tool")
})

test("marks an interrupted run separately from its failed status", () => {
  expect(renderReportMarkdown({ ...report, interrupted: true, error: "Workflow interrupted" })).toContain(
    "- Interrupted: yes",
  )
})

test("only the failed attempt appears after a successful retry", () => {
  const passed: GateResult = { ...gate, status: "passed", stdout: "retry succeeded" }
  const attempt = { startedAt: report.startedAt, output: "" }
  const attempts = [
    { ...attempt, index: 1, gates: [{ ...gate, stdout: "first failure" }] },
    { ...attempt, index: 2, gates: [passed] },
  ]
  const text = failures({
    ...report,
    status: "passed",
    stages: [{ id: "build", agent: "builder", status: "passed", output: "", gates: [passed], attempts }],
  })
  expect(text).toContain("stage:build#1")
  expect(text).toContain("first failure")
  expect(text).not.toContain("stage:build#2")
  expect(text).not.toContain("retry succeeded")
})

test("diagnostics strip terminal controls and keep Markdown inside the log", () => {
  const error = "\x1b[31mread failed\x1b[0m\x07"
  const stdout = "\x1b[32mline one\x1b[0m\r\n```\n## log heading\x00\u202e"
  const text = failures({ ...report, gates: [{ ...gate, error, stdout }] })
  expect(text).toContain("read failed")
  expect(text).toContain("line one")
  expect(text).not.toMatch(/[\x00\x07\x1b\r\u202e]|\[31m|\[32m/)
  expect(text).not.toContain("\n## log heading")
})

test("gate scopes and commands render literally in the table and failure heading", () => {
  const command = "echo `x` *a* _b_ | <tag>\n[c] ~d~ \\file"
  const escaped = "echo \\`x\\` \\*a\\* \\_b\\_ \\| \\<tag\\> \\[c\\] \\~d\\~ \\\\file"
  const gates = [{ ...gate, command, exitCode: 1 }]
  const attempts = [{ index: 1, startedAt: report.startedAt, output: "", gates }]
  const lines = renderReportMarkdown({
    ...report,
    stages: [{ id: "unit_test", agent: "builder", status: "failed", output: "", gates, attempts }],
  }).split("\n")
  expect(lines).toContain(`| stage:unit\\_test#1 | ${escaped} | failed | 1 |`)
  expect(lines).toContain(`### stage:unit\\_test#1: ${escaped}`)
})

test("passed gates omit the failure section", () => {
  const text = renderReportMarkdown({ ...report, status: "passed", gates: [{ ...gate, status: "passed" }] })
  expect(text).not.toContain("## Failed gates")
})
