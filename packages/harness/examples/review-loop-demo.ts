import { mkdtemp } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runWorkflow } from "../src/run"
import type { HarnessClient } from "../src/run"

const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-review-demo-"))
const workflowFile = path.join(root, "workflow.json")
await Bun.write(
  workflowFile,
  JSON.stringify(
    {
      name: "scripted-review-loop-demo",
      budget: { cost: 0.1, tokens: 2_000 },
      agents: { builder: {}, reviewer: {} },
      stages: [
        {
          id: "implement",
          title: "Implement the feature",
          agent: "builder",
          prompt: "Implement {{task}}",
          budget: { cost: 0.05, tokens: 900 },
        },
        {
          id: "verify",
          title: "Verify the implementation",
          agent: "builder",
          prompt: "Verify this implementation:\n{{stage.implement.output}}",
        },
        {
          id: "review",
          title: "Review the verified implementation",
          agent: "reviewer",
          prompt: "Review this verified implementation:\n{{stage.verify.output}}",
          review: { target: "implement", maxRepairs: 1 },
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
const costs: Record<string, number> = {
  "session-1": 0.01,
  "session-2": 0.005,
  "session-3": 0.008,
  "session-4": 0.02,
  "session-5": 0.007,
  "session-6": 0.009,
}
const outputs: Record<string, string> = {
  "session-1": "Implemented the feature, but regression coverage is missing.",
  "session-2": "Verification notes: the main path is present, but regression coverage was not checked.",
  "session-3": "The implementation is incomplete because regression coverage is missing.\nOPENCODEX_REVIEW: changes-requested",
  "session-4": "Repaired the implementation and added regression coverage while keeping the existing work intact.",
  "session-5": "Verification passed: the implementation and regression coverage are both present.",
  "session-6": "The repaired implementation is complete and sufficiently verified.\nOPENCODEX_REVIEW: approved",
}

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
        cost: costs[input.sessionID] ?? 0,
        tokens: { input: 60, output: 40, reasoning: 10, cache: { read: 0, write: 0 } },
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
            content: [{ type: "text", text: outputs[input.sessionID] ?? "" }],
          },
        ],
        cursor: {},
      }),
  },
  shell: {
    create: () => Promise.reject(new Error("the review-loop demo does not use shell gates")),
    get: () => Promise.reject(new Error("the review-loop demo does not use shell gates")),
    output: () => Promise.reject(new Error("the review-loop demo does not use shell gates")),
    remove: () => Promise.resolve(),
  },
  permission: {},
}
// SAFETY: this demo intentionally scripts the HarnessClient boundary so the review-loop artifact contract is reproducible without provider credentials.
const client = scripted as unknown as HarnessClient

const report = await runWorkflow({
  workflow: workflowFile,
  task: "add input validation",
  directory: root,
  artifacts: path.join(root, "artifacts"),
  client,
})

console.log(`status: ${report.status}`)
console.log(`sessions: ${created}`)
console.log(`implement attempts: ${report.stages.find((stage) => stage.id === "implement")?.attempts.length ?? 0}`)
console.log(`verify attempts: ${report.stages.find((stage) => stage.id === "verify")?.attempts.length ?? 0}`)
console.log(`review attempts: ${report.stages.find((stage) => stage.id === "review")?.attempts.length ?? 0}`)
console.log(`model cost: $${report.cost?.toFixed(3) ?? "0.000"}`)
console.log(`run directory: ${report.runDirectory}`)
console.log(`markdown report: ${path.join(report.runDirectory, "run.md")}`)
console.log(`machine report: ${path.join(report.runDirectory, "run.json")}`)
