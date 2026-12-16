import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseModelReference } from "../src/model"
import { renderReportMarkdown } from "../src/report"
import { executeGate } from "../src/run"
import type { HarnessClient } from "../src/run"
import { loadWorkflow, parseWorkflow, renderTemplate, WorkflowError } from "../src/workflow"

describe("workflow", () => {
  test("loads the autonomous feature example", async () => {
    const workflow = await loadWorkflow(fileURLToPath(new URL("../examples/autonomous-feature.json", import.meta.url)))

    expect(workflow.name).toBe("autonomous-feature")
    expect(workflow.stages.map((stage) => stage.id)).toEqual(["plan", "implement", "review"])
    expect(workflow.agents.planner.permissions).toBe("read-only")
    expect(workflow.budget).toEqual({ cost: 1, tokens: 200_000 })
    expect(workflow.stages.find((stage) => stage.id === "implement")?.attempts).toBe(2)
    expect(workflow.stages.find((stage) => stage.id === "implement")?.budget).toEqual({ cost: 0.5, tokens: 100_000 })
    expect(workflow.stages.find((stage) => stage.id === "review")?.review).toEqual({ target: "implement", maxRepairs: 1 })
  })

  test("loads YAML workflow definitions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `version: 1
name: yaml-demo
budget:
  cost: 0.25
agents:
  builder:
    permissions: workspace-write
stages:
  - id: implement
    agent: builder
    attempts: 2
    budget:
      tokens: 1000
    prompt: |
      Implement {{task}}
      Keep tests passing.
gates:
  - command: bun test
    optional: true
`,
      )

      const workflow = await loadWorkflow(file)

      expect(workflow.name).toBe("yaml-demo")
      expect(workflow.budget?.cost).toBe(0.25)
      expect(workflow.budget?.tokens).toBeUndefined()
      expect(workflow.agents.builder.permissions).toBe("workspace-write")
      expect(workflow.stages[0]?.attempts).toBe(2)
      expect(workflow.stages[0]?.budget?.cost).toBeUndefined()
      expect(workflow.stages[0]?.budget?.tokens).toBe(1000)
      expect(workflow.stages[0]?.prompt).toBe("Implement {{task}}\nKeep tests passing.\n")
      expect(workflow.gates[0]?.optional).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("preserves numeric-looking YAML agent keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-key-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `name: yaml-key-demo
agents:
  01: {}
stages:
  - id: implement
    agent: "01"
    prompt: Implement {{task}}
`,
      )

      const workflow = await loadWorkflow(file)

      expect(Object.keys(workflow.agents)).toEqual(["01"])
      expect(workflow.stages[0]?.agent).toBe("01")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("preserves distinct numeric-looking YAML agent keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-distinct-key-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `name: yaml-distinct-key-demo
agents:
  01: {}
  1: {}
stages:
  - id: implement
    agent: "01"
    prompt: Implement {{task}}
`,
      )

      const workflow = await loadWorkflow(file)

      expect(Object.keys(workflow.agents).sort()).toEqual(["01", "1"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("preserves YAML aliases used as agent keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-alias-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `name: yaml-alias-demo
description: &builder builder
agents:
  ? *builder
  : {}
stages:
  - id: implement
    agent: builder
    prompt: Implement {{task}}
`,
      )

      const workflow = await loadWorkflow(file)

      expect(Object.keys(workflow.agents)).toEqual(["builder"])
      expect(workflow.stages[0]?.agent).toBe("builder")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("preserves anchors on normalized YAML agent keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-anchor-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `name: yaml-anchor-demo
agents:
  ? &builder builder
  : {}
stages:
  - id: implement
    agent: *builder
    prompt: Implement {{task}}
`,
      )

      const workflow = await loadWorkflow(file)

      expect(Object.keys(workflow.agents)).toEqual(["builder"])
      expect(workflow.stages[0]?.agent).toBe("builder")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("supports repeated YAML merge directives", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-merge-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `%YAML 1.1
---
name: yaml-merge-demo
agents:
  base-model: &base-model
    model:
      providerID: openai
      id: gpt
  base-permissions: &base-permissions
    permissions: read-only
  builder:
    <<: *base-model
    <<: *base-permissions
stages:
  - id: implement
    agent: builder
    prompt: Implement {{task}}
`,
      )

      const workflow = await loadWorkflow(file)

      expect(workflow.agents.builder.model).toEqual({ providerID: "openai", id: "gpt", variant: undefined })
      expect(workflow.agents.builder.permissions).toBe("read-only")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("rejects collection YAML keys instead of overwriting agents", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-collection-key-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `name: yaml-collection-key-demo
agents:
  ? [builder]
  : {}
stages:
  - id: implement
    agent: builder
    prompt: Implement {{task}}
`,
      )

      await expect(loadWorkflow(file)).rejects.toThrow("YAML mapping keys must be scalars or aliases to scalars")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("rejects YAML keys made duplicate by numeric coercion", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-harness-yaml-duplicate-test-"))
    try {
      const file = path.join(root, "workflow.yaml")
      await Bun.write(
        file,
        `name: yaml-duplicate-demo
agents:
  1: {}
  "1": {}
stages:
  - id: implement
    agent: "1"
    prompt: Implement {{task}}
`,
      )

      await expect(loadWorkflow(file)).rejects.toThrow("Map keys must be unique")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("renders task and stage variables", () => {
    const rendered = renderTemplate("Task: {{task}}\nPlan: {{ stage.plan.output }}", {
      task: "add tests",
      "stage.plan.output": "1. inspect\n2. edit",
    })

    expect(rendered).toBe("Task: add tests\nPlan: 1. inspect\n2. edit")
  })

  test("rejects an unknown stage agent", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: {},
        stages: [{ id: "plan", agent: "missing", prompt: "hello" }],
      }),
    ).toThrow(WorkflowError)
  })

  test("rejects unsafe stage ids", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "../escape", agent: "build", prompt: "hello" }],
      }),
    ).toThrow(WorkflowError)
  })

  test("rejects unknown fields", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: { permission: "read-only" } },
        stages: [{ id: "plan", agent: "build", prompt: "hello" }],
      }),
    ).toThrow("unknown field")
  })

  test("parses and validates stage output contracts", () => {
    const workflow = parseWorkflow({
      name: "validation",
      agents: { build: {} },
      stages: [
        {
          id: "implement",
          agent: "build",
          prompt: "hello",
          validate: { pattern: "^DONE", contains: ["summary"], json: true },
        },
      ],
    })

    expect(workflow.stages[0]?.validate).toEqual({ pattern: "^DONE", contains: ["summary"], json: true })
    expect(
      parseWorkflow({
        name: "whitespace-validation",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", validate: { contains: ["\n\n"] } }],
      }).stages[0]?.validate?.contains,
    ).toEqual(["\n\n"])

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", validate: { pattern: "[" } }],
      }),
    ).toThrow("valid JavaScript regular expression")

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", validate: {} }],
      }),
    ).toThrow("must define pattern, contains or json")
  })

  test("parses and validates human approval stages", () => {
    const workflow = parseWorkflow({
      name: "approval",
      agents: { build: {} },
      stages: [{ id: "implement", agent: "build", prompt: "hello", humanApproval: true, timeout: 60_000 }],
    })

    expect(workflow.stages[0]?.humanApproval).toBe(true)
    expect(
      parseWorkflow({
        name: "approval-workflow-timeout",
        timeout: 60_000,
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", humanApproval: true }],
      }).stages[0]?.humanApproval,
    ).toBe(true)
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", humanApproval: "yes" }],
      }),
    ).toThrow("workflow.stages[0].humanApproval")

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", humanApproval: true }],
      }),
    ).toThrow("humanApproval without a stage or workflow timeout")
  })

  test("rejects JSON output validation on structured reviews", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [
          { id: "implement", agent: "build", prompt: "hello" },
          {
            id: "review",
            agent: "build",
            prompt: "review",
            review: { target: "implement" },
            validate: { json: true },
          },
        ],
      }),
    ).toThrow("cannot require JSON output and use the review verdict contract")
  })

  test("parses and validates workflow timeouts", () => {
    const workflow = parseWorkflow({
      name: "timeout",
      timeout: 60_000,
      agents: { build: {} },
      stages: [{ id: "implement", agent: "build", prompt: "hello" }],
    })

    expect(workflow.timeout).toBe(60_000)
    expect(() =>
      parseWorkflow({
        name: "broken",
        timeout: 0,
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello" }],
      }),
    ).toThrow("workflow.timeout")
  })

  test("rejects invalid budget values", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", budget: { cost: 0 } }],
      }),
    ).toThrow("workflow.stages[0].budget.cost")

    expect(() =>
      parseWorkflow({
        name: "broken",
        budget: { tokens: 1.5 },
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello" }],
      }),
    ).toThrow("workflow.budget.tokens")

    expect(() =>
      parseWorkflow({
        name: "broken",
        budget: {},
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello" }],
      }),
    ).toThrow("workflow.budget must define cost or tokens")
  })


  test("rejects invalid review targets", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [
          { id: "implement", agent: "build", prompt: "hello" },
          { id: "review", agent: "build", prompt: "review", review: { target: "missing" } },
        ],
      }),
    ).toThrow("reviews unknown target")

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [
          { id: "review", agent: "build", prompt: "review", review: { target: "implement" } },
          { id: "implement", agent: "build", prompt: "hello" },
        ],
      }),
    ).toThrow("must review an earlier stage")

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [
          { id: "implement", agent: "build", prompt: "hello" },
          { id: "review", agent: "build", prompt: "review", review: { target: "implement", maxRepairs: 0 } },
        ],
      }),
    ).toThrow("workflow.stages[1].review.maxRepairs")

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [
          { id: "implement", agent: "build", prompt: "hello" },
          { id: "review-one", agent: "build", prompt: "review", review: { target: "implement" } },
          { id: "review-two", agent: "build", prompt: "review", review: { target: "implement" } },
        ],
      }),
    ).toThrow("cannot repair across review stage review-one")
  })

  test("rejects non-positive retry attempts", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "hello", attempts: 0 }],
      }),
    ).toThrow("workflow.stages[0].attempts")
  })

  test("rejects references to unknown or incomplete stages", () => {
    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [{ id: "implement", agent: "build", prompt: "Use {{stage.plan.output}}" }],
      }),
    ).toThrow("unknown stage output")

    expect(() =>
      parseWorkflow({
        name: "broken",
        agents: { build: {} },
        stages: [
          { id: "plan", agent: "build", prompt: "Use {{stage.review.output}}" },
          { id: "review", agent: "build", prompt: "review" },
        ],
      }),
    ).toThrow("before that stage has completed")
  })
})

describe("model references", () => {
  test("parses provider, model and variant", () => {
    expect(parseModelReference("openai/gpt-5#high")).toEqual({ providerID: "openai", id: "gpt-5", variant: "high" })
  })

  test("rejects a missing provider separator", () => {
    expect(() => parseModelReference("gpt-5")).toThrow("provider/model")
  })
})

describe("run reports", () => {
  test("renders stage and gate summaries", () => {
    const markdown = renderReportMarkdown({
      id: "run",
      workflow: "autonomous-feature",
      task: "add tests",
      directory: "project",
      status: "passed",
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      runDirectory: "artifacts/run",
      cost: 0.0123,
      tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      stages: [
        {
          id: "plan",
          agent: "planner",
          status: "passed",
          output: "plan",
          sessionID: "session-1",
          cost: 0.0123,
          tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          gates: [],
          attempts: [
            {
              index: 1,
              startedAt: "2026-01-01T00:00:00.000Z",
              completedAt: "2026-01-01T00:01:00.000Z",
              sessionID: "session-1",
              cost: 0.0123,
              tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
              output: "plan",
              gates: [],
            },
          ],
        },
      ],
      gates: [
        {
          command: "bun \u001b[31mtest\u001b[0m",
          cwd: "project",
          status: "passed",
          optional: false,
          stdout: "",
          stderr: "",
          durationMs: 1,
        },
      ],
    })

    expect(markdown).toContain("- Model usage: $0.0123, 10/20/0")
    expect(markdown).toContain("| plan | passed | planner | 1 | $0.0123 | 10/20/0 | session-1 |  |")
    expect(markdown).toContain("| workflow | bun test | passed |  |")
  })
})

describe("quality gates", () => {
  test("passes a zero-exit command", async () => {
    const result = await executeGate(shellClient(0), { command: "exit 0", timeout: 5_000 }, process.cwd())

    expect(result.status).toBe("passed")
    expect(result.exitCode).toBe(0)
  })

  test("fails a non-zero-exit command", async () => {
    const result = await executeGate(shellClient(7), { command: "exit 7", timeout: 5_000 }, process.cwd())

    expect(result.status).toBe("failed")
    expect(result.exitCode).toBe(7)
  })

  test("records cancellation instead of reporting an optional gate failure", async () => {
    const controller = new AbortController()
    const pending = executeGate(
      shellClient(0, { status: "running" }),
      { command: "sleep 60", optional: true },
      process.cwd(),
      controller.signal,
    )
    controller.abort()
    const result = await pending

    expect(result.status).toBe("interrupted")
    expect(result.error).toBe("Workflow interrupted")
  })

  test("keeps failure diagnostics at the end of verbose output", async () => {
    const output = `${"verbose output\n".repeat(5_000)}final compiler error`
    const result = await executeGate(shellClient(1, { output }), { command: "check" }, process.cwd())

    expect(result.stdout).toContain("clipped")
    expect(result.stdout).toContain("final compiler error")
  })

  test("keeps a passed gate passing when output diagnostics cannot be read", async () => {
    const result = await executeGate(
      shellClient(0, { outputError: "output unavailable" }),
      { command: "check" },
      process.cwd(),
    )

    expect(result.status).toBe("passed")
    expect(result.error).toBe("Failed to read gate output: output unavailable")
  })
})

function shellClient(exit: number, options?: { status?: string; output?: string; outputError?: string }): HarnessClient {
  const location = { directory: process.cwd() }
  const data = {
    id: "shell-test",
    status: options?.status ?? "exited",
    command: "exit",
    cwd: process.cwd(),
    shell: "test",
    file: "output",
    exit,
    metadata: {},
    time: { started: 1, completed: 2 },
  }
  const client = {
    shell: {
      create: () => Promise.resolve({ location, data }),
      get: () => Promise.resolve({ location, data }),
      output: (input?: { readonly cursor?: number; readonly limit?: number }) => {
        if (options?.outputError) return Promise.reject(new Error(options.outputError))
        const bytes = Buffer.from(options?.output ?? "", "utf8")
        const cursor = input?.cursor ?? 0
        const end = Math.min(bytes.length, cursor + (input?.limit ?? 65_536))
        return Promise.resolve({
          location,
          data: { output: bytes.subarray(cursor, end).toString("utf8"), cursor: end, size: bytes.length, truncated: false },
        })
      },
      remove: () => Promise.resolve(),
    },
  }
  // SAFETY: only the shell surface is used by executeGate; the test does not need unrelated harness client namespaces.
  return client as unknown as HarnessClient
}
