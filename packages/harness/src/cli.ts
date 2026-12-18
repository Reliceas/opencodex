#!/usr/bin/env bun

import { writeFile } from "node:fs/promises"
import path from "node:path"
import { cleanRunArtifacts, parseCleanupDuration, renderArtifactCleanupResult } from "./clean"
import { compareRunArtifacts, renderRunComparison } from "./compare"
import { parseModelReference } from "./model"
import { resumeRun, runWorkflow } from "./run"
import { renderArtifactScan, scanRunArtifacts } from "./summary"
import { loadWorkflow } from "./workflow"

const args = process.argv.slice(2)
const command = args[0]

try {
  if (command === "validate") {
    const file = args[1]
    if (!file) throw new Error("Usage: opencode-harness validate <workflow-file>")
    const workflow = await loadWorkflow(path.resolve(file))
    console.log(`valid: ${workflow.name} (${workflow.stages.length} stages)`)
  } else if (command === "run") {
    const file = args[1]
    if (!file)
      throw new Error(
        "Usage: opencode-harness run <workflow-file> --task <task> [--directory <dir>] [--artifacts <dir>]",
      )
    const options = parseRunOptions(args.slice(2))
    const report = await runWorkflow({
      workflow: path.resolve(file),
      task: options.task,
      directory: options.directory,
      artifacts: options.artifacts,
      model: options.model,
    })
    console.log(`${report.status}: ${path.join(report.runDirectory, "run.json")}`)
    if (report.status !== "passed") process.exitCode = 1
  } else if (command === "resume") {
    const directory = args[1]
    if (!directory) throw new Error("Usage: opencode-harness resume <incomplete-run-directory>")
    const report = await resumeRun(path.resolve(directory))
    console.log(`${report.status}: ${path.join(report.runDirectory, "run.json")}`)
    if (report.status !== "passed") process.exitCode = 1
  } else if (command === "report") {
    const options = parseReportOptions(args.slice(1))
    const scan = await scanRunArtifacts(options.directory)
    const rendered = renderArtifactScan(scan, options.format)
    if (options.output) {
      const output = path.resolve(options.output)
      await writeFile(output, rendered)
      console.log(`report: ${output}`)
    } else {
      process.stdout.write(rendered)
    }
  } else if (command === "clean") {
    const options = parseCleanOptions(args.slice(1))
    const result = await cleanRunArtifacts({
      directory: options.directory,
      keep: options.keep,
      olderThanMs: options.olderThan === undefined ? undefined : parseCleanupDuration(options.olderThan),
      dryRun: options.dryRun,
    })
    process.stdout.write(renderArtifactCleanupResult(result, options.format))
  } else if (command === "compare") {
    const options = parseCompareOptions(args.slice(1))
    const comparison = await compareRunArtifacts(path.resolve(options.baseline), path.resolve(options.candidate))
    const rendered = renderRunComparison(comparison, options.format)
    if (options.output) {
      const output = path.resolve(options.output)
      await writeFile(output, rendered)
      console.log(`comparison: ${output}`)
    } else {
      process.stdout.write(rendered)
    }
    if (options.failOnRegression && comparison.regressions.length > 0) process.exitCode = 1
  } else {
    console.log(`opencode-harness

Usage:
  opencode-harness validate <workflow-file>
  opencode-harness run <workflow-file> --task <task> [--directory <dir>] [--artifacts <dir>] [--model provider/model#variant]
  opencode-harness resume <incomplete-run-directory>
  opencode-harness report [artifacts-dir] [--format markdown|json|html] [--output file]
  opencode-harness clean [artifacts-dir] [--keep count] [--older-than 30d] [--dry-run] [--format text|json]
  opencode-harness compare <baseline-artifacts> <candidate-artifacts> [--format markdown|json|html] [--output file] [--fail-on-regression]

Example:
  bun run packages/harness/src/cli.ts run packages/harness/examples/autonomous-feature.json --task "add a small cli utility" --directory .`)
    if (command !== undefined && command !== "--help" && command !== "-h") process.exitCode = 1
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

function parseRunOptions(args: ReadonlyArray<string>) {
  const values: { task?: string; directory?: string; artifacts?: string; model?: string } = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (value === undefined || ["--task", "--directory", "--artifacts", "--model"].includes(value)) {
      throw new Error(`Missing value for ${key}`)
    }
    if (key === "--task") values.task = value
    else if (key === "--directory") values.directory = value
    else if (key === "--artifacts") values.artifacts = value
    else if (key === "--model") values.model = value
    else throw new Error(`Unknown option: ${key}`)
  }
  if (!values.task) throw new Error("Missing required --task")
  return {
    task: values.task,
    directory: values.directory,
    artifacts: values.artifacts,
    model: values.model ? parseModelReference(values.model) : undefined,
  }
}

function parseCleanOptions(args: ReadonlyArray<string>) {
  const values: { directory?: string; keep?: number; olderThan?: string; dryRun: boolean; format: "text" | "json" } = {
    dryRun: false,
    format: "text",
  }
  for (let index = 0; index < args.length; index++) {
    const key = args[index]
    if (key === "--dry-run") {
      values.dryRun = true
      continue
    }
    if (key === "--keep" || key === "--older-than" || key === "--format") {
      const value = args[index + 1]
      if (value === undefined || ["--keep", "--older-than", "--dry-run", "--format"].includes(value)) {
        throw new Error(`Missing value for ${key}`)
      }
      if (key === "--keep") {
        const keep = Number(value)
        if (value.trim() === "" || !Number.isInteger(keep) || keep < 0) {
          throw new Error("--keep must be a non-negative integer")
        }
        values.keep = keep
      } else if (key === "--older-than") values.olderThan = value
      else if (value === "text" || value === "json") values.format = value
      else throw new Error(`Unknown cleanup format: ${value}`)
      index += 1
      continue
    }
    if (key.startsWith("-")) throw new Error(`Unknown option: ${key}`)
    if (values.directory !== undefined) throw new Error(`Unexpected argument: ${key}`)
    values.directory = key
  }
  return values
}

function parseCompareOptions(args: ReadonlyArray<string>) {
  const values: {
    baseline?: string
    candidate?: string
    format: "markdown" | "json" | "html"
    output?: string
    failOnRegression: boolean
  } = { format: "markdown", failOnRegression: false }
  for (let index = 0; index < args.length; index++) {
    const key = args[index]
    if (key === "--fail-on-regression") {
      values.failOnRegression = true
      continue
    }
    if (key === "--format" || key === "--output") {
      const value = args[index + 1]
      if (value === undefined || ["--format", "--output", "--fail-on-regression"].includes(value)) {
        throw new Error(`Missing value for ${key}`)
      }
      if (key === "--output") values.output = value
      else if (value === "markdown" || value === "json" || value === "html") values.format = value
      else throw new Error(`Unknown comparison format: ${value}`)
      index += 1
      continue
    }
    if (key.startsWith("-")) throw new Error(`Unknown option: ${key}`)
    if (values.baseline === undefined) {
      values.baseline = key
      continue
    }
    if (values.candidate === undefined) {
      values.candidate = key
      continue
    }
    throw new Error(`Unexpected argument: ${key}`)
  }
  if (!values.baseline || !values.candidate) {
    throw new Error(
      "Usage: opencode-harness compare <baseline-artifacts> <candidate-artifacts> [--format markdown|json|html] [--output file] [--fail-on-regression]",
    )
  }
  return {
    baseline: values.baseline,
    candidate: values.candidate,
    format: values.format,
    output: values.output,
    failOnRegression: values.failOnRegression,
  }
}

function parseReportOptions(args: ReadonlyArray<string>) {
  const values: { directory?: string; format: "markdown" | "json" | "html"; output?: string } = { format: "markdown" }
  for (let index = 0; index < args.length; index++) {
    const key = args[index]
    if (key === "--format" || key === "--output") {
      const value = args[index + 1]
      if (value === undefined || ["--format", "--output"].includes(value)) {
        throw new Error(`Missing value for ${key}`)
      }
      if (key === "--output") values.output = value
      else if (value === "markdown" || value === "json" || value === "html") values.format = value
      else throw new Error(`Unknown report format: ${value}`)
      index += 1
      continue
    }
    if (key.startsWith("-")) throw new Error(`Unknown option: ${key}`)
    if (values.directory !== undefined) throw new Error(`Unexpected argument: ${key}`)
    values.directory = key
  }
  return values
}
