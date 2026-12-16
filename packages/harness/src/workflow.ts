import { readFile } from "node:fs/promises"
import path from "node:path"
import { isAlias, isMap, isScalar, isSeq, parseDocument, Scalar } from "yaml"
import type { Document } from "yaml"

export type PermissionPreset = "read-only" | "workspace-write" | "unrestricted"

export type PermissionRule = {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

export type AgentSpec = {
  /** OpenCode agent id, for example `plan` or `build`. */
  readonly agent?: string
  readonly model?: {
    readonly id: string
    readonly providerID: string
    readonly variant?: string
  }
  readonly permissions?: PermissionPreset | ReadonlyArray<PermissionRule>
}

export type Budget = {
  /** Maximum cumulative model cost in USD. */
  readonly cost?: number
  /** Maximum cumulative input, output, reasoning and cache tokens. */
  readonly tokens?: number
}

export type ReviewSpec = {
  /** Earlier stage repaired when this review requests changes. */
  readonly target: string
  /** Maximum review-driven target repairs; defaults to 1. */
  readonly maxRepairs?: number
}

export type OutputValidation = {
  /** JavaScript regular expression that must match the final assistant output. */
  readonly pattern?: string
  /** Strings that must all appear in the final assistant output. */
  readonly contains?: ReadonlyArray<string>
  /** Requires the final assistant output to be valid JSON. */
  readonly json?: boolean
}

export type Gate = {
  readonly command: string
  /** Relative to the target directory unless absolute. */
  readonly cwd?: string
  /** Milliseconds before the command is killed. */
  readonly timeout?: number
  /** Optional gates are recorded but do not fail the run. */
  readonly optional?: boolean
}

export type Stage = {
  readonly id: string
  readonly title?: string
  /** Key in the workflow's `agents` object. */
  readonly agent: string
  readonly prompt: string
  /** Milliseconds before one stage attempt is interrupted. */
  readonly timeout?: number
  /** Maximum total attempts after failed execution or required gates; defaults to 1. */
  readonly attempts?: number
  /** Cumulative usage limit across all attempts of this stage. */
  readonly budget?: Budget
  /** Structured review verdict contract and target repair loop. */
  readonly review?: ReviewSpec
  /** Final assistant output contract validated before stage gates run. */
  readonly validate?: OutputValidation
  /** Leave permission requests for a connected human client instead of auto-rejecting them. */
  readonly humanApproval?: boolean
  readonly gates?: ReadonlyArray<Gate>
}

export type Workflow = {
  readonly version: 1
  readonly name: string
  readonly description?: string
  readonly agents: Readonly<Record<string, AgentSpec>>
  readonly stages: ReadonlyArray<Stage>
  /** Cumulative model-usage limit for the whole run. */
  readonly budget?: Budget
  /** Milliseconds before the whole workflow run is interrupted. */
  readonly timeout?: number
  readonly gates: ReadonlyArray<Gate>
}

export class WorkflowError extends Error {
  override readonly name = "WorkflowError"
}

export async function loadWorkflow(file: string): Promise<Workflow> {
  const source = await readFile(file, "utf8")
  const extension = path.extname(file).toLowerCase()
  const parsed = extension === ".yaml" || extension === ".yml" ? parseYamlWorkflow(source) : JSON.parse(source)
  return parseWorkflow(parsed as unknown)
}

function parseYamlWorkflow(source: string): unknown {
  const document = parseDocument(source, { uniqueKeys: yamlKeysEqual })
  const error = document.errors[0]
  if (error) throw error
  normalizeYamlKeys(document.contents, document)
  return document.toJS()
}

function yamlKeysEqual(a: unknown, b: unknown) {
  if (!isScalar(a) || !isScalar(b)) return a === b
  if (typeof a.value === "symbol" || typeof b.value === "symbol") return false
  return yamlScalarKeyText(a) === yamlScalarKeyText(b)
}

function yamlScalarKeyText(scalar: Scalar) {
  return typeof scalar.value === "string" ? scalar.value : (scalar.source ?? String(scalar.value))
}

function normalizeYamlKeys(node: unknown, document: Document) {
  if (isMap(node)) {
    const keys = new Set<string>()
    for (const pair of node.items) {
      const key = yamlKeyText(pair.key, document)
      if (key !== undefined) {
        if (keys.has(key)) throw new WorkflowError(`Duplicate YAML mapping key after string conversion: ${key}`)
        keys.add(key)
        const replacement = new Scalar(key)
        if (isScalar(pair.key) && pair.key.anchor) replacement.anchor = pair.key.anchor
        pair.key = replacement
      }
      normalizeYamlKeys(pair.value, document)
    }
    return
  }
  if (isSeq(node)) {
    for (const item of node.items) normalizeYamlKeys(item, document)
  }
}

function yamlKeyText(key: unknown, document: Document) {
  const scalar = isScalar(key) ? key : isAlias(key) ? resolveAliasScalar(key, document) : undefined
  if (scalar && typeof scalar.value === "symbol") return undefined
  if (scalar) return yamlScalarKeyText(scalar)
  throw new WorkflowError("YAML mapping keys must be scalars or aliases to scalars")
}

function resolveAliasScalar(key: unknown, document: Document) {
  if (!isAlias(key)) return undefined
  const resolved = key.resolve(document)
  return isScalar(resolved) ? resolved : undefined
}

export function parseWorkflow(input: unknown): Workflow {
  const root = object(input, "workflow")
  assertKeys(
    root,
    ["$schema", "version", "name", "description", "agents", "stages", "budget", "timeout", "gates"],
    "workflow",
  )
  const version = root.version ?? 1
  if (version !== 1) throw new WorkflowError(`workflow.version must be 1`)

  const agentsInput = root.agents === undefined ? {} : object(root.agents, "workflow.agents")
  const agents = Object.fromEntries(
    Object.entries(agentsInput).map(([name, value]) => [name, parseAgent(value, `workflow.agents.${name}`)]),
  )
  const stagesValue = array(root.stages, "workflow.stages")
  if (stagesValue.length === 0) throw new WorkflowError("workflow.stages must contain at least one stage")
  const timeout = root.timeout === undefined ? undefined : positiveInteger(root.timeout, "workflow.timeout")

  const stages = stagesValue.map((stage, index) => parseStage(stage, `workflow.stages[${index}]`))
  const ids = new Set<string>()
  for (const [index, stage] of stages.entries()) {
    if (ids.has(stage.id)) throw new WorkflowError(`Duplicate stage id: ${stage.id}`)
    ids.add(stage.id)
    if (!(stage.agent in agents)) throw new WorkflowError(`Stage ${stage.id} references unknown agent: ${stage.agent}`)
    if (stage.humanApproval && stage.timeout === undefined && timeout === undefined) {
      throw new WorkflowError(`Stage ${stage.id} uses humanApproval without a stage or workflow timeout`)
    }
    if (stage.review && stage.validate?.json) {
      throw new WorkflowError(`Stage ${stage.id} cannot require JSON output and use the review verdict contract`)
    }
    if (!stage.review) continue
    const target = stages.findIndex((candidate) => candidate.id === stage.review?.target)
    if (target === -1) throw new WorkflowError(`Stage ${stage.id} reviews unknown target: ${stage.review.target}`)
    if (target >= index) throw new WorkflowError(`Stage ${stage.id} must review an earlier stage`)
    if (stages[target]?.review) throw new WorkflowError(`Stage ${stage.id} cannot target another review stage`)
    const intermediateReview = stages.slice(target + 1, index).find((candidate) => candidate.review)
    if (intermediateReview) {
      throw new WorkflowError(`Stage ${stage.id} cannot repair across review stage ${intermediateReview.id}`)
    }
  }
  validateTemplateReferences(stages)

  return {
    version: 1,
    name: requiredString(root.name, "workflow.name"),
    description: optionalString(root.description, "workflow.description"),
    agents,
    stages,
    budget: parseBudget(root.budget, "workflow.budget"),
    timeout,
    gates: parseGates(root.gates, "workflow.gates"),
  }
}

export function renderTemplate(template: string, variables: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) => {
    const value = variables[key]
    if (value === undefined) throw new WorkflowError(`Missing template variable: ${key}`)
    return value
  })
}

function validateTemplateReferences(stages: ReadonlyArray<Stage>) {
  for (const [index, stage] of stages.entries()) {
    for (const key of templateKeys(stage.prompt)) {
      if (key === "task" || key === "run.directory" || key === "workflow.name") continue
      const match = /^stage\.([a-z0-9][a-z0-9-_]*)\.output$/.exec(key)
      if (!match) throw new WorkflowError(`Stage ${stage.id} uses unknown template variable: ${key}`)
      const referenced = stages.findIndex((candidate) => candidate.id === match[1])
      if (referenced === -1) throw new WorkflowError(`Stage ${stage.id} references unknown stage output: ${match[1]}`)
      if (referenced >= index) {
        throw new WorkflowError(`Stage ${stage.id} references ${match[1]} before that stage has completed`)
      }
    }
  }
}

function templateKeys(template: string) {
  return [...template.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((match) => match[1])
}

function parseAgent(input: unknown, path: string): AgentSpec {
  const value = object(input, path)
  assertKeys(value, ["agent", "model", "permissions"], path)
  const permissions =
    value.permissions === undefined ? undefined : parsePermissions(value.permissions, `${path}.permissions`)
  const model =
    value.model === undefined
      ? undefined
      : (() => {
          const raw = object(value.model, `${path}.model`)
          assertKeys(raw, ["id", "providerID", "variant"], `${path}.model`)
          return {
            id: requiredString(raw.id, `${path}.model.id`),
            providerID: requiredString(raw.providerID, `${path}.model.providerID`),
            variant: optionalString(raw.variant, `${path}.model.variant`),
          }
        })()
  return {
    agent: optionalString(value.agent, `${path}.agent`),
    model,
    permissions,
  }
}

function parseStage(input: unknown, path: string): Stage {
  const value = object(input, path)
  assertKeys(
    value,
    ["id", "title", "agent", "prompt", "timeout", "attempts", "budget", "review", "validate", "humanApproval", "gates"],
    path,
  )
  const id = requiredString(value.id, `${path}.id`)
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(id)) {
    throw new WorkflowError(`${path}.id must use lowercase letters, numbers, hyphens or underscores`)
  }
  return {
    id,
    title: optionalString(value.title, `${path}.title`),
    agent: requiredString(value.agent, `${path}.agent`),
    prompt: requiredString(value.prompt, `${path}.prompt`),
    timeout: value.timeout === undefined ? undefined : positiveInteger(value.timeout, `${path}.timeout`),
    attempts: value.attempts === undefined ? undefined : positiveInteger(value.attempts, `${path}.attempts`),
    budget: parseBudget(value.budget, `${path}.budget`),
    review: parseReview(value.review, `${path}.review`),
    validate: parseOutputValidation(value.validate, `${path}.validate`),
    humanApproval: optionalBoolean(value.humanApproval, `${path}.humanApproval`),
    gates: parseGates(value.gates, `${path}.gates`),
  }
}

function parseBudget(input: unknown, path: string): Budget | undefined {
  if (input === undefined) return undefined
  const budget = object(input, path)
  assertKeys(budget, ["cost", "tokens"], path)
  const cost = budget.cost === undefined ? undefined : positiveNumber(budget.cost, `${path}.cost`)
  const tokens = budget.tokens === undefined ? undefined : positiveInteger(budget.tokens, `${path}.tokens`)
  if (cost === undefined && tokens === undefined) throw new WorkflowError(`${path} must define cost or tokens`)
  return { cost, tokens }
}

function parseReview(input: unknown, path: string): ReviewSpec | undefined {
  if (input === undefined) return undefined
  const review = object(input, path)
  assertKeys(review, ["target", "maxRepairs"], path)
  const target = requiredString(review.target, `${path}.target`)
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(target)) {
    throw new WorkflowError(`${path}.target must use lowercase letters, numbers, hyphens or underscores`)
  }
  return {
    target,
    maxRepairs: review.maxRepairs === undefined ? undefined : positiveInteger(review.maxRepairs, `${path}.maxRepairs`),
  }
}

function parseOutputValidation(input: unknown, path: string): OutputValidation | undefined {
  if (input === undefined) return undefined
  const validation = object(input, path)
  assertKeys(validation, ["pattern", "contains", "json"], path)
  const pattern = optionalString(validation.pattern, `${path}.pattern`)
  if (pattern !== undefined) {
    try {
      new RegExp(pattern)
    } catch {
      throw new WorkflowError(`${path}.pattern must be a valid JavaScript regular expression`)
    }
  }
  const contains = validation.contains === undefined ? undefined : array(validation.contains, `${path}.contains`)
  const strings = contains?.map((entry, index) => requiredContentString(entry, `${path}.contains[${index}]`))
  if (strings?.length === 0) throw new WorkflowError(`${path}.contains must contain at least one string`)
  const json = optionalBoolean(validation.json, `${path}.json`)
  if (json === false) throw new WorkflowError(`${path}.json must be true when defined`)
  if (pattern === undefined && strings === undefined && json === undefined) {
    throw new WorkflowError(`${path} must define pattern, contains or json`)
  }
  return { pattern, contains: strings, json }
}

function parseGates(input: unknown, path: string): ReadonlyArray<Gate> {
  if (input === undefined) return []
  return array(input, path).map((entry, index) => {
    const gatePath = `${path}[${index}]`
    const gate = object(entry, gatePath)
    assertKeys(gate, ["command", "cwd", "timeout", "optional"], gatePath)
    const timeout = gate.timeout === undefined ? undefined : positiveInteger(gate.timeout, `${gatePath}.timeout`)
    return {
      command: requiredString(gate.command, `${gatePath}.command`),
      cwd: optionalString(gate.cwd, `${gatePath}.cwd`),
      timeout,
      optional: optionalBoolean(gate.optional, `${gatePath}.optional`),
    }
  })
}

function parsePermissions(input: unknown, path: string): PermissionPreset | ReadonlyArray<PermissionRule> {
  if (input === "read-only" || input === "workspace-write" || input === "unrestricted") return input
  if (!Array.isArray(input)) throw new WorkflowError(`${path} must be a preset or an array of permission rules`)
  return input.map((entry, index) => {
    const rulePath = `${path}[${index}]`
    const rule = object(entry, rulePath)
    assertKeys(rule, ["action", "resource", "effect"], rulePath)
    const effect = rule.effect
    if (effect !== "allow" && effect !== "deny" && effect !== "ask") {
      throw new WorkflowError(`${rulePath}.effect must be allow, deny or ask`)
    }
    return {
      action: requiredString(rule.action, `${rulePath}.action`),
      resource: requiredString(rule.resource, `${rulePath}.resource`),
      effect,
    }
  })
}

function assertKeys(input: Record<string, unknown>, allowed: ReadonlyArray<string>, path: string) {
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) throw new WorkflowError(`${path} has unknown field: ${unknown.join(", ")}`)
}

function object(input: unknown, path: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new WorkflowError(`${path} must be an object`)
  }
  return input as Record<string, unknown>
}

function array(input: unknown, path: string): ReadonlyArray<unknown> {
  if (!Array.isArray(input)) throw new WorkflowError(`${path} must be an array`)
  return input
}

function requiredString(input: unknown, path: string): string {
  if (typeof input !== "string" || input.trim() === "") throw new WorkflowError(`${path} must be a non-empty string`)
  return input
}

function requiredContentString(input: unknown, path: string): string {
  if (typeof input !== "string" || input.length === 0) throw new WorkflowError(`${path} must be a non-empty string`)
  return input
}

function optionalString(input: unknown, path: string): string | undefined {
  if (input === undefined) return undefined
  return requiredString(input, path)
}

function optionalBoolean(input: unknown, path: string): boolean | undefined {
  if (input === undefined) return undefined
  if (typeof input !== "boolean") throw new WorkflowError(`${path} must be a boolean`)
  return input
}

function positiveNumber(input: unknown, path: string): number {
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) {
    throw new WorkflowError(`${path} must be a positive number`)
  }
  return input
}

function positiveInteger(input: unknown, path: string): number {
  if (typeof input !== "number" || !Number.isInteger(input) || input <= 0) {
    throw new WorkflowError(`${path} must be a positive integer`)
  }
  return input
}
