import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { cleanRunArtifacts, parseCleanupDuration, renderArtifactCleanup } from "../src/clean"

test("keeps the newest runs and removes only valid completed runs outside the retention count", async () => {
  const root = await artifactRoot()
  try {
    await writeRun(root, "newest", "2026-01-04T00:00:00.000Z")
    await writeRun(root, "second", "2026-01-03T00:00:00.000Z")
    await writeRun(root, "third", "2026-01-02T00:00:00.000Z")
    await writeRun(root, "oldest", "2026-01-01T00:00:00.000Z")
    await mkdir(path.join(root, "incomplete"), { recursive: true })
    await writeFile(path.join(root, "incomplete", "run.json"), "not json")

    const result = await cleanRunArtifacts({ directory: root, keep: 2 })

    expect(result.candidates.map((run) => run.id)).toEqual(["third", "oldest"])
    expect(result.kept.map((run) => run.id)).toEqual(["newest", "second"])
    expect(result.invalid).toEqual([path.join(root, "incomplete")])
    expect(await exists(path.join(root, "newest"))).toBe(true)
    expect(await exists(path.join(root, "second"))).toBe(true)
    expect(await exists(path.join(root, "third"))).toBe(false)
    expect(await exists(path.join(root, "oldest"))).toBe(false)
    expect(await exists(path.join(root, "incomplete"))).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("uses completion age without deleting newer runs outside the retention count", async () => {
  const root = await artifactRoot()
  try {
    await writeRun(root, "kept", "2026-01-31T00:00:00.000Z")
    await writeRun(root, "recent", "2026-01-30T00:00:00.000Z")
    await writeRun(root, "old", "2026-01-01T00:00:00.000Z")

    const result = await cleanRunArtifacts({
      directory: root,
      keep: 1,
      olderThanMs: 7 * 86_400_000,
      now: Date.parse("2026-02-01T00:00:00.000Z"),
    })

    expect(result.candidates.map((run) => run.id)).toEqual(["old"])
    expect(result.kept.map((run) => run.id)).toEqual(["kept", "recent"])
    expect(await exists(path.join(root, "recent"))).toBe(true)
    expect(await exists(path.join(root, "old"))).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("refuses to clean a single run directory as an artifact root", async () => {
  const root = await artifactRoot()
  try {
    await writeRun(root, "run", "2026-01-01T00:00:00.000Z")
    const runDirectory = path.join(root, "run")
    await writeFile(path.join(runDirectory, "unrelated.txt"), "keep me")

    await expect(cleanRunArtifacts({ directory: runDirectory, keep: 0 })).rejects.toThrow("artifact root")
    expect(await exists(runDirectory)).toBe(true)
    expect(await exists(path.join(runDirectory, "unrelated.txt"))).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("dry run reports candidates without deleting them and keeps incomplete reports", async () => {
  const root = await artifactRoot()
  try {
    await writeRun(root, "newest", "2026-01-02T00:00:00.000Z")
    await writeRun(root, "old", "2026-01-01T00:00:00.000Z")
    await writeRun(root, "unfinished", "2026-01-01T00:00:00.000Z", { completedAt: undefined })

    const result = await cleanRunArtifacts({ directory: root, keep: 1, dryRun: true })
    const rendered = renderArtifactCleanup(result)

    expect(result.candidates.map((run) => run.id)).toEqual(["old"])
    expect(result.kept.map((run) => run.id)).toEqual(["newest", "unfinished"])
    expect(rendered).toContain("Would remove 1 harness run; kept 2.")
    expect(rendered).toContain("would remove: old")
    expect(await exists(path.join(root, "old"))).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("strips terminal controls from cleanup output", async () => {
  const root = await artifactRoot()
  try {
    await writeRun(root, "newest", "2026-01-02T00:00:00.000Z")
    await writeRun(root, "oldest", "2026-01-01T00:00:00.000Z")
    const reportPath = path.join(root, "oldest", "run.json")
    const report = JSON.parse(await Bun.file(reportPath).text())
    report.id = "old\u001b[31mred\u001b[0m"
    await writeFile(reportPath, JSON.stringify(report))

    const rendered = renderArtifactCleanup(await cleanRunArtifacts({ directory: root, keep: 1, dryRun: true }))

    expect(rendered).toContain("would remove: oldred")
    expect(rendered).not.toContain("\u001b")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("parses cleanup durations and rejects invalid values", () => {
  expect(parseCleanupDuration("250ms")).toBe(250)
  expect(parseCleanupDuration("30s")).toBe(30_000)
  expect(parseCleanupDuration("30m")).toBe(1_800_000)
  expect(parseCleanupDuration("12h")).toBe(43_200_000)
  expect(parseCleanupDuration("7d")).toBe(604_800_000)
  expect(() => parseCleanupDuration("soon")).toThrow("Invalid duration")
})

async function artifactRoot() {
  return mkdtemp(path.join(os.tmpdir(), "opencode-harness-clean-test-"))
}

async function writeRun(
  root: string,
  directory: string,
  startedAt: string,
  override: { readonly completedAt?: string } = {},
) {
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
      completedAt: "completedAt" in override ? override.completedAt : startedAt,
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
