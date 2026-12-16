import { expect, test } from "bun:test"
import path from "node:path"

test("rejects another option as a missing run or report option value", async () => {
  const cwd = path.resolve(import.meta.dir, "..")
  const cli = path.resolve(import.meta.dir, "../src/cli.ts")
  const runProcess = Bun.spawn([process.execPath, cli, "run", "missing.json", "--task", "--directory"], {
    cwd,
    stdout: "ignore",
    stderr: "pipe",
  })
  const reportProcess = Bun.spawn([process.execPath, cli, "report", "--output", "--format", "html"], {
    cwd,
    stdout: "ignore",
    stderr: "pipe",
  })
  const dashTaskProcess = Bun.spawn([process.execPath, cli, "run", "missing.json", "--task", "- bullet"], {
    cwd,
    stdout: "ignore",
    stderr: "pipe",
  })
  const dashOutputProcess = Bun.spawn([process.execPath, cli, "report", "--output", "-report.md"], {
    cwd,
    stdout: "ignore",
    stderr: "pipe",
  })
  const [runResult, reportResult, dashTaskResult, dashOutputResult] = await Promise.all([
    runProcess.exited.then(async (exitCode) => ({ exitCode, stderr: await new Response(runProcess.stderr).text() })),
    reportProcess.exited.then(async (exitCode) => ({ exitCode, stderr: await new Response(reportProcess.stderr).text() })),
    dashTaskProcess.exited.then(async (exitCode) => ({
      exitCode,
      stderr: await new Response(dashTaskProcess.stderr).text(),
    })),
    dashOutputProcess.exited.then(async (exitCode) => ({
      exitCode,
      stderr: await new Response(dashOutputProcess.stderr).text(),
    })),
  ])

  expect(runResult.exitCode).toBe(1)
  expect(runResult.stderr).toContain("Missing value for --task")
  expect(reportResult.exitCode).toBe(1)
  expect(reportResult.stderr).toContain("Missing value for --output")
  expect(dashTaskResult.exitCode).toBe(1)
  expect(dashTaskResult.stderr).not.toContain("Missing value for --task")
  expect(dashOutputResult.exitCode).toBe(1)
  expect(dashOutputResult.stderr).not.toContain("Missing value for --output")
})
