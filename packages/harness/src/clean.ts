import { rm } from "node:fs/promises"
import { scanRunArtifacts } from "./summary"
import type { RunSummary } from "./summary"
import { plainText } from "./text"

export type ArtifactCleanupOptions = {
  readonly directory?: string
  /** Newest valid runs always kept, even when they are older than the age cutoff. Defaults to 10. */
  readonly keep?: number
  /** Delete completed runs older than this many milliseconds when they are outside the kept newest runs. */
  readonly olderThanMs?: number
  readonly dryRun?: boolean
  readonly now?: number
}

export type ArtifactCleanupResult = {
  readonly directory: string
  readonly keep: number
  readonly olderThanMs?: number
  readonly dryRun: boolean
  /** Runs deleted by the clean, or runs that would be deleted in a dry run. */
  readonly candidates: ReadonlyArray<RunSummary>
  readonly kept: ReadonlyArray<RunSummary>
  readonly invalid: ReadonlyArray<string>
}

export async function cleanRunArtifacts(options: ArtifactCleanupOptions = {}): Promise<ArtifactCleanupResult> {
  const keep = nonNegativeInteger(options.keep ?? 10, "keep")
  const olderThanMs =
    options.olderThanMs === undefined ? undefined : nonNegativeNumber(options.olderThanMs, "olderThanMs")
  const scan = await scanRunArtifacts(options.directory)
  if (scan.runs.some((run) => run.runDirectory === scan.directory)) {
    throw new Error(`Cleanup expects a harness artifact root, not a single run directory: ${scan.directory}`)
  }
  const now = options.now ?? Date.now()
  const cutoff = olderThanMs === undefined ? undefined : now - olderThanMs
  const candidates: RunSummary[] = []
  const kept: RunSummary[] = []

  scan.runs.forEach((run, index) => {
    const completed = run.completedAt === undefined ? Number.NaN : Date.parse(run.completedAt)
    const disposable =
      index >= keep &&
      Number.isFinite(completed) &&
      (cutoff === undefined || completed <= cutoff)
    if (disposable) candidates.push(run)
    else kept.push(run)
  })

  if (!options.dryRun) await Promise.all(candidates.map((run) => rm(run.runDirectory, { recursive: true, force: true })))
  return {
    directory: scan.directory,
    keep,
    olderThanMs,
    dryRun: options.dryRun === true,
    candidates,
    kept,
    invalid: scan.invalid,
  }
}

export function renderArtifactCleanup(result: ArtifactCleanupResult): string {
  const action = result.dryRun ? "Would remove" : "Removed"
  const lines = [
    `${action} ${result.candidates.length} harness run${result.candidates.length === 1 ? "" : "s"}; kept ${result.kept.length}.`,
    ...result.candidates.map(
      (run) => `${result.dryRun ? "would remove" : "removed"}: ${plainText(run.id)} (${plainText(run.startedAt)})`,
    ),
    result.invalid.length > 0 ? `ignored invalid or incomplete artifact directories: ${result.invalid.length}` : undefined,
  ]
  return `${lines.filter((line) => line !== undefined).join("\n")}\n`
}

export function renderArtifactCleanupJson(result: ArtifactCleanupResult): string {
  return `${JSON.stringify(result, null, 2)}\n`
}

export function renderArtifactCleanupResult(result: ArtifactCleanupResult, format: "text" | "json") {
  if (format === "json") return renderArtifactCleanupJson(result)
  return renderArtifactCleanup(result)
}

export function parseCleanupDuration(input: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(input.trim())
  if (!match) throw new Error(`Invalid duration: ${input}; use a value like 30m, 12h or 7d`)
  const amount = Number(match[1])
  const unit = match[2]
  const scale = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
  return amount * scale
}

function nonNegativeInteger(value: number, name: string) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`)
  return value
}

function nonNegativeNumber(value: number, name: string) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`)
  return value
}
