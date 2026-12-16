import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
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

test("rejects a blank clean retention count", async () => {
  const cli = path.resolve(import.meta.dir, "../src/cli.ts")
  const spawned = Bun.spawn([process.execPath, cli, "clean", "--keep", ""], {
    stdout: "ignore",
    stderr: "pipe",
  })

  expect(await spawned.exited).toBe(1)
  expect(await new Response(spawned.stderr).text()).toContain("--keep must be a non-negative integer")
})

test("cleans artifact runs through the standalone CLI", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-clean-cli-test-"))
  const cli = path.resolve(import.meta.dir, "../src/cli.ts")
  try {
    await writeRun(root, "newest", "2026-01-02T00:00:00.000Z")
    await writeRun(root, "oldest", "2026-01-01T00:00:00.000Z")

    const dry = Bun.spawn([process.execPath, cli, "clean", root, "--keep", "1", "--dry-run", "--format", "json"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await dry.exited).toBe(0)
    const plan: unknown = JSON.parse(await new Response(dry.stdout).text())
    expect(plan).toMatchObject({ dryRun: true, keep: 1, candidates: [{ id: "oldest" }] })
    expect(await exists(path.join(root, "oldest"))).toBe(true)

    const clean = Bun.spawn([process.execPath, cli, "clean", root, "--keep", "1"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await clean.exited).toBe(0)
    expect(await new Response(clean.stdout).text()).toContain("Removed 1 harness run; kept 1.")
    expect(await exists(path.join(root, "newest"))).toBe(true)
    expect(await exists(path.join(root, "oldest"))).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function writeRun(root: string, directory: string, startedAt: string) {
  const runDirectory = path.join(root, directory)
  await mkdir(path.join(runDirectory, "stages"), { recursive: true })
  await writeFile(path.join(runDirectory, "workflow.json"), "{}")
  await writeFile(
    path.join(runDirectory, "run.json"),
    JSON.stringify({
      id: directory,
      workflow: "demo",
      task: "cleanup",
      status: "passed",
      startedAt,
      completedAt: startedAt,
      stages: [{ id: "implement", status: "passed", attempts: [{ index: 1 }] }],
    }),
  )
}

async function exists(target: string) {
  return stat(target).then(
    () => true,
    () => false,
  )
}
