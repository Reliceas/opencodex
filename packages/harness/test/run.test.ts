import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Flock } from "@opencode/util/flock"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { resumeRun, runWorkflow, writeArtifact } from "../src/run"
import type { HarnessClient } from "../src/run"
import { scanRunArtifacts } from "../src/summary"

test("writes artifacts whose target names are near filesystem filename limits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-artifact-write-test-"))
  try {
    const file = path.join(root, "x".repeat(230))

    await writeArtifact(file, "artifact")

    expect(await Bun.file(file).text()).toBe("artifact")
    expect((await readdir(root)).filter((entry) => entry.startsWith(".tmp-"))).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("does not publish a completed run marker when writing its markdown report fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-partial-report-test-"))
  try {
    const artifacts = path.join(root, "artifacts")
    const workflow = path.join(root, "workflow.json")
    await Bun.write(workflow, JSON.stringify({
      name: "demo",
      agents: { builder: {} },
      stages: [{ id: "build", agent: "builder", prompt: "Build {{task}}" }],
    }))
    const scripted = usageClient(root, () => ({ cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }))
    const client: HarnessClient = {
      ...scripted.client,
      sessions: {
        ...scripted.client.sessions,
        prompt: async (input) => {
          const [id] = await readdir(artifacts)
          await mkdir(path.join(artifacts, id, "run.md"))
          return scripted.client.sessions.prompt(input)
        },
      },
    }

    await expect(runWorkflow({ workflow, task: "verify artifacts", directory: root, artifacts, client })).rejects.toThrow("run.md")

    const [id] = await readdir(artifacts)
    const runDirectory = path.join(artifacts, id)
    expect(await Bun.file(path.join(runDirectory, "run.json")).exists()).toBe(false)
    expect(await Bun.file(path.join(runDirectory, "stages", "build.md")).text()).toBe("session-1 output")
    expect((await readdir(runDirectory)).filter((entry) => entry.startsWith(".tmp-"))).toEqual([])
    for (const directory of [artifacts, runDirectory]) {
      expect(await scanRunArtifacts(directory)).toMatchObject({ runs: [], invalid: [], incomplete: [runDirectory] })
    }
    const cli = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../src/cli.ts"), "report", artifacts], {
      cwd: path.resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await cli.exited).toBe(0)
    const output = await new Response(cli.stdout).text()
    expect(output).toContain("Incomplete runs (no final run.json): 1")
    expect(output).toContain("No valid harness runs found")
    expect(output).not.toContain("pass rate")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resume skips the completed first stage and runs only the missing stage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-resume-test-"))
  try {
    const workflow = path.join(root, "workflow.json")
    const artifacts = path.join(root, "artifacts")
    await Bun.write(
      workflow,
      JSON.stringify({
        name: "resume-demo",
        agents: { builder: {} },
        stages: [
          { id: "plan", agent: "builder", prompt: "Plan {{task}}" },
          { id: "implement", agent: "builder", prompt: "Implement {{stage.plan.output}}" },
        ],
      }),
    )
    const partial = path.join(artifacts, "partial")
    await mkdir(path.join(partial, "stages"), { recursive: true })
    const workflowSource = await Bun.file(workflow).text()
    await writeArtifact(path.join(partial, "workflow.json"), workflowSource)
    await writeArtifact(
      path.join(partial, "run.context.json"),
      JSON.stringify({
        id: "partial",
        workflow: "resume-demo",
        task: "resume task",
        directory: root,
        startedAt: "2026-01-01T00:00:00.000Z",
        workflowHash: createHash("sha256").update(workflowSource).digest("hex"),
      }),
    )
    await writeArtifact(
      path.join(partial, "stages", "plan.md"),
      "saved plan output",
    )
    await writeArtifact(
      path.join(partial, "stages", "plan.checkpoint.json"),
      JSON.stringify({
        id: "plan",
        title: undefined,
        agent: "builder",
        status: "passed",
        output: "saved plan output",
        gates: [],
        attempts: [{ index: 1, startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z", output: "saved plan output", gates: [] }],
      }),
    )

    const scripted = usageClient(root, () => ({ cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }), 0)
    const report = await resumeRun(partial, { client: scripted.client })

    expect(report.status).toBe("passed")
    expect(scripted.prompts).toEqual(["Implement saved plan output"])
    expect(report.stages.map((stage) => stage.id)).toEqual(["plan", "implement"])
    expect(report.stages[0]?.attempts).toHaveLength(1)
    expect(report.stages[1]?.attempts).toHaveLength(1)
    expect(await Bun.file(path.join(partial, "run.json")).exists()).toBe(true)
    expect(await Bun.file(path.join(partial, "stages", "plan.checkpoint.json")).exists()).toBe(true)
    expect(await Bun.file(path.join(partial, "stages", "implement.checkpoint.json")).exists()).toBe(true)
    expect((await scanRunArtifacts(partial)).runs[0]?.status).toBe("passed")
    await expect(resumeRun(partial, { client: scripted.client })).rejects.toThrow("completed run")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resume republishes a report without rerunning stages that already checkpointed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-resume-report-test-"))
  try {
    const workflow = path.join(root, "workflow.json")
    await Bun.write(
      workflow,
      JSON.stringify({
        name: "resume-report-demo",
        agents: { builder: {} },
        stages: [
          { id: "plan", agent: "builder", prompt: "Plan {{task}}" },
          { id: "implement", agent: "builder", prompt: "Implement {{stage.plan.output}}" },
        ],
      }),
    )
    const first = usageClient(root, () => ({ cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }), 0)
    const report = await runWorkflow({ workflow, task: "demo task", directory: root, artifacts: path.join(root, "artifacts"), client: first.client })
    expect(report.status).toBe("passed")
    await rm(path.join(report.runDirectory, "run.json"))
    await rm(path.join(report.runDirectory, "run.md"))

    const second = usageClient(root, () => ({ cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }), 0)
    const resumed = await resumeRun(report.runDirectory, { client: second.client })

    expect(second.prompts).toEqual([])
    expect(resumed.status).toBe("passed")
    expect(resumed.task).toBe("demo task")
    expect(resumed.stages.map((stage) => stage.id)).toEqual(["plan", "implement"])
    expect(await Bun.file(path.join(report.runDirectory, "run.json")).exists()).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resume refuses a workflow edited after the run started", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-resume-changed-test-"))
  try {
    const partial = await writePartialRun(root, "resume-changed-demo")
    await Bun.write(
      path.join(partial, "workflow.json"),
      JSON.stringify({
        name: "resume-changed-demo",
        agents: { builder: {} },
        stages: [
          { id: "plan", agent: "builder", prompt: "Plan {{task}} differently" },
          { id: "implement", agent: "builder", prompt: "Implement {{stage.plan.output}}" },
        ],
      }),
    )
    const scripted = usageClient(root, () => ({ cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }), 0)
    await expect(resumeRun(partial, { client: scripted.client })).rejects.toThrow("workflow.json changed")
    expect(scripted.prompts).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resume refuses checkpoints that are not a contiguous prefix", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-resume-gap-test-"))
  try {
    const partial = await writePartialRun(root, "resume-gap-demo")
    await rm(path.join(partial, "stages", "plan.checkpoint.json"))
    await writeArtifact(
      path.join(partial, "stages", "implement.checkpoint.json"),
      JSON.stringify({ id: "implement", agent: "builder", status: "passed", output: "done", gates: [], attempts: [] }),
    )
    const scripted = usageClient(root, () => ({ cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }), 0)
    await expect(resumeRun(partial, { client: scripted.client })).rejects.toThrow("contiguous")
    expect(scripted.prompts).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("resume refuses to continue a run while another resume holds its lock", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-resume-lock-test-"))
  try {
    const partial = await writePartialRun(root, "resume-lock-demo")
    await using _ = await Flock.acquire(`opencode-harness-resume:${partial}`, {
      dir: path.join(root, "artifacts", ".opencode-harness-resume-locks"),
      timeoutMs: 1_000,
    })
    const scripted = usageClient(root, () => ({ cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }), 0)
    await expect(resumeRun(partial, { client: scripted.client })).rejects.toThrow("Timed out waiting for lock")
    expect(scripted.prompts).toEqual([])
    expect(await Bun.file(path.join(partial, "run.json")).exists()).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function writePartialRun(root: string, name: string) {
  const workflowSource = JSON.stringify({
    name,
    agents: { builder: {} },
    stages: [
      { id: "plan", agent: "builder", prompt: "Plan {{task}}" },
      { id: "implement", agent: "builder", prompt: "Implement {{stage.plan.output}}" },
    ],
  })
  const partial = path.join(root, "artifacts", "partial")
  await mkdir(path.join(partial, "stages"), { recursive: true })
  await writeArtifact(path.join(partial, "workflow.json"), workflowSource)
  await writeArtifact(
    path.join(partial, "run.context.json"),
    JSON.stringify({
      id: "partial",
      workflow: name,
      task: "resume task",
      directory: root,
      startedAt: "2026-01-01T00:00:00.000Z",
      workflowHash: createHash("sha256").update(workflowSource).digest("hex"),
    }),
  )
  await writeArtifact(
    path.join(partial, "stages", "plan.checkpoint.json"),
    JSON.stringify({ id: "plan", agent: "builder", status: "passed", output: "saved plan output", gates: [], attempts: [] }),
  )
  return partial
}

test("aborting interrupts the active stage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-abort-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "abort-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}" }],
      }),
    )
    const controller = new AbortController()
    const interrupts: string[] = []
    const location = { directory: root }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-abort",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () => Promise.resolve({ id: "session-abort", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
        prompt: () => {
          setTimeout(() => controller.abort(), 0)
          return Promise.resolve({})
        },
        interrupt: (input: { readonly sessionID: string }) => {
          interrupts.push(input.sessionID)
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: (input?: { readonly signal?: AbortSignal }) => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            await new Promise<void>((resolve) =>
              input?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            )
          },
        }),
      },
      message: { list: () => Promise.resolve({ data: [], cursor: {} }) },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements only the surfaces reached before the abort; no gates or output extraction run.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
      signal: controller.signal,
    })

    expect(report.status).toBe("failed")
    expect(report.interrupted).toBe(true)
    expect(report.stages[0]?.error).toBe("Workflow interrupted")
    expect(interrupts).toEqual(["session-abort"])
    const scan = await scanRunArtifacts(path.join(root, "artifacts"))
    expect(scan.runs[0]?.interrupted).toBe(true)
    expect(scan.runs[0]?.error).toBe("Workflow interrupted")
    expect(await Bun.file(path.join(report.runDirectory, "run.md")).text()).toContain("- Interrupted: yes")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow timeout interrupts the active stage without retrying", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-workflow-timeout-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "workflow-timeout-demo",
        timeout: 20,
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 2 }],
      }),
    )
    const interrupts: string[] = []
    const location = { directory: root }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-workflow-timeout",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () =>
          Promise.resolve({
            id: "session-workflow-timeout",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: () => Promise.resolve({}),
        interrupt: (input: { readonly sessionID: string }) => {
          interrupts.push(input.sessionID)
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: (input?: { readonly signal?: AbortSignal }) => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            await new Promise<void>((resolve) =>
              input?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            )
          },
        }),
      },
      message: { list: () => Promise.resolve({ data: [], cursor: {} }) },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements only the surfaces reached before the workflow timeout aborts execution.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("failed")
    expect(report.stages[0]?.error).toBe("Workflow interrupted: timed out after 20ms")
    expect(report.stages[0]?.attempts).toHaveLength(1)
    expect(interrupts).toEqual(["session-workflow-timeout"])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow timeout prevents a late successful gate from passing the run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-late-gate-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "late-gate-demo",
        timeout: 20,
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}" }],
        gates: [{ command: "late-success" }],
      }),
    )
    const location = { directory: root }
    const shellInfo = {
      id: "shell-late-gate",
      status: "exited",
      exit: 0,
      command: "late-success",
      cwd: root,
      shell: "test",
      file: "output",
      metadata: {},
      time: { started: 1 },
    }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-late-gate",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () =>
          Promise.resolve({
            id: "session-late-gate",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: () => Promise.resolve({}),
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            yield { type: "session.execution.succeeded", created: 2, data: { sessionID: "session-late-gate" } }
          },
        }),
      },
      message: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "message-late-gate",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: "implemented" }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {
        create: () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  location,
                  data: shellInfo,
                }),
              30,
            ),
          ),
        get: () => Promise.resolve({ location, data: shellInfo }),
        output: () => Promise.resolve({ location, data: { output: "", cursor: 0, size: 0, truncated: false } }),
        remove: () => Promise.resolve(),
      },
      permission: {},
    }
    // SAFETY: this scripted client exercises a gate whose service call resolves successfully after the workflow deadline.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("failed")
    expect(report.error).toBe("Workflow interrupted: timed out after 20ms")
    expect(report.stages[0]?.status).toBe("passed")
    expect(report.gates[0]?.status).toBe("passed")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("interrupting a workflow gate records the gate in the report", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-gate-abort-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "gate-abort-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}" }],
        gates: [{ command: "sleep 60", optional: true }],
      }),
    )
    const controller = new AbortController()
    const location = { directory: root }
    const shellInfo = {
      id: "shell-gate-abort",
      status: "running",
      command: "sleep 60",
      cwd: root,
      shell: "test",
      file: "output",
      metadata: {},
      time: { started: 1 },
    }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-gate-abort",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () => Promise.resolve({ id: "session-gate-abort", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
        prompt: () => Promise.resolve({}),
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            yield {
              type: "session.execution.succeeded",
              created: 2,
              data: { sessionID: "session-gate-abort" },
            }
          },
        }),
      },
      message: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "message-gate-abort",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: "implemented" }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {
        create: () => {
          controller.abort()
          return Promise.resolve({ location, data: shellInfo })
        },
        get: () => Promise.resolve({ location, data: shellInfo }),
        output: () => Promise.resolve({ location, data: { output: "", cursor: 0, size: 0, truncated: false } }),
        remove: () => Promise.resolve(),
      },
      permission: {},
    }
    // SAFETY: this scripted client implements only the surfaces needed for a one-stage run into a cancelled workflow gate.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
      signal: controller.signal,
    })

    expect(report.status).toBe("failed")
    expect(report.stages[0]?.status).toBe("passed")
    expect(report.gates.map((gate) => [gate.command, gate.status, gate.error])).toEqual([
      ["sleep 60", "interrupted", "Workflow interrupted"],
    ])
    expect(JSON.parse(await Bun.file(path.join(report.runDirectory, "run.json")).text()).gates[0].status).toBe(
      "interrupted",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("runs stages in order and writes durable artifacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-test-"))
  try {
    const workflowFile = path.join(root, "workflow.yaml")
    await Bun.write(
      workflowFile,
      `name: scripted-demo
agents:
  planner: {}
  builder: {}
stages:
  - id: plan
    agent: planner
    prompt: Plan {{task}}
  - id: implement
    agent: builder
    prompt: Implement using {{stage.plan.output}}
    gates:
      - command: exit 0
        timeout: 5000
`,
    )

    const prompts: string[] = []
    const permissionReplies: Array<{ readonly requestID: string; readonly decision: string }> = []
    const outputs = new Map<string, string>()
    const waiters = new Set<() => void>()
    let currentSession = ""
    let created = 0
    const location = { directory: root }

    const scripted = {
      sessions: {
        create: (input: { readonly title?: string | null }) => {
          created += 1
          currentSession = `session-${created}`
          outputs.set(currentSession, created === 1 ? "scripted plan output" : "scripted implementation output")
          return Promise.resolve({
            id: currentSession,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            title: input.title ?? undefined,
            location: { directory: root },
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            projectID: "project",
            cost: 0.0123,
            tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 2 },
            location: { directory: root },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          for (const resolve of waiters) resolve()
          waiters.clear()
          return Promise.resolve({})
        },
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            const seen = prompts.length
            while (prompts.length === seen) {
              await new Promise<void>((resolve) => waiters.add(resolve))
            }
            yield {
              type: "permission.asked",
              created: 2,
              data: {
                id: `permission-${prompts.length}`,
                sessionID: currentSession,
                action: "edit",
                resources: ["*"],
              },
            }
            yield { type: "session.execution.succeeded", created: 3, data: { sessionID: currentSession } }
          },
        }),
      },
      message: {
        list: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            data: [
              {
                id: `message-${input.sessionID}`,
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: outputs.get(input.sessionID) ?? "" }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {
        create: () =>
          Promise.resolve({
            location,
            data: {
              id: "shell-1",
              status: "exited",
              command: "exit 0",
              cwd: root,
              shell: "test",
              file: "output",
              exit: 0,
              metadata: {},
              time: { started: 1, completed: 2 },
            },
          }),
        get: () => Promise.resolve({ location, data: { id: "shell-1", status: "exited", exit: 0 } }),
        output: () => Promise.resolve({ location, data: { output: "", cursor: 0, size: 0, truncated: false } }),
        remove: () => Promise.resolve(),
      },
      permission: {
        reply: (input: { readonly requestID: string; readonly decision: "once" | "always" | "reject" }) => {
          permissionReplies.push(input)
          return Promise.resolve()
        },
      },
    }
    // SAFETY: this scripted client implements the narrow behavioral surface runWorkflow consumes; generated transport
    // types require unrelated fields that would make the orchestration test depend on API representation details.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("passed")
    expect(prompts).toEqual(["Plan demo task", "Implement using scripted plan output"])
    expect(report.stages.map((stage) => stage.status)).toEqual(["passed", "passed"])
    expect(report.stages[0]?.prompt).toBe("Plan demo task")
    expect(report.stages[0]?.cost).toBe(0.0123)
    expect(report.stages[0]?.tokens?.output).toBe(20)
    expect(permissionReplies.map((reply) => [reply.requestID, reply.decision])).toEqual([
      ["permission-1", "reject"],
      ["permission-2", "reject"],
    ])
    const artifactWorkflow = JSON.parse(await Bun.file(path.join(report.runDirectory, "workflow.json")).text())
    expect(artifactWorkflow.name).toBe("scripted-demo")
    expect(artifactWorkflow.stages[0].prompt).toBe("Plan {{task}}")
    expect(await Bun.file(path.join(report.runDirectory, "run.json")).exists()).toBe(true)
    expect(await Bun.file(path.join(report.runDirectory, "run.md")).text()).toContain("scripted-demo")
    expect(await Bun.file(path.join(report.runDirectory, "stages", "plan.md")).text()).toBe("scripted plan output")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("human approval stages leave permission requests for external clients", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-human-approval-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "human-approval-demo",
        agents: {
          builder: {
            permissions: [{ action: "edit", resource: "*", effect: "ask" }],
          },
        },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", humanApproval: true, timeout: 60_000 }],
      }),
    )

    const permissionReplies: Array<{ readonly requestID: string; readonly decision: string }> = []
    let releasePrompt!: () => void
    const prompted = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const location = { directory: root }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-human-approval",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () =>
          Promise.resolve({
            id: "session-human-approval",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: () => {
          releasePrompt()
          return Promise.resolve({})
        },
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            await prompted
            yield {
              type: "permission.asked",
              created: 2,
              data: {
                id: "permission-human",
                sessionID: "session-human-approval",
                action: "edit",
                resources: ["*"],
              },
            }
            yield {
              type: "session.execution.succeeded",
              created: 3,
              data: { sessionID: "session-human-approval" },
            }
          },
        }),
      },
      message: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "message-human-approval",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: "approved implementation" }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {
        reply: (input: { readonly requestID: string; readonly decision: "once" | "always" | "reject" }) => {
          permissionReplies.push(input)
          return Promise.resolve()
        },
      },
    }
    // SAFETY: this scripted client implements the narrow behavioral surface runWorkflow consumes; generated transport
    // types require unrelated fields that would make the orchestration test depend on API representation details.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("passed")
    expect(permissionReplies).toEqual([])
    expect(await Bun.file(path.join(report.runDirectory, "stages", "implement.events.json")).text()).toContain(
      "permission.asked",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("retries a failed quality gate with repair feedback and records both attempts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-retry-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "retry-demo",
        agents: { builder: {} },
        stages: [
          {
            id: "implement",
            agent: "builder",
            prompt: "Implement {{task}}",
            attempts: 2,
            gates: [{ command: "check", timeout: 5_000 }],
          },
        ],
      }),
    )

    const prompts: string[] = []
    const gateOutputs: string[] = []
    const location = { directory: root }
    let created = 0
    let currentSession = ""
    const scripted = {
      sessions: {
        create: () => {
          created += 1
          currentSession = `session-${created}`
          return Promise.resolve({
            id: currentSession,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: input.sessionID === "session-1" ? 0.01 : 0.02,
            tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            yield { type: "session.execution.succeeded", created: 2, data: { sessionID: currentSession } }
          },
        }),
      },
      message: {
        list: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            data: [
              {
                id: `message-${input.sessionID}`,
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [
                  { type: "text", text: input.sessionID === "session-1" ? "first output" : "repaired output" },
                ],
              },
            ],
            cursor: {},
          }),
      },
      shell: {
        create: () => {
          const failed = gateOutputs.length === 0
          gateOutputs.push(failed ? "first failure" : "")
          return Promise.resolve({
            location,
            data: {
              id: `shell-${gateOutputs.length}`,
              status: "exited",
              command: "check",
              cwd: root,
              shell: "test",
              file: "output",
              exit: failed ? 1 : 0,
              metadata: {},
              time: { started: 1, completed: 2 },
            },
          })
        },
        get: (input: { readonly id: string }) =>
          Promise.resolve({
            location,
            data: {
              id: input.id,
              status: "exited",
              exit: input.id === "shell-1" ? 1 : 0,
            },
          }),
        output: (input: { readonly id: string }) =>
          Promise.resolve({
            location,
            data: {
              output: input.id === "shell-1" ? "first failure" : "",
              cursor: 0,
              size: 0,
              truncated: false,
            },
          }),
        remove: () => Promise.resolve(),
      },
      permission: {},
    }
    // SAFETY: this scripted client implements the surfaces exercised by the two-attempt orchestration path.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("passed")
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toBe("Implement demo task")
    expect(prompts[1]).toContain("Implement demo task")
    expect(prompts[1]).toContain("## Repair required")
    expect(prompts[1]).toContain("`check` (failed, exit 1)")
    expect(prompts[1]).toContain("first failure")
    expect(prompts[1]).toContain("first output")

    const stage = report.stages[0]
    expect(stage?.status).toBe("passed")
    expect(stage?.output).toBe("repaired output")
    expect(stage?.attempts).toHaveLength(2)
    expect(stage?.attempts[0]?.gates[0]?.status).toBe("failed")
    expect(stage?.attempts[1]?.gates[0]?.status).toBe("passed")
    expect(stage?.cost).toBe(0.03)
    expect(stage?.tokens?.input).toBe(20)
    expect(stage?.tokens?.output).toBe(40)

    expect(await Bun.file(path.join(report.runDirectory, "stages", "implement.attempt-1.md")).text()).toBe(
      "first output",
    )
    expect(await Bun.file(path.join(report.runDirectory, "stages", "implement.attempt-2.md")).text()).toBe(
      "repaired output",
    )
    const markdown = await Bun.file(path.join(report.runDirectory, "run.md")).text()
    expect(markdown).toContain("## Repair attempts")
    expect(markdown).toContain("stage:implement#1")
    expect(markdown).toContain("stage:implement#2")
    expect(JSON.parse(await Bun.file(path.join(report.runDirectory, "run.json")).text()).stages[0].attempts).toHaveLength(
      2,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("retries invalid structured stage output with validation feedback", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-validation-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "validation-demo",
        agents: { builder: {} },
        stages: [
          {
            id: "implement",
            agent: "builder",
            prompt: "Implement {{task}}",
            attempts: 2,
            validate: { contains: ["DONE"], pattern: "status", json: true },
          },
        ],
      }),
    )

    const prompts: string[] = []
    const location = { directory: root }
    let created = 0
    let currentSession = ""
    const scripted = {
      sessions: {
        create: () => {
          created += 1
          currentSession = `session-${created}`
          return Promise.resolve({
            id: currentSession,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            yield { type: "session.execution.succeeded", created: 2, data: { sessionID: currentSession } }
          },
        }),
      },
      message: {
        list: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            data: [
              {
                id: `message-${input.sessionID}`,
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [
                  {
                    type: "text",
                    text: input.sessionID === "session-1" ? "unstructured output" : '{"status":"DONE"}',
                  },
                ],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements the surfaces exercised by the two-attempt output-validation path.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("passed")
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain("## Output contract")
    expect(prompts[0]).toContain('Include this exact text: "DONE"')
    expect(prompts[0]).toContain("Be valid JSON with no surrounding prose")
    expect(prompts[1]).toContain("Output validation failed")
    expect(prompts[1]).toContain('missing "DONE"')
    expect(prompts[1]).toContain("output is not valid JSON")
    expect(report.stages[0]?.attempts).toHaveLength(2)
    expect(report.stages[0]?.attempts[0]?.error).toContain("Output validation failed")
    expect(report.stages[0]?.output).toBe('{"status":"DONE"}')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("waits for timed-out execution cleanup before starting a repair", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-timeout-cleanup-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "timeout-cleanup-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 2, timeout: 20 }],
      }),
    )

    const prompts: string[] = []
    const interrupts: string[] = []
    const location = { directory: root }
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    let releaseCleanup!: () => void
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    let created = 0
    let subscriptions = 0
    let currentSession = ""
    const scripted = {
      sessions: {
        create: () => {
          created += 1
          currentSession = `session-${created}`
          return Promise.resolve({
            id: currentSession,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: (input: { readonly sessionID: string }) => {
          interrupts.push(input.sessionID)
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: () => {
          subscriptions += 1
          const first = subscriptions === 1
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: "server.connected" }
              if (first) {
                await cleanup
                yield { type: "session.execution.interrupted", created: 2, data: { sessionID: "session-1", reason: "user" } }
                return
              }
              yield { type: "session.execution.succeeded", created: 2, data: { sessionID: currentSession } }
            },
          }
        },
      },
      message: {
        list: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            data: [
              {
                id: `message-${input.sessionID}`,
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: `${input.sessionID} output` }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements the surfaces exercised by a timed-out attempt and its successful repair.
    const client = scripted as unknown as HarnessClient

    const running = runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    const started = Date.now()
    while (interrupts.length === 0 && Date.now() - started < 1_000) await sleep(5)
    expect(interrupts).toEqual(["session-1"])
    await sleep(10)
    expect(prompts).toHaveLength(1)

    releaseCleanup()
    const report = await running
    expect(report.status).toBe("passed")
    expect(prompts).toHaveLength(2)
    expect(report.stages[0]?.attempts[0]?.error).toBe("Stage timed out after 20ms")
    expect(report.stages[0]?.attempts).toHaveLength(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("does not retry after the user interrupts a stage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-user-stop-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "user-stop-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 2 }],
      }),
    )

    const prompts: string[] = []
    const location = { directory: root }
    let currentSession = ""
    const scripted = {
      sessions: {
        create: () => {
          currentSession = "session-user-stop"
          return Promise.resolve({
            id: currentSession,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            yield {
              type: "session.execution.interrupted",
              created: 2,
              data: { sessionID: currentSession, reason: "user" },
            }
          },
        }),
      },
      message: {
        list: () => Promise.resolve({ data: [], cursor: {} }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements the surfaces exercised by a user-interrupted execution.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("failed")
    expect(prompts).toHaveLength(1)
    expect(report.stages[0]?.attempts).toHaveLength(1)
    expect(report.stages[0]?.error).toBe("Stage interrupted: user")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("preserves output and usage from a failed attempt for repair feedback", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-failure-output-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "failure-output-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 2 }],
      }),
    )

    const prompts: string[] = []
    const location = { directory: root }
    let created = 0
    let currentSession = ""
    const scripted = {
      sessions: {
        create: () => {
          created += 1
          currentSession = `session-${created}`
          return Promise.resolve({
            id: currentSession,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: input.sessionID === "session-1" ? 0.01 : 0.02,
            tokens:
              input.sessionID === "session-1"
                ? { input: 5, output: 7, reasoning: 0, cache: { read: 0, write: 0 } }
                : { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: () => Promise.resolve({ interrupted: true }),
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            if (currentSession === "session-1") {
              yield {
                type: "session.execution.failed",
                created: 2,
                data: { sessionID: currentSession, error: { type: "provider", message: "provider exploded" } },
              }
              return
            }
            yield { type: "session.execution.succeeded", created: 2, data: { sessionID: currentSession } }
          },
        }),
      },
      message: {
        list: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            data: [
              {
                id: `message-${input.sessionID}`,
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [
                  {
                    type: "text",
                    text: input.sessionID === "session-1" ? "partial implementation" : "repaired implementation",
                  },
                ],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements the surfaces exercised by a failed attempt and its successful repair.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("passed")
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain("partial implementation")
    const stage = report.stages[0]
    expect(stage?.attempts[0]?.output).toBe("partial implementation")
    expect(stage?.attempts[0]?.cost).toBe(0.01)
    expect(stage?.attempts[0]?.tokens?.input).toBe(5)
    expect(stage?.cost).toBe(0.03)
    expect(stage?.tokens?.input).toBe(15)
    expect(stage?.tokens?.output).toBe(27)
    expect(await Bun.file(path.join(report.runDirectory, "stages", "implement.attempt-1.md")).text()).toBe(
      "partial implementation",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("aborting while timeout cleanup is pending still writes the report", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-cleanup-abort-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "cleanup-abort-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 2, timeout: 20 }],
      }),
    )

    const prompts: string[] = []
    const controller = new AbortController()
    const location = { directory: root }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-cleanup-abort",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: () => {
          controller.abort()
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: (input?: { readonly signal?: AbortSignal }) => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            await new Promise<void>((resolve) => input?.signal?.addEventListener("abort", () => resolve(), { once: true }))
          },
        }),
      },
      message: { list: () => Promise.resolve({ data: [], cursor: {} }) },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client implements the surfaces reached before timeout cleanup is externally aborted.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
      signal: controller.signal,
    })

    expect(report.status).toBe("failed")
    expect(prompts).toHaveLength(1)
    expect(report.stages[0]?.attempts).toHaveLength(1)
    expect(report.stages[0]?.error).toBe("Workflow interrupted")
    expect(JSON.parse(await Bun.file(path.join(report.runDirectory, "run.json")).text()).status).toBe("failed")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("stage cost budget stops repair attempts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-stage-budget-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "stage-budget-demo",
        agents: { builder: {} },
        stages: [
          {
            id: "implement",
            agent: "builder",
            prompt: "Implement {{task}}",
            attempts: 3,
            budget: { cost: 0.015 },
            gates: [{ command: "check" }],
          },
        ],
      }),
    )
    const scripted = usageClient(root, () => ({
      cost: 0.01,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }))

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("failed")
    expect(scripted.prompts).toHaveLength(2)
    expect(report.stages[0]?.attempts).toHaveLength(2)
    expect(report.stages[0]?.error).toContain("Stage budget exceeded: cost $0.0200 > $0.0150")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow token budget prevents another repair attempt", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-workflow-budget-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "workflow-budget-demo",
        budget: { tokens: 25 },
        agents: { builder: {} },
        stages: [
          {
            id: "implement",
            agent: "builder",
            prompt: "Implement {{task}}",
            attempts: 2,
            gates: [{ command: "check" }],
          },
        ],
      }),
    )
    const scripted = usageClient(root, () => ({
      cost: 0,
      tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    }))

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("failed")
    expect(scripted.prompts).toHaveLength(1)
    expect(report.stages[0]?.attempts).toHaveLength(1)
    expect(report.stages[0]?.error).toContain("Workflow budget exceeded: tokens 30 > 25")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("workflow cost budget skips later stages", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-run-budget-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "run-budget-demo",
        budget: { cost: 0.02 },
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          { id: "review", agent: "builder", prompt: "Review {{stage.implement.output}}" },
        ],
      }),
    )
    const scripted = usageClient(root, () => ({
      cost: 0.03,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }), 0)

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("failed")
    expect(scripted.prompts).toHaveLength(1)
    expect(report.stages[0]?.status).toBe("failed")
    expect(report.stages[0]?.error).toContain("Workflow budget exceeded: cost $0.0300 > $0.0200")
    expect(report.stages[1]?.status).toBe("skipped")
    expect(report.cost).toBe(0.03)
    expect(report.tokens?.input).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("live budget watch interrupts an expensive execution", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-live-budget-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "live-budget-demo",
        budget: { cost: 0.01 },
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 3 }],
      }),
    )
    const location = { directory: root }
    const interrupts: string[] = []
    const prompts: string[] = []
    let releaseExecution!: () => void
    const executionInterrupted = new Promise<void>((resolve) => {
      releaseExecution = resolve
    })
    const usage = {
      cost: 0.02,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-live-budget",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () => Promise.resolve({ id: "session-live-budget", cost: usage.cost, tokens: usage.tokens }),
        prompt: (input: { readonly sessionID: string; readonly text: string }) => {
          prompts.push(input.text)
          return Promise.resolve({})
        },
        interrupt: (input: { readonly sessionID: string }) => {
          interrupts.push(input.sessionID)
          releaseExecution()
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            await executionInterrupted
            yield {
              type: "session.execution.interrupted",
              created: 2,
              data: { sessionID: "session-live-budget", reason: "user" },
            }
          },
        }),
      },
      message: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "message-live-budget",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: "partial output" }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client completes only after the live budget watch interrupts it.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("failed")
    expect(prompts).toHaveLength(1)
    expect(interrupts).toEqual(["session-live-budget"])
    expect(report.stages[0]?.attempts).toHaveLength(1)
    expect(report.stages[0]?.error).toContain("Stage interrupted: user")
    expect(report.stages[0]?.error).toContain("Workflow budget exceeded: cost $0.0200 > $0.0100")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("late budget poll does not interrupt a completed session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-late-budget-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "late-budget-demo",
        budget: { cost: 0.01 },
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}" }],
      }),
    )
    const location = { directory: root }
    const interrupts: string[] = []
    const usage = {
      cost: 0.02,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    let usageRequests = 0
    let releaseUsage!: (value: typeof usage) => void
    const firstUsage = new Promise<typeof usage>((resolve) => {
      releaseUsage = resolve
    })
    const scripted = {
      sessions: {
        create: () =>
          Promise.resolve({
            id: "session-late-budget",
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          }),
        get: () => {
          usageRequests += 1
          if (usageRequests === 1) {
            return firstUsage.then((value) => ({ id: "session-late-budget", cost: value.cost, tokens: value.tokens }))
          }
          return Promise.resolve({ id: "session-late-budget", cost: usage.cost, tokens: usage.tokens })
        },
        prompt: () => Promise.resolve({}),
        interrupt: (input: { readonly sessionID: string }) => {
          interrupts.push(input.sessionID)
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "server.connected" }
            yield { type: "session.execution.succeeded", created: 2, data: { sessionID: "session-late-budget" } }
          },
        }),
      },
      message: {
        list: () =>
          Promise.resolve({
            data: [
              {
                id: "message-late-budget",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: "implemented" }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client holds the first live usage poll until after terminal publication.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })
    releaseUsage(usage)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(report.status).toBe("failed")
    expect(report.stages[0]?.error).toContain("Workflow budget exceeded: cost $0.0200 > $0.0100")
    expect(interrupts).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("review-driven repair loops the target stage until approval", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-loop-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "review-loop-demo",
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          { id: "verify", agent: "builder", prompt: "Verify {{stage.implement.output}}" },
          {
            id: "review",
            agent: "builder",
            prompt: "Review {{stage.verify.output}}",
            review: { target: "implement", maxRepairs: 1 },
          },
        ],
      }),
    )
    const scripted = usageClient(
      root,
      () => ({
        cost: 0.01,
        tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      0,
      (sessionID) => {
        if (sessionID === "session-3") return "Missing regression coverage\nOPENCODEX_REVIEW: changes-requested"
        if (sessionID === "session-6") return "The repair is sufficient\nOPENCODEX_REVIEW: approved"
        return `implemented by ${sessionID}`
      },
    )

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("passed")
    expect(scripted.prompts).toHaveLength(6)
    expect(scripted.prompts[2]).toContain("## Review verdict contract")
    expect(scripted.prompts[3]).toContain("## Repair required")
    expect(scripted.prompts[3]).toContain("Missing regression coverage")
    expect(scripted.prompts[3]).toContain("implemented by session-1")

    const implement = report.stages.find((stage) => stage.id === "implement")
    const verify = report.stages.find((stage) => stage.id === "verify")
    const review = report.stages.find((stage) => stage.id === "review")
    expect(implement?.attempts.map((attempt) => attempt.index)).toEqual([1, 2])
    expect(verify?.attempts.map((attempt) => attempt.index)).toEqual([1, 2])
    expect(review?.attempts.map((attempt) => attempt.index)).toEqual([1, 2])
    expect(implement?.cost).toBe(0.02)
    expect(verify?.cost).toBe(0.02)
    expect(review?.cost).toBe(0.02)
    expect(report.cost).toBe(0.06)
    expect(await Bun.file(path.join(report.runDirectory, "stages", "implement.attempt-2.md")).text()).toBe(
      "implemented by session-4",
    )
    expect(await Bun.file(path.join(report.runDirectory, "stages", "review.attempt-2.md")).text()).toBe(
      "The repair is sufficient\nOPENCODEX_REVIEW: approved",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("review-driven repair loop fails after exhausting repairs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-exhausted-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "review-exhausted-demo",
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          {
            id: "review",
            agent: "builder",
            prompt: "Review {{stage.implement.output}}",
            review: { target: "implement", maxRepairs: 1 },
          },
          { id: "publish", agent: "builder", prompt: "Publish {{stage.review.output}}" },
        ],
      }),
    )
    const scripted = usageClient(
      root,
      () => ({
        cost: 0.01,
        tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      0,
      (sessionID) =>
        sessionID === "session-2" || sessionID === "session-4"
          ? "Still broken\nOPENCODEX_REVIEW: changes-requested"
          : `implemented by ${sessionID}`,
    )

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("failed")
    expect(scripted.prompts).toHaveLength(4)
    expect(report.stages.find((stage) => stage.id === "review")?.error).toBe(
      "Review requested changes after 1 repair",
    )
    expect(report.stages.find((stage) => stage.id === "publish")?.status).toBe("skipped")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("review verdict validation uses configured self-healing attempts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-retry-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "review-retry-demo",
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          {
            id: "review",
            agent: "builder",
            prompt: "Review {{stage.implement.output}}",
            attempts: 2,
            review: { target: "implement" },
          },
        ],
      }),
    )
    const scripted = usageClient(
      root,
      () => ({
        cost: 0.01,
        tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      0,
      (sessionID) => {
        if (sessionID === "session-2") return "Looks acceptable, but no machine-readable verdict"
        if (sessionID === "session-3") return "Approved\nOPENCODEX_REVIEW: approved"
        return `implemented by ${sessionID}`
      },
    )

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("passed")
    expect(scripted.prompts).toHaveLength(3)
    expect(scripted.prompts[2]).toContain("## Repair required")
    expect(scripted.prompts[2]).toContain("Review verdict missing or ambiguous")
    expect(report.stages.find((stage) => stage.id === "review")?.attempts.map((attempt) => attempt.index)).toEqual([1, 2])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("event stream disconnect interrupts the active attempt before repair", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-disconnect-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "disconnect-demo",
        agents: { builder: {} },
        stages: [{ id: "implement", agent: "builder", prompt: "Implement {{task}}", attempts: 2 }],
      }),
    )
    const interrupts: string[] = []
    const location = { directory: root }
    let sessionsCreated = 0
    let subscriptions = 0
    const scripted = {
      sessions: {
        create: () => {
          sessionsCreated += 1
          return Promise.resolve({
            id: `session-${sessionsCreated}`,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            location,
          })
        },
        get: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            id: input.sessionID,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        prompt: () => Promise.resolve({}),
        interrupt: (input: { readonly sessionID: string }) => {
          interrupts.push(input.sessionID)
          return Promise.resolve({ interrupted: true })
        },
      },
      events: {
        subscribe: () => {
          subscriptions += 1
          const subscription = subscriptions
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: "server.connected" }
              if (subscription === 1) return
              yield { type: "session.execution.succeeded", created: 2, data: { sessionID: "session-2" } }
            },
          }
        },
      },
      message: {
        list: (input: { readonly sessionID: string }) =>
          Promise.resolve({
            data: [
              {
                id: `message-${input.sessionID}`,
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: { providerID: "test", id: "scripted" },
                content: [{ type: "text", text: `output ${input.sessionID}` }],
              },
            ],
            cursor: {},
          }),
      },
      shell: {},
      permission: {},
    }
    // SAFETY: this scripted client drops the first event stream before terminal publication to exercise disconnect cleanup.
    const client = scripted as unknown as HarnessClient

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client,
    })

    expect(report.status).toBe("passed")
    expect(interrupts).toEqual(["session-1"])
    expect(report.stages[0]?.attempts.map((attempt) => attempt.index)).toEqual([1, 2])
    expect(report.stages[0]?.attempts[0]?.error).toBe("OpenCode event stream disconnected during the stage")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("review stage fails when verdicts conflict", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-verdict-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "review-verdict-demo",
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          {
            id: "review",
            agent: "builder",
            prompt: "Review {{stage.implement.output}}",
            review: { target: "implement" },
          },
        ],
      }),
    )
    const scripted = usageClient(
      root,
      () => ({
        cost: 0.01,
        tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      0,
      (sessionID) =>
        sessionID === "session-2"
          ? "OPENCODEX_REVIEW: changes-requested\n  OPENCODEX_REVIEW: approved"
          : "Looks acceptable, but no machine-readable verdict",
    )

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("failed")
    expect(scripted.prompts).toHaveLength(2)
    expect(report.stages.find((stage) => stage.id === "review")?.error).toBe(
      "Review verdict missing or ambiguous; expected exactly one OPENCODEX_REVIEW line",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})



test("review is not marked passed when repair verification fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-verify-fail-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "review-verify-fail-demo",
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          {
            id: "verify",
            agent: "builder",
            prompt: "Verify {{stage.implement.output}}",
            budget: { cost: 0.015 },
          },
          {
            id: "review",
            agent: "builder",
            prompt: "Review {{stage.verify.output}}",
            review: { target: "implement", maxRepairs: 1 },
          },
        ],
      }),
    )
    const scripted = usageClient(
      root,
      () => ({
        cost: 0.01,
        tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      0,
      (sessionID) =>
        sessionID === "session-3" ? "Repair it\nOPENCODEX_REVIEW: changes-requested" : `implemented by ${sessionID}`,
    )

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(report.status).toBe("failed")
    expect(scripted.prompts).toHaveLength(5)
    expect(report.stages.find((stage) => stage.id === "verify")?.status).toBe("failed")
    expect(report.stages.find((stage) => stage.id === "review")?.status).toBe("failed")
    expect(report.stages.find((stage) => stage.id === "review")?.error).toBe(
      "Intermediate stage verify failed before re-review",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("review repair budgets count reused stage usage once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-budget-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "review-budget-demo",
        budget: { cost: 0.035 },
        agents: { builder: {} },
        stages: [
          { id: "implement", agent: "builder", prompt: "Implement {{task}}" },
          {
            id: "review",
            agent: "builder",
            prompt: "Review {{stage.implement.output}}",
            review: { target: "implement", maxRepairs: 1 },
          },
        ],
      }),
    )
    const scripted = usageClient(
      root,
      () => ({
        cost: 0.01,
        tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
      0,
      (sessionID) => {
        if (sessionID === "session-2") return "Repair it\nOPENCODEX_REVIEW: changes-requested"
        if (sessionID === "session-4") return "Approved\nOPENCODEX_REVIEW: approved"
        return `implemented by ${sessionID}`
      },
    )

    const report = await runWorkflow({
      workflow: workflowFile,
      task: "demo task",
      directory: root,
      artifacts: path.join(root, "artifacts"),
      client: scripted.client,
    })

    expect(scripted.prompts).toHaveLength(4)
    expect(report.status).toBe("failed")
    expect(report.stages.find((stage) => stage.id === "review")?.error).toContain(
      "Workflow budget exceeded: cost $0.0400 > $0.0350",
    )
    expect(report.cost).toBe(0.04)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function usageClient(
  root: string,
  usage: (attempt: number) => {
    cost: number
    tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  },
  gateExit = 1,
  output = (sessionID: string) => `${sessionID} output`,
) {
  const prompts: string[] = []
  const location = { directory: root }
  const usages = new Map<string, ReturnType<typeof usage>>()
  let created = 0
  let currentSession = ""
  const scripted = {
    sessions: {
      create: () => {
        created += 1
        currentSession = `session-${created}`
        usages.set(currentSession, usage(created))
        return Promise.resolve({
          id: currentSession,
          projectID: "project",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
          location,
        })
      },
      get: (input: { readonly sessionID: string }) => {
        const sessionUsage = usages.get(input.sessionID)
        return Promise.resolve({
          id: input.sessionID,
          cost: sessionUsage?.cost ?? 0,
          tokens: sessionUsage?.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      },
      prompt: (input: { readonly sessionID: string; readonly text: string }) => {
        prompts.push(input.text)
        return Promise.resolve({})
      },
      interrupt: () => Promise.resolve({ interrupted: true }),
    },
    events: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "server.connected" }
          yield { type: "session.execution.succeeded", created: 2, data: { sessionID: currentSession } }
        },
      }),
    },
    message: {
      list: (input: { readonly sessionID: string }) =>
        Promise.resolve({
          data: [
            {
              id: `message-${input.sessionID}`,
              time: { created: 2 },
              type: "assistant",
              agent: "build",
              model: { providerID: "test", id: "scripted" },
              content: [{ type: "text", text: output(input.sessionID) }],
            },
          ],
          cursor: {},
        }),
    },
    shell: {
      create: () =>
        Promise.resolve({
          location,
          data: {
            id: `shell-${created}`,
            status: "exited",
            command: "check",
            cwd: root,
            shell: "test",
            file: "output",
            exit: gateExit,
            metadata: {},
            time: { started: 1, completed: 2 },
          },
        }),
      get: (input: { readonly id: string }) =>
        Promise.resolve({ location, data: { id: input.id, status: "exited", exit: gateExit } }),
      output: () =>
        Promise.resolve({
          location,
          data: { output: gateExit === 0 ? "" : "gate failure", cursor: 0, size: 0, truncated: false },
        }),
      remove: () => Promise.resolve(),
    },
    permission: {},
  }
  // SAFETY: this scripted client implements the surfaces exercised by budgeted workflow runs.
  return { client: scripted as unknown as HarnessClient, prompts }
}
