import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"

test("published package includes the source files referenced by exports and bin", async () => {
  const packageDirectory = path.resolve(import.meta.dir, "..")
  const packed = Bun.spawn([process.execPath, "pm", "pack", "--dry-run"], {
    cwd: packageDirectory,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(packed.stdout).text(),
    new Response(packed.stderr).text(),
    packed.exited,
  ])

  expect(stderr).toBe("")
  expect(exitCode).toBe(0)
  const files = new Set(
    [...stdout.matchAll(/^packed\s+\S+\s+(src\S+)$/gm)].map((match) => match[1].replaceAll("\\", "/")),
  )
  const sources = (await readdir(path.join(packageDirectory, "src"), { recursive: true }))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `src/${file.replaceAll("\\", "/")}`)
  expect(sources.filter((file) => !files.has(file))).toEqual([])
})
