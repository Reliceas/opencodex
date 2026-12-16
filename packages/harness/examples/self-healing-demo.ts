import { mkdtemp } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runWorkflow } from "../src/run"
import type { HarnessClient } from "../src/run"
import { renderArtifactHtml, scanRunArtifacts } from "../src/summary"

const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-demo-"))
const workflowFile = path.join(root, "workflow.json")
await Bun.write(
  workflowFile,
  JSON.stringify(
    {
      name: "scripted-self-healing-demo",
      agents: { builder: {} },
      stages: [
        {
          id: "implement",
          title: "Implement the feature",
          agent: "builder",
          prompt: "Implement {{task}}",
          attempts: 2,
          gates: [{ command: "check implementation", timeout: 5_000 }],
        },
      ],
    },
    null,
    2,
  ),
)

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
        projectID: "demo-project",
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
            ? { input: 120, output: 80, reasoning: 10, cache: { read: 0, write: 0 } }
            : { input: 180, output: 110, reasoning: 15, cache: { read: 0, write: 0 } },
      }),
    prompt: () => Promise.resolve({}),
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
            model: { providerID: "demo", id: "scripted" },
            content: [
              {
                type: "text",
                text:
                  input.sessionID === "session-1"
                    ? "Implemented the feature, but validation found trailing whitespace."
                    : "Repaired the trailing whitespace and kept the existing implementation intact.",
              },
            ],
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
          command: "check implementation",
          cwd: root,
          shell: "demo",
          file: "output",
          exit: created === 1 ? 1 : 0,
          metadata: {},
          time: { started: 1, completed: 2 },
        },
      }),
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
          output: input.id === "shell-1" ? "src/feature.ts:12: trailing whitespace\n" : "",
          cursor: 0,
          size: 0,
          truncated: false,
        },
      }),
    remove: () => Promise.resolve(),
  },
  permission: {},
}
// SAFETY: this demo intentionally scripts the HarnessClient boundary so the control-plane artifact contract is reproducible without provider credentials.
const client = scripted as unknown as HarnessClient

const report = await runWorkflow({
  workflow: workflowFile,
  task: "add input validation",
  directory: root,
  artifacts: path.join(root, "artifacts"),
  client,
})

console.log(`status: ${report.status}`)
console.log(`attempts: ${report.stages[0]?.attempts.length ?? 0}`)
console.log(`run directory: ${report.runDirectory}`)
console.log(`markdown report: ${path.join(report.runDirectory, "run.md")}`)
console.log(`machine report: ${path.join(report.runDirectory, "run.json")}`)

if (process.argv.includes("--dashboard")) {
  const scan = await scanRunArtifacts(path.join(root, "artifacts"))
  const dashboard = path.join(root, "harness-dashboard.html")
  await Bun.write(dashboard, renderArtifactHtml(scan))
  console.log(`html dashboard: ${dashboard}`)
}
