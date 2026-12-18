import { createHash, randomUUID } from "node:crypto"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { OpenCodeClient, TokenUsageInfo } from "@opencode/client"
import { Flock } from "@opencode/util/flock"
import { loadWorkflow, renderTemplate } from "./workflow"
import type { ModelReference } from "./model"
import { renderReportMarkdown } from "./report"
import type { AgentSpec, Gate, PermissionRule, Stage, Workflow } from "./workflow"

const PERMISSION_REJECTED_FEEDBACK =
  "This autonomous harness run cannot answer permission requests, so the request was rejected. Continue without this action or choose a safer alternative."
// OpenCode gives tools a five-second cooperative stop window; keep margin for interruption and terminal publication.
const EXECUTION_CLEANUP_GRACE_MS = 15_000
const EXECUTION_CLEANUP_INCOMPLETE = "Execution cleanup did not finish after stage timeout"
const COST_COMPARISON_EPSILON = 1e-9
const BUDGET_WATCH_INTERVAL_MS = 500
const GATE_OUTPUT_BYTES = 64_000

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

export type ResumeRunOptions = Pick<RunWorkflowOptions, "client" | "model" | "signal">

export type ResumeContext = {
  readonly id: string
  readonly workflow: string
  readonly task: string
  readonly directory: string
  readonly startedAt: string
  readonly workflowHash: string
}

export async function resumeRun(runDirectory: string, options: ResumeRunOptions = {}): Promise<RunReport> {
  const directory = path.resolve(runDirectory)
  return Flock.withLock(
    `opencode-harness-resume:${directory}`,
    async () => {
      const context = await readResumeContext(directory)
      if (await Bun.file(path.join(directory, "run.json")).exists()) {
        throw new Error(`Cannot resume completed run: ${directory}`)
      }
      const workflowFile = path.join(directory, "workflow.json")
      const workflowSource = await Bun.file(workflowFile).text()
      const workflow = await loadWorkflow(workflowFile)
      if (workflow.name !== context.workflow) {
        throw new Error(`Cannot resume: workflow changed from ${context.workflow} to ${workflow.name}`)
      }
      if (hashWorkflow(workflowSource) !== context.workflowHash) {
        throw new Error("Cannot resume: workflow.json changed after the run started")
      }
      const checkpoints = await Promise.all(workflow.stages.map((stage) => readStageCheckpoint(directory, stage.id)))
      const completed = checkpoints.filter((checkpoint): checkpoint is StageResult => checkpoint !== undefined)
      if (completed.some((stage, index) => stage.id !== workflow.stages[index]?.id)) {
        throw new Error("Cannot resume: completed stage checkpoints are not a contiguous workflow prefix")
      }
      return continueWorkflow({ directory: context.directory, runDirectory: directory, context, workflow, completed, nextIndex: completed.length, ...options })
    },
    { dir: path.join(path.dirname(directory), ".opencode-harness-resume-locks"), timeoutMs: 1_000, staleMs: 60_000 },
  )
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

export type StageAttempt = {
  readonly index: number
  readonly sessionID?: string
  readonly startedAt: string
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
  readonly attempts: ReadonlyArray<StageAttempt>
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
  readonly error?: string
  readonly interrupted?: boolean
  readonly stages: ReadonlyArray<StageResult>
  readonly gates: ReadonlyArray<GateResult>
  readonly runDirectory: string
  readonly cost?: number
  readonly tokens?: TokenUsageInfo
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
  const workflowSource = `${JSON.stringify(workflow, null, 2)}\n`
  await writeArtifact(path.join(runDirectory, "workflow.json"), workflowSource)

  const startedAt = new Date().toISOString()
  await writeArtifact(
    path.join(runDirectory, "run.context.json"),
    `${JSON.stringify({ id: path.basename(runDirectory), workflow: workflow.name, task: options.task, directory, startedAt, workflowHash: hashWorkflow(workflowSource) } satisfies ResumeContext, null, 2)}\n`,
  )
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
  const interruption = workflowInterruptionSignal(workflow.timeout, options.signal)
  const signal = interruption.signal
  const report: {
    id: string
    workflow: string
    task: string
    directory: string
    status: "passed" | "failed"
    startedAt: string
    completedAt?: string
    error?: string
    interrupted?: boolean
    stages: ReadonlyArray<StageResult>
    gates: ReadonlyArray<GateResult>
    runDirectory: string
    cost?: number
    tokens?: TokenUsageInfo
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

    const executeStage = async (
      stage: Stage,
      repair?: { readonly feedback: string; readonly previous?: StageAttempt },
    ): Promise<StageResult> => {
      const existing = stages.find((candidate) => candidate.id === stage.id)
      const others = stages.filter((candidate) => candidate.id !== stage.id)
      const result = await runStage(
        opencode,
        workflow,
        stage,
        variables,
        directory,
        runDirectory,
        options.model,
        signal,
        {
          workflowUsage: { cost: totalCost(others), tokens: totalTokens(others) },
          stageUsage: { cost: existing?.cost, tokens: existing?.tokens },
          attemptOffset: existing?.attempts.length ?? 0,
          repair,
        },
      )
      const merged = existing ? mergeStageResults(existing, result) : result
      replaceStageResult(stages, merged)
      variables[`stage.${stage.id}.output`] = merged.output
      return merged
    }

    const completeReview = async (
      stage: Stage,
      initial: StageResult,
    ): Promise<{ readonly result: StageResult; readonly failed: boolean }> => {
      if (!stage.review) return { result: initial, failed: false }
      const maxRepairs = stage.review.maxRepairs ?? 1
      let result = initial
      let repairs = 0
      const failBeforeReview = (error: string) => {
        const failedReview = failStage(result, error)
        replaceStageResult(stages, failedReview)
        return { result: failedReview, failed: true }
      }
      while (true) {
        if (signal?.aborted) throw interruptedError(signal)
        const verdict = parseReviewVerdict(result.output)
        if (verdict === "approved") return { result, failed: false }
        if (verdict === undefined) {
          const failedReview = failStage(
            result,
            "Review verdict missing or ambiguous; expected exactly one OPENCODEX_REVIEW line",
          )
          replaceStageResult(stages, failedReview)
          return { result: failedReview, failed: true }
        }
        if (repairs >= maxRepairs) {
          const failedReview = failStage(result, `Review requested changes after ${repairs} repair${repairs === 1 ? "" : "s"}`)
          replaceStageResult(stages, failedReview)
          return { result: failedReview, failed: true }
        }

        const reviewIndex = workflow.stages.findIndex((candidate) => candidate.id === stage.id)
        const targetIndex = workflow.stages.findIndex((candidate) => candidate.id === stage.review?.target)
        const targetStage = workflow.stages[targetIndex]
        const targetExisting = stages.find((candidate) => candidate.id === stage.review?.target)
        if (!targetStage || !targetExisting) throw new Error(`Review target ${stage.review.target} has not completed`)
        repairs += 1
        const repaired = await executeStage(targetStage, {
          feedback: result.output,
          previous: targetExisting.attempts.at(-1),
        })
        if (repaired.status === "failed") return failBeforeReview("Review target repair failed before re-review")
        for (const intermediate of workflow.stages.slice(targetIndex + 1, reviewIndex)) {
          const rerun = await executeStage(intermediate)
          if (rerun.status === "failed") return failBeforeReview(`Intermediate stage ${intermediate.id} failed before re-review`)
        }
        result = await executeStage(stage)
        if (result.status === "failed") return { result, failed: true }
      }
    }

    for (const stage of workflow.stages) {
      if (signal?.aborted) throw interruptedError(signal)
      if (failed) {
        stages.push({
          id: stage.id,
          title: stage.title,
          agent: stage.agent,
          status: "skipped",
          output: "",
          gates: [],
          attempts: [],
        })
        continue
      }
      let result = await executeStage(stage)
      if (result.status === "passed") {
        const reviewed = await completeReview(stage, result)
        result = reviewed.result
        if (reviewed.failed) failed = true
        if (!failed) await writeStageCheckpoint(runDirectory, result)
      }
      if (
        result.status === "failed" ||
        result.gates.some((gate) => gate.status === "interrupted" || (gate.status !== "passed" && !gate.optional))
      ) {
        failed = true
      }
    }

    if (!failed) {
      for (const gate of workflow.gates) {
        if (signal?.aborted) throw interruptedError(signal)
        const result = await executeGate(opencode, gate, directory, signal)
        workflowGates.push(result)
        if (result.status === "interrupted") throw interruptedError(signal)
        if (result.status !== "passed" && !result.optional) failed = true
      }
    }

    if (signal?.aborted) throw interruptedError(signal)
    report.status = failed ? "failed" : "passed"
    report.completedAt = new Date().toISOString()
    recordRunUsage(report)
    await writeReport(runDirectory, report)
    return report
  } catch (error) {
    if (!(error instanceof WorkflowInterruptedError)) throw error
    report.status = "failed"
    report.error = errorMessage(error)
    report.interrupted = true
    report.completedAt = new Date().toISOString()
    recordRunUsage(report)
    await writeReport(runDirectory, report)
    return report
  } finally {
    interruption.cancel()
    if (!report.completedAt) {
      report.completedAt = new Date().toISOString()
      report.status = "failed"
      recordRunUsage(report)
      await writeReport(runDirectory, report)
    }
    if (embedded) await embedded.close()
  }
}

async function continueWorkflow(input: {
  directory: string
  runDirectory: string
  context: ResumeContext
  workflow: Workflow
  completed: ReadonlyArray<StageResult>
  nextIndex: number
  client?: HarnessClient
  model?: ModelReference
  signal?: AbortSignal
}): Promise<RunReport> {
  const stages = [...input.completed]
  const workflowGates: GateResult[] = []
  const embedded = input.client ? undefined : await (await import("@opencode/sdk")).OpenCode.create()
  const opencode = input.client ?? embedded
  if (!opencode) throw new Error("OpenCode client was not initialized")
  const startedAt = input.context.startedAt
  const runDirectory = input.runDirectory
  const report: {
    id: string
    workflow: string
    task: string
    directory: string
    status: "passed" | "failed"
    startedAt: string
    completedAt?: string
    error?: string
    stages: StageResult[]
    gates: GateResult[]
    runDirectory: string
    cost?: number
    tokens?: TokenUsageInfo
  } = {
    id: path.basename(runDirectory),
    workflow: input.workflow.name,
    task: input.context.task,
    directory: input.directory,
    status: "passed" as const,
    startedAt,
    stages,
    gates: workflowGates,
    runDirectory,
  }
  const variables: Record<string, string> = {
    task: report.task,
    "run.directory": input.directory,
    "workflow.name": input.workflow.name,
  }
  for (const stage of stages) variables[`stage.${stage.id}.output`] = stage.output
  try {
    for (const stage of input.workflow.stages.slice(input.nextIndex)) {
      const result = await runStage(
        opencode,
        input.workflow,
        stage,
        variables,
        input.directory,
        runDirectory,
        input.model,
        input.signal,
        {
          workflowUsage: { cost: totalCost(stages), tokens: totalTokens(stages) },
          stageUsage: {},
          attemptOffset: 0,
        },
      )
      stages.push(result)
      variables[`stage.${stage.id}.output`] = result.output
      if (result.status === "failed") throw new Error(`Stage ${stage.id} failed during resume`)
      await writeStageCheckpoint(runDirectory, result)
    }
    for (const gate of input.workflow.gates) {
      const result = await executeGate(opencode, gate, input.directory, input.signal)
      workflowGates.push(result)
      if (result.status !== "passed" && !result.optional) throw new Error(`Workflow gate failed during resume: ${gate.command}`)
    }
    report.completedAt = new Date().toISOString()
    report.status = "passed"
    recordRunUsage(report)
    await writeReport(runDirectory, report)
    return report
  } catch (error) {
    report.status = "failed"
    report.error = errorMessage(error)
    report.completedAt = new Date().toISOString()
    recordRunUsage(report)
    await writeReport(runDirectory, report)
    return report
  } finally {
    if (embedded) await embedded.close()
  }
}

async function readStageCheckpoint(runDirectory: string, stageID: string): Promise<StageResult | undefined> {
  try {
    const input: unknown = await Bun.file(path.join(runDirectory, "stages", `${stageID}.checkpoint.json`)).json()
    if (!recordValue(input) || input.id !== stageID || input.status !== "passed" || !Array.isArray(input.attempts)) return undefined
    if (typeof input.agent !== "string" || typeof input.output !== "string") return undefined
    return input as unknown as StageResult
  } catch {
    return undefined
  }
}

export async function readResumeContext(runDirectory: string): Promise<ResumeContext> {
  const input: unknown = await Bun.file(path.join(path.resolve(runDirectory), "run.context.json")).json()
  if (!recordValue(input)) throw new Error(`Cannot resume: missing run context in ${runDirectory}`)
  if (
    typeof input.id !== "string" ||
    typeof input.workflow !== "string" ||
    typeof input.task !== "string" ||
    typeof input.directory !== "string" ||
    typeof input.startedAt !== "string" ||
    typeof input.workflowHash !== "string"
  ) {
    throw new Error(`Cannot resume: invalid run context in ${runDirectory}`)
  }
  return input as unknown as ResumeContext
}

async function writeStageCheckpoint(runDirectory: string, stage: StageResult) {
  await writeArtifact(path.join(runDirectory, "stages", `${stage.id}.checkpoint.json`), `${JSON.stringify(stage, null, 2)}\n`)
}

function recordValue(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
}

function hashWorkflow(source: string) {
  return createHash("sha256").update(source).digest("hex")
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
  execution: {
    readonly workflowUsage: { readonly cost?: number; readonly tokens?: TokenUsageInfo }
    readonly stageUsage: { readonly cost?: number; readonly tokens?: TokenUsageInfo }
    readonly attemptOffset: number
    readonly repair?: { readonly feedback: string; readonly previous?: StageAttempt }
  },
): Promise<StageResult> {
  const maxAttempts = stage.attempts ?? 1
  const attempts: StageAttempt[] = []
  let budgetError: string | undefined
  for (let iteration = 1; iteration <= maxAttempts; iteration += 1) {
    const priorStageCost = addCost(execution.stageUsage.cost, totalCost(attempts))
    const priorStageTokens = addTokens(execution.stageUsage.tokens, totalTokens(attempts))
    const attempt = await runStageAttempt(
      opencode,
      workflow,
      stage,
      variables,
      directory,
      runDirectory,
      modelOverride,
      signal,
      execution.attemptOffset + iteration,
      maxAttempts,
      attempts.at(-1) ?? (iteration === 1 ? execution.repair?.previous : undefined),
      execution.repair?.feedback,
      {
        workflow: {
          budget: workflow.budget,
          cost: addCost(execution.workflowUsage.cost, priorStageCost),
          tokens: addTokens(execution.workflowUsage.tokens, priorStageTokens),
        },
        stage: {
          budget: stage.budget,
          cost: priorStageCost,
          tokens: priorStageTokens,
        },
      },
    )
    attempts.push(attempt)
    const stageCost = addCost(execution.stageUsage.cost, totalCost(attempts))
    const stageTokens = addTokens(execution.stageUsage.tokens, totalTokens(attempts))
    const budgetErrors = [
      usageBudgetError(
        "Workflow",
        workflow.budget,
        addCost(execution.workflowUsage.cost, stageCost),
        addTokens(execution.workflowUsage.tokens, stageTokens),
      ),
      usageBudgetError("Stage", stage.budget, stageCost, stageTokens),
    ].filter((error): error is string => error !== undefined)
    if (budgetErrors.length > 0) {
      budgetError = budgetErrors.join("; ")
      break
    }
    if (!needsRepair(attempt) || signal?.aborted) break
  }

  const final = attempts.at(-1)
  if (!final) throw new Error(`Stage ${stage.id} completed without an attempt`)
  const errors = [final.error, budgetError].filter((error): error is string => error !== undefined)
  return {
    id: stage.id,
    title: stage.title,
    agent: stage.agent,
    status: errors.length > 0 || requiredGatesFailed(final) ? "failed" : "passed",
    sessionID: final.sessionID,
    startedAt: attempts[0]?.startedAt,
    completedAt: final.completedAt,
    prompt: final.prompt,
    cost: totalCost(attempts),
    tokens: totalTokens(attempts),
    output: final.output,
    outputFile: final.outputFile,
    traceFile: final.traceFile,
    gates: final.gates,
    attempts,
    error: errors.length > 0 ? errors.join("; ") : undefined,
  }
}

async function runStageAttempt(
  opencode: HarnessClient,
  workflow: Workflow,
  stage: Stage,
  variables: Readonly<Record<string, string>>,
  directory: string,
  runDirectory: string,
  modelOverride: RunWorkflowOptions["model"],
  signal: AbortSignal | undefined,
  index: number,
  maxAttempts: number,
  previous: StageAttempt | undefined,
  reviewFeedback: string | undefined,
  budgetWatch: UsageBudgetWatch,
): Promise<StageAttempt> {
  const spec = workflow.agents[stage.agent]
  const startedAt = new Date().toISOString()
  const suffix = maxAttempts === 1 && index === 1 ? "" : `.attempt-${index}`
  const outputFile = path.join(runDirectory, "stages", `${stage.id}${suffix}.md`)
  const traceFile = path.join(runDirectory, "stages", `${stage.id}${suffix}.events.json`)
  const result: MutableStageAttempt = {
    index,
    startedAt,
    output: "",
    outputFile,
    traceFile,
    gates: [],
  }

  const trace: Array<{ type: string; created?: number }> = []
  let executionTerminal = false
  let interrupting: Promise<boolean> | undefined
  let interruptActiveExecution: () => Promise<boolean> = () => Promise.resolve(false)

  try {
    const renderedPrompt = renderTemplate(stage.prompt, variables)
    const contractedPrompt = stage.validate ? outputValidationPrompt(renderedPrompt, stage.validate) : renderedPrompt
    const basePrompt = stage.review ? reviewPrompt(contractedPrompt) : contractedPrompt
    const prompt = previous || reviewFeedback ? repairPrompt(basePrompt, previous, reviewFeedback) : basePrompt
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
          attempt: index,
          run: path.basename(runDirectory),
        },
      },
    })
    result.sessionID = session.id
    interruptActiveExecution = () => {
      interrupting ??= opencode.sessions.interrupt({ sessionID: session.id, resume: false }).then(
        () => true,
        () => {
          interrupting = undefined
          return false
        },
      )
      return interrupting
    }
    if (signal?.aborted) {
      await interruptActiveExecution()
      throw interruptedError(signal)
    }

    const controller = new AbortController()
    const events = opencode.events.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
    const first = await events.next()
    if (first.done) throw new Error("OpenCode event stream disconnected before the stage started")

    let executionSettled = false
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
          if (!stage.humanApproval) {
            void opencode.permission
              .reply({
                sessionID: event.data.sessionID,
                requestID: event.data.id,
                decision: "reject",
                message: PERMISSION_REJECTED_FEEDBACK,
              })
              .catch(() => undefined)
          }
          continue
        }
        if (event.type === "session.execution.succeeded") {
          executionTerminal = true
          return
        }
        if (event.type === "session.execution.failed") {
          executionTerminal = true
          throw new Error(event.data.error.message)
        }
        if (event.type === "session.execution.interrupted") {
          executionTerminal = true
          throw new Error(`Stage interrupted: ${event.data.reason}`)
        }
      }
    })().finally(() => {
      executionSettled = true
    })
    // Cancellation can skip waitForCompletion; keep the stream rejection observed without consuming it here.
    void completed.catch(() => undefined)

    try {
      if (signal?.aborted) throw interruptedError(signal)
      await opencode.sessions.prompt({ sessionID: session.id, text: prompt })
      // A poll already in flight can finish after terminal publication; it must not interrupt later work in the session.
      const stopBudgetWatch = watchUsageBudgets(opencode, session.id, budgetWatch, () =>
        executionSettled ? Promise.resolve(false) : interruptActiveExecution(),
      )
      try {
        await waitForCompletion(completed, stage.timeout, signal, interruptActiveExecution)
      } finally {
        stopBudgetWatch()
      }
    } finally {
      controller.abort()
      await events.return?.()
    }

    await collectSessionOutcome(opencode, session.id, result)
    result.completedAt = new Date().toISOString()
    await writeArtifact(outputFile, result.output)
    await writeArtifact(traceFile, `${JSON.stringify(trace, null, 2)}\n`)

    const validationError = validateStageOutput(stage, result.output)
    if (validationError) {
      result.error = validationError
      return result
    }

    if (stage.review && parseReviewVerdict(result.output) === undefined) {
      result.error = "Review verdict missing or ambiguous; expected exactly one OPENCODEX_REVIEW line"
      return result
    }

    for (const gate of stage.gates ?? []) {
      if (signal?.aborted) throw interruptedError(signal)
      const gateResult = await executeGate(opencode, gate, directory, signal)
      result.gates.push(gateResult)
      if (gateResult.status === "interrupted") throw interruptedError(signal)
    }
    return result
  } catch (error) {
    result.error = errorMessage(error)
    if (result.sessionID && !executionTerminal) await interruptActiveExecution().catch(() => undefined)
    if (result.sessionID) await collectSessionOutcome(opencode, result.sessionID, result).catch(() => undefined)
    result.completedAt = new Date().toISOString()
    await writeArtifact(outputFile, result.output)
    await writeArtifact(traceFile, `${JSON.stringify(trace, null, 2)}\n`)
    return result
  }
}


type UsageBudgetWatch = {
  readonly workflow: {
    readonly budget: Workflow["budget"]
    readonly cost?: number
    readonly tokens?: TokenUsageInfo
  }
  readonly stage: {
    readonly budget: Stage["budget"]
    readonly cost?: number
    readonly tokens?: TokenUsageInfo
  }
}

type MutableStageAttempt = {
  -readonly [K in keyof StageAttempt]: K extends "gates" ? GateResult[] : StageAttempt[K]
}

function watchUsageBudgets(
  opencode: HarnessClient,
  sessionID: string,
  budgetWatch: UsageBudgetWatch,
  interrupt: () => Promise<boolean>,
) {
  if (!budgetWatch.workflow.budget && !budgetWatch.stage.budget) return () => undefined
  const controller = new AbortController()
  const loop = (async () => {
    while (!controller.signal.aborted) {
      if (await usageBudgetExceeded(opencode, sessionID, budgetWatch, interrupt).catch(() => false)) return
      await sleep(BUDGET_WATCH_INTERVAL_MS, controller.signal)
    }
  })()
  void loop.catch(() => undefined)
  return () => controller.abort()
}

async function usageBudgetExceeded(
  opencode: HarnessClient,
  sessionID: string,
  budgetWatch: UsageBudgetWatch,
  interrupt: () => Promise<boolean>,
) {
  const current = await opencode.sessions.get({ sessionID })
  const errors = [
    usageBudgetError(
      "Workflow",
      budgetWatch.workflow.budget,
      addCost(budgetWatch.workflow.cost, current.cost),
      addTokens(budgetWatch.workflow.tokens, current.tokens),
    ),
    usageBudgetError(
      "Stage",
      budgetWatch.stage.budget,
      addCost(budgetWatch.stage.cost, current.cost),
      addTokens(budgetWatch.stage.tokens, current.tokens),
    ),
  ].filter((error): error is string => error !== undefined)
  if (errors.length === 0) return false
  return interrupt()
}

function sleep(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const listener = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", listener)
      resolve()
    }, ms)
    signal.addEventListener("abort", listener, { once: true })
  })
}

async function collectSessionOutcome(opencode: HarnessClient, sessionID: string, result: MutableStageAttempt) {
  const finalSession = await opencode.sessions.get({ sessionID })
  result.cost = finalSession.cost
  result.tokens = finalSession.tokens
  result.output = await latestAssistantText(opencode, sessionID)
}

function outputValidationPrompt(basePrompt: string, validation: NonNullable<Stage["validate"]>) {
  const requirements = [
    validation.pattern !== undefined
      ? `- Match the JavaScript regular expression ${JSON.stringify(validation.pattern)}`
      : undefined,
    ...(validation.contains ?? []).map((expected) => `- Include this exact text: ${JSON.stringify(expected)}`),
    validation.json ? "- Be valid JSON with no surrounding prose, markdown fence or trailing explanation" : undefined,
  ].filter((requirement): requirement is string => requirement !== undefined)
  return [
    basePrompt,
    "---",
    "## Output contract",
    `Your final assistant response must satisfy every requirement before quality gates run:\n${requirements.join("\n")}`,
  ].join("\n\n")
}

function validateStageOutput(stage: Stage, output: string) {
  const validation = stage.validate
  if (!validation) return undefined
  const failures = [
    validation.pattern !== undefined && !new RegExp(validation.pattern).test(output)
      ? `pattern ${JSON.stringify(validation.pattern)} did not match`
      : undefined,
    ...(validation.contains ?? [])
      .filter((expected) => !output.includes(expected))
      .map((expected) => `missing ${JSON.stringify(expected)}`),
    validation.json ? validateJsonOutput(output) : undefined,
  ].filter((failure): failure is string => failure !== undefined)
  if (failures.length === 0) return undefined
  return `Output validation failed: ${failures.join("; ")}`
}

function validateJsonOutput(output: string) {
  try {
    JSON.parse(output)
    return undefined
  } catch {
    return "output is not valid JSON"
  }
}

function needsRepair(attempt: StageAttempt) {
  if (attempt.error?.startsWith("Workflow interrupted")) return false
  if (attempt.error === EXECUTION_CLEANUP_INCOMPLETE) return false
  if (attempt.error?.startsWith("Stage interrupted:")) return false
  if (attempt.gates.some((gate) => gate.status === "interrupted")) return false
  return attempt.error !== undefined || requiredGatesFailed(attempt)
}

function requiredGatesFailed(attempt: StageAttempt) {
  return attempt.gates.some((gate) => gate.status !== "passed" && !gate.optional)
}

function usageBudgetError(
  scope: "Stage" | "Workflow",
  budget: { readonly cost?: number; readonly tokens?: number } | undefined,
  cost: number | undefined,
  tokens: TokenUsageInfo | undefined,
) {
  if (!budget) return undefined
  const violations = [
    budget.cost !== undefined && cost !== undefined && cost > budget.cost + COST_COMPARISON_EPSILON
      ? `cost $${cost.toFixed(4)} > $${budget.cost.toFixed(4)}`
      : undefined,
    budget.tokens !== undefined && tokens !== undefined && tokenCount(tokens) > budget.tokens
      ? `tokens ${tokenCount(tokens)} > ${budget.tokens}`
      : undefined,
  ].filter((violation): violation is string => violation !== undefined)
  if (violations.length === 0) return undefined
  return `${scope} budget exceeded: ${violations.join(", ")}`
}

function tokenCount(tokens: TokenUsageInfo) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

function addCost(base: number | undefined, addition: number | undefined) {
  if (base === undefined) return addition
  if (addition === undefined) return base
  return base + addition
}

function addTokens(base: TokenUsageInfo | undefined, addition: TokenUsageInfo | undefined): TokenUsageInfo | undefined {
  if (base === undefined) return addition
  if (addition === undefined) return base
  return {
    input: base.input + addition.input,
    output: base.output + addition.output,
    reasoning: base.reasoning + addition.reasoning,
    cache: {
      read: base.cache.read + addition.cache.read,
      write: base.cache.write + addition.cache.write,
    },
  }
}

function totalCost(entries: ReadonlyArray<{ readonly cost?: number }>) {
  const costs = entries.flatMap((entry) => (entry.cost === undefined ? [] : [entry.cost]))
  if (costs.length === 0) return undefined
  return costs.reduce((total, cost) => total + cost, 0)
}

function totalTokens(entries: ReadonlyArray<{ readonly tokens?: TokenUsageInfo }>): TokenUsageInfo | undefined {
  const usages = entries.flatMap((entry) => (entry.tokens === undefined ? [] : [entry.tokens]))
  if (usages.length === 0) return undefined
  return usages.reduce(
    (total, usage) => ({
      input: total.input + usage.input,
      output: total.output + usage.output,
      reasoning: total.reasoning + usage.reasoning,
      cache: {
        read: total.cache.read + usage.cache.read,
        write: total.cache.write + usage.cache.write,
      },
    }),
    { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  )
}

function mergeStageResults(previous: StageResult, next: StageResult): StageResult {
  return {
    ...next,
    startedAt: previous.startedAt,
    cost: addCost(previous.cost, next.cost),
    tokens: addTokens(previous.tokens, next.tokens),
    attempts: [...previous.attempts, ...next.attempts],
  }
}

function replaceStageResult(stages: StageResult[], result: StageResult) {
  const index = stages.findIndex((candidate) => candidate.id === result.id)
  if (index === -1) {
    stages.push(result)
    return
  }
  stages[index] = result
}

function failStage(result: StageResult, error: string): StageResult {
  return {
    ...result,
    status: "failed",
    error: [result.error, error].filter((entry): entry is string => entry !== undefined).join("; "),
  }
}

function reviewPrompt(basePrompt: string) {
  return [
    basePrompt,
    "---",
    "## Review verdict contract",
    "End your response with exactly one verdict line. The final line must be exactly OPENCODEX_REVIEW: approved when no workspace repair is required, otherwise exactly OPENCODEX_REVIEW: changes-requested.",
  ].join("\n\n")
}

function parseReviewVerdict(output: string): "approved" | "changes-requested" | undefined {
  const matches = [...output.matchAll(/^OPENCODEX_REVIEW:\s*(approved|changes-requested)\s*$/gim)]
  const final = output.trimEnd().split(/\r?\n/).at(-1)
  const verdict = final ? /^OPENCODEX_REVIEW:\s*(approved|changes-requested)$/i.exec(final)?.[1] : undefined
  if (matches.length !== 1 || verdict === undefined) return undefined
  return verdict.toLowerCase() === "approved" ? "approved" : "changes-requested"
}

function repairPrompt(basePrompt: string, previous: StageAttempt | undefined, reviewFeedback: string | undefined) {
  const failedGates = previous?.gates.filter((gate) => gate.status !== "passed" && !gate.optional) ?? []
  return [
    basePrompt,
    "---",
    "## Repair required",
    "The previous work did not pass. Repair the existing work instead of starting over or repeating unchanged output.",
    reviewFeedback ? `Review feedback:\n${clip(reviewFeedback, 4_000)}` : undefined,
    previous?.error ? `Previous error: ${previous.error}` : undefined,
    failedGates.length > 0
      ? [
          "Failed quality gates:",
          ...failedGates.map((gate) =>
            [
              `- \`${gate.command}\` (${gate.status}${gate.exitCode === undefined ? "" : `, exit ${gate.exitCode}`})`,
              clip(gate.stdout, 2_000),
            ]
              .filter((part) => part !== "")
              .join("\n"),
          ),
        ].join("\n")
      : undefined,
    previous?.output ? `Previous assistant output:\n${clip(previous.output, 4_000)}` : undefined,
  ]
    .filter((section): section is string => section !== undefined)
    .join("\n\n")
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
      if (signal?.aborted) throw interruptedError(signal)
      await new Promise((resolve) => setTimeout(resolve, 100))
      info = (await opencode.shell.get({ id: shellID, location })).data
    }
    let output = ""
    let outputError: string | undefined
    try {
      const first = await opencode.shell.output({ id: shellID, location, limit: GATE_OUTPUT_BYTES })
      const tail =
        first.data.size > GATE_OUTPUT_BYTES
          ? await opencode.shell.output({
              id: shellID,
              location,
              cursor: first.data.size - GATE_OUTPUT_BYTES,
              limit: GATE_OUTPUT_BYTES,
            })
          : first
      output = tail.data.output
    } catch (error) {
      outputError = `Failed to read gate output: ${errorMessage(error)}`
    }
    await opencode.shell.remove({ id: shellID, location }).catch(() => undefined)
    return {
      command: gate.command,
      cwd,
      status:
        info.status === "timeout" ? "timed-out" : info.status === "exited" && info.exit === 0 ? "passed" : "failed",
      optional,
      exitCode: info.exit,
      stdout: clip(output),
      stderr: "",
      durationMs: Date.now() - started,
      error: outputError,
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
          reject(interruptedError(signal))
          return
        }
        const listener = () => reject(interruptedError(signal))
        signal.addEventListener("abort", listener, { once: true })
        removeAbortListener = () => signal.removeEventListener("abort", listener)
      }),
    )
  }
  try {
    await Promise.race(waiting)
  } catch (error) {
    if (error === timeoutError) {
      await interrupt().catch(() => undefined)
      // The terminal execution event is published after runner cleanup; a repair must not overlap it.
      await waitForExecutionCleanup(completion, signal)
    }
    if (error instanceof WorkflowInterruptedError) await interrupt().catch(() => undefined)
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    removeAbortListener?.()
  }
}

async function waitForExecutionCleanup(completion: Promise<void>, signal: AbortSignal | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeAbortListener: (() => void) | undefined
  const cleanupError = new Error(EXECUTION_CLEANUP_INCOMPLETE)
  const settled = completion.then(
    () => true,
    () => true,
  )
  const waiting: ReadonlyArray<Promise<unknown>> = [
    settled,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(cleanupError), EXECUTION_CLEANUP_GRACE_MS)
    }),
    ...(signal
      ? [
          new Promise<never>((_, reject) => {
            if (signal.aborted) {
              reject(interruptedError(signal))
              return
            }
            const listener = () => reject(interruptedError(signal))
            signal.addEventListener("abort", listener, { once: true })
            removeAbortListener = () => signal.removeEventListener("abort", listener)
          }),
        ]
      : []),
  ]
  try {
    await Promise.race(waiting)
  } finally {
    if (timer) clearTimeout(timer)
    removeAbortListener?.()
  }
}

function workflowInterruptionSignal(timeout: number | undefined, parent: AbortSignal | undefined) {
  if (timeout === undefined) return { signal: parent, cancel: () => undefined }
  const controller = new AbortController()
  const error = new WorkflowInterruptedError(`Workflow interrupted: timed out after ${timeout}ms`)
  const timer = setTimeout(() => controller.abort(error), timeout)
  const abort = () => controller.abort(parent?.reason)
  if (parent?.aborted) abort()
  else parent?.addEventListener("abort", abort, { once: true })
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer)
      parent?.removeEventListener("abort", abort)
    },
  }
}

function interruptedError(signal: AbortSignal | undefined) {
  if (signal?.reason instanceof WorkflowInterruptedError) return signal.reason
  return new WorkflowInterruptedError("Workflow interrupted")
}

function recordRunUsage(report: { stages: ReadonlyArray<StageResult>; cost?: number; tokens?: TokenUsageInfo }) {
  report.cost = totalCost(report.stages)
  report.tokens = totalTokens(report.stages)
}

export async function writeArtifact(file: string, content: string) {
  const temporary = path.join(path.dirname(file), `.tmp-${randomUUID()}`)
  try {
    await writeFile(temporary, content)
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function writeReport(runDirectory: string, report: RunReport) {
  await writeArtifact(path.join(runDirectory, "run.md"), renderReportMarkdown(report))
  // run.json is the completion marker consumed by reports and cleanup, so publish it last.
  await writeArtifact(path.join(runDirectory, "run.json"), `${JSON.stringify(report, null, 2)}\n`)
}

function clip(value: string, max = 20_000) {
  if (value.length <= max) return value
  return `… clipped ${value.length - max} leading characters\n${value.slice(value.length - max)}`
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
