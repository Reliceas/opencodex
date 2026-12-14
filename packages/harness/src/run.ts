import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import type { OpenCodeClient, TokenUsageInfo } from "@opencode/client"
import { loadWorkflow, renderTemplate } from "./workflow"
import type { ModelReference } from "./model"
import { renderReportMarkdown } from "./report"
import type { AgentSpec, Gate, PermissionRule, Stage, Workflow } from "./workflow"

const PERMISSION_REJECTED_FEEDBACK =
  "This autonomous harness run cannot answer permission requests, so the request was rejected. Continue without this action or choose a safer alternative."

class WorkflowInterruptedError extends Error {}

export type HarnessClient = {
  readonly sessions: Pick<OpenCodeClient["session"], "create" | "get" | "prompt" | "interrupt">
  readonly events: Pick<OpenCodeClient["event"], "subscribe">
  readonly message: Pick<OpenCodeClient["message"], "list">
  readonly shell: Pick<OpenCodeClient["shell"], "create" | "get" | "output" | "remove">
  readonly permission: Pick<OpenCodeClient["permission"], "reply">
}

export type RunWorkflowOptions = {
  readonly workflow: string
  readonly task: string
  readonly directory?: string
  readonly artifacts?: string
  /** Existing OpenCode service client. An embedded host is started when omitted. */
  readonly client?: HarnessClient
  readonly model?: ModelReference
  /** Aborting interrupts the active stage and stops the workflow after writing its report. */
  readonly signal?: AbortSignal
}

export type GateResult = {
  readonly command: string
  readonly cwd: string
  readonly status: "passed" | "failed" | "timed-out" | "interrupted"
  readonly optional: boolean
  readonly exitCode?: number
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly error?: string
}

export type StageResult = {
  readonly id: string
  readonly title?: string
  readonly agent: string
  readonly status: "passed" | "failed" | "skipped"
  readonly sessionID?: string
  readonly startedAt?: string
  readonly completedAt?: string
  readonly prompt?: string
  readonly cost?: number
  readonly tokens?: TokenUsageInfo
  readonly output: string
  readonly outputFile?: string
  readonly traceFile?: string
  readonly gates: ReadonlyArray<GateResult>
  readonly error?: string
}

export type RunReport = {
  readonly id: string
  readonly workflow: string
  readonly task: string
  readonly directory: string
  readonly status: "passed" | "failed"
  readonly startedAt: string
  readonly completedAt?: string
  readonly stages: ReadonlyArray<StageResult>
  readonly gates: ReadonlyArray<GateResult>
  readonly runDirectory: string
}

export async function runWorkflow(options: RunWorkflowOptions): Promise<RunReport> {
  const workflow = await loadWorkflow(options.workflow)
  const directory = path.resolve(options.directory ?? process.cwd())
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const runDirectory = path.join(
    path.resolve(options.artifacts ?? path.join(directory, ".opencode-harness")),
    `${stamp}-${randomUUID().slice(0, 8)}`,
  )
  await mkdir(path.join(runDirectory, "stages"), { recursive: true })
  await writeFile(path.join(runDirectory, "workflow.json"), await readFile(options.workflow, "utf8"))

  const startedAt = new Date().toISOString()
  const stages: StageResult[] = []
  const workflowGates: GateResult[] = []
  const embedded = options.client
    ? undefined
    : await (async () => {
        const { OpenCode } = await import("@opencode/sdk")
        return OpenCode.create()
      })()
  const opencode = options.client ?? embedded
  if (!opencode) throw new Error("OpenCode client was not initialized")
  const report: {
    id: string
    workflow: string
    task: string
    directory: string
    status: "passed" | "failed"
    startedAt: string
    completedAt?: string
    stages: ReadonlyArray<StageResult>
    gates: ReadonlyArray<GateResult>
    runDirectory: string
  } = {
    id: path.basename(runDirectory),
    workflow: workflow.name,
    task: options.task,
    directory,
    status: "passed",
    startedAt,
    stages,
    gates: workflowGates,
    runDirectory,
  }

  try {
    const variables: Record<string, string> = {
      task: options.task,
      "run.directory": directory,
      "workflow.name": workflow.name,
    }
    let failed = false

    for (const stage of workflow.stages) {
      if (options.signal?.aborted) throw interruptedError()
      if (failed) {
        stages.push({ id: stage.id, title: stage.title, agent: stage.agent, status: "skipped", output: "", gates: [] })
        continue
      }
      const result = await runStage(
        opencode,
        workflow,
        stage,
        variables,
        directory,
        runDirectory,
        options.model,
        options.signal,
      )
      stages.push(result)
      variables[`stage.${stage.id}.output`] = result.output
      if (
        result.status === "failed" ||
        result.gates.some((gate) => gate.status === "interrupted" || (gate.status !== "passed" && !gate.optional))
      ) {
        failed = true
      }
    }

    if (!failed) {
      for (const gate of workflow.gates) {
        if (options.signal?.aborted) throw interruptedError()
        const result = await executeGate(opencode, gate, directory, options.signal)
        workflowGates.push(result)
        if (result.status === "interrupted") throw interruptedError()
        if (result.status !== "passed" && !result.optional) failed = true
      }
    }

    report.status = failed ? "failed" : "passed"
    report.completedAt = new Date().toISOString()
    await writeReport(runDirectory, report)
    return report
  } catch (error) {
    if (!(error instanceof WorkflowInterruptedError)) throw error
    report.status = "failed"
    report.completedAt = new Date().toISOString()
    await writeReport(runDirectory, report)
    return report
  } finally {
    if (!report.completedAt) {
      report.completedAt = new Date().toISOString()
      report.status = "failed"
      await writeReport(runDirectory, report)
    }
    if (embedded) await embedded.close()
  }
}

async function runStage(
  opencode: HarnessClient,
  workflow: Workflow,
  stage: Stage,
  variables: Readonly<Record<string, string>>,
  directory: string,
  runDirectory: string,
  modelOverride: RunWorkflowOptions["model"],
  signal: AbortSignal | undefined,
): Promise<StageResult> {
  const spec = workflow.agents[stage.agent]
  const startedAt = new Date().toISOString()
  const outputFile = path.join(runDirectory, "stages", `${stage.id}.md`)
  const traceFile = path.join(runDirectory, "stages", `${stage.id}.events.json`)
  const result: {
    id: string
    title?: string
    agent: string
    status: "passed" | "failed" | "skipped"
    sessionID?: string
    startedAt?: string
    completedAt?: string
    prompt?: string
    cost?: number
    tokens?: TokenUsageInfo
    output: string
    outputFile?: string
    traceFile?: string
    gates: GateResult[]
    error?: string
  } = {
    id: stage.id,
    title: stage.title,
    agent: stage.agent,
    status: "passed",
    startedAt,
    output: "",
    outputFile,
    traceFile,
    gates: [],
  }

  const trace: Array<{ type: string; created?: number }> = []

  try {
    const prompt = renderTemplate(stage.prompt, variables)
    result.prompt = prompt
    const session = await opencode.sessions.create({
      title: `${workflow.name}: ${stage.title ?? stage.id}`,
      agent: spec.agent,
      model: modelOverride ?? spec.model,
      location: { directory },
      permissions: permissionRules(spec),
      metadata: {
        harness: {
          workflow: workflow.name,
          stage: stage.id,
          run: path.basename(runDirectory),
        },
      },
    })
    result.sessionID = session.id
    if (signal?.aborted) {
      await opencode.sessions.interrupt({ sessionID: session.id, resume: false }).catch(() => undefined)
      throw interruptedError()
    }

    const controller = new AbortController()
    const events = opencode.events.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
    const first = await events.next()
    if (first.done) throw new Error("OpenCode event stream disconnected before the stage started")

    const completed = (async () => {
      while (true) {
        const next = await events.next()
        if (next.done) throw new Error("OpenCode event stream disconnected during the stage")
        const event = next.value
        trace.push({ type: event.type, created: "created" in event ? event.created : undefined })
        if (!("data" in event)) continue
        const data = event.data
        if (typeof data !== "object" || data === null || !("sessionID" in data) || data.sessionID !== session.id)
          continue
        if (event.type === "permission.asked") {
          void opencode.permission
            .reply({
              sessionID: event.data.sessionID,
              requestID: event.data.id,
              decision: "reject",
              message: PERMISSION_REJECTED_FEEDBACK,
            })
            .catch(() => undefined)
          continue
        }
        if (event.type === "session.execution.succeeded") return
        if (event.type === "session.execution.failed") throw new Error(event.data.error.message)
        if (event.type === "session.execution.interrupted") throw new Error(`Stage interrupted: ${event.data.reason}`)
      }
    })()
    // Cancellation can skip waitForCompletion; keep the stream rejection observed without consuming it here.
    void completed.catch(() => undefined)

    try {
      if (signal?.aborted) throw interruptedError()
      await opencode.sessions.prompt({ sessionID: session.id, text: prompt })
      await waitForCompletion(completed, stage.timeout, signal, () =>
        opencode.sessions.interrupt({ sessionID: session.id, resume: false }),
      )
    } finally {
      controller.abort()
      await events.return?.()
    }

    const finalSession = await opencode.sessions.get({ sessionID: session.id })
    result.cost = finalSession.cost
    result.tokens = finalSession.tokens
    result.output = await latestAssistantText(opencode, session.id)
    result.completedAt = new Date().toISOString()
    await writeFile(outputFile, result.output)
    await writeFile(traceFile, `${JSON.stringify(trace, null, 2)}\n`)

    for (const gate of stage.gates ?? []) {
      if (signal?.aborted) throw interruptedError()
      const gateResult = await executeGate(opencode, gate, directory, signal)
      result.gates.push(gateResult)
      if (gateResult.status === "interrupted") throw interruptedError()
    }
    return result
  } catch (error) {
    result.status = "failed"
    result.error = errorMessage(error)
    result.completedAt = new Date().toISOString()
    await writeFile(traceFile, `${JSON.stringify(trace, null, 2)}\n`)
    return result
  }
}

function permissionRules(spec: AgentSpec): ReadonlyArray<PermissionRule> | undefined {
  if (spec.permissions === undefined) return undefined
  if (Array.isArray(spec.permissions)) return spec.permissions
  if (spec.permissions === "unrestricted") return [{ action: "*", resource: "*", effect: "allow" }]
  if (spec.permissions === "workspace-write") {
    return [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
    ]
  }
  return [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
  ]
}

async function latestAssistantText(opencode: HarnessClient, sessionID: string): Promise<string> {
  const messages = await opencode.message.list({ sessionID, limit: 100, order: "desc" })
  const response = messages.data.find((message) => message.type === "assistant")
  if (!response || response.type !== "assistant") return ""
  return response.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
}

export async function executeGate(
  opencode: HarnessClient,
  gate: Gate,
  directory: string,
  signal?: AbortSignal,
): Promise<GateResult> {
  const location = { directory }
  const started = Date.now()
  const optional = gate.optional ?? false
  const cwd = gate.cwd ?? directory
  let shellID: string | undefined

  try {
    const created = await opencode.shell.create({
      location,
      command: gate.command,
      cwd: gate.cwd,
      timeout: gate.timeout,
      metadata: { harness: true },
    })
    shellID = created.data.id
    let info = created.data
    while (info.status === "running") {
      if (signal?.aborted) throw interruptedError()
      await new Promise((resolve) => setTimeout(resolve, 100))
      info = (await opencode.shell.get({ id: shellID, location })).data
    }
    const output = await opencode.shell.output({ id: shellID, location, limit: 64_000 })
    await opencode.shell.remove({ id: shellID, location }).catch(() => undefined)
    return {
      command: gate.command,
      cwd,
      status:
        info.status === "timeout" ? "timed-out" : info.status === "exited" && info.exit === 0 ? "passed" : "failed",
      optional,
      exitCode: info.exit,
      stdout: clip(output.data.output),
      stderr: "",
      durationMs: Date.now() - started,
    }
  } catch (error) {
    if (shellID) await opencode.shell.remove({ id: shellID, location }).catch(() => undefined)
    return {
      command: gate.command,
      cwd,
      status: error instanceof WorkflowInterruptedError ? "interrupted" : "failed",
      optional,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - started,
      error: errorMessage(error),
    }
  }
}

async function waitForCompletion(
  completion: Promise<void>,
  timeout: number | undefined,
  signal: AbortSignal | undefined,
  interrupt: () => Promise<unknown>,
) {
  if (timeout === undefined && signal === undefined) return completion
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeAbortListener: (() => void) | undefined
  const timeoutError = new Error(`Stage timed out after ${timeout}ms`)
  const abortError = interruptedError()
  const waiting = [completion]
  if (timeout !== undefined) {
    waiting.push(
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError), timeout)
      }),
    )
  }
  if (signal) {
    waiting.push(
      new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(abortError)
          return
        }
        const listener = () => reject(abortError)
        signal.addEventListener("abort", listener, { once: true })
        removeAbortListener = () => signal.removeEventListener("abort", listener)
      }),
    )
  }
  try {
    await Promise.race(waiting)
  } catch (error) {
    if (error === timeoutError || error === abortError) await interrupt().catch(() => undefined)
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    removeAbortListener?.()
  }
}

function interruptedError() {
  return new WorkflowInterruptedError("Workflow interrupted")
}

async function writeReport(runDirectory: string, report: RunReport) {
  await writeFile(path.join(runDirectory, "run.json"), `${JSON.stringify(report, null, 2)}\n`)
  await writeFile(path.join(runDirectory, "run.md"), renderReportMarkdown(report))
}

function clip(value: string) {
  if (value.length <= 20_000) return value
  return `… clipped ${value.length - 20_000} leading characters\n${value.slice(value.length - 20_000)}`
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
