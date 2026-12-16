import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { renderArtifactHtml, scanRunArtifacts } from "../src/summary"

const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-dashboard-demo-"))
const artifacts = path.join(root, "artifacts")
await mkdir(artifacts, { recursive: true })

async function copyDemoRun(script: string, prefix: string) {
  const demo = Bun.spawn([process.execPath, path.join(import.meta.dir, script)], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(demo.stdout).text(),
    new Response(demo.stderr).text(),
    demo.exited,
  ])
  if (exitCode !== 0) throw new Error(`${script} failed with exit code ${exitCode}:\n${stderr}`)
  const runDirectory = /^run directory: (.+)$/m.exec(stdout)?.[1]
  if (!runDirectory) throw new Error(`${script} did not print a run directory`)
  const destination = path.join(artifacts, `${prefix}-${path.basename(runDirectory)}`)
  await cp(runDirectory, destination, { recursive: true })
  const reportFile = path.join(destination, "run.json")
  const report: unknown = JSON.parse(await readFile(reportFile, "utf8"))
  await writeFile(reportFile, `${JSON.stringify(moveArtifactReferences(report, runDirectory, destination), null, 2)}\n`)
}

function moveArtifactReferences(input: unknown, source: string, destination: string): unknown {
  if (typeof input === "string") {
    return input.startsWith(source) ? `${destination}${input.slice(source.length)}` : input
  }
  if (Array.isArray(input)) return input.map((value) => moveArtifactReferences(value, source, destination))
  if (typeof input === "object" && input !== null) {
    return Object.fromEntries(
      Object.entries(input).map(([key, value]) => [key, moveArtifactReferences(value, source, destination)]),
    )
  }
  return input
}

await copyDemoRun("self-healing-demo.ts", "self-healing")
await copyDemoRun("review-loop-demo.ts", "review-loop")

const scan = await scanRunArtifacts(artifacts)
const dashboard = path.join(root, "harness-dashboard.html")
await Bun.write(dashboard, renderArtifactHtml(scan))

console.log(`runs: ${scan.runs.length}`)
console.log(`artifact root: ${artifacts}`)
console.log(`html dashboard: ${dashboard}`)
