import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runWorkflow } from "../src/run"
import type { HarnessClient } from "../src/run"

test("runs stages in order and writes durable artifacts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-test-"))
  try {
    const workflowFile = path.join(root, "workflow.json")
    await Bun.write(
      workflowFile,
      JSON.stringify({
        name: "scripted-demo",
        agents: { planner: {}, builder: {} },
        stages: [
          { id: "plan", agent: "planner", prompt: "Plan {{task}}" },
          {
            id: "implement",
            agent: "builder",
            prompt: "Implement using {{stage.plan.output}}",
            gates: [{ command: "exit 0", timeout: 5_000 }],
          },
        ],
      }),
    )

    const prompts: string[] = []
    const outputs = new Map<string, string>()
    const waiters = new Set<() => void>()
    let currentSession = ""
    let created = 0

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
            tokens: {},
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
                content: [{ type: "text", text: outputs.get(input.sessionID) ?? "" }],
              },
            ],
            cursor: {},
          }),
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
    expect(await Bun.file(path.join(report.runDirectory, "workflow.json")).exists()).toBe(true)
    expect(await Bun.file(path.join(report.runDirectory, "run.json")).exists()).toBe(true)
    expect(await Bun.file(path.join(report.runDirectory, "run.md")).text()).toContain("scripted-demo")
    expect(await Bun.file(path.join(report.runDirectory, "stages", "plan.md")).text()).toBe("scripted plan output")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
